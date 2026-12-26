/**
 * Read-only living-block recall projection.
 *
 * Projects stored living blocks against live support liveness, value
 * tombstones and active overlays without ever writing to storage. Precedence
 * is fixed so a deleted value can never be resurrected by an overlay:
 *
 * 1. Value tombstones win first: any normalized value key blocked by an
 *    OB-09 tombstone marks the block `tombstone_blocked` with no text.
 * 2. Support liveness: a block with no supports, or any inactive support, is
 *    immediately `withheld_pending_repair` regardless of `repairPaused`.
 * 3. The highest-sequence active same-scope overlay targeting the block may
 *    soft-invalidate it (`soft_invalidated`, no text) or soft-edit its
 *    displayed text (`active`, overlay text applied).
 * 4. Otherwise the stored block is served byte-identically as `active`.
 *
 * Independent blocks stay active even while other blocks are withheld or
 * blocked. Pure read-only: zero storage writes, zero model calls.
 */

export const P74_LIVING_RECALL_SCHEMA = "cortex/p74-living-recall@1" as const;

export interface StoredLivingBlockInput {
  blockId: string;
  scopeId: string;
  slug: string;
  heading: string;
  text: string;
  supportIds: readonly string[];
  normalizedValueKeys?: readonly string[];
  updatedAt: number;
}

export interface LivingOverlayInput {
  targetId: string;
  scopeId: string;
  kind: "soft_edit" | "soft_invalidate";
  displayText?: string;
  sequence: number;
  active: boolean;
}

export interface LiveSupportLookup {
  isSupportActive(id: string, scopeId: string): boolean;
  isValueTombstoned(normalizedKey: string, scopeId: string): boolean;
}

export interface ProjectedLivingBlock {
  blockId: string;
  scopeId: string;
  slug: string;
  heading: string;
  status: "active" | "withheld_pending_repair" | "tombstone_blocked" | "soft_invalidated";
  text: string | null;
  supportIds: string[];
  invalidatedSupportIds: string[];
  repairPaused: boolean;
  overlayApplied: boolean;
}

export interface LivingRecallProjection {
  schema: typeof P74_LIVING_RECALL_SCHEMA;
  activeBlocks: ProjectedLivingBlock[];
  withheldBlocks: ProjectedLivingBlock[];
  blockedBlocks: ProjectedLivingBlock[];
  wroteToStorage: false;
}

function selectOverlay(
  overlays: readonly LivingOverlayInput[],
  block: StoredLivingBlockInput,
): LivingOverlayInput | undefined {
  let best: LivingOverlayInput | undefined;
  for (const overlay of overlays) {
    if (overlay.active !== true) continue;
    if (overlay.scopeId !== block.scopeId) continue;
    if (overlay.targetId !== block.blockId) continue;
    if (best === undefined) {
      best = overlay;
      continue;
    }
    if (overlay.sequence > best.sequence) {
      best = overlay;
      continue;
    }
    if (
      overlay.sequence === best.sequence &&
      overlay.kind === "soft_invalidate" &&
      best.kind !== "soft_invalidate"
    ) {
      best = overlay;
    }
  }
  return best;
}

/**
 * Project stored living blocks read-only into active, withheld and blocked
 * groups. Never writes to storage.
 */
export function projectLivingBlocksReadOnly(
  blocks: readonly StoredLivingBlockInput[],
  overlays: readonly LivingOverlayInput[],
  lookup: LiveSupportLookup,
  options: { repairPaused: boolean },
): LivingRecallProjection {
  const repairPaused = options.repairPaused === true;
  const activeBlocks: ProjectedLivingBlock[] = [];
  const withheldBlocks: ProjectedLivingBlock[] = [];
  const blockedBlocks: ProjectedLivingBlock[] = [];

  for (const block of blocks) {
    const base = {
      blockId: block.blockId,
      scopeId: block.scopeId,
      slug: block.slug,
      heading: block.heading,
      supportIds: [...block.supportIds],
      repairPaused,
    };

    // 1. OB-09 tombstones take precedence over every support or overlay state.
    const tombstoned = (block.normalizedValueKeys ?? []).some((key) =>
      lookup.isValueTombstoned(key, block.scopeId),
    );
    if (tombstoned) {
      blockedBlocks.push({
        ...base,
        status: "tombstone_blocked",
        text: null,
        invalidatedSupportIds: [],
        overlayApplied: false,
      });
      continue;
    }

    // 2. Support liveness: empty or partially invalidated support withholds
    // immediately, even while background repair is paused.
    const invalidatedSupportIds = block.supportIds.filter(
      (id) => !lookup.isSupportActive(id, block.scopeId),
    );
    if (block.supportIds.length === 0 || invalidatedSupportIds.length > 0) {
      withheldBlocks.push({
        ...base,
        status: "withheld_pending_repair",
        text: null,
        invalidatedSupportIds,
        overlayApplied: false,
      });
      continue;
    }

    // 3. Active same-scope overlay with the highest sequence.
    const overlay = selectOverlay(overlays, block);
    if (overlay !== undefined && overlay.kind === "soft_invalidate") {
      blockedBlocks.push({
        ...base,
        status: "soft_invalidated",
        text: null,
        invalidatedSupportIds,
        overlayApplied: true,
      });
      continue;
    }
    if (
      overlay !== undefined &&
      overlay.kind === "soft_edit" &&
      typeof overlay.displayText === "string"
    ) {
      activeBlocks.push({
        ...base,
        status: "active",
        text: overlay.displayText,
        invalidatedSupportIds,
        overlayApplied: true,
      });
      continue;
    }

    // 4. Unmodified independent block: served byte-identically.
    activeBlocks.push({
      ...base,
      status: "active",
      text: block.text,
      invalidatedSupportIds,
      overlayApplied: false,
    });
  }

  return {
    schema: P74_LIVING_RECALL_SCHEMA,
    activeBlocks,
    withheldBlocks,
    blockedBlocks,
    wroteToStorage: false,
  };
}
