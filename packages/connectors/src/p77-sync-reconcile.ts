/**
 * Conservative connector sweep reconciliation.
 *
 * `reconcileConnectorSweepConservative` compares the prior watermark against
 * the items observed by one connector sweep:
 *
 * - Stable `externalId` is the primary identity match.
 * - A unique `contentHash` match is the fallback for a verified rename when
 *   the provider changed the external identity but kept the exact content.
 * - A source URI change emits `supersede_move` with `priorSourceUri`, keeping
 *   the moved document's identity and emitting no tombstone.
 * - Unseen prior items are withdrawn only after a complete, untruncated sweep.
 *   Any partial, aborted, revoked, errored or truncated sweep defers absence
 *   and blocks inferred deletion (`inferredDeletionBlocked: true`).
 */

export const P77_SYNC_RECONCILE_SCHEMA =
  "cortex/p77-sync-reconcile@1" as const;

export type ConservativeSweepStatus =
  | "complete"
  | "partial"
  | "aborted"
  | "auth_revoked"
  | "error";

export interface SyncObservedItem {
  externalId: string;
  sourceUri: string;
  contentHash: string;
  revision?: string;
}

export interface SyncReconcileAction {
  kind:
    | "record"
    | "update"
    | "supersede_move"
    | "withdraw"
    | "defer_absence"
    | "unchanged";
  externalId: string;
  sourceUri: string;
  priorSourceUri?: string;
  contentHash: string;
}

export interface SyncReconcilePlan {
  schema: typeof P77_SYNC_RECONCILE_SCHEMA;
  completeSweep: boolean;
  enumerationComplete: boolean;
  truncated: boolean;
  inferredDeletionBlocked: boolean;
  actions: SyncReconcileAction[];
  counts: {
    recorded: number;
    updated: number;
    moved: number;
    withdrawn: number;
    deferred: number;
    unchanged: number;
  };
}

const CONSERVATIVE_SWEEP_STATUSES: readonly ConservativeSweepStatus[] = [
  "complete",
  "partial",
  "aborted",
  "auth_revoked",
  "error",
];

function reconcileAction(
  kind: Exclude<SyncReconcileAction["kind"], "supersede_move">,
  item: SyncObservedItem,
): SyncReconcileAction {
  return {
    kind,
    externalId: item.externalId,
    sourceUri: item.sourceUri,
    contentHash: item.contentHash,
  };
}

function moveAction(
  observed: SyncObservedItem,
  prior: SyncObservedItem,
): SyncReconcileAction {
  return {
    kind: "supersede_move",
    externalId: observed.externalId,
    sourceUri: observed.sourceUri,
    priorSourceUri: prior.sourceUri,
    contentHash: observed.contentHash,
  };
}

function absenceAction(
  kind: "withdraw" | "defer_absence",
  prior: SyncObservedItem,
): SyncReconcileAction {
  return {
    kind,
    externalId: prior.externalId,
    sourceUri: prior.sourceUri,
    contentHash: prior.contentHash,
  };
}

export function reconcileConnectorSweepConservative(input: {
  prior: readonly SyncObservedItem[];
  observed: readonly SyncObservedItem[];
  sweepStatus: ConservativeSweepStatus;
  truncated?: boolean;
}): SyncReconcilePlan {
  if (
    !CONSERVATIVE_SWEEP_STATUSES.includes(input.sweepStatus)
  ) {
    throw new Error(
      `sweepStatus must be one of ${CONSERVATIVE_SWEEP_STATUSES.join(", ")}`,
    );
  }

  const truncated = input.truncated === true;
  const completeSweep = input.sweepStatus === "complete" && !truncated;

  const prior = input.prior;
  const observed = input.observed;

  const priorIndexByExternalId = new Map<string, number>();
  const priorIndexesByHash = new Map<string, number[]>();
  prior.forEach((item, index) => {
    if (!priorIndexByExternalId.has(item.externalId)) {
      priorIndexByExternalId.set(item.externalId, index);
    }
    const bucket = priorIndexesByHash.get(item.contentHash);
    if (bucket) bucket.push(index);
    else priorIndexesByHash.set(item.contentHash, [index]);
  });

  const consumedPriorIndexes = new Set<number>();
  const actionByObservedIndex = new Map<number, SyncReconcileAction>();
  const unmatchedObservedIndexes: number[] = [];

  // Primary match: stable externalId.
  observed.forEach((obs, obsIndex) => {
    const priorIndex = priorIndexByExternalId.get(obs.externalId);
    if (priorIndex === undefined || consumedPriorIndexes.has(priorIndex)) {
      unmatchedObservedIndexes.push(obsIndex);
      return;
    }
    const previous = prior[priorIndex];
    if (previous === undefined) {
      unmatchedObservedIndexes.push(obsIndex);
      return;
    }
    consumedPriorIndexes.add(priorIndex);
    if (previous.sourceUri === obs.sourceUri) {
      actionByObservedIndex.set(
        obsIndex,
        previous.contentHash === obs.contentHash
          ? reconcileAction("unchanged", obs)
          : reconcileAction("update", obs),
      );
    } else {
      actionByObservedIndex.set(obsIndex, moveAction(obs, previous));
    }
  });

  // Fallback match: contentHash, but only when exactly one unmatched prior
  // item carries that content hash.
  for (const obsIndex of unmatchedObservedIndexes) {
    const obs = observed[obsIndex];
    if (obs === undefined) continue;
    const bucket = priorIndexesByHash.get(obs.contentHash);
    let matchedPriorIndex: number | undefined;
    if (bucket !== undefined) {
      const remaining = bucket.filter(
        (priorIndex) => !consumedPriorIndexes.has(priorIndex),
      );
      if (remaining.length === 1) matchedPriorIndex = remaining[0];
    }
    if (matchedPriorIndex !== undefined) {
      const previous = prior[matchedPriorIndex];
      if (previous !== undefined) {
        consumedPriorIndexes.add(matchedPriorIndex);
        actionByObservedIndex.set(obsIndex, moveAction(obs, previous));
        continue;
      }
    }
    actionByObservedIndex.set(obsIndex, reconcileAction("record", obs));
  }

  const actions: SyncReconcileAction[] = [];
  let recorded = 0;
  let updated = 0;
  let moved = 0;
  let unchanged = 0;

  observed.forEach((_, obsIndex) => {
    const action = actionByObservedIndex.get(obsIndex);
    if (action === undefined) return;
    actions.push(action);
    switch (action.kind) {
      case "record":
        recorded += 1;
        break;
      case "update":
        updated += 1;
        break;
      case "supersede_move":
        moved += 1;
        break;
      case "unchanged":
        unchanged += 1;
        break;
      default:
        break;
    }
  });

  let withdrawn = 0;
  let deferred = 0;
  prior.forEach((previous, priorIndex) => {
    if (consumedPriorIndexes.has(priorIndex)) return;
    if (completeSweep) {
      actions.push(absenceAction("withdraw", previous));
      withdrawn += 1;
    } else {
      actions.push(absenceAction("defer_absence", previous));
      deferred += 1;
    }
  });

  return {
    schema: P77_SYNC_RECONCILE_SCHEMA,
    completeSweep,
    enumerationComplete: completeSweep,
    truncated,
    inferredDeletionBlocked: deferred > 0,
    actions,
    counts: {
      recorded,
      updated,
      moved,
      withdrawn,
      deferred,
      unchanged,
    },
  };
}
