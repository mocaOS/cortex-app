/**
 * Pre-action revalidation bound to live engine state.
 *
 * Wraps the pure `revalidateBeforeAction` helper with a read-only dependency
 * oracle backed by the real engine: principals, scopes, continuity grants,
 * evidence and beliefs are read fresh at the moment of action, so revocations
 * or revision changes between recall and edit are detected without writing.
 */

import type { CortexEngine } from "./engine.ts";
import {
  revalidateBeforeAction,
  type HandoffActionEnvelope,
  type LiveDependencyOracle,
  type PreActionRevalidationResult,
} from "./p74-preaction-revalidate.ts";
import { isEvidenceStatusAlive } from "./types.ts";

function createLiveEngineOracle(engine: CortexEngine): LiveDependencyOracle {
  return {
    isScopeAllowed(principalId, scopeId) {
      const normalizedPrincipalId =
        typeof principalId === "string" ? principalId.trim() : "";
      if (normalizedPrincipalId.length === 0) return false;
      const principal = engine.getPrincipal(normalizedPrincipalId);
      if (principal === undefined) return false;
      const scope = engine.getScope(scopeId);
      if (scope === undefined) return false;

      let grant: { revoked_at: number | null } | null | undefined;
      try {
        grant = engine.writeGateway.get<{ revoked_at: number | null }>(
          "SELECT revoked_at FROM continuity_grants WHERE scope_id = ? AND principal = ?",
          [scopeId, normalizedPrincipalId],
        );
      } catch {
        grant = undefined;
      }
      if (grant !== undefined && grant !== null) {
        return grant.revoked_at === null;
      }
      if (scope.createdBy === normalizedPrincipalId) return true;
      if (
        principal.ownerPrincipalId !== undefined &&
        principal.ownerPrincipalId === scope.createdBy
      ) {
        return true;
      }
      return scope.createdBy === "system";
    },

    currentRevisionForDecision(scopeId, decisionId) {
      const belief =
        engine.getBelief(decisionId) ??
        engine.listBeliefs(scopeId, true).find((entry) => entry.claimKey === decisionId);
      if (
        belief !== undefined &&
        belief.scopeId === scopeId &&
        belief.standing !== "retracted" &&
        belief.standing !== "superseded" &&
        belief.expiredAt === undefined
      ) {
        return `belief:${belief.id}:${belief.seq}:${belief.contentHash}`;
      }
      const evidence = engine.getEvidence(decisionId);
      if (
        evidence !== undefined &&
        evidence.scopeId === scopeId &&
        isEvidenceStatusAlive(evidence.status) &&
        evidence.expiredAt === undefined
      ) {
        return `evidence:${evidence.id}:${evidence.seq}:${evidence.contentHash}:${evidence.status}`;
      }
      return null;
    },

    isEvidenceActive(scopeId, evidenceId) {
      const evidence = engine.getEvidence(evidenceId);
      return Boolean(
        evidence !== undefined &&
          evidence.scopeId === scopeId &&
          isEvidenceStatusAlive(evidence.status) &&
          evidence.expiredAt === undefined,
      );
    },

    isBeliefActive(scopeId, beliefId) {
      const belief = engine.getBelief(beliefId);
      return Boolean(
        belief !== undefined &&
          belief.scopeId === scopeId &&
          belief.standing !== "retracted" &&
          belief.standing !== "superseded" &&
          belief.expiredAt === undefined,
      );
    },
  };
}

/**
 * Revalidate a handed-off action envelope against live engine state with zero
 * SQLite writes. Each dependency is checked independently, so unaffected
 * sibling decisions remain valid when one dependency is stale or withdrawn.
 */
export function checkActionWithLiveEngine(
  engine: CortexEngine,
  envelope: HandoffActionEnvelope,
  callerPrincipalId: string,
): PreActionRevalidationResult {
  return revalidateBeforeAction(
    envelope,
    callerPrincipalId,
    createLiveEngineOracle(engine),
  );
}
