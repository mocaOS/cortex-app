import { describe, expect, test } from "bun:test";

import {
  P77_SYNC_RECONCILE_SCHEMA,
  reconcileConnectorSweepConservative,
  type ConservativeSweepStatus,
  type SyncObservedItem,
} from "../src/p77-sync-reconcile.ts";

function item(
  externalId: string,
  sourceUri: string,
  contentHash: string,
  revision?: string,
): SyncObservedItem {
  return {
    externalId,
    sourceUri,
    contentHash,
    ...(revision !== undefined ? { revision } : {}),
  };
}

describe("reconcileConnectorSweepConservative", () => {
  test("records new items on a complete sweep", () => {
    const plan = reconcileConnectorSweepConservative({
      prior: [],
      observed: [item("ext-1", "drive://vault/one.md", "hash-1", "rev-1")],
      sweepStatus: "complete",
    });

    expect(plan.schema).toBe(P77_SYNC_RECONCILE_SCHEMA);
    expect(plan.completeSweep).toBe(true);
    expect(plan.inferredDeletionBlocked).toBe(false);
    expect(plan.actions).toEqual([
      {
        kind: "record",
        externalId: "ext-1",
        sourceUri: "drive://vault/one.md",
        contentHash: "hash-1",
      },
    ]);
    expect(plan.counts).toEqual({
      recorded: 1,
      updated: 0,
      moved: 0,
      withdrawn: 0,
      deferred: 0,
      unchanged: 0,
    });
  });

  test("marks identical sourceUri and contentHash as unchanged", () => {
    const prior = [item("ext-1", "drive://vault/one.md", "hash-1", "rev-1")];
    const plan = reconcileConnectorSweepConservative({
      prior,
      observed: [item("ext-1", "drive://vault/one.md", "hash-1", "rev-1")],
      sweepStatus: "complete",
    });

    expect(plan.actions).toEqual([
      {
        kind: "unchanged",
        externalId: "ext-1",
        sourceUri: "drive://vault/one.md",
        contentHash: "hash-1",
      },
    ]);
    expect(plan.counts.unchanged).toBe(1);
    expect(plan.counts.moved).toBe(0);
    expect(plan.counts.withdrawn).toBe(0);
    expect(plan.counts.deferred).toBe(0);
  });

  test("updates in place when sourceUri is stable but contentHash changes", () => {
    const prior = [item("ext-1", "drive://vault/one.md", "hash-1", "rev-1")];
    const plan = reconcileConnectorSweepConservative({
      prior,
      observed: [item("ext-1", "drive://vault/one.md", "hash-2", "rev-2")],
      sweepStatus: "complete",
    });

    expect(plan.actions).toEqual([
      {
        kind: "update",
        externalId: "ext-1",
        sourceUri: "drive://vault/one.md",
        contentHash: "hash-2",
      },
    ]);
    expect(plan.counts.updated).toBe(1);
    expect(plan.counts.moved).toBe(0);
    expect(plan.counts.withdrawn).toBe(0);
    expect(plan.counts.deferred).toBe(0);
  });

  test("emits supersede_move with priorSourceUri when externalId moves with identical content", () => {
    const prior = [item("ext-1", "drive://vault/one.md", "hash-1", "rev-1")];
    const plan = reconcileConnectorSweepConservative({
      prior,
      observed: [
        item("ext-1", "drive://vault/archive/one.md", "hash-1", "rev-1"),
      ],
      sweepStatus: "complete",
    });

    expect(plan.actions).toEqual([
      {
        kind: "supersede_move",
        externalId: "ext-1",
        sourceUri: "drive://vault/archive/one.md",
        priorSourceUri: "drive://vault/one.md",
        contentHash: "hash-1",
      },
    ]);
    expect(plan.counts.moved).toBe(1);
    expect(plan.counts.withdrawn).toBe(0);
    expect(plan.counts.deferred).toBe(0);
    expect(plan.inferredDeletionBlocked).toBe(false);
  });

  test("emits supersede_move when both sourceUri and contentHash change for a stable externalId", () => {
    const prior = [item("ext-1", "drive://vault/one.md", "hash-1", "rev-1")];
    const plan = reconcileConnectorSweepConservative({
      prior,
      observed: [
        item("ext-1", "drive://vault/archive/one.md", "hash-2", "rev-2"),
      ],
      sweepStatus: "complete",
    });

    expect(plan.actions).toEqual([
      {
        kind: "supersede_move",
        externalId: "ext-1",
        sourceUri: "drive://vault/archive/one.md",
        priorSourceUri: "drive://vault/one.md",
        contentHash: "hash-2",
      },
    ]);
    expect(plan.counts.moved).toBe(1);
    expect(plan.counts.updated).toBe(0);
    expect(plan.counts.recorded).toBe(0);
    expect(plan.counts.withdrawn).toBe(0);
  });

  test("matches a verified rename by unique contentHash when externalId changed", () => {
    const prior = [
      item("ext-1", "drive://vault/one.md", "hash-1", "rev-1"),
      item("ext-2", "drive://vault/two.md", "hash-2", "rev-1"),
    ];
    const plan = reconcileConnectorSweepConservative({
      prior,
      observed: [
        item("ext-1-renamed", "drive://archive/one.md", "hash-1", "rev-1"),
        item("ext-2", "drive://vault/two.md", "hash-2", "rev-1"),
      ],
      sweepStatus: "complete",
    });

    expect(plan.actions).toEqual([
      {
        kind: "supersede_move",
        externalId: "ext-1-renamed",
        sourceUri: "drive://archive/one.md",
        priorSourceUri: "drive://vault/one.md",
        contentHash: "hash-1",
      },
      {
        kind: "unchanged",
        externalId: "ext-2",
        sourceUri: "drive://vault/two.md",
        contentHash: "hash-2",
      },
    ]);
    expect(plan.counts).toEqual({
      recorded: 0,
      updated: 0,
      moved: 1,
      withdrawn: 0,
      deferred: 0,
      unchanged: 1,
    });
  });

  test("does not infer a move when contentHash matches multiple prior items", () => {
    const prior = [
      item("ext-1", "drive://vault/one.md", "hash-same", "rev-1"),
      item("ext-2", "drive://vault/two.md", "hash-same", "rev-1"),
    ];
    const plan = reconcileConnectorSweepConservative({
      prior,
      observed: [
        item("ext-3", "drive://vault/three.md", "hash-same", "rev-1"),
      ],
      sweepStatus: "complete",
    });

    expect(plan.actions[0]).toEqual({
      kind: "record",
      externalId: "ext-3",
      sourceUri: "drive://vault/three.md",
      contentHash: "hash-same",
    });
    expect(plan.counts.recorded).toBe(1);
    expect(plan.counts.moved).toBe(0);
    expect(plan.counts.withdrawn).toBe(2);
  });

  test("uses unique contentHash fallback when externalId match consumed one of two identical hashes", () => {
    const prior = [
      item("ext-1", "drive://vault/one.md", "hash-same", "rev-1"),
      item("ext-2", "drive://vault/two.md", "hash-same", "rev-1"),
    ];
    const plan = reconcileConnectorSweepConservative({
      prior,
      observed: [
        item("ext-1", "drive://vault/one.md", "hash-same", "rev-1"),
        item("ext-3", "drive://archive/three.md", "hash-same", "rev-1"),
      ],
      sweepStatus: "complete",
    });

    expect(plan.actions).toEqual([
      {
        kind: "unchanged",
        externalId: "ext-1",
        sourceUri: "drive://vault/one.md",
        contentHash: "hash-same",
      },
      {
        kind: "supersede_move",
        externalId: "ext-3",
        sourceUri: "drive://archive/three.md",
        priorSourceUri: "drive://vault/two.md",
        contentHash: "hash-same",
      },
    ]);
    expect(plan.counts).toEqual({
      recorded: 0,
      updated: 0,
      moved: 1,
      withdrawn: 0,
      deferred: 0,
      unchanged: 1,
    });
  });

  test("withdraws unmatched prior items only on a complete untruncated sweep", () => {
    const prior = [
      item("ext-1", "drive://vault/one.md", "hash-1", "rev-1"),
      item("ext-2", "drive://vault/two.md", "hash-2", "rev-2"),
    ];
    const plan = reconcileConnectorSweepConservative({
      prior,
      observed: [item("ext-2", "drive://vault/two.md", "hash-2", "rev-2")],
      sweepStatus: "complete",
    });

    expect(plan.completeSweep).toBe(true);
    expect(plan.inferredDeletionBlocked).toBe(false);
    expect(plan.actions).toEqual([
      {
        kind: "unchanged",
        externalId: "ext-2",
        sourceUri: "drive://vault/two.md",
        contentHash: "hash-2",
      },
      {
        kind: "withdraw",
        externalId: "ext-1",
        sourceUri: "drive://vault/one.md",
        contentHash: "hash-1",
      },
    ]);
    expect(plan.counts.withdrawn).toBe(1);
    expect(plan.counts.deferred).toBe(0);
  });

  test("defers absence and blocks inferred deletion for every incomplete sweep status", () => {
    const statuses: ConservativeSweepStatus[] = [
      "partial",
      "aborted",
      "auth_revoked",
      "error",
    ];
    const prior = [
      item("ext-1", "drive://vault/one.md", "hash-1", "rev-1"),
      item("ext-2", "drive://vault/two.md", "hash-2", "rev-2"),
    ];

    for (const sweepStatus of statuses) {
      const plan = reconcileConnectorSweepConservative({
        prior,
        observed: [item("ext-1", "drive://vault/one.md", "hash-1", "rev-1")],
        sweepStatus,
      });

      expect(plan.completeSweep).toBe(false);
      expect(plan.inferredDeletionBlocked).toBe(true);
      expect(plan.actions).toEqual([
        {
          kind: "unchanged",
          externalId: "ext-1",
          sourceUri: "drive://vault/one.md",
          contentHash: "hash-1",
        },
        {
          kind: "defer_absence",
          externalId: "ext-2",
          sourceUri: "drive://vault/two.md",
          contentHash: "hash-2",
        },
      ]);
      expect(plan.actions.some((action) => action.kind === "withdraw")).toBe(
        false,
      );
      expect(plan.counts.withdrawn).toBe(0);
      expect(plan.counts.deferred).toBe(1);
    }
  });

  test("treats truncated complete sweeps as incomplete and defers every unseen prior item", () => {
    const prior = [
      item("ext-1", "drive://vault/one.md", "hash-1", "rev-1"),
      item("ext-2", "drive://vault/two.md", "hash-2", "rev-2"),
      item("ext-3", "drive://vault/three.md", "hash-3", "rev-3"),
    ];
    const plan = reconcileConnectorSweepConservative({
      prior,
      observed: [item("ext-1", "drive://vault/one.md", "hash-1", "rev-1")],
      sweepStatus: "complete",
      truncated: true,
    });

    expect(plan.completeSweep).toBe(false);
    expect(plan.inferredDeletionBlocked).toBe(true);
    expect(plan.counts).toEqual({
      recorded: 0,
      updated: 0,
      moved: 0,
      withdrawn: 0,
      deferred: 2,
      unchanged: 1,
    });
    expect(plan.actions.filter((action) => action.kind === "withdraw")).toEqual(
      [],
    );
    expect(
      plan.actions
        .filter((action) => action.kind === "defer_absence")
        .map((action) => action.sourceUri),
    ).toEqual(["drive://vault/two.md", "drive://vault/three.md"]);
  });

  test("still records observed items during an incomplete sweep", () => {
    const plan = reconcileConnectorSweepConservative({
      prior: [item("ext-1", "drive://vault/one.md", "hash-1", "rev-1")],
      observed: [item("ext-2", "drive://vault/two.md", "hash-2", "rev-2")],
      sweepStatus: "partial",
    });

    expect(plan.completeSweep).toBe(false);
    expect(plan.inferredDeletionBlocked).toBe(true);
    expect(plan.actions).toEqual([
      {
        kind: "record",
        externalId: "ext-2",
        sourceUri: "drive://vault/two.md",
        contentHash: "hash-2",
      },
      {
        kind: "defer_absence",
        externalId: "ext-1",
        sourceUri: "drive://vault/one.md",
        contentHash: "hash-1",
      },
    ]);
    expect(plan.counts).toEqual({
      recorded: 1,
      updated: 0,
      moved: 0,
      withdrawn: 0,
      deferred: 1,
      unchanged: 0,
    });
  });

  test("does not mark inferred deletion blocked when an incomplete sweep has no unseen prior items", () => {
    const prior = [item("ext-1", "drive://vault/one.md", "hash-1", "rev-1")];
    const plan = reconcileConnectorSweepConservative({
      prior,
      observed: [item("ext-1", "drive://vault/one.md", "hash-1", "rev-1")],
      sweepStatus: "partial",
    });

    expect(plan.completeSweep).toBe(false);
    expect(plan.inferredDeletionBlocked).toBe(false);
    expect(plan.counts.deferred).toBe(0);
    expect(plan.counts.withdrawn).toBe(0);
  });

  test("reports exact counts across a mixed complete sweep", () => {
    const prior = [
      item("ext-unchanged", "drive://vault/unchanged.md", "hash-u", "rev-1"),
      item("ext-updated", "drive://vault/updated.md", "hash-u1", "rev-1"),
      item("ext-moved", "drive://vault/moved.md", "hash-m", "rev-1"),
      item("ext-moved-content", "drive://vault/moved-content.md", "hash-m1", "rev-1"),
      item("ext-renamed", "drive://vault/renamed.md", "hash-r", "rev-1"),
      item("ext-withdrawn", "drive://vault/withdrawn.md", "hash-w", "rev-1"),
    ];
    const plan = reconcileConnectorSweepConservative({
      prior,
      observed: [
        item("ext-unchanged", "drive://vault/unchanged.md", "hash-u", "rev-1"),
        item("ext-updated", "drive://vault/updated.md", "hash-u2", "rev-2"),
        item("ext-moved", "drive://archive/moved.md", "hash-m", "rev-1"),
        item(
          "ext-moved-content",
          "drive://archive/moved-content.md",
          "hash-m2",
          "rev-2",
        ),
        item("ext-renamed-new", "drive://archive/renamed.md", "hash-r", "rev-1"),
        item("ext-recorded", "drive://vault/recorded.md", "hash-new", "rev-1"),
      ],
      sweepStatus: "complete",
    });

    expect(plan.completeSweep).toBe(true);
    expect(plan.inferredDeletionBlocked).toBe(false);
    expect(plan.counts).toEqual({
      recorded: 1,
      updated: 1,
      moved: 3,
      withdrawn: 1,
      deferred: 0,
      unchanged: 1,
    });
    expect(plan.actions).toHaveLength(7);
    expect(plan.actions.filter((action) => action.kind === "record")).toHaveLength(1);
    expect(plan.actions.filter((action) => action.kind === "update")).toHaveLength(1);
    expect(plan.actions.filter((action) => action.kind === "supersede_move")).toHaveLength(3);
    expect(plan.actions.filter((action) => action.kind === "withdraw")).toHaveLength(1);
    expect(plan.actions.filter((action) => action.kind === "unchanged")).toHaveLength(1);
  });

  test("does not mutate input arrays or items", () => {
    const prior = [item("ext-1", "drive://vault/one.md", "hash-1", "rev-1")];
    const observed = [
      item("ext-1", "drive://archive/one.md", "hash-1", "rev-1"),
    ];
    const priorSnapshot = structuredClone(prior);
    const observedSnapshot = structuredClone(observed);

    reconcileConnectorSweepConservative({
      prior,
      observed,
      sweepStatus: "complete",
    });

    expect(prior).toEqual(priorSnapshot);
    expect(observed).toEqual(observedSnapshot);
  });
});
