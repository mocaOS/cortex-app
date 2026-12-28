/**
 * p102-11 — normalize the seven recall restrictions once, before the CLI
 * selects a local or remote target and before it selects a single or plural
 * scope read.
 *
 * Flags and JSON stdin (camelCase or snake_case) share one parser per field.
 * Equivalent spellings normalize to the same canonical value; disagreements,
 * malformed predicates, invalid clocks and invalid limits fail closed here so
 * every transport and scope shape observes the same rejection. Local and
 * remote reads then carry the same canonical wire fields and applied
 * `cortex/recall-restrictions@1` receipt.
 */
import {
  CortexError,
  RECALL_RESTRICTION_FIELDS,
  RECALL_RESTRICTION_RECEIPT_SCHEMA,
  RESOLUTION_SCHEMA,
  normalizeRecallLabels,
  recallRestrictionReceipt,
  recallRestrictionReceiptMatches,
  requestedRecallRestrictionFields,
  resolveRequestTime,
  type LabelFilter,
  type RecallRequest,
  type RecallRestrictionField,
  type RecallRestrictionReceipt,
} from "@mocaos/cortex-core";

import { UsageError } from "./errors.ts";

type JsonObject = Record<string, unknown>;

/** Minimal flag surface needed from `ParsedInvocation` (avoids a cycle). */
export interface RecallRestrictionFlagSource {
  flags: Map<string, string[]>;
}

export interface NormalizedRecallRestrictions {
  asOfRecorded?: number;
  pageSlug?: string;
  referenceTime?: number;
  timeZone?: string;
  eventInterval?: { start: number; end: number };
  labels?: LabelFilter;
  sourceContextTokens?: number;
  /** Present fields in the core manifest's declared order. */
  requestedFields: readonly RecallRestrictionField[];
}

const STDIN_ALIASES: Readonly<Record<RecallRestrictionField, readonly string[]>> = {
  asOfRecorded: ["asOfRecorded", "as_of_recorded"],
  pageSlug: ["pageSlug", "page_slug"],
  referenceTime: ["referenceTime", "reference_time"],
  timeZone: ["timeZone", "time_zone"],
  eventInterval: ["eventInterval", "event_interval"],
  labels: ["labels"],
  sourceContextTokens: ["sourceContextTokens", "source_context_tokens"],
};

const WIRE_KEYS: Readonly<Record<RecallRestrictionField, string>> = {
  asOfRecorded: "as_of_recorded",
  pageSlug: "page_slug",
  referenceTime: "reference_time",
  timeZone: "time_zone",
  eventInterval: "event_interval",
  labels: "labels",
  sourceContextTokens: "source_context_tokens",
};

const FLAG_NAMES: Readonly<Record<RecallRestrictionField, string>> = {
  asOfRecorded: "as-of-recorded",
  pageSlug: "page-slug",
  referenceTime: "reference-time",
  timeZone: "time-zone",
  eventInterval: "event-interval",
  labels: "labels",
  sourceContextTokens: "source-context-tokens",
};

function canonicalizeForCompare(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalizeForCompare);
  if (value !== null && typeof value === "object") {
    const record = value as JsonObject;
    const out: JsonObject = {};
    for (const key of Object.keys(record).sort()) {
      out[key] = canonicalizeForCompare(record[key]);
    }
    return out;
  }
  return value;
}

function sameCanonicalValue(left: unknown, right: unknown): boolean {
  return JSON.stringify(canonicalizeForCompare(left)) === JSON.stringify(canonicalizeForCompare(right));
}

function isPlainObject(value: unknown): value is JsonObject {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function parseJsonFlagValue(raw: string, flagName: string): unknown {
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    throw new UsageError(`--${flagName} must be valid JSON`);
  }
}

function parseTimestamp(raw: unknown, label: string): number {
  if (typeof raw === "number" && Number.isFinite(raw)) return raw;
  if (typeof raw === "string" && raw.trim().length > 0) {
    const trimmed = raw.trim();
    const asNumber = Number(trimmed);
    if (Number.isFinite(asNumber)) return asNumber;
    const parsed = Date.parse(trimmed);
    if (!Number.isNaN(parsed)) return parsed;
  }
  throw new UsageError(`${label} must be an ISO timestamp or epoch milliseconds`);
}

function parsePositiveInteger(raw: unknown, label: string): number {
  let value: number;
  if (typeof raw === "number") value = raw;
  else if (typeof raw === "string" && raw.trim().length > 0) value = Number(raw);
  else throw new UsageError(`${label} must be a positive integer`);
  if (!Number.isFinite(value) || !Number.isInteger(value) || value <= 0 || !Number.isSafeInteger(value)) {
    throw new UsageError(`${label} must be a positive integer`);
  }
  return value;
}

function normalizeLabelsValue(raw: unknown, source: string, fromFlag: boolean): LabelFilter {
  const parsed = fromFlag ? parseJsonFlagValue(String(raw), FLAG_NAMES.labels) : raw;
  try {
    return normalizeRecallLabels(parsed);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new UsageError(`${source}: ${message}`);
  }
}

function normalizeTimeZoneValue(raw: unknown, source: string): string {
  if (typeof raw !== "string" || raw.trim().length === 0) {
    throw new UsageError(`${source} must be a non-empty IANA time zone`);
  }
  return raw.trim();
}

function normalizePageSlugValue(raw: unknown, source: string): string {
  if (typeof raw !== "string" || raw.trim().length === 0) {
    throw new UsageError(`${source} must be a non-empty string`);
  }
  return raw.trim();
}

function normalizeEventIntervalAlias(
  record: JsonObject,
  keys: readonly string[],
  label: string,
): number {
  const values: Array<{ key: string; value: number }> = [];
  for (const key of keys) {
    if (!Object.prototype.hasOwnProperty.call(record, key)) continue;
    const raw = record[key];
    if (raw === undefined || raw === null) continue;
    values.push({ key, value: parseTimestamp(raw, `${label} (${key})`) });
  }
  if (values.length === 0) {
    throw new UsageError(`${label} is required`);
  }
  const first = values[0] as { key: string; value: number };
  for (const next of values.slice(1)) {
    if (next.value !== first.value) {
      throw new UsageError(`${label} has conflicting values (${first.key} vs ${next.key})`);
    }
  }
  return first.value;
}

function normalizeEventIntervalValue(raw: unknown, source: string, fromFlag: boolean): { start: number; end: number } {
  const parsed = fromFlag ? parseJsonFlagValue(String(raw), FLAG_NAMES.eventInterval) : raw;
  if (!isPlainObject(parsed)) {
    throw new UsageError(`${source} must be a JSON object with start and end`);
  }
  const start = normalizeEventIntervalAlias(parsed, ["start", "startAt", "start_at"], "eventInterval.start");
  const end = normalizeEventIntervalAlias(parsed, ["end", "endAt", "end_at"], "eventInterval.end");
  if (!(start < end)) {
    throw new UsageError("--event-interval requires finite start < end");
  }
  return { start, end };
}

interface RawCandidate {
  source: string;
  raw: unknown;
  fromFlag: boolean;
}

function gatherCandidates(
  args: RecallRestrictionFlagSource,
  stdin: JsonObject,
  field: RecallRestrictionField,
): RawCandidate[] {
  const out: RawCandidate[] = [];
  const flagName = FLAG_NAMES[field];
  const flagValues = args.flags.get(flagName) ?? [];
  for (const raw of flagValues) {
    out.push({ source: `--${flagName}`, raw, fromFlag: true });
  }
  for (const alias of STDIN_ALIASES[field]) {
    if (!Object.prototype.hasOwnProperty.call(stdin, alias)) continue;
    const raw = stdin[alias];
    if (raw === undefined || raw === null) continue;
    out.push({ source: alias, raw, fromFlag: false });
  }
  return out;
}

function normalizeOneCandidate(
  field: RecallRestrictionField,
  candidate: RawCandidate,
): unknown {
  const flagLabel = `--${FLAG_NAMES[field]}`;
  switch (field) {
    case "labels":
      return normalizeLabelsValue(candidate.raw, candidate.source, candidate.fromFlag);
    case "referenceTime":
      return parseTimestamp(
        candidate.raw,
        candidate.fromFlag ? flagLabel : candidate.source,
      );
    case "asOfRecorded":
      return parseTimestamp(
        candidate.raw,
        candidate.fromFlag ? flagLabel : candidate.source,
      );
    case "timeZone":
      return normalizeTimeZoneValue(
        candidate.raw,
        candidate.fromFlag ? flagLabel : candidate.source,
      );
    case "pageSlug":
      return normalizePageSlugValue(
        candidate.raw,
        candidate.fromFlag ? flagLabel : candidate.source,
      );
    case "eventInterval":
      return normalizeEventIntervalValue(
        candidate.raw,
        candidate.fromFlag ? flagLabel : candidate.source,
        candidate.fromFlag,
      );
    case "sourceContextTokens":
      return parsePositiveInteger(
        candidate.raw,
        candidate.fromFlag ? flagLabel : candidate.source,
      );
    default:
      throw new UsageError(`unsupported recall restriction ${String(field)}`);
  }
}

function normalizeField(
  args: RecallRestrictionFlagSource,
  stdin: JsonObject,
  field: RecallRestrictionField,
): unknown {
  const candidates = gatherCandidates(args, stdin, field);
  if (candidates.length === 0) return undefined;
  const first = candidates[0] as RawCandidate;
  const normalized = normalizeOneCandidate(field, first);
  for (const next of candidates.slice(1)) {
    const other = normalizeOneCandidate(field, next);
    if (!sameCanonicalValue(normalized, other)) {
      throw new UsageError(
        `conflicting values for ${field}: ${first.source} disagrees with ${next.source}`,
      );
    }
  }
  return normalized;
}

/**
 * Parse and validate every supported CLI restriction spelling once.
 *
 * Throws `UsageError` (`invalid_request`) for malformed values, invalid
 * labels/clocks/intervals and conflicting aliases. Callers invoke this before
 * probing a daemon or resolving scopes so local and remote failures match.
 */
export function normalizeRecallRestrictions(
  args: RecallRestrictionFlagSource,
  stdin: JsonObject,
): NormalizedRecallRestrictions {
  const asOfRecorded = normalizeField(args, stdin, "asOfRecorded") as number | undefined;
  const pageSlug = normalizeField(args, stdin, "pageSlug") as string | undefined;
  const referenceTime = normalizeField(args, stdin, "referenceTime") as number | undefined;
  const timeZone = normalizeField(args, stdin, "timeZone") as string | undefined;
  const eventInterval = normalizeField(args, stdin, "eventInterval") as
    | { start: number; end: number }
    | undefined;
  const labels = normalizeField(args, stdin, "labels") as LabelFilter | undefined;
  const sourceContextTokens = normalizeField(args, stdin, "sourceContextTokens") as
    | number
    | undefined;

  // One shared core clock validation (IANA zone + finite clocks + start < end)
  // before any transport or scope selection.
  const clockRequest = {
    query: "",
    ...(asOfRecorded !== undefined ? { asOfRecorded } : {}),
    ...(referenceTime !== undefined ? { referenceTime } : {}),
    ...(timeZone !== undefined ? { timeZone } : {}),
    ...(eventInterval !== undefined ? { eventInterval } : {}),
  } as RecallRequest;
  let validatedInterval = eventInterval;
  try {
    const resolved = resolveRequestTime(clockRequest, 0);
    validatedInterval = resolved.eventInterval;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new UsageError(message);
  }

  const fieldsRecord = {
    ...(asOfRecorded !== undefined ? { asOfRecorded } : {}),
    ...(pageSlug !== undefined ? { pageSlug } : {}),
    ...(referenceTime !== undefined ? { referenceTime } : {}),
    ...(timeZone !== undefined ? { timeZone } : {}),
    ...(validatedInterval !== undefined ? { eventInterval: validatedInterval } : {}),
    ...(labels !== undefined ? { labels } : {}),
    ...(sourceContextTokens !== undefined ? { sourceContextTokens } : {}),
  };
  const requestedFields = requestedRecallRestrictionFields(fieldsRecord);
  return {
    ...(asOfRecorded !== undefined ? { asOfRecorded } : {}),
    ...(pageSlug !== undefined ? { pageSlug } : {}),
    ...(referenceTime !== undefined ? { referenceTime } : {}),
    ...(timeZone !== undefined ? { timeZone } : {}),
    ...(validatedInterval !== undefined ? { eventInterval: { ...validatedInterval } } : {}),
    ...(labels !== undefined ? { labels } : {}),
    ...(sourceContextTokens !== undefined ? { sourceContextTokens } : {}),
    requestedFields,
  };
}

/** Canonical REST snake_case fields for the seven restrictions. */
export function restrictionWireFields(restrictions: NormalizedRecallRestrictions): JsonObject {
  const out: JsonObject = {};
  for (const field of RECALL_RESTRICTION_FIELDS) {
    const value = (restrictions as Partial<Record<RecallRestrictionField, unknown>>)[field];
    if (value === undefined) continue;
    out[WIRE_KEYS[field]] =
      field === "eventInterval"
        ? { ...(value as { start: number; end: number }) }
        : field === "labels"
          ? { ...(value as LabelFilter) }
          : value;
  }
  return out;
}

/**
 * Strip every accepted alias spelling for the seven fields and write exactly
 * the canonical REST snake_case wire fields that were requested.
 */
export function applyRestrictionsToWirePayload(
  payload: JsonObject,
  restrictions: NormalizedRecallRestrictions,
): JsonObject {
  const next: JsonObject = { ...payload };
  for (const field of RECALL_RESTRICTION_FIELDS) {
    for (const alias of STDIN_ALIASES[field]) delete next[alias];
  }
  return { ...next, ...restrictionWireFields(restrictions) };
}

/** Applied receipt for a local in-process response, when any field is set. */
export function attachRecallRestrictionReceipt(
  body: JsonObject,
  restrictions: NormalizedRecallRestrictions,
): JsonObject {
  if (restrictions.requestedFields.length === 0) return body;
  return {
    ...body,
    recallRestrictions: recallRestrictionReceipt(restrictions.requestedFields),
  };
}

function receiptAppliedFields(body: JsonObject): Set<string> {
  const out = new Set<string>();
  const receipt = body["recallRestrictions"];
  if (receipt === null || typeof receipt !== "object" || Array.isArray(receipt)) return out;
  const record = receipt as { schema?: unknown; fields?: unknown };
  if (record.schema !== RECALL_RESTRICTION_RECEIPT_SCHEMA || !Array.isArray(record.fields)) {
    return out;
  }
  for (const field of record.fields) {
    if (typeof field === "string") out.add(field);
  }
  return out;
}

type ClockAck = "match" | "mismatch" | "absent";

function resolutionClockAcknowledgment(
  body: JsonObject,
  requestedAsOfRecorded: number,
): ClockAck {
  const raw = body["resolution"];
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return "absent";
  const resolution = raw as JsonObject;
  if (resolution["schema"] !== RESOLUTION_SCHEMA) return "absent";
  const clock = resolution["asOfRecorded"];
  if (typeof clock !== "number" || !Number.isFinite(clock)) return "absent";
  return clock === requestedAsOfRecorded ? "match" : "mismatch";
}

/**
 * Fail closed with `recall.unsupported` when a responder did not acknowledge
 * every requested restriction. A supported resolution envelope that pins the
 * same `asOfRecorded` clock is equivalent evidence for that clock field; a
 * supported resolution envelope pinned to a different clock fails closed.
 */
export function assertRecallRestrictionsAcknowledged(
  body: JsonObject,
  restrictions: NormalizedRecallRestrictions,
  options: { resolutionRequested?: boolean } = {},
): void {
  const requested = restrictions.requestedFields;
  if (requested.length === 0) return;

  const clockAck =
    options.resolutionRequested === true && restrictions.asOfRecorded !== undefined
      ? resolutionClockAcknowledgment(body, restrictions.asOfRecorded)
      : "absent";
  if (clockAck === "mismatch") {
    throw new CortexError(
      "recall.unsupported",
      "recall endpoint did not pin the requested resolution clock",
      { fields: ["asOfRecorded"] },
    );
  }

  if (recallRestrictionReceiptMatches(requested, body)) return;
  const applied = receiptAppliedFields(body);
  const missing: RecallRestrictionField[] = [];
  for (const field of requested) {
    if (applied.has(field)) continue;
    if (field === "asOfRecorded" && clockAck === "match") continue;
    missing.push(field);
  }
  if (missing.length === 0) return;
  throw new CortexError(
    "recall.unsupported",
    "recall endpoint did not acknowledge the requested restrictions",
    { fields: requested, missing },
  );
}

export type { RecallRestrictionReceipt };
