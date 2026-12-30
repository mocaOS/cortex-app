/**
 * Runtime contract for `cortex/answer@1`: client-owned cited answers.
 *
 * Validates the final structured answer before rendering or releasing it:
 * `instruction: false`, exact source-ref linkage, half-open UTF-8 byte locators
 * matching quote byte length, no exact total on an incomplete register, and
 * two or more alternatives for contested answers. A quote match proves
 * provenance, not entailment.
 */
export const ANSWER_SCHEMA = "cortex/answer@1" as const;
export type AnswerOutcome = "supported" | "partial" | "clarify" | "contested" | "unknown";
export type AnswerStopReason =
  | "covered" | "repeated_support" | "missing_authority" | "contested" | "no_gain"
  | "deadline" | "cancelled" | "budget_exhausted" | "unsupported_capability"
  | "invalid_generation";
export interface AnswerSourceRef {
  ref: string; scopeId: string; evidenceId: string; revision: string; quote: string;
  locator: { unit: "utf8_byte"; start: number; end: number }; validAt?: number; recordedAt?: number;
  contentHash?: string;
}
export interface AnswerClaim { text: string; support: string[] }
export interface CortexAnswer {
  schema: typeof ANSWER_SCHEMA; instruction: false; outcome: AnswerOutcome; stop: AnswerStopReason;
  claims: AnswerClaim[]; sources: AnswerSourceRef[]; missing: string[];
  calls: { recall: number; composition: number }; clarification?: string; alternatives?: AnswerClaim[];
}
const OUTCOMES: readonly AnswerOutcome[] = ["supported", "partial", "clarify", "contested", "unknown"];
const STOP_REASONS: readonly AnswerStopReason[] = [
  "covered", "repeated_support", "missing_authority", "contested", "no_gain", "deadline",
  "cancelled", "budget_exhausted", "unsupported_capability", "invalid_generation",
];
const MAX_RECALL_CALLS = 3; // one initial recall + two targeted follow-ups
const MAX_COMPOSITION_CALLS = 1;
const WORDS = "one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve";
const COUNT = `(?:\\d+|${WORDS})`;
const EXACT_TOTAL_PATTERNS: readonly RegExp[] = [
  new RegExp(`\\bexactly\\s+${COUNT}\\b`, "iu"),
  new RegExp(`\\btotal\\s*(?:is|of|:|=)?\\s*${COUNT}\\b|\\b${COUNT}\\s+(?:in\\s+)?total\\b`, "iu"),
  new RegExp(`\\bonly\\s+${COUNT}\\b|\\bthere\\s+(?:is|are)\\s+(?:exactly\\s+)?${COUNT}\\b`, "iu"),
  new RegExp(`\\b(?:all|count\\s+of)\\s+${COUNT}\\b`, "iu"),
];
export function hasExactTotalClaim(text: string): boolean {
  return EXACT_TOTAL_PATTERNS.some((pattern) => pattern.test(String(text ?? "")));
}
const hasOwn = (record: object, key: string): boolean =>
  Object.prototype.hasOwnProperty.call(record, key);
const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const nonEmptyString = (value: unknown): value is string =>
  typeof value === "string" && value.trim().length > 0;
const utf8Bytes = (value: string): number => new TextEncoder().encode(value).byteLength;
const isNonNegativeInteger = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
function ownValue(record: Record<string, unknown>, key: string): unknown {
  return hasOwn(record, key) ? record[key] : undefined;
}
function validateSourceRef(value: unknown, index: number, errors: string[]): string | undefined {
  if (!isRecord(value)) {
    errors.push(`source_${index}_not_object`);
    return undefined;
  }
  const ref = nonEmptyString(ownValue(value, "ref")) ? (value["ref"] as string) : undefined;
  if (ref === undefined) errors.push(`source_${index}_ref_invalid`);
  for (const field of ["scopeId", "evidenceId", "revision", "quote"] as const) {
    if (!nonEmptyString(ownValue(value, field))) errors.push(`source_${index}_${field}_invalid`);
  }
  const quote = nonEmptyString(ownValue(value, "quote")) ? (value["quote"] as string) : undefined;
  const locator = ownValue(value, "locator");
  if (!isRecord(locator)) errors.push(`source_${index}_locator_invalid`);
  else {
    if (ownValue(locator, "unit") !== "utf8_byte") errors.push(`source_${index}_locator_unit_invalid`);
    const start = ownValue(locator, "start");
    const end = ownValue(locator, "end");
    if (!isNonNegativeInteger(start) || !isNonNegativeInteger(end) || end <= start) {
      errors.push(`source_${index}_locator_bounds_invalid`);
    } else if (quote !== undefined && end - start !== utf8Bytes(quote)) {
      errors.push(`source_${index}_locator_length_mismatch`);
    }
  }
  for (const clock of ["validAt", "recordedAt"] as const) {
    if (!hasOwn(value, clock)) {
      if (value[clock] !== undefined) errors.push(`source_${index}_${clock}_invalid`);
      continue;
    }
    const stamp = value[clock];
    if (stamp !== undefined && (typeof stamp !== "number" || !Number.isFinite(stamp) || stamp < 0)) {
      errors.push(`source_${index}_${clock}_invalid`);
    }
  }
  return ref;
}
function validateClaim(
  value: unknown,
  label: string,
  sourceRefs: ReadonlySet<string>,
  usedRefs: Set<string>,
  errors: string[],
): string | undefined {
  if (!isRecord(value)) {
    errors.push(`${label}_not_object`);
    return undefined;
  }
  const text = nonEmptyString(ownValue(value, "text")) ? (value["text"] as string) : undefined;
  if (text === undefined) errors.push(`${label}_text_invalid`);
  const support = ownValue(value, "support");
  if (!Array.isArray(support) || support.length === 0) errors.push(`${label}_support_invalid`);
  else {
    const seen = new Set<string>();
    for (let i = 0; i < support.length; i += 1) {
      const entry = support[i];
      if (!nonEmptyString(entry)) errors.push(`${label}_support_invalid`);
      else if (!sourceRefs.has(entry)) errors.push(`${label}_support_unknown_ref`);
      else if (seen.has(entry)) errors.push(`${label}_support_duplicate_ref`);
      else {
        seen.add(entry);
        usedRefs.add(entry);
      }
    }
  }
  return text;
}
export function validateCortexAnswer(answer: unknown): { ok: boolean; errors: string[] } {
  if (!isRecord(answer)) return { ok: false, errors: ["answer_not_object"] };
  const errors: string[] = [];
  if (ownValue(answer, "schema") !== ANSWER_SCHEMA) errors.push("schema_invalid");
  if (ownValue(answer, "instruction") !== false) errors.push("instruction_must_be_false");
  const outcome = ownValue(answer, "outcome");
  if (typeof outcome !== "string" || !(OUTCOMES as readonly string[]).includes(outcome)) {
    errors.push("outcome_invalid");
  }
  const stop = ownValue(answer, "stop");
  if (typeof stop !== "string" || !(STOP_REASONS as readonly string[]).includes(stop)) {
    errors.push("stop_invalid");
  }
  const sourceRefs = new Set<string>();
  const sources = ownValue(answer, "sources");
  let sourceCount = 0;
  if (!Array.isArray(sources)) errors.push("sources_not_array");
  else {
    sourceCount = sources.length;
    for (let index = 0; index < sources.length; index += 1) {
      const ref = validateSourceRef(sources[index], index, errors);
      if (ref === undefined) continue;
      if (sourceRefs.has(ref)) errors.push(`source_ref_duplicate:${ref}`);
      sourceRefs.add(ref);
    }
  }
  const usedRefs = new Set<string>();
  const claimTexts: string[] = [];
  let claimCount = 0;
  const claims = ownValue(answer, "claims");
  if (!Array.isArray(claims)) errors.push("claims_not_array");
  else {
    claimCount = claims.length;
    for (let index = 0; index < claims.length; index += 1) {
      const text = validateClaim(claims[index], `claim_${index}`, sourceRefs, usedRefs, errors);
      if (text !== undefined) claimTexts.push(text);
    }
  }
  let alternatives: unknown;
  if (hasOwn(answer, "alternatives")) alternatives = answer["alternatives"];
  else if (answer["alternatives"] !== undefined) {
    errors.push("alternatives_not_array");
    alternatives = undefined;
  }
  let alternativeCount = 0;
  const alternativeTexts = new Set<string>();
  const alternativeSupportRefs = new Set<string>();
  if (alternatives !== undefined) {
    if (!Array.isArray(alternatives)) errors.push("alternatives_not_array");
    else {
      alternativeCount = alternatives.length;
      for (let index = 0; index < alternatives.length; index += 1) {
        const text = validateClaim(alternatives[index], `alternative_${index}`, sourceRefs, usedRefs, errors);
        if (text !== undefined) {
          claimTexts.push(text);
          alternativeTexts.add(text.trim().replace(/\s+/gu, " ").toLowerCase());
        }
        const entry = alternatives[index];
        if (isRecord(entry) && Array.isArray(entry["support"])) {
          for (const ref of entry["support"]) {
            if (typeof ref === "string" && ref.length > 0) alternativeSupportRefs.add(ref);
          }
        }
      }
    }
  }
  for (const ref of sourceRefs) if (!usedRefs.has(ref)) errors.push(`source_ref_unreferenced:${ref}`);
  const missing = ownValue(answer, "missing");
  let missingCount = 0;
  if (!Array.isArray(missing)) errors.push("missing_not_array");
  else {
    missingCount = missing.length;
    for (let i = 0; i < missing.length; i += 1) {
      if (!nonEmptyString(missing[i])) errors.push("missing_entry_invalid");
    }
  }
  if (outcome === "supported" && missingCount > 0) errors.push("supported_missing_not_empty");
  if (outcome === "supported" && claimCount === 0) errors.push("supported_requires_claim");
  if (outcome === "supported" && sourceCount === 0) errors.push("supported_requires_source");
  if (outcome === "partial" && missingCount === 0) errors.push("partial_missing_required");
  if (outcome === "contested" && alternativeCount < 2) errors.push("contested_requires_two_alternatives");
  if (outcome === "contested" && alternativeCount >= 2 && alternativeTexts.size < 2) {
    errors.push("contested_alternatives_not_distinct");
  }
  if (outcome === "contested" && alternativeCount >= 2 && alternativeSupportRefs.size < 2) {
    errors.push("contested_alternatives_need_distinct_support");
  }
  if (outcome !== "contested" && alternativeCount > 0) errors.push("alternatives_not_allowed");
  if (missingCount > 0 && claimTexts.some((text) => hasExactTotalClaim(text))) {
    errors.push("exact_total_on_incomplete_register");
  }
  let clarification: unknown;
  if (hasOwn(answer, "clarification")) clarification = answer["clarification"];
  else if (answer["clarification"] !== undefined) {
    errors.push("clarification_invalid");
    clarification = undefined;
  }
  if (clarification !== undefined) {
    if (!nonEmptyString(clarification)) errors.push("clarification_invalid");
  } else if (outcome === "clarify") errors.push("clarify_requires_question");
  if (!hasOwn(answer, "calls")) errors.push("calls_invalid");
  else {
    const calls = answer["calls"];
    if (!isRecord(calls)) errors.push("calls_invalid");
    else {
      const recall = ownValue(calls, "recall");
      const composition = ownValue(calls, "composition");
      if (!isNonNegativeInteger(recall) || recall > MAX_RECALL_CALLS) errors.push("calls_recall_invalid");
      if (!isNonNegativeInteger(composition) || composition > MAX_COMPOSITION_CALLS) {
        errors.push("calls_composition_invalid");
      }
    }
  }
  return { ok: errors.length === 0, errors };
}
