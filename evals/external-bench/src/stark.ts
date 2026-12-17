#!/usr/bin/env bun
/**
 * STaRK (Semi-Structured KB Retrieval) adapter for Cortex's Wave 48 external
 * benchmark campaign.
 *
 * Reference: docs/v2/22-REPRODUCIBLE-BENCHMARKS-AND-ACCOUNTABILITY.md §4.
 *
 * Official protocol pins (`snap-stanford/stark`, NeurIPS 2024 D&B):
 *   - Three semi-structured knowledge-base domains: `amazon`, `mag`, `prime`.
 *   - Official retrieval metrics are **Hit@1, Hit@5, Recall@20 and MRR** — the
 *     adapter never reports nDCG@10 for STaRK and exposes `STARK_USES_NDCG_AT_10
 *     = false`.
 *   - Human-verified queries (263 in the official release) are strictly
 *     separated from synthesized queries. Every evaluation reports the two
 *     provenance splits separately (separate suites, separate CIs) and never
 *     blends them into one headline.
 *   - The upstream reported LLM-extraction verification rates for synthesized
 *     query extraction are recorded verbatim (`86.6%` Amazon, `98.9%` MAG,
 *     `92.3%` PrimeKG).
 *   - A 10% test-query subsample mode is supported explicitly and flagged as
 *     `test_subsample_10pct`; a sub-sampled KB is flagged as `subsampled`.
 *     Subsampling is never represented as a full-KB, full-test run.
 *   - Semi-structured KB nodes (text attributes + typed relational edges) map
 *     cleanly to Cortex `EvidenceInput` records plus graph `EntityInput` /
 *     `RelationInput` rows via `mapStarkKbToCortex`.
 *   - Fair baseline arms: deterministic BM25, built-in Cortex Tier A offline
 *     stack, and injectable Cortex Tier C / Tier D arms. Seeded bootstrap 95%
 *     CIs (`seed = 42`, `resamples = 2000`) use `evals/credibility/src/stats.ts`.
 *   - Emits a verified `cortex/benchmark-manifest@1`.
 *
 * Zero new CORTEX_* environment variables are read or written. The module is
 * side-effect free at import time and never downloads datasets.
 */

import { arch as osArch, cpus, platform, totalmem } from "node:os";

import type {
  EntityInput,
  EvidenceInput,
  RelationInput,
} from "@mocaos/cortex-core";
import {
  CpuCrossFeatureReranker,
  DeterministicMultilingualEmbedder,
  type Embedder,
  type Reranker,
} from "@mocaos/cortex-core";

import {
  buildBenchmarkManifest,
  computeContentDigest,
  verifyBenchmarkManifest,
  type BenchmarkFlagValue,
  type BenchmarkManifest,
  type BenchmarkModelsInput,
  type BenchmarkProfile,
  type BenchmarkRunStatus,
  type DatasetReceipt,
  type ModelRoleReceipt,
  type RunAccountingReceipt,
  type RunEnvironmentReceipt,
  type SuiteResultReceipt,
} from "../../credibility/src/manifest.ts";
import {
  DEFAULT_RESAMPLES,
  DEFAULT_SEED,
  meanBootstrapCi95,
  mulberry32,
  pairedContinuousCompare,
  type PairedContinuousResult,
} from "../../credibility/src/stats.ts";

/* --------------------------------------------------------------- constants */

export const STARK_DOMAINS = ["amazon", "mag", "prime"] as const;
export type StarkDomain = (typeof STARK_DOMAINS)[number];

export const STARK_DATASET_REPO = "snap-stanford/stark";
export const STARK_UPSTREAM_URL = "https://github.com/snap-stanford/stark";
export const STARK_DEFAULT_DATASET_REVISION =
  "snap-stanford/stark@neurips-2024-db-release";
export const STARK_LICENSE =
  "MIT (STaRK code and benchmark release; underlying Amazon/MAG/PrimeKG source terms apply)";

export const STARK_HUMAN_VERIFIED_QUERY_COUNT = 263;

/** Official STaRK metrics. Explicitly NOT nDCG@10. */
export const STARK_METRIC_NAMES = ["Hit@1", "Hit@5", "Recall@20", "MRR"] as const;
export type StarkMetricName = (typeof STARK_METRIC_NAMES)[number];
export const STARK_PRIMARY_METRIC: StarkMetricName = "Hit@1";
export const STARK_USES_NDCG_AT_10 = false;

export const STARK_TEST_SUBSAMPLE_FRACTION = 0.1;

export type StarkQueryProvenance = "human_verified" | "synthesized";
export const STARK_QUERY_PROVENANCES: readonly StarkQueryProvenance[] = [
  "human_verified",
  "synthesized",
];

export type StarkKbMode = "full_kb" | "subsampled";
export type StarkTestMode = "full_test" | "test_subsample_10pct";

export const STARK_DEFAULT_BOOTSTRAP_SEED = DEFAULT_SEED;
export const STARK_DEFAULT_BOOTSTRAP_RESAMPLES = DEFAULT_RESAMPLES;

export interface StarkDomainMetadata {
  id: StarkDomain;
  name: string;
  description: string;
  /** Upstream reported LLM-extraction verification rate for synthesized queries. */
  llmExtractionVerificationRate: number;
  llmExtractionVerificationPercent: string;
  license: string;
}

/**
 * Upstream reported LLM-extraction verification rates for synthesized queries:
 * 86.6% (Amazon), 98.9% (MAG), 92.3% (PrimeKG). Human-verified queries do not
 * depend on these extraction rates and are reported separately.
 */
export const STARK_UPSTREAM_LLM_EXTRACTION_VERIFICATION_RATES = {
  amazon: 0.866,
  mag: 0.989,
  prime: 0.923,
} as const;

export const STARK_DOMAIN_METADATA: Readonly<Record<StarkDomain, StarkDomainMetadata>> = {
  amazon: {
    id: "amazon",
    name: "STaRK Amazon",
    description: "Amazon product semi-structured knowledge base (text attributes + product relations).",
    llmExtractionVerificationRate:
      STARK_UPSTREAM_LLM_EXTRACTION_VERIFICATION_RATES.amazon,
    llmExtractionVerificationPercent: "86.6%",
    license: STARK_LICENSE,
  },
  mag: {
    id: "mag",
    name: "STaRK MAG",
    description: "Microsoft Academic Graph semi-structured paper/author/venue knowledge base.",
    llmExtractionVerificationRate:
      STARK_UPSTREAM_LLM_EXTRACTION_VERIFICATION_RATES.mag,
    llmExtractionVerificationPercent: "98.9%",
    license: STARK_LICENSE,
  },
  prime: {
    id: "prime",
    name: "STaRK PrimeKG",
    description: "PrimeKG precision-medicine semi-structured biomedical knowledge base.",
    llmExtractionVerificationRate:
      STARK_UPSTREAM_LLM_EXTRACTION_VERIFICATION_RATES.prime,
    llmExtractionVerificationPercent: "92.3%",
    license: STARK_LICENSE,
  },
};

export function isStarkDomain(value: string): value is StarkDomain {
  return (STARK_DOMAINS as readonly string[]).includes(value);
}

/* ------------------------------------------------------------------ types */

export type StarkAttributeValue = string | number | boolean | readonly string[];

export interface StarkKbNode {
  id: string;
  /** Node/entity type (e.g. product, paper, drug, disease). */
  type?: string;
  /** Human-readable text attributes shown verbatim in the KB node. */
  attributes: Readonly<Record<string, StarkAttributeValue>>;
}

export interface StarkKbEdge {
  from: string;
  predicate: string;
  to: string;
  weight?: number;
}

export interface StarkKnowledgeBase {
  domain: StarkDomain;
  nodes: readonly StarkKbNode[];
  edges: readonly StarkKbEdge[];
  /**
   * Whether this KB is the full official KB or an explicitly labelled
   * subsample. Defaults to `full_kb`; a subsampled KB must never be reported
   * as full KB.
   */
  kbMode?: StarkKbMode;
}

export interface StarkQuery {
  id: string;
  query: string;
  provenance: StarkQueryProvenance;
  answerNodeIds: readonly string[];
}

export interface StarkDatasetSlice {
  domain: StarkDomain;
  kb: StarkKnowledgeBase;
  queries: readonly StarkQuery[];
  /** Defaults to `full_test`; `test_subsample_10pct` is explicitly flagged. */
  testMode?: StarkTestMode;
}

/* --------------------------------------------------- semi-structured KB map */

function compareStrings(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function formatAttributeValue(value: StarkAttributeValue): string {
  if (Array.isArray(value)) return value.join(", ");
  return String(value);
}

/**
 * Flatten a STaRK KB node's text attributes into deterministic retrieval text
 * (sorted attribute keys, one `key: value` line each).
 */
export function flattenStarkNodeText(node: StarkKbNode): string {
  const entries = Object.entries(node.attributes).sort(([left], [right]) =>
    compareStrings(left, right),
  );
  return entries
    .map(([key, value]) => `${key}: ${formatAttributeValue(value)}`)
    .join("\n");
}

/** Stable Cortex entity name for a STaRK KB node. */
export function starkEntityName(domain: StarkDomain, nodeId: string): string {
  return `stark:${domain}:${nodeId}`;
}

function cloneAttributes(
  attributes: Readonly<Record<string, StarkAttributeValue>>,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(attributes).sort(compareStrings)) {
    const value = attributes[key];
    if (value === undefined) continue;
    out[key] = Array.isArray(value) ? [...value] : value;
  }
  return out;
}

export interface StarkCortexMap {
  evidence: EvidenceInput[];
  entities: EntityInput[];
  relations: RelationInput[];
}

/**
 * Map a semi-structured STaRK KB (text attributes + typed relational edges)
 * into Cortex `EvidenceInput` records, graph entities and typed relations.
 *
 * Every node becomes one evidence record carrying its flattened text
 * attributes (with STaRK provenance metadata) and one entity named
 * `stark:<domain>:<nodeId>`; every typed edge becomes a relation between the
 * two node entities, preserving the edge predicate and weight.
 */
export function mapStarkKbToCortex(
  kb: StarkKnowledgeBase,
  options: { scopeId?: string } = {},
): StarkCortexMap {
  const scopeId = options.scopeId ?? "stark-kb";
  const domain = kb.domain;
  if (!isStarkDomain(domain)) {
    throw new Error(`mapStarkKbToCortex: unknown STaRK domain ${JSON.stringify(domain)}`);
  }
  const nodeIds = new Set<string>();
  const evidence: EvidenceInput[] = [];
  const entities: EntityInput[] = [];
  for (const node of kb.nodes) {
    if (nodeIds.has(node.id)) {
      throw new Error(`mapStarkKbToCortex: duplicate STaRK node id ${JSON.stringify(node.id)}`);
    }
    nodeIds.add(node.id);
    entities.push({
      name: starkEntityName(domain, node.id),
      kind: node.type ?? `${domain}:node`,
    });
    evidence.push({
      scopeId,
      content: flattenStarkNodeText(node),
      sourceUri: `stark://${domain}/${node.id}`,
      sourceClass: "stark_kb_node",
      assertedBy: "stark:kb",
      metadata: {
        starkDomain: domain,
        starkNodeId: node.id,
        starkNodeType: node.type ?? "unknown",
        starkKbMode: kb.kbMode ?? "full_kb",
        starkAttributes: cloneAttributes(node.attributes),
      },
    });
  }
  const relations: RelationInput[] = [];
  for (const edge of kb.edges) {
    if (!nodeIds.has(edge.from)) {
      throw new Error(
        `mapStarkKbToCortex: STaRK ${domain} edge references unknown source node ${JSON.stringify(edge.from)}`,
      );
    }
    if (!nodeIds.has(edge.to)) {
      throw new Error(
        `mapStarkKbToCortex: STaRK ${domain} edge references unknown target node ${JSON.stringify(edge.to)}`,
      );
    }
    relations.push({
      from: starkEntityName(domain, edge.from),
      predicate: edge.predicate,
      to: starkEntityName(domain, edge.to),
      weight: edge.weight ?? 1,
    });
  }
  return { evidence, entities, relations };
}

/* ------------------------------------------------------------- validation */

export interface StarkSliceStats {
  nDocuments: number;
  nEdges: number;
  nQueries: number;
  humanVerifiedAvailable: number;
  synthesizedAvailable: number;
}

export function validateStarkSlice(slice: StarkDatasetSlice): void {
  if (!isStarkDomain(slice.domain)) {
    throw new Error(`STaRK slice has unknown domain ${JSON.stringify(slice.domain)}`);
  }
  const kb = slice.kb;
  if (kb.domain !== slice.domain) {
    throw new Error(
      `STaRK slice domain ${slice.domain} does not match KB domain ${JSON.stringify(kb.domain)}`,
    );
  }
  if (kb.kbMode !== undefined && kb.kbMode !== "full_kb" && kb.kbMode !== "subsampled") {
    throw new Error(`STaRK KB has unknown kbMode ${JSON.stringify(kb.kbMode)}`);
  }
  if (
    slice.testMode !== undefined &&
    slice.testMode !== "full_test" &&
    slice.testMode !== "test_subsample_10pct"
  ) {
    throw new Error(`STaRK slice has unknown testMode ${JSON.stringify(slice.testMode)}`);
  }
  const nodeIds = new Set<string>();
  for (const node of kb.nodes) {
    if (typeof node.id !== "string" || node.id.trim().length === 0) {
      throw new Error(`STaRK ${slice.domain}: KB node has empty id`);
    }
    if (nodeIds.has(node.id)) {
      throw new Error(`STaRK ${slice.domain}: duplicate KB node id ${JSON.stringify(node.id)}`);
    }
    nodeIds.add(node.id);
  }
  if (nodeIds.size === 0) {
    throw new Error(`STaRK ${slice.domain}: KB has no nodes`);
  }
  for (const edge of kb.edges) {
    if (typeof edge.predicate !== "string" || edge.predicate.trim().length === 0) {
      throw new Error(`STaRK ${slice.domain}: KB edge has empty predicate`);
    }
    if (!nodeIds.has(edge.from) || !nodeIds.has(edge.to)) {
      throw new Error(
        `STaRK ${slice.domain}: KB edge ${JSON.stringify(edge.from)} -> ${JSON.stringify(edge.to)} references an unknown node`,
      );
    }
  }
  const queryIds = new Set<string>();
  for (const query of slice.queries) {
    if (typeof query.id !== "string" || query.id.trim().length === 0) {
      throw new Error(`STaRK ${slice.domain}: query has empty id`);
    }
    if (queryIds.has(query.id)) {
      throw new Error(`STaRK ${slice.domain}: duplicate query id ${JSON.stringify(query.id)}`);
    }
    queryIds.add(query.id);
    if (typeof query.query !== "string" || query.query.trim().length === 0) {
      throw new Error(`STaRK ${slice.domain}: query ${JSON.stringify(query.id)} has empty text`);
    }
    if (query.provenance !== "human_verified" && query.provenance !== "synthesized") {
      throw new Error(
        `STaRK ${slice.domain}: query ${JSON.stringify(query.id)} has unknown provenance ${JSON.stringify(query.provenance)}`,
      );
    }
    if (!Array.isArray(query.answerNodeIds) || query.answerNodeIds.length === 0) {
      throw new Error(
        `STaRK ${slice.domain}: query ${JSON.stringify(query.id)} needs at least one answer node id`,
      );
    }
    for (const answerId of query.answerNodeIds) {
      if (!nodeIds.has(answerId)) {
        throw new Error(
          `STaRK ${slice.domain}: query ${JSON.stringify(query.id)} answer node ${JSON.stringify(answerId)} is not in the KB`,
        );
      }
    }
  }
}

export function summarizeStarkSlice(slice: StarkDatasetSlice): StarkSliceStats {
  validateStarkSlice(slice);
  let humanVerifiedAvailable = 0;
  let synthesizedAvailable = 0;
  for (const query of slice.queries) {
    if (query.provenance === "human_verified") humanVerifiedAvailable += 1;
    else synthesizedAvailable += 1;
  }
  return {
    nDocuments: slice.kb.nodes.length,
    nEdges: slice.kb.edges.length,
    nQueries: slice.queries.length,
    humanVerifiedAvailable,
    synthesizedAvailable,
  };
}

/** Split queries strictly by provenance; never blends human and synthetic. */
export function splitStarkQueriesByProvenance(
  queries: readonly StarkQuery[],
): Record<StarkQueryProvenance, StarkQuery[]> {
  const humanVerified: StarkQuery[] = [];
  const synthesized: StarkQuery[] = [];
  for (const query of queries) {
    if (query.provenance === "human_verified") humanVerified.push(query);
    else if (query.provenance === "synthesized") synthesized.push(query);
    else {
      throw new Error(
        `STaRK query ${JSON.stringify(query.id)} has unknown provenance ${JSON.stringify(query.provenance)}`,
      );
    }
  }
  return { human_verified: humanVerified, synthesized };
}

/**
 * Deterministically select the evaluated query set for a test mode.
 *
 * `full_test` evaluates every query. `test_subsample_10pct` evaluates a
 * deterministic 10% subsample (`max(1, floor(n * 0.1))` for a non-empty query
 * set) chosen by seeded Fisher-Yates sampling over sorted query ids.
 */
export function selectStarkQueries(
  queries: readonly StarkQuery[],
  testMode: StarkTestMode,
  samplingSeed: number,
): StarkQuery[] {
  if (testMode !== "full_test" && testMode !== "test_subsample_10pct") {
    throw new Error(`unknown STaRK testMode ${JSON.stringify(testMode)}`);
  }
  if (testMode === "full_test" || queries.length === 0) return [...queries];
  const sorted = [...queries].sort((left, right) => compareStrings(left.id, right.id));
  const target = Math.max(
    1,
    Math.floor(sorted.length * STARK_TEST_SUBSAMPLE_FRACTION),
  );
  const indices = sorted.map((_, index) => index);
  const rng = mulberry32(samplingSeed);
  for (let i = indices.length - 1; i > 0; i -= 1) {
    const j = Math.min(i, Math.floor(rng() * (i + 1)));
    const a = indices[i];
    const b = indices[j];
    if (a === undefined || b === undefined) continue;
    indices[i] = b;
    indices[j] = a;
  }
  const chosen = indices
    .slice(0, Math.min(target, indices.length))
    .map((index) => sorted[index])
    .filter((query): query is StarkQuery => query !== undefined);
  return chosen.sort((left, right) => compareStrings(left.id, right.id));
}

/* ---------------------------------------------------------------- scoring */

export interface StarkQueryScore {
  domain: StarkDomain;
  queryId: string;
  provenance: StarkQueryProvenance;
  /** Official metrics: Hit@1, Hit@5, Recall@20, MRR (NOT nDCG@10). */
  hitAt1: number;
  hitAt5: number;
  recallAt20: number;
  mrr: number;
  answerCount: number;
  answerNodeIds: string[];
  rankedTop20: string[];
  rankedTop1: string | null;
}

function dedupeIds(ids: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const id of ids) {
    if (typeof id !== "string" || id.length === 0) continue;
    if (seen.has(id)) continue;
    seen.add(id);
    out.push(id);
  }
  return out;
}

/**
 * Score one STaRK query with the official metric set: Hit@1, Hit@5, Recall@20
 * and MRR. nDCG@10 is deliberately absent.
 */
export function scoreStarkQuery(
  domain: StarkDomain,
  query: StarkQuery,
  rankedNodeIds: readonly string[],
): StarkQueryScore {
  const ranking = dedupeIds(rankedNodeIds);
  const answers = new Set(query.answerNodeIds);
  const top1 = ranking[0];
  const top5 = ranking.slice(0, 5);
  const top20 = ranking.slice(0, 20);
  const hitAt1 = top1 !== undefined && answers.has(top1) ? 1 : 0;
  const hitAt5 = top5.some((id) => answers.has(id)) ? 1 : 0;
  let hits20 = 0;
  for (const id of top20) {
    if (answers.has(id)) hits20 += 1;
  }
  const recallAt20 = answers.size === 0 ? 0 : hits20 / answers.size;
  let mrr = 0;
  for (let index = 0; index < ranking.length; index += 1) {
    const id = ranking[index];
    if (id !== undefined && answers.has(id)) {
      mrr = 1 / (index + 1);
      break;
    }
  }
  return {
    domain,
    queryId: query.id,
    provenance: query.provenance,
    hitAt1,
    hitAt5,
    recallAt20,
    mrr,
    answerCount: answers.size,
    answerNodeIds: [...answers].sort(compareStrings),
    rankedTop20: top20,
    rankedTop1: top1 ?? null,
  };
}

export interface StarkBootstrapSummary {
  n: number;
  mean: number;
  ci95: [number, number];
  lowSampleWarning: boolean;
}

export interface StarkMetricsSummary {
  n: number;
  hitAt1: StarkBootstrapSummary;
  hitAt5: StarkBootstrapSummary;
  recallAt20: StarkBootstrapSummary;
  mrr: StarkBootstrapSummary;
}

function summarizeValues(
  values: readonly number[],
  seed: number,
  resamples: number,
): StarkBootstrapSummary {
  if (values.length === 0) {
    return { n: 0, mean: 0, ci95: [0, 0], lowSampleWarning: true };
  }
  const result = meanBootstrapCi95(values, { seed, resamples });
  return {
    n: result.n,
    mean: result.mean,
    ci95: result.ci95,
    lowSampleWarning: result.lowSampleWarning,
  };
}

export function summarizeStarkScores(
  scores: readonly StarkQueryScore[],
  options: { seed?: number; resamples?: number } = {},
): StarkMetricsSummary {
  const seed = options.seed ?? STARK_DEFAULT_BOOTSTRAP_SEED;
  const resamples = options.resamples ?? STARK_DEFAULT_BOOTSTRAP_RESAMPLES;
  return {
    n: scores.length,
    hitAt1: summarizeValues(scores.map((score) => score.hitAt1), seed, resamples),
    hitAt5: summarizeValues(scores.map((score) => score.hitAt5), seed, resamples),
    recallAt20: summarizeValues(scores.map((score) => score.recallAt20), seed, resamples),
    mrr: summarizeValues(scores.map((score) => score.mrr), seed, resamples),
  };
}

/* ------------------------------------------------------------------- BM25 */

export const STARK_BM25_DEFAULT_K1 = 1.5;
export const STARK_BM25_DEFAULT_B = 0.75;

const STARK_TOKEN_PATTERN = /[\p{L}\p{N}]+/gu;

export function tokenizeStarkText(text: string): string[] {
  const source = String(text ?? "").normalize("NFKC").toLowerCase();
  return source.match(STARK_TOKEN_PATTERN) ?? [];
}

export interface StarkBm25Options {
  k1?: number;
  b?: number;
  tokenizer?: (text: string) => string[];
}

export interface StarkScoredNode {
  id: string;
  score: number;
}

interface StarkIndexedDocument {
  id: string;
  text: string;
}

function indexKbDocuments(kb: StarkKnowledgeBase): StarkIndexedDocument[] {
  return [...kb.nodes]
    .sort((left, right) => compareStrings(left.id, right.id))
    .map((node) => ({ id: node.id, text: flattenStarkNodeText(node) }));
}

/** Deterministic Okapi BM25 index over flattened STaRK KB node text. */
export class StarkBm25Index {
  private readonly k1: number;
  private readonly b: number;
  private readonly documents: readonly StarkIndexedDocument[];
  private readonly termFrequencies: Array<Map<string, number>>;
  private readonly documentLengths: number[];
  private readonly documentFrequencies: Map<string, number>;
  private readonly averageDocumentLength: number;

  constructor(kb: StarkKnowledgeBase, options: StarkBm25Options = {}) {
    this.k1 = options.k1 ?? STARK_BM25_DEFAULT_K1;
    this.b = options.b ?? STARK_BM25_DEFAULT_B;
    const tokenizer = options.tokenizer ?? tokenizeStarkText;
    this.documents = indexKbDocuments(kb);
    this.termFrequencies = [];
    this.documentLengths = [];
    this.documentFrequencies = new Map<string, number>();
    let totalLength = 0;
    for (const document of this.documents) {
      const tokens = tokenizer(document.text);
      const tf = new Map<string, number>();
      for (const token of tokens) tf.set(token, (tf.get(token) ?? 0) + 1);
      this.termFrequencies.push(tf);
      this.documentLengths.push(tokens.length);
      totalLength += tokens.length;
      for (const term of tf.keys()) {
        this.documentFrequencies.set(term, (this.documentFrequencies.get(term) ?? 0) + 1);
      }
    }
    this.averageDocumentLength =
      this.documents.length > 0 ? totalLength / this.documents.length : 0;
  }

  scoreAll(
    query: string,
    tokenizer: (text: string) => string[] = tokenizeStarkText,
  ): StarkScoredNode[] {
    const queryTokens = tokenizer(query);
    if (queryTokens.length === 0 || this.documents.length === 0) {
      return this.documents.map((document) => ({ id: document.id, score: 0 }));
    }
    const queryTermCounts = new Map<string, number>();
    for (const token of queryTokens) {
      queryTermCounts.set(token, (queryTermCounts.get(token) ?? 0) + 1);
    }
    const n = this.documents.length;
    const avgdl = this.averageDocumentLength > 0 ? this.averageDocumentLength : 1;
    const idfByTerm = new Map<string, number>();
    for (const term of queryTermCounts.keys()) {
      const df = this.documentFrequencies.get(term) ?? 0;
      if (df === 0) continue;
      idfByTerm.set(term, Math.log(1 + (n - df + 0.5) / (df + 0.5)));
    }
    const scored: StarkScoredNode[] = [];
    this.documents.forEach((document, index) => {
      const tfMap = this.termFrequencies[index];
      const length = this.documentLengths[index] ?? 0;
      if (!tfMap) {
        scored.push({ id: document.id, score: 0 });
        return;
      }
      let score = 0;
      for (const [term, queryCount] of queryTermCounts) {
        const idf = idfByTerm.get(term);
        if (idf === undefined) continue;
        const tf = tfMap.get(term) ?? 0;
        if (tf === 0) continue;
        const denominator = tf + this.k1 * (1 - this.b + (this.b * length) / avgdl);
        score += queryCount * idf * ((tf * (this.k1 + 1)) / denominator);
      }
      scored.push({ id: document.id, score });
    });
    scored.sort((left, right) => {
      if (right.score !== left.score) return right.score - left.score;
      return compareStrings(left.id, right.id);
    });
    return scored;
  }

  search(query: string, topK: number): string[] {
    if (topK <= 0) return [];
    return this.scoreAll(query)
      .slice(0, topK)
      .map((row) => row.id);
  }
}

/* --------------------------------------------------------------- arms API */

export interface StarkArmModelEmbedder {
  model: string;
  dim: number;
  revision?: string;
}

export interface StarkArmModelReranker {
  model: string;
  revision?: string;
}

export interface StarkRetrieveRequest {
  domain: StarkDomain;
  query: StarkQuery;
  kb: StarkKnowledgeBase;
  candidateDepth: number;
}

export type StarkRetrieveFn = (
  request: StarkRetrieveRequest,
) => Promise<readonly string[]> | readonly string[];

export interface StarkRetrievalArm {
  id: string;
  kind: string;
  description?: string;
  embedder?: StarkArmModelEmbedder;
  reranker?: StarkArmModelReranker;
  retrieve: StarkRetrieveFn;
}

export interface StarkBm25ArmOptions extends StarkBm25Options {
  id?: string;
}

/** Fair lexical baseline arm: deterministic Okapi BM25 over KB node text. */
export function createStarkBm25Arm(options: StarkBm25ArmOptions = {}): StarkRetrievalArm {
  const indexCache = new WeakMap<object, StarkBm25Index>();
  const getIndex = (kb: StarkKnowledgeBase): StarkBm25Index => {
    let cached = indexCache.get(kb);
    if (!cached) {
      cached = new StarkBm25Index(kb, {
        k1: options.k1,
        b: options.b,
        tokenizer: options.tokenizer,
      });
      indexCache.set(kb, cached);
    }
    return cached;
  };
  return {
    id: options.id ?? "bm25",
    kind: "bm25",
    description: "Deterministic Okapi BM25 lexical baseline over STaRK KB node attributes (k1=1.5, b=0.75)",
    embedder: { model: "bm25", dim: 0 },
    retrieve(request) {
      return getIndex(request.kb).search(request.query.query, request.candidateDepth);
    },
  };
}

function cosineSimilarity(a: Float32Array, b: Float32Array): number {
  if (a.length !== b.length) {
    throw new Error(`cosineSimilarity: dimension mismatch (${a.length} vs ${b.length})`);
  }
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i += 1) {
    const av = a[i] ?? 0;
    const bv = b[i] ?? 0;
    dot += av * bv;
    normA += av * av;
    normB += bv * bv;
  }
  if (normA === 0 || normB === 0) return 0;
  return dot / (Math.sqrt(normA) * Math.sqrt(normB));
}

async function embedStarkTexts(
  embedder: Embedder,
  texts: readonly string[],
): Promise<Float32Array[]> {
  if (texts.length === 0) return [];
  if (typeof embedder.embedBatch === "function") {
    const vectors = await embedder.embedBatch([...texts]);
    if (vectors.length !== texts.length) {
      throw new Error(
        `embedder.embedBatch returned ${vectors.length} vectors for ${texts.length} texts`,
      );
    }
    return vectors;
  }
  const vectors: Float32Array[] = [];
  for (const text of texts) vectors.push(await embedder.embed(text));
  return vectors;
}

async function embedStarkQuery(embedder: Embedder, query: string): Promise<Float32Array> {
  if (typeof embedder.embedQuery === "function") return embedder.embedQuery(query);
  return embedder.embed(query);
}

function reciprocalRankFusion(
  rankings: readonly (readonly string[])[],
  k = 60,
): string[] {
  const scores = new Map<string, number>();
  for (const ranking of rankings) {
    const seen = new Set<string>();
    ranking.forEach((id, index) => {
      if (seen.has(id)) return;
      seen.add(id);
      scores.set(id, (scores.get(id) ?? 0) + 1 / (k + index + 1));
    });
  }
  return [...scores.entries()]
    .sort((left, right) => {
      if (right[1] !== left[1]) return right[1] - left[1];
      return compareStrings(left[0], right[0]);
    })
    .map(([id]) => id);
}

export interface StarkCortexTierAArmOptions {
  id?: string;
  embedder?: Embedder;
  reranker?: Reranker;
  /** Candidates sent to the CPU reranker after RRF fusion (default 50). */
  candidatePool?: number;
  rrfK?: number;
  bm25?: StarkBm25Options;
}

/**
 * Built-in Cortex Tier A offline arm over STaRK KB node text: deterministic
 * multilingual embedder dense cosine + BM25 lexical ranking fused with RRF,
 * followed by the Cortex CPU cross-feature reranker over the fused pool.
 */
export function createStarkCortexTierAArm(
  options: StarkCortexTierAArmOptions = {},
): StarkRetrievalArm {
  const embedder = options.embedder ?? new DeterministicMultilingualEmbedder(256);
  const reranker = options.reranker ?? new CpuCrossFeatureReranker();
  const candidatePool = Math.max(1, options.candidatePool ?? 50);
  const rrfK = options.rrfK ?? 60;
  const vectorCache = new WeakMap<object, Promise<Float32Array[]>>();
  const indexCache = new WeakMap<object, StarkBm25Index>();

  const kbDocs = (kb: StarkKnowledgeBase): StarkIndexedDocument[] => indexKbDocuments(kb);
  const getIndex = (kb: StarkKnowledgeBase): StarkBm25Index => {
    let cached = indexCache.get(kb);
    if (!cached) {
      cached = new StarkBm25Index(kb, options.bm25);
      indexCache.set(kb, cached);
    }
    return cached;
  };
  const getVectors = (
    kb: StarkKnowledgeBase,
  ): Promise<Float32Array[]> => {
    let cached = vectorCache.get(kb);
    if (!cached) {
      cached = embedStarkTexts(
        embedder,
        kbDocs(kb).map((document) => document.text),
      );
      vectorCache.set(kb, cached);
    }
    return cached;
  };

  return {
    id: options.id ?? "cortex_tier_a",
    kind: "cortex_tier_a",
    description:
      "Cortex Tier A offline stack: deterministic 256-d embedder + BM25/FTS-proxy RRF fusion + CPU cross-feature reranker",
    embedder: { model: embedder.id, dim: embedder.dim },
    reranker: { model: reranker.id },
    async retrieve(request) {
      const kb = request.kb;
      const candidateDepth = Math.max(1, request.candidateDepth);
      const poolLimit = Math.max(candidateDepth, candidatePool);
      const docs = kbDocs(kb);
      const lexical = getIndex(kb).search(request.query.query, poolLimit);
      const vectors = await getVectors(kb);
      const queryVector = await embedStarkQuery(embedder, request.query.query);
      const denseScored: StarkScoredNode[] = [];
      for (let i = 0; i < docs.length; i += 1) {
        const doc = docs[i];
        const vector = vectors[i];
        if (!doc || !vector) continue;
        denseScored.push({
          id: doc.id,
          score: cosineSimilarity(queryVector, vector),
        });
      }
      denseScored.sort((left, right) => {
        if (right.score !== left.score) return right.score - left.score;
        return compareStrings(left.id, right.id);
      });
      const dense = denseScored.slice(0, poolLimit).map((row) => row.id);
      const fused = reciprocalRankFusion([lexical, dense], rrfK);
      if (fused.length === 0) return [];
      const textById = new Map<string, string>();
      for (const doc of docs) textById.set(doc.id, doc.text);
      const poolIds = fused.slice(0, Math.min(poolLimit, fused.length));
      const poolTexts: string[] = [];
      const poolDocIds: string[] = [];
      for (const id of poolIds) {
        const text = textById.get(id);
        if (text === undefined) continue;
        poolDocIds.push(id);
        poolTexts.push(text);
      }
      const reranked: StarkScoredNode[] = [];
      if (poolTexts.length > 0) {
        const results = await reranker.rerank(
          request.query.query,
          poolTexts,
          poolTexts.length,
        );
        for (const result of results) {
          const id = poolDocIds[result.index];
          if (id === undefined) continue;
          reranked.push({ id, score: result.score });
        }
        reranked.sort((left, right) => {
          if (right.score !== left.score) return right.score - left.score;
          return compareStrings(left.id, right.id);
        });
      }
      const ordered: string[] = [];
      const seen = new Set<string>();
      const push = (id: string): void => {
        if (seen.has(id)) return;
        seen.add(id);
        ordered.push(id);
      };
      for (const row of reranked) push(row.id);
      for (const id of poolIds) push(id);
      for (const id of fused) push(id);
      return ordered.slice(0, candidateDepth);
    },
  };
}

export interface StarkCortexTierCArmOptions {
  id?: string;
  description?: string;
  retrieve: StarkRetrieveFn;
  embedder?: StarkArmModelEmbedder;
  reranker?: StarkArmModelReranker;
}

/**
 * Injectable Cortex Tier C arm. Callers supply the actual retrieval hook so
 * live Tier C runs use the identical STaRK KB and metric protocol.
 */
export function createStarkCortexTierCArm(
  options: StarkCortexTierCArmOptions,
): StarkRetrievalArm {
  return {
    id: options.id ?? "cortex_tier_c",
    kind: "cortex_tier_c",
    description: options.description ?? "Injected Cortex Tier C arm",
    embedder: options.embedder,
    reranker: options.reranker,
    retrieve: options.retrieve,
  };
}

export interface StarkCortexTierDArmOptions {
  id?: string;
  description?: string;
  retrieve: StarkRetrieveFn;
  mode?: "full" | "graph_only";
  embedder?: StarkArmModelEmbedder;
  reranker?: StarkArmModelReranker;
}

/**
 * Injectable Cortex Tier D arm (full graph tier or `graph_only` /
 * `--no-decomposer`). Callers supply the retrieval hook.
 */
export function createStarkCortexTierDArm(
  options: StarkCortexTierDArmOptions,
): StarkRetrievalArm {
  const mode = options.mode ?? "full";
  const defaultId =
    mode === "graph_only" ? "cortex_tier_d_graph_only" : "cortex_tier_d_full";
  return {
    id: options.id ?? defaultId,
    kind: "cortex_tier_d",
    description:
      options.description ??
      (mode === "graph_only"
        ? "Injected Cortex Tier D graph-only arm (--no-decomposer)"
        : "Injected Cortex Tier D full arm"),
    embedder: options.embedder,
    reranker: options.reranker,
    retrieve: options.retrieve,
  };
}

/* -------------------------------------------------------------- evaluation */

export interface StarkSplitEvaluation {
  provenance: StarkQueryProvenance;
  nQueriesAvailable: number;
  nQueriesSelected: number;
  metrics: StarkMetricsSummary;
  queryScores: StarkQueryScore[];
}

export interface StarkDomainEvaluation {
  domain: StarkDomain;
  nDocuments: number;
  nEdges: number;
  kbMode: StarkKbMode;
  testMode: StarkTestMode;
  /** True only when the KB is the full KB (never true for a subsample). */
  fullKb: boolean;
  /** True only when the 10% test-query subsample mode is active. */
  testSubsample10Pct: boolean;
  querySubsampleFraction: number;
  nQueriesAvailable: number;
  nQueriesSelected: number;
  splits: Record<StarkQueryProvenance, StarkSplitEvaluation>;
  queryScores: StarkQueryScore[];
  elapsedMs: number;
}

export interface StarkArmEvaluation {
  armId: string;
  armKind: string;
  description?: string;
  embedder?: StarkArmModelEmbedder;
  reranker?: StarkArmModelReranker;
  datasetRevision: string;
  domains: Partial<Record<StarkDomain, StarkDomainEvaluation>>;
  domainOrder: StarkDomain[];
  missingDomains: StarkDomain[];
  datasetReceipts: DatasetReceipt[];
  /** Per `${domain}/${provenance}` metric summary for quick access. */
  splitMetrics: Record<string, StarkMetricsSummary>;
  totalSelectedQueries: number;
  totalDocuments: number;
  seed: number;
  resamples: number;
  samplingSeed: number;
  elapsedMs: number;
}

export interface EvaluateStarkArmParams {
  arm: StarkRetrievalArm;
  slices: readonly StarkDatasetSlice[];
  datasetRevision?: string;
  /** Overrides slice-level testMode when provided. */
  testMode?: StarkTestMode;
  seed?: number;
  resamples?: number;
  samplingSeed?: number;
  candidateDepth?: number;
}

function nowMs(): number {
  if (typeof performance !== "undefined" && typeof performance.now === "function") {
    return performance.now();
  }
  return Date.now();
}

function validateStarkArm(arm: StarkRetrievalArm): void {
  if (!arm || typeof arm !== "object") {
    throw new Error("STaRK arm must be an object");
  }
  if (typeof arm.id !== "string" || arm.id.trim().length === 0) {
    throw new Error("STaRK arm requires a non-empty id");
  }
  if (typeof arm.retrieve !== "function") {
    throw new Error(`STaRK arm ${arm.id} requires a retrieve function`);
  }
}

function starkKbContentDigest(slice: StarkDatasetSlice): string {
  const kb = slice.kb;
  return computeContentDigest({
    domain: slice.domain,
    nodes: [...kb.nodes]
      .map((node) => ({
        id: node.id,
        type: node.type ?? "",
        text: flattenStarkNodeText(node),
      }))
      .sort((left, right) => compareStrings(left.id, right.id)),
    edges: [...kb.edges]
      .map((edge) => ({
        from: edge.from,
        predicate: edge.predicate,
        to: edge.to,
        weight: edge.weight ?? 1,
      }))
      .sort(
        (left, right) =>
          compareStrings(left.from, right.from) ||
          compareStrings(left.predicate, right.predicate) ||
          compareStrings(left.to, right.to) ||
          left.weight - right.weight,
      ),
  });
}

function starkQuerySplitDigest(
  domain: StarkDomain,
  queries: readonly StarkQuery[],
  kbMode: StarkKbMode,
  testMode: StarkTestMode,
): string {
  return computeContentDigest({
    domain,
    kbMode,
    testMode,
    queries: [...queries]
      .map((query) => ({
        id: query.id,
        provenance: query.provenance,
        query: query.query,
        answerNodeIds: [...new Set(query.answerNodeIds)].sort(compareStrings),
      }))
      .sort((left, right) => compareStrings(left.id, right.id)),
  });
}

function buildStarkDatasetReceipts(
  slices: readonly StarkDatasetSlice[],
  selectedQueriesByDomain: Map<StarkDomain, { queries: StarkQuery[]; testMode: StarkTestMode }>,
  datasetRevision: string,
): DatasetReceipt[] {
  const receipts: DatasetReceipt[] = [];
  for (const domain of STARK_DOMAINS) {
    const slice = slices.find((entry) => entry.domain === domain);
    if (!slice) continue;
    const selected = selectedQueriesByDomain.get(domain);
    if (!selected) continue;
    const kbMode: StarkKbMode = slice.kb.kbMode ?? "full_kb";
    const testMode = selected.testMode;
    const nDocuments = slice.kb.nodes.length;
    const nQueriesSelected = selected.queries.length;
    const nQueriesAvailable = slice.queries.length;
    receipts.push({
      id: `stark_${domain}`,
      origin: "external",
      upstreamRef: datasetRevision,
      license: STARK_LICENSE,
      accessStatus:
        kbMode === "full_kb" && testMode === "full_test"
          ? "public_stark_release"
          : "public_stark_release_subsampled",
      contentSha256: starkKbContentDigest(slice),
      splitHash: starkQuerySplitDigest(domain, selected.queries, kbMode, testMode),
      splitRule:
        `STaRK ${domain} official split; human_verified vs synthesized reported separately; ` +
        `kbMode=${kbMode}; testMode=${testMode}; ` +
        `queriesSelected=${nQueriesSelected}/${nQueriesAvailable}; ` +
        `metrics=Hit@1,Hit@5,Recall@20,MRR (NO nDCG@10); ` +
        `reported LLM-extraction verification rate=${STARK_DOMAIN_METADATA[domain].llmExtractionVerificationPercent}`,
      nDocuments,
      nQueries: nQueriesSelected,
    });
  }
  return receipts;
}

/**
 * Evaluate one STaRK arm across the supplied domain slices.
 *
 * Every domain reports human-verified and synthesized queries as separate
 * `splits` with their own metrics and seeded bootstrap 95% CIs.
 */
export async function evaluateStarkArm(
  params: EvaluateStarkArmParams,
): Promise<StarkArmEvaluation> {
  validateStarkArm(params.arm);
  if (!Array.isArray(params.slices) || params.slices.length === 0) {
    throw new Error("STaRK evaluation requires at least one domain slice");
  }
  const datasetRevision =
    params.datasetRevision ?? STARK_DEFAULT_DATASET_REVISION;
  if (typeof datasetRevision !== "string" || datasetRevision.trim().length === 0) {
    throw new Error("STaRK datasetRevision must be a non-empty string");
  }
  const seed = params.seed ?? STARK_DEFAULT_BOOTSTRAP_SEED;
  const resamples = params.resamples ?? STARK_DEFAULT_BOOTSTRAP_RESAMPLES;
  const samplingSeed = params.samplingSeed ?? seed;
  const candidateDepth = Math.max(20, params.candidateDepth ?? 100);

  const byDomain = new Map<StarkDomain, StarkDatasetSlice>();
  for (const slice of params.slices) {
    validateStarkSlice(slice);
    if (byDomain.has(slice.domain)) {
      throw new Error(`duplicate STaRK slice for domain ${slice.domain}`);
    }
    byDomain.set(slice.domain, slice);
  }

  const domainOrder: StarkDomain[] = [];
  const missingDomains: StarkDomain[] = [];
  for (const domain of STARK_DOMAINS) {
    if (byDomain.has(domain)) domainOrder.push(domain);
    else missingDomains.push(domain);
  }

  const started = nowMs();
  const domains: Partial<Record<StarkDomain, StarkDomainEvaluation>> = {};
  const splitMetrics: Record<string, StarkMetricsSummary> = {};
  const selectedQueriesByDomain = new Map<
    StarkDomain,
    { queries: StarkQuery[]; testMode: StarkTestMode }
  >();
  let totalSelectedQueries = 0;
  let totalDocuments = 0;

  for (const domain of domainOrder) {
    const slice = byDomain.get(domain);
    if (!slice) continue;
    const testMode: StarkTestMode =
      params.testMode ?? slice.testMode ?? "full_test";
    if (testMode !== "full_test" && testMode !== "test_subsample_10pct") {
      throw new Error(`unknown STaRK testMode ${JSON.stringify(testMode)}`);
    }
    const kbMode: StarkKbMode = slice.kb.kbMode ?? "full_kb";
    const selectedQueries = selectStarkQueries(
      slice.queries,
      testMode,
      samplingSeed,
    );
    selectedQueriesByDomain.set(domain, { queries: selectedQueries, testMode });
    const availableByProvenance = splitStarkQueriesByProvenance(slice.queries);
    const selectedByProvenance = splitStarkQueriesByProvenance(selectedQueries);

    const domainStarted = nowMs();
    const allScores: StarkQueryScore[] = [];
    const splits = {} as Record<StarkQueryProvenance, StarkSplitEvaluation>;

    for (const provenance of STARK_QUERY_PROVENANCES) {
      const provenanceQueries = selectedByProvenance[provenance];
      const scores: StarkQueryScore[] = [];
      for (const query of provenanceQueries) {
        const rankedRaw = await Promise.resolve(
          params.arm.retrieve({
            domain,
            query,
            kb: slice.kb,
            candidateDepth,
          }),
        );
        if (!Array.isArray(rankedRaw)) {
          throw new Error(`STaRK arm ${params.arm.id} must return an array of ranked node ids`);
        }
        const score = scoreStarkQuery(domain, query, rankedRaw);
        scores.push(score);
        allScores.push(score);
      }
      const metrics = summarizeStarkScores(scores, { seed, resamples });
      splits[provenance] = {
        provenance,
        nQueriesAvailable: availableByProvenance[provenance].length,
        nQueriesSelected: provenanceQueries.length,
        metrics,
        queryScores: scores,
      };
      splitMetrics[`${domain}/${provenance}`] = metrics;
    }

    const domainElapsed = Number((nowMs() - domainStarted).toFixed(3));
    domains[domain] = {
      domain,
      nDocuments: slice.kb.nodes.length,
      nEdges: slice.kb.edges.length,
      kbMode,
      testMode,
      fullKb: kbMode === "full_kb",
      testSubsample10Pct: testMode === "test_subsample_10pct",
      querySubsampleFraction:
        slice.queries.length === 0
          ? 0
          : selectedQueries.length / slice.queries.length,
      nQueriesAvailable: slice.queries.length,
      nQueriesSelected: selectedQueries.length,
      splits,
      queryScores: allScores,
      elapsedMs: domainElapsed,
    };
    totalSelectedQueries += selectedQueries.length;
    totalDocuments += slice.kb.nodes.length;
  }

  const elapsedMs = Number((nowMs() - started).toFixed(3));
  const datasetReceipts = buildStarkDatasetReceipts(
    params.slices,
    selectedQueriesByDomain,
    datasetRevision,
  );

  return {
    armId: params.arm.id,
    armKind: params.arm.kind,
    description: params.arm.description,
    embedder: params.arm.embedder,
    reranker: params.arm.reranker,
    datasetRevision,
    domains,
    domainOrder,
    missingDomains,
    datasetReceipts,
    splitMetrics,
    totalSelectedQueries,
    totalDocuments,
    seed,
    resamples,
    samplingSeed,
    elapsedMs,
  };
}

export type StarkArmsInput =
  | readonly StarkRetrievalArm[]
  | Readonly<Record<string, StarkRetrievalArm>>;

export interface EvaluateStarkOptions {
  slices: readonly StarkDatasetSlice[];
  arms: StarkArmsInput;
  datasetRevision?: string;
  testMode?: StarkTestMode;
  seed?: number;
  resamples?: number;
  samplingSeed?: number;
  candidateDepth?: number;
  baselineArmId?: string;
}

export interface StarkEvaluation {
  datasetRevision: string;
  arms: Record<string, StarkArmEvaluation>;
  armOrder: string[];
  baselineArmId: string;
  /** Paired per-`domain/provenance/queryId` Hit@1 comparison vs baseline. */
  paired: Record<string, PairedContinuousResult>;
  seed: number;
  resamples: number;
  samplingSeed: number;
}

function normalizeStarkArms(arms: StarkArmsInput): StarkRetrievalArm[] {
  const list: StarkRetrievalArm[] = Array.isArray(arms)
    ? [...arms]
    : Object.values(arms as Readonly<Record<string, StarkRetrievalArm>>);
  if (list.length === 0) throw new Error("STaRK evaluation requires at least one arm");
  const seen = new Set<string>();
  for (const arm of list) {
    validateStarkArm(arm);
    if (seen.has(arm.id)) throw new Error(`duplicate STaRK arm id ${arm.id}`);
    seen.add(arm.id);
  }
  return list;
}

function starkQueryScoreMap(evaluation: StarkArmEvaluation): Record<string, number> {
  const map: Record<string, number> = {};
  for (const domain of evaluation.domainOrder) {
    const domainEvaluation = evaluation.domains[domain];
    if (!domainEvaluation) continue;
    for (const score of domainEvaluation.queryScores) {
      map[`${domain}/${score.provenance}/${score.queryId}`] = score.hitAt1;
    }
  }
  return map;
}

/**
 * Evaluate one or more fair arms over identical STaRK slices/modes and emit
 * paired per-query comparisons vs the baseline arm.
 */
export async function evaluateStark(
  options: EvaluateStarkOptions,
): Promise<StarkEvaluation> {
  const seed = options.seed ?? STARK_DEFAULT_BOOTSTRAP_SEED;
  const resamples = options.resamples ?? STARK_DEFAULT_BOOTSTRAP_RESAMPLES;
  const samplingSeed = options.samplingSeed ?? seed;
  const arms = normalizeStarkArms(options.arms);
  const baselineArmId = options.baselineArmId ?? arms[0]?.id;
  if (
    !baselineArmId ||
    !arms.some((arm) => arm.id === baselineArmId)
  ) {
    throw new Error(
      `STaRK baselineArmId ${JSON.stringify(options.baselineArmId)} is not one of the evaluated arms`,
    );
  }
  const evaluations: Record<string, StarkArmEvaluation> = {};
  for (const arm of arms) {
    evaluations[arm.id] = await evaluateStarkArm({
      arm,
      slices: options.slices,
      datasetRevision: options.datasetRevision,
      testMode: options.testMode,
      seed,
      resamples,
      samplingSeed,
      candidateDepth: options.candidateDepth,
    });
  }
  const baseline = evaluations[baselineArmId];
  if (!baseline) throw new Error(`baseline arm ${baselineArmId} was not evaluated`);
  const baselineMap = starkQueryScoreMap(baseline);
  const paired: Record<string, PairedContinuousResult> = {};
  for (const arm of arms) {
    if (arm.id === baselineArmId) continue;
    const evaluation = evaluations[arm.id];
    if (!evaluation) continue;
    paired[arm.id] = pairedContinuousCompare(
      baselineMap,
      starkQueryScoreMap(evaluation),
      { seed, resamples },
    );
  }
  return {
    datasetRevision: baseline.datasetRevision,
    arms: evaluations,
    armOrder: arms.map((arm) => arm.id),
    baselineArmId,
    paired,
    seed,
    resamples,
    samplingSeed,
  };
}

/* ---------------------------------------------------------------- manifest */

export function defaultStarkEnvironment(): RunEnvironmentReceipt {
  const runtime =
    typeof Bun !== "undefined" ? `bun ${Bun.version}` : `node ${process.version}`;
  return {
    runtime,
    os: platform(),
    arch: osArch(),
    cpuCount: Math.max(1, cpus().length),
    totalMemoryMb: Math.max(0, Math.round(totalmem() / (1024 * 1024))),
  };
}

export interface StarkRunMetadata {
  gitCommit: string;
  gitDirty: boolean;
  cortexVersion: string;
  executedAt: string;
  profile?: BenchmarkProfile;
  status?: BenchmarkRunStatus;
  environment?: RunEnvironmentReceipt;
  bootstrapSeed?: number;
  samplingSeed?: number;
  resamples?: number;
  flags?: Record<string, BenchmarkFlagValue>;
  accounting?: Partial<RunAccountingReceipt>;
  models?: Partial<BenchmarkModelsInput>;
  allowHistoricalTimestamp?: boolean;
}

export interface BuildStarkManifestOptions {
  evaluation: StarkArmEvaluation;
  metadata: StarkRunMetadata;
}

function modelReceipt(model: string, revision?: string): ModelRoleReceipt {
  const receipt: ModelRoleReceipt = { model };
  if (revision !== undefined && revision.trim().length > 0) {
    receipt.revision = revision.trim();
  }
  return receipt;
}

function defaultStarkModels(
  evaluation: StarkArmEvaluation,
  override?: Partial<BenchmarkModelsInput>,
): BenchmarkModelsInput {
  const embedder = evaluation.embedder ?? { model: evaluation.armId, dim: 0 };
  const models: BenchmarkModelsInput = {
    embedder: modelReceipt(embedder.model, embedder.revision),
    embedderDim:
      Number.isInteger(embedder.dim) && embedder.dim >= 0 ? embedder.dim : 0,
    reranker: evaluation.reranker
      ? modelReceipt(evaluation.reranker.model, evaluation.reranker.revision)
      : "none",
    ingestModel: "not_used",
    decomposerModel: "not_used",
    readerModel: "not_used",
    judgeModel: "not_used",
  };
  if (!override) return models;
  return { ...models, ...override };
}

function buildStarkSuites(evaluation: StarkArmEvaluation): SuiteResultReceipt[] {
  const suites: SuiteResultReceipt[] = [];
  for (const domain of evaluation.domainOrder) {
    const domainEvaluation = evaluation.domains[domain];
    if (!domainEvaluation) continue;
    for (const provenance of STARK_QUERY_PROVENANCES) {
      const split = domainEvaluation.splits[provenance];
      const n = split.metrics.n;
      const isEmpty = n === 0;
      suites.push({
        id: `stark/${domain}/${provenance}/${evaluation.armId}`,
        origin: "external",
        n,
        primaryMetric: STARK_PRIMARY_METRIC,
        score: split.metrics.hitAt1.mean,
        ci95: split.metrics.hitAt1.ci95,
        lowSampleWarning: n < 30 || split.metrics.hitAt1.lowSampleWarning,
        status: isEmpty ? "skipped" : "complete",
      });
    }
  }
  return suites;
}

/**
 * Emit a verified `cortex/benchmark-manifest@1` for one evaluated STaRK arm.
 * Human-verified and synthesized splits are emitted as separate suites; the
 * manifest records the official metric set (never nDCG@10) and the explicit
 * full-KB / 10%-subsample mode flags.
 */
export function buildStarkManifest(
  options: BuildStarkManifestOptions,
): BenchmarkManifest {
  const evaluation = options.evaluation;
  const metadata = options.metadata;
  const models = defaultStarkModels(evaluation, metadata.models);
  const accountOverrides = metadata.accounting ?? {};
  const accounting: RunAccountingReceipt = {
    wallMs: evaluation.elapsedMs,
    ingestMs: 0,
    enrichMs: 0,
    queryMs: evaluation.elapsedMs,
    embedTexts: 0,
    rerankCalls: 0,
    llmCalls: 0,
    inputTokens: 0,
    outputTokens: 0,
    providerErrors: 0,
    skippedCases: 0,
    failedCases: 0,
    ...accountOverrides,
  };

  const flags: Record<string, BenchmarkFlagValue> = {
    dataset: STARK_DATASET_REPO,
    datasetRevision: evaluation.datasetRevision,
    domainSet: evaluation.domainOrder.join(","),
    missingDomains: evaluation.missingDomains.join(","),
    metricSet: STARK_METRIC_NAMES.join(","),
    primaryMetric: STARK_PRIMARY_METRIC,
    ndcg10Used: STARK_USES_NDCG_AT_10,
    humanVerifiedOfficialCount: STARK_HUMAN_VERIFIED_QUERY_COUNT,
    upstreamLlmExtractionVerificationAmazon: STARK_UPSTREAM_LLM_EXTRACTION_VERIFICATION_RATES.amazon,
    upstreamLlmExtractionVerificationMag: STARK_UPSTREAM_LLM_EXTRACTION_VERIFICATION_RATES.mag,
    upstreamLlmExtractionVerificationPrime: STARK_UPSTREAM_LLM_EXTRACTION_VERIFICATION_RATES.prime,
    armId: evaluation.armId,
    armKind: evaluation.armKind,
    totalSelectedQueries: evaluation.totalSelectedQueries,
    totalDocuments: evaluation.totalDocuments,
  };

  let allFullKb = evaluation.domainOrder.length > 0;
  let any10PctSubsample = false;
  for (const domain of evaluation.domainOrder) {
    const domainEvaluation = evaluation.domains[domain];
    if (!domainEvaluation) continue;
    if (!domainEvaluation.fullKb) allFullKb = false;
    if (domainEvaluation.testSubsample10Pct) any10PctSubsample = true;
    flags[`stark_${domain}_kbMode`] = domainEvaluation.kbMode;
    flags[`stark_${domain}_testMode`] = domainEvaluation.testMode;
    flags[`stark_${domain}_fullKb`] = domainEvaluation.fullKb;
    flags[`stark_${domain}_testSubsample10Pct`] =
      domainEvaluation.testSubsample10Pct;
    flags[`stark_${domain}_querySubsampleFraction`] =
      domainEvaluation.querySubsampleFraction;
    for (const provenance of STARK_QUERY_PROVENANCES) {
      const metrics = domainEvaluation.splits[provenance].metrics;
      const keyBase = `stark_${domain}_${provenance}`;
      flags[`${keyBase}_n`] = metrics.n;
      flags[`${keyBase}_hitAt1`] = metrics.hitAt1.mean;
      flags[`${keyBase}_hitAt5`] = metrics.hitAt5.mean;
      flags[`${keyBase}_recallAt20`] = metrics.recallAt20.mean;
      flags[`${keyBase}_mrr`] = metrics.mrr.mean;
    }
  }
  flags.fullKbAllDomains = allFullKb;
  flags.testSubsample10Pct = any10PctSubsample;
  flags.subsampled = !allFullKb || any10PctSubsample;
  Object.assign(flags, metadata.flags ?? {});

  const manifest = buildBenchmarkManifest({
    gitCommit: metadata.gitCommit,
    gitDirty: metadata.gitDirty,
    cortexVersion: metadata.cortexVersion,
    executedAt: metadata.executedAt,
    profile: metadata.profile ?? "external",
    status: metadata.status ?? "complete",
    datasets: evaluation.datasetReceipts,
    models,
    flags,
    environment: metadata.environment ?? defaultStarkEnvironment(),
    seeds: {
      bootstrapSeed: metadata.bootstrapSeed ?? evaluation.seed,
      samplingSeed: metadata.samplingSeed ?? evaluation.samplingSeed,
      resamples: metadata.resamples ?? evaluation.resamples,
    },
    accounting,
    suites: buildStarkSuites(evaluation),
    allowHistoricalTimestamp: metadata.allowHistoricalTimestamp,
  });
  const verification = verifyBenchmarkManifest(manifest);
  if (!verification.ok) {
    throw new Error(
      `STaRK manifest failed verification: ${verification.errors.join("; ")}`,
    );
  }
  return manifest;
}
