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

import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";

/** Harnesses the installer knows how to wire. */
export const SUPPORTED_HARNESSES = [
  "claude-code",
  "opencode",
  "openclaw",
  "pi",
  "hermes",
] as const;

export type SupportedHarness = (typeof SUPPORTED_HARNESSES)[number];
export type InstallTarget = SupportedHarness | "all";

export const CORTEX_DEFAULT_BASE_URL = "http://127.0.0.1:8787";
export const CORTEX_DEFAULT_SCOPE = "private";
export const CORTEX_MCP_COMMAND = "npx";
export const CORTEX_MCP_ARGS = ["-y", "@mocaos/cortex-mcp"] as const;
export const CORTEX_PI_EXTENSION = "@mocaos/cortex-pi";
export const CORTEX_OPENCODE_PLUGIN = "@mocaos/cortex-opencode";
export const CORTEX_BACKUP_SUFFIX = ".cortex.bak";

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
}

export type HarnessFileAction = "create" | "update" | "unchanged" | "remove";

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
}

type JsonObject = Record<string, unknown>;
const UNSAFE_KEYS = new Set(["__proto__", "constructor", "prototype"]);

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
    const harness = harnesses[0] as SupportedHarness;
    return [
      {
        harness,
        detected: detectAtPaths(harness, paths),
        installed: true,
        files: installOne(harness, paths, config),
        warnings: apiKeyWarnings(harness, paths, config),
      },
    ];
  }

  return SUPPORTED_HARNESSES.map((harness) => {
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
    return {
      harness,
      detected: true,
      installed: true,
      files: installOne(harness, paths, config),
      warnings: apiKeyWarnings(harness, paths, config),
    };
  });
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
    const harness = harnesses[0] as SupportedHarness;
    return [
      {
        harness,
        detected: detectAtPaths(harness, paths),
        installed: true,
        files: uninstallOne(harness, paths, config),
        warnings: [],
      },
    ];
  }

  return SUPPORTED_HARNESSES.map((harness) => {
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
    return {
      harness,
      detected: true,
      installed: true,
      files: uninstallOne(harness, paths, config),
      warnings: [],
    };
  });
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
  hermesHome: string;
  hermesSidecar: string;
  hermesPluginDir: string;
}

interface ResolvedConfig {
  baseUrl: string;
  mcpUrl: string;
  scopeId: string;
  /** True only when the operator passed a non-empty `--scope` / `scopeId`. */
  scopeExplicit: boolean;
  apiKey?: string;
  dryRun: boolean;
}

function resolveTargets(target: InstallTarget): SupportedHarness[] {
  if (target === "all") return [...SUPPORTED_HARNESSES];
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
    hermesHome,
    hermesSidecar: join(hermesHome, "cortex.json"),
    hermesPluginDir: join(hermesHome, "plugins", "cortex"),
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
  };
}

function detectAtPaths(harness: SupportedHarness, paths: HarnessPaths): boolean {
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
  }
}

// ---------------------------------------------------------------------------
// install
// ---------------------------------------------------------------------------

function installOne(
  harness: SupportedHarness,
  paths: HarnessPaths,
  config: ResolvedConfig,
): HarnessFilePlan[] {
  switch (harness) {
    case "claude-code":
      return installClaudeCode(paths, config);
    case "opencode":
      return installOpenCode(paths, config);
    case "openclaw":
      return installOpenClaw(paths, config);
    case "pi":
      return installPi(paths, config);
    case "hermes":
      return installHermes(paths, config);
  }
}

function installClaudeCode(paths: HarnessPaths, config: ResolvedConfig): HarnessFilePlan[] {
  const mcp = readJson(paths.claudeMcp);
  const mcpNext = mergeJson(mcp, {
    mcpServers: {
      cortex: {
        type: "http",
        url: config.mcpUrl,
        headers: { "X-API-Key": config.apiKey ?? "${CORTEX_API_KEY}" },
        timeout: 600_000,
      },
      "cortex-local": {
        command: CORTEX_MCP_COMMAND,
        args: [...CORTEX_MCP_ARGS],
        env: {
          CORTEX_URL: config.baseUrl,
          CORTEX_SCOPE: config.scopeId,
          CORTEX_API_KEY: config.apiKey ?? "${CORTEX_API_KEY}",
        },
      },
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
  hooks: CortexHookCommand[];
}

function mergeClaudeHooks(settings: JsonObject, config: ResolvedConfig): JsonObject {
  const existing = isJsonObject(settings.hooks) ? cloneJson(settings.hooks) : {};
  for (const [event, group] of Object.entries(claudeHookGroups(config))) {
    const current = Array.isArray(existing[event]) ? (existing[event] as unknown[]) : [];
    const userGroups = current.filter((entry) => !isCortexHookGroup(entry));
    existing[event] = [...userGroups, group];
  }
  return existing;
}

function claudeHookGroups(config: ResolvedConfig): Record<string, CortexHookGroup> {
  const scope = shellQuote(config.scopeId);
  const recallBrief =
    `cortex recall --json --query 'project standing brief' --scope ${scope}` +
    " --k 5 --max-tokens 1200 2>/dev/null | jq -r '.fencedContext // empty'";
  const promptRecall = [
    "sh",
    "-c",
    shellQuote(
      `q=$(jq -r '.prompt // empty'); [ -z "$q" ] && exit 0; ` +
        `cortex recall --json --query "$q" --scope ${scope} --k 5 --max-tokens 1200 ` +
        "2>/dev/null | jq -r '.fencedContext // empty'",
    ),
  ].join(" ");
  const preCompact = [
    "sh",
    "-c",
    shellQuote(
      'in=$(cat); tp=$(printf %s "$in" | jq -r ".transcript_path // empty"); ' +
        'sid=$(printf %s "$in" | jq -r ".session_id // empty"); ' +
        '[ -n "$tp" ] && [ -f "$tp" ] || exit 2; ' +
        'ck=$(sha256sum "$tp" | cut -d" " -f1); ' +
        `cortex record "$(cat "$tp")" --source-class claude_code_compaction_checkpoint ` +
        `--source-uri "claude-code:session:$sid" ` +
        `--idempotency-key "claude-code-precompact:$sid:$ck" --scope ${scope} --json || exit 2`,
    ),
  ].join(" ");

  return {
    SessionStart: {
      matcher: "startup|resume|clear|compact",
      hooks: [{ type: "command", command: recallBrief, timeout: 20 }],
    },
    UserPromptSubmit: {
      hooks: [{ type: "command", command: promptRecall, timeout: 10 }],
    },
    PreCompact: {
      matcher: "manual|auto",
      hooks: [{ type: "command", command: preCompact, timeout: 120 }],
    },
  };
}

function isCortexHookGroup(value: unknown): boolean {
  if (!isJsonObject(value)) return false;
  const hooks = value.hooks;
  if (!Array.isArray(hooks) || hooks.length === 0) return false;
  return hooks.every((hook) => {
    if (!isJsonObject(hook) || typeof hook.command !== "string") return false;
    return /\bcortex (?:recall|record)\b/u.test(hook.command);
  });
}

function installOpenCode(paths: HarnessPaths, config: ResolvedConfig): HarnessFilePlan[] {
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
        "cortex-local": {
          type: "local",
          command: [CORTEX_MCP_COMMAND, ...CORTEX_MCP_ARGS],
          environment: {
            CORTEX_URL: "{env:CORTEX_URL}",
            CORTEX_SCOPE: config.scopeId,
            CORTEX_API_KEY: config.apiKey ?? "{env:CORTEX_API_KEY}",
          },
          codemode: false,
          timeout: 60_000,
        },
      },
    },
  });
  merged.plugin = unionStrings(existing.plugin, [CORTEX_OPENCODE_PLUGIN]);
  merged.skills = unionStrings(existing.skills, [".opencode/skills"]);

  return [commitJson(paths.opencodeProject, merged, config.dryRun)];
}

function installOpenClaw(paths: HarnessPaths, config: ResolvedConfig): HarnessFilePlan[] {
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
        "cortex-local": {
          command: CORTEX_MCP_COMMAND,
          args: [...CORTEX_MCP_ARGS],
          env: {
            CORTEX_URL: config.baseUrl,
            CORTEX_API_KEY: config.apiKey ?? "${CORTEX_API_KEY}",
            CORTEX_SCOPE: config.scopeId,
          },
          requestTimeoutMs: 60_000,
          connectionTimeoutMs: 15_000,
        },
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

function installPi(paths: HarnessPaths, config: ResolvedConfig): HarnessFilePlan[] {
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
      "cortex-local": {
        command: CORTEX_MCP_COMMAND,
        args: [...CORTEX_MCP_ARGS],
        env: {
          CORTEX_URL: config.baseUrl,
          CORTEX_SCOPE: config.scopeId,
          CORTEX_API_KEY: config.apiKey ?? "${CORTEX_API_KEY}",
        },
        exposure: "direct",
        timeout: 60,
      },
    },
  });

  return [
    commitJson(paths.piSettings, settingsNext, config.dryRun),
    commitJson(paths.piMcp, mcpNext, config.dryRun),
  ];
}

function installHermes(paths: HarnessPaths, config: ResolvedConfig): HarnessFilePlan[] {
  const sidecar = readJson(paths.hermesSidecar);
  // Hermes's `CortexConfig.resolve` treats ANY `scope` key in `cortex.json` as
  // an explicit operator pin. Only write `scope` when the operator actually
  // passed one, so a fresh install stays unpinned (OB-17: reads default to all
  // authorized scopes, writes default to `private`) and an existing custom
  // scope is never clobbered back to `private`.
  const sidecarPatch: JsonObject = { url: config.baseUrl };
  if (config.scopeExplicit) sidecarPatch.scope = config.scopeId;
  const sidecarNext = mergeJson(sidecar, sidecarPatch);
  const statusPath = join(paths.hermesPluginDir, "status.json");
  const status: JsonObject = {
    provider: "cortex",
    version: "2.1.5",
    url: config.baseUrl,
    ...(config.scopeExplicit ? { scope: config.scopeId } : {}),
    entry: "__init__.py",
  };
  return [
    commitJson(paths.hermesSidecar, sidecarNext, config.dryRun, 0o600),
    commitJson(statusPath, status, config.dryRun, 0o600),
  ];
}

// ---------------------------------------------------------------------------
// uninstall
// ---------------------------------------------------------------------------

function uninstallOne(
  harness: SupportedHarness,
  paths: HarnessPaths,
  config: ResolvedConfig,
): HarnessFilePlan[] {
  switch (harness) {
    case "claude-code":
      return uninstallClaudeCode(paths, config);
    case "opencode":
      return uninstallOpenCode(paths, config);
    case "openclaw":
      return uninstallOpenClaw(paths, config);
    case "pi":
      return uninstallPi(paths, config);
    case "hermes":
      return uninstallHermes(paths, config);
  }
}

function uninstallClaudeCode(paths: HarnessPaths, config: ResolvedConfig): HarnessFilePlan[] {
  const plans: HarnessFilePlan[] = [];

  if (existsSync(paths.claudeMcp)) {
    const mcp = readJson(paths.claudeMcp);
    stripCortexServers(mcp, "mcpServers");
    plans.push(commitJson(paths.claudeMcp, mcp, config.dryRun));
  }

  if (existsSync(paths.claudeSettings)) {
    const settings = readJson(paths.claudeSettings);
    const hooks = isJsonObject(settings.hooks) ? cloneJson(settings.hooks) : undefined;
    if (hooks) {
      for (const event of Object.keys(hooks)) {
        const current = Array.isArray(hooks[event]) ? (hooks[event] as unknown[]) : [];
        const kept = current.filter((entry) => !isCortexHookGroup(entry));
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
  assignOptionalArray(existing, "plugin", removeStrings(existing.plugin, [CORTEX_OPENCODE_PLUGIN]));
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
  return plans;
}

function uninstallHermes(paths: HarnessPaths, config: ResolvedConfig): HarnessFilePlan[] {
  const plans: HarnessFilePlan[] = [];
  if (existsSync(paths.hermesSidecar)) {
    const sidecar = readJson(paths.hermesSidecar);
    delete sidecar.url;
    delete sidecar.scope;
    plans.push(commitJson(paths.hermesSidecar, sidecar, config.dryRun));
  }
  const statusPath = join(paths.hermesPluginDir, "status.json");
  if (existsSync(statusPath)) {
    const status = readJson(statusPath);
    if (status.provider === "cortex") {
      plans.push(commitJson(statusPath, {}, config.dryRun));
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
      writeBackup(backupPath, previous);
      rmSync(path, { force: true });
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
      chmodSync(path, mode);
    }
    return existed && action === "update"
      ? { path, action, backupPath, diff }
      : { path, action, diff };
  }

  mkdirSync(dirname(path), { recursive: true });
  if (existed) writeBackup(backupPath, previous);
  writeFileSync(path, nextText, mode !== undefined ? { mode } : undefined);
  if (mode !== undefined) chmodSync(path, mode);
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
  if (existsSync(backupPath)) return;
  writeFileSync(backupPath, previous, { mode: 0o600 });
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

