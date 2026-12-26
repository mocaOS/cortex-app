import { describe, expect, test } from 'bun:test';
import {
  P81_COUNTERFACTUAL_SCHEMA,
  evaluatePairedCardOnVsCardOff,
  type PairedCounterfactualWorld,
} from '../src/p81-counterfactual-eval';

function pair(
  overrides: Partial<PairedCounterfactualWorld> = {},
): PairedCounterfactualWorld {
  return {
    worldId: 'world-1',
    procedureVersion: 3,
    cardOnToolDigest: 'tools-a',
    cardOffToolDigest: 'tools-a',
    cardOnInitialStateDigest: 'state-a',
    cardOffInitialStateDigest: 'state-a',
    cardOnDifficulty: 0.5,
    cardOffDifficulty: 0.5,
    cardOnSuccess: true,
    cardOffSuccess: false,
    ...overrides,
  };
}

describe('evaluatePairedCardOnVsCardOff', () => {
  test('recovers a known incremental success effect from matched pairs', () => {
    const report = evaluatePairedCardOnVsCardOff([
      pair({ worldId: 'w1', cardOnSuccess: true, cardOffSuccess: false }),
      pair({ worldId: 'w2', cardOnSuccess: true, cardOffSuccess: false }),
      pair({ worldId: 'w3', cardOnSuccess: true, cardOffSuccess: false }),
      pair({ worldId: 'w4', cardOnSuccess: false, cardOffSuccess: false }),
    ]);

    expect(report.schema).toBe(P81_COUNTERFACTUAL_SCHEMA);
    expect(report.valid).toBe(true);
    expect(report.evaluatedPairs).toBe(4);
    expect(report.cardOnRate).toBeCloseTo(0.75, 10);
    expect(report.cardOffRate).toBeCloseTo(0, 10);
    expect(report.incrementalSuccessLift).toBeCloseTo(0.75, 10);
    expect(report.leakageDetected).toBe(false);
    expect(report.difficultyMismatchDetected).toBe(false);
    expect(report.toolOrStateMismatchDetected).toBe(false);
    expect(report.reasons).toEqual([]);
  });

  test('reports equal rates when card-on and card-off succeed identically', () => {
    const report = evaluatePairedCardOnVsCardOff([
      pair({ worldId: 'w1', cardOnSuccess: true, cardOffSuccess: true }),
      pair({ worldId: 'w2', cardOnSuccess: false, cardOffSuccess: false }),
    ]);

    expect(report.valid).toBe(true);
    expect(report.cardOnRate).toBe(0.5);
    expect(report.cardOffRate).toBe(0.5);
    expect(report.incrementalSuccessLift).toBe(0);
    expect(report.reasons).toEqual([]);
  });

  test('flags prior-run leakage on any pair', () => {
    const report = evaluatePairedCardOnVsCardOff([
      pair({ worldId: 'w1' }),
      pair({ worldId: 'w2', priorRunLeakage: true }),
    ]);

    expect(report.valid).toBe(false);
    expect(report.leakageDetected).toBe(true);
    expect(report.reasons).toContain('prior_run_leakage');
  });

  test('flags difficulty mismatch on any pair', () => {
    const report = evaluatePairedCardOnVsCardOff([
      pair({ worldId: 'w1' }),
      pair({ worldId: 'w2', cardOffDifficulty: 0.75 }),
    ]);

    expect(report.valid).toBe(false);
    expect(report.difficultyMismatchDetected).toBe(true);
    expect(report.reasons).toContain('difficulty_mismatch');
  });

  test('flags tool digest mismatch on any pair', () => {
    const report = evaluatePairedCardOnVsCardOff([
      pair({ worldId: 'w1' }),
      pair({ worldId: 'w2', cardOffToolDigest: 'tools-b' }),
    ]);

    expect(report.valid).toBe(false);
    expect(report.toolOrStateMismatchDetected).toBe(true);
    expect(report.reasons).toContain('tool_or_state_mismatch');
  });

  test('flags initial state digest mismatch on any pair', () => {
    const report = evaluatePairedCardOnVsCardOff([
      pair({ worldId: 'w1', cardOnInitialStateDigest: 'state-a' }),
      pair({ worldId: 'w2', cardOnInitialStateDigest: 'state-b', cardOffInitialStateDigest: 'state-a' }),
    ]);

    expect(report.valid).toBe(false);
    expect(report.toolOrStateMismatchDetected).toBe(true);
    expect(report.reasons).toContain('tool_or_state_mismatch');
  });

  test('flags mixed procedure versions across pairs', () => {
    const report = evaluatePairedCardOnVsCardOff([
      pair({ worldId: 'w1', procedureVersion: 3 }),
      pair({ worldId: 'w2', procedureVersion: 4 }),
    ]);

    expect(report.valid).toBe(false);
    expect(report.reasons).toContain('mixed_procedure_versions');
  });

  test('accepts uniform version across mixed worlds', () => {
    const report = evaluatePairedCardOnVsCardOff([
      pair({ worldId: 'w1', procedureVersion: 7 }),
      pair({ worldId: 'w2', procedureVersion: 7 }),
    ]);

    expect(report.valid).toBe(true);
    expect(report.reasons).not.toContain('mixed_procedure_versions');
  });

  test('withholds validity for an empty pair set', () => {
    const report = evaluatePairedCardOnVsCardOff([]);

    expect(report.schema).toBe(P81_COUNTERFACTUAL_SCHEMA);
    expect(report.valid).toBe(false);
    expect(report.evaluatedPairs).toBe(0);
    expect(report.cardOnRate).toBe(0);
    expect(report.cardOffRate).toBe(0);
    expect(report.incrementalSuccessLift).toBe(0);
    expect(report.leakageDetected).toBe(false);
    expect(report.difficultyMismatchDetected).toBe(false);
    expect(report.toolOrStateMismatchDetected).toBe(false);
    expect(report.reasons).toContain('no_evaluated_pairs');
  });

  test('collects all mismatch reasons together', () => {
    const report = evaluatePairedCardOnVsCardOff([
      pair({
        worldId: 'w1',
        procedureVersion: 1,
        priorRunLeakage: true,
        cardOffDifficulty: 0.6,
        cardOffToolDigest: 'tools-x',
        cardOffInitialStateDigest: 'state-x',
      }),
      pair({ worldId: 'w2', procedureVersion: 2 }),
    ]);

    expect(report.valid).toBe(false);
    expect(report.evaluatedPairs).toBe(2);
    expect(report.leakageDetected).toBe(true);
    expect(report.difficultyMismatchDetected).toBe(true);
    expect(report.toolOrStateMismatchDetected).toBe(true);
    expect(report.reasons).toEqual([
      'prior_run_leakage',
      'difficulty_mismatch',
      'tool_or_state_mismatch',
      'mixed_procedure_versions',
    ]);
  });
});
