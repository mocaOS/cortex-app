import { describe, expect, test } from "bun:test";

import {
  P74_PREACTION_REVALIDATE_SCHEMA,
  revalidateBeforeAction,
  type ActionDependencyRef,
  type HandoffActionEnvelope,
  type LiveDependencyOracle,
} from "../src/p74-preaction-revalidate.ts";

const SCOPE = "scope:team:demo";
const OTHER_SCOPE = "scope:team:other";
const RECIPIENT = "principal:recipient";
const STRANGER = "principal:stranger";

function dependency(
  decisionId: string,
  overrides: Partial<ActionDependencyRef> = {},
): ActionDependencyRef {
  return {
    decisionId,
    scopeId: SCOPE,
    evidenceIds: ["EV-1"],
    beliefIds: ["BEL-1"],
    seenRevision: `rev-${decisionId}-1`,
    ...overrides,
  };
}

function envelope(
  dependencies: readonly ActionDependencyRef[],
  overrides: Partial<HandoffActionEnvelope> = {},
): HandoffActionEnvelope {
  return {
    handoffId: "handoff-1",
    taskKey: "task:demo",
    scopeId: SCOPE,
    recipientPrincipalId: RECIPIENT,
    dependencies,
    ...overrides,
  };
}

class FakeOracle implements LiveDependencyOracle {
  allowed = new Set<string>([`${RECIPIENT}|${SCOPE}`]);
  revisions = new Map<string, string | null>();
  inactiveEvidence = new Set<string>();
  inactiveBeliefs = new Set<string>();
  calls: string[] = [];

  constructor(revisions: Record<string, string | null> = {}) {
    for (const [key, value] of Object.entries(revisions)) {
      this.revisions.set(`${SCOPE}|${key}`, value);
    }
  }

  isScopeAllowed(principalId: string, scopeId: string): boolean {
    this.calls.push(`scope:${principalId}|${scopeId}`);
    return this.allowed.has(`${principalId}|${scopeId}`);
  }

  currentRevisionForDecision(scopeId: string, decisionId: string): string | null {
    this.calls.push(`revision:${scopeId}|${decisionId}`);
    const key = `${scopeId}|${decisionId}`;
    if (!this.revisions.has(key)) return null;
    return this.revisions.get(key) ?? null;
  }

  isEvidenceActive(scopeId: string, evidenceId: string): boolean {
    this.calls.push(`evidence:${scopeId}|${evidenceId}`);
    return !this.inactiveEvidence.has(`${scopeId}|${evidenceId}`);
  }

  isBeliefActive(scopeId: string, beliefId: string): boolean {
    this.calls.push(`belief:${scopeId}|${beliefId}`);
    return !this.inactiveBeliefs.has(`${scopeId}|${beliefId}`);
  }
}

function readyOracle(ids: string[] = ["D1", "D2"]): FakeOracle {
  const revisions: Record<string, string | null> = {};
  for (const id of ids) revisions[id] = `rev-${id}-1`;
  return new FakeOracle(revisions);
}

describe("p74-preaction-revalidate", () => {
  test("all valid dependencies proceed immediately and stay read-only", () => {
    const oracle = readyOracle();
    const result = revalidateBeforeAction(
      envelope([dependency("D1"), dependency("D2", { evidenceIds: ["EV-21"], beliefIds: ["BEL-2"] })]),
      RECIPIENT,
      oracle,
    );

    expect(result.schema).toBe(P74_PREACTION_REVALIDATE_SCHEMA);
    expect(result.handoffId).toBe("handoff-1");
    expect(result.action).toBe("proceed");
    expect(result.canActImmediately).toBe(true);
    expect(result.wroteToStorage).toBe(false);
    expect(result.validDecisionIds).toEqual(["D1", "D2"]);
    expect(result.staleDecisionIds).toEqual([]);
    expect(result.deniedDecisionIds).toEqual([]);
    expect(result.decisions).toEqual([
      {
        decisionId: "D1",
        status: "valid",
        currentRevision: "rev-D1-1",
        withdrawnIds: [],
      },
      {
        decisionId: "D2",
        status: "valid",
        currentRevision: "rev-D2-1",
        withdrawnIds: [],
      },
    ]);
  });

  test("wrong caller marks every decision scope_denied and withholds", () => {
    const oracle = readyOracle();
    const result = revalidateBeforeAction(
      envelope([dependency("D1"), dependency("D2")]),
      STRANGER,
      oracle,
    );

    expect(result.action).toBe("withhold");
    expect(result.canActImmediately).toBe(false);
    expect(result.wroteToStorage).toBe(false);
    expect(result.validDecisionIds).toEqual([]);
    expect(result.staleDecisionIds).toEqual([]);
    expect(result.deniedDecisionIds).toEqual(["D1", "D2"]);
    expect(result.decisions.map((entry) => entry.status)).toEqual([
      "scope_denied",
      "scope_denied",
    ]);
    expect(result.decisions.every((entry) => entry.currentRevision === null)).toBe(true);
    expect(result.decisions.every((entry) => entry.withdrawnIds.length === 0)).toBe(true);
  });

  test("recipient without envelope scope grant marks every decision scope_denied", () => {
    const oracle = new FakeOracle({ D1: "rev-D1-1" });
    oracle.allowed.clear();
    const result = revalidateBeforeAction(envelope([dependency("D1")]), RECIPIENT, oracle);

    expect(result.action).toBe("withhold");
    expect(result.canActImmediately).toBe(false);
    expect(result.deniedDecisionIds).toEqual(["D1"]);
    expect(result.decisions[0]?.status).toBe("scope_denied");
  });

  test("per-dependency cross-scope denial withholds while denying only that decision", () => {
    const oracle = readyOracle();
    const result = revalidateBeforeAction(
      envelope([
        dependency("D1"),
        dependency("D2", { scopeId: OTHER_SCOPE, seenRevision: "rev-D2-1" }),
      ]),
      RECIPIENT,
      oracle,
    );

    expect(result.action).toBe("withhold");
    expect(result.canActImmediately).toBe(false);
    expect(result.validDecisionIds).toEqual(["D1"]);
    expect(result.deniedDecisionIds).toEqual(["D2"]);
    expect(result.staleDecisionIds).toEqual([]);
    expect(result.decisions[1]?.status).toBe("scope_denied");
  });

  test("withdrawn evidence yields support_withdrawn and refresh_affected with IDs collected", () => {
    const oracle = readyOracle();
    oracle.inactiveEvidence.add(`${SCOPE}|EV-1`);
    const result = revalidateBeforeAction(envelope([dependency("D1")]), RECIPIENT, oracle);

    expect(result.action).toBe("refresh_affected");
    expect(result.canActImmediately).toBe(false);
    expect(result.validDecisionIds).toEqual([]);
    expect(result.staleDecisionIds).toEqual(["D1"]);
    expect(result.decisions[0]).toEqual({
      decisionId: "D1",
      status: "support_withdrawn",
      currentRevision: "rev-D1-1",
      withdrawnIds: ["EV-1"],
    });
  });

  test("withdrawn belief yields support_withdrawn and can combine with evidence IDs", () => {
    const oracle = readyOracle();
    oracle.inactiveEvidence.add(`${SCOPE}|EV-1`);
    oracle.inactiveBeliefs.add(`${SCOPE}|BEL-1`);
    const result = revalidateBeforeAction(envelope([dependency("D1")]), RECIPIENT, oracle);

    expect(result.action).toBe("refresh_affected");
    expect(result.decisions[0]?.status).toBe("support_withdrawn");
    expect(result.decisions[0]?.withdrawnIds).toEqual(["BEL-1", "EV-1"]);
    expect(result.staleDecisionIds).toEqual(["D1"]);
  });

  test("changed revision yields stale_revision with the live revision reported", () => {
    const oracle = readyOracle();
    oracle.revisions.set(`${SCOPE}|D1`, "rev-D1-2");
    const result = revalidateBeforeAction(envelope([dependency("D1")]), RECIPIENT, oracle);

    expect(result.action).toBe("refresh_affected");
    expect(result.canActImmediately).toBe(false);
    expect(result.staleDecisionIds).toEqual(["D1"]);
    expect(result.decisions[0]).toEqual({
      decisionId: "D1",
      status: "stale_revision",
      currentRevision: "rev-D1-2",
      withdrawnIds: [],
    });
  });

  test("missing current revision yields stale_revision with null revision", () => {
    const oracle = readyOracle([]);
    const result = revalidateBeforeAction(envelope([dependency("D1")]), RECIPIENT, oracle);

    expect(result.action).toBe("refresh_affected");
    expect(result.staleDecisionIds).toEqual(["D1"]);
    expect(result.decisions[0]?.status).toBe("stale_revision");
    expect(result.decisions[0]?.currentRevision).toBeNull();
  });

  test("mixed valid and revoked dependencies refresh affected while retaining valid IDs", () => {
    const oracle = readyOracle(["EX-17", "EX-21"]);
    oracle.inactiveEvidence.add(`${SCOPE}|EV-17`);
    const result = revalidateBeforeAction(
      envelope([
        dependency("EX-17", { evidenceIds: ["EV-17"], beliefIds: ["B-17"] }),
        dependency("EX-21", { evidenceIds: ["EV-21"], beliefIds: ["B-21"] }),
      ]),
      RECIPIENT,
      oracle,
    );

    expect(result.action).toBe("refresh_affected");
    expect(result.canActImmediately).toBe(false);
    expect(result.validDecisionIds).toEqual(["EX-21"]);
    expect(result.staleDecisionIds).toEqual(["EX-17"]);
    expect(result.deniedDecisionIds).toEqual([]);
    expect(result.decisions.map((entry) => entry.status)).toEqual([
      "support_withdrawn",
      "valid",
    ]);
  });

  test("withdrawn support takes precedence over stale revision for the same decision", () => {
    const oracle = readyOracle();
    oracle.revisions.set(`${SCOPE}|D1`, "rev-D1-2");
    oracle.inactiveEvidence.add(`${SCOPE}|EV-1`);
    const result = revalidateBeforeAction(envelope([dependency("D1")]), RECIPIENT, oracle);

    expect(result.decisions[0]?.status).toBe("support_withdrawn");
    expect(result.decisions[0]?.currentRevision).toBe("rev-D1-2");
    expect(result.staleDecisionIds).toEqual(["D1"]);
  });

  test("empty dependency envelope with passing binding proceeds", () => {
    const oracle = readyOracle();
    const result = revalidateBeforeAction(envelope([]), RECIPIENT, oracle);

    expect(result.action).toBe("proceed");
    expect(result.canActImmediately).toBe(true);
    expect(result.validDecisionIds).toEqual([]);
    expect(result.staleDecisionIds).toEqual([]);
    expect(result.deniedDecisionIds).toEqual([]);
    expect(result.decisions).toEqual([]);
    expect(result.wroteToStorage).toBe(false);
  });

  test("withdrawn ids are sorted and deduplicated across evidence and beliefs", () => {
    const oracle = readyOracle();
    oracle.inactiveEvidence.add(`${SCOPE}|EV-z`);
    oracle.inactiveEvidence.add(`${SCOPE}|SHARED`);
    oracle.inactiveBeliefs.add(`${SCOPE}|BEL-a`);
    oracle.inactiveBeliefs.add(`${SCOPE}|SHARED`);
    const result = revalidateBeforeAction(
      envelope([
        dependency("D1", {
          evidenceIds: ["EV-z", "EV-live", "SHARED"],
          beliefIds: ["BEL-a", "BEL-live", "SHARED"],
        }),
      ]),
      RECIPIENT,
      oracle,
    );

    expect(result.decisions[0]?.status).toBe("support_withdrawn");
    expect(result.decisions[0]?.withdrawnIds).toEqual(["BEL-a", "EV-z", "SHARED"]);
  });

  test("trimmed caller matching the recipient is accepted", () => {
    const oracle = readyOracle();
    oracle.allowed.add(`  ${RECIPIENT}  |${SCOPE}`);
    const result = revalidateBeforeAction(
      envelope([dependency("D1")]),
      `  ${RECIPIENT}  `,
      oracle,
    );

    expect(result.action).toBe("proceed");
    expect(result.validDecisionIds).toEqual(["D1"]);
  });

  test("malformed taskKey, wildcard scope or empty caller fails closed", () => {
    for (const overrides of [
      { taskKey: "task with space" },
      { taskKey: "" },
      { scopeId: "*" },
      { scopeId: "scope:a,scope:b" },
      { handoffId: "" },
    ] as const) {
      const oracle = readyOracle();
      const result = revalidateBeforeAction(
        envelope([dependency("D1")], overrides),
        RECIPIENT,
        oracle,
      );
      expect(result.action).toBe("withhold");
      expect(result.canActImmediately).toBe(false);
      expect(result.deniedDecisionIds).toEqual(["D1"]);
      expect(result.decisions[0]?.status).toBe("scope_denied");
      expect(oracle.calls).toEqual([]);
    }

    const oracle = readyOracle();
    const emptyCaller = revalidateBeforeAction(
      envelope([dependency("D1")]),
      "   ",
      oracle,
    );
    expect(emptyCaller.action).toBe("withhold");
    expect(emptyCaller.deniedDecisionIds).toEqual(["D1"]);
    expect(oracle.calls).toEqual([]);
  });

  test("duplicate decision ids are deduplicated per list in first-occurrence order", () => {
    const oracle = readyOracle();
    oracle.revisions.set(`${SCOPE}|D2`, "rev-D2-9");
    const result = revalidateBeforeAction(
      envelope([dependency("D1"), dependency("D1"), dependency("D2")]),
      RECIPIENT,
      oracle,
    );

    expect(result.action).toBe("refresh_affected");
    expect(result.validDecisionIds).toEqual(["D1"]);
    expect(result.staleDecisionIds).toEqual(["D2"]);
    expect(result.decisions).toHaveLength(3);
    expect(result.decisions.map((entry) => entry.status)).toEqual([
      "valid",
      "valid",
      "stale_revision",
    ]);
  });

  test("oracle receives only read calls and never mutates envelope data", () => {
    const oracle = readyOracle();
    const refs = [dependency("D1")];
    const frozenEnvelope = Object.freeze({
      handoffId: "handoff-1",
      taskKey: "task:demo",
      scopeId: SCOPE,
      recipientPrincipalId: RECIPIENT,
      dependencies: Object.freeze(refs),
    });
    const result = revalidateBeforeAction(frozenEnvelope, RECIPIENT, oracle);

    expect(result.action).toBe("proceed");
    expect(oracle.calls).toEqual([
      `scope:${RECIPIENT}|${SCOPE}`,
      `evidence:${SCOPE}|EV-1`,
      `belief:${SCOPE}|BEL-1`,
      `revision:${SCOPE}|D1`,
    ]);
  });
});
