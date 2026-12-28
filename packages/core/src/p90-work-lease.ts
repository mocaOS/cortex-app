/**
 * Spec 27 §90 — fencing helpers for work-order publication.
 *
 * A claim carries a durable generation. Every reclaim advances the generation
 * (and attempt) even for the same principal, so a late submission from an old
 * lease can be rejected before any effect is written.
 *
 * Legacy compatibility: an unversioned submission may finish an unreassigned
 * legacy claim (migrated in-flight generation 0) or an initial claim
 * (generation 1, attempt 1). Once a claim has been reassigned (generation > 1
 * or attempt > 1), the caller must supply the current generation.
 */

import { canonicalize } from "./crypto.ts";
import { CortexError, type WorkOrder } from "./types.ts";

type VersionedWorkOrder = WorkOrder & {
  generation?: number;
  attempt?: number;
  nextEligibleAt?: number;
  failureCode?: string;
};

function effectiveGeneration(order: VersionedWorkOrder): number {
  return order.generation ?? 0;
}

function isReassigned(order: VersionedWorkOrder): boolean {
  return effectiveGeneration(order) > 1 || (order.attempt ?? 0) > 1;
}

function assertCurrentGeneration(order: VersionedWorkOrder, generation?: number): void {
  const current = effectiveGeneration(order);
  if (generation === undefined) {
    if (!isReassigned(order)) return;
    throw new CortexError(
      "work_order.stale_lease",
      "work order has been reassigned; generation is required",
      { workOrderId: order.id, currentGeneration: current },
    );
  }
  if (!Number.isInteger(generation) || generation < 0 || generation !== current) {
    throw new CortexError("work_order.stale_lease", "work order generation is stale", {
      workOrderId: order.id,
      generation,
      currentGeneration: current,
    });
  }
}

/**
 * Assert that `actor` holds the current, unexpired lease for `order` and that
 * `generation` (when supplied) matches the current generation. Expiry is
 * rejected at `leaseExpiresAt <= now`.
 */
export function requireCurrentLease(
  order: WorkOrder,
  actor: string,
  now: number,
  generation?: number,
): void {
  const workOrder = order as VersionedWorkOrder;
  if (workOrder.status !== "claimed") {
    throw new CortexError("work_order.stale_lease", "work order is not claimed", {
      workOrderId: workOrder.id,
      status: workOrder.status,
    });
  }
  if (!workOrder.leaseOwner || workOrder.leaseOwner !== actor) {
    throw new CortexError("work_order.not_lease_owner", "only the lease owner may submit", {
      workOrderId: workOrder.id,
      leaseOwner: workOrder.leaseOwner,
    });
  }
  if (workOrder.leaseExpiresAt === undefined) {
    throw new CortexError("work_order.invalid", "claimed work order has no lease expiry", {
      workOrderId: workOrder.id,
    });
  }
  if (workOrder.leaseExpiresAt <= now) {
    throw new CortexError("work_order.stale_lease", "work order lease has expired", {
      workOrderId: workOrder.id,
      leaseExpiresAt: workOrder.leaseExpiresAt,
      now,
    });
  }
  assertCurrentGeneration(workOrder, generation);
}

/**
 * Detect an idempotent successful submission. Returns true only when `order`
 * is done and the replay matches the same actor, generation and canonical
 * result. Returns false while the order is not done. A conflicting replay on
 * a done order throws.
 */
export function replaySubmission(
  order: WorkOrder,
  actor: string,
  result: Record<string, unknown>,
  generation?: number,
): boolean {
  const workOrder = order as VersionedWorkOrder;
  if (workOrder.status !== "done") return false;
  if (!workOrder.leaseOwner || workOrder.leaseOwner !== actor) {
    throw new CortexError("work_order.not_lease_owner", "only the lease owner may replay", {
      workOrderId: workOrder.id,
      leaseOwner: workOrder.leaseOwner,
    });
  }
  assertCurrentGeneration(workOrder, generation);
  const original = canonicalize(workOrder.result ?? {});
  const replay = canonicalize(result);
  if (original !== replay) {
    throw new CortexError("work_order.stale_lease", "work order already completed with a different result", {
      workOrderId: workOrder.id,
    });
  }
  return true;
}
