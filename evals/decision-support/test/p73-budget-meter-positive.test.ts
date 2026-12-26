import { describe, expect, test } from "bun:test";
import {
  P73_BUDGET_METER_SCHEMA,
  estimateSerializedTokens,
  meterEpisode,
  summarizeCampaignBudget,
} from "../src/p73-budget-meter.ts";
import type {
  EpisodeMeterInput,
  EpisodeMeterRecord,
  MeterArm,
} from "../src/p73-budget-meter.ts";

const ARMS: readonly MeterArm[] = [
  "no_memory",
  "full_context",
  "raw_fts_log",
  "native_markdown_memory",
  "retrieval_only",
  "cortex_default",
  "oracle_retrieval",
] as const;

const BUDGETS = [1024, 4096] as const;
const TRIALS = [1, 2, 3] as const;

function completedInput(overrides: Partial<EpisodeMeterInput> = {}): EpisodeMeterInput {
  return {
    taskId: "arc-00",
    arm: "cortex_default",
    budget: 1024,
    trial: 1,
    serializedEvidenceBytes: 400,
    schemaBytes: 40,
    promptBytes: 80,
    outputBytes: 160,
    ingestionBytes: 20,
    retries: 0,
    timedOut: false,
    fallbackOccurred: false,
    elapsedMs: 125,
    ...overrides,
  };
}

describe("p73-budget-meter positive control", () => {
  test("estimateSerializedTokens matches Math.ceil(bytes / 4) at edge byte counts", () => {
    for (const bytes of [0, 1, 4, 4096, 16384]) {
      expect(estimateSerializedTokens(bytes)).toBe(Math.ceil(bytes / 4));
    }
    expect(estimateSerializedTokens(0)).toBe(0);
    expect(estimateSerializedTokens(1)).toBe(1);
    expect(estimateSerializedTokens(4)).toBe(1);
    expect(estimateSerializedTokens(4096)).toBe(1024);
    expect(estimateSerializedTokens(16384)).toBe(4096);
  });

  test("meterEpisode sums all token channels, records completed, and meters USD only when priced", () => {
    const unpriced = meterEpisode(completedInput());
    expect(unpriced.status).toBe("completed");
    expect(unpriced.serializedEvidenceTokens).toBe(100);
    // 400/4 + 40/4 + 80/4 + 160/4 + 20/4 = 100 + 10 + 20 + 40 + 5
    expect(unpriced.totalTokens).toBe(175);
    expect(unpriced.withinEvidenceBudget).toBe(true);
    expect(unpriced.usd).toBeNull();

    const omittedIngestion = meterEpisode(
      completedInput({ ingestionBytes: undefined }),
    );
    expect(omittedIngestion.status).toBe("completed");
    // Ingestion is optional and defaults to zero tokens.
    expect(omittedIngestion.totalTokens).toBe(170);
    expect(omittedIngestion.usd).toBeNull();

    const nullPrice = meterEpisode(completedInput({ unitPricePerMillionUsd: null }));
    expect(nullPrice.status).toBe("completed");
    expect(nullPrice.totalTokens).toBe(175);
    expect(nullPrice.usd).toBeNull();

    const pricePerMillion = 2.5;
    const priced = meterEpisode(
      completedInput({ unitPricePerMillionUsd: pricePerMillion }),
    );
    expect(priced.status).toBe("completed");
    expect(priced.totalTokens).toBe(175);
    expect(priced.usd).not.toBeNull();
    expect(priced.usd).toBeCloseTo((175 * pricePerMillion) / 1_000_000, 12);
  });

  test("meterEpisode marks a non-fitting full_context episode as unavailable_exceeds_budget", () => {
    const nonFitting = meterEpisode(
      completedInput({
        taskId: "arc-full-context",
        arm: "full_context",
        budget: 1024,
        serializedEvidenceBytes: 4100, // 1025 tokens > 1024 budget
        fullContextRawBytes: 16384, // 4096 tokens > 1024 budget
        fullContextTruncated: false,
      }),
    );
    expect(nonFitting.arm).toBe("full_context");
    expect(nonFitting.status).toBe("unavailable_exceeds_budget");
    expect(nonFitting.withinEvidenceBudget).toBe(false);
    expect(nonFitting.usd).toBeNull();
    expect(Array.isArray(nonFitting.violations)).toBe(true);
  });

  test("summarizeCampaignBudget reconciles 1,512 grid cells plus uncapped reference cells", () => {
    const records: EpisodeMeterRecord[] = [];
    for (let arc = 0; arc < 36; arc += 1) {
      const taskId = `arc-${arc.toString().padStart(2, "0")}`;
      for (const arm of ARMS) {
        for (const budget of BUDGETS) {
          for (const trial of TRIALS) {
            records.push(
              meterEpisode(
                completedInput({
                  taskId,
                  arm,
                  budget,
                  trial,
                  elapsedMs: 100 + arc + trial,
                }),
              ),
            );
          }
        }
      }
    }

    expect(records.length).toBe(36 * 7 * 2 * 3);
    expect(records.length).toBe(1512);
    expect(records.every((record) => record.status === "completed")).toBe(true);
    expect(records.every((record) => record.totalTokens === 175)).toBe(true);

    const uncappedReferenceRecords: EpisodeMeterRecord[] = Array.from(
      { length: 3 },
      (_, index) =>
        meterEpisode(
          completedInput({
            taskId: `uncapped-ref-${index}`,
            arm: "full_context",
            budget: 4096,
            trial: 1,
            fullContextRawBytes: 400,
            fullContextTruncated: false,
            elapsedMs: 250 + index,
          }),
        ),
    );
    expect(uncappedReferenceRecords.every((record) => record.status === "completed")).toBe(
      true,
    );

    const summary = summarizeCampaignBudget(records, {
      expectedCells: 1512,
      uncappedReferenceRecords,
    });

    expect(summary.schema).toBe(P73_BUDGET_METER_SCHEMA);
    expect(summary.expectedCells).toBe(1512);
    expect(summary.recordedCells).toBe(1512);
    expect(summary.completedCells).toBe(1512);
    expect(summary.timeoutMisses).toBe(0);
    expect(summary.unavailableCells).toBe(0);
    expect(summary.invalidCells).toBe(0);
    expect(summary.uncappedReferenceCells).toBe(3);
    expect(summary.meanTokensPerCompleted).toBe(175);
    expect(summary.totalUsd).toBeNull();
    expect(summary.ok).toBe(true);
    expect(summary.errors.length).toBe(0);
  });
});
