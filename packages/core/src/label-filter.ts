/**
 * Spec 27 §93 — bounded exact metadata-label selection (selection, never auth).
 *
 * Evaluated against the declared `metadata.labels` object only, with exact
 * string equality and own enumerable string fields. `all` requires every pair,
 * `any` requires at least one, `none` excludes any matching pair; groups are
 * ANDed, absent fields fail positive tests. Validation is strict: plain objects
 * only, known groups only, non-empty groups, at most 16 pairs total, bounded
 * identifier keys, bounded non-empty string values, no contradictory groups.
 */
import { CortexError } from "./types.ts";

export type LabelFilter = {
  all?: Record<string, string>;
  any?: Record<string, string>;
  none?: Record<string, string>;
};

/** Ordered predicate-list spelling accepted at recall ingestion. */
export interface LabelPredicate {
  key: string;
  value: string;
}

export interface LabelFilterInput {
  all?: Record<string, string> | readonly LabelPredicate[];
  any?: Record<string, string> | readonly LabelPredicate[];
  none?: Record<string, string> | readonly LabelPredicate[];
}

const GROUP_NAMES = ["all", "any", "none"] as const;
type LabelGroup = (typeof GROUP_NAMES)[number];
export const MAX_LABEL_PREDICATES = 16;
const MAX_LABEL_KEY_LENGTH = 64;
const MAX_LABEL_VALUE_LENGTH = 256;
const KEY_PATTERN = /^[A-Za-z][A-Za-z0-9_.-]{0,63}$/u;
const CONTROL_PATTERN = /[\u0000-\u001f\u007f]/u;

function invalid(message: string, details?: Record<string, unknown>): CortexError {
  return new CortexError("labels.invalid_filter", message, details);
}
function conflict(message: string, details?: Record<string, unknown>): CortexError {
  return new CortexError("labels.conflict", message, details);
}
function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (!isRecord(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function validateGroup(name: LabelGroup, raw: unknown, total: number): { group: Record<string, string>; total: number } {
  if (!isPlainRecord(raw)) throw invalid(`labels.${name} must be a plain object`, { group: name });
  const keys = Object.keys(raw);
  if (keys.length === 0) throw invalid(`labels.${name} must not be empty`, { group: name });
  const group: Record<string, string> = {};
  let count = total;
  for (const key of keys) {
    if (key.length > MAX_LABEL_KEY_LENGTH || !KEY_PATTERN.test(key)) {
      throw invalid(`labels.${name} has an invalid key`, { group: name, key });
    }
    const value = raw[key];
    if (typeof value !== "string" || value.length === 0 || value.length > MAX_LABEL_VALUE_LENGTH) {
      throw invalid(`labels.${name}.${key} must be a bounded non-empty string`, { group: name, key });
    }
    if (CONTROL_PATTERN.test(value)) {
      throw invalid(`labels.${name}.${key} contains a control character`, { group: name, key });
    }
    count += 1;
    if (count > MAX_LABEL_PREDICATES) {
      throw invalid(`labels must contain at most ${MAX_LABEL_PREDICATES} predicates`, { max: MAX_LABEL_PREDICATES });
    }
    group[key] = value;
  }
  return { group, total: count };
}

/** Validate a label filter strictly and return a defensive copy. */
export function validateLabels(input: unknown): LabelFilter {
  if (!isPlainRecord(input)) throw invalid("labels must be a plain object");
  const record = input as Record<string, unknown>;
  if (Object.getOwnPropertySymbols(record).length > 0) throw invalid("labels has an unknown symbol field");
  for (const key of Object.keys(record)) {
    if (!(GROUP_NAMES as readonly string[]).includes(key)) {
      throw invalid("labels has an unknown field", { field: key });
    }
  }
  const out: LabelFilter = {};
  let total = 0;
  for (const name of GROUP_NAMES) {
    if (!Object.prototype.hasOwnProperty.call(record, name)) continue;
    const { group, total: nextTotal } = validateGroup(name, record[name], total);
    total = nextTotal;
    out[name] = group;
  }
  const { all, any, none } = out;
  if (all && any) {
    for (const [key, value] of Object.entries(all)) {
      if (Object.prototype.hasOwnProperty.call(any, key) && any[key] !== value) {
        throw conflict(`labels.any.${key} contradicts labels.all.${key}`, { key });
      }
    }
  }
  if (none) {
    for (const [key, value] of Object.entries(none)) {
      if (all && Object.prototype.hasOwnProperty.call(all, key) && all[key] === value) {
        throw conflict(`labels.none.${key} contradicts labels.all.${key}`, { key });
      }
      if (any && Object.prototype.hasOwnProperty.call(any, key) && any[key] === value) {
        throw conflict(`labels.none.${key} contradicts labels.any.${key}`, { key });
      }
    }
  }
  return out;
}

/**
 * Recall-engine ingestion for a bounded label selector. Accepts either the
 * canonical `{ all: { key: value } }` object groups or the equivalent ordered
 * `{ all: [{ key, value }] }` wire/consumer predicate lists, then validates the
 * normalized filter with {@link validateLabels}.
 */
export function normalizeRecallLabels(input: unknown): LabelFilter {
  if (!isPlainRecord(input)) return validateLabels(input);
  const record = input as Record<string, unknown>;
  const hasArrayGroup = GROUP_NAMES.some((name) => Array.isArray(record[name]));
  if (!hasArrayGroup) return validateLabels(input);
  for (const key of Object.keys(record)) {
    if (!(GROUP_NAMES as readonly string[]).includes(key)) {
      throw invalid("labels has an unknown field", { field: key });
    }
  }
  const converted: Record<string, unknown> = {};
  for (const name of GROUP_NAMES) {
    if (!Object.prototype.hasOwnProperty.call(record, name)) continue;
    const group = record[name];
    if (!Array.isArray(group)) {
      converted[name] = group;
      continue;
    }
    const map: Record<string, string> = {};
    for (const rawEntry of group) {
      if (rawEntry === null || typeof rawEntry !== "object") {
        throw invalid(`labels.${name} predicate entries must be objects`, { group: name });
      }
      const entry = rawEntry as Record<string, unknown>;
      if (!Array.isArray(rawEntry)) {
        for (const key of Object.keys(entry)) {
          if (key !== "key" && key !== "value") {
            throw invalid(`labels.${name} predicate has an unknown field`, { group: name, field: key });
          }
        }
      }
      const key = entry["key"];
      const value = entry["value"];
      if (typeof key !== "string" || typeof value !== "string") {
        throw invalid(`labels.${name} predicate requires string key and value`, { group: name });
      }
      if (Object.prototype.hasOwnProperty.call(map, key) && map[key] !== value) {
        throw conflict(`labels.${name}.${key} has conflicting values`, { key });
      }
      map[key] = value;
    }
    converted[name] = map;
  }
  return validateLabels(converted);
}

/**
 * Match `metadata.labels` against a validated filter. Exact string equality
 * only: top-level metadata fields, inherited fields and non-string label
 * values never match. Absent/malformed labels fail positive groups and pass
 * an exclude-only filter.
 */
export function matchesLabels(metadata: unknown, filter: LabelFilter): boolean {
  let declared: Record<string, unknown> | undefined;
  if (
    isRecord(metadata) &&
    Object.prototype.hasOwnProperty.call(metadata, "labels")
  ) {
    const rawLabels = metadata["labels"];
    if (isRecord(rawLabels)) declared = rawLabels;
  }
  const hasLabel = (key: string, value: string): boolean =>
    declared !== undefined &&
    Object.prototype.hasOwnProperty.call(declared, key) &&
    declared[key] === value;

  if (filter.all) {
    for (const [key, value] of Object.entries(filter.all)) {
      if (!hasLabel(key, value)) return false;
    }
  }
  if (filter.any) {
    if (!Object.entries(filter.any).some(([key, value]) => hasLabel(key, value))) return false;
  }
  if (filter.none) {
    for (const [key, value] of Object.entries(filter.none)) {
      if (hasLabel(key, value)) return false;
    }
  }
  return true;
}
