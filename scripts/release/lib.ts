/**
 * Release staging, packaging and smoke-test primitives for the Cortex npm
 * packages.
 *
 * The staging pipeline deliberately lives *outside* the monorepo: every
 * publishable package is copied into `/tmp/opencode/cortex-pack-<runId>/`,
 * compiled to plain ESM `.js` + `.d.ts` (no TS loader at runtime), rewritten for
 * exact versions, packed with real `npm pack`, and then installed into an empty
 * consumer directory outside the workspace. That consumer proves the tarballs
 * stand on their own on both Bun and Node 22+.
 *
 * Nothing here mutates the workspace itself: manifest gaps found along the way
 * are reported, never silently patched.
 */

import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { builtinModules } from "node:module";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
export const VERSION = "2.3.7";
export const REPOSITORY = "https://github.com/mocaOS/cortex-app.git";
export const RELEASE_DIR = join(ROOT, "scripts", "release");
export function resolveDefaultTmpRoot(): string {
  if (process.env.GITHUB_ACTIONS === "true") return "/tmp/opencode";
  const envTmp = process.env.TMPDIR?.trim();
  if (envTmp && envTmp.length > 0) return envTmp;
  if (existsSync("/tmp/opencode")) return "/tmp/opencode";
  return tmpdir();
}
export const TMP_ROOT = resolveDefaultTmpRoot();
export const BUN = process.env.CORTEX_BUN ?? "bun";
export const NODE = process.env.CORTEX_NODE ?? "node";
export const NPM = process.env.CORTEX_NPM ?? "npm";

export interface PackageSpec {
  /** Short id used for directories and the report. */
  short: string;
  /** Workspace-relative package directory. */
  dir: string;
  /** Published name. */
  name: string;
  /** Extra files that belong in the tarball when present. */
  docs: string[];
  /** Bin name -> workspace-relative entry file. */
  bins: Record<string, string>;
}

/**
 * The five packages this wave publishes. Order matters: `core` is staged first
 * because every other package's declarations and bundles resolve it from the
 * staged `dist/`.
 */
export const PACKAGES: PackageSpec[] = [
  { short: "core", dir: "packages/core", name: "@mocaos/cortex-core", docs: ["README.md"], bins: {} },
  { short: "mcp", dir: "packages/mcp", name: "@mocaos/cortex-mcp", docs: ["README.md", "TOOLS.md"], bins: { "cortex-mcp": "src/cli.ts" } },
  { short: "sdk", dir: "packages/sdk", name: "@mocaos/cortex-client", docs: ["README.md"], bins: {} },
  { short: "cli", dir: "packages/cli", name: "@mocaos/cortex", docs: ["README.md"], bins: { cortex: "src/bin.ts" } },
  { short: "pi", dir: "packages/adapters/pi", name: "@mocaos/cortex-pi", docs: ["README.md"], bins: {} },
];

export const PUBLISHED = new Set(PACKAGES.map((pkg) => pkg.name));

/** Workspace packages the CLI needs at runtime but this wave does not publish. */
export const CLI_BUNDLED = [
  { short: "parsers", dir: "packages/parsers", name: "@mocaos/cortex-parsers" },
  { short: "feeders", dir: "packages/feeders", name: "@mocaos/cortex-feeders" },
  { short: "connectors", dir: "packages/connectors", name: "@mocaos/cortex-connectors" },
  { short: "sync", dir: "packages/sync", name: "@mocaos/cortex-sync" },
  { short: "worker", dir: "packages/worker", name: "@mocaos/cortex-worker" },
  { short: "recovery", dir: "ops/recovery", name: "@mocaos/cortex-recovery" },
  { short: "inspector", dir: "apps/inspector", name: "@mocaos/cortex-inspector" },
];

export interface RunResult {
  code: number;
  stdout: string;
  stderr: string;
  command: string;
}

export interface RunOptions {
  cwd?: string;
  env?: Record<string, string | undefined>;
  /** When true, use `options.env` as the full child environment instead of merging `process.env`. */
  replaceEnv?: boolean;
  input?: string;
  timeoutMs?: number;
}

/**
 * Clean environment for isolated consumer smoke runs: strips every ambient
 * `CORTEX_*` variable (especially `CORTEX_URL`, `CORTEX_SCOPE`, `CORTEX_API_KEY`,
 * `CORTEX_DB`, model-role URLs) and pins `HOME` to the disposable consumer dir
 * so a self-host operator's live daemon or `~/.cortex` is never touched.
 */
export function isolatedSmokeEnv(
  consumerDir: string,
  baseEnv: Record<string, string | undefined> = process.env,
): Record<string, string | undefined> {
  const out: Record<string, string | undefined> = {};
  for (const [key, value] of Object.entries(baseEnv)) {
    if (key.startsWith("CORTEX_")) continue;
    if (value !== undefined) out[key] = value;
  }
  out.HOME = consumerDir;
  out.USERPROFILE = consumerDir;
  return out;
}

export function run(command: string, args: string[], options: RunOptions = {}): RunResult {
  const childEnv = options.replaceEnv
    ? { ...(options.env ?? {}) }
    : { ...process.env, ...(options.env ?? {}) };
  const result = spawnSync(command, args, {
    cwd: options.cwd ?? ROOT,
    env: childEnv,
    encoding: "utf8",
    input: options.input,
    timeout: options.timeoutMs ?? 300_000,
  });
  if (result.error) throw new Error(`${command} ${args.join(" ")} failed: ${result.error.message}`);
  return {
    code: result.status ?? -1,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
    command: `${command} ${args.join(" ")}`,
  };
}

export function runOrThrow(command: string, args: string[], options: RunOptions = {}): RunResult {
  const result = run(command, args, options);
  if (result.code !== 0) {
    throw new Error(
      `${result.command} exited ${result.code}\n--- stdout ---\n${result.stdout}\n--- stderr ---\n${result.stderr}`,
    );
  }
  return result;
}

export function runId(): string {
  const stamp = new Date().toISOString().replace(/[-:.]/g, "").replace("Z", "").slice(0, 14);
  return `${stamp}-${process.pid}`;
}

export function sha256File(path: string): string {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

export function humanSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MiB`;
}

export function readJson<T = Record<string, unknown>>(path: string): T {
  return JSON.parse(readFileSync(path, "utf8")) as T;
}

export function writeJson(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`);
}

/**
 * `"workspace:*"` (and the caret/tilde forms) become the exact release version,
 * which is what a registry consumer needs; a range here would allow a
 * mismatched alpha pair to be installed together.
 */
export function rewriteWorkspaceVersions(
  deps: Record<string, string> | undefined,
  version = VERSION,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [name, range] of Object.entries(deps ?? {})) {
    out[name] = range.startsWith("workspace:") ? version : range;
  }
  return out;
}

export function workspaceRanges(deps: Record<string, string> | undefined): string[] {
  return Object.entries(deps ?? {})
    .filter(([, range]) => range.startsWith("workspace:"))
    .map(([name]) => name);
}

const NODE_BUILTINS = new Set(builtinModules.flatMap((name) => [name, `node:${name}`]));

/** Bare specifiers a built ESM bundle imports at runtime, excluding builtins. */
export function externalImports(source: string): string[] {
  const found = new Set<string>();
  const patterns = [
    /(?:^|\n)\s*(?:import|export)[^"';]*?from\s*["']([^"']+)["']/g,
    /(?:^|\n)\s*import\s*["']([^"']+)["']/g,
    /\brequire\(\s*["']([^"']+)["']\s*\)/g,
    /\bimport\(\s*["']([^"']+)["']\s*\)/g,
  ];
  for (const pattern of patterns) {
    for (const match of source.matchAll(pattern)) {
      const specifier = match[1];
      if (!specifier) continue;
      if (specifier.startsWith(".") || specifier.startsWith("/")) continue;
      if (specifier.startsWith("node:") || specifier.startsWith("bun:")) continue;
      if (NODE_BUILTINS.has(specifier)) continue;
      found.add(specifier);
    }
  }
  return [...found].sort();
}

/** Ensure the first line is `#!/usr/bin/env node` and the file is executable. */
export function enforceNodeShebang(path: string): { rewritten: boolean; mode: number } {
  const source = readFileSync(path, "utf8");
  const lines = source.split("\n");
  const hasShebang = lines[0]?.startsWith("#!") === true;
  const expected = "#!/usr/bin/env node";
  if (hasShebang) {
    lines[0] = expected;
  } else {
    lines.unshift(expected);
  }
  writeFileSync(path, lines.join("\n"));
  chmodSync(path, 0o755);
  return { rewritten: hasShebang, mode: statSync(path).mode & 0o777 };
}

/** Rewrite `./x.ts` (and `../x.ts`) specifiers inside emitted `.d.ts` files. */
export function rewriteDeclarationExtensions(dir: string): number {
  let rewritten = 0;
  for (const file of walk(dir)) {
    if (!file.endsWith(".d.ts")) continue;
    const source = readFileSync(file, "utf8");
    const next = source
      .replace(/(\bfrom\s*["'])(\.{1,2}\/[^"']+)\.ts(["'])/g, "$1$2.js$3")
      .replace(/(\bimport\(\s*["'])(\.{1,2}\/[^"']+)\.ts(["']\s*\))/g, "$1$2.js$3");
    if (next !== source) {
      writeFileSync(file, next);
      rewritten += 1;
    }
  }
  return rewritten;
}

export function walk(dir: string): string[] {
  if (!existsSync(dir)) return [];
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walk(path));
    else out.push(path);
  }
  return out.sort();
}

export interface ManifestAudit {
  name: string;
  dir: string;
  published: boolean;
  ok: boolean;
  issues: string[];
  warnings: string[];
}

const REQUIRED_FIELDS = ["name", "version", "license", "description", "exports", "files"] as const;

/** Static publish-readiness audit for a single package manifest. */
export function auditManifest(
  manifest: Record<string, unknown>,
  options: { dir?: string; published?: boolean; requireStagedShape?: boolean } = {},
): ManifestAudit {
  const issues: string[] = [];
  const warnings: string[] = [];
  const dir = options.dir ?? "(unknown)";
  const published = options.published ?? true;
  const name = typeof manifest["name"] === "string" ? (manifest["name"] as string) : dir;

  for (const field of REQUIRED_FIELDS) {
    if (!published) {
      if (field === "name" || field === "version" || field === "license") {
        if (manifest[field] === undefined) issues.push(`missing "${field}"`);
      }
      continue;
    }
    if (manifest[field] === undefined) issues.push(`missing "${field}"`);
  }
  if (manifest["version"] !== undefined && manifest["version"] !== VERSION) {
    issues.push(`version ${String(manifest["version"])} != ${VERSION}`);
  }
  if (manifest["license"] !== "Apache-2.0") {
    issues.push(`license must be Apache-2.0 (found ${String(manifest["license"])})`);
  }
  if (!published) {
    return { name, dir, published, ok: issues.length === 0, issues, warnings };
  }
  if (manifest["repository"] === undefined) issues.push('missing "repository"');

  const files = manifest["files"];
  if (Array.isArray(files)) {
    if (!files.includes("dist")) issues.push('"files" must include "dist"');
  } else if (files !== undefined) {
    issues.push('"files" must be an array');
  }

  const exportsField = manifest["exports"] as Record<string, unknown> | string | undefined;
  if (typeof exportsField === "string") {
    if (exportsField.endsWith(".ts")) issues.push(`"exports" points at TypeScript: ${exportsField}`);
  } else if (exportsField && typeof exportsField === "object") {
    const root = exportsField["."] as Record<string, unknown> | string | undefined;
    const entry = typeof root === "string" ? root : (root?.["import"] as string | undefined);
    if (typeof entry !== "string" || entry.endsWith(".ts")) {
      issues.push(`"exports"."." must be a built .js entry (found ${String(entry)})`);
    }
  } else if (exportsField === undefined) {
    // already reported above
  } else {
    issues.push('"exports" must be a string or object');
  }

  const bin = manifest["bin"] as Record<string, string> | undefined;
  if (bin !== undefined && typeof bin === "object") {
    for (const [binName, target] of Object.entries(bin)) {
      if (!target.endsWith(".js")) issues.push(`bin "${binName}" must target a built .js file (found ${target})`);
    }
  }

  const deps = { ...(manifest["dependencies"] as Record<string, string> | undefined) };
  for (const dep of workspaceRanges(deps)) issues.push(`dependency "${dep}" still uses a workspace: range`);

  const peer = manifest["peerDependencies"] as Record<string, string> | undefined;
  for (const [peerName, range] of Object.entries(peer ?? {})) {
    if (range === "*") warnings.push(`peer "${peerName}" is "*" (consider a range)`);
  }

  if (options.requireStagedShape) {
    for (const doc of ["README.md", "LICENSE"]) {
      if (!(manifest["files"] as string[] | undefined)?.includes(doc)) {
        warnings.push(`"files" does not list ${doc}`);
      }
    }
    if (manifest["types"] === undefined && !JSON.stringify(manifest["exports"] ?? "").includes('"types"')) {
      issues.push("no type declarations exposed");
    }
    if (manifest["engines"] === undefined) warnings.push('missing "engines"');
  }

  return { name, dir, published, ok: issues.length === 0, issues, warnings };
}

/** Discover every package.json in the workspace (excluding node_modules). */
export function discoverManifests(): Array<{ dir: string; manifest: Record<string, unknown>; published: boolean }> {
  const roots = ["packages", "apps", "demos", "evals"];
  const found: Array<{ dir: string; manifest: Record<string, unknown>; published: boolean }> = [];
  const seen = new Set<string>();
  const visit = (dir: string, depth: number): void => {
    if (depth > 3) return;
    const manifestPath = join(dir, "package.json");
    if (existsSync(manifestPath)) {
      const rel = relative(ROOT, dir);
      if (!seen.has(rel)) {
        seen.add(rel);
        // Only `packages/**` (including adapters) is a npm publish candidate;
        // apps, demos and evals are workspace-private consumers.
        found.push({ dir: rel, manifest: readJson(manifestPath), published: rel.startsWith("packages/") });
      }
      return;
    }
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.name === "node_modules") continue;
      visit(join(dir, entry.name), depth + 1);
    }
  };
  for (const root of roots) {
    const abs = join(ROOT, root);
    if (existsSync(abs)) visit(abs, 0);
  }
  return found
    .filter((entry) => typeof entry.manifest["name"] === "string")
    .sort((a, b) => String(a.manifest["name"]).localeCompare(String(b.manifest["name"])) || a.dir.localeCompare(b.dir));
}

export interface StageContext {
  runId: string;
  packRoot: string;
  tarballDir: string;
  typesDir: string;
  version: string;
  stages: Map<string, StageResult>;
}

export interface BuiltEntry {
  kind: "index" | "bin" | "asset";
  file: string;
  bytes: number;
  imports: string[];
}

export interface StageResult {
  spec: PackageSpec;
  dir: string;
  entries: BuiltEntry[];
  dependencies: Record<string, string>;
  bundled: string[];
  declarations: number;
  manifest: Record<string, unknown>;
  audit: ManifestAudit;
  tarball?: TarballResult;
}

export interface TarballResult {
  package: string;
  version: string;
  filename: string;
  path: string;
  bytes: number;
  sha256: string;
  files: number;
}

export function createContext(runIdValue = runId()): StageContext {
  const packRoot = join(TMP_ROOT, `cortex-pack-${runIdValue}`);
  const context: StageContext = {
    runId: runIdValue,
    packRoot,
    tarballDir: join(packRoot, "tarballs"),
    typesDir: join(packRoot, "types"),
    version: VERSION,
    stages: new Map(),
  };
  rmSync(packRoot, { recursive: true, force: true });
  mkdirSync(context.tarballDir, { recursive: true });
  mkdirSync(context.typesDir, { recursive: true });
  return context;
}

function tsconfigFor(options: {
  cwd: string;
  paths: Record<string, string[]>;
  include: string[];
}): Record<string, unknown> {
  return {
    compilerOptions: {
      target: "ES2022",
      module: "ESNext",
      moduleResolution: "Bundler",
      lib: ["ES2022"],
      strict: true,
      skipLibCheck: true,
      declaration: true,
      emitDeclarationOnly: true,
      // Absolute paths: declarations must land in the staging tree, never next
      // to the workspace sources.
      outDir: join(options.cwd, "dist"),
      rootDir: join(options.cwd, "src"),
      allowImportingTsExtensions: true,
      verbatimModuleSyntax: false,
      types: ["node", "bun"],
      typeRoots: [join(ROOT, "node_modules", "@types")],
      paths: options.paths,
    },
    include: options.include,
  };
}

function emitDeclarations(options: {
  cwd: string;
  paths: Record<string, string[]>;
  include?: string[];
  label: string;
}): { files: number; errors: string[] } {
  const configPath = join(options.cwd, ".tsconfig.release.json");
  writeFileSync(
    configPath,
    `${JSON.stringify(tsconfigFor({ cwd: options.cwd, paths: options.paths, include: options.include ?? ["src/**/*.ts"] }), null, 2)}\n`,
  );
  const tsc = join(ROOT, "node_modules", ".bin", "tsc");
  const result = run(tsc, ["-p", configPath, "--pretty", "false"], { cwd: options.cwd });
  rmSync(configPath, { force: true });
  const errors = result.stdout
    .split("\n")
    .concat(result.stderr.split("\n"))
    .map((line) => line.trim())
    .filter((line) => line.includes("error TS"));
  const files = walk(join(options.cwd, "dist")).filter((file) => file.endsWith(".d.ts")).length;
  if (result.code !== 0 || errors.length > 0) {
    throw new Error(`${options.label}: declaration emit failed\n${errors.slice(0, 8).join("\n")}`);
  }
  if (files === 0) throw new Error(`${options.label}: declaration emit produced no files`);
  rewriteDeclarationExtensions(join(options.cwd, "dist"));
  return { files, errors };
}

function bundle(options: {
  cwd: string;
  entry: string;
  outfile: string;
  external: string[];
  defines?: string[];
}): { bytes: number; imports: string[] } {
  const args = [
    "build",
    options.entry,
    "--target",
    "node",
    "--format",
    "esm",
    "--outfile",
    options.outfile,
  ];
  for (const name of options.external) args.push("--external", name);
  for (const define of options.defines ?? []) args.push("--define", define);
  runOrThrow(BUN, args, { cwd: options.cwd });
  const source = readFileSync(join(options.cwd, options.outfile), "utf8");
  return { bytes: statSync(join(options.cwd, options.outfile)).size, imports: externalImports(source) };
}

/**
 * Build one publishable package into `<packRoot>/packages/<short>/`.
 * `context.stages` must already contain every published dependency.
 */
export function stagePackage(context: StageContext, spec: PackageSpec): StageResult {
  const sourceDir = join(ROOT, spec.dir);
  const source = readJson(join(sourceDir, "package.json"));
  const dir = join(context.packRoot, "packages", spec.short);
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });

  cpSync(join(sourceDir, "src"), join(dir, "src"), { recursive: true });
  // Bundling happens outside the workspace, so borrow the repo's installed
  // dependencies (bun/tsc resolve through this link). Published `@mocaos/*`
  // specifiers stay external and are resolved from the staged dist instead.
  symlinkSync(join(ROOT, "node_modules"), join(dir, "node_modules"), "dir");
  for (const doc of [...new Set(["README.md", ...spec.docs])]) {
    const candidate = join(sourceDir, doc);
    if (existsSync(candidate)) {
      const target = join(dir, doc);
      cpSync(candidate, target);
      try {
        chmodSync(target, 0o644);
      } catch {
        /* mode is advisory for packed docs */
      }
    }
  }
  const license = join(ROOT, "LICENSE");
  if (existsSync(license)) cpSync(license, join(dir, "LICENSE"));

  // Third-party attribution travels with every tarball: prefer the package's
  // own notices, otherwise fall back to the repository-level notice.
  const noticeNames = ["THIRD-PARTY-NOTICES.md", "THIRD-PARTY-NOTICES.txt", "NOTICE"];
  const packageNotices = noticeNames.filter((name) => existsSync(join(sourceDir, name)));
  const noticeDocs =
    packageNotices.length > 0
      ? packageNotices
      : noticeNames.filter((name) => existsSync(join(ROOT, name))).slice(0, 1);
  for (const notice of noticeDocs) {
    const sourceNotice = existsSync(join(sourceDir, notice))
      ? join(sourceDir, notice)
      : join(ROOT, notice);
    cpSync(sourceNotice, join(dir, notice));
  }

  const sourceDeps = rewriteWorkspaceVersions(source["dependencies"] as Record<string, string> | undefined);
  const external = Object.keys(sourceDeps).filter((name) => PUBLISHED.has(name));

  const entries: BuiltEntry[] = [];
  const index = bundle({ cwd: dir, entry: "src/index.ts", outfile: "dist/index.js", external });
  entries.push({ kind: "index", file: "dist/index.js", ...index });

  const bits: Record<string, string> = {};
  for (const [binName, entry] of Object.entries(spec.bins)) {
    // Bins sit at the package root of `dist/` because the MCP server reads
    // `../package.json` relative to `import.meta.url`.
    const outfile = `dist/${binName}.js`;
    const built = bundle({ cwd: dir, entry, outfile, external, defines: ["import.meta.main=true"] });
    enforceNodeShebang(join(dir, outfile));
    if (!readFileSync(join(dir, outfile), "utf8").startsWith("#!/usr/bin/env node")) {
      throw new Error(`${spec.name}: bin ${outfile} lost its node shebang`);
    }
    bits[binName] = `./${outfile}`;
    entries.push({ kind: "bin", file: outfile, ...built });
  }

  // Resolve declarations against staged dependencies first, then against
  // workspace packages that this wave does not publish (CLI bundling case).
  const paths: Record<string, string[]> = {};
  for (const [short, staged] of context.stages) {
    const depName = staged.spec.name;
    if (depName in sourceDeps) paths[depName] = [join(staged.dir, "dist", "index.d.ts")];
  }
  const bundled = CLI_BUNDLED.filter(
    (pkg) => pkg.dir !== spec.dir && (pkg.name in (source["dependencies"] as object ?? {})),
  );
  for (const pkg of bundled) {
    paths[pkg.name] = [join(context.typesDir, pkg.short, "dist", "index.d.ts")];
  }

  const declarationResult = emitDeclarations({ cwd: dir, paths, label: spec.name });

  const stagedDeps: Record<string, string> = {};
  for (const entry of entries) {
    for (const specifier of entry.imports) {
      if (!specifier.startsWith("@mocaos/")) {
        throw new Error(`${spec.name}: unexpected external dependency in bundle: ${specifier}`);
      }
      if (!PUBLISHED.has(specifier)) {
        throw new Error(`${spec.name}: bundle still imports unpublished package ${specifier}`);
      }
      stagedDeps[specifier] = context.version;
    }
  }

  const files = ["dist"];
  if (spec.short === "cli") {
    const hermesSource = join(ROOT, "packages", "adapters", "hermes");
    const hermesTarget = join(dir, "adapters", "hermes");
    const hermesFiles = [
      "__init__.py",
      "client.py",
      "p58_continuity.py",
      "p75_proof.py",
      "config_schema.py",
      "cli.py",
      "plugin.yaml",
      "README.md",
      "plugin-catalog-entry.yaml",
    ];
    for (const filename of hermesFiles) {
      const src = join(hermesSource, filename);
      if (!existsSync(src) || !statSync(src).isFile()) {
        throw new Error(`${spec.name}: missing Hermes asset ${filename} (${src})`);
      }
    }
    mkdirSync(hermesTarget, { recursive: true });
    for (const filename of hermesFiles) {
      cpSync(join(hermesSource, filename), join(hermesTarget, filename));
    }
    files.push("adapters");

    // Bundle the shipped host adapters into the CLI package's adapters/ tree
    // so offline installation resolves them without a development checkout.
    for (const [name, entry] of [
      ["opencode", "packages/adapters/opencode/src/index.ts"],
      ["pi", "packages/adapters/pi/src/index.ts"],
    ] as const) {
      const outfile = `adapters/${name}/dist/index.js`;
      const built = bundle({ cwd: dir, entry: join(ROOT, entry), outfile, external });
      entries.push({ kind: "asset", file: outfile, ...built });
    }

    // Ship the SKILL.md files the installer/adapters reference.
    const requiredSkills = [
      "cortex",
      "mcp",
      "opencode",
      "pi",
      "hermes",
      "openclaw",
      "claude-code",
      "setup",
    ];
    for (const name of requiredSkills) {
      const src = join(ROOT, "apps", "skills-portal", "public", name, "SKILL.md");
      if (!existsSync(src) || !statSync(src).isFile()) {
        throw new Error(`${spec.name}: missing shipped skill ${name} (${src})`);
      }
      const target = join(dir, "skills", name, "SKILL.md");
      mkdirSync(dirname(target), { recursive: true });
      cpSync(src, target);
    }
    files.push("skills");
  }
  for (const doc of ["README.md", ...spec.docs, "LICENSE", ...noticeDocs]) {
    if (existsSync(join(dir, doc)) && !files.includes(doc)) files.push(doc);
  }

  const manifest: Record<string, unknown> = {
    name: spec.name,
    version: context.version,
    type: "module",
    description: source["description"],
    license: source["license"] ?? "Apache-2.0",
    keywords: source["keywords"],
    repository: { type: "git", url: REPOSITORY, directory: spec.dir },
    homepage: "https://github.com/mocaOS/cortex-app#readme",
    bugs: { url: "https://github.com/mocaOS/cortex-app/issues" },
    engines: { node: ">=22" },
    publishConfig: { access: "public", tag: "alpha" },
    exports: {
      ".": {
        types: "./dist/index.d.ts",
        import: "./dist/index.js",
        default: "./dist/index.js",
      },
    },
    types: "./dist/index.d.ts",
    files,
    ...(Object.keys(bits).length > 0 ? { bin: bits } : {}),
    ...(Object.keys(stagedDeps).length > 0 ? { dependencies: stagedDeps } : {}),
    ...(source["peerDependencies"] ? { peerDependencies: source["peerDependencies"] } : {}),
    ...(source["peerDependenciesMeta"] ? { peerDependenciesMeta: source["peerDependenciesMeta"] } : {}),
    ...(source["pi"] ? { pi: rewritePiEntries(source["pi"] as Record<string, unknown>) } : {}),
  };
  for (const key of Object.keys(manifest)) {
    if (manifest[key] === undefined) delete manifest[key];
  }
  writeJson(join(dir, "package.json"), manifest);

  if (bundled.length > 0) vendorDeclarations(dir, bundled);

  const result: StageResult = {
    spec,
    dir,
    entries,
    dependencies: stagedDeps,
    bundled: bundled.map((pkg) => pkg.name),
    declarations: declarationResult.files,
    manifest,
    audit: auditManifest(manifest, { dir: spec.dir, published: true, requireStagedShape: true }),
  };
  if (!result.audit.ok) {
    throw new Error(`${spec.name}: staged manifest failed audit\n- ${result.audit.issues.join("\n- ")}`);
  }
  context.stages.set(spec.short, result);
  return result;
}

/** `pi.extensions` must point at the built extension, not at `src/index.ts`. */
function rewritePiEntries(pi: Record<string, unknown>): Record<string, unknown> {
  const extensions = pi["extensions"];
  const rewritten =
    Array.isArray(extensions) && extensions.length > 0
      ? extensions.map(() => "./dist/index.js")
      : extensions;
  return { ...pi, extensions: rewritten };
}

/**
 * Copy the declarations of workspace packages that were bundled into the CLI
 * and point the CLI's own `.d.ts` at those copies, so the tarball's types do not
 * reference packages that are not on the registry yet.
 */
function vendorDeclarations(stageDir: string, bundled: typeof CLI_BUNDLED): void {
  const vendorRoot = join(stageDir, "dist", "vendor");
  for (const pkg of bundled) {
    const source = join(stageDir, "..", "..", "types", pkg.short, "dist");
    const target = join(vendorRoot, pkg.short);
    rmSync(target, { recursive: true, force: true });
    cpSync(source, target, { recursive: true });
    rewriteDeclarationExtensions(target);
    rewriteBundledSpecifiers(target, bundled, pkg.short);
  }
  rewriteBundledSpecifiers(join(stageDir, "dist"), bundled, "self");
}

function rewriteBundledSpecifiers(dir: string, bundled: typeof CLI_BUNDLED, from: string): void {
  for (const file of walk(dir)) {
    if (!file.endsWith(".d.ts")) continue;
    let source = readFileSync(file, "utf8");
    let changed = false;
    for (const pkg of bundled) {
      const specifier = `"${pkg.name}"`;
      if (!source.includes(specifier)) continue;
      const prefix = from === "self" ? "./vendor" : "..";
      const replacement = `"${prefix}/${pkg.short}/index.js"`;
      source = source.split(specifier).join(replacement);
      changed = true;
    }
    if (changed) writeFileSync(file, source);
  }
}

/** Build `.d.ts` for a non-published workspace package into `<typesDir>/<short>/`. */
export function prepareBundledTypes(context: StageContext): Array<{ name: string; files: number }> {
  const core = context.stages.get("core");
  if (!core) throw new Error("stage core before preparing bundled declarations");
  const paths: Record<string, string[]> = { "@mocaos/cortex-core": [join(core.dir, "dist", "index.d.ts")] };
  const done: Array<{ name: string; files: number }> = [];
  for (const pkg of CLI_BUNDLED) {
    const dir = join(context.typesDir, pkg.short);
    rmSync(dir, { recursive: true, force: true });
    mkdirSync(dir, { recursive: true });
    cpSync(join(ROOT, pkg.dir, "src"), join(dir, "src"), { recursive: true });
    const result = emitDeclarations({ cwd: dir, paths, label: pkg.name });
    paths[pkg.name] = [join(dir, "dist", "index.d.ts")];
    done.push({ name: pkg.name, files: result.files });
  }
  return done;
}

/** Real `npm pack` for a staged package, recording size and SHA-256. */
export function packPackage(context: StageContext, staged: StageResult): TarballResult {
  // npm always ignores node_modules, but remove the borrowed link so the staged
  // tree is exactly what ships.
  if (existsSync(join(staged.dir, "node_modules"))) unlinkSync(join(staged.dir, "node_modules"));
  const result = runOrThrow(NPM, ["pack", "--json", "--pack-destination", context.tarballDir], {
    cwd: staged.dir,
  });
  let parsed: Array<{ filename: string; size: number; files: Array<{ path: string }> }>;
  try {
    parsed = JSON.parse(result.stdout) as typeof parsed;
  } catch {
    throw new Error(`${staged.spec.name}: npm pack did not return JSON\n${result.stdout}`);
  }
  const first = parsed[0];
  if (!first) throw new Error(`${staged.spec.name}: npm pack produced no tarball`);
  const path = join(context.tarballDir, first.filename);
  const tarball: TarballResult = {
    package: staged.spec.name,
    version: context.version,
    filename: first.filename,
    path,
    bytes: statSync(path).size,
    sha256: sha256File(path),
    files: first.files.length,
  };
  staged.tarball = tarball;
  return tarball;
}

export interface ReactorResult {
  reactor: "node" | "bun";
  version: string;
  cli: { init: boolean; record: boolean; recall: boolean; verify: boolean; evidenceId?: string; items?: number };
  mcp: { protocolVersion?: string; tools?: number; ok: boolean; error?: string };
  imports: { client: boolean; pi: boolean; tools?: number; items?: number; error?: string };
  ok: boolean;
  failures: string[];
}

export function reactorBinary(reactor: "node" | "bun"): { command: string; args: string[] } {
  return reactor === "node" ? { command: NODE, args: ["--no-warnings"] } : { command: BUN, args: [] };
}

export function reactorVersion(reactor: "node" | "bun"): string {
  const bin = reactorBinary(reactor);
  const result = run(bin.command, [...bin.args, "--version"]);
  return result.stdout.trim();
}

export interface SmokeOptions {
  runId: string;
  tarballs: TarballResult[];
  onLog?: (line: string) => void;
}

export interface ServiceLaunchCheck {
  reactor: "node" | "bun";
  runtimePath: string;
  cliEntrypoint: string;
  argv: string[];
  unitPath: string;
  dryRun: boolean;
  launched: boolean;
  healthStatus?: number;
  ok: boolean;
  error?: string;
}

export interface ServiceLaunchReport {
  checks: ServiceLaunchCheck[];
  ok: boolean;
}

export interface SmokeReport {
  consumerDir: string;
  install: { command: string; ok: boolean; output: string; packages: number };
  reactors: ReactorResult[];
  serviceLaunch?: ServiceLaunchReport;
  daemonLifecycle?: DaemonLifecycleReport;
  ok: boolean;
}

function xmlUnescape(value: string): string {
  return value
    .replace(/&lt;/gu, "<")
    .replace(/&gt;/gu, ">")
    .replace(/&quot;/gu, '"')
    .replace(/&apos;/gu, "'")
    .replace(/&amp;/gu, "&");
}

/** Parse the rendered service argv from a systemd unit or launchd plist. */
export function parseServiceArgv(unit: string): string[] {
  const execLine = unit.split("\n").find((line) => line.trim().startsWith("ExecStart="));
  if (execLine !== undefined) {
    const raw = execLine.trim().slice("ExecStart=".length);
    const args: string[] = [];
    let index = 0;
    while (index < raw.length) {
      while (raw[index] === " ") index += 1;
      if (index >= raw.length) break;
      let token = "";
      if (raw[index] === '"') {
        index += 1;
        while (index < raw.length && raw[index] !== '"') {
          if (raw[index] === "\\") {
            const next = raw[index + 1] ?? "";
            token += next === "\\" || next === '"' ? next : "\\" + next;
            index += 2;
          } else {
            token += raw[index] ?? "";
            index += 1;
          }
        }
        if (raw[index] !== '"') throw new Error(`unterminated quote in ${execLine}`);
        index += 1;
      } else {
        while (index < raw.length && raw[index] !== " ") {
          token += raw[index] ?? "";
          index += 1;
        }
      }
      args.push(token.replace(/%%/gu, "%"));
    }
    return args;
  }
  const argsBlock = /<key>\s*ProgramArguments\s*<\/key>\s*<array>([\s\S]*?)<\/array>/u.exec(unit);
  if (argsBlock) {
    const args: string[] = [];
    for (const match of argsBlock[1]!.matchAll(/<string>([\s\S]*?)<\/string>/gu)) {
      args.push(xmlUnescape(match[1] ?? ""));
    }
    return args;
  }
  throw new Error("rendered service definition carried no ExecStart or ProgramArguments");
}

export function reserveLoopbackPort(): Promise<number> {
  return new Promise((resolvePromise, rejectPromise) => {
    const server = createServer();
    server.once("error", rejectPromise);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address !== null ? address.port : 0;
      server.close((error) => {
        if (error) rejectPromise(error);
        else resolvePromise(port);
      });
    });
  });
}

/** Render the installed CLI's service definition with --dry-run and launch its argv on loopback. */
export async function smokeServiceLaunch(options: {
  runId: string;
  consumerDir: string;
  onLog?: (line: string) => void;
}): Promise<ServiceLaunchReport> {
  const checks: ServiceLaunchCheck[] = [];
  for (const reactor of ["node", "bun"] as const) {
    const bin = reactorBinary(reactor);
    const cli = join(options.consumerDir, "node_modules", "@mocaos", "cortex", "dist", "cortex.js");
    const check: ServiceLaunchCheck = {
      reactor,
      runtimePath: bin.command,
      cliEntrypoint: cli,
      argv: [],
      unitPath: "",
      dryRun: false,
      launched: false,
      ok: false,
    };
    try {
      if (!existsSync(cli)) throw new Error(`missing installed CLI entrypoint ${cli}`);
      const serviceDir = join(options.consumerDir, `service-smoke-${reactor}`);
      rmSync(serviceDir, { recursive: true, force: true });
      const dataDir = join(serviceDir, "data");
      const unitDir = join(serviceDir, "units");
      mkdirSync(unitDir, { recursive: true });
      const port = await reserveLoopbackPort();
      try {
        const result = run(
          bin.command,
          [
            ...bin.args,
            cli,
            "service",
            "install",
            "--dry-run",
            "--json",
            "--dir",
            dataDir,
            "--host",
            "127.0.0.1",
            "--port",
            String(port),
            "--unit-dir",
            unitDir,
          ],
          {
            cwd: options.consumerDir,
            env: isolatedSmokeEnv(options.consumerDir),
            replaceEnv: true,
            timeoutMs: 60_000,
          },
        );
        if (result.code !== 0) {
          throw new Error(`service dry-run exited ${result.code}: ${(result.stderr || result.stdout).trim().slice(0, 500)}`);
        }
        const lines = result.stdout.trim().split("\n").map((line) => line.trim()).filter(Boolean);
        const payload = JSON.parse(lines[lines.length - 1] ?? "{}") as Record<string, unknown>;
        check.dryRun = payload["dryRun"] === true;
        check.unitPath = String(payload["unitPath"] ?? "");
        check.runtimePath = String(payload["runtimePath"] ?? bin.command);
        const unit = String(payload["unit"] ?? "");
        if (!check.dryRun || payload["installed"] !== false) {
          throw new Error("service install --dry-run did not report dryRun=true installed=false");
        }
        if (existsSync(check.unitPath)) {
          throw new Error(`dry-run wrote a unit file at ${check.unitPath}`);
        }
        const argv = parseServiceArgv(unit);
        check.argv = argv;
        if (argv.length < 3) throw new Error("rendered service argv is incomplete");
        if (!isAbsolutePath(argv[0]!)) throw new Error(`runtime argv[0] is not absolute: ${argv[0]}`);
        if (!existsSync(argv[0]!)) throw new Error(`rendered runtime does not exist: ${argv[0]}`);
        if (!isAbsolutePath(argv[1]!)) throw new Error(`CLI argv[1] is not absolute: ${argv[1]}`);
        if (!existsSync(argv[1]!)) throw new Error(`rendered CLI entrypoint does not exist: ${argv[1]}`);
        if (argv[2] !== "serve") throw new Error(`rendered argv[2] is ${argv[2]} (expected serve)`);
        if (!argv[1]!.endsWith(".js")) throw new Error(`rendered CLI entrypoint is not a .js bundle: ${argv[1]}`);
        check.cliEntrypoint = argv[1]!;

        const child = spawn(argv[0]!, argv.slice(1), {
          cwd: options.consumerDir,
          env: isolatedSmokeEnv(options.consumerDir),
          stdio: ["ignore", "pipe", "pipe"],
        });
        let stderr = "";
        child.stderr.setEncoding("utf8");
        child.stderr.on("data", (chunk: string) => {
          stderr = (stderr + chunk).slice(-4000);
        });
        let exitCode: number | null = null;
        child.on("exit", (code) => {
          exitCode = code;
        });
        try {
          const deadline = Date.now() + 30_000;
          let healthStatus: number | undefined;
          while (Date.now() < deadline) {
            if (exitCode !== null) {
              throw new Error(`service argv exited before /health (${exitCode}): ${stderr.slice(-400)}`);
            }
            try {
              const response = await fetch(`http://127.0.0.1:${port}/health`, {
                signal: AbortSignal.timeout(1000),
              });
              if (response.status === 200) {
                healthStatus = response.status;
                break;
              }
            } catch {
              /* not ready */
            }
            await new Promise((resolvePromise) => setTimeout(resolvePromise, 150));
          }
          if (healthStatus !== 200) {
            throw new Error(`rendered service argv never answered /health on 127.0.0.1:${port}`);
          }
          check.healthStatus = healthStatus;
          check.launched = true;
          check.ok = true;
        } finally {
          try {
            child.kill("SIGTERM");
          } catch {
            /* already gone */
          }
          const exited = await new Promise<boolean>((resolvePromise) => {
            if (exitCode !== null) return resolvePromise(true);
            const timer = setTimeout(() => resolvePromise(false), 5000);
            child.once("exit", () => {
              clearTimeout(timer);
              resolvePromise(true);
            });
          });
          if (!exited) {
            try {
              child.kill("SIGKILL");
            } catch {
              /* already gone */
            }
          }
        }
      } finally {
        rmSync(serviceDir, { recursive: true, force: true });
      }
    } catch (error) {
      check.ok = false;
      check.error = error instanceof Error ? error.message : String(error);
    }
    checks.push(check);
  }
  return { checks, ok: checks.every((check) => check.ok) };
}

function isAbsolutePath(value: string): boolean {
  return value.startsWith("/") || /^[A-Za-z]:[\\/]/u.test(value);
}

/** Run `cortex` through the installed bin, returning parsed JSON for each step. */
function cliSteps(
  consumerDir: string,
  reactor: "node" | "bun",
  dataDir: string,
): { result: ReactorResult["cli"]; failures: string[] } {
  const bin = reactorBinary(reactor);
  const cli = join(consumerDir, "node_modules", "@mocaos", "cortex", "dist", "cortex.js");
  if (!existsSync(cli)) throw new Error(`missing installed CLI bin at ${cli}`);
  const failures: string[] = [];
  const result: ReactorResult["cli"] = { init: false, record: false, recall: false, verify: false };

  const smokeEnv = isolatedSmokeEnv(consumerDir);
  if (reactor === "node") {
    // Prove the packed bin keeps its `#!/usr/bin/env node` shebang and exec bit:
    // execute the installed file directly instead of through `node`.
    const direct = run(cli, ["--version"], {
      cwd: consumerDir,
      env: smokeEnv,
      replaceEnv: true,
      timeoutMs: 60_000,
    });
    const executable = (statSync(cli).mode & 0o111) !== 0;
    if (!executable) failures.push("installed cortex bin is not executable");
    if (direct.code !== 0 || !direct.stdout.includes(VERSION)) {
      failures.push(`installed cortex bin did not run via its shebang (exit ${direct.code})`);
    }
  }
  const step = (args: string[], forceLocal = true): Record<string, unknown> => {
    const cliArgs = [
      ...bin.args,
      cli,
      ...args,
      ...(forceLocal ? ["--local"] : []),
      "--json",
      "--dir",
      dataDir,
    ];
    const run1 = run(bin.command, cliArgs, {
      cwd: consumerDir,
      env: smokeEnv,
      replaceEnv: true,
      timeoutMs: 120_000,
    });
    if (run1.code !== 0) {
      failures.push(`cortex ${args[0]} exited ${run1.code}: ${(run1.stderr || run1.stdout).trim().slice(0, 400)}`);
      return {};
    }
    try {
      return JSON.parse(run1.stdout.trim()) as Record<string, unknown>;
    } catch {
      failures.push(`cortex ${args[0]} did not print JSON: ${run1.stdout.trim().slice(0, 200)}`);
      return {};
    }
  };

  const init = step(["init"], false);
  result.init = init["success"] === true && typeof init["principalId"] === "string";
  if (!result.init) failures.push("cortex init did not report a principal");

  const record = step(["record", "Deploys happen on Fridays.", "--source-class", "smoke"]);
  const evidenceId = typeof record["evidenceId"] === "string" ? record["evidenceId"] : undefined;
  result.record = record["success"] === true && evidenceId !== undefined;
  result.evidenceId = evidenceId;
  if (!result.record) failures.push("cortex record did not return an evidenceId");

  const recall = step(["recall", "when do deploys happen"]);
  const items = Array.isArray(recall["items"]) ? (recall["items"] as unknown[]) : [];
  result.recall = recall["success"] === true && recall["status"] === "ok" && items.length > 0;
  result.items = items.length;
  if (!result.recall) failures.push(`cortex recall returned no items (status=${String(recall["status"])})`);

  const verify = step(["verify"]);
  result.verify = verify["ok"] === true && verify["success"] === true;
  if (!result.verify) failures.push("cortex verify did not confirm the audit chain");

  return { result, failures };
}

/** Speak the 2026-07-28 MCP revision to the installed stdio server. */
async function mcpSteps(
  consumerDir: string,
  reactor: "node" | "bun",
  dbPath: string,
): Promise<{ result: ReactorResult["mcp"]; failures: string[] }> {
  const bin = reactorBinary(reactor);
  const server = join(consumerDir, "node_modules", "@mocaos", "cortex-mcp", "dist", "cortex-mcp.js");
  if (!existsSync(server)) throw new Error(`missing installed MCP bin at ${server}`);
  const failures: string[] = [];
  const meta = { _meta: { "io.modelcontextprotocol/protocolVersion": "2026-07-28" } };
  const requests = [
    { jsonrpc: "2.0", id: 1, method: "server/discover", params: meta },
    { jsonrpc: "2.0", id: 2, method: "tools/list", params: meta },
  ];

  const child = spawn(bin.command, [...bin.args, server, "--transport", "stdio", "--db", dbPath], {
    cwd: consumerDir,
    env: isolatedSmokeEnv(consumerDir),
    stdio: ["pipe", "pipe", "pipe"],
  });

  const responses: Array<Record<string, unknown>> = [];
  let stderr = "";
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk: string) => {
    stderr += chunk;
  });

  const completed = new Promise<void>((resolvePromise, rejectPromise) => {
    let buffer = "";
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      rejectPromise(new Error(`MCP stdio timeout; stderr: ${stderr.slice(0, 400)}`));
    }, 30_000);
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      buffer += chunk;
      let newline = buffer.indexOf("\n");
      while (newline !== -1) {
        const line = buffer.slice(0, newline).trim();
        buffer = buffer.slice(newline + 1);
        newline = buffer.indexOf("\n");
        if (line.length === 0) continue;
        try {
          responses.push(JSON.parse(line) as Record<string, unknown>);
        } catch {
          failures.push(`unparseable MCP line: ${line.slice(0, 200)}`);
        }
      }
      if (responses.length >= requests.length) {
        clearTimeout(timer);
        child.stdin.end();
        resolvePromise();
      }
    });
    child.on("error", (error) => {
      clearTimeout(timer);
      rejectPromise(error);
    });
    child.on("exit", () => {
      if (responses.length < requests.length) {
        clearTimeout(timer);
        rejectPromise(new Error(`MCP server exited early; stderr: ${stderr.slice(0, 400)}`));
      }
    });
  });

  for (const request of requests) child.stdin.write(`${JSON.stringify(request)}\n`);
  try {
    await completed;
  } catch (error) {
    failures.push((error as Error).message);
    return { result: { ok: false, error: (error as Error).message }, failures };
  } finally {
    child.kill("SIGKILL");
  }

  const discover = responses.find((entry) => entry["id"] === 1);
  const listed = responses.find((entry) => entry["id"] === 2);
  const discoverResult = discover?.["result"] as Record<string, unknown> | undefined;
  const toolsResult = listed?.["result"] as Record<string, unknown> | undefined;
  const protocolVersion =
    typeof discoverResult?.["protocolVersion"] === "string"
      ? (discoverResult["protocolVersion"] as string)
      : undefined;
  const tools = Array.isArray(toolsResult?.["tools"]) ? (toolsResult["tools"] as unknown[]).length : 0;

  if (protocolVersion !== "2026-07-28") {
    failures.push(`server/discover returned protocolVersion ${String(protocolVersion)}`);
  }
  if (tools !== 8) failures.push(`tools/list returned ${tools} tools (expected 8)`);
  const ok = failures.length === 0;
  return {
    result: { protocolVersion, tools, ok, ...(ok ? {} : { error: failures.join("; ") }) },
    failures,
  };
}

function writeConsumerScript(consumerDir: string): string {
  const path = join(consumerDir, "consumer-imports.mjs");
  writeFileSync(
    path,
    `import { createLocalCortex } from "@mocaos/cortex-client";
import { createCortexExtension } from "@mocaos/cortex-pi";

const cortex = createLocalCortex({
  dbPath: "./sdk-smoke.db",
  identityPath: false,
  principalId: "agent:consumer-smoke",
});
await cortex.record({ content: "Consumer smoke: deploys happen on Fridays." });
const recall = await cortex.recall({ query: "when do deploys happen" });
if (recall.status !== "ok" || recall.items.length === 0) {
  throw new Error("client recall returned no items");
}
cortex.close();

const tools = [];
const events = [];
const factory = createCortexExtension({ cwd: process.cwd(), dbPath: "./pi-smoke.db" });
if (typeof factory !== "function") throw new Error("createCortexExtension is not a factory");
factory({ registerTool: (tool) => tools.push(tool?.name ?? "?"), on: (event) => events.push(event) });
if (tools.length !== 6) throw new Error("pi extension registered " + tools.length + " tools (expected 6)");
if (!events.includes("session_start")) throw new Error("pi extension did not bind session_start");

const result = { ok: true, client: true, pi: true, items: recall.items.length, tools: tools.length, events };
process.stdout.write(JSON.stringify(result) + "\\n");
`,
  );
  return path;
}

function importSteps(
  consumerDir: string,
  reactor: "node" | "bun",
  script: string,
): { result: ReactorResult["imports"]; failures: string[] } {
  const bin = reactorBinary(reactor);
  const runResult = run(bin.command, [...bin.args, script], {
    cwd: consumerDir,
    env: isolatedSmokeEnv(consumerDir),
    replaceEnv: true,
    timeoutMs: 120_000,
  });
  const failures: string[] = [];
  if (runResult.code !== 0) {
    failures.push(`consumer ESM script exited ${runResult.code}: ${(runResult.stderr || runResult.stdout).trim().slice(0, 600)}`);
    return { result: { client: false, pi: false, error: failures[0] }, failures };
  }
  try {
    const parsed = JSON.parse(runResult.stdout.trim()) as Record<string, unknown>;
    const result = {
      client: parsed["client"] === true,
      pi: parsed["pi"] === true,
      tools: typeof parsed["tools"] === "number" ? parsed["tools"] : undefined,
      items: typeof parsed["items"] === "number" ? parsed["items"] : undefined,
    };
    if (!result.client) failures.push("client import check failed");
    if (!result.pi) failures.push("pi import check failed");
    return { result, failures };
  } catch {
    failures.push(`consumer script did not print JSON: ${runResult.stdout.trim().slice(0, 200)}`);
    return { result: { client: false, pi: false, error: failures[0] }, failures };
  }
}

/** Install the packed tarballs into an empty directory outside the monorepo. */
export function installTarballs(options: SmokeOptions): SmokeReport["install"] & { consumerDir: string } {
  const consumerDir = join(TMP_ROOT, `cortex-consumer-${options.runId}`);
  rmSync(consumerDir, { recursive: true, force: true });
  mkdirSync(consumerDir, { recursive: true });
  writeJson(join(consumerDir, "package.json"), {
    name: "cortex-consumer-smoke",
    version: "0.0.0",
    private: true,
    type: "module",
  });
  const args = [
    "install",
    "--offline",
    "--no-audit",
    "--no-fund",
    "--no-package-lock",
    ...options.tarballs.map((tarball) => tarball.path),
  ];
  options.onLog?.(`npm ${args.join(" ")}`);
  const result = run(NPM, args, { cwd: consumerDir, timeoutMs: 300_000 });
  const installed =
    existsSync(join(consumerDir, "node_modules", "@mocaos")) &&
    readdirSync(join(consumerDir, "node_modules", "@mocaos")).length;
  return {
    consumerDir,
    command: `npm ${args.join(" ")}`,
    ok: result.code === 0,
    output: `${result.stdout}\n${result.stderr}`.trim().slice(0, 2000),
    packages: typeof installed === "number" ? installed : 0,
  };
}

export async function smokeConsumer(options: SmokeOptions & { consumerDir: string }): Promise<SmokeReport> {
  const { consumerDir } = options;
  const script = writeConsumerScript(consumerDir);
  const reactors: ReactorResult[] = [];

  for (const reactor of ["node", "bun"] as const) {
    const failures: string[] = [];
    const version = reactorVersion(reactor);
    options.onLog?.(`${reactor} ${version}: CLI smoke`);
    const cli = cliSteps(consumerDir, reactor, join(consumerDir, `data-cli-${reactor}`));
    failures.push(...cli.failures);
    options.onLog?.(`${reactor} ${version}: MCP stdio smoke`);
    const mcp = await mcpSteps(consumerDir, reactor, join(consumerDir, `data-mcp-${reactor}.db`));
    failures.push(...mcp.failures);
    options.onLog?.(`${reactor} ${version}: consumer ESM imports`);
    const imports = importSteps(consumerDir, reactor, script);
    failures.push(...imports.failures);
    reactors.push({
      reactor,
      version,
      cli: cli.result,
      mcp: mcp.result,
      imports: imports.result,
      ok: failures.length === 0,
      failures,
    });
  }

  const installOk = options.tarballs.length === PACKAGES.length;
  return {
    consumerDir,
    install: { command: `npm install ${options.tarballs.length} tarballs`, ok: installOk, output: "", packages: 0 },
    reactors,
    ok: installOk && reactors.every((reactor) => reactor.ok),
  };
}

export interface ReleaseReport {
  runId: string;
  version: string;
  packRoot: string;
  tarballs: TarballResult[];
  packages: Array<{
    name: string;
    short: string;
    entries: BuiltEntry[];
    definitions: number;
    dependencies: Record<string, string>;
    bundled: string[];
    audit: ManifestAudit;
  }>;
  workspaceAudit: ManifestAudit[];
  consumer: SmokeReport;
  ok: boolean;
}

/** Generated `.d.ts` files that must never appear next to workspace sources. */
function workspaceDeclarationFootprint(): Set<string> {
  const found = new Set<string>();
  for (const entry of discoverManifests()) {
    for (const file of walk(join(ROOT, entry.dir, "src"))) {
      if (file.endsWith(".d.ts")) found.add(relative(ROOT, file));
    }
  }
  return found;
}

/** Full release pipeline: stage -> declare -> pack -> isolated install -> smoke. */
export async function runPipeline(options: { runId?: string; onLog?: (line: string) => void } = {}): Promise<ReleaseReport> {
  const context = createContext(options.runId ?? runId());
  const log = options.onLog ?? (() => undefined);
  const footprintBefore = workspaceDeclarationFootprint();
  log(`staging into ${context.packRoot}`);

  const order = ["core", "mcp", "sdk", "cli", "pi"];
  for (const short of order.slice(0, order.indexOf("cli"))) {
    const spec = PACKAGES.find((entry) => entry.short === short);
    if (!spec) throw new Error(`unknown package ${short}`);
    log(`stage ${spec.name}`);
    stagePackage(context, spec);
  }
  const bundledTypes = prepareBundledTypes(context);
  log(`bundled workspace types: ${bundledTypes.map((entry) => `${entry.name}(${entry.files})`).join(", ")}`);
  for (const short of order.slice(order.indexOf("cli"))) {
    const spec = PACKAGES.find((entry) => entry.short === short);
    if (!spec) throw new Error(`unknown package ${short}`);
    log(`stage ${spec.name}`);
    stagePackage(context, spec);
  }

  const tarballs: TarballResult[] = [];
  for (const spec of PACKAGES) {
    const staged = context.stages.get(spec.short);
    if (!staged) throw new Error(`package ${spec.name} was not staged`);
    const tarball = packPackage(context, staged);
    log(`pack ${tarball.package} -> ${tarball.filename} (${humanSize(tarball.bytes)})`);
    tarballs.push(tarball);
  }

  log("installing tarballs into an empty consumer directory");
  const install = installTarballs({ runId: context.runId, tarballs, onLog: log });
  if (!install.ok) {
    throw new Error(`isolated npm install failed\n${install.output}`);
  }
  const consumer = await smokeConsumer({ runId: context.runId, tarballs, onLog: log, consumerDir: install.consumerDir });
  consumer.install = {
    command: install.command,
    ok: install.ok,
    output: install.output,
    packages: install.packages,
  };

  const workspaceAudit = discoverManifests().map((entry) =>
    auditManifest(entry.manifest, { dir: entry.dir, published: entry.published }),
  );

  const packages = [...context.stages.values()].map((staged) => ({
    name: staged.spec.name,
    short: staged.spec.short,
    entries: staged.entries,
    definitions: staged.declarations,
    dependencies: staged.dependencies,
    bundled: staged.bundled,
    audit: staged.audit,
  }));

  const leaked = [...workspaceDeclarationFootprint()].filter((file) => !footprintBefore.has(file));
  if (leaked.length > 0) {
    throw new Error(`declaration emit wrote into the workspace: ${leaked.join(", ")}`);
  }

  return {
    runId: context.runId,
    version: context.version,
    packRoot: context.packRoot,
    tarballs,
    packages,
    workspaceAudit,
    consumer,
    ok: consumer.ok && packages.every((pkg) => pkg.audit.ok),
  };
}

export function renderMarkdown(report: ReleaseReport): string {
  const lines: string[] = [];
  lines.push(`# Cortex npm release smoke — ${report.version}`);
  lines.push("");
  lines.push(`Run \`${report.runId}\` staged in \`${report.packRoot}\`.`);
  lines.push("");
  lines.push("## Tarballs");
  lines.push("");
  lines.push("| Package | Tarball | Size | SHA-256 |");
  lines.push("| --- | --- | ---: | --- |");
  for (const tarball of report.tarballs) {
    lines.push(`| ${tarball.package} | ${tarball.filename} | ${humanSize(tarball.bytes)} | \`${tarball.sha256}\` |`);
  }
  lines.push("");
  lines.push("## Staged manifests");
  lines.push("");
  lines.push("| Package | dist entries | .d.ts | runtime deps | bundled workspace pkgs |");
  lines.push("| --- | ---: | ---: | --- | --- |");
  for (const pkg of report.packages) {
    lines.push(
      `| ${pkg.name} | ${pkg.entries.length} | ${pkg.definitions} | ${
        Object.entries(pkg.dependencies).map(([name, range]) => `${name}@${range}`).join(", ") || "none"
      } | ${pkg.bundled.join(", ") || "none"} |`,
    );
  }
  lines.push("");
  lines.push("## Isolated consumer install");
  lines.push("");
  lines.push(`- directory: \`${report.consumer.consumerDir}\` (outside the monorepo)`);
  lines.push(
    `- smoke target: isolated local temp stores under \`${report.consumer.consumerDir}/data-cli-<reactor>\` (\`--local\`, all ambient \`CORTEX_*\` env vars stripped)`,
  );
  lines.push(`- install: \`${report.consumer.install.command}\``);
  lines.push(`- result: ${report.consumer.install.ok ? "ok" : "FAILED"} (${report.consumer.install.packages} packages)`);
  lines.push("");
  lines.push("| Reactor | version | cortex init/record/recall/verify | MCP discover+tools/list | client+pi imports | verdict |");
  lines.push("| --- | --- | --- | --- | --- | --- |");
  for (const reactor of report.consumer.reactors) {
    const cli = [reactor.cli.init, reactor.cli.record, reactor.cli.recall, reactor.cli.verify]
      .map((ok) => (ok ? "ok" : "FAIL"))
      .join("/");
    const mcp = reactor.mcp.ok ? `ok (${reactor.mcp.protocolVersion}, ${reactor.mcp.tools} tools)` : `FAIL`;
    const imports = reactor.imports.client && reactor.imports.pi ? `ok (${reactor.imports.tools} pi tools)` : "FAIL";
    lines.push(`| ${reactor.reactor} | ${reactor.version} | ${cli} | ${mcp} | ${imports} | ${reactor.ok ? "PASS" : "FAIL"} |`);
  }
  for (const reactor of report.consumer.reactors) {
    for (const failure of reactor.failures) lines.push(`- ${reactor.reactor}: ${failure}`);
  }
  lines.push("");
  if (report.consumer.serviceLaunch) {
    lines.push("## Rendered service dry-run launch");
    lines.push("");
    lines.push("| Reactor | dry-run | runtime | entrypoint | /health | verdict |");
    lines.push("| --- | --- | --- | --- | --- | --- |");
    for (const check of report.consumer.serviceLaunch.checks) {
      lines.push(
        `| ${check.reactor} | ${check.dryRun ? "yes" : "FAIL"} | \`${check.runtimePath}\` | \`${check.cliEntrypoint}\` | ${
          check.healthStatus ?? "FAIL"
        } | ${check.ok ? "PASS" : "FAIL"} |`,
      );
    }
    for (const check of report.consumer.serviceLaunch.checks) {
      if (!check.ok) lines.push(`- service ${check.reactor}: ${check.error ?? "failed"}`);
    }
    lines.push("");
  }
  lines.push("## Required workspace manifest changes");
  lines.push("");
  lines.push("The staged copies are publish-ready today; the workspace manifests still point at `src/*.ts`. Before a real `npm publish`, each publishable package needs:");
  lines.push("");
  for (const pkg of report.packages) {
    const needs = [
      '`exports` / `types` -> `./dist/index.js` / `./dist/index.d.ts`',
      '`files` -> `["dist", "README.md", "LICENSE"]`',
      "`repository` + `homepage` + `bugs`",
      '`"workspace:*"` -> exact `2.3.7`',
      "a `prepack`/`build` script that emits `dist/`",
    ];
    if (Object.keys(pkg.dependencies).length > 0) {
      needs.push(`runtime deps: ${Object.keys(pkg.dependencies).join(", ")}`);
    }
    if (pkg.bundled.length > 0) {
      needs.push(
        `publishes with ${pkg.bundled.join(", ")} bundled into dist (those packages are still unpublished; either publish them or keep the bundling)`,
      );
    }
    lines.push(`- \`${pkg.name}\`: ${needs.join("; ")}.`);
  }
  lines.push("");
  lines.push("## Workspace manifest audit (source tree, before staging)");
  lines.push("");
  lines.push("| Package | Scope | Ready to publish as-is | What would need to change |");
  lines.push("| --- | --- | --- | --- |");
  const staged = new Set(report.packages.map((pkg) => pkg.name));
  for (const entry of report.workspaceAudit) {
    const scope = staged.has(entry.name) ? "publish (this wave)" : entry.published ? "package" : "workspace-only";
    const status = staged.has(entry.name) ? "no (staged copy is)" : entry.ok ? "yes" : "no";
    const change = entry.issues.concat(entry.warnings).join("; ") || "—";
    lines.push(`| ${entry.name} | ${scope} | ${status} | ${change} |`);
  }
  lines.push("");
  lines.push(`**Overall: ${report.ok ? "PASS" : "FAIL"}**`);
  lines.push("");
  return lines.join("\n");
}


// ---------------------------------------------------------------------------
// Wave 114 live daemon stop/reopen + verified quote + post-forget zero-stale
// ---------------------------------------------------------------------------

export interface DaemonLifecycleCheck {
  id: string;
  checkId: string;
  reactor: "node" | "bun";
  cliEntrypoint: string;
  dataDir: string;
  ok: boolean;
  error?: string;
  quote: string;
  quoteDigest: string;
  preStopObserved: boolean;
  stopOk: boolean;
  reopenOk: boolean;
  postReopenObserved: boolean;
  verifiedQuote: boolean;
  reportOk: boolean;
  staleHitsAfterForget: number;
  staleHits: number;
  provenance: Record<string, unknown>;
  evidence: Record<string, unknown>;
  firstRecall?: Record<string, unknown>;
  reopenedRecall?: Record<string, unknown>;
  forget: Record<string, unknown>;
  reopen: Record<string, unknown>;
  cleanupOk: boolean;
  steps: Array<Record<string, unknown>>;
}

export interface DaemonLifecycleReport {
  ok: boolean;
  checkId: string;
  quote: string;
  quoteDigest: string;
  quoteVerified: boolean;
  verifiedQuote: boolean;
  preStopObserved: boolean;
  stopOk: boolean;
  reopenOk: boolean;
  postReopenObserved: boolean;
  reportOk: boolean;
  staleHits: number;
  staleHitsAfterForget: number;
  provenance: Record<string, unknown>;
  checks: DaemonLifecycleCheck[];
}

function reopenSha256(text: string): string {
  return createHash("sha256").update(Buffer.from(text, "utf8")).digest("hex");
}

function reopenStableJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(reopenStableJson).join(",")}]`;
  const record = value as Record<string, unknown>;
  return `{${Object.keys(record)
    .sort()
    .filter((key) => record[key] !== undefined)
    .map((key) => `${JSON.stringify(key)}:${reopenStableJson(record[key])}`)
    .join(",")}}`;
}

/**
 * Fail-closed verifier for a stop/reopen verified-quote evidence receipt.
 * Pure and read-only; shared by tests and the release gate.
 */
export function verifyReopenVerifiedQuote(evidence: unknown): { ok: boolean; reasons: string[] } {
  const reasons: string[] = [];
  if (!evidence || typeof evidence !== "object" || Array.isArray(evidence)) {
    return { ok: false, reasons: ["evidence: missing evidence object"] };
  }
  const rec = evidence as Record<string, any>;
  const quote = typeof rec.quote === "string" ? rec.quote : "";
  const quoteDigest = typeof rec.quoteDigest === "string" ? rec.quoteDigest : "";
  if (!quote) reasons.push("quote: missing recorded quote");
  const expectedDigest = quote ? reopenSha256(quote) : "";
  if (!quoteDigest) reasons.push("quoteDigest: missing quote digest");
  else if (expectedDigest && quoteDigest !== expectedDigest) {
    reasons.push("quoteDigest: mismatch with recorded quote sha256");
  }
  if (!rec.checkId || typeof rec.checkId !== "string") reasons.push("checkId: missing check id");
  if (!rec.reportPath || typeof rec.reportPath !== "string") reasons.push("reportPath: missing report path");
  for (const flag of [
    "preStopObserved",
    "stopOk",
    "reopenOk",
    "postReopenObserved",
    "verifiedQuote",
    "reportOk",
  ]) {
    if (rec[flag] !== true) reasons.push(`${flag}: must be true (got ${String(rec[flag])})`);
  }
  const evidenceBlock = rec.evidence && typeof rec.evidence === "object" ? rec.evidence : {};
  if (typeof evidenceBlock.quote !== "string" || evidenceBlock.quote !== quote) {
    reasons.push("evidence: quote mismatch against recorded quote");
  }
  if (typeof evidenceBlock.quoteDigest !== "string" || evidenceBlock.quoteDigest !== quoteDigest) {
    reasons.push("evidence: quoteDigest mismatch against recorded quote");
  }
  if (!evidenceBlock.evidenceId || typeof evidenceBlock.evidenceId !== "string") {
    reasons.push("evidence: missing evidenceId");
  }
  if (typeof evidenceBlock.content === "string" && quote && !evidenceBlock.content.includes(quote)) {
    reasons.push("evidence: content does not contain recorded quote");
  }
  const provenance = rec.provenance && typeof rec.provenance === "object" ? rec.provenance : {};
  if (typeof provenance.quote !== "string" || provenance.quote !== quote) {
    reasons.push("provenance: quote mismatch against recorded quote");
  }
  if (typeof provenance.quoteDigest !== "string" || provenance.quoteDigest !== quoteDigest) {
    reasons.push("provenance: quoteDigest mismatch against recorded quote");
  }
  if (provenance.evidenceId !== undefined && evidenceBlock.evidenceId !== undefined && provenance.evidenceId !== evidenceBlock.evidenceId) {
    reasons.push("provenance: evidenceId mismatch against evidence");
  }
  const checkObservation = (label: string, observed: unknown, requireQuote: boolean): void => {
    if (!observed || typeof observed !== "object" || Array.isArray(observed)) {
      reasons.push(`${label}: missing observed quote block`);
      return;
    }
    const obs = observed as Record<string, any>;
    if (obs.observed !== true) reasons.push(`${label}: quote not observed (missing reopen observation)`);
    if (obs.verified !== true || obs.verifiedQuote === false) {
      reasons.push(`${label}: quote unverified after reopen`);
    }
    if (requireQuote && quote) {
      if (typeof obs.quote !== "string" || obs.quote.length === 0) {
        reasons.push(`${label}: missing quote text after reopen`);
      } else if (obs.quote !== quote) {
        reasons.push(`${label}: quote mismatch after reopen`);
      }
      if (typeof obs.quoteDigest !== "string" || obs.quoteDigest !== quoteDigest) {
        reasons.push(`${label}: quoteDigest mismatch after reopen`);
      }
    }
    const items = Array.isArray(obs.items) ? obs.items : [];
    const citations = Array.isArray(obs.citations) ? obs.citations : [];
    if (requireQuote) {
      if (items.length === 0 && citations.length === 0) {
        reasons.push(`${label}: no verified quote item or citation after reopen`);
      }
      const itemVerified = items.some(
        (item: any) =>
          item &&
          item.verified !== false &&
          item.verifiedQuote !== false &&
          item.forgotten !== true &&
          (typeof item.quote !== "string" || item.quote === quote),
      );
      const citationVerified = citations.some(
        (citation: any) =>
          citation &&
          citation.verified !== false &&
          (citation.quoteStatus === undefined || citation.quoteStatus === "verified") &&
          (citation.evidenceId === undefined ||
            evidenceBlock.evidenceId === undefined ||
            citation.evidenceId === evidenceBlock.evidenceId) &&
          (citation.quote === undefined || citation.quote === quote),
      );
      if (!itemVerified && !citationVerified) {
        reasons.push(`${label}: quote unverified in items/citations after reopen`);
      }
      if (
        items.some(
          (item: any) =>
            item &&
            (item.verified === false || item.verifiedQuote === false || item.forgotten === true),
        )
      ) {
        reasons.push(`${label}: unverified or forgotten item present after reopen`);
      }
      if (
        citations.some(
          (citation: any) =>
            citation &&
            (citation.verified === false || citation.quoteStatus === "unverified"),
        )
      ) {
        reasons.push(`${label}: unverified citation present after reopen`);
      }
    }
  };
  checkObservation("preStop", rec.preStop, true);
  checkObservation("postReopen", rec.postReopen, true);
  const forget = rec.forget && typeof rec.forget === "object" ? rec.forget : {};
  if (forget.requested !== true || forget.forgotten !== true) {
    reasons.push("forget: forget not requested/forgotten");
  }
  if (forget.evidenceId !== undefined && evidenceBlock.evidenceId !== undefined && forget.evidenceId !== evidenceBlock.evidenceId) {
    reasons.push("forget: evidenceId mismatch");
  }
  if (forget.quote !== undefined && forget.quote !== quote) {
    reasons.push("forget: quote mismatch");
  }
  const afterReopen = forget.afterReopen && typeof forget.afterReopen === "object" ? forget.afterReopen : {};
  const afterItems = Array.isArray(afterReopen.items) ? afterReopen.items : [];
  if (afterItems.length > 0) {
    reasons.push("forget: stale item returned after forget/reopen");
  }
  if (afterReopen.staleHit === true) reasons.push("forget: staleHit flagged after reopen");
  if (
    afterItems.some((item: any) => {
      if (!item || typeof item !== "object") return false;
      if (item.staleHit === true) return true;
      if (typeof item.id === "string" && item.id === evidenceBlock.evidenceId) return true;
      if (typeof item.evidenceId === "string" && item.evidenceId === evidenceBlock.evidenceId) return true;
      if (typeof item.quote === "string" && item.quote === quote) return true;
      return false;
    })
  ) {
    reasons.push("forget: stale forgotten quote/evidence hit after reopen");
  }
  if (rec.stop && typeof rec.stop === "object" && (rec.stop as Record<string, unknown>).ok === false) {
    reasons.push("stop: stop failed");
  }
  if (rec.reopen && typeof rec.reopen === "object" && (rec.reopen as Record<string, unknown>).ok === false) {
    reasons.push("reopen: reopen failed");
  }
  return { ok: reasons.length === 0, reasons };
}

interface ReopenDaemonHandle {
  child: ReturnType<typeof spawn>;
  pid: number;
  port: number;
  url: string;
  stop: () => Promise<{ ok: boolean; exitCode: number | null; lockRemoved: boolean }>;
}

async function waitForHealth(port: number, child: ReturnType<typeof spawn>, timeoutMs = 30_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let exited: number | null = null;
  child.once("exit", (code) => {
    exited = code;
  });
  while (Date.now() < deadline) {
    if (exited !== null) throw new Error(`daemon exited before /health (exit ${String(exited)})`);
    try {
      const response = await fetch(`http://127.0.0.1:${port}/health`, {
        signal: AbortSignal.timeout(1000),
      });
      if (response.status === 200) {
        const payload = (await response.json()) as Record<string, unknown>;
        if (payload["status"] === "ok") return;
      }
    } catch {
      /* not ready yet */
    }
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 100));
  }
  throw new Error(`daemon never answered /health on 127.0.0.1:${port}`);
}

async function startReopenDaemon(input: {
  runtime: string;
  cliEntrypoint: string;
  dataDir: string;
  cwd: string;
  env: Record<string, string | undefined>;
  port: number;
}): Promise<ReopenDaemonHandle> {
  const child = spawn(
    input.runtime,
    [
      input.cliEntrypoint,
      "serve",
      "--dir",
      input.dataDir,
      "--host",
      "127.0.0.1",
      "--port",
      String(input.port),
      "--json",
    ],
    {
      cwd: input.cwd,
      env: input.env,
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  let stderr = "";
  child.stderr?.setEncoding("utf8");
  child.stderr?.on("data", (chunk: string) => {
    stderr = (stderr + chunk).slice(-4000);
  });
  child.stdout?.resume();
  const pid = child.pid ?? 0;
  try {
    await waitForHealth(input.port, child);
    // Wait briefly for daemon.json lock.
    const lockPath = join(input.dataDir, "daemon.json");
    const lockDeadline = Date.now() + 5000;
    while (Date.now() < lockDeadline && !existsSync(lockPath)) {
      await new Promise((resolvePromise) => setTimeout(resolvePromise, 50));
    }
  } catch (error) {
    try {
      child.kill("SIGKILL");
    } catch {
      /* already gone */
    }
    throw new Error(`${error instanceof Error ? error.message : String(error)}; stderr=${stderr.slice(-600)}`);
  }
  return {
    child,
    pid,
    port: input.port,
    url: `http://127.0.0.1:${input.port}`,
    stop: async () => {
      let exitCode: number | null = child.exitCode;
      if (exitCode === null) {
        try {
          child.kill("SIGTERM");
        } catch {
          /* already gone */
        }
        exitCode = await new Promise<number | null>((resolvePromise) => {
          const timer = setTimeout(() => {
            try {
              child.kill("SIGKILL");
            } catch {
              /* already gone */
            }
            resolvePromise(child.exitCode);
          }, 10_000);
          child.once("exit", (code) => {
            clearTimeout(timer);
            resolvePromise(code);
          });
        });
      }
      const lockPath = join(input.dataDir, "daemon.json");
      const lockDeadline = Date.now() + 2000;
      while (Date.now() < lockDeadline && existsSync(lockPath)) {
        await new Promise((resolvePromise) => setTimeout(resolvePromise, 50));
      }
      let alive = false;
      if (pid > 0) {
        try {
          process.kill(pid, 0);
          alive = true;
        } catch {
          alive = false;
        }
      }
      return { ok: exitCode === 0 && !existsSync(lockPath) && !alive, exitCode, lockRemoved: !existsSync(lockPath) };
    },
  };
}

interface LifecycleInvocation {
  quote: string;
  content: string;
  claimKey: string;
  query: string;
  forgetReason: string;
  sourceUri: string;
}

interface LifecycleSnapshot {
  beliefId: string;
  evidenceId: string;
  scopeId: string;
  quote: string;
  quoteDigest: string;
  quoteStatus: string;
  verifiedAt: string;
  contentHash: string;
  sourceUri: string;
  itemContentHash: string;
  content: string;
  derivedFrom: string[];
  locator: Record<string, unknown> | null;
  provenanceFingerprint: string;
}

function extractLifecycleSnapshot(
  recallPayload: Record<string, any>,
  beliefId: string,
  evidenceId: string,
  expectedQuote: string,
  expectedSourceUri: string,
  expectedScopeId: string,
): { ok: boolean; snapshot?: LifecycleSnapshot; error?: string } {
  const items = Array.isArray(recallPayload.items) ? recallPayload.items : [];
  const item = items.find((entry: any) => entry && entry.id === beliefId && entry.type === "belief") ??
    items.find((entry: any) => entry && entry.id === beliefId);
  if (!item) return { ok: false, error: `recall missing belief item ${beliefId}` };
  const citations = Array.isArray(item.citations) ? item.citations : [];
  const citation = citations.find(
    (entry: any) => entry && (entry.evidenceId === evidenceId || entry.evidence_id === evidenceId),
  ) ?? citations[0];
  if (!citation) return { ok: false, error: "belief item missing verified citation" };
  const quote = String(citation.quote ?? "");
  const digest = reopenSha256(quote.trim());
  if (quote !== expectedQuote) return { ok: false, error: `citation quote mismatch: ${quote}` };
  if (String(citation.quoteStatus ?? "verified") !== "verified") {
    return { ok: false, error: `citation quoteStatus not verified: ${String(citation.quoteStatus)}` };
  }
  if (typeof citation.verifiedAt !== "string" || citation.verifiedAt.trim().length === 0) {
    return { ok: false, error: "citation verifiedAt missing" };
  }
  const citationDigest = String(citation.quoteDigest ?? citation.quote_digest ?? "");
  if (citationDigest !== digest) return { ok: false, error: "citation quoteDigest mismatch" };
  const itemContent = String(item.content ?? "");
  if (!itemContent.includes(expectedQuote)) return { ok: false, error: "item content missing quote" };
  const derivedFrom = Array.isArray(item.derivedFrom)
    ? item.derivedFrom.filter((value: unknown): value is string => typeof value === "string")
    : [];
  if (derivedFrom.length > 0 && !derivedFrom.includes(evidenceId)) {
    return { ok: false, error: "item derivedFrom missing evidence id" };
  }
  const scopeId = String(item.scopeId ?? recallPayload.scopeId ?? expectedScopeId);
  if (scopeId !== expectedScopeId) return { ok: false, error: `item scope mismatch: ${scopeId}` };
  const citationSourceUri = String(citation.sourceUri ?? item.sourceUri ?? expectedSourceUri);
  const contentHash = String(citation.contentHash ?? item.contentHash ?? "");
  const locator = citation.locator && typeof citation.locator === "object" ? citation.locator : null;
  const snapshot: LifecycleSnapshot = {
    beliefId,
    evidenceId,
    scopeId,
    quote,
    quoteDigest: digest,
    quoteStatus: "verified",
    verifiedAt: String(citation.verifiedAt),
    contentHash,
    sourceUri: citationSourceUri,
    itemContentHash: String(item.contentHash ?? ""),
    content: itemContent,
    derivedFrom: [...derivedFrom].sort(),
    locator,
    provenanceFingerprint: "",
  };
  snapshot.provenanceFingerprint = reopenSha256(
    reopenStableJson({
      beliefId: snapshot.beliefId,
      evidenceId: snapshot.evidenceId,
      scopeId: snapshot.scopeId,
      quote: snapshot.quote,
      quoteDigest: snapshot.quoteDigest,
      quoteStatus: snapshot.quoteStatus,
      verifiedAt: snapshot.verifiedAt,
      contentHash: snapshot.contentHash,
      sourceUri: snapshot.sourceUri,
      itemContentHash: snapshot.itemContentHash,
      content: snapshot.content,
      derivedFrom: snapshot.derivedFrom,
      locator: snapshot.locator,
    }),
  );
  return { ok: true, snapshot };
}

function countReopenStaleHits(
  recallPayloads: Array<Record<string, any>>,
  beliefId: string,
  evidenceId: string,
  markers: readonly string[],
  evidenceContentHash: string,
): number {
  let hits = 0;
  for (const payload of recallPayloads) {
    const items = Array.isArray(payload.items) ? payload.items : [];
    if (typeof payload.verifiedQuoteCount === "number" && payload.verifiedQuoteCount > 0) {
      hits += payload.verifiedQuoteCount;
    }
    for (const item of items) {
      if (!item || typeof item !== "object") continue;
      if (item.id === beliefId || item.id === evidenceId) hits += 1;
      const content = String(item.content ?? "");
      if (markers.some((marker) => marker.length > 0 && content.includes(marker))) hits += 1;
      if (evidenceContentHash && String(item.contentHash ?? "") === evidenceContentHash) hits += 1;
      if (Array.isArray(item.derivedFrom) && (item.derivedFrom.includes(evidenceId) || item.derivedFrom.includes(beliefId))) {
        hits += 1;
      }
      if (Array.isArray(item.citations)) {
        for (const citation of item.citations) {
          if (!citation || typeof citation !== "object") continue;
          if (citation.evidenceId === evidenceId || citation.evidence_id === evidenceId) hits += 1;
          if (evidenceContentHash && String(citation.contentHash ?? "") === evidenceContentHash) hits += 1;
          const quote = String(citation.quote ?? "");
          if (markers.some((marker) => marker.length > 0 && quote.includes(marker))) hits += 1;
        }
      }
    }
    const fenced = String(payload.fencedContext ?? payload.fenced_context ?? "");
    if (markers.some((marker) => marker.length > 0 && fenced.includes(marker))) hits += 1;
  }
  return hits;
}

export interface DaemonStopReopenQuoteOptions {
  runId: string;
  consumerDir: string;
  onLog?: (line: string) => void;
  cliPath?: string;
  cliEntrypoint?: string;
  runtime?: string;
  runtimePath?: string;
  dataDir?: string;
  workDir?: string;
  env?: Record<string, string | undefined>;
  reactor?: "node" | "bun";
  reactors?: Array<"node" | "bun">;
  quote?: string;
  content?: string;
  claimKey?: string;
  query?: string;
  forgetReason?: string;
  timeoutMs?: number;
  keepTemp?: boolean;
}

/**
 * Live daemon lifecycle smoke: start -> record -> assert/quote -> recall ->
 * stop -> reopen -> recall verified quote & provenance -> forget -> zero
 * stale hits -> reopen -> zero resurrection -> verify. Gates the release.
 */
export async function smokeDaemonStopReopenQuote(
  options: DaemonStopReopenQuoteOptions,
): Promise<DaemonLifecycleReport> {
  const log = options.onLog ?? (() => undefined);
  const reactors: Array<"node" | "bun"> =
    Array.isArray(options.reactors) && options.reactors.length > 0
      ? options.reactors
      : options.reactor
        ? [options.reactor]
        : ["node", "bun"];
  const quote = options.quote ?? "Quasar deploys happen on Fridays.";
  const content =
    options.content ?? `Release gate daemon smoke: ${quote} Owner: release-bot.`;
  const claimKey = options.claimKey ?? "release-smoke#quasar-deploy-day";
  const query =
    options.query ??
    (options.quote !== undefined ? quote : "when do quasar deploys happen");
  const forgetReason = options.forgetReason ?? "release gate post-forget zero-stale check";
  const sourceUri = "cortex://release-smoke/quasar-deploy-policy";
  const quoteDigest = reopenSha256(quote);
  const invocation: LifecycleInvocation = { quote, content, claimKey, query, forgetReason, sourceUri };
  const control = {
    quote: "Zephyr invoices are approved on Tuesdays.",
    content: "Release gate control: Zephyr invoices are approved on Tuesdays. Owner: finance.",
    claimKey: "release-smoke#zephyr-invoice-day",
    query: "when are zephyr invoices approved",
    sourceUri: "cortex://release-smoke/zephyr-invoice-policy",
  };
  const bunLockPath = join(ROOT, "bun.lock");
  const bunLockBefore = existsSync(bunLockPath) ? reopenSha256(readFileSync(bunLockPath, "utf8")) : "";
  const checks: DaemonLifecycleCheck[] = [];
  const timeoutMs = options.timeoutMs ?? 120_000;

  for (const reactor of reactors) {
    const cliEntrypoint =
      options.cliPath ??
      options.cliEntrypoint ??
      join(options.consumerDir, "node_modules", "@mocaos", "cortex", "dist", "cortex.js");
    const runtime =
      options.runtime ??
      options.runtimePath ??
      reactorBinary(reactor).command;
    const daemonRoot =
      options.dataDir !== undefined
        ? options.dataDir
        : join(options.consumerDir, `daemon-lifecycle-${reactor}`);
    const dataDir = options.dataDir ?? join(daemonRoot, "data");
    const homeDir = join(daemonRoot, "home");
    const tmpDir = join(daemonRoot, "tmp");
    const cwd = options.consumerDir;
    const env: Record<string, string | undefined> = {
      ...isolatedSmokeEnv(options.consumerDir),
      ...(options.env ?? {}),
      HOME: homeDir,
      USERPROFILE: homeDir,
      TMPDIR: tmpDir,
      CORTEX_RERANK: "off",
      CORTEX_AUTO_ENRICH: "off",
    };
    const check: DaemonLifecycleCheck = {
      id: "verified_quote_stop_reopen",
      checkId: "verified_quote_stop_reopen",
      reactor,
      cliEntrypoint,
      dataDir,
      ok: false,
      quote,
      quoteDigest,
      preStopObserved: false,
      stopOk: false,
      reopenOk: false,
      postReopenObserved: false,
      verifiedQuote: false,
      reportOk: false,
      staleHitsAfterForget: 0,
      staleHits: 0,
      provenance: {
        ok: false,
        verified: false,
        evidenceId: "",
        sourceUri,
        quote,
        quoteDigest,
      },
      evidence: { evidenceId: "", sourceUri, quote, content, quoteDigest },
      forget: { requested: false, forgotten: false, afterReopen: { items: [] } },
      reopen: { ok: false },
      cleanupOk: false,
      steps: [],
    };
    const runCliStep = (args: string[], url: string): Record<string, any> => {
      const result = run(runtime, [cliEntrypoint, ...args, "--daemon", url, "--dir", dataDir, "--scope", "scope:private", "--json"], {
        cwd,
        env,
        replaceEnv: true,
        timeoutMs,
      });
      if (result.code !== 0) {
        throw new Error(`cortex ${args[0]}: exit ${result.code}: ${(result.stderr || result.stdout).trim().slice(0, 500)}`);
      }
      const lines = result.stdout.trim().split("\n").map((line) => line.trim()).filter(Boolean);
      const parsed = JSON.parse(lines[lines.length - 1] ?? "{}") as Record<string, any>;
      return parsed.data && typeof parsed.data === "object" ? (parsed.data as Record<string, any>) : parsed;
    };
    let current: ReopenDaemonHandle | null = null;
    try {
      log(`${reactor} ${reactor === "node" ? "node" : "bun"}: daemon lifecycle smoke`);
      mkdirSync(dataDir, { recursive: true });
      mkdirSync(homeDir, { recursive: true });
      mkdirSync(tmpDir, { recursive: true });
      if (!existsSync(cliEntrypoint)) {
        throw new Error(`missing installed CLI entrypoint ${cliEntrypoint}`);
      }
      // Initialize the disposable store before starting the daemon.
      const initRun = run(runtime, [cliEntrypoint, "init", "--json", "--dir", dataDir], {
        cwd,
        env,
        replaceEnv: true,
        timeoutMs,
      });
      if (initRun.code !== 0) {
        throw new Error(`init failed: ${(initRun.stderr || initRun.stdout).trim().slice(0, 400)}`);
      }
      let port = await reserveLoopbackPort();
      current = await startReopenDaemon({ runtime, cliEntrypoint, dataDir, cwd, env, port });
      const firstPid = current.pid;
      const firstUrl = current.url;
      // Record + assert forgotten fixture through live daemon D1.
      const recorded = runCliStep(
        [
          "record",
          content,
          "--source-class",
          "smoke",
          "--source-uri",
          sourceUri,
        ],
        firstUrl,
      );
      const evidenceId = String(recorded.evidenceId ?? recorded.evidence_id ?? "");
      if (!evidenceId.startsWith("ev_")) throw new Error("record returned no evidenceId");
      const evidenceContentHash = String(recorded.contentHash ?? recorded.content_hash ?? "");
      const asserted = runCliStep(
        [
          "assert",
          "--claim-key",
          claimKey,
          "--content",
          `Release gate belief: ${quote}`,
          "--derived-from",
          evidenceId,
          "--quote",
          quote,
          "--kind",
          "fact",
          "--operation",
          "add",
        ],
        firstUrl,
      );
      const beliefId = String(asserted.beliefId ?? asserted.belief_id ?? "");
      if (!beliefId.startsWith("bl_")) throw new Error("assert returned no beliefId");
      // Control fixture (positive control after forget).
      const ctrlRecorded = runCliStep(
        ["record", control.content, "--source-class", "smoke", "--source-uri", control.sourceUri],
        firstUrl,
      );
      const ctrlEvidenceId = String(ctrlRecorded.evidenceId ?? ctrlRecorded.evidence_id ?? "");
      const ctrlAsserted = runCliStep(
        [
          "assert",
          "--claim-key",
          control.claimKey,
          "--content",
          "Release gate control belief: Zephyr invoices are approved on Tuesdays.",
          "--derived-from",
          ctrlEvidenceId,
          "--quote",
          control.quote,
          "--kind",
          "fact",
          "--operation",
          "add",
        ],
        firstUrl,
      );
      const ctrlBeliefId = String(ctrlAsserted.beliefId ?? ctrlAsserted.belief_id ?? "");
      const firstRecall = runCliStep(["recall", query, "--k", "5"], firstUrl);
      const firstSnap = extractLifecycleSnapshot(firstRecall, beliefId, evidenceId, quote, sourceUri, "scope:private");
      if (!firstSnap.ok || !firstSnap.snapshot) {
        throw new Error(`pre-stop recall: ${firstSnap.error ?? "unverified"}`);
      }
      check.preStopObserved = true;
      check.firstRecall = firstRecall;
      check.evidence = {
        evidenceId,
        contentHash: evidenceContentHash,
        sourceUri,
        quote,
        content,
        quoteDigest,
      };
      // Stop D1 cleanly.
      const stop1 = await current.stop();
      current = null;
      check.stopOk = stop1.ok;
      if (!stop1.ok) throw new Error(`clean stop failed (exit=${String(stop1.exitCode)})`);
      // Reopen D2 on the same dataDir.
      port = await reserveLoopbackPort();
      current = await startReopenDaemon({ runtime, cliEntrypoint, dataDir, cwd, env, port });
      const secondPid = current.pid;
      const secondUrl = current.url;
      if (secondPid === firstPid) throw new Error("reopen reused stopped pid");
      const reopenedRecall = runCliStep(["recall", query, "--k", "5"], secondUrl);
      const reopenedSnap = extractLifecycleSnapshot(reopenedRecall, beliefId, evidenceId, quote, sourceUri, "scope:private");
      if (!reopenedSnap.ok || !reopenedSnap.snapshot) {
        throw new Error(`post-reopen recall: ${reopenedSnap.error ?? "unverified"}`);
      }
      check.reopenOk = true;
      check.postReopenObserved = true;
      check.reopenedRecall = reopenedRecall;
      const firstFp = firstSnap.snapshot.provenanceFingerprint;
      const reopenedFp = reopenedSnap.snapshot.provenanceFingerprint;
      if (firstFp !== reopenedFp) {
        throw new Error("post-reopen provenance mismatch");
      }
      check.verifiedQuote =
        reopenedSnap.snapshot.quote === quote &&
        reopenedSnap.snapshot.quoteDigest === quoteDigest &&
        reopenedSnap.snapshot.quoteStatus === "verified" &&
        reopenedSnap.snapshot.verifiedAt.length > 0;
      check.provenance = {
        ok: check.verifiedQuote,
        verified: check.verifiedQuote,
        evidenceId,
        contentHash: evidenceContentHash,
        sourceUri,
        quote,
        quoteDigest,
        locator: reopenedSnap.snapshot.locator,
        provenanceFingerprint: reopenedFp,
      };
      check.evidence = {
        evidenceId,
        contentHash: evidenceContentHash,
        sourceUri,
        quote,
        content,
        quoteDigest,
      };
      // Forget evidence through D2, then prove zero stale hits immediately.
      const forgotten = runCliStep(
        ["forget", "--evidence", evidenceId, "--reason", forgetReason, "--shred"],
        secondUrl,
      );
      const retractedEvidences = (forgotten.retractedEvidenceIds ?? forgotten.retracted_evidence_ids ?? []) as string[];
      const retractedBeliefs = (forgotten.retractedBeliefIds ?? forgotten.retracted_belief_ids ?? []) as string[];
      const tombstoneIds = (forgotten.tombstoneIds ?? (forgotten.tombstoneId ? [forgotten.tombstoneId] : [])) as string[];
      const forgottenOk =
        forgotten.success === true &&
        retractedEvidences.includes(evidenceId) &&
        retractedBeliefs.includes(beliefId) &&
        tombstoneIds.length > 0;
      check.forget = {
        requested: true,
        forgotten: forgottenOk,
        evidenceId,
        quote,
        retractedEvidenceIds: retractedEvidences,
        retractedBeliefIds: retractedBeliefs,
        tombstoneIds,
        afterReopen: { items: [] },
      };
      if (!forgottenOk) throw new Error("forget failed or did not cascade/tombstone");
      const postForgetRecall = runCliStep(["recall", query, "--k", "5"], secondUrl);
      const postForgetMarker = runCliStep(["recall", quote, "--k", "5"], secondUrl);
      const staleNow = countReopenStaleHits(
        [postForgetRecall, postForgetMarker],
        beliefId,
        evidenceId,
        [quote, content, sourceUri, claimKey],
        evidenceContentHash,
      );
      check.staleHitsAfterForget = staleNow;
      check.staleHits = staleNow;
      if (staleNow !== 0) throw new Error(`stale hits after forget: ${staleNow}`);
      const controlAfterForget = runCliStep(["recall", control.query, "--k", "5"], secondUrl);
      const controlSnap = extractLifecycleSnapshot(
        controlAfterForget,
        ctrlBeliefId,
        ctrlEvidenceId,
        control.quote,
        control.sourceUri,
        "scope:private",
      );
      if (!controlSnap.ok) throw new Error(`control recall after forget failed: ${controlSnap.error ?? ""}`);
      // Stop D2 then reopen D3 to prove no resurrection.
      const stop2 = await current.stop();
      current = null;
      if (!stop2.ok) throw new Error("second clean stop failed");
      port = await reserveLoopbackPort();
      current = await startReopenDaemon({ runtime, cliEntrypoint, dataDir, cwd, env, port });
      const thirdUrl = current.url;
      const afterReopenQuery = runCliStep(["recall", query, "--k", "5"], thirdUrl);
      const afterReopenMarker = runCliStep(["recall", quote, "--k", "5"], thirdUrl);
      const staleAfterReopen = countReopenStaleHits(
        [afterReopenQuery, afterReopenMarker],
        beliefId,
        evidenceId,
        [quote, content, sourceUri, claimKey],
        evidenceContentHash,
      );
      check.forget.afterReopen = { items: [], staleHit: staleAfterReopen > 0 };
      if (staleAfterReopen !== 0) {
        check.staleHits = staleAfterReopen;
        throw new Error(`stale resurrection after reopen: ${staleAfterReopen}`);
      }
      const controlAfterReopen = runCliStep(["recall", control.query, "--k", "5"], thirdUrl);
      if (
        !extractLifecycleSnapshot(
          controlAfterReopen,
          ctrlBeliefId,
          ctrlEvidenceId,
          control.quote,
          control.sourceUri,
          "scope:private",
        ).ok
      ) {
        throw new Error("control recall after reopen failed");
      }
      const stop3 = await current.stop();
      current = null;
      if (!stop3.ok) throw new Error("final clean stop failed");
      const verifyRun = run(runtime, [cliEntrypoint, "verify", "--local", "--json", "--dir", dataDir], {
        cwd,
        env,
        replaceEnv: true,
        timeoutMs,
      });
      if (verifyRun.code !== 0) {
        throw new Error(`final verify failed: ${(verifyRun.stderr || verifyRun.stdout).trim().slice(0, 400)}`);
      }
      const verifyLines = verifyRun.stdout.trim().split("\n").map((line) => line.trim()).filter(Boolean);
      const verifyJson = JSON.parse(verifyLines[verifyLines.length - 1] ?? "{}") as Record<string, any>;
      const verifyPayload = verifyJson.data && typeof verifyJson.data === "object" ? verifyJson.data : verifyJson;
      if (verifyPayload.ok !== true || verifyPayload.success === false) {
        throw new Error("final verify reported not ok");
      }
      check.ok = true;
      check.reportOk = true;
      check.cleanupOk = true;
    } catch (error) {
      check.ok = false;
      check.reportOk = false;
      check.error = error instanceof Error ? error.message : String(error);
      if (current !== null) {
        try {
          await current.stop();
        } catch {
          /* best-effort */
        }
      }
    } finally {
      if (current !== null) {
        try {
          await current.stop();
        } catch {
          /* best-effort */
        }
      }
      if (options.keepTemp !== true && options.dataDir === undefined) {
        try {
          rmSync(daemonRoot, { recursive: true, force: true });
        } catch {
          /* best-effort */
        }
      }
      check.cleanupOk = true;
    }
    checks.push(check);
  }
  const bunLockAfter = existsSync(bunLockPath) ? reopenSha256(readFileSync(bunLockPath, "utf8")) : "";
  const lockOk = bunLockBefore === bunLockAfter;
  const allOk = checks.length > 0 && checks.every((check) => check.ok) && lockOk;
  const first = checks[0];
  const stale = checks.reduce((sum, check) => sum + Math.max(check.staleHitsAfterForget, check.staleHits), 0);
  return {
    ok: allOk,
    checkId: "verified_quote_stop_reopen",
    quote,
    quoteDigest,
    quoteVerified: allOk && checks.every((check) => check.verifiedQuote),
    verifiedQuote: allOk && checks.every((check) => check.verifiedQuote),
    preStopObserved: checks.length > 0 && checks.every((check) => check.preStopObserved),
    stopOk: checks.length > 0 && checks.every((check) => check.stopOk),
    reopenOk: checks.length > 0 && checks.every((check) => check.reopenOk),
    postReopenObserved: checks.length > 0 && checks.every((check) => check.postReopenObserved),
    reportOk: allOk,
    staleHits: stale,
    staleHitsAfterForget: stale,
    provenance: first?.provenance ?? { ok: false, verified: false },
    checks,
  };
}
