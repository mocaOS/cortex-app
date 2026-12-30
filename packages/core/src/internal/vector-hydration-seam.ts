/**
 * Strictly internal vector hydration and change-log replay seam.
 *
 * Pure synchronous decision planning for bounded incremental replay, delta
 * batch validation/folding, head revalidation and slab-refusal retry gates.
 * No engine, gateway, SQLite, SQL, clock, async or I/O imports.
 */

import {
  VECTOR_CHURN_DEFAULT_MAX_DELTA_ROWS,
  type VectorChangeLogEntry,
  type VectorReplayReason,
} from "../p97-vector-delta.ts";

export const VECTOR_HYDRATION_MAX_DELTA_ROWS =
  VECTOR_CHURN_DEFAULT_MAX_DELTA_ROWS;
export const VECTOR_CHURN_MAX_DELTA_ROWS = VECTOR_HYDRATION_MAX_DELTA_ROWS;
export const MAX_SCOPED_VECTOR_SNAPSHOT_ENTRIES = 8;
export const VECTOR_SCOPE_BINARY_PAGE_SIZE = 512;
export const VECTOR_SCOPE_HYDRATION_YIELD_MS = 8;
export const MAX_COOPERATIVE_VECTOR_HYDRATION_ATTEMPTS = 3;
export const MAX_EAGER_VECTOR_HYDRATION_ROWS = 10_000;

export interface VectorCoverageEpochsLike {
  vectors: number;
  evidence: number;
  beliefs: number;
}

export interface VectorCoverageMarkerLike {
  generation: string;
  vectorsEpoch: number;
  evidenceEpoch: number;
  beliefsEpoch: number;
}

export interface VectorCoverageSnapshotLike {
  epochsComplete: boolean;
  epochs: VectorCoverageEpochsLike;
  marker: VectorCoverageMarkerLike | null;
}

export interface VectorReplayCursorLike {
  indexGen: number;
  seq: number;
  embedderId: string;
  dim: number;
  vectorsEpoch: number;
  evidenceEpoch: number;
  beliefsEpoch: number;
}

export interface VectorReplayHeadLike {
  indexGen: number;
  seq: number;
  minSeq: number | null;
}

export type VectorReplayHeadGate =
  | { kind: "noop" }
  | { kind: "fallback"; reason: VectorReplayReason; rowsRejected: number }
  | { kind: "inspect" };

export type VectorReplayDeltaPlan =
  | { kind: "noop" }
  | { kind: "fallback"; reason: VectorReplayReason; rowsRejected: number }
  | {
      kind: "replay";
      delta: number;
      indexGen: number;
      startSeq: number;
    };

export interface VectorReplayDecision {
  outcome: "noop" | "replay" | "fallback";
  reason: VectorReplayReason | null;
  deltaRows: number;
  rowsRejected: number;
}

export function vectorCoverageMarkerMatches(
  indexGen: number,
  snapshot: VectorCoverageSnapshotLike,
): boolean {
  if (!snapshot.epochsComplete || snapshot.marker === null) return false;
  if (snapshot.marker.generation !== String(indexGen)) return false;
  return (
    snapshot.marker.vectorsEpoch === snapshot.epochs.vectors &&
    snapshot.marker.evidenceEpoch === snapshot.epochs.evidence &&
    snapshot.marker.beliefsEpoch === snapshot.epochs.beliefs
  );
}

export function vectorScopeEpochsMatchCoverage(
  cursor: VectorReplayCursorLike,
  coverageEpochs: VectorCoverageEpochsLike,
): boolean {
  return (
    coverageEpochs.vectors === cursor.vectorsEpoch &&
    coverageEpochs.evidence === cursor.evidenceEpoch &&
    coverageEpochs.beliefs === cursor.beliefsEpoch
  );
}

export function planVectorReplayHeadGate(
  cursor: VectorReplayCursorLike | undefined,
  head: VectorReplayHeadLike | null,
): VectorReplayHeadGate {
  if (head === null) {
    return cursor === undefined
      ? { kind: "noop" }
      : { kind: "fallback", reason: "gap_pruned", rowsRejected: 0 };
  }
  if (cursor === undefined) {
    return { kind: "fallback", reason: "initial_load", rowsRejected: 0 };
  }
  if (cursor.indexGen !== head.indexGen) {
    return { kind: "fallback", reason: "generation_changed", rowsRejected: 0 };
  }
  if (head.seq < cursor.seq) {
    return { kind: "fallback", reason: "sequence_regressed", rowsRejected: 0 };
  }
  return { kind: "inspect" };
}

export function planVectorReplayDelta(input: {
  cursor: VectorReplayCursorLike;
  head: VectorReplayHeadLike;
  coverage: VectorCoverageSnapshotLike;
  maxDeltaRows?: number;
}): VectorReplayDeltaPlan {
  const maxDeltaRows =
    input.maxDeltaRows ?? VECTOR_HYDRATION_MAX_DELTA_ROWS;
  const markerValid = vectorCoverageMarkerMatches(
    input.head.indexGen,
    input.coverage,
  );
  if (input.head.seq === input.cursor.seq) {
    return vectorScopeEpochsMatchCoverage(input.cursor, input.coverage.epochs)
      ? { kind: "noop" }
      : { kind: "fallback", reason: "raw_write", rowsRejected: 0 };
  }
  const delta = input.head.seq - input.cursor.seq;
  if (delta > maxDeltaRows) {
    return {
      kind: "fallback",
      reason: "delta_exceeds_max_rows",
      rowsRejected: delta,
    };
  }
  if (
    input.head.minSeq === null ||
    (input.head.minSeq > input.cursor.seq && delta < maxDeltaRows)
  ) {
    return { kind: "fallback", reason: "gap_pruned", rowsRejected: delta };
  }
  if (!markerValid) {
    return { kind: "fallback", reason: "raw_write", rowsRejected: delta };
  }
  if (input.head.minSeq > input.cursor.seq + 1) {
    return { kind: "fallback", reason: "gap_pruned", rowsRejected: delta };
  }
  return {
    kind: "replay",
    delta,
    indexGen: input.head.indexGen,
    startSeq: input.cursor.seq + 1,
  };
}

export function decideVectorLogReplay(input: {
  head: VectorReplayHeadLike | null;
  cursor?: VectorReplayCursorLike;
  coverage: VectorCoverageSnapshotLike;
  maxDeltaRows?: number;
}): VectorReplayDecision {
  const headGate = planVectorReplayHeadGate(input.cursor, input.head);
  if (headGate.kind === "noop") {
    return { outcome: "noop", reason: null, deltaRows: 0, rowsRejected: 0 };
  }
  if (headGate.kind === "fallback") {
    return {
      outcome: "fallback",
      reason: headGate.reason,
      deltaRows: 0,
      rowsRejected: headGate.rowsRejected,
    };
  }
  const deltaPlan = planVectorReplayDelta({
    cursor: input.cursor!,
    head: input.head!,
    coverage: input.coverage,
    maxDeltaRows: input.maxDeltaRows,
  });
  if (deltaPlan.kind === "noop") {
    return { outcome: "noop", reason: null, deltaRows: 0, rowsRejected: 0 };
  }
  if (deltaPlan.kind === "fallback") {
    return {
      outcome: "fallback",
      reason: deltaPlan.reason,
      deltaRows: input.head!.seq - input.cursor!.seq,
      rowsRejected: deltaPlan.rowsRejected,
    };
  }
  return {
    outcome: "replay",
    reason: null,
    deltaRows: deltaPlan.delta,
    rowsRejected: 0,
  };
}

export function classifyVectorLogEntry(input: {
  seq: number;
  expectedSeq: number;
  scopeId: string;
  entryScopeId: string;
  indexGen: number;
  cursorIndexGen: number;
  op: string;
  embedderId: string;
  cursorEmbedderId: string;
  dim: number;
  cursorDim: number;
}): VectorReplayReason | undefined {
  if (
    input.seq !== input.expectedSeq ||
    input.entryScopeId !== input.scopeId ||
    input.indexGen !== input.cursorIndexGen ||
    input.op === "rebuild"
  ) {
    return input.op === "rebuild" ? "generation_changed" : "gap_pruned";
  }
  if (input.op === "upsert") {
    if (
      input.cursorEmbedderId.length > 0 &&
      input.embedderId !== input.cursorEmbedderId
    ) {
      return "stamp_mismatch";
    }
    if (input.cursorDim > 0 && input.dim !== input.cursorDim) {
      return "stamp_mismatch";
    }
  }
  return undefined;
}

export function validateVectorChangeLogBatch(
  entries: readonly VectorChangeLogEntry[],
  expected: {
    scopeId: string;
    indexGen: number;
    startSeq: number;
    expectedLength: number;
    embedderId: string;
    dim: number;
  },
): VectorReplayReason | null {
  if (entries.length !== expected.expectedLength) return "gap_pruned";
  let expectedSeq = expected.startSeq;
  for (const entry of entries) {
    const reason = classifyVectorLogEntry({
      seq: entry.seq,
      expectedSeq,
      scopeId: expected.scopeId,
      entryScopeId: entry.scopeId,
      indexGen: entry.indexGen,
      cursorIndexGen: expected.indexGen,
      op: entry.op,
      embedderId: entry.embedderId,
      cursorEmbedderId: expected.embedderId,
      dim: entry.dim,
      cursorDim: expected.dim,
    });
    if (reason !== undefined) return reason;
    expectedSeq += 1;
  }
  return null;
}

export type FoldedVectorDeltaOp =
  | {
      kind: "upsert";
      ownerId: string;
      ownerType: "evidence" | "belief";
      embedderId: string;
      dim: number;
    }
  | { kind: "remove" };

export interface FoldedVectorDeltaBatch {
  net: Map<string, FoldedVectorDeltaOp>;
  coverageIncomplete: boolean;
}

export function foldVectorChangeLogDelta(
  entries: readonly VectorChangeLogEntry[],
): FoldedVectorDeltaBatch {
  const net = new Map<string, FoldedVectorDeltaOp>();
  let coverageIncomplete = false;
  for (const entry of entries) {
    if (entry.coverage !== "row") coverageIncomplete = true;
    if (entry.op === "upsert") {
      const ownerType = entry.targetKind === "belief" ? "belief" : "evidence";
      net.set(entry.targetId, {
        kind: "upsert",
        ownerId: entry.targetId,
        ownerType,
        embedderId: entry.embedderId,
        dim: entry.dim,
      });
    } else {
      net.set(entry.targetId, { kind: "remove" });
    }
  }
  return { net, coverageIncomplete };
}

export function vectorReplayHeadUnchanged(input: {
  head: VectorReplayHeadLike;
  recheckHead: VectorReplayHeadLike | null;
  currentEpoch: string;
  recheckEpoch: string;
  coverage: VectorCoverageSnapshotLike;
  recheckCoverage: VectorCoverageSnapshotLike;
}): boolean {
  if (
    input.recheckHead === null ||
    input.recheckHead.indexGen !== input.head.indexGen ||
    input.recheckHead.seq !== input.head.seq
  ) {
    return false;
  }
  if (input.recheckEpoch !== input.currentEpoch) return false;
  if (
    input.recheckCoverage.epochs.vectors !== input.coverage.epochs.vectors ||
    input.recheckCoverage.epochs.evidence !== input.coverage.epochs.evidence ||
    input.recheckCoverage.epochs.beliefs !== input.coverage.epochs.beliefs
  ) {
    return false;
  }
  return vectorCoverageMarkerMatches(
    input.head.indexGen,
    input.recheckCoverage,
  );
}

export function isVectorEagerHydrationExceeded(rowCount: number): boolean {
  return rowCount > MAX_EAGER_VECTOR_HYDRATION_ROWS;
}

export function fitsScopedVectorSnapshotCap(acceptedScopeCount: number): boolean {
  return acceptedScopeCount <= MAX_SCOPED_VECTOR_SNAPSHOT_ENTRIES;
}

export function shouldEvictHydratedScope(hydratedScopeCount: number): boolean {
  return hydratedScopeCount >= MAX_SCOPED_VECTOR_SNAPSHOT_ENTRIES;
}

export function shouldYieldVectorHydration(elapsedMs: number): boolean {
  return elapsedMs >= VECTOR_SCOPE_HYDRATION_YIELD_MS;
}

export interface VectorHydrationFenceObservation {
  closed: boolean;
  cancelled: boolean;
  invalidated: boolean;
  token: number | undefined;
  attemptToken: number;
  pendingIsInflight: boolean;
  headGen: number;
  fenceGen: number | undefined;
  scopeEpoch: string;
  expectedEpoch: string;
  committedSeq: number;
  expectedSeq: number | undefined;
}

export function isVectorHydrationFenceValid(
  obs: VectorHydrationFenceObservation,
): boolean {
  return (
    !obs.closed &&
    !obs.cancelled &&
    !obs.invalidated &&
    obs.token === obs.attemptToken &&
    obs.pendingIsInflight &&
    obs.headGen === obs.fenceGen &&
    obs.scopeEpoch === obs.expectedEpoch &&
    obs.committedSeq === obs.expectedSeq
  );
}

export function isVectorSlabRefusalCurrent(
  refusedEpoch: string | undefined,
  currentEpoch: string,
): boolean {
  return refusedEpoch !== undefined && refusedEpoch === currentEpoch;
}

export type VectorHydrationGateDecision = "hydrated" | "refused" | "hydrate";

export function planVectorHydrationGate(state: {
  hydratedEpoch: string | undefined;
  refusedEpoch: string | undefined;
  currentEpoch: string;
}): VectorHydrationGateDecision {
  if (state.hydratedEpoch === state.currentEpoch) return "hydrated";
  if (isVectorSlabRefusalCurrent(state.refusedEpoch, state.currentEpoch)) {
    return "refused";
  }
  return "hydrate";
}

export type VectorCooperativeAttemptOutcome =
  | "slab_refused"
  | "retry"
  | "publish";

export function planVectorCooperativeAttemptOutcome(state: {
  budgetRefused: boolean;
  retry: boolean;
}): VectorCooperativeAttemptOutcome {
  if (state.budgetRefused) return "slab_refused";
  if (state.retry) return "retry";
  return "publish";
}

export type VectorHydrationContinuation =
  | "throw_closed"
  | "return_refused"
  | "retry";

export function planVectorHydrationContinuation(state: {
  closed: boolean;
  refused: boolean;
}): VectorHydrationContinuation {
  if (state.closed) return "throw_closed";
  if (state.refused) return "return_refused";
  return "retry";
}

export function shouldRetryVectorHydrationAttempt(
  attempt: number,
  maxAttempts: number,
): boolean {
  return attempt + 1 < maxAttempts;
}
