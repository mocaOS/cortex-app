/**
 * Spec 28 §101 lane 6 — bounded scheduled question validity sweep.
 *
 * A maintained question's membership can change when a belief or one of its
 * supporting evidence rows crosses a validity/recording/expiry clock boundary,
 * even though no new ingestion happened. The gateway schema keeps an additive
 * per-scope due index (`learning_question_dues`) for selected claim keys and a
 * per-question watermark (`learning_question_deadline_state`). Writes maintain
 * the index through triggers; `defineQuestion`/`refreshQuestion` establish the
 * baseline and backfill already-stored rows on historic stores.
 *
 * `enqueueDueQuestions` reads only the due index (bounded `limit`, default 32),
 * coalesces one `learning.refresh_question` intent per due slug at a revision
 * newer than any existing intent, advances the question watermark and returns
 * the number of due questions enqueued. When no boundary is due for an
 * initialized question the sweep performs one indexed read and zero writes;
 * repeated calls at the same clock and unrelated clock advances produce no
 * duplicate. The learning supervisor is the only production caller.
 */
import { canonicalize, sha256Hex } from "./crypto.ts";
import type { CortexEngine } from "./engine.ts";
import { inspectQuestion } from "./question-preview.ts";
import { CortexError, type PrincipalKeypair } from "./types.ts";

export const QUESTION_DEADLINE_SWEEP_DEFAULT_LIMIT = 32;
export const QUESTION_DEADLINE_SWEEP_MAX_LIMIT = 100;

const REFRESH_KIND = "learning.refresh_question";
const INTENT_ID_PREFIX = "wo_intent_";
const INTENT_KEY_HEX_LENGTH = 24;
const DEFAULT_PRIVATE_SCOPE_ID = "scope:private";
const BELIEF_CLOCKS = ["valid_at", "invalid_at", "expired_at", "recorded_at"] as const;
const EVIDENCE_CLOCKS = ["valid_at", "recorded_at", "expired_at"] as const;

type DueSlugRow = { slug: string };
type IntentRevisionRow = { id: string; operation_json: string | null };

const DUE_SLUGS_SQL = `SELECT DISTINCT s.slug AS slug
  FROM learning_question_dues d
  JOIN learning_selectors s
    ON s.scope_id = d.scope_id AND s.claim_key = d.claim_key
  JOIN learning_questions q
    ON q.scope_id = s.scope_id AND q.slug = s.slug
  JOIN learning_question_deadline_state st
    ON st.scope_id = s.scope_id AND st.slug = s.slug
  WHERE d.scope_id = ?
    AND d.due_at <= ?
    AND d.due_at > st.checked_at
  ORDER BY s.slug ASC
  LIMIT ?`;

const MISSING_STATE_SQL = `SELECT q.slug AS slug
  FROM learning_questions q
  LEFT JOIN learning_question_deadline_state st
    ON st.scope_id = q.scope_id AND st.slug = q.slug
  WHERE q.scope_id = ? AND st.slug IS NULL
  ORDER BY q.slug ASC
  LIMIT ?`;

const UPSERT_STATE_SQL = `INSERT INTO learning_question_deadline_state (scope_id, slug, checked_at)
  VALUES (?, ?, ?)
  ON CONFLICT(scope_id, slug) DO UPDATE SET checked_at = excluded.checked_at`;

const CLEANUP_DUES_SQL = `DELETE FROM learning_question_dues
  WHERE scope_id = ?
    AND due_at <= ?
    AND NOT EXISTS (
      SELECT 1
      FROM learning_selectors s
      JOIN learning_questions q
        ON q.scope_id = s.scope_id AND q.slug = s.slug
      LEFT JOIN learning_question_deadline_state st
        ON st.scope_id = s.scope_id AND st.slug = s.slug
      WHERE s.scope_id = learning_question_dues.scope_id
        AND s.claim_key = learning_question_dues.claim_key
        AND (st.checked_at IS NULL OR learning_question_dues.due_at > st.checked_at)
    )`;

function requireSignerAndScope(
  engine: CortexEngine,
  scopeId: string,
  signer: PrincipalKeypair,
): boolean {
  if (
    !signer ||
    typeof signer.principalId !== "string" ||
    signer.principalId.length === 0 ||
    typeof signer.publicKeyPem !== "string"
  ) {
    throw new CortexError("question.signer_required", "a registered signer is required");
  }
  const stored = engine.getPrincipal(signer.principalId);
  if (!stored) {
    throw new CortexError(
      "principal.not_registered",
      `principal ${signer.principalId} must be registered`,
    );
  }
  if (stored.publicKeyPem !== signer.publicKeyPem) {
    throw new CortexError("principal.key_mismatch", "signer public key does not match registry");
  }
  const scope = engine.getScope(scopeId);
  if (!scope) {
    throw new CortexError("scope.not_found", `scope ${scopeId} does not exist`, { scopeId });
  }
  const owner = stored.ownerPrincipalId ?? stored.principalId;
  const isOwner = scope.createdBy === stored.principalId || scope.createdBy === owner;
  const isLocalHuman =
    scopeId === DEFAULT_PRIVATE_SCOPE_ID &&
    (stored.kind === "human" || stored.kind === "curator");
  return isOwner || isLocalHuman;
}

function upsertQuestionDeadlineState(
  engine: CortexEngine,
  scopeId: string,
  slug: string,
  checkedAt: number,
): void {
  engine.writeGateway.run(UPSERT_STATE_SQL, [scopeId, slug, checkedAt]);
}

/**
 * Insert due-index rows for boundaries already stored for this question's
 * selected claim keys (including supporting evidence reachable through
 * derivations). Only boundaries strictly after `after` are added; past ones
 * are either already reflected by the question baseline or covered by the
 * one-time historic inspection.
 */
function backfillQuestionDueRows(
  engine: CortexEngine,
  scopeId: string,
  slug: string,
  after: number,
): void {
  const gateway = engine.writeGateway;
  for (const column of BELIEF_CLOCKS) {
    gateway.run(
      `INSERT OR IGNORE INTO learning_question_dues
         (scope_id, claim_key, due_at, source_table, source_id, clock_column)
       SELECT b.scope_id, b.claim_key, b.${column}, 'belief', b.id, '${column}'
       FROM learning_selectors s
       JOIN beliefs b
         ON b.scope_id = s.scope_id AND b.claim_key = s.claim_key
       WHERE s.scope_id = ? AND s.slug = ?
         AND b.${column} IS NOT NULL AND b.${column} > ?`,
      [scopeId, slug, after],
    );
  }
  for (const column of EVIDENCE_CLOCKS) {
    gateway.run(
      `INSERT OR IGNORE INTO learning_question_dues
         (scope_id, claim_key, due_at, source_table, source_id, clock_column)
       SELECT DISTINCT e.scope_id, s.claim_key, e.${column}, 'evidence', e.id, '${column}'
       FROM learning_selectors s
       JOIN beliefs b
         ON b.scope_id = s.scope_id AND b.claim_key = s.claim_key
       JOIN derivations d
         ON d.scope_id = b.scope_id AND d.child_id = b.id AND d.parent_type = 'evidence'
       JOIN evidence e
         ON e.scope_id = b.scope_id AND e.id = d.parent_id
       WHERE s.scope_id = ? AND s.slug = ?
         AND e.${column} IS NOT NULL AND e.${column} > ?`,
      [scopeId, slug, after],
    );
  }
}

/**
 * Record that a question was defined or refreshed at `now`: every clock
 * boundary already crossed is reflected, and future boundaries from stored
 * beliefs/evidence become visible to the due index (historic stores and
 * definitions created before this module existed).
 */
export function noteQuestionDeadlineBaseline(
  engine: CortexEngine,
  scopeId: string,
  slug: string,
  baselineAt: number,
): void {
  const at = Number.isFinite(baselineAt) ? baselineAt : engine.now();
  // Writes maintain the due index through triggers, so an already-initialized
  // baseline at or beyond this clock needs no backfill or watermark rewrite;
  // idle refreshes therefore stay zero-write.
  const existing = engine.writeGateway.get<{ checked_at: number }>(
    "SELECT checked_at FROM learning_question_deadline_state WHERE scope_id = ? AND slug = ?",
    [scopeId, slug],
  );
  if (existing && Number(existing.checked_at) >= at) return;
  backfillQuestionDueRows(engine, scopeId, slug, at);
  upsertQuestionDeadlineState(engine, scopeId, slug, at);
}

function nextQuestionIntentRevision(
  engine: CortexEngine,
  scopeId: string,
  slug: string,
): number {
  const gateway = engine.writeGateway;
  const audit = gateway.get<{ seq: number | null }>(
    "SELECT MAX(seq) AS seq FROM audit_log WHERE scope_id = ?",
    [scopeId],
  );
  let highest = Number(audit?.seq ?? 0);
  const prefixKey = canonicalize({ v: 1, scopeId, kind: REFRESH_KIND, target: slug });
  const prefix = `${INTENT_ID_PREFIX}${sha256Hex(prefixKey).slice(0, INTENT_KEY_HEX_LENGTH)}_`;
  const rows = gateway.all<IntentRevisionRow>(
    `SELECT id, operation_json FROM work_orders
      WHERE id >= ? AND id < ? AND scope_id = ? AND kind = ?`,
    [prefix, `${prefix}\uffff`, scopeId, REFRESH_KIND],
  );
  for (const row of rows) {
    let revision = -1;
    if (typeof row.operation_json === "string") {
      try {
        const parsed = JSON.parse(row.operation_json) as { revision?: unknown } | null;
        if (typeof parsed?.revision === "number" && Number.isFinite(parsed.revision)) {
          revision = parsed.revision;
        }
      } catch {
        // fall through to the deterministic id suffix
      }
    }
    if (!Number.isFinite(revision) || revision < 0) {
      const match = /r(\d+)$/.exec(row.id);
      if (match && match[1]) {
        const parsed = Number.parseInt(match[1], 10);
        if (Number.isFinite(parsed)) revision = parsed;
      }
    }
    if (revision > highest) highest = revision;
  }
  const floor = Number.isFinite(highest) && highest > 0 ? Math.floor(highest) : 0;
  return floor + 1;
}

/**
 * Return at most `limit` scope ids with either a due question clock boundary
 * (relative to the stored per-question watermark) or a question whose
 * watermark has not been initialized yet. `after` is an exclusive keyset
 * cursor; idle scopes without maintained questions are absent.
 */
export function listDueQuestionScopeIds(
  engine: CortexEngine,
  options: { after?: string; limit: number },
): { scopeIds: string[]; nextCursor: string | undefined } {
  if (!Number.isInteger(options.limit) || options.limit < 1) {
    throw new CortexError("work_order.invalid", "limit must be a positive integer");
  }
  if (
    options.after !== undefined &&
    (typeof options.after !== "string" || options.after.length === 0)
  ) {
    throw new CortexError("work_order.invalid", "after must be a non-empty scope id");
  }
  const pageSize = Math.min(options.limit, QUESTION_DEADLINE_SWEEP_MAX_LIMIT);
  const now = engine.now();
  const after = options.after ?? null;
  const rows = engine.writeGateway.all<{ id: string }>(
    `SELECT id FROM (
       SELECT q.scope_id AS id
       FROM learning_questions q
       JOIN scopes sc ON sc.id = q.scope_id
       LEFT JOIN learning_question_deadline_state st
         ON st.scope_id = q.scope_id AND st.slug = q.slug
       WHERE st.slug IS NULL
       UNION
       SELECT s.scope_id AS id
       FROM learning_question_dues d
       JOIN learning_selectors s
         ON s.scope_id = d.scope_id AND s.claim_key = d.claim_key
       JOIN learning_questions q
         ON q.scope_id = s.scope_id AND q.slug = s.slug
       JOIN learning_question_deadline_state st
         ON st.scope_id = s.scope_id AND st.slug = s.slug
       JOIN scopes sc ON sc.id = s.scope_id
       WHERE d.due_at <= ? AND d.due_at > st.checked_at
     )
     WHERE (? IS NULL OR id > ?)
     ORDER BY id ASC
     LIMIT ?`,
    [now, after, after, pageSize],
  );
  const scopeIds = rows.map((row) => row.id);
  return {
    scopeIds,
    nextCursor: scopeIds.length > 0 ? scopeIds[scopeIds.length - 1] : undefined,
  };
}

/**
 * Bounded scheduled question validity sweep for one scope.
 *
 * Enqueues coalesced `learning.refresh_question` work intents (returning the
 * count) for maintained questions whose membership may have changed because
 * the engine clock crossed a stored belief/evidence validity, recording or
 * expiry boundary. Reads seek the additive due index; an initialized idle
 * scope does one indexed read and zero writes. Historic questions without a
 * watermark are inspected once and establish their baseline. The stored scope
 * owner (and the existing private-scope local-human allowance) authorizes the
 * signer; an unauthorized signer returns 0 without writes and no grant is
 * inferred.
 */
export function enqueueDueQuestions(
  engine: CortexEngine,
  scopeId: string,
  signer: PrincipalKeypair,
  limit: number = QUESTION_DEADLINE_SWEEP_DEFAULT_LIMIT,
): number {
  if (typeof scopeId !== "string" || scopeId.length === 0) {
    throw new CortexError("work_order.invalid", "scopeId is required");
  }
  if (!Number.isInteger(limit) || limit < 1) {
    throw new CortexError("work_order.invalid", "limit must be a positive integer");
  }
  if (!requireSignerAndScope(engine, scopeId, signer)) return 0;
  const bounded = Math.min(limit, QUESTION_DEADLINE_SWEEP_MAX_LIMIT);
  const now = engine.now();
  if (!Number.isFinite(now)) return 0;
  const gateway = engine.writeGateway;
  let enqueued = 0;
  gateway.transaction(() => {
    const dueRows = gateway.all<DueSlugRow>(DUE_SLUGS_SQL, [scopeId, now, bounded]);
    const missingRows = gateway.all<DueSlugRow>(MISSING_STATE_SQL, [scopeId, bounded]);
    const work: Array<{ slug: string; missingState: boolean }> = [];
    const seen = new Set<string>();
    for (const row of dueRows) {
      if (typeof row.slug !== "string" || row.slug.length === 0 || seen.has(row.slug)) continue;
      if (work.length >= bounded) break;
      seen.add(row.slug);
      work.push({ slug: row.slug, missingState: false });
    }
    for (const row of missingRows) {
      if (typeof row.slug !== "string" || row.slug.length === 0 || seen.has(row.slug)) continue;
      if (work.length >= bounded) break;
      seen.add(row.slug);
      work.push({ slug: row.slug, missingState: true });
    }
    let processed = 0;
    for (const item of work) {
      let shouldEnqueue = true;
      if (item.missingState) {
        backfillQuestionDueRows(engine, scopeId, item.slug, now);
        const inspection = inspectQuestion(engine, scopeId, item.slug);
        shouldEnqueue = inspection.changed.length > 0;
      }
      if (shouldEnqueue) {
        const revision = nextQuestionIntentRevision(engine, scopeId, item.slug);
        engine.enqueueWorkIntent(scopeId, REFRESH_KIND, item.slug, revision, signer);
        enqueued += 1;
      }
      upsertQuestionDeadlineState(engine, scopeId, item.slug, now);
      processed += 1;
    }
    if (processed > 0) {
      gateway.run(CLEANUP_DUES_SQL, [scopeId, now]);
    }
  });
  return enqueued;
}
