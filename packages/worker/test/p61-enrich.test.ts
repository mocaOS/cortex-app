import { describe, expect, test } from "bun:test";

import {
  CortexEngine,
  DEFAULT_PRIVATE_SCOPE_ID,
  generateKeypair,
} from "@mocaos/cortex-core";

import {
  COMMUNITY_SUMMARY_SYSTEM_PROMPT,
  GraphEnrichmentWorker,
  type CompilerLlmClient,
} from "../src/index.ts";

import {
  DEFAULT_MAX_CHUNKS_PER_CALL,
  DEFAULT_MAX_WINDOW_TOKENS,
  DEFAULT_PROMPT_OVERHEAD_TOKENS,
  ENRICHMENT_CALL_REDUCTION_TARGET,
  ENRICHMENT_CALL_TARGET,
  EnrichmentAccountingError,
  FROZEN_LOW_SIGNAL_RULE,
  HISTORICAL_ENRICHMENT_CALLS,
  LowSignalAuditError,
  assertLowSignalSkipAudit,
  auditLowSignalSkips,
  classifyLowSignal,
  contentHashOf,
  estimateTokens,
  executeEnrichmentBatchWithBisection,
  planEnrichmentBatches,
  reconcileEnrichmentAccounting,
  type EnrichmentBatchExecutor,
  type EnrichmentChunkInput,
} from "../src/p61-enrich-scheduler.ts";

/** Realistic variable-length chunks across overlapping base documents. */
function realisticChunks(count: number): EnrichmentChunkInput[] {
  const tokenSizes = [700, 120, 620, 180, 560, 240, 500, 300, 440, 360, 380, 420];
  const base = "Rule: use milliseconds for both paths; the legacy exporter may emit seconds. ";
  const chunks: EnrichmentChunkInput[] = [];
  for (let index = 0; index < count; index += 1) {
    const tokens = tokenSizes[index % tokenSizes.length] ?? 300;
    const chars = tokens * 4;
    const content = base.repeat(Math.ceil(chars / base.length)).slice(0, chars);
    const document = `doc-${index % 24}.md`;
    chunks.push({
      id: `chunk-${index}`,
      content,
      sourceUri: `${document}#chunk-${index % 3}`,
      contentHash: contentHashOf(content),
    });
  }
  return chunks;
}

/**
 * Historical Wave 37 cross-document packing baseline: sequential calls capped
 * at four chunks / 7,500 characters (1,875 estimated tokens), with the same
 * per-call prompt overhead for a fair token comparison.
 */
function historicalBaseline(chunks: readonly EnrichmentChunkInput[]): {
  calls: number;
  promptTokens: number;
} {
  let calls = 0;
  let count = 0;
  let tokens = 0;
  let contentTokens = 0;
  for (const chunk of chunks) {
    const chunkTokens = estimateTokens(chunk.content ?? "");
    contentTokens += chunkTokens;
    if (count > 0 && (count >= 4 || tokens + chunkTokens > 1_875)) {
      calls += 1;
      count = 0;
      tokens = 0;
    }
    count += 1;
    tokens += chunkTokens;
  }
  if (count > 0) calls += 1;
  return {
    calls,
    promptTokens: contentTokens + calls * DEFAULT_PROMPT_OVERHEAD_TOKENS,
  };
}

describe("p61 token-packed batch planner", () => {
  test("best-fit packing cuts calls >= 30% on realistic variable-length chunks without raising prompt tokens", () => {
    const chunks = realisticChunks(72);
    const plan = planEnrichmentBatches(chunks, {
      maxChunksPerCall: DEFAULT_MAX_CHUNKS_PER_CALL,
      maxWindowTokens: DEFAULT_MAX_WINDOW_TOKENS,
    });
    const baseline = historicalBaseline(chunks);
    const reduction = 1 - plan.callCount / baseline.calls;

    expect(plan.totalActive).toBe(72);
    expect(plan.queuedChunks).toBe(72);
    expect(plan.plannedChunks).toBe(72);
    expect(plan.skippedAlreadyEnriched).toBe(0);
    expect(plan.skippedLowSignal).toBe(0);
    expect(plan.callCount).toBe(plan.batches.length);
    expect(plan.callCount).toBeGreaterThan(0);
    expect(reduction).toBeGreaterThanOrEqual(0.3);
    expect(plan.totalPromptTokens).toBeLessThanOrEqual(baseline.promptTokens);
    expect(plan.totalPromptTokens).toBe(baseline.promptTokens - (baseline.calls - plan.callCount) * DEFAULT_PROMPT_OVERHEAD_TOKENS);

    // Every batch obeys both capacities and every chunk appears exactly once.
    const seen = new Set<string>();
    for (const batch of plan.batches) {
      expect(batch.chunks.length).toBeGreaterThan(0);
      expect(batch.chunks.length).toBeLessThanOrEqual(DEFAULT_MAX_CHUNKS_PER_CALL);
      expect(batch.tokens).toBeLessThanOrEqual(DEFAULT_MAX_WINDOW_TOKENS);
      expect(batch.promptTokens).toBe(batch.tokens + DEFAULT_PROMPT_OVERHEAD_TOKENS);
      for (const chunk of batch.chunks) {
        expect(seen.has(chunk.id)).toBe(false);
        seen.add(chunk.id);
      }
    }
    expect(seen.size).toBe(72);

    // The reduction target itself is pinned: <= 1,100 calls vs historical 1,691.
    expect(1 - ENRICHMENT_CALL_TARGET / HISTORICAL_ENRICHMENT_CALLS).toBeGreaterThanOrEqual(
      ENRICHMENT_CALL_REDUCTION_TARGET,
    );
    const accounting = reconcileEnrichmentAccounting(plan);
    expect(accounting.conserved).toBe(true);
    expect(accounting.pending).toBe(72);
    expect(accounting.graphComplete).toBe(false);
  });

  test("unchanged re-ingest skips already-enriched content hashes; edited chunks re-enrich", () => {
    const unchanged = "Use milliseconds for both paths; the legacy exporter may emit seconds.";
    const editedNew = "API requires milliseconds for both paths; only the legacy exporter emits seconds.";
    const editedOld = "API requires seconds for both paths.";
    const fresh = "Retry cap is bounded to two retries per chunk.";
    const chunks: EnrichmentChunkInput[] = [
      {
        id: "unchanged",
        content: unchanged,
        contentHash: contentHashOf(unchanged),
        enrichmentState: { contentHash: contentHashOf(unchanged), status: "enriched" },
      },
      {
        id: "edited",
        content: editedNew,
        contentHash: contentHashOf(editedNew),
        enrichmentState: { contentHash: contentHashOf(editedOld), status: "enriched" },
      },
      {
        id: "fresh",
        content: fresh,
        contentHash: contentHashOf(fresh),
      },
      {
        id: "unchanged-2",
        content: unchanged,
        contentHash: contentHashOf(unchanged),
        enrichmentState: { contentHash: contentHashOf(unchanged), status: "enriched" },
      },
    ];
    const first = planEnrichmentBatches(chunks, { maxChunksPerCall: 4, maxWindowTokens: 3_200 });

    expect(first.totalActive).toBe(4);
    expect(first.skippedAlreadyEnriched).toBe(2);
    expect(first.alreadyEnrichedIds.sort()).toEqual(["unchanged", "unchanged-2"]);
    expect(first.queuedChunks).toBe(2);
    expect(first.batches.flatMap((batch) => batch.chunkIds).sort()).toEqual(["edited", "fresh"]);
    expect(first.skippedAlreadyEnrichedEntries.every((entry) => entry.reason === "already_enriched")).toBe(true);
    expect(reconcileEnrichmentAccounting(first).conserved).toBe(true);

    // Mark the first run's two queued chunks enriched at their new hashes.
    const reingest = chunks.map((chunk) => {
      if (chunk.id === "edited") {
        return {
          ...chunk,
          enrichmentState: { contentHash: chunk.contentHash, status: "enriched" as const },
        };
      }
      if (chunk.id === "fresh") {
        return {
          ...chunk,
          enrichmentState: { contentHash: chunk.contentHash, status: "enriched" as const },
        };
      }
      return chunk;
    });
    const second = planEnrichmentBatches(reingest);
    expect(second.callCount).toBe(0);
    expect(second.queuedChunks).toBe(0);
    expect(second.skippedAlreadyEnriched).toBe(4);

    // Edit one previously-enriched chunk: only that chunk re-enters a batch.
    const editedAgain = "API still requires milliseconds after the repair.";
    const thirdChunks = reingest.map((chunk) =>
      chunk.id === "edited"
        ? { ...chunk, content: editedAgain, contentHash: contentHashOf(editedAgain) }
        : chunk,
    );
    const third = planEnrichmentBatches(thirdChunks);
    expect(third.skippedAlreadyEnriched).toBe(3);
    expect(third.queuedChunks).toBe(1);
    expect(third.batches.flatMap((batch) => batch.chunkIds)).toEqual(["edited"]);
    expect(reconcileEnrichmentAccounting(third).conserved).toBe(true);
  });

  test("frozen low-signal separation audits every skip and rejects material stubs", () => {
    const stubs: EnrichmentChunkInput[] = [
      { id: "stub-ok", content: "Ok." },
      { id: "stub-separator", content: "|---|---|---|\n|---|---|---|\n|---|---|---|\n|---|---|---|" },
      {
        id: "stub-numbers",
        content: ["| 12 | 34 | 56 |", "|---|---|---|", "| 78 | 90 | 12 |", "| 34 | 56 | 78 |"].join("\n"),
      },
      { id: "stub-symbols", content: "{|} => )); ;; ,,, ... {{{ }}} <<< >>> ### %%% +++ === ---".repeat(2) },
      { id: "stub-tbd", content: "TBD." },
    ];
    const substantive: EnrichmentChunkInput[] = [
      {
        id: "rule-milliseconds",
        content: "Use milliseconds for both paths; only the legacy exporter may emit seconds.",
      },
      { id: "rule-api", content: "API requires milliseconds. Legacy exporter emits seconds." },
      { id: "code-options", content: "max_window_tokens=3200; retryCap=2; timeout=500ms" },
      { id: "short-rule", content: "Never merge scopes across visibility." },
      { id: "broker-code", content: "const retryCap = Math.max(1, options.retryCap ?? 2);" },
      { id: "sla-rule", content: "SLA: 99.9% at p95 <= 500ms." },
    ];

    for (const stub of stubs) {
      expect(classifyLowSignal(stub.content ?? "").lowSignal).toBe(true);
    }
    for (const chunk of substantive) {
      const classification = classifyLowSignal(chunk.content ?? "");
      expect(classification.lowSignal).toBe(false);
      expect(classification.substantiveTechnical).toBe(true);
      expect(classification.rule).toBe(FROZEN_LOW_SIGNAL_RULE);
    }

    const audit = auditLowSignalSkips(
      substantive.map((chunk) => ({
        id: chunk.id,
        content: chunk.content,
        contentHash: contentHashOf(chunk.content ?? ""),
        lowSignal: true,
      })),
    );
    expect(audit.ok).toBe(false);
    expect(audit.issues.length).toBe(substantive.length);
    expect(audit.rejected.length).toBe(substantive.length);
    expect(() =>
      auditLowSignalSkips(
        [{ id: "rule-milliseconds", content: substantive[0]?.content, lowSignal: true }],
        { throwOnReject: true },
      ),
    ).toThrow(LowSignalAuditError);
    expect(() =>
      assertLowSignalSkipAudit([
        { id: "rule-milliseconds", content: substantive[0]?.content, lowSignal: true },
      ]),
    ).toThrow(LowSignalAuditError);

    const chunks = [...stubs, ...substantive];
    const plan = planEnrichmentBatches(chunks, { maxChunksPerCall: 12, maxWindowTokens: 3_200 });

    expect(plan.totalActive).toBe(chunks.length);
    expect(plan.skippedLowSignal).toBe(stubs.length);
    expect(plan.lowSignalIds.sort()).toEqual(stubs.map((stub) => stub.id).sort());
    expect(plan.queuedChunks).toBe(substantive.length);
    expect(plan.batches.flatMap((batch) => batch.chunkIds).sort()).toEqual(
      substantive.map((chunk) => chunk.id).sort(),
    );
    expect(plan.lowSignalAudit.length).toBe(stubs.length);
    expect(plan.lowSignalAudit.every((entry) => entry.decision === "skipped_low_signal")).toBe(true);
    expect(plan.lowSignalAudit.every((entry) => entry.rule === FROZEN_LOW_SIGNAL_RULE)).toBe(true);
    expect(plan.lowSignalAuditOk).toBe(true);
    expect(plan.lowSignalAuditIssues.length).toBe(0);
    expect(plan.rejectedLowSignalSkips.length).toBe(0);
    expect(reconcileEnrichmentAccounting(plan).conserved).toBe(true);

    // A prior skipped_low_signal row on a substantive chunk is rejected and requeued.
    const substantiveContent = "Use milliseconds for both paths; only the legacy exporter may emit seconds.";
    const priorSkipPlan = planEnrichmentBatches(
      [
        {
          id: "prior-skipped-rule",
          content: substantiveContent,
          contentHash: contentHashOf(substantiveContent),
          enrichmentState: {
            contentHash: contentHashOf(substantiveContent),
            status: "skipped_low_signal",
          },
        },
        {
          id: "prior-skipped-stub",
          content: "Ok.",
          contentHash: contentHashOf("Ok."),
          enrichmentState: { contentHash: contentHashOf("Ok."), status: "skipped_low_signal" },
        },
      ],
      { maxChunksPerCall: 4, maxWindowTokens: 3_200 },
    );
    expect(priorSkipPlan.skippedLowSignal).toBe(1);
    expect(priorSkipPlan.lowSignalIds).toEqual(["prior-skipped-stub"]);
    expect(priorSkipPlan.queuedChunks).toBe(1);
    expect(priorSkipPlan.batches.flatMap((batch) => batch.chunkIds)).toEqual(["prior-skipped-rule"]);
    expect(priorSkipPlan.rejectedLowSignalSkips.length).toBe(1);
    expect(priorSkipPlan.rejectedLowSignalSkips[0]?.id).toBe("prior-skipped-rule");
    expect(priorSkipPlan.rejectedLowSignalSkips[0]?.decision).toBe("rejected_skip");
    expect(priorSkipPlan.rejectedLowSignalSkips[0]?.source).toBe("prior_state");
    expect(priorSkipPlan.lowSignalAuditOk).toBe(true);
    expect(reconcileEnrichmentAccounting(priorSkipPlan).conserved).toBe(true);
  });
});

describe("p61 adaptive bisection and bounded retry executor", () => {
  test("truncated JSON on a 12-chunk batch bisects to singles and recovers 12/12", async () => {
    const chunks: EnrichmentChunkInput[] = Array.from({ length: 12 }, (_, index) => {
      const content = `Rule ${index}: use milliseconds for both paths; legacy exporter may emit seconds.`;
      return {
        id: `chunk-${index}`,
        content,
        contentHash: contentHashOf(content),
        topic: "enrichment",
      };
    });
    const plan = planEnrichmentBatches(chunks, { maxChunksPerCall: 12, maxWindowTokens: 3_200 });
    expect(plan.callCount).toBe(1);
    const batch = plan.batches[0];
    if (batch === undefined) throw new Error("expected one planned batch");
    expect(batch.chunks.length).toBe(12);

    const observedSizes: number[] = [];
    let calls = 0;
    const execute: EnrichmentBatchExecutor = async (attemptBatch) => {
      calls += 1;
      observedSizes.push(attemptBatch.chunks.length);
      if (attemptBatch.chunks.length > 1) {
        return {
          text:
            '{"entities":[{"name":"Cortex","type":"Organization","chunks":[0]}],' +
            '"claims":[{"claimKey":"chunk-0#rule","quote":"Rule 0: use milliseconds for both paths; legacy exporter may emit seconds.","chunk":0,"verified":true}],' +
            '"relations":[',
          truncated: true,
          usage: { inputTokens: 100, outputTokens: 40 },
        };
      }
      const chunk = attemptBatch.chunks[0];
      if (chunk === undefined) throw new Error("empty leaf batch");
      const quote = `Rule ${chunk.id.replace("chunk-", "")}: use milliseconds for both paths; legacy exporter may emit seconds.`;
      return {
        entities: [{ name: `Entity-${chunk.id}`, type: "Concept", chunks: [0] }],
        relations: [],
        claims: [{ claimKey: `${chunk.id}#rule`, quote, chunk: 0, verified: true }],
        usage: { inputTokens: 30, outputTokens: 12 },
      };
    };

    const result = await executeEnrichmentBatchWithBisection(batch, execute, { retryCap: 2 });

    expect(result.totalChunks).toBe(12);
    expect(result.enriched).toBe(12);
    expect(result.failed).toBe(0);
    expect(result.pending).toBe(0);
    expect(result.enrichedChunkIds.length).toBe(12);
    expect(result.failedChunkIds.length).toBe(0);
    expect(result.pendingChunkIds.length).toBe(0);
    expect(result.aborted).toBe(false);
    expect(result.graphComplete).toBe(true);
    expect(result.conserved).toBe(true);
    expect(result.bisections).toBe(11);
    expect(result.retries).toBe(0);
    expect(result.calls).toBe(23);
    expect(calls).toBe(23);
    expect(Math.max(...observedSizes)).toBe(12);
    expect(Math.min(...observedSizes)).toBe(1);
    expect(result.inputTokens).toBe(11 * 100 + 12 * 30);
    expect(result.outputTokens).toBe(11 * 40 + 12 * 12);
    expect(result.totalTokens).toBe(result.inputTokens + result.outputTokens);

    // Every verified quote survived exactly once (parent salvage deduped with the leaf answer).
    expect(result.verifiedQuotesProduced).toBe(12);
    expect(result.verifiedQuotesPreserved).toBe(12);
    expect(result.verifiedQuoteCount).toBe(12);
    expect(result.droppedVerifiedQuotes).toBe(0);
    expect(result.quotePreservationOk).toBe(true);

    const accounting = reconcileEnrichmentAccounting(plan, result);
    expect(accounting.totalActive).toBe(12);
    expect(accounting.enriched).toBe(12);
    expect(accounting.skippedLowSignal).toBe(0);
    expect(accounting.skippedAlreadyEnriched).toBe(0);
    expect(accounting.failed).toBe(0);
    expect(accounting.pending).toBe(0);
    expect(accounting.conserved).toBe(true);
    expect(accounting.completedConservation).toBe(true);
    expect(accounting.graphComplete).toBe(true);
    expect(accounting.inputTokens).toBe(result.inputTokens);
    expect(accounting.outputTokens).toBe(result.outputTokens);
    expect(accounting.calls).toBe(23);
    expect(accounting.retries).toBe(0);
    expect(accounting.bisections).toBe(11);
    expect(accounting.verifiedQuotesProduced).toBe(12);
    expect(accounting.verifiedQuotesPreserved).toBe(12);
    expect(accounting.droppedVerifiedQuotes).toBe(0);
    expect(accounting.quotePreservationOk).toBe(true);
  });

  test("bounded retry recovers a transient singleton failure and isolates a persistent bad chunk", async () => {
    const chunks: EnrichmentChunkInput[] = [
      { id: "good-a", content: "Use milliseconds for both paths." },
      { id: "bad-b", content: "Never merge scopes across visibility." },
      { id: "good-c", content: "API requires milliseconds." },
    ];
    const plan = planEnrichmentBatches(chunks, { maxChunksPerCall: 12, maxWindowTokens: 3_200 });
    const batch = plan.batches[0];
    if (batch === undefined) throw new Error("expected batch");

    let badAttempts = 0;
    let goodAttempts = 0;
    const flaky: EnrichmentBatchExecutor = async (attemptBatch) => {
      if (attemptBatch.chunks.length > 1) {
        return { malformed: true, error: "malformed JSON", usage: { inputTokens: 50, outputTokens: 5 } };
      }
      const id = attemptBatch.chunks[0]?.id;
      if (id === "bad-b") {
        badAttempts += 1;
        if (badAttempts === 1) throw new Error("transient network reset");
        return {
          entities: [],
          relations: [],
          claims: [{ claimKey: "bad-b#rule", quote: "Never merge scopes across visibility.", chunk: 0, verified: true }],
          usage: { inputTokens: 10, outputTokens: 4 },
        };
      }
      goodAttempts += 1;
      return { entities: [], relations: [], claims: [], usage: { inputTokens: 10, outputTokens: 4 } };
    };
    const recovered = await executeEnrichmentBatchWithBisection(batch, flaky, { retryCap: 2 });
    expect(recovered.enriched).toBe(3);
    expect(recovered.failed).toBe(0);
    expect(recovered.pending).toBe(0);
    expect(recovered.graphComplete).toBe(true);
    expect(recovered.retries).toBe(1);
    expect(recovered.bisections).toBe(2);
    expect(badAttempts).toBe(2);
    expect(goodAttempts).toBe(2);
    expect(reconcileEnrichmentAccounting(plan, recovered).graphComplete).toBe(true);

    // Persistent singleton failure: bounded by retryCap and fails only itself.
    const alwaysBad: EnrichmentBatchExecutor = async (attemptBatch) => {
      if (attemptBatch.chunks.length > 1) {
        return { malformed: true, error: "malformed JSON" };
      }
      if (attemptBatch.chunks[0]?.id === "bad-b") {
        return { malformed: true, error: "invalid JSON answer", usage: { inputTokens: 5, outputTokens: 1 } };
      }
      return { entities: [], relations: [], claims: [], usage: { inputTokens: 5, outputTokens: 1 } };
    };
    const isolated = await executeEnrichmentBatchWithBisection(batch, alwaysBad, { retryCap: 2 });
    expect(isolated.totalChunks).toBe(3);
    expect(isolated.enriched).toBe(2);
    expect(isolated.failed).toBe(1);
    expect(isolated.pending).toBe(0);
    expect(isolated.failedChunkIds).toEqual(["bad-b"]);
    expect(isolated.conserved).toBe(true);
    expect(isolated.graphComplete).toBe(false);
    expect(isolated.retries).toBeLessThanOrEqual(2);
    // bad-b: 1 initial + 2 retries; two good singletons; two multi-chunk bisections.
    expect(isolated.retries).toBe(2);
    expect(isolated.bisections).toBe(2);
    const accounting = reconcileEnrichmentAccounting(plan, isolated);
    expect(accounting.enriched).toBe(2);
    expect(accounting.failed).toBe(1);
    expect(accounting.pending).toBe(0);
    expect(accounting.conserved).toBe(true);
    expect(accounting.graphComplete).toBe(false);
  });

  test("abort cancels cleanly with accurate pending counts across started and unstarted batches", async () => {
    const chunks: EnrichmentChunkInput[] = Array.from({ length: 8 }, (_, index) => ({
      id: `abort-${index}`,
      content: `Rule ${index}: use milliseconds for both paths; legacy exporter emits seconds.`,
      contentHash: contentHashOf(`abort-${index}`),
      topic: "same-topic",
    }));
    const plan = planEnrichmentBatches(chunks, { maxChunksPerCall: 4, maxWindowTokens: 3_200 });
    expect(plan.callCount).toBe(2);
    const [firstBatch, secondBatch] = plan.batches;
    if (firstBatch === undefined || secondBatch === undefined) throw new Error("expected two batches");

    const controller = new AbortController();
    const successExecute: EnrichmentBatchExecutor = async (attemptBatch) => ({
      entities: [],
      relations: [],
      claims: attemptBatch.chunks.map((chunk) => ({
        claimKey: `${chunk.id}#rule`,
        quote: `Rule ${chunk.id.replace("abort-", "")}: use milliseconds for both paths; legacy exporter emits seconds.`,
        chunk: 0,
        verified: true,
      })),
      usage: { inputTokens: 20, outputTokens: 8 },
    });

    const firstResult = await executeEnrichmentBatchWithBisection(firstBatch, successExecute, {
      retryCap: 2,
      signal: controller.signal,
    });
    expect(firstResult.enriched).toBe(4);
    expect(firstResult.aborted).toBe(false);
    expect(firstResult.verifiedQuotesPreserved).toBe(4);

    // Abort before the second batch starts.
    controller.abort("operator cancelled");
    let secondCalls = 0;
    const secondResult = await executeEnrichmentBatchWithBisection(
      secondBatch,
      async () => {
        secondCalls += 1;
        return { entities: [], relations: [], claims: [] };
      },
      { retryCap: 2, signal: controller.signal },
    );
    expect(secondCalls).toBe(0);
    expect(secondResult.aborted).toBe(true);
    expect(secondResult.enriched).toBe(0);
    expect(secondResult.failed).toBe(0);
    expect(secondResult.pending).toBe(4);
    expect(secondResult.pendingChunkIds).toEqual(secondBatch.chunkIds);
    expect(secondResult.conserved).toBe(true);
    expect(secondResult.graphComplete).toBe(false);

    const accounting = reconcileEnrichmentAccounting(plan, [firstResult, secondResult]);
    expect(accounting.totalActive).toBe(8);
    expect(accounting.enriched).toBe(4);
    expect(accounting.failed).toBe(0);
    expect(accounting.pending).toBe(4);
    expect(accounting.skippedLowSignal).toBe(0);
    expect(accounting.skippedAlreadyEnriched).toBe(0);
    expect(accounting.conserved).toBe(true);
    expect(accounting.completedConservation).toBe(false);
    expect(accounting.graphComplete).toBe(false);
    expect(accounting.calls).toBe(1);
    expect(accounting.inputTokens).toBe(20);
    expect(accounting.outputTokens).toBe(8);
    expect(accounting.verifiedQuotesPreserved).toBe(4);

    // Abort mid-call: interrupted chunks are pending, never failed.
    const midController = new AbortController();
    let midCalls = 0;
    const midResult = await executeEnrichmentBatchWithBisection(
      secondBatch,
      async () => {
        midCalls += 1;
        midController.abort("mid-call cancel");
        return {
          entities: [],
          relations: [],
          claims: [],
          usage: { inputTokens: 15, outputTokens: 3 },
        };
      },
      { retryCap: 2, signal: midController.signal },
    );
    expect(midCalls).toBe(1);
    expect(midResult.aborted).toBe(true);
    expect(midResult.enriched).toBe(0);
    expect(midResult.failed).toBe(0);
    expect(midResult.pending).toBe(4);
    expect(midResult.conserved).toBe(true);
    expect(midResult.inputTokens).toBe(15);
    expect(midResult.outputTokens).toBe(3);
    const midAccounting = reconcileEnrichmentAccounting(plan, midResult);
    expect(midAccounting.enriched).toBe(0);
    expect(midAccounting.failed).toBe(0);
    expect(midAccounting.pending).toBe(8);
    expect(midAccounting.conserved).toBe(true);
    expect(midAccounting.graphComplete).toBe(false);
  });
});

describe("p61 strict conservation and cost accounting", () => {
  test("conservation identity, graphComplete formula, quote preservation and strict failures", () => {
    const complete = reconcileEnrichmentAccounting({
      totalActive: 10,
      enriched: 6,
      skippedLowSignal: 2,
      skippedAlreadyEnriched: 1,
      failed: 1,
      pending: 0,
      inputTokens: 900,
      outputTokens: 300,
      calls: 4,
      retries: 1,
      bisections: 2,
      verifiedQuotesProduced: 5,
      verifiedQuotesPreserved: 5,
    });
    expect(complete.conserved).toBe(true);
    expect(complete.completedConservation).toBe(true);
    expect(complete.graphComplete).toBe(false);
    expect(complete.totalTokens).toBe(1_200);
    expect(complete.calls).toBe(4);
    expect(complete.retries).toBe(1);
    expect(complete.bisections).toBe(2);
    expect(complete.quotePreservationOk).toBe(true);
    expect(complete.droppedVerifiedQuotes).toBe(0);
    expect(complete.errors.length).toBe(0);

    const finished = reconcileEnrichmentAccounting({
      totalActive: 10,
      enriched: 7,
      skippedLowSignal: 2,
      skippedAlreadyEnriched: 1,
      failed: 0,
      pending: 0,
      verifiedQuotesProduced: 5,
      verifiedQuotesPreserved: 5,
    });
    expect(finished.conserved).toBe(true);
    expect(finished.completedConservation).toBe(true);
    expect(finished.graphComplete).toBe(true);

    const inflight = reconcileEnrichmentAccounting({
      totalActive: 10,
      enriched: 5,
      skippedLowSignal: 2,
      skippedAlreadyEnriched: 1,
      failed: 1,
      pending: 1,
    });
    expect(inflight.conserved).toBe(true);
    expect(inflight.completedConservation).toBe(false);
    expect(inflight.graphComplete).toBe(false);

    // Strict default throws on a broken conservations or a dropped verified quote.
    expect(() =>
      reconcileEnrichmentAccounting({
        totalActive: 10,
        enriched: 3,
        skippedLowSignal: 2,
        skippedAlreadyEnriched: 1,
        failed: 1,
        pending: 0,
      }),
    ).toThrow(EnrichmentAccountingError);
    const relaxed = reconcileEnrichmentAccounting({
      totalActive: 10,
      enriched: 3,
      skippedLowSignal: 2,
      skippedAlreadyEnriched: 1,
      failed: 1,
      pending: 0,
      strict: false,
    });
    expect(relaxed.conserved).toBe(false);
    expect(relaxed.errors.length).toBeGreaterThan(0);

    expect(() =>
      reconcileEnrichmentAccounting({
        totalActive: 2,
        enriched: 2,
        skippedLowSignal: 0,
        skippedAlreadyEnriched: 0,
        failed: 0,
        pending: 0,
        verifiedQuotesProduced: 4,
        verifiedQuotesPreserved: 3,
      }),
    ).toThrow(EnrichmentAccountingError);
  });

  test("plan-only reconciliation treats unexecuted queued chunks as pending", () => {
    const chunks: EnrichmentChunkInput[] = [
      { id: "a", content: "Ok." },
      { id: "b", content: "Use milliseconds for both paths." },
      { id: "c", content: "Never merge scopes across visibility." },
      { id: "d", content: "API requires milliseconds.", enrichmentState: { contentHash: contentHashOf("API requires milliseconds."), status: "enriched" } },
    ];
    const plan = planEnrichmentBatches(chunks, { maxChunksPerCall: 12, maxWindowTokens: 3_200 });
    expect(plan.totalActive).toBe(4);
    expect(plan.skippedLowSignal).toBe(1);
    expect(plan.skippedAlreadyEnriched).toBe(1);
    expect(plan.queuedChunks).toBe(2);
    const accounting = reconcileEnrichmentAccounting(plan);
    expect(accounting.enriched).toBe(0);
    expect(accounting.failed).toBe(0);
    expect(accounting.pending).toBe(2);
    expect(accounting.skippedLowSignal).toBe(1);
    expect(accounting.skippedAlreadyEnriched).toBe(1);
    expect(accounting.conserved).toBe(true);
    expect(accounting.completedConservation).toBe(false);
    expect(accounting.graphComplete).toBe(false);
  });
});

describe("p61 worker retry accounting", () => {
  test("a flaky singleton recovered on retry is not double-counted as failed", async () => {
    const engine = new CortexEngine({});
    try {
      const human = generateKeypair("human:retry-test", "human");
      const agent = generateKeypair(
        "agent:retry-test",
        "agent",
        "machine-1",
        "human:retry-test",
      );
      engine.registerPrincipal(human);
      engine.registerPrincipal(agent);
      const scopeId = DEFAULT_PRIVATE_SCOPE_ID;
      const docs = 13;
      for (let index = 0; index < docs; index += 1) {
        const marker = index === 5 ? " FLAKY-TOKEN" : "";
        await engine.recordEvidence(
          {
            scopeId,
            content: `Museum of Crypto Art research note ${index}. Colborn Bell founded the Museum of Crypto Art in 2020. The virtual institution curates digital artwork and organizes themed exhibitions inside a browser-based gallery space ${index}. MOCA also publishes interviews, essays and collector guides each season${marker}.`,
            sourceUri: `docs://retry-test/${index}.md`,
          },
          human,
        );
      }

      let flakyBatchCalls = 0;
      let flakySingletonCalls = 0;
      const client: CompilerLlmClient = {
        model: "mock-retry-v1",
        endpointLabel: "mock://retry",
        async completeJson(systemPrompt: string, userPrompt: string) {
          if (systemPrompt === COMMUNITY_SUMMARY_SYSTEM_PROMPT) {
            return {
              json: { title: "Retry test", summary: "Retry accounting test." },
              usage: { inputTokens: 10, outputTokens: 4 },
            };
          }
          if (userPrompt.includes("FLAKY-TOKEN")) {
            const fences = [...userPrompt.matchAll(/<<<CORTEX_CHUNK_/gu)].length;
            if (fences > 1) {
              flakyBatchCalls += 1;
              throw new Error("llm.invalid_json: malformed multi-chunk answer");
            }
            flakySingletonCalls += 1;
            if (flakySingletonCalls === 1) {
              throw new Error("llm.invalid_json: transient singleton failure");
            }
          }
          return {
            json: { entities: [], relations: [], claims: [] },
            usage: { inputTokens: 20, outputTokens: 6 },
          };
        },
      };

      const result = await new GraphEnrichmentWorker({
        engine,
        signer: agent,
        llm: client,
        scopeId,
        concurrency: 4,
        chunksPerCall: 2,
        maxCommunities: 0,
      }).run();

      expect(flakyBatchCalls).toBeGreaterThanOrEqual(1);
      expect(flakySingletonCalls).toBe(2);
      expect(result.failedChunks).toBe(0);
      expect(result.processedChunks).toBe(docs);
      expect(result.scheduler?.active).toBe(true);
      expect(result.scheduler?.failed).toBe(0);
      expect(result.scheduler?.graphComplete).toBe(true);
      expect(result.scheduler?.conserved).toBe(true);
      expect(result.scheduler?.retries).toBeGreaterThanOrEqual(1);
      expect(result.accounting?.totalActive).toBe(docs);
      expect(result.accounting?.enriched).toBe(docs);
      expect(result.accounting?.failed).toBe(0);
      expect(result.accounting?.conserved).toBe(true);
      expect(result.accounting?.graphComplete).toBe(true);
    } finally {
      engine.close();
    }
  }, 30_000);
});
