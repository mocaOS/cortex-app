/**
 * Native OpenClaw adapter configuration for Cortex v2.
 *
 * OpenClaw has no memory-provider plugin surface, so the Cortex story is
 * deliberately three-part:
 *
 * 1. a skill installed into a workspace/global skills root,
 * 2. an MCP server saved in the OpenClaw registry (`mcp.servers`), and
 * 3. a cron heartbeat (`openclaw automations`) that turns deltas into evidence.
 *
 * Everything here is plain data plus exact CLI strings — no network, no
 * filesystem writes, no hidden I/O — so the package is hermetic to test and
 * safe to call from an installer.
 */

import { isAbsolute } from "node:path";

/** Transports OpenClaw can speak to an MCP server. */
export type OpenClawTransport = "stdio" | "http" | "both";

/** Per-server `toolFilter` block understood by the OpenClaw MCP registry. */
export interface OpenClawToolFilter {
  include?: string[];
  exclude?: string[];
}

/** Shared fields of an `mcp.servers.<name>` definition. */
interface OpenClawMcpServerBase {
  enabled?: boolean;
  requestTimeoutMs?: number;
  connectionTimeoutMs?: number;
  supportsParallelToolCalls?: boolean;
  toolFilter?: OpenClawToolFilter;
}

/** Local stdio server: OpenClaw spawns the command as a child process. */
export interface OpenClawStdioMcpEntry extends OpenClawMcpServerBase {
  /** Omitted in generated config; OpenClaw's default transport is stdio. */
  transport?: "stdio";
  command: string;
  args: string[];
  env?: Record<string, string>;
  cwd?: string;
}

/** Remote Streamable HTTP server. `transport` is required for this shape. */
export interface OpenClawHttpMcpEntry extends OpenClawMcpServerBase {
  transport: "streamable-http";
  url: string;
  headers?: Record<string, string>;
  /** OAuth is available for HTTP servers; Cortex keys are static headers. */
  auth?: "oauth";
}

export type OpenClawMcpServerEntry = OpenClawStdioMcpEntry | OpenClawHttpMcpEntry;

/** Patch shaped like the relevant slice of `openclaw.json`. */
export type OpenClawMcpConfigPatch = {
  mcp: { servers: Record<string, OpenClawMcpServerEntry> };
};

export type OpenClawSkillConfigPatch = {
  skills: {
    entries: Record<string, { enabled: boolean; env: Record<string, string> }>;
  };
};

export interface OpenClawMcpOptions {
  /** Cortex base URL without the `/mcp` suffix. Defaults to loopback:8787. */
  baseUrl?: string;
  /** API key. Omitted → the `${CORTEX_API_KEY}` placeholder is emitted. */
  apiKey?: string;
  /** Write scope written into `CORTEX_SCOPE`. Defaults to `"private"`. */
  scopeId?: string;
  /** Extra read scopes written into `CORTEX_SCOPE_READ` (stdio only). */
  readScopes?: string[];
  /** Absolute directory for watch cursors and upload tracking (stdio only). */
  stateDir?: string;
  /** Absolute directory the heartbeat syncs (stdio only). */
  memoryDir?: string;
  /** Which servers to emit. Defaults to `"both"` for the config patch. */
  transport?: OpenClawTransport;
  /** Registry name. Defaults to `"cortex"`; the stdio twin is `<name>-local`. */
  serverName?: string;
  /** stdio executable. Defaults to `"npx"`. */
  command?: string;
  /** stdio arguments. Defaults to `["-y", "@mocaos/cortex-mcp"]`. */
  args?: string[];
  /** Per-request timeout in milliseconds. */
  requestTimeoutMs?: number;
  /** Connection timeout in milliseconds. */
  connectionTimeoutMs?: number;
  /** Save the server but keep it out of discovery. */
  enabled?: boolean;
  /** Hide `cortex_forget` from the discovered tool catalog. */
  readOnly?: boolean;
  /** Explicit filter; merged with `readOnly` and validated against real tools. */
  toolFilter?: OpenClawToolFilter;
  /** Mark the server safe for concurrent tool calls. */
  supportsParallelToolCalls?: boolean;
  /**
   * Wave 108 unsupported pre-action opt-in surface. OpenClaw exposes no
   * pre-action tool boundary, so requesting it is explicitly refused with zero
   * hooks emitted (default `false`).
   */
  preActionGuard?: boolean;
}

export interface OpenClawSkillEnvOptions {
  baseUrl?: string;
  apiKey?: string;
  scopeId?: string;
  readScopes?: string[];
  /** Absolute path; OpenClaw does not expand `~` in env values. */
  stateDir?: string;
  /** Absolute path; the local memory file the heartbeat keeps warm. */
  memoryDir?: string;
  /** Entry key under `skills.entries`. Defaults to `"cortex"`. */
  skillName?: string;
  enabled?: boolean;
  /** Extra variables merged last (still validated for safety). */
  extraEnv?: Record<string, string>;
}

export interface OpenClawCronOptions {
  /** Agent that owns the automation. Omit to use OpenClaw's resolved default. */
  agent?: string;
  /** IANA timezone for both schedules. */
  timezone?: string;
  /** Memory-hygiene cadence. Defaults to every 30 minutes. */
  hygieneCron?: string;
  /** Builder-worker cadence. Defaults to hourly. */
  builderCron?: string;
  /** Scope the hygiene pass reads/watches. */
  scopeId?: string;
  /** Read scopes the hygiene pass may watch beyond `scopeId`. */
  readScopes?: string[];
  /** Wall-clock ceiling per run, in seconds. Defaults to 300. */
  timeoutSeconds?: number;
}

export interface OpenClawCronJob {
  name: string;
  description: string;
  schedule: { cron: string; tz?: string };
  session: "isolated";
  agent?: string;
  prompt: string;
  delivery: "none";
  timeoutSeconds: number;
}

export interface OpenClawCronSchedule {
  timezone?: string;
  jobs: OpenClawCronJob[];
}

export interface OpenClawInstallCommandsOptions extends OpenClawMcpOptions, OpenClawSkillEnvOptions, OpenClawCronOptions {
  /**
   * Local skill directory passed to `openclaw skills install`.
   * Defaults to the shipped OpenClaw skill in this repository.
   */
  skillSource?: string;
  /** Target the shared `~/.openclaw/skills` root instead of the workspace. */
  globalSkill?: boolean;
}

export interface OpenClawInstallCommands {
  installSkill: string;
  installSkillGlobal: string;
  updateSkills: string;
  addStdio: string;
  setHttp: string;
  configureTools?: string;
  doctor: string;
  automations: string[];
  /** Ordered, copy-pasteable install sequence. */
  sequence: string[];
  /** Typed unsupported report, present only when pre-action was requested. */
  preActionGuard?: {
    requested: true;
    supported: false;
    boundary: "unsupported";
    applied: false;
    hooksEmitted: 0;
    reason: string;
  };
}

/** Minimal openclaw.json shape: everything beyond our patch is preserved. */
export type OpenClawConfig = Record<string, unknown>;
export type OpenClawConfigInput = string | OpenClawConfig | null | undefined;

export const CORTEX_OPENCLAW_DEFAULT_BASE_URL = "http://127.0.0.1:8787";
export const CORTEX_OPENCLAW_DEFAULT_SCOPE = "private";
export const CORTEX_OPENCLAW_SERVER_NAME = "cortex";
export const CORTEX_OPENCLAW_SKILL_NAME = "cortex";
export const CORTEX_OPENCLAW_DEFAULT_SKILL_SOURCE = "./apps/skills-portal/public/openclaw";
export const CORTEX_MCP_COMMAND = "npx";
export const CORTEX_MCP_ARGS = ["-y", "@mocaos/cortex-mcp"] as const;
export const CORTEX_OPENCLAW_DEFAULT_REQUEST_TIMEOUT_MS = 60_000;
export const CORTEX_OPENCLAW_DEFAULT_CONNECTION_TIMEOUT_MS = 15_000;
export const CORTEX_OPENCLAW_DEFAULT_CRON_TIMEOUT_SECONDS = 300;
export const CORTEX_OPENCLAW_HYGIENE_CRON = "*/30 * * * *";
export const CORTEX_OPENCLAW_BUILDER_CRON = "0 * * * *";

/** The eight tools a Cortex MCP server exposes (deterministic order). */
export const CORTEX_MCP_TOOL_NAMES = [
  "cortex_assert",
  "cortex_forget",
  "cortex_graph",
  "cortex_recall",
  "cortex_record",
  "cortex_scopes",
  "cortex_watch",
  "cortex_work",
] as const;

export type CortexMcpToolName = (typeof CORTEX_MCP_TOOL_NAMES)[number];

const UNSAFE_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const SERVER_NAME_PATTERN = /^[A-Za-z0-9_-]+$/;
const SCOPE_ID_PATTERN = /^[A-Za-z0-9_.:-]+$/;
const SKILL_ENTRY_PATTERN = /^[A-Za-z0-9_-]+$/;
const CRON_ITEM_PATTERN = /^(\*|\d{1,2}(?:-\d{1,2})?)(?:\/(\d{1,2}))?$/;
const CRON_BOUNDS: ReadonlyArray<readonly [number, number]> = [
  [0, 59],
  [0, 23],
  [1, 31],
  [1, 12],
  [0, 7],
];
const CRON_LABELS = ["minute", "hour", "day-of-month", "month", "day-of-week"] as const;

/**
 * Build one `mcp.servers.<name>` definition.
 *
 * `transport` defaults to `"http"` because that is the shared-hub shape; pass
 * `"stdio"` for the local Node process. For both at once use
 * {@link buildOpenClawMcpConfig}.
 */
export function buildOpenClawMcpEntry(options: OpenClawMcpOptions = {}): OpenClawMcpServerEntry {
  const transport = options.transport ?? "http";
  if (transport !== "stdio" && transport !== "http") {
    throw new Error(
      `buildOpenClawMcpEntry: unknown transport "${String(transport)}" — use buildOpenClawMcpConfig() for "both"`,
    );
  }

  const baseUrl = normalizeBaseUrl(options.baseUrl, "buildOpenClawMcpEntry");
  const serverName = normalizeServerName(options.serverName ?? CORTEX_OPENCLAW_SERVER_NAME);
  const timeout = normalizeTimeout(
    options.requestTimeoutMs,
    CORTEX_OPENCLAW_DEFAULT_REQUEST_TIMEOUT_MS,
    "requestTimeoutMs",
  );
  const connectionTimeout = normalizeTimeout(
    options.connectionTimeoutMs,
    CORTEX_OPENCLAW_DEFAULT_CONNECTION_TIMEOUT_MS,
    "connectionTimeoutMs",
  );
  const toolFilter = normalizeToolFilter(options, serverName);

  const shared: OpenClawMcpServerBase = {
    requestTimeoutMs: timeout,
    connectionTimeoutMs: connectionTimeout,
  };
  if (toolFilter.include !== undefined || toolFilter.exclude !== undefined) {
    shared.toolFilter = toolFilter;
  }
  if (options.enabled !== undefined) shared.enabled = options.enabled;
  if (options.supportsParallelToolCalls !== undefined) {
    shared.supportsParallelToolCalls = options.supportsParallelToolCalls;
  }

  return transport === "http"
    ? buildHttpEntry(options, baseUrl, shared)
    : buildStdioEntry(options, baseUrl, shared);
}

/**
 * Build the `mcp.servers` patch: remote `cortex`, local `cortex-local`, or both.
 * Defaults to both, which is the documented OpenClaw story (hub when reachable,
 * local stdio when not).
 */
export function buildOpenClawMcpConfig(
  options: OpenClawMcpOptions = {},
): OpenClawMcpConfigPatch {
  const transport = options.transport ?? "both";
  if (transport !== "stdio" && transport !== "http" && transport !== "both") {
    throw new Error(`buildOpenClawMcpConfig: unknown transport "${String(transport)}"`);
  }
  const serverName = normalizeServerName(options.serverName ?? CORTEX_OPENCLAW_SERVER_NAME);
  const servers: Record<string, OpenClawMcpServerEntry> = {};

  if (transport === "http" || transport === "both") {
    servers[serverName] = buildOpenClawMcpEntry({ ...options, transport: "http" });
  }
  if (transport === "stdio" || transport === "both") {
    const stdioName = transport === "both" ? normalizeServerName(`${serverName}-local`) : serverName;
    servers[stdioName] = buildOpenClawMcpEntry({
      ...options,
      transport: "stdio",
      serverName: stdioName,
    });
  }

  return { mcp: { servers } };
}

/** Serialize the `mcp.servers` patch for diffing or committing. */
export function serializeOpenClawMcpConfig(options: OpenClawMcpOptions = {}, space = 2): string {
  return JSON.stringify(buildOpenClawMcpConfig(options), null, space);
}

/**
 * Build the `skills.entries.<name>` patch that injects `CORTEX_*` variables for
 * the agent run. OpenClaw applies these to the host process only; sandboxed
 * agents need the same variables in the sandbox environment.
 */
export function buildOpenClawSkillEnv(
  options: OpenClawSkillEnvOptions = {},
): OpenClawSkillConfigPatch {
  const skillName = validateSkillEntryName(options.skillName ?? CORTEX_OPENCLAW_SKILL_NAME);
  const baseUrl = normalizeBaseUrl(options.baseUrl, "buildOpenClawSkillEnv");
  const scopeId = normalizeScopeId(options.scopeId, "buildOpenClawSkillEnv");
  const env: Record<string, string> = {};

  env.CORTEX_URL = baseUrl;
  env.CORTEX_API_KEY = normalizeApiKey(options.apiKey);
  env.CORTEX_SCOPE = scopeId;

  const readScopes = normalizeReadScopes(options.readScopes, "buildOpenClawSkillEnv");
  if (readScopes.length > 0) env.CORTEX_SCOPE_READ = readScopes.join(",");

  if (options.stateDir !== undefined) {
    env.CORTEX_STATE_DIR = normalizeAbsoluteDir(
      options.stateDir,
      "stateDir",
      "buildOpenClawSkillEnv",
    );
  }
  if (options.memoryDir !== undefined) {
    env.CORTEX_MEMORY_DIR = normalizeAbsoluteDir(
      options.memoryDir,
      "memoryDir",
      "buildOpenClawSkillEnv",
    );
  }

  for (const [key, value] of Object.entries(options.extraEnv ?? {})) {
    assertSafeKey(key, ["skills", "entries", skillName, "env"]);
    if (typeof value !== "string" || value.trim() === "") {
      throw new Error(`buildOpenClawSkillEnv: extraEnv.${key} must be a non-empty string`);
    }
    env[key] = value;
  }

  return {
    skills: {
      entries: {
        [skillName]: { enabled: options.enabled ?? true, env },
      },
    },
  };
}

/** Combine the MCP and skill patches into one `openclaw.json` patch. */
export function buildOpenClawConfig(
  options: OpenClawMcpOptions & OpenClawSkillEnvOptions = {},
): OpenClawConfig {
  const merged = mergeOpenClawConfig(
    {},
    mergeOpenClawConfig(buildOpenClawMcpConfig(options), buildOpenClawSkillEnv(options)),
  );
  if (options.preActionGuard === true) {
    merged.preActionGuard = true;
    merged.preActionGuardBoundary = "unsupported";
    merged.preActionGuardApplied = false;
    merged.preActionGuardReason =
      "OpenClaw exposes skill/MCP/cron surfaces but no pre-action tool boundary; no hook emitted";
  }
  return merged;
}

/**
 * Deep-merge a Cortex patch into an existing `openclaw.json` without touching
 * unrelated user config (providers, agents, channels, other MCP servers, other
 * skills). Arrays are replaced, objects are merged, `undefined` keeps the
 * existing value, and `__proto__`/`constructor`/`prototype` are rejected.
 *
 * Accepts a JSON string (as read from disk) or an already-parsed object and
 * never mutates its inputs.
 */
export function mergeOpenClawConfig(
  existing: OpenClawConfigInput,
  patch: OpenClawConfig | OpenClawMcpConfigPatch | OpenClawSkillConfigPatch,
): OpenClawConfig {
  if (!isPlainObject(patch)) {
    throw new Error("mergeOpenClawConfig: patch must be a plain object");
  }
  assertSafePatch(patch, []);
  const base = parseExistingConfig(existing);
  return mergeValue(base, patch, []) as OpenClawConfig;
}

/** Serialize a merged config for writing to `~/.openclaw/openclaw.json`. */
export function serializeOpenClawConfig(
  existing: OpenClawConfigInput,
  patch: OpenClawConfig | OpenClawMcpConfigPatch | OpenClawSkillConfigPatch,
  space = 2,
): string {
  return JSON.stringify(mergeOpenClawConfig(existing, patch), null, space);
}

/**
 * Build the two recurring OpenClaw automations that replace the Hermes
 * heartbeat:
 *
 * - `cortex-memory-hygiene` polls `cortex_watch` and records deltas as evidence,
 * - `cortex-builder-worker` claims one compile work order and submits
 *   operation-JSON through `cortex_work`.
 *
 * Both run isolated, deliver nothing, and answer exactly `NO_REPLY` when there
 * is nothing to do — a heartbeat that announces every wake-up is noise.
 */
export function buildOpenClawCronSchedule(
  options: OpenClawCronOptions = {},
): OpenClawCronSchedule {
  const timezone = options.timezone === undefined ? undefined : normalizeTimezone(options.timezone);
  const hygieneCron = validateCron(
    options.hygieneCron ?? CORTEX_OPENCLAW_HYGIENE_CRON,
    "hygieneCron",
  );
  const builderCron = validateCron(
    options.builderCron ?? CORTEX_OPENCLAW_BUILDER_CRON,
    "builderCron",
  );
  const agent = normalizeAgent(options.agent);
  const scopeId = normalizeScopeId(options.scopeId, "buildOpenClawCronSchedule");
  const readScopes = normalizeReadScopes(options.readScopes, "buildOpenClawCronSchedule");
  const timeoutSeconds = normalizeSeconds(
    options.timeoutSeconds,
    CORTEX_OPENCLAW_DEFAULT_CRON_TIMEOUT_SECONDS,
  );

  const hygiene: OpenClawCronJob = {
    name: "cortex-memory-hygiene",
    description: "Watch Cortex scopes for deltas and fold them into durable memory.",
    schedule: withTimezone(hygieneCron, timezone),
    session: "isolated",
    prompt: hygienePrompt(scopeId, readScopes),
    delivery: "none",
    timeoutSeconds,
  };
  const builder: OpenClawCronJob = {
    name: "cortex-builder-worker",
    description: "Claim one open Cortex compile work order and submit operation-JSON.",
    schedule: withTimezone(builderCron, timezone),
    session: "isolated",
    prompt: builderPrompt(scopeId),
    delivery: "none",
    timeoutSeconds,
  };
  if (agent !== undefined) {
    hygiene.agent = agent;
    builder.agent = agent;
  }

  return timezone === undefined
    ? { jobs: [hygiene, builder] }
    : { timezone, jobs: [hygiene, builder] };
}

/**
 * Exact copy-pasteable install commands for OpenClaw.
 *
 * `openclaw mcp add` is used for the stdio shape (flags, no JSON parsing),
 * `openclaw mcp set` for the HTTP shape (JSON object), and `openclaw mcp doctor
 * cortex --probe` to prove the saved server actually starts and lists tools.
 *
 * `sequence` registers one canonical `<serverName>` entry: HTTP unless
 * `transport: "stdio"`. Both transports can only coexist as separate registry
 * names, which is what {@link buildOpenClawMcpConfig} emits for hand-editing.
 */
export function buildOpenClawInstallCommands(
  options: OpenClawInstallCommandsOptions = {},
): OpenClawInstallCommands {
  const skillSource = normalizeSkillSource(
    options.skillSource ?? CORTEX_OPENCLAW_DEFAULT_SKILL_SOURCE,
  );
  const serverName = normalizeServerName(options.serverName ?? CORTEX_OPENCLAW_SERVER_NAME);
  const mcpOptions: OpenClawMcpOptions = { ...options, serverName };
  const httpEntry = buildOpenClawMcpEntry({ ...mcpOptions, transport: "http" });
  const stdioEntry = buildOpenClawMcpEntry({ ...mcpOptions, transport: "stdio" });
  const cron = buildOpenClawCronSchedule(options);

  const installSkill = shellJoin([
    "openclaw",
    "skills",
    "install",
    skillSource,
    "--as",
    validateSkillEntryName(options.skillName ?? CORTEX_OPENCLAW_SKILL_NAME),
  ]);
  const installSkillGlobal = `${installSkill} --global`;
  const updateSkills = "openclaw skills update --all";

  const addStdioArgs = ["openclaw", "mcp", "add", serverName];
  const stdio = stdioEntry as OpenClawStdioMcpEntry;
  addStdioArgs.push("--command", stdio.command);
  for (const arg of stdio.args) addStdioArgs.push("--arg", arg);
  for (const [key, value] of Object.entries(stdio.env ?? {})) {
    addStdioArgs.push("--env", `${key}=${value}`);
  }
  if (stdio.cwd !== undefined) addStdioArgs.push("--cwd", stdio.cwd);
  const addStdio = shellJoin(addStdioArgs);

  const setHttp = shellJoin([
    "openclaw",
    "mcp",
    "set",
    serverName,
    JSON.stringify(httpEntry),
  ]);
  const doctor = shellJoin(["openclaw", "mcp", "doctor", serverName, "--probe"]);

  const filter = (httpEntry as OpenClawHttpMcpEntry).toolFilter;
  const filterParts = ["openclaw", "mcp", "tools", serverName];
  if (filter?.include && filter.include.length > 0) {
    filterParts.push("--include", filter.include.join(","));
  }
  if (filter?.exclude && filter.exclude.length > 0) {
    filterParts.push("--exclude", filter.exclude.join(","));
  }
  const configureTools = filterParts.length > 4 ? shellJoin(filterParts) : undefined;

  const automations = cron.jobs.map((job) => cronCommand(job, cron.timezone));

  const commands: OpenClawInstallCommands = {
    installSkill,
    installSkillGlobal,
    updateSkills,
    addStdio,
    setHttp,
    doctor,
    automations,
    sequence: [],
  };
  if (configureTools !== undefined) commands.configureTools = configureTools;

  const sequence = [commands.installSkill];
  if (options.transport === "stdio") {
    sequence.push(commands.addStdio);
  } else {
    sequence.push(commands.setHttp);
  }
  if (commands.configureTools !== undefined) sequence.push(commands.configureTools);
  sequence.push(commands.doctor, commands.updateSkills, ...commands.automations);
  commands.sequence = sequence;
  if (options.preActionGuard === true) {
    commands.preActionGuard = {
      requested: true,
      supported: false,
      boundary: "unsupported",
      applied: false,
      hooksEmitted: 0,
      reason:
        "OpenClaw exposes skill/MCP/cron surfaces but no pre-action tool boundary; no hook emitted",
    };
  }

  return commands;
}

// ---------------------------------------------------------------------------
// MCP entry builders
// ---------------------------------------------------------------------------

function buildHttpEntry(
  options: OpenClawMcpOptions,
  baseUrl: string,
  shared: OpenClawMcpServerBase,
): OpenClawHttpMcpEntry {
  const entry: OpenClawHttpMcpEntry = {
    transport: "streamable-http",
    url: toMcpUrl(baseUrl),
    headers: { "X-API-Key": normalizeApiKey(options.apiKey) },
    ...shared,
  };
  return entry;
}

function buildStdioEntry(
  options: OpenClawMcpOptions,
  baseUrl: string,
  shared: OpenClawMcpServerBase,
): OpenClawStdioMcpEntry {
  const env: Record<string, string> = {
    CORTEX_URL: baseUrl,
    CORTEX_API_KEY: normalizeApiKey(options.apiKey),
    CORTEX_SCOPE: normalizeScopeId(options.scopeId, "buildOpenClawMcpEntry"),
  };
  const readScopes = normalizeReadScopes(options.readScopes, "buildOpenClawMcpEntry");
  if (readScopes.length > 0) env.CORTEX_SCOPE_READ = readScopes.join(",");
  if (options.stateDir !== undefined) {
    env.CORTEX_STATE_DIR = normalizeAbsoluteDir(
      options.stateDir,
      "stateDir",
      "buildOpenClawMcpEntry",
    );
  }
  if (options.memoryDir !== undefined) {
    env.CORTEX_MEMORY_DIR = normalizeAbsoluteDir(
      options.memoryDir,
      "memoryDir",
      "buildOpenClawMcpEntry",
    );
  }

  const entry: OpenClawStdioMcpEntry = {
    command: options.command ?? CORTEX_MCP_COMMAND,
    args: options.args ? [...options.args] : [...CORTEX_MCP_ARGS],
    env,
    ...shared,
  };
  return entry;
}

// ---------------------------------------------------------------------------
// Cron prompts
// ---------------------------------------------------------------------------

function hygienePrompt(scopeId: string, readScopes: string[]): string {
  const watched =
    readScopes.length > 0
      ? `the scopes in CORTEX_SCOPE (${scopeId}) and CORTEX_SCOPE_READ (${readScopes.join(", ")})`
      : `the scopes in CORTEX_SCOPE (${scopeId})`;
  return [
    "Load the cortex skill.",
    `Call cortex_watch for ${watched} since the cursor stored in CORTEX_STATE_DIR.`,
    "If there are no changes, reply with exactly NO_REPLY and stop.",
    "If there are changes, summarise each one, record the summary with cortex_record using source_class agent_derived, and append one line per change to CORTEX_MEMORY_DIR/MEMORY.md.",
    "Call cortex_recall once for the changed topic so the summary is stored with a citation instead of from improvisation.",
    "Never record that the heartbeat woke up, and never assert a belief from your own summary without quoting the underlying evidence.",
  ].join(" ");
}

function builderPrompt(scopeId: string): string {
  return [
    "Load the cortex skill.",
    `Call cortex_work with action list, scope_id ${scopeId}, status open, kind compile, limit 1.`,
    "If no work order is open, reply with exactly NO_REPLY and stop.",
    "Otherwise claim exactly one work order with action claim and a short lease, read only the evidence ids listed in its cites, and submit action submit with operation-JSON (added/merged/superseded entries that quote the prior text verbatim).",
    "Release the lease if you cannot submit. Never widen the scope, never assert human authority, and never invent a citation.",
  ].join(" ");
}

// ---------------------------------------------------------------------------
// Validation and merging helpers
// ---------------------------------------------------------------------------

function normalizeBaseUrl(input: string | undefined, caller: string): string {
  const raw = String(input ?? CORTEX_OPENCLAW_DEFAULT_BASE_URL).trim().replace(/\/+$/, "");
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error(`${caller}: baseUrl is not a valid URL: "${String(input)}"`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`${caller}: baseUrl must use http or https, got "${parsed.protocol}"`);
  }
  return raw;
}

function toMcpUrl(baseUrl: string): string {
  return baseUrl.endsWith("/mcp") ? baseUrl : `${baseUrl}/mcp`;
}

function normalizeApiKey(input: string | undefined): string {
  const trimmed = input?.trim();
  return trimmed ? trimmed : "${CORTEX_API_KEY}";
}

function normalizeScopeId(input: string | undefined, caller: string): string {
  const scopeId = String(input ?? CORTEX_OPENCLAW_DEFAULT_SCOPE).trim();
  if (!SCOPE_ID_PATTERN.test(scopeId)) {
    throw new Error(
      `${caller}: scopeId "${scopeId}" must match [A-Za-z0-9_.:-]+ (use commas only in readScopes)`,
    );
  }
  return scopeId;
}

function normalizeReadScopes(input: string[] | undefined, caller: string): string[] {
  if (input === undefined) return [];
  const seen = new Set<string>();
  return input.map((scope) => {
    const scopeId = normalizeScopeId(scope, caller);
    if (seen.has(scopeId)) {
      throw new Error(`${caller}: duplicate read scope "${scopeId}"`);
    }
    seen.add(scopeId);
    return scopeId;
  });
}

function normalizeAbsoluteDir(input: string, field: string, caller: string): string {
  const value = input.trim();
  if (value === "") {
    throw new Error(`${caller}: ${field} must be a non-empty absolute path`);
  }
  if (value.startsWith("~")) {
    throw new Error(
      `${caller}: ${field} must not use "~" — OpenClaw does not expand it in env values: "${input}"`,
    );
  }
  if (!isAbsolute(value)) {
    throw new Error(`${caller}: ${field} must be an absolute path, got "${input}"`);
  }
  return value;
}

function normalizeServerName(input: string): string {
  const name = input.trim();
  if (!SERVER_NAME_PATTERN.test(name)) {
    throw new Error(
      `buildOpenClawMcpEntry: server name "${input}" must match [A-Za-z0-9_-]+`,
    );
  }
  return name;
}

function validateSkillEntryName(input: string): string {
  const name = input.trim();
  if (!SKILL_ENTRY_PATTERN.test(name)) {
    throw new Error(`skills.entries name "${input}" must match [A-Za-z0-9_-]+`);
  }
  return name;
}

function normalizeTimeout(
  value: number | undefined,
  fallback: number,
  field: string,
): number {
  if (value === undefined) return fallback;
  if (!Number.isInteger(value) || value <= 0) {
    throw new Error(`buildOpenClawMcpEntry: ${field} must be a positive integer number of ms`);
  }
  return value;
}

function normalizeSeconds(value: number | undefined, fallback: number): number {
  if (value === undefined) return fallback;
  if (!Number.isInteger(value) || value <= 0) {
    throw new Error("buildOpenClawCronSchedule: timeoutSeconds must be a positive integer");
  }
  return value;
}

function normalizeAgent(input: string | undefined): string | undefined {
  if (input === undefined) return undefined;
  const agent = input.trim();
  if (!SERVER_NAME_PATTERN.test(agent)) {
    throw new Error(`buildOpenClawCronSchedule: agent "${input}" must match [A-Za-z0-9_-]+`);
  }
  return agent;
}

function normalizeToolFilter(
  options: OpenClawMcpOptions,
  serverName: string,
): OpenClawToolFilter {
  const include = validateToolNames(options.toolFilter?.include, "include", serverName);
  const exclude = validateToolNames(options.toolFilter?.exclude, "exclude", serverName);

  if (options.readOnly && !exclude.includes("cortex_forget")) {
    if (include.length > 0 && include.includes("cortex_forget")) {
      throw new Error(
        `buildOpenClawMcpEntry: readOnly hides cortex_forget but toolFilter.include lists it`,
      );
    }
    exclude.push("cortex_forget");
  }

  const overlap = include.filter((tool) => exclude.includes(tool));
  if (overlap.length > 0) {
    throw new Error(
      `buildOpenClawMcpEntry: toolFilter.${serverName} both includes and excludes ${overlap.join(", ")}`,
    );
  }

  const filter: OpenClawToolFilter = {};
  if (include.length > 0) filter.include = include;
  if (exclude.length > 0) filter.exclude = exclude;
  return filter;
}

function validateToolNames(
  input: string[] | undefined,
  field: "include" | "exclude",
  serverName: string,
): string[] {
  if (input === undefined) return [];
  const seen = new Set<string>();
  return input.map((raw) => {
    const name = raw.trim();
    if (!(CORTEX_MCP_TOOL_NAMES as readonly string[]).includes(name)) {
      throw new Error(
        `buildOpenClawMcpEntry: toolFilter.${field} for "${serverName}" names unknown tool "${raw}"`,
      );
    }
    if (seen.has(name)) {
      throw new Error(
        `buildOpenClawMcpEntry: toolFilter.${field} for "${serverName}" repeats "${name}"`,
      );
    }
    seen.add(name);
    return name;
  });
}

function normalizeTimezone(input: string): string {
  const tz = input.trim();
  if (tz === "") {
    throw new Error("buildOpenClawCronSchedule: timezone must not be empty");
  }
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tz }).format(0);
  } catch {
    throw new Error(`buildOpenClawCronSchedule: timezone "${input}" is not a valid IANA zone`);
  }
  return tz;
}

function withTimezone(cron: string, tz: string | undefined): { cron: string; tz?: string } {
  return tz === undefined ? { cron } : { cron, tz };
}

/** Validate a five-field cron expression; returns the normalized form. */
export function validateCron(expression: string, label = "cron"): string {
  const fields = expression.trim().split(/\s+/);
  if (fields.length !== 5) {
    throw new Error(
      `${label}: expected a 5-field cron expression, got "${expression}" (example: "*/30 * * * *")`,
    );
  }
  for (let index = 0; index < fields.length; index += 1) {
    validateCronField(fields[index]!, index, expression, label);
  }
  return fields.join(" ");
}

function validateCronField(
  field: string,
  index: number,
  expression: string,
  label: string,
): void {
  const bounds = CRON_BOUNDS[index]!;
  const [min, max] = bounds;
  for (const item of field.split(",")) {
    const match = CRON_ITEM_PATTERN.exec(item);
    if (match === null) {
      throw new Error(
        `${label}: invalid ${CRON_LABELS[index]} field "${item}" in "${expression}"`,
      );
    }
    const [, range, stepRaw] = match;
    if (range !== "*" && range !== undefined) {
      const [startRaw, endRaw] = range.split("-");
      const start = Number(startRaw);
      const end = endRaw === undefined ? start : Number(endRaw);
      if (!inBounds(start, min, max) || !inBounds(end, min, max) || start > end) {
        throw new Error(
          `${label}: ${CRON_LABELS[index]} value "${range}" is outside ${min}-${max} in "${expression}"`,
        );
      }
    }
    if (stepRaw !== undefined) {
      const step = Number(stepRaw);
      if (!Number.isInteger(step) || step <= 0 || step > max - min + 1) {
        throw new Error(
          `${label}: invalid step "/${stepRaw}" in ${CRON_LABELS[index]} of "${expression}"`,
        );
      }
    }
  }
}

function inBounds(value: number, min: number, max: number): boolean {
  return Number.isInteger(value) && value >= min && value <= max;
}

function normalizeSkillSource(input: string): string {
  const source = input.trim();
  if (source === "") {
    throw new Error("buildOpenClawInstallCommands: skillSource must not be empty");
  }
  if (source.includes("\n") || source.includes("\r")) {
    throw new Error("buildOpenClawInstallCommands: skillSource must be a single line");
  }
  return source;
}

function cronCommand(job: OpenClawCronJob, timezone: string | undefined): string {
  const parts = [
    "openclaw",
    "automations",
    "create",
    job.schedule.cron,
    job.prompt,
    "--name",
    job.name,
    "--session",
    job.session,
    "--no-deliver",
    "--timeout-seconds",
    String(job.timeoutSeconds),
  ];
  if (timezone !== undefined) parts.push("--tz", timezone);
  if (job.agent !== undefined) parts.push("--agent", job.agent);
  return shellJoin(parts);
}

/** Quote a single argv value for POSIX shells, leaving safe tokens bare. */
export function shellQuote(value: string): string {
  if (/^[A-Za-z0-9_@%+=:,./-]+$/.test(value)) return value;
  return `'${value.replaceAll("'", `'\\''`)}'`;
}

function shellJoin(parts: string[]): string {
  return parts.map(shellQuote).join(" ");
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value) as object | null;
  return proto === Object.prototype || proto === null;
}

function parseExistingConfig(existing: OpenClawConfigInput): OpenClawConfig {
  if (existing === null || existing === undefined) return {};
  if (typeof existing === "string") {
    const trimmed = existing.trim();
    if (trimmed === "") return {};
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch (error) {
      throw new Error(
        `mergeOpenClawConfig: existing config is not valid JSON (${(error as Error).message})`,
      );
    }
    if (!isPlainObject(parsed)) {
      throw new Error("mergeOpenClawConfig: existing config must be a JSON object");
    }
    return parsed;
  }
  if (!isPlainObject(existing)) {
    throw new Error("mergeOpenClawConfig: existing config must be an object or JSON string");
  }
  return existing;
}

function mergeValue(base: unknown, patch: unknown, path: string[]): unknown {
  if (patch === undefined) return clone(base);
  if (isPlainObject(base) && isPlainObject(patch)) {
    const merged: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(base)) {
      assertSafeKey(key, path);
      merged[key] = clone(value);
    }
    for (const [key, value] of Object.entries(patch)) {
      assertSafeKey(key, path);
      merged[key] = Object.prototype.hasOwnProperty.call(merged, key)
        ? mergeValue(merged[key], value, [...path, key])
        : clone(value);
    }
    return merged;
  }
  return clone(patch);
}

function clone<T>(value: T): T {
  if (value === null || typeof value !== "object") return value;
  return structuredClone(value);
}

function assertSafeKey(key: string, path: string[]): void {
  if (!UNSAFE_KEYS.has(key)) return;
  const at = [...path, key].join(".");
  throw new Error(
    `mergeOpenClawConfig: refusing unsafe key "${key}" at ${at} (__proto__/constructor/prototype)`,
  );
}

/** Reject prototype-polluting keys anywhere in a patch before cloning it. */
function assertSafePatch(value: unknown, path: string[]): void {
  if (Array.isArray(value)) {
    value.forEach((item, index) => assertSafePatch(item, [...path, String(index)]));
    return;
  }
  if (!isPlainObject(value)) return;
  for (const [key, nested] of Object.entries(value)) {
    assertSafeKey(key, path);
    assertSafePatch(nested, [...path, key]);
  }
}
