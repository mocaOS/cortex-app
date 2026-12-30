/** Content-free learning readiness telemetry for scoped jobs/doctor surfaces. */

import { performance } from "node:perf_hooks";
import { createRequire } from "node:module";

import type { DatabaseHandle, SqlValue } from "@mocaos/cortex-core";

export const P97_LEARNING_READINESS_SCHEMA = "cortex/p97-learning-readiness@1" as const;
export const LEARNING_READINESS_SCHEMA = P97_LEARNING_READINESS_SCHEMA;
export const P97_DEFAULT_STALE_THRESHOLD_MS = 30_000;

export type LearningReadinessState = "ready" | "degraded" | "unknown";

export interface LearningReadinessInput {
  nowMs: number;
  queuedAgesMs: readonly number[];
  lastSuccessfulDrainMs: number | null;
  terminalFailures: number | null;
  dirtySections: number | null;
  nextRetryAtMs: number | null;
  staleThresholdMs?: number;
  workOrdersAvailable?: boolean;
  /** Number of due learning jobs; distinct from dirty question sections. */
  queuedJobs?: number | null;
  /** Claimed jobs whose lease has expired at the observed clock. */
  expiredClaims?: number | null;
  terminalReasons?: readonly string[];
  /** Latest failed learning order updated time carrying a failure code. */
  latestTerminalFailureAtMs?: number | null;
  lastProgressAtMs?: number | null;
  timeToEvidenceMs?: number | null;
  timeToUsableMs?: number | null;
}

export interface LearningReadinessScopeStates {
  ready: number;
  degraded: number;
  unknown: number;
}

export interface LearningReadiness {
  schema: typeof P97_LEARNING_READINESS_SCHEMA;
  ready: boolean;
  state: LearningReadinessState;
  oldestQueuedAgeMs: number | null;
  lastSuccessfulDrainMs: number | null;
  terminalFailures: number | null;
  dirtySections: number | null;
  nextRetryAtMs: number | null;
  reasons: string[];
  queuedJobs: number | null;
  expiredClaims: number;
  terminalReasons: string[];
  lastProgressAtMs: number | null;
  timeToEvidenceMs: number | null;
  timeToUsableMs: number | null;
  scopeStates: LearningReadinessScopeStates;
}

function finiteOr<T>(value: number, fallback: T): number | T {
  return Number.isFinite(value) ? value : fallback;
}

function nonNegativeCount(value: number): number {
  return Number.isFinite(value) ? Math.max(0, Math.floor(value)) : 0;
}

function nullableCount(value: number | null | undefined): number | null {
  if (value === null || value === undefined) return null;
  return nonNegativeCount(value);
}

function nullableFinite(value: number | null | undefined): number | null {
  if (value === null || value === undefined) return null;
  return Number.isFinite(value) ? value : null;
}

function nullableDuration(value: number | null | undefined): number | null {
  if (value === null || value === undefined) return null;
  return Number.isFinite(value) ? Math.max(0, value) : null;
}

function resolveStaleThreshold(value: number | undefined): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? value
    : P97_DEFAULT_STALE_THRESHOLD_MS;
}

function oldestAge(ages: readonly number[]): number | null {
  let oldest: number | null = null;
  for (const age of ages) {
    if (!Number.isFinite(age)) continue;
    const normalized = Math.max(0, age);
    if (oldest === null || normalized > oldest) oldest = normalized;
  }
  return oldest;
}

function boundedReasons(values: readonly string[] | undefined): string[] {
  if (!Array.isArray(values)) return [];
  const out: string[] = [];
  for (const raw of values) {
    if (typeof raw !== "string") continue;
    const value = raw.trim();
    if (value.length === 0 || value.length > 80) continue;
    if (out.includes(value)) continue;
    out.push(value);
    if (out.length >= 16) break;
  }
  return out;
}

/**
 * Compute content-free readiness without writing or emitting identifiers.
 * Unknown telemetry stays null; it is never folded into zero.
 */
export function computeLearningReadiness(input: LearningReadinessInput): LearningReadiness {
  const staleThresholdMs = resolveStaleThreshold(input.staleThresholdMs);
  const queuedAges = Array.isArray(input.queuedAgesMs) ? input.queuedAgesMs : [];
  const oldestQueuedAgeMs = oldestAge(queuedAges);
  const lastSuccessfulDrainMs = finiteOr(input.lastSuccessfulDrainMs ?? Number.NaN, null) as number | null;
  const terminalFailures =
    input.terminalFailures === null || input.terminalFailures === undefined
      ? null
      : nonNegativeCount(input.terminalFailures);
  const dirtySections =
    input.dirtySections === null || input.dirtySections === undefined
      ? null
      : nonNegativeCount(input.dirtySections);
  const nextRetryAtMs = finiteOr(input.nextRetryAtMs ?? Number.NaN, null) as number | null;
  const queuedJobs =
    input.queuedJobs === undefined
      ? queuedAges.filter((age) => Number.isFinite(age)).length
      : nullableCount(input.queuedJobs);
  const expiredClaims =
    input.expiredClaims === null || input.expiredClaims === undefined
      ? 0
      : nonNegativeCount(input.expiredClaims);
  const terminalReasons = boundedReasons(input.terminalReasons);
  const latestTerminalFailureAtMs = nullableFinite(input.latestTerminalFailureAtMs);
  const lastProgressAtMs =
    input.lastProgressAtMs === undefined
      ? lastSuccessfulDrainMs
      : nullableFinite(input.lastProgressAtMs);
  const timeToEvidenceMs = nullableDuration(input.timeToEvidenceMs);
  const timeToUsableMs = nullableDuration(input.timeToUsableMs);
  const workOrdersUnavailable = input.workOrdersAvailable === false || terminalFailures === null;
  const dirtySectionsUnavailable = dirtySections === null;

  const staleBacklog = oldestQueuedAgeMs !== null && oldestQueuedAgeMs > staleThresholdMs;
  const drainAgeMs = lastSuccessfulDrainMs === null ? null : input.nowMs - lastSuccessfulDrainMs;
  const drainStalled = drainAgeMs === null || drainAgeMs > staleThresholdMs;
  const unacknowledgedTerminalFailure =
    latestTerminalFailureAtMs !== null
      ? lastSuccessfulDrainMs === null || latestTerminalFailureAtMs >= lastSuccessfulDrainMs
      : terminalReasons.length > 0;
  const stalledTerminalFailures =
    (terminalFailures ?? 0) > 0 && (drainStalled || unacknowledgedTerminalFailure);
  const expiredClaimStalled = expiredClaims > 0;

  const reasons: string[] = [];
  let state: LearningReadinessState;

  if (workOrdersUnavailable || dirtySectionsUnavailable) {
    state = "unknown";
    reasons.push(workOrdersUnavailable ? "work_orders_unavailable" : "dirty_sections_unavailable");
  } else if (staleBacklog || stalledTerminalFailures || expiredClaimStalled) {
    state = "degraded";
    if (staleBacklog) reasons.push("stale_queue_backlog");
    if (stalledTerminalFailures) {
      reasons.push(
        drainStalled
          ? "terminal_failures_with_stalled_drain"
          : "terminal_failures_unacknowledged",
      );
    }
    if (expiredClaimStalled) reasons.push("expired_claim");
  } else if (lastSuccessfulDrainMs === null) {
    state = "unknown";
    reasons.push("drain_unknown");
  } else {
    state = "ready";
  }

  return {
    schema: P97_LEARNING_READINESS_SCHEMA,
    ready: state === "ready",
    state,
    oldestQueuedAgeMs,
    lastSuccessfulDrainMs,
    terminalFailures,
    dirtySections,
    nextRetryAtMs,
    reasons,
    queuedJobs,
    expiredClaims,
    terminalReasons,
    lastProgressAtMs,
    timeToEvidenceMs,
    timeToUsableMs,
    scopeStates: {
      ready: state === "ready" ? 1 : 0,
      degraded: state === "degraded" ? 1 : 0,
      unknown: state === "unknown" ? 1 : 0,
    },
  };
}

export const buildLearningReadiness = computeLearningReadiness;

export interface LearningReadinessSourceInput {
  db: DatabaseHandle;
  scopeIds: readonly string[];
  nowMs: number;
  staleThresholdMs?: number;
}

function hasTable(db: DatabaseHandle, name: string): boolean {
  try {
    const row = db
      .prepare("SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = ?")
      .get<{ present: number | bigint }>(name);
    return row != null;
  } catch {
    return false;
  }
}

function placeholders(count: number): string {
  return Array.from({ length: count }, () => "?").join(", ");
}

export interface LearningReadinessWorkOrderSnapshot {
  kind: string;
  status: "open" | "claimed";
  createdAtMs: number | null;
  nextEligibleAtMs: number | null;
  leaseExpiresAtMs: number | null;
}

export interface LearningReadinessScopeSnapshot {
  scopeId: string;
  activeOrders: LearningReadinessWorkOrderSnapshot[];
  lastSuccessfulDrainMs: number | null;
  terminalFailures: number | null;
  terminalReasons: string[];
  latestTerminalFailureAtMs: number | null;
  dirtySections: number | null;
  timeToEvidenceMs: number | null;
  timeToUsableMs: number | null;
  workOrdersAvailable: boolean;
}

export interface LearningReadinessSnapshot {
  queuedCreatedAtMs: number[];
  lastSuccessfulDrainMs: number | null;
  terminalFailures: number | null;
  dirtySections: number | null;
  nextRetryAtMs: number | null;
  workOrdersAvailable: boolean;
  /** Per-scope observations reduced by worst state at read time. */
  scopes?: LearningReadinessScopeSnapshot[];
}

function finiteNumber(value: unknown): number | null {
  if (typeof value === "bigint") {
    const converted = Number(value);
    return Number.isFinite(converted) ? converted : null;
  }
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function durationNumber(value: unknown): number | null {
  const finite = finiteNumber(value);
  return finite === null ? null : Math.max(0, finite);
}

interface MutableScopeSnapshot extends LearningReadinessScopeSnapshot {
  dirtySlugs: Set<string>;
  unparsedRefreshOrders: number;
}

function parseRefreshTarget(operationJson: unknown): string | null {
  if (typeof operationJson !== "string" || operationJson.length === 0) return null;
  try {
    const parsed = JSON.parse(operationJson) as unknown;
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    const target = (parsed as Record<string, unknown>)["target"];
    return typeof target === "string" && target.length > 0 ? target : null;
  } catch {
    return null;
  }
}

function pickDrainFields(row: Record<string, unknown>): {
  drainMs: number | null;
  timeToEvidenceMs: number | null;
  timeToUsableMs: number | null;
} {
  const drainMs = finiteNumber(row["last_successful_drain_ms"]);
  let timeToEvidenceMs =
    durationNumber(row["commit_to_evidence_ms"]) ??
    durationNumber(row["time_to_evidence_ms"]) ??
    durationNumber(row["last_evidence_latency_ms"]);
  let timeToUsableMs =
    durationNumber(row["commit_to_usable_ms"]) ??
    durationNumber(row["time_to_usable_ms"]) ??
    durationNumber(row["last_usable_latency_ms"]);
  const commitMs = finiteNumber(row["last_commit_ms"]);
  if (commitMs !== null) {
    if (timeToEvidenceMs === null) {
      const evidenceMs = finiteNumber(row["last_evidence_ms"]);
      if (evidenceMs !== null) timeToEvidenceMs = Math.max(0, evidenceMs - commitMs);
    }
    if (timeToUsableMs === null) {
      const usableMs = finiteNumber(row["last_usable_ms"]);
      if (usableMs !== null) timeToUsableMs = Math.max(0, usableMs - commitMs);
    }
  }
  return { drainMs, timeToEvidenceMs, timeToUsableMs };
}

/**
 * Read-only, scope-clipped raw readiness snapshot. Every statement is SELECT;
 * missing tables/telemetry remain `null`/unavailable instead of zero. Callers
 * that need warm zero-extra-SQL reads cache this snapshot by write epoch and
 * recompute readiness with a fresh clock.
 */
export function readLearningReadinessSnapshot(
  input: LearningReadinessSourceInput,
): LearningReadinessSnapshot {
  const scopeIds = [
    ...new Set(
      input.scopeIds.filter(
        (scopeId): scopeId is string => typeof scopeId === "string" && scopeId.length > 0,
      ),
    ),
  ];
  const workOrdersTable = hasTable(input.db, "work_orders");
  if (scopeIds.length === 0) {
    return {
      queuedCreatedAtMs: [],
      lastSuccessfulDrainMs: null,
      terminalFailures: workOrdersTable ? 0 : null,
      dirtySections: workOrdersTable ? 0 : null,
      nextRetryAtMs: null,
      workOrdersAvailable: workOrdersTable,
      scopes: [],
    };
  }

  const inClause = placeholders(scopeIds.length);
  const perScope = new Map<string, MutableScopeSnapshot>();
  for (const scopeId of scopeIds) {
    perScope.set(scopeId, {
      scopeId,
      activeOrders: [],
      lastSuccessfulDrainMs: null,
      terminalFailures: workOrdersTable ? 0 : null,
      terminalReasons: [],
      latestTerminalFailureAtMs: null,
      dirtySections: workOrdersTable ? 0 : null,
      timeToEvidenceMs: null,
      timeToUsableMs: null,
      workOrdersAvailable: workOrdersTable,
      dirtySlugs: new Set(),
      unparsedRefreshOrders: 0,
    });
  }

  if (workOrdersTable) {
    try {
      const MAX_ACTIVE_ORDER_ROWS = 2000;
      const activeRows = input.db
        .prepare(
          `SELECT *
           FROM work_orders
           WHERE scope_id IN (${inClause})
             AND kind LIKE 'learning.%'
             AND status IN ('open', 'claimed')
           ORDER BY created_at ASC, id ASC
           LIMIT ${MAX_ACTIVE_ORDER_ROWS + 1}`,
        )
        .all<Record<string, unknown>>(...scopeIds);
      if (activeRows.length > MAX_ACTIVE_ORDER_ROWS) {
        throw new Error("learning work order snapshot overflow");
      }
      for (const row of activeRows) {
        const scopeId = typeof row["scope_id"] === "string" ? (row["scope_id"] as string) : null;
        if (scopeId === null) continue;
        const scope = perScope.get(scopeId);
        if (scope === undefined) continue;
        const status = row["status"] === "claimed" ? "claimed" : "open";
        const kind = typeof row["kind"] === "string" ? (row["kind"] as string) : "";
        scope.activeOrders.push({
          kind,
          status,
          createdAtMs: finiteNumber(row["created_at"]),
          nextEligibleAtMs: finiteNumber(row["next_eligible_at"]),
          leaseExpiresAtMs: finiteNumber(row["lease_expires_at"]),
        });
        if (kind === "learning.refresh_question") {
          const target = parseRefreshTarget(row["operation_json"]);
          if (target === null) scope.unparsedRefreshOrders += 1;
          else scope.dirtySlugs.add(target);
        }
      }
      const failedRows = input.db
        .prepare(
          `SELECT scope_id, COUNT(*) AS n
           FROM work_orders
           WHERE scope_id IN (${inClause})
             AND kind LIKE 'learning.%'
             AND status = 'failed'
           GROUP BY scope_id`,
        )
        .all<{ scope_id: string; n: number | bigint }>(...scopeIds);
      for (const row of failedRows) {
        const scope = perScope.get(row.scope_id);
        if (scope === undefined) continue;
        const n = finiteNumber(row.n);
        scope.terminalFailures = n !== null && n >= 0 ? Math.floor(n) : null;
      }
      try {
        const reasonRows = input.db
          .prepare(
            `SELECT scope_id, failure_code, COUNT(*) AS n, MAX(updated_at) AS latest_at
             FROM work_orders
             WHERE scope_id IN (${inClause})
               AND kind LIKE 'learning.%'
               AND status = 'failed'
               AND failure_code IS NOT NULL
             GROUP BY scope_id, failure_code`,
          )
          .all<{
            scope_id: string;
            failure_code: string;
            n: number | bigint;
            latest_at: number | bigint | null;
          }>(...scopeIds);
        for (const row of reasonRows) {
          const scope = perScope.get(row.scope_id);
          if (scope === undefined) continue;
          const code = typeof row.failure_code === "string" ? row.failure_code.trim() : "";
          if (/^[A-Za-z0-9._:-]{1,80}$/u.test(code) && !scope.terminalReasons.includes(code)) {
            if (scope.terminalReasons.length < 16) scope.terminalReasons.push(code);
          }
          const latestAt = finiteNumber(row.latest_at);
          if (
            latestAt !== null &&
            (scope.latestTerminalFailureAtMs === null ||
              latestAt > scope.latestTerminalFailureAtMs)
          ) {
            scope.latestTerminalFailureAtMs = latestAt;
          }
        }
      } catch {
        /* legacy work_orders without failure_code still reports counts */
      }
    } catch {
      for (const scope of perScope.values()) {
        scope.activeOrders.length = 0;
        scope.terminalFailures = null;
        scope.terminalReasons = [];
        scope.latestTerminalFailureAtMs = null;
        scope.dirtySections = null;
        scope.dirtySlugs.clear();
        scope.unparsedRefreshOrders = 0;
        scope.workOrdersAvailable = false;
      }
    }
  }

  const selectorsTable = hasTable(input.db, "learning_selectors");
  const sectionsTable = hasTable(input.db, "learning_sections");
  if (workOrdersTable) {
    if (selectorsTable) {
      try {
        const selectorRows = input.db
          .prepare(
            `SELECT DISTINCT scope_id, slug, section_key
             FROM learning_selectors
             WHERE scope_id IN (${inClause})`,
          )
          .all<{ scope_id: string; slug: string; section_key: string }>(...scopeIds);
        const ledgerRows = sectionsTable
          ? input.db
              .prepare(
                `SELECT DISTINCT scope_id, slug, section_key
                 FROM learning_sections
                 WHERE scope_id IN (${inClause})`,
              )
              .all<{ scope_id: string; slug: string; section_key: string }>(...scopeIds)
          : [];
        const selectorsByScope = new Map<string, Array<{ slug: string; sectionKey: string }>>();
        const ledgerByScope = new Map<string, Set<string>>();
        for (const row of selectorRows) {
          if (typeof row.scope_id !== "string" || typeof row.slug !== "string") continue;
          let list = selectorsByScope.get(row.scope_id);
          if (list === undefined) {
            list = [];
            selectorsByScope.set(row.scope_id, list);
          }
          list.push({
            slug: row.slug,
            sectionKey: typeof row.section_key === "string" ? row.section_key : "",
          });
        }
        for (const row of ledgerRows) {
          if (typeof row.scope_id !== "string" || typeof row.slug !== "string") continue;
          let keys = ledgerByScope.get(row.scope_id);
          if (keys === undefined) {
            keys = new Set();
            ledgerByScope.set(row.scope_id, keys);
          }
          keys.add(`${row.slug}\u0000${typeof row.section_key === "string" ? row.section_key : ""}`);
        }
        for (const scope of perScope.values()) {
          if (!scope.workOrdersAvailable) continue;
          const selectors = selectorsByScope.get(scope.scopeId) ?? [];
          const ledger = ledgerByScope.get(scope.scopeId) ?? new Set<string>();
          const dirtyKeys = new Set<string>();
          const selectorSlugs = new Set<string>();
          for (const selector of selectors) {
            selectorSlugs.add(selector.slug);
            const key = `${selector.slug}\u0000${selector.sectionKey}`;
            const pendingRefresh = scope.dirtySlugs.has(selector.slug);
            const unpublished = sectionsTable && !ledger.has(key);
            if (pendingRefresh || unpublished) dirtyKeys.add(key);
          }
          for (const slug of scope.dirtySlugs) {
            if (!selectorSlugs.has(slug)) dirtyKeys.add(`${slug}\u0000*`);
          }
          for (let index = 0; index < scope.unparsedRefreshOrders; index += 1) {
            dirtyKeys.add(`\u0000unparsed-${scope.scopeId}-${index}`);
          }
          scope.dirtySections = dirtyKeys.size;
        }
      } catch {
        for (const scope of perScope.values()) {
          if (scope.workOrdersAvailable) scope.dirtySections = null;
        }
      }
    } else {
      for (const scope of perScope.values()) {
        if (!scope.workOrdersAvailable) continue;
        scope.dirtySections = scope.dirtySlugs.size + scope.unparsedRefreshOrders;
      }
    }
  }

  if (hasTable(input.db, "learning_drain_state")) {
    try {
      const drainRows = input.db
        .prepare(`SELECT * FROM learning_drain_state WHERE scope_id IN (${inClause})`)
        .all<Record<string, unknown>>(...scopeIds);
      for (const row of drainRows) {
        const scopeId = typeof row["scope_id"] === "string" ? (row["scope_id"] as string) : null;
        if (scopeId === null) continue;
        const scope = perScope.get(scopeId);
        if (scope === undefined) continue;
        const fields = pickDrainFields(row);
        if (
          fields.drainMs !== null &&
          (scope.lastSuccessfulDrainMs === null || fields.drainMs > scope.lastSuccessfulDrainMs)
        ) {
          scope.lastSuccessfulDrainMs = fields.drainMs;
        }
        if (fields.timeToEvidenceMs !== null) {
          scope.timeToEvidenceMs =
            scope.timeToEvidenceMs === null
              ? fields.timeToEvidenceMs
              : Math.max(scope.timeToEvidenceMs, fields.timeToEvidenceMs);
        }
        if (fields.timeToUsableMs !== null) {
          scope.timeToUsableMs =
            scope.timeToUsableMs === null
              ? fields.timeToUsableMs
              : Math.max(scope.timeToUsableMs, fields.timeToUsableMs);
        }
      }
    } catch {
      for (const scope of perScope.values()) {
        scope.lastSuccessfulDrainMs = null;
        scope.timeToEvidenceMs = null;
        scope.timeToUsableMs = null;
      }
    }
  }

  for (const scope of perScope.values()) {
    if (scope.terminalFailures === null) {
      scope.workOrdersAvailable = false;
    }
  }

  const scopes: LearningReadinessScopeSnapshot[] = scopeIds.map((scopeId) => {
    const scope = perScope.get(scopeId)!;
    return {
      scopeId: scope.scopeId,
      activeOrders: scope.activeOrders,
      lastSuccessfulDrainMs: scope.lastSuccessfulDrainMs,
      terminalFailures: scope.terminalFailures,
      terminalReasons: [...scope.terminalReasons].sort(),
      latestTerminalFailureAtMs: scope.latestTerminalFailureAtMs,
      dirtySections: scope.dirtySections,
      timeToEvidenceMs: scope.timeToEvidenceMs,
      timeToUsableMs: scope.timeToUsableMs,
      workOrdersAvailable: scope.workOrdersAvailable,
    };
  });

  // Legacy aggregate fields mirror the snapshot-time due work; per-scope
  // recomputation at a later clock uses `scopes` above.
  const queuedCreatedAtMs: number[] = [];
  let nextRetryAtMs: number | null = null;
  for (const scope of scopes) {
    for (const order of scope.activeOrders) {
      if (orderDueAt(order, input.nowMs) && order.createdAtMs !== null) {
        queuedCreatedAtMs.push(order.createdAtMs);
      }
      if (
        order.status === "open" &&
        order.nextEligibleAtMs !== null &&
        order.nextEligibleAtMs > input.nowMs &&
        (nextRetryAtMs === null || order.nextEligibleAtMs < nextRetryAtMs)
      ) {
        nextRetryAtMs = order.nextEligibleAtMs;
      }
    }
  }
  const anyNullDrain = scopes.some((scope) => scope.lastSuccessfulDrainMs === null);
  const lastSuccessfulDrainMs = anyNullDrain
    ? null
    : scopes.reduce<number | null>((minimum, scope) => {
        const value = scope.lastSuccessfulDrainMs!;
        return minimum === null || value < minimum ? value : minimum;
      }, null);
  const terminalFailures = scopes.some((scope) => scope.terminalFailures === null)
    ? null
    : scopes.reduce((sum, scope) => sum + (scope.terminalFailures ?? 0), 0);
  const dirtySections = scopes.some((scope) => scope.dirtySections === null)
    ? null
    : scopes.reduce((sum, scope) => sum + (scope.dirtySections ?? 0), 0);
  const workOrdersAvailable = scopes.every((scope) => scope.workOrdersAvailable);

  return {
    queuedCreatedAtMs,
    lastSuccessfulDrainMs,
    terminalFailures,
    dirtySections,
    nextRetryAtMs,
    workOrdersAvailable,
    scopes,
  };
}

function orderDueAt(order: LearningReadinessWorkOrderSnapshot, nowMs: number): boolean {
  const nextEligible = order.nextEligibleAtMs;
  const scheduled = nextEligible === null || nextEligible <= 0 || nextEligible <= nowMs;
  if (!scheduled) return false;
  const lease = order.leaseExpiresAtMs;
  if (order.status === "claimed") {
    return lease !== null && lease <= nowMs;
  }
  return lease === null || lease <= nowMs;
}

function orderExpiredClaimAt(order: LearningReadinessWorkOrderSnapshot, nowMs: number): boolean {
  return (
    order.status === "claimed" &&
    order.leaseExpiresAtMs !== null &&
    order.leaseExpiresAtMs <= nowMs
  );
}

function scopeReadinessFromSnapshot(
  scope: LearningReadinessScopeSnapshot,
  nowMs: number,
  staleThresholdMs?: number,
): LearningReadiness {
  const queuedAgesMs: number[] = [];
  let queuedJobs = 0;
  let expiredClaims = 0;
  let nextRetryAtMs: number | null = null;
  for (const order of scope.activeOrders) {
    if (orderDueAt(order, nowMs)) {
      queuedJobs += 1;
      if (order.createdAtMs !== null && Number.isFinite(order.createdAtMs)) {
        queuedAgesMs.push(Math.max(0, nowMs - order.createdAtMs));
      }
    }
    if (orderExpiredClaimAt(order, nowMs)) expiredClaims += 1;
    if (
      order.status === "open" &&
      order.nextEligibleAtMs !== null &&
      order.nextEligibleAtMs > nowMs &&
      (nextRetryAtMs === null || order.nextEligibleAtMs < nextRetryAtMs)
    ) {
      nextRetryAtMs = order.nextEligibleAtMs;
    }
  }
  return computeLearningReadiness({
    nowMs,
    queuedAgesMs,
    lastSuccessfulDrainMs: scope.lastSuccessfulDrainMs,
    terminalFailures: scope.terminalFailures,
    dirtySections: scope.dirtySections,
    nextRetryAtMs,
    workOrdersAvailable: scope.workOrdersAvailable,
    queuedJobs,
    expiredClaims,
    terminalReasons: scope.terminalReasons,
    latestTerminalFailureAtMs: scope.latestTerminalFailureAtMs,
    timeToEvidenceMs: scope.timeToEvidenceMs,
    timeToUsableMs: scope.timeToUsableMs,
    ...(staleThresholdMs !== undefined ? { staleThresholdMs } : {}),
  });
}

function combineScopeReadiness(results: readonly LearningReadiness[]): LearningReadiness {
  let anyDegraded = false;
  let anyUnknown = false;
  const reasons: string[] = [];
  for (const result of results) {
    if (result.state === "degraded") anyDegraded = true;
    else if (result.state === "unknown") anyUnknown = true;
    if (result.state !== "ready") {
      for (const reason of result.reasons) {
        if (!reasons.includes(reason)) reasons.push(reason);
      }
    }
  }
  const state: LearningReadinessState = anyDegraded
    ? "degraded"
    : anyUnknown
      ? "unknown"
      : "ready";
  if (state === "degraded") {
    // Degraded reasons come only from degrading scopes; unknown neighbors do
    // not erase them and healthy neighbors never contribute.
    const degradedReasons = results
      .filter((result) => result.state === "degraded")
      .flatMap((result) => result.reasons);
    reasons.length = 0;
    for (const reason of degradedReasons) {
      if (!reasons.includes(reason)) reasons.push(reason);
    }
  }
  const maxNullable = (values: readonly (number | null)[]): number | null => {
    let out: number | null = null;
    for (const value of values) {
      if (value === null) continue;
      if (out === null || value > out) out = value;
    }
    return out;
  };
  const minNullable = (values: readonly (number | null)[]): number | null => {
    let out: number | null = null;
    for (const value of values) {
      if (value === null) continue;
      if (out === null || value < out) out = value;
    }
    return out;
  };
  const anyNull = (values: readonly (number | null)[]): boolean =>
    values.some((value) => value === null);
  const terminalReasons: string[] = [];
  for (const result of results) {
    for (const reason of result.terminalReasons) {
      if (!terminalReasons.includes(reason) && terminalReasons.length < 16) {
        terminalReasons.push(reason);
      }
    }
  }
  terminalReasons.sort();
  const drainValues = results.map((result) => result.lastSuccessfulDrainMs);
  const progressValues = results.map((result) => result.lastProgressAtMs);
  const evidenceValues = results.map((result) => result.timeToEvidenceMs);
  const usableValues = results.map((result) => result.timeToUsableMs);
  const countValues = (pick: (result: LearningReadiness) => number | null): number | null =>
    anyNull(results.map(pick))
      ? null
      : results.reduce((sum, result) => sum + (pick(result) ?? 0), 0);
  return {
    schema: P97_LEARNING_READINESS_SCHEMA,
    ready: state === "ready",
    state,
    oldestQueuedAgeMs: maxNullable(results.map((result) => result.oldestQueuedAgeMs)),
    lastSuccessfulDrainMs: anyNull(drainValues) ? null : minNullable(drainValues),
    terminalFailures: countValues((result) => result.terminalFailures),
    dirtySections: countValues((result) => result.dirtySections),
    nextRetryAtMs: minNullable(results.map((result) => result.nextRetryAtMs)),
    reasons,
    queuedJobs: countValues((result) => result.queuedJobs),
    expiredClaims: results.reduce((sum, result) => sum + result.expiredClaims, 0),
    terminalReasons,
    lastProgressAtMs: anyNull(progressValues) ? null : minNullable(progressValues),
    timeToEvidenceMs: anyNull(evidenceValues) ? null : maxNullable(evidenceValues),
    timeToUsableMs: anyNull(usableValues) ? null : maxNullable(usableValues),
    scopeStates: {
      ready: results.filter((result) => result.state === "ready").length,
      degraded: results.filter((result) => result.state === "degraded").length,
      unknown: results.filter((result) => result.state === "unknown").length,
    },
  };
}

/** Recompute readiness in-memory from a cached raw snapshot at the current clock. */
export function readinessFromSnapshot(
  snapshot: LearningReadinessSnapshot,
  nowMs: number,
  staleThresholdMs?: number,
): LearningReadiness {
  if (Array.isArray(snapshot.scopes) && snapshot.scopes.length > 0) {
    // Reduce every requested scope: an empty or unknown neighbor must not be
    // silently dropped and mask another scope's degraded state.
    const results = snapshot.scopes.map((scope) =>
      scopeReadinessFromSnapshot(scope, nowMs, staleThresholdMs),
    );
    return combineScopeReadiness(results);
  }
  const queuedAgesMs = snapshot.queuedCreatedAtMs
    .filter((createdAt) => Number.isFinite(createdAt))
    .map((createdAt) => Math.max(0, nowMs - createdAt));
  return computeLearningReadiness({
    nowMs,
    queuedAgesMs,
    lastSuccessfulDrainMs: snapshot.lastSuccessfulDrainMs,
    terminalFailures: snapshot.terminalFailures,
    dirtySections: snapshot.dirtySections,
    nextRetryAtMs: snapshot.nextRetryAtMs,
    workOrdersAvailable: snapshot.workOrdersAvailable,
    ...(staleThresholdMs !== undefined ? { staleThresholdMs } : {}),
  });
}

/**
 * Read-only, scope-clipped readiness projection. Every statement is SELECT;
 * missing tables/telemetry remain `null`/unknown instead of zero.
 */
export function readLearningReadiness(input: LearningReadinessSourceInput): LearningReadiness {
  const snapshot = readLearningReadinessSnapshot(input);
  return readinessFromSnapshot(snapshot, input.nowMs, input.staleThresholdMs);
}

interface RawReadOnlyStatement {
  get?: (...params: unknown[]) => unknown;
  all?: (...params: unknown[]) => unknown[];
}

interface RawReadOnlyDatabase {
  prepare?: (sql: string) => RawReadOnlyStatement;
  query?: (sql: string) => RawReadOnlyStatement;
  exec?: (sql: string) => void;
  close: () => void;
}

/**
 * Open an existing SQLite file read-only and expose the narrow read methods
 * readiness needs. No schema creation, PRAGMA assignment or transaction runs.
 */
function openReadOnlyReadinessDatabase(dbPath: string): DatabaseHandle | undefined {
  const requireFromHere = createRequire(import.meta.url);
  const attempts: Array<() => RawReadOnlyDatabase> = [];
  const bun = (globalThis as { Bun?: unknown }).Bun;
  const openBun = () => {
    const mod = requireFromHere("bun:sqlite") as {
      Database: new (path: string, options?: { readonly?: boolean }) => RawReadOnlyDatabase;
    };
    return new mod.Database(dbPath, { readonly: true });
  };
  const openNode = () => {
    const mod = requireFromHere("node:sqlite") as {
      DatabaseSync: new (path: string, options?: { readOnly?: boolean }) => RawReadOnlyDatabase;
    };
    return new mod.DatabaseSync(dbPath, { readOnly: true });
  };
  if (bun !== undefined) attempts.push(openBun, openNode);
  else attempts.push(openNode, openBun);
  let raw: RawReadOnlyDatabase | undefined;
  for (const attempt of attempts) {
    try {
      raw = attempt();
      break;
    } catch {
      /* try the other bundled driver */
    }
  }
  if (raw === undefined) return undefined;
  const database = raw;
  const driver: DatabaseHandle["driver"] = bun !== undefined ? "bun:sqlite" : "node:sqlite";
  const statementFor = (sql: string): RawReadOnlyStatement => {
    if (typeof database.prepare === "function") return database.prepare(sql);
    if (typeof database.query === "function") return database.query(sql);
    throw new Error("SQLite driver exposes neither prepare() nor query()");
  };
  const handle: DatabaseHandle = {
    driver,
    path: dbPath,
    exec(sql: string): void {
      database.exec?.(sql);
    },
    prepare(sql: string): ReturnType<DatabaseHandle["prepare"]> {
      return {
        run(): never {
          throw new Error("read-only readiness database");
        },
        get<T>(...params: SqlValue[]): T | undefined {
          const stmt = statementFor(sql);
          if (typeof stmt.get === "function") return stmt.get(...params) as T | undefined;
          if (typeof stmt.all === "function") return (stmt.all(...params) as T[])[0];
          return undefined;
        },
        all<T>(...params: SqlValue[]): T[] {
          const stmt = statementFor(sql);
          if (typeof stmt.all === "function") return stmt.all(...params) as T[];
          if (typeof stmt.get === "function") {
            const row = stmt.get(...params);
            return row === undefined ? [] : [row as T];
          }
          return [];
        },
        iterate<T>(...params: SqlValue[]): Iterable<T> {
          return this.all<T>(...params);
        },
        finalize(): void {
          /* driver statements are prepared per call */
        },
      };
    },
    transaction<T>(fn: () => T): T {
      return fn();
    },
    close(): void {
      database.close();
    },
  };
  return handle;
}

/**
 * Readiness for an existing local store without creating or mutating it.
 * Returns undefined when the store cannot be opened read-only.
 */
export interface LearningReadinessPathObservation {
  readiness?: LearningReadiness;
  observed: boolean;
  durationMs: number;
  reason?: "read_only_driver_unavailable" | "read_only_open_failed";
}

export interface LearningReadinessPathObservationInput {
  dbPath: string;
  scopeIds: readonly string[];
  nowMs?: number;
  staleThresholdMs?: number;
}

function roundedElapsedMs(startMs: number): number {
  const elapsed = performance.now() - startMs;
  if (!Number.isFinite(elapsed) || elapsed < 0) return 0;
  return Math.round(elapsed * 1000) / 1000;
}

/** Observe readiness read-only from an existing store with a measured duration. */
export function observeLearningReadinessFromPath(
  input: LearningReadinessPathObservationInput,
): LearningReadinessPathObservation {
  const started = performance.now();
  let db: DatabaseHandle | undefined;
  try {
    db = openReadOnlyReadinessDatabase(input.dbPath);
    if (db === undefined) {
      return { observed: false, durationMs: roundedElapsedMs(started), reason: "read_only_driver_unavailable" };
    }
    const readiness = readLearningReadiness({
      db,
      scopeIds: input.scopeIds,
      nowMs: input.nowMs ?? Date.now(),
      ...(input.staleThresholdMs !== undefined
        ? { staleThresholdMs: input.staleThresholdMs }
        : {}),
    });
    return { readiness, observed: true, durationMs: roundedElapsedMs(started) };
  } catch {
    return { observed: false, durationMs: roundedElapsedMs(started), reason: "read_only_open_failed" };
  } finally {
    try {
      db?.close();
    } catch {
      /* best effort close */
    }
  }
}

export function readLearningReadinessFromPath(input: {
  dbPath: string;
  scopeIds: readonly string[];
  nowMs?: number;
  staleThresholdMs?: number;
}): LearningReadiness | undefined {
  return observeLearningReadinessFromPath(input).readiness;
}
