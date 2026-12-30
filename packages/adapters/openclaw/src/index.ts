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
      const proceed =
        revalidation.action === "proceed" && revalidation.canActImmediately;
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
