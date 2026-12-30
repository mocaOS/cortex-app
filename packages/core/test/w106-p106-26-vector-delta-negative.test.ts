/**
 * Wave 106 / p106-26 negative controls for incremental vector replay.
 *
 * Every negative case is paired with a 512-row contiguous recovery control so
 * the assertions reject only the unsafe boundary/gap/regression, never the
 * bounded incremental path itself. A tiny cache harness models the caller:
 * incremental decisions stage rows, full rebuilds discard staged rows and
 * reload from the cold reference, and every resulting cache is compared with a
 * fresh cold read of the same committed head.
 */
import { describe, expect, test } from "bun:test";
import {
  VECTOR_CHURN_DEFAULT_MAX_DELTA_ROWS,
  VectorChurnTracker,
  type VectorCommittedHead,
  type VectorReloadDecision,
} from "../src/p97-vector-delta.ts";

const SCOPE = "scope:w106-p106-26";
const LIMIT = VECTOR_CHURN_DEFAULT_MAX_DELTA_ROWS;
const WRITER = "writer-local";

const coldReference = (generation: string, committedRows: number): string[] =>
  Array.from({ length: committedRows }, (_, index) => `${generation}#row-${index}`);

const head = (
  epoch: string,
  committedRows: number,
  writerId: string = WRITER,
): VectorCommittedHead => ({ epoch, committedRows, writerId });

const contiguousLog = (startSeq: number, count: number): number[] =>
  Array.from({ length: count }, (_, index) => startSeq + index);

const hasSequenceGap = (sequences: number[]): boolean =>
  sequences.some((seq, index) => index > 0 && seq <= sequences[index - 1]!);

interface CacheState {
  scopeId: string;
  generation: string;
  rows: string[];
}

class ReplayCacheHarness {
  readonly tracker: VectorChurnTracker;
  cache: CacheState | null = null;
  stagedDeltas: string[][] = [];
  appliedIncremental = 0;
  verifiedFullReloads = 0;
  lastDecision: VectorReloadDecision | null = null;

  constructor(tracker: VectorChurnTracker) {
    this.tracker = tracker;
  }

  observe(nextHead: VectorCommittedHead): VectorReloadDecision {
    const decision = this.tracker.observeCommittedHead(SCOPE, nextHead);
    this.lastDecision = decision;
    this.apply(decision, nextHead);
    return decision;
  }

  private coldState(nextHead: VectorCommittedHead): CacheState {
    return {
      scopeId: SCOPE,
      generation: nextHead.epoch,
      rows: coldReference(nextHead.epoch, nextHead.committedRows),
    };
  }

  private apply(decision: VectorReloadDecision, nextHead: VectorCommittedHead): void {
    if (decision.mode === "incremental") {
      expect(decision.replayEligible).toBe(true);
      expect(this.cache).not.toBeNull();
      expect(this.cache!.generation).toBe(nextHead.epoch);
      const priorRows = this.cache!.rows.length;
      const staged = coldReference(nextHead.epoch, nextHead.committedRows).slice(priorRows);
      expect(staged).toHaveLength(decision.deltaRows!);
      this.stagedDeltas.push(staged);
      this.cache = {
        scopeId: SCOPE,
        generation: nextHead.epoch,
        rows: [...this.cache!.rows, ...staged],
      };
      this.appliedIncremental += 1;
    } else if (decision.mode === "full_rebuild") {
      // Any staged incremental delta must be thrown away before the cold read.
      this.stagedDeltas = [];
      this.cache = this.coldState(nextHead);
      this.verifiedFullReloads += 1;
    } else {
      expect(this.cache).not.toBeNull();
    }
    if (this.cache !== null) {
      expect(this.cache.rows).toEqual(
        coldReference(nextHead.epoch, nextHead.committedRows),
      );
    }
  }
}

describe("p106-26 negative controls: 513-row bound with 512-row recovery control", () => {
  test("matched recovery control: 512 contiguous writes are replayed incrementally and match cold reference", () => {
    const tracker = new VectorChurnTracker({ processId: WRITER });
    const harness = new ReplayCacheHarness(tracker);
    expect(tracker.maxDeltaRows).toBe(LIMIT);
    expect(LIMIT).toBe(512);

    const log = contiguousLog(1, LIMIT);
    expect(hasSequenceGap(log)).toBe(false);
    expect(log).toHaveLength(512);

    const initial = harness.observe(head("generation-1", 100));
    expect(initial).toMatchObject({
      mode: "full_rebuild",
      reason: "initial_load",
      replayEligible: false,
      deltaRows: null,
    });

    const boundary = harness.observe(head("generation-1", 100 + LIMIT));
    expect(boundary).toMatchObject({
      mode: "incremental",
      reason: "delta_within_bound",
      replayEligible: true,
      deltaRows: 512,
    });
    expect(harness.appliedIncremental).toBe(1);
    expect(harness.verifiedFullReloads).toBe(1);
    expect(harness.stagedDeltas).toHaveLength(1);
    expect(harness.cache!.rows).toEqual(coldReference("generation-1", 612));
    expect(tracker.telemetryFor(SCOPE)).toEqual({
      scopeId: SCOPE,
      fullReloads: 1,
      incrementalUpdates: 1,
      pagesRead: 0,
      externalEpochChanges: 0,
    });

    // recordCommittedChange must share the same inclusive 512-row boundary.
    const changeTracker = new VectorChurnTracker({ processId: WRITER });
    const changeBoundary = changeTracker.recordCommittedChange({
      scopeId: SCOPE,
      writerId: WRITER,
      epoch: "generation-1",
      deltaRows: 512,
      pagesRead: 1,
    });
    expect(changeBoundary).toMatchObject({
      mode: "incremental",
      reason: "delta_within_bound",
      replayEligible: true,
      deltaRows: 512,
    });
    expect(changeBoundary.telemetry.fullReloads).toBe(0);
  });

  test("counterexample: 513 contiguous writes must not attempt incremental replay; must trigger verified full reload", () => {
    const tracker = new VectorChurnTracker({ processId: WRITER });
    const harness = new ReplayCacheHarness(tracker);

    harness.observe(head("generation-1", 100));
    expect(harness.stagedDeltas).toHaveLength(0);

    const log = contiguousLog(1, 513);
    expect(hasSequenceGap(log)).toBe(false);
    expect(log).toHaveLength(513);

    const overBound = harness.observe(head("generation-1", 100 + 513));
    expect(overBound).toMatchObject({
      mode: "full_rebuild",
      reason: "delta_exceeds_max_rows",
      replayEligible: false,
      deltaRows: 513,
    });
    expect(harness.appliedIncremental).toBe(0);
    expect(harness.stagedDeltas).toEqual([]);
    expect(harness.verifiedFullReloads).toBe(2);
    expect(harness.cache!.rows).toEqual(coldReference("generation-1", 613));
    expect(overBound.telemetry).toEqual({
      scopeId: SCOPE,
      fullReloads: 2,
      incrementalUpdates: 0,
      pagesRead: 0,
      externalEpochChanges: 0,
    });

    // Same-process change event at 513 forces full_rebuild, never incremental.
    const changeTracker = new VectorChurnTracker({ processId: WRITER });
    const sameProcess513 = changeTracker.recordCommittedChange({
      scopeId: SCOPE,
      writerId: WRITER,
      epoch: "generation-1",
      deltaRows: 513,
      pagesRead: 2,
    });
    expect(sameProcess513).toMatchObject({
      mode: "full_rebuild",
      reason: "delta_exceeds_max_rows",
      replayEligible: false,
      deltaRows: 513,
    });
    expect(sameProcess513.telemetry).toEqual({
      scopeId: SCOPE,
      fullReloads: 1,
      incrementalUpdates: 0,
      pagesRead: 2,
      externalEpochChanges: 0,
    });

    // A foreign writer at the same 513-row event requires full_reload.
    const foreign513 = changeTracker.recordCommittedChange({
      scopeId: SCOPE,
      writerId: "writer-remote",
      epoch: "generation-2",
      deltaRows: 513,
      pagesRead: 3,
    });
    expect(foreign513).toMatchObject({
      mode: "full_rebuild",
      reason: "delta_exceeds_max_rows",
      replayEligible: false,
      deltaRows: 513,
    });

    const foreignSmall = changeTracker.recordCommittedChange({
      scopeId: SCOPE,
      writerId: "writer-remote",
      epoch: "generation-3",
      deltaRows: 2,
      pagesRead: 4,
    });
    expect(foreignSmall).toMatchObject({
      mode: "full_reload",
      reason: "epoch_changed",
      replayEligible: false,
      deltaRows: 2,
    });
    expect(foreignSmall.telemetry.fullReloads).toBe(3);
    expect(foreignSmall.telemetry.incrementalUpdates).toBe(0);
  });
});

describe("p106-26 negative controls: pruned or missing vector_change_log sequence gap", () => {
  test("matched control: contiguous 512-row log segment replays incrementally", () => {
    const tracker = new VectorChurnTracker({ processId: WRITER });
    const harness = new ReplayCacheHarness(tracker);
    harness.observe(head("generation-1", 100));

    const retainedLog = contiguousLog(101, 512);
    expect(retainedLog[0]).toBe(101);
    expect(retainedLog[retainedLog.length - 1]).toBe(612);
    expect(hasSequenceGap(retainedLog)).toBe(false);

    const decision = harness.observe(head("generation-1", 612));
    expect(decision).toMatchObject({
      mode: "incremental",
      reason: "delta_within_bound",
      replayEligible: true,
      deltaRows: 512,
    });
    expect(harness.appliedIncremental).toBe(1);
    expect(harness.cache!.rows).toEqual(coldReference("generation-1", 612));
  });

  test("counterexample: a pruned 513-row gap in vector_change_log forces verified full reload", () => {
    const tracker = new VectorChurnTracker({ processId: WRITER });
    const harness = new ReplayCacheHarness(tracker);
    harness.observe(head("generation-1", 100));

    // The local log was pruned after seq 100; the next retained row is seq 614,
    // so seqs 101..613 (513 rows) are missing from vector_change_log.
    const retainedAfterPrune = contiguousLog(614, 512);
    const missingSeqs = contiguousLog(101, 513);
    expect(missingSeqs).toHaveLength(513);
    expect(hasSequenceGap([100, ...retainedAfterPrune])).toBe(false);
    expect(retainedAfterPrune[0]! - 100 - 1).toBe(513);

    const decision = harness.observe(head("generation-1", 613));
    expect(decision).toMatchObject({
      mode: "full_rebuild",
      reason: "delta_exceeds_max_rows",
      replayEligible: false,
      deltaRows: 513,
    });
    expect(harness.appliedIncremental).toBe(0);
    expect(harness.stagedDeltas).toEqual([]);
    expect(harness.cache!.rows).toEqual(coldReference("generation-1", 613));
    expect(decision.telemetry).toMatchObject({
      fullReloads: 2,
      incrementalUpdates: 0,
    });
  });

  test("counterexample: a log row with missing/unknown sequence count forces verified full reload", () => {
    // Unknown delta (null) must never be treated as zero or replayable.
    const tracker = new VectorChurnTracker({ processId: WRITER });
    expect(tracker.canReplayDelta(null)).toBe(false);
    const missingLocal = tracker.recordCommittedChange({
      scopeId: SCOPE,
      writerId: WRITER,
      epoch: "generation-1",
      deltaRows: Number.NaN as unknown as number,
      pagesRead: 1,
    });
    expect(missingLocal).toMatchObject({
      mode: "full_rebuild",
      reason: "invalid_head",
      replayEligible: false,
      deltaRows: null,
    });
    expect(missingLocal.telemetry).toEqual({
      scopeId: SCOPE,
      fullReloads: 1,
      incrementalUpdates: 0,
      pagesRead: 1,
      externalEpochChanges: 0,
    });

    const missingForeign = tracker.recordCommittedChange({
      scopeId: SCOPE,
      writerId: "writer-remote",
      epoch: "generation-2",
      deltaRows: -1,
      pagesRead: 2,
    });
    expect(missingForeign).toMatchObject({
      mode: "full_reload",
      reason: "invalid_head",
      replayEligible: false,
      deltaRows: null,
    });
    expect(missingForeign.telemetry.fullReloads).toBe(2);
    expect(missingForeign.telemetry.incrementalUpdates).toBe(0);

    // Observed head with a truncated/missing committed row count is invalid too.
    const harness = new ReplayCacheHarness(new VectorChurnTracker({ processId: WRITER }));
    harness.observe(head("generation-1", 100));
    const invalidHead = harness.observe({
      epoch: "generation-1",
      committedRows: -1,
      writerId: WRITER,
    });
    expect(invalidHead).toMatchObject({
      mode: "full_rebuild",
      reason: "invalid_head",
      replayEligible: false,
      deltaRows: null,
    });
    expect(harness.appliedIncremental).toBe(0);
  });
});

describe("p106-26 negative controls: regressed sequence and restored generation", () => {
  test("matched recovery control: contiguous 512-row advance after a rebuild stays incremental", () => {
    const tracker = new VectorChurnTracker({ processId: WRITER });
    const harness = new ReplayCacheHarness(tracker);
    harness.observe(head("generation-1", 100));
    const before = harness.observe(head("generation-1", 612));
    expect(before.mode).toBe("incremental");
    expect(harness.appliedIncremental).toBe(1);

    const after = harness.observe(head("generation-1", 1124));
    expect(after).toMatchObject({
      mode: "incremental",
      reason: "delta_within_bound",
      replayEligible: true,
      deltaRows: 512,
    });
    expect(harness.appliedIncremental).toBe(2);
    expect(harness.cache!.rows).toEqual(coldReference("generation-1", 1124));
  });

  test("counterexample: a regressed sequence discards staged delta and rebuilds to cold reference", () => {
    const tracker = new VectorChurnTracker({ processId: WRITER });
    const harness = new ReplayCacheHarness(tracker);

    harness.observe(head("generation-1", 100));
    const staged = harness.observe(head("generation-1", 612));
    expect(staged.mode).toBe("incremental");
    expect(harness.stagedDeltas).toHaveLength(1);
    expect(harness.cache!.rows).toEqual(coldReference("generation-1", 612));

    const regressed = harness.observe(head("generation-1", 600));
    expect(regressed).toMatchObject({
      mode: "full_rebuild",
      reason: "sequence_regressed",
      replayEligible: false,
      deltaRows: null,
    });
    expect(harness.stagedDeltas).toEqual([]);
    expect(harness.appliedIncremental).toBe(1);
    expect(harness.cache!.rows).toEqual(coldReference("generation-1", 600));
    expect(harness.cache!.rows).toHaveLength(600);
    expect(regressed.telemetry).toEqual({
      scopeId: SCOPE,
      fullReloads: 2,
      incrementalUpdates: 1,
      pagesRead: 0,
      externalEpochChanges: 0,
    });

    // Post-rebuild state must resume cleanly from the regressed baseline.
    const resumed = harness.observe(head("generation-1", 612));
    expect(resumed).toMatchObject({
      mode: "incremental",
      reason: "delta_within_bound",
      replayEligible: true,
      deltaRows: 12,
    });
    expect(harness.cache!.rows).toEqual(coldReference("generation-1", 612));
  });

  test("counterexample: a restored generation discards staged delta and rebuilds cleanly to cold reference", () => {
    const tracker = new VectorChurnTracker({ processId: WRITER });
    const harness = new ReplayCacheHarness(tracker);

    harness.observe(head("generation-1", 100));
    const staged = harness.observe(head("generation-1", 612));
    expect(staged.mode).toBe("incremental");
    expect(harness.stagedDeltas).toHaveLength(1);

    const moved = harness.observe(head("generation-2", 140, "writer-remote"));
    expect(moved).toMatchObject({
      mode: "full_rebuild",
      reason: "epoch_changed",
      replayEligible: false,
      deltaRows: null,
    });
    expect(harness.cache!.generation).toBe("generation-2");
    expect(harness.cache!.rows).toEqual(coldReference("generation-2", 140));
    expect(moved.telemetry.externalEpochChanges).toBe(1);

    // Restoring an older generation label is still an epoch change; stale
    // staged rows from generation-1 must not be served.
    const restored = harness.observe(head("generation-1", 60));
    expect(restored).toMatchObject({
      mode: "full_rebuild",
      reason: "epoch_changed",
      replayEligible: false,
      deltaRows: null,
    });
    expect(harness.stagedDeltas).toEqual([]);
    expect(harness.appliedIncremental).toBe(1);
    expect(harness.cache!.generation).toBe("generation-1");
    expect(harness.cache!.rows).toEqual(coldReference("generation-1", 60));
    expect(harness.cache!.rows).not.toEqual(coldReference("generation-1", 612));
    expect(restored.telemetry).toEqual({
      scopeId: SCOPE,
      fullReloads: 3,
      incrementalUpdates: 1,
      pagesRead: 0,
      externalEpochChanges: 1,
    });
  });
});
