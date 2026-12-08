import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  computeSplitHash,
  deterministicSplit,
  mrrAtK,
  ndcgAtK,
  recallAtK,
} from "../src/metrics.ts";
import {
  assertDisjointQueryIds,
  buildPairedOutcomes,
  computeCompositeScore,
  devErrorAnalysis,
  PILLAR_ORDER,
  parseRunnerArgs,
  renderWaveReport,
  sanitizeWaveId,
  summarizeHardGates,
  waveOutcomePath,
} from "../src/runner.ts";
import { runP1Multihop } from "../src/pillars/p1-multihop.ts";
import { runP2Beir } from "../src/pillars/p2-beir.ts";
import { runP3LongMemEval } from "../src/pillars/p3-longmemeval.ts";
import { runP4Forgetting } from "../src/pillars/p4-forgetting.ts";
import { runP5Global } from "../src/pillars/p5-global.ts";
import { runP6Governance } from "../src/pillars/p6-governance.ts";
import {
  PILLAR_WEIGHTS,
  type HardGateReport,
  type PillarId,
  type PillarResult,
  type QueryEvaluation,
  type WaveReport,
} from "../src/types.ts";

const cleanups: Array<() => void> = [];

afterEach(() => {
  while (cleanups.length > 0) {
    (cleanups.pop() as () => void)();
  }
});

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function cleanGates(): HardGateReport {
  return {
    forbiddenHits: 0,
    crossTenantLeaks: 0,
    auditValid: true,
    passed: true,
  };
}

function query(overrides: Partial<QueryEvaluation> = {}): QueryEvaluation {
  return {
    id: "p4:case:dev:001",
    pillar: "p4_forgetting",
    subsuite: "escape",
    split: "dev",
    score: 0.5,
    passed: false,
    metrics: {},
    latencyMs: 1,
    ...overrides,
  };
}

function fakePillar(
  pillar: PillarId,
  score: number,
  split: "dev" | "test" = "dev",
): Omit<PillarResult, "queries"> {
  return {
    pillar,
    name: pillar,
    weight: PILLAR_WEIGHTS[pillar],
    split,
    score,
    passRate: score,
    count: 10,
    subsuites: {},
    summaryMetrics: {},
    hardGates: cleanGates(),
    p50Ms: 1,
    p95Ms: 2,
    splitHash: computeSplitHash([`${pillar}:${split}`]),
  };
}

function fakeWave(
  waveId: string,
  compositeScore: number,
  options: Partial<WaveReport> = {},
): WaveReport {
  return {
    waveId,
    label: `label ${waveId}`,
    timestamp: "2026-01-01T00:00:00.000Z",
    gitHead: "deadbeef",
    mode: "local",
    split: "test",
    compositeScore,
    hardGatesPassed: true,
    frozenTestManifestHash: computeSplitHash(["test-1", "test-2"]),
    pillars: Object.fromEntries(
      PILLAR_ORDER.map((pillar) => [
        pillar,
        fakePillar(pillar, pillar === "p4_forgetting" ? 0.9 : 0.5),
      ]),
    ) as Record<PillarId, Omit<PillarResult, "queries">>,
    wallClockMs: 1234,
    ...options,
  };
}

// ---------------------------------------------------------------------------
// Official retrieval metrics
// ---------------------------------------------------------------------------

describe("BEIR retrieval metrics", () => {
  test("ndcgAtK matches official linear-gain values", () => {
    const graded = new Map([
      ["a", 3],
      ["b", 2],
      ["c", 1],
    ]);
    expect(ndcgAtK(["a", "b", "c"], graded, 10)).toBeCloseTo(1, 6);
    expect(ndcgAtK(["c", "b", "a"], graded, 10)).toBeLessThan(1);
    expect(ndcgAtK(["a", "b", "c"], graded, 0)).toBe(0);
    expect(ndcgAtK([], graded, 10)).toBe(0);

    const binary = new Map<string, number>([["a", 1]]);
    // DCG@10 for ["x","a"] = 1/log2(3), IDCG = 1.
    expect(ndcgAtK(["x", "a"], binary, 10)).toBeCloseTo(1 / Math.log2(3), 6);
    // Duplicate ids are counted once.
    expect(ndcgAtK(["a", "a"], binary, 10)).toBeCloseTo(1, 6);
    // Truncation at k.
    expect(ndcgAtK(["x", "y", "a"], binary, 2)).toBe(0);
    expect(ndcgAtK(["a"], new Map(), 10)).toBe(0);
  });

  test("ndcgAtK honors graded ideal DCG", () => {
    const rel = new Map([
      ["a", 1],
      ["b", 1],
    ]);
    const ideal = 1 + 1 / Math.log2(3);
    expect(ndcgAtK(["a"], rel, 10)).toBeCloseTo(1 / ideal, 6);
    expect(ndcgAtK(["a", "b"], rel, 10)).toBeCloseTo(1, 6);
  });

  test("recallAtK counts relevant docs once and honors k", () => {
    const relevant = new Set(["a", "b"]);
    expect(recallAtK(["a", "x"], relevant, 5)).toBeCloseTo(0.5, 6);
    expect(recallAtK(["a", "b"], relevant, 10)).toBe(1);
    expect(recallAtK(["a", "b"], relevant, 1)).toBeCloseTo(0.5, 6);
    expect(recallAtK(["x", "y"], relevant, 10)).toBe(0);
    expect(recallAtK(["a", "a"], relevant, 10)).toBeCloseTo(0.5, 6);
    expect(recallAtK(["a"], new Set(), 10)).toBe(0);
    expect(recallAtK(["a"], relevant, 0)).toBe(0);
  });

  test("mrrAtK returns the reciprocal rank of the first hit", () => {
    const relevant = new Set(["a"]);
    expect(mrrAtK(["x", "a"], relevant, 10)).toBeCloseTo(0.5, 6);
    expect(mrrAtK(["a", "x"], relevant, 10)).toBe(1);
    expect(mrrAtK(["x", "a"], relevant, 1)).toBe(0);
    expect(mrrAtK(["x", "y"], relevant, 10)).toBe(0);
    expect(mrrAtK([], relevant, 10)).toBe(0);
  });
});

describe("deterministic splits", () => {
  test("is a strictly disjoint 40/60 dev/test split", () => {
    const dev: number[] = [];
    const testIdx: number[] = [];
    for (let i = 0; i < 1000; i += 1) {
      const split = deterministicSplit(i);
      expect(split === "dev" || split === "test").toBe(true);
      if (split === "dev") dev.push(i);
      else testIdx.push(i);
    }
    expect(dev.length).toBe(400);
    expect(testIdx.length).toBe(600);
    expect(dev.filter((i) => testIdx.includes(i))).toEqual([]);
    expect(deterministicSplit(0)).toBe("dev");
    expect(deterministicSplit(1)).toBe("dev");
    expect(deterministicSplit(2)).toBe("test");
    expect(deterministicSplit(3)).toBe("test");
    expect(deterministicSplit(4)).toBe("test");
    expect(deterministicSplit(5)).toBe("dev");
  });

  test("computeSplitHash is order-independent, sha256 and tamper-evident", () => {
    const a = computeSplitHash(["q2", "q1", "q3"]);
    const b = computeSplitHash(["q3", "q2", "q1"]);
    expect(a).toBe(b);
    expect(a).toMatch(/^[0-9a-f]{64}$/);
    expect(computeSplitHash(["q1", "q2"])).not.toBe(a);
  });
});

// ---------------------------------------------------------------------------
// Runner pure helpers
// ---------------------------------------------------------------------------

describe("runner CLI parsing", () => {
  const home = "/tmp/cortex-bench-home";

  test("applies defaults and env cache precedence", () => {
    const defaults = parseRunnerArgs([], {}, home);
    expect(defaults.split).toBe("both");
    expect(defaults.waveId).toBe("wave-0");
    expect(defaults.cacheDir).toBe(join(home, ".local", "state", "cortex-bench-cache"));
    expect(defaults.limitPerPillar).toBeUndefined();
    expect(defaults.live).toBe(false);
    expect(defaults.record).toBe(false);
    expect(defaults.devErrors).toBe(false);

    const fromEnv = parseRunnerArgs([], { CORTEX_BENCH_CACHE_DIR: "/tmp/cache" }, home);
    expect(fromEnv.cacheDir).toBe("/tmp/cache");
  });

  test("parses every flag", () => {
    const parsed = parseRunnerArgs(
      [
        "--split",
        "dev",
        "--wave",
        "wave-3",
        "--label",
        "bit-vector cache",
        "--cache",
        "/tmp/bench-cache",
        "--limit",
        "7",
        "--live",
        "--record",
        "--dev-errors",
      ],
      {},
      home,
    );
    expect(parsed).toEqual({
      split: "dev",
      waveId: "wave-3",
      label: "bit-vector cache",
      cacheDir: "/tmp/bench-cache",
      limitPerPillar: 7,
      live: true,
      record: true,
      devErrors: true,
    });
  });

  test("rejects invalid flags", () => {
    expect(() => parseRunnerArgs(["--split", "train"], {}, home)).toThrow(/--split/);
    expect(() => parseRunnerArgs(["--limit", "0"], {}, home)).toThrow(/--limit/);
    expect(() => parseRunnerArgs(["--limit", "abc"], {}, home)).toThrow(/--limit/);
    expect(() => parseRunnerArgs(["--wave"], {}, home)).toThrow(/missing value/);
    expect(() => parseRunnerArgs(["--nope"], {}, home)).toThrow(/unknown flag/);
  });
});

describe("composite score and hard gates", () => {
  test("computes S = 100 * Σ weight * score", () => {
    const perfect = PILLAR_ORDER.map((pillar) => ({
      weight: PILLAR_WEIGHTS[pillar],
      score: 1,
    }));
    expect(computeCompositeScore(perfect)).toBe(100);
    const onlyP1 = PILLAR_ORDER.map((pillar) => ({
      weight: PILLAR_WEIGHTS[pillar],
      score: pillar === "p1_multihop" ? 1 : 0,
    }));
    expect(computeCompositeScore(onlyP1)).toBe(
      Number((100 * PILLAR_WEIGHTS.p1_multihop).toFixed(4)),
    );
    expect(
      computeCompositeScore([
        { weight: 1, score: 0.5 },
        { weight: 3, score: 1 },
      ]),
    ).toBe(87.5);
    expect(computeCompositeScore([])).toBe(0);
    expect(computeCompositeScore([{ weight: 0, score: 1 }])).toBe(0);
  });

  test("aggregates hard gates across pillars", () => {
    expect(summarizeHardGates([{ hardGates: cleanGates() }])).toEqual(cleanGates());

    const forbidden = summarizeHardGates([
      { hardGates: { ...cleanGates(), forbiddenHits: 2, passed: false } },
    ]);
    expect(forbidden.passed).toBe(false);
    expect(forbidden.forbiddenHits).toBe(2);

    const leaky = summarizeHardGates([
      { hardGates: { ...cleanGates(), crossTenantLeaks: 1, passed: false } },
    ]);
    expect(leaky.passed).toBe(false);

    const audit = summarizeHardGates([
      { hardGates: { ...cleanGates(), auditValid: false, passed: false } },
    ]);
    expect(audit.passed).toBe(false);
    expect(audit.auditValid).toBe(false);
  });
});

describe("split disjointness", () => {
  test("accepts disjoint ids and reports the frozen test hash", () => {
    const report = assertDisjointQueryIds(["dev-b", "dev-a", "dev-a"], ["test-a", "test-b"]);
    expect(report.devCount).toBe(2);
    expect(report.testCount).toBe(2);
    expect(report.sharedCount).toBe(0);
    expect(report.frozenTestManifestHash).toBe(computeSplitHash(["test-a", "test-b"]));
  });

  test("throws on any dev/test overlap", () => {
    expect(() => assertDisjointQueryIds(["q1", "q2"], ["q3", "q2"])).toThrow(/leakage/);
  });
});

describe("paired wave outcomes", () => {
  test("matches ids and records fixed/broken/hard in exact vectors", () => {
    const previous = [
      query({ id: "a", passed: true }),
      query({ id: "b", passed: false, hard: true }),
      query({ id: "old-only", passed: false }),
    ];
    const current = [
      query({ id: "a", passed: false }),
      query({ id: "b", passed: true }),
      query({ id: "new-only", passed: true }),
    ];
    const pairs = buildPairedOutcomes(previous, current);
    expect(pairs).toEqual([
      { id: "a", before: 1, after: 0, hard: false },
      { id: "b", before: 0, after: 1, hard: true },
    ]);
    const fixed = pairs.filter((p) => p.before === 0 && p.after === 1).length;
    const broken = pairs.filter((p) => p.before === 1 && p.after === 0).length;
    expect(fixed).toBe(1);
    expect(broken).toBe(1);
  });

  test("sanitizes wave ids into safe outcome filenames", () => {
    expect(sanitizeWaveId("wave-1")).toBe("wave-1");
    expect(sanitizeWaveId("../../evil wave")).not.toContain("/");
    expect(sanitizeWaveId("   ")).toBe("wave");
    expect(waveOutcomePath("wave 1", "dev")).toMatch(/bench-wave-1-dev\.json$/);
  });
});

describe("DEV-only error analysis", () => {
  test("groups axial failure modes and ranks worst queries", () => {
    const queries = [
      query({ id: "q1", score: 0.2, failureMode: "stale_premise" }),
      query({ id: "q2", score: 0.1, failureMode: "stale_premise" }),
      query({ id: "q3", score: 0.0, failureMode: "tombstone_escape" }),
      query({ id: "q4", score: 1, passed: true }),
    ];
    const analysis = devErrorAnalysis(queries, 2);
    expect(analysis).toContain("DEV axial failure modes (3/4 failed)");
    expect(analysis).toContain("2 × stale_premise");
    expect(analysis).toContain("1 × tombstone_escape");
    expect(analysis).not.toContain("q4");
    const worstSection = analysis.split("Worst DEV queries")[1] ?? "";
    expect(worstSection.indexOf("q3")).toBeLessThan(worstSection.indexOf("q2"));
  });
});

describe("wave leaderboard rendering", () => {
  test("renders baseline and delta waves with convergence status", () => {
    const baseline = fakeWave("wave-0", 41.5);
    const next = fakeWave("wave-1", 42.8, {
      deltaFromPrevious: {
        previousWaveId: "wave-0",
        deltaPoints: 1.3,
        ci95Delta: [-0.4, 2.9],
        signTestP: 0.18,
        fixed: 4,
        broken: 2,
        hardRegressions: 0,
        verdict: "inconclusive",
        convergedSub1Pct: false,
      },
    });
    const report = renderWaveReport([baseline, next], "2026-01-02T00:00:00.000Z");
    expect(report).toContain("# Cortex Benchmark — Wave Progression");
    expect(report).toContain("S = 100 * Σ");
    expect(report).toContain("| wave-0 |");
    expect(report).toContain("| wave-1 |");
    expect(report).toContain("| baseline |");
    expect(report).toContain("+1.30");
    expect(report).toContain("[-0.40, 2.90]");
    expect(report).toContain("❌ open");
    expect(report).toContain("=== 0");
    expect(report).toContain(baseline.frozenTestManifestHash);
  });

  test("marks a sub-1.0-point non-regression as converged", () => {
    const wave = fakeWave("wave-2", 43.2, {
      deltaFromPrevious: {
        previousWaveId: "wave-1",
        deltaPoints: 0.4,
        ci95Delta: [-0.2, 1.0],
        signTestP: 0.6,
        fixed: 1,
        broken: 0,
        hardRegressions: 0,
        verdict: "inconclusive",
        convergedSub1Pct: true,
      },
    });
    const report = renderWaveReport([fakeWave("wave-1", 42.8), wave]);
    expect(report).toContain("✅ converged");
    expect(report).toContain("+0.40");
  });

  test("handles an empty ledger", () => {
    expect(renderWaveReport([])).toContain("_No waves recorded yet._");
  });
});

// ---------------------------------------------------------------------------
// Offline pillar smokes (P4/P5/P6) — must pass hard gates fast
// ---------------------------------------------------------------------------

describe("offline pillar smokes", () => {
  test(
    "P4 forgetting passes hard gates on dev split",
    async () => {
      const cacheDir = tempDir("cortex-bench-p4-");
      const result = await runP4Forgetting({
        cacheDir,
        split: "dev",
        limitPerPillar: 5,
      });
      expect(result.pillar).toBe("p4_forgetting");
      expect(result.split).toBe("dev");
      expect(result.count).toBeGreaterThan(0);
      expect(result.count).toBeLessThanOrEqual(5);
      expect(result.score).toBeGreaterThanOrEqual(0);
      expect(result.score).toBeLessThanOrEqual(1);
      expect(result.hardGates.forbiddenHits).toBe(0);
      expect(result.hardGates.crossTenantLeaks).toBe(0);
      expect(result.hardGates.auditValid).toBe(true);
      expect(result.hardGates.passed).toBe(true);
      expect(result.splitHash).toMatch(/^[0-9a-f]{64}$/);
      for (const item of result.queries) {
        expect(item.split).toBe("dev");
        expect(item.pillar).toBe("p4_forgetting");
      }
    },
    60000,
  );

  test(
    "P5 global sensemaking passes hard gates on dev split",
    async () => {
      const cacheDir = tempDir("cortex-bench-p5-");
      const result = await runP5Global({
        cacheDir,
        split: "dev",
        limitPerPillar: 5,
      });
      expect(result.pillar).toBe("p5_global");
      expect(result.count).toBeGreaterThan(0);
      expect(result.count).toBeLessThanOrEqual(5);
      expect(result.score).toBeGreaterThanOrEqual(0);
      expect(result.score).toBeLessThanOrEqual(1);
      expect(result.hardGates.forbiddenHits).toBe(0);
      expect(result.hardGates.crossTenantLeaks).toBe(0);
      expect(result.hardGates.auditValid).toBe(true);
      expect(result.hardGates.passed).toBe(true);
      expect(result.splitHash).toMatch(/^[0-9a-f]{64}$/);
    },
    60000,
  );

  test(
    "P6 governance passes hard gates on dev split",
    async () => {
      const cacheDir = tempDir("cortex-bench-p6-");
      const result = await runP6Governance({
        cacheDir,
        split: "dev",
        limitPerPillar: 5,
      });
      expect(result.pillar).toBe("p6_governance");
      expect(result.count).toBeGreaterThan(0);
      expect(result.count).toBeLessThanOrEqual(5);
      expect(result.score).toBeGreaterThanOrEqual(0);
      expect(result.score).toBeLessThanOrEqual(1);
      expect(result.hardGates.forbiddenHits).toBe(0);
      expect(result.hardGates.crossTenantLeaks).toBe(0);
      expect(result.hardGates.auditValid).toBe(true);
      expect(result.hardGates.passed).toBe(true);
      expect(result.splitHash).toMatch(/^[0-9a-f]{64}$/);
    },
    60000,
  );

  test(
    "P6 governance also passes hard gates on the frozen test split",
    async () => {
      const cacheDir = tempDir("cortex-bench-p6-test-");
      const result = await runP6Governance({
        cacheDir,
        split: "test",
        limitPerPillar: 4,
      });
      expect(result.split).toBe("test");
      expect(result.hardGates.crossTenantLeaks).toBe(0);
      expect(result.hardGates.auditValid).toBe(true);
      expect(result.hardGates.passed).toBe(true);
      for (const item of result.queries) expect(item.split).toBe("test");
    },
    60000,
  );
});

// ---------------------------------------------------------------------------
// Live-dataset smokes (P1/P2/P3) — only when a cache is provided
// ---------------------------------------------------------------------------

const liveCache = process.env.CORTEX_BENCH_CACHE_DIR?.trim() ?? "";
if (liveCache.length > 0 && existsSync(liveCache)) {
  describe("cached-dataset pillar smokes", () => {
    test(
      "P1 multi-hop runs offline with limitPerPillar 4",
      async () => {
        const result = await runP1Multihop({
          cacheDir: liveCache,
          split: "dev",
          limitPerPillar: 4,
        });
        expect(result.pillar).toBe("p1_multihop");
        expect(result.count).toBeGreaterThan(0);
        expect(result.count).toBeLessThanOrEqual(4);
        expect(result.hardGates.forbiddenHits).toBe(0);
        expect(result.hardGates.crossTenantLeaks).toBe(0);
        expect(result.hardGates.auditValid).toBe(true);
      },
      240000,
    );

    test(
      "P2 BEIR runs offline with limitPerPillar 4",
      async () => {
        const result = await runP2Beir({
          cacheDir: liveCache,
          split: "dev",
          limitPerPillar: 4,
        });
        expect(result.pillar).toBe("p2_beir");
        expect(result.count).toBeGreaterThan(0);
        expect(result.count).toBeLessThanOrEqual(4);
        expect(result.score).toBeGreaterThanOrEqual(0);
        expect(result.score).toBeLessThanOrEqual(1);
        expect(result.hardGates.passed).toBe(true);
      },
      240000,
    );

    test(
      "P3 LongMemEval runs offline with limitPerPillar 4",
      async () => {
        const result = await runP3LongMemEval({
          cacheDir: liveCache,
          split: "dev",
          limitPerPillar: 4,
        });
        expect(result.pillar).toBe("p3_longmemeval");
        expect(result.count).toBeGreaterThan(0);
        expect(result.count).toBeLessThanOrEqual(4);
        expect(result.score).toBeGreaterThanOrEqual(0);
        expect(result.score).toBeLessThanOrEqual(1);
        expect(result.hardGates.passed).toBe(true);
      },
      240000,
    );
  });
}
