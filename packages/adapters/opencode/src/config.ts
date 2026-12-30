/**
 * OpenCode V2 `opencode.json` generation for Cortex.
 *
 * OpenCode V2 (local CLI 2.4.x) keeps MCP servers under `mcp.servers`; the
 * older `mcp.<name>` nesting is V1 and does not load on current builds.
 * Environment substitution is `{env:NAME}` — `$NAME` stays a literal string,
 * so a header of `"$CORTEX_API_KEY"` sends a dollar sign and a variable name.
 *
 * Cortex ships two equivalent transports:
 * - remote Streamable HTTP: `{baseUrl}/mcp`
 * - local stdio: `npx -y @mocaos/cortex-mcp`
 *
 * `codemode` defaults to `true` in OpenCode. Cortex wants its tools directly on
 * the provider tool list, so this module emits `codemode: false` unless the
 * caller opts in.
 *
 * Scope (`cortex/multi-scope@1`): a concrete `scopeId` pins the generated
 * server to one scope. Omitting it — or passing the read wildcard `"*"` —
 * leaves reads at every scope the API key is authorized to see (the MCP tools
 * clip to the key allowlist) while writes keep the server's single-scope
 * default (`scope:private`). No new `CORTEX_*` variable is introduced; the
 * generated document only references `CORTEX_URL`, `CORTEX_SCOPE` and
 * `CORTEX_API_KEY`.
 */

export const OPENCODE_SCHEMA_URL = "https://opencode.ai/config.json";

/** `cortex/multi-scope@1` read wildcard: every authorized scope. */
const ALL_SCOPES_WILDCARD = "*" as const;

export const CORTEX_MCP_DEFAULT_BASE_URL = "http://127.0.0.1:8787";
export const CORTEX_MCP_DEFAULT_COMMAND = "npx";
export const CORTEX_MCP_DEFAULT_ARGS = ["-y", "@mocaos/cortex-mcp"] as const;
export const CORTEX_MCP_DEFAULT_TIMEOUT_MS = 60_000;
export const CORTEX_MCP_DEFAULT_SERVER_NAME = "cortex";

/** Environment variable names read by `@mocaos/cortex-mcp` and the SDK. */
export const CORTEX_ENV_URL = "CORTEX_URL";
export const CORTEX_ENV_SCOPE = "CORTEX_SCOPE";
export const CORTEX_ENV_API_KEY = "CORTEX_API_KEY";

/** Skills directories OpenCode reads without extra wiring. */
export const CORTEX_DEFAULT_SKILLS_DIRS = [".opencode/skills"] as const;

/** OpenCode V2 lifecycle plugin package; loaded only when explicitly requested. */
export const OPENCODE_LIFECYCLE_PLUGIN = "@mocaos/cortex-opencode";

/** Skills source base; every skill installs from `<base>/<skill>`. */
export const CORTEX_DEFAULT_SKILLS_REPO = "https://cortexskills.org";

const SERVER_NAME_PATTERN = /^[A-Za-z0-9_-]+$/;
const ENV_NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;

export type OpenCodeTransport = "http" | "stdio" | "both";

export interface OpenCodeLocalServer {
  type: "local";
  command: string[];
  cwd?: string;
  environment?: Record<string, string>;
  disabled?: boolean;
  codemode: boolean;
  timeout?: number;
}

export interface OpenCodeRemoteServer {
  type: "remote";
  url: string;
  oauth: boolean;
  headers: Record<string, string>;
  disabled?: boolean;
  codemode: boolean;
  timeout?: number;
}

export type OpenCodeMcpServer = OpenCodeLocalServer | OpenCodeRemoteServer;

export interface OpenCodePermission {
  action: string;
  resource: string;
  effect: "allow" | "ask" | "deny";
}

export interface OpenCodePluginOptionsEntry {
  package: string;
  options?: Record<string, unknown>;
}
export type OpenCodePluginEntry = string | OpenCodePluginOptionsEntry;

export interface OpenCodeConfig {
  $schema: string;
  mcp: OpenCodeConfigMcp;
  skills?: string[];
  permissions?: OpenCodePermission[];
  /** OpenCode V2 plugin packages/paths (e.g. `@mocaos/cortex-opencode`). */
  plugins?: OpenCodePluginEntry[];
  [key: string]: unknown;
}

export interface OpenCodeConfigMcp {
  servers: Record<string, OpenCodeMcpServer>;
  [key: string]: unknown;
}

export interface OpenCodeConfigPatch {
  $schema?: string;
  mcp?: Record<string, unknown>;
  skills?: string[];
  permissions?: OpenCodePermission[];
  plugins?: OpenCodePluginEntry[];
  [key: string]: unknown;
}

export interface OpenCodeConfigOptions {
  /** Cortex server base URL without the `/mcp` suffix. */
  baseUrl?: string;
  /** Environment variable that carries the API key. Defaults to `CORTEX_API_KEY`. */
  apiKeyEnv?: string;
  /** Literal API key. Defaults to the `{env:CORTEX_API_KEY}` reference. */
  apiKey?: string;
  /** Which transports to emit. Defaults to `"both"`. */
  transport?: OpenCodeTransport;
  /** Remote server name. Defaults to `"cortex"`; stdio uses `<name>-local`. */
  serverName?: string;
  /** stdio executable. Defaults to `"npx"`. */
  command?: string;
  /** stdio arguments. Defaults to `["-y", "@mocaos/cortex-mcp"]`. */
  args?: string[];
  /**
   * Concrete scope written into the stdio environment, or referenced through
   * `scopeEnv`. Omit it (or pass the read wildcard `"*"`) to leave recall at
   * every authorized scope: the generated `CORTEX_SCOPE` value then stays a
   * `{env:CORTEX_SCOPE}` reference, so an operator can still pin one scope.
   */
  scopeId?: string;
  /** Environment variable that carries the scope. Defaults to `CORTEX_SCOPE`. */
  scopeEnv?: string;
  /** Environment variable that carries the base URL. Defaults to `CORTEX_URL`. */
  urlEnv?: string;
  /** OpenCode Code Mode grouping. Defaults to `false` so tools are direct. */
  codemode?: boolean;
  /** Per-request timeout in milliseconds. Defaults to `60000`. */
  timeoutMs?: number;
  /** Extra skill sources. Defaults to `[".opencode/skills"]`; `false` omits the key. */
  skills?: string[] | false;
  /** Permission rules, or `true` for the Cortex defaults; `false` omits the key. */
  permissions?: OpenCodePermission[] | boolean;
  /** OpenCode V2 `plugins` entries to include (for example `@mocaos/cortex-opencode`). */
  plugins?: OpenCodePluginEntry[];
  /**
   * Opt in to the Cortex lifecycle plugin (`@mocaos/cortex-opencode`).
   * Defaults to `false`, keeping tools-only installs tools-only.
   */
  enableLifecyclePlugin?: boolean;
  /**
   * Wave 108 opt-in pre-action guard. Defaults to `false` (tools-only default
   * emits no plugin entry or hook). When `true`, the lifecycle plugin is loaded
   * with `{ preActionGuard: true }`.
   */
  preActionGuard?: boolean;
}

export interface OpenCodeInstallCommandsOptions {
  baseUrl?: string;
  apiKeyEnv?: string;
  apiKey?: string;
  serverName?: string;
  command?: string;
  args?: string[];
  scopeId?: string;
  urlEnv?: string;
  scopeEnv?: string;
  /**
   * Skills source base: a site base URL (`https://cortexskills.org`, the default) or a
   * repository reference (`owner/repo`). Each skill installs from `<base>/<skill>`.
   */
  skillsRepo?: string;
  /** Skills to install. Defaults to `["cortex", "mcp"]`. */
  skills?: string[];
  /** Add `-g` for the global skill root. */
  global?: boolean;
  /**
   * Opt in to the Cortex lifecycle plugin (`@mocaos/cortex-opencode`).
   * Defaults to `false`, keeping tools-only installs tools-only.
   */
  enableLifecyclePlugin?: boolean;
  /** Opt in to pre-action hooks (implies loading the lifecycle plugin). */
  preActionGuard?: boolean;
}

export interface OpenCodeInstallCommands {
  remoteAdd: string;
  localAdd: string;
  list: string;
  skillsAdd: string;
  /** Every command in a copy-paste order, without duplicates. */
  commands: string[];
}

/**
 * Build a complete OpenCode V2 `opencode.json` payload.
 *
 * ```ts
 * buildOpenCodeConfig({ baseUrl: "https://cortex.example.com", scopeId: "scope:team" });
 * ```
 */
export function buildOpenCodeConfig(options: OpenCodeConfigOptions = {}): OpenCodeConfig {
  const transport = normalizeTransport(options.transport);
  const serverName = validateServerName(options.serverName ?? CORTEX_MCP_DEFAULT_SERVER_NAME);
  const codemode = options.codemode ?? false;
  const timeout = normalizeTimeout(options.timeoutMs);
  const scopeId = normalizeScope(options.scopeId);
  const apiKey = normalizeApiKey(options.apiKey);
  const apiKeyEnv = validateEnvName(options.apiKeyEnv ?? CORTEX_ENV_API_KEY, "apiKeyEnv");
  const urlEnv = validateEnvName(options.urlEnv ?? CORTEX_ENV_URL, "urlEnv");
  const scopeEnv = validateEnvName(options.scopeEnv ?? CORTEX_ENV_SCOPE, "scopeEnv");

  const config: OpenCodeConfig = {
    $schema: OPENCODE_SCHEMA_URL,
    mcp: { servers: {} },
  };

  if (transport === "http" || transport === "both") {
    config.mcp.servers[serverName] = buildRemoteServer({
      baseUrl: options.baseUrl ?? CORTEX_MCP_DEFAULT_BASE_URL,
      apiKey,
      apiKeyEnv,
      codemode,
      timeout,
    });
  }

  if (transport === "stdio" || transport === "both") {
    config.mcp.servers[`${serverName}-local`] = buildLocalServer({
      serverName,
      command: options.command ?? CORTEX_MCP_DEFAULT_COMMAND,
      args: options.args ?? [...CORTEX_MCP_DEFAULT_ARGS],
      scopeId,
      urlEnv,
      scopeEnv,
      apiKey,
      apiKeyEnv,
      codemode,
      timeout,
    });
  }

  const skills = normalizeSkills(options.skills);
  if (skills && skills.length > 0) config.skills = skills;

  const permissions = normalizePermissions(options.permissions, serverName);
  if (permissions && permissions.length > 0) config.permissions = permissions;

  const requestedPlugins = options.plugins ?? [];
  const preActionGuard = options.preActionGuard === true;
  const lifecycleRequested =
    options.enableLifecyclePlugin === true || preActionGuard;
  let plugins = normalizePlugins(
    lifecycleRequested
      ? [...requestedPlugins, OPENCODE_LIFECYCLE_PLUGIN]
      : requestedPlugins,
  );
  if (preActionGuard) {
    const base = (plugins ?? []).filter(
      (entry) => pluginEntryPackage(entry) !== OPENCODE_LIFECYCLE_PLUGIN,
    );
    plugins = [
      ...base,
      {
        package: OPENCODE_LIFECYCLE_PLUGIN,
        options: { preActionGuard: true },
      },
    ];
  }
  if (plugins && plugins.length > 0) config.plugins = plugins;

  return config;
}

export interface OpenCodeLifecycleProbe {
  mcpConfigured: boolean;
  pluginLoaded: boolean;
  toolsOnly: boolean;
}

/**
 * Inspect an OpenCode config for MCP wiring and the opt-in lifecycle plugin.
 * Tolerates arbitrary JSON-shaped input and never mutates it.
 */
export function probeOpenCodeLifecycleConfig(config: unknown): OpenCodeLifecycleProbe {
  const root = isPlainObject(config) ? config : {};
  const mcp = isPlainObject(root.mcp) ? root.mcp : undefined;
  const servers = mcp && isPlainObject(mcp.servers) ? mcp.servers : undefined;
  const mcpConfigured = servers !== undefined && Object.keys(servers).length > 0;

  const plugins = Array.isArray(root.plugins) ? root.plugins : [];
  const pluginLoaded = plugins.some((entry) => {
    if (typeof entry === "string") return entry.trim() === OPENCODE_LIFECYCLE_PLUGIN;
    if (isPlainObject(entry) && typeof entry.package === "string") {
      return entry.package.trim() === OPENCODE_LIFECYCLE_PLUGIN;
    }
    return false;
  });

  return {
    mcpConfigured,
    pluginLoaded,
    toolsOnly: mcpConfigured && !pluginLoaded,
  };
}

/** Serialize the generated config for `opencode.json`. */
export function serializeOpenCodeConfig(
  options: OpenCodeConfigOptions = {},
  space = 2,
): string {
  return JSON.stringify(buildOpenCodeConfig(options), null, space);
}

/**
 * Permission rules that match OpenCode's normalized `<server>_<tool>` names.
 */
export function cortexPermissions(serverName = CORTEX_MCP_DEFAULT_SERVER_NAME): OpenCodePermission[] {
  const name = validateServerName(serverName);
  return [
    { action: "tool", resource: `${name}_*`, effect: "allow" },
    { action: "tool", resource: `${name}_cortex_forget`, effect: "ask" },
  ];
}

/**
 * Merge a generated patch into an existing `opencode.json` / `opencode.jsonc`.
 *
 * - Objects merge recursively, so user providers, agents, models and unrelated
 *   MCP servers survive untouched.
 * - `skills` and `permissions` arrays are unioned, never replaced.
 * - A user-provided `$schema` is preserved.
 * - V1 `mcp.<name>` entries survive beside the new `mcp.servers` block; move
 *   them by hand only if you want the V2 shape exclusively.
 */
export function mergeOpenCodeConfig(
  existingJson: string | Record<string, unknown> | null | undefined,
  patch: OpenCodeConfigPatch,
): OpenCodeConfig {
  if (!patch || typeof patch !== "object" || Array.isArray(patch)) {
    throw new Error("mergeOpenCodeConfig: patch must be an object");
  }

  const existing = parseExistingConfig(existingJson);
  const merged = deepMerge(existing, patch as Record<string, unknown>);

  if (typeof merged.$schema !== "string" || merged.$schema.length === 0) {
    merged.$schema = OPENCODE_SCHEMA_URL;
  }

  // Revoking the opt-in through a patch without the lifecycle plugin removes
  // Cortex-owned plugin entries while preserving user plugins.
  const patchPlugins = Array.isArray((patch as Record<string, unknown>).plugins)
    ? ((patch as Record<string, unknown>).plugins as OpenCodePluginEntry[])
    : undefined;
  const patchRequestsLifecycle =
    patchPlugins !== undefined &&
    patchPlugins.some(
      (entry) => pluginEntryPackage(entry) === OPENCODE_LIFECYCLE_PLUGIN,
    );
  if (!patchRequestsLifecycle && Array.isArray(merged.plugins)) {
    const filtered = merged.plugins.filter(
      (entry) => pluginEntryPackage(entry) !== OPENCODE_LIFECYCLE_PLUGIN,
    );
    if (filtered.length === 0) delete merged.plugins;
    else merged.plugins = filtered;
  }

  const mcp = merged.mcp;
  if (isPlainObject(mcp) && !isPlainObject(mcp.servers)) {
    const servers = (patch.mcp?.servers ?? mcp) as unknown;
    if (isPlainObject(servers)) {
      merged.mcp = { ...mcp, servers };
    }
  }

  return merged as OpenCodeConfig;
}

/**
 * Exact copy-pasteable CLI commands for the OpenCode install path.
 */
export function buildOpenCodeInstallCommands(
  options: OpenCodeInstallCommandsOptions = {},
): OpenCodeInstallCommands {
  const serverName = validateServerName(options.serverName ?? CORTEX_MCP_DEFAULT_SERVER_NAME);
  const apiKeyEnv = validateEnvName(options.apiKeyEnv ?? CORTEX_ENV_API_KEY, "apiKeyEnv");
  const urlEnv = validateEnvName(options.urlEnv ?? CORTEX_ENV_URL, "urlEnv");
  const scopeEnv = validateEnvName(options.scopeEnv ?? CORTEX_ENV_SCOPE, "scopeEnv");
  const apiKey = normalizeApiKey(options.apiKey);
  const baseUrl = toMcpUrl(options.baseUrl ?? CORTEX_MCP_DEFAULT_BASE_URL);
  const scopeId = normalizeScope(options.scopeId);
  const skillsRepo = (options.skillsRepo ?? CORTEX_DEFAULT_SKILLS_REPO)
    .trim()
    .replace(/\/+$/, "");
  if (!skillsRepo) throw new Error("buildOpenCodeInstallCommands: skillsRepo is required");
  const skills = (options.skills ?? ["cortex", "mcp"]).map((skill) => skill.trim()).filter(Boolean);
  if (skills.length === 0) throw new Error("buildOpenCodeInstallCommands: at least one skill is required");

  const header = apiKey ?? envRef(apiKeyEnv);
  const remoteAdd =
    `opencode mcp add ${serverName} --url ${shellQuote(baseUrl)} ` +
    `--header ${singleQuote(`X-API-Key=${header}`)}`;

  const environment = [
    `${urlEnv}=${envRef(urlEnv)}`,
    `${scopeEnv}=${scopeEnvValue(scopeId, scopeEnv)}`,
    `${apiKeyEnv}=${apiKey ?? envRef(apiKeyEnv)}`,
  ];
  const localAdd =
    `opencode mcp add ${serverName}-local ` +
    environment.map((entry) => `--env ${shellQuote(entry)}`).join(" ") +
    ` -- ${options.command ?? CORTEX_MCP_DEFAULT_COMMAND} ` +
    (options.args ?? [...CORTEX_MCP_DEFAULT_ARGS]).map(shellQuote).join(" ");

  const skillsAdd = skills
    .map(
      (skill) =>
        `npx skills add ${shellQuote(`${skillsRepo}/${skill}`)} -a opencode` +
        (options.global ? " -g" : ""),
    )
    .join(" && ");

  const commands = [remoteAdd, localAdd, "opencode mcp list", skillsAdd];
  if (options.enableLifecyclePlugin || options.preActionGuard === true) {
    commands.push(`opencode plugin add ${OPENCODE_LIFECYCLE_PLUGIN}`);
  }
  return { remoteAdd, localAdd, list: "opencode mcp list", skillsAdd, commands };
}

// ---------------------------------------------------------------------------
// internals
// ---------------------------------------------------------------------------

function buildRemoteServer(input: {
  baseUrl: string;
  apiKey?: string;
  apiKeyEnv: string;
  codemode: boolean;
  timeout: number;
}): OpenCodeRemoteServer {
  return {
    type: "remote",
    url: toMcpUrl(input.baseUrl),
    oauth: false,
    headers: { "X-API-Key": input.apiKey ?? envRef(input.apiKeyEnv) },
    codemode: input.codemode,
    timeout: input.timeout,
  };
}

function buildLocalServer(input: {
  serverName: string;
  command: string;
  args: string[];
  scopeId?: string;
  urlEnv: string;
  scopeEnv: string;
  apiKey?: string;
  apiKeyEnv: string;
  codemode: boolean;
  timeout: number;
}): OpenCodeLocalServer {
  if (!input.command.trim()) {
    throw new Error("buildOpenCodeConfig: command must not be empty");
  }
  if (input.args.some((argument) => typeof argument !== "string")) {
    throw new Error("buildOpenCodeConfig: args must be strings");
  }
  return {
    type: "local",
    command: [input.command, ...input.args],
    environment: {
      [input.urlEnv]: envRef(input.urlEnv),
      [input.scopeEnv]: scopeEnvValue(input.scopeId, input.scopeEnv),
      [input.apiKeyEnv]: input.apiKey ?? envRef(input.apiKeyEnv),
    },
    codemode: input.codemode,
    timeout: input.timeout,
  };
}

function envRef(name: string): string {
  return `{env:${name}}`;
}

/**
 * `CORTEX_SCOPE` value for a generated config.
 *
 * A concrete scope pins writes and recall; an omitted scope or the read
 * wildcard `"*"` keeps the `{env:CORTEX_SCOPE}` reference so reads span every
 * authorized scope while writes fall back to the server's single-scope
 * default (`scope:private`). A literal `"*"` is never written: the MCP server
 * would treat it as a write target.
 */
function scopeEnvValue(scopeId: string | undefined, scopeEnv: string): string {
  if (scopeId === undefined || scopeId === ALL_SCOPES_WILDCARD) {
    return envRef(scopeEnv);
  }
  return scopeId;
}

function normalizeTransport(value: OpenCodeTransport | undefined): OpenCodeTransport {
  const transport = value ?? "both";
  if (transport !== "http" && transport !== "stdio" && transport !== "both") {
    throw new Error(
      `buildOpenCodeConfig: unknown transport "${String(transport)}" (use http, stdio or both)`,
    );
  }
  return transport;
}

function validateServerName(value: string): string {
  const name = String(value).trim();
  if (!SERVER_NAME_PATTERN.test(name)) {
    throw new Error(
      "buildOpenCodeConfig: server name must match [A-Za-z0-9_-]+ so tool names stay addressable",
    );
  }
  return name;
}

function validateEnvName(value: string, field: string): string {
  const name = String(value).trim();
  if (!ENV_NAME_PATTERN.test(name)) {
    throw new Error(
      `buildOpenCodeConfig: ${field} must be an environment variable name matching [A-Za-z_][A-Za-z0-9_]*`,
    );
  }
  return name;
}

function normalizeTimeout(value: number | undefined): number {
  const timeout = value ?? CORTEX_MCP_DEFAULT_TIMEOUT_MS;
  if (!Number.isInteger(timeout) || timeout <= 0) {
    throw new Error("buildOpenCodeConfig: timeoutMs must be a positive integer");
  }
  return timeout;
}

function normalizeScope(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  const scope = value.trim();
  if (!scope) throw new Error("buildOpenCodeConfig: scopeId must not be empty");
  return scope;
}

function normalizeApiKey(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  const apiKey = value.trim();
  if (!apiKey) throw new Error("buildOpenCodeConfig: apiKey must not be empty");
  if (apiKey.startsWith("$")) {
    throw new Error(
      `buildOpenCodeConfig: OpenCode expands {env:${apiKey.slice(1)}}, not ${apiKey} — use {env:...} or a literal key`,
    );
  }
  return apiKey;
}

function normalizeSkills(value: string[] | false | undefined): string[] | undefined {
  if (value === false) return undefined;
  const skills = value ?? [...CORTEX_DEFAULT_SKILLS_DIRS];
  if (!Array.isArray(skills)) {
    throw new Error("buildOpenCodeConfig: skills must be an array of directories or false");
  }
  const cleaned = skills.map((entry) => String(entry).trim()).filter(Boolean);
  return dedupe(cleaned);
}

function pluginEntryPackage(entry: unknown): string {
  if (typeof entry === "string") return entry.trim();
  if (isPlainObject(entry) && typeof entry.package === "string") {
    return entry.package.trim();
  }
  return "";
}

function normalizePlugins(
  value: OpenCodePluginEntry[] | undefined,
): OpenCodePluginEntry[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) {
    throw new Error("buildOpenCodeConfig: plugins must be an array of package names or paths");
  }
  const seen = new Set<string>();
  const cleaned: OpenCodePluginEntry[] = [];
  for (const entry of value) {
    if (typeof entry === "string") {
      const pkg = entry.trim();
      if (!pkg || seen.has(pkg)) continue;
      seen.add(pkg);
      cleaned.push(pkg);
      continue;
    }
    if (isPlainObject(entry) && typeof entry.package === "string") {
      const pkg = entry.package.trim();
      if (!pkg) {
        throw new Error("buildOpenCodeConfig: plugin object requires a non-empty package");
      }
      if (seen.has(pkg)) continue;
      seen.add(pkg);
      cleaned.push(
        entry.options !== undefined
          ? { package: pkg, options: { ...entry.options } }
          : { package: pkg },
      );
      continue;
    }
    throw new Error("buildOpenCodeConfig: plugins must be package names or { package } objects");
  }
  return cleaned.length > 0 ? cleaned : undefined;
}

function normalizePermissions(
  value: OpenCodePermission[] | boolean | undefined,
  serverName: string,
): OpenCodePermission[] | undefined {
  if (value === false || value === undefined) return undefined;
  if (value === true) return cortexPermissions(serverName);
  if (!Array.isArray(value)) {
    throw new Error("buildOpenCodeConfig: permissions must be an array, true or false");
  }
  for (const permission of value) {
    if (
      !permission ||
      typeof permission.action !== "string" ||
      typeof permission.resource !== "string" ||
      !["allow", "ask", "deny"].includes(permission.effect)
    ) {
      throw new Error("buildOpenCodeConfig: permission needs action, resource and effect");
    }
  }
  return dedupePermissions(value);
}

function normalizeBaseUrl(value: string): string {
  const trimmed = String(value).trim().replace(/\/+$/, "");
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`buildOpenCodeConfig: "${String(value)}" is not a valid URL`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error("buildOpenCodeConfig: baseUrl must use http or https");
  }
  return trimmed;
}

function toMcpUrl(value: string): string {
  const baseUrl = normalizeBaseUrl(value);
  return baseUrl.endsWith("/mcp") ? baseUrl : `${baseUrl}/mcp`;
}

function shellQuote(value: string): string {
  if (/^[A-Za-z0-9_./:@{}%+=,-]+$/.test(value)) return value;
  return singleQuote(value);
}

function singleQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

function parseExistingConfig(
  existingJson: string | Record<string, unknown> | null | undefined,
): Record<string, unknown> {
  if (existingJson === null || existingJson === undefined) return {};
  if (typeof existingJson === "string") {
    const text = existingJson.trim();
    if (!text) return {};
    let parsed: unknown;
    try {
      parsed = JSON.parse(stripJsonc(text));
    } catch (error) {
      throw new Error(
        `mergeOpenCodeConfig: existing config is not valid JSON/JSONC (${
          error instanceof Error ? error.message : String(error)
        })`,
      );
    }
    if (!isPlainObject(parsed)) {
      throw new Error("mergeOpenCodeConfig: existing config must be a JSON object");
    }
    return parsed;
  }
  if (!isPlainObject(existingJson)) {
    throw new Error("mergeOpenCodeConfig: existing config must be an object or a JSON string");
  }
  return existingJson;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function deepMerge(
  base: Record<string, unknown>,
  patch: Record<string, unknown>,
): Record<string, unknown> {
  const merged: Record<string, unknown> = { ...base };
  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined) continue;
    const existing = merged[key];

    if (key === "$schema" && typeof existing === "string" && existing.length > 0) {
      continue;
    }
    if (
      (key === "skills" || key === "plugins") &&
      Array.isArray(existing) &&
      Array.isArray(value)
    ) {
      if (key === "plugins") {
        const seen = new Set<string>();
        const combined: OpenCodePluginEntry[] = [];
        for (const entry of [
          ...(existing as OpenCodePluginEntry[]),
          ...(value as OpenCodePluginEntry[]),
        ]) {
          const pkg = pluginEntryPackage(entry);
          if (pkg && seen.has(pkg)) continue;
          if (pkg) seen.add(pkg);
          combined.push(cloneJson(entry));
        }
        merged[key] = combined;
      } else {
        merged[key] = dedupe([...existing, ...value].map(String));
      }
      continue;
    }
    if (key === "permissions" && Array.isArray(existing) && Array.isArray(value)) {
      merged[key] = dedupePermissions([
        ...(existing as OpenCodePermission[]),
        ...(value as OpenCodePermission[]),
      ]);
      continue;
    }
    if (isPlainObject(existing) && isPlainObject(value)) {
      merged[key] = deepMerge(existing, value);
      continue;
    }
    merged[key] = cloneJson(value);
  }
  return merged;
}

function cloneJson<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function dedupe(values: string[]): string[] {
  return [...new Set(values)];
}

function dedupePermissions(values: OpenCodePermission[]): OpenCodePermission[] {
  const seen = new Set<string>();
  const unique: OpenCodePermission[] = [];
  for (const permission of values) {
    const key = `${permission.action}\u0000${permission.resource}\u0000${permission.effect}`;
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push(permission);
  }
  return unique;
}

/**
 * Strip `//` and `/* *\/` comments plus trailing commas from JSONC while
 * respecting string literals.
 */
function stripJsonc(input: string): string {
  let withoutComments = "";
  let inString = false;
  let index = 0;

  while (index < input.length) {
    const char = input[index]!;
    if (inString) {
      withoutComments += char;
      if (char === "\\") {
        withoutComments += input[index + 1] ?? "";
        index += 2;
        continue;
      }
      if (char === '"') inString = false;
      index += 1;
      continue;
    }
    if (char === '"') {
      inString = true;
      withoutComments += char;
      index += 1;
      continue;
    }
    if (char === "/" && input[index + 1] === "/") {
      const newline = input.indexOf("\n", index);
      index = newline === -1 ? input.length : newline;
      continue;
    }
    if (char === "/" && input[index + 1] === "*") {
      const end = input.indexOf("*/", index + 2);
      index = end === -1 ? input.length : end + 2;
      continue;
    }
    withoutComments += char;
    index += 1;
  }

  let cleaned = "";
  inString = false;
  for (let cursor = 0; cursor < withoutComments.length; cursor += 1) {
    const char = withoutComments[cursor]!;
    if (inString) {
      cleaned += char;
      if (char === "\\") {
        cleaned += withoutComments[cursor + 1] ?? "";
        cursor += 1;
        continue;
      }
      if (char === '"') inString = false;
      continue;
    }
    if (char === '"') {
      inString = true;
      cleaned += char;
      continue;
    }
    if (char === ",") {
      let lookahead = cursor + 1;
      while (lookahead < withoutComments.length && /\s/.test(withoutComments[lookahead]!)) {
        lookahead += 1;
      }
      const next = withoutComments[lookahead];
      if (next === "}" || next === "]") continue;
    }
    cleaned += char;
  }
  return cleaned;
}
