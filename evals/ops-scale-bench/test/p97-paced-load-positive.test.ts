/**
 * Positive control for the p97 paced-load contract.
 * Exercises runPacedLoadProfile from ../src/p97-paced-load.ts: every
 * acknowledged learning write must reach a terminal state, and reads that
 * time out during a simulated worker pause must be accounted for without
 * losing events.
 */

import { describe, expect, test } from "bun:test";

import { runPacedLoadProfile } from "../src/p97-paced-load.ts";

type PacedLoadResult = Awaited<ReturnType<typeof runPacedLoadProfile>>;

function expectReconciled(result: PacedLoadResult, eventsCount: number): void {
  expect(result.acknowledged).toBe(eventsCount);
  expect(result.terminal).toBe(eventsCount);
  expect(result.reconciled).toBe(true);
  expect(Number.isInteger(result.timedOutReads)).toBe(true);
  expect(result.timedOutReads).toBeGreaterThanOrEqual(0);
  expect(Number.isFinite(result.commitToUsableP95Ms)).toBe(true);
  expect(result.commitToUsableP95Ms).toBeGreaterThanOrEqual(0);
  expect(Number.isFinite(result.drainAfterPauseMs)).toBe(true);
  expect(result.drainAfterPauseMs).toBeGreaterThanOrEqual(0);
}

describe("p97 paced load positive control", () => {
  test("reconciles every acknowledged event to terminal without timed-out reads", async () => {
    const result = await runPacedLoadProfile({ eventsCount: 24, readEvery: 4 });
    expectReconciled(result, 24);
    expect(result.timedOutReads).toBe(0);
  });

  test("accounts for timed-out reads during a simulated worker pause", async () => {
    const result = await runPacedLoadProfile({
      eventsCount: 20,
      readEvery: 2,
      pauseAt: 10,
      pauseDurationMs: 25,
    });
    expectReconciled(result, 20);
    expect(result.timedOutReads).toBeGreaterThan(0);
  });

  test("keeps deterministic reconciliation across repeated and minimal profiles", async () => {
    const input = { eventsCount: 8, readEvery: 1, pauseAt: 4, pauseDurationMs: 5 };
    const first = await runPacedLoadProfile(input);
    const second = await runPacedLoadProfile({ ...input });
    expectReconciled(first, 8);
    expectReconciled(second, 8);
    expect(first.acknowledged).toBe(second.acknowledged);
    expect(first.terminal).toBe(second.terminal);
    expect(first.timedOutReads).toBe(second.timedOutReads);
    expect(first.reconciled).toBe(second.reconciled);

    const minimal = await runPacedLoadProfile({ eventsCount: 1 });
    expectReconciled(minimal, 1);
  });
});
