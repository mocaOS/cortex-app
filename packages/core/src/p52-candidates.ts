/**
 * Wave 52 (W52 §4.2) — scoped candidates, bounded follow-ups and pure seams.
 *
 * This module owns the pure candidate half of resolution fetching for `a12`:
 *
 *  - strict scoped admission: every merged/focused/follow-up input and hit must
 *    be explicitly `live`, `authorized`, `owned` and `filterMatched`, and its
 *    scope, project and optional filter must recheck before selection. An
 *    `allowedEvidenceIds` set alone never establishes scoped access;
 *  - selection/deduplication by scoped identity `(scopeId, evidenceId)`, so a
 *    duplicated evidence id in two scopes stays distinct and a duplicate in
 *    another project never binds the target project;
 *  - one batched reference follow-up of at most four distinct references, with
 *    no recursive follow-up;
 *  - exact register lookup (separate from similarity ranking) capped at 32
 *    matching events plus one overflow sentinel, stopping on overflow;
 *  - at most one focused policy search built only from terms in visible
 *    evidence;
 *  - conflicting-support classification with a budget downgrade to
 *    `partial`/`budget` (or `unknown`/`budget` when nothing visible fits);
 *  - content-free telemetry, one propagated deadline/cancellation signal and
 *    an ablation switch for each optional stage.
 *
 * Excluded hits never contribute ids, quotes, counts or reason codes to any
 * result. All clocks are UTC milliseconds; intervals are half-open. Pure: no
 * I/O, database, model/provider or ambient clock unless the caller supplies a
 * pure `now` function on the signal.
 */

import { estimateTokensCount } from "./excerpt.ts";
import { extractJoinKeys } from "./join-keys.ts";
import {
  MAX_REFERENCE_LOOKUPS,
  REFERENCE_FAMILIES,
  referenceKey,
  scopedIdentityKey,
  type ReferenceFamily,
  type ReferenceLocator,
  type ReferenceQuery,
} from "./p52-refs.ts";
import {
  DECISION_ROLES,
  RESOLUTION_MAX_REFERENCE_FOLLOWUPS,
  RESOLUTION_MAX_REGISTER_EVENTS,
  RESOLUTION_MAX_RELEVANCE_POOL,
  type DecisionRole,
} from "./resolution-contract.ts";
import { isRetrievalStopword } from "./stopwords.ts";
import type { ResolutionMissingField, SourceRef } from "./types.ts";

// ---------------------------------------------------------------------------
// Constants, ablation switches, cancellation
// ---------------------------------------------------------------------------

export const RESOLUTION_FETCH_TELEMETRY_SCHEMA =
  "cortex/resolution-fetch-telemetry@1" as const;

export const MAX_FOCUSED_SEARCH_TERMS = 16;
export const MAX_SCOPED_CANDIDATES = RESOLUTION_MAX_RELEVANCE_POOL;
export const MAX_EXACT_LOOKUP_EVENTS = RESOLUTION_MAX_REGISTER_EVENTS;
export const MAX_REFERENCE_FOLLOWUPS = RESOLUTION_MAX_REFERENCE_FOLLOWUPS;
export const MAX_BATCHED_REFERENCE_QUERIES = MAX_REFERENCE_LOOKUPS;

/** One opt-out switch per §4.2 ablation; absent or true keeps the stage on. */
export interface ResolutionFetchAblation {
  referenceFollowup?: boolean;
  exactLookup?: boolean;
  focusedSearch?: boolean;
  globalPacking?: boolean;
  conflictSupport?: boolean;
  telemetry?: boolean;
  cancellation?: boolean;
}

export const RESOLUTION_FETCH_ABLATION_KEYS = [
  "referenceFollowup",
  "exactLookup",
  "focusedSearch",
  "globalPacking",
  "conflictSupport",
  "telemetry",
  "cancellation",
] as const;
export type ResolutionFetchAblationKey =
  (typeof RESOLUTION_FETCH_ABLATION_KEYS)[number];

export const DEFAULT_RESOLUTION_FETCH_ABLATION: Readonly<
  Record<ResolutionFetchAblationKey, true>
> = Object.freeze({
  referenceFollowup: true,
  exactLookup: true,
  focusedSearch: true,
  globalPacking: true,
  conflictSupport: true,
  telemetry: true,
  cancellation: true,
});

/** Stable finite list of budget-exhaustion reasons (no content). */
export const RESOLUTION_BUDGET_REASONS = [
  "pool_cap",
  "reference_cap",
  "register_overflow",
  "k",
  "max_tokens",
  "measured_tokens",
  "quote_missing",
  "conflict_budget",
  "deadline",
  "cancelled",
] as const;
export type ResolutionBudgetReason = (typeof RESOLUTION_BUDGET_REASONS)[number];

export function ablationEnabled(
  ablation: ResolutionFetchAblation | undefined,
  key: ResolutionFetchAblationKey,
): boolean {
  return ablation?.[key] !== false;
}

/**
 * Caller-owned cancellation/deadline seam. `cancelled` may be flipped by a
 * lookup double or concurrent event; `now` is injected for pure tests and is
 * only called when present. `deadlineAt` is one absolute UTC-ms deadline
 * propagated unchanged to every stage.
 */
export interface ResolutionStopSignal {
  cancelled?: boolean;
  deadlineAt?: number;
  now?: () => number;
}

export interface ResolutionStopCheck {
  stopped: boolean;
  cancelled: boolean;
  deadlineExceeded: boolean;
  nowMs: number;
}

export function checkResolutionStop(
  signal: ResolutionStopSignal | undefined,
  ablation?: ResolutionFetchAblation,
): ResolutionStopCheck {
  const rawNow = signal?.now === undefined ? 0 : signal.now();
  const nowMs =
    typeof rawNow === "number" && Number.isFinite(rawNow) ? rawNow : 0;
  const enabled = ablationEnabled(ablation, "cancellation");
  const cancelled = enabled && signal?.cancelled === true;
  const deadlineExceeded =
    enabled &&
    typeof signal?.deadlineAt === "number" &&
    Number.isFinite(signal.deadlineAt) &&
    nowMs >= signal.deadlineAt;
  return {
    stopped: cancelled || deadlineExceeded,
    cancelled,
    deadlineExceeded,
    nowMs,
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function trimmedText(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function isFiniteNonNegative(value: unknown): value is number {
  return isFiniteNumber(value) && value >= 0;
}

function optionalString(value: unknown): boolean {
  return value === undefined || typeof value === "string";
}

function optionalFiniteNumber(value: unknown): boolean {
  return value === undefined || isFiniteNumber(value);
}

function optionalLocator(value: unknown): boolean {
  return value === undefined || (isRecord(value) && !Array.isArray(value));
}

// ---------------------------------------------------------------------------
// Scoped candidate admission and bounded relevance pool
// ---------------------------------------------------------------------------

export type CandidateStage =
  | "merged_search"
  | "focused_search"
  | "reference_followup"
  | "exact_lookup";

const CANDIDATE_STAGES: readonly CandidateStage[] = [
  "merged_search",
  "focused_search",
  "reference_followup",
  "exact_lookup",
];

/**
 * One candidate from a search/follow-up seam. The four access booleans are
 * explicit: absence is fail-closed, not "true by default".
 */
export interface ScopedCandidateInputRecord {
  projectId: string;
  scopeId: string;
  evidenceId: string;
  content: string;
  live: boolean;
  authorized: boolean;
  owned: boolean;
  filterMatched: boolean;
  visible?: boolean;
  erased?: boolean;
  stage?: CandidateStage;
  score?: number;
  contentHash?: string;
  quote?: string;
  beliefId?: string;
  approvalAuditHash?: string;
  locator?: ReferenceLocator;
  tokens?: number;
  subject?: string;
  setting?: string;
  validAt?: number;
  invalidAt?: number;
  recordedAt?: number;
}

/** Safe admitted candidate: no flags from excluded records, no extra keys. */
export interface ScopedCandidate {
  projectId: string;
  scopeId: string;
  evidenceId: string;
  stage: CandidateStage;
  content: string;
  score?: number;
  contentHash?: string;
  quote?: string;
  beliefId?: string;
  approvalAuditHash?: string;
  locator?: ReferenceLocator;
  tokens?: number;
  subject?: string;
  setting?: string;
  validAt?: number;
  invalidAt?: number;
  recordedAt?: number;
}

export interface ScopedCandidateInput {
  /** Target project; ownership rechecks against this id. */
  projectId: string;
  /** Currently authorized scopes (a filter id alone never grants a scope). */
  authorizedScopes: readonly string[];
  subject: string;
  setting: string;
  /** Pinned half-open valid-time clock, UTC milliseconds. */
  asOfValid: number;
  /** Pinned inclusive recorded-time clock, UTC milliseconds. */
  asOfRecorded: number;
  /** Optional original evidence-id filter; narrows, never authorizes. */
  allowedEvidenceIds?: readonly string[];
  candidates: readonly ScopedCandidateInputRecord[];
  /** Caller may lower the cap; never raise it past 40 unique candidates. */
  maxPool?: number;
  ablation?: ResolutionFetchAblation;
}

export interface ScopedCandidatePool {
  validRequest: boolean;
  candidates: ScopedCandidate[];
  /** True when admitted unique candidates exceed the pool cap. */
  poolOverflow: boolean;
}

interface AdmissionContext {
  projectId: string;
  scopes: Set<string>;
  allowlist?: Set<string>;
  subject: string;
  setting: string;
  asOfValid: number;
  asOfRecorded: number;
}

function buildAdmissionContext(input: ScopedCandidateInput): AdmissionContext | undefined {
  if (!isRecord(input)) return undefined;
  const projectId = trimmedText(input.projectId);
  const subject = trimmedText(input.subject);
  const setting = trimmedText(input.setting);
  if (projectId.length === 0 || subject.length === 0 || setting.length === 0) {
    return undefined;
  }
  if (!isFiniteNumber(input.asOfValid) || !isFiniteNumber(input.asOfRecorded)) {
    return undefined;
  }
  if (!Array.isArray(input.authorizedScopes)) return undefined;
  const scopes = new Set<string>();
  for (const raw of input.authorizedScopes) {
    if (typeof raw === "string" && raw.trim().length > 0) scopes.add(raw.trim());
  }
  let allowlist: Set<string> | undefined;
  if (Array.isArray(input.allowedEvidenceIds)) {
    allowlist = new Set<string>();
    for (const raw of input.allowedEvidenceIds) {
      if (typeof raw === "string" && raw.trim().length > 0) {
        allowlist.add(raw.trim());
      }
    }
  }
  return {
    projectId,
    scopes,
    ...(allowlist !== undefined ? { allowlist } : {}),
    subject,
    setting,
    asOfValid: input.asOfValid,
    asOfRecorded: input.asOfRecorded,
  };
}

function explicitAccessFlags(
  record: Pick<
    ScopedCandidateInputRecord,
    "live" | "authorized" | "owned" | "filterMatched" | "visible" | "erased"
  >,
): boolean {
  return (
    record.live === true &&
    record.authorized === true &&
    record.owned === true &&
    record.filterMatched === true &&
    record.visible !== false &&
    record.erased !== true
  );
}

function scopedAccess(
  context: AdmissionContext,
  projectId: string,
  scopeId: string,
  evidenceId: string,
): boolean {
  if (scopeId.length === 0 || evidenceId.length === 0) return false;
  if (!context.scopes.has(scopeId)) return false;
  if (context.allowlist !== undefined && !context.allowlist.has(evidenceId)) {
    return false;
  }
  return projectId.length > 0;
}

function clockAndFacetMatch(
  context: AdmissionContext,
  record: {
    subject?: unknown;
    setting?: unknown;
    validAt?: unknown;
    invalidAt?: unknown;
    recordedAt?: unknown;
  },
): boolean {
  if (record.subject !== undefined) {
    if (typeof record.subject !== "string") return false;
    const subject = record.subject.trim();
    if (subject !== context.subject && subject !== "*") return false;
  }
  if (record.setting !== undefined) {
    if (typeof record.setting !== "string") return false;
    if (record.setting.trim() !== context.setting) return false;
  }
  if (!optionalFiniteNumber(record.validAt)) return false;
  if (!optionalFiniteNumber(record.invalidAt)) return false;
  if (!optionalFiniteNumber(record.recordedAt)) return false;
  const validAt = record.validAt as number | undefined;
  const invalidAt = record.invalidAt as number | undefined;
  const recordedAt = record.recordedAt as number | undefined;
  if (
    validAt !== undefined &&
    invalidAt !== undefined &&
    invalidAt <= validAt
  ) {
    return false;
  }
  if (validAt !== undefined && context.asOfValid < validAt) return false;
  if (invalidAt !== undefined && context.asOfValid >= invalidAt) return false;
  if (recordedAt !== undefined && context.asOfRecorded < recordedAt) return false;
  return true;
}

function candidateStructurallyValid(record: unknown): record is ScopedCandidateInputRecord {
  if (!isRecord(record)) return false;
  if (typeof record.projectId !== "string") return false;
  if (typeof record.scopeId !== "string") return false;
  if (typeof record.evidenceId !== "string") return false;
  if (typeof record.content !== "string") return false;
  if (
    record.stage !== undefined &&
    (typeof record.stage !== "string" ||
      !(CANDIDATE_STAGES as readonly string[]).includes(record.stage))
  ) {
    return false;
  }
  if (!optionalFiniteNumber(record.score)) return false;
  if (!optionalString(record.contentHash)) return false;
  if (!optionalString(record.quote)) return false;
  if (!optionalString(record.beliefId)) return false;
  if (!optionalString(record.approvalAuditHash)) return false;
  if (!optionalLocator(record.locator)) return false;
  if (record.tokens !== undefined && !isFiniteNonNegative(record.tokens)) return false;
  if (record.visible !== undefined && typeof record.visible !== "boolean") return false;
  if (record.erased !== undefined && typeof record.erased !== "boolean") return false;
  return true;
}

function toScopedCandidate(
  record: ScopedCandidateInputRecord,
  context: AdmissionContext,
): ScopedCandidate {
  const candidate: ScopedCandidate = {
    projectId: record.projectId.trim(),
    scopeId: record.scopeId.trim(),
    evidenceId: record.evidenceId.trim(),
    stage: record.stage ?? "merged_search",
    content: record.content,
  };
  if (record.score !== undefined) candidate.score = record.score;
  if (record.contentHash !== undefined) candidate.contentHash = record.contentHash;
  if (record.quote !== undefined) candidate.quote = record.quote;
  if (record.beliefId !== undefined) candidate.beliefId = record.beliefId;
  if (record.approvalAuditHash !== undefined) {
    candidate.approvalAuditHash = record.approvalAuditHash;
  }
  if (record.locator !== undefined) candidate.locator = record.locator;
  if (record.tokens !== undefined) candidate.tokens = record.tokens;
  if (record.subject !== undefined) candidate.subject = record.subject.trim();
  if (record.setting !== undefined) candidate.setting = record.setting.trim();
  if (record.validAt !== undefined) candidate.validAt = record.validAt;
  if (record.invalidAt !== undefined) candidate.invalidAt = record.invalidAt;
  if (record.recordedAt !== undefined) candidate.recordedAt = record.recordedAt;
  // context is accepted for symmetry with the admission predicate.
  void context;
  return candidate;
}

/**
 * Strictly admits scoped candidates in deterministic input order, deduplicates
 * by scoped identity `(scopeId, evidenceId)` and caps the pool at 40 unique
 * items. Excluded records leave no ids, quotes, counts or reasons in the
 * result.
 */
export function selectScopedCandidates(
  input: ScopedCandidateInput,
): ScopedCandidatePool {
  const context = buildAdmissionContext(input);
  if (context === undefined) {
    return { validRequest: false, candidates: [], poolOverflow: false };
  }
  let maxPool = MAX_SCOPED_CANDIDATES;
  if (isFiniteNumber(input.maxPool)) {
    maxPool = Math.max(
      0,
      Math.min(MAX_SCOPED_CANDIDATES, Math.trunc(input.maxPool)),
    );
  }
  const source = Array.isArray(input.candidates) ? input.candidates : [];
  const candidates: ScopedCandidate[] = [];
  const seen = new Set<string>();
  let poolOverflow = false;

  for (const raw of source) {
    if (!candidateStructurallyValid(raw)) continue;
    if (!explicitAccessFlags(raw)) continue;
    const projectId = raw.projectId.trim();
    const scopeId = raw.scopeId.trim();
    const evidenceId = raw.evidenceId.trim();
    if (projectId !== context.projectId) continue;
    if (!scopedAccess(context, projectId, scopeId, evidenceId)) continue;
    if (!clockAndFacetMatch(context, raw)) continue;
    const identity = scopedIdentityKey({ scopeId, evidenceId });
    if (seen.has(identity)) continue;
    seen.add(identity);
    if (candidates.length >= maxPool) {
      poolOverflow = true;
      break;
    }
    candidates.push(toScopedCandidate(raw, context));
  }

  return { validRequest: true, candidates, poolOverflow };
}

// ---------------------------------------------------------------------------
// Bound reference follow-up (one batch, <=4 distinct references)
// ---------------------------------------------------------------------------

/** One visible input source scanned for join keys/references. */
export interface ScopedReferenceSource {
  projectId: string;
  scopeId: string;
  evidenceId: string;
  text: string;
  ref?: string;
  live: boolean;
  authorized: boolean;
  owned: boolean;
  filterMatched: boolean;
  visible?: boolean;
  erased?: boolean;
}

/** One record returned by the pure reference lookup seam. */
export interface ScopedReferenceHit {
  family: ReferenceFamily;
  normalized: string;
  projectId: string;
  scopeId: string;
  evidenceId: string;
  subject: string;
  setting: string;
  validAt: number;
  recordedAt: number;
  invalidAt?: number;
  contentHash?: string;
  quote?: string;
  locator?: ReferenceLocator;
  beliefId?: string;
  approvalAuditHash?: string;
  live: boolean;
  authorized: boolean;
  owned: boolean;
  filterMatched: boolean;
  visible?: boolean;
  erased?: boolean;
}

/** Pure seam: receives at most one batch of at most four distinct queries. */
export type ScopedReferenceLookup = (
  queries: readonly ReferenceQuery[],
) => readonly ScopedReferenceHit[];

export interface ReferenceFollowupInput {
  projectId: string;
  authorizedScopes: readonly string[];
  subject: string;
  setting: string;
  asOfValid: number;
  asOfRecorded: number;
  allowedEvidenceIds?: readonly string[];
  sources: readonly ScopedReferenceSource[];
  maxReferences?: number;
  signal?: ResolutionStopSignal;
  ablation?: ResolutionFetchAblation;
}

export interface SelectedScopedReferenceHit {
  family: ReferenceFamily;
  normalized: string;
  projectId: string;
  scopeId: string;
  evidenceId: string;
  subject: string;
  setting: string;
  validAt: number;
  recordedAt: number;
  invalidAt?: number;
  contentHash?: string;
  quote?: string;
  locator?: ReferenceLocator;
  beliefId?: string;
  approvalAuditHash?: string;
}

export interface ScopedReferenceSelection {
  family: ReferenceFamily;
  normalized: string;
  key: string;
  origins: Array<{ projectId: string; scopeId: string; evidenceId: string }>;
  hits: SelectedScopedReferenceHit[];
  collision: boolean;
}

/**
 * Safe follow-up result. There is deliberately no `rejected`, per-hit count,
 * `projectCount` or excluded-hit reason field.
 */
export interface ReferenceFollowupResult {
  validRequest: boolean;
  queries: ReferenceQuery[];
  lookupCalled: boolean;
  references: ScopedReferenceSelection[];
  /** Admitted hits deduplicated globally by scoped identity, query order. */
  hits: SelectedScopedReferenceHit[];
  needsClarification: boolean;
  /** True when clean candidate references exceeded the cap (boolean only). */
  queryOverflow: boolean;
  stopped: boolean;
  cancelled: boolean;
  deadlineExceeded: boolean;
}

interface ExtractedReference {
  family: ReferenceFamily;
  normalized: string;
}

function extractSourceReferences(source: ScopedReferenceSource): ExtractedReference[] {
  const out: ExtractedReference[] = [];
  const seen = new Set<string>();
  const add = (family: ReferenceFamily, normalized: string): void => {
    const value = normalized.trim();
    if (value.length === 0) return;
    const key = referenceKey(family, value);
    if (seen.has(key)) return;
    seen.add(key);
    out.push({ family, normalized: value });
  };
  if (typeof source.ref === "string" && source.ref.trim().length > 0) {
    const explicit = source.ref.trim();
    const extracted = extractJoinKeys(explicit);
    const whole = extracted.find(
      (mention) =>
        mention.startOffset === 0 && mention.endOffset === explicit.length,
    );
    if (whole !== undefined) add(whole.family, whole.normalized);
    else add("reference", explicit);
  }
  if (typeof source.text === "string" && source.text.length > 0) {
    for (const mention of extractJoinKeys(source.text)) {
      add(mention.family, mention.normalized);
    }
  }
  return out;
}

function referenceSourceAccessValid(
  context: AdmissionContext,
  source: ScopedReferenceSource,
): boolean {
  if (!explicitAccessFlags(source)) return false;
  if (typeof source.text !== "string" && typeof source.ref !== "string") return false;
  const projectId = trimmedText(source.projectId);
  const scopeId = trimmedText(source.scopeId);
  const evidenceId = trimmedText(source.evidenceId);
  if (projectId.length === 0) return false;
  if (source.ref !== undefined && typeof source.ref !== "string") return false;
  if (source.visible !== undefined && typeof source.visible !== "boolean") return false;
  if (source.erased !== undefined && typeof source.erased !== "boolean") return false;
  return scopedAccess(context, projectId, scopeId, evidenceId);
}

function rawReferenceHitStructurallyValid(hit: unknown): hit is ScopedReferenceHit {
  if (!isRecord(hit)) return false;
  if (
    typeof hit.family !== "string" ||
    !(REFERENCE_FAMILIES as readonly string[]).includes(hit.family)
  ) {
    return false;
  }
  if (typeof hit.normalized !== "string" || hit.normalized.trim().length === 0) {
    return false;
  }
  if (typeof hit.projectId !== "string") return false;
  if (typeof hit.scopeId !== "string") return false;
  if (typeof hit.evidenceId !== "string") return false;
  if (typeof hit.subject !== "string") return false;
  if (typeof hit.setting !== "string") return false;
  if (!isFiniteNumber(hit.validAt) || !isFiniteNumber(hit.recordedAt)) return false;
  if (!optionalFiniteNumber(hit.invalidAt)) return false;
  if (!optionalString(hit.contentHash)) return false;
  if (!optionalString(hit.quote)) return false;
  if (!optionalString(hit.beliefId)) return false;
  if (!optionalString(hit.approvalAuditHash)) return false;
  if (!optionalLocator(hit.locator)) return false;
  if (hit.visible !== undefined && typeof hit.visible !== "boolean") return false;
  if (hit.erased !== undefined && typeof hit.erased !== "boolean") return false;
  return true;
}

function referenceHitAccessValid(
  context: AdmissionContext,
  hit: ScopedReferenceHit,
): boolean {
  if (!explicitAccessFlags(hit)) return false;
  const projectId = hit.projectId.trim();
  const scopeId = hit.scopeId.trim();
  const evidenceId = hit.evidenceId.trim();
  if (projectId.length === 0) return false;
  return scopedAccess(context, projectId, scopeId, evidenceId);
}

function toSelectedReferenceHit(
  query: ReferenceQuery,
  hit: ScopedReferenceHit,
): SelectedScopedReferenceHit {
  const selected: SelectedScopedReferenceHit = {
    family: query.family,
    normalized: query.normalized,
    projectId: hit.projectId.trim(),
    scopeId: hit.scopeId.trim(),
    evidenceId: hit.evidenceId.trim(),
    subject: hit.subject.trim(),
    setting: hit.setting.trim(),
    validAt: hit.validAt,
    recordedAt: hit.recordedAt,
  };
  if (hit.invalidAt !== undefined) selected.invalidAt = hit.invalidAt;
  if (hit.contentHash !== undefined) selected.contentHash = hit.contentHash;
  if (hit.quote !== undefined) selected.quote = hit.quote;
  if (hit.locator !== undefined) selected.locator = hit.locator;
  if (hit.beliefId !== undefined) selected.beliefId = hit.beliefId;
  if (hit.approvalAuditHash !== undefined) {
    selected.approvalAuditHash = hit.approvalAuditHash;
  }
  return selected;
}

/**
 * Selects at most four distinct references from strictly visible/authorized/
 * owned/filtered inputs and performs at most one batched lookup. Every hit is
 * rechecked for the same explicit access flags, target project, authorized
 * scope, filter, subject/setting and pinned half-open clocks before scoped
 * deduplication. Cross-project reuse asks for clarification and suppresses
 * both projects' hits. Results expose no rejected-hit counts or reasons.
 */
export function followScopedReferences(
  input: ReferenceFollowupInput,
  lookup: ScopedReferenceLookup,
): ReferenceFollowupResult {
  const stopBefore = checkResolutionStop(input?.signal, input?.ablation);
  const empty = (
    validRequest: boolean,
    overrides: Partial<ReferenceFollowupResult> = {},
  ): ReferenceFollowupResult => ({
    validRequest,
    queries: [],
    lookupCalled: false,
    references: [],
    hits: [],
    needsClarification: false,
    queryOverflow: false,
    stopped: stopBefore.stopped,
    cancelled: stopBefore.cancelled,
    deadlineExceeded: stopBefore.deadlineExceeded,
    ...overrides,
  });

  const context = buildAdmissionContext({
    projectId: input?.projectId ?? "",
    authorizedScopes: input?.authorizedScopes ?? [],
    subject: input?.subject ?? "",
    setting: input?.setting ?? "",
    asOfValid: input?.asOfValid ?? Number.NaN,
    asOfRecorded: input?.asOfRecorded ?? Number.NaN,
    ...(input?.allowedEvidenceIds !== undefined
      ? { allowedEvidenceIds: input.allowedEvidenceIds }
      : {}),
    candidates: [],
  });
  if (context === undefined) return empty(false);
  if (stopBefore.stopped) return empty(true);

  if (!ablationEnabled(input.ablation, "referenceFollowup")) {
    return empty(true);
  }

  let maxQueries = MAX_BATCHED_REFERENCE_QUERIES;
  if (isFiniteNumber(input.maxReferences)) {
    maxQueries = Math.max(
      0,
      Math.min(MAX_BATCHED_REFERENCE_QUERIES, Math.trunc(input.maxReferences)),
    );
  }

  const candidates = new Map<
    string,
    {
      family: ReferenceFamily;
      normalized: string;
      origins: Array<{ projectId: string; scopeId: string; evidenceId: string }>;
      originIds: Set<string>;
    }
  >();
  const candidateOrder: string[] = [];
  const sourceProjectsByKey = new Map<string, Set<string>>();
  const seenSourceIds = new Set<string>();
  const sources = Array.isArray(input.sources) ? input.sources : [];

  for (const raw of sources) {
    if (!isRecord(raw)) continue;
    const source = raw as unknown as ScopedReferenceSource;
    if (!referenceSourceAccessValid(context, source)) continue;
    const projectId = source.projectId.trim();
    const scopeId = source.scopeId.trim();
    const evidenceId = source.evidenceId.trim();
    const identity = scopedIdentityKey({ scopeId, evidenceId });
    if (seenSourceIds.has(identity)) continue;
    seenSourceIds.add(identity);

    for (const extracted of extractSourceReferences(source)) {
      const key = referenceKey(extracted.family, extracted.normalized);
      let projects = sourceProjectsByKey.get(key);
      if (projects === undefined) {
        projects = new Set<string>();
        sourceProjectsByKey.set(key, projects);
      }
      projects.add(projectId);
      if (projectId !== context.projectId) continue;
      let candidate = candidates.get(key);
      if (candidate === undefined) {
        candidate = {
          family: extracted.family,
          normalized: extracted.normalized,
          origins: [],
          originIds: new Set<string>(),
        };
        candidates.set(key, candidate);
        candidateOrder.push(key);
      }
      if (!candidate.originIds.has(identity)) {
        candidate.originIds.add(identity);
        candidate.origins.push({ projectId, scopeId, evidenceId });
      }
    }
  }

  const queries: ReferenceQuery[] = [];
  let needsClarification = false;
  let queryOverflow = false;
  for (const key of candidateOrder) {
    const candidate = candidates.get(key);
    if (candidate === undefined) continue;
    const projects = sourceProjectsByKey.get(key);
    if (projects !== undefined && projects.size > 1) {
      needsClarification = true;
      continue;
    }
    if (queries.length >= maxQueries) {
      queryOverflow = true;
      continue;
    }
    queries.push({
      family: candidate.family,
      normalized: candidate.normalized,
      key,
    });
  }

  if (queries.length === 0) {
    return empty(true, { needsClarification, queryOverflow });
  }

  const lookupCalled = true;
  const rawReturned = lookup(queries.map((query) => ({ ...query })));
  const stopAfter = checkResolutionStop(input.signal, input.ablation);
  if (stopAfter.stopped) {
    return empty(true, {
      queries,
      lookupCalled,
      needsClarification,
      queryOverflow,
      stopped: true,
      cancelled: stopAfter.cancelled,
      deadlineExceeded: stopAfter.deadlineExceeded,
    });
  }

  const rawHits: readonly unknown[] = Array.isArray(rawReturned) ? rawReturned : [];
  const hitsByKey = new Map<string, ScopedReferenceHit[]>();
  for (const query of queries) hitsByKey.set(query.key, []);
  for (const raw of rawHits) {
    if (!rawReferenceHitStructurallyValid(raw)) continue;
    const key = referenceKey(raw.family, raw.normalized.trim());
    const list = hitsByKey.get(key);
    if (list === undefined) continue;
    list.push(raw);
  }

  const references: ScopedReferenceSelection[] = [];
  const globalHits: SelectedScopedReferenceHit[] = [];
  const seenGlobalHits = new Set<string>();

  for (const query of queries) {
    const candidate = candidates.get(query.key);
    const origins = candidate === undefined ? [] : candidate.origins;
    const queryHits = hitsByKey.get(query.key) ?? [];

    const accessAdmittedProjects = new Set<string>();
    for (const hit of queryHits) {
      if (!referenceHitAccessValid(context, hit)) continue;
      accessAdmittedProjects.add(hit.projectId.trim());
    }
    if (accessAdmittedProjects.size > 1) {
      needsClarification = true;
      references.push({
        family: query.family,
        normalized: query.normalized,
        key: query.key,
        origins,
        hits: [],
        collision: true,
      });
      continue;
    }

    const seenQueryHits = new Set<string>();
    const selectedHits: SelectedScopedReferenceHit[] = [];
    for (const hit of queryHits) {
      if (!referenceHitAccessValid(context, hit)) continue;
      const projectId = hit.projectId.trim();
      const scopeId = hit.scopeId.trim();
      const evidenceId = hit.evidenceId.trim();
      if (projectId !== context.projectId) continue;
      if (hit.subject.trim() !== context.subject) continue;
      if (hit.setting.trim() !== context.setting) continue;
      if (
        hit.invalidAt !== undefined &&
        hit.invalidAt <= hit.validAt
      ) {
        continue;
      }
      if (context.asOfValid < hit.validAt) continue;
      if (hit.invalidAt !== undefined && context.asOfValid >= hit.invalidAt) {
        continue;
      }
      if (context.asOfRecorded < hit.recordedAt) continue;
      const identity = scopedIdentityKey({ scopeId, evidenceId });
      if (seenQueryHits.has(identity)) continue;
      seenQueryHits.add(identity);
      const selected = toSelectedReferenceHit(query, hit);
      selectedHits.push(selected);
      if (!seenGlobalHits.has(identity)) {
        seenGlobalHits.add(identity);
        globalHits.push(selected);
      }
    }
    references.push({
      family: query.family,
      normalized: query.normalized,
      key: query.key,
      origins,
      hits: selectedHits,
      collision: false,
    });
  }

  return {
    validRequest: true,
    queries,
    lookupCalled,
    references,
    hits: globalHits,
    needsClarification,
    queryOverflow,
    stopped: false,
    cancelled: false,
    deadlineExceeded: false,
  };
}

// ---------------------------------------------------------------------------
// Exact register lookup (separate from similarity ranking; <=32 + sentinel)
// ---------------------------------------------------------------------------

export interface ExactLookupEvent {
  projectId: string;
  scopeId: string;
  evidenceId: string;
  subject: string;
  setting: string;
  reference: string;
  role: DecisionRole;
  value?: string;
  unit?: string;
  target?: string;
  validAt: number;
  recordedAt: number;
  invalidAt?: number;
  live: boolean;
  authorized: boolean;
  owned: boolean;
  filterMatched: boolean;
  visible?: boolean;
  erased?: boolean;
  contentHash?: string;
  quote?: string;
  locator?: ReferenceLocator;
  beliefId?: string;
  approvalAuditHash?: string;
}

export interface ExactLookupQuery {
  projectId: string;
  subject: string;
  setting: string;
  asOfValid: number;
  asOfRecorded: number;
}

export interface ExactLookupResponse {
  events: readonly ExactLookupEvent[];
  /** Explicit overflow sentinel: a truncated register cannot prove coverage. */
  overflowSentinel?: boolean;
}

export type ExactRegisterLookup = (query: ExactLookupQuery) => ExactLookupResponse;

export interface ExactLookupInput {
  projectId: string;
  authorizedScopes: readonly string[];
  subject: string;
  setting: string;
  asOfValid: number;
  asOfRecorded: number;
  allowedEvidenceIds?: readonly string[];
  signal?: ResolutionStopSignal;
  ablation?: ResolutionFetchAblation;
}

export interface SelectedExactLookupEvent {
  projectId: string;
  scopeId: string;
  evidenceId: string;
  subject: string;
  setting: string;
  reference: string;
  role: DecisionRole;
  value?: string;
  unit?: string;
  target?: string;
  validAt: number;
  recordedAt: number;
  invalidAt?: number;
  contentHash?: string;
  quote?: string;
  locator?: ReferenceLocator;
  beliefId?: string;
  approvalAuditHash?: string;
}

export interface ExactLookupResult {
  validRequest: boolean;
  called: boolean;
  events: SelectedExactLookupEvent[];
  /** True when the seam sentinel fired or a 33rd matching event was seen. */
  overflow: boolean;
  stopped: boolean;
  cancelled: boolean;
  deadlineExceeded: boolean;
}

function exactEventStructurallyValid(raw: unknown): raw is ExactLookupEvent {
  if (!isRecord(raw)) return false;
  if (typeof raw.projectId !== "string") return false;
  if (typeof raw.scopeId !== "string") return false;
  if (typeof raw.evidenceId !== "string") return false;
  if (typeof raw.subject !== "string") return false;
  if (typeof raw.setting !== "string") return false;
  if (typeof raw.reference !== "string" || raw.reference.trim().length === 0) {
    return false;
  }
  if (
    typeof raw.role !== "string" ||
    !(DECISION_ROLES as readonly string[]).includes(raw.role)
  ) {
    return false;
  }
  if (!optionalString(raw.value)) return false;
  if (!optionalString(raw.unit)) return false;
  if (!optionalString(raw.target)) return false;
  if (!isFiniteNumber(raw.validAt) || !isFiniteNumber(raw.recordedAt)) return false;
  if (!optionalFiniteNumber(raw.invalidAt)) return false;
  if (!optionalString(raw.contentHash)) return false;
  if (!optionalString(raw.quote)) return false;
  if (!optionalString(raw.beliefId)) return false;
  if (!optionalString(raw.approvalAuditHash)) return false;
  if (!optionalLocator(raw.locator)) return false;
  if (raw.visible !== undefined && typeof raw.visible !== "boolean") return false;
  if (raw.erased !== undefined && typeof raw.erased !== "boolean") return false;
  return true;
}

function exactEventMatches(
  context: AdmissionContext,
  event: ExactLookupEvent,
): boolean {
  if (!explicitAccessFlags(event)) return false;
  const projectId = event.projectId.trim();
  const scopeId = event.scopeId.trim();
  const evidenceId = event.evidenceId.trim();
  if (projectId !== context.projectId) return false;
  if (!scopedAccess(context, projectId, scopeId, evidenceId)) return false;
  if (event.subject.trim() !== context.subject) return false;
  if (event.setting.trim() !== context.setting) return false;
  if (event.invalidAt !== undefined && event.invalidAt <= event.validAt) {
    return false;
  }
  if (context.asOfValid < event.validAt) return false;
  if (event.invalidAt !== undefined && context.asOfValid >= event.invalidAt) {
    return false;
  }
  if (context.asOfRecorded < event.recordedAt) return false;
  return true;
}

function toSelectedExactEvent(event: ExactLookupEvent): SelectedExactLookupEvent {
  const selected: SelectedExactLookupEvent = {
    projectId: event.projectId.trim(),
    scopeId: event.scopeId.trim(),
    evidenceId: event.evidenceId.trim(),
    subject: event.subject.trim(),
    setting: event.setting.trim(),
    reference: event.reference.trim(),
    role: event.role,
    validAt: event.validAt,
    recordedAt: event.recordedAt,
  };
  if (event.value !== undefined) selected.value = event.value;
  if (event.unit !== undefined) selected.unit = event.unit;
  if (event.target !== undefined) selected.target = event.target;
  if (event.invalidAt !== undefined) selected.invalidAt = event.invalidAt;
  if (event.contentHash !== undefined) selected.contentHash = event.contentHash;
  if (event.quote !== undefined) selected.quote = event.quote;
  if (event.locator !== undefined) selected.locator = event.locator;
  if (event.beliefId !== undefined) selected.beliefId = event.beliefId;
  if (event.approvalAuditHash !== undefined) {
    selected.approvalAuditHash = event.approvalAuditHash;
  }
  return selected;
}

/**
 * Runs the exact register lookup once and admits at most 32 matching events
 * plus an overflow sentinel. Stops at overflow or cancellation/deadline; an
 * overflowed or stopped lookup exposes no partial selection.
 */
export function runExactLookup(
  input: ExactLookupInput,
  lookup: ExactRegisterLookup,
): ExactLookupResult {
  const stopBefore = checkResolutionStop(input?.signal, input?.ablation);
  const empty = (
    validRequest: boolean,
    overrides: Partial<ExactLookupResult> = {},
  ): ExactLookupResult => ({
    validRequest,
    called: false,
    events: [],
    overflow: false,
    stopped: stopBefore.stopped,
    cancelled: stopBefore.cancelled,
    deadlineExceeded: stopBefore.deadlineExceeded,
    ...overrides,
  });

  const context = buildAdmissionContext({
    projectId: input?.projectId ?? "",
    authorizedScopes: input?.authorizedScopes ?? [],
    subject: input?.subject ?? "",
    setting: input?.setting ?? "",
    asOfValid: input?.asOfValid ?? Number.NaN,
    asOfRecorded: input?.asOfRecorded ?? Number.NaN,
    ...(input?.allowedEvidenceIds !== undefined
      ? { allowedEvidenceIds: input.allowedEvidenceIds }
      : {}),
    candidates: [],
  });
  if (context === undefined) return empty(false);
  if (stopBefore.stopped) return empty(true);
  if (!ablationEnabled(input.ablation, "exactLookup")) return empty(true);

  const response = lookup({
    projectId: context.projectId,
    subject: context.subject,
    setting: context.setting,
    asOfValid: context.asOfValid,
    asOfRecorded: context.asOfRecorded,
  });
  const stopAfter = checkResolutionStop(input.signal, input.ablation);
  if (stopAfter.stopped) {
    return empty(true, {
      called: true,
      stopped: true,
      cancelled: stopAfter.cancelled,
      deadlineExceeded: stopAfter.deadlineExceeded,
    });
  }

  const rawEvents: readonly unknown[] = Array.isArray(response?.events)
    ? response.events
    : [];
  const overflowSentinel = response?.overflowSentinel === true;
  const events: SelectedExactLookupEvent[] = [];
  const seen = new Set<string>();
  let overflow = overflowSentinel;

  for (const raw of rawEvents) {
    if (!exactEventStructurallyValid(raw)) continue;
    if (!exactEventMatches(context, raw)) continue;
    const identity = scopedIdentityKey({
      scopeId: raw.scopeId.trim(),
      evidenceId: raw.evidenceId.trim(),
    });
    if (seen.has(identity)) continue;
    seen.add(identity);
    if (events.length >= MAX_EXACT_LOOKUP_EVENTS) {
      overflow = true;
      break;
    }
    events.push(toSelectedExactEvent(raw));
  }

  return {
    validRequest: true,
    called: true,
    events,
    overflow,
    stopped: false,
    cancelled: false,
    deadlineExceeded: false,
  };
}

// ---------------------------------------------------------------------------
// Focused policy search (at most one call; terms only from visible evidence)
// ---------------------------------------------------------------------------

export interface FocusedVisibleEvidence {
  projectId: string;
  scopeId: string;
  evidenceId: string;
  text: string;
  live: boolean;
  authorized: boolean;
  owned: boolean;
  filterMatched: boolean;
  visible?: boolean;
  erased?: boolean;
}

export interface FocusedSearchQuery {
  projectId: string;
  subject: string;
  setting: string;
  missingFacet: string;
  asOfValid: number;
  asOfRecorded: number;
  terms: string[];
}

export type FocusedSearchSeam = (
  query: FocusedSearchQuery,
) => readonly ScopedCandidateInputRecord[];

export interface FocusedSearchInput {
  projectId: string;
  authorizedScopes: readonly string[];
  subject: string;
  setting: string;
  asOfValid: number;
  asOfRecorded: number;
  missingFacet: string;
  visibleEvidence: readonly FocusedVisibleEvidence[];
  allowedEvidenceIds?: readonly string[];
  signal?: ResolutionStopSignal;
  ablation?: ResolutionFetchAblation;
}

export interface FocusedSearchResult {
  validRequest: boolean;
  called: boolean;
  terms: string[];
  hits: ScopedCandidate[];
  stopped: boolean;
  cancelled: boolean;
  deadlineExceeded: boolean;
}

function extractVisibleTerms(
  context: AdmissionContext,
  evidence: readonly FocusedVisibleEvidence[],
): string[] {
  const terms: string[] = [];
  const seen = new Set<string>();
  for (const raw of evidence) {
    if (!isRecord(raw)) continue;
    const item = raw as unknown as FocusedVisibleEvidence;
    if (!explicitAccessFlags(item)) continue;
    if (typeof item.text !== "string") continue;
    if (item.visible !== undefined && typeof item.visible !== "boolean") continue;
    if (item.erased !== undefined && typeof item.erased !== "boolean") continue;
    const projectId = trimmedText(item.projectId);
    const scopeId = trimmedText(item.scopeId);
    const evidenceId = trimmedText(item.evidenceId);
    if (projectId !== context.projectId) continue;
    if (!scopedAccess(context, projectId, scopeId, evidenceId)) continue;
    for (const match of item.text.matchAll(/[\p{L}\p{N}]{3,}/gu)) {
      const source = match[0];
      if (source === undefined) continue;
      const term = source.toLowerCase();
      if (seen.has(term) || isRetrievalStopword(term)) continue;
      seen.add(term);
      terms.push(term);
      if (terms.length >= MAX_FOCUSED_SEARCH_TERMS) return terms;
    }
  }
  return terms;
}

/**
 * Runs at most one focused policy search for a missing facet, building its
 * terms only from strictly visible/authorized/owned/filter-matched evidence.
 * Returned hits pass the same strict scoped admission. No recursive follow-up
 * or second call happens.
 */
export function runFocusedSearch(
  input: FocusedSearchInput,
  search: FocusedSearchSeam,
): FocusedSearchResult {
  const stopBefore = checkResolutionStop(input?.signal, input?.ablation);
  const empty = (
    validRequest: boolean,
    overrides: Partial<FocusedSearchResult> = {},
  ): FocusedSearchResult => ({
    validRequest,
    called: false,
    terms: [],
    hits: [],
    stopped: stopBefore.stopped,
    cancelled: stopBefore.cancelled,
    deadlineExceeded: stopBefore.deadlineExceeded,
    ...overrides,
  });

  const context = buildAdmissionContext({
    projectId: input?.projectId ?? "",
    authorizedScopes: input?.authorizedScopes ?? [],
    subject: input?.subject ?? "",
    setting: input?.setting ?? "",
    asOfValid: input?.asOfValid ?? Number.NaN,
    asOfRecorded: input?.asOfRecorded ?? Number.NaN,
    ...(input?.allowedEvidenceIds !== undefined
      ? { allowedEvidenceIds: input.allowedEvidenceIds }
      : {}),
    candidates: [],
  });
  if (context === undefined) return empty(false);
  const missingFacet = trimmedText(input?.missingFacet);
  if (missingFacet.length === 0) return empty(true);
  if (stopBefore.stopped) return empty(true);
  if (!ablationEnabled(input.ablation, "focusedSearch")) return empty(true);

  const evidence = Array.isArray(input.visibleEvidence)
    ? input.visibleEvidence
    : [];
  const terms = extractVisibleTerms(context, evidence);
  if (terms.length === 0) return empty(true);

  const query: FocusedSearchQuery = {
    projectId: context.projectId,
    subject: context.subject,
    setting: context.setting,
    missingFacet,
    asOfValid: context.asOfValid,
    asOfRecorded: context.asOfRecorded,
    terms: [...terms],
  };
  const returned = search(query);
  const stopAfter = checkResolutionStop(input.signal, input.ablation);
  if (stopAfter.stopped) {
    return {
      validRequest: true,
      called: true,
      terms,
      hits: [],
      stopped: true,
      cancelled: stopAfter.cancelled,
      deadlineExceeded: stopAfter.deadlineExceeded,
    };
  }
  const rawHits: readonly unknown[] = Array.isArray(returned) ? returned : [];
  const hits = selectScopedCandidates({
    projectId: context.projectId,
    authorizedScopes: input.authorizedScopes,
    subject: context.subject,
    setting: context.setting,
    asOfValid: context.asOfValid,
    asOfRecorded: context.asOfRecorded,
    ...(input.allowedEvidenceIds !== undefined
      ? { allowedEvidenceIds: input.allowedEvidenceIds }
      : {}),
    candidates: rawHits.map((raw) =>
      isRecord(raw) ? { ...(raw as unknown as ScopedCandidateInputRecord), stage: "focused_search" } : raw,
    ) as ScopedCandidateInputRecord[],
    ablation: input.ablation,
  }).candidates;

  return {
    validRequest: true,
    called: true,
    terms,
    hits,
    stopped: false,
    cancelled: false,
    deadlineExceeded: false,
  };
}

// ---------------------------------------------------------------------------
// Conflicting support with budget downgrade
// ---------------------------------------------------------------------------

export interface SupportPosition {
  id: string;
  role: DecisionRole;
  value?: string;
  unit?: string;
  basis: SourceRef;
  /** Higher tier is more specific authority; competing top tiers conflict. */
  authorityTier?: number;
  /** Set false when the authority/clock stage determined the position inactive. */
  active: boolean;
  live: boolean;
  authorized: boolean;
  owned: boolean;
  filterMatched: boolean;
  tokens?: number;
}

export interface ConflictingSupportInput {
  positions: readonly SupportPosition[];
  /** Remaining response budget available to show the positions. */
  maxTokens: number;
  /** Pure cost seam; defaults to `position.tokens` or quote estimate. */
  costOf?: (position: SupportPosition) => number;
  signal?: ResolutionStopSignal;
  ablation?: ResolutionFetchAblation;
}

export interface ConflictingSupportResult {
  validRequest: boolean;
  kind: "none" | "single" | "contested" | "budget_downgrade";
  state?: "contested" | "partial" | "unknown";
  reason?: "conflict" | "budget";
  visible: SupportPosition[];
  missing: ResolutionMissingField[];
  usedTokens: number;
  stopped: boolean;
  cancelled: boolean;
  deadlineExceeded: boolean;
}

function supportPositionValid(position: unknown): position is SupportPosition {
  if (!isRecord(position)) return false;
  if (typeof position.id !== "string" || position.id.trim().length === 0) return false;
  if (
    typeof position.role !== "string" ||
    !(DECISION_ROLES as readonly string[]).includes(position.role)
  ) {
    return false;
  }
  if (!optionalString(position.value)) return false;
  if (!optionalString(position.unit)) return false;
  if (!isRecord(position.basis)) return false;
  const basis = position.basis;
  if (typeof basis.scopeId !== "string" || basis.scopeId.trim().length === 0) return false;
  if (typeof basis.evidenceId !== "string" || basis.evidenceId.trim().length === 0) return false;
  if (typeof basis.contentHash !== "string" || basis.contentHash.trim().length === 0) return false;
  if (typeof basis.quote !== "string" || basis.quote.trim().length === 0) return false;
  if (position.authorityTier !== undefined && !isFiniteNumber(position.authorityTier)) return false;
  if (position.tokens !== undefined && !isFiniteNonNegative(position.tokens)) return false;
  return true;
}

function cloneSupportPosition(position: SupportPosition): SupportPosition {
  return {
    id: position.id,
    role: position.role,
    ...(position.value !== undefined ? { value: position.value } : {}),
    ...(position.unit !== undefined ? { unit: position.unit } : {}),
    basis: {
      ...position.basis,
      ...(position.basis.locator !== undefined
        ? { locator: position.basis.locator }
        : {}),
    },
    ...(position.authorityTier !== undefined
      ? { authorityTier: position.authorityTier }
      : {}),
    active: true,
    live: true,
    authorized: true,
    owned: true,
    filterMatched: true,
    ...(position.tokens !== undefined ? { tokens: position.tokens } : {}),
  };
}

/**
 * Classifies effective support positions. Equally authoritative incompatible
 * top-tier outcomes are `contested`; if the remaining budget cannot show every
 * position it downgrades to `partial`/`budget` with `missing: ["quote"]` (or
 * `unknown`/`budget` when none fits). Never returns a resolved value.
 */
export function evaluateConflictingSupport(
  input: ConflictingSupportInput,
): ConflictingSupportResult {
  const stopBefore = checkResolutionStop(input?.signal, input?.ablation);
  const empty = (
    validRequest: boolean,
    overrides: Partial<ConflictingSupportResult> = {},
  ): ConflictingSupportResult => ({
    validRequest,
    kind: "none",
    visible: [],
    missing: [],
    usedTokens: 0,
    stopped: stopBefore.stopped,
    cancelled: stopBefore.cancelled,
    deadlineExceeded: stopBefore.deadlineExceeded,
    ...overrides,
  });

  if (
    !isRecord(input) ||
    !Array.isArray(input.positions) ||
    !isFiniteNonNegative(input.maxTokens)
  ) {
    return empty(false);
  }
  if (stopBefore.stopped) return empty(true);

  const costOf =
    typeof input.costOf === "function"
      ? input.costOf
      : (position: SupportPosition): number => {
          if (position.tokens !== undefined) return position.tokens;
          return estimateTokensCount(position.basis.quote);
        };

  const active: SupportPosition[] = [];
  for (const raw of input.positions) {
    if (!isRecord(raw)) continue;
    const position = raw as unknown as SupportPosition;
    if (!supportPositionValid(position)) continue;
    if (
      position.active !== true ||
      position.live !== true ||
      position.authorized !== true ||
      position.owned !== true ||
      position.filterMatched !== true
    ) {
      continue;
    }
    active.push(cloneSupportPosition(position));
  }
  if (active.length === 0) return empty(true);

  let topTier = Number.NEGATIVE_INFINITY;
  for (const position of active) {
    const tier = position.authorityTier ?? 0;
    if (tier > topTier) topTier = tier;
  }
  const top = active.filter(
    (position) => (position.authorityTier ?? 0) === topTier,
  );

  const outcomeKeys = new Set<string>();
  for (const position of top) {
    outcomeKeys.add(`${position.value ?? ""}\u0000${position.unit ?? ""}`);
  }
  if (outcomeKeys.size <= 1) {
    return empty(true, {
      kind: "single",
      visible: top,
      usedTokens: top.reduce(
        (sum, position) => sum + Math.max(0, costOf(position)),
        0,
      ),
    });
  }
  if (!ablationEnabled(input.ablation, "conflictSupport")) {
    const first = top[0];
    return empty(true, {
      kind: "single",
      visible: first === undefined ? [] : [first],
      usedTokens: first === undefined ? 0 : Math.max(0, costOf(first)),
    });
  }

  const costs = top.map((position) => {
    const value = costOf(position);
    return isFiniteNonNegative(value) ? value : 0;
  });
  const totalCost = costs.reduce((sum, value) => sum + value, 0);
  if (totalCost <= input.maxTokens) {
    return empty(true, {
      kind: "contested",
      state: "contested",
      reason: "conflict",
      visible: top,
      missing: [],
      usedTokens: totalCost,
    });
  }

  const visible: SupportPosition[] = [];
  let usedTokens = 0;
  for (let index = 0; index < top.length; index += 1) {
    const position = top[index];
    const cost = costs[index] ?? 0;
    if (position === undefined) continue;
    if (usedTokens + cost <= input.maxTokens) {
      visible.push(position);
      usedTokens += cost;
    }
  }
  const state = visible.length === 0 ? "unknown" : "partial";
  return empty(true, {
    kind: "budget_downgrade",
    state,
    reason: "budget",
    visible,
    missing: ["quote"],
    usedTokens,
  });
}

// ---------------------------------------------------------------------------
// Content-free telemetry
// ---------------------------------------------------------------------------

export type ResolutionTelemetryStage =
  | "merged_search"
  | "focused_search"
  | "reference_followup"
  | "exact_lookup"
  | "pack"
  | "conflict";

export interface ResolutionTelemetryStageContribution {
  stage: ResolutionTelemetryStage;
  count: number;
}

export interface ResolutionTelemetryCounts {
  candidatesSelected: number;
  focusedSearchHits: number;
  referenceHits: number;
  exactEvents: number;
  packedItems: number;
}

export interface ResolutionTelemetryInput {
  stages: readonly ResolutionTelemetryStageContribution[];
  counts: ResolutionTelemetryCounts;
  k: number;
  maxTokens: number;
  exhaustedReasons?: readonly ResolutionBudgetReason[];
  startedAtMs: number;
  endedAtMs: number;
  stop?: ResolutionStopCheck;
  ablation?: ResolutionFetchAblation;
}

export interface ResolutionFetchTelemetry {
  schema: typeof RESOLUTION_FETCH_TELEMETRY_SCHEMA;
  stages: ResolutionTelemetryStageContribution[];
  counts: ResolutionTelemetryCounts;
  elapsedMs: number;
  budget: {
    k: number;
    maxTokens: number;
    exhausted: boolean;
    reasons: ResolutionBudgetReason[];
  };
  cancelled: boolean;
  deadlineExceeded: boolean;
  contentFree: true;
}

function countValue(value: unknown): number {
  if (!isFiniteNumber(value) || value < 0) return 0;
  return Math.trunc(value);
}

/**
 * Builds content-free telemetry: counts, per-stage contributions, elapsed
 * milliseconds and budget exhaustion reasons only. Returns `undefined` when
 * the telemetry ablation switch is off.
 */
export function buildResolutionTelemetry(
  input: ResolutionTelemetryInput,
): ResolutionFetchTelemetry | undefined {
  if (!ablationEnabled(input?.ablation, "telemetry")) return undefined;
  const stages: ResolutionTelemetryStageContribution[] = [];
  const rawStages = Array.isArray(input.stages) ? input.stages : [];
  for (const entry of rawStages) {
    if (!isRecord(entry)) continue;
    const stage = entry.stage;
    const validStage =
      stage === "merged_search" ||
      stage === "focused_search" ||
      stage === "reference_followup" ||
      stage === "exact_lookup" ||
      stage === "pack" ||
      stage === "conflict";
    if (!validStage) continue;
    stages.push({ stage, count: countValue(entry.count) });
  }
  const rawCounts: Record<string, unknown> = isRecord(input.counts)
    ? input.counts
    : {};
  const counts: ResolutionTelemetryCounts = {
    candidatesSelected: countValue(rawCounts.candidatesSelected),
    focusedSearchHits: countValue(rawCounts.focusedSearchHits),
    referenceHits: countValue(rawCounts.referenceHits),
    exactEvents: countValue(rawCounts.exactEvents),
    packedItems: countValue(rawCounts.packedItems),
  };
  const reasons: ResolutionBudgetReason[] = [];
  const rawReasons = Array.isArray(input.exhaustedReasons)
    ? input.exhaustedReasons
    : [];
  for (const raw of rawReasons) {
    if (
      typeof raw === "string" &&
      (RESOLUTION_BUDGET_REASONS as readonly string[]).includes(raw) &&
      !reasons.includes(raw as ResolutionBudgetReason)
    ) {
      reasons.push(raw as ResolutionBudgetReason);
    }
  }
  const cancelled = input.stop?.cancelled === true;
  const deadlineExceeded = input.stop?.deadlineExceeded === true;
  if (cancelled && !reasons.includes("cancelled")) reasons.push("cancelled");
  if (deadlineExceeded && !reasons.includes("deadline")) reasons.push("deadline");
  const elapsed =
    isFiniteNumber(input.startedAtMs) && isFiniteNumber(input.endedAtMs)
      ? Math.max(0, input.endedAtMs - input.startedAtMs)
      : 0;
  return {
    schema: RESOLUTION_FETCH_TELEMETRY_SCHEMA,
    stages,
    counts,
    elapsedMs: Number.isFinite(elapsed) ? elapsed : 0,
    budget: {
      k: countValue(input.k),
      maxTokens: countValue(input.maxTokens),
      exhausted: reasons.length > 0,
      reasons,
    },
    cancelled,
    deadlineExceeded,
    contentFree: true,
  };
}
