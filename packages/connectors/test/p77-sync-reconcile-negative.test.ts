/**
 * Independent negative/failure controls for p77-sync-reconcile.
 *
 * Consumes only the frozen contract from "../src/p77-sync-reconcile.ts".
 * Interrupting, aborting, truncating, failing or auth-revoking a connector
 * sweep must block every inferred deletion: the plan must be marked
 * incomplete, inferredDeletionBlocked must be true, zero items may be
 * withdrawn, and absent prior items must be deferred instead of withdrawn.
 */

import { describe, expect, test } from "bun:test";

import {
  P77_SYNC_RECONCILE_SCHEMA,
  reconcileConnectorSweepConservative,
  type ConservativeSweepStatus,
  type SyncObservedItem,
  type SyncReconcilePlan,
} from "../src/p77-sync-reconcile.ts";

function observedItem(
  externalId: string,
  sourceUri: string,
  contentHash: string,
  revision?: string,
): SyncObservedItem {
  return { externalId, sourceUri, contentHash, revision };
}

const PRIOR_ITEMS: readonly SyncObservedItem[] = [
  observedItem(
    "ext-stable",
    "drive://scope/stable.md",
    "sha256:stable",
    "rev-1",
  ),
  observedItem(
    "ext-missing",
    "drive://scope/missing.md",
    "sha256:missing",
    "rev-1",
  ),
];

const OBSERVED_WITH_MISSING_ABSENT: readonly SyncObservedItem[] = [
  observedItem(
    "ext-stable",
    "drive://scope/stable.md",
    "sha256:stable",
    "rev-1",
  ),
];

function reconcile(
  input: {
    prior?: readonly SyncObservedItem[];
    observed?: readonly SyncObservedItem[];
    sweepStatus: ConservativeSweepStatus;
    truncated?: boolean;
  },
): SyncReconcilePlan {
  return reconcileConnectorSweepConservative({
    prior: input.prior ?? PRIOR_ITEMS,
    observed: input.observed ?? OBSERVED_WITH_MISSING_ABSENT,
    sweepStatus: input.sweepStatus,
    ...(input.truncated === undefined ? {} : { truncated: input.truncated }),
  });
}

function expectInferredDeletionBlocked(
  plan: SyncReconcilePlan,
  expectedDeferredExternalIds: readonly string[] = ["ext-missing"],
): void {
  expect(plan.schema).toBe(P77_SYNC_RECONCILE_SCHEMA);
  expect(plan.completeSweep).toBe(false);
  expect(plan.inferredDeletionBlocked).toBe(true);
  expect(plan.counts.withdrawn).toBe(0);
  expect(plan.counts.deferred).toBeGreaterThanOrEqual(1);

  expect(plan.actions.some((action) => action.kind === "withdraw")).toBe(false);
  for (const externalId of expectedDeferredExternalIds) {
    const deferredAction = plan.actions.find(
      (action) =>
        action.kind === "defer_absence" &&
        action.externalId === externalId,
    );
    expect(deferredAction).toBeDefined();
  }
}

describe("p77-sync-reconcile negative/failure controls", () => {
  test("exposes the canonical schema", () => {
    expect(P77_SYNC_RECONCILE_SCHEMA).toBe(
      "cortex/p77-sync-reconcile@1",
    );
  });

  test("baseline complete untruncated sweep may withdraw an absent prior item", () => {
    const plan = reconcile({ sweepStatus: "complete" });

    expect(plan.schema).toBe(P77_SYNC_RECONCILE_SCHEMA);
    expect(plan.completeSweep).toBe(true);
    expect(plan.inferredDeletionBlocked).toBe(false);
    expect(plan.counts.withdrawn).toBe(1);
    expect(plan.counts.deferred).toBe(0);
    expect(
      plan.actions.some(
        (action) =>
          action.kind === "withdraw" && action.externalId === "ext-missing",
      ),
    ).toBe(true);
  });

  test("truncated complete sweep still blocks inferred deletion", () => {
    const plan = reconcile({ sweepStatus: "complete", truncated: true });

    expectInferredDeletionBlocked(plan);
  });

  for (const sweepStatus of [
    "partial",
    "aborted",
    "auth_revoked",
    "error",
  ] as const) {
    test(`sweepStatus "${sweepStatus}" blocks inferred deletion`, () => {
      const plan = reconcile({ sweepStatus });

      expectInferredDeletionBlocked(plan);
    });

    test(`sweepStatus "${sweepStatus}" blocks inferred deletion from an empty observation`, () => {
      const plan = reconcile({ sweepStatus, observed: [] });

      expectInferredDeletionBlocked(plan, ["ext-stable", "ext-missing"]);
      expect(plan.counts.deferred).toBe(2);
    });
  }

  test("truncated flag blocks inferred deletion regardless of sweepStatus", () => {
    for (const sweepStatus of [
      "partial",
      "aborted",
      "auth_revoked",
      "error",
    ] as const) {
      const plan = reconcile({ sweepStatus, truncated: true });

      expectInferredDeletionBlocked(plan);
    }
  });

  test("non-complete sweep with every prior item absent never withdraws", () => {
    const plan = reconcile({ sweepStatus: "partial", observed: [] });

    expectInferredDeletionBlocked(plan, ["ext-stable", "ext-missing"]);
    expect(plan.counts.deferred).toBe(2);
    expect(plan.counts.unchanged).toBe(0);
    expect(plan.counts.moved).toBe(0);
    expect(
      plan.actions
        .filter((action) => action.kind === "defer_absence")
        .map((action) => action.externalId)
        .sort(),
    ).toEqual(["ext-missing", "ext-stable"]);
  });
});
