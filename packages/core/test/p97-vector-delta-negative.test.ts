/** Negative controls: second-writer epoch changes and oversized gaps force full reloads. */
import { describe, expect, test } from "bun:test";
import { VECTOR_CHURN_DEFAULT_MAX_DELTA_ROWS, VectorChurnTracker, type VectorCommittedHead } from "../src/p97-vector-delta.ts";

const SCOPE = "scope:p97-26";
const head = (epoch: string, committedRows: number, writerId: string): VectorCommittedHead => ({ epoch, committedRows, writerId });

describe("p97-26 vector churn tracker negative", () => {
  test("second-writer epoch change forces full reload instead of a stale incremental hit", () => {
    const tracker = new VectorChurnTracker({ processId: "writer-a" });
    expect(tracker.maxDeltaRows).toBe(VECTOR_CHURN_DEFAULT_MAX_DELTA_ROWS);
    expect(VECTOR_CHURN_DEFAULT_MAX_DELTA_ROWS).toBe(512);
    expect(tracker.telemetryFor(SCOPE)).toBeNull();
    expect(tracker.canReplayDelta(null)).toBe(false);

    const initial = tracker.observeCommittedHead(SCOPE, head("epoch-1", 10, "writer-a"));
    expect(initial.mode).toBe("full_rebuild");
    expect(initial.reason).toBe("initial_load");
    expect(initial.replayEligible).toBe(false);
    expect(initial.deltaRows).toBeNull();

    tracker.noteIncrementalMutation(SCOPE, 2);
    expect(tracker.telemetryFor(SCOPE)).toEqual({ scopeId: SCOPE, fullReloads: 1, incrementalUpdates: 1, pagesRead: 0, externalEpochChanges: 0 });

    const changed = tracker.observeCommittedHead(SCOPE, head("epoch-2", 12, "writer-b"));
    expect(changed.mode).toBe("full_rebuild");
    expect(changed.reason).toBe("epoch_changed");
    expect(changed.replayEligible).toBe(false);
    expect(changed.deltaRows).toBeNull();
    expect(changed.telemetry.fullReloads).toBe(2);
    expect(changed.telemetry.externalEpochChanges).toBe(1);
    expect(changed.telemetry.incrementalUpdates).toBe(1);

    const secondWriter = new VectorChurnTracker({ processId: "writer-b" });
    expect(secondWriter.observeCommittedHead(SCOPE, head("epoch-2", 12, "writer-b")).mode).toBe("full_rebuild");
    expect(secondWriter.telemetryFor(SCOPE)?.externalEpochChanges).toBe(0);
  });

  test("committed gap above maxDeltaRows forces full rebuild and never replays a partial cache", () => {
    const tracker = new VectorChurnTracker({ processId: "writer-a", maxDeltaRows: 512 });
    tracker.observeCommittedHead(SCOPE, head("epoch-1", 100, "writer-a"));
    tracker.noteIncrementalMutation(SCOPE, 3);
    expect(tracker.telemetryFor(SCOPE)?.incrementalUpdates).toBe(1);

    const gap = tracker.observeCommittedHead(SCOPE, head("epoch-1", 616, "writer-a"));
    expect(gap.mode).toBe("full_rebuild");
    expect(gap.reason).toBe("delta_exceeds_max_rows");
    expect(gap.replayEligible).toBe(false);
    expect(gap.deltaRows).toBe(513);
    expect(gap.telemetry.fullReloads).toBe(2);
    expect(gap.telemetry.incrementalUpdates).toBe(1);
    expect(gap.telemetry.externalEpochChanges).toBe(0);

    const boundary = tracker.observeCommittedHead(SCOPE, head("epoch-1", 1128, "writer-a"));
    expect(boundary.mode).toBe("incremental");
    expect(boundary.reason).toBe("delta_within_bound");
    expect(boundary.replayEligible).toBe(true);
    expect(boundary.deltaRows).toBe(512);
    expect(boundary.telemetry.incrementalUpdates).toBe(2);
    expect(boundary.telemetry.fullReloads).toBe(2);
  });

  test("unknown telemetry stays null and committed changes converge with observed heads", () => {
    const tracker = new VectorChurnTracker({ processId: "writer-a" });
    expect(tracker.telemetry("scope:never-observed")).toBeNull();
    expect(tracker.observeCommittedHead(SCOPE, head("epoch-1", 100, "writer-a")).mode).toBe("full_rebuild");
    const changed = tracker.recordCommittedChange({
      scopeId: SCOPE,
      writerId: "writer-a",
      epoch: "epoch-1",
      deltaRows: 2,
      pagesRead: 1,
    });
    expect(changed).toMatchObject({ mode: "incremental", replayEligible: true });
    expect(tracker.telemetry(SCOPE)?.incrementalUpdates).toBe(1);
    const converged = tracker.observeCommittedHead(SCOPE, head("epoch-1", 102, "writer-a"));
    expect(converged.mode).toBe("noop");
    expect(converged.reason).toBe("up_to_date");
    expect(tracker.telemetry(SCOPE)?.incrementalUpdates).toBe(1);
    expect(tracker.telemetryFor(SCOPE)).toEqual({
      scopeId: SCOPE,
      fullReloads: 1,
      incrementalUpdates: 1,
      pagesRead: 1,
      externalEpochChanges: 0,
    });
  });
});
