/**
 * Wave 61 (p61-deadline) — bounded budget allocation, deadline/abort
 * degradation and adaptive graph escalation.
 *
 * Pure seams with an injected clock: no engine, database, model, network or
 * environment input.
 */

import { describe, expect, test } from "bun:test";

import { assessConfidence } from "../src/confidence-router.ts";
import {
  RECALL_STAGES,
  checkRecallDeadline,
  checkStageAllowance,
  createRecallDeadlineContext,
  decideAdaptiveGraphEscalation,
  remainingRecallBudgetMs,
  remainingStageBudgetMs,
  settleRecallOutcome,
  verifyStartAt,
} from "../src/p61-deadline-router.ts";
import {
  CortexEngine,
  generateKeypair,
  type Embedder,
} from "../src/index.ts";

const T0 = 1_800_000_000_000;

describe("p61-deadline — preset caps and protected verification slice", () => {
  test("low / mid / high map deterministically onto candidate, hop and rerank caps", () => {
    const clock = () => T0;
    const low = createRecallDeadlineContext({ budget: "low", now: clock });
    const mid = createRecallDeadlineContext({ budget: "mid", now: clock });
    const high = createRecallDeadlineContext({ budget: "high", now: clock });
    const midAgain = createRecallDeadlineContext({ budget: "mid", now: clock });

    expect(low.caps).toEqual({
      preset: "low",
      candidateCap: 16,
      maxHops: 1,
      rerankCap: 6,
      defaultDeadlineMs: 1_200,
    });
    expect(mid.caps).toEqual({
      preset: "mid",
      candidateCap: 48,
      maxHops: 2,
      rerankCap: 12,
      defaultDeadlineMs: 4_000,
    });
    expect(high.caps).toEqual({
      preset: "high",
      candidateCap: 128,
      maxHops: 4,
      rerankCap: 24,
      defaultDeadlineMs: 8_000,
    });
    expect(low.caps.candidateCap).toBeLessThan(mid.caps.candidateCap);
    expect(mid.caps.candidateCap).toBeLessThan(high.caps.candidateCap);
    expect(low.caps.rerankCap).toBeLessThan(mid.caps.rerankCap);
    expect(mid.caps.rerankCap).toBeLessThan(high.caps.rerankCap);
    expect(low.caps.maxHops).toBeLessThan(mid.caps.maxHops);
    expect(mid.caps.maxHops).toBeLessThan(high.caps.maxHops);
    expect(mid).toEqual(midAgain);
  });

  test("all stage budgets sum to remaining budget and verify is always protected", () => {
    const clock = () => T0;
    const low = createRecallDeadlineContext({ budget: "low", now: clock });
    const mid = createRecallDeadlineContext({ budget: "mid", now: clock });
    const high = createRecallDeadlineContext({ budget: "high", now: clock });

    for (const context of [low, mid, high]) {
      const stageSum = RECALL_STAGES.reduce(
        (sum, stage) => sum + context.stages[stage].budgetMs,
        0,
      );
      expect(stageSum).toBe(context.remainingMs);
      expect(context.stages.verify.protected).toBe(true);
      expect(context.stages.candidate.protected).toBe(false);
      expect(context.stages.rerank.protected).toBe(false);
      expect(context.stages.graph.protected).toBe(false);
      expect(context.stages.verify.budgetMs).toBe(context.verifyReserveMs);
      expect(context.verifyReserveMs).toBeGreaterThan(0);
      expect(context.stages.verify.deadlineAt).toBe(context.deadlineAt);
      expect(verifyStartAt(context)).toBe(
        context.stages.graph.deadlineAt,
      );
    }
    expect(low.remainingMs).toBeLessThan(mid.remainingMs);
    expect(mid.remainingMs).toBeLessThan(high.remainingMs);
    expect(low.verifyReserveMs).toBeLessThan(mid.verifyReserveMs);
    expect(mid.verifyReserveMs).toBeLessThan(high.verifyReserveMs);
  });

  test("queue wait consumes end-to-end budget but the protected verify slice survives", () => {
    const clock = () => T0;
    const context = createRecallDeadlineContext({
      budget: "mid",
      deadlineMs: 4_000,
      queueWaitMs: 300,
      now: clock,
    });
    expect(context.queueWaitMs).toBe(300);
    expect(context.queuedAt).toBe(T0 - 300);
    expect(context.deadlineAt).toBe(T0 + 3_700);
    expect(context.remainingMs).toBe(3_700);
    expect(context.verifyReserveMs).toBe(800);
    expect(context.stages.candidate.budgetMs).toBe(725);
    expect(context.stages.rerank.budgetMs).toBe(1_015);
    expect(context.stages.graph.budgetMs).toBe(1_160);
    expect(context.stages.verify.budgetMs).toBe(800);
    expect(remainingRecallBudgetMs(context, T0)).toBe(3_700);
    expect(remainingStageBudgetMs(context, "verify", T0)).toBe(3_700);

    // Queue wait nearly eats the whole deadline: all remaining time is the
    // protected verification slice, never work.
    const squeezed = createRecallDeadlineContext({
      budget: "mid",
      deadlineMs: 4_000,
      queueWaitMs: 3_950,
      now: clock,
    });
    expect(squeezed.remainingMs).toBe(50);
    expect(squeezed.verifyReserveMs).toBe(50);
    expect(squeezed.stages.candidate.budgetMs).toBe(0);
    expect(squeezed.stages.rerank.budgetMs).toBe(0);
    expect(squeezed.stages.graph.budgetMs).toBe(0);
    expect(squeezed.stages.verify.budgetMs).toBe(50);
    expect(squeezed.stages.verify.protected).toBe(true);
  });

  test("work stages are capped at verifyStartAt so they cannot steal verification time", () => {
    const clock = () => T0;
    const context = createRecallDeadlineContext({
      budget: "mid",
      deadlineMs: 4_000,
      now: clock,
    });
    const verifyStart = verifyStartAt(context);
    // After the rerank/graph schedule but before the global deadline, a work
    // stage sees zero remaining time while verify keeps its protected slice.
    const atVerifyStart = checkStageAllowance(context, "graph", verifyStart);
    expect(atVerifyStart.allowed).toBe(false);
    expect(atVerifyStart.reason).toBe("stage_budget_exhausted");
    expect(atVerifyStart.protectedSliceMs).toBe(context.verifyReserveMs);
    expect(remainingStageBudgetMs(context, "graph", verifyStart)).toBe(0);

    const verifyAllowance = checkStageAllowance(context, "verify", verifyStart);
    expect(verifyAllowance.allowed).toBe(true);
    expect(verifyAllowance.remainingMs).toBe(context.verifyReserveMs);
    expect(verifyAllowance.protectedSliceMs).toBe(context.verifyReserveMs);
  });
});

describe("p61-deadline — adaptive escalation routing", () => {
  const clock = () => T0;

  function directAssessment() {
    return assessConfidence({
      query: "Who founded Aurora Labs?",
      fusedTop5: [
        {
          id: "doc-1#p1",
          sourceUri: "doc-1",
          content: "Aurora Labs was founded by Elena Park in 2011.",
          calibratedScore: 0.92,
          denseScore: 0.9,
        },
        {
          id: "doc-2#p1",
          sourceUri: "doc-2",
          content: "Elena Park trained as a metallurgist.",
          calibratedScore: 0.31,
          denseScore: 0.42,
        },
        {
          id: "doc-3#p1",
          sourceUri: "doc-3",
          content: "The lab opened a second site in 2019.",
          calibratedScore: 0.12,
          denseScore: 0.2,
        },
      ],
    });
  }

  test("confident direct single-hop query stays on the fast path", () => {
    const context = createRecallDeadlineContext({
      budget: "mid",
      deadlineMs: 4_000,
      now: clock,
    });
    const assessment = directAssessment();
    expect(assessment.confidence).toBeGreaterThan(0.55);

    const decision = decideAdaptiveGraphEscalation({
      context,
      query: "Who founded Aurora Labs?",
      assessment,
      topScores: [0.92, 0.31, 0.12],
      stagesCompleted: ["candidate", "rerank"],
    });

    expect(decision.degraded).toBe(false);
    if (decision.degraded) return;
    expect(decision.route).toBe("fast_path");
    expect(decision.escalate).toBe(false);
    expect(decision.reasons).toEqual([]);
    expect(decision.suppressedReasons).toEqual([]);
    expect(decision.target).toBeUndefined();
    expect(decision.requiredHops).toBe(1);
    expect(decision.stagesCompleted).toEqual(["candidate", "rerank"]);
    expect(decision.verifyReserveMs).toBe(context.verifyReserveMs);
    expect(decision.servedStale).toBe(false);
  });

  test("multi-hop query with missing bridge escalates when budget allows", () => {
    const context = createRecallDeadlineContext({
      budget: "mid",
      deadlineMs: 4_000,
      now: clock,
    });
    const query = "Where was the father of the founder of Aurel born?";
    const decomposition = {
      kind: "nested_multihop" as const,
      subQueries: ["Who founded Aurel?", "Where was the father of the founder of Aurel born?"],
      anchorEntities: ["Aurel"],
    };
    const decision = decideAdaptiveGraphEscalation({
      context,
      query,
      decomposition,
      facetCoverage: 0.85,
      topScores: [0.86, 0.21, 0.11],
      stagesCompleted: ["candidate", "rerank"],
    });

    expect(decision.degraded).toBe(false);
    if (decision.degraded) return;
    expect(decision.route).toBe("escalated");
    expect(decision.escalate).toBe(true);
    expect(decision.reasons).toContain("unresolved_entity_bridge");
    expect(decision.target).toBe("multihop");
    expect(decision.requiredHops).toBe(2);
    expect(decision.suppressedReasons).toEqual([]);
    expect(decision.remainingMs).toBeGreaterThan(context.verifyReserveMs);
    expect(decision.verifyReserveMs).toBeGreaterThan(0);
  });

  test("resolved bridge and incomplete-budget escalation are handled honestly", () => {
    const context = createRecallDeadlineContext({
      budget: "mid",
      deadlineMs: 4_000,
      now: clock,
    });
    const query = "Where was the father of the founder of Aurel born?";
    const resolved = decideAdaptiveGraphEscalation({
      context,
      query,
      facetCoverage: 0.9,
      topScores: [0.9, 0.2],
      bridgeResolved: true,
    });
    expect(resolved.degraded).toBe(false);
    if (!resolved.degraded) {
      expect(resolved.route).toBe("fast_path");
      expect(resolved.escalate).toBe(false);
      expect(resolved.reasons).toEqual([]);
    }

    // Not yet expired, but after the protected verify slice there is not
    // enough work budget left to pay for the graph escalation.
    const tight = createRecallDeadlineContext({
      budget: "mid",
      deadlineMs: 200,
      queueWaitMs: 120,
      now: clock,
    });
    expect(tight.remainingMs).toBe(80);
    expect(tight.verifyReserveMs).toBe(40);
    const suppressed = decideAdaptiveGraphEscalation({
      context: tight,
      query,
      facetCoverage: 0.85,
      topScores: [0.86, 0.21],
    });
    expect(suppressed.degraded).toBe(false);
    if (suppressed.degraded) return;
    expect(suppressed.route).toBe("fast_path");
    expect(suppressed.escalate).toBe(false);
    expect(suppressed.reasons).toContain("unresolved_entity_bridge");
    expect(suppressed.suppressedReasons).toContain("insufficient_remaining_budget");
    expect(suppressed.verifyReserveMs).toBe(40);
  });

  test("low facet coverage and ambiguous high-entropy scores trigger bounded escalation", () => {
    const context = createRecallDeadlineContext({
      budget: "high",
      deadlineMs: 8_000,
      now: clock,
    });
    const lowFacets = decideAdaptiveGraphEscalation({
      context,
      facetCount: 5,
      coveredFacetCount: 1,
      topScores: [0.9, 0.2],
    });
    expect(lowFacets.degraded).toBe(false);
    if (!lowFacets.degraded) {
      expect(lowFacets.escalate).toBe(true);
      expect(lowFacets.reasons).toEqual(["low_facet_coverage"]);
      expect(lowFacets.target).toBe("decomposer");
    }

    const ambiguous = decideAdaptiveGraphEscalation({
      context,
      facetCoverage: 0.85,
      topScores: [0.34, 0.33, 0.33],
    });
    expect(ambiguous.degraded).toBe(false);
    if (!ambiguous.degraded) {
      expect(ambiguous.escalate).toBe(true);
      expect(ambiguous.reasons).toEqual(["ambiguous_top_scores"]);
      expect(ambiguous.target).toBe("graph");
      expect(ambiguous.requiredHops).toBe(2);
    }

    // Hop cap blocks a depth-2 graph escalation on the low preset.
    const lowContext = createRecallDeadlineContext({
      budget: "low",
      deadlineMs: 1_200,
      now: clock,
    });
    const blocked = decideAdaptiveGraphEscalation({
      context: lowContext,
      facetCoverage: 0.85,
      topScores: [0.34, 0.33, 0.33],
    });
    expect(blocked.degraded).toBe(false);
    if (!blocked.degraded) {
      expect(blocked.escalate).toBe(false);
      expect(blocked.suppressedReasons).toContain("hop_cap_exhausted");
    }
  });
});

describe("p61-deadline — honest degradation on timeout and abort", () => {
  test("expired deadline stops cleanly, preserves verify integrity and never serves stale results", () => {
    let current = T0;
    const clock = () => current;
    const context = createRecallDeadlineContext({
      budget: "mid",
      deadlineMs: 500,
      queueWaitMs: 30,
      now: clock,
    });
    expect(context.remainingMs).toBe(470);
    expect(context.verifyReserveMs).toBe(100);

    current = T0 + 600;
    const check = checkRecallDeadline(context, ["candidate", "rerank"], current);
    expect(check.degraded).toBe(true);
    if (!check.degraded) return;
    expect(check.incompleteReason).toBe("deadline_exceeded");
    expect(check.queueWaitMs).toBe(30);
    expect(check.stagesCompleted).toEqual(["candidate", "rerank"]);
    expect(check.verifyReserveMs).toBe(100);
    expect(check.verifyProtected).toBe(true);
    expect(check.servedStale).toBe(false);
    expect(check.remainingMs).toBe(0);
    expect(check.stoppedAtStage).toBe("graph");

    // Even a fresh-looking cached decision is not substituted under a timeout.
    const settled = settleRecallOutcome({
      context,
      stagesCompleted: ["candidate", "rerank"],
      cachedDecision: {
        value: { answer: "old cached answer" },
        fresh: true,
        revision: "rev-1",
      },
      requiredRevision: "rev-1",
      nowMs: current,
    });
    expect(settled.degraded).toBe(true);
    if (!settled.degraded) return;
    expect(settled.incompleteReason).toBe("deadline_exceeded");
    expect(settled.queueWaitMs).toBe(30);
    expect(settled.stagesCompleted).toEqual(["candidate", "rerank"]);
    expect(settled.decision).toBeUndefined();
    expect(settled.fromCache).toBe(false);
    expect(settled.staleCacheDropped).toBe(true);
    expect(settled.servedStale).toBe(false);
    expect(settled.verifyReserveMs).toBe(100);
    expect(settled.verifyProtected).toBe(true);

    // The escalation controller also returns the typed degraded shape.
    const decision = decideAdaptiveGraphEscalation({
      context,
      query: "Where was the father of the founder of Aurel born?",
      facetCoverage: 0.2,
      topScores: [0.34, 0.33, 0.33],
      stagesCompleted: ["candidate", "rerank"],
      nowMs: current,
    });
    expect(decision.degraded).toBe(true);
    if (!decision.degraded) return;
    expect(decision.incompleteReason).toBe("deadline_exceeded");
    expect(decision.queueWaitMs).toBe(30);
    expect(decision.stagesCompleted).toEqual(["candidate", "rerank"]);
    expect(decision.route).toBe("degraded");
    expect(decision.escalate).toBe(false);
    expect(decision.servedStale).toBe(false);
    expect(decision.verifyReserveMs).toBe(100);
  });

  test("aborted signal stops immediately and drops stale cached decisions", () => {
    const controller = new AbortController();
    const clock = () => T0;
    const context = createRecallDeadlineContext({
      budget: "low",
      deadlineMs: 5_000,
      signal: controller.signal,
      now: clock,
    });
    controller.abort();

    const check = checkRecallDeadline(context, ["candidate"], T0);
    expect(check.degraded).toBe(true);
    if (!check.degraded) return;
    expect(check.incompleteReason).toBe("aborted");
    expect(check.queueWaitMs).toBe(0);
    expect(check.stagesCompleted).toEqual(["candidate"]);
    expect(check.verifyReserveMs).toBeGreaterThan(0);
    expect(check.verifyProtected).toBe(true);
    expect(check.servedStale).toBe(false);
    expect(check.stoppedAtStage).toBe("rerank");

    const allowance = checkStageAllowance(context, "verify", T0);
    expect(allowance.allowed).toBe(false);
    expect(allowance.reason).toBe("aborted");
    expect(allowance.protectedSliceMs).toBe(context.verifyReserveMs);

    const settled = settleRecallOutcome({
      context,
      stagesCompleted: ["candidate"],
      cachedDecision: {
        value: "stale decision",
        fresh: false,
        cachedAt: T0 - 10_000,
      },
      nowMs: T0,
    });
    expect(settled.degraded).toBe(true);
    if (!settled.degraded) return;
    expect(settled.incompleteReason).toBe("aborted");
    expect(settled.decision).toBeUndefined();
    expect(settled.fromCache).toBe(false);
    expect(settled.staleCacheDropped).toBe(true);
    expect(settled.servedStale).toBe(false);
  });

  test("live context serves a fresh decision and rejects stale or wrong-revision cache", () => {
    const clock = () => T0;
    const context = createRecallDeadlineContext({
      budget: "mid",
      deadlineMs: 4_000,
      now: clock,
    });

    const fresh = settleRecallOutcome({
      context,
      stagesCompleted: ["candidate", "rerank", "graph", "verify"],
      freshDecision: { route: "fast_path" },
      cachedDecision: { value: { route: "cached_stale" }, fresh: false },
      nowMs: T0,
    });
    expect(fresh.degraded).toBe(false);
    if (fresh.degraded) return;
    expect(fresh.decision).toEqual({ route: "fast_path" });
    expect(fresh.fromCache).toBe(false);
    expect(fresh.staleCacheDropped).toBe(true);
    expect(fresh.verifyProtected).toBe(true);

    const staleRevision = settleRecallOutcome({
      context,
      stagesCompleted: ["candidate", "rerank", "graph", "verify"],
      cachedDecision: { value: "cached", fresh: true, revision: "rev-old" },
      requiredRevision: "rev-new",
      nowMs: T0,
    });
    expect(staleRevision.degraded).toBe(false);
    if (staleRevision.degraded) return;
    expect(staleRevision.decision).toBeUndefined();
    expect(staleRevision.fromCache).toBe(false);
    expect(staleRevision.staleCacheDropped).toBe(true);

    const cacheHit = settleRecallOutcome({
      context,
      stagesCompleted: ["candidate", "rerank", "graph", "verify"],
      cachedDecision: { value: "cached", fresh: true, revision: "rev-new" },
      requiredRevision: "rev-new",
      nowMs: T0,
    });
    expect(cacheHit.degraded).toBe(false);
    if (cacheHit.degraded) return;
    expect(cacheHit.decision).toBe("cached");
    expect(cacheHit.fromCache).toBe(true);
    expect(cacheHit.staleCacheDropped).toBe(false);
  });
});

describe("p61-deadline — live engine clock catches synchronous overruns", () => {
  test("a 180 ms synchronous embedder overrun with a 50 ms deadline degrades honestly", async () => {
    const busyWait = (ms: number): void => {
      const end = performance.now() + ms;
      while (performance.now() < end) {
        // synchronous CPU overrun: timers and microtasks cannot run
      }
    };
    const unitVector = (): Float32Array => {
      const vec = new Float32Array(8);
      vec[0] = 1;
      return vec;
    };
    let queryEmbeds = 0;
    const slowEmbedder: Embedder = {
      id: "test:p61-busy-embedder@8",
      dim: 8,
      async embed(): Promise<Float32Array> {
        busyWait(180);
        return unitVector();
      },
      async embedBatch(texts: string[]): Promise<Float32Array[]> {
        return texts.map(() => unitVector());
      },
      async embedQuery(): Promise<Float32Array> {
        queryEmbeds += 1;
        busyWait(180);
        return unitVector();
      },
    };
    const engine = new CortexEngine({ embedder: slowEmbedder });
    try {
      const human = generateKeypair("human:p61-live-deadline", "human");
      engine.registerPrincipal(human);
      const scope = engine.createScope(
        { id: "scope:p61-live-deadline", name: "p61 live deadline", kind: "team" },
        human,
      );
      await engine.recordEvidence(
        {
          scopeId: scope.id,
          content: "Aurora Labs was founded by Elena Park in 2011.",
          sourceClass: "test",
          assertedBy: human.principalId,
        },
        human,
      );

      // Warm schema/statement caches so the timed recall reaches the embedder
      // well inside its 50 ms deadline, then overruns it synchronously.
      await engine.recall({
        scopeId: scope.id,
        query: "weather station calibration",
        deadlineMs: 5_000,
      });
      queryEmbeds = 0;
      const startedAt = performance.now();
      const response = await engine.recall({
        scopeId: scope.id,
        query: "Who founded Aurora Labs?",
        deadlineMs: 50,
      });
      const elapsed = performance.now() - startedAt;
      expect(queryEmbeds).toBe(1);
      expect(elapsed).toBeGreaterThanOrEqual(150);
      expect(response.status).not.toBe("ok");
      expect(response.degraded).toBe(true);
      expect(response.incompleteReason).toBe("deadline_exceeded");
      expect(response.servedStale).toBe(false);
      expect(response.verifyProtected).toBe(true);
      expect(response.items).toEqual([]);
    } finally {
      engine.close();
    }
  });
});
