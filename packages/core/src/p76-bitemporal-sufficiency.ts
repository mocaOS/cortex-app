/**
 * Bitemporal span selection for question-conditioned sufficiency.
 *
 * A span is applicable at a query clock pair only when the transaction that
 * recorded it existed by the recorded-time clock and its valid-time interval
 * covers the valid-time clock. Supersession is honored only when the
 * superseding span is itself applicable at both clocks; otherwise the earlier
 * historical span remains the best answer for the queried moment.
 */

export const P76_BITEMPORAL_SUFFICIENCY_SCHEMA =
  "cortex/p76-bitemporal-sufficiency@1" as const;

export interface BitemporalSpan {
  id: string;
  text: string;
  validFromMs: number;
  validUntilMs?: number | null;
  recordedAtMs: number;
  supersededById?: string | null;
}

export interface BitemporalClockQuery {
  asOfValidMs: number;
  asOfRecordedMs: number;
}

export interface BitemporalSelectionResult {
  schema: typeof P76_BITEMPORAL_SUFFICIENCY_SCHEMA;
  applicable: BitemporalSpan[];
  rejectedFutureValidIds: string[];
  rejectedExpiredIds: string[];
  rejectedUnrecordedIds: string[];
  reason:
    | "applicable_found"
    | "not_yet_effective"
    | "expired_or_unrecorded"
    | "no_spans";
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function validateBitemporalInputs(
  spans: readonly BitemporalSpan[],
  clocks: BitemporalClockQuery,
): void {
  if (
    clocks === null ||
    typeof clocks !== "object" ||
    !isFiniteNumber(clocks.asOfValidMs) ||
    !isFiniteNumber(clocks.asOfRecordedMs)
  ) {
    throw new RangeError(
      "selectApplicableBitemporalSpans requires finite asOfValidMs and asOfRecordedMs clocks",
    );
  }
  if (!Array.isArray(spans)) {
    throw new RangeError(
      "selectApplicableBitemporalSpans requires an array of spans",
    );
  }
  for (const span of spans) {
    if (span === null || typeof span !== "object") {
      throw new RangeError(
        "selectApplicableBitemporalSpans requires object span entries",
      );
    }
    if (!isFiniteNumber(span.validFromMs) || !isFiniteNumber(span.recordedAtMs)) {
      throw new RangeError(
        "selectApplicableBitemporalSpans requires finite validFromMs and recordedAtMs",
      );
    }
    if (
      span.validUntilMs !== undefined &&
      span.validUntilMs !== null &&
      !isFiniteNumber(span.validUntilMs)
    ) {
      throw new RangeError(
        "selectApplicableBitemporalSpans requires finite validUntilMs when present",
      );
    }
  }
}

function compareApplicable(a: BitemporalSpan, b: BitemporalSpan): number {
  if (a.validFromMs !== b.validFromMs) return b.validFromMs - a.validFromMs;
  if (a.recordedAtMs !== b.recordedAtMs) {
    return b.recordedAtMs - a.recordedAtMs;
  }
  if (a.id < b.id) return -1;
  if (a.id > b.id) return 1;
  return 0;
}

export function selectApplicableBitemporalSpans(
  spans: readonly BitemporalSpan[],
  clocks: BitemporalClockQuery,
): BitemporalSelectionResult {
  validateBitemporalInputs(spans, clocks);
  const rejectedFutureValidIds: string[] = [];
  const rejectedExpiredIds: string[] = [];
  const rejectedUnrecordedIds: string[] = [];

  if (spans.length === 0) {
    return {
      schema: P76_BITEMPORAL_SUFFICIENCY_SCHEMA,
      applicable: [],
      rejectedFutureValidIds,
      rejectedExpiredIds,
      rejectedUnrecordedIds,
      reason: "no_spans",
    };
  }

  const candidates: BitemporalSpan[] = [];
  for (const span of spans) {
    if (span.recordedAtMs > clocks.asOfRecordedMs) {
      rejectedUnrecordedIds.push(span.id);
    } else if (span.validFromMs > clocks.asOfValidMs) {
      rejectedFutureValidIds.push(span.id);
    } else if (
      span.validUntilMs != null &&
      span.validUntilMs <= clocks.asOfValidMs
    ) {
      rejectedExpiredIds.push(span.id);
    } else {
      candidates.push(span);
    }
  }

  const candidateIds = new Set(candidates.map((span) => span.id));
  const applicable = candidates
    .filter((span) => {
      const supersededById = span.supersededById;
      return (
        supersededById == null || !candidateIds.has(supersededById)
      );
    })
    .sort(compareApplicable);

  let reason: BitemporalSelectionResult["reason"];
  if (applicable.length > 0) {
    reason = "applicable_found";
  } else if (rejectedFutureValidIds.length > 0) {
    reason = "not_yet_effective";
  } else {
    reason = "expired_or_unrecorded";
  }

  return {
    schema: P76_BITEMPORAL_SUFFICIENCY_SCHEMA,
    applicable,
    rejectedFutureValidIds,
    rejectedExpiredIds,
    rejectedUnrecordedIds,
    reason,
  };
}
