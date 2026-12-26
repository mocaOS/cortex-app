import { describe, expect, test } from "bun:test";

import {
  P73_BUDGET_METER_SCHEMA,
  estimateSerializedTokens,
  meterEpisode,
  summarizeCampaignBudget,
  type EpisodeMeterInput,
  type EpisodeMeterRecord,
} from "../src/p73-budget-meter.ts";

function baseInput(overrides: Partial<EpisodeMeterInput> = {}): EpisodeMeterInput {
  return {
    taskId: "task-1",
    arm: "cortex_default",
    budget: 1024,
    trial: 1,
    serializedEvidenceBytes: 2048,
    schemaBytes: 400,
    promptBytes: 300,
    outputBytes: 200,
    ingestionBytes: 100,
    retries: 0,
    timedOut: false,
    fallbackOccurred: false,
    elapsedMs: 12.5,
    ...overrides,
  };
}

describe("estimateSerializedTokens", () => {
  test("rounds up bytes/4 and clamps negative input to zero", () => {
    expect(estimateSerializedTokens(0)).toBe(0);
    expect(estimateSerializedTokens(-100)).toBe(0);
    expect(estimateSerializedTokens(1)).toBe(1);
    expect(estimateSerializedTokens(4)).toBe(1);
    expect(estimateSerializedTokens(5)).toBe(2);
    expect(estimateSerializedTokens(1024)).toBe(256);
    expect(estimateSerializedTokens(Number.NaN)).toBe(0);
  });
});

describe("meterEpisode", () => {
  test("meters evidence and total tokens across all cost components", () => {
    const record = meterEpisode(baseInput());
    expect(record).toMatchObject({
      taskId: "task-1",
      arm: "cortex_default",
      budget: 1024,
      trial: 1,
      status: "completed",
      serializedEvidenceTokens: 512,
      totalTokens: 512 + 100 + 75 + 50 + 25,
      withinEvidenceBudget: true,
      elapsedMs: 12.5,
      usd: null,
      violations: [],
    });
  });

  test("treats missing ingestion bytes as zero and flags over-budget evidence", () => {
    const record = meterEpisode(
      baseInput({
        serializedEvidenceBytes: 4097,
        ingestionBytes: undefined,
      }),
    );
    expect(record.serializedEvidenceTokens).toBe(1025);
    expect(record.withinEvidenceBudget).toBe(false);
    expect(record.status).toBe("completed");
  });

  test("keeps withinEvidenceBudget true at the exact budget boundary", () => {
    const record = meterEpisode(
      baseInput({ budget: 4096, serializedEvidenceBytes: 4096 * 4 }),
    );
    expect(record.serializedEvidenceTokens).toBe(4096);
    expect(record.withinEvidenceBudget).toBe(true);
    expect(record.status).toBe("completed");
  });

  test("reports usd only when an explicit nonnegative finite rate is supplied", () => {
    const priced = meterEpisode(
      baseInput({ unitPricePerMillionUsd: 2.5 }),
    );
    expect(priced.usd).not.toBeNull();
    expect(priced.usd!).toBeCloseTo((762 / 1_000_000) * 2.5, 12);

    expect(
      meterEpisode(baseInput({ unitPricePerMillionUsd: 0 })).usd,
    ).toBe(0);
    expect(
      meterEpisode(baseInput({ unitPricePerMillionUsd: null })).usd,
    ).toBeNull();
    expect(
      meterEpisode(baseInput({ unitPricePerMillionUsd: -1 })).usd,
    ).toBeNull();
    expect(
      meterEpisode(baseInput({ unitPricePerMillionUsd: Number.NaN })).usd,
    ).toBeNull();
    expect(
      meterEpisode(baseInput({ unitPricePerMillionUsd: Number.POSITIVE_INFINITY }))
        .usd,
    ).toBeNull();
  });

  test("flags silent fallback as invalid with a violation", () => {
    const record = meterEpisode(
      baseInput({ fallbackOccurred: true, fallbackLabel: undefined }),
    );
    expect(record.status).toBe("invalid_silent_fallback");
    expect(record.violations).toContain("silent_fallback");
  });

  test("accepts labeled fallback as completed without a silent violation", () => {
    const record = meterEpisode(
      baseInput({ fallbackOccurred: true, fallbackLabel: "fts_only" }),
    );
    expect(record.status).toBe("completed");
    expect(record.violations).toEqual([]);
  });

  test("never counts truncated full context as a valid completed arm", () => {
    const record = meterEpisode(
      baseInput({
        arm: "full_context",
        fullContextTruncated: true,
      }),
    );
    expect(record.status).not.toBe("completed");
    expect(record.violations).toContain("full_context_truncated");
  });

  test("marks full context unavailable when raw bytes exceed budget", () => {
    const record = meterEpisode(
      baseInput({
        arm: "full_context",
        budget: 1024,
        serializedEvidenceBytes: 2048,
        fullContextRawBytes: 1024 * 4 + 1,
      }),
    );
    expect(record.status).toBe("unavailable_exceeds_budget");

    const fits = meterEpisode(
      baseInput({
        arm: "full_context",
        budget: 1024,
        serializedEvidenceBytes: 2048,
        fullContextRawBytes: 1024 * 4,
      }),
    );
    expect(fits.status).toBe("completed");
  });

  test("ignores full context raw bytes for other arms", () => {
    const record = meterEpisode(
      baseInput({
        arm: "oracle_retrieval",
        fullContextRawBytes: 1024 * 100,
      }),
    );
    expect(record.status).toBe("completed");
  });

  test("records timeouts as timeout_miss", () => {
    const record = meterEpisode(baseInput({ timedOut: true }));
    expect(record.status).toBe("timeout_miss");
    expect(record.violations).toEqual([]);
  });

  test("keeps silent fallback invalid even when timed out", () => {
    const record = meterEpisode(
      baseInput({ timedOut: true, fallbackOccurred: true }),
    );
    expect(record.status).toBe("invalid_silent_fallback");
  });
});

function record(
  overrides: Partial<EpisodeMeterRecord> = {},
): EpisodeMeterRecord {
  return {
    taskId: "task-1",
    arm: "cortex_default",
    budget: 1024,
    trial: 1,
    status: "completed",
    serializedEvidenceTokens: 512,
    totalTokens: 762,
    withinEvidenceBudget: true,
    elapsedMs: 10,
    usd: 0.001,
    violations: [],
    ...overrides,
  };
}

describe("summarizeCampaignBudget", () => {
  test("reports schema and default expected cell count mismatch", () => {
    const summary = summarizeCampaignBudget([record()]);
    expect(summary.schema).toBe(P73_BUDGET_METER_SCHEMA);
    expect(summary.expectedCells).toBe(1512);
    expect(summary.recordedCells).toBe(1);
    expect(summary.errors.length).toBeGreaterThan(0);
    expect(summary.ok).toBe(false);
  });

  test("counts statuses, mean tokens, uncapped references and priced total", () => {
    const records = [
      record({ totalTokens: 400, usd: 0.25 }),
      record({ totalTokens: 800, usd: 0.75 }),
      record({ status: "timeout_miss", usd: null }),
      record({ status: "unavailable_exceeds_budget", usd: null }),
    ];
    const summary = summarizeCampaignBudget(records, {
      expectedCells: 4,
      uncappedReferenceRecords: [
        record({ arm: "full_context", status: "unavailable_exceeds_budget" }),
      ],
    });
    expect(summary.expectedCells).toBe(4);
    expect(summary.recordedCells).toBe(4);
    expect(summary.completedCells).toBe(2);
    expect(summary.timeoutMisses).toBe(1);
    expect(summary.unavailableCells).toBe(1);
    expect(summary.invalidCells).toBe(0);
    expect(summary.uncappedReferenceCells).toBe(1);
    expect(summary.meanTokensPerCompleted).toBe(600);
    expect(summary.totalUsd).toBe(1);
    expect(summary.errors).toEqual([]);
    expect(summary.ok).toBe(true);
  });

  test("totalUsd is strictly null when any completed record lacks pricing", () => {
    const summary = summarizeCampaignBudget(
      [
        record({ usd: 0.5 }),
        record({ usd: null }),
        record({ status: "timeout_miss", usd: null }),
      ],
      { expectedCells: 3 },
    );
    expect(summary.totalUsd).toBeNull();
    expect(summary.ok).toBe(true);
  });

  test("invalid cells force ok false even when cell counts match", () => {
    const summary = summarizeCampaignBudget(
      [record({ status: "invalid_silent_fallback", usd: null })],
      { expectedCells: 1 },
    );
    expect(summary.invalidCells).toBe(1);
    expect(summary.errors.length).toBeGreaterThan(0);
    expect(summary.errors.join(" ")).toMatch(/invalid cells/);
    expect(summary.ok).toBe(false);
  });

  test("empty completed set yields zero mean and zero total", () => {
    const summary = summarizeCampaignBudget(
      [record({ status: "timeout_miss", usd: null })],
      { expectedCells: 1 },
    );
    expect(summary.completedCells).toBe(0);
    expect(summary.meanTokensPerCompleted).toBe(0);
    expect(summary.totalUsd).toBe(0);
    expect(summary.ok).toBe(true);
  });
});
