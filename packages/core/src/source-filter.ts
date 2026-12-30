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
import { normalizeRecallLabels, matchesLabels, type LabelFilter } from "./label-filter.ts";
import { occursInInterval, resolveRequestTime, type EventInterval } from "./request-time.ts";
import {
  temporalBeliefEligibleAt,
  temporalEvidenceEligibleAt,
} from "./internal/visibility-seam.ts";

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


/** Shared normalized recall visibility view consumed by recall and resolution. */
export interface RecallVisibilityView {
  labels?: LabelFilter;
  referenceTime: number;
  timeZone: string;
  eventInterval?: EventInterval;
  relativeWindow?: { start: number; end: number };
  pageSlug?: string;
  sourceContextTokens?: number;
  asOfRecorded?: number;
  asOfValid?: number;
  includeHistory: boolean;
  minStanding?: RecallRequest["minStanding"];
  sourceFilter?: SourceFilter;
  restrictionFields: RecallRestrictionField[];
  eligibleEvidenceIds?: Set<string>;
  eligibleBeliefIds?: Set<string>;
}

export interface VisibilityEvidenceLike {
  id?: string;
  scopeId?: string;
  recordedAt?: number;
  recorded_at?: number;
  expiredAt?: number | null;
  expired_at?: number | null;
  validAt?: number;
  valid_at?: number | null;
  invalidAt?: number;
  invalid_at?: number | null;
  metadata?: unknown;
  sourceUri?: string;
  citations?: Array<{ sourceUri?: string }>;
  type?: string;
}

export interface VisibilityBeliefLike extends VisibilityEvidenceLike {
  standing?: string;
}

export interface VisibilityDerivationEdge {
  parentType: string;
  parentId: string;
  scopeId: string;
}

export function buildRecallVisibilityView(request: RecallRequest, now: number): RecallVisibilityView {
  const raw = request as unknown as Record<string, unknown> & Partial<Record<RecallRestrictionField, unknown>>;
  const normalized = normalizeRecallRestrictions(raw);
  const fields = requestedRecallRestrictionFields(raw);
  let asOfValid: number | undefined;
  if (raw["asOfValid"] !== undefined) {
    asOfValid = parseRestrictionTimestamp(raw["asOfValid"], "asOfValid");
  }
  let requestTime;
  try {
    requestTime = resolveRequestTime({ ...(request as RecallRequest), ...normalized } as RecallRequest, now);
  } catch (error) {
    if (error instanceof RangeError) {
      throw new CortexError("invalid_request", error.message, { field: "requestTime" });
    }
    throw error;
  }
  const labelFilter =
    normalized.labels !== undefined ? normalizeRecallLabels(normalized.labels) : undefined;
  const sourceFilterRaw = raw["sourceFilter"] as SourceFilter | undefined;
  const sourceFilter =
    sourceFilterRaw !== undefined &&
    typeof sourceFilterRaw === "object" &&
    Array.isArray(sourceFilterRaw.include) &&
    Array.isArray(sourceFilterRaw.exclude)
      ? sourceFilterRaw
      : undefined;
  return {
    ...(labelFilter !== undefined ? { labels: labelFilter } : {}),
    referenceTime: requestTime.referenceTime,
    timeZone: requestTime.timeZone,
    ...(requestTime.eventInterval !== undefined
      ? { eventInterval: requestTime.eventInterval }
      : {}),
    ...(typeof normalized.pageSlug === "string" ? { pageSlug: normalized.pageSlug } : {}),
    ...(typeof normalized.sourceContextTokens === "number"
      ? { sourceContextTokens: normalized.sourceContextTokens }
      : {}),
    ...(typeof normalized.asOfRecorded === "number"
      ? { asOfRecorded: normalized.asOfRecorded }
      : {}),
    ...(asOfValid !== undefined ? { asOfValid } : {}),
    includeHistory: raw["includeHistory"] === true,
    ...(request.minStanding !== undefined ? { minStanding: request.minStanding } : {}),
    ...(sourceFilter !== undefined ? { sourceFilter } : {}),
    restrictionFields: fields,
  };
}

function visibilityValidAt(record: VisibilityEvidenceLike): number | undefined {
  if (typeof record.validAt === "number") return record.validAt;
  return typeof record.valid_at === "number" ? record.valid_at : undefined;
}

export function temporalEvidenceEligible(record: VisibilityEvidenceLike, view: RecallVisibilityView): boolean {
  return temporalEvidenceEligibleAt(record, view.asOfValid, view.asOfRecorded);
}

export function temporalBeliefEligible(record: VisibilityBeliefLike, view: RecallVisibilityView): boolean {
  return temporalBeliefEligibleAt(record, view.asOfValid, view.asOfRecorded);
}

export function eventIntervalEligible(record: VisibilityEvidenceLike, view: RecallVisibilityView): boolean {
  if (view.eventInterval === undefined) return true;
  return occursInInterval(visibilityValidAt(record), view.eventInterval);
}

export function pageEligible(metadata: unknown, view: RecallVisibilityView): boolean {
  if (view.pageSlug === undefined) return true;
  if (metadata === null || typeof metadata !== "object" || Array.isArray(metadata)) return true;
  const tagged = (metadata as Record<string, unknown>)["pageSlug"];
  if (typeof tagged !== "string" || tagged.trim().length === 0) return true;
  return tagged.trim() === view.pageSlug;
}

export function labelsEligible(
  scopeId: string,
  evidenceOrMetadata: VisibilityEvidenceLike | unknown,
  eligibleEvidenceIds: ReadonlySet<string>,
  eligibleBeliefs: ReadonlyMap<string, VisibilityBeliefLike>,
  derivationsByChild: ReadonlyMap<string, VisibilityDerivationEdge[]>,
  view: RecallVisibilityView,
): boolean {
  const metadata =
    evidenceOrMetadata !== null &&
    typeof evidenceOrMetadata === "object" &&
    !Array.isArray(evidenceOrMetadata) &&
    ("metadata" in (evidenceOrMetadata as Record<string, unknown>) ||
      "id" in (evidenceOrMetadata as Record<string, unknown>))
      ? (evidenceOrMetadata as VisibilityEvidenceLike).metadata
      : evidenceOrMetadata;
  if (view.labels === undefined) return true;
  if (!matchesLabels((metadata as Record<string, unknown>) ?? {}, view.labels)) return false;
  const record = evidenceOrMetadata as VisibilityBeliefLike;
  if (typeof record?.id === "string" && eligibleBeliefs.has(record.id)) {
    const edges = derivationsByChild.get(record.id) ?? [];
    for (const edge of edges) {
      if (edge.scopeId !== scopeId) return false;
      if (edge.parentType === "evidence") {
        if (!eligibleEvidenceIds.has(edge.parentId)) return false;
      } else if (!eligibleBeliefs.has(edge.parentId)) {
        return false;
      }
    }
  }
  return true;
}

export function applyRecallVisibilityView<TEvidence extends VisibilityEvidenceLike, TBelief extends VisibilityBeliefLike>(
  scopeId: string,
  evidenceMap: ReadonlyMap<string, TEvidence>,
  beliefMap: ReadonlyMap<string, TBelief>,
  view: RecallVisibilityView,
  derivationsProvider?: (beliefId: string) => readonly VisibilityDerivationEdge[],
): {
  evidenceVisible: Map<string, TEvidence>;
  beliefsVisible: Map<string, TBelief>;
  derivationsByChild: Map<string, VisibilityDerivationEdge[]>;
} {
  const derivationsByChild = new Map<string, VisibilityDerivationEdge[]>();
  for (const id of beliefMap.keys()) {
    derivationsByChild.set(id, [...(derivationsProvider?.(id) ?? [])]);
  }
  const evidenceVisible = new Map<string, TEvidence>();
  for (const [id, record] of evidenceMap) {
    if (!temporalEvidenceEligible(record, view)) continue;
    if (!eventIntervalEligible(record, view)) continue;
    if (!pageEligible(record.metadata, view)) continue;
    if (view.labels !== undefined && !matchesLabels((record.metadata as Record<string, unknown>) ?? {}, view.labels)) {
      continue;
    }
    if (
      view.sourceFilter !== undefined &&
      (view.sourceFilter.include.length > 0 || view.sourceFilter.exclude.length > 0) &&
      !recallItemMatchesSourceFilter(
        {
          type: "evidence",
          sourceUri: record.sourceUri,
          citations: record.citations as RecallItem["citations"],
        },
        view.sourceFilter,
      )
    ) {
      continue;
    }
    evidenceVisible.set(id, record);
  }
  const eligibleEvidenceIds = new Set(evidenceVisible.keys());
  const beliefsVisible = new Map<string, TBelief>();
  const memo = new Map<string, boolean>();
  const beliefEligible = (id: string, visiting: Set<string>): boolean => {
    const cached = memo.get(id);
    if (cached !== undefined) return cached;
    if (visiting.has(id)) return false;
    visiting.add(id);
    const record = beliefMap.get(id);
    let eligible =
      record !== undefined &&
      temporalBeliefEligible(record, view) &&
      eventIntervalEligible(record, view) &&
      pageEligible(record.metadata, view) &&
      (view.labels === undefined ||
        matchesLabels((record.metadata as Record<string, unknown>) ?? {}, view.labels));
    if (eligible) {
      for (const edge of derivationsByChild.get(id) ?? []) {
        if (edge.scopeId !== scopeId) {
          eligible = false;
          break;
        }
        if (edge.parentType === "evidence") {
          if (!eligibleEvidenceIds.has(edge.parentId)) {
            eligible = false;
            break;
          }
        } else if (!beliefEligible(edge.parentId, visiting)) {
          eligible = false;
          break;
        }
      }
    }
    visiting.delete(id);
    memo.set(id, eligible);
    return eligible;
  };
  for (const [id, record] of beliefMap) {
    if (beliefEligible(id, new Set())) beliefsVisible.set(id, record);
  }
  view.eligibleEvidenceIds = eligibleEvidenceIds;
  view.eligibleBeliefIds = new Set(beliefsVisible.keys());
  return { evidenceVisible, beliefsVisible, derivationsByChild };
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
