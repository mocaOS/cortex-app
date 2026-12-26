/**
 * `@mocaos/cortex-claude-code` public surface.
 *
 * Claude Code's Cortex story is `.mcp.json` + lifecycle hooks + a skill, so
 * this package is pure config generation:
 *
 * - {@link buildClaudeMcpJson} emits the remote entry with the mandatory
 *   `"type": "http"` and the `${CORTEX_API_KEY}` header, plus the local
 *   `npx -y @mocaos/cortex-mcp` fallback.
 * - {@link mergeClaudeMcpJson} folds that into an existing project config
 *   without touching other MCP servers and repairs `url` entries that lost
 *   their `type`.
 * - {@link buildClaudeHooksSettings} writes the `SessionStart`,
 *   `UserPromptSubmit` and `PreCompact` hooks (plus the opt-in `Stop`
 *   session-checkpoint hook) into `.claude/settings.json`.
 * - {@link buildClaudeInstallCommands} returns the exact `claude mcp add`
 *   and `npx skills add` lines.
 *
 * ```ts
 * import {
 *   buildClaudeInstallCommands,
 *   buildClaudeMcpJson,
 *   mergeClaudeMcpJson,
 * } from "@mocaos/cortex-claude-code";
 *
 * const mcpJson = mergeClaudeMcpJson(existingMcpJson, buildClaudeMcpJson());
 * await Bun.write(".mcp.json", JSON.stringify(mcpJson, null, 2));
 * for (const command of buildClaudeInstallCommands({ scope: "project" }).commands) {
 *   console.log(command);
 * }
 * ```
 */

export {
  CLAUDE_DEFAULT_HOOK_EVENTS,
  CLAUDE_HOOK_EVENTS,
  CORTEX_CLAUDE_DEFAULT_BASE_URL,
  CORTEX_CLAUDE_DEFAULT_BRIEF_QUERY,
  CORTEX_CLAUDE_DEFAULT_CHECKPOINT_SOURCE_CLASS,
  CORTEX_CLAUDE_DEFAULT_SCOPE,
  DEFAULT_CLAUDE_STOP_CHECKPOINT_SOURCE_CLASS,
  DEFAULT_CLAUDE_STOP_MAX_CHARS,
  DEFAULT_CLAUDE_STOP_TIMEOUT_SECONDS,
  CORTEX_CLAUDE_DEFAULT_SERVER_NAME,
  CORTEX_CLAUDE_DEFAULT_SKILLS,
  CORTEX_CLAUDE_DEFAULT_SKILLS_REPO,
  CORTEX_CLAUDE_DEFAULT_TIMEOUT_MS,
  CORTEX_CLAUDE_ENV_API_KEY,
  CORTEX_CLAUDE_ENV_SCOPE,
  CORTEX_CLAUDE_ENV_URL,
  CORTEX_CLAUDE_MCP_ARGS,
  CORTEX_CLAUDE_MCP_COMMAND,
  buildClaudeHooksSettings,
  buildClaudeInstallCommands,
  buildClaudeMcpJson,
  mergeClaudeMcpJson,
  serializeClaudeHooksSettings,
  serializeClaudeMcpJson,
  serializeMergedClaudeMcpJson,
  shellQuote,
} from "./config.ts";

export type {
  ClaudeHookCommand,
  ClaudeHookEvent,
  ClaudeHookMatcherGroup,
  ClaudeHooksOptions,
  ClaudeHooksSettings,
  ClaudeHttpMcpEntry,
  ClaudeInstallCommands,
  ClaudeInstallCommandsOptions,
  ClaudeMcpJson,
  ClaudeMcpJsonInput,
  ClaudeMcpJsonPatch,
  ClaudeMcpOptions,
  ClaudeMcpScope,
  ClaudeMcpServerEntry,
  ClaudeMcpTransport,
  ClaudeStdioMcpEntry,
} from "./config.ts";
