/**
 * p90-15 — bounded, scope-local eligibility paging for recoverable work orders.
 *
 * `CortexEngine.listEligibleWorkOrders(scopeId, limit, kinds)` delegates here;
 * the gateway owns the additive `work_orders` columns (`generation`, `attempt`,
 * `next_eligible_at`, `failure_code`), row mapping and indexes.
 *
 * Eligibility is evaluated against the engine's injected clock:
 * - `open` orders whose lease is absent/expired and whose scheduled
 *   `next_eligible_at` is due (or unset);
 * - expired `claimed` orders (including exhausted claims, so claim can
 *   terminalize them);
 * - future scheduled orders, other scopes, terminal states and, by default,
 *   reserved `learning.` kinds are never exposed.
 *
 * The same indexed due predicate serves ordinary and learning work:
 * an explicit `kinds` list is matched exactly in SQL before `LIMIT`, and
 * `listLearningWorkOrders` selects only the two supported learning kinds.
 */

import type { CortexEngine } from "./engine.ts";
import { CortexError, type WorkOrder } from "./types.ts";

const MAX_PAGE_SIZE = 1000;
const MAX_LEARNING_PAGE_SIZE = 100;
const RESERVED_KIND_PREFIX = "learning.";
const LEARNING_WORK_KINDS: readonly string[] = [
  "learning.consolidate",
  "learning.refresh_question",
];

type WorkOrderIdRow = { id: string };

function normalizeKinds(kinds: readonly string[] | undefined): string[] | undefined {
  if (kinds === undefined) return undefined;
  if (!Array.isArray(kinds)) {
    throw new CortexError("work_order.invalid", "kinds must be an array of kind names");
  }
  const unique: string[] = [];
  const seen = new Set<string>();
  for (const kind of kinds) {
    if (typeof kind !== "string" || kind.length === 0) {
      throw new CortexError("work_order.invalid", "kinds must contain non-empty strings");
    }
    if (!seen.has(kind)) {
      seen.add(kind);
      unique.push(kind);
    }
  }
  return unique;
}

function selectDueWorkOrders(
  engine: CortexEngine,
  scopeId: string,
  limit: number,
  maxPageSize: number,
  kinds?: readonly string[],
): WorkOrder[] {
  if (typeof scopeId !== "string" || scopeId.length === 0) {
    throw new CortexError("work_order.invalid", "scopeId is required");
  }
  if (!Number.isInteger(limit) || limit < 1) {
    throw new CortexError("work_order.invalid", "limit must be a positive integer");
  }
  const requestedKinds = normalizeKinds(kinds);
  if (!engine.getScope(scopeId)) {
    throw new CortexError("scope.not_found", `scope ${scopeId} does not exist`);
  }
  if (requestedKinds !== undefined && requestedKinds.length === 0) {
    return [];
  }

  const pageSize = Math.min(limit, maxPageSize);
  const now = engine.now();
  let kindClause: string;
  let kindParams: string[];
  if (requestedKinds === undefined) {
    kindClause = "kind NOT LIKE ?";
    kindParams = [`${RESERVED_KIND_PREFIX}%`];
  } else {
    kindClause = `kind IN (${requestedKinds.map(() => "?").join(", ")})`;
    kindParams = requestedKinds;
  }

  const rows = engine.writeGateway.all<WorkOrderIdRow>(
    `SELECT id FROM work_orders
     WHERE scope_id = ?
       AND ${kindClause}
       AND (next_eligible_at IS NULL OR next_eligible_at <= ?)
       AND (
         (status = 'open' AND (lease_expires_at IS NULL OR lease_expires_at <= ?))
         OR (status = 'claimed' AND lease_expires_at IS NOT NULL AND lease_expires_at <= ?)
       )
     ORDER BY created_at ASC, id ASC
     LIMIT ?`,
    [scopeId, ...kindParams, now, now, now, pageSize],
  );

  const allowedKinds = requestedKinds === undefined ? null : new Set(requestedKinds);
  const orders: WorkOrder[] = [];
  for (const row of rows) {
    const order = engine.getWorkOrder(row.id);
    if (!order) continue;
    if (order.scopeId !== scopeId) continue;
    if (allowedKinds === null) {
      if (order.kind.startsWith(RESERVED_KIND_PREFIX)) continue;
    } else if (!allowedKinds.has(order.kind)) {
      continue;
    }
    orders.push(order);
  }
  return orders;
}

/**
 * Return at most `limit` (hard-capped at 1000) claimable work orders for one
 * scope, ordered deterministically oldest first (`created_at ASC, id ASC`).
 * Without `kinds`, reserved `learning.` kinds are excluded; with `kinds`, only
 * those exact kinds are eligible and the filter is applied in SQL before the
 * page limit.
 */
export function listEligibleWorkOrders(
  engine: CortexEngine,
  scopeId: string,
  limit: number,
  kinds?: readonly string[],
): WorkOrder[] {
  return selectDueWorkOrders(engine, scopeId, limit, MAX_PAGE_SIZE, kinds);
}

/**
 * Return at most `limit` (hard-capped at 100) claimable work orders for one
 * scope among the supported learning kinds only, ordered deterministically
 * oldest first (`created_at ASC, id ASC`).
 */
export function listLearningWorkOrders(
  engine: CortexEngine,
  scopeId: string,
  limit: number,
): WorkOrder[] {
  return selectDueWorkOrders(engine, scopeId, limit, MAX_LEARNING_PAGE_SIZE, LEARNING_WORK_KINDS);
}
export interface LearningWorkOrderScopePage {
  scopeIds: string[];
  nextCursor: string | undefined;
}

/**
 * Return at most `limit` (hard-capped at 100) scope ids with claimable work
 * among the two supported learning kinds, using the same due/expired predicate
 * as `listLearningWorkOrders`. `after` is an exclusive keyset cursor.
 */
export function listLearningWorkOrderScopeIds(
  engine: CortexEngine,
  options: { after?: string; limit: number },
): LearningWorkOrderScopePage {
  if (!Number.isInteger(options.limit) || options.limit < 1) {
    throw new CortexError("work_order.invalid", "limit must be a positive integer");
  }
  if (
    options.after !== undefined &&
    (typeof options.after !== "string" || options.after.length === 0)
  ) {
    throw new CortexError("work_order.invalid", "after must be a non-empty scope id");
  }
  const pageSize = Math.min(options.limit, MAX_LEARNING_PAGE_SIZE);
  const now = engine.now();
  const params: Array<string | number> = [
    ...LEARNING_WORK_KINDS,
    now,
    now,
    now,
  ];
  let cursorClause = "";
  if (options.after !== undefined) {
    cursorClause = "AND w.scope_id > ?";
    params.push(options.after);
  }
  params.push(pageSize);
  const rows = engine.writeGateway.all<{ id: string }>(
    `SELECT w.scope_id AS id
     FROM work_orders w
     JOIN scopes s ON s.id = w.scope_id
     WHERE w.kind IN (?, ?)
       AND (w.next_eligible_at IS NULL OR w.next_eligible_at <= ?)
       AND (
         (w.status = 'open' AND (w.lease_expires_at IS NULL OR w.lease_expires_at <= ?))
         OR (w.status = 'claimed' AND w.lease_expires_at IS NOT NULL AND w.lease_expires_at <= ?)
       )
       ${cursorClause}
     GROUP BY w.scope_id
     ORDER BY w.scope_id ASC
     LIMIT ?`,
    params,
  );
  const scopeIds = rows.map((row) => row.id);
  return {
    scopeIds,
    nextCursor: scopeIds.length > 0 ? scopeIds[scopeIds.length - 1] : undefined,
  };
}
