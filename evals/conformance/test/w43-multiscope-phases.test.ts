import { describe, expect, test } from "bun:test";

import {
  evaluateTargets,
  latencyStats,
  parseScales,
  renderBenchmarkMarkdown,
  runBenchmark,
  type BenchmarkReport,
  type LatencyStats,
} from "../src/bench.ts";

function expectFiniteNonNegative(stats: LatencyStats): void {
  expect(stats.samples).toBeGreaterThan(0);
  for (const value of [stats.p50, stats.p95, stats.p99, stats.mean, stats.max]) {
    expect(Number.isFinite(value)).toBe(true);
    expect(value).toBeGreaterThanOrEqual(0);
  }
}

describe("W43 multi-scope per-phase telemetry and W41-G polish", () => {
  test(
    "multi-scope wildcard sweep captures real stats.phases timings",
    async () => {
      const report = await runBenchmark({
        scales: [200],
        multiScope: true,
        writeReports: false,
      });
      const scale = report.scales[0];
      if (!scale) throw new Error("missing scale result");
      const wildcard = scale.multiScope;
      if (!wildcard) throw new Error("missing multi-scope result");
      expect(wildcard.scopes).toBe(8);

      for (const phase of [
        wildcard.phases.visibility,
        wildcard.phases.fts,
        wildcard.phases.vector,
        wildcard.phases.ppr,
        wildcard.phases.fusion,
        wildcard.phases.excerpt,
        wildcard.phases.db,
      ]) {
        expectFiniteNonNegative(phase);
      }
      // Phase samples come from response.stats.phases on every wildcard query.
      expect(wildcard.phases.visibility.samples).toBe(wildcard.recall.samples);
      expect(wildcard.phases.fts.samples).toBe(wildcard.recall.samples);
      expect(wildcard.phases.ppr.samples).toBe(wildcard.recall.samples);

      const markdown = renderBenchmarkMarkdown(report);
      expect(markdown).toContain("| 200 (×8-scope wildcard) |");
      expect(markdown).toContain("Per-phase recall latency (from `stats.phases`)");
      expect(markdown).toContain("Multi-scope wildcard recall");
    },
    180_000,
  );

  test("evaluateTargets requires exact zero forbidden hits, not a rounded 0.0%", () => {
    const envelope = evaluateTargets({
      records: 200,
      writes: latencyStats([1]),
      writeToReadable: latencyStats([2]),
      recall: latencyStats([10]),
      bytesPerRecord: 1_000,
      rssMiB: 40,
      forbiddenHitRate: 0,
      forbiddenHits: 1,
      forbiddenQueries: 10_000,
    });
    const check = envelope.checks.find((entry) => entry.id === "forbidden_hit_rate");
    expect(check).toBeDefined();
    expect(check?.met).toBe(false);
    expect(check?.observed).toContain("1/10000");
    expect(envelope.passed).toBe(false);

    const clean = evaluateTargets({
      records: 200,
      writes: latencyStats([1]),
      writeToReadable: latencyStats([2]),
      recall: latencyStats([10]),
      bytesPerRecord: 1_000,
      rssMiB: 40,
      forbiddenHitRate: 0,
      forbiddenHits: 0,
      forbiddenQueries: 10_000,
    });
    expect(clean.checks.find((entry) => entry.id === "forbidden_hit_rate")?.met).toBe(true);
  });

  test("index/source ratio target is checked honestly when supplied", () => {
    const base = {
      records: 200,
      writes: latencyStats([1]),
      writeToReadable: latencyStats([2]),
      recall: latencyStats([10]),
      bytesPerRecord: 1_000,
      rssMiB: 40,
      forbiddenHitRate: 0,
      forbiddenHits: 0,
    };
    const ok = evaluateTargets({ ...base, indexToSourceRatio: 0.2 });
    expect(ok.checks.find((entry) => entry.id === "index_to_source_ratio")?.met).toBe(true);
    const miss = evaluateTargets({ ...base, indexToSourceRatio: 0.5 });
    expect(miss.checks.find((entry) => entry.id === "index_to_source_ratio")?.met).toBe(false);
  });

  test("parseScales drops fractional entries below 1 and non-numeric tokens", () => {
    expect(parseScales("0.5,200")).toEqual([200]);
    expect(parseScales("0.5,0.9")).toBeUndefined();
    expect(parseScales("250.9, 1000")).toEqual([250, 1000]);
    expect(parseScales("--multi-scope")).toBeUndefined();
    expect(parseScales("")).toBeUndefined();
  });

  test("renderBenchmarkMarkdown tolerates legacy reports missing additive fields", () => {
    const legacy = {
      generatedAt: "2026-12-01T00:00:00.000Z",
      runtime: { bun: "1.0.0", platform: "linux", arch: "x64", driver: "bun:sqlite" },
      config: { scales: [200], queryCount: 10, k: 5, seed: 1, multiScope: false },
      scales: [
        {
          records: 200,
          evidence: 200,
          beliefs: 60,
          scopes: 3,
          writes: latencyStats([1]),
          writeToReadable: latencyStats([2]),
          recall: latencyStats([5]),
          recallQueries: 10,
          legs: {
            fts: latencyStats([0.1]),
            vector: latencyStats([0.2]),
            ppr: latencyStats([0.3]),
          },
          arms: [],
          dbBytes: 1024,
          bytesPerRecord: 4,
          indexToSourceRatio: 0.1,
          forbiddenHitRate: 0,
        },
      ],
    } as unknown as BenchmarkReport;

    const markdown = renderBenchmarkMarkdown(legacy);
    expect(markdown).toContain("n/a");
    expect(markdown).toContain("Envelope checks met: 0/0.");
    expect(markdown).not.toContain("Multi-scope wildcard recall");
  });
});
