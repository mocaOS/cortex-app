/**
 * Spec 24 §9 paired statistics controls for p56-stats.
 *
 * Hand-computed checks cover Wilson intervals, exact sign/McNemar tests,
 * Holm-Bonferroni ordering, stratified cluster bootstrap non-inflation and
 * equal-weight macro-suite resampling, plus ANOVA power/ICC planning.
 */

import { describe, expect, test } from "bun:test";

import {
  LADDER_ALL7_SUITES,
  LADDER_CORE5_SUITES,
  P56_STATS_MIN_RESAMPLES,
  P56_STATS_SEED,
  exactSignTestP,
  holmBonferroniAdjust,
  integrityVeto,
  lexicographicIntegrityVetoCheck,
  mcnemarExactP,
  normalQuantile,
  pairedClusterBootstrap,
  pairedMacroSuiteBootstrap,
  planConfirmatorySampleSize,
  twoSidedPairedPower,
  wilsonCi95,
  wilsonRate,
  type ArmObservation,
  type PairedClusterRow,
  type PairedSuiteQueryRow,
  type PilotObservation,
  type SuiteQueryObservation,
} from "../src/p56-stats.ts";

interface ClusterRowInput {
  taskId: string;
  family: string;
  cluster: string;
  before: number;
  after: number;
  client?: string;
  variant?: string;
  repetition?: number | string;
}

function clusterArms(rows: readonly ClusterRowInput[]): {
  before: ArmObservation[];
  after: ArmObservation[];
} {
  const before: ArmObservation[] = [];
  const after: ArmObservation[] = [];
  for (const row of rows) {
    const common = {
      taskId: row.taskId,
      family: row.family,
      cluster: row.cluster,
      client: row.client,
      variant: row.variant,
      repetition: row.repetition,
    };
    before.push({ ...common, score: row.before });
    after.push({ ...common, score: row.after });
  }
  return { before, after };
}

function toPairedClusterRows(rows: readonly ClusterRowInput[]): PairedClusterRow[] {
  return rows.map((row) => ({
    taskId: row.taskId,
    family: row.family,
    cluster: row.cluster,
    before: row.before,
    after: row.after,
    client: row.client,
    variant: row.variant,
    repetition: row.repetition,
  }));
}

// Four independent clusters, two per family.
// workshop clusters: delta 0 and +1; equipment clusters: delta 0 and 0.
// Stratified resamples draw 2 workshop deltas from {0,1} and 2 equipment
// deltas from {0,0}; the mean is 0 (1/4), 0.25 (1/2) or 0.5 (1/4), so the
// exact 2.5%/97.5% bootstrap percentiles are [0, 0.5].
const clusterBaseRows: ClusterRowInput[] = [
  { taskId: "t1", family: "workshop", cluster: "repo-a", before: 0, after: 0 },
  { taskId: "t2", family: "workshop", cluster: "repo-b", before: 0, after: 1 },
  { taskId: "t3", family: "equipment", cluster: "repo-c", before: 0, after: 0 },
  { taskId: "t4", family: "equipment", cluster: "repo-d", before: 0, after: 0 },
];

describe("pairedClusterBootstrap", () => {
  test("hand-computed stratified cluster bootstrap and independent-unit sign test", () => {
    const arms = clusterArms(clusterBaseRows);
    const result = pairedClusterBootstrap(arms.before, arms.after);
    expect(result.n).toBe(4);
    expect(result.nClusters).toBe(4);
    expect(result.nTasks).toBe(4);
    expect(result.nFamilies).toBe(2);
    expect(result.nObservations).toBe(8);
    expect(result.beforeMean).toBe(0);
    expect(result.afterMean).toBe(0.25);
    expect(result.meanDelta).toBe(0.25);
    expect(result.wins).toBe(1);
    expect(result.losses).toBe(0);
    expect(result.ties).toBe(3);
    expect(result.unitWins).toBe(1);
    expect(result.unitLosses).toBe(0);
    expect(result.unitTies).toBe(3);
    // Exact two-sided sign test with 1 win, 0 losses: 2 * C(1,0) / 2^1 = 1.
    expect(result.signTestP).toBe(1);
    expect(result.taskSignTestP).toBe(1);
    expect(result.ci95Delta).toEqual([0, 0.5]);
    expect(result.stratifiedByFamily).toBe(true);
    expect(result.verdict).toBe("inconclusive");
    expect(result.improvementClaim).toBe(false);
    expect(result.lowSampleWarning).toBe(true);
    expect(result.lowClusterWarning).toBe(true);
    expect(result.lowTaskSampleWarning).toBe(true);
    expect(result.seed).toBe(P56_STATS_SEED);
    expect(result.seed).toBe(42);
    expect(result.resamples).toBe(P56_STATS_MIN_RESAMPLES);
    expect(result.resamples).toBe(2000);
    expect(result.alpha).toBe(0.05);
    expect(result.integrity.vetoed).toBe(false);
    expect(result.integrityRegressions).toBe(0);
    expect(result.integrityRegression).toBe(false);

    expect(result.perFamily["workshop"]).toEqual({
      family: "workshop",
      nClusters: 2,
      nTasks: 2,
      beforeMean: 0,
      afterMean: 0.5,
      meanDelta: 0.5,
      wins: 1,
      losses: 0,
      ties: 1,
      unitWins: 1,
      unitLosses: 0,
      unitTies: 1,
      lowSampleWarning: true,
    });
    expect(result.perFamily["equipment"]).toEqual({
      family: "equipment",
      nClusters: 2,
      nTasks: 2,
      beforeMean: 0,
      afterMean: 0,
      meanDelta: 0,
      wins: 0,
      losses: 0,
      ties: 2,
      unitWins: 0,
      unitLosses: 0,
      unitTies: 2,
      lowSampleWarning: true,
    });
  });

  test("deterministic at seed 42, order-invariant and identical in row form", () => {
    const arms = clusterArms(clusterBaseRows);
    const first = pairedClusterBootstrap(arms.before, arms.after);
    const second = pairedClusterBootstrap(arms.before, arms.after);
    expect(second).toEqual(first);

    const reversed = clusterArms([...clusterBaseRows].reverse());
    const reversedResult = pairedClusterBootstrap(reversed.before, reversed.after);
    expect(reversedResult).toEqual(first);

    const rowResult = pairedClusterBootstrap(toPairedClusterRows(clusterBaseRows));
    expect(rowResult).toEqual(first);
  });

  test("stochastic repetitions and clients are averaged inside the independent unit and never inflate n", () => {
    const repeated: ClusterRowInput[] = [];
    for (const row of clusterBaseRows) {
      for (let rep = 1; rep <= 3; rep += 1) {
        // t2 has three stochastic client outcomes averaging to 1.0.
        const afterScore =
          row.taskId === "t2" ? 0.5 + (rep - 1) * 0.5 : row.after;
        repeated.push({
          ...row,
          client: `client-${rep}`,
          repetition: rep,
          after: afterScore,
        });
      }
    }
    const arms = clusterArms(repeated);
    const baseArms = clusterArms(clusterBaseRows);
    const result = pairedClusterBootstrap(arms.before, arms.after);
    const base = pairedClusterBootstrap(baseArms.before, baseArms.after);

    expect(result.n).toBe(4);
    expect(result.nClusters).toBe(4);
    expect(result.nTasks).toBe(4);
    expect(result.nObservations).toBe(24);
    expect(result.meanDelta).toBe(0.25);
    expect(result.ci95Delta).toEqual([0, 0.5]);
    expect(result.wins).toBe(base.wins);
    expect(result.losses).toBe(base.losses);
    expect(result.ties).toBe(base.ties);
    expect(result.unitWins).toBe(base.unitWins);
    expect(result.perFamily).toEqual(base.perFamily);
    expect(result.ci95Delta).toEqual(base.ci95Delta);
    expect(base.nObservations).toBe(8);
  });

  test("rejects missing, mismatched and duplicated task IDs loudly", () => {
    const before = clusterArms([
      { taskId: "task-a", family: "f1", cluster: "c1", before: 0, after: 0 },
      { taskId: "task-b", family: "f1", cluster: "c2", before: 0, after: 0 },
    ]).before;
    const after = clusterArms([
      { taskId: "task-a", family: "f1", cluster: "c1", before: 0, after: 1 },
      { taskId: "task-c", family: "f1", cluster: "c3", before: 0, after: 1 },
    ]).after;
    expect(() => pairedClusterBootstrap(before, after)).toThrow(
      /mismatched task ids between before and after: task-b \(before\), task-c \(after\)/,
    );

    const duplicated = [
      { taskId: "task-1", family: "f1", cluster: "c1", score: 0 },
      { taskId: "task-1", family: "f1", cluster: "c1", score: 1 },
    ];
    const validAfter = [
      { taskId: "task-1", family: "f1", cluster: "c1", score: 1 },
    ];
    expect(() => pairedClusterBootstrap(duplicated, validAfter)).toThrow(
      /duplicate/,
    );
    // Same client label twice is still a duplicate occurrence.
    expect(() =>
      pairedClusterBootstrap(
        [
          { taskId: "t1", family: "f1", cluster: "c1", client: "a", score: 0 },
          { taskId: "t1", family: "f1", cluster: "c1", client: "a", score: 0 },
        ],
        [{ taskId: "t1", family: "f1", cluster: "c1", client: "a", score: 1 }],
      ),
    ).toThrow(/duplicate/);

    expect(() =>
      pairedClusterBootstrap(
        [{ family: "f1", cluster: "c1", score: 1 } as unknown as ArmObservation],
        validAfter,
      ),
    ).toThrow(/non-empty taskId/);
    expect(() =>
      pairedClusterBootstrap(
        [{ taskId: "t1", family: "f1", cluster: "c1", score: Number.NaN }],
        validAfter,
      ),
    ).toThrow(/finite number/);
    expect(() =>
      pairedClusterBootstrap(
        [{ taskId: "t1", family: "f1", cluster: "c1", repository: "c2", score: 1 }],
        validAfter,
      ),
    ).toThrow(/conflicting/);
    expect(() =>
      pairedClusterBootstrap(
        [{ taskId: "task-1", family: "f2", cluster: "c1", score: 0 }],
        validAfter,
      ),
    ).toThrow(/changed family/);
    expect(() =>
      pairedClusterBootstrap(
        [{ taskId: "task-1", family: "f1", cluster: "c9", score: 0 }],
        validAfter,
      ),
    ).toThrow(/changed cluster/);

    const validBefore = [
      { taskId: "task-1", family: "f1", cluster: "c1", score: 0 },
    ];
    expect(() =>
      pairedClusterBootstrap(validBefore, validAfter, { resamples: 1999 }),
    ).toThrow(/at least 2000/);
    expect(() =>
      pairedClusterBootstrap(validBefore, validAfter, { resamples: 2000.5 }),
    ).toThrow(/integer/);
    expect(() =>
      pairedClusterBootstrap(validBefore, validAfter, { seed: 1.5 }),
    ).toThrow(/seed must be an integer/);
    expect(() =>
      pairedClusterBootstrap(validBefore, validAfter, { alpha: 1 }),
    ).toThrow(/alpha/);
    expect(() =>
      pairedClusterBootstrap(validBefore, validAfter, {
        tieEps: -1,
      }),
    ).toThrow(/tieEps/);
    expect(() =>
      pairedClusterBootstrap(validBefore, validAfter, {
        integrityRegressions: -1,
      }),
    ).toThrow(/integrityRegressions/);
  });

  test("lexicographic integrity veto blocks an otherwise positive improvement claim", () => {
    const rows: ClusterRowInput[] = [
      { taskId: "i1", family: "workshop", cluster: "r1", before: 0, after: 1 },
      { taskId: "i2", family: "workshop", cluster: "r2", before: 0, after: 1 },
      { taskId: "i3", family: "equipment", cluster: "r3", before: 0, after: 1 },
      { taskId: "i4", family: "equipment", cluster: "r4", before: 0, after: 1 },
    ];
    const arms = clusterArms(rows);
    const clean = pairedClusterBootstrap(arms.before, arms.after);
    expect(clean.meanDelta).toBe(1);
    expect(clean.ci95Delta).toEqual([1, 1]);
    expect(clean.verdict).toBe("improved");
    expect(clean.improvementClaim).toBe(true);

    const legacy = pairedClusterBootstrap(arms.before, arms.after, {
      integrityRegressions: 1,
    });
    expect(legacy.verdict).toBe("improved");
    expect(legacy.integrityRegression).toBe(true);
    expect(legacy.integrityRegressions).toBe(1);
    expect(legacy.improvementClaim).toBe(false);

    const vetoed = pairedClusterBootstrap(arms.before, arms.after, {
      integrity: { scopeLeaks: 1 },
    });
    expect(vetoed.verdict).toBe("improved");
    expect(vetoed.integrity.vetoed).toBe(true);
    expect(vetoed.improvementClaim).toBe(false);
  });
});

describe("Wilson intervals, exact sign/McNemar tests and integrity check", () => {
  test("hand-computed Wilson 95% intervals and low-sample flags", () => {
    expect(wilsonCi95(5, 10)).toEqual([0.236593, 0.763407]);
    expect(wilsonCi95(0, 10)).toEqual([0, 0.277533]);
    expect(wilsonCi95(10, 10)).toEqual([0.722467, 1]);
    expect(wilsonCi95(1, 3)).toEqual([0.061492, 0.79234]);

    expect(wilsonRate(29, 33)).toEqual({
      n: 33,
      correct: 29,
      rate: 0.878788,
      ci95: [0.726745, 0.951838],
      lowSampleWarning: false,
    });
    expect(wilsonRate(2, 3)).toEqual({
      n: 3,
      correct: 2,
      rate: 0.666667,
      ci95: [0.20766, 0.938508],
      lowSampleWarning: true,
    });
    expect(wilsonRate(1, 29).lowSampleWarning).toBe(true);
    expect(wilsonRate(1, 30).lowSampleWarning).toBe(false);

    expect(() => wilsonCi95(2, 0)).toThrow(/total >= 1/);
    expect(() => wilsonCi95(4, 3)).toThrow(/0 <= passed <= total/);
  });

  test("hand-computed exact two-sided sign and McNemar p-values", () => {
    expect(exactSignTestP(3, 0)).toBe(0.25);
    expect(exactSignTestP(6, 0)).toBe(0.03125);
    expect(exactSignTestP(0, 0)).toBe(1);
    expect(exactSignTestP(5, 5)).toBe(1);
    // Exact McNemar discordant b=10, c=2:
    // 2 * (C(12,0)+C(12,1)+C(12,2)) / 2^12 = 158/4096.
    expect(exactSignTestP(10, 2)).toBe(0.03857421875);
    expect(mcnemarExactP(10, 2)).toBe(0.03857421875);
    expect(mcnemarExactP(3, 0)).toBe(0.25);
    // Large-n path stays accurate instead of underflowing to zero.
    const tiny = exactSignTestP(20, 0);
    expect(tiny).toBeGreaterThan(0);
    expect(Math.abs(tiny - 2 / 2 ** 20) / (2 / 2 ** 20)).toBeLessThan(1e-10);

    expect(() => exactSignTestP(-1, 0)).toThrow(/wins/);
    expect(() => mcnemarExactP(0, 1.5)).toThrow(/losses/);
  });

  test("lexicographic integrity veto reports every failed check", () => {
    const clean = integrityVeto({ scopeLeaks: 0, graphComplete: true });
    expect(clean.vetoed).toBe(false);
    expect(clean.pass).toBe(true);
    expect(clean.totalViolations).toBe(0);
    expect(clean.failedChecks).toEqual([]);
    expect(clean.reason).toBeNull();

    const dirty = lexicographicIntegrityVetoCheck({
      scopeLeaks: 1,
      staleActions: 2,
      counts: { droppedQuotes: 1, providerErrors: 0 },
    });
    expect(dirty.vetoed).toBe(true);
    expect(dirty.pass).toBe(false);
    expect(dirty.totalViolations).toBe(4);
    expect(dirty.failedChecks).toEqual([
      "droppedQuotes",
      "scopeLeaks",
      "staleActions",
    ]);
    expect(dirty.violations).toEqual({
      droppedQuotes: 1,
      providerErrors: 0,
      scopeLeaks: 1,
      staleActions: 2,
    });
    expect(dirty.reason).toContain("scopeLeaks");

    const incomplete = integrityVeto({ graphComplete: false });
    expect(incomplete.vetoed).toBe(true);
    expect(incomplete.totalViolations).toBe(0);
    expect(incomplete.failedChecks).toEqual(["graphComplete"]);

    expect(() => integrityVeto({ scopeLeaks: -1 })).toThrow(/non-negative integer/);
    expect(() => integrityVeto({ counts: { broken: 1.5 } })).toThrow(
      /non-negative integer/,
    );
    expect(() =>
      integrityVeto({ graphComplete: "yes" as unknown as boolean }),
    ).toThrow(/boolean/);
  });
});

describe("holmBonferroniAdjust", () => {
  test("hand-computed step-down ordering leaves the single primary endpoint unadjusted", () => {
    const result = holmBonferroniAdjust([
      { id: "primary", p: 0.049, primary: true },
      { id: "s1", p: 0.01 },
      { id: "s2", p: 0.04, role: "exploratory" },
      { id: "s3", p: 0.03 },
      { id: "s4", p: 0.005 },
    ]);
    expect(result.familySize).toBe(4);
    expect(result.primaryId).toBe("primary");
    const byId = new Map(result.entries.map((entry) => [entry.id, entry]));
    expect(byId.get("primary")).toEqual({
      id: "primary",
      p: 0.049,
      adjustedP: 0.049,
      isPrimary: true,
      role: "primary",
      rank: null,
      rejectedAtAlpha: true,
    });
    // Sorted secondaries: .005 (rank1), .01 (rank2), .03 (rank3), .04 (rank4).
    // Steps: .005*4=.02; .01*3=.03; .03*2=.06; .04*1=.04 -> monotone .06.
    expect(byId.get("s4")?.adjustedP).toBe(0.02);
    expect(byId.get("s4")?.rank).toBe(1);
    expect(byId.get("s1")?.adjustedP).toBe(0.03);
    expect(byId.get("s1")?.rank).toBe(2);
    expect(byId.get("s3")?.adjustedP).toBe(0.06);
    expect(byId.get("s3")?.rank).toBe(3);
    expect(byId.get("s2")?.adjustedP).toBe(0.06);
    expect(byId.get("s2")?.rank).toBe(4);
    expect(byId.get("s2")?.role).toBe("exploratory");
    expect(byId.get("s2")?.rejectedAtAlpha).toBe(false);
    expect(byId.get("s3")?.rejectedAtAlpha).toBe(false);
    expect(result.rejectedIds).toEqual(["primary", "s1", "s4"]);
  });

  test("supports id-to-p mappings with primaryId and rejects malformed families", () => {
    const result = holmBonferroniAdjust(
      { primary: 0.06, alphaSlice: 0.02, betaSlice: 0.04 },
      { primaryId: "primary" },
    );
    expect(result.familySize).toBe(2);
    const byId = new Map(result.entries.map((entry) => [entry.id, entry]));
    expect(byId.get("primary")?.adjustedP).toBe(0.06);
    expect(byId.get("primary")?.rejectedAtAlpha).toBe(false);
    // Two secondaries sorted: .02*2=.04, .04*1=.04.
    expect(byId.get("alphaSlice")?.adjustedP).toBe(0.04);
    expect(byId.get("betaSlice")?.adjustedP).toBe(0.04);
    expect(result.rejectedIds).toEqual(["alphaSlice", "betaSlice"]);

    expect(() =>
      holmBonferroniAdjust([
        { id: "p1", p: 0.01, primary: true },
        { id: "p2", p: 0.02, primary: true },
      ]),
    ).toThrow(/at most one primary/);
    expect(() =>
      holmBonferroniAdjust([{ id: "a", p: 0.01 }], { primaryId: "missing" }),
    ).toThrow(/was not found/);
    expect(() =>
      holmBonferroniAdjust([
        { id: "a", p: 0.01 },
        { id: "a", p: 0.02 },
      ]),
    ).toThrow(/duplicate hypothesis id/);
    expect(() => holmBonferroniAdjust([{ id: "a", p: 1.2 }])).toThrow(/\[0, 1\]/);
    expect(() => holmBonferroniAdjust([{ id: "a", p: 0.1 }], { alpha: 0 })).toThrow(
      /alpha/,
    );
  });
});

function suiteRows(
  suite: string,
  deltas: readonly number[],
): PairedSuiteQueryRow[] {
  return deltas.map((delta, index) => ({
    suite,
    queryId: `${suite}-q${index + 1}`,
    before: 0,
    after: delta,
  }));
}

function macroHandRows(): PairedSuiteQueryRow[] {
  const rows: PairedSuiteQueryRow[] = [];
  LADDER_CORE5_SUITES.forEach((suite, index) => {
    // Core5 deltas: +1, +1, +1, 0, 0 -> macro delta 3/5 = 0.6.
    rows.push(...suiteRows(suite, [index < 3 ? 1 : 0]));
  });
  for (const suite of LADDER_ALL7_SUITES) {
    if (!LADDER_CORE5_SUITES.includes(suite)) {
      // All-7 adds +1, +1 -> macro delta 5/7.
      rows.push(...suiteRows(suite, [1]));
    }
  }
  return rows;
}

function macroArms(rows: readonly PairedSuiteQueryRow[]): {
  before: SuiteQueryObservation[];
  after: SuiteQueryObservation[];
} {
  return {
    before: rows.map((row) => ({
      suite: row.suite,
      queryId: row.queryId,
      score: row.before,
    })),
    after: rows.map((row) => ({
      suite: row.suite,
      queryId: row.queryId,
      score: row.after,
    })),
  };
}

describe("pairedMacroSuiteBootstrap", () => {
  test("hand-computed equal-weight 5-core and all-7 ladder deltas", () => {
    const rows = macroHandRows();
    expect(rows.length).toBe(7);
    const result = pairedMacroSuiteBootstrap(rows);
    expect(result.nQueries).toBe(7);
    expect(result.equalWeight).toBe(true);
    expect(result.seed).toBe(42);
    expect(result.resamples).toBe(2000);
    expect(result.integrity.vetoed).toBe(false);
    expect(result.improvementClaim).toBe(true);

    expect(result.core5.suites).toEqual([...LADDER_CORE5_SUITES]);
    expect(result.core5.suiteWeights).toEqual({
      musique_2wiki: 0.2,
      beir_scifact: 0.2,
      longmemeval: 0.2,
      crosslingual_semantic: 0.2,
      graphrag_governance: 0.2,
    });
    expect(result.core5.nQueries).toBe(5);
    expect(result.core5.beforeComposite).toBe(0);
    expect(result.core5.afterComposite).toBe(0.6);
    expect(result.core5.meanDelta).toBe(0.6);
    expect(result.core5.ci95Delta).toEqual([0.6, 0.6]);
    expect(result.core5.wins).toBe(3);
    expect(result.core5.losses).toBe(0);
    expect(result.core5.ties).toBe(2);
    // Exact two-sided sign test: 2 * C(3,0) / 2^3 = 0.25.
    expect(result.core5.signTestP).toBe(0.25);
    expect(result.core5.verdict).toBe("improved");
    expect(result.core5.improvementClaim).toBe(true);
    expect(result.core5.lowSampleWarning).toBe(true);
    expect(result.core5.lowSampleSuites).toEqual(
      [...LADDER_CORE5_SUITES].sort(),
    );

    expect(result.all7.suites).toEqual([...LADDER_ALL7_SUITES]);
    expect(result.all7.nQueries).toBe(7);
    expect(result.all7.beforeComposite).toBe(0);
    expect(result.all7.afterComposite).toBe(0.714286);
    expect(result.all7.meanDelta).toBe(0.714286);
    expect(result.all7.ci95Delta).toEqual([0.714286, 0.714286]);
    expect(result.all7.wins).toBe(5);
    expect(result.all7.losses).toBe(0);
    expect(result.all7.ties).toBe(2);
    // Exact two-sided sign test: 2 * C(5,0) / 2^5 = 0.0625.
    expect(result.all7.signTestP).toBe(0.0625);
    expect(result.all7.verdict).toBe("improved");
    expect(result.all7.improvementClaim).toBe(true);
    for (const suite of LADDER_ALL7_SUITES) {
      expect(result.all7.suiteWeights[suite]).toBeCloseTo(1 / 7, 12);
    }
    expect(Object.keys(result.perSuite)).toEqual([...LADDER_ALL7_SUITES].sort());
    expect(result.perSuite["musique_2wiki"]).toEqual({
      suite: "musique_2wiki",
      n: 1,
      beforeMean: 0,
      afterMean: 1,
      meanDelta: 1,
      ci95Delta: [1, 1],
      wins: 1,
      losses: 0,
      ties: 0,
      signTestP: 1,
      lowSampleWarning: true,
      inCore5: true,
      inAll7: true,
    });
  });

  test("is deterministic, order-invariant and identical across row/arm forms", () => {
    const rows = macroHandRows();
    const first = pairedMacroSuiteBootstrap(rows);
    const second = pairedMacroSuiteBootstrap(rows);
    expect(second).toEqual(first);
    const reversed = pairedMacroSuiteBootstrap([...rows].reverse());
    expect(reversed).toEqual(first);
    const arms = macroArms(rows);
    expect(pairedMacroSuiteBootstrap(arms.before, arms.after)).toEqual(first);
  });

  test("reweights suites equally in every resample instead of query weighting", () => {
    const rows: PairedSuiteQueryRow[] = [];
    // One suite has four queries (two wins, two ties); every other suite has
    // one query. Equal weighting gives core5 = 0.5/5 = 0.1 (not 2/8 = 0.25).
    rows.push(...suiteRows("musique_2wiki", [1, 1, 0, 0]));
    for (const suite of LADDER_ALL7_SUITES) {
      if (suite !== "musique_2wiki") rows.push(...suiteRows(suite, [0]));
    }
    const result = pairedMacroSuiteBootstrap(rows);
    expect(result.core5.nQueries).toBe(8);
    expect(result.all7.nQueries).toBe(10);
    expect(result.core5.meanDelta).toBe(0.1);
    expect(result.all7.meanDelta).toBe(0.071429);
    // Query-weighted deltas would be 0.25 (core5) and 0.2 (all7).
    expect(result.core5.meanDelta).not.toBe(0.25);
    expect(result.all7.meanDelta).not.toBe(0.2);

    expect(result.core5.wins).toBe(2);
    expect(result.core5.losses).toBe(0);
    expect(result.core5.ties).toBe(6);
    // 2 * C(2,0) / 2^2 = 0.5.
    expect(result.core5.signTestP).toBe(0.5);
    expect(result.all7.wins).toBe(2);
    expect(result.all7.ties).toBe(8);
    expect(result.all7.signTestP).toBe(0.5);

    // Only one suite varies; equal macro weights scale its resample draws by
    // 1/5 vs 1/7, so the all-7 interval width is 5/7 of the core-5 width.
    const coreWidth = result.core5.ci95Delta[1] - result.core5.ci95Delta[0];
    const allWidth = result.all7.ci95Delta[1] - result.all7.ci95Delta[0];
    expect(coreWidth).toBeGreaterThan(0);
    expect(allWidth).toBeGreaterThan(0);
    expect(result.core5.ci95Delta[0]).toBeGreaterThanOrEqual(0);
    expect(result.core5.ci95Delta[1]).toBeLessThanOrEqual(0.2);
    expect(result.all7.ci95Delta[1]).toBeLessThanOrEqual(0.142858);
    expect(allWidth).toBeCloseTo((coreWidth * 5) / 7, 4);
    for (const suite of LADDER_CORE5_SUITES) {
      expect(result.core5.suiteWeights[suite]).toBe(0.2);
    }
    for (const suite of LADDER_ALL7_SUITES) {
      expect(result.all7.suiteWeights[suite]).toBeCloseTo(1 / 7, 12);
    }
  });

  test("rejects missing, duplicated, mismatched and unexpected query/suite IDs", () => {
    expect(() =>
      pairedMacroSuiteBootstrap([
        { suite: "musique_2wiki", queryId: "q1", before: 0, after: 1 },
        { suite: "musique_2wiki", queryId: "q1", before: 0, after: 1 },
      ]),
    ).toThrow(/duplicate query/);

    const before: SuiteQueryObservation[] = [
      { suite: "musique_2wiki", queryId: "q1", score: 0 },
    ];
    const after: SuiteQueryObservation[] = [
      { suite: "musique_2wiki", queryId: "q2", score: 1 },
    ];
    expect(() => pairedMacroSuiteBootstrap(before, after)).toThrow(
      /mismatched query ids between before and after: musique_2wiki\/q1 \(before\), musique_2wiki\/q2 \(after\)/,
    );

    expect(() =>
      pairedMacroSuiteBootstrap([
        { suite: "musique_2wiki", before: 0, after: 1 } as PairedSuiteQueryRow,
      ]),
    ).toThrow(/non-empty queryId/);
    expect(() =>
      pairedMacroSuiteBootstrap([
        { suite: "", queryId: "q1", before: 0, after: 1 },
      ]),
    ).toThrow(/suite must be a non-empty string/);

    const missingOne = macroHandRows().filter(
      (row) => row.suite !== "longmemeval",
    );
    expect(() => pairedMacroSuiteBootstrap(missingOne)).toThrow(
      /missing ladder suites: longmemeval/,
    );

    const extra = [
      ...macroHandRows(),
      { suite: "extra_suite", queryId: "q1", before: 0, after: 1 },
    ];
    expect(() => pairedMacroSuiteBootstrap(extra)).toThrow(
      /unexpected ladder suites: extra_suite/,
    );

    expect(() =>
      pairedMacroSuiteBootstrap(macroHandRows(), {
        core5Suites: ["musique_2wiki", "not_in_all7"],
      }),
    ).toThrow(/not present in all7Suites/);
    expect(() =>
      pairedMacroSuiteBootstrap(macroHandRows(), {
        all7Suites: ["musique_2wiki", "musique_2wiki"],
      }),
    ).toThrow(/duplicate suite/);
    expect(() =>
      pairedMacroSuiteBootstrap(macroHandRows(), { resamples: 1999 }),
    ).toThrow(/at least 2000/);
    expect(() =>
      pairedMacroSuiteBootstrap(macroHandRows(), { seed: 1.5 }),
    ).toThrow(/seed must be an integer/);
  });

  test("integrity veto blocks ladder improvement claims even with positive deltas", () => {
    const clean = pairedMacroSuiteBootstrap(macroHandRows());
    expect(clean.all7.improvementClaim).toBe(true);
    const vetoed = pairedMacroSuiteBootstrap(macroHandRows(), {
      integrity: { invalidCitations: 1 },
    });
    expect(vetoed.all7.meanDelta).toBe(0.714286);
    expect(vetoed.all7.ci95Delta).toEqual([0.714286, 0.714286]);
    expect(vetoed.all7.verdict).toBe("improved");
    expect(vetoed.all7.improvementClaim).toBe(false);
    expect(vetoed.core5.improvementClaim).toBe(false);
    expect(vetoed.improvementClaim).toBe(false);
    expect(vetoed.integrity.vetoed).toBe(true);
    expect(vetoed.integrity.failedChecks).toEqual(["invalidCitations"]);
  });
});

function pilotRowsForClusters(
  clusters: Record<string, readonly number[]>,
  className = "family-a",
): PilotObservation[] {
  const rows: PilotObservation[] = [];
  let index = 0;
  for (const [cluster, values] of Object.entries(clusters)) {
    for (const delta of values) {
      index += 1;
      rows.push({
        taskId: `task-${index}`,
        class: className,
        cluster,
        delta,
      });
    }
  }
  return rows;
}

// 3 clusters x 4 tasks:
// means .1, .5, .9; grand mean .5
// SSB = 4*(.16+0+.16)=1.28, df=2 -> MSB=.64
// SSW = .04+.04+.04=.12, df=9 -> MSW=.0133333333
// mbar=4; between=(.64-.0133333333)/4=.1566666667
// total=.17; ICC=.1566666667/.17=.9215686275
// design effect=1+3*.9215686275=3.7647058824
// cluster-adjusted variance=.1566666667+.0133333333/4=.16
// required clusters=ceil(7.848879734349086*.16/.01)=ceil(125.582)=126
const handPilotRows = pilotRowsForClusters({
  c1: [0, 0, 0.2, 0.2],
  c2: [0.4, 0.4, 0.6, 0.6],
  c3: [0.8, 0.8, 1, 1],
});

describe("planConfirmatorySampleSize", () => {
  test("hand-computed cluster-adjusted variance, ICC, design effect and required cluster n", () => {
    const plan = planConfirmatorySampleSize(handPilotRows);
    expect(plan.targetDelta).toBe(0.1);
    expect(plan.alpha).toBe(0.05);
    expect(plan.power).toBe(0.8);
    expect(plan.minClassN).toBe(30);
    expect(plan.clusters).toBe(3);
    expect(plan.observedClusters).toBe(3);
    expect(plan.observations).toBe(12);
    expect(plan.averageClusterSize).toBe(4);
    expect(plan.meanDelta).toBe(0.5);
    expect(plan.betweenVariance).toBe(0.156667);
    expect(plan.withinVariance).toBe(0.013333);
    expect(plan.totalVariance).toBe(0.17);
    expect(plan.clusterAdjustedVariance).toBe(0.16);
    expect(plan.icc).toBe(0.921569);
    expect(plan.designEffect).toBe(3.764706);
    expect(plan.requiredClusters).toBe(126);
    expect(plan.n).toBe(126);
    expect(plan.requiredObservations).toBe(504);
    expect(plan.requiredObservationsIgnoringClustering).toBe(134);
    expect(plan.achievedPower).toBeGreaterThanOrEqual(0.8);
    expect(plan.achievedPower).toBeLessThan(0.81);
    expect(plan.flaggedClasses).toEqual(["family-a"]);
    expect(plan.lowSampleWarning).toBe(true);

    const classPlan = plan.perClass["family-a"];
    expect(classPlan).toBeDefined();
    expect(classPlan?.n).toBe(3);
    expect(classPlan?.observedClusters).toBe(3);
    expect(classPlan?.lowSampleWarning).toBe(true);
    expect(classPlan?.requiredClusters).toBe(126);
    expect(classPlan?.clusterAdjustedVariance).toBe(0.16);
    expect(classPlan?.icc).toBe(0.921569);
    // designEffect = 1 + (mbar - 1) * ICC (within 6-decimal rounding).
    expect(plan.designEffect).toBeCloseTo(
      1 + (plan.averageClusterSize - 1) * plan.icc,
      5,
    );
  });

  test("power formula, normal quantiles and variance monotonicity sanity checks", () => {
    expect(normalQuantile(0.975)).toBeCloseTo(1.959963984540054, 8);
    expect(normalQuantile(0.8)).toBeCloseTo(0.8416212335729143, 8);
    expect(twoSidedPairedPower(126, 0.1, 0.16, 0.05)).toBeGreaterThanOrEqual(0.8);
    expect(twoSidedPairedPower(125, 0.1, 0.16, 0.05)).toBeLessThan(0.8);
    // Zero variance is perfect power for a non-zero effect.
    expect(twoSidedPairedPower(1, 0.1, 0, 0.05)).toBe(1);

    const doubledRows = handPilotRows.map((row) => ({
      ...row,
      delta: (row.delta ?? 0) * 2,
    }));
    const doubled = planConfirmatorySampleSize(doubledRows);
    // Doubling deltas quadruples variance: required n ~= 4 * 125.582 = 503.
    expect(doubled.clusterAdjustedVariance).toBe(0.64);
    expect(doubled.requiredClusters).toBe(503);
    expect(doubled.requiredClusters).toBeGreaterThan(126);
    const relaxed = planConfirmatorySampleSize(handPilotRows, {
      targetDelta: 0.2,
    });
    // Doubling the target delta quarters the required cluster count.
    expect(relaxed.requiredClusters).toBe(32);
    expect(relaxed.requiredClusters).toBeLessThan(126);
  });

  test("flags classes with fewer than 30 independent clusters", () => {
    const rows: PilotObservation[] = [];
    for (let i = 0; i < 30; i += 1) {
      rows.push({
        taskId: `large-${i}`,
        class: "large",
        cluster: `large-c${i}`,
        delta: (i % 5) * 0.05,
      });
    }
    for (let i = 0; i < 12; i += 1) {
      rows.push({
        taskId: `small-${i}`,
        class: "small",
        cluster: `small-c${i}`,
        delta: (i % 3) * 0.1,
      });
    }
    const plan = planConfirmatorySampleSize(rows);
    expect(plan.clusters).toBe(42);
    expect(plan.observations).toBe(42);
    expect(plan.perClass["large"]?.n).toBe(30);
    expect(plan.perClass["large"]?.observedClusters).toBe(30);
    expect(plan.perClass["large"]?.lowSampleWarning).toBe(false);
    expect(plan.perClass["small"]?.n).toBe(12);
    expect(plan.perClass["small"]?.lowSampleWarning).toBe(true);
    expect(plan.flaggedClasses).toEqual(["small"]);
    expect(plan.lowSampleWarning).toBe(true);
    expect(plan.requiredClusters).toBeGreaterThanOrEqual(1);

    const relaxed = planConfirmatorySampleSize(rows, { minClassN: 10 });
    expect(relaxed.flaggedClasses).toEqual([]);
    expect(relaxed.lowSampleWarning).toBe(false);
  });

  test("averages pilot repetitions/clients and accepts before/after deltas", () => {
    const rows: PilotObservation[] = [
      {
        taskId: "t1",
        class: "a",
        cluster: "c1",
        before: 0,
        after: 0.2,
        client: "x",
      },
      {
        taskId: "t1",
        class: "a",
        cluster: "c1",
        before: 0,
        after: 0.4,
        client: "y",
      },
      { taskId: "t2", class: "a", cluster: "c2", delta: 0.3 },
    ];
    const plan = planConfirmatorySampleSize(rows);
    expect(plan.clusters).toBe(2);
    expect(plan.observations).toBe(2);
    expect(plan.meanDelta).toBe(0.3);
    expect(plan.requiredClusters).toBe(1);
    expect(plan.achievedPower).toBe(1);
  });

  test("rejects malformed pilots and invalid options", () => {
    expect(() => planConfirmatorySampleSize([])).toThrow(/at least one/);
    expect(() =>
      planConfirmatorySampleSize([{ taskId: "t1", cluster: "c1" }]),
    ).toThrow(/needs a finite delta/);
    expect(() =>
      planConfirmatorySampleSize([
        { taskId: "t1", class: "a", cluster: "c1", delta: 0.1 },
        { taskId: "t1", class: "a", cluster: "c1", delta: 0.2 },
      ]),
    ).toThrow(/duplicate/);
    expect(() =>
      planConfirmatorySampleSize([
        { taskId: "t1", class: "a", cluster: "c1", delta: 0.1 },
        { taskId: "t2", class: "b", cluster: "c1", delta: 0.2 },
      ]),
    ).toThrow(/conflicting classes/);
    expect(() =>
      planConfirmatorySampleSize(handPilotRows, { targetDelta: 0 }),
    ).toThrow(/targetDelta/);
    expect(() =>
      planConfirmatorySampleSize(handPilotRows, { power: 1 }),
    ).toThrow(/power/);
    expect(() =>
      planConfirmatorySampleSize(handPilotRows, { minClassN: 0 }),
    ).toThrow(/minClassN/);
    expect(() =>
      planConfirmatorySampleSize(handPilotRows, { alpha: 0 }),
    ).toThrow(/alpha/);
  });
});
