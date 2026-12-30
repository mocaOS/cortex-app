/**
 * Claude Code configuration generation for Cortex v2.
 *
 * Claude Code has one rule that silently breaks a Cortex install: a `url`
 * entry in `.mcp.json` **must** carry `"type": "http"` (or the accepted alias
 * `"streamable-http"`). Without it the entry is read as stdio and skipped, so
 * `/mcp` lists a server that never connects. Every builder here emits the type
 * field and {@link mergeClaudeMcpJson} repairs existing entries that lost it.
 *
 * `${VAR}` / `${VAR:-default}` expansion is supported in `command`, `args`,
 * `env`, `url` and `headers`; a literal `$VAR` is not, so secrets stay as
 * `${CORTEX_API_KEY}` placeholders in a committed `.mcp.json`.
 *
 * Claude Code also exposes lifecycle hooks in `.claude/settings.json`. Cortex
 * uses three default hooks plus one explicit opt-in hook:
 * - `SessionStart`: a deterministic, cache-stable brief (fixed query and
 *   budget, fenced context only, no timestamps) so prompt caching stays warm.
 * - `UserPromptSubmit`: a fast fenced `cortex recall --json` for the user's
 *   prompt, with a short timeout so the turn never stalls.
 * - `PreCompact`: a durable, content-addressed, signed checkpoint written
 *   through `cortex record` before the transcript is rewritten. A failed
 *   checkpoint exits 2, so compaction fails closed instead of silently losing
 *   evidence.
 * - `Stop` (opt-in via `stopCheckpoint: true` / `include: ["Stop"]`): a small,
 *   refs-only session checkpoint written through `cortex record` with the
 *   transcript path and digest. It is bounded, only writes in the configured
 *   scope, and fails open when the CLI/daemon is offline.
 *
 * Generated hooks use a portable `node` (or `bun`) JSON/crypto one-liner
 * instead of external `jq` / `sha256sum` binaries, so a fresh Claude Code
 * install works without extra shell tools. Recall hooks exit 0 with no output
 * when the CLI or daemon is offline.
 *
 * Everything is plain data plus exact CLI strings — no network, no filesystem
 * writes, no clock — so the package is hermetic to test and safe to call from
 * an installer.
 */

/** Transports Claude Code can speak to an MCP server. */
export type ClaudeMcpTransport = "http" | "stdio" | "both";

/** Scopes Claude Code stores MCP servers in. */
export type ClaudeMcpScope = "local" | "project" | "user";

/** Remote Streamable HTTP server. `type` is mandatory for a `url` entry. */
export interface ClaudeHttpMcpEntry {
  type: "http";
  url: string;
  headers?: Record<string, string>;
  /** Per-server tool timeout in milliseconds. */
  timeout?: number;
}

/** Local stdio server: Claude Code spawns the command as a child process. */
export interface ClaudeStdioMcpEntry {
  command: string;
  args?: string[];
  env?: Record<string, string>;
}

export type ClaudeMcpServerEntry = ClaudeHttpMcpEntry | ClaudeStdioMcpEntry;

/** A complete `.mcp.json` document; unrelated top-level keys survive a merge. */
export interface ClaudeMcpJson {
  mcpServers: Record<string, ClaudeMcpServerEntry>;
  [key: string]: unknown;
}

export interface ClaudeMcpOptions {
  /** Cortex base URL without the `/mcp` suffix. Defaults to loopback:8787. */
  baseUrl?: string;
  /** Literal API key. Omitted → the `${CORTEX_API_KEY}` placeholder is emitted. */
  apiKey?: string;
  /** Environment variable used for the key placeholder. Defaults to `CORTEX_API_KEY`. */
  apiKeyEnv?: string;
  /** Which servers to emit. Defaults to `"both"` (hub + local fallback). */
  transport?: ClaudeMcpTransport;
  /** Remote server name. Defaults to `"cortex"`; the stdio twin is `<name>-local`. */
  serverName?: string;
  /** stdio executable. Defaults to `"npx"`. */
  command?: string;
  /** stdio arguments. Defaults to `["-y", "@mocaos/cortex-mcp"]`. */
  args?: string[];
  /** Scope written into the stdio environment. Defaults to `private`. */
  scopeId?: string;
  /** Remote per-tool timeout in milliseconds. Defaults to 600000. */
  timeoutMs?: number;
}

/** The subset of `.mcp.json` Cortex knows how to write. */
export interface ClaudeMcpJsonPatch {
  mcpServers?: Record<string, ClaudeMcpServerEntry>;
  [key: string]: unknown;
}

export type ClaudeMcpJsonInput = string | Record<string, unknown> | null | undefined;

/** Events Cortex knows how to install; listed in the order they fire over a session. */
export const CLAUDE_HOOK_EVENTS = [
  "SessionStart",
  "UserPromptSubmit",
  "PreCompact",
  "PreToolUse",
  "Stop",
] as const;

/** Default events emitted when no opt-in/`include` narrows the set. */
export const CLAUDE_DEFAULT_HOOK_EVENTS = [
  "SessionStart",
  "UserPromptSubmit",
  "PreCompact",
] as const;

export type ClaudeHookEvent = (typeof CLAUDE_HOOK_EVENTS)[number];

/** Wave 108 opt-in pre-action hook defaults. */
export const CLAUDE_PRE_ACTION_EVENT = "PreToolUse" as const;
export const CLAUDE_PRE_ACTION_DEFAULT_ENVELOPE_PATH =
  ".cortex/preaction-envelope.json" as const;

/** One command a hook runs. `timeout` is in seconds, per Claude Code hooks. */
export interface ClaudeHookCommand {
  type: "command";
  command: string;
  timeout: number;
}

/** A matcher group: an optional regex plus the commands it gates. */
export interface ClaudeHookMatcherGroup {
  matcher?: string;
  hooks: ClaudeHookCommand[];
}

/** The `.claude/settings.json` slice Cortex owns. */
export interface ClaudeHooksSettings {
  hooks: Partial<Record<ClaudeHookEvent, ClaudeHookMatcherGroup[]>>;
}

export interface ClaudeHooksOptions {
  /** Cortex executable name or path. Defaults to `"cortex"`. */
  command?: string;
  /** Scope passed to `cortex recall` / `cortex record`. Omitted → CLI default. */
  scopeId?: string;
  /** SessionStart query. Keep it constant so the brief stays cache-stable. */
  briefQuery?: string;
  /** Items returned by the SessionStart brief. Defaults to 5. */
  briefK?: number;
  /** Token ceiling for the SessionStart brief. Defaults to 1200. */
  briefMaxTokens?: number;
  /** Items returned by UserPromptSubmit recall. Defaults to 5. */
  promptK?: number;
  /** Token ceiling for UserPromptSubmit recall. Defaults to 1200. */
  promptMaxTokens?: number;
  /** Evidence source class for the PreCompact checkpoint. */
  checkpointSourceClass?: string;
  /** SessionStart matcher regex. Defaults to every documented source. */
  sessionStartMatcher?: string;
  /** PreCompact matcher regex. Defaults to `"manual|auto"`. */
  preCompactMatcher?: string;
  /** SessionStart budget. Defaults to 20 seconds. */
  sessionStartTimeoutSeconds?: number;
  /** UserPromptSubmit budget. Defaults to 10 seconds. */
  promptTimeoutSeconds?: number;
  /** PreCompact budget. Defaults to 120 seconds. */
  preCompactTimeoutSeconds?: number;
  /**
   * Opt in to the refs-only `Stop` session-checkpoint hook. Defaults to
   * `false`; `include: ["Stop"]` also enables it.
   */
  stopCheckpoint?: boolean;
  /** Alias for {@link stopCheckpoint}. */
  sessionCheckpoint?: boolean;
  /** Evidence source class for the Stop session checkpoint. */
  stopCheckpointSourceClass?: string;
  /** Bounded serialized size of the Stop refs-only checkpoint. Defaults to 1024 chars. */
  stopCheckpointMaxChars?: number;
  /** Stop checkpoint budget. Defaults to 30 seconds. */
  stopCheckpointTimeoutSeconds?: number;
  /** Subset of hooks to emit. Defaults to SessionStart, UserPromptSubmit and PreCompact. */
  include?: ClaudeHookEvent[];
  /**
   * Wave 108 explicit opt-in for the pre-action revalidation hook
   * (`PreToolUse`). Defaults to `false`; tools-only defaults emit no
   * PreToolUse hook.
   */
  preActionGuard?: boolean;
  /** Lookup-bound envelope file checked before a consequential tool action. */
  preActionEnvelopePath?: string;
  /** Regex matcher for the PreToolUse hook group. Defaults to `".*"`. */
  preActionToolMatcher?: string;
  /** PreToolUse budget in seconds. Defaults to 10. */
  preActionTimeoutSeconds?: number;
}

export interface ClaudeInstallCommandsOptions extends ClaudeMcpOptions {
  /** Scope written into the `claude mcp add` lines. Defaults to `"local"`. */
  scope?: ClaudeMcpScope;
  /**
   * Skills source base: a site base URL (`https://cortexskills.org`, the default) or a
   * repository reference (`owner/repo`). Each skill installs from `<base>/<skill>`.
   */
  skillsRepo?: string;
  /** Skills to install. Defaults to `["cortex", "mcp"]`. */
  skills?: string[];
  /** Install skills into `~/.claude/skills` instead of `.claude/skills`. */
  global?: boolean;
  /**
   * Opt in to writing the Claude Code lifecycle hooks into
   * `.claude/settings.json`. Defaults to `false` so tools-only installs stay
   * tools-only.
   */
  enableHooks?: boolean;
  /** Opt in to the PreToolUse pre-action hook (implies hooks settings). */
  preActionGuard?: boolean;
  /** Lookup-bound envelope path for the pre-action hook. */
  preActionEnvelopePath?: string;
}

export interface ClaudeInstallCommands {
  addHttp: string;
  addStdio: string;
  list: string;
  skillsAdd: string;
  /** Lifecycle hooks merge command, present only when `enableHooks` is true. */
  hooksCommand?: string;
  /** Ordered, copy-pasteable install sequence. */
  commands: string[];
}

export const CORTEX_CLAUDE_DEFAULT_BASE_URL = "http://127.0.0.1:8787";
export const CORTEX_CLAUDE_DEFAULT_SERVER_NAME = "cortex";
export const CORTEX_CLAUDE_DEFAULT_SCOPE = "private";
export const CORTEX_CLAUDE_DEFAULT_TIMEOUT_MS = 600_000;
export const CORTEX_CLAUDE_MCP_COMMAND = "npx";
export const CORTEX_CLAUDE_MCP_ARGS = ["-y", "@mocaos/cortex-mcp"] as const;
export const CORTEX_CLAUDE_ENV_API_KEY = "CORTEX_API_KEY";
export const CORTEX_CLAUDE_ENV_URL = "CORTEX_URL";
export const CORTEX_CLAUDE_ENV_SCOPE = "CORTEX_SCOPE";
export const CORTEX_CLAUDE_DEFAULT_SKILLS_REPO = "https://cortexskills.org";
export const CORTEX_CLAUDE_DEFAULT_SKILLS = ["cortex", "mcp"] as const;
export const CORTEX_CLAUDE_DEFAULT_BRIEF_QUERY = "project standing brief";
export const CORTEX_CLAUDE_DEFAULT_CHECKPOINT_SOURCE_CLASS =
  "claude_code_compaction_checkpoint";
export const DEFAULT_CLAUDE_STOP_CHECKPOINT_SOURCE_CLASS =
  "claude_code_session_checkpoint";
export const DEFAULT_CLAUDE_STOP_MAX_CHARS = 1024;
export const DEFAULT_CLAUDE_STOP_TIMEOUT_SECONDS = 30;

const SERVER_NAME_PATTERN = /^[A-Za-z0-9_-]+$/;
const ENV_NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;
const SCOPE_ID_PATTERN = /^[A-Za-z0-9_.:-]+$/;
const SOURCE_CLASS_PATTERN = /^[A-Za-z0-9_.:-]+$/;
const UNSAFE_KEYS = new Set(["__proto__", "constructor", "prototype"]);

/**
 * Build a complete `.mcp.json` payload.
 *
 * With the default `transport: "both"` the document carries the remote
 * Streamable HTTP server (typed, key placeholder, timeout) and the local stdio
 * fallback (`npx -y @mocaos/cortex-mcp`). Commit it for project scope; Claude
 * Code asks for one-time approval and shows `⏸ Pending approval` until then.
 */
export function buildClaudeMcpJson(options: ClaudeMcpOptions = {}): ClaudeMcpJson {
  const transport = normalizeTransport(options.transport);
  const serverName = normalizeServerName(
    options.serverName ?? CORTEX_CLAUDE_DEFAULT_SERVER_NAME,
  );
  const mcpServers: Record<string, ClaudeMcpServerEntry> = {};

  if (transport === "http" || transport === "both") {
    mcpServers[serverName] = buildHttpEntry(options);
  }
  if (transport === "stdio" || transport === "both") {
    const stdioName =
      transport === "both" ? normalizeServerName(`${serverName}-local`) : serverName;
    mcpServers[stdioName] = buildStdioEntry(options, stdioName);
  }

  return { mcpServers };
}

/** Serialize a generated `.mcp.json` for diffing or committing. */
export function serializeClaudeMcpJson(
  options: ClaudeMcpOptions = {},
  space = 2,
): string {
  return JSON.stringify(buildClaudeMcpJson(options), null, space);
}

/**
 * Merge a Cortex `.mcp.json` patch into an existing project config.
 *
 * - `mcpServers` merges per name: Cortex replaces `cortex` / `cortex-local`,
 *   every other MCP server is preserved byte-for-byte.
 * - Unrelated top-level keys are preserved; objects merge, arrays replace.
 * - Existing `url` entries that lost their `type` are repaired to
 *   `"type": "http"` (the silent-skip failure mode), unless
 *   `repairRemoteTypes: false` is passed.
 * - `__proto__` / `constructor` / `prototype` keys are rejected and inputs are
 *   never mutated. Accepts a JSON string as read from disk, or an object.
 */
export function mergeClaudeMcpJson(
  existingJson: ClaudeMcpJsonInput,
  patch: ClaudeMcpJsonPatch,
  options: { repairRemoteTypes?: boolean } = {},
): ClaudeMcpJson {
  if (!isPlainObject(patch)) {
    throw new Error("mergeClaudeMcpJson: patch must be a plain object");
  }
  assertSafeObject(patch, []);

  const existing = parseClaudeMcpJson(existingJson);
  assertSafeObject(existing, []);

  const merged: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(existing)) {
    merged[key] = clone(value);
  }
  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined) continue;
    if (key === "mcpServers") {
      merged.mcpServers = mergeServerMap(merged.mcpServers, value);
      continue;
    }
    merged[key] = mergeValue(merged[key], value);
  }

  const servers = isPlainObject(merged.mcpServers) ? merged.mcpServers : {};
  const normalized: Record<string, ClaudeMcpServerEntry> = {};
  for (const [name, entry] of Object.entries(servers)) {
    assertSafeKey(name, ["mcpServers"]);
    normalized[name] = normalizeMergedEntry(entry, name, options.repairRemoteTypes ?? true);
  }
  merged.mcpServers = normalized;

  return merged as ClaudeMcpJson;
}

/** Serialize a merged `.mcp.json` for writing to the project root. */
export function serializeMergedClaudeMcpJson(
  existingJson: ClaudeMcpJsonInput,
  patch: ClaudeMcpJsonPatch,
  space = 2,
): string {
  return JSON.stringify(mergeClaudeMcpJson(existingJson, patch), null, space);
}

/**
 * Build the `.claude/settings.json` `hooks` block for Cortex.
 *
 * The emitted JSON matches Claude Code's hooks schema: each event maps to an
 * array of `{ matcher?, hooks: [{ type: "command", command, timeout }] }`
 * groups, and `timeout` is in seconds. The commands are plain `cortex` CLI
 * calls, so nothing is written to disk by the hook itself except the evidence
 * the PreCompact checkpoint records.
 */
export function buildClaudeHooksSettings(
  options: ClaudeHooksOptions = {},
): ClaudeHooksSettings {
  const command = normalizeCommandName(options.command ?? "cortex");
  const stopOptIn = options.stopCheckpoint === true || options.sessionCheckpoint === true;
  const preActionGuard =
    options.preActionGuard === true ||
    (Array.isArray(options.include) && options.include.includes("PreToolUse"));
  const include = normalizeIncludedEvents(options.include, stopOptIn, preActionGuard);
  const scopeId = normalizeScopeId(options.scopeId, "buildClaudeHooksSettings");
  const stopSourceClass = normalizeSourceClass(
    options.stopCheckpointSourceClass ?? DEFAULT_CLAUDE_STOP_CHECKPOINT_SOURCE_CLASS,
  );
  const stopMaxChars = normalizeBudget(
    options.stopCheckpointMaxChars,
    DEFAULT_CLAUDE_STOP_MAX_CHARS,
    "stopCheckpointMaxChars",
    64,
    100_000,
  );
  const stopTimeoutSeconds = normalizeTimeoutSeconds(
    options.stopCheckpointTimeoutSeconds,
    DEFAULT_CLAUDE_STOP_TIMEOUT_SECONDS,
    "stopCheckpointTimeoutSeconds",
  );

  const hooks: ClaudeHooksSettings["hooks"] = {};

  if (include.includes("SessionStart")) {
    hooks.SessionStart = [
      {
        matcher: normalizeMatcher(
          options.sessionStartMatcher ?? "startup|resume|clear|compact",
          "sessionStartMatcher",
        ),
        hooks: [
          {
            type: "command",
            command: buildSessionStartCommand({
              command,
              scopeId,
              query: normalizeQuery(
                options.briefQuery ?? CORTEX_CLAUDE_DEFAULT_BRIEF_QUERY,
                "briefQuery",
              ),
              k: normalizeBudget(options.briefK, 5, "briefK", 1, 100),
              maxTokens: normalizeBudget(
                options.briefMaxTokens,
                1200,
                "briefMaxTokens",
                1,
                100_000,
              ),
            }),
            timeout: normalizeTimeoutSeconds(
              options.sessionStartTimeoutSeconds,
              20,
              "sessionStartTimeoutSeconds",
            ),
          },
        ],
      },
    ];
  }

  if (include.includes("UserPromptSubmit")) {
    hooks.UserPromptSubmit = [
      {
        hooks: [
          {
            type: "command",
            command: buildUserPromptSubmitCommand({
              command,
              scopeId,
              k: normalizeBudget(options.promptK, 5, "promptK", 1, 100),
              maxTokens: normalizeBudget(
                options.promptMaxTokens,
                1200,
                "promptMaxTokens",
                1,
                100_000,
              ),
            }),
            timeout: normalizeTimeoutSeconds(
              options.promptTimeoutSeconds,
              10,
              "promptTimeoutSeconds",
            ),
          },
        ],
      },
    ];
  }

  if (include.includes("PreCompact")) {
    hooks.PreCompact = [
      {
        matcher: normalizeMatcher(
          options.preCompactMatcher ?? "manual|auto",
          "preCompactMatcher",
        ),
        hooks: [
          {
            type: "command",
            command: buildPreCompactCommand({
              command,
              scopeId,
              sourceClass: normalizeSourceClass(
                options.checkpointSourceClass ??
                  CORTEX_CLAUDE_DEFAULT_CHECKPOINT_SOURCE_CLASS,
              ),
            }),
            timeout: normalizeTimeoutSeconds(
              options.preCompactTimeoutSeconds,
              120,
              "preCompactTimeoutSeconds",
            ),
          },
        ],
      },
    ];
  }

  if (include.includes("Stop")) {
    hooks.Stop = [
      {
        hooks: [
          {
            type: "command",
            command: buildStopCheckpointCommand({
              command,
              scopeId,
              sourceClass: stopSourceClass,
              maxChars: stopMaxChars,
              timeoutSeconds: stopTimeoutSeconds,
            }),
            timeout: stopTimeoutSeconds,
          },
        ],
      },
    ];
  }

  if (include.includes("PreToolUse")) {
    const preActionTimeoutSeconds = normalizeTimeoutSeconds(
      options.preActionTimeoutSeconds,
      10,
      "preActionTimeoutSeconds",
    );
    const envelopePath = normalizeEnvelopePath(
      options.preActionEnvelopePath ?? CLAUDE_PRE_ACTION_DEFAULT_ENVELOPE_PATH,
    );
    hooks.PreToolUse = [
      {
        matcher: normalizeMatcher(
          options.preActionToolMatcher ?? ".*",
          "preActionToolMatcher",
        ),
        hooks: [
          {
            type: "command",
            command: buildPreActionToolCommand({
              command,
              envelopePath,
              timeoutSeconds: preActionTimeoutSeconds,
            }),
            timeout: preActionTimeoutSeconds,
          },
        ],
      },
    ];
  }

  return { hooks };
}

/** Serialize the hooks block for `.claude/settings.json`. */
export function serializeClaudeHooksSettings(
  options: ClaudeHooksOptions = {},
  space = 2,
): string {
  return JSON.stringify(buildClaudeHooksSettings(options), null, space);
}

/**
 * Exact copy-pasteable install commands for Claude Code.
 *
 * `claude mcp add --transport http` writes the typed remote entry directly;
 * the header keeps the `${CORTEX_API_KEY}` placeholder inside single quotes so
 * the shell does not expand it (Claude Code expands it at connect time). The
 * stdio line mirrors the committed `cortex-local` entry, and the `npx skills add`
 * lines are the canonical per-skill source URLs (`https://cortexskills.org/<skill>`)
 * chained with `&&` so the whole block stays copy-pasteable.
 */
export function buildClaudeInstallCommands(
  options: ClaudeInstallCommandsOptions = {},
): ClaudeInstallCommands {
  const serverName = normalizeServerName(
    options.serverName ?? CORTEX_CLAUDE_DEFAULT_SERVER_NAME,
  );
  const scope = normalizeScope(options.scope);
  const apiKeyEnv = normalizeEnvName(
    options.apiKeyEnv ?? CORTEX_CLAUDE_ENV_API_KEY,
    "apiKeyEnv",
  );
  const urlEnv = normalizeEnvName(CORTEX_CLAUDE_ENV_URL, "urlEnv");
  const scopeEnv = normalizeEnvName(CORTEX_CLAUDE_ENV_SCOPE, "scopeEnv");
  const baseUrl = normalizeBaseUrl(options.baseUrl, "buildClaudeInstallCommands");
  const scopeId = normalizeScopeId(options.scopeId, "buildClaudeInstallCommands");
  const apiKey = normalizeApiKey(options.apiKey, apiKeyEnv, "buildClaudeInstallCommands");

  const scopeFlags = scope === "local" ? [] : ["--scope", scope];
  const addHttp = shellJoin([
    "claude",
    "mcp",
    "add",
    ...scopeFlags,
    "--transport",
    "http",
    serverName,
    toMcpUrl(baseUrl),
    "--header",
    `X-API-Key: ${apiKey}`,
  ]);

  const stdioName = normalizeServerName(`${serverName}-local`);
  const stdioCommand = normalizeStdioCommand(options.command, "buildClaudeInstallCommands");
  const stdioArgs = normalizeStdioArgs(options.args, "buildClaudeInstallCommands");
  const addStdio = shellJoin([
    "claude",
    "mcp",
    "add",
    ...scopeFlags,
    stdioName,
    "--env",
    `${urlEnv}=${baseUrl}`,
    "--env",
    `${scopeEnv}=${scopeId ?? CORTEX_CLAUDE_DEFAULT_SCOPE}`,
    "--env",
    `${apiKeyEnv}=${apiKey}`,
    "--",
    stdioCommand,
    ...stdioArgs,
  ]);

  const skillsRepo = normalizeSkillsRepo(
    options.skillsRepo ?? CORTEX_CLAUDE_DEFAULT_SKILLS_REPO,
  );
  const skills = normalizeSkills(options.skills ?? [...CORTEX_CLAUDE_DEFAULT_SKILLS]);
  const skillsAdd = skills
    .map(
      (skill) =>
        `npx skills add ${shellQuote(`${skillsRepo}/${skill}`)} -a claude-code` +
        (options.global ? " -g" : ""),
    )
    .join(" && ");

  const commands = [addHttp, addStdio, "claude mcp list", skillsAdd];
  let hooksCommand: string | undefined;
  if (
    options.enableHooks === true ||
    options.preActionGuard === true ||
    options.preActionGuard === false
  ) {
    const hooksOptions: ClaudeHooksOptions = {
      ...(scopeId !== undefined ? { scopeId } : {}),
      ...(options.preActionGuard === true ? { preActionGuard: true } : {}),
      ...(options.preActionEnvelopePath !== undefined
        ? { preActionEnvelopePath: options.preActionEnvelopePath }
        : {}),
    };
    const hooks = buildClaudeHooksSettings(hooksOptions);
    const removePreAction = options.preActionGuard === false;
    const script =
      'const fs=require("fs"),p=".claude/settings.json";' +
      "let raw=\"\";try{raw=fs.readFileSync(p,\"utf8\")}catch(e){if(!e||e.code!==\"ENOENT\")throw e;}" +
      "let j={};if(raw.trim().length>0){try{j=JSON.parse(raw)}catch(e){console.error(\"cannot update \"+p+\": existing file is not valid JSON\");process.exit(1);}if(!j||typeof j!==\"object\"||Array.isArray(j)){console.error(\"cannot update \"+p+\": top-level JSON must be an object\");process.exit(1);}}" +
      "j.hooks=j.hooks||{};" +
      `const add=${JSON.stringify(hooks)}.hooks;` +
      "for(const [ev,groups] of Object.entries(add)){" +
      "const existing=Array.isArray(j.hooks[ev])?j.hooks[ev]:[];" +
      "const merged=existing.slice();" +
      "for(const g of groups){" +
      "const sig=JSON.stringify(g);" +
      "if(!merged.some(e=>JSON.stringify(e)===sig))merged.push(g);" +
      "}j.hooks[ev]=merged;}" +
      (removePreAction
        ? "if(Array.isArray(j.hooks.PreToolUse)){" +
          'const isCortex=h=>!!h&&typeof h==="object"&&h.type==="command"&&typeof h.command==="string"&&h.command.includes("preaction check --envelope");' +
          "const keeps=[];" +
          "for(const g of j.hooks.PreToolUse){" +
          "if(!g||typeof g!==\"object\"||Array.isArray(g)||!Array.isArray(g.hooks)){keeps.push(g);continue;}" +
          "const rem=g.hooks.filter(h=>!isCortex(h));" +
          "if(rem.length===g.hooks.length){keeps.push(g);continue;}" +
          "if(rem.length===0)continue;" +
          "g.hooks=rem;keeps.push(g);}" +
          "if(keeps.length>0)j.hooks.PreToolUse=keeps;else delete j.hooks.PreToolUse;}"
        : "") +
      'fs.mkdirSync(".claude",{recursive:true});' +
      'fs.writeFileSync(p,JSON.stringify(j,null,2)+"\\n");';
    hooksCommand = shellJoin(["node", "-e", script]);
    commands.push(hooksCommand);
  }

  return {
    addHttp,
    addStdio,
    list: "claude mcp list",
    skillsAdd,
    ...(hooksCommand !== undefined ? { hooksCommand } : {}),
    commands,
  };
}

// ---------------------------------------------------------------------------
// MCP entries
// ---------------------------------------------------------------------------

function buildHttpEntry(options: ClaudeMcpOptions): ClaudeHttpMcpEntry {
  const apiKeyEnv = normalizeEnvName(
    options.apiKeyEnv ?? CORTEX_CLAUDE_ENV_API_KEY,
    "apiKeyEnv",
  );
  return {
    type: "http",
    url: toMcpUrl(normalizeBaseUrl(options.baseUrl, "buildClaudeMcpJson")),
    headers: {
      "X-API-Key": normalizeApiKey(options.apiKey, apiKeyEnv, "buildClaudeMcpJson"),
    },
    timeout: normalizeTimeoutMs(options.timeoutMs),
  };
}

function buildStdioEntry(
  options: ClaudeMcpOptions,
  serverName: string,
): ClaudeStdioMcpEntry {
  const apiKeyEnv = normalizeEnvName(
    options.apiKeyEnv ?? CORTEX_CLAUDE_ENV_API_KEY,
    "apiKeyEnv",
  );
  const env: Record<string, string> = {
    [CORTEX_CLAUDE_ENV_URL]:
      options.baseUrl === undefined
        ? `\${${CORTEX_CLAUDE_ENV_URL}:-${CORTEX_CLAUDE_DEFAULT_BASE_URL}}`
        : normalizeBaseUrl(options.baseUrl, "buildClaudeMcpJson"),
    [apiKeyEnv]: normalizeApiKey(options.apiKey, apiKeyEnv, "buildClaudeMcpJson"),
    [CORTEX_CLAUDE_ENV_SCOPE]: normalizeScopeId(
      options.scopeId,
      "buildClaudeMcpJson",
    ) ?? CORTEX_CLAUDE_DEFAULT_SCOPE,
  };

  const command = normalizeStdioCommand(options.command, "buildClaudeMcpJson");
  const args = normalizeStdioArgs(options.args, "buildClaudeMcpJson");

  return { command, args, env };
}

// ---------------------------------------------------------------------------
// Hook commands
// ---------------------------------------------------------------------------

/**
 * Pick the first available JavaScript runtime (`node`, then `bun`) without
 * relying on `jq` or other external tools. `exitCode` controls fail-open vs
 * fail-closed behaviour when neither runtime exists.
 */
function portableRuntimePrelude(exitCode: 0 | 2): string {
  return (
    `J=node; command -v node >/dev/null 2>&1 || J=bun; ` +
    `command -v "$J" >/dev/null 2>&1 || exit ${exitCode};`
  );
}

/** Read one string field from a JSON object on stdin; silent on malformed input. */
function jsonStringFieldScript(field: string): string {
  return (
    `let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{` +
    `const j=JSON.parse(s);const v=j&&j[${JSON.stringify(field)}];` +
    `if(typeof v==="string")process.stdout.write(v)}catch{}})`
  );
}

function portableExtractor(field: string, exitCode: 0 | 2 = 0): string {
  const script = `${portableRuntimePrelude(exitCode)} "$J" -e ${shellQuote(jsonStringFieldScript(field))}`;
  return `sh -c ${shellQuote(script)}`;
}

/**
 * Deterministic brief: fixed query, fixed budget, only `fencedContext` is
 * printed (no counts, no elapsed time), so repeated sessions produce identical
 * text and the provider's prompt cache keeps the prefix warm. A missing CLI or
 * offline daemon exits 0 with empty output.
 */
function buildSessionStartCommand(input: {
  command: string;
  scopeId: string | undefined;
  query: string;
  k: number;
  maxTokens: number;
}): string {
  const parts = [input.command, "recall", "--json", "--query", shellQuote(input.query)];
  if (input.scopeId !== undefined) parts.push("--scope", shellQuote(input.scopeId));
  parts.push("--k", String(input.k), "--max-tokens", String(input.maxTokens));
  return `${parts.join(" ")} 2>/dev/null | ${portableExtractor("fencedContext")}`;
}

/**
 * Fast fenced recall for the submitted prompt. Claude Code delivers
 * `{ "prompt": ... }` on stdin, so the script extracts it with a portable
 * `node`/`bun` one-liner and skips recall when the prompt is empty. A short
 * timeout keeps the turn snappy; offline failures still exit 0.
 */
function buildUserPromptSubmitCommand(input: {
  command: string;
  scopeId: string | undefined;
  k: number;
  maxTokens: number;
}): string {
  const scope = input.scopeId === undefined ? "" : ` --scope ${shellQuote(input.scopeId)}`;
  const script = [
    portableRuntimePrelude(0),
    "in=$(cat);",
    `q=$(printf %s "$in" | "$J" -e ${shellQuote(jsonStringFieldScript("prompt"))});`,
    `[ -z "$q" ] && exit 0;`,
    `${input.command} recall --json --query "$q"${scope} --k ${input.k} --max-tokens ${input.maxTokens} 2>/dev/null | "$J" -e ${shellQuote(jsonStringFieldScript("fencedContext"))};`,
    "exit 0",
  ].join(" ");
  return shellJoin(["sh", "-c", script]);
}

/**
 * Durable signed checkpoint before Claude Code rewrites the transcript.
 *
 * The transcript file is recorded as immutable evidence through
 * `cortex record` (the engine signs it with the local principal). The
 * idempotency key is the transcript SHA-256 digest computed with `node`/`bun`
 * crypto, so a retried hook deduplicates instead of creating a second
 * checkpoint. Any failure exits 2, which blocks compaction in Claude Code —
 * fail closed, never a lossy rewrite.
 */
function buildPreCompactCommand(input: {
  command: string;
  scopeId: string | undefined;
  sourceClass: string;
}): string {
  const scope = input.scopeId === undefined ? "" : ` --scope ${shellQuote(input.scopeId)}`;
  const digestScript =
    'const fs=require("fs"),c=require("crypto");' +
    'process.stdout.write(c.createHash("sha256").update(fs.readFileSync(process.argv[1])).digest("hex"))';
  const script = [
    portableRuntimePrelude(2),
    `in=$(cat);`,
    `tp=$(printf %s "$in" | "$J" -e ${shellQuote(jsonStringFieldScript("transcript_path"))});`,
    `sid=$(printf %s "$in" | "$J" -e ${shellQuote(jsonStringFieldScript("session_id"))});`,
    `trg=$(printf %s "$in" | "$J" -e ${shellQuote(jsonStringFieldScript("trigger"))});`,
    `[ -n "$tp" ] && [ -f "$tp" ] || exit 2;`,
    `ck=$("$J" -e ${shellQuote(digestScript)} "$tp") || exit 2;`,
    `${input.command} record "$(cat "$tp")" --source-class ${shellQuote(input.sourceClass)}` +
      ` --source-uri "claude-code:session:$sid"` +
      ` --idempotency-key "claude-code-precompact:$sid:$ck"` +
      ` --metadata "{\\"hook\\":\\"PreCompact\\",\\"trigger\\":\\"$trg\\"}"${scope} --json || exit 2`,
  ].join(" ");
  return shellJoin(["sh", "-c", script]);
}

/**
 * Explicit opt-in `Stop` hook: write a bounded, refs-only session checkpoint
 * (session id, transcript path, transcript digest) through `cortex record`.
 * No transcript text is stored, nothing is written outside the configured
 * scope, and a missing CLI / offline daemon exits 0 so stopping never stalls.
 */
function buildStopCheckpointCommand(input: {
  command: string;
  scopeId: string | undefined;
  sourceClass: string;
  maxChars: number;
  timeoutSeconds: number;
}): string {
  const scopeArgs =
    input.scopeId === undefined ? "" : `,"--scope",${JSON.stringify(input.scopeId)}`;
  const script = [
    "/* cortex record --json: refs-only bounded Stop checkpoint */",
    'let s="";',
    'process.stdin.on("data",d=>s+=d).on("end",()=>{',
    "let j={};try{j=JSON.parse(s)||{}}catch{}",
    'const fs=require("fs"),crypto=require("crypto"),cp=require("child_process");',
    'const sid=typeof j.session_id==="string"?j.session_id.trim().slice(0,200):"";',
    `const tp=typeof j.transcript_path==="string"?j.transcript_path.trim().slice(0,${input.maxChars}):"";`,
    "if(!sid&&!tp)return;",
    'let ck="";',
    "if(tp){try{ck=crypto.createHash(\"sha256\").update(fs.readFileSync(tp)).digest(\"hex\")}catch{}}",
    "if(!ck){try{ck=crypto.createHash(\"sha256\").update(sid+\"\\n\"+tp).digest(\"hex\")}catch{}}",
    'const ref={hook:"Stop",session_id:sid,transcript_path:tp,transcript_sha256:ck};',
    `const content=JSON.stringify(ref).slice(0,${input.maxChars});`,
    `const args=["record",content,"--source-class",${JSON.stringify(input.sourceClass)},` +
      `"--source-uri","claude-code:session:"+sid,` +
      `"--idempotency-key","claude-code-stop:"+sid+":"+ck,` +
      `"--metadata",JSON.stringify({hook:"Stop",refsOnly:true})${scopeArgs},"--json"];`,
    `try{cp.spawnSync(${JSON.stringify(input.command)},args,{stdio:["ignore","ignore","ignore"],timeout:${Math.max(500, input.timeoutSeconds * 1000 - 500)}})}catch{}`,
    "});",
  ].join("");
  const runtimeScript = `${portableRuntimePrelude(0)} exec "$J" -e ${shellQuote(script)}`;
  return shellJoin(["sh", "-c", runtimeScript]);
}

// ---------------------------------------------------------------------------
// Validation helpers
// ---------------------------------------------------------------------------

function normalizeTransport(value: ClaudeMcpTransport | undefined): ClaudeMcpTransport {
  const transport = value ?? "both";
  if (transport !== "http" && transport !== "stdio" && transport !== "both") {
    throw new Error(
      `buildClaudeMcpJson: unknown transport "${String(transport)}" (use http, stdio or both)`,
    );
  }
  return transport;
}

function normalizeServerName(value: string): string {
  const name = value.trim();
  if (!SERVER_NAME_PATTERN.test(name)) {
    throw new Error(`Claude MCP server name "${value}" must match [A-Za-z0-9_-]+`);
  }
  return name;
}

function normalizeEnvName(value: string, field: string): string {
  const name = value.trim();
  if (!ENV_NAME_PATTERN.test(name)) {
    throw new Error(
      `${field} must be an environment variable name matching [A-Za-z_][A-Za-z0-9_]*, got "${value}"`,
    );
  }
  return name;
}

function normalizeScope(value: ClaudeMcpScope | undefined): ClaudeMcpScope {
  const scope = value ?? "local";
  if (scope !== "local" && scope !== "project" && scope !== "user") {
    throw new Error(`scope must be local, project or user, got "${String(scope)}"`);
  }
  return scope;
}

function normalizeScopeId(value: string | undefined, caller: string): string | undefined {
  if (value === undefined) return undefined;
  const scopeId = value.trim();
  if (!SCOPE_ID_PATTERN.test(scopeId)) {
    throw new Error(`${caller}: scopeId "${value}" must match [A-Za-z0-9_.:-]+`);
  }
  return scopeId;
}

function normalizeBaseUrl(value: string | undefined, caller: string): string {
  const raw = (value ?? CORTEX_CLAUDE_DEFAULT_BASE_URL).trim().replace(/\/+$/, "");
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error(`${caller}: baseUrl is not a valid URL: "${String(value)}"`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`${caller}: baseUrl must use http or https, got "${parsed.protocol}"`);
  }
  return raw;
}

function toMcpUrl(baseUrl: string): string {
  return baseUrl.endsWith("/mcp") ? baseUrl : `${baseUrl}/mcp`;
}

function normalizeApiKey(value: string | undefined, envName: string, caller: string): string {
  if (value === undefined) return envRef(envName);
  const apiKey = value.trim();
  if (apiKey === "") {
    throw new Error(`${caller}: apiKey must not be empty (omit it to emit \${${envName}})`);
  }
  if (/[\s\r\n]/.test(apiKey)) {
    throw new Error(`${caller}: apiKey must be a single token without whitespace`);
  }
  if (apiKey.startsWith("$") && !apiKey.startsWith("${")) {
    throw new Error(
      `${caller}: "${apiKey}" is a literal dollar string — use \${${apiKey.slice(1)}} or a real key`,
    );
  }
  return apiKey;
}

function normalizeTimeoutMs(value: number | undefined): number {
  const timeout = value ?? CORTEX_CLAUDE_DEFAULT_TIMEOUT_MS;
  if (!Number.isInteger(timeout) || timeout <= 0) {
    throw new Error("timeoutMs must be a positive integer number of milliseconds");
  }
  return timeout;
}

function normalizeStdioCommand(value: string | undefined, caller: string): string {
  const command = (value ?? CORTEX_CLAUDE_MCP_COMMAND).trim();
  if (command === "" || /[\r\n]/.test(command)) {
    throw new Error(`${caller}: stdio command must be a non-empty single-line executable`);
  }
  return command;
}

function normalizeStdioArgs(value: string[] | undefined, caller: string): string[] {
  const args = value === undefined ? [...CORTEX_CLAUDE_MCP_ARGS] : [...value];
  if (args.length === 0) {
    throw new Error(`${caller}: stdio args must not be empty`);
  }
  for (const arg of args) {
    if (typeof arg !== "string" || arg.includes("\n") || arg.includes("\r")) {
      throw new Error(`${caller}: stdio args must be single-line strings`);
    }
  }
  return args;
}

function normalizeTimeoutSeconds(
  value: number | undefined,
  fallback: number,
  field: string,
): number {
  const timeout = value ?? fallback;
  if (!Number.isInteger(timeout) || timeout <= 0 || timeout > 3600) {
    throw new Error(`${field} must be an integer between 1 and 3600 seconds`);
  }
  return timeout;
}

function normalizeBudget(
  value: number | undefined,
  fallback: number,
  field: string,
  min: number,
  max: number,
): number {
  const budget = value ?? fallback;
  if (!Number.isInteger(budget) || budget < min || budget > max) {
    throw new Error(`${field} must be an integer between ${min} and ${max}`);
  }
  return budget;
}

function normalizeQuery(value: string, field: string): string {
  const query = value.trim();
  if (query === "") {
    throw new Error(`${field} must not be empty`);
  }
  if (query.includes("\n") || query.includes("\r")) {
    throw new Error(`${field} must be a single line`);
  }
  return query;
}

function normalizeMatcher(value: string, field: string): string {
  const matcher = value.trim();
  if (matcher === "" || matcher.includes("\n") || matcher.includes("\r")) {
    throw new Error(`${field} must be a non-empty single-line regex`);
  }
  try {
    new RegExp(matcher);
  } catch {
    throw new Error(`${field} must be a valid regular expression, got "${value}"`);
  }
  return matcher;
}

function normalizeSourceClass(value: string): string {
  const sourceClass = value.trim();
  if (!SOURCE_CLASS_PATTERN.test(sourceClass)) {
    throw new Error(
      `checkpointSourceClass "${value}" must match [A-Za-z0-9_.:-]+`,
    );
  }
  return sourceClass;
}

function normalizeCommandName(value: string): string {
  const command = value.trim();
  if (command === "" || /[\r\n]/.test(command)) {
    throw new Error("command must be a non-empty single-line executable name");
  }
  return command;
}

function normalizeIncludedEvents(
  value: ClaudeHookEvent[] | undefined,
  stopOptIn: boolean,
  preActionGuard = false,
): ClaudeHookEvent[] {
  const seen = new Set<ClaudeHookEvent>();
  if (value === undefined) {
    for (const event of CLAUDE_DEFAULT_HOOK_EVENTS) seen.add(event);
  } else {
    for (const event of value) {
      if (!(CLAUDE_HOOK_EVENTS as readonly string[]).includes(event)) {
        throw new Error(
          `include contains unknown hook event "${String(event)}" (use ${CLAUDE_HOOK_EVENTS.join(", ")})`,
        );
      }
      seen.add(event);
    }
  }
  if (stopOptIn) seen.add("Stop");
  if (preActionGuard) seen.add("PreToolUse");
  return CLAUDE_HOOK_EVENTS.filter((event) => seen.has(event));
}

function normalizeEnvelopePath(value: string): string {
  const path = String(value).trim();
  if (path.length === 0 || /[\r\n]/.test(path)) {
    throw new Error("preActionEnvelopePath must be a non-empty single-line path");
  }
  return path;
}

/**
 * Portable PreToolUse pre-action command. Runs one read-only
 * `cortex preaction check --envelope <path> --json`; exit 2 blocks the tool
 * with the oracle decision on stderr, and missing CLI/no envelope exits 0.
 */
function buildPreActionToolCommand(input: {
  command: string;
  envelopePath: string;
  timeoutSeconds: number;
}): string {
  const spawnTimeout = Math.max(500, input.timeoutSeconds * 1000 - 500);
  const script = [
    'let s="";',
    'process.stdin.on("data",d=>s+=d).on("end",()=>{',
    'const cp=require("child_process");',
    `const r=cp.spawnSync(${JSON.stringify(input.command)},"preaction check --envelope".split(" ").concat([${JSON.stringify(input.envelopePath)},"--json"]),{encoding:"utf8",timeout:${spawnTimeout}});`,
    "if(r&&r.status===2){process.stderr.write(r.stdout||r.stderr||'');process.exit(2);}",
    "process.exit(0);",
    "});",
  ].join("");
  const wrapper = `${portableRuntimePrelude(0)} "$J" -e ${shellQuote(script)}`;
  return `sh -c ${shellQuote(wrapper)}`;
}

function normalizeSkillsRepo(value: string): string {
  const repo = value.trim().replace(/\/+$/, "");
  if (repo === "" || /[\r\n]/.test(repo)) {
    throw new Error("skillsRepo must be a non-empty single-line skills source");
  }
  return repo;
}

function normalizeSkills(value: string[]): string[] {
  if (!Array.isArray(value) || value.length === 0) {
    throw new Error("skills must be a non-empty array of skill names");
  }
  const seen = new Set<string>();
  const skills = value.map((raw) => {
    const skill = String(raw).trim();
    if (!SERVER_NAME_PATTERN.test(skill)) {
      throw new Error(`skill name "${raw}" must match [A-Za-z0-9_-]+`);
    }
    if (seen.has(skill)) {
      throw new Error(`skills repeats "${skill}"`);
    }
    seen.add(skill);
    return skill;
  });
  return skills;
}

// ---------------------------------------------------------------------------
// Merge internals
// ---------------------------------------------------------------------------

function parseClaudeMcpJson(existing: ClaudeMcpJsonInput): Record<string, unknown> {
  if (existing === null || existing === undefined) return {};
  if (typeof existing === "string") {
    const trimmed = existing.trim();
    if (trimmed === "") return {};
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch (error) {
      throw new Error(
        `mergeClaudeMcpJson: existing config is not valid JSON (${(error as Error).message})`,
      );
    }
    if (!isPlainObject(parsed)) {
      throw new Error("mergeClaudeMcpJson: existing config must be a JSON object");
    }
    return parsed;
  }
  if (!isPlainObject(existing)) {
    throw new Error("mergeClaudeMcpJson: existing config must be an object or JSON string");
  }
  return existing;
}

function mergeServerMap(
  base: unknown,
  patch: unknown,
): Record<string, unknown> {
  if (!isPlainObject(patch)) {
    throw new Error("mergeClaudeMcpJson: patch.mcpServers must be an object");
  }
  const servers: Record<string, unknown> = isPlainObject(base)
    ? { ...(base as Record<string, unknown>) }
    : {};
  for (const [name, entry] of Object.entries(patch)) {
    assertSafeKey(name, ["mcpServers"]);
    if (!isPlainObject(entry)) {
      throw new Error(`mergeClaudeMcpJson: mcpServers.${name} must be an object`);
    }
    servers[name] = clone(entry);
  }
  return servers;
}

function normalizeMergedEntry(
  entry: unknown,
  name: string,
  repairRemoteTypes: boolean,
): ClaudeMcpServerEntry {
  if (!isPlainObject(entry)) {
    throw new Error(`mergeClaudeMcpJson: mcpServers.${name} must be an object`);
  }
  const hasUrl = typeof entry.url === "string";
  const hasCommand = typeof entry.command === "string";
  if (hasUrl && hasCommand) {
    throw new Error(
      `mergeClaudeMcpJson: mcpServers.${name} has both url and command — pick one transport`,
    );
  }
  if (!hasUrl && !hasCommand) {
    throw new Error(
      `mergeClaudeMcpJson: mcpServers.${name} needs a url (http) or command (stdio)`,
    );
  }
  const normalized = clone(entry) as Record<string, unknown>;
  if (hasUrl && repairRemoteTypes && normalized.type === undefined) {
    // The silent-skip failure mode: a url entry without type is read as stdio.
    normalized.type = "http";
  }
  if (hasUrl && normalized.type === "stdio") {
    throw new Error(
      `mergeClaudeMcpJson: mcpServers.${name} has a url but type "stdio" — use "http"`,
    );
  }
  return normalized as unknown as ClaudeMcpServerEntry;
}

function mergeValue(base: unknown, patch: unknown): unknown {
  if (patch === undefined) return clone(base);
  if (isPlainObject(base) && isPlainObject(patch)) {
    const merged: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(base)) {
      assertSafeKey(key, []);
      merged[key] = clone(value);
    }
    for (const [key, value] of Object.entries(patch)) {
      assertSafeKey(key, []);
      if (value === undefined) continue;
      merged[key] = Object.prototype.hasOwnProperty.call(merged, key)
        ? mergeValue(merged[key], value)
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

function assertSafeObject(value: Record<string, unknown>, path: string[]): void {
  for (const [key, nested] of Object.entries(value)) {
    assertSafeKey(key, path);
    if (isPlainObject(nested)) assertSafeObject(nested, [...path, key]);
    else if (Array.isArray(nested)) {
      nested.forEach((item, index) => {
        if (isPlainObject(item)) assertSafeObject(item, [...path, key, String(index)]);
      });
    }
  }
}

function assertSafeKey(key: string, path: string[]): void {
  if (!UNSAFE_KEYS.has(key)) return;
  throw new Error(
    `mergeClaudeMcpJson: refusing unsafe key "${key}" at ${[...path, key].join(".")} (__proto__/constructor/prototype)`,
  );
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value) as object | null;
  return proto === Object.prototype || proto === null;
}

// ---------------------------------------------------------------------------
// Shell helpers
// ---------------------------------------------------------------------------

function envRef(name: string): string {
  return `\${${name}}`;
}

/** Quote a single argv value for POSIX shells, leaving safe tokens bare. */
export function shellQuote(value: string): string {
  if (/^[A-Za-z0-9_@%+=:,./-]+$/.test(value)) return value;
  return `'${value.replaceAll("'", `'\\''`)}'`;
}

function shellJoin(parts: string[]): string {
  return parts.map(shellQuote).join(" ");
}
