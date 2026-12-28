import { describe, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { VectorChurnTracker, type VectorReloadTelemetry } from "../src/p97-vector-delta.ts";

const SCOPE_A = join(tmpdir(), "p97-18-scope-a");
const SCOPE_B = join(tmpdir(), "p97-18-scope-b");
const event = (scopeId: string, writerId: string, epoch: number, deltaRows: number, pagesRead: number) =>
  ({ scopeId, writerId, epoch, deltaRows, pagesRead });

describe("p97-18 vector delta multi-process churn tracker", () => {
  test("same-process mutations stay incremental through the default 512-row bound", () => {
    const tracker = new VectorChurnTracker({ processId: "proc-a" });
    const first = tracker.recordCommittedChange(event(SCOPE_A, "proc-a", 1, 8, 1));
    const boundary = tracker.recordCommittedChange(event(SCOPE_A, "proc-a", 2, 512, 2));

    expect(first).toMatchObject({ mode: "incremental", replayEligible: true });
    expect(boundary).toMatchObject({ mode: "incremental", replayEligible: true });
    const telemetry: VectorReloadTelemetry | null = tracker.telemetry(SCOPE_A);
    expect(telemetry).toEqual({
      scopeId: SCOPE_A,
      fullReloads: 0,
      incrementalUpdates: 2,
      pagesRead: 3,
      externalEpochChanges: 0,
    });
  });

  test("detects a second writer through an external epoch reload", () => {
    const tracker = new VectorChurnTracker({ processId: "proc-a", maxDeltaRows: 512 });
    tracker.recordCommittedChange(event(SCOPE_A, "proc-a", 1, 4, 1));
    const secondWriter = tracker.recordCommittedChange(event(SCOPE_A, "proc-b", 2, 4, 5));

    expect(secondWriter).toMatchObject({ mode: "full_reload", replayEligible: false });
    expect(tracker.telemetry(SCOPE_A)).toEqual({
      scopeId: SCOPE_A,
      fullReloads: 1,
      incrementalUpdates: 1,
      pagesRead: 6,
      externalEpochChanges: 1,
    });
  });

  test("a gap larger than maxDeltaRows forces a safe full rebuild", () => {
    const tracker = new VectorChurnTracker({ processId: "proc-a", maxDeltaRows: 512 });
    const gap = tracker.recordCommittedChange(event(SCOPE_B, "proc-b", 9, 513, 7));

    expect(gap).toMatchObject({ mode: "full_rebuild", replayEligible: false });
    expect(tracker.telemetry(SCOPE_B)).toEqual({
      scopeId: SCOPE_B,
      fullReloads: 1,
      incrementalUpdates: 0,
      pagesRead: 7,
      externalEpochChanges: 1,
    });
  });
});
