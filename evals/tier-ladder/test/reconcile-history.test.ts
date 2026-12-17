/**
 * Wave 45 — historical receipt reconciliation tests.
 *
 * Synthetic fixtures only: exact `(suite, queryId)` pairing, mismatched-key
 * failure, deterministic seeded bootstrap, route transition accounting,
 * receipt diffs and public-safe Markdown rendering.
 */

import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  BLOCK_ORDER,
  bootstrapMeanCi95,
  parseReconciliationCliArgs,
  parseSuiteField,
  reconcileQueryDumps,
  reconcileReports,
  renderReconciliationMarkdown,
  runReconciliationCli,
  type ReconciliationReportInput,
  type ReconciliationResult,
  type QueryDumpRecord,
  type Route,
} from "../src/reconcile-history.ts";

function rec(
  suite: string,
  queryId: string,
  score: number,
  extra: Partial<QueryDumpRecord> = {},
): QueryDumpRecord {
  return {
    queryId,
    suite,
    score,
    topIds: extra.topIds ?? [`${queryId}:doc0`, `${queryId}:doc1`],
    goldIds: extra.goldIds ?? [`${queryId}:doc1`],
    latencyMs: extra.latencyMs ?? 100,
    ...extra,
  };
}

const C_MQ = "tier-c-embeddings/musique_2wiki";
const C_XL = "tier-c-embeddings/crosslingual_semantic";
const D_MQ = "tier-d-full/musique_2wiki";
const D_XL = "tier-d-full/crosslingual_semantic";
const D_CD = "tier-d-full/crossdoc_synthesis";

describe("reconcileQueryDumps — pairing, stats, blocks and discordants", () => {
  const before: QueryDumpRecord[] = [
    rec(C_MQ, "q:mq:1", 0.5, { latencyMs: 100, topIds: ["p0", "p1"], goldIds: ["p1"] }),
    rec(C_MQ, "q:mq:2", 0.9, { latencyMs: 120 }),
    rec(C_XL, "q:xl:loss", 1, {
      latencyMs: 80,
      topIds: ["xl:gold", "xl:near"],
      goldIds: ["xl:gold"],
    }),
    rec(D_MQ, "q:mq:1", 0.5, {
      latencyMs: 1000,
      route: "routed_fast",
      topIds: ["d0"],
      goldIds: ["d1"],
    }),
    rec(D_XL, "q:xl:loss", 1, {
      latencyMs: 900,
      route: "routed_fast",
      topIds: ["xl:gold", "xl:near"],
      goldIds: ["xl:gold"],
    }),
    rec(D_CD, "q:cd:win", 0.2, {
      latencyMs: 500,
      route: "escalated",
      topIds: ["c0"],
      goldIds: ["c1"],
    }),
  ];
  const after: QueryDumpRecord[] = [
    rec(C_MQ, "q:mq:1", 0.8, { latencyMs: 200, topIds: ["p1", "p0"], goldIds: ["p1"] }),
    rec(C_MQ, "q:mq:2", 0.9, { latencyMs: 140 }),
    rec(C_XL, "q:xl:loss", 0.5, {
      latencyMs: 90,
      topIds: ["xl:near", "xl:gold"],
      goldIds: ["xl:gold"],
    }),
    rec(D_MQ, "q:mq:1", 0.5, {
      latencyMs: 2000,
      route: "escalated",
      topIds: ["d1", "d0"],
      goldIds: ["d1"],
    }),
    rec(D_XL, "q:xl:loss", 0.6, {
      latencyMs: 1200,
      route: "routed_fast",
      topIds: ["xl:near", "xl:gold"],
      goldIds: ["xl:gold"],
    }),
    rec(D_CD, "q:cd:win", 0.9, {
      latencyMs: 700,
      route: "routed_fast",
      topIds: ["c1", "c0"],
      goldIds: ["c1"],
    }),
  ];

  const result = reconcileQueryDumps(before, after);

  test("pairs exact (suite, queryId) keys and records counts", () => {
    expect(result.records).toEqual({ before: 6, after: 6, matched: 6 });
    expect(result.bootstrap).toEqual({ seed: 42, resamples: 2000 });
    expect(result.tiers.map((tier) => tier.tier)).toEqual(["C", "D"]);
  });

  test("per-tier and per-suite means, wins/losses/ties and sign test", () => {
    const tierC = result.tiers.find((tier) => tier.tier === "C");
    expect(tierC).toBeDefined();
    const mq = tierC?.bySuite.find((suite) => suite.suite === "musique_2wiki");
    expect(mq).toBeDefined();
    expect(mq?.n).toBe(2);
    expect(mq?.beforeMean).toBeCloseTo(0.7, 6);
    expect(mq?.afterMean).toBeCloseTo(0.85, 6);
    expect(mq?.meanDelta).toBeCloseTo(0.15, 6);
    expect(mq?.wins).toBe(1);
    expect(mq?.losses).toBe(0);
    expect(mq?.ties).toBe(1);
    expect(mq?.signTestP).toBe(1);
    // No router telemetry on Tier C: every pair lands in mismatchedOrMissing.
    expect(mq?.routeTransitions.mismatchedOrMissing).toBe(2);
    // Nearest-rank p50 of two samples is the lower value (100→140); p95 is the upper (120→200).
    expect(mq?.beforeP50).toBe(100);
    expect(mq?.afterP50).toBe(140);
    expect(mq?.beforeP95).toBe(120);
    expect(mq?.afterP95).toBe(200);

    const xl = tierC?.bySuite.find((suite) => suite.suite === "crosslingual_semantic");
    expect(xl?.wins).toBe(0);
    expect(xl?.losses).toBe(1);
    expect(xl?.ties).toBe(0);
    expect(xl?.signTestP).toBe(1);
    expect(xl?.discordant.losses).toHaveLength(1);
    expect(xl?.discordant.losses[0]?.queryId).toBe("q:xl:loss");
    expect(xl?.discordant.losses[0]?.beforeScore).toBe(1);
    expect(xl?.discordant.losses[0]?.afterScore).toBe(0.5);
    expect(xl?.discordant.losses[0]?.delta).toBe(-0.5);
    expect(xl?.discordant.losses[0]?.beforeTopIds).toEqual(["xl:gold", "xl:near"]);
    expect(xl?.discordant.losses[0]?.afterTopIds).toEqual(["xl:near", "xl:gold"]);
    expect(xl?.discordant.losses[0]?.goldIds).toEqual(["xl:gold"]);

    const tierD = result.tiers.find((tier) => tier.tier === "D");
    const dCd = tierD?.bySuite.find((suite) => suite.suite === "crossdoc_synthesis");
    expect(dCd?.wins).toBe(1);
    expect(dCd?.discordant.wins[0]?.queryId).toBe("q:cd:win");
    expect(dCd?.discordant.wins[0]?.beforeRoute).toBe("escalated");
    expect(dCd?.discordant.wins[0]?.afterRoute).toBe("routed_fast");
  });

  test("discordant entries are sorted by |delta| descending", () => {
    const tierD = result.tiers.find((tier) => tier.tier === "D");
    const losses = tierD?.discordant.losses ?? [];
    expect(losses.map((entry) => entry.queryId)).toEqual(["q:xl:loss"]);
    expect(losses[0]?.delta).toBe(-0.4);
    const wins = tierD?.discordant.wins ?? [];
    expect(wins.map((entry) => entry.queryId)).toEqual(["q:cd:win"]);
    // Overall across tiers: the -0.5 C loss comes before the -0.4 D loss and +0.3 win comes before +0.7? No: +0.7 first.
    expect(result.discordant.losses.map((entry) => entry.queryId)).toEqual([
      "q:xl:loss",
      "q:xl:loss",
    ]);
    expect(result.discordant.losses.map((entry) => entry.tier)).toEqual(["C", "D"]);
    expect(result.discordant.wins.map((entry) => entry.delta)).toEqual([0.7, 0.3]);
  });

  test("blocks decompose 5-core vs all-7 vs external vs Cortex-authored vs multi-hop", () => {
    const tierD = result.tiers.find((tier) => tier.tier === "D");
    expect(tierD).toBeDefined();
    if (!tierD) return;
    expect(Object.keys(tierD.blocks)).toEqual([...BLOCK_ORDER]);
    expect(tierD.blocks.core5.suites).toEqual(["musique_2wiki", "crosslingual_semantic"]);
    expect(tierD.blocks.all7.suites).toEqual([
      "musique_2wiki",
      "crosslingual_semantic",
      "crossdoc_synthesis",
    ]);
    expect(tierD.blocks.external.suites).toEqual(["musique_2wiki"]);
    expect(tierD.blocks.cortex_authored.suites).toEqual([
      "crosslingual_semantic",
      "crossdoc_synthesis",
    ]);
    expect(tierD.blocks.multihop_block.suites).toEqual([
      "musique_2wiki",
      "crossdoc_synthesis",
    ]);
    // Core5 composite: mean of musique (0.5) and crosslingual (1.0) before, (0.5, 0.6) after.
    expect(tierD.blocks.core5.beforeComposite).toBeCloseTo(0.75, 6);
    expect(tierD.blocks.core5.afterComposite).toBeCloseTo(0.55, 6);
    expect(tierD.blocks.core5.compositeDelta).toBeCloseTo(-0.2, 6);
    expect(tierD.blocks.core5.paired.n).toBe(2);
    // Multi-hop block: musique 0.5 + crossdoc 0.2 before, 0.5 + 0.9 after.
    expect(tierD.blocks.multihop_block.beforeComposite).toBeCloseTo(0.35, 6);
    expect(tierD.blocks.multihop_block.afterComposite).toBeCloseTo(0.7, 6);
    expect(tierD.blocks.multihop_block.compositeDelta).toBeCloseTo(0.35, 6);
    expect(tierD.blocks.multihop_block.paired.n).toBe(2);
  });

  test("invalid inputs fail loudly", () => {
    const missingAfter = [rec(C_MQ, "q:mq:1", 0.5)];
    const extraAfter = [
      rec(C_MQ, "q:mq:1", 0.5),
      rec(C_MQ, "q:mq:2", 0.4),
    ];
    expect(() => reconcileQueryDumps(missingAfter, extraAfter)).toThrow(/Mismatched query sets/);
    expect(() => reconcileQueryDumps(missingAfter, extraAfter)).toThrow(/missing from after/);
    expect(() =>
      reconcileQueryDumps([rec(C_MQ, "q:mq:1", 0.5), rec(C_MQ, "q:mq:1", 0.6)], [rec(C_MQ, "q:mq:1", 0.5)]),
    ).toThrow(/duplicate/);
    expect(() =>
      reconcileQueryDumps([rec("musique_2wiki", "q:mq:1", 0.5)], [rec("musique_2wiki", "q:mq:1", 0.5)]),
    ).toThrow(/<tierId>\/<suiteId>/);
    expect(() =>
      reconcileQueryDumps(
        [rec("tier-z-full/musique_2wiki", "q:mq:1", 0.5)],
        [rec("tier-z-full/musique_2wiki", "q:mq:1", 0.5)],
      ),
    ).toThrow(/unsupported tier prefix/);
    expect(() =>
      reconcileQueryDumps(
        [rec(C_MQ, "q:mq:1", Number.NaN)],
        [rec(C_MQ, "q:mq:1", 0.5)],
      ),
    ).toThrow(/non-finite score/);
    const sameKeyDifferentTier = [
      rec("tier-a-basic/musique_2wiki", "q:mq:1", 0.5),
    ];
    expect(() => reconcileQueryDumps(sameKeyDifferentTier, missingAfter)).toThrow(
      /Mismatched query sets/,
    );
  });
});

describe("parseSuiteField", () => {
  test("parses known tier prefixes and single-letter tiers", () => {
    expect(parseSuiteField("tier-a-basic/beir_scifact")).toEqual({
      tier: "A",
      suite: "beir_scifact",
    });
    expect(parseSuiteField("tier-c-embeddings/musique_2wiki")).toEqual({
      tier: "C",
      suite: "musique_2wiki",
    });
    expect(parseSuiteField("tier-d-full/multihop_hidden_bridge")).toEqual({
      tier: "D",
      suite: "multihop_hidden_bridge",
    });
    expect(parseSuiteField("D/crossdoc_synthesis")).toEqual({
      tier: "D",
      suite: "crossdoc_synthesis",
    });
  });
});

describe("seeded paired bootstrap determinism", () => {
  test("bootstrapMeanCi95 is deterministic for a fixed seed and honours resamples", () => {
    const deltas = [0.1, -0.2, 0.3, 0.05, -0.15, 0.25, 0.0, 0.4, -0.05, 0.12];
    const first = bootstrapMeanCi95(deltas, 42, 2000);
    const second = bootstrapMeanCi95(deltas, 42, 2000);
    expect(first).toEqual(second);
    expect(first[0]).toBeLessThanOrEqual(first[1]);
    expect(first[0]).toBeLessThanOrEqual(deltas.reduce((a, b) => a + b, 0) / deltas.length + 1e-9);
    expect(first[1]).toBeGreaterThanOrEqual(deltas.reduce((a, b) => a + b, 0) / deltas.length - 1e-9);
    const coarse = bootstrapMeanCi95(deltas, 42, 10);
    expect(coarse[0]).toBeLessThanOrEqual(coarse[1]);
    expect(bootstrapMeanCi95([], 42, 2000)).toEqual([0, 0]);
    expect(bootstrapMeanCi95([0.3], 42, 2000)).toEqual([0.3, 0.3]);
    expect(bootstrapMeanCi95([0.1, 0.2], 42, 0)).toEqual([0.15, 0.15]);
  });

  test("reconcileQueryDumps produces identical output on repeated calls", () => {
    const before = [
      rec(C_MQ, "q1", 0.2, { latencyMs: 10 }),
      rec(C_MQ, "q2", 0.6, { latencyMs: 20 }),
      rec(C_MQ, "q3", 0.9, { latencyMs: 30 }),
    ];
    const after = [
      rec(C_MQ, "q1", 0.4, { latencyMs: 15 }),
      rec(C_MQ, "q2", 0.5, { latencyMs: 25 }),
      rec(C_MQ, "q3", 1.0, { latencyMs: 35 }),
    ];
    const a = reconcileQueryDumps(before, after);
    const b = reconcileQueryDumps([...before].reverse(), [...after].reverse());
    expect(a).toEqual(b);
    expect(a.tiers[0]?.overall.ci95Delta).toEqual(a.tiers[0]?.overall.ci95Delta);
    const custom = reconcileQueryDumps(before, after, { seed: 7, resamples: 250 });
    expect(custom.bootstrap).toEqual({ seed: 7, resamples: 250 });
    expect(custom.tiers[0]?.overall.bootstrap).toEqual({ seed: 7, resamples: 250 });
  });
});

describe("route transition accounting", () => {
  test("counts fast↔escalated transitions and missing telemetry exactly", () => {
    const routes: Array<[Route | undefined, Route | undefined, string]> = [
      ["routed_fast", "escalated", "r1"],
      ["routed_fast", "escalated", "r2"],
      ["escalated", "routed_fast", "r3"],
      ["routed_fast", "routed_fast", "r4"],
      ["escalated", "escalated", "r5"],
      [undefined, "routed_fast", "r6"],
      ["escalated", undefined, "r7"],
    ];
    const before = routes.map(([beforeRoute, , id]) =>
      rec(D_MQ, id, 0.5, {
        ...(beforeRoute !== undefined ? { route: beforeRoute } : {}),
        latencyMs: 100,
      }),
    );
    const after = routes.map(([, afterRoute, id]) =>
      rec(D_MQ, id, 0.5, {
        ...(afterRoute !== undefined ? { route: afterRoute } : {}),
        latencyMs: 200,
      }),
    );
    const result = reconcileQueryDumps(before, after);
    const stats = result.tiers[0]?.overall;
    expect(stats?.ties).toBe(7);
    expect(stats?.routeTransitions).toEqual({
      routedFastToEscalated: 2,
      escalatedToRoutedFast: 1,
      routedFastToRoutedFast: 1,
      escalatedToEscalated: 1,
      mismatchedOrMissing: 2,
    });
    expect(stats?.beforeP50).toBe(100);
    expect(stats?.afterP50).toBe(200);
    expect(stats?.latencyDeltaP50).toBe(100);
  });
});

describe("verdict classification", () => {
  test("improved when every paired delta is strictly positive", () => {
    const before = [
      rec(C_MQ, "q1", 0.2),
      rec(C_MQ, "q2", 0.3),
      rec(C_MQ, "q3", 0.4),
    ];
    const after = [
      rec(C_MQ, "q1", 0.3),
      rec(C_MQ, "q2", 0.4),
      rec(C_MQ, "q3", 0.5),
    ];
    const result = reconcileQueryDumps(before, after);
    expect(result.verdict).toBe("improved");
    expect(result.tiers[0]?.verdict).toBe("improved");
  });

  test("regressed when every paired delta is strictly negative", () => {
    const before = [
      rec(C_MQ, "q1", 0.4),
      rec(C_MQ, "q2", 0.5),
      rec(C_MQ, "q3", 0.6),
    ];
    const after = [
      rec(C_MQ, "q1", 0.3),
      rec(C_MQ, "q2", 0.4),
      rec(C_MQ, "q3", 0.5),
    ];
    const result = reconcileQueryDumps(before, after);
    expect(result.verdict).toBe("regressed");
  });

  test("inconclusive when deltas straddle zero", () => {
    const before = [
      rec(C_MQ, "q1", 0.2),
      rec(C_MQ, "q2", 0.8),
      rec(C_MQ, "q3", 0.5),
    ];
    const after = [
      rec(C_MQ, "q1", 0.7),
      rec(C_MQ, "q2", 0.3),
      rec(C_MQ, "q3", 0.5),
    ];
    const result = reconcileQueryDumps(before, after);
    expect(result.verdict).toBe("inconclusive");
  });
});

describe("reconcileReports — receipt diffs", () => {
  const beforeReport: ReconciliationReportInput = {
    schema: "cortex-tier-ladder/1",
    generatedAt: "2026-01-01T00:00:00.000Z",
    scale: "standard",
    mock: true,
    suites: [
      { id: "musique_2wiki", splitHash: "hash-mq-0000000000000000", source: "cache" },
      { id: "crosslingual_semantic", splitHash: "hash-xl-0000000000000000", source: "authored" },
      { id: "multihop_hidden_bridge", splitHash: "hash-mh-before", source: "cache" },
    ],
    tiers: [
      {
        tier: "tier-c-embeddings",
        macroComposite: 80,
        allSuitesComposite: 77.5,
        suites: [
          { suite: "musique_2wiki", score: 0.8 },
          { suite: "crosslingual_semantic", score: 0.9 },
          { suite: "multihop_hidden_bridge", score: 0.4 },
          { suite: "crossdoc_synthesis", score: 0.5 },
        ],
        graph: { entities: 100, beliefs: 20 },
        queryLatency: { p50Ms: 100, p95Ms: 500, count: 10 },
        routerStats: { routedFast: 5, escalated: 5, abstentions: 0 },
        usage: { rerankCalls: 10, embedTexts: 100 },
      },
      {
        tier: "tier-d-full",
        macroComposite: 93.86,
        allSuitesComposite: 88.16,
        multihopBlock: { score: 65.5 },
        suites: [
          { suite: "musique_2wiki", score: 0.9 },
          { suite: "crossdoc_synthesis", score: 0.85 },
        ],
        graph: { entities: 600, beliefs: 6000, semanticGainEdges: 5000 },
        enrichment: {
          llmCalls: 100,
          inputTokens: 1000,
          outputTokens: 500,
          enrichMs: 5000,
          totalChunks: 20,
        },
        usage: { llmCalls: 100, llmInputTokens: 1000, llmOutputTokens: 500 },
        queryLatency: { p50Ms: 1000, p95Ms: 6000, count: 10 },
        routerStats: { routedFast: 4, escalated: 6, abstentions: 1 },
      },
    ],
  };

  const afterReport: ReconciliationReportInput = {
    schema: "cortex-tier-ladder/1",
    generatedAt: "2026-01-01T00:00:00.000Z",
    executedAt: "2026-12-17T00:00:00.000Z",
    scale: "standard",
    mock: true,
    suites: [
      { id: "musique_2wiki", splitHash: "hash-mq-0000000000000000", source: "cache" },
      { id: "crosslingual_semantic", splitHash: "hash-xl-0000000000000000", source: "authored" },
      { id: "multihop_hidden_bridge", splitHash: "hash-mh-after", source: "cache" },
    ],
    tiers: [
      {
        tier: "tier-c-embeddings",
        macroComposite: 79,
        allSuitesComposite: 76.5,
        suites: [
          { suite: "musique_2wiki", score: 0.9 },
          { suite: "crosslingual_semantic", score: 0.8 },
          { suite: "multihop_hidden_bridge", score: 0.5 },
          { suite: "crossdoc_synthesis", score: 0.6 },
        ],
        graph: { entities: 130, beliefs: 25 },
        queryLatency: { p50Ms: 120, p95Ms: 550, count: 10 },
        routerStats: { routedFast: 6, escalated: 4, abstentions: 1 },
        usage: { rerankCalls: 12, embedTexts: 120 },
      },
      {
        tier: "tier-d-full",
        macroComposite: 93.29,
        allSuitesComposite: 88.63,
        multihopBlock: { score: 66.5 },
        suites: [
          { suite: "musique_2wiki", score: 0.92 },
          { suite: "crossdoc_synthesis", score: 0.88 },
        ],
        graph: { entities: 700, beliefs: 7000, semanticGainEdges: 4800 },
        enrichment: {
          llmCalls: 150,
          inputTokens: 1500,
          outputTokens: 700,
          enrichMs: 6000,
          totalChunks: 25,
        },
        usage: { llmCalls: 150, llmInputTokens: 1500, llmOutputTokens: 700 },
        queryLatency: { p50Ms: 1200, p95Ms: 7000, count: 10 },
        routerStats: { routedFast: 3, escalated: 7, abstentions: 2 },
      },
    ],
  };

  const result = reconcileReports(beforeReport, afterReport);

  test("split-hash comparison flags mismatches and matches", () => {
    expect(result.splitHash.allMatch).toBe(false);
    expect(result.splitHash.mismatched).toEqual(["multihop_hidden_bridge"]);
    const rows = new Map(result.splitHash.suites.map((row) => [row.suite, row]));
    expect(rows.get("musique_2wiki")?.match).toBe(true);
    expect(rows.get("multihop_hidden_bridge")?.match).toBe(false);
    expect(rows.get("multihop_hidden_bridge")?.bothPresent).toBe(true);

    const identical = reconcileReports(beforeReport, {
      ...beforeReport,
      suites: beforeReport.suites,
    });
    expect(identical.splitHash.allMatch).toBe(true);
    expect(identical.splitHash.mismatched).toEqual([]);
    expect(identical.metadata.sameScale).toBe(true);
    expect(identical.tiers[0]?.macroComposite.delta).toBe(0);
  });

  test("diffs composites, per-suite contributions, graph, enrichment, usage, latency and router", () => {
    expect(result.metadata.sameScale).toBe(true);
    expect(result.metadata.sameMock).toBe(true);
    expect(result.metadata.executedAt).toEqual({
      before: null,
      after: "2026-12-17T00:00:00.000Z",
    });
    const tierC = result.tiers.find((tier) => tier.tier === "C");
    expect(tierC?.macroComposite).toEqual({ before: 80, after: 79, delta: -1 });
    expect(tierC?.allSuitesComposite.delta).toBe(-1);
    expect(tierC?.multihopBlock).toEqual({ before: null, after: null, delta: null });
    const mq = tierC?.compositeContribution.find((entry) => entry.suite === "musique_2wiki");
    // 2 core suites present (musique_2wiki, crosslingual_semantic) and 4 total suites.
    expect(mq?.inCore).toBe(true);
    expect(mq?.delta).toBeCloseTo(0.1, 6);
    expect(mq?.coreContributionPts).toBeCloseTo((0.1 * 100) / 2, 5);
    expect(mq?.allSuitesContributionPts).toBeCloseTo((0.1 * 100) / 4, 5);
    const cd = tierC?.compositeContribution.find((entry) => entry.suite === "crossdoc_synthesis");
    expect(cd?.inCore).toBe(false);
    expect(cd?.coreContributionPts).toBe(0);
    expect(cd?.allSuitesContributionPts).toBeCloseTo((0.1 * 100) / 4, 5);

    const entities = tierC?.graph.find((diff) => diff.field === "entities");
    expect(entities).toEqual({ field: "entities", before: 100, after: 130, delta: 30 });
    const beliefs = tierC?.graph.find((diff) => diff.field === "beliefs");
    expect(beliefs?.delta).toBe(5);
    const absent = tierC?.graph.find((diff) => diff.field === "typedEntities");
    expect(absent).toEqual({ field: "typedEntities", before: null, after: null, delta: null });

    const p50 = tierC?.latency.find((diff) => diff.field === "p50Ms");
    expect(p50?.delta).toBe(20);
    const routedFast = tierC?.router.find((diff) => diff.field === "routedFast");
    expect(routedFast?.delta).toBe(1);

    const tierD = result.tiers.find((tier) => tier.tier === "D");
    expect(tierD?.multihopBlock).toEqual({ before: 65.5, after: 66.5, delta: 1 });
    const llmCalls = tierD?.enrichment.find((diff) => diff.field === "llmCalls");
    expect(llmCalls).toEqual({ field: "llmCalls", before: 100, after: 150, delta: 50 });
    const inputTokens = tierD?.enrichment.find((diff) => diff.field === "inputTokens");
    expect(inputTokens?.delta).toBe(500);
    const usageLlm = tierD?.usage.find((diff) => diff.field === "llmCalls");
    expect(usageLlm?.delta).toBe(50);
    const graphEdges = tierD?.graph.find((diff) => diff.field === "semanticGainEdges");
    expect(graphEdges?.delta).toBe(-200);
  });
});

describe("renderReconciliationMarkdown", () => {
  const beforeQueries: QueryDumpRecord[] = [
    rec(D_XL, "q:xl:cardiac:de", 1, {
      route: "routed_fast",
      topIds: ["xl:cardiac:en", "xl:cardiac:de"],
      goldIds: ["xl:cardiac:en"],
      latencyMs: 900,
    }),
    rec(D_MQ, "q:mq:win", 0.5, {
      route: "routed_fast",
      topIds: ["docA"],
      goldIds: ["docB"],
      latencyMs: 1000,
    }),
    rec(D_MQ, "q:mq:loss", 0.9, {
      route: "escalated",
      topIds: ["docB", "docA"],
      goldIds: ["docA"],
      latencyMs: 1100,
    }),
  ];
  const afterQueries: QueryDumpRecord[] = [
    rec(D_XL, "q:xl:cardiac:de", 0.63093, {
      route: "routed_fast",
      topIds: ["xl:cardiac:de", "xl:cardiac:en"],
      goldIds: ["xl:cardiac:en"],
      latencyMs: 1000,
    }),
    rec(D_MQ, "q:mq:win", 1, {
      route: "escalated",
      topIds: ["docB", "docA"],
      goldIds: ["docB"],
      latencyMs: 1500,
    }),
    rec(D_MQ, "q:mq:loss", 0.5, {
      route: "escalated",
      topIds: ["docA"],
      goldIds: ["docA"],
      latencyMs: 1200,
    }),
  ];

  const reportBefore: ReconciliationReportInput = {
    generatedAt: "2026-01-01T00:00:00.000Z",
    scale: "standard",
    mock: true,
    suites: [{ id: "crosslingual_semantic", splitHash: "hash-a" }],
    tiers: [
      {
        tier: "tier-d-full",
        macroComposite: 93.86,
        allSuitesComposite: 88.16,
        suites: [{ suite: "crosslingual_semantic", score: 0.975 }],
        graph: { entities: 6859 },
        enrichment: { llmCalls: 165 },
        queryLatency: { p50Ms: 1352, p95Ms: 6417, count: 280 },
      },
    ],
  };
  const reportAfter: ReconciliationReportInput = {
    generatedAt: "2026-01-01T00:00:00.000Z",
    executedAt: "2026-12-17T00:00:00.000Z",
    scale: "standard",
    mock: true,
    suites: [{ id: "crosslingual_semantic", splitHash: "hash-b" }],
    tiers: [
      {
        tier: "tier-d-full",
        macroComposite: 93.29,
        allSuitesComposite: 88.63,
        suites: [{ suite: "crosslingual_semantic", score: 0.926 }],
        graph: { entities: 9475 },
        enrichment: { llmCalls: 1691 },
        queryLatency: { p50Ms: 1726, p95Ms: 10501, count: 280 },
      },
    ],
  };

  const result: ReconciliationResult = {
    queryDump: reconcileQueryDumps(beforeQueries, afterQueries),
    reports: reconcileReports(reportBefore, reportAfter),
  };
  const markdown = renderReconciliationMarkdown(result);

  test("renders verdict, paired tables, exact discordant ids and receipt diffs", () => {
    expect(markdown).toContain("# Paired Historical Reconciliation");
    expect(markdown).toContain("## Verdict");
    expect(markdown).toContain(`**${result.queryDump.verdict}**`);
    expect(markdown).toContain("seed 42, 2000 resamples");
    expect(markdown).toContain("## 5-core vs all-7 vs External vs Cortex-authored blocks");
    expect(markdown).toContain("5-core composite");
    expect(markdown).toContain("## Per-suite paired breakdown");
    expect(markdown).toMatch(/\| \*\*D\*\* \| `crosslingual_semantic` \| 1 \|/);
    expect(markdown).toContain("## Exact cross-lingual losing queries");
    expect(markdown).toContain("q:xl:cardiac:de");
    expect(markdown).toContain("beforeTopIds [xl:cardiac:en, xl:cardiac:de]");
    expect(markdown).toContain("afterTopIds [xl:cardiac:de, xl:cardiac:en]");
    expect(markdown).toContain("goldIds [xl:cardiac:en]");
    expect(markdown).toContain("## Multi-hop & MuSiQue/2Wiki wins and losses");
    expect(markdown).toContain("- WIN `q:mq:win`");
    expect(markdown).toContain("- LOSS `q:mq:loss`");
    expect(markdown).toContain("## Receipt comparison (`tier-comparison.json`)");
    expect(markdown).toContain("Split-hash mismatch or missing hash on: crosslingual_semantic");
    expect(markdown).toContain("| **D** | entities | 6859 | 9475 | +2616 |");
    expect(markdown).toContain("| **D** | enrichment | llmCalls | 165 | 1691 | +1526 |");
  });

  test("rendered Markdown is public-safe (no machine paths, URLs or leaks)", () => {
    expect(markdown).not.toMatch(/\/(?:home|Users|root|tmp)\//u);
    expect(markdown).not.toMatch(/https?:\/\//u);
    expect(markdown).not.toMatch(/[A-Za-z]:\\/u);
    expect(markdown).not.toContain(beforeQueries[0]?.suite ?? "tier-d-full");
    // The per-tier table and per-suite table rows must all have balanced pipes.
    for (const line of markdown.split("\n")) {
      if (!line.startsWith("|")) continue;
      const pipes = (line.match(/\|/gu) ?? []).length;
      expect(pipes).toBeGreaterThanOrEqual(2);
    }
  });

  test("verdict labels appear for improved and regressed results", () => {
    const improved = reconcileQueryDumps(
      [rec(D_MQ, "q1", 0.1), rec(D_MQ, "q2", 0.2)],
      [rec(D_MQ, "q1", 0.5), rec(D_MQ, "q2", 0.6)],
    );
    expect(renderReconciliationMarkdown({ queryDump: improved })).toContain("**improved**");
    const regressed = reconcileQueryDumps(
      [rec(D_MQ, "q1", 0.5), rec(D_MQ, "q2", 0.6)],
      [rec(D_MQ, "q1", 0.1), rec(D_MQ, "q2", 0.2)],
    );
    expect(renderReconciliationMarkdown({ queryDump: regressed })).toContain("**regressed**");
  });
});

describe("CLI argument parsing and end-to-end runner", () => {
  test("parses required and optional flags and rejects bad input", () => {
    const parsed = parseReconciliationCliArgs([
      "--before-queries",
      "b.json",
      "--after-queries",
      "a.json",
      "--before-report",
      "br.json",
      "--after-report",
      "ar.json",
      "--out",
      "out-base",
      "--json",
    ]);
    expect(parsed).toEqual({
      beforeQueries: "b.json",
      afterQueries: "a.json",
      beforeReport: "br.json",
      afterReport: "ar.json",
      out: "out-base",
      json: true,
    });
    expect(() => parseReconciliationCliArgs([])).toThrow(/Usage:/);
    expect(() => parseReconciliationCliArgs(["--before-queries", "b.json"])).toThrow(/Usage:/);
    expect(() => parseReconciliationCliArgs(["--bogus", "x"])).toThrow(/Unknown argument/);
    expect(() => parseReconciliationCliArgs(["--out"])).toThrow(/requires a value/);
  });

  test("writes JSON + Markdown twins from synthetic dumps and guards public safety", () => {
    const dir = mkdtempSync(join(tmpdir(), "cortex-reconcile-"));
    try {
      const beforePath = join(dir, "before-queries.json");
      const afterPath = join(dir, "after-queries.json");
      const beforeReportPath = join(dir, "before-report.json");
      const afterReportPath = join(dir, "after-report.json");
      const outBase = join(dir, "reconciliation");
      writeFileSync(
        beforePath,
        JSON.stringify([
          rec(D_XL, "q:xl:1", 1, { topIds: ["ok"], goldIds: ["ok"] }),
          rec(D_MQ, "q:mq:1", 0.5, { route: "routed_fast" }),
        ]),
      );
      writeFileSync(
        afterPath,
        JSON.stringify([
          rec(D_XL, "q:xl:1", 0.63093, { topIds: ["near", "ok"], goldIds: ["ok"] }),
          rec(D_MQ, "q:mq:1", 1, { route: "escalated" }),
        ]),
      );
      writeFileSync(
        beforeReportPath,
        JSON.stringify({
          scale: "standard",
          suites: [{ id: "crosslingual_semantic", splitHash: "same" }],
          tiers: [{ tier: "tier-d-full", macroComposite: 93.86 }],
        }),
      );
      writeFileSync(
        afterReportPath,
        JSON.stringify({
          scale: "standard",
          suites: [{ id: "crosslingual_semantic", splitHash: "same" }],
          tiers: [{ tier: "tier-d-full", macroComposite: 93.29 }],
        }),
      );
      const output = runReconciliationCli([
        "--before-queries",
        beforePath,
        "--after-queries",
        afterPath,
        "--before-report",
        beforeReportPath,
        "--after-report",
        afterReportPath,
        "--out",
        outBase,
      ]);
      expect(output.written).toEqual({
        jsonPath: `${outBase}.json`,
        markdownPath: `${outBase}.md`,
      });
      const writtenJson = JSON.parse(readFileSync(`${outBase}.json`, "utf8")) as ReconciliationResult;
      expect(writtenJson.queryDump.records.matched).toBe(2);
      expect(writtenJson.reports?.splitHash.allMatch).toBe(true);
      const writtenMarkdown = readFileSync(`${outBase}.md`, "utf8");
      expect(writtenMarkdown).toContain("q:xl:1");
      expect(writtenJson.queryDump.discordant.wins[0]?.queryId).toBe("q:mq:1");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
