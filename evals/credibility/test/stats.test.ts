/**
 * Tests for the Cortex Credibility Statistics TypeScript window (Wave 45).
 *
 * Covers Wilson intervals, deterministic mulberry32, seeded mean/cluster/
 * composite bootstraps, continuous paired comparisons, exact sign tests,
 * low-sample flags, edge cases and live parity with `evals/lib/stats.py` at
 * fixed seeds.
 */

import { describe, expect, test } from "bun:test";
import { resolve } from "node:path";

import {
  clusterBootstrapCi95,
  compositeBootstrapCi95,
  exactSignTestP,
  lowSampleWarning,
  meanBootstrapCi95,
  mulberry32,
  pairedContinuousCompare,
  wilsonCi95,
  type CompositeSuiteInput,
} from "../src/stats.ts";

function makePaired(n: number): {
  before: Record<string, number>;
  after: Record<string, number>;
} {
  const before: Record<string, number> = {};
  const after: Record<string, number> = {};
  for (let i = 0; i < n; i += 1) {
    before[`q${i}`] = 0.5;
    after[`q${i}`] = 0.5;
  }
  return { before, after };
}

function repeat(base: number[], times: number): number[] {
  return Array.from({ length: times }, () => base).flat();
}

describe("mulberry32", () => {
  test("is deterministic, bounded and matches the Python stream", () => {
    const first = mulberry32(42);
    const second = mulberry32(42);
    const third = mulberry32(43);
    const seqA = [first(), first(), first()];
    const seqB = [second(), second(), second()];
    expect(seqA).toEqual(seqB);
    expect(seqA.every((value) => value >= 0 && value < 1)).toBe(true);
    expect(seqA[0]!).toBeCloseTo(0.6011037519201636, 12);
    expect(seqA[1]!).toBeCloseTo(0.44829055899754167, 12);
    expect(seqA[2]!).toBeCloseTo(0.8524657934904099, 12);
    expect(third()).not.toBe(seqA[0]!);
  });
});

describe("wilsonCi95 and lowSampleWarning", () => {
  test("5/5 gives the exact Wilson interval ~[0.5655, 1.0]", () => {
    const [low, high] = wilsonCi95(5, 5);
    expect(low).toBeCloseTo(0.5655, 4);
    expect(low).toBeCloseTo(0.565518, 6);
    expect(high).toBe(1);
  });

  test("matches the known Python slice fixtures", () => {
    const ci68 = wilsonCi95(6, 8);
    expect(ci68[0]).toBeCloseTo(0.409275, 6);
    expect(ci68[1]).toBeCloseTo(0.928521, 6);
    const ci2730 = wilsonCi95(27, 30);
    expect(ci2730[0]).toBeCloseTo(0.743789, 6);
    expect(ci2730[1]).toBeCloseTo(0.9654, 6);
    const ci00 = wilsonCi95(0, 5);
    expect(ci00[0]).toBe(0);
    expect(ci00[1]).toBeGreaterThan(0);
  });

  test("rejects invalid inputs", () => {
    expect(() => wilsonCi95(0, 0)).toThrow();
    expect(() => wilsonCi95(6, 5)).toThrow();
    expect(() => wilsonCi95(-1, 5)).toThrow();
  });

  test("flags samples below 30", () => {
    expect(lowSampleWarning(0)).toBe(true);
    expect(lowSampleWarning(1)).toBe(true);
    expect(lowSampleWarning(29)).toBe(true);
    expect(lowSampleWarning(30)).toBe(false);
    expect(lowSampleWarning(100)).toBe(false);
  });
});

describe("meanBootstrapCi95", () => {
  const values = [0.12, 0.44, 0.35, 0.8, 0.2, 0.9, 0.5, 0.7];

  test("is deterministic at a fixed seed and brackets the mean", () => {
    const first = meanBootstrapCi95(values, { seed: 42, resamples: 400 });
    const second = meanBootstrapCi95(values, { seed: 42, resamples: 400 });
    expect(first).toEqual(second);
    expect(first.n).toBe(8);
    expect(first.mean).toBeCloseTo(0.50125, 6);
    expect(first.ci95[0]).toBeLessThanOrEqual(first.mean);
    expect(first.ci95[1]).toBeGreaterThanOrEqual(first.mean);
    expect(first.lowSampleWarning).toBe(true);
    expect(first.seed).toBe(42);
    expect(first.resamples).toBe(400);
  });

  test("n=1 collapses to [value, value] with a low-sample warning", () => {
    const res = meanBootstrapCi95([0.4], { seed: 7, resamples: 100 });
    expect(res.n).toBe(1);
    expect(res.mean).toBe(0.4);
    expect(res.ci95).toEqual([0.4, 0.4]);
    expect(res.lowSampleWarning).toBe(true);
  });

  test("all-constant values collapse the interval; n>=30 clears the flag", () => {
    const constant = meanBootstrapCi95([0.25, 0.25, 0.25], { seed: 42, resamples: 100 });
    expect(constant.ci95).toEqual([0.25, 0.25]);
    expect(constant.lowSampleWarning).toBe(true);
    const large = Array.from({ length: 40 }, (_, i) => i / 40);
    const res = meanBootstrapCi95(large, { seed: 42, resamples: 200 });
    expect(res.n).toBe(40);
    expect(res.lowSampleWarning).toBe(false);
  });

  test("rejects empty and non-finite values", () => {
    expect(() => meanBootstrapCi95([])).toThrow();
    expect(() => meanBootstrapCi95([Number.NaN])).toThrow();
    expect(() => meanBootstrapCi95([Number.POSITIVE_INFINITY])).toThrow();
  });
});

describe("clusterBootstrapCi95", () => {
  test("resamples whole clusters and widens the interval for correlated conversations", () => {
    const rows: Array<[string, number]> = [
      ["conv-a", 0.1],
      ["conv-a", 0.12],
      ["conv-a", 0.11],
      ["conv-a", 0.13],
      ["conv-b", 0.8],
      ["conv-b", 0.82],
      ["conv-b", 0.79],
      ["conv-b", 0.81],
      ["conv-c", 0.45],
      ["conv-c", 0.47],
      ["conv-c", 0.44],
      ["conv-c", 0.46],
    ];
    const clustered = clusterBootstrapCi95(rows, { seed: 42, resamples: 500 });
    const naive = meanBootstrapCi95(
      rows.map((row) => row[1]),
      { seed: 42, resamples: 500 },
    );
    expect(clustered.n).toBe(12);
    expect(clustered.nClusters).toBe(3);
    expect(clustered.lowSampleWarning).toBe(true);
    const clusteredWidth = clustered.ci95[1] - clustered.ci95[0];
    const naiveWidth = naive.ci95[1] - naive.ci95[0];
    expect(clusteredWidth).toBeGreaterThan(naiveWidth);
    expect(clustered).toEqual(clusterBootstrapCi95(rows, { seed: 42, resamples: 500 }));
  });

  test("accepts object rows and matches tuple rows", () => {
    const tuples = [
      ["c1", 0.2],
      ["c2", 0.8],
      ["c2", 0.9],
    ] as const;
    const objects = [
      { cluster: "c1", value: 0.2 },
      { cluster: "c2", value: 0.8 },
      { cluster: "c2", value: 0.9 },
    ];
    const first = clusterBootstrapCi95(tuples, { seed: 11, resamples: 200 });
    const second = clusterBootstrapCi95(objects, { seed: 11, resamples: 200 });
    expect(first).toEqual(second);
    expect(first.nClusters).toBe(2);
    expect(first.lowSampleWarning).toBe(true);
  });

  test("handles single-cluster, single-item and invalid inputs", () => {
    const rows: Array<[string, number]> = [];
    for (let i = 0; i < 30; i += 1) rows.push(["conv", i / 30]);
    const singleCluster = clusterBootstrapCi95(rows, { seed: 42, resamples: 100 });
    expect(singleCluster.n).toBe(30);
    expect(singleCluster.nClusters).toBe(1);
    expect(singleCluster.lowSampleWarning).toBe(false);
    expect(singleCluster.ci95[0]).toBeCloseTo(singleCluster.mean, 5);
    expect(singleCluster.ci95[1]).toBeCloseTo(singleCluster.mean, 5);

    const singleItem = clusterBootstrapCi95([["only", 0.7]], { seed: 42, resamples: 50 });
    expect(singleItem.n).toBe(1);
    expect(singleItem.ci95).toEqual([0.7, 0.7]);
    expect(singleItem.lowSampleWarning).toBe(true);

    expect(() => clusterBootstrapCi95([])).toThrow();
    expect(() => clusterBootstrapCi95([["c1"]])).toThrow();
    expect(() => clusterBootstrapCi95([{ cluster: "c1" }])).toThrow();
    expect(() => clusterBootstrapCi95([["c1", Number.NaN]])).toThrow();
  });
});

describe("compositeBootstrapCi95", () => {
  const externalScores = repeat(
    [0.8, 0.82, 0.78, 0.85, 0.81, 0.79, 0.84, 0.83, 0.8, 0.86],
    4,
  );
  const authoredScores = repeat(
    [0.5, 0.52, 0.48, 0.55, 0.49, 0.51, 0.47, 0.53, 0.5, 0.54],
    4,
  );

  test("preserves registered suite weights and reports per-suite intervals", () => {
    const suites = {
      external: { weight: 0.7, scores: externalScores },
      authored: { weight: 0.3, scores: authoredScores },
    };
    const res = compositeBootstrapCi95(suites, { seed: 42, resamples: 400 });
    expect(res.n).toBe(80);
    expect(res.lowSampleWarning).toBe(false);
    expect(Object.keys(res.perSuite).sort()).toEqual(["authored", "external"]);
    const externalSuite = res.perSuite["external"]!;
    expect(externalSuite.weight).toBe(0.7);
    expect(externalSuite.n).toBe(40);
    expect(externalSuite.mean).toBeCloseTo(0.818, 5);
    expect(res.perSuite["authored"]!.mean).toBeCloseTo(0.509, 5);
    expect(res.composite).toBeCloseTo(0.7 * 0.818 + 0.3 * 0.509, 5);
    expect(res.ci95[0]).toBeLessThanOrEqual(res.composite);
    expect(res.ci95[1]).toBeGreaterThanOrEqual(res.composite);
    expect(externalSuite.lowSampleWarning).toBe(false);
    expect(res).toEqual(compositeBootstrapCi95(suites, { seed: 42, resamples: 400 }));

    const swapped = compositeBootstrapCi95(
      {
        external: { weight: 0.3, scores: externalScores },
        authored: { weight: 0.7, scores: authoredScores },
      },
      { seed: 42, resamples: 400 },
    );
    expect(swapped.composite).toBeCloseTo(0.3 * 0.818 + 0.7 * 0.509, 5);
    expect(swapped.composite).toBeLessThan(res.composite);
  });

  test("flags low-n suites, supports the wrapper form and rejects bad input", () => {
    const wrapped = { suites: { tiny: { weight: 1.0, scores: [0.2, 0.3, 0.4] } } };
    const small = compositeBootstrapCi95(
      wrapped as unknown as Record<string, CompositeSuiteInput>,
      { seed: 42, resamples: 100 },
    );
    expect(small.n).toBe(3);
    expect(small.lowSampleWarning).toBe(true);
    expect(small.perSuite["tiny"]!.n).toBe(3);
    expect(small.perSuite["tiny"]!.lowSampleWarning).toBe(true);

    const constant = compositeBootstrapCi95(
      { only: { weight: 1.0, scores: [0.5, 0.5, 0.5] } },
      { seed: 42, resamples: 100 },
    );
    expect(constant.composite).toBe(0.5);
    expect(constant.ci95).toEqual([0.5, 0.5]);

    expect(() => compositeBootstrapCi95({})).toThrow();
    expect(() => compositeBootstrapCi95({ a: { weight: 1, scores: [] } })).toThrow();
    expect(() => compositeBootstrapCi95({ a: { weight: -1, scores: [1] } })).toThrow();
    expect(() => compositeBootstrapCi95({ a: { weight: 0, scores: [1] } })).toThrow();
    expect(() =>
      compositeBootstrapCi95({ a: { weight: 1 } } as unknown as Record<string, CompositeSuiteInput>),
    ).toThrow();
  });
});

describe("exactSignTestP", () => {
  test("matches the exact binomial p-value for small discordant counts", () => {
    expect(exactSignTestP(11, 1)).toBeCloseTo(0.00634765625, 12);
    expect(exactSignTestP(0, 0)).toBe(1);
    expect(exactSignTestP(3, 3)).toBe(1);
    expect(exactSignTestP(0, 5)).toBeCloseTo(0.0625, 12);
  });

  test("stays finite at large n and rejects negative counts", () => {
    expect(exactSignTestP(1000, 1000)).toBe(1);
    expect(exactSignTestP(2000, 2000)).toBe(1);
    const p = exactSignTestP(1010, 990);
    expect(Number.isFinite(p)).toBe(true);
    expect(p).toBeGreaterThan(0);
    expect(p).toBeLessThan(1);
    expect(() => exactSignTestP(-1, 0)).toThrow();
    expect(() => exactSignTestP(0, -1)).toThrow();
  });
});

describe("pairedContinuousCompare", () => {
  test("reports improved verdict, counts, exact sign test and determinism", () => {
    const { before, after } = makePaired(80);
    for (let i = 0; i < 11; i += 1) after[`q${i}`] = 1.5;
    after["q11"] = -0.5;
    const res = pairedContinuousCompare(before, after, { seed: 42, resamples: 1000 });
    expect(res.n).toBe(80);
    expect(res.beforeMean).toBe(0.5);
    expect(res.afterMean).toBe(0.625);
    expect(res.meanDelta).toBe(0.125);
    expect(res.wins).toBe(11);
    expect(res.losses).toBe(1);
    expect(res.ties).toBe(68);
    expect(res.signTestP).toBe(0.006348);
    expect(res.ci95Delta[0]).toBeGreaterThan(0);
    expect(res.verdict).toBe("improved");
    expect(res.lowSampleWarning).toBe(false);
    expect(res).toEqual(pairedContinuousCompare(before, after, { seed: 42, resamples: 1000 }));
  });

  test("balanced discordant pairs and all ties stay inconclusive", () => {
    const { before, after } = makePaired(40);
    for (let i = 0; i < 3; i += 1) after[`q${i}`] = 0.6;
    for (let i = 3; i < 6; i += 1) after[`q${i}`] = 0.4;
    const flat = pairedContinuousCompare(before, after, { seed: 42, resamples: 500 });
    expect(flat.meanDelta).toBe(0);
    expect(flat.wins).toBe(3);
    expect(flat.losses).toBe(3);
    expect(flat.ties).toBe(34);
    expect(flat.signTestP).toBe(1);
    expect(flat.verdict).toBe("inconclusive");
    expect(flat.ci95Delta[0]).toBeLessThanOrEqual(0);
    expect(flat.ci95Delta[1]).toBeGreaterThanOrEqual(0);

    const ties = pairedContinuousCompare(
      { a: 1.0, b: 2.0 },
      { a: 1.0, b: 2.0 },
      { seed: 42, resamples: 200 },
    );
    expect(ties.wins).toBe(0);
    expect(ties.losses).toBe(0);
    expect(ties.ties).toBe(2);
    expect(ties.signTestP).toBe(1);
    expect(ties.ci95Delta).toEqual([0, 0]);
    expect(ties.verdict).toBe("inconclusive");
    expect(ties.lowSampleWarning).toBe(true);

    const nearTie = pairedContinuousCompare(
      { a: 1.0 },
      { a: 1.0 + 5e-7 },
      { seed: 42, resamples: 50, tieEps: 1e-6 },
    );
    expect(nearTie.wins).toBe(0);
    expect(nearTie.losses).toBe(0);
    expect(nearTie.ties).toBe(1);
  });

  test("reports regressed when the interval is entirely below zero", () => {
    const { before, after } = makePaired(60);
    for (let i = 0; i < 2; i += 1) after[`q${i}`] = 0.6;
    for (let i = 2; i < 32; i += 1) after[`q${i}`] = 0.4;
    const res = pairedContinuousCompare(before, after, { seed: 42, resamples: 500 });
    expect(res.verdict).toBe("regressed");
    expect(res.wins).toBe(2);
    expect(res.losses).toBe(30);
    expect(res.ties).toBe(28);
    expect(res.ci95Delta[1]).toBeLessThan(0);
  });

  test("handles n=0 and n=1 edge cases with honest low-sample flags", () => {
    const empty = pairedContinuousCompare({}, {}, { resamples: 50 });
    expect(empty.n).toBe(0);
    expect(empty.beforeMean).toBe(0);
    expect(empty.afterMean).toBe(0);
    expect(empty.meanDelta).toBe(0);
    expect(empty.wins).toBe(0);
    expect(empty.losses).toBe(0);
    expect(empty.ties).toBe(0);
    expect(empty.signTestP).toBe(1);
    expect(empty.ci95Delta).toEqual([0, 0]);
    expect(empty.verdict).toBe("inconclusive");
    expect(empty.lowSampleWarning).toBe(true);

    const single = pairedContinuousCompare({ q1: 0.2 }, { q1: 0.8 }, { seed: 42, resamples: 50 });
    expect(single.n).toBe(1);
    expect(single.meanDelta).toBeCloseTo(0.6, 6);
    expect(single.wins).toBe(1);
    expect(single.ci95Delta[0]).toBeGreaterThan(0);
    expect(single.verdict).toBe("improved");
    expect(single.lowSampleWarning).toBe(true);
  });

  test("throws loudly on mismatched key sets and accepts Map inputs", () => {
    let caught: unknown;
    try {
      pairedContinuousCompare({ a: 1, b: 2 }, { a: 1, c: 2 });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(Error);
    const message = (caught as Error).message;
    expect(message).toContain("mismatched");
    expect(message).toContain("b (before)");
    expect(message).toContain("c (after)");
    expect(() => pairedContinuousCompare({ a: 1 }, { a: 1, extra: 2 })).toThrow(/mismatched/);

    const mapBefore = new Map([["q1", 1.0]]);
    const mapAfter = new Map([["q1", 1.5]]);
    const mapRes = pairedContinuousCompare(mapBefore, mapAfter, { seed: 7, resamples: 50 });
    expect(mapRes.n).toBe(1);
    expect(mapRes.wins).toBe(1);
    expect(mapRes.verdict).toBe("improved");

    expect(() => pairedContinuousCompare({ a: Number.NaN }, { a: 1 })).toThrow();
    expect(() => pairedContinuousCompare({ a: 1 }, { a: 1 }, { tieEps: -1 })).toThrow();
  });
});

describe("parity with Python evals/lib/stats.py at fixed seeds", () => {
  test("matches Python outputs for every seeded primitive", () => {
    const root = resolve(import.meta.dir, "../../..");
    const values = [0.12, 0.44, 0.35, 0.8, 0.2, 0.9, 0.5, 0.7];
    const clusterItems: Array<[string, number]> = [
      ["c1", 0.1],
      ["c1", 0.2],
      ["c1", 0.3],
      ["c1", 0.4],
      ["c2", 0.7],
      ["c2", 0.8],
      ["c2", 0.9],
      ["c2", 0.95],
      ["c2", 0.99],
      ["c3", 0.5],
      ["c3", 0.55],
    ];
    const suites = {
      external: { weight: 0.6, scores: [0.8, 0.9, 0.75, 0.85, 0.7, 0.95] },
      authored: { weight: 0.4, scores: [0.4, 0.5, 0.6, 0.45, 0.55] },
    };
    const before: Record<string, number> = {};
    const after: Record<string, number> = {};
    for (let i = 0; i < 40; i += 1) {
      before[`q${i}`] = 0.5;
      after[`q${i}`] = 0.5;
    }
    for (let i = 0; i < 11; i += 1) after[`q${i}`] = 1.5;
    after["q11"] = -0.5;

    const inputsJson = JSON.stringify({ values, clusterItems, suites, before, after });
    const pyScript = [
      "import json, sys",
      `sys.path.insert(0, ${JSON.stringify(root)})`,
      "from evals.lib import stats",
      `inputs = json.loads(${JSON.stringify(inputsJson)})`,
      "out = {",
      "  'wilson': stats.wilson_ci95(5, 5),",
      "  'mean': stats.mean_bootstrap_ci(inputs['values'], seed=42, resamples=400),",
      "  'cluster': stats.cluster_bootstrap_ci(inputs['clusterItems'], seed=42, resamples=400),",
      "  'composite': stats.composite_bootstrap_ci(inputs['suites'], seed=42, resamples=400),",
      "  'paired': stats.paired_continuous_compare(inputs['before'], inputs['after'], seed=42, resamples=400),",
      "  'sign': stats.exact_sign_test_p(11, 1),",
      "}",
      "print(json.dumps(out))",
    ].join("\n");

    const proc = Bun.spawnSync(["python3", "-c", pyScript], { cwd: root });
    if (proc.exitCode !== 0) {
      throw new Error(`python parity script failed: ${proc.stderr.toString()}`);
    }
    const py = JSON.parse(proc.stdout.toString()) as Record<string, any>;

    const tsWilson = wilsonCi95(5, 5);
    expect(tsWilson[0]).toBeCloseTo(py["wilson"][0], 6);
    expect(tsWilson[1]).toBeCloseTo(py["wilson"][1], 6);

    const tsMean = meanBootstrapCi95(values, { seed: 42, resamples: 400 });
    expect(tsMean.n).toBe(py["mean"]["n"]);
    expect(tsMean.mean).toBeCloseTo(py["mean"]["mean"], 6);
    expect(tsMean.ci95[0]).toBeCloseTo(py["mean"]["ci_95"][0], 6);
    expect(tsMean.ci95[1]).toBeCloseTo(py["mean"]["ci_95"][1], 6);
    expect(tsMean.lowSampleWarning).toBe(py["mean"]["low_sample_warning"]);

    const tsCluster = clusterBootstrapCi95(clusterItems, { seed: 42, resamples: 400 });
    expect(tsCluster.n).toBe(py["cluster"]["n"]);
    expect(tsCluster.nClusters).toBe(py["cluster"]["n_clusters"]);
    expect(tsCluster.mean).toBeCloseTo(py["cluster"]["mean"], 6);
    expect(tsCluster.ci95[0]).toBeCloseTo(py["cluster"]["ci_95"][0], 6);
    expect(tsCluster.ci95[1]).toBeCloseTo(py["cluster"]["ci_95"][1], 6);
    expect(tsCluster.lowSampleWarning).toBe(py["cluster"]["low_sample_warning"]);

    const tsComposite = compositeBootstrapCi95(suites, { seed: 42, resamples: 400 });
    expect(tsComposite.n).toBe(py["composite"]["n"]);
    expect(tsComposite.composite).toBeCloseTo(py["composite"]["composite"], 6);
    expect(tsComposite.ci95[0]).toBeCloseTo(py["composite"]["ci_95"][0], 6);
    expect(tsComposite.ci95[1]).toBeCloseTo(py["composite"]["ci_95"][1], 6);
    expect(tsComposite.lowSampleWarning).toBe(py["composite"]["low_sample_warning"]);
    for (const name of ["external", "authored"]) {
      const pySuite = py["composite"]["per_suite"][name];
      const tsSuite = tsComposite.perSuite[name];
      if (!tsSuite) throw new Error(`missing TS suite ${name}`);
      expect(tsSuite.weight).toBeCloseTo(pySuite["weight"], 6);
      expect(tsSuite.n).toBe(pySuite["n"]);
      expect(tsSuite.mean).toBeCloseTo(pySuite["mean"], 6);
      expect(tsSuite.ci95[0]).toBeCloseTo(pySuite["ci_95"][0], 6);
      expect(tsSuite.ci95[1]).toBeCloseTo(pySuite["ci_95"][1], 6);
      expect(tsSuite.lowSampleWarning).toBe(pySuite["low_sample_warning"]);
    }

    const tsPaired = pairedContinuousCompare(before, after, { seed: 42, resamples: 400 });
    expect(tsPaired.n).toBe(py["paired"]["n"]);
    expect(tsPaired.beforeMean).toBeCloseTo(py["paired"]["before_mean"], 6);
    expect(tsPaired.afterMean).toBeCloseTo(py["paired"]["after_mean"], 6);
    expect(tsPaired.meanDelta).toBeCloseTo(py["paired"]["mean_delta"], 6);
    expect(tsPaired.wins).toBe(py["paired"]["wins"]);
    expect(tsPaired.losses).toBe(py["paired"]["losses"]);
    expect(tsPaired.ties).toBe(py["paired"]["ties"]);
    expect(tsPaired.signTestP).toBeCloseTo(py["paired"]["sign_test_p"], 6);
    expect(tsPaired.ci95Delta[0]).toBeCloseTo(py["paired"]["ci_95_delta"][0], 6);
    expect(tsPaired.ci95Delta[1]).toBeCloseTo(py["paired"]["ci_95_delta"][1], 6);
    expect(tsPaired.verdict).toBe(py["paired"]["verdict"]);
    expect(tsPaired.lowSampleWarning).toBe(py["paired"]["low_sample_warning"]);
    expect(exactSignTestP(11, 1)).toBeCloseTo(py["sign"], 12);
  });
});
