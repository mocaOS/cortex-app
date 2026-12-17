/**
 * Wave 46 (D-15) — hermetic tests for the operational telemetry & enrichment
 * ETA accuracy probe module.
 *
 * Covers:
 *  - `import-v1` synthetic fixture + streaming per-phase timings and ingest
 *    throughput (owned and caller-cleaned temp dirs);
 *  - `verifyAuditChain()` scaling probe across `50`, `200` and `500` records;
 *  - enrichment dry-run vs observed ETA accuracy with a deterministic mock
 *    compiler client (controlled latency + tokens);
 *  - JSON + Markdown rendering of the combined report.
 */

import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  DEFAULT_VERIFY_SCALE_SIZES,
  TELEMETRY_ETA_SCHEMA,
  collectTelemetryEta,
  measureImportV1Telemetry,
  probeEnrichmentEta,
  probeVerifyScaling,
  renderTelemetryEtaJson,
  renderTelemetryEtaMarkdown,
  writeSyntheticV1Fixture,
} from "../src/telemetry-eta.ts";
import { STREAMING_IMPORT_PHASES } from "../../../packages/core/src/v1-importer.ts";
import { aggregateEtaAccuracy } from "../../../packages/worker/src/enrichment-plan.ts";

const TEST_TIMEOUT_MS = 90_000;

function expectFiniteNonNegative(value: unknown): void {
  expect(typeof value).toBe("number");
  expect(Number.isFinite(value as number)).toBe(true);
  expect(value as number).toBeGreaterThanOrEqual(0);
}

describe("Wave 46 — import-v1 telemetry", () => {
  test("synthetic fixture imports with exact phase timings and ingest throughput", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cortex-telemetry-eta-test-"));
    try {
      const fixture = writeSyntheticV1Fixture(dir, {
        documents: 2,
        chunksPerDocument: 3,
        entitiesPerDocument: 1,
        relationshipsPerDocument: 1,
        communities: 1,
      });
      expect(fixture.root).toBe(dir);
      expect(fixture.documents).toBe(2);
      expect(fixture.chunks).toBe(6);
      expect(fixture.entities).toBe(2);
      expect(fixture.relationships).toBe(2);
      expect(fixture.communities).toBe(1);
      expect(fixture.bytes).toBeGreaterThan(0);

      const telemetry = await measureImportV1Telemetry({
        fixtureDir: dir,
        fixture: {
          documents: 2,
          chunksPerDocument: 3,
          entitiesPerDocument: 1,
          relationshipsPerDocument: 1,
          communities: 1,
        },
        batchSize: 2,
      });

      expect(telemetry.fixture.documents).toBe(2);
      expect(telemetry.fixture.chunks).toBe(6);
      expect(telemetry.fixture.entities).toBe(2);
      expect(telemetry.fixture.relationships).toBe(2);
      expect(telemetry.fixture.communities).toBe(1);
      expect(telemetry.fixture.bytes).toBe(fixture.bytes);

      expect(telemetry.summary.documents).toBe(2);
      expect(telemetry.summary.chunks).toBe(6);
      expect(telemetry.summary.entities).toBe(2);
      expect(telemetry.summary.relationships).toBe(2);
      expect(telemetry.summary.communities).toBe(1);
      expect(telemetry.summary.evidenceCreated).toBeGreaterThanOrEqual(2 + 6);
      expect(telemetry.summary.beliefsCreated).toBeGreaterThanOrEqual(2 + 2 + 1);
      expect(telemetry.summary.relationsCreated).toBe(2);
      expect(telemetry.summary.errors).toBe(0);

      // Every canonical phase is present with a finite non-negative timing.
      expect(typeof telemetry.phaseTimingsMs).toBe("object");
      for (const phase of STREAMING_IMPORT_PHASES) {
        expect(typeof telemetry.phaseTimingsMs[phase]).toBe("number");
        expectFiniteNonNegative(telemetry.phaseTimingsMs[phase]);
      }
      expectFiniteNonNegative(telemetry.phaseTimingsMs["stat"]);
      expectFiniteNonNegative(telemetry.phaseTimingsMs["provenance"]);
      expect(telemetry.phaseTimingsMs["documents"]).toBeGreaterThanOrEqual(0);
      expect(telemetry.phaseTimingsMs["chunks"]).toBeGreaterThanOrEqual(0);
      expectFiniteNonNegative(telemetry.totalElapsedMs);
      expectFiniteNonNegative(telemetry.recordsPerSecond);

      // Ingest throughput matches the imported counts and finite rates.
      expect(telemetry.ingest.documents).toBe(2);
      expect(telemetry.ingest.chunks).toBe(6);
      expect(telemetry.ingest.bytes).toBe(fixture.bytes);
      expect(telemetry.ingest.elapsedMs).toBe(telemetry.totalElapsedMs);
      expectFiniteNonNegative(telemetry.ingest.documentsPerSecond);
      expectFiniteNonNegative(telemetry.ingest.chunksPerSecond);
      expectFiniteNonNegative(telemetry.ingest.chunksPerMinute);
      expectFiniteNonNegative(telemetry.ingest.bytesPerSecond);
      if (telemetry.ingest.chunksPerSecond > 0) {
        expect(telemetry.ingest.chunksPerMinute).toBeCloseTo(
          telemetry.ingest.chunksPerSecond * 60,
          1,
        );
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, TEST_TIMEOUT_MS);

  test("measureImportV1Telemetry owns and cleans its temp fixture directory", async () => {
    const telemetry = await measureImportV1Telemetry({
      fixture: {
        documents: 2,
        chunksPerDocument: 2,
        entitiesPerDocument: 1,
        relationshipsPerDocument: 1,
        communities: 0,
      },
      batchSize: 4,
    });
    expect(telemetry.summary.documents).toBe(2);
    expect(telemetry.summary.chunks).toBe(4);
    expect(telemetry.totalElapsedMs).toBeGreaterThanOrEqual(0);
    for (const phase of STREAMING_IMPORT_PHASES) {
      expectFiniteNonNegative(telemetry.phaseTimingsMs[phase]);
    }
  }, TEST_TIMEOUT_MS);
});

describe("Wave 46 — verifyAuditChain scaling probe", () => {
  test("measures 50, 200 and 500 records with rows/sec and clean verification", async () => {
    expect([...DEFAULT_VERIFY_SCALE_SIZES]).toEqual([50, 200, 500]);
    const report = await probeVerifyScaling({
      sizes: DEFAULT_VERIFY_SCALE_SIZES,
      batchSize: 100,
      contentChars: 100,
    });

    expect(report.sizes).toEqual([50, 200, 500]);
    expect(report.rows).toHaveLength(3);
    expect(report.rows.map((row) => row.records)).toEqual([50, 200, 500]);
    for (const row of report.rows) {
      expect(row.ok).toBe(true);
      expect(row.auditEntries).toBeGreaterThan(0);
      expect(row.evidenceChecked).toBeGreaterThanOrEqual(row.records);
      expect(row.beliefChecked).toBeGreaterThanOrEqual(0);
      expectFiniteNonNegative(row.elapsedMs);
      expectFiniteNonNegative(row.recordsPerSecond);
    }
  }, TEST_TIMEOUT_MS);
});

describe("Wave 46 — enrichment dry-run vs observed ETA probe", () => {
  test("compares planEnrichment dry run against deterministic mock worker run", async () => {
    const report = await probeEnrichmentEta({
      chunks: 8,
      latencyMs: 1,
      inputTokensPerCall: 200,
      outputTokensPerCall: 100,
      concurrency: 1,
      runs: 2,
    });

    expect(report.options.chunks).toBe(8);
    expect(report.options.runs).toBe(2);
    expect(report.runs).toHaveLength(2);
    for (const run of report.runs) {
      expect(run.plan.plannedChunks).toBe(8);
      expect(run.observed.processedChunks).toBe(8);
      expect(run.observed.llmCalls).toBeGreaterThanOrEqual(1);
      expect(run.observed.inputTokens).toBe(run.observed.llmCalls * 200);
      expect(run.observed.outputTokens).toBe(run.observed.llmCalls * 100);

      const comparison = run.comparison;
      expect(comparison.estimatedMs).toBeCloseTo(run.plan.estimatedSeconds * 1000, 6);
      expect(comparison.actualMs).toBe(run.observed.wallMs);
      expect(comparison.actualCalls).toBe(run.observed.llmCalls);
      expect(comparison.etaErrorPct).not.toBeNull();
      expect(comparison.etaBiasPct).not.toBeNull();
      if (comparison.actualMs < comparison.estimatedMs) {
        expect(comparison.etaBiasPct as number).toBeLessThan(0);
      }
      expect(comparison.actualTokensPerChunk).toBeCloseTo(
        (run.observed.inputTokens + run.observed.outputTokens) /
          run.observed.processedChunks,
        6,
      );
      expect(comparison.withinTargetBand).toBe(
        comparison.etaErrorPct !== null && comparison.etaErrorPct <= 20,
      );
    }

    expect(report.aggregate.count).toBe(2);
    expect(report.aggregate.measuredCount).toBe(2);
    expect(report.aggregate.targetBandPct).toBe(20);
    expect(report.aggregate.targetBandPassRate).toBeGreaterThanOrEqual(0);
    expect(report.aggregate.targetBandPassRate).toBeLessThanOrEqual(1);
    const expected = aggregateEtaAccuracy(report.runs.map((run) => run.comparison));
    expect(report.aggregate).toEqual(expected);
  }, TEST_TIMEOUT_MS);
});

describe("Wave 46 — combined telemetry report rendering", () => {
  test("collects all probes and renders clean JSON + Markdown", async () => {
    const report = await collectTelemetryEta({
      importFixture: {
        documents: 1,
        chunksPerDocument: 2,
        entitiesPerDocument: 1,
        relationshipsPerDocument: 1,
        communities: 1,
      },
      importBatchSize: 2,
      verifySizes: [25, 50],
      verifyBatchSize: 25,
      enrichment: {
        chunks: 3,
        latencyMs: 1,
        inputTokensPerCall: 100,
        outputTokensPerCall: 50,
        concurrency: 1,
        runs: 1,
      },
      now: () => new Date("2026-01-02T03:04:05.000Z"),
    });

    expect(report.schema).toBe(TELEMETRY_ETA_SCHEMA);
    expect(report.schema).toBe("cortex/telemetry-eta@1");
    expect(report.generatedAt).toBe("2026-01-02T03:04:05.000Z");
    expect(report.ingest).toEqual(report.importV1.ingest);
    expect(report.importV1.summary.documents).toBe(1);
    expect(report.importV1.summary.chunks).toBe(2);
    expect(report.verifyScaling.rows).toHaveLength(2);
    expect(report.verifyScaling.rows.map((row) => row.records)).toEqual([25, 50]);
    expect(report.enrichmentEta.runs).toHaveLength(1);
    expect(report.enrichmentEta.aggregate.count).toBe(1);

    const json = renderTelemetryEtaJson(report);
    const parsed = JSON.parse(json) as typeof report;
    expect(parsed.schema).toBe("cortex/telemetry-eta@1");
    expect(parsed.verifyScaling.rows.map((row) => row.records)).toEqual([25, 50]);
    expect(parsed.importV1.phaseTimingsMs["stat"]).toBe(
      report.importV1.phaseTimingsMs["stat"],
    );
    expect(json).not.toContain("NaN");
    expect(json).not.toContain("Infinity");

    const markdown = renderTelemetryEtaMarkdown(report);
    expect(markdown).toContain("# Cortex Ops Telemetry & Enrichment ETA Report");
    expect(markdown).toContain("Schema: `cortex/telemetry-eta@1`");
    expect(markdown).toContain("## Ingest throughput (`import-v1`)");
    expect(markdown).toContain("Chunks/min");
    expect(markdown).toContain("## `import-v1` phase timings");
    for (const phase of STREAMING_IMPORT_PHASES) {
      expect(markdown).toContain(`| ${phase} |`);
    }
    expect(markdown).toContain("| total |");
    expect(markdown).toContain("## `verifyAuditChain()` scaling");
    expect(markdown).toContain("| 25 |");
    expect(markdown).toContain("| 50 |");
    expect(markdown).toContain("## Enrichment dry-run vs observed ETA");
    expect(markdown).toContain("### ETA accuracy aggregate");
    expect(markdown).toContain("Target band (<= 20%) pass rate:");
    expect(markdown).toContain("Median ETA error %:");
    expect(markdown).toContain("p95 ETA error %:");
    expect(markdown).not.toContain("NaN");
    expect(markdown).not.toContain("Infinity");
  }, TEST_TIMEOUT_MS);
});
