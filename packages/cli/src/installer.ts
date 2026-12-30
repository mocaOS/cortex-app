/**
 * `cortex install <agent|all>` / `cortex uninstall <agent>` — the universal,
 * idempotent harness installer.
 *
 * One code path writes the Cortex wiring for every supported harness, with the
 * three properties an installer must never get wrong:
 *
 * 1. **Never clobber the user.** Existing config is read first, Cortex entries
 *    are deep-merged beside unrelated providers/agents/servers/hooks, and a
 *    `<file>.cortex.bak` copy is made before any existing file is rewritten.
 * 2. **Idempotent.** A second run produces byte-identical files and reports
 *    `unchanged` — no duplicated MCP servers, hook groups, extensions or plugin
 *    entries.
 * 3. **Reversible.** `uninstall` removes only Cortex-owned keys (and empty
 *    containers we created), leaving user settings untouched.
 *
 * The module is hermetic: no network, no clock, no `CORTEX_*` environment
 * reads, and paths are injected so tests run in temp dirs. The single ambient
 * read is Hermes's own `HERMES_HOME` (see `resolveHermesHome`): an isolated or
 * multi-profile Hermes install must be wired where Hermes itself looks.
 */

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { DEFAULT_PRIVATE_SCOPE_ID } from "@mocaos/cortex-core";

import { buildHarnessMcpTargetConfig } from "./target-resolver.ts";
import {
  atomicRemoveFile,
  atomicWriteBackup,
  atomicWriteFile,
} from "./host-install/atomic-file.ts";
import {
  prepareTomlCortexText,
  validateTomlText,
  type TomlCortexBlock,
} from "./host-install/toml-config.ts";
import {
  planAndApplyLegacyUninstall,
  type LegacyFileAction,
} from "./host-install/inspect.ts";
import { CORTEX_VERSION } from "./version.ts";
import {
  buildProjectSetupOwnership,
  buildProjectSetupPlan,
  mergeProjectSetupOwnership,
  P96_SETUP_MANIFEST_PATH,
  P96_SETUP_OWNERSHIP_SCHEMA,
  planProjectSetupUninstall,
  safeOwnershipPath,
  type P96OwnershipManifest,
  type P96SetupPlan,
  type P96SetupPlanInput,
  type P96SetupUninstallPlan,
} from "./p96-setup-plan.ts";

const CORTEX_MANAGED_MARKER = "cortex/p96-setup@1";

/** Harnesses the installer knows how to wire. */
export const SUPPORTED_HARNESSES = [
  "claude-code",
  "opencode",
  "openclaw",
  "pi",
  "hermes",
] as const;

export type SupportedHarness = (typeof SUPPORTED_HARNESSES)[number];
type RuntimeHarness = SupportedHarness | "codex";
export type InstallTarget = SupportedHarness | "all";

export const CORTEX_DEFAULT_BASE_URL = "http://127.0.0.1:8787";
export const CORTEX_DEFAULT_SCOPE = "private";
export const CORTEX_MCP_COMMAND = "npx";
export const CORTEX_MCP_ARGS = ["-y", "@mocaos/cortex-mcp"] as const;
export const CORTEX_PI_EXTENSION = "@mocaos/cortex-pi";
export const CORTEX_OPENCODE_PLUGIN = "@mocaos/cortex-opencode";
export const CORTEX_BACKUP_SUFFIX = ".cortex.bak";

/** Python provider files installed into `$HERMES_HOME/plugins/cortex/`. */
export const HERMES_PROVIDER_FILES = [
  "__init__.py",
  "client.py",
  "p58_continuity.py",
  "p75_proof.py",
  "config_schema.py",
  "cli.py",
  "plugin.yaml",
  "README.md",
  "plugin-catalog-entry.yaml",
] as const;

export interface HarnessInstallOptions {
  /** Home directory used for user-scope config. Defaults to `os.homedir()`. */
  homeDir?: string;
  /**
   * Hermes profile directory (`HERMES_HOME`) for the `hermes` harness.
   * Precedence: this option, then `process.env.HERMES_HOME` when `homeDir` is
   * omitted, then `<home>/.hermes`.
   */
  hermesHome?: string;
  /** Project directory used for project-scope config. Defaults to `process.cwd()`. */
  projectDir?: string;
  /** Cortex daemon base URL, without the `/mcp` suffix. */
  cortexUrl?: string;
  /** Scope written into stdio environments and hook commands. */
  scopeId?: string;
  /** Report planned writes and diffs without touching the disk. */
  dryRun?: boolean;
  /** Literal API key. Defaults to each harness's environment placeholder. */
  apiKey?: string;
  /** Explicit cross-harness continuity opt-in (`--continuity`); default false. */
  continuity?: boolean;
  /** Optional portable continuity task key written to the sidecar. */
  continuityTaskKey?: string;
  /** Optional recipient principal written to the sidecar. */
  continuityRecipient?: string;
  /** Optional continuity cursor path written to the sidecar. */
  continuityCursorPath?: string;
  /**
   * Opt in to the Claude Code refs-only `Stop` session-checkpoint hook
   * (`--stop-checkpoint`). Default false; existing Stop hooks stay untouched.
   */
  stopCheckpoint?: boolean;
  /** Optional explicit Hermes sidecar requireGrant parity flag. */
  requireGrant?: boolean;
}

export interface HarnessSmokeResult {
  ok: boolean;
  detail: string;
  /** True when every `.py` file under the installed plugin dir passed `py_compile`. */
  compiled?: boolean;
  /** True when the installed package and sibling modules imported cleanly. */
  imported?: boolean;
  /** Reported provider `__version__` after import, when available. */
  version?: string | null;
  /** Exact first `SyntaxError` / import error (`<Type>: <file>:<line>: <msg>`). */
  error?: string;
  /** Sorted `.py` filenames checked by `py_compile`. */
  files?: string[];
}

export type HarnessFileAction = "create" | "update" | "unchanged" | "remove";

export type HostAssetStatus = "available" | "unavailable";
export type HostAssetKind = "plugin" | "extension" | "skill" | "provider" | "package" | "runtime";
export interface HostAssetResolution {
  id: string;
  host: SupportedHarness | "system";
  kind: HostAssetKind;
  status: HostAssetStatus;
  path?: string;
  reason?: string;
}

export interface HarnessFilePlan {
  path: string;
  action: HarnessFileAction;
  /** Path of the backup written before an existing file changes. */
  backupPath?: string;
  /** Sorted, human-readable changed key paths (`+` added, `-` removed, `~` changed). */
  diff: string[];
}

export interface HarnessInstallReport {
  harness: SupportedHarness;
  /** True when config for this harness exists on the machine. */
  detected: boolean;
  /** True when files were (or, for a dry run, would be) written. */
  installed: boolean;
  files: HarnessFilePlan[];
  /** Non-fatal advisory (for example a literal key written to a project file). */
  warnings: string[];
  skippedReason?: string;
  /** Post-install smoke result (Hermes imports the copied provider cleanly). */
  smoke?: HarnessSmokeResult;
  status?: HostAssetStatus;
  reason?: string;
  assets?: HostAssetResolution[];
  drift?: string[];
}

type JsonObject = Record<string, unknown>;
const UNSAFE_KEYS = new Set(["__proto__", "constructor", "prototype"]);

type PreparedHostOp =
  | {
      kind: "write";
      path: string;
      existed: boolean;
      previous: string;
      nextText: string;
      mode?: number;
      backupPath?: string;
    }
  | {
      kind: "remove";
      path: string;
      previous: string;
      backupPath?: string;
    }
  | {
      kind: "chmod";
      path: string;
      mode: number;
    };

interface ActiveHostTransaction {
  ops: PreparedHostOp[];
}

let activeTransaction: ActiveHostTransaction | null = null;

function commitPreparedOperations(ops: PreparedHostOp[]): void {
  const applied: PreparedHostOp[] = [];
  try {
    for (const op of ops) {
      if (op.kind === "write") {
        if (op.existed && op.backupPath !== undefined) {
          atomicWriteBackup(op.backupPath, op.previous);
        }
        atomicWriteFile(op.path, op.nextText, op.mode !== undefined ? { mode: op.mode } : {});
      } else if (op.kind === "remove") {
        if (op.backupPath !== undefined) {
          atomicWriteBackup(op.backupPath, op.previous);
        }
        atomicRemoveFile(op.path);
      } else {
        chmodSync(op.path, op.mode);
      }
      applied.push(op);
    }
  } catch (error) {
    for (let index = applied.length - 1; index >= 0; index -= 1) {
      const op = applied[index];
      if (!op) continue;
      try {
        if (op.kind === "chmod") continue;
        if (op.kind === "remove") {
          atomicWriteFile(op.path, op.previous, { preserveExistingMode: false });
        } else if (op.existed) {
          atomicWriteFile(op.path, op.previous, {
            ...(op.mode !== undefined ? { mode: op.mode } : {}),
          });
        } else {
          atomicRemoveFile(op.path);
        }
      } catch {
        /* best-effort rollback */
      }
    }
    throw error;
  }
}

function withHostTransaction<T>(fn: () => T): T {
  if (activeTransaction !== null) return fn();
  const transaction: ActiveHostTransaction = { ops: [] };
  activeTransaction = transaction;
  let result: T;
  try {
    result = fn();
  } catch (error) {
    activeTransaction = null;
    throw error;
  }
  try {
    commitPreparedOperations(transaction.ops);
  } finally {
    activeTransaction = null;
  }
  return result;
}

// ---------------------------------------------------------------------------
// public API
// ---------------------------------------------------------------------------

/**
 * Install Cortex wiring for one harness, or for every harness detected on the
 * machine (`"all"`).
 */
export function installHarness(
  target: InstallTarget,
  options: HarnessInstallOptions = {},
): HarnessInstallReport[] {
  const harnesses = resolveTargets(target);
  const paths = resolvePaths(options);
  const config = resolveConfig(options);

  if (target !== "all") {
    const harness = harnesses[0] as RuntimeHarness;
    const extras: InstallExtras = {};
    const files = withHostTransaction(() => installOne(harness, paths, config, extras));
    return [
      {
        harness: harness as SupportedHarness,
        detected: detectAtPaths(harness, paths),
        installed: extras.installed !== false,
        files,
        warnings: apiKeyWarnings(harness as SupportedHarness, paths, config),
        ...(extras.smoke !== undefined ? { smoke: extras.smoke } : {}),
        ...(extras.status !== undefined ? { status: extras.status } : {}),
        ...(extras.reason !== undefined ? { reason: extras.reason } : {}),
        ...(extras.assets !== undefined ? { assets: extras.assets } : {}),
      },
    ];
  }

  return withHostTransaction(() =>
    SUPPORTED_HARNESSES.map((harness) => {
      const detected = detectAtPaths(harness, paths);
      if (!detected) {
        return {
          harness,
          detected: false,
          installed: false,
          files: [],
          warnings: [],
          skippedReason: "not detected on this machine",
        };
      }
      const extras: InstallExtras = {};
      const files = installOne(harness, paths, config, extras);
      return {
        harness,
        detected: true,
        installed: extras.installed !== false,
        files,
        warnings: apiKeyWarnings(harness, paths, config),
        ...(extras.smoke !== undefined ? { smoke: extras.smoke } : {}),
        ...(extras.status !== undefined ? { status: extras.status } : {}),
        ...(extras.reason !== undefined ? { reason: extras.reason } : {}),
        ...(extras.assets !== undefined ? { assets: extras.assets } : {}),
      };
    }),
  );
}

/** Remove only Cortex-owned entries for one harness, or every detected one. */
export function uninstallHarness(
  target: InstallTarget,
  options: HarnessInstallOptions = {},
): HarnessInstallReport[] {
  const harnesses = resolveTargets(target);
  const paths = resolvePaths(options);
  const config = resolveConfig(options);

  if (target !== "all") {
    const harness = harnesses[0] as RuntimeHarness;
    const uninstallExtras: { drift?: string[] } = {};
    return [
      {
        harness: harness as SupportedHarness,
        detected: detectAtPaths(harness, paths),
        installed: true,
        files: withHostTransaction(() => uninstallOne(harness, paths, config, uninstallExtras)),
        warnings: [],
        ...(uninstallExtras.drift !== undefined && uninstallExtras.drift.length > 0
          ? { drift: uninstallExtras.drift }
          : {}),
      },
    ];
  }

  return withHostTransaction(() =>
    SUPPORTED_HARNESSES.map((harness) => {
      const detected = detectAtPaths(harness, paths);
      if (!detected) {
        return {
          harness,
          detected: false,
          installed: false,
          files: [],
          warnings: [],
          skippedReason: "not detected on this machine",
        };
      }
      const uninstallExtras: { drift?: string[] } = {};
      const files = uninstallOne(harness, paths, config, uninstallExtras);
      return {
        harness,
        detected: true,
        installed: true,
        files,
        warnings: [],
        ...(uninstallExtras.drift !== undefined && uninstallExtras.drift.length > 0
          ? { drift: uninstallExtras.drift }
          : {}),
      };
    }),
  );
}

/** True when configuration for the harness exists under the resolved paths. */
export function detectHarness(
  harness: SupportedHarness,
  options: HarnessInstallOptions = {},
): boolean {
  return detectAtPaths(harness, resolvePaths(options));
}

// ---------------------------------------------------------------------------
// paths and config
// ---------------------------------------------------------------------------

interface HarnessPaths {
  home: string;
  project: string;
  claudeSettings: string;
  claudeMcp: string;
  opencodeProject: string;
  opencodeUser: string;
  openclaw: string;
  piSettings: string;
  piMcp: string;
  piContinuity: string;
  hermesHome: string;
  hermesSidecar: string;
  hermesPluginDir: string;
  codexConfig: string;
}

interface ResolvedConfig {
  baseUrl: string;
  mcpUrl: string;
  scopeId: string;
  /** True only when the operator passed a non-empty `--scope` / `scopeId`. */
  scopeExplicit: boolean;
  apiKey?: string;
  dryRun: boolean;
  continuity: boolean;
  continuityTaskKey?: string;
  continuityRecipient?: string;
  continuityCursorPath?: string;
  stopCheckpoint: boolean;
  requireGrant?: boolean;
}

function resolveTargets(target: InstallTarget | string): RuntimeHarness[] {
  if (target === "all") return [...SUPPORTED_HARNESSES];
  if (target === "codex") return ["codex"];
  if (!isSupportedHarness(target)) {
    throw new Error(
      `unknown harness "${String(target)}" (expected one of ${SUPPORTED_HARNESSES.join(", ")}, or "all")`,
    );
  }
  return [target];
}

function isSupportedHarness(value: unknown): value is SupportedHarness {
  return typeof value === "string" && (SUPPORTED_HARNESSES as readonly string[]).includes(value);
}

function resolvePaths(options: HarnessInstallOptions): HarnessPaths {
  const home = resolve(options.homeDir ?? homedir());
  const project = resolve(options.projectDir ?? process.cwd());
  const hermesHome = resolveHermesHome(home, options);
  return {
    home,
    project,
    claudeSettings: join(home, ".claude", "settings.json"),
    claudeMcp: join(project, ".mcp.json"),
    opencodeProject: join(project, "opencode.json"),
    opencodeUser: join(home, ".config", "opencode", "opencode.json"),
    openclaw: join(home, ".openclaw", "openclaw.json"),
    piSettings: join(project, ".pi", "settings.json"),
    piMcp: join(project, ".pi", "mcp.json"),
    piContinuity: join(home, ".cortex", "pi-continuity.json"),
    hermesHome,
    hermesSidecar: join(hermesHome, "cortex.json"),
    hermesPluginDir: join(hermesHome, "plugins", "cortex"),
    codexConfig: join(home, ".codex", "config.toml"),
  };
}

/**
 * Where Hermes keeps its profile. Hermes honours its own `HERMES_HOME`
 * environment variable, so an isolated or multi-profile Hermes install must be
 * wired there instead of `$HOME/.hermes`.
 *
 * Precedence:
 * 1. an explicit `options.hermesHome`;
 * 2. ambient `process.env.HERMES_HOME` — only when the caller did not pin a
 *    hermetic `homeDir`, so tests and scripts passing `homeDir` stay isolated
 *    from the machine's environment while a real `HERMES_HOME=/custom cortex
 *    install hermes` run automatically targets `$HERMES_HOME`;
 * 3. `<home>/.hermes`.
 *
 * Values are `~`-expanded like Hermes itself does (`Path.expanduser`) and like
 * `identity.ts` does: against `home`, which is `homedir()` in a real run.
 */
function resolveHermesHome(home: string, options: HarnessInstallOptions): string {
  if (options.hermesHome !== undefined && options.hermesHome.trim().length > 0) {
    return resolve(expandHome(options.hermesHome.trim(), home));
  }
  const ambient = process.env.HERMES_HOME;
  if (
    options.homeDir === undefined &&
    ambient !== undefined &&
    ambient.trim().length > 0
  ) {
    return resolve(expandHome(ambient.trim(), home));
  }
  return join(home, ".hermes");
}

/** Expand a leading `~` / `~/` against `homeDir`; other paths pass through. */
function expandHome(raw: string, homeDir: string): string {
  if (raw === "~") return homeDir;
  if (raw.startsWith("~/") || raw.startsWith("~\\")) return join(homeDir, raw.slice(2));
  return raw;
}

function resolveConfig(options: HarnessInstallOptions): ResolvedConfig {
  const raw = (options.cortexUrl ?? CORTEX_DEFAULT_BASE_URL).trim();
  const baseUrl = raw.replace(/\/+$/u, "").replace(/\/mcp$/u, "");
  if (!/^https?:\/\/[^\s]+$/u.test(baseUrl)) {
    throw new Error(`cortexUrl must be an http(s) URL, got "${raw}"`);
  }
  const explicitScope = options.scopeId?.trim();
  return {
    baseUrl,
    mcpUrl: `${baseUrl}/mcp`,
    scopeId: explicitScope && explicitScope.length > 0 ? explicitScope : CORTEX_DEFAULT_SCOPE,
    scopeExplicit: Boolean(explicitScope && explicitScope.length > 0),
    ...(options.apiKey !== undefined ? { apiKey: options.apiKey } : {}),
    dryRun: options.dryRun ?? false,
    continuity: options.continuity === true,
    ...(options.continuityTaskKey !== undefined && options.continuityTaskKey.trim().length > 0
      ? { continuityTaskKey: options.continuityTaskKey.trim() }
      : {}),
    ...(options.continuityRecipient !== undefined && options.continuityRecipient.trim().length > 0
      ? { continuityRecipient: options.continuityRecipient.trim() }
      : {}),
    ...(options.continuityCursorPath !== undefined && options.continuityCursorPath.trim().length > 0
      ? { continuityCursorPath: options.continuityCursorPath.trim() }
      : {}),
    stopCheckpoint: options.stopCheckpoint === true,
    ...(options.requireGrant !== undefined ? { requireGrant: options.requireGrant } : {}),
  };
}

function detectAtPaths(harness: RuntimeHarness, paths: HarnessPaths): boolean {
  switch (harness) {
    case "claude-code":
      return (
        existsSync(join(paths.home, ".claude")) ||
        existsSync(join(paths.project, ".claude")) ||
        existsSync(paths.claudeMcp)
      );
    case "opencode":
      return (
        existsSync(join(paths.project, ".opencode")) ||
        existsSync(paths.opencodeProject) ||
        existsSync(join(paths.home, ".config", "opencode")) ||
        existsSync(join(paths.home, ".opencode"))
      );
    case "openclaw":
      return existsSync(join(paths.home, ".openclaw"));
    case "pi":
      return (
        existsSync(join(paths.project, ".pi")) ||
        existsSync(join(paths.home, ".pi")) ||
        hasPiManifest(join(paths.project, "package.json"))
      );
    case "hermes":
      return existsSync(paths.hermesHome);
    case "codex":
      return existsSync(join(paths.home, ".codex")) || existsSync(paths.codexConfig);
  }
}

// ---------------------------------------------------------------------------
// install
// ---------------------------------------------------------------------------

interface InstallExtras {
  smoke?: HarnessSmokeResult;
  installed?: boolean;
  status?: HostAssetStatus;
  reason?: string;
  assets?: HostAssetResolution[];
}

function installOne(
  harness: RuntimeHarness,
  paths: HarnessPaths,
  config: ResolvedConfig,
  extras?: InstallExtras,
): HarnessFilePlan[] {
  switch (harness) {
    case "claude-code":
      return installClaudeCode(paths, config, extras);
    case "opencode":
      return installOpenCode(paths, config, extras);
    case "openclaw":
      return installOpenClaw(paths, config, extras);
    case "pi":
      return installPi(paths, config, extras);
    case "hermes":
      return installHermes(paths, config, extras);
    case "codex":
      return installCodex(paths, config, extras);
  }
}

// ---------------------------------------------------------------------------
// installed host asset resolution
// ---------------------------------------------------------------------------

function fileReadable(path: string): boolean {
  try {
    const stats = statSync(path);
    if (!stats.isFile()) return false;
    readFileSync(path);
    return true;
  } catch {
    return false;
  }
}

/** Walk up from `startDir` to the nearest `@mocaos/cortex` package root. */
export function resolveInstalledPackageRoot(
  startDir = dirname(fileURLToPath(import.meta.url)),
): string {
  let current = resolve(startDir);
  for (;;) {
    const manifest = join(current, "package.json");
    if (existsSync(manifest)) {
      try {
        const parsed = JSON.parse(readFileSync(manifest, "utf8")) as { name?: unknown };
        if (parsed.name === "@mocaos/cortex") return current;
      } catch {
        /* keep walking */
      }
      return current;
    }
    const parent = dirname(current);
    if (parent === current) return resolve(startDir);
    current = parent;
  }
}

function resolvePackageFromRoot(specifier: string, packageRoot: string): string | undefined {
  try {
    const req = createRequire(join(packageRoot, "package.json"));
    const entry = req.resolve(specifier);
    if (fileReadable(entry)) return realpathSync(entry);
    return undefined;
  } catch {
    return undefined;
  }
}

export function resolveHostAssets(
  host: SupportedHarness,
  packageRoot = resolveInstalledPackageRoot(),
): HostAssetResolution[] {
  const assets: HostAssetResolution[] = [];
  const unavailable = (
    id: string,
    kind: HostAssetKind,
    candidate: string,
    detail: string,
  ): HostAssetResolution => ({
    id,
    host,
    kind,
    status: "unavailable",
    path: candidate,
    reason: `host asset unavailable: ${id}: ${candidate} (${detail})`,
  });
  const available = (id: string, kind: HostAssetKind, path: string): HostAssetResolution => ({
    id,
    host,
    kind,
    status: "available",
    path,
  });
  const rootSkills = join(packageRoot, "skills");
  if (host === "claude-code") {
    const cli = join(packageRoot, "dist", "cortex.js");
    const src = join(packageRoot, "dist", "bin.js");
    const srcTs = join(packageRoot, "src", "bin.ts");
    const found = [cli, src, srcTs].find((candidate) => fileReadable(candidate));
    assets.push(
      found !== undefined
        ? available("cli-executable", "runtime", found)
        : unavailable("cli-executable", "runtime", cli, "CLI entrypoint missing"),
    );
  } else if (host === "opencode") {
    const bundled = join(packageRoot, "adapters", "opencode", "dist", "index.js");
    const resolved = fileReadable(bundled)
      ? bundled
      : resolvePackageFromRoot("@mocaos/cortex-opencode", packageRoot);
    assets.push(
      resolved !== undefined
        ? available("opencode-plugin", "plugin", resolved)
        : unavailable("opencode-plugin", "plugin", bundled, "opencode plugin entry missing"),
    );
    const skill = join(rootSkills, "cortex", "SKILL.md");
    const fallbackSkill = join(packageRoot, "skills", "opencode", "SKILL.md");
    if (fileReadable(skill) || fileReadable(fallbackSkill)) {
      assets.push(available("opencode-skill", "skill", fileReadable(skill) ? rootSkills : join(packageRoot, "skills", "opencode")));
    } else {
      assets.push(unavailable("opencode-skill", "skill", skill, "opencode skill missing"));
    }
  } else if (host === "openclaw") {
    const skill = join(rootSkills, "openclaw", "SKILL.md");
    assets.push(
      fileReadable(skill)
        ? available("openclaw-skill", "skill", skill)
        : unavailable("openclaw-skill", "skill", skill, "openclaw skill missing"),
    );
  } else if (host === "pi") {
    const bundled = join(packageRoot, "adapters", "pi", "dist", "index.js");
    let resolved: string | undefined = fileReadable(bundled) ? bundled : undefined;
    if (resolved === undefined) {
      const pkgEntry = resolvePackageFromRoot("@mocaos/cortex-pi", packageRoot);
      if (pkgEntry !== undefined) {
        try {
          const pkgDir = resolveInstalledPackageRoot(dirname(pkgEntry));
          const manifest = JSON.parse(readFileSync(join(pkgDir, "package.json"), "utf8")) as {
            pi?: { extensions?: unknown };
          };
          const exts = Array.isArray(manifest.pi?.extensions)
            ? manifest.pi.extensions.filter((entry): entry is string => typeof entry === "string")
            : [];
          for (const ext of exts) {
            const candidate = resolve(pkgDir, ext);
            if (fileReadable(candidate)) {
              resolved = candidate;
              break;
            }
          }
        } catch {
          /* fall through unavailable */
        }
      }
    }
    assets.push(
      resolved !== undefined
        ? available("pi-extension", "extension", resolved)
        : unavailable("pi-extension", "extension", bundled, "pi extension entry missing"),
    );
  } else if (host === "hermes") {
    const sourceDir = hermesProviderSourceDir(packageRoot);
    const missing = HERMES_PROVIDER_FILES.filter((file) => !fileReadable(join(sourceDir, file)));
    if (missing.length === 0) {
      assets.push(available("hermes-provider", "provider", sourceDir));
    } else {
      const first = join(sourceDir, missing[0] as string);
      assets.push(unavailable("hermes-provider", "provider", first, `missing files: ${missing.join(", ")}`));
    }
  }
  return assets;
}

/**
 * Local store path aligned with `resolveUnifiedCortexTarget`: env
 * `CORTEX_DB` / `CORTEX_DB_PATH` / `CORTEX_DATA_DIR` > `$HOME/.cortex/cortex.db`.
 */
function resolveInstallerLocalDbPath(paths: HarnessPaths): string {
  const env = process.env;
  const home = paths.home;
  const expand = (raw: string): string => {
    const value = raw.trim();
    if (value === "~") return home;
    if (value.startsWith("~/") || value.startsWith("~\\")) return join(home, value.slice(2));
    return value;
  };
  const rawDb = env.CORTEX_DB?.trim() || env.CORTEX_DB_PATH?.trim();
  if (rawDb !== undefined && rawDb.length > 0) return resolve(paths.project, expand(rawDb));
  const envDir = env.CORTEX_DATA_DIR?.trim();
  if (envDir !== undefined && envDir.length > 0) {
    return join(resolve(paths.project, expand(envDir)), "cortex.db");
  }
  return join(home, ".cortex", "cortex.db");
}

function localMcpTarget(harness: "claude-code" | "opencode" | "openclaw" | "pi", paths: HarnessPaths, config: ResolvedConfig) {
  const options = {
    dbPath: resolveInstallerLocalDbPath(paths),
    scopeId: config.scopeId,
    homeDir: paths.home,
    cwd: paths.project,
    env: { HOME: paths.home },
    ...(config.apiKey !== undefined ? { apiKey: config.apiKey } : {}),
  };
  return buildHarnessMcpTargetConfig(harness, options);
}

function installClaudeCode(paths: HarnessPaths, config: ResolvedConfig, extras?: InstallExtras): HarnessFilePlan[] {
  if (extras) {
    extras.assets = resolveHostAssets("claude-code");
    extras.status = extras.assets.every((asset) => asset.status === "available") ? "available" : "unavailable";
  }
  const mcp = readJson(paths.claudeMcp);
  const mcpNext = mergeJson(mcp, {
    mcpServers: {
      cortex: {
        type: "http",
        url: config.mcpUrl,
        headers: { "X-API-Key": config.apiKey ?? "${CORTEX_API_KEY}" },
        timeout: 600_000,
      },
      "cortex-local": localMcpTarget("claude-code", paths, config),
    },
  });

  const settings = readJson(paths.claudeSettings);
  const settingsNext = { ...settings, hooks: mergeClaudeHooks(settings, config) };

  return [
    commitJson(paths.claudeMcp, mcpNext, config.dryRun),
    commitJson(paths.claudeSettings, settingsNext, config.dryRun),
  ];
}

interface CortexHookCommand {
  type: "command";
  command: string;
  timeout: number;
}

interface CortexHookGroup {
  matcher?: string;
  managedBy?: string;
  hooks: CortexHookCommand[];
}

function mergeClaudeHooks(settings: JsonObject, config: ResolvedConfig): JsonObject {
  const existing = isJsonObject(settings.hooks) ? cloneJson(settings.hooks) : {};
  for (const [event, group] of Object.entries(claudeHookGroups(config))) {
    const current = Array.isArray(existing[event]) ? (existing[event] as unknown[]) : [];
    const next: unknown[] = [];
    for (const entry of current) {
      if (!isJsonObject(entry) || !Array.isArray(entry.hooks)) {
        next.push(entry);
        continue;
      }
      const hooks = entry.hooks as unknown[];
      const matches = hooks.map((hook) => isCortexHookObject(hook));
      if (!matches.some(Boolean)) {
        next.push(entry);
        continue;
      }
      const hasMarker =
        entry["managedBy"] === CORTEX_MANAGED_MARKER || entry["cortexManaged"] === true;
      if (hasMarker && matches.every(Boolean)) continue;
      const remaining = hooks.filter((_, index) => !matches[index]);
      if (remaining.length === 0) continue;
      next.push({ ...entry, hooks: remaining });
    }
    existing[event] = [...next, group];
  }
  return existing;
}

// Portable hook generators mirroring `@mocaos/cortex-claude-code`: JSON and
// SHA-256 come from `node` (or `bun`), never external `jq` / `sha256sum`.
function portableRuntimePrelude(exitCode: 0 | 2): string {
  return (
    `J=node; command -v node >/dev/null 2>&1 || J=bun; ` +
    `command -v "$J" >/dev/null 2>&1 || exit ${exitCode};`
  );
}

function jsonStringFieldScript(field: string): string {
  return (
    `let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{` +
    `const j=JSON.parse(s);const v=j&&j[${JSON.stringify(field)}];` +
    `if(typeof v==="string")process.stdout.write(v)}catch{}})`
  );
}

function portableExtractor(field: string): string {
  const script = `${portableRuntimePrelude(0)} "$J" -e ${shellQuote(jsonStringFieldScript(field))}`;
  return `sh -c ${shellQuote(script)}`;
}

function claudeHookGroups(config: ResolvedConfig): Record<string, CortexHookGroup> {
  const scope = shellQuote(config.scopeId);
  const recallBrief =
    `J=node; command -v node >/dev/null 2>&1 || J=bun; command -v $J >/dev/null 2>&1 || exit 0; ` +
    `cortex recall --json --query 'project standing brief' --scope ${scope}` +
    ` --k 5 --max-tokens 1200 2>/dev/null || true`;
  const promptScript = [
    portableRuntimePrelude(0),
    "in=$(cat);",
    `q=$(printf %s "$in" | "$J" -e ${shellQuote(jsonStringFieldScript("prompt"))});`,
    `[ -z "$q" ] && exit 0;`,
    `cortex recall --json --query "$q" --scope ${scope} --k 5 --max-tokens 1200 2>/dev/null | "$J" -e ${shellQuote(jsonStringFieldScript("fencedContext"))};`,
    "exit 0",
  ].join(" ");
  const promptRecall = `sh -c ${shellQuote(promptScript)}`;
  const digestScript =
    'const fs=require("fs"),c=require("crypto");' +
    'process.stdout.write(c.createHash("sha256").update(fs.readFileSync(process.argv[1])).digest("hex"))';
  const preCompactScript = [
    portableRuntimePrelude(2),
    "in=$(cat);",
    `tp=$(printf %s "$in" | "$J" -e ${shellQuote(jsonStringFieldScript("transcript_path"))});`,
    `sid=$(printf %s "$in" | "$J" -e ${shellQuote(jsonStringFieldScript("session_id"))});`,
    `trg=$(printf %s "$in" | "$J" -e ${shellQuote(jsonStringFieldScript("trigger"))});`,
    `[ -n "$tp" ] && [ -f "$tp" ] || exit 2;`,
    `ck=$("$J" -e ${shellQuote(digestScript)} "$tp") || exit 2;`,
    `cortex record "$(cat "$tp")" --source-class claude_code_compaction_checkpoint` +
      ` --source-uri "claude-code:session:$sid"` +
      ` --idempotency-key "claude-code-precompact:$sid:$ck"` +
      ` --metadata "{\\"hook\\":\\"PreCompact\\",\\"trigger\\":\\"$trg\\"}"` +
      ` --scope ${scope} --json || exit 2`,
  ].join(" ");
  const preCompact = `sh -c ${shellQuote(preCompactScript)}`;
  const stopScript = [
    "/* cortex record --json: refs-only bounded Stop checkpoint */",
    'let s="";',
    'process.stdin.on("data",d=>s+=d).on("end",()=>{',
    "let j={};try{j=JSON.parse(s)||{}}catch{}",
    'const fs=require("fs"),crypto=require("crypto"),cp=require("child_process");',
    'const sid=typeof j.session_id==="string"?j.session_id.trim().slice(0,200):"";',
    'const tp=typeof j.transcript_path==="string"?j.transcript_path.trim().slice(0,1024):"";',
    "if(!sid&&!tp)return;",
    'let ck="";',
    'if(tp){try{ck=crypto.createHash("sha256").update(fs.readFileSync(tp)).digest("hex")}catch{}}',
    'if(!ck){try{ck=crypto.createHash("sha256").update(sid+"\\n"+tp).digest("hex")}catch{}}',
    'const ref={hook:"Stop",session_id:sid,transcript_path:tp,transcript_sha256:ck};',
    "const content=JSON.stringify(ref).slice(0,1024);",
    `const args=["record",content,"--source-class","claude_code_session_checkpoint",` +
      `"--source-uri","claude-code:session:"+sid,` +
      `"--idempotency-key","claude-code-stop:"+sid+":"+ck,` +
      `"--metadata",JSON.stringify({hook:"Stop",refsOnly:true}),"--scope",${JSON.stringify(config.scopeId)},"--json"];`,
    `try{cp.spawnSync("cortex",args,{stdio:["ignore","ignore","ignore"],timeout:29500})}catch{}`,
    "});",
  ].join("");
  const stopCheckpoint = `sh -c ${shellQuote(
    `${portableRuntimePrelude(0)} exec "$J" -e ${shellQuote(stopScript)}`,
  )}`;

  const groups: Record<string, CortexHookGroup> = {
    SessionStart: {
      matcher: "startup|resume|clear|compact",
      managedBy: CORTEX_MANAGED_MARKER,
      hooks: [{ type: "command", command: recallBrief, timeout: 20 }],
    },
    UserPromptSubmit: {
      managedBy: CORTEX_MANAGED_MARKER,
      hooks: [{ type: "command", command: promptRecall, timeout: 10 }],
    },
    PreCompact: {
      matcher: "manual|auto",
      managedBy: CORTEX_MANAGED_MARKER,
      hooks: [{ type: "command", command: preCompact, timeout: 120 }],
    },
  };
  if (config.stopCheckpoint) {
    groups.Stop = {
      managedBy: CORTEX_MANAGED_MARKER,
      hooks: [{ type: "command", command: stopCheckpoint, timeout: 30 }],
    };
  }
  return groups;
}

const CORTEX_PREACTION_MARKER = "preaction check --envelope";

function isCortexPreToolUseHook(value: unknown): boolean {
  if (!isJsonObject(value)) return false;
  if (value.type !== "command" || typeof value.command !== "string") return false;
  return value.command.includes(CORTEX_PREACTION_MARKER);
}

function isCortexHookObject(value: unknown): boolean {
  if (!isJsonObject(value) || value.type !== "command" || typeof value.command !== "string") {
    return false;
  }
  const command = value.command;
  if (isCortexPreToolUseHook(value)) return true;
  if (command.includes("cannot") || command.includes("failed yesterday")) return false;
  if (command.includes("cortex recall")) {
    if (command.includes("project standing brief")) return true;
    if (/--query\s+["']?(?:prompt|\$q|\$\{?prompt\b)/u.test(command)) return true;
  }
  if (command.includes("cortex record")) {
    if (
      command.includes("claude_code_compaction_checkpoint") ||
      command.includes("claude_code_session_checkpoint") ||
      command.includes("session_checkpoint")
    ) {
      return true;
    }
  }
  return false;
}

function isCortexHookGroup(value: unknown): boolean {
  if (!isJsonObject(value)) return false;
  const hooks = value.hooks;
  if (!Array.isArray(hooks) || hooks.length === 0) return false;
  return hooks.every(isCortexHookObject);
}

function installOpenCode(paths: HarnessPaths, config: ResolvedConfig, extras?: InstallExtras): HarnessFilePlan[] {
  if (extras) {
    extras.assets = resolveHostAssets("opencode");
    extras.status = extras.assets.every((asset) => asset.status === "available") ? "available" : "unavailable";
  }
  const existing = readJson(paths.opencodeProject);
  const merged = mergeJson(existing, {
    $schema: typeof existing.$schema === "string" ? existing.$schema : "https://opencode.ai/config.json",
    mcp: {
      servers: {
        cortex: {
          type: "remote",
          url: config.mcpUrl,
          oauth: false,
          headers: { "X-API-Key": config.apiKey ?? "{env:CORTEX_API_KEY}" },
          codemode: false,
          timeout: 60_000,
        },
        "cortex-local": localMcpTarget("opencode", paths, config),
      },
    },
  });
  // OpenCode V2 reads `plugins`; migrate a legacy V1 `plugin` array without
  // losing user entries and write the Cortex package exactly once.
  const legacyPlugins = Array.isArray(existing.plugin)
    ? existing.plugin.filter((entry): entry is string => typeof entry === "string")
    : [];
  const currentPlugins = Array.isArray(existing.plugins)
    ? existing.plugins.filter((entry): entry is string => typeof entry === "string")
    : [];
  merged.plugins = unionStrings([...legacyPlugins, ...currentPlugins], [
    CORTEX_OPENCODE_PLUGIN,
  ]);
  if (Array.isArray(existing.plugin)) delete merged.plugin;
  merged.skills = unionStrings(existing.skills, [".opencode/skills"]);

  return [commitJson(paths.opencodeProject, merged, config.dryRun)];
}

function installOpenClaw(paths: HarnessPaths, config: ResolvedConfig, extras?: InstallExtras): HarnessFilePlan[] {
  if (extras) {
    extras.assets = resolveHostAssets("openclaw");
    extras.status = extras.assets.every((asset) => asset.status === "available") ? "available" : "unavailable";
  }
  const existing = readJson(paths.openclaw);
  const patch: JsonObject = {
    mcp: {
      servers: {
        cortex: {
          transport: "streamable-http",
          url: config.mcpUrl,
          headers: { "X-API-Key": config.apiKey ?? "${CORTEX_API_KEY}" },
          requestTimeoutMs: 60_000,
          connectionTimeoutMs: 15_000,
        },
        "cortex-local": localMcpTarget("openclaw", paths, config),
      },
    },
    skills: {
      entries: {
        cortex: {
          enabled: true,
          env: {
            CORTEX_URL: config.baseUrl,
            CORTEX_API_KEY: config.apiKey ?? "${CORTEX_API_KEY}",
            CORTEX_SCOPE: config.scopeId,
          },
        },
      },
    },
  };

  return [commitJson(paths.openclaw, mergeJson(existing, patch), config.dryRun)];
}

function installPi(paths: HarnessPaths, config: ResolvedConfig, extras?: InstallExtras): HarnessFilePlan[] {
  if (extras) {
    extras.assets = resolveHostAssets("pi");
    extras.status = extras.assets.every((asset) => asset.status === "available") ? "available" : "unavailable";
  }
  const settings = readJson(paths.piSettings);
  const settingsNext: JsonObject = {
    ...settings,
    extensions: unionStrings(settings.extensions, [CORTEX_PI_EXTENSION]),
  };

  const mcp = readJson(paths.piMcp);
  const mcpNext = mergeJson(mcp, {
    mcpServers: {
      cortex: {
        url: config.mcpUrl,
        headers: { "X-API-Key": config.apiKey ?? "${CORTEX_API_KEY}" },
        exposure: "direct",
        timeout: 60,
      },
      "cortex-local": localMcpTarget("pi", paths, config),
    },
  });

  const plans = [
    commitJson(paths.piSettings, settingsNext, config.dryRun),
    commitJson(paths.piMcp, mcpNext, config.dryRun),
  ];
  if (config.continuity === true) {
    const continuity = readJson(paths.piContinuity);
    const patch: JsonObject = {
      enabled: true,
      daemonUrl: config.baseUrl,
      scopeId:
        config.scopeId === "private" || config.scopeId.length === 0
          ? DEFAULT_PRIVATE_SCOPE_ID
          : config.scopeId,
    };
    if (config.apiKey !== undefined) {
      patch.apiKey = config.apiKey;
      patch.scopedKey = config.apiKey;
    }
    if (config.continuityTaskKey !== undefined) {
      patch.taskKey = config.continuityTaskKey;
    }
    if (config.continuityRecipient !== undefined) {
      patch.recipient = config.continuityRecipient;
    }
    if (config.continuityCursorPath !== undefined) {
      patch.cursorPath = resolve(paths.home, config.continuityCursorPath);
    }
    plans.push(
      commitJson(
        paths.piContinuity,
        mergeJson(continuity, patch),
        config.dryRun,
        0o600,
      ),
    );
  }
  return plans;
}

function isWithinDir(parent: string, child: string): boolean {
  const rel = relative(parent, child);
  return rel.length > 0 && !rel.startsWith("..") && !isAbsolute(rel);
}

/**
 * Recognized monorepo source-checkout Hermes adapter location:
 * `<workspace>/packages/cli/src/...` -> `<workspace>/packages/adapters/hermes`.
 * Returns undefined outside that exact layout so an installed package can never
 * escape its own root into an unrelated sibling `adapters/` directory.
 */
function workspaceHermesProviderDir(moduleDir: string): string | undefined {
  const cliDir = resolve(moduleDir, "..");
  const packagesDir = resolve(moduleDir, "..", "..");
  if (basename(cliDir) !== "cli" || basename(packagesDir) !== "packages") return undefined;
  const candidate = resolve(packagesDir, "adapters", "hermes");
  if (!isWithinDir(packagesDir, candidate)) return undefined;
  return candidate;
}

export function hermesProviderSourceDir(packageRoot?: string): string {
  const here = dirname(fileURLToPath(import.meta.url));
  const workspaceCandidate = workspaceHermesProviderDir(here);
  const packageCandidates: string[] = [];
  if (packageRoot !== undefined) {
    packageCandidates.push(resolve(resolve(packageRoot), "adapters", "hermes"));
  }
  // Installed package root discovered from this module (or module-relative
  // `<pkg>/adapters/hermes` layout) — always contained in the package root.
  const installedRoot = resolveInstalledPackageRoot(here);
  const installedCandidate = join(installedRoot, "adapters", "hermes");
  if (isWithinDir(installedRoot, installedCandidate) && !packageCandidates.includes(installedCandidate)) {
    packageCandidates.push(installedCandidate);
  }
  const candidates = workspaceCandidate !== undefined
    ? [...packageCandidates, workspaceCandidate]
    : packageCandidates;
  for (const candidate of candidates) {
    if (existsSync(join(candidate, "__init__.py"))) return candidate;
  }
  // When running from a source checkout, diagnose the workspace adapter
  // directory; otherwise report the installed package's adapter directory.
  if (packageRoot === undefined && workspaceCandidate !== undefined) return workspaceCandidate;
  return candidates[0] ?? join(installedRoot, "adapters", "hermes");
}

/**
 * Compile every `.py` file under `pluginDir` with `py_compile` (into a
 * temporary `.pyc` directory so `pluginDir` stays clean) and import the
 * installed Hermes provider + sibling modules in a clean Python process
 * (stdlib only). Returns exact `SyntaxError: <file>:<line>: <msg>` details on
 * failure so broken local edits never look like "Plugin: NOT installed".
 */
export function smokeCheckHermesPlugin(
  pluginDir: string,
): HarnessSmokeResult {
  const missing = HERMES_PROVIDER_FILES.filter((file) => !existsSync(join(pluginDir, file)));
  if (missing.length > 0) {
    const missingPaths = missing.map((file) => join(pluginDir, file));
    const detail = `unavailable: missing plugin assets ${missingPaths.join(", ")}`;
    return { ok: false, detail, compiled: false, imported: false, error: detail };
  }
  const parent = dirname(pluginDir);
  const moduleName = basename(pluginDir);
  const script = [
    "import importlib, json, os, pathlib, py_compile, sys, tempfile",
    `plugin_dir = pathlib.Path(${JSON.stringify(pluginDir)})`,
    `parent_dir = ${JSON.stringify(parent)}`,
    `module_name = ${JSON.stringify(moduleName)}`,
    "py_files = sorted(p for p in plugin_dir.iterdir() if p.is_file() and p.suffix == '.py')",
    "checked = [p.name for p in py_files]",
    "with tempfile.TemporaryDirectory(prefix='cortex-hermes-pyc-') as tmp:",
    "    for idx, p in enumerate(py_files):",
    "        try:",
    "            py_compile.compile(str(p), cfile=os.path.join(tmp, f'{idx}.pyc'), doraise=True)",
    "        except py_compile.PyCompileError as exc:",
    "            inner = exc.exc_value",
    "            lineno = getattr(inner, 'lineno', None)",
    "            msg = getattr(inner, 'msg', None) or str(inner) or exc.msg",
    "            loc = f'{p}:{lineno}' if lineno is not None else str(p)",
    "            err = f'{exc.exc_type_name}: {loc}: {msg}'",
    "            print(json.dumps({'ok': False, 'stage': 'py_compile', 'compiled': False, 'imported': False, 'error': err, 'files': checked}))",
    "            sys.exit(1)",
    "sys.path.insert(0, parent_dir)",
    "try:",
    "    m = importlib.import_module(module_name)",
    "    assert hasattr(m, 'CortexMemoryProvider'), 'missing CortexMemoryProvider'",
    "    assert hasattr(m, 'HermesContinuityManager'), 'missing HermesContinuityManager'",
    "    assert callable(getattr(m, 'register', None)), 'missing callable register'",
    "    for sibling in ('client', 'config_schema', 'cli', 'p58_continuity', 'p75_proof'):",
    "        importlib.import_module(f'{module_name}.{sibling}')",
    "except Exception as exc:",
    "    lineno = getattr(exc, 'lineno', None)",
    "    filename = getattr(exc, 'filename', None)",
    "    loc = f'{filename}:{lineno}: ' if filename and lineno else ''",
    "    err = f'{type(exc).__name__}: {loc}{exc}'",
    "    print(json.dumps({'ok': False, 'stage': 'import', 'compiled': True, 'imported': False, 'error': err, 'files': checked}))",
    "    sys.exit(1)",
    "version = getattr(m, '__version__', None)",
    "print(json.dumps({'ok': True, 'stage': 'ok', 'compiled': True, 'imported': True, 'version': version, 'files': checked}))",
  ].join("\n");
  const result = spawnSync("python3", ["-c", script], {
    encoding: "utf8",
    timeout: 15_000,
    env: {
      PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
      HOME: dirname(parent),
      TMPDIR: process.env.TMPDIR ?? "/tmp",
      PYTHONDONTWRITEBYTECODE: "1",
      NO_COLOR: "1",
    },
  });
  if (result.error !== undefined) {
    const code = (result.error as NodeJS.ErrnoException).code;
    const detail =
      code === "ENOENT"
        ? "unavailable: python3_unavailable"
        : `unavailable: spawn_failed:${result.error.message}`;
    return {
      ok: false,
      detail,
      compiled: false,
      imported: false,
      error: detail,
    };
  }
  const stdoutLines = (result.stdout ?? "")
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  const lastLine = stdoutLines[stdoutLines.length - 1] ?? "";
  let parsed:
    | {
        ok?: boolean;
        compiled?: boolean;
        imported?: boolean;
        version?: string | null;
        error?: string;
        files?: string[];
      }
    | undefined;
  if (lastLine.startsWith("{")) {
    try {
      parsed = JSON.parse(lastLine) as typeof parsed;
    } catch {
      parsed = undefined;
    }
  }
  if (result.status !== 0 || parsed?.ok !== true) {
    const stderr = (result.stderr ?? "").trim().replace(/\s+/gu, " ").slice(0, 240);
    const error =
      typeof parsed?.error === "string" && parsed.error.length > 0
        ? parsed.error
        : `exit_${String(result.status)}:${stderr || "no_stderr"}`;
    return {
      ok: false,
      detail: error,
      compiled: parsed?.compiled === true,
      imported: false,
      error,
      ...(Array.isArray(parsed?.files) ? { files: parsed.files } : {}),
    };
  }
  return {
    ok: true,
    detail: "provider_import_ok",
    compiled: true,
    imported: true,
    version: typeof parsed.version === "string" ? parsed.version : null,
    ...(Array.isArray(parsed.files) ? { files: parsed.files } : {}),
  };
}

function codexCortexBlocks(paths: HarnessPaths, config: ResolvedConfig): TomlCortexBlock[] {
  const local = localMcpTarget("claude-code", paths, config) as {
    command?: string;
    args?: readonly string[];
  };
  const command = typeof local.command === "string" ? local.command : "npx";
  const args = Array.isArray(local.args)
    ? [...local.args]
    : ["-y", "@mocaos/cortex-mcp", "--db", resolveInstallerLocalDbPath(paths), "--scope", config.scopeId];
  return [
    {
      header: "mcp_servers.cortex",
      lines: [
        'type = "http"',
        `url = ${JSON.stringify(config.mcpUrl)}`,
        `headers = { X-API-Key = ${JSON.stringify(config.apiKey ?? "${CORTEX_API_KEY}")} }`,
      ],
    },
    {
      header: "mcp_servers.cortex-local",
      lines: [
        `command = ${JSON.stringify(command)}`,
        `args = [${args.map((arg) => JSON.stringify(arg)).join(", ")}]`,
      ],
    },
  ];
}

function installCodex(
  paths: HarnessPaths,
  config: ResolvedConfig,
  extras?: InstallExtras,
): HarnessFilePlan[] {
  if (extras) {
    extras.assets = resolveHostAssets("pi");
  }
  const read = readTextIfPresent(paths.codexConfig, "install");
  const previous = read.text;
  const { text } = prepareTomlCortexText(
    paths.codexConfig,
    previous,
    codexCortexBlocks(paths, config),
    "install",
  );
  return [commitText(paths.codexConfig, text, config.dryRun, "update" as HarnessFileAction)];
}

function uninstallCodex(paths: HarnessPaths, config: ResolvedConfig): HarnessFilePlan[] {
  if (!existsSync(paths.codexConfig)) return [];
  const read = readTextIfPresent(paths.codexConfig, "uninstall");
  const previous = read.text;
  if (previous.trim().length === 0) return [];
  const { text } = prepareTomlCortexText(
    paths.codexConfig,
    previous,
    codexCortexBlocks(paths, config),
    "uninstall",
  );
  if (text === previous) return [{ path: paths.codexConfig, action: "unchanged", diff: [] }];
  return [commitText(paths.codexConfig, text, config.dryRun)];
}

function smokeCheckHermesStaged(pluginDir: string, sourceDir: string): HarnessSmokeResult {
  const root = mkdtempSync(join(tmpdir(), "cortex-hermes-smoke-"));
  const staged = join(root, "cortex");
  try {
    mkdirSync(staged, { recursive: true });
    if (existsSync(pluginDir)) {
      for (const entry of readdirSync(pluginDir, { withFileTypes: true })) {
        if (!entry.isFile()) continue;
        const full = join(pluginDir, entry.name);
        writeFileSync(join(staged, entry.name), readFileSync(full));
      }
    }
    for (const filename of HERMES_PROVIDER_FILES) {
      writeFileSync(join(staged, filename), readFileSync(join(sourceDir, filename)));
    }
    return smokeCheckHermesPlugin(staged);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

function installHermes(
  paths: HarnessPaths,
  config: ResolvedConfig,
  extras?: InstallExtras,
): HarnessFilePlan[] {
  if (extras) {
    extras.assets = resolveHostAssets("hermes");
    extras.status = extras.assets.every((asset) => asset.status === "available") ? "available" : "unavailable";
  }
  const sidecar = readJson(paths.hermesSidecar);
  // Hermes's `CortexConfig.resolve` treats ANY `scope` key in `cortex.json` as
  // an explicit operator pin. Only write `scope` when the operator actually
  // passed one, so a fresh install stays unpinned (OB-17: reads default to all
  // authorized scopes, writes default to `private`) and an existing custom
  // scope is never clobbered back to `private`.
  const sidecarPatch: JsonObject = { url: config.baseUrl };
  if (config.scopeExplicit) sidecarPatch.scope = config.scopeId;
  if (config.requireGrant !== undefined) sidecarPatch.require_grant = config.requireGrant;
  const existingContinuityEnabled =
    typeof sidecar.continuity_enabled === "boolean"
      ? sidecar.continuity_enabled
      : undefined;
  const continuityEnabled =
    config.continuity === true
      ? true
      : existingContinuityEnabled !== undefined
        ? existingContinuityEnabled
        : false;
  sidecarPatch.continuity_enabled = continuityEnabled;
  if (config.continuity === true) {
    sidecarPatch.continuity_task_key =
      config.continuityTaskKey ??
      (typeof sidecar.continuity_task_key === "string" &&
      sidecar.continuity_task_key.trim().length > 0
        ? sidecar.continuity_task_key.trim()
        : "task:shared");
    const recipient =
      config.continuityRecipient ??
      (typeof sidecar.continuity_recipient === "string" &&
      sidecar.continuity_recipient.trim().length > 0
        ? sidecar.continuity_recipient.trim()
        : undefined);
    if (recipient !== undefined) sidecarPatch.continuity_recipient = recipient;
    sidecarPatch.continuity_cursor_path =
      config.continuityCursorPath ??
      (typeof sidecar.continuity_cursor_path === "string" &&
      sidecar.continuity_cursor_path.trim().length > 0
        ? sidecar.continuity_cursor_path.trim()
        : join("cortex", "continuity-cursor.json"));
  }
  const sidecarNext = mergeJson(sidecar, sidecarPatch);

  // Copy the Python provider files into $HERMES_HOME/plugins/cortex/.
  const sourceDir = hermesProviderSourceDir();
  const missingSource = HERMES_PROVIDER_FILES.filter(
    (filename) => !fileReadable(join(sourceDir, filename)),
  );
  const copyPlans: HarnessFilePlan[] = [];
  const copiedFiles: string[] = [];
  let smoke: HarnessSmokeResult;
  let unavailableReason: string | undefined;
  if (missingSource.length > 0) {
    const missingPaths = missingSource.map((filename) => join(sourceDir, filename));
    unavailableReason = `host asset unavailable: missing Hermes provider assets ${missingPaths.join(", ")}`;
    smoke = {
      ok: false,
      detail: unavailableReason,
      compiled: false,
      imported: false,
      error: unavailableReason,
    };
    if (extras !== undefined) {
      extras.status = "unavailable";
      extras.reason = unavailableReason;
      extras.installed = false;
    }
  } else {
    for (const filename of HERMES_PROVIDER_FILES) {
      const content = readFileSync(join(sourceDir, filename), "utf8");
      copyPlans.push(
        commitCopiedFile(join(paths.hermesPluginDir, filename), content, config.dryRun),
      );
      copiedFiles.push(filename);
    }
    smoke = config.dryRun
      ? { ok: true, detail: "dry_run" }
      : activeTransaction !== null
        ? smokeCheckHermesStaged(paths.hermesPluginDir, sourceDir)
        : smokeCheckHermesPlugin(paths.hermesPluginDir);
    if (!smoke.ok && extras !== undefined) {
      extras.status = "unavailable";
      extras.reason = smoke.error ?? smoke.detail;
      extras.installed = false;
    }
  }
  if (extras !== undefined) extras.smoke = smoke;

  const statusPath = join(paths.hermesPluginDir, "status.json");
  const status: JsonObject = {
    provider: "cortex",
    version: CORTEX_VERSION,
    url: config.baseUrl,
    ...(config.scopeExplicit ? { scope: config.scopeId } : {}),
    entry: "__init__.py",
    continuity_enabled: continuityEnabled,
    status: smoke.ok ? "available" : "unavailable",
    ...(unavailableReason !== undefined ? { reason: unavailableReason } : {}),
    files: copiedFiles,
    install_smoke: { ok: smoke.ok, detail: smoke.detail },
  };
  return [
    commitJson(paths.hermesSidecar, sidecarNext, config.dryRun, 0o600),
    commitJson(statusPath, status, config.dryRun, 0o600),
    ...copyPlans,
  ];
}

// ---------------------------------------------------------------------------
// uninstall
// ---------------------------------------------------------------------------

function uninstallOne(
  harness: RuntimeHarness,
  paths: HarnessPaths,
  config: ResolvedConfig,
  extras?: { drift?: string[] },
): HarnessFilePlan[] {
  switch (harness) {
    case "claude-code":
      return uninstallClaudeCode(paths, config, extras);
    case "opencode":
      return uninstallOpenCode(paths, config);
    case "openclaw":
      return uninstallOpenClaw(paths, config);
    case "pi":
      return uninstallPi(paths, config);
    case "hermes":
      return uninstallHermes(paths, config);
    case "codex":
      return uninstallCodex(paths, config);
  }
}

function uninstallClaudeCode(
  paths: HarnessPaths,
  config: ResolvedConfig,
  extras?: { drift?: string[] },
): HarnessFilePlan[] {
  const plans: HarnessFilePlan[] = [];
  const expectedServers = {
    cortex: {
      type: "http",
      url: config.mcpUrl,
      headers: { "X-API-Key": config.apiKey ?? "${CORTEX_API_KEY}" },
      timeout: 600_000,
    },
    "cortex-local": localMcpTarget("claude-code", paths, config),
  };
  const sameJson = (a: unknown, b: unknown): boolean =>
    JSON.stringify(a) === JSON.stringify(b);
  const drift = (message: string): void => {
    if (extras !== undefined) {
      if (extras.drift === undefined) extras.drift = [];
      extras.drift.push(message);
    }
  };

  if (existsSync(paths.claudeMcp)) {
    const mcp = readJson(paths.claudeMcp);
    const servers = isJsonObject(mcp.mcpServers) ? (mcp.mcpServers as JsonObject) : undefined;
    if (servers !== undefined) {
      for (const key of ["cortex", "cortex-local"] as const) {
        if (!(key in servers)) continue;
        if (sameJson(servers[key], expectedServers[key])) delete servers[key];
        else drift(`drift detected: ${paths.claudeMcp} mcpServers.${key} changed since install; preserved`);
      }
      if (Object.keys(servers).length === 0) delete mcp.mcpServers;
    }
    plans.push(commitJson(paths.claudeMcp, mcp, config.dryRun));
  }

  if (existsSync(paths.claudeSettings)) {
    const settings = readJson(paths.claudeSettings);
    const hooks = isJsonObject(settings.hooks) ? cloneJson(settings.hooks) : undefined;
    const expectedGroups = claudeHookGroups(config);
    const expectedWithStop = claudeHookGroups({ ...config, stopCheckpoint: true });
    if (hooks) {
      for (const event of Object.keys(hooks)) {
        if (!Array.isArray(hooks[event])) continue;
        const current = hooks[event] as unknown[];
        const expected = expectedGroups[event] ?? expectedWithStop[event];
        const kept: unknown[] = [];
        for (const entry of current) {
          if (!isJsonObject(entry) || !Array.isArray(entry.hooks)) {
            kept.push(entry);
            continue;
          }
          const entryHooks = entry.hooks as unknown[];
          const matches = entryHooks.map((hook) => isCortexHookObject(hook));
          if (!matches.some(Boolean)) {
            kept.push(entry);
            continue;
          }
          if (event === "PreToolUse") {
            const remaining = entryHooks.filter((hook) => !isCortexPreToolUseHook(hook));
            if (remaining.length === 0) continue;
            if (remaining.length !== entryHooks.length) {
              kept.push({ ...entry, hooks: remaining });
            } else {
              kept.push(entry);
            }
            continue;
          }
          const hasMarker =
            entry["managedBy"] === CORTEX_MANAGED_MARKER || entry["cortexManaged"] === true;
          const allCortex = matches.every(Boolean);
          if (allCortex) {
            if (expected !== undefined && sameJson(entry, expected)) continue;
            if (
              event === "Stop" &&
              entryHooks.every(
                (hook) =>
                  isJsonObject(hook) &&
                  typeof hook["command"] === "string" &&
                  hook["command"].includes("claude_code_session_checkpoint"),
              ) &&
              (hasMarker || entryHooks.every(isCortexPreToolUseHook))
            ) {
              continue;
            }
            if (!hasMarker) continue;
            drift(
              `drift detected: ${paths.claudeSettings} hook ${event} changed since install; preserved`,
            );
            kept.push(entry);
            continue;
          }
          const remaining = entryHooks.filter((_, index) => !matches[index]);
          if (remaining.length === 0) continue;
          kept.push({ ...entry, hooks: remaining });
        }
        if (kept.length === 0) delete hooks[event];
        else hooks[event] = kept;
      }
      if (Object.keys(hooks).length === 0) delete settings.hooks;
      else settings.hooks = hooks;
    }
    plans.push(commitJson(paths.claudeSettings, settings, config.dryRun));
  }

  return plans;
}

function uninstallOpenCode(paths: HarnessPaths, config: ResolvedConfig): HarnessFilePlan[] {
  if (!existsSync(paths.opencodeProject)) return [];
  const existing = readJson(paths.opencodeProject);
  stripCortexServers(existing, "mcp");
  for (const key of ["plugins", "plugin"] as const) {
    if (Array.isArray(existing[key])) {
      assignOptionalArray(
        existing,
        key,
        removeStrings(existing[key], [CORTEX_OPENCODE_PLUGIN]),
      );
    }
  }
  // `$schema` and skills (including `.opencode/skills`) are user config; only
  // the Cortex MCP servers and the Cortex plugin entry are Cortex-owned.
  return [commitJson(paths.opencodeProject, existing, config.dryRun)];
}

function uninstallOpenClaw(paths: HarnessPaths, config: ResolvedConfig): HarnessFilePlan[] {
  if (!existsSync(paths.openclaw)) return [];
  const existing = readJson(paths.openclaw);
  stripCortexServers(existing, "mcp");
  const skills = isJsonObject(existing.skills) ? existing.skills : undefined;
  const entries = skills && isJsonObject(skills.entries) ? skills.entries : undefined;
  if (skills && entries) {
    delete entries.cortex;
    if (Object.keys(entries).length === 0) delete skills.entries;
    if (Object.keys(skills).length === 0) delete existing.skills;
  }
  return [commitJson(paths.openclaw, existing, config.dryRun)];
}

function uninstallPi(paths: HarnessPaths, config: ResolvedConfig): HarnessFilePlan[] {
  const plans: HarnessFilePlan[] = [];
  if (existsSync(paths.piSettings)) {
    const settings = readJson(paths.piSettings);
    assignOptionalArray(
      settings,
      "extensions",
      removeStrings(settings.extensions, [CORTEX_PI_EXTENSION]),
    );
    plans.push(commitJson(paths.piSettings, settings, config.dryRun));
  }
  if (existsSync(paths.piMcp)) {
    const mcp = readJson(paths.piMcp);
    stripCortexServers(mcp, "mcpServers");
    plans.push(commitJson(paths.piMcp, mcp, config.dryRun));
  }
  if (existsSync(paths.piContinuity)) {
    const continuity = readJson(paths.piContinuity);
    for (const key of [
      "enabled",
      "daemonUrl",
      "scopeId",
      "apiKey",
      "scopedKey",
      "taskKey",
      "recipient",
      "cursorPath",
    ]) {
      delete continuity[key];
    }
    plans.push(commitJson(paths.piContinuity, continuity, config.dryRun));
  }
  return plans;
}

function uninstallHermes(paths: HarnessPaths, config: ResolvedConfig): HarnessFilePlan[] {
  const plans: HarnessFilePlan[] = [];
  if (existsSync(paths.hermesSidecar)) {
    const sidecar = readJson(paths.hermesSidecar);
    delete sidecar.url;
    delete sidecar.scope;
    delete sidecar.require_grant;
    delete sidecar.requireGrant;
    delete sidecar.continuity_enabled;
    delete sidecar.continuity_task_key;
    delete sidecar.continuity_recipient;
    delete sidecar.continuity_cursor_path;
    delete sidecar.continuity_handoff_recipient;
    plans.push(commitJson(paths.hermesSidecar, sidecar, config.dryRun));
  }
  const statusPath = join(paths.hermesPluginDir, "status.json");
  if (existsSync(statusPath)) {
    const status = readJson(statusPath);
    if (status.provider === "cortex") {
      plans.push(commitJson(statusPath, {}, config.dryRun));
    }
  }
  if (!config.dryRun) {
    for (const filename of HERMES_PROVIDER_FILES) {
      const plan = removeFilePlan(join(paths.hermesPluginDir, filename));
      if (plan !== undefined) plans.push(plan);
    }
  }
  return plans;
}

function stripCortexServers(doc: JsonObject, key: string): void {
  const container = doc[key];
  if (!isJsonObject(container)) return;
  const servers = key === "mcp" ? container.servers : container;
  if (!isJsonObject(servers)) return;
  delete servers.cortex;
  delete servers["cortex-local"];
  if (Object.keys(servers).length === 0) {
    if (key === "mcp") delete container.servers;
    else delete doc[key];
  }
  if (key === "mcp" && Object.keys(container).length === 0) delete doc.mcp;
}

// ---------------------------------------------------------------------------
// json merge, arrays and file commits
// ---------------------------------------------------------------------------

function readJson(path: string): JsonObject {
  const read = readTextIfPresent(path, "install");
  if (!read.existed) return {};
  const text = read.text;
  if (text.trim().length === 0) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error(
      `cannot install into ${path}: existing file is not valid JSON (fix or move it, then retry)`,
    );
  }
  if (!isJsonObject(parsed)) {
    throw new Error(`cannot install into ${path}: top-level JSON must be an object`);
  }
  return parsed;
}

/** Deep merge where objects merge, arrays replace, `undefined` keeps existing. */
function mergeJson(base: JsonObject, patch: JsonObject): JsonObject {
  const merged = cloneJson(base);
  mergeInto(merged, patch);
  return merged;
}

function mergeInto(target: JsonObject, patch: JsonObject): void {
  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined) continue;
    assertSafeKey(key);
    if (isJsonObject(value)) {
      const current = target[key];
      const next = isJsonObject(current) ? current : {};
      mergeInto(next, value);
      target[key] = next;
    } else if (Array.isArray(value)) {
      target[key] = value.map((entry) => (isJsonObject(entry) ? cloneJson(entry) : entry));
    } else {
      target[key] = value;
    }
  }
}

/** Stable union of string arrays: existing order first, additions appended once. */
function unionStrings(existing: unknown, additions: readonly string[]): string[] {
  const result: string[] = [];
  const push = (value: string): void => {
    if (!result.includes(value)) result.push(value);
  };
  if (Array.isArray(existing)) {
    for (const entry of existing) if (typeof entry === "string") push(entry);
  }
  for (const entry of additions) push(entry);
  return result;
}

function removeStrings(existing: unknown, removals: readonly string[]): string[] | undefined {
  if (!Array.isArray(existing)) return undefined;
  const kept = existing.filter(
    (entry) => typeof entry === "string" && !removals.includes(entry),
  ) as string[];
  return kept.length > 0 ? kept : undefined;
}

/** Assign an array, or delete the key when nothing is left (keeps files removable). */
function assignOptionalArray(doc: JsonObject, key: string, value: string[] | undefined): void {
  if (value === undefined) delete doc[key];
  else doc[key] = value;
}

function commitText(
  path: string,
  nextText: string,
  dryRun: boolean,
  _hint?: HarnessFileAction,
  mode?: number,
): HarnessFilePlan {
  const read = readTextIfPresent(path, "install");
  const existed = read.existed;
  const previous = read.text;
  const backupPath = `${path}${CORTEX_BACKUP_SUFFIX}`;
  if (existed && nextText.length === 0) {
    const diff = ["- content"];
    if (!dryRun) {
      if (activeTransaction !== null) {
        activeTransaction.ops.push({ kind: "remove", path, previous, backupPath });
      } else {
        atomicWriteBackup(backupPath, previous);
        atomicRemoveFile(path);
      }
    }
    return { path, action: "remove", backupPath, diff };
  }
  const action: HarnessFileAction = !existed
    ? "create"
    : previous === nextText
      ? "unchanged"
      : "update";
  const diff = action === "unchanged" ? [] : existed ? ["~ content"] : ["+ content"];
  if (action === "unchanged") {
    if (!dryRun && mode !== undefined && existed) {
      if (activeTransaction !== null) {
        activeTransaction.ops.push({ kind: "chmod", path, mode });
      } else {
        chmodSync(path, mode);
      }
    }
    return { path, action, diff };
  }
  if (dryRun) {
    return existed ? { path, action, backupPath, diff } : { path, action, diff };
  }
  if (activeTransaction !== null) {
    activeTransaction.ops.push({
      kind: "write",
      path,
      existed,
      previous,
      nextText,
      ...(mode !== undefined ? { mode } : {}),
      ...(existed ? { backupPath } : {}),
    });
  } else {
    if (existed) atomicWriteBackup(backupPath, previous);
    atomicWriteFile(path, nextText, mode !== undefined ? { mode } : {});
  }
  return existed ? { path, action, backupPath, diff } : { path, action, diff };
}

function commitCopiedFile(
  path: string,
  content: string,
  dryRun: boolean,
  mode?: number,
): HarnessFilePlan {
  const read = readTextIfPresent(path, "install");
  const existed = read.existed;
  const previous = read.text;
  const action: HarnessFileAction = !existed
    ? "create"
    : previous === content
      ? "unchanged"
      : "update";
  const backupPath = `${path}${CORTEX_BACKUP_SUFFIX}`;
  const diff = action === "unchanged" ? [] : existed ? ["~ content"] : ["+ content"];
  if (action === "unchanged" || dryRun) {
    if (action === "unchanged" && !dryRun && mode !== undefined && existed) {
      if (activeTransaction !== null) {
        activeTransaction.ops.push({ kind: "chmod", path, mode });
      } else {
        chmodSync(path, mode);
      }
    }
    if (existed && action === "update") return { path, action, backupPath, diff };
    return { path, action, diff };
  }
  if (activeTransaction !== null) {
    activeTransaction.ops.push({
      kind: "write",
      path,
      existed,
      previous,
      nextText: content,
      ...(mode !== undefined ? { mode } : {}),
      ...(existed ? { backupPath } : {}),
    });
  } else {
    if (existed) atomicWriteBackup(backupPath, previous);
    atomicWriteFile(path, content, mode !== undefined ? { mode } : {});
  }
  return existed ? { path, action, backupPath, diff } : { path, action, diff };
}

function removeFilePlan(path: string): HarnessFilePlan | undefined {
  if (!existsSync(path)) return undefined;
  const previous = readFileSync(path, "utf8");
  const backupPath = `${path}${CORTEX_BACKUP_SUFFIX}`;
  if (activeTransaction !== null) {
    activeTransaction.ops.push({ kind: "remove", path, previous, backupPath });
  } else {
    atomicWriteBackup(backupPath, previous);
    atomicRemoveFile(path);
  }
  return { path, action: "remove", backupPath, diff: ["- content"] };
}

function commitJson(
  path: string,
  next: JsonObject,
  dryRun: boolean,
  mode?: number,
): HarnessFilePlan {
  const read = readTextIfPresent(path, "install");
  const existed = read.existed;
  const previous = read.text;
  const nextText = `${JSON.stringify(next, null, 2)}\n`;

  // Uninstall may delete every Cortex-owned key; an empty document is removed
  // instead of leaving a `{}` file behind.
  if (existed && Object.keys(next).length === 0) {
    const diff = diffJson(previous, next);
    const backupPath = `${path}${CORTEX_BACKUP_SUFFIX}`;
    if (!dryRun) {
      if (activeTransaction !== null) {
        activeTransaction.ops.push({ kind: "remove", path, previous, backupPath });
      } else {
        atomicWriteBackup(backupPath, previous);
        atomicRemoveFile(path);
      }
    }
    return { path, action: "remove", backupPath, diff };
  }

  const action: HarnessFileAction = !existed
    ? "create"
    : previous === nextText
      ? "unchanged"
      : "update";
  const diff = action === "unchanged" ? [] : diffJson(previous, next);

  const backupPath = `${path}${CORTEX_BACKUP_SUFFIX}`;
  if (action === "unchanged" || dryRun) {
    if (action === "unchanged" && !dryRun && mode !== undefined && existed) {
      if (activeTransaction !== null) {
        activeTransaction.ops.push({ kind: "chmod", path, mode });
      } else {
        chmodSync(path, mode);
      }
    }
    return existed && action === "update"
      ? { path, action, backupPath, diff }
      : { path, action, diff };
  }

  if (activeTransaction !== null) {
    activeTransaction.ops.push({
      kind: "write",
      path,
      existed,
      previous,
      nextText,
      ...(mode !== undefined ? { mode } : {}),
      ...(existed ? { backupPath } : {}),
    });
  } else {
    if (existed) atomicWriteBackup(backupPath, previous);
    atomicWriteFile(path, nextText, mode !== undefined ? { mode } : {});
  }
  return existed ? { path, action, backupPath, diff } : { path, action, diff };
}

function diffJson(previousText: string, next: JsonObject): string[] {
  let previous: JsonObject = {};
  if (previousText.trim().length > 0) {
    try {
      const parsed: unknown = JSON.parse(previousText);
      if (isJsonObject(parsed)) previous = parsed;
    } catch {
      previous = {};
    }
  }
  const changes: string[] = [];
  diffValue(previous, next, "", changes);
  return changes.sort();
}

function diffValue(before: unknown, after: unknown, prefix: string, out: string[]): void {
  if (isJsonObject(before) && isJsonObject(after)) {
    const keys = new Set([...Object.keys(before), ...Object.keys(after)]);
    for (const key of keys) {
      const path = prefix.length === 0 ? key : `${prefix}.${key}`;
      const inBefore = Object.prototype.hasOwnProperty.call(before, key);
      const inAfter = Object.prototype.hasOwnProperty.call(after, key);
      if (inBefore && !inAfter) out.push(`- ${path}`);
      else if (!inBefore && inAfter) out.push(`+ ${path}`);
      else diffValue(before[key], after[key], path, out);
    }
    return;
  }
  if (JSON.stringify(before) !== JSON.stringify(after)) out.push(`~ ${prefix}`);
}

// ---------------------------------------------------------------------------
// small helpers
// ---------------------------------------------------------------------------

function isJsonObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** A `package.json` with a `pi` manifest is a Pi project even without `.pi/`. */
function hasPiManifest(path: string): boolean {
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
    return isJsonObject(parsed) && isJsonObject(parsed.pi);
  } catch {
    return false;
  }
}

function cloneJson<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function assertSafeKey(key: string): void {
  if (UNSAFE_KEYS.has(key)) {
    throw new Error(`refusing to merge unsafe key "${key}"`);
  }
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/gu, `'\\''`)}'`;
}

interface TextRead {
  existed: boolean;
  text: string;
}

/**
 * Read a file, distinguishing "not there yet" (ENOENT → a new file) from a
 * real read error (EACCES, EISDIR, ...). A read error throws loudly and never
 * creates an empty backup or an overwritten config.
 */
function readTextIfPresent(path: string, label: string): TextRead {
  try {
    return { existed: true, text: readFileSync(path, "utf8") };
  } catch (error) {
    if (isEnoent(error)) return { existed: false, text: "" };
    const code =
      typeof error === "object" && error !== null && "code" in error
        ? String((error as { code?: unknown }).code)
        : "unknown";
    throw new Error(
      `cannot ${label} into ${path}: read failed (${code}). ` +
        "Fix permissions or move the file, then retry.",
    );
  }
}

function isEnoent(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { code?: unknown }).code === "ENOENT"
  );
}

/** Write the first backup only: later runs must not overwrite the original. */
function writeBackup(backupPath: string, previous: string): void {
  atomicWriteBackup(backupPath, previous);
}

/** Warn when a literal key is written into a potentially committed project file. */
function apiKeyWarnings(
  harness: SupportedHarness,
  paths: HarnessPaths,
  config: ResolvedConfig,
): string[] {
  if (config.apiKey === undefined) return [];
  let file: string;
  let placeholder: string;
  switch (harness) {
    case "claude-code":
      file = paths.claudeMcp;
      placeholder = "${CORTEX_API_KEY}";
      break;
    case "opencode":
      file = paths.opencodeProject;
      placeholder = "{env:CORTEX_API_KEY}";
      break;
    case "pi":
      file = paths.piMcp;
      placeholder = "${CORTEX_API_KEY}";
      break;
    default:
      return [];
  }
  return [
    `literal --api-key written to project config ${file}; ` +
      `use the ${placeholder} placeholder instead so the key is not committed`,
  ];
}



// ---------------------------------------------------------------------------
// ownership-aware project setup / uninstall
// ---------------------------------------------------------------------------

function sha256Text(value: string | Buffer): string {
  return createHash("sha256").update(value).digest("hex");
}

function readBytesOrNull(path: string): string | null {
  try {
    return readFileSync(path, "utf8");
  } catch (error) {
    if (isEnoent(error)) return null;
    throw error;
  }
}

export interface ProjectSetupApplyResult {
  written: string[];
  unchanged: string[];
  createdPaths: string[];
  manifestPath: string;
  manifestAction: "create" | "update" | "unchanged";
  manifest: P96OwnershipManifest;
  writes: number;
}

export function readProjectSetupPlan(input: P96SetupPlanInput): P96SetupPlan {
  // Paths depend only on hosts/options, so enumerate once, then substitute the
  // exact bytes currently on disk (read-only; no mkdir/write/store/network).
  const skeleton = buildProjectSetupPlan(input);
  const existingFiles: Record<string, string> = {};
  for (const diff of skeleton.previewDiffs) {
    const raw = readBytesOrNull(diff.path);
    if (raw !== null) existingFiles[diff.path] = raw;
  }
  return buildProjectSetupPlan({ ...input, existingFiles });
}

function readOwnershipManifest(rootDir: string): P96OwnershipManifest | null {
  const manifestPath = join(rootDir, P96_SETUP_MANIFEST_PATH);
  const raw = readBytesOrNull(manifestPath);
  if (raw === null) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error(`cortex setup: existing ownership manifest ${manifestPath} is not valid JSON; refusing to overwrite`);
  }
  if (!isJsonObject(parsed) || parsed["schema"] !== P96_SETUP_OWNERSHIP_SCHEMA) {
    throw new Error(`cortex setup: existing ownership manifest ${manifestPath} has an unknown schema; refusing to overwrite`);
  }
  return parsed as unknown as P96OwnershipManifest;
}

function manifestJson(manifest: P96OwnershipManifest): string {
  return `${JSON.stringify(manifest, null, 2)}\n`;
}

export function applyProjectSetupPlan(
  plan: P96SetupPlan,
  rootDir: string,
  options: { preview?: boolean } = {},
): ProjectSetupApplyResult {
  if (plan.conflicts.length > 0) {
    throw new Error(
      `cortex setup: refusing conflicting ownership/JSON at ${plan.conflicts.map((entry) => entry.path).join(", ")}; zero writes`,
    );
  }
  // Validate every base digest before the first byte is written.
  for (const diff of plan.previewDiffs) {
    const current = readBytesOrNull(diff.path);
    const currentDigest = current === null ? null : sha256Text(current);
    if (currentDigest !== diff.baseDigest) {
      throw new Error(`cortex setup: ${diff.path} changed since preview (drift); re-run cortex setup --preview; zero writes`);
    }
  }
  const existingFiles: Record<string, string> = {};
  for (const diff of plan.previewDiffs) {
    const current = readBytesOrNull(diff.path);
    if (current !== null) existingFiles[diff.path] = current;
  }
  const previous = readOwnershipManifest(rootDir);
  const nextManifest = buildProjectSetupOwnership(plan, rootDir, existingFiles);
  const merged = mergeProjectSetupOwnership(previous, nextManifest);
  // Record parent directories that did not exist before this apply.
  const createdDirs: string[] = [];
  for (const diff of plan.previewDiffs) {
    if (diff.action !== "create" && diff.action !== "merge") continue;
    const parent = dirname(diff.path);
    if (!existsSync(parent)) {
      const rel = relative(rootDir, parent).split("\\").join("/");
      if (rel.length > 0 && !rel.startsWith("..")) createdDirs.push(rel);
    }
  }
  merged.manifest.createdDirs = [...new Set([...merged.manifest.createdDirs, ...createdDirs])].sort();

  const written: string[] = [];
  const unchanged: string[] = [];
  const createdPaths: string[] = [];
  if (options.preview !== true) {
    for (const diff of plan.previewDiffs) {
      if (diff.action === "create" || diff.action === "merge") {
        mkdirSync(dirname(diff.path), { recursive: true });
        writeFileSync(diff.path, diff.content, "utf8");
        written.push(diff.path);
        if (diff.action === "create") createdPaths.push(diff.path);
      } else {
        unchanged.push(diff.path);
      }
    }
    const manifestPath = join(rootDir, P96_SETUP_MANIFEST_PATH);
    const priorRaw = readBytesOrNull(manifestPath);
    const nextRaw = manifestJson(merged.manifest);
    let manifestAction: "create" | "update" | "unchanged";
    if (priorRaw === null) {
      mkdirSync(dirname(manifestPath), { recursive: true });
      writeFileSync(manifestPath, nextRaw, "utf8");
      manifestAction = "create";
    } else if (priorRaw === nextRaw) {
      manifestAction = "unchanged";
    } else {
      writeFileSync(manifestPath, nextRaw, "utf8");
      manifestAction = "update";
    }
    return {
      written,
      unchanged,
      createdPaths,
      manifestPath,
      manifestAction,
      manifest: merged.manifest,
      writes: written.length + (manifestAction === "unchanged" ? 0 : 1),
    };
  }
  return {
    written: [],
    unchanged: plan.previewDiffs.map((diff) => diff.path),
    createdPaths: [],
    manifestPath: join(rootDir, P96_SETUP_MANIFEST_PATH),
    manifestAction: previous === null ? "create" : merged.changed ? "update" : "unchanged",
    manifest: merged.manifest,
    writes: 0,
  };
}

export interface ProjectSetupUninstallReport {
  ok: boolean;
  found: boolean;
  preview: boolean;
  files: Array<P96SetupUninstallPlan["files"][number] | LegacyFileAction>;
  refused: Array<{ path: string; reason: string }>;
  manifestPath: string;
  writes: number;
  manifestStatus?: "missing" | "valid" | "corrupt" | "stale";
}

export function uninstallProjectSetup(options: {
  rootDir: string;
  preview?: boolean;
  homeDir?: string;
  projectDir?: string;
  hermesHome?: string;
  env?: Record<string, string | undefined>;
}): ProjectSetupUninstallReport {
  const rootDir = resolve(options.rootDir);
  const homeDir = resolve(options.homeDir ?? options.env?.HOME ?? options.env?.USERPROFILE ?? homedir());
  const projectDir = resolve(options.projectDir ?? rootDir);
  const hermesHome = resolve(
    options.hermesHome ??
      options.env?.HERMES_HOME ??
      join(homeDir, ".hermes"),
  );
  const manifestPath = join(rootDir, P96_SETUP_MANIFEST_PATH);
  const raw = readBytesOrNull(manifestPath);
  const legacyCleanup = (manifestStatus: "missing" | "corrupt" | "stale"): ProjectSetupUninstallReport => {
    const outcome = planAndApplyLegacyUninstall(
      { homeDir, cwd: projectDir, hermesHome, ...(options.env !== undefined ? { env: options.env } : {}) },
      { preview: options.preview === true },
    );
    return {
      ok: outcome.ok,
      found: outcome.found || manifestStatus !== "missing",
      preview: options.preview === true,
      files: outcome.files,
      refused: outcome.refused,
      manifestPath,
      writes: outcome.writes,
      manifestStatus,
    };
  };
  if (raw === null) {
    return legacyCleanup("missing");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return legacyCleanup("corrupt");
  }
  if (!isJsonObject(parsed) || parsed["schema"] !== P96_SETUP_OWNERSHIP_SCHEMA || !Array.isArray(parsed["files"])) {
    const maybeSchema = isJsonObject(parsed) && typeof parsed["schema"] === "string" ? parsed["schema"] : "";
    if (maybeSchema.length > 0 && maybeSchema !== P96_SETUP_OWNERSHIP_SCHEMA) {
      return {
        ok: false,
        found: true,
        preview: options.preview === true,
        files: [],
        refused: [{ path: manifestPath, reason: "manifest-invalid" }],
        manifestPath,
        writes: 0,
        manifestStatus: "stale",
      };
    }
    return legacyCleanup("corrupt");
  }
  const manifest = parsed as unknown as P96OwnershipManifest;
  const currentFiles: Record<string, string | null> = {};
  for (const entry of manifest.files) {
    let target: string;
    try {
      target = safeOwnershipPath(rootDir, entry.path);
    } catch {
      currentFiles[entry.path] = null;
      continue;
    }
    currentFiles[entry.path] = readBytesOrNull(target);
  }
  const planned = planProjectSetupUninstall(manifest, rootDir, currentFiles);
  const preview = options.preview === true;
  if (preview || !planned.ok) {
    return {
      ok: planned.ok,
      found: true,
      preview,
      files: planned.files,
      refused: planned.refused,
      manifestPath,
      writes: 0,
    };
  }
  let writes = 0;
  for (const file of planned.files) {
    if (file.action === "restore" && file.content !== undefined) {
      atomicWriteFile(file.path, file.content);
      writes += 1;
    } else if (file.action === "remove") {
      atomicRemoveFile(file.path);
      writes += 1;
    }
  }
  atomicRemoveFile(manifestPath);
  writes += 1;
  for (const rel of [...manifest.createdDirs].sort((a, b) => b.length - a.length)) {
    try {
      const dir = safeOwnershipPath(rootDir, rel);
      const entries = readdirSync(dir);
      if (entries.length === 0) rmSync(dir, { recursive: true, force: true });
    } catch {
      /* non-empty or already gone */
    }
  }
  try {
    const cortexDir = join(rootDir, ".cortex");
    const entries = readdirSync(cortexDir);
    if (entries.length === 0) rmSync(cortexDir, { recursive: true, force: true });
  } catch {
    /* non-empty or absent */
  }
  return {
    ok: true,
    found: true,
    preview: false,
    files: planned.files,
    refused: [],
    manifestPath,
    writes,
  };
}
