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
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
export const VERSION = "2.3.3";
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
  kind: "index" | "bin";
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
  for (const doc of ["README.md", ...spec.docs]) {
    const candidate = join(sourceDir, doc);
    if (existsSync(candidate)) cpSync(candidate, join(dir, doc));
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
    mkdirSync(hermesTarget, { recursive: true });
    let copied = 0;
    for (const filename of hermesFiles) {
      const src = join(hermesSource, filename);
      if (existsSync(src)) {
        cpSync(src, join(hermesTarget, filename));
        copied += 1;
      }
    }
    if (copied > 0) files.push("adapters");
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

export interface SmokeReport {
  consumerDir: string;
  install: { command: string; ok: boolean; output: string; packages: number };
  reactors: ReactorResult[];
  ok: boolean;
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
  lines.push("## Required workspace manifest changes");
  lines.push("");
  lines.push("The staged copies are publish-ready today; the workspace manifests still point at `src/*.ts`. Before a real `npm publish`, each publishable package needs:");
  lines.push("");
  for (const pkg of report.packages) {
    const needs = [
      '`exports` / `types` -> `./dist/index.js` / `./dist/index.d.ts`',
      '`files` -> `["dist", "README.md", "LICENSE"]`',
      "`repository` + `homepage` + `bugs`",
      '`"workspace:*"` -> exact `2.3.3`',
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
