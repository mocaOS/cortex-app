/**
 * Independent positive control for conservative connector sweep reconciliation.
 *
 * Imports only the frozen consumer surface from `../src/p77-sync-reconcile.ts`
 * and checks the two positive paths:
 * 1. A verified file rename/move preserves identity with `supersede_move`,
 *    carrying `priorSourceUri` while emitting zero withdrawals.
 * 2. A genuinely missing prior document is cleanly withdrawn only when the
 *    sweep is complete and untruncated.
 */

import { describe, expect, test } from "bun:test";

import {
  P77_SYNC_RECONCILE_SCHEMA,
  reconcileConnectorSweepConservative,
  type ConservativeSweepStatus,
  type SyncObservedItem,
  type SyncReconcileAction,
  type SyncReconcilePlan,
} from "../src/p77-sync-reconcile.ts";

const ORIGINAL_URI = "gdrive://acme/2025/report.md";
const MOVED_URI = "gdrive://acme/2026/archive/report.md";
const MISSING_URI = "gdrive://acme/2025/retired.md";

const MOVED_PRIOR_ITEM: SyncObservedItem = {
  externalId: "doc-7",
  sourceUri: ORIGINAL_URI,
  contentHash: "sha256:content-doc-7",
  revision: "rev-1",
};

const MOVED_OBSERVED_ITEM: SyncObservedItem = {
  externalId: "doc-7",
  sourceUri: MOVED_URI,
  contentHash: "sha256:content-doc-7",
  revision: "rev-1",
};

const MISSING_PRIOR_ITEM: SyncObservedItem = {
  externalId: "doc-9",
  sourceUri: MISSING_URI,
  contentHash: "sha256:content-doc-9",
  revision: "rev-3",
};

function reconcile(
  prior: readonly SyncObservedItem[],
  observed: readonly SyncObservedItem[],
  sweepStatus: ConservativeSweepStatus,
  truncated?: boolean,
): SyncReconcilePlan {
  return reconcileConnectorSweepConservative({
    prior,
    observed,
    sweepStatus,
    ...(truncated === undefined ? {} : { truncated }),
  });
}

function actionsOfKind(
  plan: SyncReconcilePlan,
  kind: SyncReconcileAction["kind"],
): SyncReconcileAction[] {
  return plan.actions.filter((action) => action.kind === kind);
}

describe("p77 sync reconcile positive control", () => {
  test("preserves identity across a verified move with supersede_move and priorSourceUri", () => {
    const plan = reconcile(
      [MOVED_PRIOR_ITEM],
      [MOVED_OBSERVED_ITEM],
      "complete",
    );

    expect(plan.schema).toBe(P77_SYNC_RECONCILE_SCHEMA);
    expect(plan.completeSweep).toBe(true);
    expect(plan.inferredDeletionBlocked).toBe(false);
    expect(plan.counts).toEqual({
      recorded: 0,
      updated: 0,
      moved: 1,
      withdrawn: 0,
      deferred: 0,
      unchanged: 0,
    });
    expect(plan.actions).toHaveLength(1);

    const move = plan.actions[0]!;
    expect(move.kind).toBe("supersede_move");
    expect(move.externalId).toBe(MOVED_PRIOR_ITEM.externalId);
    expect(move.sourceUri).toBe(MOVED_URI);
    expect(move.priorSourceUri).toBe(ORIGINAL_URI);
    expect(move.contentHash).toBe(MOVED_PRIOR_ITEM.contentHash);

    expect(actionsOfKind(plan, "withdraw")).toHaveLength(0);
    expect(actionsOfKind(plan, "record")).toHaveLength(0);
    expect(actionsOfKind(plan, "update")).toHaveLength(0);
  });

  test("cleanly withdraws a missing prior document on a complete untruncated sweep", () => {
    const plan = reconcile([MISSING_PRIOR_ITEM], [], "complete");

    expect(plan.schema).toBe(P77_SYNC_RECONCILE_SCHEMA);
    expect(plan.completeSweep).toBe(true);
    expect(plan.inferredDeletionBlocked).toBe(false);
    expect(plan.counts).toEqual({
      recorded: 0,
      updated: 0,
      moved: 0,
      withdrawn: 1,
      deferred: 0,
      unchanged: 0,
    });
    expect(plan.actions).toHaveLength(1);

    const withdraw = plan.actions[0]!;
    expect(withdraw.kind).toBe("withdraw");
    expect(withdraw.externalId).toBe(MISSING_PRIOR_ITEM.externalId);
    expect(withdraw.sourceUri).toBe(MISSING_URI);
    expect(withdraw.contentHash).toBe(MISSING_PRIOR_ITEM.contentHash);

    expect(actionsOfKind(plan, "defer_absence")).toHaveLength(0);
    expect(actionsOfKind(plan, "supersede_move")).toHaveLength(0);
  });

  test("defers absence instead of withdrawing when a complete sweep is truncated", () => {
    const plan = reconcile([MISSING_PRIOR_ITEM], [], "complete", true);

    expect(plan.schema).toBe(P77_SYNC_RECONCILE_SCHEMA);
    expect(plan.completeSweep).toBe(false);
    expect(plan.inferredDeletionBlocked).toBe(true);
    expect(plan.counts).toEqual({
      recorded: 0,
      updated: 0,
      moved: 0,
      withdrawn: 0,
      deferred: 1,
      unchanged: 0,
    });
    expect(plan.actions).toHaveLength(1);

    const deferred = plan.actions[0]!;
    expect(deferred.kind).toBe("defer_absence");
    expect(deferred.externalId).toBe(MISSING_PRIOR_ITEM.externalId);
    expect(deferred.sourceUri).toBe(MISSING_URI);
    expect(deferred.contentHash).toBe(MISSING_PRIOR_ITEM.contentHash);

    expect(actionsOfKind(plan, "withdraw")).toHaveLength(0);
  });

  test("defers absence on non-complete sweep statuses", () => {
    const statuses: readonly ConservativeSweepStatus[] = [
      "partial",
      "aborted",
      "auth_revoked",
      "error",
    ];

    for (const status of statuses) {
      const plan = reconcile([MISSING_PRIOR_ITEM], [], status);

      expect(plan.completeSweep).toBe(false);
      expect(plan.inferredDeletionBlocked).toBe(true);
      expect(plan.counts.withdrawn).toBe(0);
      expect(plan.counts.deferred).toBe(1);
      expect(actionsOfKind(plan, "withdraw")).toHaveLength(0);
      expect(actionsOfKind(plan, "defer_absence")).toHaveLength(1);
      expect(plan.actions[0]?.externalId).toBe(MISSING_PRIOR_ITEM.externalId);
      expect(plan.actions[0]?.sourceUri).toBe(MISSING_URI);
    }
  });

  test("moves one document without withdrawing its old URI while cleanly withdrawing another missing document", () => {
    const plan = reconcile(
      [MOVED_PRIOR_ITEM, MISSING_PRIOR_ITEM],
      [MOVED_OBSERVED_ITEM],
      "complete",
    );

    expect(plan.completeSweep).toBe(true);
    expect(plan.inferredDeletionBlocked).toBe(false);
    expect(plan.counts).toEqual({
      recorded: 0,
      updated: 0,
      moved: 1,
      withdrawn: 1,
      deferred: 0,
      unchanged: 0,
    });
    expect(plan.actions).toHaveLength(2);

    const moves = actionsOfKind(plan, "supersede_move");
    expect(moves).toHaveLength(1);
    expect(moves[0]?.externalId).toBe(MOVED_PRIOR_ITEM.externalId);
    expect(moves[0]?.sourceUri).toBe(MOVED_URI);
    expect(moves[0]?.priorSourceUri).toBe(ORIGINAL_URI);

    const withdrawals = actionsOfKind(plan, "withdraw");
    expect(withdrawals).toHaveLength(1);
    expect(withdrawals[0]?.externalId).toBe(MISSING_PRIOR_ITEM.externalId);
    expect(withdrawals[0]?.sourceUri).toBe(MISSING_URI);
    expect(withdrawals[0]?.sourceUri).not.toBe(ORIGINAL_URI);
  });
});
