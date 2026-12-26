/**
 * Independent negative/failure controls for p74-living-recall.
 *
 * These tests exercise only the frozen consumer contract:
 *   - a value-tombstoned block is always tombstone_blocked with null text,
 *     even when an active same-scope soft_edit overlay would otherwise display
 *     text and every support id still looks active (no resurrection);
 *   - a block with empty supportIds is withheld_pending_repair with null text;
 *   - an active same-scope soft_invalidate overlay hides the block with
 *     soft_invalidated status and null text, while cross-scope overlays
 *     (both soft_invalidate and soft_edit) are ignored.
 */

import { describe, expect, test } from "bun:test";

import {
  P74_LIVING_RECALL_SCHEMA,
  projectLivingBlocksReadOnly,
  type LiveSupportLookup,
  type LivingOverlayInput,
  type LivingRecallProjection,
  type ProjectedLivingBlock,
  type StoredLivingBlockInput,
} from "../src/p74-living-recall.ts";

const SCOPE_A = "scope-alpha";
const SCOPE_B = "scope-beta";

function makeLookup(options: {
  readonly inactiveSupportIds?: readonly string[];
  readonly tombstonedKeys?: readonly string[];
} = {}): LiveSupportLookup {
  const inactive = new Set(options.inactiveSupportIds ?? []);
  const tombstoned = new Set(options.tombstonedKeys ?? []);
  return {
    isSupportActive(id, scopeId) {
      void scopeId;
      return !inactive.has(id);
    },
    isValueTombstoned(normalizedKey, scopeId) {
      void scopeId;
      return tombstoned.has(normalizedKey);
    },
  };
}

function projectedBlocks(projection: LivingRecallProjection): ProjectedLivingBlock[] {
  return [
    ...projection.activeBlocks,
    ...projection.withheldBlocks,
    ...projection.blockedBlocks,
  ];
}

function findBlock(blocks: readonly ProjectedLivingBlock[], blockId: string): ProjectedLivingBlock {
  const matches = blocks.filter((block) => block.blockId === blockId);
  expect(matches).toHaveLength(1);
  return matches[0]!;
}

describe("p74-living-recall negative controls", () => {
  test("value-tombstoned block is always tombstone_blocked even with an active soft_edit overlay and active supports", () => {
    const block: StoredLivingBlockInput = {
      blockId: "block:tombstoned-profile",
      scopeId: SCOPE_A,
      slug: "profile",
      heading: "Profile",
      text: "Alice's deleted email is alice@example.com.",
      supportIds: ["ev-profile-1", "ev-profile-2"],
      normalizedValueKeys: ["email:alice@example.com"],
      updatedAt: 100,
    };
    const overlays: LivingOverlayInput[] = [
      {
        targetId: block.blockId,
        scopeId: SCOPE_A,
        kind: "soft_edit",
        displayText: "Alice's resurrected email is alice@example.com.",
        sequence: 7,
        active: true,
      },
    ];
    const lookup = makeLookup({
      tombstonedKeys: ["email:alice@example.com"],
    });

    const projection = projectLivingBlocksReadOnly([block], overlays, lookup, {
      repairPaused: false,
    });

    expect(P74_LIVING_RECALL_SCHEMA).toBe("cortex/p74-living-recall@1");
    expect(projection.schema).toBe(P74_LIVING_RECALL_SCHEMA);
    expect(projection.wroteToStorage).toBe(false);

    const blocked = projection.blockedBlocks.filter((entry) => entry.blockId === block.blockId);
    expect(blocked).toHaveLength(1);
    expect(blocked[0]!.status).toBe("tombstone_blocked");
    expect(blocked[0]!.text).toBeNull();

    expect(projection.activeBlocks.some((entry) => entry.blockId === block.blockId)).toBe(false);
    expect(projection.withheldBlocks.some((entry) => entry.blockId === block.blockId)).toBe(false);

    const all = projectedBlocks(projection).filter((entry) => entry.blockId === block.blockId);
    expect(all).toHaveLength(1);
    expect(all[0]!.text).toBeNull();
    expect(all[0]!.text ?? "").not.toContain("resurrected");
  });

  test("block with empty supportIds is withheld_pending_repair with null text", () => {
    const block: StoredLivingBlockInput = {
      blockId: "block:unsupported",
      scopeId: SCOPE_A,
      slug: "notes",
      heading: "Notes",
      text: "Claim with no remaining supporting evidence.",
      supportIds: [],
      normalizedValueKeys: ["note:unsupported"],
      updatedAt: 200,
    };

    const projection = projectLivingBlocksReadOnly(
      [block],
      [],
      makeLookup(),
      { repairPaused: false },
    );

    const withheld = projection.withheldBlocks.filter((entry) => entry.blockId === block.blockId);
    expect(withheld).toHaveLength(1);
    expect(withheld[0]!.status).toBe("withheld_pending_repair");
    expect(withheld[0]!.text).toBeNull();

    expect(projection.activeBlocks.some((entry) => entry.blockId === block.blockId)).toBe(false);
    expect(projection.blockedBlocks.some((entry) => entry.blockId === block.blockId)).toBe(false);

    const all = projectedBlocks(projection).filter((entry) => entry.blockId === block.blockId);
    expect(all).toHaveLength(1);
    expect(all[0]!.text).toBeNull();
  });

  test("same-scope soft_invalidate overlay hides the block with soft_invalidated and null text", () => {
    const block: StoredLivingBlockInput = {
      blockId: "block:soft-invalidated",
      scopeId: SCOPE_A,
      slug: "pricing",
      heading: "Pricing",
      text: "A seat costs $20 per month.",
      supportIds: ["ev-price-1"],
      normalizedValueKeys: ["price:seat"],
      updatedAt: 300,
    };
    const overlays: LivingOverlayInput[] = [
      {
        targetId: block.blockId,
        scopeId: SCOPE_A,
        kind: "soft_invalidate",
        sequence: 4,
        active: true,
      },
    ];

    const projection = projectLivingBlocksReadOnly(
      [block],
      overlays,
      makeLookup(),
      { repairPaused: false },
    );

    expect(projection.activeBlocks.some((entry) => entry.blockId === block.blockId)).toBe(false);

    const hidden = findBlock(
      [...projection.blockedBlocks, ...projection.withheldBlocks],
      block.blockId,
    );
    expect(hidden.status).toBe("soft_invalidated");
    expect(hidden.text).toBeNull();

    const all = projectedBlocks(projection).filter((entry) => entry.blockId === block.blockId);
    expect(all).toHaveLength(1);
    expect(all[0]!.status).toBe("soft_invalidated");
    expect(all[0]!.text).toBeNull();
  });

  test("cross-scope soft_invalidate and soft_edit overlays are ignored", () => {
    const invalidatedBlock: StoredLivingBlockInput = {
      blockId: "block:cross-invalidate",
      scopeId: SCOPE_A,
      slug: "cross-invalidate",
      heading: "Cross invalidate",
      text: "Keep me visible in scope alpha.",
      supportIds: ["ev-cross-1"],
      normalizedValueKeys: ["cross:invalidate"],
      updatedAt: 400,
    };
    const editedBlock: StoredLivingBlockInput = {
      blockId: "block:cross-edit",
      scopeId: SCOPE_A,
      slug: "cross-edit",
      heading: "Cross edit",
      text: "Original scope alpha text.",
      supportIds: ["ev-cross-2"],
      normalizedValueKeys: ["cross:edit"],
      updatedAt: 401,
    };
    const overlays: LivingOverlayInput[] = [
      {
        targetId: invalidatedBlock.blockId,
        scopeId: SCOPE_B,
        kind: "soft_invalidate",
        sequence: 9,
        active: true,
      },
      {
        targetId: editedBlock.blockId,
        scopeId: SCOPE_B,
        kind: "soft_edit",
        displayText: "Foreign scope beta replacement text.",
        sequence: 10,
        active: true,
      },
    ];

    const projection = projectLivingBlocksReadOnly(
      [invalidatedBlock, editedBlock],
      overlays,
      makeLookup(),
      { repairPaused: false },
    );

    const activeInvalidated = findBlock(projection.activeBlocks, invalidatedBlock.blockId);
    expect(activeInvalidated.status).toBe("active");
    expect(activeInvalidated.text).toBe(invalidatedBlock.text);
    expect(activeInvalidated.overlayApplied).toBe(false);

    const activeEdited = findBlock(projection.activeBlocks, editedBlock.blockId);
    expect(activeEdited.status).toBe("active");
    expect(activeEdited.text).toBe(editedBlock.text);
    expect(activeEdited.overlayApplied).toBe(false);

    for (const block of [invalidatedBlock, editedBlock]) {
      expect(projection.withheldBlocks.some((entry) => entry.blockId === block.blockId)).toBe(false);
      expect(projection.blockedBlocks.some((entry) => entry.blockId === block.blockId)).toBe(false);
    }

    const surfacedTexts = projectedBlocks(projection).map((entry) => entry.text ?? "");
    expect(surfacedTexts.join("\n")).not.toContain("Foreign scope beta replacement text.");
  });
});
