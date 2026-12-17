import { describe, expect, test } from "bun:test";

import {
  evaluateTargets,
  latencyStats,
  renderBenchmarkMarkdown,
  runBenchmark,
  type LatencyStats,
  type TargetEnvelope,
} from "../src/bench.ts";

const EXPECTED_ENVELOPE_CHECKS = [
  "write_p95",
  "write_to_readable_p95",
  "recall_p95",
  "bytes_per_record",
  "rss_mib",
  "forbidden_hit_rate",
];

function expectFiniteNonNegative(stats: LatencyStats): void {
  expect(stats.samples).toBeGreaterThan(0);
  for (const value of [stats.p50, stats.p95, stats.p99, stats.mean, stats.max]) {
    expect(Number.isFinite(value)).toBe(true);
    expect(value).toBeGreaterThanOrEqual(0);
  }
}

function expectHonestEnvelope(envelope: TargetEnvelope): void {
  expect(envelope.checks.map((check) => check.id)).toEqual(EXPECTED_ENVELOPE_CHECKS);
  for (const check of envelope.checks) {
    expect(typeof check.met).toBe("boolean");
    expect(check.target.length).toBeGreaterThan(0);
    expect(check.observed.length).toBeGreaterThan(0);
  }
  expect(envelope.passed).toBe(envelope.checks.every((check) => check.met));
}

describe("benchmark phase telemetry and Doc 03 §10 envelope", () => {
  test(
    "phase stats come from response.stats.phases and PPR is not the wall remainder",
    async () => {
      const report = await runBenchmark({ scales: [200], queryCount: 10, k: 5 });
      expect(report.scales).toHaveLength(1);
      const scale = report.scales[0];
      if (!scale) throw new Error("missing scale result");

      for (const phase of [
        scale.phases.visibility,
        scale.phases.fts,
        scale.phases.vector,
        scale.phases.ppr,
        scale.phases.fusion,
        scale.phases.excerpt,
        scale.phases.db,
      ]) {
        expectFiniteNonNegative(phase);
      }
      expect(scale.phases.visibility.samples).toBe(scale.recall.samples);
      expect(scale.phases.ppr.samples).toBe(scale.recall.samples);

      // The PPR leg reports the engine's real phases.pprMs distribution, not
      // the inflated recall-wall-time remainder (which also includes
      // visibility, fusion, excerpting and decryption).
      expect(scale.legs.ppr.p50).toBe(scale.phases.ppr.p50);
      expect(scale.legs.ppr.p95).toBe(scale.phases.ppr.p95);
      expect(scale.legs.ppr.p99).toBe(scale.phases.ppr.p99);

      expect(scale.rssMiB).toBeGreaterThan(0);
      expect(Number.isFinite(scale.coldRecallMs)).toBe(true);
      expect(scale.coldRecallMs).toBeGreaterThanOrEqual(0);
      expectHonestEnvelope(scale.targets);
    },
    180_000,
  );

  test(
    "multi-scope mode records 8-scope wildcard recall with zero forbidden hits",
    async () => {
      const report = await runBenchmark({
        scales: [200],
        queryCount: 10,
        k: 5,
        multiScope: true,
      });
      const scale = report.scales[0];
      if (!scale) throw new Error("missing scale result");
      expect(scale.scopes).toBe(8);
      const wildcard = scale.multiScope;
      if (!wildcard) throw new Error("missing multi-scope result");

      expect(wildcard.scopes).toBe(8);
      expectFiniteNonNegative(wildcard.recall);
      expectFiniteNonNegative(wildcard.phases.visibility);
      expectFiniteNonNegative(wildcard.phases.fts);
      expectFiniteNonNegative(wildcard.phases.vector);
      expectFiniteNonNegative(wildcard.phases.ppr);
      expect(wildcard.recallQueries).toBeGreaterThan(0);
      expect(wildcard.forbiddenQueries).toBeGreaterThan(0);
      expect(wildcard.forbiddenHits).toBe(0);
      expect(wildcard.forbiddenHitRate).toBe(0);

      const markdown = renderBenchmarkMarkdown(report);
      expect(markdown).toContain("Multi-scope wildcard recall");
      expect(markdown).toContain("Doc 03 §10 target envelope");
      expect(markdown).toContain("Cold recall (ms)");
      expect(markdown).toContain("RSS (MiB)");
    },
    180_000,
  );

  test("target envelope flags misses honestly instead of hiding them", () => {
    const envelope = evaluateTargets({
      records: 200,
      writes: latencyStats([6, 7, 8]),
      writeToReadable: latencyStats([12, 13, 14]),
      recall: latencyStats([60, 70, 80]),
      bytesPerRecord: 2_000,
      rssMiB: 120,
      forbiddenHitRate: 5,
    });
    expectHonestEnvelope(envelope);
    expect(envelope.checks.every((check) => check.met === false)).toBe(true);
    expect(envelope.passed).toBe(false);

    // 1M-scale recall gets the wider <120 ms ceiling; 200-row scale does not.
    const largeScale = evaluateTargets({
      records: 1_000_000,
      writes: latencyStats([1]),
      writeToReadable: latencyStats([2]),
      recall: latencyStats([80]),
      bytesPerRecord: 1_000,
      rssMiB: 40,
      forbiddenHitRate: 0,
    });
    expectHonestEnvelope(largeScale);
    expect(largeScale.checks.find((check) => check.id === "recall_p95")?.met).toBe(true);

    const smallScale = evaluateTargets({
      records: 100_000,
      writes: latencyStats([1]),
      writeToReadable: latencyStats([2]),
      recall: latencyStats([80]),
      bytesPerRecord: 1_000,
      rssMiB: 40,
      forbiddenHitRate: 0,
    });
    expectHonestEnvelope(smallScale);
    expect(smallScale.checks.find((check) => check.id === "recall_p95")?.met).toBe(false);
  });
});
