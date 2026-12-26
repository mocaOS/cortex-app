/**
 * Independent negative/failure controls for contention accounting.
 *
 * Imports only the frozen contract from "../src/p80-contention-accounting.ts".
 * Proves summarizeContentionAccounting fails (ok: false) when:
 *   1. offered arrivals are omitted or lost (lostArrivalsCount > 0);
 *   2. accepted writes are not retained as independent facts (lostWritesCount > 0);
 *   3. calls time out or error (timedOut > 0 or errored > 0);
 *   4. the five-run p95 stability ratio exceeds 1.25.
 */

import { describe, expect, test } from "bun:test";

import {
  P80_CONTENTION_SCHEMA,
  summarizeContentionAccounting,
  type ContentionAccountingReport,
  type ContentionLoadObservation,
} from "../src/p80-contention-accounting.ts";

const CLEAN_OBSERVATION: ContentionLoadObservation = {
  offeredArrivals: 40,
  completedOk: 40,
  rejectedAdmission: 0,
  timedOut: 0,
  cancelled: 0,
  errored: 0,
  acceptedWrites: 10,
  retainedIndependentFacts: 10,
  runP95Ms: [100, 104, 98, 102, 101],
};

function observation(
  overrides: Partial<ContentionLoadObservation> = {},
): ContentionLoadObservation {
  return {
    ...CLEAN_OBSERVATION,
    ...overrides,
    runP95Ms: [...(overrides.runP95Ms ?? CLEAN_OBSERVATION.runP95Ms)],
  };
}

function expectFailureReport(report: ContentionAccountingReport): void {
  expect(report.schema).toBe(P80_CONTENTION_SCHEMA);
  expect(report.ok).toBe(false);
  expect(Array.isArray(report.reasons)).toBe(true);
  expect(report.reasons.length).toBeGreaterThan(0);
  expect(
    report.reasons.every(
      (reason) => typeof reason === "string" && reason.length > 0,
    ),
  ).toBe(true);
}

describe("p80 contention accounting independent negative controls", () => {
  test("clean, fully accounted observation is a non-vacuous passing control", () => {
    expect(P80_CONTENTION_SCHEMA).toBe("cortex/p80-contention@1");

    const report = summarizeContentionAccounting(observation());

    expect(report.schema).toBe(P80_CONTENTION_SCHEMA);
    expect(report.ok).toBe(true);
    expect(report.accountedArrivals).toBe(40);
    expect(report.lostArrivalsCount).toBe(0);
    expect(report.lostWritesCount).toBe(0);
    expect(report.stabilityPassed).toBe(true);
    expect(Number.isFinite(report.runStabilityRatio)).toBe(true);
    expect(report.runStabilityRatio).toBeLessThanOrEqual(1.25);
    expect(Array.isArray(report.reasons)).toBe(true);
  });

  test("omitted arrivals fail accounting with lostArrivalsCount > 0", () => {
    const report = summarizeContentionAccounting(
      observation({
        offeredArrivals: 40,
        completedOk: 32,
        rejectedAdmission: 0,
        timedOut: 0,
        cancelled: 0,
        errored: 0,
      }),
    );

    expectFailureReport(report);
    expect(report.accountedArrivals).toBe(32);
    expect(report.lostArrivalsCount).toBe(8);
    expect(report.lostWritesCount).toBe(0);
    expect(report.stabilityPassed).toBe(true);
  });

  test("partial arrivals across dispositions still fail when any arrival is lost", () => {
    const report = summarizeContentionAccounting(
      observation({
        offeredArrivals: 60,
        completedOk: 30,
        rejectedAdmission: 10,
        timedOut: 0,
        cancelled: 5,
        errored: 0,
      }),
    );

    expectFailureReport(report);
    expect(report.accountedArrivals).toBe(45);
    expect(report.lostArrivalsCount).toBe(15);
    expect(report.lostWritesCount).toBe(0);
    expect(report.stabilityPassed).toBe(true);
  });

  test("accepted writes missing from retained independent facts fail with lostWritesCount > 0", () => {
    const report = summarizeContentionAccounting(
      observation({
        acceptedWrites: 15,
        retainedIndependentFacts: 12,
      }),
    );

    expectFailureReport(report);
    expect(report.accountedArrivals).toBe(40);
    expect(report.lostArrivalsCount).toBe(0);
    expect(report.lostWritesCount).toBe(3);
    expect(report.stabilityPassed).toBe(true);
  });

  test("a single lost accepted write fails even when everything else is clean", () => {
    const report = summarizeContentionAccounting(
      observation({
        acceptedWrites: 7,
        retainedIndependentFacts: 6,
      }),
    );

    expectFailureReport(report);
    expect(report.accountedArrivals).toBe(40);
    expect(report.lostArrivalsCount).toBe(0);
    expect(report.lostWritesCount).toBe(1);
    expect(report.stabilityPassed).toBe(true);
  });

  test("timeouts fail accounting even when all offered arrivals are accounted for", () => {
    const report = summarizeContentionAccounting(
      observation({
        offeredArrivals: 40,
        completedOk: 35,
        rejectedAdmission: 0,
        timedOut: 5,
        cancelled: 0,
        errored: 0,
      }),
    );

    expectFailureReport(report);
    expect(report.accountedArrivals).toBe(40);
    expect(report.lostArrivalsCount).toBe(0);
    expect(report.lostWritesCount).toBe(0);
    expect(report.stabilityPassed).toBe(true);
  });

  test("rejected calls plus timeouts are accounted as arrivals yet still fail", () => {
    const report = summarizeContentionAccounting(
      observation({
        offeredArrivals: 40,
        completedOk: 25,
        rejectedAdmission: 10,
        timedOut: 5,
        cancelled: 0,
        errored: 0,
      }),
    );

    expectFailureReport(report);
    expect(report.accountedArrivals).toBe(40);
    expect(report.lostArrivalsCount).toBe(0);
    expect(report.lostWritesCount).toBe(0);
    expect(report.stabilityPassed).toBe(true);
  });

  test("errored calls fail accounting even when all offered arrivals are accounted for", () => {
    const report = summarizeContentionAccounting(
      observation({
        offeredArrivals: 40,
        completedOk: 35,
        rejectedAdmission: 0,
        timedOut: 0,
        cancelled: 0,
        errored: 5,
      }),
    );

    expectFailureReport(report);
    expect(report.accountedArrivals).toBe(40);
    expect(report.lostArrivalsCount).toBe(0);
    expect(report.lostWritesCount).toBe(0);
    expect(report.stabilityPassed).toBe(true);
  });

  test("rejected and cancelled dispositions count toward accounted arrivals", () => {
    const report = summarizeContentionAccounting(
      observation({
        offeredArrivals: 40,
        completedOk: 25,
        rejectedAdmission: 10,
        timedOut: 0,
        cancelled: 5,
        errored: 0,
      }),
    );

    expect(report.schema).toBe(P80_CONTENTION_SCHEMA);
    expect(report.accountedArrivals).toBe(40);
    expect(report.lostArrivalsCount).toBe(0);
    expect(report.lostWritesCount).toBe(0);
  });

  test("unstable five-run p95 ratio above 1.25 fails stability and accounting", () => {
    const report = summarizeContentionAccounting(
      observation({
        runP95Ms: [100, 100, 100, 100, 300],
      }),
    );

    expectFailureReport(report);
    expect(report.stabilityPassed).toBe(false);
    expect(report.runStabilityRatio).toBeGreaterThan(1.25);
    expect(report.accountedArrivals).toBe(40);
    expect(report.lostArrivalsCount).toBe(0);
    expect(report.lostWritesCount).toBe(0);
  });

  test("moderately unstable five-run p95 ratio just over 1.25 also fails stability", () => {
    const report = summarizeContentionAccounting(
      observation({
        runP95Ms: [100, 100, 100, 100, 140],
      }),
    );

    expectFailureReport(report);
    expect(report.stabilityPassed).toBe(false);
    expect(report.runStabilityRatio).toBeGreaterThan(1.25);
    expect(report.accountedArrivals).toBe(40);
    expect(report.lostArrivalsCount).toBe(0);
    expect(report.lostWritesCount).toBe(0);
  });

  test("five-run p95 ratio at the 1.25 boundary remains within the stability threshold", () => {
    const report = summarizeContentionAccounting(
      observation({
        runP95Ms: [100, 100, 100, 100, 125],
      }),
    );

    expect(report.schema).toBe(P80_CONTENTION_SCHEMA);
    expect(report.ok).toBe(true);
    expect(report.stabilityPassed).toBe(true);
    expect(report.runStabilityRatio).toBeLessThanOrEqual(1.25);
    expect(report.lostArrivalsCount).toBe(0);
    expect(report.lostWritesCount).toBe(0);
  });
});
