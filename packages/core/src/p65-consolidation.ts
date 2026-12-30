/**
 * Wave 65 — deterministic L1 → L2 observation and preference consolidation.
 *
 * The module is pure: no clock, randomness, environment variable, network or
 * model is consulted. The model is an optional refinement seam at the end
 * (`applyVerifiedModelConsolidation`) that only accepts proposals whose every
 * output claim is backed by verbatim substring-verified quotes from stored
 * evidence.
 *
 * Guarantees:
 *
 *  - Exact and conservative near-duplicate observations collapse into one
 *    record while preserving every source `evidenceId`, `evidenceRootId`,
 *    `principalId` and exact verbatim quote span.
 *  - OB-07 reinforcement is counted strictly by distinct `evidenceRootId` AND
 *    distinct `principalId`: repeating one claim ten times from one session
 *    root (or one principal) never raises standing and never turns an
 *    observation into an authoritative policy.
 *  - Conflicting values under the same `(scopeId, kind, subject, attribute,
 *    profileTag)` emit explicit `supersedes` links (same authority + strictly
 *    newer `validAt`) or `contested` sibling links (different authority or
 *    concurrent/incomparable validity windows). Older records stay in the
 *    result — history is never overwritten.
 *  - Preferences and profiles are isolated by explicit `(scopeId, profileTag)`
 *    so personal preferences never bleed across profiles or project scopes.
 */

import { isNearDuplicateParaphrase } from "./conflict-paraphrase.ts";
import {
  buildQuantityClaim,
  compareQuantityClaims,
  type QuantityRelation,
} from "./quantity-conflict.ts";
import { canonicalize, sha256Hex } from "./crypto.ts";
import type { Standing } from "./types.ts";

export const OBSERVATION_CONSOLIDATION_SCHEMA =
  "cortex/observation-consolidation@1" as const;

export const DEFAULT_MIN_DISTINCT_PRINCIPALS = 2;
export const DEFAULT_MIN_DISTINCT_EVIDENCE_ROOTS = 2;

export const OBSERVATION_KINDS = ["observation", "preference", "profile", "policy"] as const;
export type ObservationKind = (typeof OBSERVATION_KINDS)[number];

/** One verbatim evidence citation attached to an observation. */
export interface ObservationSource {
  evidenceId: string;
  evidenceRootId: string;
  principalId: string;
  /** Exact verbatim quote text; never trimmed or rewritten. */
  quote: string;
  quoteStart?: number;
  quoteEnd?: number;
  sourceUri?: string;
  validAt?: number;
}

export type ObservationSourceInput = ObservationSource;

export interface ObservationCandidate {
  observationId?: string;
  scopeId: string;
  kind?: ObservationKind;
  subject: string;
  attribute: string;
  value: string;
  /** Optional caller-normalized value; normalized again deterministically. */
  normalizedValue?: string;
  /** Explicit profile tag; part of the isolation key for every kind. */
  profileTag?: string;
  /** Explicit authority (for example `human:alice`); defaults to the principal. */
  authority?: string;
  validAt?: number;
  invalidAt?: number;
  approvedByHuman?: boolean;
  /** Single-source shorthand fields, combined with `sources`. */
  principalId?: string;
  evidenceId?: string;
  evidenceRootId?: string;
  quote?: string;
  quoteStart?: number;
  quoteEnd?: number;
  sourceUri?: string;
  /** Additional citations for this candidate claim. */
  sources?: readonly ObservationSourceInput[];
  metadata?: Record<string, unknown>;
}

export interface ObservationSupport {
  sourceCount: number;
  distinctEvidenceRoots: number;
  distinctPrincipals: number;
  evidenceRootIds: string[];
  principalIds: string[];
  meetsCorroborationThreshold: boolean;
}

export interface ConsolidatedObservation {
  id: string;
  scopeId: string;
  kind: ObservationKind;
  subject: string;
  attribute: string;
  value: string;
  normalizedSubject: string;
  normalizedAttribute: string;
  normalizedValue: string;
  profileTag?: string;
  authority: string;
  authorities: string[];
  validAt?: number;
  invalidAt?: number;
  approvedByHuman?: boolean;
  standing: Standing;
  authoritativePolicy: boolean;
  support: ObservationSupport;
  sources: ObservationSource[];
  supersedesObservationIds: string[];
  supersededByObservationId?: string;
  contestedWithObservationIds: string[];
  metadata?: Record<string, unknown>;
}

/**
 * Existing consolidated observation passed into a new consolidation pass.
 * A full `ConsolidatedObservation` is structurally assignable.
 */
export type ExistingObservation = Partial<ConsolidatedObservation> & {
  observationId?: string;
  principalId?: string;
  evidenceId?: string;
  evidenceRootId?: string;
  quote?: string;
  quoteStart?: number;
  quoteEnd?: number;
  sourceUri?: string;
};

export interface ConsolidationOptions {
  minDistinctEvidenceRoots?: number;
  minDistinctPrincipals?: number;
}

export type ObservationRelationReason =
  | "same-authority-newer-validAt"
  | "conflicting-authority"
  | "concurrent-valid-interval"
  | "preserved-existing-link";

export interface ObservationRelationLink {
  kind: "supersedes" | "contested";
  fromObservationId: string;
  toObservationId: string;
  scopeId: string;
  subject: string;
  attribute: string;
  profileTag?: string;
  reason: ObservationRelationReason;
}

export type ObservationCandidateRejectionReason =
  | "invalid_scope"
  | "invalid_kind"
  | "invalid_subject"
  | "invalid_attribute"
  | "invalid_value"
  | "invalid_validity_window"
  | "invalid_metadata"
  | "missing_sources"
  | "invalid_source";

export interface RejectedObservationCandidate {
  index: number;
  reason: ObservationCandidateRejectionReason;
}

export interface ObservationConsolidationResult {
  schema: typeof OBSERVATION_CONSOLIDATION_SCHEMA;
  observations: ConsolidatedObservation[];
  links: ObservationRelationLink[];
  thresholds: {
    minDistinctEvidenceRoots: number;
    minDistinctPrincipals: number;
  };
  counts: {
    observations: number;
    sources: number;
    newObservations: number;
    reinforcedObservations: number;
    mergedDuplicates: number;
    supersedesLinks: number;
    contestedLinks: number;
    rejectedCandidates: number;
  };
  rejectedCandidates: RejectedObservationCandidate[];
}

// ---------------------------------------------------------------------------
// Small pure helpers
// ---------------------------------------------------------------------------

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function trimmedString(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function finiteNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function nonNegativeInteger(value: unknown): number | undefined {
  return typeof value === "number" &&
    Number.isFinite(value) &&
    Number.isInteger(value) &&
    value >= 0
    ? value
    : undefined;
}

function compareStrings(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function compareOptionalNumbers(left: number | undefined, right: number | undefined): number {
  if (left === undefined && right === undefined) return 0;
  if (left === undefined) return 1;
  if (right === undefined) return -1;
  return left - right;
}

/** Case/spacing fold for subject, attribute and tag keys. */
export function normalizeObservationKey(input: string): string {
  return String(input ?? "")
    .normalize("NFKC")
    .trim()
    .toLowerCase()
    .replace(/\s+/gu, " ");
}

/**
 * Value normalization for exact-dedup and conflict detection.
 * Preserves numeric, negation and identifier content; only folds Unicode case,
 * spacing and edge quotes/terminal punctuation.
 */
export function normalizeObservationValue(input: string): string {
  return String(input ?? "")
    .normalize("NFKC")
    .toLowerCase()
    .replace(/^["'`\u201c\u201d\u2018\u2019]+/u, "")
    .replace(/["'`\u201c\u201d\u2018\u2019]+$/u, "")
    .replace(/\s+/gu, " ")
    .trim()
    .replace(/[.!?;:]+$/u, "")
    .trim();
}

const VALUE_CONTENT_STOPWORDS: ReadonlySet<string> = new Set([
  "a",
  "an",
  "and",
  "are",
  "as",
  "at",
  "be",
  "by",
  "for",
  "from",
  "in",
  "is",
  "it",
  "of",
  "on",
  "or",
  "that",
  "the",
  "this",
  "to",
  "with",
]);

const VALUE_MANDATORY_TOKENS: ReadonlySet<string> = new Set([
  "always",
  "after",
  "approved",
  "before",
  "disabled",
  "enabled",
  "false",
  "less",
  "more",
  "must",
  "never",
  "no",
  "not",
  "off",
  "on",
  "only",
  "rejected",
  "should",
  "true",
  "without",
]);

function valueWordTokens(normalized: string): string[] {
  return normalized.match(/[\p{L}\p{N}]+/gu) ?? [];
}

function sortedTokenMultiset(tokens: readonly string[], predicate: (token: string) => boolean): string[] {
  return tokens.filter(predicate).sort();
}

function sameStringList(left: readonly string[], right: readonly string[]): boolean {
  if (left.length !== right.length) return false;
  for (let index = 0; index < left.length; index += 1) {
    if (left[index] !== right[index]) return false;
  }
  return true;
}

/**
 * Conservative, zero-LLM near-duplicate value test. Numbers and mandatory
 * polarity/quantity tokens must agree exactly; then either the shared
 * paraphrase gate or a bounded content-token containment check decides.
 */
function quantityRelationForValues(leftValue: string, rightValue: string): QuantityRelation {
  return compareQuantityClaims(
    buildQuantityClaim({ text: String(leftValue ?? "") }),
    buildQuantityClaim({ text: String(rightValue ?? "") }),
  );
}

function observationWindowsOverlap(
  left: { validAt?: number; invalidAt?: number },
  right: { validAt?: number; invalidAt?: number },
): boolean {
  const leftStart = left.validAt ?? Number.NEGATIVE_INFINITY;
  const leftEnd = left.invalidAt ?? Number.POSITIVE_INFINITY;
  const rightStart = right.validAt ?? Number.NEGATIVE_INFINITY;
  const rightEnd = right.invalidAt ?? Number.POSITIVE_INFINITY;
  return Math.max(leftStart, rightStart) < Math.min(leftEnd, rightEnd);
}

function isNearDuplicateObservationValue(
  leftValue: string,
  leftNormalized: string,
  rightValue: string,
  rightNormalized: string,
): boolean {
  if (leftNormalized === rightNormalized) return true;

  const quantityRelation = quantityRelationForValues(leftValue, rightValue);
  if (quantityRelation === "equivalent" || quantityRelation === "compatible") return true;
  if (quantityRelation === "contested" || quantityRelation === "gap") return false;

  const leftTokens = valueWordTokens(leftNormalized);
  const rightTokens = valueWordTokens(rightNormalized);
  if (leftTokens.length === 0 || rightTokens.length === 0) return false;

  const leftNumbers = sortedTokenMultiset(leftTokens, (token) => /\d/u.test(token));
  const rightNumbers = sortedTokenMultiset(rightTokens, (token) => /\d/u.test(token));
  if (!sameStringList(leftNumbers, rightNumbers)) return false;

  const leftMandatory = sortedTokenMultiset(leftTokens, (token) => VALUE_MANDATORY_TOKENS.has(token));
  const rightMandatory = sortedTokenMultiset(rightTokens, (token) => VALUE_MANDATORY_TOKENS.has(token));
  if (!sameStringList(leftMandatory, rightMandatory)) return false;

  try {
    if (isNearDuplicateParaphrase(leftValue, rightValue)) return true;
  } catch {
    // Fall through to the conservative containment gate.
  }

  const leftContent = new Set(leftTokens.filter((token) => !VALUE_CONTENT_STOPWORDS.has(token)));
  const rightContent = new Set(rightTokens.filter((token) => !VALUE_CONTENT_STOPWORDS.has(token)));
  const smaller = leftContent.size <= rightContent.size ? leftContent : rightContent;
  const larger = leftContent.size <= rightContent.size ? rightContent : leftContent;
  if (smaller.size < 2) return false;
  if (larger.size > smaller.size * 2 + 1) return false;
  for (const token of smaller) {
    if (!larger.has(token)) return false;
  }
  return true;
}

interface ConflictComparable {
  value: string;
  normalizedValue: string;
  authorities: readonly string[];
  validAt?: number;
}

function valuesConflict(left: ConflictComparable, right: ConflictComparable): boolean {
  if (left.normalizedValue === right.normalizedValue) return false;
  const quantityRelation = quantityRelationForValues(left.value, right.value);
  if (quantityRelation === "gap" || quantityRelation === "equivalent" || quantityRelation === "compatible") {
    return false;
  }
  if (quantityRelation === "contested") return true;
  return !isNearDuplicateObservationValue(
    left.value,
    left.normalizedValue,
    right.value,
    right.normalizedValue,
  );
}

function isObservationKind(value: unknown): value is ObservationKind {
  return typeof value === "string" && (OBSERVATION_KINDS as readonly string[]).includes(value);
}

function normalizeKind(value: unknown): ObservationKind | undefined {
  if (value === undefined || value === null) return "observation";
  return isObservationKind(value) ? value : undefined;
}

function normalizedOptions(options: ConsolidationOptions | undefined): {
  minDistinctEvidenceRoots: number;
  minDistinctPrincipals: number;
} {
  const roots = nonNegativeInteger(options?.minDistinctEvidenceRoots);
  const principals = nonNegativeInteger(options?.minDistinctPrincipals);
  return {
    minDistinctEvidenceRoots:
      roots !== undefined && roots >= 1 ? roots : DEFAULT_MIN_DISTINCT_EVIDENCE_ROOTS,
    minDistinctPrincipals:
      principals !== undefined && principals >= 1 ? principals : DEFAULT_MIN_DISTINCT_PRINCIPALS,
  };
}

// ---------------------------------------------------------------------------
// Source normalization and deduplication
// ---------------------------------------------------------------------------

function cleanSource(source: ObservationSource): ObservationSource {
  return {
    evidenceId: source.evidenceId,
    evidenceRootId: source.evidenceRootId,
    principalId: source.principalId,
    quote: source.quote,
    ...(source.quoteStart !== undefined ? { quoteStart: source.quoteStart } : {}),
    ...(source.quoteEnd !== undefined ? { quoteEnd: source.quoteEnd } : {}),
    ...(source.sourceUri !== undefined ? { sourceUri: source.sourceUri } : {}),
    ...(source.validAt !== undefined ? { validAt: source.validAt } : {}),
  };
}

function normalizeSource(raw: unknown): ObservationSource | undefined {
  if (!isRecord(raw)) return undefined;
  const evidenceId = trimmedString(raw.evidenceId);
  const evidenceRootId = trimmedString(raw.evidenceRootId);
  const principalId = trimmedString(raw.principalId);
  const quote = typeof raw.quote === "string" ? raw.quote : "";
  if (evidenceId.length === 0 || evidenceRootId.length === 0 || principalId.length === 0) {
    return undefined;
  }
  if (quote.length === 0) return undefined;

  let quoteStart: number | undefined;
  let quoteEnd: number | undefined;
  if (raw.quoteStart !== undefined) {
    quoteStart = nonNegativeInteger(raw.quoteStart);
    if (quoteStart === undefined) return undefined;
  }
  if (raw.quoteEnd !== undefined) {
    quoteEnd = nonNegativeInteger(raw.quoteEnd);
    if (quoteEnd === undefined) return undefined;
  }
  if (quoteStart !== undefined && quoteEnd !== undefined && quoteStart > quoteEnd) {
    return undefined;
  }

  const sourceUri = trimmedString(raw.sourceUri);
  let validAt: number | undefined;
  if (raw.validAt !== undefined) {
    validAt = finiteNumber(raw.validAt);
    if (validAt === undefined) return undefined;
  }

  return cleanSource({
    evidenceId,
    evidenceRootId,
    principalId,
    quote,
    ...(quoteStart !== undefined ? { quoteStart } : {}),
    ...(quoteEnd !== undefined ? { quoteEnd } : {}),
    ...(sourceUri.length > 0 ? { sourceUri } : {}),
    ...(validAt !== undefined ? { validAt } : {}),
  });
}

function sourceIdentityKey(source: ObservationSource): string {
  return [
    source.evidenceId,
    source.evidenceRootId,
    source.principalId,
    source.quote,
    source.quoteStart ?? "",
    source.quoteEnd ?? "",
    source.sourceUri ?? "",
    source.validAt ?? "",
  ].join("\u0000");
}

function compareSources(left: ObservationSource, right: ObservationSource): number {
  return (
    compareStrings(left.evidenceId, right.evidenceId) ||
    compareStrings(left.evidenceRootId, right.evidenceRootId) ||
    compareStrings(left.principalId, right.principalId) ||
    compareOptionalNumbers(left.quoteStart, right.quoteStart) ||
    compareOptionalNumbers(left.quoteEnd, right.quoteEnd) ||
    compareStrings(left.quote, right.quote) ||
    compareStrings(left.sourceUri ?? "", right.sourceUri ?? "") ||
    compareOptionalNumbers(left.validAt, right.validAt)
  );
}

function mergeSources(
  base: readonly ObservationSource[],
  additions: readonly ObservationSource[],
): { sources: ObservationSource[]; added: ObservationSource[] } {
  const seen = new Set<string>();
  const merged: ObservationSource[] = [];
  for (const source of base) {
    const key = sourceIdentityKey(source);
    if (seen.has(key)) continue;
    seen.add(key);
    merged.push(cleanSource(source));
  }
  const added: ObservationSource[] = [];
  for (const source of additions) {
    const key = sourceIdentityKey(source);
    if (seen.has(key)) continue;
    seen.add(key);
    const copy = cleanSource(source);
    merged.push(copy);
    added.push(copy);
  }
  merged.sort(compareSources);
  return { sources: merged, added };
}

function cloneMetadata(
  metadata: Record<string, unknown> | undefined,
): Record<string, unknown> | undefined {
  return metadata === undefined ? undefined : { ...metadata };
}

function mergeMetadata(
  base: Record<string, unknown> | undefined,
  addition: Record<string, unknown> | undefined,
): Record<string, unknown> | undefined {
  if (base === undefined && addition === undefined) return undefined;
  const merged: Record<string, unknown> = base === undefined ? {} : { ...base };
  if (addition !== undefined) {
    for (const key of Object.keys(addition).sort(compareStrings)) {
      if (!(key in merged)) merged[key] = addition[key];
    }
  }
  return merged;
}

// ---------------------------------------------------------------------------
// Working observation + candidate normalization
// ---------------------------------------------------------------------------

interface WorkingObservation {
  id: string;
  scopeId: string;
  kind: ObservationKind;
  subject: string;
  attribute: string;
  normalizedSubject: string;
  normalizedAttribute: string;
  value: string;
  normalizedValue: string;
  profileTag?: string;
  profileTagNormalized?: string;
  authority: string;
  authorities: string[];
  validAt?: number;
  invalidAt?: number;
  approvedByHuman?: boolean;
  sources: ObservationSource[];
  supersedesObservationIds: string[];
  supersededByObservationId?: string;
  contestedWithObservationIds: string[];
  metadata?: Record<string, unknown>;
  preservedSuperseded: boolean;
  preservedContested: boolean;
}

interface NormalizedCandidate {
  inputIndex: number;
  observationId?: string;
  scopeId: string;
  kind: ObservationKind;
  subject: string;
  attribute: string;
  normalizedSubject: string;
  normalizedAttribute: string;
  value: string;
  normalizedValue: string;
  profileTag?: string;
  profileTagNormalized?: string;
  authority: string;
  validAt?: number;
  invalidAt?: number;
  approvedByHuman: boolean;
  sources: ObservationSource[];
  metadata?: Record<string, unknown>;
}

function bucketKey(observation: {
  scopeId: string;
  normalizedSubject: string;
  normalizedAttribute: string;
  profileTagNormalized?: string;
}): string {
  return [
    observation.scopeId,
    observation.normalizedSubject,
    observation.normalizedAttribute,
    observation.profileTagNormalized ?? "",
  ].join("\u0000");
}

function observationIdFor(input: {
  scopeId: string;
  kind: ObservationKind;
  normalizedSubject: string;
  normalizedAttribute: string;
  profileTagNormalized?: string;
  normalizedValue: string;
}): string {
  const digest = sha256Hex(
    canonicalize({
      schema: OBSERVATION_CONSOLIDATION_SCHEMA,
      scopeId: input.scopeId,
      kind: input.kind,
      subject: input.normalizedSubject,
      attribute: input.normalizedAttribute,
      profileTag: input.profileTagNormalized ?? null,
      value: input.normalizedValue,
    }),
  );
  return `obs_${digest.slice(0, 24)}`;
}

function uniqueStrings(values: readonly string[]): string[] {
  return [...new Set(values.filter((value) => value.length > 0))].sort(compareStrings);
}

function ensureUniqueId(baseId: string, usedIds: ReadonlySet<string>): string {
  if (!usedIds.has(baseId)) return baseId;
  let attempt = 1;
  while (true) {
    const suffix = sha256Hex(`${baseId}\u0000${attempt}`).slice(0, 8);
    const candidate = `${baseId}_${suffix}`;
    if (!usedIds.has(candidate)) return candidate;
    attempt += 1;
  }
}

interface CandidateValidation {
  ok: true;
  candidate: NormalizedCandidate;
}
interface CandidateRejection {
  ok: false;
  reason: ObservationCandidateRejectionReason;
}

function collectTopLevelSource(record: Record<string, unknown>): {
  present: boolean;
  source?: ObservationSource;
  invalid: boolean;
} {
  const present =
    record.evidenceId !== undefined ||
    record.evidenceRootId !== undefined ||
    record.principalId !== undefined ||
    record.quote !== undefined ||
    record.quoteStart !== undefined ||
    record.quoteEnd !== undefined ||
    record.sourceUri !== undefined;
  if (!present) return { present: false, invalid: false };
  const source = normalizeSource({
    evidenceId: record.evidenceId,
    evidenceRootId: record.evidenceRootId,
    principalId: record.principalId,
    quote: record.quote,
    ...(record.quoteStart !== undefined ? { quoteStart: record.quoteStart } : {}),
    ...(record.quoteEnd !== undefined ? { quoteEnd: record.quoteEnd } : {}),
    ...(record.sourceUri !== undefined ? { sourceUri: record.sourceUri } : {}),
  });
  return source === undefined
    ? { present: true, invalid: true }
    : { present: true, source, invalid: false };
}

function normalizeCandidate(raw: ObservationCandidate, index: number): CandidateValidation | CandidateRejection {
  if (!isRecord(raw)) return { ok: false, reason: "invalid_scope" };

  const scopeId = trimmedString(raw.scopeId);
  if (scopeId.length === 0) return { ok: false, reason: "invalid_scope" };

  const kind = normalizeKind(raw.kind);
  if (kind === undefined) return { ok: false, reason: "invalid_kind" };

  const subject = typeof raw.subject === "string" ? raw.subject : "";
  const attribute = typeof raw.attribute === "string" ? raw.attribute : "";
  const value = typeof raw.value === "string" ? raw.value : "";
  const normalizedSubject = normalizeObservationKey(subject);
  const normalizedAttribute = normalizeObservationKey(attribute);
  if (normalizedSubject.length === 0) return { ok: false, reason: "invalid_subject" };
  if (normalizedAttribute.length === 0) return { ok: false, reason: "invalid_attribute" };
  if (value.trim().length === 0) return { ok: false, reason: "invalid_value" };
  const normalizedValue =
    raw.normalizedValue !== undefined
      ? normalizeObservationValue(String(raw.normalizedValue))
      : normalizeObservationValue(value);
  if (normalizedValue.length === 0) return { ok: false, reason: "invalid_value" };

  let validAt: number | undefined;
  if (raw.validAt !== undefined) {
    validAt = finiteNumber(raw.validAt);
    if (validAt === undefined) return { ok: false, reason: "invalid_validity_window" };
  }
  let invalidAt: number | undefined;
  if (raw.invalidAt !== undefined) {
    invalidAt = finiteNumber(raw.invalidAt);
    if (invalidAt === undefined) return { ok: false, reason: "invalid_validity_window" };
  }
  if (validAt !== undefined && invalidAt !== undefined && invalidAt < validAt) {
    return { ok: false, reason: "invalid_validity_window" };
  }

  let metadata: Record<string, unknown> | undefined;
  if (raw.metadata !== undefined) {
    if (!isRecord(raw.metadata)) return { ok: false, reason: "invalid_metadata" };
    metadata = cloneMetadata(raw.metadata);
  }

  const sources: ObservationSource[] = [];
  const rawSources = Array.isArray(raw.sources) ? raw.sources : [];
  let invalidSource = false;
  for (const entry of rawSources) {
    const normalized = normalizeSource(entry);
    if (normalized === undefined) {
      invalidSource = true;
      break;
    }
    sources.push(normalized);
  }
  if (invalidSource) return { ok: false, reason: "invalid_source" };

  const topLevel = collectTopLevelSource(raw as unknown as Record<string, unknown>);
  if (topLevel.invalid) return { ok: false, reason: "invalid_source" };
  if (topLevel.source !== undefined) sources.push(topLevel.source);

  if (sources.length === 0) return { ok: false, reason: "missing_sources" };

  const profileTag = trimmedString(raw.profileTag);
  const profileTagNormalized =
    profileTag.length > 0 ? normalizeObservationKey(profileTag) : undefined;
  const firstSource = [...sources].sort(compareSources)[0];
  const authority =
    trimmedString(raw.authority) ||
    trimmedString(raw.principalId) ||
    firstSource?.principalId ||
    "unknown";
  const observationId = trimmedString(raw.observationId);

  return {
    ok: true,
    candidate: {
      inputIndex: index,
      ...(observationId.length > 0 ? { observationId } : {}),
      scopeId,
      kind,
      subject,
      attribute,
      normalizedSubject,
      normalizedAttribute,
      value,
      normalizedValue,
      ...(profileTag.length > 0 ? { profileTag, profileTagNormalized } : {}),
      authority,
      ...(validAt !== undefined ? { validAt } : {}),
      ...(invalidAt !== undefined ? { invalidAt } : {}),
      approvedByHuman: raw.approvedByHuman === true,
      sources: mergeSources([], sources).sources,
      ...(metadata !== undefined ? { metadata } : {}),
    },
  };
}

function compareCandidates(left: NormalizedCandidate, right: NormalizedCandidate): number {
  return (
    compareStrings(left.scopeId, right.scopeId) ||
    compareStrings(left.kind, right.kind) ||
    compareStrings(left.normalizedSubject, right.normalizedSubject) ||
    compareStrings(left.normalizedAttribute, right.normalizedAttribute) ||
    compareStrings(left.profileTagNormalized ?? "", right.profileTagNormalized ?? "") ||
    compareStrings(left.normalizedValue, right.normalizedValue) ||
    compareStrings(left.value, right.value) ||
    compareStrings(left.authority, right.authority) ||
    compareOptionalNumbers(left.validAt, right.validAt) ||
    compareOptionalNumbers(left.invalidAt, right.invalidAt) ||
    compareStrings(left.observationId ?? "", right.observationId ?? "") ||
    compareStrings(
      left.sources.map(sourceIdentityKey).join("\u0001"),
      right.sources.map(sourceIdentityKey).join("\u0001"),
    ) ||
    left.inputIndex - right.inputIndex
  );
}

function normalizeExistingObservation(
  raw: ExistingObservation,
  usedIds: Set<string>,
): WorkingObservation | undefined {
  if (!isRecord(raw)) return undefined;
  const record = raw as unknown as Record<string, unknown>;
  const scopeId = trimmedString(record.scopeId);
  const subject = typeof record.subject === "string" ? record.subject : "";
  const attribute = typeof record.attribute === "string" ? record.attribute : "";
  const value = typeof record.value === "string" ? record.value : "";
  const normalizedSubject = normalizeObservationKey(subject);
  const normalizedAttribute = normalizeObservationKey(attribute);
  const normalizedValue =
    record.normalizedValue !== undefined && typeof record.normalizedValue === "string"
      ? normalizeObservationValue(record.normalizedValue)
      : normalizeObservationValue(value);
  if (
    scopeId.length === 0 ||
    normalizedSubject.length === 0 ||
    normalizedAttribute.length === 0 ||
    normalizedValue.length === 0
  ) {
    return undefined;
  }
  const kind = normalizeKind(record.kind) ?? "observation";

  const sources: ObservationSource[] = [];
  if (Array.isArray(record.sources)) {
    for (const entry of record.sources) {
      const source = normalizeSource(entry);
      if (source !== undefined) sources.push(source);
    }
  }
  const topLevel = collectTopLevelSource(record);
  if (topLevel.source !== undefined) sources.push(topLevel.source);
  const mergedSources = mergeSources([], sources).sources;

  const authoritiesRaw: string[] = [];
  if (Array.isArray(record.authorities)) {
    for (const entry of record.authorities) {
      const authority = trimmedString(entry);
      if (authority.length > 0) authoritiesRaw.push(authority);
    }
  }
  const explicitAuthority = trimmedString(record.authority);
  if (explicitAuthority.length > 0) authoritiesRaw.push(explicitAuthority);
  if (authoritiesRaw.length === 0) {
    const fallback = mergedSources[0]?.principalId ?? "unknown";
    authoritiesRaw.push(fallback);
  }
  const authorities = uniqueStrings(authoritiesRaw);
  const authority = explicitAuthority || authorities[0] || "unknown";

  const baseId =
    trimmedString(record.id) ||
    trimmedString(record.observationId) ||
    observationIdFor({
      scopeId,
      kind,
      normalizedSubject,
      normalizedAttribute,
      ...(typeof record.profileTag === "string" && record.profileTag.trim().length > 0
        ? { profileTagNormalized: normalizeObservationKey(record.profileTag) }
        : {}),
      normalizedValue,
    });
  const id = ensureUniqueId(baseId, usedIds);
  usedIds.add(id);

  const profileTag = trimmedString(record.profileTag);
  const profileTagNormalized =
    profileTag.length > 0 ? normalizeObservationKey(profileTag) : undefined;

  const validAt = finiteNumber(record.validAt);
  const invalidAt = finiteNumber(record.invalidAt);

  const supersedesObservationIds = Array.isArray(record.supersedesObservationIds)
    ? uniqueStrings(
        record.supersedesObservationIds.filter(
          (entry): entry is string => typeof entry === "string",
        ),
      )
    : [];
  const supersededByObservationId = trimmedString(record.supersededByObservationId);
  const contestedWithObservationIds = Array.isArray(record.contestedWithObservationIds)
    ? uniqueStrings(
        record.contestedWithObservationIds.filter(
          (entry): entry is string => typeof entry === "string",
        ),
      )
    : [];
  const rawStanding = typeof record.standing === "string" ? record.standing : "";
  const preservedSuperseded =
    rawStanding === "superseded" || supersededByObservationId.length > 0;
  const preservedContested =
    rawStanding === "contested" || contestedWithObservationIds.length > 0;

  let metadata: Record<string, unknown> | undefined;
  if (isRecord(record.metadata)) metadata = cloneMetadata(record.metadata);

  return {
    id,
    scopeId,
    kind,
    subject,
    attribute,
    normalizedSubject,
    normalizedAttribute,
    value,
    normalizedValue,
    ...(profileTag.length > 0 ? { profileTag, profileTagNormalized } : {}),
    authority,
    authorities,
    ...(validAt !== undefined ? { validAt } : {}),
    ...(invalidAt !== undefined ? { invalidAt } : {}),
    ...(record.approvedByHuman === true ? { approvedByHuman: true } : {}),
    sources: mergedSources,
    supersedesObservationIds,
    ...(supersededByObservationId.length > 0 ? { supersededByObservationId } : {}),
    contestedWithObservationIds,
    ...(metadata !== undefined ? { metadata } : {}),
    preservedSuperseded,
    preservedContested,
  };
}

function findMergeTarget(
  bucket: readonly WorkingObservation[],
  candidate: NormalizedCandidate,
): WorkingObservation | undefined {
  let best: WorkingObservation | undefined;
  let bestExact = false;
  for (const observation of bucket) {
    if (observation.kind !== candidate.kind) continue;
    const exact = observation.normalizedValue === candidate.normalizedValue;
    const near =
      exact ||
      isNearDuplicateObservationValue(
        observation.value,
        observation.normalizedValue,
        candidate.value,
        candidate.normalizedValue,
      );
    if (!near) continue;
    if (
      best === undefined ||
      (exact && !bestExact) ||
      (exact === bestExact && compareStrings(observation.id, best.id) < 0)
    ) {
      best = observation;
      bestExact = exact;
    }
  }
  return best;
}

// ---------------------------------------------------------------------------
// Deterministic consolidation
// ---------------------------------------------------------------------------

function buildSupportAndStanding(
  observation: WorkingObservation,
  thresholds: { minDistinctEvidenceRoots: number; minDistinctPrincipals: number },
): ConsolidatedObservation {
  const sources = mergeSources(observation.sources, []).sources;
  const evidenceRootIds = uniqueStrings(sources.map((source) => source.evidenceRootId));
  const principalIds = uniqueStrings(sources.map((source) => source.principalId));
  const meetsThreshold =
    evidenceRootIds.length >= thresholds.minDistinctEvidenceRoots &&
    principalIds.length >= thresholds.minDistinctPrincipals;

  const supersedesObservationIds = uniqueStrings(observation.supersedesObservationIds);
  const contestedWithObservationIds = uniqueStrings(observation.contestedWithObservationIds);
  const supersededBy =
    observation.supersededByObservationId !== undefined &&
    observation.supersededByObservationId.length > 0
      ? observation.supersededByObservationId
      : undefined;

  let standing: Standing;
  if (contestedWithObservationIds.length > 0 || observation.preservedContested) {
    standing = "contested";
  } else if (supersededBy !== undefined || observation.preservedSuperseded) {
    standing = "superseded";
  } else if (observation.kind === "policy" && observation.approvedByHuman === true && meetsThreshold) {
    standing = "accepted";
  } else if (meetsThreshold) {
    standing = "corroborated";
  } else {
    standing = "proposed";
  }

  const authoritativePolicy =
    observation.kind === "policy" && standing === "accepted" && observation.approvedByHuman === true;

  return {
    id: observation.id,
    scopeId: observation.scopeId,
    kind: observation.kind,
    subject: observation.subject,
    attribute: observation.attribute,
    value: observation.value,
    normalizedSubject: observation.normalizedSubject,
    normalizedAttribute: observation.normalizedAttribute,
    normalizedValue: observation.normalizedValue,
    ...(observation.profileTag !== undefined ? { profileTag: observation.profileTag } : {}),
    authority: observation.authority,
    authorities: uniqueStrings(
      observation.authorities.length > 0 ? observation.authorities : [observation.authority],
    ),
    ...(observation.validAt !== undefined ? { validAt: observation.validAt } : {}),
    ...(observation.invalidAt !== undefined ? { invalidAt: observation.invalidAt } : {}),
    ...(observation.approvedByHuman === true ? { approvedByHuman: true } : {}),
    standing,
    authoritativePolicy,
    support: {
      sourceCount: sources.length,
      distinctEvidenceRoots: evidenceRootIds.length,
      distinctPrincipals: principalIds.length,
      evidenceRootIds,
      principalIds,
      meetsCorroborationThreshold: meetsThreshold,
    },
    sources,
    supersedesObservationIds,
    ...(supersededBy !== undefined ? { supersededByObservationId: supersededBy } : {}),
    contestedWithObservationIds,
    ...(observation.metadata !== undefined ? { metadata: cloneMetadata(observation.metadata) } : {}),
  };
}

function singleAuthorityEquals(left: ConflictComparable, right: ConflictComparable): boolean {
  if (left.authorities.length !== 1 || right.authorities.length !== 1) return false;
  return left.authorities[0] === right.authorities[0];
}

function validTimestamp(observation: ConflictComparable): number | undefined {
  return observation.validAt !== undefined && Number.isFinite(observation.validAt)
    ? observation.validAt
    : undefined;
}

function linkDedupKey(link: ObservationRelationLink): string {
  return `${link.kind}\u0000${link.fromObservationId}\u0000${link.toObservationId}`;
}

function compareLinks(left: ObservationRelationLink, right: ObservationRelationLink): number {
  return (
    compareStrings(left.fromObservationId, right.fromObservationId) ||
    compareStrings(left.toObservationId, right.toObservationId) ||
    compareStrings(left.kind, right.kind) ||
    compareStrings(left.reason, right.reason)
  );
}

function compareObservations(left: ConsolidatedObservation, right: ConsolidatedObservation): number {
  return compareStrings(left.scopeId, right.scopeId) || compareStrings(left.id, right.id);
}

function compareExistingObservations(
  left: WorkingObservation,
  right: WorkingObservation,
): number {
  return compareStrings(left.scopeId, right.scopeId) || compareStrings(left.id, right.id);
}

export function consolidateObservationsDeterministic(
  candidates: readonly ObservationCandidate[],
  existingObservations: readonly ExistingObservation[] = [],
  options: ConsolidationOptions = {},
): ObservationConsolidationResult {
  const thresholds = normalizedOptions(options);
  const usedIds = new Set<string>();
  const rejectedCandidates: RejectedObservationCandidate[] = [];
  const normalizedCandidates: NormalizedCandidate[] = [];

  for (let index = 0; index < candidates.length; index += 1) {
    const raw = candidates[index] as ObservationCandidate;
    const validation = normalizeCandidate(raw, index);
    if (!validation.ok) {
      rejectedCandidates.push({ index, reason: validation.reason });
      continue;
    }
    normalizedCandidates.push(validation.candidate);
  }
  normalizedCandidates.sort(compareCandidates);

  const observationsById = new Map<string, WorkingObservation>();
  const buckets = new Map<string, WorkingObservation[]>();

  const existingWorking: WorkingObservation[] = [];
  for (const raw of existingObservations) {
    const normalized = normalizeExistingObservation(raw, usedIds);
    if (normalized !== undefined) existingWorking.push(normalized);
  }
  existingWorking.sort(compareExistingObservations);
  for (const observation of existingWorking) {
    observationsById.set(observation.id, observation);
    const key = bucketKey(observation);
    const bucket = buckets.get(key);
    if (bucket === undefined) buckets.set(key, [observation]);
    else bucket.push(observation);
  }

  const preservedLinks: ObservationRelationLink[] = [];
  const seedPreservedLink = (
    base: WorkingObservation,
    kind: "supersedes" | "contested",
    fromId: string,
    toId: string,
  ): void => {
    if (fromId.length === 0 || toId.length === 0 || fromId === toId) return;
    if (!observationsById.has(fromId) || !observationsById.has(toId)) return;
    preservedLinks.push({
      kind,
      fromObservationId: fromId,
      toObservationId: toId,
      scopeId: base.scopeId,
      subject: base.subject,
      attribute: base.attribute,
      ...(base.profileTag !== undefined ? { profileTag: base.profileTag } : {}),
      reason: "preserved-existing-link",
    });
  };
  // Seed preserved links only when the named counterpart is part of this pass.
  for (const observation of existingWorking) {
    for (const targetId of observation.supersedesObservationIds) {
      seedPreservedLink(observation, "supersedes", observation.id, targetId);
    }
    if (observation.supersededByObservationId !== undefined) {
      seedPreservedLink(
        observation,
        "supersedes",
        observation.supersededByObservationId,
        observation.id,
      );
    }
    for (const siblingId of observation.contestedWithObservationIds) {
      const [fromId, toId] =
        compareStrings(observation.id, siblingId) <= 0
          ? [observation.id, siblingId]
          : [siblingId, observation.id];
      seedPreservedLink(observation, "contested", fromId, toId);
    }
  }

  let newObservations = 0;
  let mergedDuplicates = 0;
  const reinforcedIds = new Set<string>();

  for (const candidate of normalizedCandidates) {
    const key = bucketKey(candidate);
    let bucket = buckets.get(key);
    if (bucket === undefined) {
      bucket = [];
      buckets.set(key, bucket);
    }
    const existingMatch = findMergeTarget(bucket, candidate);
    if (existingMatch !== undefined) {
      const mergedSources = mergeSources(existingMatch.sources, candidate.sources);
      existingMatch.sources = mergedSources.sources;
      if (mergedSources.added.length > 0) reinforcedIds.add(existingMatch.id);
      existingMatch.authorities = uniqueStrings([
        ...existingMatch.authorities,
        candidate.authority,
      ]);
      if (existingMatch.metadata === undefined && candidate.metadata !== undefined) {
        existingMatch.metadata = cloneMetadata(candidate.metadata);
      } else if (candidate.metadata !== undefined) {
        existingMatch.metadata = mergeMetadata(existingMatch.metadata, candidate.metadata);
      }
      if (candidate.approvedByHuman) existingMatch.approvedByHuman = true;
      if (existingMatch.validAt === undefined && candidate.validAt !== undefined) {
        existingMatch.validAt = candidate.validAt;
      }
      if (existingMatch.invalidAt === undefined && candidate.invalidAt !== undefined) {
        existingMatch.invalidAt = candidate.invalidAt;
      }
      mergedDuplicates += 1;
      continue;
    }

    const baseId =
      candidate.observationId ??
      observationIdFor({
        scopeId: candidate.scopeId,
        kind: candidate.kind,
        normalizedSubject: candidate.normalizedSubject,
        normalizedAttribute: candidate.normalizedAttribute,
        ...(candidate.profileTagNormalized !== undefined
          ? { profileTagNormalized: candidate.profileTagNormalized }
          : {}),
        normalizedValue: candidate.normalizedValue,
      });
    const id = ensureUniqueId(baseId, usedIds);
    usedIds.add(id);

    const observation: WorkingObservation = {
      id,
      scopeId: candidate.scopeId,
      kind: candidate.kind,
      subject: candidate.subject,
      attribute: candidate.attribute,
      normalizedSubject: candidate.normalizedSubject,
      normalizedAttribute: candidate.normalizedAttribute,
      value: candidate.value,
      normalizedValue: candidate.normalizedValue,
      ...(candidate.profileTag !== undefined ? { profileTag: candidate.profileTag } : {}),
      ...(candidate.profileTagNormalized !== undefined
        ? { profileTagNormalized: candidate.profileTagNormalized }
        : {}),
      authority: candidate.authority,
      authorities: [candidate.authority],
      ...(candidate.validAt !== undefined ? { validAt: candidate.validAt } : {}),
      ...(candidate.invalidAt !== undefined ? { invalidAt: candidate.invalidAt } : {}),
      ...(candidate.approvedByHuman ? { approvedByHuman: true } : {}),
      sources: mergeSources([], candidate.sources).sources,
      supersedesObservationIds: [],
      contestedWithObservationIds: [],
      ...(candidate.metadata !== undefined
        ? { metadata: cloneMetadata(candidate.metadata) }
        : {}),
      preservedSuperseded: false,
      preservedContested: false,
    };
    observationsById.set(id, observation);
    bucket.push(observation);
    reinforcedIds.add(id);
    newObservations += 1;
  }

  const linkMap = new Map<string, ObservationRelationLink>();
  for (const link of preservedLinks) {
    const key = linkDedupKey(link);
    if (!linkMap.has(key)) linkMap.set(key, link);
  }

  const bucketOrder = [...buckets.keys()].sort(compareStrings);
  for (const key of bucketOrder) {
    const members = [...(buckets.get(key) ?? [])].sort((left, right) =>
      compareStrings(left.id, right.id),
    );
    for (let leftIndex = 0; leftIndex < members.length; leftIndex += 1) {
      const left = members[leftIndex];
      if (left === undefined) continue;
      for (let rightIndex = leftIndex + 1; rightIndex < members.length; rightIndex += 1) {
        const right = members[rightIndex];
        if (right === undefined) continue;
        if (!valuesConflict(left, right)) continue;
        if (!observationWindowsOverlap(left, right)) continue;

        const sameAuthority = singleAuthorityEquals(left, right);
        const leftTime = validTimestamp(left);
        const rightTime = validTimestamp(right);
        const strictlyOrdered =
          leftTime !== undefined && rightTime !== undefined && leftTime !== rightTime;

        if (sameAuthority && strictlyOrdered) {
          const newer = (leftTime as number) > (rightTime as number) ? left : right;
          const older = newer === left ? right : left;
          const reason: ObservationRelationReason = "same-authority-newer-validAt";
          linkMap.set(`${"supersedes"}\u0000${newer.id}\u0000${older.id}`, {
            kind: "supersedes",
            fromObservationId: newer.id,
            toObservationId: older.id,
            scopeId: newer.scopeId,
            subject: newer.subject,
            attribute: newer.attribute,
            ...(newer.profileTag !== undefined ? { profileTag: newer.profileTag } : {}),
            reason,
          });
          if (!newer.supersedesObservationIds.includes(older.id)) {
            newer.supersedesObservationIds.push(older.id);
          }
          const currentBy = older.supersededByObservationId;
          if (currentBy === undefined) {
            older.supersededByObservationId = newer.id;
          } else if (currentBy !== newer.id) {
            const current = observationsById.get(currentBy);
            const currentTime = current?.validAt;
            const newerTime = newer.validAt;
            if (
              currentTime === undefined ||
              (newerTime !== undefined && newerTime > currentTime) ||
              (newerTime === currentTime && compareStrings(newer.id, currentBy) > 0)
            ) {
              older.supersededByObservationId = newer.id;
            }
          }
          continue;
        }

        const [fromObservation, toObservation] =
          compareStrings(left.id, right.id) <= 0 ? [left, right] : [right, left];
        const reason: ObservationRelationReason = sameAuthority
          ? "concurrent-valid-interval"
          : "conflicting-authority";
        linkMap.set(`${"contested"}\u0000${fromObservation.id}\u0000${toObservation.id}`, {
          kind: "contested",
          fromObservationId: fromObservation.id,
          toObservationId: toObservation.id,
          scopeId: left.scopeId,
          subject: left.subject,
          attribute: left.attribute,
          ...(left.profileTag !== undefined ? { profileTag: left.profileTag } : {}),
          reason,
        });
        if (!left.contestedWithObservationIds.includes(right.id)) {
          left.contestedWithObservationIds.push(right.id);
        }
        if (!right.contestedWithObservationIds.includes(left.id)) {
          right.contestedWithObservationIds.push(left.id);
        }
      }
    }
  }

  const observations: ConsolidatedObservation[] = [];
  for (const observation of observationsById.values()) {
    observations.push(buildSupportAndStanding(observation, thresholds));
  }
  observations.sort(compareObservations);

  const links = [...linkMap.values()].sort(compareLinks);
  const supersedesLinks = links.filter((link) => link.kind === "supersedes").length;
  const contestedLinks = links.filter((link) => link.kind === "contested").length;
  const sourceCount = observations.reduce(
    (total, observation) => total + observation.sources.length,
    0,
  );

  return {
    schema: OBSERVATION_CONSOLIDATION_SCHEMA,
    observations,
    links,
    thresholds,
    counts: {
      observations: observations.length,
      sources: sourceCount,
      newObservations,
      reinforcedObservations: reinforcedIds.size,
      mergedDuplicates,
      supersedesLinks,
      contestedLinks,
      rejectedCandidates: rejectedCandidates.length,
    },
    rejectedCandidates,
  };
}

// ---------------------------------------------------------------------------
// Optional quote-verified model refinement seam
// ---------------------------------------------------------------------------

/** Stored evidence text; `evidenceId` or `id` identifies the evidence row. */
export interface StoredEvidence {
  evidenceId?: string;
  id?: string;
  content: string | null;
  evidenceRootId?: string;
  principalId?: string;
  sourceUri?: string;
}

export interface ModelProposedQuote {
  evidenceId: string;
  /** Must be an exact verbatim substring of the stored evidence content. */
  quote: string;
  evidenceRootId?: string;
  principalId?: string;
  quoteStart?: number;
  quoteEnd?: number;
  sourceUri?: string;
}

export interface ModelProposedObservationClaim {
  observationId?: string;
  scopeId?: string;
  kind?: ObservationKind;
  subject?: string;
  attribute?: string;
  value: string;
  profileTag?: string;
  authority?: string;
  validAt?: number;
  invalidAt?: number;
  approvedByHuman?: boolean;
  /** Every output claim must carry verbatim quotes against stored evidence. */
  quotes: readonly ModelProposedQuote[];
  metadata?: Record<string, unknown>;
}

export interface ModelConsolidationProposal {
  proposalId?: string;
  scopeId?: string;
  kind?: ObservationKind;
  subject?: string;
  attribute?: string;
  profileTag?: string;
  authority?: string;
  /** Fallback source principal when stored evidence does not pin one. */
  principalId?: string;
  observationId?: string;
  validAt?: number;
  invalidAt?: number;
  approvedByHuman?: boolean;
  /** Proposed output claims or merges; every claim must be grounded. */
  claims?: readonly ModelProposedObservationClaim[];
  /** Alias for `claims` when a model names its output observations. */
  observations?: readonly ModelProposedObservationClaim[];
  /** Single-claim shorthand when `claims` is absent. */
  value?: string;
  quotes?: readonly ModelProposedQuote[];
  metadata?: Record<string, unknown>;
}

export type ModelProposalRejectionReason =
  | "no_claims"
  | "invalid_claim"
  | "missing_scope"
  | "missing_subject"
  | "missing_attribute"
  | "missing_value"
  | "missing_quotes"
  | "invalid_quote"
  | "unknown_evidence"
  | "ambiguous_evidence"
  | "evidence_unavailable"
  | "quote_not_verbatim"
  | "invalid_quote_span"
  | "source_identity_mismatch"
  | "model_cannot_claim_human_authority";

export interface RejectedModelProposal {
  proposalId: string;
  reason: ModelProposalRejectionReason;
  claimIndex?: number;
}

export interface VerifiedModelConsolidationInput {
  /** Stored evidence content used to verify every proposed quote. */
  evidence: readonly StoredEvidence[];
  /** Optional model proposals; omitted means deterministic passthrough. */
  proposals?: readonly ModelConsolidationProposal[];
  /** Existing consolidated observations to refine/merge into. */
  existingObservations?: readonly ExistingObservation[];
  /** Convenience: pass a previous deterministic result as the base. */
  baseResult?: ObservationConsolidationResult;
  options?: ConsolidationOptions;
}

export interface VerifiedModelConsolidationResult extends ObservationConsolidationResult {
  model: {
    proposalsReceived: number;
    proposalsAccepted: number;
    proposalsRejected: number;
    claimsAccepted: number;
    claimsRejected: number;
    acceptedProposalIds: string[];
    rejectedProposals: RejectedModelProposal[];
  };
}

interface StoredEvidenceEntry {
  evidenceId: string;
  content: string | null;
  evidenceRootId?: string;
  principalId?: string;
  sourceUri?: string;
  ambiguous: boolean;
}

function buildEvidenceMap(
  evidence: readonly StoredEvidence[],
): Map<string, StoredEvidenceEntry> {
  const map = new Map<string, StoredEvidenceEntry>();
  for (const raw of evidence) {
    if (!isRecord(raw)) continue;
    const record = raw as unknown as Record<string, unknown>;
    const evidenceId = trimmedString(record.evidenceId) || trimmedString(record.id);
    if (evidenceId.length === 0) continue;
    const content = typeof record.content === "string" ? record.content : null;
    const evidenceRootId = trimmedString(record.evidenceRootId) || undefined;
    const principalId = trimmedString(record.principalId) || undefined;
    const sourceUri = trimmedString(record.sourceUri) || undefined;
    const existing = map.get(evidenceId);
    if (existing === undefined) {
      map.set(evidenceId, {
        evidenceId,
        content,
        ...(evidenceRootId !== undefined ? { evidenceRootId } : {}),
        ...(principalId !== undefined ? { principalId } : {}),
        ...(sourceUri !== undefined ? { sourceUri } : {}),
        ambiguous: false,
      });
      continue;
    }
    if (
      existing.content !== content ||
      existing.evidenceRootId !== evidenceRootId ||
      existing.principalId !== principalId
    ) {
      existing.ambiguous = true;
    }
  }
  return map;
}

interface QuoteVerificationOk {
  ok: true;
  source: ObservationSource;
}
interface QuoteVerificationFail {
  ok: false;
  reason: ModelProposalRejectionReason;
}

function verifyModelQuote(
  rawQuote: unknown,
  evidenceMap: ReadonlyMap<string, StoredEvidenceEntry>,
  proposalId: string,
  fallbackPrincipalId: string | undefined,
): QuoteVerificationOk | QuoteVerificationFail {
  if (!isRecord(rawQuote)) return { ok: false, reason: "invalid_quote" };
  const evidenceId = trimmedString(rawQuote.evidenceId);
  const quote = typeof rawQuote.quote === "string" ? rawQuote.quote : "";
  if (evidenceId.length === 0 || quote.length === 0) {
    return { ok: false, reason: "invalid_quote" };
  }
  const entry = evidenceMap.get(evidenceId);
  if (entry === undefined) return { ok: false, reason: "unknown_evidence" };
  if (entry.ambiguous) return { ok: false, reason: "ambiguous_evidence" };
  if (entry.content === null) return { ok: false, reason: "evidence_unavailable" };

  const quoteRootId = trimmedString(rawQuote.evidenceRootId);
  const quotePrincipalId = trimmedString(rawQuote.principalId);
  if (
    quoteRootId.length > 0 &&
    entry.evidenceRootId !== undefined &&
    quoteRootId !== entry.evidenceRootId
  ) {
    return { ok: false, reason: "source_identity_mismatch" };
  }
  if (
    quotePrincipalId.length > 0 &&
    entry.principalId !== undefined &&
    quotePrincipalId !== entry.principalId
  ) {
    return { ok: false, reason: "source_identity_mismatch" };
  }

  const hasStart = rawQuote.quoteStart !== undefined;
  const hasEnd = rawQuote.quoteEnd !== undefined;
  if (hasStart !== hasEnd) return { ok: false, reason: "invalid_quote_span" };

  let quoteStart: number;
  let quoteEnd: number;
  if (hasStart && hasEnd) {
    const start = nonNegativeInteger(rawQuote.quoteStart);
    const end = nonNegativeInteger(rawQuote.quoteEnd);
    if (start === undefined || end === undefined || end < start || end > entry.content.length) {
      return { ok: false, reason: "invalid_quote_span" };
    }
    if (entry.content.slice(start, end) !== quote) {
      return { ok: false, reason: "quote_not_verbatim" };
    }
    quoteStart = start;
    quoteEnd = end;
  } else {
    const index = entry.content.indexOf(quote);
    if (index === -1) return { ok: false, reason: "quote_not_verbatim" };
    quoteStart = index;
    quoteEnd = index + quote.length;
  }

  const evidenceRootId =
    entry.evidenceRootId ?? (quoteRootId.length > 0 ? quoteRootId : `evidence:${evidenceId}`);
  const principalId =
    entry.principalId ??
    (quotePrincipalId.length > 0
      ? quotePrincipalId
      : fallbackPrincipalId !== undefined && fallbackPrincipalId.length > 0
        ? fallbackPrincipalId
        : `model:${proposalId}`);
  const sourceUri = entry.sourceUri ?? trimmedString(rawQuote.sourceUri);

  return {
    ok: true,
    source: cleanSource({
      evidenceId,
      evidenceRootId,
      principalId,
      quote,
      quoteStart,
      quoteEnd,
      ...(sourceUri.length > 0 ? { sourceUri } : {}),
    }),
  };
}

function extractProposalClaims(
  proposal: ModelConsolidationProposal,
): { claims: readonly unknown[]; singleShorthand: boolean } {
  const record = proposal as unknown as Record<string, unknown>;
  if (Array.isArray(proposal.claims) && proposal.claims.length > 0) {
    return { claims: proposal.claims, singleShorthand: false };
  }
  if (Array.isArray(proposal.observations) && proposal.observations.length > 0) {
    return { claims: proposal.observations, singleShorthand: false };
  }
  if (record.value !== undefined) {
    const inherited: ModelProposedObservationClaim = {
      ...(typeof proposal.observationId === "string"
        ? { observationId: proposal.observationId }
        : {}),
      ...(typeof proposal.scopeId === "string" ? { scopeId: proposal.scopeId } : {}),
      ...(proposal.kind !== undefined ? { kind: proposal.kind } : {}),
      ...(typeof proposal.subject === "string" ? { subject: proposal.subject } : {}),
      ...(typeof proposal.attribute === "string" ? { attribute: proposal.attribute } : {}),
      value: typeof record.value === "string" ? record.value : "",
      ...(typeof proposal.profileTag === "string" ? { profileTag: proposal.profileTag } : {}),
      ...(typeof proposal.authority === "string" ? { authority: proposal.authority } : {}),
      ...(proposal.validAt !== undefined ? { validAt: proposal.validAt } : {}),
      ...(proposal.invalidAt !== undefined ? { invalidAt: proposal.invalidAt } : {}),
      ...(proposal.approvedByHuman !== undefined
        ? { approvedByHuman: proposal.approvedByHuman }
        : {}),
      quotes: Array.isArray(proposal.quotes) ? proposal.quotes : [],
      ...(proposal.metadata !== undefined ? { metadata: proposal.metadata } : {}),
    };
    return { claims: [inherited], singleShorthand: true };
  }
  return { claims: [], singleShorthand: false };
}

function compareCandidatesForModel(
  left: ObservationCandidate,
  right: ObservationCandidate,
): number {
  return (
    compareStrings(left.scopeId, right.scopeId) ||
    compareStrings(left.kind ?? "observation", right.kind ?? "observation") ||
    compareStrings(left.subject, right.subject) ||
    compareStrings(left.attribute, right.attribute) ||
    compareStrings(left.profileTag ?? "", right.profileTag ?? "") ||
    compareStrings(left.value, right.value) ||
    compareStrings(left.observationId ?? "", right.observationId ?? "")
  );
}

export function applyVerifiedModelConsolidation(
  input: VerifiedModelConsolidationInput,
): VerifiedModelConsolidationResult {
  const evidenceMap = buildEvidenceMap(Array.isArray(input.evidence) ? input.evidence : []);
  const proposals = Array.isArray(input.proposals) ? input.proposals : [];
  const acceptedCandidates: ObservationCandidate[] = [];
  const acceptedProposalIds: string[] = [];
  const rejectedProposals: RejectedModelProposal[] = [];
  let proposalsAccepted = 0;
  let claimsAccepted = 0;
  let claimsRejected = 0;

  for (let proposalIndex = 0; proposalIndex < proposals.length; proposalIndex += 1) {
    const rawProposal = proposals[proposalIndex];
    if (!isRecord(rawProposal)) {
      rejectedProposals.push({
        proposalId: `proposal_${proposalIndex}`,
        reason: "no_claims",
      });
      continue;
    }
    const proposal = rawProposal as unknown as ModelConsolidationProposal;
    const proposalId =
      trimmedString((rawProposal as Record<string, unknown>).proposalId) ||
      `proposal_${proposalIndex}`;
    const { claims, singleShorthand } = extractProposalClaims(proposal);
    if (claims.length === 0) {
      rejectedProposals.push({ proposalId, reason: "no_claims" });
      continue;
    }

    const proposalClaimCandidates: ObservationCandidate[] = [];
    let rejection: { reason: ModelProposalRejectionReason; claimIndex: number } | undefined;

    for (let claimIndex = 0; claimIndex < claims.length; claimIndex += 1) {
      const rawClaim = claims[claimIndex];
      if (!isRecord(rawClaim)) {
        rejection = { reason: "invalid_claim", claimIndex };
        break;
      }
      const claimRecord = rawProposal as Record<string, unknown>;
      const proposalScope = trimmedString(claimRecord.scopeId);
      const proposalSubject =
        typeof claimRecord.subject === "string" ? claimRecord.subject : "";
      const proposalAttribute =
        typeof claimRecord.attribute === "string" ? claimRecord.attribute : "";
      const scopeId = trimmedString(rawClaim.scopeId) || proposalScope;
      if (scopeId.length === 0) {
        rejection = { reason: "missing_scope", claimIndex };
        break;
      }
      const claimSubject =
        typeof rawClaim.subject === "string" && rawClaim.subject.trim().length > 0
          ? rawClaim.subject
          : proposalSubject;
      const claimAttribute =
        typeof rawClaim.attribute === "string" && rawClaim.attribute.trim().length > 0
          ? rawClaim.attribute
          : proposalAttribute;
      if (claimSubject.trim().length === 0) {
        rejection = { reason: "missing_subject", claimIndex };
        break;
      }
      if (claimAttribute.trim().length === 0) {
        rejection = { reason: "missing_attribute", claimIndex };
        break;
      }
      const value = typeof rawClaim.value === "string" ? rawClaim.value : "";
      if (value.trim().length === 0) {
        rejection = { reason: "missing_value", claimIndex };
        break;
      }
      const kindRaw = rawClaim.kind ?? claimRecord.kind;
      const kind = normalizeKind(kindRaw);
      if (kind === undefined) {
        rejection = { reason: "invalid_claim", claimIndex };
        break;
      }
      if (
        rawClaim.approvedByHuman === true ||
        (singleShorthand && claimRecord.approvedByHuman === true)
      ) {
        rejection = { reason: "model_cannot_claim_human_authority", claimIndex };
        break;
      }
      const rawQuotes = Array.isArray(rawClaim.quotes)
        ? rawClaim.quotes
        : singleShorthand && Array.isArray(claimRecord.quotes)
          ? claimRecord.quotes
          : [];
      if (rawQuotes.length === 0) {
        rejection = { reason: "missing_quotes", claimIndex };
        break;
      }

      const fallbackPrincipal =
        trimmedString(claimRecord.principalId) || undefined;
      const verifiedSources: ObservationSource[] = [];
      let quotesOk = true;
      for (const rawQuote of rawQuotes) {
        const verified = verifyModelQuote(rawQuote, evidenceMap, proposalId, fallbackPrincipal);
        if (!verified.ok) {
          rejection = { reason: verified.reason, claimIndex };
          quotesOk = false;
          break;
        }
        verifiedSources.push(verified.source);
      }
      if (!quotesOk) break;

      const validAtRaw = rawClaim.validAt ?? (singleShorthand ? claimRecord.validAt : undefined);
      const invalidAtRaw =
        rawClaim.invalidAt ?? (singleShorthand ? claimRecord.invalidAt : undefined);
      const validAt = validAtRaw !== undefined ? finiteNumber(validAtRaw) : undefined;
      if (validAtRaw !== undefined && validAt === undefined) {
        rejection = { reason: "invalid_claim", claimIndex };
        break;
      }
      const invalidAt = invalidAtRaw !== undefined ? finiteNumber(invalidAtRaw) : undefined;
      if (invalidAtRaw !== undefined && invalidAt === undefined) {
        rejection = { reason: "invalid_claim", claimIndex };
        break;
      }
      const metadataRaw = rawClaim.metadata ?? (singleShorthand ? claimRecord.metadata : undefined);
      if (metadataRaw !== undefined && !isRecord(metadataRaw)) {
        rejection = { reason: "invalid_claim", claimIndex };
        break;
      }
      const profileTagRaw = rawClaim.profileTag ?? claimRecord.profileTag;
      const authorityRaw = rawClaim.authority ?? claimRecord.authority;
      const observationIdRaw =
        trimmedString(rawClaim.observationId) ||
        (singleShorthand ? trimmedString(claimRecord.observationId) : "");

      proposalClaimCandidates.push({
        ...(observationIdRaw.length > 0 ? { observationId: observationIdRaw } : {}),
        scopeId,
        kind,
        subject: claimSubject,
        attribute: claimAttribute,
        value,
        ...(typeof profileTagRaw === "string" ? { profileTag: profileTagRaw } : {}),
        ...(typeof authorityRaw === "string" ? { authority: authorityRaw } : {}),
        ...(validAt !== undefined ? { validAt } : {}),
        ...(invalidAt !== undefined ? { invalidAt } : {}),
        sources: verifiedSources,
        ...(isRecord(metadataRaw) ? { metadata: { ...metadataRaw } } : {}),
      });
    }

    if (rejection !== undefined) {
      claimsRejected += 1;
      rejectedProposals.push({
        proposalId,
        reason: rejection.reason,
        claimIndex: rejection.claimIndex,
      });
      continue;
    }

    proposalsAccepted += 1;
    claimsAccepted += proposalClaimCandidates.length;
    acceptedProposalIds.push(proposalId);
    acceptedCandidates.push(...proposalClaimCandidates);
  }

  acceptedCandidates.sort(compareCandidatesForModel);

  const baseObservations: ExistingObservation[] = [];
  const seenBaseIds = new Set<string>();
  if (input.baseResult !== undefined) {
    for (const observation of input.baseResult.observations) {
      baseObservations.push(observation);
      seenBaseIds.add(observation.id);
    }
  }
  if (Array.isArray(input.existingObservations)) {
    for (const observation of input.existingObservations) {
      const id = trimmedString((observation as unknown as Record<string, unknown>).id);
      if (id.length > 0 && seenBaseIds.has(id)) continue;
      baseObservations.push(observation);
      if (id.length > 0) seenBaseIds.add(id);
    }
  }

  const consolidated = consolidateObservationsDeterministic(
    acceptedCandidates,
    baseObservations,
    input.options,
  );

  return {
    ...consolidated,
    model: {
      proposalsReceived: proposals.length,
      proposalsAccepted,
      proposalsRejected: rejectedProposals.length,
      claimsAccepted,
      claimsRejected,
      acceptedProposalIds,
      rejectedProposals,
    },
  };
}
