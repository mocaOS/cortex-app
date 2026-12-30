/**
 * Wave 110 p110-21 positive control — independent capacity verification from
 * real distinct service-process timing traces and peak RSS.
 *
 * Imports only evals/reproduce/src/p110-capacity.ts; independently recomputes
 * every nearest-rank p95 from raw latency arrays and verifies explicit
 * unmeasured hardware-track declarations.
 */
import { describe, expect, test } from 'bun:test';

import {
  P110_CAPACITY_SCHEMA,
  P110_LIMITS,
  P110_SERVICE_SIZES,
  P110_UNMEASURED_TRACKS,
  P110_UNMEASURED_TRACK_IDS,
  processIdentityKey,
  recomputeP95Ms,
  verifySameSizeComparison,
  verifyServiceCapacity,
} from '../src/p110-capacity.ts';
import type {
  P110ServiceRun,
  P110ServiceSize,
  P110TimedSampleSet,
} from '../src/p110-capacity.ts';

interface ExpectedRun {
  run: P110ServiceRun;
  expected: {
    warmP95Ms: number;
    cleanP95Ms: number;
    churnP95Ms: number;
    briefP95Ms: number;
    parentWarmP95Ms: number;
    warmParentRatio: number;
    churnCleanRatio: number;
  };
}

function independentP95(values: readonly number[]): number {
  expect(values.length).toBeGreaterThan(0);
  const sorted = [...values].sort((left, right) => left - right);
  const index = Math.min(
    sorted.length - 1,
    Math.max(0, Math.ceil(sorted.length * 0.95) - 1),
  );
  const value = sorted[index];
  if (value === undefined) throw new Error('empty latency set');
  return value;
}

function permutedLatencies(base: number, seed: number, count = 100): number[] {
  const values = Array.from({ length: count }, (_, index) => base + index);
  let state = (Math.imul(seed + 1, 2654435761) >>> 0) || 1;
  for (let index = count - 1; index > 0; index -= 1) {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    const swapIndex = state % (index + 1);
    const temp = values[index]!;
    values[index] = values[swapIndex]!;
    values[swapIndex] = temp;
  }
  return values;
}

function timedSet(
  phase: P110TimedSampleSet['phase'],
  size: P110ServiceSize,
  fixtureDigest: string,
  samplesMs: number[],
  extra: Partial<P110TimedSampleSet> = {},
): P110TimedSampleSet {
  return { phase, size, fixtureDigest, samplesMs, ...extra };
}

const RUN_PLAN: ReadonlyArray<{ size: P110ServiceSize; localIndex: number }> = [
  ...Array.from({ length: 5 }, (_, localIndex) => ({ size: '10k' as const, localIndex })),
  ...Array.from({ length: 5 }, (_, localIndex) => ({ size: '60k' as const, localIndex })),
];

function buildFixtureRuns(): ExpectedRun[] {
  return RUN_PLAN.map(({ size, localIndex }, globalIndex) => {
    const warmBase = (size === '10k' ? 200 : 260) + globalIndex;
    const cleanBase = warmBase - 2;
    const churnBase = warmBase + 2;
    const parentBase = warmBase + 8;
    const briefBase = 1 + (localIndex % 3);
    const fixtureDigest = `sha256:p110-21-${size}-fixture-v1`;
    const warmSamplesMs = permutedLatencies(warmBase, 100 + globalIndex);
    const cleanSamplesMs = permutedLatencies(cleanBase, 200 + globalIndex);
    const churnSamplesMs = permutedLatencies(churnBase, 300 + globalIndex);
    const parentSamplesMs = permutedLatencies(parentBase, 400 + globalIndex);
    const briefSamplesMs = permutedLatencies(briefBase, 500 + globalIndex);
    const warmP95Ms = independentP95(warmSamplesMs);
    const cleanP95Ms = independentP95(cleanSamplesMs);
    const churnP95Ms = independentP95(churnSamplesMs);
    const briefP95Ms = independentP95(briefSamplesMs);
    const parentWarmP95Ms = independentP95(parentSamplesMs);
    const serviceProcess = {
      pid: 51000 + globalIndex,
      startTimeTicks: 1700000000000 + globalIndex * 7919,
      bootId: 'boot-p110-21-a',
      executablePath: '/usr/local/bin/bun',
    };
    const run: P110ServiceRun = {
      runId: `p110-21-${size}-start-${localIndex + 1}`,
      size,
      fixtureDigest,
      serviceProcess,
      fixtureProcess: false,
      rssSource: 'service-process',
      peakRssMb: 184.5 + globalIndex * 4.25,
      loadEnabled: true,
      offeredLoad: {
        enabled: true,
        requests: warmSamplesMs.length,
        distinctQueries: 100,
        concurrency: 8,
      },
      warm: timedSet('warm', size, fixtureDigest, warmSamplesMs, {
        claimedP95Ms: warmP95Ms,
      }),
      clean: timedSet('clean', size, fixtureDigest, cleanSamplesMs),
      churn: timedSet('churn', size, fixtureDigest, churnSamplesMs),
      brief: timedSet('brief', size, fixtureDigest, briefSamplesMs, { inferenceCalls: 0 }),
      parent: timedSet('parent-warm', size, fixtureDigest, parentSamplesMs),
      lostWrites: 0,
      restoreParity: true,
      timedOutMissing: 0,
      warmupDiscarded: 10,
    };
    return {
      run,
      expected: {
        warmP95Ms,
        cleanP95Ms,
        churnP95Ms,
        briefP95Ms,
        parentWarmP95Ms,
        warmParentRatio: warmP95Ms / parentWarmP95Ms,
        churnCleanRatio: churnP95Ms / cleanP95Ms,
      },
    };
  });
}

describe('p110-21 capacity positive control', () => {
  test('recomputes nearest-rank p95 from raw latency arrays independently', () => {
    expect(P110_CAPACITY_SCHEMA).toBe('cortex/p110-capacity@1');
    expect([...P110_SERVICE_SIZES]).toEqual(['10k', '60k']);
    expect(P110_LIMITS).toMatchObject({
      minStartsPerSize: 5,
      minTimedSamplesPerRun: 100,
      minDistinctQueries: 100,
      maxWarmP95Ms: 500,
      maxParentRatio: 1.1,
      maxChurnRatio: 1.25,
      maxBriefP95Ms: 100,
    });

    const raw = permutedLatencies(200, 42);
    const rawCopy = [...raw];
    const expected = independentP95(raw);
    expect(recomputeP95Ms(raw)).toBe(expected);
    expect(expected).toBe(294);
    expect(raw).toEqual(rawCopy);

    const small = [13, 1, 20, 7, 3, 19, 2, 17, 11, 5, 16, 9, 4, 18, 6, 15, 8, 14, 10, 12];
    const sortedSmall = [...small].sort((left, right) => left - right);
    const smallExpected = sortedSmall[Math.ceil(small.length * 0.95) - 1];
    expect(recomputeP95Ms(small)).toBe(smallExpected!);
    expect(recomputeP95Ms([...small].reverse())).toBe(smallExpected!);
  });

  test('accepts distinct real service-process identities and same-size 10k comparisons', () => {
    const fixtures = buildFixtureRuns();
    const runs = fixtures.map(({ run }) => run);
    const tenK = runs.filter((run) => run.size === '10k');
    const sixtyK = runs.filter((run) => run.size === '60k');
    expect(tenK).toHaveLength(5);
    expect(sixtyK).toHaveLength(5);

    const pids = runs.map((run) => run.serviceProcess.pid);
    expect(new Set(pids).size).toBe(10);
    expect(pids.every((pid) => Number.isInteger(pid) && pid > 0)).toBe(true);

    const keys = runs.map((run) => processIdentityKey(run.serviceProcess));
    expect(new Set(keys).size).toBe(10);
    expect(processIdentityKey(tenK[0]!.serviceProcess)).toBe(keys[0]!);

    for (const run of runs) {
      expect(run.fixtureProcess).toBe(false);
      expect(run.rssSource).toBe('service-process');
      expect(run.peakRssMb).not.toBeNull();
      expect(run.peakRssMb!).toBeGreaterThan(0);
      expect(Number.isFinite(run.peakRssMb!)).toBe(true);
      expect(run.loadEnabled).toBe(true);
      expect(run.offeredLoad.enabled).toBe(true);
      expect(run.offeredLoad.requests).toBe(100);
      expect(run.offeredLoad.distinctQueries).toBeGreaterThanOrEqual(100);
      expect(run.warm.samplesMs).toHaveLength(100);
    }

    const sameSize = verifySameSizeComparison(
      tenK[0]!.warm,
      tenK[1]!.warm,
      '10k-candidate-vs-10k-baseline',
    );
    expect(sameSize).toEqual([]);

    const crossSize = verifySameSizeComparison(
      tenK[0]!.warm,
      sixtyK[0]!.warm,
      '10k-vs-60k',
    );
    expect(crossSize.length).toBeGreaterThan(0);
  });

  test('verifies service traces, recomputed p95, same-size runs and unmeasured hardware tracks', () => {
    const fixtures = buildFixtureRuns();
    const runs = fixtures.map(({ run }) => run);
    const rawSnapshot = JSON.stringify(
      runs.map((run) => ({
        warm: run.warm.samplesMs,
        clean: run.clean.samplesMs,
        churn: run.churn.samplesMs,
        brief: run.brief?.samplesMs,
        parent: run.parent?.samplesMs,
      })),
    );

    const audit = verifyServiceCapacity({ runs });
    expect(audit.schema).toBe(P110_CAPACITY_SCHEMA);
    expect(audit.ok).toBe(true);
    expect(audit.errors).toEqual([]);
    expect(audit.qualifyingRunIds).toHaveLength(10);
    expect(new Set(audit.qualifyingRunIds).size).toBe(10);
    expect(new Set(audit.qualifyingRunIds)).toEqual(new Set(runs.map((run) => run.runId)));
    expect(audit.qualifyingStartsBySize['10k']).toBe(5);
    expect(audit.qualifyingStartsBySize['60k']).toBe(5);
    expect(audit.recomputed).toHaveLength(10);

    for (const fixture of fixtures) {
      const recomputed = audit.recomputed.find((entry) => entry.runId === fixture.run.runId);
      expect(recomputed).toBeDefined();
      if (recomputed === undefined) continue;
      const expected = fixture.expected;
      expect(recomputed.size).toBe(fixture.run.size);
      expect(recomputed.warmP95Ms).toBe(expected.warmP95Ms);
      expect(recomputed.cleanP95Ms).toBe(expected.cleanP95Ms);
      expect(recomputed.churnP95Ms).toBe(expected.churnP95Ms);
      expect(recomputed.parentWarmP95Ms).toBe(expected.parentWarmP95Ms);
      expect(recomputed.briefP95Ms).toBe(expected.briefP95Ms);
      expect(recomputed.warmParentRatio).not.toBeNull();
      expect(Math.abs((recomputed.warmParentRatio ?? NaN) - expected.warmParentRatio)).toBeLessThan(1e-6);
      expect(Math.abs(recomputed.churnCleanRatio - expected.churnCleanRatio)).toBeLessThan(1e-6);
      expect(recomputed.warmP95Ms).toBeLessThanOrEqual(P110_LIMITS.maxWarmP95Ms);
      expect(recomputed.warmParentRatio!).toBeLessThanOrEqual(P110_LIMITS.maxParentRatio);
      expect(recomputed.churnCleanRatio).toBeLessThanOrEqual(P110_LIMITS.maxChurnRatio);
      expect(recomputed.briefP95Ms!).toBeLessThanOrEqual(P110_LIMITS.maxBriefP95Ms);
    }

    const tenKRecomputed = audit.recomputed.filter((entry) => entry.size === '10k');
    expect(tenKRecomputed).toHaveLength(5);
    expect(tenKRecomputed.every((entry) => entry.parentWarmP95Ms !== null)).toBe(true);
    expect(tenKRecomputed.every((entry) => (entry.warmParentRatio ?? Infinity) <= 1.1)).toBe(true);

    expect(audit.capacityClaimComplete).toBe(false);
    expect(audit.completeCapacityClaimEligible).toBe(false);
    expect(audit.unmeasuredTracks).toHaveLength(3);
    expect(audit.unmeasuredTracks.map((track) => track.id)).toEqual([...P110_UNMEASURED_TRACK_IDS]);
    expect(audit.unmeasuredTracks).toEqual(P110_UNMEASURED_TRACKS);

    const byId = new Map(audit.unmeasuredTracks.map((track) => [track.id, track]));
    for (const id of P110_UNMEASURED_TRACK_IDS) {
      const track = byId.get(id);
      expect(track).toBeDefined();
      if (track === undefined) continue;
      expect(track.status).toBe('unmeasured');
      expect(track.requirement.length).toBeGreaterThan(0);
      expect(track.note.length).toBeGreaterThan(0);
      expect(Object.keys(track.thresholds).length).toBeGreaterThan(0);
    }

    const sustainedText = JSON.stringify(byId.get('sustained_30min_worker_1eps')).toLowerCase();
    expect(sustainedText).toMatch(/30\s*[- ]?\s*(min|minute)/);
    expect(sustainedText).toMatch(/event/);
    expect(sustainedText).toMatch(/pause/);
    expect(sustainedText).toMatch(/5\s*s|5,?000|5000/);
    expect(sustainedText).toMatch(/60\s*s|60,?000|60000/);

    const scaleText = JSON.stringify(byId.get('scale_60k_160k_six_start_service')).toLowerCase();
    expect(scaleText).toMatch(/60\s*k|60,?000/);
    expect(scaleText).toMatch(/160\s*k|160,?000/);
    expect(scaleText).toMatch(/start/);

    const hardwareText = JSON.stringify(byId.get('dedicated_352k_2048_6gib_hardware')).toLowerCase();
    expect(hardwareText).toMatch(/352/);
    expect(hardwareText).toMatch(/2048|2,048/);
    expect(hardwareText).toMatch(/6\s*gib|6\s*gb/);
    expect(hardwareText).toMatch(/hardware/);

    expect(Array.isArray(audit.measuredTracks)).toBe(true);
    for (const id of P110_UNMEASURED_TRACK_IDS) {
      expect(audit.measuredTracks).not.toContain(id);
    }

    const postSnapshot = JSON.stringify(
      runs.map((run) => ({
        warm: run.warm.samplesMs,
        clean: run.clean.samplesMs,
        churn: run.churn.samplesMs,
        brief: run.brief?.samplesMs,
        parent: run.parent?.samplesMs,
      })),
    );
    expect(postSnapshot).toBe(rawSnapshot);
  });
});
