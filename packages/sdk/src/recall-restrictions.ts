/**
 * Shared TypeScript SDK normalization and effective-receipt validation for
 * recall restrictions (Spec 28 §3C).
 *
 * Every client surface (embedded, HTTP and the profile facade) accepts the
 * canonical camelCase request fields and their equivalent snake_case wire
 * spellings, validates each of the seven restriction fields once, rejects
 * conflicting spellings and malformed values before any selection or fetch,
 * and verifies that a response acknowledges every requested field. A resolution
 * envelope may prove the recorded-time cutoff instead of a receipt field only
 * when its clocks match the normalized request.
 */

import {
  CortexError,
  RECALL_RESTRICTION_FIELDS,
  RECALL_RESTRICTION_RECEIPT_SCHEMA,
  recallRestrictionReceipt,
  validateLabels,
  type RecallRequest,
  type RecallRestrictionField,
  type RecallRestrictionReceipt,
} from "@mocaos/cortex-core";

const MAX_DATE_MS = 8.64e15;

/** Canonical SDK field names and their equivalent wire spellings. */
export const RECALL_RESTRICTION_ALIASES: Record<RecallRestrictionField, readonly string[]> = {
  asOfRecorded: ["asOfRecorded", "as_of_recorded"],
  pageSlug: ["pageSlug", "page_slug"],
  referenceTime: ["referenceTime", "reference_time"],
  timeZone: ["timeZone", "time_zone"],
  eventInterval: ["eventInterval", "event_interval"],
  labels: ["labels"],
  sourceContextTokens: ["sourceContextTokens", "source_context_tokens"],
};

export const RECALL_RESTRICTION_ALIAS_KEYS: ReadonlySet<string> = new Set(
  Object.values(RECALL_RESTRICTION_ALIASES).flat().filter((key) => {
    for (const [field, aliases] of Object.entries(RECALL_RESTRICTION_ALIASES)) {
      if (aliases.includes(key)) return key !== field;
    }
    return false;
  }),
);

export type NormalizedRecallRestrictionFields = Partial<
  Pick<
    RecallRequest,
    | "asOfRecorded"
    | "pageSlug"
    | "referenceTime"
    | "timeZone"
    | "eventInterval"
    | "labels"
    | "sourceContextTokens"
  >
>;

export interface NormalizedRecallRestrictions {
  /** Canonical validated values, keyed by SDK camelCase field. */
  fields: NormalizedRecallRestrictionFields;
  /** Requested restriction fields in the canonical field-manifest order. */
  requested: RecallRestrictionField[];
  /** Snake-case alias keys consumed from the input. */
  consumedAliases: string[];
}

function invalid(message: string, details?: Record<string, unknown>): never {
  throw new CortexError("invalid_request", message, details);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function sameValue(left: unknown, right: unknown): boolean {
  if (Object.is(left, right)) return true;
  if (Array.isArray(left) || Array.isArray(right)) {
    if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) return false;
    return left.every((entry, index) => sameValue(entry, right[index]));
  }
  if (isRecord(left) && isRecord(right)) {
    const leftKeys = Object.keys(left);
    const rightKeys = Object.keys(right);
    if (leftKeys.length !== rightKeys.length) return false;
    return leftKeys.every((key) => Object.prototype.hasOwnProperty.call(right, key) && sameValue(left[key], right[key]));
  }
  return false;
}

function timestamp(value: unknown, field: string): number {
  if (typeof value !== "number" || !Number.isFinite(value) || Math.abs(value) > MAX_DATE_MS) {
    invalid(`${field} must be a finite millisecond timestamp within the Date range`, { field });
  }
  return value;
}

function nonEmptyString(value: unknown, field: string): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    invalid(`${field} must be a non-empty string`, { field });
  }
  return value.trim();
}

function timeZoneValue(value: unknown): string {
  const zone = nonEmptyString(value, "timeZone");
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: zone }).format(0);
  } catch {
    invalid(`timeZone '${zone}' is not supported`, { field: "timeZone", timeZone: zone });
  }
  return zone;
}

function pickNestedTimestamp(
  record: Record<string, unknown>,
  aliases: readonly string[],
  field: string,
): number | undefined {
  const found: Array<{ key: string; value: unknown }> = [];
  for (const key of aliases) {
    if (Object.prototype.hasOwnProperty.call(record, key) && record[key] !== undefined) {
      found.push({ key, value: record[key] });
    }
  }
  if (found.length === 0) return undefined;
  const values = found.map((entry) => timestamp(entry.value, field));
  if (!values.every((value) => sameValue(value, values[0]))) {
    invalid(`${field} has conflicting spellings`, { field, keys: found.map((entry) => entry.key) });
  }
  return values[0];
}

function eventIntervalValue(value: unknown): { start: number; end: number } {
  if (!isRecord(value)) {
    invalid("eventInterval must be { start, end } in epoch ms", { field: "eventInterval" });
  }
  const allowed = new Set(["start", "startAt", "start_at", "end", "endAt", "end_at"]);
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) {
      invalid(`eventInterval has unknown field '${key}'`, { field: "eventInterval", key });
    }
  }
  const start = pickNestedTimestamp(value, ["start", "startAt", "start_at"], "eventInterval.start");
  const end = pickNestedTimestamp(value, ["end", "endAt", "end_at"], "eventInterval.end");
  if (start === undefined || end === undefined) {
    invalid("eventInterval requires finite start and end", { field: "eventInterval" });
  }
  if (!(start < end)) {
    invalid("eventInterval.start must be < eventInterval.end", { field: "eventInterval", start, end });
  }
  return { start, end };
}

function labelsValue(value: unknown): RecallRequest["labels"] {
  if (!isRecord(value)) {
    invalid("labels must be an object with optional all/any/none predicate groups", { field: "labels" });
  }
  const groups = ["all", "any", "none"] as const;
  for (const key of Object.keys(value)) {
    if (!(groups as readonly string[]).includes(key)) {
      invalid(`labels has unknown predicate group '${key}'`, { field: "labels", group: key });
    }
  }
  const converted: Record<string, unknown> = {};
  for (const group of groups) {
    if (!Object.prototype.hasOwnProperty.call(value, group)) continue;
    const raw = value[group];
    if (raw === undefined) continue;
    if (Array.isArray(raw)) {
      const map: Record<string, string> = {};
      for (const entry of raw) {
        if (!isRecord(entry)) {
          invalid(`labels.${group} predicate entries must be objects`, { field: "labels", group });
        }
        for (const key of Object.keys(entry)) {
          if (key !== "key" && key !== "value") {
            invalid(`labels.${group} predicate has an unknown field`, { field: "labels", group, key });
          }
        }
        if (typeof entry.key !== "string" || typeof entry.value !== "string") {
          invalid(`labels.${group} predicate requires string key and value`, { field: "labels", group });
        }
        if (
          Object.prototype.hasOwnProperty.call(map, entry.key) &&
          map[entry.key] !== entry.value
        ) {
          invalid(`labels.${group}.${entry.key} has conflicting values`, {
            field: "labels",
            group,
            key: entry.key,
          });
        }
        map[entry.key] = entry.value;
      }
      converted[group] = map;
    } else {
      converted[group] = raw;
    }
  }
  try {
    return validateLabels(converted);
  } catch (error) {
    if (error instanceof CortexError) {
      throw new CortexError("invalid_request", error.message, {
        ...(error.details !== undefined ? error.details : {}),
        field: "labels",
        labelsCode: error.code,
      });
    }
    throw new CortexError("invalid_request", error instanceof Error ? error.message : String(error), {
      field: "labels",
    });
  }
}

function sourceContextTokensValue(value: unknown): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0) {
    invalid("sourceContextTokens must be a positive safe integer", { field: "sourceContextTokens" });
  }
  return value;
}

function normalizeField(field: RecallRestrictionField, value: unknown): unknown {
  switch (field) {
    case "asOfRecorded":
      return timestamp(value, "asOfRecorded");
    case "pageSlug":
      return nonEmptyString(value, "pageSlug");
    case "referenceTime":
      return timestamp(value, "referenceTime");
    case "timeZone":
      return timeZoneValue(value);
    case "eventInterval":
      return eventIntervalValue(value);
    case "labels":
      return labelsValue(value);
    case "sourceContextTokens":
      return sourceContextTokensValue(value);
    default:
      invalid(`unknown recall restriction '${String(field)}'`, { field });
  }
}

/**
 * Validate and canonicalize all seven restriction fields once. Equivalent
 * camelCase and snake_case spellings are accepted; supplying both with
 * different normalized values is an `invalid_request` conflict.
 */
export function normalizeRecallRestrictionFields(
  input: Record<string, unknown>,
): NormalizedRecallRestrictions {
  const fields: Record<string, unknown> = {};
  const requested: RecallRestrictionField[] = [];
  const consumedAliases: string[] = [];
  for (const field of RECALL_RESTRICTION_FIELDS) {
    const aliases = RECALL_RESTRICTION_ALIASES[field];
    const present: Array<{ key: string; value: unknown }> = [];
    for (const key of aliases) {
      if (Object.prototype.hasOwnProperty.call(input, key) && input[key] !== undefined) {
        present.push({ key, value: input[key] });
      }
    }
    if (present.length === 0) continue;
    const values = present.map((entry) => normalizeField(field, entry.value));
    if (!values.every((value) => sameValue(value, values[0]))) {
      invalid(`conflicting spellings for recall restriction '${field}'`, {
        field,
        keys: present.map((entry) => entry.key),
      });
    }
    fields[field] = values[0];
    requested.push(field);
    for (const entry of present) {
      if (entry.key !== field) consumedAliases.push(entry.key);
    }
  }
  return {
    fields: fields as NormalizedRecallRestrictionFields,
    requested,
    consumedAliases,
  };
}

/** Fields covered by a valid applied-restriction receipt, if any. */
export function recallReceiptCoveredFields(response: unknown): Set<RecallRestrictionField> | undefined {
  if (!isRecord(response)) return undefined;
  const receipt = response["recallRestrictions"];
  if (!isRecord(receipt)) return undefined;
  if (receipt["schema"] !== RECALL_RESTRICTION_RECEIPT_SCHEMA) return undefined;
  if (!Array.isArray(receipt["fields"])) return undefined;
  const covered = new Set<RecallRestrictionField>();
  for (const field of receipt["fields"]) {
    if (typeof field !== "string") continue;
    if ((RECALL_RESTRICTION_FIELDS as readonly string[]).includes(field)) {
      covered.add(field as RecallRestrictionField);
    }
  }
  return covered;
}

/** Requested fields missing from the response's applied-restriction receipt. */
export function missingRecallRestrictionFields(
  requested: readonly RecallRestrictionField[],
  response: unknown,
): RecallRestrictionField[] {
  if (requested.length === 0) return [];
  const covered = recallReceiptCoveredFields(response);
  if (covered === undefined) return [...requested];
  return requested.filter((field) => !covered.has(field));
}

export function attachRecallRestrictionReceipt<T extends object>(
  response: T,
  requested: readonly RecallRestrictionField[],
): T & { recallRestrictions?: RecallRestrictionReceipt } {
  if (requested.length === 0) return response;
  return { ...response, recallRestrictions: recallRestrictionReceipt(requested) };
}

export function recallUnsupportedError(
  requested: readonly RecallRestrictionField[],
  missing: readonly RecallRestrictionField[],
): CortexError {
  return new CortexError(
    "recall.unsupported",
    "recall endpoint did not acknowledge the requested restrictions",
    { fields: [...requested], missingFields: [...missing] },
  );
}

/**
 * True when an explicit knowledge/request clock was asked for but the response
 * carries no matching `timeInterpretation` proof. A validated resolution
 * envelope proves clocks separately, so callers with a resolution request use
 * `resolveResolutionOutcome` instead.
 */
export function recallClockProofMissing(
  request: {
    asOfValid?: number;
    asOfRecorded?: number;
    referenceTime?: number;
    timeZone?: string;
    eventInterval?: { start: number; end: number };
  },
  response: unknown,
): boolean {
  const hasAsOfValid = request.asOfValid !== undefined;
  const hasAsOfRecorded = request.asOfRecorded !== undefined;
  const hasReferenceTime = request.referenceTime !== undefined;
  const hasTimeZone = request.timeZone !== undefined;
  const hasEventInterval = request.eventInterval !== undefined;
  if (
    !hasAsOfValid &&
    !hasAsOfRecorded &&
    !hasReferenceTime &&
    !hasTimeZone &&
    !hasEventInterval
  ) {
    return false;
  }
  if (!isRecord(response)) return true;
  const raw =
    response["timeInterpretation"] ?? response["time_interpretation"];
  if (!isRecord(raw)) return true;
  const referenceTime = raw["referenceTime"];
  const timeZone = raw["timeZone"];
  const anchorSource = raw["anchorSource"];
  if (typeof referenceTime !== "number" || !Number.isFinite(referenceTime)) return true;
  if (typeof timeZone !== "string" || timeZone.length === 0) return true;
  const expectedAnchor = hasReferenceTime
    ? "referenceTime"
    : hasAsOfValid
      ? "asOfValid"
      : "requestNow";
  if (anchorSource !== expectedAnchor) return true;
  if (hasReferenceTime && referenceTime !== request.referenceTime) return true;
  if (!hasReferenceTime && hasAsOfValid && referenceTime !== request.asOfValid) return true;
  if (hasTimeZone && timeZone !== request.timeZone) return true;
  if (hasEventInterval) {
    const interval = raw["eventInterval"];
    if (
      !isRecord(interval) ||
      interval["start"] !== request.eventInterval?.start ||
      interval["end"] !== request.eventInterval?.end
    ) {
      return true;
    }
  }
  return false;
}
