/**
 * Wave 81 — Counterfactual evaluation independent positive control.
 *
 * Consumes only the frozen symbols from ../src/p81-counterfactual-eval.ts and
 * proves that ten cleanly paired card-on/card-off worlds with identical tools,
 * initial state, and task difficulty recover an exact incremental success lift
 * of 0.3 with no leakage, difficulty mismatch, or tool/state mismatch.
 */

import { describe, expect, test } from "bun:test";

import {
  P81_COUNTERFACTUAL_SCHEMA,
  evaluatePairedCardOnVsCardOff,
  type CounterfactualEffectReport,
  type PairedCounterfactualWorld,
} from "../src/p81-counterfactual-eval.ts";

const TOOL_DIGEST = "sha256:p81-positive-tools";
const STATE_DIGEST = "sha256:p81-positive-initial-state";
const DIFFICULTY = 0.5;
const PROCEDURE_VERSION = 2;

/**
 * Ten paired worlds:
 *  - card_on succeeds on worlds 1-5 (5/10 = 0.5);
 *  - card_off succeeds on worlds 1-2 (2/10 = 0.2);
 *  - paired differences: worlds 3-5 are card-on wins (+3), the other seven
 *    are ties, so both rate difference and mean paired difference equal 0.3.
 */
function buildCleanlyPairedWorlds(): PairedCounterfactualWorld[] {
  const worlds: PairedCounterfactualWorld[] = [];

  for (let index = 0; index < 10; index += 1) {
    const cardOnSuccess = index < 5;
    const cardOffSuccess = index < 2;

    worlds.push({
      worldId: `world:p81-counterfactual-${String(index + 1).padStart(2, "0")}`,
      procedureVersion: PROCEDURE_VERSION,
      cardOnToolDigest: TOOL_DIGEST,
      cardOffToolDigest: TOOL_DIGEST,
      cardOnInitialStateDigest: STATE_DIGEST,
      cardOffInitialStateDigest: STATE_DIGEST,
      cardOnDifficulty: DIFFICULTY,
      cardOffDifficulty: DIFFICULTY,
      priorRunLeakage: false,
      cardOnSuccess,
      cardOffSuccess,
    });
  }

  return worlds;
}

describe("p81-counterfactual-eval positive control", () => {
  test("ten cleanly paired worlds recover exact 0.3 incremental success lift", () => {
    const pairs = buildCleanlyPairedWorlds();
    expect(pairs).toHaveLength(10);
    expect(new Set(pairs.map((pair) => pair.worldId)).size).toBe(10);

    for (const pair of pairs) {
      expect(pair.cardOnToolDigest).toBe(pair.cardOffToolDigest);
      expect(pair.cardOnInitialStateDigest).toBe(pair.cardOffInitialStateDigest);
      expect(pair.cardOnDifficulty).toBe(pair.cardOffDifficulty);
      expect(pair.priorRunLeakage).toBe(false);
    }

    const report: CounterfactualEffectReport =
      evaluatePairedCardOnVsCardOff(pairs);

    expect(P81_COUNTERFACTUAL_SCHEMA).toBe("cortex/p81-counterfactual@1");
    expect(report.schema).toBe(P81_COUNTERFACTUAL_SCHEMA);
    expect(report.valid).toBe(true);
    expect(report.evaluatedPairs).toBe(10);
    expect(report.cardOnRate).toBe(0.5);
    expect(report.cardOffRate).toBe(0.2);
    expect(report.incrementalSuccessLift).toBe(0.3);
    expect(report.leakageDetected).toBe(false);
    expect(report.difficultyMismatchDetected).toBe(false);
    expect(report.toolOrStateMismatchDetected).toBe(false);
    expect(Array.isArray(report.reasons)).toBe(true);
  });

  test("repeated evaluation of the same clean pair set is deterministic", () => {
    const pairs = buildCleanlyPairedWorlds();

    const first = evaluatePairedCardOnVsCardOff(pairs);
    const second = evaluatePairedCardOnVsCardOff(pairs);

    expect(second).toEqual(first);
    expect(second.valid).toBe(true);
    expect(second.incrementalSuccessLift).toBe(0.3);
    expect(second.leakageDetected).toBe(false);
    expect(second.difficultyMismatchDetected).toBe(false);
  });
});
