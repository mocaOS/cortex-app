/**
 * Shared source-prefix filtering.
 *
 * One matcher for the CLI, the MCP server and the SDK: an include/exclude
 * filter over `sourceUri` values must mean exactly the same thing on every
 * surface, and a belief is only as attributable as the evidence under it.
 *
 * Semantics (lifted verbatim from `packages/cli/src/server.ts`):
 *
 * - a prefix that carries a URI scheme is a true prefix match on a path
 *   boundary (`gitlab://org/repo-a` matches the repo itself and
 *   `gitlab://org/repo-a/CHANGELOG.md`, never `gitlab://org/repo-ab/…`);
 * - a bare path (`org/repo`) matches on a path-segment boundary;
 * - a prefix ending in `/` is already segment-bounded, so a plain containment
 *   check is exact (`org/repo/` never matches `org/repo-old/`).
 */

import { CortexError, type RecallItem, type RecallRequest } from "./types.ts";
import { normalizeRecallLabels } from "./label-filter.ts";

export {
  MAX_LABEL_PREDICATES,
  matchesLabels,
  normalizeRecallLabels,
  validateLabels,
  type LabelFilter,
} from "./label-filter.ts";

/**
 * Wave 93 — shared recall-restriction receipt used by HTTP transports.
 *
 * A request carrying any of these optional restrictions includes them in the
 * wire body; a responder that applied them stamps a receipt naming each
 * applied field. Clients compare the receipt to the request and fail closed
 * with `recall.unsupported` when a legacy endpoint silently ignored them.
 */
export const RECALL_RESTRICTION_RECEIPT_SCHEMA = "cortex/recall-restrictions@1" as const;

export const RECALL_RESTRICTION_FIELDS = [
  "asOfRecorded",
  "pageSlug",
  "referenceTime",
  "timeZone",
  "eventInterval",
  "labels",
  "sourceContextTokens",
] as const;

export type RecallRestrictionField = (typeof RECALL_RESTRICTION_FIELDS)[number];

export interface RecallRestrictionReceipt {
  schema: typeof RECALL_RESTRICTION_RECEIPT_SCHEMA;
  fields: RecallRestrictionField[];
}

export function requestedRecallRestrictionFields(
  request: Partial<Record<RecallRestrictionField, unknown>>,
): RecallRestrictionField[] {
  const out: RecallRestrictionField[] = [];
  for (const field of RECALL_RESTRICTION_FIELDS) {
    if (request[field] !== undefined) out.push(field);
  }
  return out;
}

export function recallRestrictionReceipt(
  fields: readonly RecallRestrictionField[],
): RecallRestrictionReceipt {
  const unique = [...new Set(fields)];
  return { schema: RECALL_RESTRICTION_RECEIPT_SCHEMA, fields: unique };
}

/** True only when `response` carries a receipt covering every requested field. */
export function recallRestrictionReceiptMatches(
  requested: readonly RecallRestrictionField[],
  response: unknown,
): boolean {
  if (requested.length === 0) return true;
  if (response === null || typeof response !== "object") return false;
  const receipt = (response as { recallRestrictions?: unknown }).recallRestrictions;
  if (receipt === null || typeof receipt !== "object") return false;
  const record = receipt as { schema?: unknown; fields?: unknown };
  if (record.schema !== RECALL_RESTRICTION_RECEIPT_SCHEMA) return false;
  if (!Array.isArray(record.fields)) return false;
  const applied = new Set(
    record.fields.filter((field): field is string => typeof field === "string"),
  );
  return requested.every((field) => applied.has(field));
}

// ---------------------------------------------------------------------------
// Spec 28 §C — one restriction field manifest and one value validator.
//
// The inventory is RECALL_RESTRICTION_FIELDS itself; every field names its
// accepted wire spellings (camelCase, snake_case and the declared timestamp
// bound aliases) and one parser validates the value. Normalization is a pure
// request-shape concern: it never consults scopes, principals or permissions.
// ---------------------------------------------------------------------------

/** ECMAScript Date's representable epoch-ms range. */
const MAX_RESTRICTION_EPOCH_MS = 8_640_000_000_000_000;

const RESTRICTION_ALIASES: Readonly<Record<RecallRestrictionField, readonly string[]>> = {
  asOfRecorded: ["asOfRecorded", "as_of_recorded"],
  pageSlug: ["pageSlug", "page_slug"],
  referenceTime: ["referenceTime", "reference_time"],
  timeZone: ["timeZone", "time_zone"],
  eventInterval: ["eventInterval", "event_interval"],
  labels: ["labels"],
  sourceContextTokens: ["sourceContextTokens", "source_context_tokens"],
};

function restrictionError(
  field: string,
  message: string,
  details?: Record<string, unknown>,
): CortexError {
  return new CortexError("invalid_request", message, { ...(details ?? {}), field });
}

function parseRestrictionTimestamp(raw: unknown, field: string): number {
  let epochMs: number | undefined;
  if (typeof raw === "number") {
    epochMs = raw;
  } else if (typeof raw === "string" && raw.trim().length > 0) {
    const trimmed = raw.trim();
    const numeric = Number(trimmed);
    if (Number.isFinite(numeric)) {
      epochMs = numeric;
    } else {
      const parsed = Date.parse(trimmed);
      if (!Number.isNaN(parsed)) epochMs = parsed;
    }
  }
  if (
    epochMs === undefined ||
    !Number.isFinite(epochMs) ||
    Math.abs(epochMs) > MAX_RESTRICTION_EPOCH_MS
  ) {
    throw restrictionError(
      field,
      `${field} must be a finite epoch-ms timestamp or ISO-8601 date`,
    );
  }
  return epochMs;
}

function resolveRestrictionIntervalBound(
  record: Record<string, unknown>,
  bound: string,
  aliases: readonly string[],
): number | undefined {
  let resolved: number | undefined;
  let sourceAlias: string | undefined;
  for (const alias of aliases) {
    if (!Object.prototype.hasOwnProperty.call(record, alias)) continue;
    const raw = record[alias];
    if (raw === undefined || raw === null) continue;
    const parsed = parseRestrictionTimestamp(raw, `eventInterval.${bound}`);
    if (sourceAlias !== undefined) {
      if (resolved !== parsed) {
        throw restrictionError(
          "eventInterval",
          `conflicting values for eventInterval.${bound} supplied as '${sourceAlias}' and '${alias}'`,
          { aliases: [sourceAlias, alias] },
        );
      }
      continue;
    }
    resolved = parsed;
    sourceAlias = alias;
  }
  return resolved;
}

function parseRestrictionEventInterval(raw: unknown): { start: number; end: number } {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    throw restrictionError("eventInterval", "eventInterval must be an object with start and end");
  }
  const record = raw as Record<string, unknown>;
  const start = resolveRestrictionIntervalBound(record, "start", ["start", "startAt", "start_at"]);
  const end = resolveRestrictionIntervalBound(record, "end", ["end", "endAt", "end_at"]);
  if (start === undefined || end === undefined || !(start < end)) {
    throw restrictionError("eventInterval", "eventInterval requires finite start < end");
  }
  return { start, end };
}

function parseRestrictionLabels(raw: unknown): unknown {
  try {
    return normalizeRecallLabels(raw);
  } catch (error) {
    if (error instanceof CortexError) {
      throw new CortexError("invalid_request", error.message, {
        ...(error.details ?? {}),
        labelsCode: error.code,
        field: "labels",
      });
    }
    throw new CortexError(
      "invalid_request",
      error instanceof Error ? error.message : String(error),
      { field: "labels" },
    );
  }
}

function parseRestrictionPageSlug(raw: unknown): string {
  if (typeof raw !== "string" || raw.trim().length === 0) {
    throw restrictionError("pageSlug", "pageSlug must be a non-empty string");
  }
  return raw.trim();
}

function parseRestrictionTimeZone(raw: unknown): string {
  if (typeof raw !== "string" || raw.trim().length === 0) {
    throw restrictionError("timeZone", "timeZone must be a non-empty IANA time zone");
  }
  const timeZone = raw.trim();
  try {
    new Intl.DateTimeFormat("en-US", { timeZone }).format(0);
  } catch {
    throw restrictionError("timeZone", `timeZone '${timeZone}' is not supported`, {
      timeZone,
    });
  }
  return timeZone;
}

function parseRestrictionSourceContextTokens(raw: unknown): number {
  if (typeof raw !== "number" || !Number.isSafeInteger(raw) || raw <= 0) {
    throw restrictionError(
      "sourceContextTokens",
      "sourceContextTokens must be a positive integer",
    );
  }
  return raw;
}

function parseRestrictionValue(field: RecallRestrictionField, raw: unknown): unknown {
  switch (field) {
    case "asOfRecorded":
    case "referenceTime":
      return parseRestrictionTimestamp(raw, field);
    case "pageSlug":
      return parseRestrictionPageSlug(raw);
    case "timeZone":
      return parseRestrictionTimeZone(raw);
    case "eventInterval":
      return parseRestrictionEventInterval(raw);
    case "labels":
      return parseRestrictionLabels(raw);
    case "sourceContextTokens":
      return parseRestrictionSourceContextTokens(raw);
  }
}

function restrictionValuesEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (
    a === null ||
    b === null ||
    typeof a !== "object" ||
    typeof b !== "object" ||
    Array.isArray(a) !== Array.isArray(b)
  ) {
    return false;
  }
  if (Array.isArray(a) && Array.isArray(b)) {
    return (
      a.length === b.length &&
      a.every((value, index) => restrictionValuesEqual(value, b[index]))
    );
  }
  const aRecord = a as Record<string, unknown>;
  const bRecord = b as Record<string, unknown>;
  const aKeys = Object.keys(aRecord);
  const bKeys = Object.keys(bRecord);
  if (aKeys.length !== bKeys.length) return false;
  return aKeys.every(
    (key) =>
      Object.prototype.hasOwnProperty.call(bRecord, key) &&
      restrictionValuesEqual(aRecord[key], bRecord[key]),
  );
}

/**
 * Normalize the additive recall restrictions into canonical `RecallRequest`
 * fields. Snake/camel spellings and declared timestamp aliases are accepted
 * once; duplicate spellings that disagree reject with `invalid_request`.
 * Unrelated request keys are ignored. Labels use the existing recall label
 * normalizer/validator (bounded `all`/`any`/`none` groups, <=16 predicates).
 * Restrictions are independent from permissions and never grant access.
 */
export function normalizeRecallRestrictions(
  input: Record<string, unknown>,
): Partial<RecallRequest> {
  if (input === null || typeof input !== "object" || Array.isArray(input)) {
    throw new CortexError("invalid_request", "recall restrictions input must be an object", {
      field: "restrictions",
    });
  }
  const out: Partial<RecallRequest> = {};
  for (const field of RECALL_RESTRICTION_FIELDS) {
    const aliases = RESTRICTION_ALIASES[field];
    let normalized: unknown;
    let sourceAlias: string | undefined;
    for (const alias of aliases) {
      if (!Object.prototype.hasOwnProperty.call(input, alias)) continue;
      const raw = input[alias];
      if (raw === undefined) continue;
      if (raw === null && field !== "labels" && field !== "eventInterval") continue;
      const parsed = parseRestrictionValue(field, raw);
      if (sourceAlias !== undefined) {
        if (!restrictionValuesEqual(normalized, parsed)) {
          throw restrictionError(
            field,
            `conflicting values for recall restriction '${field}' supplied as '${sourceAlias}' and '${alias}'`,
            { aliases: [sourceAlias, alias] },
          );
        }
        continue;
      }
      normalized = parsed;
      sourceAlias = alias;
    }
    if (sourceAlias !== undefined) {
      (out as Record<string, unknown>)[field] = normalized;
    }
  }
  return out;
}

export interface SourceFilter {
  include: string[];
  exclude: string[];
}

export interface SourceFilterInput {
  sourcePrefix?: string;
  includeSourcePrefixes?: readonly string[];
  include_source_prefixes?: readonly string[];
  excludeSourcePrefixes?: readonly string[];
  exclude_source_prefixes?: readonly string[];
}

/** Upper bound on each side of a filter; keeps a runaway client bounded. */
export const MAX_SOURCE_FILTER_ENTRIES = 200;

/**
 * Does `uri` belong to `prefix`?
 *
 * Pure, allocation-free for the common case, and never treats one path
 * segment as a prefix of its neighbour (`repo-a` vs `repo-ab`).
 */
export function matchesSourcePrefix(uri: string | undefined, prefix: string): boolean {
  if (typeof uri !== "string" || uri.length === 0) return false;
  if (typeof prefix !== "string" || prefix.length === 0) return false;
  if (prefix.includes("://")) {
    if (prefix.endsWith("/")) return uri.startsWith(prefix);
    return uri === prefix || uri.startsWith(`${prefix}/`);
  }
  // A bare path ending in `/` already stops on a segment boundary, so a plain
  // containment check is exact (`org/repo/` never matches `org/repo-old/`).
  if (prefix.endsWith("/")) return uri.includes(prefix);
  const escaped = prefix.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
  return new RegExp(`(^|[/:])${escaped}($|[/?#])`, "u").test(uri);
}

function normalizePrefixes(values: readonly (string | undefined)[]): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const value of values) {
    if (typeof value !== "string") continue;
    const trimmed = value.trim();
    if (trimmed.length === 0 || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
    if (out.length >= MAX_SOURCE_FILTER_ENTRIES) break;
  }
  return out;
}

/**
 * Parses the include/exclude source filter every surface accepts.
 *
 * `sourcePrefix` is the single-include shorthand. Both snake_case and
 * camelCase spellings are accepted (the HTTP/MCP wire uses snake_case, the SDK
 * uses camelCase). Entries are trimmed, deduplicated and capped at
 * `MAX_SOURCE_FILTER_ENTRIES`; the same entry on both sides is a caller error
 * because exclude-wins would silently make the include unreachable.
 */
export function parseSourceFilter(input: SourceFilterInput | undefined): SourceFilter {
  const source = input ?? {};
  const include = normalizePrefixes([
    ...(source.sourcePrefix ? [source.sourcePrefix] : []),
    ...(source.includeSourcePrefixes ?? []),
    ...(source.include_source_prefixes ?? []),
  ]);
  const exclude = normalizePrefixes([
    ...(source.excludeSourcePrefixes ?? []),
    ...(source.exclude_source_prefixes ?? []),
  ]);
  const includeSet = new Set(include);
  const conflict = exclude.find((prefix) => includeSet.has(prefix));
  if (conflict !== undefined) {
    throw new CortexError(
      "source_filter.conflict",
      `source prefix '${conflict}' is both included and excluded`,
      { sourcePrefix: conflict },
    );
  }
  return { include, exclude };
}

/**
 * Applies a parsed filter. Exclude always wins; an empty include list means
 * "everything not excluded".
 */
export function matchesSourceFilter(uri: string | undefined, filter: SourceFilter): boolean {
  if (uri !== undefined && filter.exclude.some((prefix) => matchesSourcePrefix(uri, prefix))) {
    return false;
  }
  if (filter.include.length === 0) return true;
  return filter.include.some((prefix) => matchesSourcePrefix(uri, prefix));
}

/**
 * Does one recall item survive the caller's source filter?
 *
 * One rule for every surface (daemon `/v1/recall`, MCP and the embedded SDK):
 *
 * - **Exclude is absolute.** If the item's own `sourceUri` or *any* citation
 *   of a belief falls under an excluded prefix, the item is dropped — even
 *   when another citation would satisfy an include list. A belief is only as
 *   attributable as the evidence under it, so one excluded source taints it.
 * - Evidence is attributable through its own `sourceUri`.
 * - A belief is attributable through its `citations` and survives an include
 *   filter when at least one cited evidence row survives the filter.
 * - An item with no attributable URI at all (an uncited belief, or an evidence
 *   row recorded without a source) survives an exclude-only filter (empty
 *   include list): there is no source to exclude and none to require. It never
 *   survives an include filter because its source cannot be proven.
 *
 * The prefix matching itself is {@link matchesSourceFilter} /
 * {@link matchesSourcePrefix}, so the path-boundary rules (`repo-a` never
 * matches `repo-ab`) hold on every surface.
 */
export function recallItemMatchesSourceFilter(
  item: Pick<RecallItem, "type" | "sourceUri" | "citations">,
  filter: SourceFilter,
): boolean {
  const citationUris =
    item.type === "belief"
      ? (item.citations ?? [])
          .map((citation) => citation.sourceUri)
          .filter((uri): uri is string => typeof uri === "string" && uri.length > 0)
      : [];
  const attributableUris = [
    ...(typeof item.sourceUri === "string" && item.sourceUri.length > 0 ? [item.sourceUri] : []),
    ...citationUris,
  ];
  const isExcluded = (uri: string): boolean =>
    filter.exclude.some((prefix) => matchesSourcePrefix(uri, prefix));
  if (attributableUris.some(isExcluded)) return false;
  if (filter.include.length === 0) return true;
  if (item.sourceUri !== undefined && matchesSourceFilter(item.sourceUri, filter)) return true;
  return citationUris.some((uri) => matchesSourceFilter(uri, filter));
}
