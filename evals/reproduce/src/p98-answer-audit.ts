/**
 * Independent answer-calibration receipt verification (`p98-12`).
 *
 * Pure and offline: checks reader/judge provenance, held-out human label
 * floors, calibration floors, order-swap stability, and keeps strict
 * empty-retrieval abstentions disjoint from reader refusals. It never trusts a
 * caller-supplied pass flag.
 */

export interface AnswerCalibrationResult {
  ok: boolean;
  errors: string[];
}

const MIN_HUMAN_CLASS = 30;
const MIN_TPR = 0.9;
const MIN_TNR = 0.85;
const MAX_ORDER_SWAP_DELTA = 0.03;
const MOCK_IDENTITY =
  /(^|[^a-z0-9])(mock|fake|stub|placeholder|dummy|unknown|tbd)([^a-z0-9]|$)/i;

function finiteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function nonNegativeInteger(value: unknown): value is number {
  return finiteNumber(value) && Number.isInteger(value) && value >= 0;
}

function validIdentity(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.trim().length > 0 &&
    !MOCK_IDENTITY.test(value.trim())
  );
}

export function verifyAnswerCalibrationReceipt(input: {
  readerId: string;
  judgeId: string;
  promptHash: string;
  humanPassCount: number;
  humanFailCount: number;
  tpr: number;
  tnr: number;
  orderSwapDelta: number;
  strictEmptyCount: number;
  readerRefusalCount: number;
  totalNegativeCount: number;
}): AnswerCalibrationResult {
  if (input === null || typeof input !== "object") {
    return { ok: false, errors: ["answer calibration receipt is missing"] };
  }
  const errors: string[] = [];

  if (!validIdentity(input.readerId)) {
    errors.push("readerId: missing, blank, or mocked reader identity");
  }
  if (!validIdentity(input.judgeId)) {
    errors.push("judgeId: missing, blank, or mocked judge identity");
  }
  if (!validIdentity(input.promptHash)) {
    errors.push("promptHash: missing, blank, or mocked prompt hash");
  }

  if (
    !nonNegativeInteger(input.humanPassCount) ||
    input.humanPassCount < MIN_HUMAN_CLASS
  ) {
    errors.push(
      `humanPassCount: expected integer >= ${MIN_HUMAN_CLASS} held-out human passes`,
    );
  }
  if (
    !nonNegativeInteger(input.humanFailCount) ||
    input.humanFailCount < MIN_HUMAN_CLASS
  ) {
    errors.push(
      `humanFailCount: expected integer >= ${MIN_HUMAN_CLASS} held-out human fails`,
    );
  }

  if (!finiteNumber(input.tpr) || input.tpr < 0 || input.tpr > 1) {
    errors.push("tpr: expected finite rate in [0, 1]");
  } else if (input.tpr < MIN_TPR) {
    errors.push(`tpr: ${input.tpr} below required floor ${MIN_TPR}`);
  }

  if (!finiteNumber(input.tnr) || input.tnr < 0 || input.tnr > 1) {
    errors.push("tnr: expected finite rate in [0, 1]");
  } else if (input.tnr < MIN_TNR) {
    errors.push(`tnr: ${input.tnr} below required floor ${MIN_TNR}`);
  }

  if (
    !finiteNumber(input.orderSwapDelta) ||
    input.orderSwapDelta < 0 ||
    input.orderSwapDelta > 1
  ) {
    errors.push("orderSwapDelta: expected finite rate in [0, 1]");
  } else if (!(input.orderSwapDelta < MAX_ORDER_SWAP_DELTA)) {
    errors.push(
      `orderSwapDelta: ${input.orderSwapDelta} must be strictly below ${MAX_ORDER_SWAP_DELTA}`,
    );
  }

  const totalValid =
    nonNegativeInteger(input.totalNegativeCount) &&
    input.totalNegativeCount > 0;
  if (!totalValid) {
    errors.push("totalNegativeCount: expected positive integer");
  }
  const strictValid = nonNegativeInteger(input.strictEmptyCount);
  if (!strictValid) {
    errors.push("strictEmptyCount: expected non-negative integer");
  }
  const refusalValid = nonNegativeInteger(input.readerRefusalCount);
  if (!refusalValid) {
    errors.push("readerRefusalCount: expected non-negative integer");
  }

  if (totalValid && strictValid && refusalValid) {
    if (input.strictEmptyCount > input.totalNegativeCount) {
      errors.push("strictEmptyCount: exceeds totalNegativeCount");
    }
    if (input.readerRefusalCount > input.totalNegativeCount) {
      errors.push("readerRefusalCount: exceeds totalNegativeCount");
    } else if (
      input.strictEmptyCount + input.readerRefusalCount >
      input.totalNegativeCount
    ) {
      errors.push(
        "strictEmptyCount/readerRefusalCount: categories overlap; reader refusal cannot count as strict empty",
      );
    }
  }

  return { ok: errors.length === 0, errors };
}
