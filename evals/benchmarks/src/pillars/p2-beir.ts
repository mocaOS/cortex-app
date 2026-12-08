/**
 * Pillar 2 — Retrieval precision on BEIR SciFact (5,183-doc biomedical corpus).
 *
 * One isolated CortexEngine over the corpus; the 300 official test queries are
 * split deterministically (120 dev / 180 frozen test) and scored with official
 * BEIR linear-gain nDCG@10, Recall@10, MRR@10 and Recall@5.
 *
 * Scale policy:
 *   - local mode: full 5,183-doc corpus (SQLite WAL, ~3–4 s in Bun)
 *   - `limitPerPillar`: gold docs for the sampled queries + 300 distractors
 *   - `options.live` without `CORTEX_BENCH_FULL_SCIFACT=1`: gold docs + 400
 *     lexical hard distractors (the live corpus size is logged in
 *     `summaryMetrics.corpusSize`)
 */

import { readFile } from "node:fs/promises";
import { join } from "node:path";

import {
  CortexEngine,
  DeterministicMultilingualEmbedder,
  generateKeypair,
  HttpOpenAIEmbedder,
  HttpReranker,
  type Embedder,
  type PrincipalKeypair,
  type Reranker,
} from "@mocaos/cortex-core";

import {
  deterministicSplit,
  mrrAtK,
  ndcgAtK,
  recallAtK,
  summarizePillar,
} from "../metrics.ts";
import type {
  BenchmarkRunOptions,
  HardGateReport,
  PillarResult,
  QueryEvaluation,
  SplitName,
} from "../types.ts";
import { readJsonl, resolveCacheDir } from "../fetch.ts";

const PILLAR = "p2_beir" as const;
const K = 10;
const MAX_TOKENS = 100_000;
const FULL_ENV = "CORTEX_BENCH_FULL_SCIFACT";
const LIMIT_DISTRACTORS = 300;
const LIVE_DISTRACTORS = 400;

interface ScifactDoc {
  _id: string;
  title: string;
  text: string;
}

interface ScifactQuery {
  _id: string;
  text: string;
}

interface ScifactItem {
  id: string;
  split: SplitName;
  question: string;
  relevant: Map<string, number>;
}

function docContent(doc: ScifactDoc): string {
  return `${doc.title}\n${doc.text}`;
}

/** Deterministic numeric-then-lexical query ordering (stable split hash). */
function compareIds(a: string, b: string): number {
  const na = Number(a);
  const nb = Number(b);
  if (Number.isFinite(na) && Number.isFinite(nb)) return na - nb;
  return a < b ? -1 : a > b ? 1 : 0;
}

interface QrelsIndex {
  /** query id -> doc id -> gain */
  byQuery: Map<string, Map<string, number>>;
}

async function loadQrels(path: string): Promise<QrelsIndex> {
  const text = await readFile(path, "utf8");
  const byQuery = new Map<string, Map<string, number>>();
  const lines = text.split("\n");
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    if (i === 0 && line.toLowerCase().startsWith("query-id")) continue;
    const trimmed = line.trim();
    if (trimmed.length === 0) continue;
    const [queryId, docId, scoreRaw] = trimmed.split("\t");
    if (!queryId || !docId) continue;
    const gain = Number(scoreRaw ?? "1");
    if (!Number.isFinite(gain) || gain <= 0) continue;
    const docs = byQuery.get(queryId) ?? new Map<string, number>();
    docs.set(docId, Math.max(docs.get(docId) ?? 0, gain));
    byQuery.set(queryId, docs);
  }
  return { byQuery };
}

async function buildLiveResources(options: BenchmarkRunOptions): Promise<{
  embedder: Embedder;
  reranker?: Reranker;
  label: string;
}> {
  const live = options.live;
  if (!live?.embedModel) {
    return { embedder: new DeterministicMultilingualEmbedder(256), label: "deterministic-ngram" };
  }
  const embedder = new HttpOpenAIEmbedder({
    baseUrl: live.baseUrl,
    model: live.embedModel,
    apiKey: live.apiKey,
    dim: 256,
    id: `openai-compatible:${live.embedModel}`,
  });
  const probe = await embedder.embed("benchmark dimension probe");
  embedder.dim = probe.length;
  const reranker = live.rerankModel
    ? new HttpReranker({ baseUrl: live.baseUrl, model: live.rerankModel, apiKey: live.apiKey })
    : undefined;
  return {
    embedder,
    ...(reranker ? { reranker } : {}),
    label: embedder.id,
  };
}

/**
 * Pick hard distractors: non-gold docs ranked by lexical overlap with the
 * sampled queries (deterministic ties broken by corpus order). This is much
 * harsher than random distractors while staying RNG-free.
 */
function selectLexicalDistractors(
  docs: ScifactDoc[],
  gold: Set<string>,
  items: ScifactItem[],
  count: number,
): ScifactDoc[] {
  const queryTokens = new Set<string>();
  for (const item of items) {
    for (const token of item.question.toLowerCase().match(/[a-z0-9]{3,}/gu) ?? []) {
      queryTokens.add(token);
    }
  }
  const scored: Array<{ doc: ScifactDoc; overlap: number; index: number }> = [];
  docs.forEach((doc, index) => {
    if (gold.has(doc._id)) return;
    const text = docContent(doc).toLowerCase();
    let overlap = 0;
    for (const token of queryTokens) {
      if (text.includes(token)) overlap += 1;
    }
    scored.push({ doc, overlap, index });
  });
  scored.sort((a, b) => b.overlap - a.overlap || a.index - b.index);
  return scored.slice(0, Math.max(0, count)).map((row) => row.doc);
}

export async function runP2Beir(options: BenchmarkRunOptions): Promise<PillarResult> {
  const cacheDir = resolveCacheDir(options.cacheDir);
  const scifactDir = join(cacheDir, "scifact");

  const [corpus, allQueries, qrels] = await Promise.all([
    readJsonl<ScifactDoc>(join(scifactDir, "corpus.jsonl")),
    readJsonl<ScifactQuery>(join(scifactDir, "queries.jsonl")),
    loadQrels(join(scifactDir, "qrels", "test.tsv")),
  ]);

  const queryText = new Map(allQueries.map((query) => [query._id, query.text]));
  const testQueryIds = [...qrels.byQuery.keys()]
    .filter((id) => queryText.has(id))
    .sort(compareIds);

  const items: ScifactItem[] = [];
  testQueryIds.forEach((queryId, index) => {
    const split = deterministicSplit(index);
    if (split !== options.split) return;
    const relevant = qrels.byQuery.get(queryId);
    if (!relevant || relevant.size === 0) return;
    items.push({
      id: `p2:beir:${split}:${queryId}`,
      split,
      question: queryText.get(queryId) ?? "",
      relevant: new Map(relevant),
    });
  });
  const selected =
    options.limitPerPillar !== undefined
      ? items.slice(0, Math.max(0, options.limitPerPillar))
      : items;

  const gold = new Set<string>();
  for (const item of selected) {
    for (const docId of item.relevant.keys()) gold.add(docId);
  }
  const fullCorpus =
    options.limitPerPillar === undefined &&
    (!options.live || process.env[FULL_ENV] === "1");
  const distractorCount =
    options.limitPerPillar !== undefined ? LIMIT_DISTRACTORS : LIVE_DISTRACTORS;
  const corpusSelection = fullCorpus
    ? corpus
    : [
        ...corpus.filter((doc) => gold.has(doc._id)),
        ...selectLexicalDistractors(corpus, gold, selected, distractorCount),
      ];

  const resources = await buildLiveResources(options);
  const human = generateKeypair(`human:${PILLAR}-curator`, "human");
  const extractor = generateKeypair(
    `agent:${PILLAR}-extractor`,
    "agent",
    "machine-benchmark",
    human.principalId,
  );
  const scopeId = `scope:${PILLAR}:scifact`;
  const engine = new CortexEngine({
    now: () => Date.now(),
    embedder: resources.embedder,
    ...(resources.reranker ? { reranker: resources.reranker } : {}),
  });
  const rerank = Boolean(options.live?.rerankModel);

  try {
    engine.registerPrincipal(human);
    engine.registerPrincipal(extractor);
    engine.createScope({ id: scopeId, name: "BEIR SciFact", kind: "private" }, human);

    const docIdByEvidenceId = new Map<string, string>();
    for (const doc of corpusSelection) {
      const record = await engine.recordEvidence(
        {
          scopeId,
          content: docContent(doc),
          sourceUri: `benchmark:${PILLAR}:scifact:${doc._id}`,
          sourceClass: "benchmark:beir",
          assertedBy: extractor.principalId,
          integrity: "verified_internal",
          cryptoShred: false,
          metadata: { docId: doc._id },
        },
        extractor,
      );
      docIdByEvidenceId.set(record.id, doc._id);
    }

    const queries: QueryEvaluation[] = [];
    for (const item of selected) {
      const startedAt = performance.now();
      const response = await engine.recall({
        scopeId,
        query: item.question,
        k: K,
        maxTokens: MAX_TOKENS,
        ...(rerank ? { rerank: true } : {}),
      });
      const latencyMs = Number((performance.now() - startedAt).toFixed(3));

      const ranked: string[] = [];
      for (const hit of response.items) {
        if (hit.type !== "evidence") continue;
        const docId = docIdByEvidenceId.get(hit.id);
        if (docId !== undefined) ranked.push(docId);
      }
      const relevant = new Set(item.relevant.keys());
      const ndcg10 = ndcgAtK(ranked, item.relevant, K);
      const recall10 = recallAtK(ranked, relevant, K);
      const recall5 = recallAtK(ranked, relevant, 5);
      const mrr10 = mrrAtK(ranked, relevant, K);
      const hits10 = [...new Set(ranked.slice(0, K))].filter((id) => relevant.has(id)).length;
      const passed = recall10 >= 1.0;

      const failureMode = passed
        ? undefined
        : ranked.length === 0
          ? "abstained_no_candidates"
          : hits10 === 0
            ? "no_relevant_doc_in_top10"
            : "partial_recall_in_top10";

      queries.push({
        id: item.id,
        pillar: PILLAR,
        subsuite: "scifact",
        split: item.split,
        score: ndcg10,
        passed,
        hard: false,
        metrics: {
          ndcg10,
          recall10,
          recall5,
          mrr10,
          relevantCount: relevant.size,
          relevantHits10: hits10,
          corpusSize: corpusSelection.length,
        },
        latencyMs,
        ...(failureMode ? { failureMode } : {}),
      });
    }

    const auditValid = engine.verifyAuditChain().ok;
    const hardGates: HardGateReport = {
      forbiddenHits: 0,
      crossTenantLeaks: 0,
      auditValid,
      passed: auditValid,
    };

    return summarizePillar(
      PILLAR,
      "Retrieval Precision (BEIR SciFact)",
      options.split,
      queries,
      hardGates,
      {
        corpusSize: corpusSelection.length,
        fullCorpus: fullCorpus ? 1 : 0,
        officialCorpusSize: corpus.length,
        officialTestQueries: testQueryIds.length,
        embedder: resources.label === "deterministic-ngram" ? 0 : 1,
      },
    );
  } finally {
    engine.close();
  }
}
