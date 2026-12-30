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
  CLAUDE_PRE_ACTION_DEFAULT_ENVELOPE_PATH,
  CLAUDE_PRE_ACTION_EVENT,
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
