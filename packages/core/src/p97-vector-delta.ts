/**
 * Multi-process vector churn visibility.
 *
 * Tracks per-scope same-process incremental mutations against cross-process
 * committed-head observations. External epoch changes require a safe full
 * rebuild; same-epoch committed gaps are replayable only up to a bounded row
 * window (`maxDeltaRows`, default 512), otherwise a full rebuild is forced so a
 * partial cache can never be served. Telemetry is content-free counters only;
 * an unknown delta is `null`, never `0`. Zero I/O and zero external deps.
 */

export const VECTOR_CHURN_DEFAULT_MAX_DELTA_ROWS = 512 as const;
export const VECTOR_CHANGE_LOG_DEFAULT_MAX_ROWS = 512 as const;

export type VectorChangeOp = "upsert" | "delete" | "retract" | "rebuild";
export type VectorChangeTargetKind = "evidence" | "belief" | "scope";
export type VectorChangeCoverage = "row" | "scope" | "global";

export interface VectorChangeLogEntry {
  scopeId: string;
  indexGen: number;
  seq: number;
  embedderId: string;
  dim: number;
  writerId: string;
  op: VectorChangeOp;
  targetId: string;
  targetKind: VectorChangeTargetKind;
  coverage: VectorChangeCoverage;
  createdAt: number;
}

export interface VectorChangeLogRow {
  scope_id?: unknown;
  index_gen?: unknown;
  gen?: unknown;
  seq?: unknown;
  embedder_id?: unknown;
  dim?: unknown;
  writer_id?: unknown;
  op?: unknown;
  target_id?: unknown;
  owner_id?: unknown;
  target_kind?: unknown;
  owner_type?: unknown;
  coverage?: unknown;
  created_at?: unknown;
}

export function vectorChangeLogRowsToEntries(
  rows: readonly VectorChangeLogRow[],
): VectorChangeLogEntry[] {
  const entries: VectorChangeLogEntry[] = [];
  for (const row of rows) {
    const op = String(row.op ?? "upsert");
    if (op !== "upsert" && op !== "delete" && op !== "retract" && op !== "rebuild") {
      continue;
    }
    const scopeId = String(row.scope_id ?? "");
    const targetId = String(row.target_id ?? row.owner_id ?? "");
    if (scopeId.length === 0 || targetId.length === 0) continue;
    const genRaw = row.index_gen ?? row.gen ?? 0;
    const indexGen = Number(genRaw);
    const seq = Number(row.seq ?? 0);
    const dim = Number(row.dim ?? 0);
    const embedderId = String(row.embedder_id ?? "");
    const writerId = String(row.writer_id ?? "");
    const targetKindRaw = String(row.target_kind ?? row.owner_type ?? "evidence");
    const targetKind: VectorChangeTargetKind =
      targetKindRaw === "belief" || targetKindRaw === "scope" ? targetKindRaw : "evidence";
    const coverageRaw = String(row.coverage ?? "row");
    const coverage: VectorChangeCoverage =
      coverageRaw === "scope" || coverageRaw === "global" ? coverageRaw : "row";
    if (!Number.isFinite(indexGen) || !Number.isFinite(seq) || !Number.isFinite(dim)) continue;
    entries.push({
      scopeId,
      indexGen: Math.trunc(indexGen),
      seq: Math.trunc(seq),
      embedderId,
      dim: Math.trunc(dim),
      writerId,
      op,
      targetId,
      targetKind,
      coverage,
      createdAt: Number(row.created_at ?? 0),
    });
  }
  return entries;
}

export function isContiguousVectorChangeLog(
  entries: readonly VectorChangeLogEntry[],
  expectedStartSequence = 1,
): boolean {
  if (entries.length === 0) return true;
  const first = entries[0]!;
  if (first.seq !== expectedStartSequence) return false;
  for (let index = 1; index < entries.length; index += 1) {
    const prev = entries[index - 1]!;
    const cur = entries[index]!;
    if (
      cur.scopeId !== first.scopeId ||
      cur.indexGen !== first.indexGen ||
      cur.embedderId !== first.embedderId ||
      cur.dim !== first.dim ||
      cur.seq !== prev.seq + 1
    ) {
      return false;
    }
  }
  return true;
}

export interface VectorReloadTelemetry {
  scopeId: string;
  fullReloads: number;
  incrementalUpdates: number;
  pagesRead: number;
  externalEpochChanges: number;
}

export interface VectorCommittedHead {
  epoch: string;
  committedRows: number;
  writerId: string;
  embedderId?: string;
  dim?: number;
  generation?: string | number;
  indexGeneration?: string | number;
  rawWriteEpoch?: number;
  coverage?: boolean | string;
  triggerCoverage?: boolean | string;
  stamp?: Record<string, unknown>;
  indexStamp?: Record<string, unknown>;
  [key: string]: unknown;
}

export type VectorReloadMode = "noop" | "incremental" | "full_rebuild";

export type VectorReloadReason =
  | "up_to_date"
  | "initial_load"
  | "epoch_changed"
  | "delta_within_bound"
  | "delta_exceeds_max_rows"
  | "sequence_regressed"
  | "invalid_head"
  | "stamp_mismatch"
  | "coverage_mismatch"
  | "generation_changed"
  | "raw_write"
  | "restore_changed"
  | "gap_pruned"
  | "staged_replay_failed"
  | "head_revalidation_failed";

export interface VectorObservedHead {
  scopeId: string;
  epoch: string;
  generation?: string | number;
  sequence?: number;
  committedRows?: number;
  writerId: string;
  embedderId?: string;
  dim?: number;
  coverage?: boolean | string;
  restoreMarker?: boolean;
}

export interface VectorAppliedCursor {
  scopeId: string;
  epoch: string;
  generation: string;
  sequence: number;
  embedderId: string;
  dim: number;
  coverage: string;
}

export type VectorReplayReason = VectorReloadReason;

export interface VectorReplayCounters {
  scopeId: string;
  observedSeq: number | null;
  appliedSeq: number | null;
  observedGeneration: string | null;
  appliedGeneration: string | null;
  observedCoverage: string | null;
  appliedCoverage: string | null;
  replayAttempts: number;
  replayRowsRead: number;
  replayRowsApplied: number;
  replayRowsRejected: number;
  replayUpsertsStaged: number;
  replayDeletesStaged: number;
  replayUpsertsApplied: number;
  replayDeletesApplied: number;
  replaySwaps: number;
  replayDiscards: number;
  replayDiscardedRows: number;
  replayFallbacks: number;
  replayFallbackReasons: Partial<Record<VectorReplayReason, number>>;
  cooperativeRebuilds: number;
  replayPagesRead: number;
  lastDeltaRows: number | null;
}

export interface VectorReloadDecision {
  scopeId: string;
  mode: VectorReloadMode;
  replayEligible: boolean;
  deltaRows: number | null;
  reason: VectorReloadReason;
  telemetry: VectorReloadTelemetry;
  observedHead?: VectorObservedHead | null;
  appliedCursor?: VectorAppliedCursor | null;
  replayCounters?: VectorReplayCounters;
  deltaRowsRead?: number | null;
}

export interface VectorChurnTrackerOptions {
  processId?: string;
  maxDeltaRows?: number;
}

export interface VectorCommittedChange {
  scopeId: string;
  writerId: string;
  epoch: string | number;
  deltaRows: number;
  pagesRead?: number;
  embedderId?: string;
  dim?: number;
  generation?: string | number;
  indexGeneration?: string | number;
  rawWriteEpoch?: number;
  coverage?: boolean | string;
  triggerCoverage?: boolean | string;
  stamp?: Record<string, unknown>;
  indexStamp?: Record<string, unknown>;
  [key: string]: unknown;
}

export interface VectorCommittedChangeDecision {
  scopeId: string;
  mode: "incremental" | "full_reload" | "full_rebuild";
  replayEligible: boolean;
  deltaRows: number | null;
  reason: VectorReloadReason;
  telemetry: VectorReloadTelemetry;
  observedHead?: VectorObservedHead | null;
  appliedCursor?: VectorAppliedCursor | null;
  replayCounters?: VectorReplayCounters;
}

interface ParsedStamp {
  key: string;
  embedderId: string;
  dim: number;
  generation: number;
  rawWriteEpoch: number;
  coverage: boolean;
}

function readStampValue(
  source: Record<string, unknown>,
  keys: readonly string[],
): unknown {
  for (const key of keys) {
    if (key in source && source[key] !== undefined && source[key] !== null) {
      return source[key];
    }
  }
  return undefined;
}

function parseVectorStamp(input: unknown): ParsedStamp | null {
  if (!input || typeof input !== "object") return null;
  const record = input as Record<string, unknown>;
  const nestedRaw =
    (record["stamp"] && typeof record["stamp"] === "object"
      ? (record["stamp"] as Record<string, unknown>)
      : undefined) ??
    (record["indexStamp"] && typeof record["indexStamp"] === "object"
      ? (record["indexStamp"] as Record<string, unknown>)
      : undefined);
  const sources = nestedRaw ? [record, nestedRaw] : [record];
  const pick = (keys: readonly string[]): unknown => {
    for (const source of sources) {
      const value = readStampValue(source, keys);
      if (value !== undefined) return value;
    }
    return undefined;
  };
  const embedderRaw = pick(["embedderId", "embedder_id", "embedder"]);
  const dimRaw = pick(["dim", "dimension", "vector_dim"]);
  const generationRaw = pick(["indexGeneration", "generation", "gen", "index_generation"]);
  const rawWriteEpochRaw = pick(["rawWriteEpoch", "raw_write_epoch", "rawEpoch", "raw_epoch"]);
  const coverageRaw = pick([
    "triggerCoverage",
    "coverage",
    "triggersCovered",
    "triggerCoverageComplete",
    "coverageStatus",
    "triggerCoverageStatus",
  ]);
  const hasAny =
    embedderRaw !== undefined ||
    dimRaw !== undefined ||
    generationRaw !== undefined ||
    rawWriteEpochRaw !== undefined ||
    coverageRaw !== undefined;
  if (!hasAny) return null;
  const embedderId =
    typeof embedderRaw === "string" && embedderRaw.length > 0 ? embedderRaw : "";
  const dim = Number(dimRaw ?? 0);
  const generation = Number(generationRaw ?? 0);
  const rawWriteEpoch = Number(rawWriteEpochRaw ?? 0);
  const coverage =
    typeof coverageRaw === "boolean"
      ? coverageRaw
      : typeof coverageRaw === "string"
        ? /^(?:true|1|covered|complete|ok|yes)$/iu.test(coverageRaw)
        : true;
  const key = `${embedderId}@${Number.isFinite(dim) ? Math.trunc(dim) : 0}@g${
    Number.isFinite(generation) ? Math.trunc(generation) : 0
  }@r${Number.isFinite(rawWriteEpoch) ? Math.trunc(rawWriteEpoch) : 0}@${
    coverage ? "covered" : "unknown"
  }`;
  return {
    key,
    embedderId,
    dim: Number.isFinite(dim) ? Math.trunc(dim) : 0,
    generation: Number.isFinite(generation) ? Math.trunc(generation) : 0,
    rawWriteEpoch: Number.isFinite(rawWriteEpoch) ? Math.trunc(rawWriteEpoch) : 0,
    coverage,
  };
}

interface ScopeState {
  telemetry: VectorReloadTelemetry;
  epoch: string | null;
  committedRows: number | null;
  writerId: string | null;
  initialized: boolean;
  changeEpoch: string | null;
  changeWriterId: string | null;
  // Wave 106 additive observation/application separation.
  observedHead: VectorObservedHead | null;
  observedStamp: ParsedStamp | null;
  appliedCursor: VectorAppliedCursor | null;
  appliedSequence: number | null;
  lastObservedSequence: number | null;
  changeStampKey: string | null;
  replay: VectorReplayCounters;
}

let processCounter = 0;

function defaultProcessId(): string {
  const pid =
    typeof process !== "undefined" && typeof process.pid === "number" ? process.pid : "unknown";
  processCounter += 1;
  const random =
    typeof globalThis.crypto !== "undefined" && typeof globalThis.crypto.randomUUID === "function"
      ? globalThis.crypto.randomUUID()
      : `${Math.random().toString(36).slice(2)}-${Date.now().toString(36)}`;
  return `pid:${pid}:${processCounter}:${random}`;
}

function isRowCount(value: number): boolean {
  return Number.isFinite(value) && value >= 0 && Math.floor(value) === value;
}

function emptyReplayCounters(scopeId: string): VectorReplayCounters {
  return {
    scopeId,
    observedSeq: null,
    appliedSeq: null,
    observedGeneration: null,
    appliedGeneration: null,
    observedCoverage: null,
    appliedCoverage: null,
    replayAttempts: 0,
    replayRowsRead: 0,
    replayRowsApplied: 0,
    replayRowsRejected: 0,
    replayUpsertsStaged: 0,
    replayDeletesStaged: 0,
    replayUpsertsApplied: 0,
    replayDeletesApplied: 0,
    replaySwaps: 0,
    replayDiscards: 0,
    replayDiscardedRows: 0,
    replayFallbacks: 0,
    replayFallbackReasons: {},
    cooperativeRebuilds: 0,
    replayPagesRead: 0,
    lastDeltaRows: null,
  };
}

function cloneReplayCounters(counters: VectorReplayCounters): VectorReplayCounters {
  return {
    ...counters,
    replayFallbackReasons: { ...counters.replayFallbackReasons },
  };
}

export class VectorChurnTracker {
  readonly processId: string;
  readonly maxDeltaRows: number;
  private readonly scopes = new Map<string, ScopeState>();

  constructor(options: VectorChurnTrackerOptions = {}) {
    const requested = options.maxDeltaRows ?? VECTOR_CHURN_DEFAULT_MAX_DELTA_ROWS;
    if (!Number.isFinite(requested) || requested < 1) {
      throw new RangeError("maxDeltaRows must be a positive finite integer");
    }
    this.maxDeltaRows = Math.floor(requested);
    this.processId =
      options.processId !== undefined && options.processId.length > 0
        ? options.processId
        : defaultProcessId();
  }

  private ensureScope(scopeId: string): ScopeState {
    let state = this.scopes.get(scopeId);
    if (state === undefined) {
      state = {
        telemetry: {
          scopeId,
          fullReloads: 0,
          incrementalUpdates: 0,
          pagesRead: 0,
          externalEpochChanges: 0,
        },
        epoch: null,
        committedRows: null,
        writerId: null,
        initialized: false,
        changeEpoch: null,
        changeWriterId: null,
        observedHead: null,
        observedStamp: null,
        appliedCursor: null,
        appliedSequence: null,
        lastObservedSequence: null,
        changeStampKey: null,
        replay: emptyReplayCounters(scopeId),
      };
      this.scopes.set(scopeId, state);
    }
    return state;
  }

  private snapshot(state: ScopeState): VectorReloadTelemetry {
    return { ...state.telemetry };
  }

  /** True only for a known non-negative row gap inside the bounded window. */
  canReplayDelta(deltaRows: number | null): boolean {
    return (
      deltaRows !== null &&
      Number.isFinite(deltaRows) &&
      deltaRows >= 0 &&
      Math.floor(deltaRows) === deltaRows &&
      deltaRows <= this.maxDeltaRows
    );
  }

  /**
   * Record a same-process committed mutation already applied incrementally.
   * Advances the locally known committed row position when a baseline exists.
   */
  noteIncrementalMutation(scopeId: string, rows = 1): VectorReloadTelemetry {
    if (!isRowCount(rows) || rows < 1) {
      throw new RangeError("rows must be a positive finite integer");
    }
    const state = this.ensureScope(scopeId);
    state.telemetry.incrementalUpdates += 1;
    if (state.initialized && state.committedRows !== null) {
      state.committedRows += rows;
      state.lastObservedSequence = state.committedRows;
      if (state.observedHead) {
        state.observedHead = {
          ...state.observedHead,
          sequence: state.committedRows,
          committedRows: state.committedRows,
        };
      }
    }
    if (state.appliedCursor && state.appliedSequence !== null) {
      // noteIncrementalMutation explicitly means "already applied".
      state.appliedSequence = (state.appliedSequence ?? 0) + rows;
      state.appliedCursor = { ...state.appliedCursor, sequence: state.appliedSequence };
    }
    return this.snapshot(state);
  }

  /**
   * Observe the committed vector head for a scope and decide whether the local
   * cache may replay a bounded delta, is up to date, or must fully rebuild.
   * Never advances the applied cursor on an incremental decision.
   */
  observeCommittedHead(scopeId: string, head: VectorCommittedHead): VectorReloadDecision {
    const state = this.ensureScope(scopeId);
    const validEpoch = typeof head.epoch === "string" && head.epoch.length > 0;
    const validWriter = typeof head.writerId === "string" && head.writerId.length > 0;
    const validRows = typeof head.committedRows === "number" && isRowCount(head.committedRows);
    if (!validEpoch || !validWriter || !validRows) {
      return this.decide(state, "full_rebuild", null, "invalid_head");
    }
    const stamp = parseVectorStamp(head);
    const sequence = head.committedRows;

    if (!state.initialized) {
      state.initialized = true;
      state.epoch = head.epoch;
      state.committedRows = sequence;
      state.writerId = head.writerId;
      state.observedStamp = stamp;
      state.observedHead = {
        scopeId,
        epoch: head.epoch,
        generation: head.epoch,
        sequence,
        writerId: head.writerId,
        ...(stamp ? { embedderId: stamp.embedderId, dim: stamp.dim, coverage: stamp.coverage } : {}),
      };
      state.lastObservedSequence = sequence;
      state.appliedSequence = sequence;
      state.appliedCursor = {
        scopeId,
        epoch: head.epoch,
        generation: head.epoch,
        sequence,
        embedderId: stamp?.embedderId ?? "",
        dim: stamp?.dim ?? 0,
        coverage: stamp ? (stamp.coverage ? "row" : "unknown") : "row",
      };
      state.replay.observedSeq = sequence;
      state.replay.appliedSeq = sequence;
      return this.decide(state, "full_rebuild", null, "initial_load");
    }

    // Stamp compatibility. Only enforced when stamps are present.
    if (stamp !== null) {
      if (state.observedStamp !== null && state.observedStamp.key !== stamp.key) {
        if (!stamp.coverage) {
          state.observedStamp = stamp;
          return this.decide(state, "full_rebuild", null, "coverage_mismatch");
        }
        state.observedStamp = stamp;
        return this.decide(state, "full_rebuild", null, "stamp_mismatch");
      }
      if (state.observedStamp === null) state.observedStamp = stamp;
      if (!stamp.coverage) {
        return this.decide(state, "full_rebuild", null, "coverage_mismatch");
      }
    }

    if (state.epoch !== head.epoch) {
      if (head.writerId !== this.processId) {
        state.telemetry.externalEpochChanges += 1;
      }
      state.epoch = head.epoch;
      state.committedRows = sequence;
      state.writerId = head.writerId;
      state.lastObservedSequence = sequence;
      state.appliedSequence = sequence;
      state.appliedCursor = {
        scopeId,
        epoch: head.epoch,
        generation: head.epoch,
        sequence,
        embedderId: stamp?.embedderId ?? state.appliedCursor?.embedderId ?? "",
        dim: stamp?.dim ?? state.appliedCursor?.dim ?? 0,
        coverage: stamp ? (stamp.coverage ? "row" : "unknown") : "row",
      };
      return this.decide(state, "full_rebuild", null, "epoch_changed");
    }

    const previousRows = state.committedRows;
    if (previousRows === null) {
      state.committedRows = sequence;
      state.writerId = head.writerId;
      return this.decide(state, "full_rebuild", null, "invalid_head");
    }

    // Retry of a previously observed (but cancelled/unapplied) incremental head:
    // recompute the delta from the applied cursor, never from observed head.
    if (
      state.lastObservedSequence !== null &&
      sequence === state.lastObservedSequence &&
      state.appliedSequence !== null &&
      sequence > state.appliedSequence
    ) {
      const retryDelta = sequence - state.appliedSequence;
      if (retryDelta > this.maxDeltaRows) {
        state.committedRows = sequence;
        state.writerId = head.writerId;
        return this.decide(state, "full_rebuild", retryDelta, "delta_exceeds_max_rows");
      }
      state.writerId = head.writerId;
      state.lastObservedSequence = sequence;
      // Legacy cursor mirrors the observed advance for sequential legacy callers.
      state.committedRows = sequence;
      return this.decide(state, "incremental", retryDelta, "delta_within_bound");
    }

    if (sequence < previousRows) {
      state.committedRows = sequence;
      state.writerId = head.writerId;
      state.lastObservedSequence = sequence;
      state.appliedSequence = sequence;
      return this.decide(state, "full_rebuild", null, "sequence_regressed");
    }
    if (sequence === previousRows) {
      state.writerId = head.writerId;
      return this.decide(state, "noop", 0, "up_to_date");
    }

    const deltaRows = sequence - previousRows;
    state.committedRows = sequence;
    state.writerId = head.writerId;
    state.lastObservedSequence = sequence;
    if (!this.canReplayDelta(deltaRows)) {
      state.appliedSequence = sequence;
      return this.decide(state, "full_rebuild", deltaRows, "delta_exceeds_max_rows");
    }
    // Do NOT advance appliedSequence: explicit apply confirmation does.
    return this.decide(state, "incremental", deltaRows, "delta_within_bound");
  }

  recordPagesRead(scopeId: string, pages: number): VectorReloadTelemetry {
    if (!isRowCount(pages)) {
      throw new RangeError("pages must be a non-negative finite integer");
    }
    const state = this.ensureScope(scopeId);
    state.telemetry.pagesRead += pages;
    return this.snapshot(state);
  }

  /**
   * Record an observed committed change event. Same-process mutations stay
   * incremental while their delta fits `maxDeltaRows`; a foreign writer's new
   * epoch forces a full reload (or a full rebuild when the delta exceeds the
   * bounded window). Telemetry is content-free and never drops a read count.
   */
  recordCommittedChange(event: VectorCommittedChange): VectorCommittedChangeDecision {
    const state = this.ensureScope(event.scopeId);
    const pages =
      typeof event.pagesRead === "number" && Number.isFinite(event.pagesRead) && event.pagesRead > 0
        ? Math.floor(event.pagesRead)
        : 0;
    state.telemetry.pagesRead += pages;

    const epochKey = String(event.epoch);
    const writerId = typeof event.writerId === "string" ? event.writerId : "";
    const deltaRows =
      typeof event.deltaRows === "number" &&
      Number.isFinite(event.deltaRows) &&
      event.deltaRows >= 0 &&
      Math.floor(event.deltaRows) === event.deltaRows
        ? event.deltaRows
        : null;
    const stamp = parseVectorStamp(event);

    if (stamp !== null) {
      if (state.changeStampKey === null) {
        state.changeStampKey = stamp.key;
        state.changeEpoch = epochKey;
        state.changeWriterId = writerId;
        state.epoch = epochKey;
        state.writerId = writerId;
        state.initialized = true;
        if (deltaRows !== null) {
          state.committedRows = (state.committedRows ?? 0) + deltaRows;
        }
        state.telemetry.fullReloads += 1;
        return {
          scopeId: event.scopeId,
          mode: "full_rebuild",
          replayEligible: false,
          deltaRows: null,
          reason: "initial_load",
          telemetry: this.snapshot(state),
          observedHead: state.observedHead,
          appliedCursor: state.appliedCursor,
          replayCounters: cloneReplayCounters(state.replay),
        };
      }
      if (state.changeStampKey !== stamp.key || !stamp.coverage) {
        state.changeStampKey = stamp.key;
        state.changeEpoch = epochKey;
        state.changeWriterId = writerId;
        state.telemetry.fullReloads += 1;
        return {
          scopeId: event.scopeId,
          mode: "full_rebuild",
          replayEligible: false,
          deltaRows,
          reason: stamp.coverage ? "stamp_mismatch" : "coverage_mismatch",
          telemetry: this.snapshot(state),
          observedHead: state.observedHead,
          appliedCursor: state.appliedCursor,
          replayCounters: cloneReplayCounters(state.replay),
        };
      }
    }

    const foreign = writerId !== this.processId;
    const newEpoch = state.changeEpoch !== epochKey || state.changeWriterId !== writerId;
    if (foreign && newEpoch) state.telemetry.externalEpochChanges += 1;
    state.changeEpoch = epochKey;
    state.changeWriterId = writerId;
    state.epoch = epochKey;
    state.writerId = writerId;
    state.initialized = true;
    if (deltaRows !== null) {
      state.committedRows = (state.committedRows ?? 0) + deltaRows;
      state.lastObservedSequence = state.committedRows;
      if (state.appliedSequence !== null) {
        state.appliedSequence = state.committedRows;
        if (state.appliedCursor) {
          state.appliedCursor = { ...state.appliedCursor, sequence: state.committedRows };
        }
      }
      if (state.observedHead) {
        state.observedHead = {
          ...state.observedHead,
          sequence: state.committedRows,
          committedRows: state.committedRows,
        };
      }
    }

    if (deltaRows === null) {
      state.telemetry.fullReloads += 1;
      return {
        scopeId: event.scopeId,
        mode: foreign ? "full_reload" : "full_rebuild",
        replayEligible: false,
        deltaRows: null,
        reason: "invalid_head",
        telemetry: this.snapshot(state),
        observedHead: state.observedHead,
        appliedCursor: state.appliedCursor,
        replayCounters: cloneReplayCounters(state.replay),
      };
    }

    if (deltaRows > this.maxDeltaRows) {
      state.telemetry.fullReloads += 1;
      return {
        scopeId: event.scopeId,
        mode: "full_rebuild",
        replayEligible: false,
        deltaRows,
        reason: "delta_exceeds_max_rows",
        telemetry: this.snapshot(state),
        observedHead: state.observedHead,
        appliedCursor: state.appliedCursor,
        replayCounters: cloneReplayCounters(state.replay),
      };
    }

    if (foreign) {
      state.telemetry.fullReloads += 1;
      return {
        scopeId: event.scopeId,
        mode: "full_reload",
        replayEligible: false,
        deltaRows,
        reason: "epoch_changed",
        telemetry: this.snapshot(state),
        observedHead: state.observedHead,
        appliedCursor: state.appliedCursor,
        replayCounters: cloneReplayCounters(state.replay),
      };
    }

    state.telemetry.incrementalUpdates += 1;
    return {
      scopeId: event.scopeId,
      mode: "incremental",
      replayEligible: true,
      deltaRows,
      reason: "delta_within_bound",
      telemetry: this.snapshot(state),
      observedHead: state.observedHead,
      appliedCursor: state.appliedCursor,
      replayCounters: cloneReplayCounters(state.replay),
    };
  }

  // ---- Wave 106 explicit observed-head / applied-cursor replay API ----

  observeLogHead(scopeId: string, head: VectorObservedHead): VectorReloadDecision {
    const state = this.ensureScope(scopeId);
    const sequence = head.sequence ?? head.committedRows;
    const validEpoch = typeof head.epoch === "string" && head.epoch.length > 0;
    const validWriter = typeof head.writerId === "string" && head.writerId.length > 0;
    const validSeq =
      typeof sequence === "number" && Number.isFinite(sequence) && sequence >= 0 &&
      Math.floor(sequence) === sequence;
    const validDim =
      head.dim === undefined ||
      (typeof head.dim === "number" && Number.isFinite(head.dim) && head.dim > 0);
    if (!validEpoch || !validWriter || !validSeq || !validDim) {
      return this.decide(state, "full_rebuild", null, "invalid_head");
    }
    const observed: VectorObservedHead = {
      ...head,
      sequence,
      committedRows: sequence,
      generation: head.generation ?? head.epoch,
    };
    state.observedHead = observed;
    state.replay.observedSeq = sequence;
    state.replay.observedGeneration = String(observed.generation ?? observed.epoch);
    state.replay.observedCoverage = String(observed.coverage ?? "row");

    const applied = state.appliedCursor;
    if (applied === null) {
      // Never advance the applied cursor while merely observing.
      return this.decide(state, "full_rebuild", null, "initial_load");
    }
    state.replay.appliedSeq = applied.sequence;
    state.replay.appliedGeneration = applied.generation;
    state.replay.appliedCoverage = applied.coverage;

    if (applied.epoch !== observed.epoch) {
      if (observed.writerId !== this.processId) state.telemetry.externalEpochChanges += 1;
      return this.decide(state, "full_rebuild", null, "epoch_changed");
    }
    const observedGeneration = String(observed.generation ?? observed.epoch);
    if (applied.generation !== observedGeneration) {
      return this.decide(state, "full_rebuild", null, observed.restoreMarker ? "restore_changed" : "generation_changed");
    }
    if (
      (observed.embedderId !== undefined && observed.embedderId !== applied.embedderId) ||
      (observed.dim !== undefined && observed.dim !== applied.dim) ||
      (observed.coverage !== undefined &&
        observed.coverage !== true &&
        String(observed.coverage) !== applied.coverage)
    ) {
      return this.decide(state, "full_rebuild", null, "coverage_mismatch");
    }
    if (sequence < applied.sequence) {
      return this.decide(state, "full_rebuild", null, "sequence_regressed");
    }
    if (sequence === applied.sequence) {
      return this.decide(state, "noop", 0, "up_to_date");
    }
    const delta = sequence - applied.sequence;
    if (!this.canReplayDelta(delta)) {
      return this.decide(state, "full_rebuild", delta, "delta_exceeds_max_rows");
    }
    return this.decide(state, "incremental", delta, "delta_within_bound");
  }

  noteReplayAttempt(
    scopeId: string,
    rowsRead: number,
    upserts = 0,
    deletes = 0,
    deltaRows = rowsRead,
  ): VectorReplayCounters {
    const state = this.ensureScope(scopeId);
    state.replay.replayAttempts += 1;
    state.replay.replayRowsRead += Math.max(0, Math.floor(rowsRead));
    state.replay.replayUpsertsStaged += Math.max(0, Math.floor(upserts));
    state.replay.replayDeletesStaged += Math.max(0, Math.floor(deletes));
    state.replay.lastDeltaRows = Math.max(0, Math.floor(deltaRows));
    return cloneReplayCounters(state.replay);
  }

  markReplayApplied(scopeId: string, cursor: VectorAppliedCursor): boolean {
    const state = this.ensureScope(scopeId);
    const prev = state.appliedCursor;
    if (prev !== null) {
      if (
        cursor.sequence <= prev.sequence ||
        cursor.generation !== prev.generation ||
        cursor.embedderId !== prev.embedderId ||
        cursor.dim !== prev.dim ||
        cursor.coverage !== prev.coverage
      ) {
        return false;
      }
    }
    state.appliedCursor = { ...cursor };
    state.appliedSequence = cursor.sequence;
    state.epoch = cursor.epoch;
    state.committedRows = cursor.sequence;
    state.lastObservedSequence = cursor.sequence;
    state.replay.appliedSeq = cursor.sequence;
    state.replay.appliedGeneration = cursor.generation;
    state.replay.appliedCoverage = cursor.coverage;
    state.replay.replaySwaps += 1;
    state.replay.replayRowsApplied += Math.max(0, cursor.sequence - (prev?.sequence ?? 0));
    state.telemetry.incrementalUpdates += 1;
    return true;
  }

  markReplayDiscarded(scopeId: string, reason: VectorReplayReason, rowsRead = 0): void {
    const state = this.ensureScope(scopeId);
    state.replay.replayDiscards += 1;
    state.replay.replayDiscardedRows += Math.max(0, Math.floor(rowsRead));
    state.replay.replayFallbacks += 1;
    state.replay.replayFallbackReasons[reason] =
      (state.replay.replayFallbackReasons[reason] ?? 0) + 1;
  }

  noteReplayRejected(scopeId: string, reason: VectorReplayReason, rows = 0): void {
    const state = this.ensureScope(scopeId);
    state.replay.replayRowsRejected += Math.max(0, Math.floor(rows));
    state.replay.replayFallbacks += 1;
    state.replay.replayFallbackReasons[reason] =
      (state.replay.replayFallbackReasons[reason] ?? 0) + 1;
  }

  markFullRebuildApplied(
    scopeId: string,
    cursor: VectorAppliedCursor | null,
    reason?: VectorReplayReason,
  ): void {
    const state = this.ensureScope(scopeId);
    state.replay.cooperativeRebuilds += 1;
    if (reason !== undefined) {
      state.replay.replayFallbacks += 1;
      state.replay.replayFallbackReasons[reason] =
        (state.replay.replayFallbackReasons[reason] ?? 0) + 1;
    }
    if (cursor !== null) {
      state.appliedCursor = { ...cursor };
      state.appliedSequence = cursor.sequence;
      state.epoch = cursor.epoch;
      state.committedRows = cursor.sequence;
      state.lastObservedSequence = cursor.sequence;
      state.replay.appliedSeq = cursor.sequence;
      state.replay.appliedGeneration = cursor.generation;
      state.replay.appliedCoverage = cursor.coverage;
    }
  }

  /** Explicit apply confirmation used by callers that cancelled before publication. */
  commitAppliedDelta(
    scopeId: string,
    decisionOrRows: { deltaRows?: number | null } | number,
  ): boolean {
    const state = this.ensureScope(scopeId);
    const rows =
      typeof decisionOrRows === "number"
        ? decisionOrRows
        : Number(decisionOrRows?.deltaRows ?? 0);
    if (!Number.isFinite(rows) || rows < 0) return false;
    const base = state.appliedSequence ?? 0;
    const next = base + Math.floor(rows);
    state.appliedSequence = next;
    if (state.appliedCursor) {
      state.appliedCursor = { ...state.appliedCursor, sequence: next };
    }
    const observedSeq = state.observedHead?.sequence;
    if (observedSeq !== undefined && next > observedSeq) {
      state.lastObservedSequence = next;
    }
    state.replay.appliedSeq = next;
    return true;
  }

  appliedCursorFor(scopeId: string): number | undefined {
    const state = this.scopes.get(scopeId);
    return state?.appliedSequence ?? undefined;
  }

  observedHeadFor(scopeId: string): VectorObservedHead | null {
    return this.scopes.get(scopeId)?.observedHead ?? null;
  }

  replayCounters(scopeId: string): VectorReplayCounters {
    return cloneReplayCounters(this.ensureScope(scopeId).replay);
  }

  allReplayCounters(): VectorReplayCounters[] {
    return [...this.scopes.values()].map((state) => cloneReplayCounters(state.replay));
  }

  /** Content-free telemetry snapshot; unknown scopes stay null, never zero. */
  telemetry(scopeId: string): VectorReloadTelemetry | null {
    const state = this.scopes.get(scopeId);
    return state === undefined ? null : this.snapshot(state);
  }

  /** Unknown scopes return null so callers never mistake absence for zero. */
  telemetryFor(scopeId: string): VectorReloadTelemetry | null {
    const state = this.scopes.get(scopeId);
    return state === undefined ? null : state.telemetry ? this.snapshot(state) : null;
  }

  allTelemetry(): VectorReloadTelemetry[] {
    return [...this.scopes.values()].map((state) => this.snapshot(state));
  }

  private decide(
    state: ScopeState,
    mode: VectorReloadMode,
    deltaRows: number | null,
    reason: VectorReloadReason,
  ): VectorReloadDecision {
    if (mode === "full_rebuild") {
      state.telemetry.fullReloads += 1;
    }
    if (mode === "incremental") {
      state.telemetry.incrementalUpdates += 1;
    }
    return {
      scopeId: state.telemetry.scopeId,
      mode,
      replayEligible: mode === "incremental",
      deltaRows,
      reason,
      telemetry: this.snapshot(state),
      observedHead: state.observedHead,
      appliedCursor: state.appliedCursor,
      replayCounters: cloneReplayCounters(state.replay),
    };
  }
}
