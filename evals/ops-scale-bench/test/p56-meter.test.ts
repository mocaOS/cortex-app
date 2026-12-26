/**
 * Wave 56 (Spec 24 §§2, 3.4, 8) — hermetic tests for exact serialized-context
 * metering, freshness timing, latency warm-up exclusion, full cost accounting
 * and amortization.
 *
 * Negative controls cover missing/null rate cards (must yield null, never 0),
 * zero correct tasks, warm-up exclusion, timeouts in latency denominators,
 * invalid measurements, invalid freshness and invalid tokenizers.
 */

import { describe, expect, test } from "bun:test";

import {
  BPE_PROXY_TOKENIZER,
  BYTE_TOKENIZER,
  METER_PHASES,
  RESOURCE_METER_SCHEMA,
  SerializedResourceMeter,
  WORD_TOKENIZER,
  aggregateSerializedContexts,
  countBpeProxyTokens,
  countWordTokens,
  createBpeProxyTokenizer,
  createByteTokenizer,
  createWordTokenizer,
  freshnessSampleFromTimestamps,
  measureSerializedContext,
  summarizeFreshness,
  summarizeResourceMeter,
  utf8ByteLength,
  type ContextTokenizer,
  type FreshnessSample,
  type MeterPhaseMeasurement,
  type MeterTask,
  type RateCard,
  type RateCardInput,
  type ResourceMeterInput,
  type SerializedContextInput,
} from "../src/p56-meter.ts";

const RATES: RateCard = {
  currency: "USD",
  inputPerMillionTokens: 2,
  outputPerMillionTokens: 6,
  retrievalPerCall: 0.01,
  rerankPerCall: 0.02,
  retryPerCall: 0.005,
  computePerSecond: 0.05,
};

const HORIZON_TASKS = 100;

function makePhases(): Record<(typeof METER_PHASES)[number], MeterPhaseMeasurement> {
  return {
    indexing: {
      elapsedMs: 2_000,
      inputTokens: 100_000,
      outputTokens: 0,
      calls: 1,
      computeMs: 5_000,
    },
    enrichment: {
      elapsedMs: 1_500,
      inputTokens: 200_000,
      outputTokens: 40_000,
      calls: 2,
      computeMs: 10_000,
    },
    retrieval: {
      elapsedMs: 400,
      inputTokens: 1_000,
      outputTokens: 0,
      calls: 5,
      computeMs: 200,
    },
    rerank: {
      elapsedMs: 150,
      inputTokens: 5_000,
      outputTokens: 0,
      calls: 5,
      computeMs: 300,
    },
    context: {
      elapsedMs: 5,
      inputTokens: 4_096,
      outputTokens: 0,
      calls: 5,
      computeMs: 10,
    },
    reader: {
      elapsedMs: 900,
      inputTokens: 0,
      outputTokens: 5_000,
      calls: 5,
      computeMs: 800,
    },
    retries: {
      elapsedMs: 250,
      inputTokens: 4_000,
      outputTokens: 1_000,
      calls: 2,
      computeMs: 200,
    },
  };
}

function makeTasks(): MeterTask[] {
  return [
    {
      taskId: "pair-01-a",
      family: "workshops",
      mode: "warm",
      latencyMs: 100,
      outcome: "correct",
    },
    {
      taskId: "pair-01-b",
      family: "workshops",
      mode: "warm",
      latencyMs: 200,
      outcome: "correct",
    },
    {
      taskId: "edge-01",
      family: "workshops",
      mode: "cold",
      latencyMs: 300,
      outcome: "correct",
    },
    {
      taskId: "edge-02",
      family: "maintenance",
      mode: "cold",
      latencyMs: 400,
      outcome: "incorrect",
    },
    {
      taskId: "edge-03",
      family: "maintenance",
      mode: "warm",
      latencyMs: 500,
      outcome: "timeout",
    },
  ];
}

const RESOURCES = {
  peakRssBytes: 536_870_912,
  sqliteBytes: 1_073_741_824,
};

function makeInput(
  overrides: Partial<ResourceMeterInput> = {},
): ResourceMeterInput {
  const value: ResourceMeterInput = {
    rates: { ...RATES },
    horizonTasks: HORIZON_TASKS,
    phases: makePhases(),
    tasks: makeTasks(),
    resources: { ...RESOURCES },
    ...overrides,
  };
  return value;
}

function task(
  taskId: string,
  mode: "cold" | "warm",
  latencyMs: number,
  outcome: MeterTask["outcome"],
  warmup?: boolean,
): MeterTask {
  return {
    taskId,
    mode,
    latencyMs,
    outcome,
    ...(warmup === true ? { warmup: true } : {}),
  };
}

/* -------------------------------------------- serialized context meter */

describe("Wave 56 — serialized context metering", () => {
  test("charges envelopes, field names, fences, instructions and citations; separates raw text and reader output", () => {
    const input: SerializedContextInput = {
      taskId: "task-01",
      instructions: ["Use current evidence.", "Cite sources."],
      items: [
        {
          kind: "tool_call",
          id: "call-1",
          name: "recall",
          payload: { query: "duration unit", scope: "private" },
        },
        {
          kind: "tool_result",
          id: "call-1-result",
          name: "recall",
          payload: { hits: [{ id: "d1" }] },
          text: "The duration unit is milliseconds.",
          citations: [
            {
              source: "docs/decision.md",
              quote: "API durations are ms",
              locator: "§2",
            },
          ],
        },
        {
          kind: "citation",
          name: "exception",
          payload: {
            source: "docs/exception.md",
            quote: "legacy exporter uses seconds",
          },
        },
        {
          kind: "message",
          name: "assistant",
          text: "Patched the exporter.",
        },
      ],
      readerOutputs: ["Patch both paths to milliseconds.", "Cite decision and code."],
    };
    const report = measureSerializedContext(input);

    expect(report.schema).toBe(RESOURCE_METER_SCHEMA);
    expect(report.schema).toBe("cortex/resource-meter@1");
    expect(report.taskId).toBe("task-01");
    expect(report.tokenizer.id).toBe("bpe-proxy@1");
    expect(report.tokenizer.kind).toBe("bpe-proxy");
    expect(report.tokenizer.exact).toBe(false);
    expect(report.tokenizer.deterministic).toBe(true);

    // Every envelope field and fence is present and charged.
    expect(report.transcript).toContain('"kind":"tool_call"');
    expect(report.transcript).toContain('"payload":{"query":"duration unit"');
    expect(report.transcript).toContain("<<<cortex:context-item index=0 kind=instructions");
    expect(report.transcript).toContain("<<<cortex:context-item index=2 kind=tool_call name=recall");
    expect(report.transcript).toContain('"citations":[');
    expect(report.injected.bytes).toBe(utf8ByteLength(report.transcript));
    expect(report.injected.byteTokens).toBe(report.injected.bytes);
    expect(report.injected.tokens).toBe(report.calibration.selectedTokens);
    expect(report.injected.words).toBe(countWordTokens(report.transcript));
    expect(report.injected.bpeProxyTokens).toBe(countBpeProxyTokens(report.transcript));

    const expectedRaw = [
      "Use current evidence.",
      "Cite sources.",
      "The duration unit is milliseconds.",
      "Patched the exporter.",
    ].join("\n");
    expect(report.rawText.bytes).toBe(utf8ByteLength(expectedRaw));
    expect(report.rawText.tokens).toBeLessThan(report.injected.tokens);
    expect(report.envelopeOverhead.bytes).toBeGreaterThan(0);
    expect(report.envelopeOverhead.tokens).toBeGreaterThan(0);
    expect(report.envelopeOverhead.bytes).toBe(
      report.injected.bytes - report.rawText.bytes,
    );
    expect(report.envelopeOverhead.tokens).toBe(
      report.injected.tokens - report.rawText.tokens,
    );

    expect(report.counts).toEqual({
      items: 6,
      instructions: 2,
      toolCalls: 1,
      recallCalls: 1,
      toolCallsByName: { recall: 1 },
      citations: 2,
      fences: 12,
      readerOutputs: 2,
    });

    const expectedReader = [
      "Patch both paths to milliseconds.",
      "Cite decision and code.",
    ].join("\n");
    expect(report.readerOutput.outputs).toBe(2);
    expect(report.readerOutput.bytes).toBe(utf8ByteLength(expectedReader));
    expect(report.readerOutput.tokens).toBeGreaterThan(0);
    expect(report.readerOutput.tokens).toBe(BPE_PROXY_TOKENIZER.countTokens(expectedReader));
    expect(report.readerOutput.tokens).not.toBe(report.injected.tokens);

    // Reader outputs do not alter injected context accounting.
    const withoutReader = measureSerializedContext({ ...input, readerOutputs: [] });
    expect(withoutReader.injected).toEqual(report.injected);
    expect(withoutReader.rawText).toEqual(report.rawText);
    expect(withoutReader.readerOutput.outputs).toBe(0);

    // A tool call with no raw text still pays the full envelope + fence cost.
    const callOnly = measureSerializedContext({
      items: [
        { kind: "tool_call", name: "recall", payload: { query: "duration" } },
      ],
    });
    expect(callOnly.rawText.bytes).toBe(0);
    expect(callOnly.rawText.tokens).toBe(0);
    expect(callOnly.injected.tokens).toBeGreaterThan(0);
    expect(callOnly.envelopeOverhead.tokens).toBe(callOnly.injected.tokens);
    expect(callOnly.injected.bytes).toBeGreaterThan(
      utf8ByteLength('{"query":"duration"}'),
    );

    // Citations increase injected bytes/tokens and are counted explicitly.
    const base = measureSerializedContext({
      items: [{ kind: "tool_result", name: "recall", payload: { hits: [1] } }],
    });
    const withCitation = measureSerializedContext({
      items: [
        { kind: "tool_result", name: "recall", payload: { hits: [1] } },
        {
          kind: "citation",
          payload: { source: "docs/decision.md", quote: "durations are ms" },
        },
      ],
    });
    expect(withCitation.injected.tokens).toBeGreaterThan(base.injected.tokens);
    expect(withCitation.injected.bytes).toBeGreaterThan(base.injected.bytes);
    expect(withCitation.counts.citations).toBe(1);
  });

  test("repeated recall calls accumulate individually, including identical calls", () => {
    const call: SerializedContextInput["items"] = [
      {
        kind: "tool_call",
        id: "recall-1",
        name: "recall",
        payload: { query: "duration unit" },
      },
      {
        kind: "tool_result",
        id: "recall-1-result",
        name: "recall",
        payload: { hits: [{ id: "d1" }] },
        text: "API durations are milliseconds.",
      },
    ];
    const single = measureSerializedContext({ items: call });
    const repeated = measureSerializedContext({
      items: [...(call ?? []), ...(call ?? [])],
    });

    expect(repeated.counts.toolCalls).toBe(2);
    expect(repeated.counts.recallCalls).toBe(2);
    expect(repeated.counts.toolCallsByName).toEqual({ recall: 2 });
    expect(repeated.injected.tokens).toBeGreaterThan(single.injected.tokens);
    expect(repeated.injected.bytes).toBeGreaterThan(single.injected.bytes);
    expect(repeated.rawText.tokens).toBe(
      single.rawText.tokens * 2,
    );
    expect(repeated.envelopeOverhead.tokens).toBeGreaterThan(
      single.envelopeOverhead.tokens,
    );

    const distinct = measureSerializedContext({
      items: [
        ...(call ?? []),
        {
          kind: "tool_call",
          id: "recall-2",
          name: "recall",
          payload: { query: "exception duration" },
        },
      ],
    });
    expect(distinct.counts.recallCalls).toBe(2);
    expect(distinct.counts.toolCalls).toBe(2);
    expect(distinct.injected.tokens).toBeGreaterThan(single.injected.tokens);

    const aggregate = aggregateSerializedContexts([
      single,
      repeated,
      distinct,
    ]);
    expect(aggregate.tasks).toBe(3);
    expect(aggregate.counts.recallCalls).toBe(1 + 2 + 2);
    expect(aggregate.counts.toolCallsByName.recall).toBe(5);
    expect(aggregate.injected.tokens).toBe(
      single.injected.tokens + repeated.injected.tokens + distinct.injected.tokens,
    );
    expect(aggregate.injected.bytes).toBe(
      single.injected.bytes + repeated.injected.bytes + distinct.injected.bytes,
    );
    expect(aggregate.envelopeOverhead.tokens).toBe(
      single.envelopeOverhead.tokens +
        repeated.envelopeOverhead.tokens +
        distinct.envelopeOverhead.tokens,
    );
    expect(aggregate.tokenizerIds).toEqual(["bpe-proxy@1"]);
  });

  test("pluggable deterministic tokenizers carry exact byte/word/BPE-proxy calibration metadata", () => {
    const input: SerializedContextInput = {
      instructions: "Read the current decision.",
      items: [
        {
          kind: "tool_call",
          name: "recall",
          payload: { query: "durations", limit: 4 },
        },
        {
          kind: "tool_result",
          name: "recall",
          payload: { hits: ["ms"] },
          text: "The approved compatibility exception uses seconds.",
        },
      ],
      readerOutputs: ["Use milliseconds."],
    };

    const bytes = measureSerializedContext({ ...input, tokenizer: createByteTokenizer() });
    expect(bytes.tokenizer.id).toBe("utf8-bytes@1");
    expect(bytes.tokenizer.kind).toBe("bytes");
    expect(bytes.tokenizer.exact).toBe(true);
    expect(bytes.calibration.tokenizer).toEqual(bytes.tokenizer);
    expect(bytes.injected.tokens).toBe(bytes.injected.bytes);
    expect(bytes.injected.tokens).toBe(utf8ByteLength(bytes.transcript));
    expect(bytes.calibration.variants.utf8Bytes.tokens).toBe(bytes.injected.bytes);
    expect(bytes.calibration.variants.utf8Bytes.bytesPerToken).toBe(1);
    expect(bytes.calibration.ratios.injectedBytesPerSelectedToken).toBe(1);

    const words = measureSerializedContext({ ...input, tokenizer: createWordTokenizer() });
    expect(words.tokenizer.id).toBe("word-regex@1");
    expect(words.tokenizer.kind).toBe("word");
    expect(words.tokenizer.exact).toBe(true);
    expect(words.injected.tokens).toBe(words.injected.words);
    expect(words.injected.tokens).toBe(countWordTokens(words.transcript));
    expect(words.calibration.variants.word.tokens).toBe(words.injected.words);
    expect(words.calibration.ratios.injectedWordsPerSelectedToken).toBe(1);
    expect(words.calibration.variants.word.bytesPerToken).toBeCloseTo(
      words.injected.bytes / words.injected.words,
      12,
    );

    const proxy = measureSerializedContext({ ...input, tokenizer: createBpeProxyTokenizer() });
    expect(proxy.tokenizer.id).toBe("bpe-proxy@1");
    expect(proxy.tokenizer.exact).toBe(false);
    expect(proxy.injected.tokens).toBe(proxy.injected.bpeProxyTokens);
    expect(proxy.calibration.variants.bpeProxy.tokens).toBe(
      proxy.injected.bpeProxyTokens,
    );
    expect(proxy.calibration.variants.utf8Bytes.tokens).toBe(proxy.injected.bytes);
    expect(proxy.calibration.variants.word.tokens).toBe(proxy.injected.words);
    expect(proxy.calibration.raw.bytes).toBe(proxy.rawText.bytes);
    expect(proxy.calibration.raw.words).toBe(proxy.rawText.words);
    expect(proxy.calibration.raw.bpeProxyTokens).toBe(proxy.rawText.bpeProxyTokens);
    expect(proxy.calibration.ratios.bytesPerBpeProxyToken).toBeCloseTo(
      proxy.injected.bytes / proxy.injected.bpeProxyTokens,
      12,
    );

    const custom: ContextTokenizer = {
      id: "custom-space@1",
      kind: "custom",
      algorithm: "whitespace-separated chunks",
      exact: true,
      deterministic: true,
      countTokens: (text) => text.split(/\s+/u).filter((chunk) => chunk.length > 0).length,
    };
    const customReport = measureSerializedContext({ ...input, tokenizer: custom });
    expect(customReport.tokenizer.id).toBe("custom-space@1");
    expect(customReport.tokenizer.kind).toBe("custom");
    expect(customReport.injected.tokens).toBe(custom.countTokens(customReport.transcript));
    expect(customReport.rawText.tokens).toBe(custom.countTokens(
      [
        "Read the current decision.",
        "The approved compatibility exception uses seconds.",
      ].join("\n"),
    ));
    expect(customReport.readerOutput.tokens).toBe(custom.countTokens("Use milliseconds."));
    expect(customReport.injected.tokens).not.toBe(bytes.injected.tokens);
    expect(BYTE_TOKENIZER.kind).toBe("bytes");
    expect(WORD_TOKENIZER.kind).toBe("word");

    // Deterministic: repeated measurement is identical.
    expect(measureSerializedContext({ ...input, tokenizer: custom })).toEqual(
      customReport,
    );

    // Non-deterministic tokenizer is rejected.
    let counter = 0;
    const flaky: ContextTokenizer = {
      id: "flaky@1",
      kind: "custom",
      algorithm: "changes every call",
      exact: false,
      deterministic: true,
      countTokens: () => {
        counter += 1;
        return counter;
      },
    };
    expect(() => measureSerializedContext({ ...input, tokenizer: flaky })).toThrow(
      TypeError,
    );
  });
});

/* --------------------------------------------------------- freshness */

describe("Wave 56 — freshness timing breakdown", () => {
  test("reports accept, visible, indexed and correction-to-first-fresh-action timings", () => {
    const first = freshnessSampleFromTimestamps({
      taskId: "write-1",
      submittedAtMs: 1_000,
      acceptedAtMs: 1_050,
      visibleAtMs: 1_120,
      indexedAtMs: 1_400,
      correctionCommittedAtMs: 2_000,
      firstFreshActionAtMs: 2_120,
    });
    expect(first.tAcceptMs).toBe(50);
    expect(first.tVisibleMs).toBe(70);
    expect(first.tIndexedMs).toBe(350);
    expect(first.tFirstFreshActionMs).toBe(120);

    const second = freshnessSampleFromTimestamps({
      taskId: "write-2",
      submittedAtMs: 5_000,
      acceptedAtMs: 5_070,
      visibleAtMs: 5_090,
      indexedAtMs: 5_600,
      correctionCommittedAtMs: 6_000,
      firstFreshActionAtMs: 6_180,
    });
    const third: FreshnessSample = {
      taskId: "write-3",
      tAcceptMs: 80,
      tVisibleMs: null,
      tIndexedMs: 900,
      tFirstFreshActionMs: null,
    };

    const report = summarizeFreshness([first, second, third]);
    expect(report.schema).toBe(RESOURCE_METER_SCHEMA);
    expect(report.complete).toBe(true);
    expect(report.count).toBe(3);
    expect(report.incompleteReasons).toEqual([]);

    expect(report.tAcceptMs.count).toBe(3);
    expect(report.tAcceptMs.minMs).toBe(50);
    expect(report.tAcceptMs.p50Ms).toBe(70);
    expect(report.tAcceptMs.p95Ms).toBeCloseTo(79, 10);
    expect(report.tAcceptMs.p99Ms).toBeCloseTo(79.8, 10);
    expect(report.tAcceptMs.maxMs).toBe(80);

    // Visibility is measured only where observed.
    expect(report.tVisibleMs.count).toBe(2);
    expect(report.tVisibleMs.p50Ms).toBe(45);
    expect(report.derived.acceptedToVisible.count).toBe(2);
    expect(report.derived.acceptedToVisible.p50Ms).toBe(45);

    expect(report.tIndexedMs.count).toBe(3);
    expect(report.tIndexedMs.p50Ms).toBe(530);
    expect(report.tIndexedMs.minMs).toBe(350);
    expect(report.tIndexedMs.maxMs).toBe(900);

    // visible -> fully indexed derived only where both endpoints exist.
    expect(report.derived.visibleToFullyIndexed.count).toBe(2);
    expect(report.derived.visibleToFullyIndexed.minMs).toBe(280);
    expect(report.derived.visibleToFullyIndexed.maxMs).toBe(510);
    expect(report.derived.visibleToFullyIndexed.p50Ms).toBe(395);

    expect(report.tFirstFreshActionMs.count).toBe(2);
    expect(report.tFirstFreshActionMs.p50Ms).toBe(150);
    expect(report.derived.correctionToFirstFreshAction.p50Ms).toBe(150);
    expect(report.samples[0]?.visibleToFullyIndexedMs).toBe(280);
  });

  test("flags invalid freshness samples and rejects impossible timestamp order", () => {
    expect(() =>
      freshnessSampleFromTimestamps({
        submittedAtMs: 100,
        acceptedAtMs: 90,
      }),
    ).toThrow(RangeError);

    const invalid = summarizeFreshness([
      {
        taskId: "bad-order",
        tAcceptMs: 10,
        tVisibleMs: 500,
        tIndexedMs: 400,
        tFirstFreshActionMs: 20,
      },
      {
        taskId: "negative",
        tAcceptMs: -1,
        tVisibleMs: null,
        tIndexedMs: null,
      },
    ]);
    expect(invalid.complete).toBe(false);
    expect(invalid.count).toBe(0);
    expect(invalid.incompleteReasons).toContain(
      "freshness_visible_after_indexed:0",
    );
    expect(invalid.incompleteReasons).toContain(
      "invalid_freshness_sample:1:tAcceptMs",
    );
    expect(invalid.tAcceptMs.p50Ms).toBeNull();
    expect(invalid.tVisibleMs.p95Ms).toBeNull();
    expect(invalid.tIndexedMs.p99Ms).toBeNull();
  });
});

/* ------------------------------------------------------- cost & latency */

describe("Wave 56 — cost, latency, warm-up exclusion and amortization", () => {
  test("full meter matches hand-computed phase costs, amortization and resources", () => {
    const report = summarizeResourceMeter(makeInput());

    expect(report.schema).toBe(RESOURCE_METER_SCHEMA);
    expect(report.complete).toBe(true);
    expect(report.incompleteReasons).toEqual([]);
    expect(report.horizonTasks).toBe(100);
    expect(report.rates).toEqual(RATES);
    expect(report.costStatus).toBe("ok");

    expect(Object.keys(report.phases).sort()).toEqual([...METER_PHASES].sort());
    expect(report.phases.indexing?.kind).toBe("setup");
    expect(report.phases.enrichment?.kind).toBe("setup");
    expect(report.phases.context?.kind).toBe("workload");
    expect(report.phases.reader?.kind).toBe("workload");
    expect(report.phases.context?.totalTokens).toBe(4_096);
    expect(report.phases.retries?.calls).toBe(2);

    expect(report.usage).toEqual({
      inputTokens: 314_096,
      outputTokens: 46_000,
      totalTokens: 360_096,
      computeMs: 16_510,
      computeSeconds: 16.51,
      indexingInputTokens: 100_000,
      indexingOutputTokens: 0,
      enrichmentInputTokens: 200_000,
      enrichmentOutputTokens: 40_000,
      retrievalCalls: 5,
      rerankCalls: 5,
      retryCalls: 2,
      contextInputTokens: 4_096,
      readerOutputTokens: 5_000,
      timeouts: 1,
    });

    // Hand-computed per-phase USD:
    // indexing = 100000/1e6*2 + 5000/1000*0.05 = 0.45
    // enrichment = 200000/1e6*2 + 40000/1e6*6 + 10000/1000*0.05 = 1.14
    // retrieval = 1000/1e6*2 + 5*0.01 + 200/1000*0.05 = 0.062
    // rerank = 5000/1e6*2 + 5*0.02 + 300/1000*0.05 = 0.125
    // context = 4096/1e6*2 + 10/1000*0.05 = 0.008692
    // reader = 5000/1e6*6 + 800/1000*0.05 = 0.07
    // retries = 4000/1e6*2 + 1000/1e6*6 + 2*0.005 + 200/1000*0.05 = 0.034
    const breakdown = report.costs.breakdown;
    expect(breakdown).not.toBeNull();
    if (breakdown === null) throw new Error("expected breakdown");
    expect(breakdown.currency).toBe("USD");
    expect(breakdown.byPhase.indexing?.totalUsd).toBeCloseTo(0.45, 12);
    expect(breakdown.byPhase.enrichment?.totalUsd).toBeCloseTo(1.14, 12);
    expect(breakdown.byPhase.retrieval?.totalUsd).toBeCloseTo(0.062, 12);
    expect(breakdown.byPhase.rerank?.totalUsd).toBeCloseTo(0.125, 12);
    expect(breakdown.byPhase.context?.totalUsd).toBeCloseTo(0.008692, 12);
    expect(breakdown.byPhase.reader?.totalUsd).toBeCloseTo(0.07, 12);
    expect(breakdown.byPhase.retries?.totalUsd).toBeCloseTo(0.034, 12);
    expect(breakdown.byPhase.retrieval?.callUsd).toBeCloseTo(0.05, 12);
    expect(breakdown.byPhase.rerank?.callUsd).toBeCloseTo(0.1, 12);
    expect(breakdown.byPhase.retries?.callUsd).toBeCloseTo(0.01, 12);
    expect(breakdown.byPhase.context?.inputTokenUsd).toBeCloseTo(0.008192, 12);
    expect(breakdown.byPhase.reader?.outputTokenUsd).toBeCloseTo(0.03, 12);

    expect(breakdown.inputTokenUsd).toBeCloseTo(0.628192, 12);
    expect(breakdown.outputTokenUsd).toBeCloseTo(0.276, 12);
    expect(breakdown.callUsd).toBeCloseTo(0.16, 12);
    expect(breakdown.computeUsd).toBeCloseTo(0.8255, 12);
    expect(breakdown.setupUsd).toBeCloseTo(1.59, 12);
    expect(breakdown.workloadUsd).toBeCloseTo(0.299692, 12);
    expect(breakdown.totalUsd).toBeCloseTo(1.889692, 12);

    const expectedAmortizedSetup = 1.59 * (5 / 100); // 0.0795
    const expectedTotal = 0.299692 + expectedAmortizedSetup; // 0.379192
    expect(expectedAmortizedSetup).toBeCloseTo(0.0795, 12);
    expect(expectedTotal).toBeCloseTo(0.379192, 12);

    const amortization = report.costs.amortization;
    expect(amortization).not.toBeNull();
    if (amortization === null) throw new Error("expected amortization");
    expect(amortization.horizonTasks).toBe(100);
    expect(amortization.attemptedTasks).toBe(5);
    expect(amortization.correctTasks).toBe(3);
    expect(amortization.amortizedSetupFactor).toBe(5 / 100);
    expect(amortization.setupCostUsd).toBeCloseTo(1.59, 12);
    expect(amortization.amortizedSetupCostUsd).toBeCloseTo(0.0795, 12);
    expect(amortization.workloadCostUsd).toBeCloseTo(0.299692, 12);
    expect(amortization.totalCostUsd).toBeCloseTo(0.379192, 12);
    expect(amortization.unamortizedTotalCostUsd).toBeCloseTo(1.889692, 12);
    expect(amortization.costPerTaskUsd).toBeCloseTo(0.379192 / 5, 12);
    expect(amortization.costPerCorrectTaskUsd).toBeCloseTo(0.379192 / 3, 12);
    expect(amortization.unamortizedCostPerCorrectTaskUsd).toBeCloseTo(
      1.889692 / 3,
      12,
    );

    expect(report.costUsd).toBeCloseTo(0.379192, 12);
    expect(report.costPerTaskUsd).toBeCloseTo(0.0758384, 12);
    expect(report.costPerCorrectTaskUsd).toBeCloseTo(0.379192 / 3, 12);
    expect(report.unamortizedCostUsd).toBeCloseTo(1.889692, 12);
    expect(report.unamortizedCostPerCorrectTaskUsd).toBeCloseTo(1.889692 / 3, 12);
    expect(report.costs.costUsd).toBeCloseTo(report.costUsd ?? Number.NaN, 12);
    expect(report.costPerCorrectTaskUsd).not.toBe(0);

    // Longer horizon changes amortization only, never workload or setup cost.
    const longer = summarizeResourceMeter(makeInput({ horizonTasks: 200 }));
    expect(longer.costs.breakdown?.workloadUsd).toBeCloseTo(0.299692, 12);
    expect(longer.costs.breakdown?.setupUsd).toBeCloseTo(1.59, 12);
    expect(longer.costs.amortizedSetupCostUsd).toBeCloseTo(0.03975, 12);
    expect(longer.costUsd).toBeCloseTo(0.299692 + 0.03975, 12);
    expect(longer.costPerCorrectTaskUsd).toBeCloseTo(
      (0.299692 + 1.59 * (5 / 200)) / 3,
      12,
    );

    expect(report.resources).toEqual(RESOURCES);
    expect(report.resources?.peakRssBytes).toBe(536_870_912);
    expect(report.resources?.sqliteBytes).toBe(1_073_741_824);
  });

  test("cold and warm percentiles keep timeouts in denominators", () => {
    const report = summarizeResourceMeter(makeInput());
    expect(report.latency.cold).toEqual({
      count: 2,
      minMs: 300,
      p50Ms: 350,
      p95Ms: 395,
      p99Ms: 399,
      maxMs: 400,
      meanMs: 350,
      timeouts: 0,
    });
    expect(report.latency.warm.count).toBe(3);
    expect(report.latency.warm.p50Ms).toBeCloseTo(200, 10);
    expect(report.latency.warm.p95Ms).toBeCloseTo(470, 10);
    expect(report.latency.warm.p99Ms).toBeCloseTo(494, 10);
    expect(report.latency.warm.maxMs).toBe(500);
    expect(report.latency.warm.timeouts).toBe(1);
    expect(report.latency.all.count).toBe(5);
    expect(report.latency.all.maxMs).toBe(500);
    expect(report.latency.denominators).toEqual({
      cold: 2,
      warm: 3,
      all: 5,
      timeouts: 1,
    });
    expect(report.tasks).toEqual({
      attempted: 5,
      correct: 3,
      incorrect: 1,
      abstained: 0,
      timeouts: 1,
      errors: 0,
      successRate: 3 / 5,
      timeoutRate: 1 / 5,
      totalSamples: 5,
      warmupExcluded: 0,
      byMode: {
        cold: {
          attempted: 2,
          correct: 1,
          incorrect: 1,
          abstained: 0,
          timeouts: 0,
          errors: 0,
          successRate: 0.5,
          timeoutRate: 0,
        },
        warm: {
          attempted: 3,
          correct: 2,
          incorrect: 0,
          abstained: 0,
          timeouts: 1,
          errors: 0,
          successRate: 2 / 3,
          timeoutRate: 1 / 3,
        },
      },
    });
  });

  test("missing or null rate cards yield null costs with missing_rates, never 0", () => {
    const cases: Array<{
      name: string;
      rates: RateCardInput | null | undefined;
      expectedField: string;
    }> = [
      { name: "undefined card", rates: undefined, expectedField: "currency" },
      { name: "null card", rates: null, expectedField: "inputPerMillionTokens" },
      {
        name: "null input tariff",
        rates: { ...RATES, inputPerMillionTokens: null },
        expectedField: "inputPerMillionTokens",
      },
      {
        name: "null output tariff",
        rates: { ...RATES, outputPerMillionTokens: null },
        expectedField: "outputPerMillionTokens",
      },
      {
        name: "missing retrieval tariff",
        rates: { ...RATES, retrievalPerCall: undefined },
        expectedField: "retrievalPerCall",
      },
      {
        name: "null rerank tariff",
        rates: { ...RATES, rerankPerCall: null },
        expectedField: "rerankPerCall",
      },
      {
        name: "null compute tariff",
        rates: { ...RATES, computePerSecond: null },
        expectedField: "computePerSecond",
      },
      {
        name: "non-USD card",
        rates: { ...RATES, currency: "EUR" },
        expectedField: "currency",
      },
      {
        name: "negative tariff",
        rates: { ...RATES, retryPerCall: -0.01 },
        expectedField: "retryPerCall",
      },
    ];

    for (const item of cases) {
      const report = summarizeResourceMeter(makeInput({ rates: item.rates }));
      expect(report.costStatus, item.name).toBe("missing_rates");
      expect(report.costUsd, item.name).toBeNull();
      expect(report.costPerTaskUsd, item.name).toBeNull();
      expect(report.costPerCorrectTaskUsd, item.name).toBeNull();
      expect(report.unamortizedCostUsd, item.name).toBeNull();
      expect(report.unamortizedCostPerCorrectTaskUsd, item.name).toBeNull();
      expect(report.costUsd, item.name).not.toBe(0);
      expect(report.costPerCorrectTaskUsd, item.name).not.toBe(0);
      expect(report.costs.costStatus, item.name).toBe("missing_rates");
      expect(report.costs.costUsd, item.name).toBeNull();
      expect(report.costs.costPerCorrectTaskUsd, item.name).toBeNull();
      expect(report.costs.breakdown, item.name).toBeNull();
      expect(report.costs.amortization, item.name).toBeNull();
      expect(report.rates, item.name).toBeNull();
      expect(report.missingRateFields, item.name).toContain(item.expectedField);
      expect(report.complete, item.name).toBe(false);
      // Usage remains measured and visible even when tariffs are unknown.
      expect(report.usage.inputTokens, item.name).toBe(314_096);
      expect(report.tasks.correct, item.name).toBe(3);
    }

    // An explicit zero tariff is a known free rate, not a missing rate.
    const free = summarizeResourceMeter(
      makeInput({
        rates: {
          currency: "USD",
          inputPerMillionTokens: 0,
          outputPerMillionTokens: 0,
          retrievalPerCall: 0,
          rerankPerCall: 0,
          retryPerCall: 0,
          computePerSecond: 0,
        },
      }),
    );
    expect(free.complete).toBe(true);
    expect(free.costStatus).toBe("ok");
    expect(free.costUsd).toBe(0);
    expect(free.costPerCorrectTaskUsd).toBe(0);
    expect(free.costPerTaskUsd).toBe(0);
  });

  test("zero correct tasks yield null costPerCorrectTaskUsd with zero_successes while timeouts stay attempted", () => {
    const tasks: MeterTask[] = [
      task("zero-1", "cold", 120, "incorrect"),
      task("zero-2", "warm", 80, "abstained"),
      task("zero-3", "cold", 900, "timeout"),
      task("zero-4", "warm", 300, "error"),
    ];
    const report = summarizeResourceMeter(makeInput({ tasks }));

    expect(report.complete).toBe(true);
    expect(report.tasks.attempted).toBe(4);
    expect(report.tasks.correct).toBe(0);
    expect(report.tasks.timeouts).toBe(1);
    expect(report.tasks.errors).toBe(1);
    expect(report.tasks.successRate).toBe(0);
    expect(report.tasks.timeoutRate).toBe(1 / 4);
    expect(report.latency.cold.count).toBe(2);
    expect(report.latency.cold.timeouts).toBe(1);
    expect(report.latency.cold.maxMs).toBe(900);
    expect(report.latency.warm.count).toBe(2);
    expect(report.latency.warm.timeouts).toBe(0);
    expect(report.latency.all.count).toBe(4);
    expect(report.latency.all.timeouts).toBe(1);
    expect(report.latency.denominators.timeouts).toBe(1);

    expect(report.costStatus).toBe("zero_successes");
    expect(report.costPerCorrectTaskUsd).toBeNull();
    expect(report.unamortizedCostPerCorrectTaskUsd).toBeNull();
    expect(report.costPerCorrectTaskUsd).not.toBe(0);
    expect(report.costs.costStatus).toBe("zero_successes");
    expect(report.costs.costPerCorrectTaskUsd).toBeNull();
    expect(report.costs.amortization?.costPerCorrectTaskUsd).toBeNull();
    expect(report.costs.amortization?.correctTasks).toBe(0);
    expect(report.costUsd).toBeCloseTo(0.299692 + 1.59 * (4 / 100), 12);
    expect(report.costPerTaskUsd).toBeCloseTo(
      (0.299692 + 1.59 * (4 / 100)) / 4,
      12,
    );

    // Empty task set: zero successes, null per-correct and per-task costs.
    const empty = summarizeResourceMeter(makeInput({ tasks: [] }));
    expect(empty.complete).toBe(true);
    expect(empty.costStatus).toBe("zero_successes");
    expect(empty.tasks.attempted).toBe(0);
    expect(empty.tasks.successRate).toBeNull();
    expect(empty.tasks.timeoutRate).toBeNull();
    expect(empty.latency.cold.count).toBe(0);
    expect(empty.latency.cold.p50Ms).toBeNull();
    expect(empty.costUsd).toBeCloseTo(0.299692, 12);
    expect(empty.costPerTaskUsd).toBeNull();
    expect(empty.costPerCorrectTaskUsd).toBeNull();

    // Missing rates dominate zero-success reporting.
    const missing = summarizeResourceMeter(makeInput({ rates: null, tasks }));
    expect(missing.costStatus).toBe("missing_rates");
    expect(missing.costUsd).toBeNull();
    expect(missing.costPerCorrectTaskUsd).toBeNull();
  });

  test("warm-up runs are explicitly excluded from warm percentiles and outcomes", () => {
    const warmups: MeterTask[] = Array.from({ length: 5 }, (_, index) =>
      task(`warmup-${index}`, "warm", 5_000 + index, "correct", true),
    );
    const measured: MeterTask[] = [
      task("measured-warm-1", "warm", 100, "correct"),
      task("measured-warm-2", "warm", 200, "correct"),
      task("measured-warm-timeout", "warm", 500, "timeout"),
      task("measured-cold-1", "cold", 300, "correct"),
      task("measured-cold-timeout", "cold", 700, "timeout"),
    ];
    const report = summarizeResourceMeter(
      makeInput({ tasks: [...warmups, ...measured] }),
    );

    expect(report.latency.warmup.warmupRuns).toBe(0);
    expect(report.latency.warmup.excluded).toBe(5);
    expect(report.latency.warmup.excludedTaskIds).toEqual([
      "warmup-0",
      "warmup-1",
      "warmup-2",
      "warmup-3",
      "warmup-4",
    ]);
    expect(report.latency.warm.count).toBe(3);
    expect(report.latency.warm.minMs).toBe(100);
    expect(report.latency.warm.maxMs).toBe(500);
    expect(report.latency.warm.p50Ms).toBeCloseTo(200, 10);
    expect(report.latency.warm.p95Ms).toBeCloseTo(470, 10);
    expect(report.latency.warm.p99Ms).toBeCloseTo(494, 10);
    expect(report.latency.warm.timeouts).toBe(1);
    expect(report.latency.cold.count).toBe(2);
    expect(report.latency.cold.maxMs).toBe(700);
    expect(report.latency.cold.timeouts).toBe(1);
    expect(report.latency.all.count).toBe(5);
    expect(report.latency.denominators).toEqual({
      cold: 2,
      warm: 3,
      all: 5,
      timeouts: 2,
    });

    // Warm-ups are excluded from scored outcomes and cost denominators too.
    expect(report.tasks.totalSamples).toBe(10);
    expect(report.tasks.warmupExcluded).toBe(5);
    expect(report.tasks.attempted).toBe(5);
    expect(report.tasks.correct).toBe(3);
    expect(report.tasks.timeouts).toBe(2);
    expect(report.tasks.successRate).toBe(3 / 5);
    expect(report.tasks.timeoutRate).toBe(2 / 5);
    expect(report.costs.amortization?.attemptedTasks).toBe(5);
    expect(report.costPerCorrectTaskUsd).toBeCloseTo(
      (0.299692 + 1.59 * (5 / 100)) / 3,
      12,
    );

    // Leading unmarked warm samples are excluded when warmupRuns is explicit;
    // a later flagged warm-up is also excluded.
    const unmarkedWarmups: MeterTask[] = Array.from({ length: 5 }, (_, index) =>
      task(`lead-warmup-${index}`, "warm", 6_000 + index, "correct"),
    );
    const leading = summarizeResourceMeter(
      makeInput({
        warmupRuns: 5,
        tasks: [
          ...unmarkedWarmups,
          task("warm-1", "warm", 100, "correct"),
          task("warm-2", "warm", 200, "correct"),
          task("warm-3", "warm", 300, "correct"),
          task("warm-late-flag", "warm", 8_000, "timeout", true),
          task("cold-1", "cold", 400, "correct"),
        ],
      }),
    );
    expect(leading.latency.warmup.warmupRuns).toBe(5);
    expect(leading.latency.warmup.excluded).toBe(6);
    expect(leading.latency.warm.count).toBe(3);
    expect(leading.latency.warm.maxMs).toBe(300);
    expect(leading.latency.warm.p50Ms).toBeCloseTo(200, 10);
    expect(leading.latency.warm.p95Ms).toBeCloseTo(290, 10);
    expect(leading.latency.warm.p99Ms).toBeCloseTo(298, 10);
    expect(leading.latency.warm.timeouts).toBe(0);
    expect(leading.tasks.attempted).toBe(4);
    expect(leading.tasks.correct).toBe(4);
    expect(leading.tasks.warmupExcluded).toBe(6);
    expect(leading.tasks.totalSamples).toBe(10);
    expect(leading.tasks.timeoutRate).toBe(0);
  });

  test("incomplete measurements and invalid inputs leave costs null with honest reasons", () => {
    const missingPhase = makeInput();
    delete (missingPhase.phases as Partial<typeof missingPhase.phases>)?.reader;
    const missingReader = summarizeResourceMeter(missingPhase);
    expect(missingReader.complete).toBe(false);
    expect(missingReader.incompleteReasons).toContain("missing_phase:reader");
    expect(missingReader.costStatus).toBe("missing_measurements");
    expect(missingReader.costUsd).toBeNull();
    expect(missingReader.costPerCorrectTaskUsd).toBeNull();

    const negativePhase = makeInput();
    if (negativePhase.phases?.retrieval !== undefined) {
      negativePhase.phases = {
        ...negativePhase.phases,
        retrieval: { ...negativePhase.phases.retrieval, inputTokens: -1 },
      };
    }
    const negative = summarizeResourceMeter(negativePhase);
    expect(negative.complete).toBe(false);
    expect(negative.incompleteReasons).toContain(
      "invalid_phase:retrieval:inputTokens",
    );
    expect(negative.costStatus).toBe("missing_measurements");

    const missingPhases = summarizeResourceMeter(makeInput({ phases: undefined }));
    expect(missingPhases.incompleteReasons).toContain("missing_phases");
    expect(missingPhases.costUsd).toBeNull();

    const missingResources = summarizeResourceMeter(
      makeInput({ resources: null }),
    );
    expect(missingResources.incompleteReasons).toContain("missing_resources");
    expect(missingResources.costStatus).toBe("missing_measurements");
    expect(missingResources.resources).toBeNull();

    const invalidHorizon = summarizeResourceMeter(makeInput({ horizonTasks: 0 }));
    expect(invalidHorizon.complete).toBe(false);
    expect(invalidHorizon.incompleteReasons).toContain("invalid_horizon");
    expect(invalidHorizon.costStatus).toBe("invalid_horizon");
    expect(invalidHorizon.costUsd).toBeNull();
    expect(invalidHorizon.costPerCorrectTaskUsd).toBeNull();

    const invalidTask = makeInput();
    invalidTask.tasks = [
      {
        taskId: "bad",
        mode: "warm",
        latencyMs: -5,
        outcome: "correct",
      },
      ...makeTasks(),
    ];
    const invalidTasksReport = summarizeResourceMeter(invalidTask);
    expect(invalidTasksReport.complete).toBe(false);
    expect(invalidTasksReport.incompleteReasons).toContain("invalid_task:0");
    expect(invalidTasksReport.costStatus).toBe("missing_measurements");
    expect(invalidTasksReport.costUsd).toBeNull();

    const missingTasks = summarizeResourceMeter(makeInput({ tasks: undefined }));
    expect(missingTasks.incompleteReasons).toContain("missing_tasks");
    expect(missingTasks.costStatus).toBe("missing_measurements");

    const badWarmupRuns = summarizeResourceMeter(makeInput({ warmupRuns: -1 }));
    expect(badWarmupRuns.complete).toBe(false);
    expect(badWarmupRuns.incompleteReasons).toContain("invalid_warmup_runs");

    const badFreshness = summarizeResourceMeter(
      makeInput({
        freshness: [
          {
            taskId: "bad",
            tAcceptMs: 10,
            tVisibleMs: 50,
            tIndexedMs: 40,
          },
        ],
      }),
    );
    expect(badFreshness.complete).toBe(false);
    expect(badFreshness.freshness.complete).toBe(false);
    expect(badFreshness.incompleteReasons).toContain(
      "freshness_visible_after_indexed:0",
    );

    const nullInput = summarizeResourceMeter(
      null as unknown as ResourceMeterInput,
    );
    expect(nullInput.complete).toBe(false);
    expect(nullInput.costStatus).toBe("missing_rates");
    expect(nullInput.costUsd).toBeNull();
    expect(nullInput.costPerCorrectTaskUsd).toBeNull();
    expect(nullInput.tasks.attempted).toBe(0);
  });

  test("SerializedResourceMeter accumulates phases, tasks, freshness, contexts and resources deterministically", () => {
    const meter = new SerializedResourceMeter({
      rates: RATES,
      horizonTasks: HORIZON_TASKS,
      warmupRuns: 0,
    });
    const phases = makePhases();
    for (const phase of METER_PHASES) {
      if (phase === "retrieval") {
        // Split phase across calls; the meter sums elapsed, tokens, calls, compute.
        meter.recordPhase("retrieval", {
          elapsedMs: 150,
          inputTokens: 400,
          outputTokens: 0,
          calls: 2,
          computeMs: 80,
        });
        meter.recordPhase("retrieval", {
          elapsedMs: 250,
          inputTokens: 600,
          outputTokens: 0,
          calls: 3,
          computeMs: 120,
        });
      } else {
        meter.recordPhase(phase, phases[phase]);
      }
    }
    for (const item of makeTasks()) meter.recordTask(item);

    const freshness = freshnessSampleFromTimestamps({
      taskId: "write-1",
      submittedAtMs: 0,
      acceptedAtMs: 25,
      visibleAtMs: 75,
      indexedAtMs: 250,
      correctionCommittedAtMs: 1_000,
      firstFreshActionAtMs: 1_090,
    });
    meter.recordFreshness(freshness);

    const contextInput: SerializedContextInput = {
      taskId: "ctx-1",
      instructions: ["Use current evidence."],
      items: [
        {
          kind: "tool_call",
          name: "recall",
          payload: { query: "duration unit" },
        },
        {
          kind: "tool_result",
          name: "recall",
          payload: { hits: [{ id: "d1" }] },
          text: "API durations are milliseconds.",
          citations: [{ source: "docs/decision.md" }],
        },
      ],
      readerOutputs: ["Use milliseconds."],
    };
    const firstReport = meter.recordSerializedContext(contextInput);
    const secondReport = meter.recordSerializedContext({
      taskId: "ctx-2",
      items: [
        {
          kind: "tool_call",
          name: "recall",
          payload: { query: "legacy exception" },
        },
      ],
    });

    const beforeResources = meter.summarize();
    expect(beforeResources.complete).toBe(false);
    expect(beforeResources.incompleteReasons).toContain("missing_resources");
    expect(beforeResources.costStatus).toBe("missing_measurements");
    expect(beforeResources.costPerCorrectTaskUsd).toBeNull();
    expect(beforeResources.phases.retrieval?.inputTokens).toBe(1_000);
    expect(beforeResources.phases.retrieval?.calls).toBe(5);
    expect(beforeResources.phases.retrieval?.elapsedMs).toBe(400);
    expect(beforeResources.phases.retrieval?.computeMs).toBe(200);

    meter.recordResources(RESOURCES);
    const report = meter.summarize();
    expect(report.complete).toBe(true);
    expect(report.costStatus).toBe("ok");
    expect(report.phases).toEqual(summarizeResourceMeter(makeInput()).phases);
    expect(report.usage).toEqual(summarizeResourceMeter(makeInput()).usage);
    expect(report.tasks).toEqual(summarizeResourceMeter(makeInput()).tasks);
    expect(report.freshness.count).toBe(1);
    expect(report.freshness.tAcceptMs.p50Ms).toBe(25);
    expect(report.freshness.tVisibleMs.p50Ms).toBe(50);
    expect(report.freshness.tIndexedMs.p50Ms).toBe(225);
    expect(report.freshness.tFirstFreshActionMs.p50Ms).toBe(90);
    expect(report.serializedContext?.tasks).toBe(2);
    expect(report.serializedContext?.counts.recallCalls).toBe(2);
    expect(report.serializedContext?.injected.tokens).toBe(
      firstReport.injected.tokens + secondReport.injected.tokens,
    );
    expect(report.serializedContext?.readerOutput.tokens).toBe(
      firstReport.readerOutput.tokens,
    );
    expect(report.costUsd).toBeCloseTo(0.379192, 12);
    expect(report).toEqual(
      summarizeResourceMeter({
        ...makeInput({
          freshness: [freshness],
          serializedContext: aggregateSerializedContexts([
            firstReport,
            secondReport,
          ]),
        }),
      }),
    );

    // The accumulator defaults to null rates and never fabricates zero cost.
    const noRatesMeter = new SerializedResourceMeter({
      horizonTasks: HORIZON_TASKS,
    });
    for (const phase of METER_PHASES) {
      noRatesMeter.recordPhase(phase, phases[phase]);
    }
    for (const item of makeTasks()) noRatesMeter.recordTask(item);
    noRatesMeter.recordResources(RESOURCES);
    const noRates = noRatesMeter.summarize();
    expect(noRates.complete).toBe(false);
    expect(noRates.costStatus).toBe("missing_rates");
    expect(noRates.costUsd).toBeNull();
    expect(noRates.costPerCorrectTaskUsd).toBeNull();
    expect(noRates.costPerCorrectTaskUsd).not.toBe(0);
  });
});
