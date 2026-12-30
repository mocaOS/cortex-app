import { describe, expect, test } from 'bun:test';
import {
  P106_SCALE_THRESHOLDS,
  P106_SCALE_VERIFY_SCHEMA,
  runScaleVerification,
} from '../src/p106-scale-verify.ts';

const FAST_ITERATIONS = 3;
const FOOTPRINT = {
  rowCounts: [16],
  selectivities: [0.5],
  maxSlabBytes: 16 * 1024 * 1024,
} as const;

function syntheticHeapChurn(iteration: number): number {
  const retained: Array<{ id: string; payload: number[]; label: string }> = [];
  for (let i = 0; i < 2500; i += 1) {
    const payload = Array.from(
      { length: 24 },
      (_, j) => (i * 31 + j * 17 + iteration) % 100003,
    );
    retained.push({
      id: `p112-21-churn-${iteration}-${i}`,
      payload,
      label: payload.slice(0, 8).join(':'),
    });
  }
  const checksum = retained.reduce(
    (total, entry) => total + entry.label.length + (entry.payload[23] ?? 0),
    0,
  );
  retained.length = 0;
  if (iteration % 2 === 1) {
    const maybeBun = (globalThis as { Bun?: { gc?: (force?: boolean) => void } }).Bun;
    if (typeof maybeBun?.gc === 'function') maybeBun.gc(true);
  }
  return checksum;
}

describe('p112-21 GC-resilient scale stability positive control', () => {
  test('repeated back-to-back fast scale verifications pass with strict 1.25x ratio, zero lost writes/stale hits, and honest preview claim', async () => {
    expect(P106_SCALE_THRESHOLDS.maxStartP95Ratio).toBe(1.25);
    expect(P106_SCALE_THRESHOLDS.maxChurnP95Ratio).toBe(1.25);

    const results: Awaited<ReturnType<typeof runScaleVerification>>[] = [];
    for (let iteration = 0; iteration < FAST_ITERATIONS; iteration += 1) {
      const checksum = syntheticHeapChurn(iteration);
      expect(checksum).toBeGreaterThan(0);
      const result = await runScaleVerification({
        fast: true,
        seed: 112 + iteration,
        footprint: {
          rowCounts: [...FOOTPRINT.rowCounts],
          selectivities: [...FOOTPRINT.selectivities],
          maxSlabBytes: FOOTPRINT.maxSlabBytes,
        },
      });
      results.push(result);
    }

    expect(results).toHaveLength(FAST_ITERATIONS);
    let passingRuns = 0;

    for (let index = 0; index < results.length; index += 1) {
      const result = results[index]!;
      const label = `fast verification #${index}`;

      expect(result.schema, label).toBe(P106_SCALE_VERIFY_SCHEMA);
      expect(result.ok, label).toBe(true);
      expect(result.fastPreviewOk, label).toBe(true);
      expect(result.fitClaim, label).toBe(false);
      expect(result.fitReasons, label).toContain('paced_window_below_contract');
      expect(result.checks.length, label).toBeGreaterThan(0);
      expect(result.checks.every((check) => check.ok), label).toBe(true);
      const failedChecks = result.checks.filter((check) => !check.ok).map((check) => check.name);
      expect(failedChecks, label).toEqual([]);
      const ratioCheck = result.checks.find((check) => check.name === 'start_p95_ratio_le_1_25');
      expect(ratioCheck, label).toBeDefined();
      expect(ratioCheck?.ok, label).toBe(true);

      expect(result.starts.runs.length, label).toBeGreaterThanOrEqual(1);
      expect(result.starts.ratioOk, label).toBe(true);
      expect(result.starts.warmP95Ok, label).toBe(true);
      expect(result.starts.parityOk, label).toBe(true);
      expect(result.starts.maxScoreDelta, label).toBeLessThanOrEqual(P106_SCALE_THRESHOLDS.maxScoreDelta);
      expect(result.starts.minP95Ms, label).toBeGreaterThan(0);
      expect(result.starts.maxP95Ms, label).toBeGreaterThanOrEqual(result.starts.minP95Ms);
      expect(result.starts.maxP95Ms, label).toBeLessThanOrEqual(
        result.starts.minP95Ms * P106_SCALE_THRESHOLDS.maxStartP95Ratio,
      );
      expect(Number.isFinite(result.starts.runP95Ratio), label).toBe(true);
      expect(result.starts.runP95Ratio, label).toBeLessThanOrEqual(
        P106_SCALE_THRESHOLDS.maxStartP95Ratio,
      );
      for (const observation of result.starts.runs) {
        expect(observation.queryCount, label).toBeGreaterThan(0);
        expect(observation.distinctQueryCount, label).toBeGreaterThan(0);
        expect(observation.orderingParity, label).toBe(true);
        expect(observation.maxScoreDelta, label).toBeLessThanOrEqual(P106_SCALE_THRESHOLDS.maxScoreDelta);
        expect(observation.warmP95Ms, label).toBeLessThanOrEqual(P106_SCALE_THRESHOLDS.maxWarmP95Ms);
        expect(observation.briefP95Ms, label).toBeLessThanOrEqual(P106_SCALE_THRESHOLDS.maxBriefP95Ms);
      }

      expect(result.twoProcess.ok, label).toBe(true);
      expect(result.twoProcess.committedWrites, label).toBeGreaterThan(0);
      expect(result.twoProcess.observedWrites, label).toBe(result.twoProcess.committedWrites);
      expect(result.twoProcess.lostWrites, label).toBe(0);
      expect(result.twoProcess.staleHitCount, label).toBe(0);
      expect(result.twoProcess.corruptErrors, label).toBe(0);
      expect(result.twoProcess.integrityOk, label).toBe(true);
      expect(result.twoProcess.auditChainOk, label).toBe(true);
      expect(result.twoProcess.coldReferenceParity, label).toBe(true);
      expect(result.twoProcess.maxScoreDelta, label).toBeLessThanOrEqual(P106_SCALE_THRESHOLDS.maxScoreDelta);

      expect(result.churn.ok, label).toBe(true);
      expect(result.churn.staleHitCount, label).toBe(0);
      expect(result.churn.audit.staleHitCount, label).toBe(0);
      expect(result.churn.cleanP95Ms, label).toBeGreaterThan(0);
      expect(result.churn.churnP95Ms, label).toBeLessThanOrEqual(
        result.churn.cleanP95Ms * P106_SCALE_THRESHOLDS.maxChurnP95Ratio,
      );
      expect(Number.isFinite(result.churn.ratio), label).toBe(true);
      expect(result.churn.ratio, label).toBeLessThanOrEqual(P106_SCALE_THRESHOLDS.maxChurnP95Ratio);

      expect(result.paced.ok, label).toBe(true);
      expect(result.paced.recovered, label).toBe(true);
      expect(result.paced.lostWrites, label).toBe(0);
      expect(result.paced.timedOutReads, label).toBe(0);
      expect(result.paced.rejected, label).toBe(0);
      expect(result.paced.acknowledged, label).toBeGreaterThan(0);
      expect(result.paced.terminal, label).toBe(result.paced.acknowledged);
      expect(result.paced.fitClaim, label).toBe(false);
      expect(result.paced.fitReasons, label).toContain('paced_window_below_contract');
      expect(result.paced.commitToUsableP95Ms, label).toBeLessThanOrEqual(
        P106_SCALE_THRESHOLDS.maxCommitToUsableP95Ms,
      );
      expect(result.paced.drainAfterPauseMs, label).toBeLessThanOrEqual(
        P106_SCALE_THRESHOLDS.maxRecoveryDrainMs,
      );

      expect(result.footprint.ok, label).toBe(true);
      expect(result.footprint.fitClaim, label).toBe(true);
      expect(result.footprint.points.length, label).toBeGreaterThan(0);
      expect(result.footprint.points.every((point) => point.exactParity), label).toBe(true);

      if (
        result.ok &&
        result.fastPreviewOk === true &&
        result.fitClaim === false &&
        failedChecks.length === 0
      ) {
        passingRuns += 1;
      }
    }

    expect(passingRuns).toBe(FAST_ITERATIONS);
    expect(passingRuns / FAST_ITERATIONS).toBe(1);
  }, 60_000);
});
