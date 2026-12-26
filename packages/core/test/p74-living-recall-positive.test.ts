/**
 * Wave 74 — living recall positive control.
 *
 * Independent consumer assertions from the frozen p74-living-recall contract:
 *  - withdrawn support with repair paused withholds only the dependent block,
 *    leaving independent blocks active and untouched without storage writes;
 *  - a valid soft_edit overlay projects displayText, choosing the highest
 *    active sequence number.
 */

import { describe, expect, test } from "bun:test";

import {
  P74_LIVING_RECALL_SCHEMA,
  projectLivingBlocksReadOnly,
  type LiveSupportLookup,
  type LivingOverlayInput,
  type StoredLivingBlockInput,
} from "../src/p74-living-recall.ts";

function lookupFor(
  activeSupports: ReadonlySet<string>,
  tombstonedValues: ReadonlySet<string> = new Set(),
): LiveSupportLookup {
  return {
    isSupportActive(id: string, scopeId: string): boolean {
      return activeSupports.has(`${scopeId}:${id}`);
    },
    isValueTombstoned(normalizedKey: string, scopeId: string): boolean {
      return tombstonedValues.has(`${scopeId}:${normalizedKey}`);
    },
  };
}

describe("p74-living-recall positive controls", () => {
  test("withdrawing billing support while repair is paused withholds billing and preserves refunds", () => {
    const scopeId = "scope-billing";
    const billingText = "Invoices are issued on the first business day of each month.";
    const refundsText = "Refunds are issued within fourteen days of approval.";

    const blocks: readonly StoredLivingBlockInput[] = [
      {
        blockId: "blk_billing",
        scopeId,
        slug: "billing",
        heading: "Billing",
        text: billingText,
        supportIds: ["ev_e1", "ev_e2"],
        updatedAt: 1000,
      },
      {
        blockId: "blk_refunds",
        scopeId,
        slug: "refunds",
        heading: "Refunds",
        text: refundsText,
        supportIds: ["ev_e3"],
        updatedAt: 2000,
      },
    ];

    // ev_e2 has been retracted; ev_e1 and ev_e3 remain live.
    const lookup = lookupFor(new Set([`${scopeId}:ev_e1`, `${scopeId}:ev_e3`]));

    const projection = projectLivingBlocksReadOnly(blocks, [], lookup, {
      repairPaused: true,
    });

    expect(projection.schema).toBe(P74_LIVING_RECALL_SCHEMA);
    expect(projection.wroteToStorage).toBe(false);
    expect(projection.blockedBlocks).toEqual([]);
    expect(projection.activeBlocks).toHaveLength(1);
    expect(projection.withheldBlocks).toHaveLength(1);

    const withheldBilling = projection.withheldBlocks[0]!;
    expect(withheldBilling).toEqual({
      blockId: "blk_billing",
      scopeId,
      slug: "billing",
      heading: "Billing",
      status: "withheld_pending_repair",
      text: null,
      supportIds: ["ev_e1", "ev_e2"],
      invalidatedSupportIds: ["ev_e2"],
      repairPaused: true,
      overlayApplied: false,
    });

    const activeRefunds = projection.activeBlocks[0]!;
    expect(activeRefunds).toEqual({
      blockId: "blk_refunds",
      scopeId,
      slug: "refunds",
      heading: "Refunds",
      status: "active",
      text: refundsText,
      supportIds: ["ev_e3"],
      invalidatedSupportIds: [],
      repairPaused: true,
      overlayApplied: false,
    });
    // The independent block's stored payload is preserved verbatim.
    expect(activeRefunds.text).toBe(blocks[1]!.text);
    expect(activeRefunds.heading).toBe(blocks[1]!.heading);
    expect(activeRefunds.slug).toBe(blocks[1]!.slug);
    expect(projection.activeBlocks.some((b) => b.blockId === "blk_billing")).toBe(false);
  });

  test("a valid soft_edit overlay applies displayText from the highest active sequence", () => {
    const scopeId = "scope-shipping";
    const storedText = "Shipping takes five business days.";

    const blocks: readonly StoredLivingBlockInput[] = [
      {
        blockId: "blk_shipping",
        scopeId,
        slug: "shipping",
        heading: "Shipping",
        text: storedText,
        supportIds: ["ev_e5"],
        updatedAt: 3000,
      },
    ];

    const overlays: readonly LivingOverlayInput[] = [
      {
        targetId: "blk_shipping",
        scopeId,
        kind: "soft_edit",
        displayText: "Shipping takes two business days.",
        sequence: 2,
        active: true,
      },
      {
        targetId: "blk_shipping",
        scopeId,
        kind: "soft_edit",
        displayText: "Shipping takes three business days.",
        sequence: 7,
        active: true,
      },
      {
        targetId: "blk_other",
        scopeId,
        kind: "soft_edit",
        displayText: "Unrelated block edit.",
        sequence: 99,
        active: true,
      },
    ];

    const lookup = lookupFor(new Set([`${scopeId}:ev_e5`]));

    const projection = projectLivingBlocksReadOnly(blocks, overlays, lookup, {
      repairPaused: false,
    });

    expect(projection.schema).toBe(P74_LIVING_RECALL_SCHEMA);
    expect(projection.wroteToStorage).toBe(false);
    expect(projection.activeBlocks).toHaveLength(1);
    expect(projection.withheldBlocks).toEqual([]);
    expect(projection.blockedBlocks).toEqual([]);

    const projected = projection.activeBlocks[0]!;
    expect(projected).toEqual({
      blockId: "blk_shipping",
      scopeId,
      slug: "shipping",
      heading: "Shipping",
      status: "active",
      text: "Shipping takes three business days.",
      supportIds: ["ev_e5"],
      invalidatedSupportIds: [],
      repairPaused: false,
      overlayApplied: true,
    });
    expect(projected.text).not.toBe(storedText);
  });
});
