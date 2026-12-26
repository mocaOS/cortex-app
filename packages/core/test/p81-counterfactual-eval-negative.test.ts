/**
 * Independent negative/failure controls for paired counterfactual evaluation.
 *
 * Imports only the frozen contract symbols from
 * "../src/p81-counterfactual-eval.ts".
 *
 * Each control starts from an otherwise matched card-on/card-off pair and breaks
 * exactly one pairing precondition, proving that evaluatePairedCardOnVsCardOff
 * reports valid: false and sets the corresponding mismatch flag.
 */

import { describe, expect, test } from "bun:test";

import {
  P81_COUNTERFACTUAL_SCHEMA,
  evaluatePairedCardOnVsCardOff,
  type CounterfactualEffectReport,
  type PairedCounterfactualWorld,
} from "../src/p81-counterfactual-eval.ts";

function matchedPair(
  overrides: Partial<PairedCounterfactualWorld> = {},
): PairedCounterfactualWorld {
  return {
    worldId: "control-world-1",
    procedureVersion: 2,
    cardOnToolDigest: "tool-digest-alpha",
    cardOffToolDigest: "tool-digest-alpha",
    cardOnInitialStateDigest: "state-digest-alpha",
    cardOffInitialStateDigest: "state-digest-alpha",
    cardOnDifficulty: 0.4,
    cardOffDifficulty: 0.4,
    cardOnSuccess: true,
    cardOffSuccess: false,
    ...overrides,
  };
}

function expectInvalidReport(report: CounterfactualEffectReport): void {
  expect(report.schema).toBe(P81_COUNTERFACTUAL_SCHEMA);
  expect(report.valid).toBe(false);
  expect(Array.isArray(report.reasons)).toBe(true);
  expect(report.reasons.length).toBeGreaterThan(0);
  for (const reason of report.reasons) {
    expect(typeof reason).toBe("string");
    expect(reason.length).toBeGreaterThan(0);
  }
}

describe("evaluatePairedCardOnVsCardOff negative controls", () => {
  test("matched control pair is valid so failures are attributable", () => {
    const report = evaluatePairedCardOnVsCardOff([
      matchedPair({ worldId: "matched-1" }),
      matchedPair({
        worldId: "matched-2",
        cardOnSuccess: false,
        cardOffSuccess: false,
      }),
    ]);

    expect(report.schema).toBe(P81_COUNTERFACTUAL_SCHEMA);
    expect(report.valid).toBe(true);
    expect(report.evaluatedPairs).toBe(2);
    expect(report.leakageDetected).toBe(false);
    expect(report.difficultyMismatchDetected).toBe(false);
    expect(report.toolOrStateMismatchDetected).toBe(false);
    expect(report.reasons).toEqual([]);
  });

  test("fails when a pair has prior-run leakage", () => {
    const report = evaluatePairedCardOnVsCardOff([
      matchedPair({ worldId: "clean-world" }),
      matchedPair({ worldId: "leaked-world", priorRunLeakage: true }),
    ]);

    expectInvalidReport(report);
    expect(report.evaluatedPairs).toBe(2);
    expect(report.leakageDetected).toBe(true);
    expect(report.difficultyMismatchDetected).toBe(false);
    expect(report.toolOrStateMismatchDetected).toBe(false);
  });

  test("fails when paired task difficulties differ", () => {
    const report = evaluatePairedCardOnVsCardOff([
      matchedPair({ worldId: "clean-world" }),
      matchedPair({
        worldId: "harder-card-off-world",
        cardOnDifficulty: 0.25,
        cardOffDifficulty: 0.75,
      }),
    ]);

    expectInvalidReport(report);
    expect(report.evaluatedPairs).toBe(2);
    expect(report.leakageDetected).toBe(false);
    expect(report.difficultyMismatchDetected).toBe(true);
    expect(report.toolOrStateMismatchDetected).toBe(false);
  });

  test("fails when the tool digest differs between arms", () => {
    const report = evaluatePairedCardOnVsCardOff([
      matchedPair({ worldId: "clean-world" }),
      matchedPair({
        worldId: "tool-mismatch-world",
        cardOnToolDigest: "tool-digest-alpha",
        cardOffToolDigest: "tool-digest-beta",
      }),
    ]);

    expectInvalidReport(report);
    expect(report.evaluatedPairs).toBe(2);
    expect(report.leakageDetected).toBe(false);
    expect(report.difficultyMismatchDetected).toBe(false);
    expect(report.toolOrStateMismatchDetected).toBe(true);
  });

  test("fails when the initial state digest differs between arms", () => {
    const report = evaluatePairedCardOnVsCardOff([
      matchedPair({ worldId: "clean-world" }),
      matchedPair({
        worldId: "state-mismatch-world",
        cardOnInitialStateDigest: "state-digest-alpha",
        cardOffInitialStateDigest: "state-digest-beta",
      }),
    ]);

    expectInvalidReport(report);
    expect(report.evaluatedPairs).toBe(2);
    expect(report.leakageDetected).toBe(false);
    expect(report.difficultyMismatchDetected).toBe(false);
    expect(report.toolOrStateMismatchDetected).toBe(true);
  });

  test("fails and flags all three violations when every precondition is broken", () => {
    const report = evaluatePairedCardOnVsCardOff([
      matchedPair({
        worldId: "fully-mismatched-world",
        priorRunLeakage: true,
        cardOnDifficulty: 0.3,
        cardOffDifficulty: 0.8,
        cardOnToolDigest: "tool-digest-alpha",
        cardOffToolDigest: "tool-digest-gamma",
        cardOnInitialStateDigest: "state-digest-alpha",
        cardOffInitialStateDigest: "state-digest-gamma",
      }),
    ]);

    expectInvalidReport(report);
    expect(report.evaluatedPairs).toBe(1);
    expect(report.leakageDetected).toBe(true);
    expect(report.difficultyMismatchDetected).toBe(true);
    expect(report.toolOrStateMismatchDetected).toBe(true);
  });
});
