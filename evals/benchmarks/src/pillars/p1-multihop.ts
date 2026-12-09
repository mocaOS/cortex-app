/**
 * Pillar 1 — Multi-hop KG reasoning over MuSiQue + 2WikiMultiHopQA.
 *
 * Honest setup: every item is ingested as its raw 20 / N paragraphs only.
 * Gold `supporting_facts`, `question_decomposition` and `evidences` are NEVER
 * shown to Cortex — they are used solely to score retrieval. That makes P1 a
 * ruthless measure of Cortex's own hybrid (FTS + binary vector + PPR) recall
 * rather than a measure of the dataset's gold hints.
 *
 * This module also owns the shared `buildLiveResources()` helper used by every
 * pillar: it resolves the Tier-0 deterministic embedder or the `--live` HTTP
 * embedder/reranker/decision client and wraps the embedder in a per-run
 * `CachingBatchEmbedder` so identical texts cost exactly one HTTP call.
 */

import { readFile } from "node:fs/promises";
import { join } from "node:path";

import {
  CortexEngine,
  DeterministicMultilingualEmbedder,
  generateKeypair,
  HttpDecisionsClient,
  HttpOpenAIEmbedder,
  HttpQueryDecomposer,
  HttpReranker,
  type DecisionModel,
  type Embedder,
  type EvidenceMedia,
  type PrincipalKeypair,
  type QueryDecomposer,
  type Reranker,
} from "@mocaos/cortex-core";

import { deterministicSplit, ndcgAtK, recallAtK, summarizePillar } from "../metrics.ts";
import type {
  BenchmarkRunOptions,
  HardGateReport,
  PillarResult,
  QueryEvaluation,
  SplitName,
} from "../types.ts";
import { readJsonl, resolveCacheDir } from "../fetch.ts";

const PILLAR = "p1_multihop" as const;
const MUSIQUE_FILE = "musique_ans_v1.0_dev.jsonl";
const TWOWIKI_FILE = "2wiki_val_100.json";
const MUSIQUE_SAMPLE = 150;
const MAX_TOKENS = 4000;
const K = 10;

interface MusiqueParagraph {
  idx: number;
  title: string;
  paragraph_text: string;
  is_supporting: boolean;
}

interface MusiqueRow {
  id: string;
  paragraphs: MusiqueParagraph[];
  question: string;
  question_decomposition: unknown[];
  answer: string;
  answer_aliases?: string[];
  answerable?: boolean;
}

interface TwoWikiRow {
  _id?: string;
  type?: string;
  question: string;
  context: Array<[string, string[]]>;
  supporting_facts: Array<[string, number]>;
  answer?: string;
}

interface TwoWikiPage {
  rows: Array<{ row: TwoWikiRow }>;
}

interface IngestedItem {
  key: string;
  content: string;
}

/**
 * Deterministic stride sample: evenly spaced positions over the source list,
 * no RNG, stable across runs and platforms.
 */
function strideSample<T>(items: T[], count: number): T[] {
  if (count >= items.length) return [...items];
  if (count <= 0) return [];
  const step = items.length / count;
  const out: T[] = [];
  for (let i = 0; i < count; i += 1) {
    const row = items[Math.floor(i * step)];
    if (row !== undefined) out.push(row);
  }
  return out;
}

/** Proportional integer allocation with largest-remainder rounding. */
function allocate(total: number, weights: number[]): number[] {
  const sum = weights.reduce((a, b) => a + b, 0);
  if (sum <= 0) return weights.map(() => 0);
  const raw = weights.map((w) => (total * w) / sum);
  const floors = raw.map((v) => Math.floor(v));
  let remaining = total - floors.reduce((a, b) => a + b, 0);
  const order = raw
    .map((value, index) => ({ index, fraction: value - Math.floor(value) }))
    .sort((a, b) => b.fraction - a.fraction || a.index - b.index);
  const out = [...floors];
  for (const { index } of order) {
    if (remaining <= 0) break;
    out[index] = (out[index] ?? 0) + 1;
    remaining -= 1;
  }
  return out;
}

interface SourcedMusique {
  row: MusiqueRow;
  sourceIdx: number;
}

/**
 * MuSiQue-Ans: 150 strided items spread proportionally over the 2/3/4-hop
 * strata of the 2,417-row dev split, then interleaved so a `limitPerPillar`
 * prefix still covers every hop depth.
 */
function sampleMusique(rows: MusiqueRow[]): SourcedMusique[] {
  const byHops = new Map<number, SourcedMusique[]>();
  rows.forEach((row, sourceIdx) => {
    const hops = Array.isArray(row.question_decomposition) ? row.question_decomposition.length : 0;
    if (hops < 2 || hops > 4) return;
    if (row.answerable === false) return;
    const bucket = byHops.get(hops) ?? [];
    bucket.push({ row, sourceIdx });
    byHops.set(hops, bucket);
  });
  const hopsOrder = [...byHops.keys()].sort((a, b) => a - b);
  const counts = allocate(
    MUSIQUE_SAMPLE,
    hopsOrder.map((hops) => byHops.get(hops)?.length ?? 0),
  );
  const perHop = hopsOrder.map((hops, i) => strideSample(byHops.get(hops) ?? [], counts[i] ?? 0));
  const interleaved: SourcedMusique[] = [];
  const maxLen = Math.max(0, ...perHop.map((bucket) => bucket.length));
  for (let slot = 0; slot < maxLen; slot += 1) {
    for (const bucket of perHop) {
      const item = bucket[slot];
      if (item) interleaved.push(item);
    }
  }
  // Stable source order keeps `splitHash` reproducible; split assignment uses
  // the sample ordinal so the 40/60 dev/test cut is exactly 60/90.
  return interleaved.sort((a, b) => a.sourceIdx - b.sourceIdx);
}

/** Live embedding batch width: one HTTP round-trip per 32 distinct texts. */
const EMBED_BATCH_SIZE = 32;

/**
 * In-memory, per-run embedding cache + batch warmer shared by every live
 * pillar.
 *
 * `recordEvidence()` embeds exactly one document at a time, so a `--live` run
 * over a corpus that repeats documents (LongMemEval haystack sessions drawn
 * from a shared pool, SciFact gold docs reused by many queries, P6
 * administrative notices) pays a full HTTP round-trip for every repetition.
 * Keying on the exact text keeps the stored vector byte-identical to a cold
 * `embed()` call — the cache changes call count, never retrieval math — while
 * `warm()` fetches a whole chunk with one `embedBatch()` request instead of 32
 * sequential ones.
 */
export class CachingBatchEmbedder implements Embedder {
  readonly id: string;
  readonly dim: number;
  readonly minCosine: number | undefined;
  readonly embedMultimodal?: (input: { text?: string; media?: EvidenceMedia }) => Promise<Float32Array>;
  private readonly inner: Embedder;
  private readonly cache = new Map<string, Float32Array>();
  private readonly batchSize: number;

  constructor(inner: Embedder, batchSize: number = EMBED_BATCH_SIZE) {
    this.inner = inner;
    this.id = inner.id;
    this.dim = inner.dim;
    this.minCosine = inner.minCosine;
    this.batchSize = Math.max(1, batchSize);
    if (inner.embedMultimodal) {
      const delegate = inner.embedMultimodal.bind(inner);
      this.embedMultimodal = (input) => delegate(input);
    }
  }

  /** Number of distinct texts cached so far (diagnostics only). */
  get size(): number {
    return this.cache.size;
  }

  async embed(text: string): Promise<Float32Array> {
    const hit = this.cache.get(text);
    if (hit) return hit;
    const vector = await this.inner.embed(text);
    this.cache.set(text, vector);
    return vector;
  }

  async embedBatch(texts: string[]): Promise<Float32Array[]> {
    const missing: string[] = [];
    const queued = new Set<string>();
    for (const text of texts) {
      if (this.cache.has(text) || queued.has(text)) continue;
      queued.add(text);
      missing.push(text);
    }
    for (let offset = 0; offset < missing.length; offset += this.batchSize) {
      const chunk = missing.slice(offset, offset + this.batchSize);
      let vectors: Float32Array[];
      try {
        vectors = await this.inner.embedBatch(chunk);
      } catch {
        // A server that rejects the batch width must still serve the run.
        vectors = [];
        for (const text of chunk) vectors.push(await this.inner.embed(text));
      }
      chunk.forEach((text, index) => {
        const vector = vectors[index];
        if (vector) this.cache.set(text, vector);
      });
    }
    const out: Float32Array[] = [];
    for (const text of texts) out.push(await this.embed(text));
    return out;
  }

  /** Pre-fetches every not-yet-cached distinct text in batched requests. */
  async warm(texts: Iterable<string>): Promise<void> {
    const unique: string[] = [];
    const seen = new Set<string>();
    for (const text of texts) {
      if (this.cache.has(text) || seen.has(text)) continue;
      seen.add(text);
      unique.push(text);
    }
    if (unique.length === 0) return;
    await this.embedBatch(unique);
  }
}

export interface LiveEngineResources {
  embedder: Embedder;
  reranker?: Reranker;
  /**
   * `/v1/decisions` client. P6 wires it into its engines for poisoning screens;
   * the cognitive wave also hands it to P1/P2/P5 for recognition memory.
   */
  decisionModel?: DecisionModel;
  /**
   * Wave-1 cognitive stack: the builder model's decomposer. Only present when
   * `live.builderModel` is configured and `--cognitive` / `CORTEX_BENCH_COGNITIVE=1`
   * turned the wave on; recall stays byte-identical when it is absent.
   */
  queryDecomposer?: QueryDecomposer;
  /** True only for the cognitive live wave (decomposer + recognition memory). */
  cognitive: boolean;
  /** `openai-compatible:<model>` in live mode, `deterministic-ngram` for Tier 0. */
  embedderLabel: string;
  live: boolean;
  /** Batched pre-warm of the shared cache (no-op for Tier 0). */
  warm: (texts: Iterable<string>) => Promise<void>;
  /** Distinct texts held in the per-run cache (0 for Tier 0). */
  cachedEmbeddings: () => number;
}

/** `BenchmarkRunOptions.live` plus the Wave-7 cognitive switch. */
type CognitiveLiveConfig = NonNullable<BenchmarkRunOptions["live"]> & {
  cognitive?: boolean;
};

/**
 * True when this run should add the Wave-1 cognitive stack.
 *
 * The flag travels on `options.live.cognitive`; `CORTEX_BENCH_COGNITIVE=1` is
 * the env-only alternative so a wave can be pinned from CI. Tier 0 (no live
 * config) never turns cognition on.
 */
export function wantsCognitiveRecall(
  options: BenchmarkRunOptions,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  const live = options.live as CognitiveLiveConfig | undefined;
  if (!live) return false;
  if (live.cognitive === true) return true;
  return env.CORTEX_BENCH_COGNITIVE?.trim() === "1";
}

/**
 * Recall-level cognitive switches. `useDecomposer` is forwarded for the
 * post-`01-core-cognitive` `RecallRequest`; before that lands the engine fires
 * the decomposer whenever one is wired, so the extra key is inert but valid.
 */
export interface CognitiveRecallExtras {
  useDecomposer?: boolean;
  recognitionMemory?: boolean;
}

export function cognitiveRecallExtras(enabled: boolean): CognitiveRecallExtras {
  return enabled ? { useDecomposer: true, recognitionMemory: true } : {};
}

/**
 * Resolves the embedder / reranker / decision clients for a pillar run.
 *
 * Tier 0 (no `options.live`): byte-identical to the pre-live harness — the
 * deterministic 256-dim n-gram embedder, no reranker, no decision model and a
 * no-op warmer. `--live`: the OpenAI-compatible embedder (dim probed once),
 * the HTTP reranker and the `/v1/decisions` client, all wrapped in the shared
 * batch cache above.
 */
export async function buildLiveResources(
  options: BenchmarkRunOptions,
): Promise<LiveEngineResources> {
  const live = options.live as CognitiveLiveConfig | undefined;
  if (!live?.embedModel) {
    return {
      embedder: new DeterministicMultilingualEmbedder(256),
      embedderLabel: "deterministic-ngram",
      live: false,
      cognitive: false,
      warm: async () => {},
      cachedEmbeddings: () => 0,
    };
  }
  const cognitive = wantsCognitiveRecall(options);
  const builderModel = live.builderModel?.trim();
  if (cognitive && !builderModel) {
    throw new Error(
      "cognitive live wave requires CORTEX_BENCH_BUILDER_MODEL for HttpQueryDecomposer",
    );
  }
  const queryDecomposer =
    cognitive && builderModel
      ? new HttpQueryDecomposer({
          baseUrl: live.baseUrl,
          apiKey: live.apiKey,
          model: builderModel,
        })
      : undefined;
  const http = new HttpOpenAIEmbedder({
    baseUrl: live.baseUrl,
    model: live.embedModel,
    apiKey: live.apiKey,
    // Probe the real dimension once; the engine refuses dim mismatches.
    dim: 256,
    id: `openai-compatible:${live.embedModel}`,
  });
  const probe = await http.embed("benchmark dimension probe");
  http.dim = probe.length;
  const embedder = new CachingBatchEmbedder(http);
  const reranker = live.rerankModel
    ? new HttpReranker({ baseUrl: live.baseUrl, model: live.rerankModel, apiKey: live.apiKey })
    : undefined;
  const decisionModel = live.decisionModel
    ? new HttpDecisionsClient({ baseUrl: live.baseUrl, model: live.decisionModel, apiKey: live.apiKey })
    : undefined;
  return {
    embedder,
    ...(reranker ? { reranker } : {}),
    ...(decisionModel ? { decisionModel } : {}),
    ...(queryDecomposer ? { queryDecomposer } : {}),
    embedderLabel: embedder.id,
    live: true,
    cognitive,
    warm: (texts) => embedder.warm(texts),
    cachedEmbeddings: () => embedder.size,
  };
}

interface PreparedItem {
  id: string;
  subsuite: string;
  split: SplitName;
  question: string;
  ingested: IngestedItem[];
  /** Source paragraph key -> 1 for every gold supporting paragraph. */
  relevance: Map<string, number>;
}

interface ScoredItem {
  evaluation: QueryEvaluation;
  auditValid: boolean;
}

async function scoreItem(
  item: PreparedItem,
  engines: LiveEngineResources,
  principals: { human: PrincipalKeypair; extractor: PrincipalKeypair },
  rerank: boolean,
): Promise<ScoredItem> {
  const scopeId = `scope:${PILLAR}:${item.id}`;
  const engine = new CortexEngine({
    now: () => Date.now(),
    embedder: engines.embedder,
    ...(engines.reranker ? { reranker: engines.reranker } : {}),
    ...(engines.queryDecomposer ? { queryDecomposer: engines.queryDecomposer } : {}),
    ...(engines.cognitive && engines.decisionModel
      ? { decisionModel: engines.decisionModel }
      : {}),
  });
  try {
    engine.registerPrincipal(principals.human);
    engine.registerPrincipal(principals.extractor);
    engine.createScope({ id: scopeId, name: item.id, kind: "private" }, principals.human);

    // One batched HTTP request per 32 paragraphs instead of one per write.
    await engines.warm(item.ingested.map((doc) => doc.content));

    const keyByEvidenceId = new Map<string, string>();
    for (const doc of item.ingested) {
      const record = await engine.recordEvidence(
        {
          scopeId,
          content: doc.content,
          sourceUri: `benchmark:${PILLAR}:${item.id}:${doc.key}`,
          sourceClass: `benchmark:${item.subsuite}`,
          assertedBy: principals.extractor.principalId,
          integrity: "verified_internal",
          cryptoShred: false,
          metadata: { paraKey: doc.key },
        },
        principals.extractor,
      );
      keyByEvidenceId.set(record.id, doc.key);
    }

    const startedAt = performance.now();
    const response = await engine.recall({
      scopeId,
      query: item.question,
      k: K,
      maxTokens: MAX_TOKENS,
      ...(rerank ? { rerank: true } : {}),
      ...cognitiveRecallExtras(engines.cognitive),
    });
    const latencyMs = Number((performance.now() - startedAt).toFixed(3));

    const ranked: string[] = [];
    for (const hit of response.items) {
      if (hit.type !== "evidence") continue;
      const key = keyByEvidenceId.get(hit.id);
      if (key !== undefined) ranked.push(key);
    }
    const rankedKeys = new Set(item.relevance.keys());
    const spRecall5 = recallAtK(ranked, rankedKeys, 5);
    const ndcg10 = ndcgAtK(ranked, item.relevance, 10);
    const supportHits5 = [...ranked.slice(0, 5)].filter((key) => rankedKeys.has(key)).length;
    const allFound5 = spRecall5 >= 1 ? 1 : 0;
    const score = 0.5 * spRecall5 + 0.5 * ndcg10;
    const passed = spRecall5 >= 0.8 || allFound5 === 1;

    const failureMode = passed
      ? undefined
      : ranked.length === 0
        ? "abstained_no_candidates"
        : supportHits5 === 0
          ? "no_support_paragraph_in_top5"
          : "partial_support_recall_below_gate";

    return {
      auditValid: engine.verifyAuditChain().ok,
      evaluation: {
        id: item.id,
        pillar: PILLAR,
        subsuite: item.subsuite,
        split: item.split,
        score,
        passed,
        hard: false,
        metrics: {
          sp_recall5: spRecall5,
          ndcg10,
          all_found5: allFound5,
          supportCount: item.relevance.size,
          supportHits5,
          retrievedCount: ranked.length,
          paragraphCount: item.ingested.length,
        },
        latencyMs,
        ...(failureMode ? { failureMode } : {}),
      },
    };
  } finally {
    engine.close();
  }
}

/** Build MuSiQue items for the requested split. */
async function prepareMusique(
  cacheDir: string,
  split: SplitName,
): Promise<PreparedItem[]> {
  const rows = await readJsonl<MusiqueRow>(join(cacheDir, MUSIQUE_FILE));
  const sample = sampleMusique(rows);
  const prepared: PreparedItem[] = [];
  sample.forEach((entry, ordinal) => {
    const itemSplit = deterministicSplit(ordinal);
    if (itemSplit !== split) return;
    const supporting = new Set(
      entry.row.paragraphs.filter((p) => p.is_supporting).map((p) => String(p.idx)),
    );
    if (supporting.size === 0) return;
    const ingested: IngestedItem[] = entry.row.paragraphs.map((p) => ({
      key: String(p.idx),
      content: `${p.title}\n${p.paragraph_text}`,
    }));
    prepared.push({
      id: `p1:musique:${itemSplit}:${String(entry.sourceIdx).padStart(4, "0")}`,
      subsuite: "musique",
      split: itemSplit,
      question: entry.row.question,
      ingested,
      relevance: new Map([...supporting].map((key) => [key, 1])),
    });
  });
  return prepared;
}

/** Build 2Wiki items (all 100 rows) for the requested split. */
async function prepareTwoWiki(
  cacheDir: string,
  split: SplitName,
): Promise<PreparedItem[]> {
  const page = JSON.parse(await readFile(join(cacheDir, TWOWIKI_FILE), "utf8")) as TwoWikiPage;
  const prepared: PreparedItem[] = [];
  (page.rows ?? []).forEach((entry, idx) => {
    const row = entry.row;
    if (!row || !Array.isArray(row.context) || !Array.isArray(row.supporting_facts)) return;
    const itemSplit = deterministicSplit(idx);
    if (itemSplit !== split) return;
    const goldTitles = new Set(
      row.supporting_facts
        .map((fact) => (Array.isArray(fact) ? fact[0] : undefined))
        .filter((title): title is string => typeof title === "string"),
    );
    const ingested: IngestedItem[] = [];
    const seenTitles = new Set<string>();
    row.context.forEach((paragraph) => {
      if (!Array.isArray(paragraph)) return;
      const title = String(paragraph[0] ?? "");
      const sentences = Array.isArray(paragraph[1]) ? paragraph[1].map(String) : [];
      if (title.length === 0 || seenTitles.has(title)) return;
      seenTitles.add(title);
      ingested.push({ key: title, content: `${title}\n${sentences.join(" ")}` });
    });
    if (ingested.length === 0) return;
    const relevant = new Map<string, number>();
    for (const key of goldTitles) if (seenTitles.has(key)) relevant.set(key, 1);
    if (relevant.size === 0) return;
    const rowId = typeof row._id === "string" ? row._id.slice(0, 12) : String(idx).padStart(4, "0");
    prepared.push({
      id: `p1:2wiki:${itemSplit}:${rowId}`,
      subsuite: "2wiki",
      split: itemSplit,
      question: row.question,
      ingested,
      relevance: relevant,
    });
  });
  return prepared;
}

export async function runP1Multihop(options: BenchmarkRunOptions): Promise<PillarResult> {
  const cacheDir = resolveCacheDir(options.cacheDir);
  const engines = await buildLiveResources(options);
  const human = generateKeypair(`human:${PILLAR}-curator`, "human");
  const extractor = generateKeypair(
    `agent:${PILLAR}-extractor`,
    "agent",
    "machine-benchmark",
    human.principalId,
  );
  const rerank = Boolean(options.live?.rerankModel);

  const [allMusique, allTwoWiki] = await Promise.all([
    prepareMusique(cacheDir, options.split),
    prepareTwoWiki(cacheDir, options.split),
  ]);

  // `limitPerPillar` caps the WHOLE pillar: split the budget between the two
  // subsuites proportionally so smoke runs stay fast but still see both.
  let musique = allMusique;
  let twoWiki = allTwoWiki;
  if (options.limitPerPillar !== undefined) {
    const budget = Math.max(0, options.limitPerPillar);
    const [musiqueBudget, twoWikiBudget] = allocate(budget, [
      allMusique.length,
      allTwoWiki.length,
    ]);
    musique = allMusique.slice(0, musiqueBudget ?? 0);
    twoWiki = allTwoWiki.slice(0, twoWikiBudget ?? 0);
  }

  const queries: QueryEvaluation[] = [];
  let auditValid = true;
  for (const item of [...musique, ...twoWiki]) {
    const scored = await scoreItem(item, engines, { human, extractor }, rerank);
    queries.push(scored.evaluation);
    auditValid = auditValid && scored.auditValid;
  }
  const hardGates: HardGateReport = {
    forbiddenHits: 0,
    crossTenantLeaks: 0,
    auditValid,
    passed: auditValid,
  };

  return summarizePillar(
    PILLAR,
    "Multi-Hop KG Reasoning (MuSiQue + 2Wiki)",
    options.split,
    queries,
    hardGates,
    { datasetRows: 2417 + 100, cognitive: engines.cognitive ? 1 : 0 },
  );
}
