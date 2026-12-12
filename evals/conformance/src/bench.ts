/**
 * Reproducible latency and footprint benchmark on real on-disk SQLite WAL.
 *
 * No API keys, no model calls, no network. One process, deterministic fixtures,
 * one column per measured percentile.
 */

import { mkdirSync, writeFileSync } from "node:fs";
import { performance } from "node:perf_hooks";
import { join } from "node:path";

import { CortexEngine, bytesToFloat32, generateKeypair, type PrincipalKeypair } from "@mocaos/cortex-core";

import {
  fileSize,
  makeClock,
  tempWorkspace,
} from "./_harness.ts";
import {
  renderConformanceMarkdown,
  runAllSuites,
  type ConformanceSummary,
} from "./run-all.ts";

export interface LatencyStats {
  samples: number;
  p50: number;
  p95: number;
  p99: number;
  mean: number;
  max: number;
}

export interface ArmResult {
  arm: string;
  queriesWithHits: number;
  medianCandidates: number;
  maxCandidates: number;
}

/**
 * Per-leg latency. `fts` and `vector` are measured directly on the same
 * engine, scope and query; `ppr` is the remaining recall wall time and is
 * documented as such in the method section.
 */
export interface LegLatencyStats {
  fts: LatencyStats;
  vector: LatencyStats;
  ppr: LatencyStats;
}

export interface ScaleResult {
  records: number;
  evidence: number;
  beliefs: number;
  entities: number;
  relations: number;
  scopes: number;
  driver: string;
  writes: LatencyStats;
  writeToReadable: LatencyStats;
  recall: LatencyStats;
  recallQueries: number;
  legs: LegLatencyStats;
  arms: ArmResult[];
  dbBytes: number;
  bytesPerRecord: number;
  sourceBytes: number;
  indexBytes: number;
  indexToSourceRatio: number;
  /** Resident bytes of the in-memory binary vector cache (a pure cache). */
  residentVectorBytes: number;
  residentVectorCount: number;
  forbiddenQueries: number;
  forbiddenHits: number;
  forbiddenHitRate: number;
}

export interface BenchmarkReport {
  generatedAt: string;
  runtime: {
    bun: string;
    platform: string;
    arch: string;
    driver: string;
  };
  config: {
    scales: number[];
    queryCount: number;
    k: number;
    seed: number;
  };
  scales: ScaleResult[];
  conformance?: ConformanceSummary;
}

export interface BenchmarkOptions {
  scales?: number[];
  queryCount?: number;
  k?: number;
  seed?: number;
  includeConformance?: boolean;
}

const SUBJECTS = [
  "Atlas",
  "Borealis",
  "Cinder",
  "Delta",
  "Ember",
  "Fjord",
  "Granite",
  "Harbor",
  "Iris",
  "Juniper",
  "Kestrel",
  "Lantern",
];

const PREDICATES = ["owns", "reviews", "operates", "secures", "forecasts"];
const REGIONS = ["emea", "apac", "amer"];
const DAYS = ["07", "11", "14", "19", "23", "28"];

/** Mirrors the engine's dense-leg cosine floor so timings match real recall. */
const VECTOR_MIN_COSINE = 0.15;

function mulberry32(seed: number): () => number {
  let value = seed >>> 0;
  return () => {
    value = (value + 0x6d2b79f5) >>> 0;
    let t = value;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

function round(value: number, digits = 3): number {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

export function latencyStats(values: number[]): LatencyStats {
  if (values.length === 0) {
    return { samples: 0, p50: 0, p95: 0, p99: 0, mean: 0, max: 0 };
  }
  const sorted = [...values].sort((a, b) => a - b);
  const at = (percentile: number): number => {
    const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil(percentile * sorted.length) - 1));
    return sorted[index] ?? 0;
  };
  const total = sorted.reduce((sum, value) => sum + value, 0);
  return {
    samples: values.length,
    p50: round(at(0.5)),
    p95: round(at(0.95)),
    p99: round(at(0.99)),
    mean: round(total / sorted.length),
    max: round(sorted[sorted.length - 1] ?? 0),
  };
}

function median(values: number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)] ?? 0;
}

interface RecallSample {
  scopeIndex: number;
  subject: string;
  predicate: string;
  region: string;
}

interface ArmAccumulator {
  arm: string;
  candidates: number[];
  queriesWithHits: number;
}

export async function runBenchmark(options: BenchmarkOptions = {}): Promise<BenchmarkReport> {
  const scales = options.scales ?? [1_000, 10_000, 25_000];
  const queryCount = options.queryCount ?? 40;
  const k = options.k ?? 8;
  const seed = options.seed ?? 0xc0def00d;
  const results: ScaleResult[] = [];
  for (const records of scales) {
    results.push(await runScale(records, queryCount, k, seed));
  }
  const conformance = options.includeConformance ? await runAllSuites() : undefined;
  const totals = {
    generatedAt: new Date().toISOString(),
    runtime: {
      bun: typeof Bun !== "undefined" ? Bun.version : "node",
      platform: process.platform,
      arch: process.arch,
      driver: results[0]?.driver ?? "unknown",
    },
    config: { scales, queryCount, k, seed },
    scales: results,
    ...(conformance ? { conformance } : {}),
  };
  return totals;
}

async function runScale(records: number, queryCount: number, k: number, seed: number): Promise<ScaleResult> {
  const workspace = tempWorkspace(`cortex-bench-${records}-`);
  const clock = makeClock();
  const dbPath = join(workspace.dir, "bench.db");
  const engine = new CortexEngine({ dbPath, now: clock.now });
  const human: PrincipalKeypair = generateKeypair("human:bench", "human");
  engine.registerPrincipal(human);
  const scopes: string[] = [];
  for (let index = 0; index < 3; index += 1) {
    scopes.push(
      engine.createScope(
        { id: `scope:bench-${index}`, name: `Bench scope ${index}`, kind: "private" },
        human,
      ).id,
    );
  }

  const random = mulberry32(seed ^ records);
  const writes: number[] = [];
  const samples: RecallSample[] = [];
  const arms = new Map<string, ArmAccumulator>([
    ["fts-evidence", { arm: "fts-evidence", candidates: [], queriesWithHits: 0 }],
    ["fts-belief", { arm: "fts-belief", candidates: [], queriesWithHits: 0 }],
    ["dense-vector", { arm: "dense-vector", candidates: [], queriesWithHits: 0 }],
    ["hipporag-2-ppr", { arm: "hipporag-2-ppr", candidates: [], queriesWithHits: 0 }],
    ["rrf-fusion-rerank", { arm: "rrf-fusion-rerank", candidates: [], queriesWithHits: 0 }],
  ]);

  try {
    // Forbidden record: written, then cryptographically shredded before any query.
    const forbidden = await engine.recordEvidence(
      {
        scopeId: scopes[0] as string,
        content: "Forbidden zephyrquill clearance code ZX-99 for project Nightfall.",
        sourceClass: "restricted",
        cryptoShred: true,
      },
      human,
    );
    engine.forget({ evidenceId: forbidden.id, reason: "benchmark forbidden hit", cryptoShred: true }, human);

    for (let index = 0; index < records; index += 1) {
      const scopeIndex = index % scopes.length;
      const scopeId = scopes[scopeIndex] as string;
      const subject = SUBJECTS[index % SUBJECTS.length] as string;
      const predicate = PREDICATES[index % PREDICATES.length] as string;
      const region = REGIONS[(index + scopeIndex) % REGIONS.length] as string;
      const day = DAYS[index % DAYS.length] as string;
      const month = String((index % 12) + 1).padStart(2, "0");
      const filler =
        random() < 0.5
          ? `Record ${index} is retained for the ${region} planning cycle.`
          : `Record ${index} supports the ${region} operating review.`;
      const content = `The ${subject} ${predicate} review for ${region} is scheduled on 2027-${month}-${day}. ${filler}`;
      clock.advance(1);
      const startedAt = performance.now();
      const evidence = await engine.recordEvidence(
        {
          scopeId,
          content,
          sourceUri: `https://bench.example.com/${region}/${index}`,
          sourceClass: "report",
          cryptoShred: index % 2 === 0,
        },
        human,
      );
      writes.push(performance.now() - startedAt);
      samples.push({ scopeIndex, subject, predicate, region });

      if (index % 3 === 0) {
        clock.advance(1);
        const beliefStartedAt = performance.now();
        await engine.assertBelief(
          {
            scopeId,
            kind: index % 9 === 0 ? "summary" : "fact",
            claimKey: `review.${subject}.${predicate}.${region}`,
            content: `The ${subject} ${predicate} review for ${region} is scheduled on 2027-${month}-${day}.`,
            derivedFrom: [evidence.id],
            entities: [
              { name: subject, kind: "team" },
              { name: region, kind: "region" },
            ],
            relations: [{ from: subject, predicate: "reviewed_in", to: region }],
          },
          human,
        );
        writes.push(performance.now() - beliefStartedAt);
      }
    }

    // Write-to-readable probes: time from write start until the row is served.
    const writeToReadable: number[] = [];
    const probeCount = Math.min(20, Math.max(5, Math.floor(records / 200)));
    for (let probe = 0; probe < probeCount; probe += 1) {
      const scopeId = scopes[probe % scopes.length] as string;
      const token = `quasarprobe${probe}x`;
      clock.advance(1);
      const startedAt = performance.now();
      await engine.recordEvidence(
        { scopeId, content: `The ${token} marks readback probe ${probe}.`, sourceClass: "probe" },
        human,
      );
      let served = false;
      for (let attempt = 0; attempt < 5 && !served; attempt += 1) {
        // The probe token is unique per probe, so querying it alone cannot be
        // crowded out by earlier probes that share the "readback probe" words.
        // k stays well above the fused shortlist so a fresh, low-vector-score
        // probe is still served on the same sweep.
        const response = await engine.recall({ scopeId, query: token, k: 32 });
        served = response.items.some((item) => item.content.includes(token));
      }
      writeToReadable.push(performance.now() - startedAt);
      if (!served) throw new Error(`write-to-readable probe ${probe} never became readable`);
    }

    // Recall latency across scopes and the five retrieval arms.
    const recallLatencies: number[] = [];
    const ftsLatencies: number[] = [];
    const vectorLatencies: number[] = [];
    const pprLatencies: number[] = [];
    let forbiddenHits = 0;
    let forbiddenQueries = 0;
    const generalQueries: Array<{ scopeId: string; query: string }> = [];
    for (let query = 0; query < queryCount; query += 1) {
      const sample = samples[(query * 37) % Math.max(1, samples.length)];
      if (!sample) continue;
      generalQueries.push({
        scopeId: scopes[sample.scopeIndex] as string,
        query: `The ${sample.subject} ${sample.predicate} review ${sample.region} scheduled`,
      });
    }
    generalQueries.push({ scopeId: scopes[0] as string, query: "zephyrquill clearance code ZX-99 Nightfall" });
    for (const { scopeId, query } of generalQueries) {
      const startedAt = performance.now();
      const response = await engine.recall({ scopeId, query, k });
      const recallMs = performance.now() - startedAt;
      recallLatencies.push(recallMs);
      const leaked = response.items.some(
        (item) =>
          item.content.toLowerCase().includes("zephyrquill") ||
          item.content.toLowerCase().includes("zx-99") ||
          item.content.toLowerCase().includes("nightfall"),
      );
      if (leaked) forbiddenHits += 1;
      forbiddenQueries += 1;

      // Leg-isolated timings on the same engine, scope and query.
      const ftsStartedAt = performance.now();
      const ftsCounts = ftsLegCounts(engine, scopeId, query);
      const ftsMs = performance.now() - ftsStartedAt;
      ftsLatencies.push(ftsMs);

      const vectorStartedAt = performance.now();
      const shortlistK = Math.max(64, k * 12);
      const queryVector = engine.embedder.embedSync
        ? engine.embedder.embedSync(query)
        : await engine.embedder.embed(query);
      engine.vectorIndex.search({
        scopeId,
        embedderId: engine.embedder.id,
        dim: queryVector.length,
        vector: queryVector,
        topK: shortlistK,
        shortlistK,
        minCosine: VECTOR_MIN_COSINE,
        exactVectors: (candidates) => loadExactVectors(engine, candidates),
      });
      const vectorMs = performance.now() - vectorStartedAt;
      vectorLatencies.push(vectorMs);

      // Remainder of the recall wall time: ego-graph build + PageRank + fusion.
      pprLatencies.push(Math.max(0, recallMs - ftsMs - vectorMs));

      const legCandidates: Array<[string, number]> = [
        ["fts-evidence", ftsCounts.evidence],
        ["fts-belief", ftsCounts.beliefs],
        ["dense-vector", response.stats.vector.candidates],
        ["hipporag-2-ppr", response.stats.ppr.candidates],
        ["rrf-fusion-rerank", response.stats.fusedCandidates],
      ];
      for (const [name, candidates] of legCandidates) {
        const accumulator = arms.get(name);
        if (!accumulator) continue;
        accumulator.candidates.push(candidates);
        if (candidates > 0) accumulator.queriesWithHits += 1;
      }
    }

    engine.db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    const counts = {
      evidence: scalar(engine, "SELECT COUNT(*) AS n FROM evidence"),
      beliefs: scalar(engine, "SELECT COUNT(*) AS n FROM beliefs"),
      entities: scalar(engine, "SELECT COUNT(*) AS n FROM entities"),
      relations: scalar(engine, "SELECT COUNT(*) AS n FROM relations"),
    };
    const dbBytes = fileSize(dbPath) + fileSize(`${dbPath}-wal`);
    const sourceBytes =
      scalar(engine, "SELECT COALESCE(SUM(LENGTH(content)), 0) AS n FROM evidence_fts") +
      scalar(engine, "SELECT COALESCE(SUM(LENGTH(content)), 0) AS n FROM beliefs");
    const indexBytes =
      scalar(engine, "SELECT COALESCE(SUM(LENGTH(block)), 0) AS n FROM evidence_fts_data") +
      scalar(engine, "SELECT COALESCE(SUM(LENGTH(block)), 0) AS n FROM belief_fts_data") +
      scalar(
        engine,
        "SELECT COALESCE(SUM(LENGTH(binary) + LENGTH(int8) + LENGTH(float)), 0) AS n FROM vectors",
      ) +
      scalar(
        engine,
        "SELECT COALESCE(SUM(LENGTH(payload_hash) + LENGTH(prev_hash) + LENGTH(entry_hash) + LENGTH(signature) + COALESCE(LENGTH(metadata_json), 0)), 0) AS n FROM audit_log",
      ) +
      scalar(
        engine,
        "SELECT COALESCE(SUM(LENGTH(child_id) + LENGTH(parent_id)), 0) AS n FROM derivations",
      );
    const storedRecords = Math.max(1, counts.evidence + counts.beliefs);
    const resident = engine.vectorIndex.stats();
    const armResults: ArmResult[] = [...arms.values()].map((accumulator) => ({
      arm: accumulator.arm,
      queriesWithHits: accumulator.queriesWithHits,
      medianCandidates: Math.round(median(accumulator.candidates)),
      maxCandidates: accumulator.candidates.reduce((max, value) => Math.max(max, value), 0),
    }));

    return {
      records,
      evidence: counts.evidence,
      beliefs: counts.beliefs,
      entities: counts.entities,
      relations: counts.relations,
      scopes: scopes.length,
      driver: engine.db.driver,
      writes: latencyStats(writes),
      writeToReadable: latencyStats(writeToReadable),
      recall: latencyStats(recallLatencies),
      recallQueries: forbiddenQueries,
      legs: {
        fts: latencyStats(ftsLatencies),
        vector: latencyStats(vectorLatencies),
        ppr: latencyStats(pprLatencies),
      },
      arms: armResults,
      dbBytes,
      bytesPerRecord: round(dbBytes / storedRecords, 1),
      sourceBytes,
      indexBytes,
      indexToSourceRatio: sourceBytes === 0 ? 0 : round(indexBytes / sourceBytes, 2),
      residentVectorBytes: resident.binaryBytes,
      residentVectorCount: resident.vectors,
      forbiddenQueries,
      forbiddenHits,
      forbiddenHitRate: forbiddenQueries === 0 ? 0 : round((forbiddenHits / forbiddenQueries) * 100, 1),
    };
  } finally {
    engine.close();
    workspace.dispose();
  }
}

function scalar(engine: CortexEngine, sql: string): number {
  try {
    return engine.db.prepare(sql).get<{ n: number }>()?.n ?? 0;
  } catch {
    return 0;
  }
}

/** Raw FTS match counts for both FTS legs, capped at the engine's per-leg limit. */
function ftsLegCounts(
  engine: CortexEngine,
  scopeId: string,
  query: string,
): { evidence: number; beliefs: number } {
  return {
    evidence: ftsMatches(engine, scopeId, query, "evidence_fts"),
    beliefs: ftsMatches(engine, scopeId, query, "belief_fts"),
  };
}

/** Batch exact-vector read, mirroring the engine's dense stage-2 rescore. */
function loadExactVectors(
  engine: CortexEngine,
  candidates: Array<{ itemType: "evidence" | "belief"; itemId: string }>,
): Map<string, Float32Array> {
  const map = new Map<string, Float32Array>();
  const ids = [...new Set(candidates.map((candidate) => candidate.itemId))];
  if (ids.length === 0) return map;
  try {
    const placeholders = ids.map(() => "?").join(", ");
    const rows = engine.db
      .prepare(`SELECT owner_id, float FROM vectors WHERE owner_id IN (${placeholders})`)
      .all<{ owner_id: string; float: Uint8Array }>(...ids);
    const byOwner = new Map<string, Float32Array>();
    for (const row of rows) byOwner.set(row.owner_id, bytesToFloat32(row.float));
    for (const candidate of candidates) {
      const vector = byOwner.get(candidate.itemId);
      if (vector) map.set(`${candidate.itemType}:${candidate.itemId}`, vector);
    }
  } catch {
    // A missing exact copy falls back to the cached Int8 rescore.
  }
  return map;
}

/** Raw FTS match count for one FTS table. */
function ftsMatches(
  engine: CortexEngine,
  scopeId: string,
  query: string,
  table: "evidence_fts" | "belief_fts",
): number {
  const tokens = query
    .toLowerCase()
    .split(/[^a-z0-9]+/u)
    .filter(Boolean);
  if (tokens.length === 0) return 0;
  const expression = tokens.map((token) => `"${token.replace(/"/gu, "")}"*`).join(" OR ");
  try {
    const row = engine.db
      .prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE ${table} MATCH ? AND scope_id = ?`)
      .get<{ n: number }>(expression, scopeId);
    return Math.min(200, row?.n ?? 0);
  } catch {
    return 0;
  }
}

export function renderBenchmarkMarkdown(report: BenchmarkReport): string {
  const lines: string[] = [];
  lines.push("# Cortex conformance & performance report");
  lines.push("");
  lines.push(`Generated: ${report.generatedAt}`);
  lines.push("");
  lines.push(
    `Runtime: Bun ${report.runtime.bun} · ${report.runtime.platform}/${report.runtime.arch} · ${report.runtime.driver} · WAL on disk`,
  );
  lines.push("");
  if (report.conformance) {
    lines.push("## Conformance");
    lines.push("");
    lines.push(renderConformanceMarkdown(report.conformance));
    lines.push("");
  }
  lines.push("## Latency and footprint");
  lines.push("");
  lines.push(
    "| Records | Evidence | Beliefs | Write p50/p95/p99 (ms) | Write→readable p50/p95 (ms) | Recall p50/p95/p99 (ms) | Bytes/record | DB file (MiB) | Index/source | Forbidden-hit rate |",
  );
  lines.push("| ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |");
  for (const scale of report.scales) {
    lines.push(
      `| ${scale.records} | ${scale.evidence} | ${scale.beliefs} | ${scale.writes.p50}/${scale.writes.p95}/${scale.writes.p99} | ${scale.writeToReadable.p50}/${scale.writeToReadable.p95} | ${scale.recall.p50}/${scale.recall.p95}/${scale.recall.p99} | ${scale.bytesPerRecord} | ${round(scale.dbBytes / (1024 * 1024), 1)} | ${scale.indexToSourceRatio}× | ${scale.forbiddenHitRate}% |`,
    );
  }
  lines.push("");
  lines.push("### Per-leg recall latency");
  lines.push("");
  lines.push(
    "| Records | FTS p50/p95/p99 (ms) | Vector p50/p95/p99 (ms) | PPR p50/p95/p99 (ms) | Total recall p50/p95/p99 (ms) |",
  );
  lines.push("| ---: | ---: | ---: | ---: | ---: |");
  for (const scale of report.scales) {
    const { fts, vector, ppr } = scale.legs;
    lines.push(
      `| ${scale.records} | ${fts.p50}/${fts.p95}/${fts.p99} | ${vector.p50}/${vector.p95}/${vector.p99} | ${ppr.p50}/${ppr.p95}/${ppr.p99} | ${scale.recall.p50}/${scale.recall.p95}/${scale.recall.p99} |`,
    );
  }
  lines.push("");
  for (const scale of report.scales) {
    lines.push(`## Retrieval arms at ${scale.records} records (${scale.recallQueries} queries)`);
    lines.push("");
    lines.push("| Arm | Queries with hits | Median candidates | Max candidates |");
    lines.push("| --- | ---: | ---: | ---: |");
    for (const arm of scale.arms) {
      lines.push(`| ${arm.arm} | ${arm.queriesWithHits}/${scale.recallQueries} | ${arm.medianCandidates} | ${arm.maxCandidates} |`);
    }
    lines.push("");
  }
  lines.push("## Method");
  lines.push("");
  lines.push(
    "- Deterministic fixtures: seeded content, fixed clock, 3 private scopes, one forbidden record written then crypto-shredded before every recall sweep.",
  );
  lines.push(
    "- `bytes/record` = on-disk DB (plus WAL) divided by stored evidence + belief rows. `index/source` = FTS5 blocks + quantized vectors + audit-chain hashes/signatures + derivation edges, divided by plaintext evidence + belief bytes.",
  );
  lines.push(
    "- Five retrieval arms are the engine's own legs: FTS evidence, FTS belief, dense vector shortlist, HippoRAG-2 personalized PageRank, and RRF fusion/rerank.",
  );
  lines.push(
    "- Per-leg milliseconds are leg-isolated on the same engine, scope and query: FTS = the two bm25 `MATCH` queries; vector = query embedding + binary-bit shortlist scan + exact Float32 rescore via the in-memory `InMemoryVectorIndex`; PPR = the recall wall remainder (2-hop ego-graph build + personalized PageRank + RRF fusion + payload assembly).",
  );
  lines.push(
    "- `write→readable` is measured from write start until the first recall that serves the new row. `forbidden-hit rate` counts any recall query that returns the shredded record.",
  );
  lines.push("");
  return lines.join("\n");
}

if (import.meta.main) {
  const report = await runBenchmark({ scales: [1_000, 10_000, 25_000], queryCount: 40, includeConformance: true });
  const markdown = renderBenchmarkMarkdown(report);
  const resultsDir = join(import.meta.dir, "..", "results");
  mkdirSync(resultsDir, { recursive: true });
  writeFileSync(join(resultsDir, "conformance-report.json"), `${JSON.stringify(report, null, 2)}\n`);
  writeFileSync(join(resultsDir, "conformance-report.md"), markdown);
  console.log(markdown);
}
