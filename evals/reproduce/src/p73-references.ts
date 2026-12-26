/**
 * Isolated reference-root resolver and module-origin trace (`cortex/p73-references@1`).
 *
 * Resolves each declared reference snapshot (B0/B1/S72/S0/C) through its own
 * real path, reads git commit/tree/dirty provenance, hashes the root
 * package.json, and resolves the fixed core/MCP/CLI entry points from that
 * root. Origin checks use `realpathSync` so symlinks cannot escape into the
 * live workspace or another reference root.
 *
 * Deterministic tree hashing walks sorted path names, hashes relative file
 * contents and symlink targets with SHA-256, and skips the default directory
 * basenames (`.git`, `node_modules`, `.cortex`, build/cache/tmp directories).
 * Offline: no network and no clock reads. The only subprocess calls are
 * `git rev-parse` / `git status` against explicit reference roots.
 */

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  lstatSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  realpathSync,
  statSync,
} from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

export const P73_REFERENCE_ADAPTER_SCHEMA = "cortex/p73-references@1" as const;

export type ReferenceKey = "B0" | "B1" | "S72" | "S0" | "C";

export interface ReferenceRootSpec {
  key: ReferenceKey;
  rootDir: string;
  expectedTree?: string;
  expectedCommit?: string;
}

export interface ResolvedReferenceEntry {
  key: ReferenceKey;
  rootDir: string;
  resolvedRootDir: string;
  commit: string;
  tree: string;
  dirty: boolean;
  packageJsonSha256: string;
  coreEntryPath: string;
  mcpEntryPath: string;
  cliEntryPath: string;
  originVerified: boolean;
}

export interface ReferenceResolutionAudit {
  schema: typeof P73_REFERENCE_ADAPTER_SCHEMA;
  liveWorkspaceRoot: string;
  references: Record<string, ResolvedReferenceEntry>;
  crossRootViolations: Array<{ code: string; key: ReferenceKey; detail: string }>;
  ok: boolean;
}

/* ----------------------------------------------------------------- constants */

const REFERENCE_KEYS: ReadonlySet<string> = new Set([
  "B0",
  "B1",
  "S72",
  "S0",
  "C",
]);

const GIT_OBJECT_RE = /^[0-9a-f]{40}$/u;

const ENTRY_PATHS = {
  core: "packages/core/src/index.ts",
  mcp: "packages/mcp/src/index.ts",
  cli: "packages/cli/src/bin.ts",
} as const;

const WORKSPACE_LINKS: ReadonlyArray<{
  linkName: string;
  packageRel: string;
}> = [
  { linkName: "@mocaos/cortex-core", packageRel: "packages/core" },
  { linkName: "@mocaos/cortex-mcp", packageRel: "packages/mcp" },
  { linkName: "@mocaos/cortex-cli", packageRel: "packages/cli" },
];

const DEFAULT_SKIP_BASENAMES: ReadonlySet<string> = new Set([
  ".git",
  "node_modules",
  ".cortex",
  "dist",
  "build",
  "coverage",
  ".turbo",
  "__pycache__",
  ".venv",
  ".cache",
  "tmp",
]);

const MODULE_DIR = dirname(fileURLToPath(import.meta.url));
const DEFAULT_LIVE_WORKSPACE_ROOT = (() => {
  const candidate = resolve(MODULE_DIR, "../../..");
  try {
    return realpathSync(candidate);
  } catch {
    return candidate;
  }
})();

/* ------------------------------------------------------------------ helpers */

interface ReferenceViolation {
  code: string;
  key: ReferenceKey;
  detail: string;
}

interface RootRecord {
  spec: ReferenceRootSpec;
  invalid: boolean;
  rootDirLexical: string;
  exists: boolean;
  root: string;
}

interface GitIdentity {
  commit: string;
  tree: string;
  dirty: boolean;
  available: boolean;
}

function compareStrings(left: string, right: string): number {
  if (left < right) return -1;
  if (left > right) return 1;
  return 0;
}

function sha256Bytes(value: string | Uint8Array): string {
  return createHash("sha256").update(value).digest("hex");
}

/**
 * True when `target` is `root` itself or descends from `root`. Uses
 * path.relative so `/root/a` never matches `/root/ab`.
 */
function isPathInside(root: string, target: string): boolean {
  if (root.length === 0 || target.length === 0) return false;
  if (target === root) return true;
  const rel = relative(root, target);
  return (
    rel.length > 0 &&
    rel !== ".." &&
    !rel.startsWith(`..${sep}`) &&
    !isAbsolute(rel)
  );
}

function canonicalPath(input: string, base?: string): string {
  const abs = isAbsolute(input)
    ? resolve(input)
    : resolve(base ?? process.cwd(), input);
  try {
    return realpathSync(abs);
  } catch {
    return abs;
  }
}

function isRegularFile(path: string): boolean {
  try {
    return existsSync(path) && statSync(path).isFile();
  } catch {
    return false;
  }
}

function entryExistsIncludingBrokenLink(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch {
    return false;
  }
}

function resolveRootDir(rootDir: string): {
  exists: boolean;
  lexical: string;
  resolved: string;
} {
  const lexical = resolve(rootDir);
  try {
    if (existsSync(lexical) && statSync(lexical).isDirectory()) {
      return { exists: true, lexical, resolved: realpathSync(lexical) };
    }
  } catch {
    // Fall through to the lexical path.
  }
  return { exists: false, lexical, resolved: lexical };
}

function runGit(
  root: string,
  args: readonly string[],
): { status: number | null; stdout: string } {
  try {
    const result = spawnSync("git", ["-C", root, ...args], {
      encoding: "utf8",
      timeout: 5_000,
      stdio: ["ignore", "pipe", "ignore"],
    });
    return {
      status: result.status,
      stdout: typeof result.stdout === "string" ? result.stdout.trim() : "",
    };
  } catch {
    return { status: null, stdout: "" };
  }
}

/**
 * Reads git identity only when `root` is itself the repository top level.
 * A plain directory nested inside some unrelated parent repository must not
 * borrow the parent repository's commit or tree.
 */
function readGitIdentity(root: string): GitIdentity {
  const top = runGit(root, ["rev-parse", "--show-toplevel"]);
  if (
    top.status !== 0 ||
    top.stdout.length === 0 ||
    canonicalPath(top.stdout) !== root
  ) {
    return { commit: "", tree: "", dirty: false, available: false };
  }
  const status = runGit(root, [
    "status",
    "--porcelain=v1",
    "--untracked-files=all",
  ]);
  const dirty = status.status === 0 ? status.stdout.length > 0 : false;
  const commitRaw = runGit(root, ["rev-parse", "HEAD"]).stdout.toLowerCase();
  const treeRaw = runGit(root, ["rev-parse", "HEAD^{tree}"]).stdout.toLowerCase();
  const commit = GIT_OBJECT_RE.test(commitRaw) ? commitRaw : "";
  const tree = GIT_OBJECT_RE.test(treeRaw) ? treeRaw : "";
  if (commit.length === 0 || tree.length === 0) {
    return { commit: "", tree: "", dirty, available: false };
  }
  return { commit, tree, dirty, available: true };
}

/* ------------------------------------------------------------ tree digest */

function normalizeTreeExclude(root: string, token: string): string {
  let value = token.trim().replace(/\\/g, "/");
  if (value.length === 0) return "";
  if (isAbsolute(value)) {
    const rel = relative(root, resolve(value)).replace(/\\/g, "/");
    if (rel.length === 0) return ".";
    if (rel === ".." || rel.startsWith("../") || isAbsolute(rel)) return "";
    value = rel;
  }
  while (value.startsWith("./")) value = value.slice(2);
  value = value.replace(/\/+/g, "/");
  while (value.endsWith("/")) value = value.slice(0, -1);
  if (value === ".." || value.startsWith("../") || isAbsolute(value)) return "";
  return value;
}

/**
 * Deterministic SHA-256 digest over the included files/symlinks under `rootDir`.
 *
 * Default exclusions: any entry whose basename is in `.git`, `node_modules`,
 * `.cortex`, `dist`, `build`, `coverage`, `.turbo`, `__pycache__`, `.venv`,
 * `.cache` or `tmp`. Extra `exclude` entries may be root-relative prefixes
 * (containing `/`) or bare basenames, and are additive to the defaults.
 */
export function computeReferenceTreeDigest(
  rootDir: string,
  options?: { exclude?: readonly string[] },
): { treeDigest: string; fileCount: number } {
  if (typeof rootDir !== "string" || rootDir.trim().length === 0) {
    throw new Error("reference rootDir must be a non-empty path");
  }
  const abs = resolve(rootDir);
  let root: string;
  try {
    if (!existsSync(abs) || !statSync(abs).isDirectory()) {
      throw new Error(
        `reference root does not exist or is not a directory: ${abs}`,
      );
    }
    root = realpathSync(abs);
  } catch (error) {
    if (error instanceof Error && error.message.startsWith("reference root")) {
      throw error;
    }
    throw new Error(
      `reference root could not be resolved: ${abs}: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }

  const customExcludes = (options?.exclude ?? [])
    .filter((item): item is string => typeof item === "string")
    .map((item) => normalizeTreeExclude(root, item))
    .filter((item) => item.length > 0 && item !== ".");

  const customPathTokens = customExcludes.filter((item) => item.includes("/"));
  const customNameTokens = new Set(
    customExcludes.filter((item) => !item.includes("/")),
  );

  const isExcluded = (rel: string, name: string): boolean => {
    if (DEFAULT_SKIP_BASENAMES.has(name)) return true;
    if (customNameTokens.has(name)) return true;
    for (const token of customPathTokens) {
      if (rel === token || rel.startsWith(`${token}/`)) return true;
    }
    return false;
  };

  const hash = createHash("sha256");
  let fileCount = 0;

  const walk = (dir: string, prefix: string): void => {
    const entries = readdirSync(dir, { withFileTypes: true }).sort(
      (left, right) => compareStrings(left.name, right.name),
    );
    for (const entry of entries) {
      const rel = prefix.length === 0 ? entry.name : `${prefix}/${entry.name}`;
      if (isExcluded(rel, entry.name)) continue;
      const full = join(dir, entry.name);
      if (entry.isSymbolicLink()) {
        let target = "unreadable";
        try {
          target = readlinkSync(full);
        } catch {
          target = "unreadable";
        }
        hash.update(`L:${rel}:${target}\n`);
        fileCount += 1;
        continue;
      }
      if (entry.isDirectory()) {
        walk(full, rel);
        continue;
      }
      if (!entry.isFile()) continue;
      const content = readFileSync(full);
      hash.update(`F:${rel}:${sha256Bytes(content)}\n`);
      fileCount += 1;
    }
  };

  walk(root, "");
  return { treeDigest: hash.digest("hex"), fileCount };
}

/* ---------------------------------------------------------- origin checks */

/**
 * Verifies that `modulePath` resolves (through `realpathSync`) to a path inside
 * `expectedRootDir` and outside every optional forbidden root.
 *
 * Failure precedence: module_not_found -> expected_root_missing ->
 * module_in_forbidden_root -> module_outside_expected_root.
 */
export function assertModuleOriginIsolated(
  modulePath: string,
  expectedRootDir: string,
  options?: { forbiddenRoots?: readonly string[] },
): { ok: boolean; resolvedPath: string; code?: string; detail?: string } {
  const lexicalModule = resolve(modulePath);
  let resolvedPath: string;
  try {
    if (!existsSync(lexicalModule)) {
      return {
        ok: false,
        resolvedPath: lexicalModule,
        code: "module_not_found",
        detail: `module path does not exist: ${lexicalModule}`,
      };
    }
    resolvedPath = realpathSync(lexicalModule);
  } catch (error) {
    return {
      ok: false,
      resolvedPath: lexicalModule,
      code: "module_not_found",
      detail: `module path could not be resolved: ${lexicalModule}: ${
        error instanceof Error ? error.message : String(error)
      }`,
    };
  }

  const lexicalRoot = resolve(expectedRootDir);
  let expectedRoot: string;
  try {
    if (!existsSync(lexicalRoot) || !statSync(lexicalRoot).isDirectory()) {
      return {
        ok: false,
        resolvedPath,
        code: "expected_root_missing",
        detail: `expected root does not exist or is not a directory: ${lexicalRoot}`,
      };
    }
    expectedRoot = realpathSync(lexicalRoot);
  } catch (error) {
    return {
      ok: false,
      resolvedPath,
      code: "expected_root_missing",
      detail: `expected root could not be resolved: ${lexicalRoot}: ${
        error instanceof Error ? error.message : String(error)
      }`,
    };
  }

  const forbiddenRoots = (options?.forbiddenRoots ?? [])
    .filter(
      (root): root is string =>
        typeof root === "string" && root.trim().length > 0,
    )
    .map((root) => canonicalPath(root));

  for (const forbidden of forbiddenRoots) {
    if (isPathInside(forbidden, resolvedPath)) {
      return {
        ok: false,
        resolvedPath,
        code: "module_in_forbidden_root",
        detail: `module ${modulePath} resolves to ${resolvedPath}, inside forbidden root ${forbidden}`,
      };
    }
  }
  if (!isPathInside(expectedRoot, resolvedPath)) {
    return {
      ok: false,
      resolvedPath,
      code: "module_outside_expected_root",
      detail: `module ${modulePath} resolves to ${resolvedPath}, outside expected root ${expectedRoot}`,
    };
  }
  return { ok: true, resolvedPath };
}

/* -------------------------------------------------------- root resolution */

/**
 * Resolves every reference root independently through its own real path and
 * fixed entry points. Returns an audit whose `crossRootViolations` collects
 * missing roots/packages/entries, git identity or expectation failures,
 * dirty roots, duplicate keys/roots, live-workspace overlaps, workspace link
 * escapes and entry modules resolving into the live workspace or another root.
 */
export function resolveReferenceRoots(
  specs: readonly ReferenceRootSpec[],
  options?: { liveWorkspaceRoot?: string; disallowLiveImport?: boolean },
): ReferenceResolutionAudit {
  const liveWorkspaceRoot =
    options?.liveWorkspaceRoot !== undefined &&
    typeof options.liveWorkspaceRoot === "string" &&
    options.liveWorkspaceRoot.trim().length > 0
      ? canonicalPath(options.liveWorkspaceRoot)
      : DEFAULT_LIVE_WORKSPACE_ROOT;
  const disallowLiveImport = options?.disallowLiveImport !== false;

  const violations: ReferenceViolation[] = [];
  const references: Record<string, ResolvedReferenceEntry> = {};
  const records: RootRecord[] = [];
  const seenKeys = new Set<string>();

  for (const spec of specs) {
    const rawKey: string = spec.key as string;
    if (seenKeys.has(rawKey)) {
      violations.push({
        code: "duplicate_key",
        key: spec.key,
        detail: `duplicate reference spec for key ${rawKey}; keeping the first entry`,
      });
      continue;
    }
    seenKeys.add(rawKey);

    const keyValid =
      typeof spec.key === "string" && REFERENCE_KEYS.has(spec.key);
    const rootDirValue =
      typeof spec.rootDir === "string" ? spec.rootDir : "";
    const rootDirValid = rootDirValue.trim().length > 0;

    if (!keyValid || !rootDirValid) {
      const lexical = rootDirValid ? resolve(rootDirValue) : "";
      violations.push({
        code: "invalid_spec",
        key: spec.key,
        detail: `invalid reference spec for key ${rawKey}: ${
          !keyValid ? "invalid key" : "empty rootDir"
        }`,
      });
      records.push({
        spec,
        invalid: true,
        rootDirLexical: lexical,
        exists: false,
        root: lexical,
      });
      continue;
    }

    const resolvedRoot = resolveRootDir(rootDirValue);
    records.push({
      spec,
      invalid: false,
      rootDirLexical: resolvedRoot.lexical,
      exists: resolvedRoot.exists,
      root: resolvedRoot.resolved,
    });
  }

  const existingRecords = records.filter(
    (record) => !record.invalid && record.exists,
  );
  for (let left = 0; left < existingRecords.length; left += 1) {
    const a = existingRecords[left];
    if (a === undefined) continue;
    for (let right = left + 1; right < existingRecords.length; right += 1) {
      const b = existingRecords[right];
      if (b === undefined) continue;
      if (a.root === b.root) {
        violations.push({
          code: "duplicate_resolved_root",
          key: a.spec.key,
          detail: `reference ${a.spec.key} shares resolved root ${a.root} with ${b.spec.key}`,
        });
        violations.push({
          code: "duplicate_resolved_root",
          key: b.spec.key,
          detail: `reference ${b.spec.key} shares resolved root ${b.root} with ${a.spec.key}`,
        });
      } else if (isPathInside(a.root, b.root)) {
        violations.push({
          code: "cross_root_nested",
          key: b.spec.key,
          detail: `reference ${b.spec.key} root ${b.root} is nested inside ${a.spec.key} root ${a.root}`,
        });
        violations.push({
          code: "cross_root_nested",
          key: a.spec.key,
          detail: `reference ${a.spec.key} root ${a.root} contains ${b.spec.key} root ${b.root}`,
        });
      } else if (isPathInside(b.root, a.root)) {
        violations.push({
          code: "cross_root_nested",
          key: a.spec.key,
          detail: `reference ${a.spec.key} root ${a.root} is nested inside ${b.spec.key} root ${b.root}`,
        });
        violations.push({
          code: "cross_root_nested",
          key: b.spec.key,
          detail: `reference ${b.spec.key} root ${b.root} contains ${a.spec.key} root ${a.root}`,
        });
      }
    }
  }

  for (const record of records) {
    const { spec, invalid, rootDirLexical, exists, root } = record;
    if (invalid) {
      references[spec.key] = {
        key: spec.key,
        rootDir: rootDirLexical,
        resolvedRootDir: rootDirLexical,
        commit: "",
        tree: "",
        dirty: false,
        packageJsonSha256: "",
        coreEntryPath: "",
        mcpEntryPath: "",
        cliEntryPath: "",
        originVerified: false,
      };
      continue;
    }
    if (!exists) {
      violations.push({
        code: "root_missing",
        key: spec.key,
        detail: `reference ${spec.key} root does not exist or is not a directory: ${rootDirLexical}`,
      });
      references[spec.key] = {
        key: spec.key,
        rootDir: rootDirLexical,
        resolvedRootDir: root,
        commit: "",
        tree: "",
        dirty: false,
        packageJsonSha256: "",
        coreEntryPath: "",
        mcpEntryPath: "",
        cliEntryPath: "",
        originVerified: false,
      };
      continue;
    }

    if (disallowLiveImport && isPathInside(liveWorkspaceRoot, root)) {
      violations.push({
        code: "resolves_to_live_workspace",
        key: spec.key,
        detail: `reference ${spec.key} resolved root ${root} is inside live workspace ${liveWorkspaceRoot}`,
      });
    }

    const git = readGitIdentity(root);
    if (!git.available) {
      violations.push({
        code: "git_identity_unavailable",
        key: spec.key,
        detail: `reference ${spec.key} git commit/tree identity is unavailable for root ${root}`,
      });
    }
    if (git.dirty) {
      violations.push({
        code: "dirty_worktree",
        key: spec.key,
        detail: `reference ${spec.key} git worktree is dirty at root ${root}`,
      });
    }

    if (spec.expectedCommit !== undefined) {
      const valid =
        typeof spec.expectedCommit === "string" &&
        GIT_OBJECT_RE.test(spec.expectedCommit);
      if (!valid || spec.expectedCommit !== git.commit) {
        violations.push({
          code: "commit_mismatch",
          key: spec.key,
          detail: `reference ${spec.key} commit mismatch: expected ${
            spec.expectedCommit
          }, resolved ${git.commit.length > 0 ? git.commit : "<unavailable>"}`,
        });
      }
    }
    if (spec.expectedTree !== undefined) {
      const valid =
        typeof spec.expectedTree === "string" &&
        GIT_OBJECT_RE.test(spec.expectedTree);
      if (!valid || spec.expectedTree !== git.tree) {
        violations.push({
          code: "tree_mismatch",
          key: spec.key,
          detail: `reference ${spec.key} tree mismatch: expected ${
            spec.expectedTree
          }, resolved ${git.tree.length > 0 ? git.tree : "<unavailable>"}`,
        });
      }
    }

    const rootPackagePath = join(root, "package.json");
    let packageJsonSha256 = "";
    let packageContained = false;
    try {
      if (isRegularFile(rootPackagePath)) {
        const canonicalPackage = realpathSync(rootPackagePath);
        if (isPathInside(root, canonicalPackage)) {
          packageJsonSha256 = sha256Bytes(readFileSync(rootPackagePath));
          packageContained = true;
        }
      }
    } catch {
      packageContained = false;
    }
    if (!packageContained) {
      violations.push({
        code: "missing_package_json",
        key: spec.key,
        detail: `reference ${spec.key} is missing a contained package.json at ${rootPackagePath}`,
      });
    }

    for (const workspaceLink of WORKSPACE_LINKS) {
      const linkPath = join(
        root,
        "node_modules",
        workspaceLink.linkName,
      );
      if (!entryExistsIncludingBrokenLink(linkPath)) continue;
      const expectedTarget = canonicalPath(
        join(root, workspaceLink.packageRel),
      );
      let target: string | null = null;
      try {
        target = realpathSync(linkPath);
      } catch {
        target = null;
      }
      if (
        target === null ||
        target !== expectedTarget ||
        !isPathInside(root, target) ||
        !isPathInside(root, expectedTarget)
      ) {
        violations.push({
          code: "workspace_link_escape",
          key: spec.key,
          detail: `reference ${spec.key} workspace link ${workspaceLink.linkName} resolves to ${
            target ?? "<broken>"
          }, expected ${expectedTarget} inside ${root}`,
        });
      }
    }

    const otherRoots = records
      .filter(
        (other) =>
          other !== record && !other.invalid && other.exists,
      )
      .map((other) => other.root);

    const resolveEntry = (
      kind: "core" | "mcp" | "cli",
      relPath: string,
    ): string => {
      const lexical = join(root, relPath);
      if (!entryExistsIncludingBrokenLink(lexical)) {
        violations.push({
          code: "missing_entry",
          key: spec.key,
          detail: `reference ${spec.key} is missing ${kind} entry: ${lexical}`,
        });
        return lexical;
      }
      let canonical: string;
      try {
        canonical = realpathSync(lexical);
      } catch {
        violations.push({
          code: "missing_entry",
          key: spec.key,
          detail: `reference ${spec.key} ${kind} entry could not be resolved: ${lexical}`,
        });
        return lexical;
      }
      let regular = false;
      try {
        regular = statSync(lexical).isFile();
      } catch {
        regular = false;
      }
      if (!regular) {
        violations.push({
          code: "missing_entry",
          key: spec.key,
          detail: `reference ${spec.key} ${kind} entry is not a regular file: ${lexical}`,
        });
        return lexical;
      }
      if (disallowLiveImport && isPathInside(liveWorkspaceRoot, canonical)) {
        violations.push({
          code: "entry_in_live_workspace",
          key: spec.key,
          detail: `reference ${spec.key} ${kind} entry ${lexical} resolves to ${canonical}, inside live workspace ${liveWorkspaceRoot}`,
        });
        return canonical;
      }
      const otherRoot = otherRoots.find((candidateRoot) =>
        isPathInside(candidateRoot, canonical),
      );
      if (!isPathInside(root, canonical) || otherRoot !== undefined) {
        violations.push({
          code: "entry_outside_root",
          key: spec.key,
          detail: `reference ${spec.key} ${kind} entry ${lexical} resolves to ${canonical}, outside ${root}${
            otherRoot !== undefined ? ` or inside other root ${otherRoot}` : ""
          }`,
        });
      }
      return canonical;
    };

    const coreEntryPath = resolveEntry("core", ENTRY_PATHS.core);
    const mcpEntryPath = resolveEntry("mcp", ENTRY_PATHS.mcp);
    const cliEntryPath = resolveEntry("cli", ENTRY_PATHS.cli);

    const keyHasViolation = violations.some(
      (violation) => violation.key === spec.key,
    );
    references[spec.key] = {
      key: spec.key,
      rootDir: rootDirLexical,
      resolvedRootDir: root,
      commit: git.commit,
      tree: git.tree,
      dirty: git.dirty,
      packageJsonSha256,
      coreEntryPath,
      mcpEntryPath,
      cliEntryPath,
      originVerified: !keyHasViolation,
    };
  }

  const ok =
    violations.length === 0 &&
    Object.values(references).every((entry) => entry.originVerified);

  return {
    schema: P73_REFERENCE_ADAPTER_SCHEMA,
    liveWorkspaceRoot,
    references,
    crossRootViolations: violations,
    ok,
  };
}
