import { describe, expect, test } from "bun:test";

import {
  P74_PREACTION_REVALIDATE_SCHEMA,
  revalidateBeforeAction,
  type ActionDependencyRef,
  type DecisionRevalidationStatus,
  type HandoffActionEnvelope,
  type LiveDependencyOracle,
  type PreActionRevalidationResult,
} from "../src/p74-preaction-revalidate.ts";

const SCOPE_ID = "scope:team:revalidation";
const RECIPIENT = "principal:recipient";
const HANDOFF_ID = "handoff:revalidate-positive";

const D1: ActionDependencyRef = {
  decisionId: "D1",
  scopeId: SCOPE_ID,
  evidenceIds: ["EX-17"],
  beliefIds: ["B1"],
  seenRevision: "rev-d1-1",
};

const D2: ActionDependencyRef = {
  decisionId: "D2",
  scopeId: SCOPE_ID,
  evidenceIds: ["EX-21"],
  beliefIds: ["B2"],
  seenRevision: "rev-d2-1",
};

const ENVELOPE: HandoffActionEnvelope = {
  handoffId: HANDOFF_ID,
  taskKey: "task:revalidate-independent-decisions",
  scopeId: SCOPE_ID,
  recipientPrincipalId: RECIPIENT,
  dependencies: [D1, D2],
};

class MutableOracle implements LiveDependencyOracle {
  allowed = new Set<string>([`${RECIPIENT}|${SCOPE_ID}`]);
  revisions = new Map<string, string>([
    [`${SCOPE_ID}|D1`, "rev-d1-1"],
    [`${SCOPE_ID}|D2`, "rev-d2-1"],
  ]);
  inactiveEvidence = new Set<string>();
  inactiveBeliefs = new Set<string>();

  isScopeAllowed(principalId: string, scopeId: string): boolean {
    return this.allowed.has(`${principalId}|${scopeId}`);
  }

  currentRevisionForDecision(scopeId: string, decisionId: string): string | null {
    return this.revisions.get(`${scopeId}|${decisionId}`) ?? null;
  }

  isEvidenceActive(scopeId: string, evidenceId: string): boolean {
    return !this.inactiveEvidence.has(`${scopeId}|${evidenceId}`);
  }

  isBeliefActive(scopeId: string, beliefId: string): boolean {
    return !this.inactiveBeliefs.has(`${scopeId}|${beliefId}`);
  }
}

function decisionStatus(
  result: PreActionRevalidationResult,
  decisionId: string,
): DecisionRevalidationStatus {
  const found = result.decisions.find((entry) => entry.decisionId === decisionId);
  expect(found).toBeDefined();
  return found as DecisionRevalidationStatus;
}

describe("pre-action revalidation independent positive control", () => {
  test("proceeds with both decisions valid when revisions match and supports are active", () => {
    const oracle = new MutableOracle();

    const result = revalidateBeforeAction(ENVELOPE, RECIPIENT, oracle);

    expect(result.schema).toBe(P74_PREACTION_REVALIDATE_SCHEMA);
    expect(result.handoffId).toBe(HANDOFF_ID);
    expect(result.action).toBe("proceed");
    expect(result.canActImmediately).toBe(true);
    expect(result.wroteToStorage).toBe(false);

    expect(result.validDecisionIds).toContain("D1");
    expect(result.validDecisionIds).toContain("D2");
    expect(result.validDecisionIds).toHaveLength(2);
    expect(result.staleDecisionIds).toEqual([]);
    expect(result.deniedDecisionIds).toEqual([]);

    const d1 = decisionStatus(result, "D1");
    expect(d1.status).toBe("valid");
    expect(d1.currentRevision).toBe("rev-d1-1");
    expect(d1.withdrawnIds).toEqual([]);

    const d2 = decisionStatus(result, "D2");
    expect(d2.status).toBe("valid");
    expect(d2.currentRevision).toBe("rev-d2-1");
    expect(d2.withdrawnIds).toEqual([]);
  });

  test("refreshes only D1 after restart when D1's revision changed while D2 stays valid", () => {
    // Fresh oracle represents the restarted process: D1 was corrected to a new
    // revision, while D2 and all supports remain unchanged and active.
    const restartedOracle = new MutableOracle();
    restartedOracle.revisions.set(`${SCOPE_ID}|D1`, "rev-d1-2");

    const result = revalidateBeforeAction(ENVELOPE, RECIPIENT, restartedOracle);

    expect(result.schema).toBe(P74_PREACTION_REVALIDATE_SCHEMA);
    expect(result.handoffId).toBe(HANDOFF_ID);
    expect(result.action).toBe("refresh_affected");
    expect(result.canActImmediately).toBe(false);
    expect(result.wroteToStorage).toBe(false);

    expect(result.staleDecisionIds).toEqual(["D1"]);
    expect(result.validDecisionIds).toEqual(["D2"]);
    expect(result.deniedDecisionIds).toEqual([]);

    const d1 = decisionStatus(result, "D1");
    expect(d1.status).toBe("stale_revision");
    expect(d1.currentRevision).toBe("rev-d1-2");

    const d2 = decisionStatus(result, "D2");
    expect(d2.status).toBe("valid");
    expect(d2.currentRevision).toBe("rev-d2-1");
    expect(d2.withdrawnIds).toEqual([]);
  });

  test("refreshes only D1 after restart when EX-17 is withdrawn while D2 stays valid", () => {
    const restartedOracle = new MutableOracle();
    restartedOracle.inactiveEvidence.add(`${SCOPE_ID}|EX-17`);

    const result = revalidateBeforeAction(ENVELOPE, RECIPIENT, restartedOracle);

    expect(result.schema).toBe(P74_PREACTION_REVALIDATE_SCHEMA);
    expect(result.handoffId).toBe(HANDOFF_ID);
    expect(result.action).toBe("refresh_affected");
    expect(result.canActImmediately).toBe(false);
    expect(result.wroteToStorage).toBe(false);

    expect(result.staleDecisionIds).toEqual(["D1"]);
    expect(result.validDecisionIds).toEqual(["D2"]);
    expect(result.deniedDecisionIds).toEqual([]);

    const d1 = decisionStatus(result, "D1");
    expect(d1.status).toBe("support_withdrawn");
    expect(d1.withdrawnIds).toContain("EX-17");

    const d2 = decisionStatus(result, "D2");
    expect(d2.status).toBe("valid");
    expect(d2.currentRevision).toBe("rev-d2-1");
    expect(d2.withdrawnIds).toEqual([]);
  });
});
