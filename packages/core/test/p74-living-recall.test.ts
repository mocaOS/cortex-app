import { describe, expect, test } from "bun:test";
import {
  P74_LIVING_RECALL_SCHEMA,
  projectLivingBlocksReadOnly,
  type LiveSupportLookup,
  type LivingOverlayInput,
  type StoredLivingBlockInput,
} from "../src/p74-living-recall.ts";

function makeLookup(input: {
  activeSupports?: readonly string[];
  inactiveSupports?: readonly string[];
  tombstonedValues?: readonly string[];
}): LiveSupportLookup {
  const active = new Set(input.activeSupports ?? []);
  const inactive = new Set(input.inactiveSupports ?? []);
  const tombstones = new Set(input.tombstonedValues ?? []);
  return {
    isSupportActive(id: string, _scopeId: string): boolean {
      if (active.has(id)) return true;
      if (inactive.has(id)) return false;
      return false;
    },
    isValueTombstoned(normalizedKey: string, _scopeId: string): boolean {
      return tombstones.has(normalizedKey);
    },
  };
}

function block(overrides: Partial<StoredLivingBlockInput> = {}): StoredLivingBlockInput {
  return {
    blockId: "block:alpha",
    scopeId: "scope:team",
    slug: "alpha",
    heading: "Alpha",
    text: "Alpha stored body.",
    supportIds: ["ev:1"],
    updatedAt: 1700000000000,
    ...overrides,
  };
}

describe("projectLivingBlocksReadOnly", () => {
  test("serves an unmodified block with active supports byte-identically", () => {
    const stored = block();
    const lookup = makeLookup({ activeSupports: ["ev:1"] });
    const projection = projectLivingBlocksReadOnly([stored], [], lookup, {
      repairPaused: false,
    });

    expect(projection.schema).toBe(P74_LIVING_RECALL_SCHEMA);
    expect(projection.wroteToStorage).toBe(false);
    expect(projection.withheldBlocks).toEqual([]);
    expect(projection.blockedBlocks).toEqual([]);
    expect(projection.activeBlocks).toEqual([
      {
        blockId: "block:alpha",
        scopeId: "scope:team",
        slug: "alpha",
        heading: "Alpha",
        status: "active",
        text: stored.text,
        supportIds: ["ev:1"],
        invalidatedSupportIds: [],
        repairPaused: false,
        overlayApplied: false,
      },
    ]);
  });

  test("withholds blocks with no supports or any inactive support even when repair is paused", () => {
    const emptySupports = block({
      blockId: "block:empty",
      supportIds: [],
    });
    const staleSupport = block({
      blockId: "block:stale",
      text: "Stale body.",
      supportIds: ["ev:1", "ev:2"],
    });
    const lookup = makeLookup({ activeSupports: ["ev:1"], inactiveSupports: ["ev:2"] });

    for (const repairPaused of [false, true]) {
      const projection = projectLivingBlocksReadOnly(
        [emptySupports, staleSupport],
        [],
        lookup,
        { repairPaused },
      );

      expect(projection.activeBlocks).toEqual([]);
      expect(projection.blockedBlocks).toEqual([]);
      expect(projection.withheldBlocks).toHaveLength(2);
      expect(projection.withheldBlocks[0]).toMatchObject({
        blockId: "block:empty",
        status: "withheld_pending_repair",
        text: null,
        supportIds: [],
        invalidatedSupportIds: [],
        repairPaused,
        overlayApplied: false,
      });
      expect(projection.withheldBlocks[1]).toMatchObject({
        blockId: "block:stale",
        status: "withheld_pending_repair",
        text: null,
        supportIds: ["ev:1", "ev:2"],
        invalidatedSupportIds: ["ev:2"],
        repairPaused,
        overlayApplied: false,
      });
    }
  });

  test("OB-09 tombstones win first over active overlays and support state", () => {
    const tombstoned = block({
      blockId: "block:deleted",
      normalizedValueKeys: ["email:alice@example.org"],
      supportIds: ["ev:1"],
    });
    const lookup = makeLookup({
      activeSupports: ["ev:1"],
      inactiveSupports: ["ev:2"],
      tombstonedValues: ["email:alice@example.org"],
    });
    const overlays: LivingOverlayInput[] = [
      {
        targetId: "block:deleted",
        scopeId: "scope:team",
        kind: "soft_edit",
        displayText: "Resurrected by archive import",
        sequence: 99,
        active: true,
      },
    ];

    const projection = projectLivingBlocksReadOnly([tombstoned], overlays, lookup, {
      repairPaused: true,
    });

    expect(projection.activeBlocks).toEqual([]);
    expect(projection.withheldBlocks).toEqual([]);
    expect(projection.blockedBlocks).toEqual([
      {
        blockId: "block:deleted",
        scopeId: "scope:team",
        slug: "alpha",
        heading: "Alpha",
        status: "tombstone_blocked",
        text: null,
        supportIds: ["ev:1"],
        invalidatedSupportIds: [],
        repairPaused: true,
        overlayApplied: false,
      },
    ]);
  });

  test("tombstone blocks a block with inactive supports as tombstone_blocked, not withheld", () => {
    const tombstoned = block({
      normalizedValueKeys: ["phone:+15550100"],
      supportIds: ["ev:missing"],
    });
    const lookup = makeLookup({
      inactiveSupports: ["ev:missing"],
      tombstonedValues: ["phone:+15550100"],
    });

    const projection = projectLivingBlocksReadOnly([tombstoned], [], lookup, {
      repairPaused: false,
    });

    expect(projection.withheldBlocks).toEqual([]);
    expect(projection.blockedBlocks).toHaveLength(1);
    expect(projection.blockedBlocks[0]?.status).toBe("tombstone_blocked");
    expect(projection.blockedBlocks[0]?.text).toBeNull();
  });

  test("soft_invalidate overlay blocks the block without text", () => {
    const stored = block();
    const lookup = makeLookup({ activeSupports: ["ev:1"] });
    const overlays: LivingOverlayInput[] = [
      {
        targetId: "block:alpha",
        scopeId: "scope:team",
        kind: "soft_invalidate",
        sequence: 2,
        active: true,
      },
    ];

    const projection = projectLivingBlocksReadOnly([stored], overlays, lookup, {
      repairPaused: false,
    });

    expect(projection.activeBlocks).toEqual([]);
    expect(projection.withheldBlocks).toEqual([]);
    expect(projection.blockedBlocks).toHaveLength(1);
    expect(projection.blockedBlocks[0]).toMatchObject({
      blockId: "block:alpha",
      status: "soft_invalidated",
      text: null,
      overlayApplied: true,
    });
  });

  test("soft_edit overlay replaces displayed text only for active, live blocks", () => {
    const stored = block();
    const lookup = makeLookup({ activeSupports: ["ev:1"] });
    const overlays: LivingOverlayInput[] = [
      {
        targetId: "block:alpha",
        scopeId: "scope:team",
        kind: "soft_edit",
        displayText: "Edited display text.",
        sequence: 4,
        active: true,
      },
    ];

    const projection = projectLivingBlocksReadOnly([stored], overlays, lookup, {
      repairPaused: false,
    });

    expect(projection.activeBlocks).toHaveLength(1);
    expect(projection.activeBlocks[0]).toMatchObject({
      status: "active",
      text: "Edited display text.",
      overlayApplied: true,
    });
    expect(stored.text).toBe("Alpha stored body.");
  });

  test("soft_edit overlay does not resurrect a block with inactive support", () => {
    const stored = block({ supportIds: ["ev:gone"] });
    const lookup = makeLookup({ inactiveSupports: ["ev:gone"] });
    const overlays: LivingOverlayInput[] = [
      {
        targetId: "block:alpha",
        scopeId: "scope:team",
        kind: "soft_edit",
        displayText: "Edited display text.",
        sequence: 4,
        active: true,
      },
    ];

    const projection = projectLivingBlocksReadOnly([stored], overlays, lookup, {
      repairPaused: true,
    });

    expect(projection.activeBlocks).toEqual([]);
    expect(projection.withheldBlocks).toHaveLength(1);
    expect(projection.withheldBlocks[0]).toMatchObject({
      status: "withheld_pending_repair",
      text: null,
      overlayApplied: false,
    });
  });

  test("highest-sequence active same-scope overlay wins; inactive, other-scope and lower-sequence overlays are ignored", () => {
    const stored = block();
    const lookup = makeLookup({ activeSupports: ["ev:1"] });
    const overlays: LivingOverlayInput[] = [
      {
        targetId: "block:alpha",
        scopeId: "scope:team",
        kind: "soft_edit",
        displayText: "Older edit",
        sequence: 1,
        active: true,
      },
      {
        targetId: "block:alpha",
        scopeId: "scope:team",
        kind: "soft_edit",
        displayText: "Newer edit",
        sequence: 5,
        active: true,
      },
      {
        targetId: "block:alpha",
        scopeId: "scope:team",
        kind: "soft_invalidate",
        sequence: 9,
        active: false,
      },
      {
        targetId: "block:alpha",
        scopeId: "scope:other",
        kind: "soft_invalidate",
        sequence: 10,
        active: true,
      },
    ];

    const projection = projectLivingBlocksReadOnly([stored], overlays, lookup, {
      repairPaused: false,
    });

    expect(projection.activeBlocks).toHaveLength(1);
    expect(projection.activeBlocks[0]).toMatchObject({
      status: "active",
      text: "Newer edit",
      overlayApplied: true,
    });
  });

  test("a higher-sequence soft_invalidate overrides an older soft_edit", () => {
    const stored = block();
    const lookup = makeLookup({ activeSupports: ["ev:1"] });
    const overlays: LivingOverlayInput[] = [
      {
        targetId: "block:alpha",
        scopeId: "scope:team",
        kind: "soft_edit",
        displayText: "Edit",
        sequence: 2,
        active: true,
      },
      {
        targetId: "block:alpha",
        scopeId: "scope:team",
        kind: "soft_invalidate",
        sequence: 3,
        active: true,
      },
    ];

    const projection = projectLivingBlocksReadOnly([stored], overlays, lookup, {
      repairPaused: false,
    });

    expect(projection.activeBlocks).toEqual([]);
    expect(projection.blockedBlocks).toHaveLength(1);
    expect(projection.blockedBlocks[0]?.status).toBe("soft_invalidated");
  });

  test("a soft_edit overlay without displayText leaves the stored text active", () => {
    const stored = block();
    const lookup = makeLookup({ activeSupports: ["ev:1"] });
    const overlays: LivingOverlayInput[] = [
      {
        targetId: "block:alpha",
        scopeId: "scope:team",
        kind: "soft_edit",
        sequence: 2,
        active: true,
      },
    ];

    const projection = projectLivingBlocksReadOnly([stored], overlays, lookup, {
      repairPaused: false,
    });

    expect(projection.activeBlocks).toHaveLength(1);
    expect(projection.activeBlocks[0]).toMatchObject({
      status: "active",
      text: stored.text,
      overlayApplied: false,
    });
  });

  test("preserves independent blocks alongside withheld and blocked blocks", () => {
    const blocks: StoredLivingBlockInput[] = [
      block({
        blockId: "block:active",
        slug: "active",
        heading: "Active",
        text: "Active body.",
        supportIds: ["ev:1"],
      }),
      block({
        blockId: "block:stale",
        slug: "stale",
        heading: "Stale",
        text: "Stale body.",
        supportIds: ["ev:2"],
      }),
      block({
        blockId: "block:deleted",
        slug: "deleted",
        heading: "Deleted",
        text: "Deleted body.",
        supportIds: ["ev:1"],
        normalizedValueKeys: ["value:deleted"],
      }),
    ];
    const lookup = makeLookup({
      activeSupports: ["ev:1"],
      inactiveSupports: ["ev:2"],
      tombstonedValues: ["value:deleted"],
    });
    const overlays: LivingOverlayInput[] = [
      {
        targetId: "block:stale",
        scopeId: "scope:team",
        kind: "soft_edit",
        displayText: "Should not appear",
        sequence: 1,
        active: true,
      },
    ];

    const projection = projectLivingBlocksReadOnly(blocks, overlays, lookup, {
      repairPaused: true,
    });

    expect(projection.wroteToStorage).toBe(false);
    expect(projection.activeBlocks.map((b) => [b.blockId, b.text, b.repairPaused])).toEqual([
      ["block:active", "Active body.", true],
    ]);
    expect(projection.withheldBlocks.map((b) => b.blockId)).toEqual(["block:stale"]);
    expect(projection.blockedBlocks.map((b) => b.blockId)).toEqual(["block:deleted"]);
  });

  test("is pure read-only over its inputs and lookup calls use block scope", () => {
    const stored = block({
      blockId: "block:alpha",
      normalizedValueKeys: ["key:a", "key:b"],
      supportIds: ["ev:1", "ev:2"],
    });
    const overlays: LivingOverlayInput[] = [
      {
        targetId: "block:alpha",
        scopeId: "scope:team",
        kind: "soft_edit",
        displayText: "Edited",
        sequence: 1,
        active: true,
      },
    ];
    const snapshot = JSON.stringify({ stored, overlays });
    const supportChecks: Array<[string, string]> = [];
    const tombstoneChecks: Array<[string, string]> = [];
    const lookup: LiveSupportLookup = {
      isSupportActive(id: string, scopeId: string): boolean {
        supportChecks.push([id, scopeId]);
        return true;
      },
      isValueTombstoned(key: string, scopeId: string): boolean {
        tombstoneChecks.push([key, scopeId]);
        return false;
      },
    };

    const projection = projectLivingBlocksReadOnly([stored], overlays, lookup, {
      repairPaused: false,
    });

    expect(projection.activeBlocks[0]?.text).toBe("Edited");
    expect(supportChecks).toEqual([
      ["ev:1", "scope:team"],
      ["ev:2", "scope:team"],
    ]);
    expect(tombstoneChecks).toEqual([
      ["key:a", "scope:team"],
      ["key:b", "scope:team"],
    ]);
    expect(JSON.stringify({ stored, overlays })).toBe(snapshot);
  });
});
