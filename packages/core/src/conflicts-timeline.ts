/**
 * Wave 32 Slice 32F-4 — contradiction resolution and the bi-temporal entity
 * timeline.
 *
 * Two parity surfaces, both built on the governed graph rather than on text
 * heuristics:
 *
 *  - **Conflict resolution (Cognee OSS parity + accountable upgrade).**
 *    Cognee can surface two conflicting memories but its resolution is a free
 *    write with no author, no evidence and no audit trail. Here a conflict is
 *    detected from the `beliefs` graph (`standing === "contested"` or two
 *    competing active beliefs on one `claim_key`), every side is returned with
 *    full provenance (`assertedBy`, verified verbatim quotes pinned to their
 *    evidence row, bi-temporal stamps), and resolution is a signed curator act:
 *    losers are retracted through `engine.forget()` and the winner is promoted
 *    through `engine.approveBelief()`, so the whole decision lands in the
 *    WriteGateway audit hash chain.
 *
 *  - **Bi-temporal entity timeline (Graphiti parity + verified quotes).**
 *    Graphiti's entity timeline lists facts and episodes in event time. This
 *    timeline adds the ledger clock: every event carries `timestamp` (the
 *    event clock: stated `validAt`, else `recordedAt`), `recordedAt`, and — for
 *    a withdrawn row — `invalidAt` / `expiredAt`, so a reader can tell *when a
 *    thing was true* apart from *when Cortex believed it*. Belief quotes are
 *    only emitted when the quote still occurs verbatim in the cited evidence
 *    record; provenance is never invented.
 *
 * Reads go through the engine's `WriteGateway` (the same door every other
 * reader uses). Every mutation goes through `engine.forget()` /
 * `engine.approveBelief()`; this module contains zero raw SQL writes.
 */

import { normalizeValueText } from "./crypto.ts";
import type { CortexEngine } from "./engine.ts";
import {
  readScopeEpochTuple,
  registerScopeProjectionInvalidator,
} from "./scope-epochs.ts";
import { bindParams, type DatabaseHandle } from "./sqlite.ts";
import {
  CortexError,
  isEvidenceStatusAlive,
  type BeliefKind,
  type BeliefRecord,
  type IntegrityLevel,
  type PrincipalKeypair,
  type Standing,
} from "./types.ts";

/** Shortest accepted resolution reason (a reason is signed audit evidence). */
const MIN_REASON_CHARS = 3;
/** Longest accepted resolution reason. */
const MAX_REASON_CHARS = 1_000;
/** Maximum `IN (...)` bind parameters per chunked read. */
const MAX_SQL_PARAMS = 200;
/** Default event ceiling for one timeline read. */
const DEFAULT_TIMELINE_LIMIT = 500;
/** Hard event ceiling so a hub entity cannot stream an unbounded timeline. */
const MAX_TIMELINE_LIMIT = 5_000;
/**
 * Skew tolerated between a stated `validAt` and the ledger `recordedAt` before
 * the stated time counts as a real event time. Bulk importers that stamp
 * `validAt: Date.now()` land inside this window and stay ingest-time rows.
 */
const EXPLICIT_VALID_AT_MIN_SKEW_MS = 60_000;
/** Characters kept in one event summary. */
const SUMMARY_MAX_CHARS = 240;

// ---------------------------------------------------------------------------
// Public contracts — conflicts
// ---------------------------------------------------------------------------

/** One side of a live contradiction, with full accountable provenance. */
export interface ConflictCandidate {
  beliefId: string;
  claimKey: string;
  content: string;
  standing: Standing;
  kind: BeliefKind;
  /** The principal that asserted this side of the dispute. */
  assertedBy: string;
  validAt?: number;
  invalidAt?: number;
  recordedAt: number;
  /**
   * Verbatim quotes that support this side, each pinned to the evidence record
   * whose content contains it. A quote that no longer occurs verbatim in any
   * evidence parent is dropped, never attributed by guesswork.
   */
  quotes: Array<{ evidenceId: string; quote: string }>;
  /** Every direct derivation parent (evidence and belief ids), sorted. */
  derivedFrom: string[];
}

/** All competing sides of one `claim_key` inside one scope. */
export interface ScopeConflictGroup {
  scopeId: string;
  claimKey: string;
  candidates: ConflictCandidate[];
  /** Engine clock at detection time (deterministic with an injected clock). */
  detectedAt: number;
}

export type ConflictResolutionAction = "accept_winner" | "retract_both";

export interface ResolveConflictInput {
  scopeId: string;
  claimKey: string;
  action: ConflictResolutionAction;
  /** Required for `accept_winner`: the belief id that wins the claim. */
  winnerBeliefId?: string;
  /** Signed into every retraction/approval audit entry (3..1000 chars). */
  reason: string;
}

export interface ResolveConflictResult {
  scopeId: string;
  claimKey: string;
  action: ConflictResolutionAction;
  winnerBeliefId?: string;
  /** Beliefs withdrawn by this resolution (`forget()` cascade included). */
  retractedBeliefIds: string[];
  /** The promoted belief when it ends the resolution in `accepted` standing. */
  approvedBeliefId?: string;
}

// ---------------------------------------------------------------------------
// Public contracts — timeline
// ---------------------------------------------------------------------------

/**
 * One point on an entity's timeline.
 *
 * `timestamp` is the sort key and the *event* clock: a stated `validAt` when
 * the record has one, else its `recordedAt`. `recordedAt` is the ledger clock,
 * so a retro-active statement is visibly recorded later than it is valid.
 */
export interface EntityTimelineEvent {
  kind: "evidence" | "belief" | "relation";
  id: string;
  timestamp: number;
  validAt?: number;
  invalidAt?: number;
  recordedAt: number;
  expiredAt?: number;
  title: string;
  summary: string;
  standing?: Standing;
  predicate?: string;
  targetEntityName?: string;
  sourceUri?: string;
  quotes?: Array<{ evidenceId: string; quote: string }>;
  /**
   * `true` only when the row carries a stated event time that is materially
   * different from the ledger time (`|validAt - recordedAt| > 1 minute`).
   *
   * A bulk upload records thousands of rows whose `validAt` is absent — or, in
   * the worst case, stamped `Date.now()` a few milliseconds before the ledger
   * clock. The skew window classifies those as ingest-time fallback rather than
   * dated events, so `datedOnly` and the dated-first page see real history only.
   */
  hasExplicitValidAt?: boolean;
}

export interface EntityTimelineResult {
  scopeId: string;
  entity: {
    id: string;
    name: string;
    normalizedName: string;
    kind?: string;
    aliases: string[];
  };
  events: EntityTimelineEvent[];
  /** Every event found before `limit` (and before `datedOnly`) was applied. */
  totalEvents?: number;
  /** `true` when `events` is a strict subset of the found events. */
  truncated?: boolean;
}

// ---------------------------------------------------------------------------
// Small deterministic helpers
// ---------------------------------------------------------------------------

function compareStrings(a: string, b: string): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

function placeholders(count: number): string {
  return Array.from({ length: count }, () => "?").join(", ");
}

function chunked<T>(values: readonly T[], size = MAX_SQL_PARAMS): T[][] {
  const chunks: T[][] = [];
  for (let index = 0; index < values.length; index += size) {
    chunks.push(values.slice(index, index + size));
  }
  return chunks;
}

/** Escape `LIKE` metacharacters so an entity name is matched literally. */
function escapeLike(value: string): string {
  return value.replace(/[\\%_]/g, (char) => `\\${char}`);
}

function summarize(text: string, max = SUMMARY_MAX_CHARS): string {
  const collapsed = text.replace(/\s+/gu, " ").trim();
  if (collapsed.length <= max) return collapsed;
  return `${collapsed.slice(0, max - 1).trimEnd()}…`;
}

function uniqueSorted(values: readonly string[]): string[] {
  return [...new Set(values)].sort(compareStrings);
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Word-bounded, case-insensitive mention of any entity surface form.
 *
 * A belief derived from a chunk that also mentions unrelated entities is only
 * *about* this entity when its claim, its normalized claim or its content names
 * it. `\p{L}`/`\p{N}` boundaries keep `Acme` from matching inside `AcmeCorp`
 * while still matching `Acme` in `Acme's` or `"Acme"`.
 */
function mentionsEntityName(text: string, forms: readonly string[]): boolean {
  if (typeof text !== "string" || text.length === 0) return false;
  for (const form of forms) {
    const trimmed = form.trim();
    if (trimmed.length === 0) continue;
    const pattern = new RegExp(
      `(?:^|[^\\p{L}\\p{N}_])${escapeRegExp(trimmed)}(?:$|[^\\p{L}\\p{N}_])`,
      "iu",
    );
    if (pattern.test(text)) return true;
  }
  return false;
}

/** The surfaces a belief must name before it counts as *about* one entity. */
function beliefMentionsEntity(belief: BeliefRecord, forms: readonly string[]): boolean {
  return (
    mentionsEntityName(belief.claimKey, forms) ||
    mentionsEntityName(belief.normalizedClaim, forms) ||
    mentionsEntityName(belief.content, forms)
  );
}

/**
 * Whether a row's stated `validAt` is a genuine event time.
 *
 * A missing `validAt` is ingest-time (no event clock was stated), and a value
 * within {@link EXPLICIT_VALID_AT_MIN_SKEW_MS} of `recordedAt` is the bulk
 * importer stamping "now", not a date the author chose.
 */
function hasExplicitEventTime(validAt: number | undefined, recordedAt: number): boolean {
  if (validAt === undefined) return false;
  if (!Number.isFinite(validAt) || !Number.isFinite(recordedAt)) return false;
  return Math.abs(validAt - recordedAt) > EXPLICIT_VALID_AT_MIN_SKEW_MS;
}

interface DerivationRow {
  child_id: string;
  parent_type: string;
  parent_id: string;
}

interface BeliefParents {
  evidence: string[];
  beliefs: string[];
}

/**
 * Direct derivation parents of a bounded belief set, split by parent type.
 *
 * One chunked read over `derivations` (indexed by `child_id`) instead of one
 * query per belief; the order inside each list is sorted so every caller sees
 * the same deterministic provenance.
 */
function derivationParents(
  engine: CortexEngine,
  beliefIds: readonly string[],
): Map<string, BeliefParents> {
  const parents = new Map<string, BeliefParents>();
  const ids = uniqueSorted(beliefIds);
  for (const id of ids) parents.set(id, { evidence: [], beliefs: [] });
  for (const part of chunked(ids)) {
    if (part.length === 0) continue;
    const rows = engine.writeGateway.all<DerivationRow>(
      `SELECT child_id, parent_type, parent_id
         FROM derivations
        WHERE child_id IN (${placeholders(part.length)})
        ORDER BY child_id ASC, parent_type ASC, parent_id ASC`,
      [...part],
    );
    for (const row of rows) {
      const entry = parents.get(row.child_id);
      if (!entry) continue;
      if (row.parent_type === "evidence") {
        if (!entry.evidence.includes(row.parent_id)) entry.evidence.push(row.parent_id);
      } else if (!entry.beliefs.includes(row.parent_id)) {
        entry.beliefs.push(row.parent_id);
      }
    }
  }
  for (const entry of parents.values()) {
    entry.evidence.sort(compareStrings);
    entry.beliefs.sort(compareStrings);
  }
  return parents;
}

/**
 * Verified, evidence-pinned quotes of one belief.
 *
 * Structured metadata (`quotesByEvidence`, `pageQuotes`) is authoritative: each
 * pair already names its evidence row. Legacy string quotes (`metadata.quotes`)
 * are matched back to a parent evidence record by exact content. Either way a
 * quote survives only when the evidence record still exists in this scope and
 * its plaintext still contains the quote verbatim — a shredded or retracted
 * payload drops the quote instead of attributing it to the wrong source.
 */
function verifiedQuotes(
  engine: CortexEngine,
  belief: BeliefRecord,
  evidenceParentIds: readonly string[],
): Array<{ evidenceId: string; quote: string }> {
  const collected: Array<{ evidenceId: string; quote: string }> = [];
  const seen = new Set<string>();
  const claim = (evidenceId: string, rawQuote: string): void => {
    const quote = rawQuote.trim();
    if (quote.length === 0) return;
    const key = `${evidenceId}\u0000${quote}`;
    if (seen.has(key)) return;
    const evidence = engine.getEvidence(evidenceId);
    if (!evidence || evidence.scopeId !== belief.scopeId) return;
    if (typeof evidence.content !== "string" || !evidence.content.includes(quote)) return;
    seen.add(key);
    collected.push({ evidenceId, quote });
  };

  for (const key of ["quotesByEvidence", "pageQuotes"] as const) {
    const raw = belief.metadata?.[key];
    if (!Array.isArray(raw)) continue;
    for (const entry of raw) {
      if (!entry || typeof entry !== "object") continue;
      const evidenceId = (entry as { evidenceId?: unknown }).evidenceId;
      const quote = (entry as { quote?: unknown }).quote;
      if (typeof evidenceId !== "string" || typeof quote !== "string") continue;
      claim(evidenceId, quote);
    }
    // A structured block is authoritative whenever it yielded a verified pair.
    if (collected.length > 0) return collected;
  }

  const legacy = belief.metadata?.["quotes"];
  if (!Array.isArray(legacy)) return collected;
  for (const entry of legacy) {
    if (typeof entry !== "string") continue;
    const quote = entry.trim();
    if (quote.length === 0) continue;
    const evidenceId = evidenceParentIds.find((id) => {
      const evidence = engine.getEvidence(id);
      return typeof evidence?.content === "string" && evidence.content.includes(quote);
    });
    if (evidenceId !== undefined) claim(evidenceId, quote);
  }
  return collected;
}

// ---------------------------------------------------------------------------
// Conflicts
// ---------------------------------------------------------------------------

function conflictCandidate(
  engine: CortexEngine,
  belief: BeliefRecord,
  parents: BeliefParents,
): ConflictCandidate {
  return {
    beliefId: belief.id,
    claimKey: belief.claimKey,
    content: belief.content,
    standing: belief.standing,
    kind: belief.kind,
    assertedBy: belief.authorPrincipalId,
    ...(belief.validAt !== undefined ? { validAt: belief.validAt } : {}),
    ...(belief.invalidAt !== undefined ? { invalidAt: belief.invalidAt } : {}),
    recordedAt: belief.recordedAt,
    quotes: verifiedQuotes(engine, belief, parents.evidence),
    derivedFrom: uniqueSorted([...parents.evidence, ...parents.beliefs]),
  };
}

function compareCandidates(a: BeliefRecord, b: BeliefRecord): number {
  if (a.recordedAt !== b.recordedAt) return a.recordedAt - b.recordedAt;
  return compareStrings(a.id, b.id);
}

/**
 * List every open contradiction in one scope.
 *
 * A `claim_key` is a conflict when any live belief on it is `contested` (the
 * engine's own marker, set when a competing value arrived or an explicit
 * `contest`/implicit-conflict decision fired) **or** when two or more live
 * beliefs on it carry different normalized content. Same-content corroborators
 * are one side, not a dispute, so they never produce a group on their own.
 *
 * Every competing belief is returned with its provenance, and groups/candidates
 * are sorted deterministically (`claimKey`, then `recordedAt`, then id), so two
 * machines reading the same graph produce byte-identical output.
 */
export function listScopeConflicts(engine: CortexEngine, scopeId: string): ScopeConflictGroup[] {
  const scope = engine.getScope(scopeId);
  if (!scope) {
    throw new CortexError("scope.not_found", `scope ${scopeId} does not exist`, { scopeId });
  }

  const byClaim = new Map<string, BeliefRecord[]>();
  for (const belief of engine.listBeliefs(scope.id)) {
    const members = byClaim.get(belief.claimKey);
    if (members) members.push(belief);
    else byClaim.set(belief.claimKey, [belief]);
  }

  const conflicting: Array<{ claimKey: string; members: BeliefRecord[] }> = [];
  for (const [claimKey, members] of byClaim) {
    const contested = members.some((belief) => belief.standing === "contested");
    const distinctContents = new Set(members.map((belief) => belief.normalizedContent));
    if (!contested && distinctContents.size < 2) continue;
    conflicting.push({ claimKey, members: [...members].sort(compareCandidates) });
  }
  if (conflicting.length === 0) return [];
  conflicting.sort((a, b) => compareStrings(a.claimKey, b.claimKey));

  const parents = derivationParents(
    engine,
    conflicting.flatMap((entry) => entry.members.map((belief) => belief.id)),
  );
  const detectedAt = engine.now();
  return conflicting.map(({ claimKey, members }) => ({
    scopeId: scope.id,
    claimKey,
    candidates: members.map((belief) =>
      conflictCandidate(engine, belief, parents.get(belief.id) ?? { evidence: [], beliefs: [] }),
    ),
    detectedAt,
  }));
}


// ---------------------------------------------------------------------------
// Conflicts — paged, epoch-validated read path (v2.1.3)
// ---------------------------------------------------------------------------

export interface ListScopeConflictsOptions {
  claimKey?: string;
  query?: string;
  limit?: number;
  offset?: number;
}

export interface PagedScopeConflictsResult {
  scopeId: string;
  totalGroups: number;
  offset: number;
  limit: number;
  hasMore: boolean;
  conflicts: ScopeConflictGroup[];
}

interface ConflictBeliefRow {
  id: string;
  scope_id: string;
  kind: BeliefKind;
  claim_key: string;
  content: string;
  content_hash: string;
  normalized_content: string;
  normalized_claim: string;
  integrity: IntegrityLevel;
  standing: Standing;
  author_principal_id: string;
  owner_principal_id: string;
  builder_model: string | null;
  builder_endpoint: string | null;
  valid_at: number | null;
  invalid_at: number | null;
  recorded_at: number;
  expired_at: number | null;
  superseded_by: string | null;
  supersedes_belief_id?: string | null;
  payload_hash: string;
  signature: string;
  seq: number;
  metadata_json: string | null;
}

/** Exact twin of `CortexEngine.beliefFromRow` for paged hydration. */
function beliefRecordFromRow(row: ConflictBeliefRow): BeliefRecord {
  return {
    id: row.id,
    scopeId: row.scope_id,
    kind: row.kind,
    claimKey: row.claim_key,
    content: row.content,
    contentHash: row.content_hash,
    normalizedContent: row.normalized_content,
    normalizedClaim: row.normalized_claim,
    integrity: row.integrity,
    standing: row.standing,
    authorPrincipalId: row.author_principal_id,
    ownerPrincipalId: row.owner_principal_id,
    ...(row.builder_model ? { builderModel: row.builder_model } : {}),
    ...(row.builder_endpoint ? { builderEndpoint: row.builder_endpoint } : {}),
    ...(row.valid_at !== null ? { validAt: row.valid_at } : {}),
    ...(row.invalid_at !== null ? { invalidAt: row.invalid_at } : {}),
    recordedAt: row.recorded_at,
    ...(row.expired_at !== null ? { expiredAt: row.expired_at } : {}),
    ...(row.superseded_by ? { supersededBy: row.superseded_by } : {}),
    ...(row.supersedes_belief_id ? { supersedesBeliefId: row.supersedes_belief_id } : {}),
    payloadHash: row.payload_hash,
    signature: row.signature,
    seq: row.seq,
    ...(row.metadata_json
      ? { metadata: JSON.parse(row.metadata_json) as Record<string, unknown> }
      : {}),
  };
}

/** Live beliefs predicate of one scope — identical to `engine.listBeliefs()`. */
const LIVE_BELIEF_STANDING_SQL = "standing NOT IN ('retracted', 'superseded')";

/**
 * Conflict condition shared by the cached key query and the old JS grouping:
 * contested if any live member is `contested`, or >= 2 distinct normalized
 * contents. Returns the conflicting `claim_key`s in deterministic order.
 */
const CONFLICT_KEYS_SQL = `SELECT claim_key
  FROM beliefs
 WHERE scope_id = ? AND ${LIVE_BELIEF_STANDING_SQL}
 GROUP BY claim_key
HAVING (MAX(CASE WHEN standing = 'contested' THEN 1 ELSE 0 END) = 1
        OR COUNT(DISTINCT normalized_content) >= 2)
 ORDER BY claim_key COLLATE BINARY ASC`;

/**
 * ASCII fast path for the REST `query` filter: conflict keys whose claim key or
 * any live member content matches the escaped LIKE pattern.
 */
const CONFLICT_KEYS_QUERY_SQL = `SELECT claim_key
  FROM beliefs
 WHERE scope_id = ? AND ${LIVE_BELIEF_STANDING_SQL}
 GROUP BY claim_key
HAVING (MAX(CASE WHEN standing = 'contested' THEN 1 ELSE 0 END) = 1
        OR COUNT(DISTINCT normalized_content) >= 2)
   AND MAX(CASE WHEN claim_key LIKE ? ESCAPE '\\' OR content LIKE ? ESCAPE '\\' THEN 1 ELSE 0 END) = 1
 ORDER BY claim_key COLLATE BINARY ASC`;

interface ConflictKeysCacheEntry {
  epochKey: string;
  claimKeys: string[];
}

const CONFLICT_KEYS_CACHE = new WeakMap<
  DatabaseHandle,
  Map<string, ConflictKeysCacheEntry>
>();
const CONFLICT_KEYS_MAX_SCOPES = 64;
const PINNED_CONFLICT_KEYS = new WeakMap<DatabaseHandle, Map<string, string[]>>();

function normalizeClaimKeys(keys: Iterable<string>): string[] {
  const collected = new Set<string>();
  for (const key of keys) {
    if (typeof key === "string") collected.add(key);
  }
  return [...collected].sort(compareStrings);
}

function conflictKeysCacheFor(
  db: DatabaseHandle,
): Map<string, ConflictKeysCacheEntry> {
  let cache = CONFLICT_KEYS_CACHE.get(db);
  if (!cache) {
    cache = new Map();
    CONFLICT_KEYS_CACHE.set(db, cache);
    const owned = cache;
    registerScopeProjectionInvalidator(db, (scopeId) => {
      if (scopeId === undefined) owned.clear();
      else owned.delete(scopeId);
    });
  }
  return cache;
}

function lookupConflictKeys(
  db: DatabaseHandle,
  scopeId: string,
  epochKey: string,
): string[] | undefined {
  const cache = CONFLICT_KEYS_CACHE.get(db);
  const entry = cache?.get(scopeId);
  if (!cache || !entry || entry.epochKey !== epochKey) return undefined;
  // Touch for LRU eviction order.
  cache.delete(scopeId);
  cache.set(scopeId, entry);
  return entry.claimKeys;
}

function storeConflictKeysInternal(
  db: DatabaseHandle,
  scopeId: string,
  epochKey: string,
  claimKeys: string[],
): string[] {
  const cache = conflictKeysCacheFor(db);
  if (cache.has(scopeId)) cache.delete(scopeId);
  while (cache.size >= CONFLICT_KEYS_MAX_SCOPES) {
    const oldest = cache.keys().next();
    if (oldest.done) break;
    cache.delete(oldest.value);
  }
  cache.set(scopeId, { epochKey, claimKeys });
  return claimKeys;
}

function pinnedConflictKeysFor(
  db: DatabaseHandle,
  scopeId: string,
): string[] | undefined {
  return PINNED_CONFLICT_KEYS.get(db)?.get(scopeId);
}

/** Re-sample the belief epoch tuple for the conflict-keys projection. */
export function readScopeConflictKeysEpochKey(
  db: DatabaseHandle,
  scopeId: string,
): string | null {
  return readScopeEpochTuple(db, scopeId, ["beliefs"]);
}

export type ScopeConflictKeysPlanState =
  | { state: "warm"; claimKeys: string[] }
  | { state: "legacy" }
  | {
      state: "cold";
      key: string;
      query: { id: "conflict_keys"; sql: string; params: unknown[] };
    };

/**
 * Wave P4-style planning hook for the cold-reader worker: on an epoch-tracked
 * database a warm key list is O(1); otherwise the exact grouped SQL is handed
 * to the off-thread read-only connection. Returns `legacy` when the `beliefs`
 * epoch triggers are incomplete (caller falls back to authoritative SQL).
 */
export function planScopeConflictKeys(
  db: DatabaseHandle,
  scopeId: string,
): ScopeConflictKeysPlanState {
  const key = readScopeConflictKeysEpochKey(db, scopeId);
  if (key === null) return { state: "legacy" };
  const warm = lookupConflictKeys(db, scopeId, key);
  if (warm) return { state: "warm", claimKeys: warm };
  return {
    state: "cold",
    key,
    query: {
      id: "conflict_keys",
      sql: CONFLICT_KEYS_SQL,
      params: bindParams([scopeId]),
    },
  };
}

/** Publish an off-thread `conflict_keys` row set into the bounded warm cache. */
export function storeScopeConflictKeys(
  db: DatabaseHandle,
  scopeId: string,
  epochKey: string,
  rows: ReadonlyArray<{ claim_key: string }>,
): string[] {
  const claimKeys = normalizeClaimKeys(rows.map((row) => row.claim_key));
  return storeConflictKeysInternal(db, scopeId, epochKey, claimKeys);
}

/**
 * Pins an off-thread conflict-key list for the duration of one synchronous
 * paged projection, so a concurrent write landing during the worker read never
 * forces a second blocking key query.
 */
export function withPinnedScopeConflictKeys<T>(
  db: DatabaseHandle,
  scopeId: string,
  claimKeys: readonly string[],
  fn: () => T,
): T {
  let pins = PINNED_CONFLICT_KEYS.get(db);
  if (!pins) {
    pins = new Map();
    PINNED_CONFLICT_KEYS.set(db, pins);
  }
  const previous = pins.get(scopeId);
  pins.set(scopeId, normalizeClaimKeys(claimKeys));
  try {
    return fn();
  } finally {
    if (previous === undefined) pins.delete(scopeId);
    else pins.set(scopeId, previous);
    if (pins.size === 0) PINNED_CONFLICT_KEYS.delete(db);
  }
}

function requireConflictScope(engine: CortexEngine, scopeId: string) {
  const scope = engine.getScope(scopeId);
  if (!scope) {
    throw new CortexError("scope.not_found", `scope ${scopeId} does not exist`, { scopeId });
  }
  return scope;
}

function hasNonAscii(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    if (value.charCodeAt(index) > 0x7f) return true;
  }
  return false;
}

function claimKeyIsConflict(engine: CortexEngine, scopeId: string, claimKey: string): boolean {
  const rows = engine.writeGateway.all<{ standing: string; normalized_content: string }>(
    `SELECT standing, normalized_content FROM beliefs
      WHERE scope_id = ? AND claim_key = ? AND ${LIVE_BELIEF_STANDING_SQL}`,
    [scopeId, claimKey],
  );
  if (rows.length === 0) return false;
  if (rows.some((row) => row.standing === "contested")) return true;
  return new Set(rows.map((row) => row.normalized_content)).size >= 2;
}

function resolveScopeConflictKeys(
  engine: CortexEngine,
  scopeId: string,
  options: ListScopeConflictsOptions,
): string[] {
  const pinned = pinnedConflictKeysFor(engine.db, scopeId);
  if (pinned) return pinned;
  const claimKey = options.claimKey?.trim();
  if (claimKey) {
    return claimKeyIsConflict(engine, scopeId, claimKey) ? [claimKey] : [];
  }
  const epochKey = readScopeConflictKeysEpochKey(engine.db, scopeId);
  if (epochKey !== null) {
    const warm = lookupConflictKeys(engine.db, scopeId, epochKey);
    if (warm) return warm;
  }
  const claimKeys = normalizeClaimKeys(
    engine.writeGateway
      .all<{ claim_key: string }>(CONFLICT_KEYS_SQL, [scopeId])
      .map((row) => row.claim_key),
  );
  if (epochKey !== null) {
    return storeConflictKeysInternal(engine.db, scopeId, epochKey, claimKeys);
  }
  return claimKeys;
}

function filterConflictClaimKeys(
  engine: CortexEngine,
  scopeId: string,
  claimKeys: readonly string[],
  options: ListScopeConflictsOptions,
): string[] {
  let keys = [...claimKeys];
  const claimKey = options.claimKey?.trim();
  if (claimKey) keys = keys.filter((key) => key === claimKey);
  if (keys.length === 0) return keys;
  const needle = options.query?.trim().toLowerCase();
  if (!needle) return keys;
  // ASCII fast path: SQLite LIKE over the grouped conflict keys. Small key
  // sets (e.g. claimKey+query) use the exact JS check directly.
  if (!hasNonAscii(needle) && keys.length > 64) {
    const pattern = `%${escapeLike(needle)}%`;
    const matchedRows = engine.writeGateway.all<{ claim_key: string }>(
      CONFLICT_KEYS_QUERY_SQL,
      [scopeId, pattern, pattern],
    );
    const matched = new Set(matchedRows.map((row) => row.claim_key));
    return keys.filter((key) => matched.has(key));
  }
  // Exact Unicode-safe JS check over the conflicting claim keys only.
  const matched = new Set<string>();
  for (const key of keys) {
    if (key.toLowerCase().includes(needle)) matched.add(key);
  }
  const unmatched = keys.filter((key) => !matched.has(key));
  for (const part of chunked(unmatched)) {
    if (part.length === 0) continue;
    const rows = engine.writeGateway.all<{ claim_key: string; content: string }>(
      `SELECT claim_key, content FROM beliefs
        WHERE scope_id = ? AND ${LIVE_BELIEF_STANDING_SQL}
          AND claim_key IN (${placeholders(part.length)})`,
      [scopeId, ...part],
    );
    for (const row of rows) {
      if (typeof row.content === "string" && row.content.toLowerCase().includes(needle)) {
        matched.add(row.claim_key);
      }
    }
  }
  return keys.filter((key) => matched.has(key));
}

function normalizeConflictOffset(offset: number | undefined): number {
  if (offset === undefined || !Number.isFinite(offset)) return 0;
  return Math.max(0, Math.trunc(offset));
}

function normalizeConflictLimit(
  limit: number | undefined,
  totalGroups: number,
): number {
  if (limit === undefined || !Number.isFinite(limit)) return totalGroups;
  return Math.max(0, Math.trunc(limit));
}

function loadLiveBeliefsByClaimKeys(
  engine: CortexEngine,
  scopeId: string,
  claimKeys: readonly string[],
): Map<string, BeliefRecord[]> {
  const byClaim = new Map<string, BeliefRecord[]>();
  for (const part of chunked(claimKeys)) {
    if (part.length === 0) continue;
    const rows = engine.writeGateway.all<ConflictBeliefRow>(
      `SELECT * FROM beliefs
        WHERE scope_id = ? AND ${LIVE_BELIEF_STANDING_SQL}
          AND claim_key IN (${placeholders(part.length)})`,
      [scopeId, ...part],
    );
    for (const row of rows) {
      const belief = beliefRecordFromRow(row);
      const members = byClaim.get(belief.claimKey);
      if (members) members.push(belief);
      else byClaim.set(belief.claimKey, [belief]);
    }
  }
  return byClaim;
}

function hydrateConflictGroups(
  engine: CortexEngine,
  scopeId: string,
  allClaimKeys: readonly string[],
  options: ListScopeConflictsOptions,
): PagedScopeConflictsResult {
  const keys = filterConflictClaimKeys(
    engine,
    scopeId,
    normalizeClaimKeys(allClaimKeys),
    options,
  );
  const totalGroups = keys.length;
  const offset = normalizeConflictOffset(options.offset);
  const limit = normalizeConflictLimit(options.limit, totalGroups);
  const pageKeys = limit === 0 ? [] : keys.slice(offset, offset + limit);
  const hasMore = offset + pageKeys.length < totalGroups;
  if (pageKeys.length === 0) {
    return { scopeId, totalGroups, offset, limit, hasMore, conflicts: [] };
  }

  // Hydrate ONLY the page's claim keys — never the whole scope.
  // Re-verify the conflict predicate on hydrated rows so a mid-flight resolution
  // or retraction can never surface a single non-contested survivor as a dispute.
  const byClaim = loadLiveBeliefsByClaimKeys(engine, scopeId, pageKeys);
  const presentKeys = pageKeys.filter((claimKey) => {
    const members = byClaim.get(claimKey);
    if (!members || members.length === 0) return false;
    if (members.some((belief) => belief.standing === "contested")) return true;
    const distinct = new Set(members.map((belief) => belief.normalizedContent));
    return distinct.size >= 2;
  });
  if (presentKeys.length === 0) {
    return { scopeId, totalGroups, offset, limit, hasMore, conflicts: [] };
  }
  const parents = derivationParents(
    engine,
    presentKeys.flatMap((claimKey) =>
      (byClaim.get(claimKey) ?? []).map((belief) => belief.id),
    ),
  );
  const detectedAt = engine.now();
  const conflicts: ScopeConflictGroup[] = [];
  for (const claimKey of presentKeys) {
    const members = [...(byClaim.get(claimKey) ?? [])].sort(compareCandidates);
    conflicts.push({
      scopeId,
      claimKey,
      candidates: members.map((belief) =>
        conflictCandidate(
          engine,
          belief,
          parents.get(belief.id) ?? { evidence: [], beliefs: [] },
        ),
      ),
      detectedAt,
    });
  }
  return { scopeId, totalGroups, offset, limit, hasMore, conflicts };
}

/**
 * Paged, filtered conflict listing with exact parity to `listScopeConflicts`
 * plus the REST filter/pagination semantics.
 *
 * The conflicting `claim_key` list is cached per `(db, scope)` behind the
 * `beliefs` change-epoch tuple, and only the requested page's claim keys are
 * hydrated (belief rows, derivations, quote verification). Unfiltered requests
 * on a 174k-belief scope therefore touch 50 groups instead of all 5,927.
 */
export function listScopeConflictsPaged(
  engine: CortexEngine,
  scopeId: string,
  options: ListScopeConflictsOptions = {},
): PagedScopeConflictsResult {
  const scope = requireConflictScope(engine, scopeId);
  const keys = resolveScopeConflictKeys(engine, scope.id, options);
  return hydrateConflictGroups(engine, scope.id, keys, options);
}

/**
 * Hydrate paged conflict groups from an explicit conflict-key list (for
 * example one computed off-thread by the cold-reader worker).
 */
export function hydrateConflictGroupsFromClaimKeys(
  engine: CortexEngine,
  scopeId: string,
  allClaimKeys: readonly string[],
  options: ListScopeConflictsOptions = {},
): PagedScopeConflictsResult {
  const scope = requireConflictScope(engine, scopeId);
  return hydrateConflictGroups(engine, scope.id, allClaimKeys, options);
}

function normalizedReason(reason: string): string {
  const trimmed = String(reason ?? "").trim();
  if (trimmed.length < MIN_REASON_CHARS || trimmed.length > MAX_REASON_CHARS) {
    throw new CortexError(
      "conflict.invalid_reason",
      `reason must be ${MIN_REASON_CHARS}..${MAX_REASON_CHARS} characters`,
      { length: trimmed.length },
    );
  }
  return trimmed;
}

/**
 * Resolve one live contradiction, entirely through the WriteGateway.
 *
 * - `accept_winner` retracts every losing side with the signed reason and
 *   promotes the named winner to `accepted`. A winner that is already
 *   `accepted` (a private scope accepts on assertion) keeps that standing
 *   without a redundant approval audit entry.
 * - `retract_both` withdraws **every** competing side with the signed reason,
 *   the honest answer when neither side is good enough to keep.
 *
 * Validation happens before the first write: the scope, the reason, the action
 * and (for `accept_winner`) the winner membership are all checked first, and
 * the winner is re-read after the retractions — a winner that a cascade took
 * down aborts instead of being silently promoted from a retracted row.
 */
export async function resolveScopeConflict(
  engine: CortexEngine,
  curator: PrincipalKeypair,
  input: ResolveConflictInput,
): Promise<ResolveConflictResult> {
  const reason = normalizedReason(input.reason);
  const action = input.action;
  if (action !== "accept_winner" && action !== "retract_both") {
    throw new CortexError("conflict.invalid_action", `unknown resolution action '${String(action)}'`);
  }
  const scope = engine.getScope(input.scopeId);
  if (!scope) {
    throw new CortexError("scope.not_found", `scope ${input.scopeId} does not exist`, {
      scopeId: input.scopeId,
    });
  }
  const claimKey = String(input.claimKey ?? "").trim();
  if (claimKey.length === 0) {
    throw new CortexError("conflict.invalid_claim_key", "claimKey is required");
  }

  const group = listScopeConflicts(engine, scope.id).find((entry) => entry.claimKey === claimKey);
  if (!group) {
    throw new CortexError(
      "conflict.not_found",
      `no open conflict on claim '${claimKey}' in scope ${scope.id}`,
      { scopeId: scope.id, claimKey },
    );
  }
  const candidateIds = group.candidates.map((candidate) => candidate.beliefId);

  const retracted: string[] = [];
  const forgetBelief = (beliefId: string): void => {
    const result = engine.forget({ scopeId: scope.id, beliefId, reason }, curator);
    for (const id of result.retractedBeliefIds) {
      if (!retracted.includes(id)) retracted.push(id);
    }
  };

  if (action === "accept_winner") {
    const winnerBeliefId = String(input.winnerBeliefId ?? "").trim();
    if (winnerBeliefId.length === 0) {
      throw new CortexError("conflict.winner_required", "accept_winner requires winnerBeliefId", {
        scopeId: scope.id,
        claimKey,
      });
    }
    if (!candidateIds.includes(winnerBeliefId)) {
      throw new CortexError(
        "conflict.winner_not_in_conflict",
        `belief ${winnerBeliefId} is not one of the conflicting beliefs on '${claimKey}'`,
        { scopeId: scope.id, claimKey, winnerBeliefId, candidates: candidateIds },
      );
    }

    for (const loserId of candidateIds) {
      if (loserId === winnerBeliefId) continue;
      forgetBelief(loserId);
    }

    const winner = engine.getBelief(winnerBeliefId);
    if (!winner || winner.scopeId !== scope.id || winner.standing === "retracted") {
      throw new CortexError(
        "conflict.winner_retracted",
        `winner ${winnerBeliefId} was withdrawn before it could be promoted`,
        { scopeId: scope.id, claimKey, winnerBeliefId, retractedBeliefIds: [...retracted] },
      );
    }

    let approvedBeliefId: string | undefined;
    if (winner.standing === "accepted") {
      // Already accepted (e.g. a private-scope assertion): keep it cleanly.
      approvedBeliefId = winner.id;
    } else {
      const approval = engine.approveBelief(winnerBeliefId, winner.payloadHash, curator);
      approvedBeliefId = approval.belief.id;
    }

    return {
      scopeId: scope.id,
      claimKey,
      action,
      winnerBeliefId,
      retractedBeliefIds: retracted,
      approvedBeliefId,
    };
  }

  for (const candidateId of candidateIds) forgetBelief(candidateId);
  return {
    scopeId: scope.id,
    claimKey,
    action,
    retractedBeliefIds: retracted,
  };
}

// ---------------------------------------------------------------------------
// Entity timeline
// ---------------------------------------------------------------------------

interface EntityRow {
  id: string;
  scope_id: string;
  name: string;
  normalized_name: string;
  kind: string | null;
  created_at: number;
  created_by: string;
  aliases_json?: string | null;
}

interface RelationRow {
  id: string;
  scope_id: string;
  from_entity_id: string;
  to_entity_id: string;
  predicate: string;
  belief_id: string | null;
  weight: number | null;
  created_at: number;
}

const KIND_RANK: Record<EntityTimelineEvent["kind"], number> = {
  evidence: 0,
  belief: 1,
  relation: 2,
};

function compareEvents(a: EntityTimelineEvent, b: EntityTimelineEvent): number {
  if (a.timestamp !== b.timestamp) return a.timestamp - b.timestamp;
  const rank = KIND_RANK[a.kind] - KIND_RANK[b.kind];
  if (rank !== 0) return rank;
  return compareStrings(a.id, b.id);
}

/** Resolve an entity by exact id, exact normalized name, or a registered alias. */
function resolveEntity(engine: CortexEngine, scopeId: string, entityIdOrName: string): EntityRow {
  const raw = String(entityIdOrName ?? "").trim();
  if (raw.length === 0) {
    throw new CortexError("not_found", "entity id or name is required", { scopeId });
  }
  const byId = engine.writeGateway.get<EntityRow>(
    "SELECT * FROM entities WHERE id = ? AND scope_id = ?",
    [raw, scopeId],
  );
  if (byId) return byId;

  const normalized = normalizeValueText(raw);
  if (normalized.length > 0) {
    const byName = engine.writeGateway.get<EntityRow>(
      `SELECT * FROM entities
        WHERE scope_id = ? AND normalized_name = ?
        ORDER BY created_at ASC, id ASC
        LIMIT 1`,
      [scopeId, normalized],
    );
    if (byName) return byName;

    const alias = engine.writeGateway.get<{ entity_id: string }>(
      `SELECT entity_id FROM entity_aliases
        WHERE scope_id = ? AND normalized_alias = ?
        ORDER BY entity_id ASC
        LIMIT 1`,
      [scopeId, normalized],
    );
    if (alias) {
      const byAlias = engine.writeGateway.get<EntityRow>(
        "SELECT * FROM entities WHERE id = ? AND scope_id = ?",
        [alias.entity_id, scopeId],
      );
      if (byAlias) return byAlias;
    }
  }

  throw new CortexError("not_found", `entity '${raw}' does not exist in scope ${scopeId}`, {
    scopeId,
    entity: raw,
  });
}

/** Every surface form known for the entity, excluding its canonical name. */
function entityAliases(engine: CortexEngine, scopeId: string, entity: EntityRow): string[] {
  const collected = new Set<string>();
  const rows = engine.writeGateway.all<{ alias_display: string }>(
    `SELECT alias_display FROM entity_aliases
      WHERE scope_id = ? AND entity_id = ?
      ORDER BY normalized_alias ASC`,
    [scopeId, entity.id],
  );
  for (const row of rows) collected.add(row.alias_display);
  if (typeof entity.aliases_json === "string" && entity.aliases_json.length > 0) {
    try {
      const parsed = JSON.parse(entity.aliases_json) as unknown;
      if (Array.isArray(parsed)) {
        for (const entry of parsed) {
          if (typeof entry === "string") collected.add(entry);
        }
      }
    } catch {
      // Malformed enrichment column: registered alias rows remain authoritative.
    }
  }
  return [...collected]
    .map((alias) => alias.trim())
    .filter(
      (alias) => alias.length > 0 && normalizeValueText(alias) !== entity.normalized_name,
    )
    .sort(compareStrings);
}

function clampLimit(limit: number | undefined): number {
  if (limit === undefined || !Number.isFinite(limit)) return DEFAULT_TIMELINE_LIMIT;
  return Math.max(0, Math.min(Math.floor(limit), MAX_TIMELINE_LIMIT));
}

/**
 * Chronological, bi-temporal timeline of one entity.
 *
 * Events come from three governed sources and never from text guessing:
 *
 *  - `entity_links(subject_type = 'evidence')` — every evidence record that
 *    mentions the entity;
 *  - `entity_links(subject_type = 'belief')`, the entity's own claim family
 *    (`claim_key` starting with `<entity>#`, i.e. the same normalized prefix)
 *    and every belief derived from a linked evidence record — active only,
 *    unless `includeRetracted` asks for the superseded/retracted history;
 *  - `relations` — outgoing and incoming typed edges, with the other endpoint
 *    resolved to a name.
 *
 * Sorting is `timestamp ASC` with a deterministic `(kind, id)` tie-breaker.
 * `limit` (default 500, hard cap 5000) never lets a bulk upload crowd out the
 * real history: when the found set exceeds `limit`, events carrying a stated
 * event time (outside the importer-skew window) are selected first
 * (chronologically), and only the remaining slots are filled with ingest-time
 * rows. `datedOnly` keeps the datable events alone, and
 * `totalEvents`/`truncated` report exactly what the page left out.
 */
export function getEntityTimeline(
  engine: CortexEngine,
  scopeId: string,
  entityIdOrName: string,
  options: { includeRetracted?: boolean; limit?: number; datedOnly?: boolean } = {},
): EntityTimelineResult {
  const scope = engine.getScope(scopeId);
  if (!scope) {
    throw new CortexError("scope.not_found", `scope ${scopeId} does not exist`, { scopeId });
  }
  const entity = resolveEntity(engine, scope.id, entityIdOrName);
  const includeRetracted = options.includeRetracted === true;
  const datedOnly = options.datedOnly === true;
  const limit = clampLimit(options.limit);

  // ---- evidence mentions ---------------------------------------------------
  const evidenceLinkRows = engine.writeGateway.all<{ subject_id: string }>(
    `SELECT subject_id FROM entity_links
      WHERE scope_id = ? AND entity_id = ? AND subject_type = 'evidence'
      ORDER BY subject_id ASC`,
    [scope.id, entity.id],
  );
  const linkedEvidenceIds = uniqueSorted(evidenceLinkRows.map((row) => row.subject_id));

  // ---- belief candidates ---------------------------------------------------
  const beliefIdSet = new Set<string>();
  const derivedOnlyIds = new Set<string>();
  const beliefLinkRows = engine.writeGateway.all<{ subject_id: string }>(
    `SELECT subject_id FROM entity_links
      WHERE scope_id = ? AND entity_id = ? AND subject_type = 'belief'
      ORDER BY subject_id ASC`,
    [scope.id, entity.id],
  );
  for (const row of beliefLinkRows) beliefIdSet.add(row.subject_id);

  const claimConditions = ["claim_key LIKE ? ESCAPE '\\'"];
  const claimParams: unknown[] = [`${escapeLike(entity.name)}#%`];
  if (entity.normalized_name.length > 0) {
    claimConditions.push("normalized_claim LIKE ? ESCAPE '\\'");
    claimParams.push(`${escapeLike(entity.normalized_name)} %`);
  }
  const claimRows = engine.writeGateway.all<{ id: string }>(
    `SELECT id FROM beliefs
      WHERE scope_id = ? AND (${claimConditions.join(" OR ")})
      ORDER BY seq ASC`,
    [scope.id, ...claimParams],
  );
  for (const row of claimRows) beliefIdSet.add(row.id);

  for (const part of chunked(linkedEvidenceIds)) {
    if (part.length === 0) continue;
    const rows = engine.writeGateway.all<{ child_id: string }>(
      `SELECT DISTINCT child_id FROM derivations
        WHERE scope_id = ? AND parent_type = 'evidence'
          AND parent_id IN (${placeholders(part.length)})
        ORDER BY child_id ASC`,
      [scope.id, ...part],
    );
    for (const row of rows) {
      // Derivation-only beliefs are candidates, not members: a chunk that
      // mentions three entities produces beliefs about all three, so a belief
      // that is neither linked to this entity nor its claim family may still
      // belong to a *different* entity in the same chunk.
      if (!beliefIdSet.has(row.child_id)) derivedOnlyIds.add(row.child_id);
    }
  }

  const aliases = entityAliases(engine, scope.id, entity);
  // The entity's own surfaces, plus every alias long enough to be a real name:
  // a belief about "IBM" is about "International Business Machines" even though
  // it never spells the canonical name out.
  const entityForms = [
    entity.name,
    entity.normalized_name,
    ...aliases.filter((alias) => alias.trim().length >= 3),
  ].filter((form) => form.trim().length > 0);
  const beliefRecords: BeliefRecord[] = [];
  for (const beliefId of uniqueSorted([...beliefIdSet, ...derivedOnlyIds])) {
    const belief = engine.getBelief(beliefId);
    if (!belief || belief.scopeId !== scope.id) continue;
    // A belief found ONLY through a co-chunk derivation must actually name the
    // entity; otherwise it is cascade pollution about an unrelated subject.
    if (!beliefIdSet.has(beliefId) && !beliefMentionsEntity(belief, entityForms)) continue;
    if (!includeRetracted && (belief.standing === "retracted" || belief.standing === "superseded")) {
      continue;
    }
    beliefRecords.push(belief);
  }
  const beliefParents = derivationParents(
    engine,
    beliefRecords.map((belief) => belief.id),
  );

  // ---- relations -----------------------------------------------------------
  const relationRows = engine.writeGateway.all<RelationRow>(
    `SELECT * FROM relations
      WHERE scope_id = ? AND (from_entity_id = ? OR to_entity_id = ?)
      ORDER BY created_at ASC, id ASC`,
    [scope.id, entity.id, entity.id],
  );
  const otherEndpointIds = uniqueSorted(
    relationRows.map((row) => (row.from_entity_id === entity.id ? row.to_entity_id : row.from_entity_id)),
  );
  const endpointNames = new Map<string, string>();
  for (const part of chunked(otherEndpointIds)) {
    if (part.length === 0) continue;
    const rows = engine.writeGateway.all<{ id: string; name: string }>(
      `SELECT id, name FROM entities
        WHERE scope_id = ? AND id IN (${placeholders(part.length)})
        ORDER BY id ASC`,
      [scope.id, ...part],
    );
    for (const row of rows) endpointNames.set(row.id, row.name);
  }

  // ---- assemble ------------------------------------------------------------
  const events: EntityTimelineEvent[] = [];

  for (const evidenceId of linkedEvidenceIds) {
    const evidence = engine.getEvidence(evidenceId);
    if (!evidence || evidence.scopeId !== scope.id) continue;
    if (!includeRetracted && !isEvidenceStatusAlive(evidence.status)) continue;
    const content = typeof evidence.content === "string" ? evidence.content : "";
    events.push({
      kind: "evidence",
      id: evidence.id,
      timestamp: evidence.validAt ?? evidence.recordedAt,
      ...(evidence.validAt !== undefined ? { validAt: evidence.validAt } : {}),
      recordedAt: evidence.recordedAt,
      ...(evidence.expiredAt !== undefined ? { expiredAt: evidence.expiredAt } : {}),
      title: evidence.sourceUri && evidence.sourceUri.trim().length > 0
        ? evidence.sourceUri
        : `evidence ${evidence.id}`,
      summary: content.length > 0 ? summarize(content) : "(crypto-shredded payload)",
      ...(evidence.sourceUri ? { sourceUri: evidence.sourceUri } : {}),
      hasExplicitValidAt: hasExplicitEventTime(evidence.validAt, evidence.recordedAt),
    });
  }

  for (const belief of beliefRecords) {
    const parents = beliefParents.get(belief.id) ?? { evidence: [], beliefs: [] };
    const quotes = verifiedQuotes(engine, belief, parents.evidence);
    events.push({
      kind: "belief",
      id: belief.id,
      timestamp: belief.validAt ?? belief.recordedAt,
      ...(belief.validAt !== undefined ? { validAt: belief.validAt } : {}),
      ...(belief.invalidAt !== undefined ? { invalidAt: belief.invalidAt } : {}),
      recordedAt: belief.recordedAt,
      ...(belief.expiredAt !== undefined ? { expiredAt: belief.expiredAt } : {}),
      title: belief.claimKey,
      summary: summarize(belief.content),
      standing: belief.standing,
      ...(quotes.length > 0 ? { quotes } : {}),
      hasExplicitValidAt: hasExplicitEventTime(belief.validAt, belief.recordedAt),
    });
  }

  for (const relation of relationRows) {
    const outgoing = relation.from_entity_id === entity.id;
    const otherId = outgoing ? relation.to_entity_id : relation.from_entity_id;
    const otherName = endpointNames.get(otherId) ?? otherId;
    events.push({
      kind: "relation",
      id: relation.id,
      timestamp: relation.created_at,
      recordedAt: relation.created_at,
      title: outgoing
        ? `${entity.name} ${relation.predicate} ${otherName}`
        : `${otherName} ${relation.predicate} ${entity.name}`,
      summary: `relation ${relation.predicate}`,
      predicate: relation.predicate,
      targetEntityName: otherName,
      // A relation carries only the ingest clock; it is never a dated fact.
      hasExplicitValidAt: false,
    });
  }

  events.sort(compareEvents);

  const selected = selectTimelineEvents(events, limit, datedOnly);

  return {
    scopeId: scope.id,
    entity: {
      id: entity.id,
      name: entity.name,
      normalizedName: entity.normalized_name,
      ...(entity.kind ? { kind: entity.kind } : {}),
      aliases,
    },
    events: selected,
    totalEvents: events.length,
    truncated: selected.length < events.length,
  };
}

/**
 * The page one timeline read returns.
 *
 * `datedOnly` keeps only explicitly dated events. Otherwise, a found set larger
 * than `limit` is filled dated-first (chronologically) and completed with
 * ingest-time rows, then re-sorted chronologically — so fifty real dated events
 * are never crowded out by hundreds of bulk-upload rows.
 */
function selectTimelineEvents(
  events: readonly EntityTimelineEvent[],
  limit: number,
  datedOnly: boolean,
): EntityTimelineEvent[] {
  const dated = events.filter((event) => event.hasExplicitValidAt === true);
  if (datedOnly) return dated.slice(0, limit);
  if (events.length <= limit) return [...events];
  const undated = events.filter((event) => event.hasExplicitValidAt !== true);
  const selected = [...dated.slice(0, limit)];
  const remaining = limit - selected.length;
  if (remaining > 0) selected.push(...undated.slice(0, remaining));
  selected.sort(compareEvents);
  return selected;
}
