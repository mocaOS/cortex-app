/**
 * Budget metering for decision-support episodes.
 *
 * Token counts are deterministic estimates over serialized UTF-8 byte counts
 * (one token per four bytes, rounded up). Prices are only reported when an
 * explicit nonnegative USD-per-million-token rate is supplied; absent pricing
 * never becomes a fabricated zero.
 */

export const P73_BUDGET_METER_SCHEMA = 'cortex/p73-budget-meter@1' as const;

export type MeterArm =
  | 'no_memory'
  | 'full_context'
  | 'raw_fts_log'
  | 'native_markdown_memory'
  | 'retrieval_only'
  | 'cortex_default'
  | 'oracle_retrieval';

export interface EpisodeMeterInput {
  taskId: string;
  arm: MeterArm;
  budget: 1024 | 4096;
  trial: number;
  serializedEvidenceBytes: number;
  schemaBytes: number;
  promptBytes: number;
  outputBytes: number;
  ingestionBytes?: number;
  retries: number;
  timedOut: boolean;
  fallbackOccurred: boolean;
  fallbackLabel?: string;
  fullContextRawBytes?: number;
  fullContextTruncated?: boolean;
  elapsedMs: number;
  unitPricePerMillionUsd?: number | null;
}

export interface EpisodeMeterRecord {
  taskId: string;
  arm: MeterArm;
  budget: 1024 | 4096;
  trial: number;
  status:
    | 'completed'
    | 'timeout_miss'
    | 'unavailable_exceeds_budget'
    | 'invalid_silent_fallback';
  serializedEvidenceTokens: number;
  totalTokens: number;
  withinEvidenceBudget: boolean;
  elapsedMs: number;
  usd: number | null;
  violations: string[];
}

export interface CampaignBudgetSummary {
  schema: typeof P73_BUDGET_METER_SCHEMA;
  expectedCells: number;
  recordedCells: number;
  completedCells: number;
  timeoutMisses: number;
  unavailableCells: number;
  invalidCells: number;
  uncappedReferenceCells: number;
  meanTokensPerCompleted: number;
  totalUsd: number | null;
  ok: boolean;
  errors: string[];
}

export function estimateSerializedTokens(bytes: number): number {
  if (Number.isNaN(bytes)) return 0;
  return Math.ceil(Math.max(0, bytes) / 4);
}

export function meterEpisode(input: EpisodeMeterInput): EpisodeMeterRecord {
  const serializedEvidenceTokens = estimateSerializedTokens(
    input.serializedEvidenceBytes,
  );
  const totalTokens =
    serializedEvidenceTokens +
    estimateSerializedTokens(input.schemaBytes) +
    estimateSerializedTokens(input.promptBytes) +
    estimateSerializedTokens(input.outputBytes) +
    estimateSerializedTokens(input.ingestionBytes ?? 0);

  const withinEvidenceBudget = serializedEvidenceTokens <= input.budget;

  const violations: string[] = [];
  let status: EpisodeMeterRecord['status'] = 'completed';

  if (input.fallbackOccurred && !input.fallbackLabel) {
    violations.push('silent_fallback');
    status = 'invalid_silent_fallback';
  }

  const fullContextTruncated =
    input.arm === 'full_context' && input.fullContextTruncated === true;
  if (fullContextTruncated) {
    violations.push('full_context_truncated');
  }

  const fullContextExceedsBudget =
    input.arm === 'full_context' &&
    input.fullContextRawBytes !== undefined &&
    estimateSerializedTokens(input.fullContextRawBytes) > input.budget;

  if (status !== 'invalid_silent_fallback') {
    if (fullContextTruncated || fullContextExceedsBudget) {
      status = 'unavailable_exceeds_budget';
    } else if (input.timedOut === true) {
      status = 'timeout_miss';
    }
  }

  let usd: number | null = null;
  const rate = input.unitPricePerMillionUsd;
  if (
    rate !== null &&
    rate !== undefined &&
    Number.isFinite(rate) &&
    rate >= 0
  ) {
    const computed = (totalTokens / 1_000_000) * rate;
    if (Number.isFinite(computed)) {
      usd = computed;
    }
  }

  return {
    taskId: input.taskId,
    arm: input.arm,
    budget: input.budget,
    trial: input.trial,
    status,
    serializedEvidenceTokens,
    totalTokens,
    withinEvidenceBudget,
    elapsedMs: input.elapsedMs,
    usd,
    violations,
  };
}

export function summarizeCampaignBudget(
  records: readonly EpisodeMeterRecord[],
  options?: {
    expectedCells?: number;
    uncappedReferenceRecords?: readonly EpisodeMeterRecord[];
  },
): CampaignBudgetSummary {
  const expectedCells = options?.expectedCells ?? 1512;
  const recordedCells = records.length;
  const errors: string[] = [];

  if (recordedCells !== expectedCells) {
    errors.push(
      `cell count mismatch: expected ${expectedCells}, recorded ${recordedCells}`,
    );
  }

  let completedCells = 0;
  let timeoutMisses = 0;
  let unavailableCells = 0;
  let invalidCells = 0;
  let completedTokenTotal = 0;
  let totalUsd: number | null = 0;

  for (const record of records) {
    switch (record.status) {
      case 'completed': {
        completedCells += 1;
        completedTokenTotal += record.totalTokens;
        if (
          totalUsd !== null &&
          (record.usd === null || !Number.isFinite(record.usd))
        ) {
          totalUsd = null;
        } else if (totalUsd !== null && record.usd !== null) {
          totalUsd += record.usd;
        }
        break;
      }
      case 'timeout_miss':
        timeoutMisses += 1;
        break;
      case 'unavailable_exceeds_budget':
        unavailableCells += 1;
        break;
      case 'invalid_silent_fallback':
        invalidCells += 1;
        break;
    }
  }

  if (invalidCells > 0) {
    errors.push(
      `invalid cells: ${invalidCells} record(s) with silent fallback or truncated full_context violations`,
    );
  }

  const uncappedReferenceCells = options?.uncappedReferenceRecords?.length ?? 0;
  const meanTokensPerCompleted =
    completedCells === 0 ? 0 : completedTokenTotal / completedCells;

  return {
    schema: P73_BUDGET_METER_SCHEMA,
    expectedCells,
    recordedCells,
    completedCells,
    timeoutMisses,
    unavailableCells,
    invalidCells,
    uncappedReferenceCells,
    meanTokensPerCompleted,
    totalUsd,
    ok: errors.length === 0 && invalidCells === 0,
    errors,
  };
}
