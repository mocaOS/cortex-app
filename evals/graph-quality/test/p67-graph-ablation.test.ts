import { beforeAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import {
  DEFAULT_EDGE_SHUFFLE_SEED,
  DEFAULT_PACKING_MAX_TOKENS,
  FIXTURE_CORPUS_ID,
  GRAPH_ABLATION_ARMS,
  GRAPH_ABLATION_RESAMPLES,
  GRAPH_ABLATION_SCHEMA,
  GRAPH_ABLATION_SEED,
  PACKING_TOP_K,
  QUALITY_METRIC_KEYS,
  SINGLE_HOP_REGRESSION_LIMIT,
  createFixtureAblationCorpus,
  evaluateGraphAblationCorpus,
  getArmSummary,
  getComparison,
  renderGraphAblationReport,
  runGraphAblationEvaluation,
  shuffleEdgesDegreePreserving,
  type GraphAblationCorpus,
  type GraphAblationCorpusRunner,
  type GraphAblationEdge,
  type GraphAblationReport,
  type GraphAblationTaskOutcome,
} from "../src/p67-graph-ablation.ts";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");

let report: GraphAblationReport;

beforeAll(async () => {
  report = await runGraphAblationEvaluation();
});

function inOutDegrees(
  edges: readonly GraphAblationEdge[],
): Record<string, { out: number; in: number }> {
  const map = new Map<string, { out: number; in: number }>();
  for (const edge of edges) {
    for (const id of [edge.source, edge.target]) {
      if (!map.has(id)) map.set(id, { out: 0, in: 0 });
    }
    const source = map.get(edge.source);
    const target = map.get(edge.target);
    if (source) source.out += 1;
    if (target) target.in += 1;
  }
  return Object.fromEntries(
    [...map.entries()]
      .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
      .map(([id, value]) => [id, value]),
  );
}

function multiHopOutcomes(
  source: GraphAblationReport,
  arm: string,
): GraphAblationTaskOutcome[] {
  const summary = source.arms.find((entry) => entry.arm === arm);
  return (summary?.outcomes ?? []).filter((outcome) => outcome.family === "multi_hop");
}

function singleHopOutcomes(
  source: GraphAblationReport,
  arm: string,
): GraphAblationTaskOutcome[] {
  const summary = source.arms.find((entry) => entry.arm === arm);
  return (summary?.outcomes ?? []).filter((outcome) => outcome.family === "single_hop");
}

function qualitySignature(source: GraphAblationReport): unknown {
  return {
    corpus: source.corpus,
    packingMaxTokens: source.packingMaxTokens,
    seed: source.seed,
    resamples: source.resamples,
    edgeShuffleSeed: source.edgeShuffleSeed,
    arms: source.arms.map((arm) => ({
      arm: arm.arm,
      tasks: arm.tasks,
      allSupport5: arm.allSupport5,
      supportRecall5: arm.supportRecall5,
      ndcg10: arm.ndcg10,
      completePackedSupportRate: arm.completePackedSupportRate,
      byFamily: {
        multi_hop: {
          tasks: arm.byFamily.multi_hop.tasks,
          allSupport5: arm.byFamily.multi_hop.allSupport5,
          supportRecall5: arm.byFamily.multi_hop.supportRecall5,
          ndcg10: arm.byFamily.multi_hop.ndcg10,
          completePackedSupportRate:
            arm.byFamily.multi_hop.completePackedSupportRate,
        },
        single_hop: {
          tasks: arm.byFamily.single_hop.tasks,
          allSupport5: arm.byFamily.single_hop.allSupport5,
          supportRecall5: arm.byFamily.single_hop.supportRecall5,
          ndcg10: arm.byFamily.single_hop.ndcg10,
          completePackedSupportRate:
            arm.byFamily.single_hop.completePackedSupportRate,
        },
      },
      outcomes: arm.outcomes.map((outcome) => ({
        taskId: outcome.taskId,
        arm: outcome.arm,
        family: outcome.family,
        split: outcome.split,
        hopDepth: outcome.hopDepth,
        ranking: outcome.ranking,
        allSupport5: outcome.allSupport5,
        supportRecall5: outcome.supportRecall5,
        ndcg10: outcome.ndcg10,
        completePackedSupport: outcome.completePackedSupport,
      })),
    })),
    comparisons: source.comparisons.map((comparison) => ({
      id: comparison.id,
      baselineArm: comparison.baselineArm,
      candidateArm: comparison.candidateArm,
      slice: comparison.slice,
      n: comparison.n,
      metrics: comparison.metrics,
    })),
    gate: source.gate,
  };
}

describe("p67 graph ablation — deterministic fixture corpus", () => {
  test("contains unseen 2/3/4-hop tasks and single-hop controls with cited gold facts", () => {
    const corpus = createFixtureAblationCorpus();
    expect(corpus.id).toBe(FIXTURE_CORPUS_ID);
    expect(createFixtureAblationCorpus()).toEqual(corpus);
    expect(corpus.documents).toHaveLength(66);
    expect(corpus.edges).toHaveLength(42);
    expect(corpus.edges.filter((edge) => edge.bridge)).toHaveLength(12);
    expect(corpus.tasks).toHaveLength(12);

    const multi = corpus.tasks.filter((task) => task.family === "multi_hop");
    const single = corpus.tasks.filter((task) => task.family === "single_hop");
    expect(multi).toHaveLength(6);
    expect(single).toHaveLength(6);
    expect(multi.filter((task) => task.hopDepth === 2)).toHaveLength(2);
    expect(multi.filter((task) => task.hopDepth === 3)).toHaveLength(2);
    expect(multi.filter((task) => task.hopDepth === 4)).toHaveLength(2);
    expect(multi.every((task) => task.split === "unseen")).toBe(true);
    expect(multi.every((task) => task.hopDepth === task.requiredSupportIds.length)).toBe(
      true,
    );
    expect(single.every((task) => task.hopDepth === 1)).toBe(true);
    expect(single.every((task) => task.requiredSupportIds.length === 1)).toBe(true);

    const docIds = new Set(corpus.documents.map((doc) => doc.id));
    expect(docIds.size).toBe(corpus.documents.length);
    for (const edge of corpus.edges) {
      expect(docIds.has(edge.source)).toBe(true);
      expect(docIds.has(edge.target)).toBe(true);
      expect(edge.source).not.toBe(edge.target);
    }

    const docsById = new Map(corpus.documents.map((doc) => [doc.id, doc]));
    for (const task of corpus.tasks) {
      for (const supportId of task.requiredSupportIds) {
        const doc = docsById.get(supportId);
        expect(doc).toBeDefined();
        const fact = task.requiredFacts?.[supportId];
        expect(fact).toBeDefined();
        expect(doc?.citation).toBeDefined();
        expect(doc?.citation).toContain(fact as string);
        expect(doc?.content).toContain(fact as string);
        // The fact sits beyond the 400-char head-truncation window, so packing
        // must preserve it deliberately rather than by prefix luck.
        expect(doc?.content.slice(0, 400)).not.toContain(fact as string);
      }
    }
  });

  test("2-cycle shuffle fallback emits zero self-loops with exact degrees", () => {
    const edges: GraphAblationEdge[] = [
      { source: "a", target: "b", predicate: "LINKS", bridge: true, weight: 0.9 },
      { source: "b", target: "a", predicate: "REVERSE", bridge: false, weight: 0.4 },
    ];
    for (const seed of [42, 0, 1, 7]) {
      const shuffled = shuffleEdgesDegreePreserving(edges, seed);
      expect(shuffled).toHaveLength(edges.length);
      expect(inOutDegrees(shuffled)).toEqual(inOutDegrees(edges));
      for (const edge of shuffled) {
        expect(edge.source).not.toBe(edge.target);
      }
      const directedKeys = shuffled.map((edge) =>
        `${edge.source}|${edge.target}`,
      );
      expect(new Set(directedKeys).size).toBe(directedKeys.length);
      expect(shuffled.map((edge) => edge.predicate).sort()).toEqual([
        "LINKS",
        "REVERSE",
      ]);
      expect(shuffled.map((edge) => edge.weight ?? 1).sort()).toEqual([0.4, 0.9]);
    }
  });

  test("degree-preserving fixed-seed edge shuffle keeps exact in/out degrees and labels", () => {
    const corpus = createFixtureAblationCorpus();
    const original = corpus.edges;
    const shuffled = shuffleEdgesDegreePreserving(original, DEFAULT_EDGE_SHUFFLE_SEED);
    const again = shuffleEdgesDegreePreserving(original, DEFAULT_EDGE_SHUFFLE_SEED);
    expect(shuffled).toEqual(again);
    expect(shuffled).not.toEqual(original);
    expect(shuffled).toHaveLength(original.length);
    expect(inOutDegrees(shuffled)).toEqual(inOutDegrees(original));
    expect(shuffled.filter((edge) => edge.bridge)).toHaveLength(
      original.filter((edge) => edge.bridge).length,
    );
    expect(shuffled.map((edge) => edge.predicate).sort()).toEqual(
      original.map((edge) => edge.predicate).sort(),
    );
    expect(shuffled.map((edge) => edge.weight ?? 1).sort()).toEqual(
      original.map((edge) => edge.weight ?? 1).sort(),
    );
    const keys = shuffled.map((edge) =>
      edge.source < edge.target
        ? `${edge.source}|${edge.target}`
        : `${edge.target}|${edge.source}`,
    );
    expect(new Set(keys).size).toBe(keys.length);
    for (const edge of shuffled) expect(edge.source).not.toBe(edge.target);

    const otherSeed = shuffleEdgesDegreePreserving(
      original,
      DEFAULT_EDGE_SHUFFLE_SEED + 1,
    );
    expect(otherSeed).not.toEqual(shuffled);
    expect(inOutDegrees(otherSeed)).toEqual(inOutDegrees(original));
  });
});

describe("p67 graph ablation — six controlled arms and paired metrics", () => {
  test("evaluates exactly the six controlled arms on the same corpus with valid ranges", () => {
    expect(report.schema).toBe(GRAPH_ABLATION_SCHEMA);
    expect(report.seed).toBe(GRAPH_ABLATION_SEED);
    expect(report.seed).toBe(42);
    expect(report.resamples).toBe(GRAPH_ABLATION_RESAMPLES);
    expect(report.resamples).toBe(2000);
    expect(report.edgeShuffleSeed).toBe(42);
    expect(report.packingMaxTokens).toBe(DEFAULT_PACKING_MAX_TOKENS);
    expect(report.arms.map((arm) => arm.arm)).toEqual([...GRAPH_ABLATION_ARMS]);
    expect([...GRAPH_ABLATION_ARMS]).toEqual([
      "lexical_only",
      "hybrid_graph_off",
      "graph_on",
      "shuffled_edges",
      "removed_bridge_edges",
      "same_pool_pointwise",
    ]);
    expect(report.corpus).toEqual({
      id: FIXTURE_CORPUS_ID,
      documents: 66,
      edges: 42,
      bridgeEdges: 12,
      tasks: 12,
      multiHopTasks: 6,
      multiHopUnseenTasks: 6,
      singleHopTasks: 6,
      hopDepthCounts: { "1": 6, "2": 2, "3": 2, "4": 2 },
    });

    for (const arm of report.arms) {
      expect(arm.tasks).toBe(12);
      expect(arm.outcomes).toHaveLength(12);
      expect(arm.byFamily.multi_hop.tasks).toBe(6);
      expect(arm.byFamily.single_hop.tasks).toBe(6);
      for (const metric of [
        arm.allSupport5,
        arm.supportRecall5,
        arm.ndcg10,
        arm.completePackedSupportRate,
        arm.byFamily.multi_hop.allSupport5,
        arm.byFamily.single_hop.allSupport5,
      ]) {
        expect(metric).toBeGreaterThanOrEqual(0);
        expect(metric).toBeLessThanOrEqual(1);
      }
      expect(arm.p95Ms).toBeGreaterThanOrEqual(0);
      expect(arm.meanMs).toBeGreaterThanOrEqual(0);
      for (const outcome of arm.outcomes) {
        expect(outcome.arm).toBe(arm.arm);
        expect(outcome.ranking.length).toBeGreaterThan(0);
        expect(outcome.ranking.length).toBeLessThanOrEqual(10);
        expect(new Set(outcome.ranking).size).toBe(outcome.ranking.length);
        expect([0, 1]).toContain(outcome.allSupport5);
        expect([0, 1]).toContain(outcome.completePackedSupport);
        expect(outcome.supportRecall5).toBeGreaterThanOrEqual(0);
        expect(outcome.supportRecall5).toBeLessThanOrEqual(1);
        expect(outcome.ndcg10).toBeGreaterThanOrEqual(0);
        expect(outcome.ndcg10).toBeLessThanOrEqual(1);
        expect(outcome.latencyMs).toBeGreaterThanOrEqual(0);
      }
    }
  });

  test("graph_on recovers complete multi-hop support while lexical, hybrid, shuffled, removed-bridge and same-pool arms fail", () => {
    for (const arm of [
      "lexical_only",
      "hybrid_graph_off",
      "shuffled_edges",
      "removed_bridge_edges",
      "same_pool_pointwise",
    ]) {
      const outcomes = multiHopOutcomes(report, arm);
      expect(outcomes).toHaveLength(6);
      for (const outcome of outcomes) {
        expect(outcome.allSupport5).toBe(0);
        expect(outcome.completePackedSupport).toBe(0);
        expect(outcome.supportRecall5).toBeLessThanOrEqual(0.5);
        expect(outcome.ndcg10).toBeLessThan(1);
      }
    }

    const graphMulti = multiHopOutcomes(report, "graph_on");
    expect(graphMulti).toHaveLength(6);
    for (const outcome of graphMulti) {
      expect(outcome.allSupport5).toBe(1);
      expect(outcome.supportRecall5).toBe(1);
      expect(outcome.ndcg10).toBeCloseTo(1, 6);
      expect(outcome.completePackedSupport).toBe(1);
    }

    // Single-hop controls are easy for all arms; graph_on adds no regression.
    for (const arm of ["hybrid_graph_off", "graph_on"]) {
      const outcomes = singleHopOutcomes(report, arm);
      expect(outcomes).toHaveLength(6);
      for (const outcome of outcomes) {
        expect(outcome.allSupport5).toBe(1);
        expect(outcome.supportRecall5).toBe(1);
        expect(outcome.completePackedSupport).toBe(1);
      }
    }
  });

  test("paired bootstrap comparisons use seed 42 and 2000 resamples with positive multi-hop CIs", () => {
    const requiredIds = [
      "graph_on_vs_hybrid_graph_off",
      "graph_on_vs_shuffled_edges",
      "graph_on_vs_hybrid_graph_off_single_hop",
    ];
    for (const id of requiredIds) {
      const comparison = getComparison(report, id);
      expect(comparison, id).toBeDefined();
      expect(comparison?.slice).toBe(
        id.endsWith("single_hop") ? "single_hop" : "multi_hop_unseen",
      );
      expect(comparison?.n).toBe(6);
      expect(comparison?.baselineArm).not.toBe(comparison?.candidateArm);
      expect(Object.keys(comparison?.metrics ?? {}).sort()).toEqual(
        [...QUALITY_METRIC_KEYS].sort(),
      );
      for (const metricKey of QUALITY_METRIC_KEYS) {
        const delta = comparison?.metrics[metricKey];
        expect(delta, `${id}/${metricKey}`).toBeDefined();
        expect(delta?.metric).toBe(metricKey);
        expect(delta?.baselineArm).toBe(comparison?.baselineArm);
        expect(delta?.candidateArm).toBe(comparison?.candidateArm);
        expect(delta?.seed).toBe(42);
        expect(delta?.resamples).toBe(2000);
        expect(delta?.n).toBe(6);
        expect(delta?.ci95Delta).toHaveLength(2);
        expect(delta?.ci95Delta[0]).toBeLessThanOrEqual(delta?.ci95Delta[1] as number);
        expect((delta?.wins ?? 0) + (delta?.losses ?? 0) + (delta?.ties ?? 0)).toBe(6);
        expect(delta?.signTestP).toBeGreaterThanOrEqual(0);
        expect(delta?.signTestP).toBeLessThanOrEqual(1);
        expect(delta?.lowSampleWarning).toBe(true);
        expect(["improved", "regressed", "inconclusive"]).toContain(
          delta?.verdict as string,
        );
      }
      const latency = comparison?.latency;
      expect(latency?.baselineP95Ms).toBeGreaterThanOrEqual(0);
      expect(latency?.candidateP95Ms).toBeGreaterThanOrEqual(0);
      expect(latency?.incrementalP95Ms).toBe(
        Number(
          (
            (latency?.candidateP95Ms ?? 0) - (latency?.baselineP95Ms ?? 0)
          ).toFixed(6),
        ),
      );
      expect(latency?.ci95Delta[0]).toBeLessThanOrEqual(latency?.ci95Delta[1] as number);
      expect(latency?.seed).toBe(42);
      expect(latency?.resamples).toBe(2000);
    }

    const graphVsHybrid = getComparison(report, "graph_on_vs_hybrid_graph_off");
    expect(graphVsHybrid?.candidateArm).toBe("graph_on");
    expect(graphVsHybrid?.baselineArm).toBe("hybrid_graph_off");
    const multiAllSupport = graphVsHybrid?.metrics.allSupport5;
    expect(multiAllSupport?.beforeMean).toBe(0);
    expect(multiAllSupport?.afterMean).toBe(1);
    expect(multiAllSupport?.meanDelta).toBe(1);
    expect(multiAllSupport?.ci95Delta).toEqual([1, 1]);
    expect(multiAllSupport?.ci95Delta[0]).toBeGreaterThan(0);
    expect(multiAllSupport?.verdict).toBe("improved");
    expect(graphVsHybrid?.metrics.supportRecall5.meanDelta).toBeGreaterThan(0);
    expect(graphVsHybrid?.metrics.supportRecall5.ci95Delta[0]).toBeGreaterThan(0);
    expect(graphVsHybrid?.metrics.ndcg10.meanDelta).toBeGreaterThan(0);
    expect(graphVsHybrid?.metrics.ndcg10.ci95Delta[0]).toBeGreaterThan(0);
    expect(graphVsHybrid?.metrics.completePackedSupportRate.meanDelta).toBe(1);
    expect(graphVsHybrid?.metrics.completePackedSupportRate.ci95Delta[0]).toBeGreaterThan(0);

    const graphVsShuffled = getComparison(report, "graph_on_vs_shuffled_edges");
    expect(graphVsShuffled?.candidateArm).toBe("graph_on");
    expect(graphVsShuffled?.baselineArm).toBe("shuffled_edges");
    expect(graphVsShuffled?.metrics.allSupport5.meanDelta).toBe(1);
    expect(graphVsShuffled?.metrics.allSupport5.ci95Delta).toEqual([1, 1]);
    expect(graphVsShuffled?.metrics.allSupport5.ci95Delta[0]).toBeGreaterThan(0);
    expect(graphVsShuffled?.metrics.completePackedSupportRate.meanDelta).toBe(1);

    const singleHop = getComparison(report, "graph_on_vs_hybrid_graph_off_single_hop");
    expect(singleHop?.metrics.allSupport5.meanDelta).toBe(0);
    expect(singleHop?.metrics.allSupport5.ci95Delta).toEqual([0, 0]);
    expect(singleHop?.metrics.supportRecall5.meanDelta).toBe(0);
    expect(singleHop?.metrics.ndcg10.meanDelta).toBe(0);
    expect(singleHop?.metrics.completePackedSupportRate.meanDelta).toBe(0);
    expect(singleHop?.metrics.allSupport5.meanDelta).toBeGreaterThanOrEqual(
      -SINGLE_HOP_REGRESSION_LIMIT,
    );

    for (const id of [
      "graph_on_vs_removed_bridge_edges",
      "graph_on_vs_same_pool_pointwise",
    ]) {
      const comparison = getComparison(report, id);
      expect(comparison?.metrics.allSupport5.meanDelta).toBe(1);
      expect(comparison?.metrics.allSupport5.ci95Delta[0]).toBeGreaterThan(0);
      expect(comparison?.metrics.allSupport5.verdict).toBe("improved");
    }
  });

  test("gate passes every check and renders a complete report", () => {
    expect(report.gate.passed).toBe(true);
    expect(report.allGatesPass).toBe(true);
    expect(report.gate.failedChecks).toEqual([]);
    expect(report.gate.reasons).toEqual([]);
    const checkIds = report.gate.checks.map((check) => check.id);
    expect(checkIds).toEqual([
      "multi_hop_graph_on_beats_hybrid_graph_off",
      "multi_hop_graph_on_beats_shuffled_edges",
      "single_hop_no_regression_over_1pp",
      "multi_hop_removed_bridge_edges_hurt",
      "multi_hop_same_pool_pointwise_hurt",
      "graph_on_source_bound_traversal_verified",
    ]);
    for (const check of report.gate.checks) {
      expect(check.passed, check.id).toBe(true);
      expect(check.reason.length).toBeGreaterThan(0);
      expect(check.ci95Delta).toHaveLength(2);
    }
    expect(report.gate.checks[0]?.observed).toBeGreaterThan(0);
    expect(report.gate.checks[1]?.observed).toBeGreaterThan(0);
    expect(report.gate.checks[2]?.observed).toBe(0);
    expect(report.gate.checks[2]?.threshold).toBeCloseTo(-0.01, 10);

    const rendered = renderGraphAblationReport(report);
    expect(rendered).toContain("Cortex counterfactual graph-contribution evaluator");
    for (const arm of GRAPH_ABLATION_ARMS) expect(rendered).toContain(arm);
    for (const id of [
      "graph_on_vs_hybrid_graph_off",
      "graph_on_vs_shuffled_edges",
      "graph_on_vs_hybrid_graph_off_single_hop",
    ]) {
      expect(rendered).toContain(id);
    }
    expect(rendered).toContain("incrementalP95Ms");
    expect(rendered).toContain("verdict: all graph-ablation gates pass");
  });

  test("packing genuinely matters: tight budget keeps graph_on AllSupport@5 but loses complete packed citations", () => {
    const tight = evaluateGraphAblationCorpus(createFixtureAblationCorpus(), {
      packingMaxTokens: 64,
    });
    const arm = getArmSummary(tight, "graph_on");
    expect(arm?.byFamily.multi_hop.allSupport5).toBe(1);
    expect(arm?.byFamily.multi_hop.completePackedSupportRate).toBe(0);
    expect(tight.packingMaxTokens).toBe(64);
    // Default packing preserves graph_on's complete multi-hop support
    // (delta +1); the tight budget collapses both arms to 0 packing rate,
    // proving complete cited support is measured after packing, not equated
    // with top-5 membership.
    const defaultDelta = getComparison(
      report,
      "graph_on_vs_hybrid_graph_off",
    )?.metrics.completePackedSupportRate.meanDelta;
    expect(defaultDelta).toBe(1);
    expect(
      getComparison(tight, "graph_on_vs_hybrid_graph_off")?.metrics
        .completePackedSupportRate.meanDelta,
    ).toBe(0);
  });
});

describe("p67 graph ablation — pluggable runner, broken graphs and regression gates", () => {
  test("pluggable corpus runner loads the corpus and reports its id", async () => {
    const corpus = createFixtureAblationCorpus();
    let loads = 0;
    const runner: GraphAblationCorpusRunner = {
      id: "fixture-runner",
      description: "test runner",
      load: async () => {
        loads += 1;
        return corpus;
      },
    };
    const viaRunner = await runGraphAblationEvaluation({ runner });
    expect(loads).toBe(1);
    expect(viaRunner.corpus.id).toBe(FIXTURE_CORPUS_ID);
    expect(viaRunner.gate.passed).toBe(true);
    expect(viaRunner.arms.map((arm) => arm.arm)).toEqual([...GRAPH_ABLATION_ARMS]);

    await expect(
      runGraphAblationEvaluation({ corpus, runner }),
    ).rejects.toThrow(/either corpus or runner/);
  });

  test("a shuffled/broken corpus graph fails the gate cleanly without throwing", async () => {
    const corpus = createFixtureAblationCorpus();
    const shuffledCorpus: GraphAblationCorpus = {
      ...corpus,
      id: "broken-shuffled-graph",
      edges: shuffleEdgesDegreePreserving(corpus.edges, 7),
    };
    let brokenReport: GraphAblationReport | undefined;
    expect(() => {
      brokenReport = evaluateGraphAblationCorpus(shuffledCorpus);
    }).not.toThrow();
    expect(brokenReport).toBeDefined();
    expect(brokenReport?.allGatesPass).toBe(false);
    expect(brokenReport?.gate.passed).toBe(false);
    expect(brokenReport?.gate.failedChecks).toContain(
      "multi_hop_graph_on_beats_hybrid_graph_off",
    );
    expect(brokenReport?.gate.failedChecks).toContain(
      "multi_hop_graph_on_beats_shuffled_edges",
    );
    expect(brokenReport?.gate.reasons.length ?? 0).toBeGreaterThan(0);
    expect(
      getArmSummary(brokenReport as GraphAblationReport, "graph_on")?.byFamily
        .multi_hop.allSupport5,
    ).toBe(0);

    const brokenRunner: GraphAblationCorpusRunner = {
      id: "broken-runner",
      load: () => shuffledCorpus,
    };
    const fromBrokenRunner = await runGraphAblationEvaluation({
      runner: brokenRunner,
    });
    expect(fromBrokenRunner.gate.passed).toBe(false);

    const removedBridgeCorpus: GraphAblationCorpus = {
      ...corpus,
      id: "broken-removed-bridge-edges",
      edges: corpus.edges.filter((edge) => !edge.bridge),
    };
    const removedReport = evaluateGraphAblationCorpus(removedBridgeCorpus);
    expect(removedReport.gate.passed).toBe(false);
    expect(removedReport.gate.failedChecks).toContain(
      "multi_hop_graph_on_beats_hybrid_graph_off",
    );
    expect(removedReport.gate.failedChecks).toContain(
      "multi_hop_removed_bridge_edges_hurt",
    );
  });

  test("single-hop regression beyond 1 pp trips the single-hop gate check", () => {
    const filler = "Routine archive context note without decisive identifiers. ".repeat(2);
    const corpus: GraphAblationCorpus = {
      id: "regression-fixture",
      documents: [
        {
          id: "s",
          title: "Alpha Charter",
          content: `Harbor Office approved the Alpha Charter for the depot. ${filler}`,
          citation: "Harbor Office approved the Alpha Charter for the depot.",
        },
        ...[1, 2, 3, 4].map((index) => ({
          id: `t${index}`,
          title: "Alpha Charter approval",
          content: `Alpha Charter approved office depot Alpha Charter approved office depot Alpha Charter approved office depot ${index}`,
        })),
        {
          id: "t5",
          title: "Alpha Charter note",
          content: "Alpha Charter note for depot.",
        },
      ],
      edges: [
        {
          source: "t1",
          target: "t5",
          predicate: "RELATED_NOTE",
          bridge: false,
          weight: 0.85,
        },
      ],
      tasks: [
        {
          id: "q1",
          query: "Which office approved the Alpha Charter for the depot?",
          family: "single_hop",
          split: "unseen",
          hopDepth: 1,
          requiredSupportIds: ["s"],
          relevance: { s: 2 },
          requiredFacts: { s: "Harbor Office approved the Alpha Charter for the depot." },
        },
      ],
    };

    const regressionReport = evaluateGraphAblationCorpus(corpus);
    const hybrid = regressionReport.arms.find((arm) => arm.arm === "hybrid_graph_off");
    const graph = regressionReport.arms.find((arm) => arm.arm === "graph_on");
    expect(hybrid?.outcomes[0]?.allSupport5).toBe(1);
    expect(graph?.outcomes[0]?.allSupport5).toBe(0);
    const comparison = getComparison(
      regressionReport,
      "graph_on_vs_hybrid_graph_off_single_hop",
    );
    expect(comparison?.metrics.allSupport5.meanDelta).toBe(-1);
    expect(comparison?.metrics.allSupport5.ci95Delta).toEqual([-1, -1]);
    expect(regressionReport.gate.passed).toBe(false);
    expect(regressionReport.gate.failedChecks).toContain(
      "single_hop_no_regression_over_1pp",
    );
    expect(
      regressionReport.gate.reasons.some((reason) => reason.includes("regression")),
    ).toBe(true);
  });

  test("malformed corpora fail loudly with clear validation errors", () => {
    const corpus = createFixtureAblationCorpus();
    const firstEdge = corpus.edges[0] as GraphAblationEdge;
    expect(() =>
      evaluateGraphAblationCorpus({
        ...corpus,
        edges: [
          ...corpus.edges,
          {
            source: "missing-doc",
            target: firstEdge.target,
            predicate: "BROKEN",
            bridge: false,
          },
        ],
      }),
    ).toThrow(/unknown document/);

    expect(() =>
      evaluateGraphAblationCorpus({
        ...corpus,
        edges: [...corpus.edges, { ...firstEdge }],
      }),
    ).toThrow(/duplicate undirected edge/);

    const firstTask = corpus.tasks[0];
    expect(() =>
      evaluateGraphAblationCorpus({
        ...corpus,
        tasks: firstTask ? [...corpus.tasks, firstTask] : corpus.tasks,
      }),
    ).toThrow(/duplicate graph ablation task id/);

    expect(() =>
      evaluateGraphAblationCorpus({
        ...corpus,
        tasks: corpus.tasks.map((task) =>
          task.id === "mh2-a" ? { ...task, hopDepth: 1 } : task,
        ),
      }),
    ).toThrow(/hopDepth >= 2/);

    expect(() =>
      evaluateGraphAblationCorpus({
        ...corpus,
        tasks: corpus.tasks.map((task) =>
          task.id === "mh2-a"
            ? { ...task, requiredSupportIds: ["missing-support"] }
            : task,
        ),
      }),
    ).toThrow(/unknown support/);
  });

  test("repeated deterministic evaluations produce identical quality and gate results", () => {
    const first = evaluateGraphAblationCorpus(createFixtureAblationCorpus());
    const second = evaluateGraphAblationCorpus(createFixtureAblationCorpus());
    expect(qualitySignature(first)).toEqual(qualitySignature(second));
    expect(first.gate).toEqual(second.gate);
    expect(PACKING_TOP_K).toBe(5);
    expect(first.comparisons).toHaveLength(5);
  });

  test(
    "CLI emits valid JSON and exits 0 when the gate passes",
    () => {
      const startedAt = performance.now();
      const proc = spawnSync(
        "bun",
        ["run", "evals/graph-quality/src/p67-graph-ablation.ts", "--json"],
        {
          cwd: REPO_ROOT,
          encoding: "utf8",
          timeout: 20_000,
        },
      );
      const elapsedMs = performance.now() - startedAt;
      expect(proc.error).toBeUndefined();
      expect(proc.status).toBe(0);
      expect(elapsedMs).toBeLessThan(15_000);
      const parsed = JSON.parse(proc.stdout) as {
        schema?: string;
        allGatesPass?: boolean;
        comparisons?: unknown[];
        gate?: { passed?: boolean };
      };
      expect(parsed.schema).toBe(GRAPH_ABLATION_SCHEMA);
      expect(parsed.allGatesPass).toBe(true);
      expect(parsed.gate?.passed).toBe(true);
      expect(parsed.comparisons).toHaveLength(5);
    },
    30_000,
  );
});
