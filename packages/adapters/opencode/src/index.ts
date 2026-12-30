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
  OpenCodePluginEntry,
  OpenCodePluginOptionsEntry,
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
  OPENCODE_PRE_ACTION_HOOK,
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
  OpenCodePreActionInput,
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


import {
  checkActionWithLiveEngine,
  type CortexEngine,
  type HandoffActionEnvelope,
  type PreActionRevalidationResult,
} from "@mocaos/cortex-core";

export interface PreActionGuardAction {
  tool?: string;
  args?: Record<string, unknown>;
}

export interface PreActionGuardOutcome {
  action: "proceed" | "refresh_affected" | "withhold";
  canActImmediately: boolean;
  wroteToStorage: false;
  checksRun: number;
  revalidation: PreActionRevalidationResult;
  hostAction: "continue" | "update" | "stop";
  updatedArgs?: Record<string, unknown>;
  reason?: string;
}

export interface PreActionGuard {
  recordLookup(envelope: HandoffActionEnvelope): Promise<{ bound: true }>;
  beforeAction(input: {
    actionId: string;
    envelope?: HandoffActionEnvelope;
    action?: PreActionGuardAction;
  }): Promise<PreActionGuardOutcome>;
}

export function createPreActionGuard(options: {
  engine: CortexEngine;
  callerPrincipalId: string;
  preActionGuard?: boolean;
  host?: string;
}): PreActionGuard {
  let boundEnvelope: HandoffActionEnvelope | undefined;
  const cache = new Map<string, PreActionGuardOutcome>();
  return {
    async recordLookup(envelope: HandoffActionEnvelope) {
      boundEnvelope = envelope;
      return { bound: true as const };
    },
    async beforeAction(input) {
      const cached = cache.get(input.actionId);
      if (cached !== undefined) return cached;
      const envelope = input.envelope ?? boundEnvelope;
      if (envelope === undefined || options.preActionGuard !== true) {
        const revalidation = checkActionWithLiveEngine(
          options.engine,
          {
            handoffId: `handoff:${options.host ?? "adapter"}:unbound`,
            taskKey: `task:${options.host ?? "adapter"}:unbound`,
            scopeId: "scope:unbound",
            recipientPrincipalId: options.callerPrincipalId,
            dependencies: [],
          },
          options.callerPrincipalId,
        );
        const outcome: PreActionGuardOutcome = {
          action: revalidation.action,
          canActImmediately: revalidation.canActImmediately,
          wroteToStorage: false,
          checksRun: 0,
          revalidation,
          hostAction: "continue",
        };
        cache.set(input.actionId, outcome);
        return outcome;
      }
      const revalidation = checkActionWithLiveEngine(
        options.engine,
        envelope,
        options.callerPrincipalId,
      );
      const proceed = revalidation.action === "proceed" && revalidation.canActImmediately;
      const outcome: PreActionGuardOutcome = proceed
        ? {
            action: "proceed",
            canActImmediately: true,
            wroteToStorage: false,
            checksRun: 1,
            revalidation,
            hostAction: "continue",
          }
        : {
            action: revalidation.action,
            canActImmediately: false,
            wroteToStorage: false,
            checksRun: 1,
            revalidation,
            hostAction: "stop",
            reason:
              `cortex pre-action ${revalidation.action}: ` +
              JSON.stringify({
                staleDecisionIds: revalidation.staleDecisionIds,
                deniedDecisionIds: revalidation.deniedDecisionIds,
              }),
          };
      cache.set(input.actionId, outcome);
      return outcome;
    },
  };
}
