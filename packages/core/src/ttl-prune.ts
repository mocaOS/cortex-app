/**
 * Wave 32 (32F-5) — accountable TTL & pinning for evidence and beliefs.
 *
 * Notion Lore, Letta and Cloudflare all ship the same memory-hygiene primitive:
 * a record may carry a lifetime (an absolute `staleAfter`, a relative `ttlMs`,
 * an `invalidAt` that means "stop believing me after this instant") and a
 * *pin* that exempts it from every automatic sweep. This module is the Cortex
 * version of that primitive, and it stays inside the two invariants that make
 * Cortex different from those systems:
 *
 * - **OB-02 (single write door).** Nothing here ever issues a raw `DELETE`.
 *   Every mutation goes through `CortexEngine.supersedeEvidence()` (an audited,
 *   signed, hash-chained expiration that leaves a re-ingestible value) or
 *   `CortexEngine.forget()` (an OB-09 tombstone: the value is permanently
 *   rejected on re-ingest). The engine's dependent-belief cascade therefore
 *   still runs: a belief derived from an expired passage is withdrawn or
 *   re-based exactly like any other correction.
 * - **OB-09 (immutable rejection ledger).** `forget()` is a *ban*, so the
 *   default expiry path deliberately does **not** use it for evidence: an
 *   expired snapshot of a document must be able to return tomorrow under the
 *   same phrase. `hardForget: true` opts into the ban (e.g. a retention
 *   deadline that legally forbids the value), and belief expiry uses
 *   `forget(reason: "ttl_expired")` because a belief is a claim *about* the
 *   value, not the passage itself.
 *
 * Pinning is absolute: `metadata.pin === true` or `metadata.pinned === true`
 * exempts a record unconditionally, even if every expiry rule fires. That is
 * the one deliberate escape hatch, matching the pinned-memory UX of the
 * systems above — a human said "keep this".
 *
 * `dryRun` computes the identical decision set and reports the exact ids that
 * *would* be pruned while mutating nothing, so an operator can inspect a sweep
 * (or an agent can decide) before a single audit entry is written.
 */

import type { CortexEngine } from "./engine.ts";
import {
  CortexError,
  type BeliefRecord,
  type EvidenceRecord,
  type PrincipalKeypair,
} from "./types.ts";

/** Reason recorded on every audit entry this module writes. */
const PRUNE_REASON = "ttl_expired";

export interface PruneExpiredOptions {
  scopeId: string;
  /** Reference epoch ms (default `Date.now()`). */
  now?: number;
  /** Compute the report without mutating anything (default false). */
  dryRun?: boolean;
  /**
   * Optional lifetime in ms for ephemeral `kind === "task"` beliefs that carry
   * no explicit `staleAfter` / `ttlMs` (e.g. 7 days). Absent: a task is
   * immortal unless it states its own lifetime.
   */
  taskTtlMs?: number;
  /**
   * `true` retracts expired *evidence* with `engine.forget()` — a permanent
   * OB-09 tombstone, so the phrase is rejected on re-ingest. Default `false`
   * uses `engine.supersedeEvidence()` (audited expiry, no ban).
   */
  hardForget?: boolean;
  /** Cap on records pruned (or reported) by this call, evidence first. */
  limit?: number;
}

export interface PruneExpiredReport {
  scopeId: string;
  /** Reference instant the sweep used. */
  now: number;
  dryRun: boolean;
  /** Active evidence rows visited. */
  scannedEvidence: number;
  /** Active (non-retracted, non-superseded) beliefs visited. */
  scannedBeliefs: number;
  /** Evidence ids the rules expired, in scan order (capped by `limit`). */
  expiredEvidenceIds: string[];
  /** Belief ids the rules expired, in scan order (capped by `limit`). */
  expiredBeliefIds: string[];
  /** Records skipped because `metadata.pin` / `metadata.pinned` was true. */
  pinnedSkipped: number;
  /** Evidence rows actually retracted by this call (0 for a dry run). */
  prunedEvidenceCount: number;
  /** Beliefs actually forgotten by this call (0 for a dry run). */
  prunedBeliefCount: number;
}

/** `metadata.pin === true` or `metadata.pinned === true` exempts a record. */
export function isRecordPinned(metadata?: Record<string, unknown>): boolean {
  if (!metadata) return false;
  return metadata.pin === true || metadata.pinned === true;
}

/** Epoch ms an ISO-8601 string denotes, or `undefined` when unparseable. */
function parseIsoTimestamp(value: string): number | undefined {
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}

/**
 * Earliest expiry instant implied by a record's declared lifetime, or
 * `undefined` when it declares none.
 *
 * Three sources are honoured, exactly as the sweep applies them:
 * `explicitExpiredAt` (the persisted `expiredAt` column), `metadata.staleAfter`
 * (epoch ms or ISO-8601 string) and `metadata.ttlMs` (a relative lifetime
 * measured from `recordedAt`). Non-finite and non-positive TTLs are ignored so
 * a malformed `ttlMs: 0` never means "expire immediately".
 */
export function resolveExpiryTimestamp(
  recordedAt: number,
  metadata?: Record<string, unknown>,
  explicitExpiredAt?: number,
): number | undefined {
  const candidates: number[] = [];
  if (typeof explicitExpiredAt === "number" && Number.isFinite(explicitExpiredAt)) {
    candidates.push(explicitExpiredAt);
  }
  const staleAfter = metadata?.staleAfter;
  if (typeof staleAfter === "number" && Number.isFinite(staleAfter)) {
    candidates.push(staleAfter);
  } else if (typeof staleAfter === "string") {
    const parsed = parseIsoTimestamp(staleAfter);
    if (parsed !== undefined) candidates.push(parsed);
  }
  const ttlMs = metadata?.ttlMs;
  if (typeof ttlMs === "number" && Number.isFinite(ttlMs) && ttlMs > 0) {
    candidates.push(recordedAt + ttlMs);
  }
  if (candidates.length === 0) return undefined;
  return Math.min(...candidates);
}

/**
 * Belief lifetime, including the two belief-only rules:
 *
 * - `invalidAt` expires the claim when the belief opted in with
 *   `metadata.autoExpireOnInvalidAt === true` (an explicit `invalidAt` alone is
 *   a historical statement, not a sweep instruction);
 * - `kind === "task"` honours the caller's `taskTtlMs` because an ephemeral
 *   task rarely states its own lifetime.
 */
function beliefExpiryTimestamp(
  belief: BeliefRecord,
  taskTtlMs?: number,
): number | undefined {
  const candidates: number[] = [];
  const declared = resolveExpiryTimestamp(belief.recordedAt, belief.metadata, belief.expiredAt);
  if (declared !== undefined) candidates.push(declared);
  if (
    typeof belief.invalidAt === "number" &&
    Number.isFinite(belief.invalidAt) &&
    belief.metadata?.autoExpireOnInvalidAt === true
  ) {
    candidates.push(belief.invalidAt);
  }
  if (
    belief.kind === "task" &&
    typeof taskTtlMs === "number" &&
    Number.isFinite(taskTtlMs) &&
    taskTtlMs > 0
  ) {
    candidates.push(belief.recordedAt + taskTtlMs);
  }
  if (candidates.length === 0) return undefined;
  return Math.min(...candidates);
}

/** True when an evidence row is past its declared lifetime at `now`. */
function isEvidenceExpired(record: EvidenceRecord, now: number): boolean {
  const expiry = resolveExpiryTimestamp(record.recordedAt, record.metadata, record.expiredAt);
  return expiry !== undefined && expiry <= now;
}

/** True when a belief is past its declared lifetime at `now`. */
function isBeliefExpired(belief: BeliefRecord, now: number, taskTtlMs?: number): boolean {
  const expiry = beliefExpiryTimestamp(belief, taskTtlMs);
  return expiry !== undefined && expiry <= now;
}

/** A belief `forget()` can act on: already-withdrawn claims are not re-pruned. */
function isBeliefActive(belief: BeliefRecord): boolean {
  return belief.standing !== "retracted" && belief.standing !== "superseded";
}

/**
 * Evidence ids a pinned belief still depends on, directly **and transitively**.
 *
 * The engine's TMS cascade (`forget` / `supersedeEvidence`) withdraws every
 * descendant belief that lost all of its active parents — and the cascade does
 * not consult `metadata.pin`. Expiring evidence that backs a pinned belief
 * would therefore retract that pinned belief as a side effect. Protection is
 * transitive because the cascade is: a pinned belief whose only parent is an
 * intermediate belief that derives from the expiring evidence would be
 * withdrawn one hop later.
 *
 * Read-only (`derivations` edges), so OB-02 is untouched: this function only
 * decides what the sweep must *not* mutate.
 */
function collectProtectedEvidenceIds(
  engine: CortexEngine,
  pinnedBeliefIds: string[],
): Set<string> {
  const protectedEvidenceIds = new Set<string>();
  if (pinnedBeliefIds.length === 0) return protectedEvidenceIds;
  const parentRows = engine.db.prepare(
    `SELECT parent_type AS parentType, parent_id AS parentId
       FROM derivations
      WHERE child_id = ?`,
  );
  const seen = new Set<string>();
  const queue = [...pinnedBeliefIds];
  while (queue.length > 0) {
    const beliefId = queue.shift() as string;
    if (seen.has(beliefId)) continue;
    seen.add(beliefId);
    for (const row of parentRows.all<{ parentType: string; parentId: string }>(beliefId)) {
      if (row.parentType === "evidence") protectedEvidenceIds.add(row.parentId);
      else queue.push(row.parentId);
    }
  }
  return protectedEvidenceIds;
}

/**
 * Race conditions the sweep may swallow: the row another writer removed between
 * scan and prune. Every other failure (an unregistered signer, a scope
 * mismatch, a policy rejection) is a real error and must surface.
 */
function isRaceConditionError(error: unknown): boolean {
  if (!(error instanceof CortexError)) return false;
  return /(^|\.)(not_found|already_retracted)$/u.test(error.code);
}

/**
 * Accountable TTL sweep over one scope.
 *
 * Scans every *active* evidence row and belief, then collects the ids whose
 * declared lifetime has elapsed at `now`. With `dryRun: true` it returns that
 * decision set and mutates nothing; otherwise it retracts each row through the
 * engine and reports what succeeded.
 *
 * Pinning is absolute and cascades protect: a pinned record is never expired,
 * and evidence backing an active pinned belief (transitively) stays alive so
 * the engine's TMS cascade can never withdraw a pinned belief through an
 * expiring parent. `pinnedSkipped` counts only records the rules *would* have
 * expired at `now`; an immortal pinned record is not a skip.
 *
 * Mutation paths (OB-02, never a raw `DELETE`):
 *
 * - evidence → `engine.supersedeEvidence({ reason: "ttl_expired" })`: retracted,
 *   audited, **no** tombstone, so the same phrase stays re-ingestible;
 * - evidence with `hardForget: true` → `engine.forget(...)`: an OB-09 value
 *   tombstone, so the phrase is permanently rejected on re-ingest;
 * - beliefs → `engine.forget({ reason: "ttl_expired" })`. That writes an OB-09
 *   tombstone on the belief's **content and claim key**, so re-asserting the
 *   exact same `claimKey` + content after the TTL elapsed is refused with
 *   `tombstone_blocked`; a new value under the same claim key is accepted.
 *   This is deliberate — an expired claim is a withdrawn claim, and a silent
 *   resurrection of it is exactly what the rejection ledger exists to stop.
 *
 * An unknown `scopeId` throws `scope.not_found` (never a silent all-zeros
 * report), and a real mutation failure (e.g. `principal.not_registered`) is
 * re-thrown; only a row that vanished between scan and prune is swallowed.
 */
export function pruneExpiredRecords(
  engine: CortexEngine,
  signer: PrincipalKeypair,
  options: PruneExpiredOptions,
): PruneExpiredReport {
  const scopeId = typeof options.scopeId === "string" ? options.scopeId.trim() : "";
  if (scopeId.length === 0) {
    throw new CortexError("prune.no_scope", "scopeId is required");
  }
  const now = options.now ?? Date.now();
  if (!Number.isFinite(now)) {
    throw new CortexError("prune.invalid_now", "now must be a finite epoch-ms number");
  }
  // Fail loud on a typo'd scope instead of reporting an all-zeros sweep.
  if (!engine.getScope(scopeId)) {
    throw new CortexError("scope.not_found", `scope ${scopeId} does not exist`, { scopeId });
  }
  const dryRun = options.dryRun === true;
  const limit =
    typeof options.limit === "number" && Number.isFinite(options.limit) && options.limit > 0
      ? Math.trunc(options.limit)
      : undefined;

  const evidence = engine.listEvidence(scopeId);
  const beliefs = engine.listBeliefs(scopeId);

  const pinnedBeliefIds = beliefs
    .filter((belief) => isBeliefActive(belief) && isRecordPinned(belief.metadata))
    .map((belief) => belief.id);
  const protectedEvidenceIds = collectProtectedEvidenceIds(engine, pinnedBeliefIds);

  let pinnedSkipped = 0;
  const expiredEvidenceIds: string[] = [];
  for (const record of evidence) {
    if (!isEvidenceExpired(record, now)) continue;
    // A pinned record — or evidence a pinned belief still derives from — is
    // kept, and only a record the rules *would* have expired counts as skipped.
    if (isRecordPinned(record.metadata) || protectedEvidenceIds.has(record.id)) {
      pinnedSkipped += 1;
      continue;
    }
    expiredEvidenceIds.push(record.id);
  }

  const expiredBeliefIds: string[] = [];
  for (const belief of beliefs) {
    if (!isBeliefActive(belief)) continue;
    if (!isBeliefExpired(belief, now, options.taskTtlMs)) continue;
    if (isRecordPinned(belief.metadata)) {
      pinnedSkipped += 1;
      continue;
    }
    expiredBeliefIds.push(belief.id);
  }

  // `limit` caps the whole sweep, evidence first (scan order within each kind).
  if (limit !== undefined && expiredEvidenceIds.length + expiredBeliefIds.length > limit) {
    const evidenceHead = expiredEvidenceIds.slice(0, limit);
    const beliefHead = expiredBeliefIds.slice(0, Math.max(0, limit - evidenceHead.length));
    expiredEvidenceIds.length = 0;
    expiredEvidenceIds.push(...evidenceHead);
    expiredBeliefIds.length = 0;
    expiredBeliefIds.push(...beliefHead);
  }

  const report: PruneExpiredReport = {
    scopeId,
    now,
    dryRun,
    scannedEvidence: evidence.length,
    scannedBeliefs: beliefs.length,
    expiredEvidenceIds,
    expiredBeliefIds,
    pinnedSkipped,
    prunedEvidenceCount: 0,
    prunedBeliefCount: 0,
  };
  if (dryRun) return report;

  const hardForget = options.hardForget === true;
  for (const evidenceId of expiredEvidenceIds) {
    try {
      if (hardForget) {
        engine.forget({ scopeId, evidenceId, reason: PRUNE_REASON }, signer);
      } else {
        engine.supersedeEvidence({ scopeId, evidenceId, reason: PRUNE_REASON }, signer);
      }
      report.prunedEvidenceCount += 1;
    } catch (error) {
      // Only a row that vanished between scan and prune is a race; an
      // unregistered signer or a scope mismatch must surface.
      if (!isRaceConditionError(error)) throw error;
    }
  }

  for (const beliefId of expiredBeliefIds) {
    try {
      engine.forget({ scopeId, beliefId, reason: PRUNE_REASON }, signer);
      report.prunedBeliefCount += 1;
    } catch (error) {
      // Same contract as evidence: swallow races only, count real mutations.
      if (!isRaceConditionError(error)) throw error;
    }
  }

  return report;
}
