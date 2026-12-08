/**
 * `@mocaos/cortex-openclaw` public surface.
 *
 * OpenClaw's Cortex story is skill + registry + cron, so this package is pure
 * config generation: build the `mcp.servers` entry, the `skills.entries.cortex`
 * env patch, the memory-hygiene / builder-worker automations, and the exact
 * `openclaw` commands to install them. Merge the patches into `openclaw.json`
 * with {@link mergeOpenClawConfig} and unrelated user config survives.
 *
 * ```ts
 * import {
 *   buildOpenClawMcpConfig,
 *   buildOpenClawSkillEnv,
 *   mergeOpenClawConfig,
 *   serializeOpenClawConfig,
 * } from "@mocaos/cortex-openclaw";
 *
 * const patch = mergeOpenClawConfig(
 *   buildOpenClawMcpConfig({ transport: "both" }),
 *   buildOpenClawSkillEnv({ stateDir: "/home/you/.openclaw/state/cortex" }),
 * );
 *
 * await Bun.write("~/.openclaw/openclaw.json", serializeOpenClawConfig(existing, patch));
 * ```
 */

export {
  CORTEX_MCP_ARGS,
  CORTEX_MCP_COMMAND,
  CORTEX_MCP_TOOL_NAMES,
  CORTEX_OPENCLAW_BUILDER_CRON,
  CORTEX_OPENCLAW_DEFAULT_BASE_URL,
  CORTEX_OPENCLAW_DEFAULT_CONNECTION_TIMEOUT_MS,
  CORTEX_OPENCLAW_DEFAULT_CRON_TIMEOUT_SECONDS,
  CORTEX_OPENCLAW_DEFAULT_REQUEST_TIMEOUT_MS,
  CORTEX_OPENCLAW_DEFAULT_SCOPE,
  CORTEX_OPENCLAW_DEFAULT_SKILL_SOURCE,
  CORTEX_OPENCLAW_HYGIENE_CRON,
  CORTEX_OPENCLAW_SERVER_NAME,
  CORTEX_OPENCLAW_SKILL_NAME,
  buildOpenClawConfig,
  buildOpenClawCronSchedule,
  buildOpenClawInstallCommands,
  buildOpenClawMcpConfig,
  buildOpenClawMcpEntry,
  buildOpenClawSkillEnv,
  mergeOpenClawConfig,
  serializeOpenClawConfig,
  serializeOpenClawMcpConfig,
  shellQuote,
  validateCron,
} from "./config.ts";

export type {
  CortexMcpToolName,
  OpenClawConfig,
  OpenClawConfigInput,
  OpenClawCronJob,
  OpenClawCronOptions,
  OpenClawCronSchedule,
  OpenClawHttpMcpEntry,
  OpenClawInstallCommands,
  OpenClawInstallCommandsOptions,
  OpenClawMcpConfigPatch,
  OpenClawMcpOptions,
  OpenClawMcpServerEntry,
  OpenClawSkillConfigPatch,
  OpenClawSkillEnvOptions,
  OpenClawStdioMcpEntry,
  OpenClawToolFilter,
  OpenClawTransport,
} from "./config.ts";
