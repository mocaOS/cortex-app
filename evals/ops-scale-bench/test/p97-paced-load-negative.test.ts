import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { runPacedLoadProfile } from "../src/p97-paced-load.ts";

type PacedLoadResult = Awaited<ReturnType<typeof runPacedLoadProfile>>;

const previousTmp = process.env.TMPDIR;
let sandbox = "";

beforeAll(() => {
  sandbox = mkdtempSync(join(tmpdir(), "cortex-p97-paced-load-"));
  process.env.TMPDIR = sandbox;
});

afterAll(() => {
  if (previousTmp === undefined) delete process.env.TMPDIR;
  else process.env.TMPDIR = previousTmp;
  rmSync(sandbox, { recursive: true, force: true });
});

function expectReconciled(report: PacedLoadResult, eventsCount: number): void {
  expect(report.acknowledged).toBe(eventsCount);
  expect(report.terminal).toBe(eventsCount);
  expect(report.terminal).toBe(report.acknowledged);
  expect(report.reconciled).toBe(true);
  expect(Number.isInteger(report.timedOutReads)).toBe(true);
  expect(report.timedOutReads).toBeGreaterThanOrEqual(0);
  expect(Number.isFinite(report.commitToUsableP95Ms)).toBe(true);
  expect(report.commitToUsableP95Ms).toBeGreaterThanOrEqual(0);
  expect(Number.isFinite(report.drainAfterPauseMs)).toBe(true);
  expect(report.drainAfterPauseMs).toBeGreaterThanOrEqual(0);
}

describe("p97 paced load negative accounting", () => {
  test("clean paced run accounts for every acknowledged event", async () => {
    expectReconciled(await runPacedLoadProfile({ eventsCount: 12, readEvery: 3 }), 12);
  });

  test("simulated worker pause never drops events or hides timed-out reads", async () => {
    const report = await runPacedLoadProfile({
      eventsCount: 18,
      readEvery: 2,
      pauseAt: 6,
      pauseDurationMs: 40,
    });
    expectReconciled(report, 18);
  });

  test("dense reads across a pause stay distinct from write acknowledgement", async () => {
    const report = await runPacedLoadProfile({
      eventsCount: 10,
      readEvery: 1,
      pauseAt: 2,
      pauseDurationMs: 75,
    });
    expectReconciled(report, 10);
    expect(report.timedOutReads).not.toBeNaN();
  });
});
