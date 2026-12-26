import { describe, expect, test } from "bun:test";
import {
  meterEpisode,
  summarizeCampaignBudget,
  type EpisodeMeterInput,
} from "../src/p73-budget-meter.ts";

function baseInput(overrides: Partial<EpisodeMeterInput> = {}): EpisodeMeterInput {
  return {
    taskId: "negative-control-task",
    arm: "cortex_default",
    budget: 1024,
    trial: 0,
    serializedEvidenceBytes: 400,
    schemaBytes: 120,
    promptBytes: 240,
    outputBytes: 100,
    ingestionBytes: 80,
    retries: 0,
    timedOut: false,
    fallbackOccurred: false,
    elapsedMs: 120,
    unitPricePerMillionUsd: 1.5,
    ...overrides,
  };
}

describe("p73-budget-meter negative controls", () => {
  test("rejects silent fallback when fallbackOccurred lacks fallbackLabel", () => {
    const record = meterEpisode(
      baseInput({
        taskId: "silent-fallback-task",
        fallbackOccurred: true,
      }),
    );

    expect(record.status).toBe("invalid_silent_fallback");
    expect(record.violations.length).toBeGreaterThan(0);

    const summary = summarizeCampaignBudget([record], { expectedCells: 1 });
    expect(summary.ok).toBe(false);
    expect(summary.errors.length).toBeGreaterThan(0);
  });

  test("flags truncated full_context with non-empty violations", () => {
    const record = meterEpisode(
      baseInput({
        taskId: "truncated-full-context-task",
        arm: "full_context",
        budget: 1024,
        fullContextRawBytes: 1_000_000,
        fullContextTruncated: true,
      }),
    );

    expect(record.violations.length).toBeGreaterThan(0);
  });

  test("rejects summary with fewer records than expectedCells and preserves timeout_miss", () => {
    const timeoutRecord = meterEpisode(
      baseInput({
        taskId: "timeout-task",
        timedOut: true,
      }),
    );
    expect(timeoutRecord.status).toBe("timeout_miss");

    const completedRecord = meterEpisode(
      baseInput({
        taskId: "completed-task",
      }),
    );

    const summaryWithoutTimeout = summarizeCampaignBudget([completedRecord], {
      expectedCells: 2,
    });
    expect(summaryWithoutTimeout.recordedCells).toBeLessThan(summaryWithoutTimeout.expectedCells);
    expect(summaryWithoutTimeout.ok).toBe(false);
    expect(summaryWithoutTimeout.errors.length).toBeGreaterThan(0);

    const summaryWithTimeoutOnly = summarizeCampaignBudget([timeoutRecord], {
      expectedCells: 2,
    });
    expect(summaryWithTimeoutOnly.ok).toBe(false);
    expect(timeoutRecord.status).toBe("timeout_miss");
  });

  test("keeps usd and totalUsd null when price is missing", () => {
    const nullPriceRecord = meterEpisode(
      baseInput({
        taskId: "null-price-task",
        unitPricePerMillionUsd: null,
      }),
    );
    expect(nullPriceRecord.usd).toBeNull();

    const nullPriceSummary = summarizeCampaignBudget([nullPriceRecord], {
      expectedCells: 1,
    });
    expect(nullPriceSummary.totalUsd).toBeNull();

    const base = baseInput({ taskId: "omitted-price-task" });
    const { unitPricePerMillionUsd: _omittedPrice, ...inputWithoutPrice } = base;
    const omittedPriceRecord = meterEpisode(inputWithoutPrice);
    expect(omittedPriceRecord.usd).toBeNull();

    const omittedPriceSummary = summarizeCampaignBudget([omittedPriceRecord], {
      expectedCells: 1,
    });
    expect(omittedPriceSummary.totalUsd).toBeNull();
  });
});
