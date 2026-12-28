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
}

export type VectorReloadMode = "noop" | "incremental" | "full_rebuild";

export type VectorReloadReason =
  | "up_to_date"
  | "initial_load"
  | "epoch_changed"
  | "delta_within_bound"
  | "delta_exceeds_max_rows"
  | "sequence_regressed"
  | "invalid_head";

export interface VectorReloadDecision {
  scopeId: string;
  mode: VectorReloadMode;
  replayEligible: boolean;
  deltaRows: number | null;
  reason: VectorReloadReason;
  telemetry: VectorReloadTelemetry;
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
}

export interface VectorCommittedChangeDecision {
  scopeId: string;
  mode: "incremental" | "full_reload" | "full_rebuild";
  replayEligible: boolean;
  deltaRows: number | null;
  reason: VectorReloadReason;
  telemetry: VectorReloadTelemetry;
}

interface ScopeState {
  telemetry: VectorReloadTelemetry;
  epoch: string | null;
  committedRows: number | null;
  writerId: string | null;
  initialized: boolean;
  changeEpoch: string | null;
  changeWriterId: string | null;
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
    }
    return this.snapshot(state);
  }

  /**
   * Observe the committed vector head for a scope and decide whether the local
   * cache may replay a bounded delta, is up to date, or must fully rebuild.
   */
  observeCommittedHead(scopeId: string, head: VectorCommittedHead): VectorReloadDecision {
    const state = this.ensureScope(scopeId);
    const validEpoch = typeof head.epoch === "string" && head.epoch.length > 0;
    const validWriter = typeof head.writerId === "string" && head.writerId.length > 0;
    const validRows = typeof head.committedRows === "number" && isRowCount(head.committedRows);
    if (!validEpoch || !validWriter || !validRows) {
      return this.decide(state, "full_rebuild", null, "invalid_head");
    }

    if (!state.initialized) {
      state.initialized = true;
      state.epoch = head.epoch;
      state.committedRows = head.committedRows;
      state.writerId = head.writerId;
      return this.decide(state, "full_rebuild", null, "initial_load");
    }

    if (state.epoch !== head.epoch) {
      if (head.writerId !== this.processId) {
        state.telemetry.externalEpochChanges += 1;
      }
      state.epoch = head.epoch;
      state.committedRows = head.committedRows;
      state.writerId = head.writerId;
      return this.decide(state, "full_rebuild", null, "epoch_changed");
    }

    const previousRows = state.committedRows;
    if (previousRows === null) {
      state.committedRows = head.committedRows;
      state.writerId = head.writerId;
      return this.decide(state, "full_rebuild", null, "invalid_head");
    }
    if (head.committedRows < previousRows) {
      state.committedRows = head.committedRows;
      state.writerId = head.writerId;
      return this.decide(state, "full_rebuild", null, "sequence_regressed");
    }
    if (head.committedRows === previousRows) {
      state.writerId = head.writerId;
      return this.decide(state, "noop", 0, "up_to_date");
    }

    const deltaRows = head.committedRows - previousRows;
    state.committedRows = head.committedRows;
    state.writerId = head.writerId;
    if (!this.canReplayDelta(deltaRows)) {
      return this.decide(state, "full_rebuild", deltaRows, "delta_exceeds_max_rows");
    }
    state.telemetry.incrementalUpdates += 1;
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
    };
  }

  /** Content-free telemetry snapshot; unknown scopes stay null, never zero. */
  telemetry(scopeId: string): VectorReloadTelemetry | null {
    const state = this.scopes.get(scopeId);
    return state === undefined ? null : this.snapshot(state);
  }

  /** Unknown scopes return null so callers never mistake absence for zero. */
  telemetryFor(scopeId: string): VectorReloadTelemetry | null {
    const state = this.scopes.get(scopeId);
    return state === undefined ? null : this.snapshot(state);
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
    return {
      scopeId: state.telemetry.scopeId,
      mode,
      replayEligible: mode === "incremental",
      deltaRows,
      reason,
      telemetry: this.snapshot(state),
    };
  }
}
