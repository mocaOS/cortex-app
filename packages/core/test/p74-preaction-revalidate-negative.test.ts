/**
 * Independent negative/failure controls for Wave 74 pre-action revalidation.
 *
 * Each case starts from an otherwise valid handoff and perturbs one live
 * dependency fact at the boundary between recall and action: caller identity,
 * scope grant, evidence activity, or belief activity. Fail-closed behavior is
 * checked against the public result contract, including zero storage writes.
 */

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

const RECIPIENT = "principal:recipient";
const CALLER = "principal:recipient";
const SCOPE = "scope:operations";
const REVISION = "rev-7";

function dependency(
  overrides: Partial<ActionDependencyRef> = {},
): ActionDependencyRef {
  return {
    decisionId: "decision-1",
    scopeId: SCOPE,
    evidenceIds: ["evidence-1"],
    beliefIds: ["belief-1"],
    seenRevision: REVISION,
    ...overrides,
  };
}

function envelope(
  dependencies: readonly ActionDependencyRef[],
  overrides: Partial<HandoffActionEnvelope> = {},
): HandoffActionEnvelope {
  return {
    handoffId: "handoff-1",
    taskKey: "task:deploy-once",
    scopeId: SCOPE,
    recipientPrincipalId: RECIPIENT,
    dependencies,
    ...overrides,
  };
}

function liveOracle(
  options: {
    allowedScopes?: readonly string[];
    inactiveEvidence?: readonly string[];
    inactiveBeliefs?: readonly string[];
    revisions?: Readonly<Record<string, string | null>>;
  } = {},
): LiveDependencyOracle {
  const allowedScopes = new Set(options.allowedScopes ?? [SCOPE]);
  const inactiveEvidence = new Set(options.inactiveEvidence ?? []);
  const inactiveBeliefs = new Set(options.inactiveBeliefs ?? []);
  const revisions = options.revisions ?? {};

  return {
    isScopeAllowed: (_principalId, scopeId) => allowedScopes.has(scopeId),
    currentRevisionForDecision: (scopeId, decisionId) => {
      const key = `${scopeId}:${decisionId}`;
      return key in revisions ? (revisions[key] ?? null) : REVISION;
    },
    isEvidenceActive: (scopeId, evidenceId) =>
      scopeId !== SCOPE || !inactiveEvidence.has(evidenceId),
    isBeliefActive: (scopeId, beliefId) =>
      scopeId !== SCOPE || !inactiveBeliefs.has(beliefId),
  };
}

function decisionById(
  result: PreActionRevalidationResult,
  decisionId: string,
): DecisionRevalidationStatus {
  const found = result.decisions.find(
    (decision) => decision.decisionId === decisionId,
  );
  if (!found) {
    throw new Error(`missing decision revalidation status for ${decisionId}`);
  }
  return found;
}

describe("p74-preaction-revalidate negative controls", () => {
  test("wrong recipient fails closed and marks every decision scope_denied", () => {
    const dependencies = [
      dependency({
        decisionId: "decision-1",
        evidenceIds: ["evidence-1"],
        beliefIds: ["belief-1"],
      }),
      dependency({
        decisionId: "decision-2",
        evidenceIds: ["evidence-2"],
        beliefIds: ["belief-2"],
      }),
    ];
    const handoff = envelope(dependencies);

    const result = revalidateBeforeAction(
      handoff,
      "principal:other-recipient",
      liveOracle({ allowedScopes: [SCOPE] }),
    );

    expect(result.schema).toBe(P74_PREACTION_REVALIDATE_SCHEMA);
    expect(result.handoffId).toBe("handoff-1");
    expect(result.action).toBe("withhold");
    expect(result.canActImmediately).toBe(false);
    expect(result.wroteToStorage).toBe(false);

    expect(result.decisions).toHaveLength(2);
    expect(result.decisions.map((decision) => decision.decisionId)).toEqual([
      "decision-1",
      "decision-2",
    ]);
    expect(result.decisions.map((decision) => decision.status)).toEqual([
      "scope_denied",
      "scope_denied",
    ]);
    expect(result.deniedDecisionIds).toEqual(["decision-1", "decision-2"]);
    expect(result.validDecisionIds).toEqual([]);
    expect(result.staleDecisionIds).toEqual([]);
  });

  test("revoked scope grant fails closed with withhold and non-empty deniedDecisionIds", () => {
    const handoff = envelope([dependency({ decisionId: "decision-revoked" })]);

    const result = revalidateBeforeAction(
      handoff,
      CALLER,
      liveOracle({ allowedScopes: [] }),
    );

    expect(result.schema).toBe(P74_PREACTION_REVALIDATE_SCHEMA);
    expect(result.action).toBe("withhold");
    expect(result.canActImmediately).toBe(false);
    expect(result.wroteToStorage).toBe(false);

    expect(result.deniedDecisionIds.length).toBeGreaterThan(0);
    expect(result.deniedDecisionIds).toEqual(["decision-revoked"]);
    expect(result.validDecisionIds).toEqual([]);
    expect(result.staleDecisionIds).toEqual([]);
    expect(result.decisions).toHaveLength(1);

    const decision = decisionById(result, "decision-revoked");
    expect(decision.status).toBe("scope_denied");
    expect(decision.decisionId).toBe("decision-revoked");
  });

  test("withdrawn evidence between recall and action blocks immediate execution", () => {
    const handoff = envelope([
      dependency({
        decisionId: "decision-evidence-withdrawn",
        evidenceIds: ["evidence-active", "evidence-withdrawn"],
        beliefIds: ["belief-active"],
      }),
    ]);
    const before = JSON.stringify(handoff);

    const result = revalidateBeforeAction(
      handoff,
      CALLER,
      liveOracle({ inactiveEvidence: ["evidence-withdrawn"] }),
    );

    expect(result.schema).toBe(P74_PREACTION_REVALIDATE_SCHEMA);
    expect(result.canActImmediately).toBe(false);
    expect(result.action).not.toBe("proceed");
    expect(result.wroteToStorage).toBe(false);
    expect(result.validDecisionIds).toEqual([]);
    expect(result.staleDecisionIds).toEqual(["decision-evidence-withdrawn"]);
    expect(result.deniedDecisionIds).toEqual([]);

    const decision = decisionById(result, "decision-evidence-withdrawn");
    expect(decision.status).toBe("support_withdrawn");
    expect(decision.withdrawnIds).toEqual(["evidence-withdrawn"]);

    expect(JSON.stringify(handoff)).toBe(before);
  });

  test("withdrawn belief between recall and action blocks immediate execution", () => {
    const handoff = envelope([
      dependency({
        decisionId: "decision-belief-withdrawn",
        evidenceIds: ["evidence-active"],
        beliefIds: ["belief-active", "belief-withdrawn"],
      }),
    ]);
    const before = JSON.stringify(handoff);

    const result = revalidateBeforeAction(
      handoff,
      CALLER,
      liveOracle({ inactiveBeliefs: ["belief-withdrawn"] }),
    );

    expect(result.schema).toBe(P74_PREACTION_REVALIDATE_SCHEMA);
    expect(result.canActImmediately).toBe(false);
    expect(result.action).not.toBe("proceed");
    expect(result.wroteToStorage).toBe(false);
    expect(result.validDecisionIds).toEqual([]);
    expect(result.staleDecisionIds).toEqual(["decision-belief-withdrawn"]);
    expect(result.deniedDecisionIds).toEqual([]);

    const decision = decisionById(result, "decision-belief-withdrawn");
    expect(decision.status).toBe("support_withdrawn");
    expect(decision.withdrawnIds).toEqual(["belief-withdrawn"]);

    expect(JSON.stringify(handoff)).toBe(before);
  });
});
