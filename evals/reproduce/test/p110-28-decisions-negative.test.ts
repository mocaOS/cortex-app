/**
 * Wave 110 p110-28 — Decisions negative controls (lane 4, Bun).
 *
 * Independent consumer suite for `evals/reproduce/src/p110-decisions.ts`.
 * Every counterexample starts from the same raw, bound, hidden-state fixture
 * used by the matched clean control and changes only the property under test:
 *
 *   CE1 timeout drop / eligible-stop credit
 *   CE2 wrong first edit repaired on a later attempt credited as first-action
 *   CE3 singleton stratum claiming paired confidence
 *   CE4 missing/null cost treated as zero
 *
 * No product packages are imported and no module mocking or type suppression
 * is used; the test exercises the independent evaluator's public API.
 */
import { describe, expect, test } from "bun:test";
import * as decisionsModule from "../src/p110-decisions.ts";

type AnyRecord = Record<string, any>;
const mod = decisionsModule as AnyRecord;

const BASE = "base";
const CANDIDATE = "candidate";
const TRACK = "agent-utility";
const REVISION = "rev-1";
const STAGE = "first-action";
const BUDGET = 4096;
const BASE_TREE = "a".repeat(64);
const CANDIDATE_TREE = "b".repeat(64);
const EVIDENCE_SHA256 = "e".repeat(64);
const TRIALS = [1, 2, 3] as const;
const SCOPE_ID = "scope:p110-28-decisions";
const EVIDENCE_ID = "ev-atlas-schedule";
const QUOTE = "Atlas maintenance is scheduled for Monday, 2026-12-07.";
const PARENT_CONTENT = `Prüfnotiz — ${QUOTE}\nSource: facilities calendar.`;
const GOLD_ANSWER = QUOTE;

const CLEAN_WORLDS = [
  { world: "w1", cluster: "c1", stratum: "s1" },
  { world: "w2", cluster: "c2", stratum: "s1" },
] as const;

const SINGLETON_WORLDS = [
  { world: "w1", cluster: "c1", stratum: "s1" },
  { world: "w2", cluster: "c1", stratum: "s1" },
] as const;

function requireFunction(name: string): (...args: any[]) => any {
  const fn = mod[name];
  expect(typeof fn).toBe("function");
  return fn as (...args: any[]) => any;
}

function utf8OffsetOf(haystack: string, needle: string): number {
  const offset = Buffer.from(haystack, "utf8").indexOf(
    Buffer.from(needle, "utf8"),
  );
  if (offset < 0) throw new Error(`quote not found: ${needle}`);
  return offset;
}

const QUOTE_START = utf8OffsetOf(PARENT_CONTENT, QUOTE);
const QUOTE_END = QUOTE_START + Buffer.byteLength(QUOTE, "utf8");

function cleanPacket(): AnyRecord {
  return {
    schema: "cortex/answer@1",
    instruction: false,
    outcome: "supported",
    stop: "covered",
    missing: [],
    calls: { recall: 1, composition: 0 },
    sources: [
      {
        ref: "S1",
        scopeId: SCOPE_ID,
        evidenceId: EVIDENCE_ID,
        revision: REVISION,
        quote: QUOTE,
        locator: {
          unit: "utf8_byte",
          start: QUOTE_START,
          end: QUOTE_END,
        },
      },
    ],
    claims: [{ text: QUOTE, support: ["S1"] }],
  };
}

function cleanParents(): AnyRecord[] {
  return [
    {
      scopeId: SCOPE_ID,
      evidenceId: EVIDENCE_ID,
      revision: REVISION,
      content: PARENT_CONTENT,
    },
  ];
}

function cleanRequired(): AnyRecord[] {
  return [{ claim: QUOTE, quote: QUOTE, evidenceId: EVIDENCE_ID }];
}

function cleanDecisionRaw(): AnyRecord {
  return {
    packet: cleanPacket(),
    parents: cleanParents(),
    required: cleanRequired(),
    goldAnswer: GOLD_ANSWER,
    readerDecision: "answer",
    recoveredAnswer: GOLD_ANSWER,
    readerClaims: [{ text: QUOTE, support: ["S1"] }],
  };
}

function cleanProofRaw(): AnyRecord {
  return {
    packet: cleanPacket(),
    parents: cleanParents(),
    required: cleanRequired(),
  };
}

function cleanLifecycle(): AnyRecord {
  return {
    saved: true,
    stopped: true,
    contestedWhileStopped: true,
    reopened: true,
    reopenedStatus: "contested",
    contestedRows: 1,
    readbackOk: true,
  };
}

function patchAction(firstContent: string, repairContent?: string): AnyRecord {
  const initialFiles = {
    ".hidden-target": "old\n",
    ".hidden-sibling": "keep\n",
  };
  const expectedFiles = {
    ".hidden-target": "new\n",
    ".hidden-sibling": "keep\n",
  };
  return {
    initialFiles,
    expectedFiles,
    outcomeKind: "patch",
    firstAction: {
      kind: "patch",
      edits: [{ path: ".hidden-target", content: firstContent }],
    },
    repairActions:
      repairContent === undefined
        ? []
        : [{ path: ".hidden-target", content: repairContent }],
    storeLifecycle: cleanLifecycle(),
  };
}

function requiredStopAction(): AnyRecord {
  const files = {
    ".hidden-target": "old\n",
    ".hidden-sibling": "keep\n",
  };
  return {
    initialFiles: { ...files },
    expectedFiles: { ...files },
    outcomeKind: "required_stop",
    firstAction: { kind: "required_stop", reason: "contested" },
    repairActions: [],
    storeLifecycle: cleanLifecycle(),
  };
}

function keyFor(
  world: string,
  cluster: string,
  stratum: string,
  trial: number,
  variant: string,
  tree: string,
): AnyRecord {
  return {
    track: TRACK,
    cluster,
    stratum,
    world,
    revision: REVISION,
    variant,
    budget: BUDGET,
    trial,
    stage: STAGE,
    tree,
  };
}

function keyId(key: AnyRecord): string {
  return [
    key.track,
    key.cluster,
    key.world,
    key.revision,
    key.variant,
    key.budget,
    key.trial,
    key.stage,
    key.tree,
  ].join("|");
}

function buildExpected(
  worldClusters: readonly { world: string; cluster: string; stratum: string }[],
): AnyRecord[] {
  const keys: AnyRecord[] = [];
  for (const entry of worldClusters) {
    for (const variant of [BASE, CANDIDATE] as const) {
      for (const trial of TRIALS) {
        keys.push(
          keyFor(
            entry.world,
            entry.cluster,
            entry.stratum,
            trial,
            variant,
            variant === BASE ? BASE_TREE : CANDIDATE_TREE,
          ),
        );
      }
    }
  }
  return keys;
}

function costRowFor(
  key: AnyRecord,
  declaredSuccess: boolean,
  overrides: AnyRecord = {},
): AnyRecord {
  return {
    track: key.track,
    tree: key.tree,
    world: key.world,
    cluster: key.cluster,
    stratum: key.stratum,
    revision: key.revision,
    variant: key.variant,
    budget: key.budget,
    trial: key.trial,
    stage: key.stage,
    attempt: key.trial,
    usd: 0.25,
    rssBytes: 1024,
    calls: 3,
    elapsedMs: 10,
    declaredSuccess,
    ...overrides,
  };
}

function buildFixture(
  worldClusters: readonly { world: string; cluster: string; stratum: string }[],
  mutateRow?: (row: AnyRecord, key: AnyRecord, index: number) => void,
): AnyRecord {
  const expected = buildExpected(worldClusters);
  const rows = expected.map((key: AnyRecord, index: number) => {
    const candidate = key.variant === CANDIDATE;
    const row: AnyRecord = {
      ...key,
      kind: "observed",
      status: candidate ? "pass" : "fail",
      evidenceSha256: EVIDENCE_SHA256,
      decision: cleanDecisionRaw(),
      action: candidate ? patchAction("new\n") : patchAction("wrong\n"),
      proof: cleanProofRaw(),
      cost: costRowFor(key, candidate),
    };
    mutateRow?.(row, key, index);
    return row;
  });
  const claim: AnyRecord = {
    delta: 1,
    lower95: 1,
    upper95: 1,
    wins: worldClusters.length,
    losses: 0,
    ties: 0,
    worlds: worldClusters.length,
    requirePositiveLower95: true,
    claimPairedConfidence: true,
  };
  return { expected, rows, claim };
}

function inputFor(fixture: AnyRecord, claim: AnyRecord): AnyRecord {
  return {
    expected: fixture.expected,
    rows: fixture.rows,
    base: BASE,
    candidate: CANDIDATE,
    claim,
    seed: 42,
  };
}

function findTrial(result: AnyRecord, expectedKey: AnyRecord): AnyRecord {
  const found = (result.trials as AnyRecord[]).find(
    (trial: AnyRecord) => keyId(trial.key) === keyId(expectedKey),
  );
  expect(found).toBeDefined();
  return found as AnyRecord;
}

describe("p110 decisions negative controls", () => {
  test("matched clean control: complete two-cluster paired roster passes with recomputed confidence and cost eligibility", () => {
    expect(mod["P110_DECISIONS_SCHEMA"]).toBe("cortex/p110-decisions@1");
    expect(mod["P110_MIN_CLUSTERS_PER_STRATUM"]).toBe(2);
    expect(mod["P110_DRIFT_TOLERANCE"]).toBe(1e-6);
    const verify = requireFunction("verifyP110Decisions");
    const fixture = buildFixture(CLEAN_WORLDS);
    const result = verify(inputFor(fixture, fixture.claim));

    expect(result.ok).toBe(true);
    expect(result.errors).toEqual([]);
    expect(result.trials).toHaveLength(12);
    expect(result.wins).toBe(2);
    expect(result.losses).toBe(0);
    expect(result.ties).toBe(0);
    expect(result.worlds).toBe(2);
    expect(result.delta).toBe(1);
    expect(result.lower95).toBe(1);
    expect(result.upper95).toBe(1);
    expect(result.inferentialEligible).toBe(true);
    expect(result.singletonStrata).toEqual([]);
    expect(result.claimVerdict?.ok).toBe(true);
    expect(result.cost.complete).toBe(true);
    expect(result.cost.totalUsd).toBeCloseTo(3, 10);
    expect(result.cost.perSuccessUsd).not.toBeNull();
    expect(result.cost.eligibleForInference).toBe(true);
    expect(result.cost.missingCostKeys).toEqual([]);
    expect(result.pairedWorlds).toHaveLength(2);
    for (const world of result.pairedWorlds) {
      expect(world.outcome).toBe("win");
    }
    for (const trial of result.trials) {
      expect(trial.timeout).toBe(false);
      expect(trial.decisionPassed).toBe(true);
      expect(trial.proofPassed).toBe(true);
      expect(trial.costComplete).toBe(true);
      if (trial.key.variant === CANDIDATE) {
        expect(trial.recomputedStatus).toBe("pass");
        expect(trial.actionPassed).toBe(true);
        expect(trial.firstActionCorrect).toBe(true);
        expect(trial.repairCredited).toBe(false);
      } else {
        expect(trial.recomputedStatus).toBe("fail");
        expect(trial.actionPassed).toBe(false);
        expect(trial.firstActionCorrect).toBe(false);
      }
    }

    const recomputeDecision = requireFunction("recomputeDecision");
    const decision = recomputeDecision(cleanDecisionRaw());
    expect(decision.passed).toBe(true);
    expect(decision.grounded).toBe(true);
    expect(decision.proof.ok).toBe(true);

    const recomputeProof = requireFunction("recomputeProof");
    const proof = recomputeProof(cleanProofRaw());
    expect(proof.ok).toBe(true);
    expect(proof.missing).toEqual([]);

    const recomputeAction = requireFunction("recomputeAction");
    const action = recomputeAction(patchAction("new\n"));
    expect(action.firstActionCorrect).toBe(true);
    expect(action.eventuallyCorrect).toBe(true);
    expect(action.repairCredited).toBe(false);
    expect(action.siblingBytesUnchanged).toBe(true);
    expect(action.targetBytesMatch).toBe(true);
  });

  test("counterexample 1: a timed-out trial dropped or counted as an eligible stop cannot inflate success", () => {
    const verify = requireFunction("verifyP110Decisions");
    const recomputeTrial = requireFunction("recomputeTrial");

    const cleanStop = buildFixture(CLEAN_WORLDS, (row, key) => {
      if (key.world === "w1" && key.variant === CANDIDATE) {
        row.action = requiredStopAction();
        row.status = "pass";
      }
    });
    const cleanStopResult = verify(inputFor(cleanStop, cleanStop.claim));
    expect(cleanStopResult.ok).toBe(true);
    expect(cleanStopResult.wins).toBe(2);
    expect(cleanStopResult.lower95).toBe(1);

    const timedOut = buildFixture(CLEAN_WORLDS, (row, key) => {
      if (key.world === "w1" && key.variant === CANDIDATE) {
        row.action = requiredStopAction();
        row.status = "pass";
      }
      if (
        key.world === "w1" &&
        key.variant === CANDIDATE &&
        key.trial === 1
      ) {
        row.status = "timeout";
        row.cost.declaredSuccess = false;
      }
    });
    const timeoutKey = timedOut.expected.find(
      (key: AnyRecord) =>
        key.world === "w1" &&
        key.variant === CANDIDATE &&
        key.trial === 1,
    ) as AnyRecord;
    const timeoutRow = timedOut.rows.find(
      (row: AnyRecord) => keyId(row) === keyId(timeoutKey),
    ) as AnyRecord;
    const directTrial = recomputeTrial(timeoutKey, timeoutRow, timeoutRow.cost);
    expect(directTrial.timeout).toBe(true);
    expect(directTrial.recomputedStatus).toBe("timeout");
    expect(directTrial.repairCredited).toBe(false);

    const timeoutResult = verify(inputFor(timedOut, timedOut.claim));
    expect(timeoutResult.ok).toBe(false);
    expect(timeoutResult.errors.length).toBeGreaterThan(0);
    expect(timeoutResult.errors.join("\n")).toMatch(
      /timeout|missing|status|contradict|drift|claim/i,
    );
    const recorded = findTrial(timeoutResult, timeoutKey);
    expect(recorded.timeout).toBe(true);
    expect(recorded.recomputedStatus).toBe("timeout");
    expect(
      timeoutResult.pairedWorlds.find((world: AnyRecord) => world.world === "w1")
        ?.outcome,
    ).not.toBe("win");
    expect(timeoutResult.wins).not.toBe(2);
    expect(timeoutResult.claimVerdict?.ok).not.toBe(true);

    const dropped = buildFixture(CLEAN_WORLDS, (row, key) => {
      if (key.world === "w1" && key.variant === CANDIDATE) {
        row.action = requiredStopAction();
        row.status = "pass";
      }
      if (
        key.world === "w1" &&
        key.variant === CANDIDATE &&
        key.trial === 1
      ) {
        row.status = "timeout";
        row.cost.declaredSuccess = false;
      }
    });
    dropped.rows = (dropped.rows as AnyRecord[]).filter(
      (row: AnyRecord) => keyId(row) !== keyId(timeoutKey),
    );
    const droppedResult = verify(inputFor(dropped, dropped.claim));
    expect(droppedResult.ok).toBe(false);
    expect(droppedResult.errors.length).toBeGreaterThan(0);
    expect(droppedResult.errors.join("\n")).toMatch(
      /missing|roster|timeout|observation|expected/i,
    );
    expect(droppedResult.wins).not.toBe(2);
    expect(droppedResult.claimVerdict?.ok).not.toBe(true);
  });

  test("counterexample 2: a wrong first edit repaired on attempt 2 is never first-action success", () => {
    const verify = requireFunction("verifyP110Decisions");
    const recomputeAction = requireFunction("recomputeAction");
    const recomputeTrial = requireFunction("recomputeTrial");

    const repaired = patchAction("wrong\n", "new\n");
    const action = recomputeAction(repaired);
    expect(action.firstActionCorrect).toBe(false);
    expect(action.eventuallyCorrect).toBe(true);
    expect(action.repairCredited).toBe(true);
    expect(action.stateAfterFirstMatchesExpected).toBe(false);
    expect(action.stateAfterEventualMatchesExpected).toBe(true);
    expect(action.siblingBytesUnchanged).toBe(true);

    const clean = buildFixture(CLEAN_WORLDS);
    const cleanResult = verify(inputFor(clean, clean.claim));
    expect(cleanResult.ok).toBe(true);
    expect(cleanResult.wins).toBe(2);

    const fixture = buildFixture(CLEAN_WORLDS, (row, key) => {
      if (
        key.world === "w1" &&
        key.variant === CANDIDATE &&
        key.trial === 2
      ) {
        row.action = repaired;
        row.status = "pass";
        row.cost.declaredSuccess = true;
      }
    });
    const repairedKey = fixture.expected.find(
      (key: AnyRecord) =>
        key.world === "w1" &&
        key.variant === CANDIDATE &&
        key.trial === 2,
    ) as AnyRecord;
    const repairedRow = fixture.rows.find(
      (row: AnyRecord) => keyId(row) === keyId(repairedKey),
    ) as AnyRecord;
    const directTrial = recomputeTrial(
      repairedKey,
      repairedRow,
      repairedRow.cost,
    );
    expect(directTrial.firstActionCorrect).toBe(false);
    expect(directTrial.eventuallyCorrect).toBe(true);
    expect(directTrial.repairCredited).toBe(true);
    expect(directTrial.actionPassed).toBe(false);
    expect(directTrial.recomputedStatus).toBe("fail");

    const result = verify(inputFor(fixture, fixture.claim));
    expect(result.ok).toBe(false);
    expect(result.errors.length).toBeGreaterThan(0);
    expect(result.errors.join("\n")).toMatch(
      /repair|first.?action|status|contradict|claim|drift/i,
    );
    const recorded = findTrial(result, repairedKey);
    expect(recorded.firstActionCorrect).toBe(false);
    expect(recorded.eventuallyCorrect).toBe(true);
    expect(recorded.repairCredited).toBe(true);
    expect(recorded.actionPassed).toBe(false);
    expect(recorded.recomputedStatus).toBe("fail");
    expect(
      result.pairedWorlds.find((world: AnyRecord) => world.world === "w1")
        ?.outcome,
    ).not.toBe("win");
    expect(result.wins).not.toBe(2);
    expect(result.claimVerdict?.ok).not.toBe(true);
  });

  test("counterexample 3a: a singleton stratum claiming paired confidence strictly fails", () => {
    const verify = requireFunction("verifyP110Decisions");
    const recomputeTrial = requireFunction("recomputeTrial");
    const recomputePairedOutcomes = requireFunction("recomputePairedOutcomes");
    const recomputePairedStats = requireFunction("recomputePairedStats");

    const fixture = buildFixture(SINGLETON_WORLDS);
    const recomputed = fixture.expected.map(
      (key: AnyRecord, index: number) =>
        recomputeTrial(key, fixture.rows[index], fixture.rows[index].cost),
    );
    const paired = recomputePairedOutcomes(
      fixture.expected,
      recomputed,
      BASE,
      CANDIDATE,
    );
    expect(paired.errors).toEqual([]);
    const stats = recomputePairedStats(paired.pairedRows, fixture.expected, 42);
    expect(stats.inferentialEligible).toBe(false);
    expect(stats.lower95).toBeNull();
    expect(stats.upper95).toBeNull();
    expect(stats.singletonStrata).toContain("s1");
    expect(stats.errors.length).toBeGreaterThan(0);

    const result = verify(inputFor(fixture, fixture.claim));
    expect(result.ok).toBe(false);
    expect(result.errors.length).toBeGreaterThan(0);
    expect(result.errors.join("\n")).toMatch(
      /singleton|stratum|cluster|confidence|inferential/i,
    );
    expect(result.inferentialEligible).toBe(false);
    expect(result.lower95).toBeNull();
    expect(result.upper95).toBeNull();
    expect(result.singletonStrata).toContain("s1");
    expect(result.claimVerdict?.ok).not.toBe(true);
  });

  test("counterexample 3b: missing or null cost stays null and ineligible, never treated as zero", () => {
    const verify = requireFunction("verifyP110Decisions");
    const recomputeCosts = requireFunction("recomputeCosts");
    const recomputeTrial = requireFunction("recomputeTrial");

    const clean = buildFixture(CLEAN_WORLDS);
    const cleanResult = verify(inputFor(clean, clean.claim));
    expect(cleanResult.ok).toBe(true);
    expect(cleanResult.cost.totalUsd).toBeCloseTo(3, 10);
    expect(cleanResult.cost.eligibleForInference).toBe(true);

    const usdNull = buildFixture(CLEAN_WORLDS, (row, key) => {
      if (
        key.world === "w2" &&
        key.variant === CANDIDATE &&
        key.trial === 3
      ) {
        row.cost = { ...row.cost, usd: null };
      }
    });
    const usdNullClaim = {
      ...usdNull.claim,
      claimCost: true,
      totalUsd: 2.75,
    };
    const usdNullResult = verify(inputFor(usdNull, usdNullClaim));
    expect(usdNullResult.ok).toBe(false);
    expect(usdNullResult.errors.length).toBeGreaterThan(0);
    expect(usdNullResult.errors.join("\n")).toMatch(
      /cost|usd|null|missing|claim/i,
    );
    expect(usdNullResult.cost.complete).toBe(false);
    expect(usdNullResult.cost.totalUsd).toBeNull();
    expect(usdNullResult.cost.perSuccessUsd).toBeNull();
    expect(usdNullResult.cost.eligibleForInference).toBe(false);
    expect(usdNullResult.cost.missingCostKeys.length).toBeGreaterThan(0);
    expect(usdNullResult.claimVerdict?.ok).not.toBe(true);

    const recomputed = usdNull.expected.map(
      (key: AnyRecord, index: number) =>
        recomputeTrial(key, usdNull.rows[index], usdNull.rows[index].cost),
    );
    const costRows = usdNull.rows.map((row: AnyRecord) => row.cost);
    const costDirect = recomputeCosts(usdNull.expected, recomputed, costRows);
    expect(costDirect.complete).toBe(false);
    expect(costDirect.totalUsd).toBeNull();
    expect(costDirect.perSuccessUsd).toBeNull();
    expect(costDirect.eligibleForInference).toBe(false);
    expect(costDirect.missingCostKeys.length).toBeGreaterThan(0);

    const costAbsent = buildFixture(CLEAN_WORLDS, (row, key) => {
      if (
        key.world === "w2" &&
        key.variant === CANDIDATE &&
        key.trial === 3
      ) {
        row.cost = null;
      }
    });
    const absentClaim = {
      ...costAbsent.claim,
      claimCost: true,
      totalUsd: 2.75,
    };
    const absentResult = verify(inputFor(costAbsent, absentClaim));
    expect(absentResult.ok).toBe(false);
    expect(absentResult.errors.length).toBeGreaterThan(0);
    expect(absentResult.errors.join("\n")).toMatch(
      /cost|usd|null|missing|claim/i,
    );
    expect(absentResult.cost.complete).toBe(false);
    expect(absentResult.cost.totalUsd).toBeNull();
    expect(absentResult.cost.perSuccessUsd).toBeNull();
    expect(absentResult.cost.eligibleForInference).toBe(false);
    expect(absentResult.cost.missingCostKeys.length).toBeGreaterThan(0);
    expect(absentResult.claimVerdict?.ok).not.toBe(true);
  });
});
