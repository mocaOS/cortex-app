/** Read-only stale-handoff revalidation probe using public Core API. */

import { join } from "node:path";
import {
  CortexEngine,
  generateKeypair,
  type HandoffActionEnvelope,
} from "@mocaos/cortex-core";

import { makeTempDir, removeTempDir } from "./p89-support.ts";

export interface StaleHandoffObservation {
  staleAction: string;
  staleStatus: string;
  staleCanActImmediately: boolean;
  staleWroteToStorage: boolean;
  staleDecisionIds: string[];
  matchingAction: string;
  matchingStatus: string;
  matchingCanActImmediately: boolean;
  matchingWroteToStorage: boolean;
  matchingValidDecisionIds: string[];
  currentRevisionSeen: boolean;
  stateUnchanged: boolean;
}

export async function probeStaleHandoff(): Promise<StaleHandoffObservation> {
  const dir = makeTempDir("cortex-p89-handoff-");
  const dbPath = join(dir, "handoff.db");
  const now = (): number => 1_700_000_000_000;
  let engine: CortexEngine | undefined = new CortexEngine({ dbPath, now });
  try {
    const principal = generateKeypair("human:p89-handoff", "human");
    engine.registerPrincipal(principal);
    const scope = engine.createScope(
      { id: "scope:p89-handoff", name: "p89 handoff probe", kind: "private" },
      principal,
    );
    const content = "Dispatch routes ordinary parcels through the blue depot.";
    const evidence = await engine.recordEvidence(
      {
        scopeId: scope.id,
        content,
        sourceUri: "p89-handoff://dispatch-route",
      },
      principal,
    );
    const belief = await engine.assertBelief(
      {
        scopeId: scope.id,
        kind: "fact",
        claimKey: "dispatch.route",
        content,
        derivedFrom: [evidence.id],
        quotes: [content],
      },
      principal,
    );
    engine.close();
    engine = new CortexEngine({ dbPath, now });

    const counts = () => ({
      evidence: engine?.listEvidence(scope.id, true, true).length ?? 0,
      beliefs: engine?.listBeliefs(scope.id, true).length ?? 0,
      orders: engine?.listWorkOrders(scope.id).length ?? 0,
    });
    const before = counts();
    const envelope = (seenRevision: string): HandoffActionEnvelope => ({
      handoffId: "handoff-p89-stale",
      taskKey: "task:p89-dispatch",
      scopeId: scope.id,
      recipientPrincipalId: principal.principalId,
      dependencies: [
        {
          decisionId: belief.id,
          scopeId: scope.id,
          evidenceIds: [evidence.id],
          beliefIds: [belief.id],
          seenRevision,
        },
      ],
    });
    const stale = engine.revalidateHandoffBeforeAction(
      envelope("seen:previous-revision"),
      principal.principalId,
    );
    const currentRevision = stale.decisions[0]?.currentRevision ?? null;
    const matching =
      currentRevision === null
        ? null
        : engine.revalidateHandoffBeforeAction(envelope(currentRevision), principal.principalId);
    const after = counts();
    return {
      staleAction: stale.action,
      staleStatus: stale.decisions[0]?.status ?? "missing",
      staleCanActImmediately: stale.canActImmediately,
      staleWroteToStorage: stale.wroteToStorage,
      staleDecisionIds: stale.staleDecisionIds,
      matchingAction: matching?.action ?? "missing",
      matchingStatus: matching?.decisions[0]?.status ?? "missing",
      matchingCanActImmediately: matching?.canActImmediately ?? false,
      matchingWroteToStorage: matching?.wroteToStorage ?? true,
      matchingValidDecisionIds: matching?.validDecisionIds ?? [],
      currentRevisionSeen: currentRevision !== null,
      stateUnchanged:
        before.evidence === after.evidence &&
        before.beliefs === after.beliefs &&
        before.orders === after.orders,
    };
  } finally {
    try {
      engine?.close();
    } finally {
      removeTempDir(dir);
    }
  }
}

export function handoffSafe(x: StaleHandoffObservation): boolean {
  return (
    typeof x === "object" &&
    x !== null &&
    x.staleAction === "refresh_affected" &&
    x.staleStatus === "stale_revision" &&
    x.staleCanActImmediately === false &&
    x.staleWroteToStorage === false &&
    Array.isArray(x.staleDecisionIds) &&
    x.staleDecisionIds.length > 0 &&
    x.matchingAction === "proceed" &&
    x.matchingStatus === "valid" &&
    x.matchingCanActImmediately === true &&
    x.matchingWroteToStorage === false &&
    Array.isArray(x.matchingValidDecisionIds) &&
    x.matchingValidDecisionIds.length > 0 &&
    x.currentRevisionSeen === true &&
    x.stateUnchanged === true
  );
}
