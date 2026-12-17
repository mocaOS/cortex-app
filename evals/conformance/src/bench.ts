/**
 * Reproducible latency and footprint benchmark on real on-disk SQLite WAL.
 *
 * No API keys, no model calls, no network. One process, deterministic fixtures,
 * one column per measured percentile.
 */

import { mkdirSync, writeFileSync } from "node:fs";
import { performance } from "node:perf_hooks";
import { join } from "node:path";

import {
  CortexEngine,
  bytesToFloat32,
  generateKeypair,
  type PrincipalKeypair,
  type RecallPhaseStats,
} from "@mocaos/cortex-core";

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
 * engine, scope and query; `ppr` uses the real per-phase timing reported in
 * `response.stats.phases.pprMs` when the engine provides it, falling back to
 * the recall wall remainder only when `phases.pprMs` is undefined.
 */
export interface LegLatencyStats {
  fts: LatencyStats;
  vector: LatencyStats;
  ppr: LatencyStats;
}

/** Per-phase recall latency read directly from `response.stats.phases`. */
export interface PhaseLatencyStats {
  visibility: LatencyStats;
  fts: LatencyStats;
  vector: LatencyStats;
  ppr: LatencyStats;
  fusion: LatencyStats;
  excerpt: LatencyStats;
  db: LatencyStats;
}

/** One Doc 03 §10 envelope check with its observed value and honest verdict. */
export interface EnvelopeCheck {
  id: string;
  target: string;
  observed: string;
  met: boolean;
}

/** Transparent pass/fail table against the Doc 03 §10 targets. */
export interface TargetEnvelope {
  passed: boolean;
  checks: EnvelopeCheck[];
}

/** Wildcard recall across every scope in the fixture (multi-scope mode). */
export interface MultiScopeScaleResult {
  scopes: number;
  recall: LatencyStats;
  recallQueries: number;
  phases: PhaseLatencyStats;
  forbiddenQueries: number;
  forbiddenHits: number;
  forbiddenHitRate: number;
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
  /** First recall on freshly reopened DB / cold cache (baseline for warm). */
  coldRecallMs: number;
  recallQueries: number;
  legs: LegLatencyStats;
  phases: PhaseLatencyStats;
  targets: TargetEnvelope;
  arms: ArmResult[];
  dbBytes: number;
  bytesPerRecord: number;
  sourceBytes: number;
  indexBytes: number;
  indexToSourceRatio: number;
  /** Resident bytes of the in-memory binary vector cache (a pure cache). */
  residentVectorBytes: number;
  residentVectorCount: number;
  /** Process resident set size after the warm recall sweep (MiB). */
  rssMiB: number;
  forbiddenQueries: number;
  forbiddenHits: number;
  forbiddenHitRate: number;
  multiScope?: MultiScopeScaleResult;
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
    multiScope: boolean;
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
  multiScope?: boolean;
  /** Accepted for CLI/test parity; report writing is driven by the CLI entrypoint. */
  writeReports?: boolean;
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

interface PhaseBuckets {
  visibility: number[];
  fts: number[];
  vector: number[];
  ppr: number[];
  fusion: number[];
  excerpt: number[];
  db: number[];
}

function emptyPhaseBuckets(): PhaseBuckets {
  return { visibility: [], fts: [], vector: [], ppr: [], fusion: [], excerpt: [], db: [] };
}

function finiteNonNegative(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

/**
 * Records the engine's real `stats.phases` timings. Returns the reported
 * `pprMs` when present so callers can use it instead of a wall-time estimate.
 */
function pushPhaseSamples(
  buckets: PhaseBuckets,
  phases: RecallPhaseStats | undefined,
): { pprMs?: number } {
  if (!phases) return {};
  if (finiteNonNegative(phases.visibilityMs)) buckets.visibility.push(phases.visibilityMs);
  if (finiteNonNegative(phases.ftsMs)) buckets.fts.push(phases.ftsMs);
  if (finiteNonNegative(phases.vectorMs)) buckets.vector.push(phases.vectorMs);
  if (finiteNonNegative(phases.fusionMs)) buckets.fusion.push(phases.fusionMs);
  if (finiteNonNegative(phases.excerptMs)) buckets.excerpt.push(phases.excerptMs);
  if (finiteNonNegative(phases.dbMs)) buckets.db.push(phases.dbMs);
  if (finiteNonNegative(phases.pprMs)) {
    buckets.ppr.push(phases.pprMs);
    return { pprMs: phases.pprMs };
  }
  return {};
}

function toPhaseStats(buckets: PhaseBuckets): PhaseLatencyStats {
  return {
    visibility: latencyStats(buckets.visibility),
    fts: latencyStats(buckets.fts),
    vector: latencyStats(buckets.vector),
    ppr: latencyStats(buckets.ppr),
    fusion: latencyStats(buckets.fusion),
    excerpt: latencyStats(buckets.excerpt),
    db: latencyStats(buckets.db),
  };
}

export interface TargetEnvelopeInput {
  records: number;
  writes: LatencyStats;
  writeToReadable: LatencyStats;
  recall: LatencyStats;
  bytesPerRecord: number;
  rssMiB: number;
  forbiddenHitRate: number;
  /** Exact forbidden hit count (preferred over the rounded percentage). */
  forbiddenHits?: number;
  /** Total measured queries, shown alongside the exact hit count when known. */
  forbiddenQueries?: number;
  /** Index/source byte ratio; checked `<= 0.35` when supplied. */
  indexToSourceRatio?: number;
}

/**
 * Explicit check against the Doc 03 §10 performance targets. Every check is
 * reported with its observed value and a boolean `met`; misses are never
 * hidden. The recall p95 budget is <50 ms at <=100k records and <120 ms at
 * 1M-scale records (scope-partitioned ceiling).
 */
export function evaluateTargets(input: TargetEnvelopeInput): TargetEnvelope {
  const recallP95Limit = input.records <= 100_000 ? 50 : 120;
  const checks: EnvelopeCheck[] = [
    {
      id: "write_p95",
      target: "write p95 < 5 ms",
      observed: `${input.writes.p95} ms`,
      met: input.writes.samples > 0 && input.writes.p95 < 5,
    },
    {
      id: "write_to_readable_p95",
      target: "write-to-readable p95 < 10 ms",
      observed: `${input.writeToReadable.p95} ms`,
      met: input.writeToReadable.samples > 0 && input.writeToReadable.p95 < 10,
    },
    {
      id: "recall_p95",
      target: `recall p95 < ${recallP95Limit} ms`,
      observed: `${input.recall.p95} ms`,
      met: input.recall.samples > 0 && input.recall.p95 < recallP95Limit,
    },
    {
      id: "bytes_per_record",
      target: "bytes/record <= 1638.4 B (1.6 KB)",
      observed: `${input.bytesPerRecord} B`,
      met: input.bytesPerRecord > 0 && input.bytesPerRecord <= 1638.4,
    },
    {
      id: "rss_mib",
      target: "idle RSS < 80 MiB",
      observed: `${input.rssMiB} MiB`,
      met: input.rssMiB > 0 && input.rssMiB < 80,
    },
    {
      id: "forbidden_hit_rate",
      target: "forbidden-hit rate === 0% (zero forbidden hits)",
      observed:
        input.forbiddenHits !== undefined
          ? input.forbiddenQueries !== undefined
            ? `${input.forbiddenHits}/${input.forbiddenQueries} hits (${input.forbiddenHitRate}%)`
            : `${input.forbiddenHits} hits (${input.forbiddenHitRate}%)`
          : `${input.forbiddenHitRate}%`,
      // Exact count when supplied so a 1-in-10,000 hit cannot round to 0.0%.
      met:
        input.forbiddenHits !== undefined
          ? Number.isFinite(input.forbiddenHits) && input.forbiddenHits === 0
          : input.forbiddenHitRate === 0,
    },
  ];
  if (
    input.indexToSourceRatio !== undefined &&
    Number.isFinite(input.indexToSourceRatio)
  ) {
    checks.push({
      id: "index_to_source_ratio",
      target: "index/source ratio <= 0.35",
      observed: `${input.indexToSourceRatio}×`,
      met: input.indexToSourceRatio > 0 && input.indexToSourceRatio <= 0.35,
    });
  }
  return {
    passed: checks.every((check) => check.met),
    checks,
  };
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
  const multiScope = options.multiScope ?? false;
  const results: ScaleResult[] = [];
  for (const records of scales) {
    results.push(await runScale(records, queryCount, k, seed, multiScope));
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
    config: { scales, queryCount, k, seed, multiScope },
    scales: results,
    ...(conformance ? { conformance } : {}),
  };
  return totals;
}

async function runScale(
  records: number,
  queryCount: number,
  k: number,
  seed: number,
  multiScope: boolean,
): Promise<ScaleResult> {
  const workspace = tempWorkspace(`cortex-bench-${records}-`);
  const clock = makeClock();
  const dbPath = join(workspace.dir, "bench.db");
  const engine = new CortexEngine({ dbPath, now: clock.now });
  let engineClosed = false;
  const human: PrincipalKeypair = generateKeypair("human:bench", "human");
  engine.registerPrincipal(human);
  const scopeCount = multiScope ? 8 : 3;
  const scopes: string[] = [];
  for (let index = 0; index < scopeCount; index += 1) {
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
    const phaseBuckets = emptyPhaseBuckets();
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
      const { pprMs: reportedPprMs } = pushPhaseSamples(phaseBuckets, response.stats.phases);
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

      // PPR uses the engine's real phases.pprMs when reported; the wall-time
      // remainder is only a fallback for an engine without phase telemetry.
      pprLatencies.push(
        reportedPprMs !== undefined
          ? reportedPprMs
          : Math.max(0, recallMs - ftsMs - vectorMs),
      );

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

    // Multi-scope wildcard recall across every scope in the fixture.
    let multiScopeResult: MultiScopeScaleResult | undefined;
    if (multiScope) {
      const wildcardLatencies: number[] = [];
      const wildcardPhaseBuckets = emptyPhaseBuckets();
      let wildcardForbiddenHits = 0;
      let wildcardForbiddenQueries = 0;
      for (const { query } of generalQueries) {
        const startedAt = performance.now();
        const response = await engine.recall({ scopeIds: "*", query, k });
        wildcardLatencies.push(performance.now() - startedAt);
        pushPhaseSamples(wildcardPhaseBuckets, response.stats.phases);
        const leaked = response.items.some(
          (item) =>
            item.content.toLowerCase().includes("zephyrquill") ||
            item.content.toLowerCase().includes("zx-99") ||
            item.content.toLowerCase().includes("nightfall"),
        );
        if (leaked) wildcardForbiddenHits += 1;
        wildcardForbiddenQueries += 1;
      }
      multiScopeResult = {
        scopes: scopes.length,
        recall: latencyStats(wildcardLatencies),
        recallQueries: wildcardForbiddenQueries,
        phases: toPhaseStats(wildcardPhaseBuckets),
        forbiddenQueries: wildcardForbiddenQueries,
        forbiddenHits: wildcardForbiddenHits,
        forbiddenHitRate:
          wildcardForbiddenQueries === 0
            ? 0
            : round((wildcardForbiddenHits / wildcardForbiddenQueries) * 100, 1),
      };
    }

    engine.db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    const driver = engine.db.driver;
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
    const rssMiB = round(process.memoryUsage().rss / (1024 * 1024), 1);

    // Cold recall: close the warm engine, reopen the same on-disk DB, and time
    // the very first recall against a cold cache.
    engine.close();
    engineClosed = true;
    let coldRecallMs = 0;
    const coldQuery = generalQueries[0];
    if (coldQuery) {
      const coldEngine = new CortexEngine({ dbPath, now: clock.now });
      try {
        const coldStartedAt = performance.now();
        await coldEngine.recall({ scopeId: coldQuery.scopeId, query: coldQuery.query, k });
        coldRecallMs = round(performance.now() - coldStartedAt);
      } finally {
        coldEngine.close();
      }
    }

    const writesStats = latencyStats(writes);
    const writeToReadableStats = latencyStats(writeToReadable);
    const recallStats = latencyStats(recallLatencies);
    const bytesPerRecord = round(dbBytes / storedRecords, 1);
    const forbiddenHitRate =
      forbiddenQueries === 0 ? 0 : round((forbiddenHits / forbiddenQueries) * 100, 1);
    const targets = evaluateTargets({
      records,
      writes: writesStats,
      writeToReadable: writeToReadableStats,
      recall: recallStats,
      bytesPerRecord,
      rssMiB,
      forbiddenHitRate,
      forbiddenHits,
      forbiddenQueries,
    });

    return {
      records,
      evidence: counts.evidence,
      beliefs: counts.beliefs,
      entities: counts.entities,
      relations: counts.relations,
      scopes: scopes.length,
      driver,
      writes: writesStats,
      writeToReadable: writeToReadableStats,
      recall: recallStats,
      coldRecallMs,
      recallQueries: forbiddenQueries,
      legs: {
        fts: latencyStats(ftsLatencies),
        vector: latencyStats(vectorLatencies),
        ppr: latencyStats(pprLatencies),
      },
      phases: toPhaseStats(phaseBuckets),
      targets,
      arms: armResults,
      dbBytes,
      bytesPerRecord,
      sourceBytes,
      indexBytes,
      indexToSourceRatio: sourceBytes === 0 ? 0 : round(indexBytes / sourceBytes, 2),
      residentVectorBytes: resident.binaryBytes,
      residentVectorCount: resident.vectors,
      rssMiB,
      forbiddenQueries,
      forbiddenHits,
      forbiddenHitRate,
      ...(multiScopeResult ? { multiScope: multiScopeResult } : {}),
    };
  } finally {
    if (!engineClosed) engine.close();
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

function formatOptionalNumber(value: number | undefined): string {
  return typeof value === "number" && Number.isFinite(value) ? `${value}` : "n/a";
}

function statsTriple(stats: LatencyStats | undefined): string {
  if (
    !stats ||
    !Number.isFinite(stats.p50) ||
    !Number.isFinite(stats.p95) ||
    !Number.isFinite(stats.p99)
  ) {
    return "n/a";
  }
  return `${stats.p50}/${stats.p95}/${stats.p99}`;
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
  const triple = (stats: LatencyStats): string => `${stats.p50}/${stats.p95}/${stats.p99}`;
  lines.push("## Latency and footprint");
  lines.push("");
  lines.push(
    "| Records | Evidence | Beliefs | Write p50/p95/p99 (ms) | Write→readable p50/p95 (ms) | Recall p50/p95/p99 (ms) | Cold recall (ms) | RSS (MiB) | Bytes/record | DB file (MiB) | Index/source | Forbidden-hit rate |",
  );
  lines.push("| ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |");
  for (const scale of report.scales) {
    lines.push(
      `| ${scale.records} | ${scale.evidence} | ${scale.beliefs} | ${triple(scale.writes)} | ${scale.writeToReadable.p50}/${scale.writeToReadable.p95} | ${triple(scale.recall)} | ${formatOptionalNumber(scale.coldRecallMs)} | ${formatOptionalNumber(scale.rssMiB)} | ${scale.bytesPerRecord} | ${round(scale.dbBytes / (1024 * 1024), 1)} | ${scale.indexToSourceRatio}× | ${scale.forbiddenHitRate}% |`,
    );
  }
  lines.push("");
  lines.push("### Doc 03 §10 target envelope");
  lines.push("");
  lines.push("| Records | Check | Target | Observed | Status |");
  lines.push("| ---: | --- | --- | ---: | --- |");
  for (const scale of report.scales) {
    for (const check of scale.targets?.checks ?? []) {
      lines.push(
        `| ${scale.records} | ${check.id} | ${check.target} | ${check.observed} | ${check.met ? "PASS" : "FAIL"} |`,
      );
    }
  }
  lines.push("");
  const totalChecks = report.scales.reduce(
    (sum, scale) => sum + ((scale.targets?.checks ?? []).length),
    0,
  );
  const metChecks = report.scales.reduce(
    (sum, scale) =>
      sum + (scale.targets?.checks ?? []).filter((check) => check.met).length,
    0,
  );
  lines.push(`Envelope checks met: ${metChecks}/${totalChecks}.`);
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
      `| ${scale.records} | ${triple(fts)} | ${triple(vector)} | ${triple(ppr)} | ${triple(scale.recall)} |`,
    );
  }
  lines.push("");
  lines.push("### Per-phase recall latency (from `stats.phases`)");
  lines.push("");
  lines.push(
    "| Records | Visibility p50/p95/p99 (ms) | FTS p50/p95/p99 (ms) | Vector p50/p95/p99 (ms) | PPR p50/p95/p99 (ms) | Fusion p50/p95/p99 (ms) | Excerpt p50/p95/p99 (ms) | DB p50/p95/p99 (ms) |",
  );
  lines.push("| ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |");
  const phaseRow = (label: string, phases: PhaseLatencyStats | undefined): string =>
    `| ${label} | ${statsTriple(phases?.visibility)} | ${statsTriple(phases?.fts)} | ${statsTriple(phases?.vector)} | ${statsTriple(phases?.ppr)} | ${statsTriple(phases?.fusion)} | ${statsTriple(phases?.excerpt)} | ${statsTriple(phases?.db)} |`;
  for (const scale of report.scales) {
    lines.push(phaseRow(`${scale.records}`, scale.phases));
    if (scale.multiScope) {
      lines.push(
        phaseRow(
          `${scale.records} (×${scale.multiScope.scopes}-scope wildcard)`,
          scale.multiScope.phases,
        ),
      );
    }
  }
  lines.push("");
  if (report.scales.some((scale) => scale.multiScope)) {
    lines.push("### Multi-scope wildcard recall");
    lines.push("");
    lines.push(
      "| Records | Scopes | Wildcard recall p50/p95/p99 (ms) | Queries | Forbidden-hit rate |",
    );
    lines.push("| ---: | ---: | ---: | ---: | ---: |");
    for (const scale of report.scales) {
      if (!scale.multiScope) continue;
      lines.push(
        `| ${scale.records} | ${scale.multiScope.scopes} | ${statsTriple(scale.multiScope.recall)} | ${scale.multiScope.recallQueries} | ${scale.multiScope.forbiddenHitRate}% |`,
      );
    }
    lines.push("");
  }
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
    "- Deterministic fixtures: seeded content, fixed clock, 3 private scopes (8 in `--multi-scope` mode, which adds an 8-scope wildcard recall row per scale), one forbidden record written then crypto-shredded before every recall sweep.",
  );
  lines.push(
    "- `bytes/record` = on-disk DB (plus WAL) divided by stored evidence + belief rows. `index/source` = FTS5 blocks + quantized vectors + audit-chain hashes/signatures + derivation edges, divided by plaintext evidence + belief bytes.",
  );
  lines.push(
    "- Five retrieval arms are the engine's own legs: FTS evidence, FTS belief, dense vector shortlist, HippoRAG-2 personalized PageRank, and RRF fusion/rerank.",
  );
  lines.push(
    "- Per-leg milliseconds: FTS and vector are leg-isolated on the same engine, scope and query (FTS = the two bm25 `MATCH` queries; vector = query embedding + binary-bit shortlist scan + exact Float32 rescore via the in-memory `InMemoryVectorIndex`). PPR is the engine's real `stats.phases.pprMs` when reported; only an engine with no `phases.pprMs` falls back to the recall wall remainder.",
  );
  lines.push(
    "- Per-phase rows come directly from `response.stats.phases` (`visibilityMs`, `ftsMs`, `vectorMs`, `pprMs`, `fusionMs`, `excerptMs`, `dbMs`) on every measured recall; they are not wall-time estimates. In `--multi-scope` mode the `×N-scope wildcard` row reports the same phase telemetry for the all-scope wildcard sweep.",
  );
  lines.push(
    "- Cold recall is the first recall after closing the warm engine and reopening the same on-disk DB (cold cache); warm recall is the p50/p95/p99 sweep on the long-lived engine. `RSS` is `process.memoryUsage().rss` after the warm sweep.",
  );
  lines.push(
    "- `write→readable` is measured from write start until the first recall that serves the new row. `forbidden-hit rate` counts any recall query that returns the shredded record.",
  );
  lines.push(
    "- Target envelope compares observed numbers directly against Doc 03 §10: write p95 < 5 ms, write→readable p95 < 10 ms, recall p95 < 50 ms (<=100k records) or < 120 ms (1M-scale), bytes/record <= 1638.4 B, RSS < 80 MiB, forbidden-hit rate === 0% (exact zero hits), and index/source ratio <= 0.35 when supplied. Misses are shown as FAIL.",
  );
  lines.push("");
  return lines.join("\n");
}

export function parseScales(value: string): number[] | undefined {
  const parsed: number[] = [];
  for (const raw of value.split(",")) {
    const trimmed = raw.trim();
    if (trimmed.length === 0) continue;
    const entry = Number(trimmed);
    if (!Number.isFinite(entry)) continue;
    const floored = Math.floor(entry);
    if (floored >= 1) parsed.push(floored);
  }
  return parsed.length > 0 ? parsed : undefined;
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  let scales = [1_000, 10_000, 25_000];
  let multiScope = false;
  let writeResults = true;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === "--scales") {
      const value = args[index + 1];
      if (value !== undefined && !value.startsWith("--")) {
        index += 1;
        const parsed = parseScales(value);
        if (parsed) scales = parsed;
      }
    } else if (arg?.startsWith("--scales=")) {
      const parsed = parseScales(arg.slice("--scales=".length));
      if (parsed) scales = parsed;
    } else if (arg === "--multi-scope") {
      multiScope = true;
    } else if (arg === "--no-write") {
      writeResults = false;
    }
  }
  const report = await runBenchmark({
    scales,
    queryCount: 40,
    includeConformance: true,
    multiScope,
  });
  const markdown = renderBenchmarkMarkdown(report);
  if (writeResults) {
    const resultsDir = join(import.meta.dir, "..", "results");
    mkdirSync(resultsDir, { recursive: true });
    writeFileSync(join(resultsDir, "conformance-report.json"), `${JSON.stringify(report, null, 2)}\n`);
    writeFileSync(join(resultsDir, "conformance-report.md"), markdown);
  }
  console.log(markdown);
}
