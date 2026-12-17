/**
 * Wave 46 (D-15) — Operational Throughput & Enrichment ETA Accuracy Telemetry
 * (`cortex/telemetry-eta@1`).
 *
 * Companion probe to the deterministic self-hosting workload generator, focused
 * on the operational numbers a power user asks for:
 *
 *  1. **Ingest throughput** — `import-v1` streaming dry-run and real import
 *     throughput (docs/s, chunks/s, chunks/min, bytes/s) plus exact per-phase
 *     wall-clock timings (`stat`, `setup`, `provenance`, `documents`, `chunks`,
 *     `entities`, `relationships`, `communities`, `retired`, …).
 *  2. **`verifyAuditChain()` scaling** — wall-clock duration and rows/sec across
 *     configurable store sizes (fast tests use `50`, `200`, `500`; production
 *     profiles can scale to `60k` and beyond).
 *  3. **Enrichment dry-run vs observed ETA accuracy** — runs the real
 *     `planEnrichment()` dry run and the real `GraphEnrichmentWorker` against a
 *     deterministic mock compiler client with controlled latency and token
 *     usage, then compares estimates against observed wall time, calls and
 *     tokens via `compareEnrichmentPlanToActual()` and aggregates across runs
 *     with `aggregateEtaAccuracy()` (median/p95 ETA error %, bias direction,
 *     `<= 20%` target-band pass rate).
 *
 * Zero network, zero secrets, zero `CORTEX_*` environment variables. Every
 * engine is in-memory SQLite and every temp directory is either owned and
 * removed by its probe or left to the caller (`fixtureDir`).
 */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { CortexEngine, generateKeypair, runStreamingV1Import } from "@mocaos/cortex-core";
import {
  COMMUNITY_SUMMARY_SYSTEM_PROMPT,
  GraphEnrichmentWorker,
  type CompilerLlmClient,
} from "@mocaos/cortex-worker";

import {
  aggregateEtaAccuracy,
  compareEnrichmentPlanToActual,
  planEnrichment,
  type EnrichmentEtaAggregate,
  type EnrichmentEtaComparison,
} from "../../../packages/worker/src/enrichment-plan.ts";

export const TELEMETRY_ETA_SCHEMA = "cortex/telemetry-eta@1" as const;

/** Fast-test store sizes for the `verifyAuditChain()` scaling probe. */
export const DEFAULT_VERIFY_SCALE_SIZES = [50, 200, 500] as const;

/* ------------------------------------------------------------------ helpers */

function round(value: number, digits = 3): number {
  if (!Number.isFinite(value)) return 0;
  return Number(value.toFixed(digits));
}

function clampCount(value: number | undefined, fallback: number, max: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(0, Math.trunc(value)));
}

function ratePerSecond(count: number, elapsedMs: number): number {
  if (!(elapsedMs > 0) || count <= 0) return 0;
  return round(count / (elapsedMs / 1000), 2);
}

function delay(ms: number): Promise<void> {
  if (!(ms > 0)) return Promise.resolve();
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function ndjson(rows: readonly unknown[]): string {
  return `${rows.map((row) => JSON.stringify(row)).join("\n")}\n`;
}

function proseSentence(seed: string, targetChars: number): string {
  let text = `${seed}: the operations team records every settlement with its reference, owner and audit status. `;
  while (text.length < targetChars) {
    text +=
      "The ledger entry keeps its version, its reviewer and the release decision of the regional rollout. ";
  }
  return text;
}

/* ---------------------------------------------- 1. synthetic v1 fixture */

export interface SyntheticV1FixtureOptions {
  documents?: number;
  chunksPerDocument?: number;
  entitiesPerDocument?: number;
  relationshipsPerDocument?: number;
  communities?: number;
}

export interface SyntheticV1Fixture {
  /** Directory written to disk. */
  root: string;
  documents: number;
  chunks: number;
  entities: number;
  relationships: number;
  communities: number;
  /** Total bytes of the v1 NDJSON stream files (manifest excluded). */
  bytes: number;
}

/**
 * Writes a deterministic synthetic Cortex v1.0 export (a plain NDJSON
 * directory, which `runStreamingV1Import()` imports exactly like an extracted
 * archive) and returns its exact record/byte accounting.
 */
export function writeSyntheticV1Fixture(
  root: string,
  options: SyntheticV1FixtureOptions = {},
): SyntheticV1Fixture {
  const documents = clampCount(options.documents, 4, 10_000);
  const chunksPerDocument = clampCount(options.chunksPerDocument, 5, 10_000);
  const entitiesPerDocument = clampCount(options.entitiesPerDocument, 1, 100);
  const relationshipsPerDocument = clampCount(options.relationshipsPerDocument, 1, 100);
  const communities = clampCount(options.communities, chunksPerDocument > 0 ? 1 : 0, 10_000);
  const chunks = documents * chunksPerDocument;
  const entities = documents * entitiesPerDocument;
  const relationships = documents * relationshipsPerDocument;

  mkdirSync(root, { recursive: true });

  const manifest = JSON.stringify(
    {
      version: "1.0",
      export_date: "2025-01-16T08:00:00Z",
      embedding_model: "cortex-ngram-hash-v2@256",
      embedding_dimension: 256,
      stats: { document_count: documents, chunk_count: chunks },
    },
    null,
    2,
  );

  const documentRows: unknown[] = [];
  const chunkRows: unknown[] = [];
  for (let docIndex = 0; docIndex < documents; docIndex += 1) {
    documentRows.push({
      id: `doc_${docIndex}`,
      filename: `synthetic-${docIndex}.md`,
      content: proseSentence(`Document ${docIndex}`, 220),
    });
    for (let chunkIndex = 0; chunkIndex < chunksPerDocument; chunkIndex += 1) {
      chunkRows.push({
        chunk: {
          id: `chunk_${docIndex}_${chunkIndex}`,
          content: proseSentence(`Chunk ${docIndex}-${chunkIndex}`, 200),
          chunk_index: chunkIndex,
        },
        document_id: `doc_${docIndex}`,
      });
    }
  }

  const entityRows: unknown[] = [];
  for (let docIndex = 0; docIndex < documents; docIndex += 1) {
    for (let entityIndex = 0; entityIndex < entitiesPerDocument; entityIndex += 1) {
      const sourceChunks =
        chunksPerDocument > 0 ? [`chunk_${docIndex}_0`] : [];
      entityRows.push({
        id: `ent_${docIndex}_${entityIndex}`,
        name: `Synthetic Entity ${docIndex}-${entityIndex}`,
        type: "Process",
        description: `Synthetic Entity ${docIndex}-${entityIndex} is described by the synthetic fixture.`,
        source_chunk_ids: sourceChunks,
      });
    }
  }

  const relationshipRows: unknown[] = [];
  if (entities >= 1 && chunksPerDocument > 0) {
    for (let docIndex = 0; docIndex < documents; docIndex += 1) {
      for (let relIndex = 0; relIndex < relationshipsPerDocument; relIndex += 1) {
        const sourceDoc = docIndex % entities;
        const targetDoc = (docIndex + 1) % entities;
        relationshipRows.push({
          source: `Synthetic Entity ${sourceDoc}-0`,
          target: `Synthetic Entity ${targetDoc}-0`,
          rel_type: `depends_on_${relIndex}`,
          description: `Synthetic Entity ${sourceDoc}-0 depends on Synthetic Entity ${targetDoc}-0 for release step ${relIndex}.`,
          source_chunk_ids: [`chunk_${docIndex}_0`],
        });
      }
    }
  }

  const communityRows: unknown[] = [];
  for (let index = 0; index < communities && chunksPerDocument > 0; index += 1) {
    communityRows.push({
      id: `comm_${index}`,
      name: `Synthetic Community ${index}`,
      summary: `Synthetic Community ${index} covers the synthetic fixture operations and release decisions.`,
      source_chunk_ids: [`chunk_0_0`],
    });
  }

  const streamFiles: Array<{ name: string; data: string }> = [
    { name: "collections.ndjson", data: ndjson([{ id: "col_synthetic", name: "Synthetic", description: "Synthetic telemetry fixture.", document_count: documents }]) },
    { name: "documents.ndjson", data: documents > 0 ? ndjson(documentRows) : "" },
    { name: "chunks.ndjson", data: chunks > 0 ? ndjson(chunkRows) : "" },
    { name: "entities.ndjson", data: entities > 0 ? ndjson(entityRows) : "" },
    { name: "relationships.ndjson", data: relationships > 0 ? ndjson(relationshipRows) : "" },
  ];
  if (communityRows.length > 0) {
    streamFiles.push({ name: "communities.ndjson", data: ndjson(communityRows) });
  }

  writeFileSync(join(root, "manifest.json"), manifest, "utf8");
  let bytes = 0;
  for (const file of streamFiles) {
    writeFileSync(join(root, file.name), file.data, "utf8");
    bytes += Buffer.byteLength(file.data, "utf8");
  }

  return { root, documents, chunks, entities, relationships, communities: communityRows.length, bytes };
}

/* ------------------------------------------ 2. ingest throughput metrics */

export interface IngestThroughputMetrics {
  documents: number;
  chunks: number;
  bytes: number;
  elapsedMs: number;
  documentsPerSecond: number;
  chunksPerSecond: number;
  chunksPerMinute: number;
  bytesPerSecond: number;
}

export function measureIngestThroughput(input: {
  documents: number;
  chunks: number;
  bytes: number;
  elapsedMs: number;
}): IngestThroughputMetrics {
  const documents = Math.max(0, input.documents);
  const chunks = Math.max(0, input.chunks);
  const bytes = Math.max(0, input.bytes);
  const elapsedMs = Math.max(0, input.elapsedMs);
  const chunksPerSecond = ratePerSecond(chunks, elapsedMs);
  return {
    documents,
    chunks,
    bytes,
    elapsedMs: round(elapsedMs, 3),
    documentsPerSecond: ratePerSecond(documents, elapsedMs),
    chunksPerSecond,
    chunksPerMinute: round(chunksPerSecond * 60, 2),
    bytesPerSecond: ratePerSecond(bytes, elapsedMs),
  };
}

export interface ImportV1Telemetry {
  fixture: {
    documents: number;
    chunks: number;
    entities: number;
    relationships: number;
    communities: number;
    bytes: number;
  };
  summary: {
    documents: number;
    chunks: number;
    entities: number;
    relationships: number;
    communities: number;
    evidenceCreated: number;
    beliefsCreated: number;
    relationsCreated: number;
    skipped: number;
    errors: number;
  };
  phaseTimingsMs: Record<string, number>;
  totalElapsedMs: number;
  recordsPerSecond: number;
  ingest: IngestThroughputMetrics;
}

export interface MeasureImportV1TelemetryOptions {
  fixture?: SyntheticV1FixtureOptions;
  batchSize?: number;
  /** Write the fixture here and leave it on disk (caller cleans up). Omit for an owned temp dir. */
  fixtureDir?: string;
}

/**
 * Generates a synthetic v1 NDJSON fixture, streams it through
 * `runStreamingV1Import()`, and reports per-phase timings and ingest
 * throughput. The engine is in-memory; an owned temp fixture dir is always
 * removed in `finally`.
 */
export async function measureImportV1Telemetry(
  options: MeasureImportV1TelemetryOptions = {},
): Promise<ImportV1Telemetry> {
  const ownedDir = options.fixtureDir === undefined;
  const dir =
    options.fixtureDir ?? mkdtempSync(join(tmpdir(), "cortex-ops-scale-import-"));
  let engine: CortexEngine | undefined;
  try {
    const fixture = writeSyntheticV1Fixture(dir, options.fixture);
    engine = new CortexEngine();
    const human = generateKeypair("human:ops-scale-import", "human");
    engine.registerPrincipal(human);
    const scope = engine.createScope(
      { name: "telemetry-eta-import", kind: "private" },
      human,
    );
    const summary = await runStreamingV1Import(engine, fixture.root, scope.id, human, {
      ...(options.batchSize !== undefined ? { batchSize: options.batchSize } : {}),
    });
    const ingest = measureIngestThroughput({
      documents: summary.documents,
      chunks: summary.chunks,
      bytes: fixture.bytes,
      elapsedMs: summary.totalElapsedMs,
    });
    return {
      fixture: {
        documents: fixture.documents,
        chunks: fixture.chunks,
        entities: fixture.entities,
        relationships: fixture.relationships,
        communities: fixture.communities,
        bytes: fixture.bytes,
      },
      summary: {
        documents: summary.documents,
        chunks: summary.chunks,
        entities: summary.entities,
        relationships: summary.relationships,
        communities: summary.communities,
        evidenceCreated: summary.evidenceCreated,
        beliefsCreated: summary.beliefsCreated,
        relationsCreated: summary.relationsCreated,
        skipped: summary.skipped,
        errors: summary.errors.length,
      },
      phaseTimingsMs: { ...summary.phaseTimingsMs },
      totalElapsedMs: summary.totalElapsedMs,
      recordsPerSecond: summary.recordsPerSecond,
      ingest,
    };
  } finally {
    engine?.close();
    if (ownedDir) rmSync(dir, { recursive: true, force: true });
  }
}

/* --------------------------------------- 3. verifyAuditChain scaling probe */

export interface VerifyScalingRow {
  records: number;
  elapsedMs: number;
  recordsPerSecond: number;
  auditEntries: number;
  evidenceChecked: number;
  beliefChecked: number;
  ok: boolean;
}

export interface VerifyScalingReport {
  sizes: number[];
  rows: VerifyScalingRow[];
}

export interface ProbeVerifyScalingOptions {
  sizes?: readonly number[];
  /** Evidence rows recorded per `recordEvidenceBatch()` call (default 100). */
  batchSize?: number;
  /** Minimum prose length of each synthetic evidence row (default 120). */
  contentChars?: number;
}

/**
 * Measures `verifyAuditChain()` wall-clock duration and rows/sec across store
 * sizes. Each size gets a fresh in-memory engine, populated with signed
 * evidence rows, so the timing reflects only the verification scan.
 */
export async function probeVerifyScaling(
  options: ProbeVerifyScalingOptions = {},
): Promise<VerifyScalingReport> {
  const requested = options.sizes ?? DEFAULT_VERIFY_SCALE_SIZES;
  const sizes = requested
    .map((size) => clampCount(size, 0, 1_000_000))
    .filter((size, index, all) => all.indexOf(size) === index)
    .sort((left, right) => left - right);
  const batchSize = clampCount(options.batchSize, 100, 5_000) || 100;
  const contentChars = clampCount(options.contentChars, 120, 10_000) || 120;
  const rows: VerifyScalingRow[] = [];

  for (const records of sizes) {
    const engine = new CortexEngine();
    try {
      const human = generateKeypair(`human:ops-scale-verify-${records}`, "human");
      engine.registerPrincipal(human);
      const scope = engine.createScope(
        { name: `telemetry-eta-verify-${records}`, kind: "private" },
        human,
      );
      let written = 0;
      while (written < records) {
        const batchCount = Math.min(batchSize, records - written);
        const inputs = Array.from({ length: batchCount }, (_unused, index) => ({
          scopeId: scope.id,
          content: proseSentence(`Verify row ${written + index}`, contentChars),
          sourceUri: `https://docs.example.com/verify/row-${written + index}.md`,
          sourceClass: "verify_scale",
          assertedBy: human.principalId,
        }));
        await engine.recordEvidenceBatch(inputs, human);
        written += batchCount;
      }
      const startedAt = performance.now();
      const verification = engine.verifyAuditChain();
      const elapsedMs = performance.now() - startedAt;
      rows.push({
        records,
        elapsedMs: round(elapsedMs, 4),
        recordsPerSecond: ratePerSecond(records, elapsedMs),
        auditEntries: verification.auditEntries,
        evidenceChecked: verification.evidenceChecked,
        beliefChecked: verification.beliefChecked,
        ok: verification.ok,
      });
    } finally {
      engine.close();
    }
  }
  return { sizes, rows };
}

/* ----------------------------------- 4. enrichment dry-run vs ETA accuracy */

export interface EnrichmentEtaProbeOptions {
  /** Evidence chunks to record and enrich (default 6). */
  chunks?: number;
  /** Controlled mock latency per LLM call in ms (default 5). */
  latencyMs?: number;
  /** Controlled input tokens reported per LLM call (default 240). */
  inputTokensPerCall?: number;
  /** Controlled output tokens reported per LLM call (default 120). */
  outputTokensPerCall?: number;
  /** Worker/plan concurrency (default 1). */
  concurrency?: number;
  /** Repeated independent runs to aggregate (default 1, clamped 1..10). */
  runs?: number;
}

export interface EnrichmentEtaRunReport {
  plan: {
    plannedChunks: number;
    estimatedBatches: number;
    estimatedInputTokens: number;
    estimatedOutputTokens: number;
    estimatedSeconds: number;
    concurrency: number;
  };
  observed: {
    processedChunks: number;
    wallMs: number;
    llmCalls: number;
    inputTokens: number;
    outputTokens: number;
  };
  comparison: EnrichmentEtaComparison;
}

export interface EnrichmentEtaProbeReport {
  options: {
    chunks: number;
    concurrency: number;
    latencyMs: number;
    inputTokensPerCall: number;
    outputTokensPerCall: number;
    runs: number;
  };
  runs: EnrichmentEtaRunReport[];
  aggregate: EnrichmentEtaAggregate;
}

function enrichmentChunk(index: number): string {
  let text = `Settlement report ${String(index).padStart(2, "0")}: `;
  while (text.length < 620) {
    text += "The operations team records every settlement with its reference, owner, reviewer and audit status. ";
  }
  return text;
}

interface MockLlmState {
  calls: number;
  inputTokens: number;
  outputTokens: number;
}

function deterministicMockLlm(options: {
  latencyMs: number;
  inputTokensPerCall: number;
  outputTokensPerCall: number;
}): { client: CompilerLlmClient; state: MockLlmState } {
  const state: MockLlmState = { calls: 0, inputTokens: 0, outputTokens: 0 };
  const client: CompilerLlmClient = {
    model: "mock-telemetry-eta",
    endpointLabel: "mock://telemetry-eta",
    async completeJson(systemPrompt: string) {
      await delay(options.latencyMs);
      state.calls += 1;
      state.inputTokens += options.inputTokensPerCall;
      state.outputTokens += options.outputTokensPerCall;
      if (systemPrompt === COMMUNITY_SUMMARY_SYSTEM_PROMPT) {
        return {
          json: { title: "Telemetry ETA cluster", summary: "A deterministic cluster summary." },
          usage: {
            inputTokens: options.inputTokensPerCall,
            outputTokens: options.outputTokensPerCall,
          },
        };
      }
      return {
        json: { entities: [], relations: [], claims: [] },
        usage: {
          inputTokens: options.inputTokensPerCall,
          outputTokens: options.outputTokensPerCall,
        },
      };
    },
  };
  return { client, state };
}

/**
 * Runs the real `planEnrichment()` dry run against a scope, then the real
 * `GraphEnrichmentWorker` with a deterministic mock compiler client (fixed
 * latency + fixed token usage per call), and compares estimate vs observed.
 */
export async function probeEnrichmentEta(
  options: EnrichmentEtaProbeOptions = {},
): Promise<EnrichmentEtaProbeReport> {
  const chunks = clampCount(options.chunks, 6, 10_000) || 1;
  const latencyMs = clampCount(options.latencyMs, 5, 60_000);
  const inputTokensPerCall = clampCount(options.inputTokensPerCall, 240, 1_000_000);
  const outputTokensPerCall = clampCount(options.outputTokensPerCall, 120, 1_000_000);
  const concurrency = Math.min(64, Math.max(1, clampCount(options.concurrency, 1, 64) || 1));
  const runs = Math.min(10, Math.max(1, clampCount(options.runs, 1, 10) || 1));

  const runReports: EnrichmentEtaRunReport[] = [];
  for (let runIndex = 0; runIndex < runs; runIndex += 1) {
    const engine = new CortexEngine();
    try {
      const human = generateKeypair(`human:ops-scale-eta-${runIndex}`, "human");
      const agent = generateKeypair(
        `agent:ops-scale-eta-${runIndex}`,
        "agent",
        "machine-1",
        human.principalId,
      );
      engine.registerPrincipal(human);
      engine.registerPrincipal(agent);
      const scope = engine.createScope(
        { name: `telemetry-eta-enrich-${runIndex}`, kind: "private" },
        human,
      );
      for (let index = 0; index < chunks; index += 1) {
        await engine.recordEvidence(
          {
            scopeId: scope.id,
            content: enrichmentChunk(index),
            sourceUri: `https://docs.example.com/eta/report.md#chunk-${index}`,
          },
          human,
        );
      }

      const plan = planEnrichment(engine, scope.id, { concurrency });
      const llm = deterministicMockLlm({
        latencyMs,
        inputTokensPerCall,
        outputTokensPerCall,
      });
      const startedAt = performance.now();
      const result = await new GraphEnrichmentWorker({
        engine,
        signer: agent,
        llm: llm.client,
        scopeId: scope.id,
        concurrency,
      }).run();
      const wallMs = performance.now() - startedAt;

      const observed = {
        processedChunks: result.processedChunks,
        wallMs: round(wallMs, 3),
        llmCalls: llm.state.calls,
        inputTokens: llm.state.inputTokens,
        outputTokens: llm.state.outputTokens,
      };
      const comparison = compareEnrichmentPlanToActual(plan, {
        wallMs: observed.wallMs,
        elapsedMs: result.elapsedMs,
        llmCalls: observed.llmCalls,
        inputTokens: observed.inputTokens,
        outputTokens: observed.outputTokens,
        processedChunks: observed.processedChunks,
      });
      runReports.push({
        plan: {
          plannedChunks: plan.plannedChunks,
          estimatedBatches: plan.estimatedBatches,
          estimatedInputTokens: plan.estimatedInputTokens,
          estimatedOutputTokens: plan.estimatedOutputTokens,
          estimatedSeconds: plan.estimatedSeconds,
          concurrency: plan.concurrency,
        },
        observed,
        comparison,
      });
    } finally {
      engine.close();
    }
  }

  return {
    options: {
      chunks,
      concurrency,
      latencyMs,
      inputTokensPerCall,
      outputTokensPerCall,
      runs,
    },
    runs: runReports,
    aggregate: aggregateEtaAccuracy(runReports.map((report) => report.comparison)),
  };
}

/* --------------------------------------------------- 5. combined report */

export interface TelemetryEtaReport {
  schema: typeof TELEMETRY_ETA_SCHEMA;
  generatedAt: string;
  ingest: IngestThroughputMetrics;
  importV1: ImportV1Telemetry;
  verifyScaling: VerifyScalingReport;
  enrichmentEta: EnrichmentEtaProbeReport;
}

export interface CollectTelemetryEtaOptions {
  importFixture?: SyntheticV1FixtureOptions;
  importBatchSize?: number;
  verifySizes?: readonly number[];
  verifyBatchSize?: number;
  enrichment?: EnrichmentEtaProbeOptions;
  now?: () => Date;
}

/** Runs every operational telemetry probe and assembles the JSON report. */
export async function collectTelemetryEta(
  options: CollectTelemetryEtaOptions = {},
): Promise<TelemetryEtaReport> {
  const importV1 = await measureImportV1Telemetry({
    ...(options.importFixture !== undefined ? { fixture: options.importFixture } : {}),
    ...(options.importBatchSize !== undefined ? { batchSize: options.importBatchSize } : {}),
  });
  const verifyScaling = await probeVerifyScaling({
    ...(options.verifySizes !== undefined ? { sizes: options.verifySizes } : {}),
    ...(options.verifyBatchSize !== undefined ? { batchSize: options.verifyBatchSize } : {}),
  });
  const enrichmentEta = await probeEnrichmentEta(options.enrichment ?? {});
  const now = options.now ?? (() => new Date());
  return {
    schema: TELEMETRY_ETA_SCHEMA,
    generatedAt: now().toISOString(),
    ingest: importV1.ingest,
    importV1,
    verifyScaling,
    enrichmentEta,
  };
}

function formatNumber(value: number | null | undefined, digits = 2): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return "n/a";
  return value.toFixed(digits);
}

/** Serialises the report as stable pretty-printed JSON. */
export function renderTelemetryEtaJson(report: TelemetryEtaReport): string {
  return JSON.stringify(report, null, 2);
}

/** Renders the report as a compact Markdown summary. */
export function renderTelemetryEtaMarkdown(report: TelemetryEtaReport): string {
  const lines: string[] = [];
  lines.push("# Cortex Ops Telemetry & Enrichment ETA Report");
  lines.push("");
  lines.push(`- Schema: \`${report.schema}\``);
  lines.push(`- Generated: ${report.generatedAt}`);
  lines.push("");

  lines.push("## Ingest throughput (`import-v1`)");
  lines.push("");
  lines.push("| Metric | Value |");
  lines.push("| --- | --- |");
  lines.push(`| Documents | ${report.ingest.documents} |`);
  lines.push(`| Chunks | ${report.ingest.chunks} |`);
  lines.push(`| Bytes | ${report.ingest.bytes} |`);
  lines.push(`| Elapsed ms | ${formatNumber(report.ingest.elapsedMs, 3)} |`);
  lines.push(`| Docs/s | ${formatNumber(report.ingest.documentsPerSecond)} |`);
  lines.push(`| Chunks/s | ${formatNumber(report.ingest.chunksPerSecond)} |`);
  lines.push(`| Chunks/min | ${formatNumber(report.ingest.chunksPerMinute)} |`);
  lines.push(`| Bytes/s | ${formatNumber(report.ingest.bytesPerSecond)} |`);
  lines.push(`| Records/s | ${formatNumber(report.importV1.recordsPerSecond)} |`);
  lines.push("");

  lines.push("## `import-v1` phase timings");
  lines.push("");
  lines.push("| Phase | ms |");
  lines.push("| --- | --- |");
  for (const [phase, ms] of Object.entries(report.importV1.phaseTimingsMs)) {
    lines.push(`| ${phase} | ${formatNumber(ms, 3)} |`);
  }
  lines.push(`| total | ${formatNumber(report.importV1.totalElapsedMs, 3)} |`);
  lines.push("");

  lines.push("## `verifyAuditChain()` scaling");
  lines.push("");
  lines.push("| Records | Elapsed ms | Records/s | Audit entries | Evidence checked | OK |");
  lines.push("| --- | --- | --- | --- | --- | --- |");
  for (const row of report.verifyScaling.rows) {
    lines.push(
      `| ${row.records} | ${formatNumber(row.elapsedMs, 4)} | ${formatNumber(row.recordsPerSecond)} | ${row.auditEntries} | ${row.evidenceChecked} | ${row.ok ? "yes" : "no"} |`,
    );
  }
  lines.push("");

  lines.push("## Enrichment dry-run vs observed ETA");
  lines.push("");
  lines.push(
    "| Run | Planned chunks | Actual chunks | Estimated ms | Actual ms | ETA error % | Bias % | Calls | Calls/min | Chunks/min | Tokens/chunk | Within ±20% |",
  );
  lines.push(
    "| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |",
  );
  report.enrichmentEta.runs.forEach((run, index) => {
    const comparison = run.comparison;
    lines.push(
      `| ${index + 1} | ${run.plan.plannedChunks} | ${run.observed.processedChunks} | ${formatNumber(comparison.estimatedMs, 2)} | ${formatNumber(comparison.actualMs, 2)} | ${formatNumber(comparison.etaErrorPct)} | ${formatNumber(comparison.etaBiasPct)} | ${comparison.actualCalls} | ${formatNumber(comparison.actualCallsPerMinute)} | ${formatNumber(comparison.actualChunksPerMinute)} | ${formatNumber(comparison.actualTokensPerChunk)} | ${comparison.withinTargetBand ? "yes" : "no"} |`,
    );
  });
  lines.push("");
  const aggregate = report.enrichmentEta.aggregate;
  lines.push("### ETA accuracy aggregate");
  lines.push("");
  lines.push(`- Samples: ${aggregate.count} (measured: ${aggregate.measuredCount})`);
  lines.push(`- Median ETA error %: ${formatNumber(aggregate.medianEtaErrorPct)}`);
  lines.push(`- p95 ETA error %: ${formatNumber(aggregate.p95EtaErrorPct)}`);
  lines.push(`- Mean ETA error %: ${formatNumber(aggregate.meanEtaErrorPct)}`);
  lines.push(`- Median bias %: ${formatNumber(aggregate.medianBiasPct)} (${aggregate.biasDirection})`);
  lines.push(
    `- Target band (<= ${aggregate.targetBandPct}%) pass rate: ${aggregate.withinTargetBandCount}/${aggregate.count} (${formatNumber(aggregate.targetBandPassRate * 100, 1)}%)`,
  );
  lines.push("");
  return lines.join("\n");
}
