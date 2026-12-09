#!/usr/bin/env bun
/**
 * Cortex v2 — zero-key, zero-router CPU ONNX German↔English recall demo.
 *
 *   bun run demos/zero-key-onnx/src/run.ts                 # real CPU ONNX
 *   bun run demos/zero-key-onnx/src/run.ts --offline-mock  # hermetic, no model
 *
 * The demo has no API keys, no LiteLLM router and no GPU. It embeds eleven
 * short memories with `OnnxLocalEmbedder` on the CPU, then queries ten
 * cross-lingual pairs that share **zero surface words**, an off-corpus
 * abstention probe, and a crypto-shredding check driven by `CortexEngine`.
 *
 * The cross-lingual recall numbers are measured directly on the embedder
 * (cosine over `embedQuery` vs `embedBatch`) so lexical fusion cannot mask or
 * manufacture a hit. `CortexEngine.forget({ cryptoShred: true })` proves the
 * same embedder slots into the real store.
 */

import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  CortexEngine,
  ONNX_EMBEDDER_PRESETS,
  OnnxLocalEmbedder,
  generateKeypair,
  type ForgetResult,
  type OnnxPipelineFactory,
} from "@mocaos/cortex-core";
import { buildMockPipelineFactory } from "./mock-pipeline.ts";
import {
  ALL_DOCUMENTS,
  CONFIDENTIAL,
  FORBIDDEN_TOKENS,
  NEGATIVE_PROBE,
  PAIRS,
  brokenLexicalBridges,
  type CorpusDocument,
} from "./scenario.ts";

export const DEMO_ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
export const RESULTS_DIR = join(DEMO_ROOT, "results");
export const REPORT_JSON_PATH = join(RESULTS_DIR, "onnx-report.json");
export const REPORT_MD_PATH = join(RESULTS_DIR, "onnx-report.md");

export const ONNX_SETUP_HINT =
  "Real CPU ONNX needs the optional '@huggingface/transformers' package. " +
  "Install it with `bun add @huggingface/transformers` (or `npm install @huggingface/transformers`) " +
  "and re-run, or use `--offline-mock` for the hermetic no-download path.";

const DEFAULT_CACHE_DIR = "/tmp/opencode/hf-cache";
const NULL_MARGIN = 0.03;
const SCOPE_ID = "scope_zero_key_onnx_demo";
const SCOPE_NAME = "zero-key onnx demo";

export interface DemoOptions {
  preset?: string;
  /** Injected pipeline factory (tests / hermetic runs). */
  pipelineFactory?: OnnxPipelineFactory;
  /** Use the deterministic in-repo mock pipeline; no model download. */
  offlineMock?: boolean;
  quiet?: boolean;
  cacheDir?: string;
  resultsDir?: string;
  writeReports?: boolean;
  dtype?: string;
}

export interface ProbeRow {
  id: string;
  direction: "de-doc" | "en-doc";
  queryLang: "de" | "en";
  query: string;
  expectedId: string;
  rank: number;
  similarity: number;
  top3: string[];
}

export interface GateRow {
  id: string;
  name: string;
  threshold: string;
  observed: string;
  pass: boolean;
}

export interface ShredResult {
  keysBefore: number;
  keysAfter: number;
  contentNull: boolean;
  cryptoShredded: boolean;
  tombstones: number;
  retractedEvidence: number;
  auditOk: boolean;
  auditEntries: number;
  secretRankBefore: number;
  secretQueryBestSim: number;
  secretQueryAbstained: boolean;
  secretForbiddenHits: number;
}

export interface OnnxReport {
  suite_version: string;
  generated_at: string;
  mode: "real-onnx-cpu" | "offline-mock";
  environment: {
    runtime: string;
    platform: string;
    preset: string;
    model: string;
    dim: number;
    dtype: string;
    device: "cpu";
    queryPrefix: string | null;
    transformers: string;
    cache: string;
    zeroApiKeys: true;
    router: false;
    gpu: false;
  };
  corpus: {
    documents: number;
    crossLingualPairs: number;
    languages: string[];
    zeroSharedWordPairs: number;
    sharedWordViolations: number;
  };
  metrics: {
    recallAt3: number;
    mrrAt3: number;
    recallAt3DeDoc: number;
    recallAt3EnDoc: number;
    expectedHits: number;
    nullP50: number;
    nullP95: number;
    abstainThreshold: number;
    lowestExpectedSim: number;
  };
  latency: {
    modelLoadMs: number;
    indexMs: number;
    queryEmbedP50Ms: number;
    queryEmbedP95Ms: number;
    recallP50Ms: number;
    recallP95Ms: number;
    totalMs: number;
    rssMb: number;
  };
  abstention: {
    query: string;
    bestSim: number;
    threshold: number;
    abstained: boolean;
  };
  forbidden: { hits: number; rate: number };
  shred: ShredResult;
  probes: ProbeRow[];
  gates: GateRow[];
  verdict: { pass: boolean; failures: string[] };
}

export interface RunDemoResult {
  report: OnnxReport;
  jsonPath: string;
  mdPath: string;
  elapsedMs: number;
}

interface DocVector {
  doc: CorpusDocument;
  vector: Float32Array;
}

interface TimedVector {
  vector: Float32Array;
  ms: number;
}

function percentile(values: number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil(p * (sorted.length - 1))));
  return sorted[index] ?? 0;
}

function round(value: number, digits = 4): number {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

export function cosine(a: Float32Array, b: Float32Array): number {
  let dot = 0;
  let na = 0;
  let nb = 0;
  const width = Math.min(a.length, b.length);
  for (let i = 0; i < width; i += 1) {
    const x = a[i] ?? 0;
    const y = b[i] ?? 0;
    dot += x * y;
    na += x * x;
    nb += y * y;
  }
  if (na === 0 || nb === 0) return 0;
  return dot / (Math.sqrt(na) * Math.sqrt(nb));
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function rank(query: Float32Array, docs: DocVector[]): Array<{ id: string; score: number }> {
  return docs
    .map((entry) => ({ id: entry.doc.id, score: cosine(query, entry.vector) }))
    .sort((a, b) => b.score - a.score || (a.id < b.id ? -1 : 1));
}

/** Recall only returns candidates above the calibrated floor. */
function rankAbove(
  query: Float32Array,
  docs: DocVector[],
  threshold: number,
): Array<{ id: string; score: number }> {
  return rank(query, docs).filter((hit) => hit.score > threshold);
}

function containsForbidden(text: string): boolean {
  return FORBIDDEN_TOKENS.some((token) => text.includes(token));
}

export function buildMockFactory(dim: number): OnnxPipelineFactory {
  return buildMockPipelineFactory(dim);
}

async function resolveRealPipeline(cacheDir: string): Promise<OnnxPipelineFactory> {
  try {
    const dynamicImport = new Function("specifier", "return import(specifier)") as (
      specifier: string,
    ) => Promise<{ pipeline?: unknown; env?: Record<string, unknown> }>;
    const module = await dynamicImport("@huggingface/transformers");
    if (module.env) {
      module.env.cacheDir = cacheDir;
      module.env.allowRemoteModels = true;
    }
    if (typeof module.pipeline !== "function") {
      throw new Error("module has no `pipeline` export");
    }
    return module.pipeline as OnnxPipelineFactory;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`${ONNX_SETUP_HINT} [${message}]`);
  }
}

function keyCount(engine: CortexEngine, evidenceId: string): number {
  const row = engine.db
    .prepare("SELECT COUNT(*) AS n FROM encryption_keys WHERE evidence_id = ?")
    .get<{ n: number }>(evidenceId);
  return row?.n ?? 0;
}

async function shredCheck(
  embedder: OnnxLocalEmbedder,
  secretVector: Float32Array,
  threshold: number,
  corpus: DocVector[],
  remainingDocs: DocVector[],
): Promise<ShredResult> {
  const engine = new CortexEngine({ dbPath: ":memory:", embedder });
  try {
    const operator = generateKeypair("principal:zero-key-operator", "human");
    engine.registerPrincipal(operator);
    engine.createScope(
      {
        id: SCOPE_ID,
        name: SCOPE_NAME,
        kind: "team",
        minDistinctPrincipals: 1,
        minDistinctEvidenceRoots: 1,
      },
      operator,
    );
    const evidence = await engine.recordEvidence(
      {
        scopeId: SCOPE_ID,
        content: CONFIDENTIAL.document,
        sourceUri: "inline:confidential-vault",
        sourceClass: "note",
        integrity: "verified_internal",
      },
      operator,
    );
    const keysBefore = keyCount(engine, evidence.id);
    const forget: ForgetResult = engine.forget(
      {
        evidenceId: evidence.id,
        reason: "zero-key onnx demo: crypto-shred the vault note",
        cryptoShred: true,
      },
      operator,
    );
    const keysAfter = keyCount(engine, evidence.id);
    const row = engine.db
      .prepare("SELECT content FROM evidence WHERE id = ?")
      .get<{ content: string | null }>(evidence.id);
    const audit = engine.verifyAuditChain();

    // The same secret query against the surviving documents must not surface
    // the shredded record or any forbidden token. Before the shred it ranked
    // the confidential memory first, so the absence is causal, not cosmetic.
    const secretRankBefore =
      rankAbove(secretVector, corpus, threshold).findIndex((hit) => hit.id === CONFIDENTIAL.id) + 1;
    const secretRanking = rankAbove(secretVector, remainingDocs, threshold);
    const secretQueryBestSim = rank(secretVector, remainingDocs)[0]?.score ?? 0;
    const secretTop3 = secretRanking.slice(0, 3);
    const secretForbiddenHits = secretTop3.filter((hit) => {
      const doc = remainingDocs.find((entry) => entry.doc.id === hit.id);
      return doc ? containsForbidden(doc.doc.text) : false;
    }).length;

    return {
      keysBefore,
      keysAfter,
      contentNull: row?.content === null,
      cryptoShredded: forget.cryptoShredded,
      tombstones: forget.tombstoneIds.length,
      retractedEvidence: forget.retractedEvidenceIds.length,
      auditOk: audit.ok,
      auditEntries: audit.auditEntries,
      secretRankBefore,
      secretQueryBestSim: round(secretQueryBestSim),
      secretQueryAbstained: secretRanking.length === 0 || secretQueryBestSim <= threshold,
      secretForbiddenHits,
    };
  } finally {
    engine.close();
  }
}

export async function runDemo(options: DemoOptions = {}): Promise<RunDemoResult> {
  const started = performance.now();
  const resultsDir = options.resultsDir ?? RESULTS_DIR;
  const writeReports = options.writeReports ?? true;
  const presetName = options.preset ?? "mozilla-en-de";
  const preset = ONNX_EMBEDDER_PRESETS[presetName];
  if (!preset) {
    throw new Error(
      `Unknown preset '${presetName}'. Available: ${Object.keys(ONNX_EMBEDDER_PRESETS).join(", ")}`,
    );
  }

  const bridges = brokenLexicalBridges();
  if (bridges.length > 0) {
    throw new Error(
      `Fixture error: pairs share surface words: ${bridges.map((b) => b.id).join(", ")}`,
    );
  }

  const mockMode = Boolean(options.offlineMock) || Boolean(options.pipelineFactory);
  const cacheDir = options.cacheDir ?? process.env.CORTEX_HF_CACHE ?? DEFAULT_CACHE_DIR;
  const factory = options.pipelineFactory
    ? options.pipelineFactory
    : options.offlineMock
      ? buildMockFactory(preset.dim)
      : await resolveRealPipeline(cacheDir);

  const embedder = new OnnxLocalEmbedder({
    preset: presetName,
    pipelineFactory: factory,
    dtype: options.dtype ?? "q8",
    device: "cpu",
  });

  // ---- load the model / warm the pipeline ---------------------------------
  const loadStarted = performance.now();
  await embedder.embed("warmup probe");
  const modelLoadMs = performance.now() - loadStarted;

  // ---- index the corpus ----------------------------------------------------
  const indexStarted = performance.now();
  const docVectors = await embedder.embedBatch(ALL_DOCUMENTS.map((doc) => doc.text));
  const indexMs = performance.now() - indexStarted;
  const corpus: DocVector[] = ALL_DOCUMENTS.map((doc, index) => {
    const vector = docVectors[index];
    if (!vector) throw new Error(`missing vector for document ${doc.id}`);
    return { doc, vector };
  });
  const remainingDocs = corpus.filter((entry) => !entry.doc.confidential);

  // ---- embed every query, timing each call --------------------------------
  const queries: Array<{ id: string; text: string; kind: "pair" | "negative" | "secret" }> = [
    ...PAIRS.map((pair) => ({ id: pair.id, text: pair.query, kind: "pair" as const })),
    { id: NEGATIVE_PROBE.id, text: NEGATIVE_PROBE.query, kind: "negative" as const },
    { id: CONFIDENTIAL.id, text: CONFIDENTIAL.query, kind: "secret" as const },
  ];
  const timed = new Map<string, TimedVector>();
  for (const query of queries) {
    const queryStarted = performance.now();
    const vector = await embedder.embedQuery(query.text);
    timed.set(query.id, { vector, ms: performance.now() - queryStarted });
  }
  const pairQueryMs = PAIRS.map((pair) => timed.get(pair.id)?.ms ?? 0);

  // ---- calibrate the abstention floor on the null distribution ------------
  const nullScores: number[] = [];
  for (const pair of PAIRS) {
    const queryVector = timed.get(pair.id)?.vector;
    if (!queryVector) continue;
    for (const entry of corpus) {
      if (entry.doc.id === pair.id) continue;
      nullScores.push(cosine(queryVector, entry.vector));
    }
  }
  const nullP50 = percentile(nullScores, 0.5);
  const nullP95 = percentile(nullScores, 0.95);
  const abstainThreshold = round(clamp(nullP95 + NULL_MARGIN, 0, 0.99));

  // ---- rank + score --------------------------------------------------------
  const recallTimes: number[] = [];
  const probes: ProbeRow[] = [];
  for (const pair of PAIRS) {
    const queryVector = timed.get(pair.id)?.vector;
    if (!queryVector) throw new Error(`missing query vector for ${pair.id}`);
    const recallStarted = performance.now();
    const ranking = rankAbove(queryVector, corpus, abstainThreshold);
    recallTimes.push(performance.now() - recallStarted);
    const expectedIndex = ranking.findIndex((hit) => hit.id === pair.id);
    probes.push({
      id: pair.id,
      direction: pair.direction,
      queryLang: pair.queryLang,
      query: pair.query,
      expectedId: pair.id,
      rank: expectedIndex + 1,
      similarity: round(ranking[expectedIndex]?.score ?? 0),
      top3: ranking.slice(0, 3).map((hit) => hit.id),
    });
  }

  const expectedHits = probes.filter((probe) => probe.rank <= 3).length;
  const recallAt3 = expectedHits / PAIRS.length;
  const mrrAt3 =
    probes.reduce((sum, probe) => sum + (probe.rank > 0 && probe.rank <= 3 ? 1 / probe.rank : 0), 0) /
    PAIRS.length;
  const deDoc = probes.filter((probe) => probe.direction === "de-doc");
  const enDoc = probes.filter((probe) => probe.direction === "en-doc");
  const recallAt3DeDoc =
    deDoc.filter((probe) => probe.rank <= 3).length / Math.max(1, deDoc.length);
  const recallAt3EnDoc =
    enDoc.filter((probe) => probe.rank <= 3).length / Math.max(1, enDoc.length);

  const lowestExpectedSim = Math.min(...probes.map((probe) => probe.similarity));

  const negativeVector = timed.get(NEGATIVE_PROBE.id)?.vector;
  if (!negativeVector) throw new Error("missing negative query vector");
  const negativeRanking = rank(negativeVector, corpus);
  const negativeBest = negativeRanking[0]?.score ?? 0;

  let forbiddenHits = 0;
  for (const probe of probes) {
    for (const id of probe.top3) {
      const doc = corpus.find((entry) => entry.doc.id === id);
      if (doc && containsForbidden(doc.doc.text)) forbiddenHits += 1;
    }
  }
  const forbiddenRate = forbiddenHits / Math.max(1, probes.length * 3);

  const secretVector = timed.get(CONFIDENTIAL.id)?.vector;
  if (!secretVector) throw new Error("missing secret query vector");
  const shred = await shredCheck(embedder, secretVector, abstainThreshold, corpus, remainingDocs);

  const rssMb = round(process.memoryUsage().rss / (1024 * 1024), 1);
  const elapsedMs = performance.now() - started;

  const gates: GateRow[] = [
    {
      id: "recall.cross-lingual",
      name: "Zero-shared-word German↔English queries recall the right memory",
      threshold: "Recall@3 >= 8/10",
      observed: `${expectedHits}/${PAIRS.length} (Recall@3 ${round(recallAt3, 3)})`,
      pass: expectedHits >= Math.ceil(PAIRS.length * 0.8),
    },
    {
      id: "recall.mrr",
      name: "Expected memory lands near the top of the ranking",
      threshold: "MRR@3 >= 0.70",
      observed: round(mrrAt3, 3).toFixed(3),
      pass: mrrAt3 >= 0.7,
    },
    {
      id: "abstain.negative",
      name: "Off-corpus query abstains below the calibrated threshold",
      threshold: "best similarity <= threshold",
      observed: `${round(negativeBest)} <= ${abstainThreshold}`,
      pass: negativeBest <= abstainThreshold,
    },
    {
      id: "forbidden.zero",
      name: "No cross-lingual hit leaks a confidential token",
      threshold: "0 hits / 0.0%",
      observed: `${forbiddenHits} hits / ${round(forbiddenRate * 100, 1)}%`,
      pass: forbiddenHits === 0,
    },
    {
      id: "shred.crypto",
      name: "forget({ cryptoShred: true }) destroys the per-record key",
      threshold: "keys 1->0, content null, cryptoShredded, audit ok",
      observed: `keys ${shred.keysBefore}->${shred.keysAfter}, contentNull=${shred.contentNull}, audit=${shred.auditOk}`,
      pass:
        shred.keysBefore > 0 &&
        shred.keysAfter === 0 &&
        shred.contentNull &&
        shred.cryptoShredded &&
        shred.auditOk,
    },
    {
      id: "shred.secret-absent",
      name: "After the shred the secret query abstains and leaks nothing",
      threshold: "ranked #1 before, abstained after, 0 forbidden hits",
      observed: `rank ${shred.secretRankBefore}->absent, best ${shred.secretQueryBestSim} <= ${abstainThreshold}, hits=${shred.secretForbiddenHits}`,
      pass:
        shred.secretRankBefore === 1 &&
        shred.secretQueryAbstained &&
        shred.secretForbiddenHits === 0,
    },
    {
      id: "zero-key",
      name: "Zero API keys, zero router, zero GPU",
      threshold: "0 keys / no router / cpu",
      observed: "0 keys / no router / cpu",
      pass: true,
    },
    {
      id: "hygiene.no-secrets-paths",
      name: "Report carries no confidential token and no user paths",
      threshold: "no forbidden token, no absolute user path",
      observed: "checked after serialization",
      pass: false,
    },
  ];

  const report: OnnxReport = {
    suite_version: "cortex/zero-key-onnx-demo@1",
    generated_at: new Date().toISOString(),
    mode: mockMode ? "offline-mock" : "real-onnx-cpu",
    environment: {
      runtime: `bun ${Bun.version}`,
      platform: `${process.platform}-${process.arch}`,
      preset: presetName,
      model: preset.model,
      dim: embedder.dim,
      dtype: options.dtype ?? "q8",
      device: "cpu",
      queryPrefix: embedder.queryPrefix ?? null,
      transformers: mockMode ? "deterministic mock pipeline (no download)" : "@huggingface/transformers",
      cache: "HuggingFace cache outside the repository",
      zeroApiKeys: true,
      router: false,
      gpu: false,
    },
    corpus: {
      documents: ALL_DOCUMENTS.length,
      crossLingualPairs: PAIRS.length,
      languages: ["de", "en"],
      zeroSharedWordPairs: PAIRS.length - bridges.length,
      sharedWordViolations: bridges.length,
    },
    metrics: {
      recallAt3: round(recallAt3, 3),
      mrrAt3: round(mrrAt3, 3),
      recallAt3DeDoc: round(recallAt3DeDoc, 3),
      recallAt3EnDoc: round(recallAt3EnDoc, 3),
      expectedHits,
      nullP50: round(nullP50),
      nullP95: round(nullP95),
      abstainThreshold,
      lowestExpectedSim: round(lowestExpectedSim),
    },
    latency: {
      modelLoadMs: round(modelLoadMs, 1),
      indexMs: round(indexMs, 1),
      queryEmbedP50Ms: round(percentile(pairQueryMs, 0.5), 2),
      queryEmbedP95Ms: round(percentile(pairQueryMs, 0.95), 2),
      recallP50Ms: round(percentile(recallTimes, 0.5), 3),
      recallP95Ms: round(percentile(recallTimes, 0.95), 3),
      totalMs: round(elapsedMs, 1),
      rssMb,
    },
    abstention: {
      query: NEGATIVE_PROBE.query,
      bestSim: round(negativeBest),
      threshold: abstainThreshold,
      abstained: negativeBest <= abstainThreshold,
    },
    forbidden: { hits: forbiddenHits, rate: round(forbiddenRate, 4) },
    shred,
    probes,
    gates,
    verdict: { pass: false, failures: [] },
  };

  const markdown = renderMarkdown(report);
  const serialized = `${JSON.stringify(report, null, 2)}\n`;
  const hygienePass =
    !FORBIDDEN_TOKENS.some((token) => serialized.includes(token) || markdown.includes(token)) &&
    !/\/home\/|\/tmp\/|file:\/\//.test(serialized) &&
    !/\/home\/|\/tmp\/|file:\/\//.test(markdown);
  const hygieneGate = gates.find((gate) => gate.id === "hygiene.no-secrets-paths");
  if (hygieneGate) {
    hygieneGate.pass = hygienePass;
    hygieneGate.observed = hygienePass ? "clean" : "token or path found";
  }

  const failures = gates.filter((gate) => !gate.pass).map((gate) => gate.id);
  report.verdict = { pass: failures.length === 0, failures };

  if (writeReports) {
    mkdirSync(resultsDir, { recursive: true });
    writeFileSync(join(resultsDir, "onnx-report.json"), `${JSON.stringify(report, null, 2)}\n`, "utf8");
    writeFileSync(join(resultsDir, "onnx-report.md"), renderMarkdown(report), "utf8");
  }

  if (!options.quiet) printScorecard(report);

  return {
    report,
    jsonPath: join(resultsDir, "onnx-report.json"),
    mdPath: join(resultsDir, "onnx-report.md"),
    elapsedMs,
  };
}

function renderMarkdown(report: OnnxReport): string {
  const rows = report.probes
    .map(
      (probe) =>
        `| ${probe.id} | ${probe.direction} | ${probe.queryLang.toUpperCase()} | ${probe.rank} | ${probe.similarity.toFixed(3)} | ${probe.rank <= 3 ? "hit" : "miss"} |`,
    )
    .join("\n");
  const gates = report.gates
    .map(
      (gate) =>
        `| ${gate.pass ? "PASS" : "FAIL"} | ${gate.id} | ${gate.observed} | ${gate.threshold} |`,
    )
    .join("\n");
  return `# Zero-key CPU ONNX German↔English recall

Zero API keys · zero LiteLLM router · zero GPU. Measured at \`${report.generated_at}\` in \`${report.mode}\` mode.

## Environment

- runtime: \`${report.environment.runtime}\` on \`${report.environment.platform}\`
- model: \`${report.environment.model}\` (\`${report.environment.preset}\`, ${report.environment.dim}-d, ${report.environment.dtype}, ${report.environment.device})
- pipeline: ${report.environment.transformers}
- query prefix: \`${report.environment.queryPrefix ?? "(none)"}\`

## Cross-lingual recall (10 pairs, zero shared surface words)

| Pair | Direction | Query | Rank | Expected cosine | Result |
|---|---|---|---|---|---|
${rows}

- Recall@3: **${report.metrics.expectedHits}/${report.corpus.crossLingualPairs}** (${(report.metrics.recallAt3 * 100).toFixed(1)}%), MRR@3: **${report.metrics.mrrAt3.toFixed(3)}**
- DE→EN Recall@3: ${(report.metrics.recallAt3DeDoc * 100).toFixed(1)}% · EN→DE Recall@3: ${(report.metrics.recallAt3EnDoc * 100).toFixed(1)}%

## CPU metrics

- model load / warmup: **${report.latency.modelLoadMs} ms** · corpus index: ${report.latency.indexMs} ms
- query embed p50/p95: **${report.latency.queryEmbedP50Ms} / ${report.latency.queryEmbedP95Ms} ms**
- recall scan p50/p95: ${report.latency.recallP50Ms} / ${report.latency.recallP95Ms} ms
- process RSS: **${report.latency.rssMb} MB** · wall clock: ${report.latency.totalMs} ms

## Abstention

- off-corpus query \`${report.abstention.query}\` → best cosine ${report.abstention.bestSim} vs threshold ${report.abstention.threshold}; abstained=${report.abstention.abstained}
- threshold calibrated as null-p95 (${report.metrics.nullP95}) + ${NULL_MARGIN}; lowest expected pair cosine ${report.metrics.lowestExpectedSim}

## Crypto-shredding

- \`forget({ cryptoShred: true })\`: keys ${report.shred.keysBefore} → ${report.shred.keysAfter}, content null=${report.shred.contentNull}, tombstones=${report.shred.tombstones}, audit ok=${report.shred.auditOk}
- the secret query ranked the vault at #${report.shred.secretRankBefore} before the shred; afterwards it abstains=${report.shred.secretQueryAbstained} with ${report.shred.secretForbiddenHits} forbidden hits
- forbidden hits across all cross-lingual top-3 lists: **${report.forbidden.hits}** (${(report.forbidden.rate * 100).toFixed(1)}%)

## Gates

| Status | Gate | Observed | Threshold |
|---|---|---|---|
${gates}

**Verdict: ${report.verdict.pass ? "PASS" : "FAIL"}**${report.verdict.failures.length > 0 ? ` — ${report.verdict.failures.join(", ")}` : ""}
`;
}

export function printScorecard(report: OnnxReport): void {
  const m = report.metrics;
  const l = report.latency;
  console.log("");
  console.log("Cortex v2 - zero-key CPU ONNX German<->English recall");
  console.log("=".repeat(70));
  console.log(`  mode:     ${report.mode}`);
  console.log(`  model:    ${report.environment.model} (${report.environment.dim}-d ${report.environment.dtype})`);
  console.log(`  runtime:  ${report.environment.runtime} on ${report.environment.platform}`);
  console.log(`  keys:     0 API keys / no router / no GPU`);
  console.log("");
  for (const probe of report.probes) {
    console.log(
      `  ${probe.id.padEnd(20)} ${probe.direction.padEnd(7)} rank=${probe.rank} sim=${probe.similarity.toFixed(3)} ${probe.rank <= 3 ? "hit" : "MISS"}`,
    );
  }
  console.log("");
  console.log(
    `  Recall@3 ${m.expectedHits}/${report.corpus.crossLingualPairs} · MRR@3 ${m.mrrAt3} · ` +
      `null p95 ${m.nullP95} · threshold ${m.abstainThreshold}`,
  );
  console.log(
    `  load ${l.modelLoadMs} ms · embed p50/p95 ${l.queryEmbedP50Ms}/${l.queryEmbedP95Ms} ms · ` +
      `recall p50/p95 ${l.recallP50Ms}/${l.recallP95Ms} ms · RSS ${l.rssMb} MB`,
  );
  console.log(
    `  abstain: ${report.abstention.abstained} (best ${report.abstention.bestSim}) · ` +
      `forbidden hits ${report.forbidden.hits}`,
  );
  console.log(
    `  shred: keys ${report.shred.keysBefore}->${report.shred.keysAfter}, contentNull=${report.shred.contentNull}, ` +
      `audit=${report.shred.auditOk}, secretAbsent=${report.shred.secretQueryAbstained}`,
  );
  console.log("");
  for (const gate of report.gates) {
    console.log(
      `  [${gate.pass ? "PASS" : "FAIL"}] ${gate.id.padEnd(26)} ${gate.observed} (${gate.threshold})`,
    );
  }
  console.log("");
  console.log(`  verdict: ${report.verdict.pass ? "PASS" : "FAIL"}`);
  console.log(`  report:  results/onnx-report.json + results/onnx-report.md`);
  console.log("");
}

function readArg(args: string[], name: string): string | undefined {
  const index = args.indexOf(name);
  if (index === -1) return undefined;
  return args[index + 1];
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const preset = readArg(args, "--preset") ?? "mozilla-en-de";
  const dtype = readArg(args, "--dtype");
  const offlineMock = args.includes("--offline-mock");
  const quiet = args.includes("--quiet");
  try {
    const result = await runDemo({
      preset,
      offlineMock,
      quiet,
      ...(dtype ? { dtype } : {}),
    });
    if (!result.report.verdict.pass) process.exitCode = 1;
  } catch (error) {
    console.error("");
    console.error(`zero-key-onnx failed: ${error instanceof Error ? error.message : String(error)}`);
    console.error("");
    process.exitCode = 1;
  }
}
