/**
 * `@mocaos/cortex-opencode` public surface.
 *
 * - `buildOpenCodeConfig` / `mergeOpenCodeConfig` — valid OpenCode V2
 *   `opencode.json` with `mcp.servers`, `{env:VAR}` references, direct tool
 *   visibility and skills wiring.
 * - `buildOpenCodeInstallCommands` — the exact `opencode mcp add` and
 *   `npx skills add … -a opencode` lines.
 * - `createOpenCodeCortexPlugin` — `prompt` recall injection, durable signed
 *   `compaction` checkpoints and `shutdown` cleanup, backed by `CortexEngine`.
 * - Default export — a ready-to-load OpenCode V2 `{ id, setup }` plugin
 *   definition (`plugins: ["@mocaos/cortex-opencode"]`) that registers prompt
 *   recall and compaction checkpoint hooks automatically.
 */

export {
  CORTEX_DEFAULT_SKILLS_DIRS,
  CORTEX_DEFAULT_SKILLS_REPO,
  CORTEX_ENV_API_KEY,
  CORTEX_ENV_SCOPE,
  CORTEX_ENV_URL,
  CORTEX_MCP_DEFAULT_ARGS,
  CORTEX_MCP_DEFAULT_BASE_URL,
  CORTEX_MCP_DEFAULT_COMMAND,
  CORTEX_MCP_DEFAULT_SERVER_NAME,
  CORTEX_MCP_DEFAULT_TIMEOUT_MS,
  OPENCODE_LIFECYCLE_PLUGIN,
  OPENCODE_SCHEMA_URL,
  buildOpenCodeConfig,
  buildOpenCodeInstallCommands,
  cortexPermissions,
  mergeOpenCodeConfig,
  probeOpenCodeLifecycleConfig,
  serializeOpenCodeConfig,
} from "./config.ts";
export type {
  OpenCodeConfig,
  OpenCodeLifecycleProbe,
  OpenCodeConfigMcp,
  OpenCodeConfigOptions,
  OpenCodeConfigPatch,
  OpenCodeInstallCommands,
  OpenCodeInstallCommandsOptions,
  OpenCodeLocalServer,
  OpenCodeMcpServer,
  OpenCodePermission,
  OpenCodeRemoteServer,
  OpenCodeTransport,
} from "./config.ts";

export {
  CORTEX_DATA_FENCE_CLOSE,
  CORTEX_DATA_FENCE_OPEN,
  MEMORY_POLICY,
  MEMORY_POLICY_COMPACT,
  MEMORY_POLICY_FULL,
  OPENCODE_V2_PLUGIN_ID,
  buildCacheSplitSystemContext,
  createOpenCodeCortexPlugin,
  createOpenCodeV2Plugin,
  openCodeCortexV2Plugin,
  resolveOpenCodeStorePaths,
} from "./plugin.ts";
export { default } from "./plugin.ts";
export type {
  OpenCodeCheckpointSummary,
  OpenCodeCompactionInput,
  OpenCodeCompactionResult,
  OpenCodeCortexLogger,
  OpenCodeCortexPlugin,
  OpenCodeCortexPluginOptions,
  OpenCodePromptInput,
  OpenCodePromptResult,
  OpenCodeSessionStartInput,
  OpenCodeSessionStartResult,
  OpenCodeShutdownInput,
  OpenCodeStorePaths,
  OpenCodeStorePathOptions,
  OpenCodeV2PluginContext,
  OpenCodeV2PluginDefinition,
} from "./plugin.ts";
