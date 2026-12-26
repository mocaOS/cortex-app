/**
 * Spec 25 (W66) — multilingual + code-switching retrieval benchmark protocol.
 *
 * Contract:
 *   - 12 frozen, equal-weight slices: `en`, `de`, `es`, `fr`, `pt`, `zh`,
 *     `ja`, `ko`, `ar`, `hi`, `ru`, `code_switch`.
 *   - Built-in deterministic diagnostic corpus (`corpusKind:
 *     "authored_diagnostic"`) with real Unicode documents, graded relevance,
 *     hard-negative distractors and code-switched queries across Latin, CJK,
 *     Arabic, Devanagari, Cyrillic, Greek and mixed-script text. It is never
 *     labelled an official dataset.
 *   - External loader interface for cached official MIRACL / Mr. TyDi / MKQA
 *     JSONL splits. Present, valid cached splits are `official_external`;
 *     absent splits are `unmeasured` (never back-filled with the authored
 *     diagnostic corpus and never mislabelled official).
 *   - Per-slice nDCG@10, Recall@5 and MRR@10 per arm, equal-weight macro
 *     averages across all measured slices, and `worstLanguageDelta` against a
 *     baseline arm, with a seeded stratified paired bootstrap 95% CI.
 *   - Spec 25 gate: `macroDelta >= +0.05` AND `worstLanguageDelta >= -0.02`
 *     over all 12 measured slices; any unmeasured slice makes the gate
 *     `unmeasured`, never `pass`.
 *
 * No network calls, no new environment variables, no timestamps or random
 * ordering. Everything is deterministic for a fixed corpus, arms and seed.
 */

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

import {
  mrrAtK,
  ndcgAtK,
  recallAtK,
} from "../../benchmarks/src/metrics.ts";
import { canonicalJson, sha256Hex } from "../../credibility/src/manifest.ts";
import { mulberry32 } from "../../credibility/src/stats.ts";
import { tokenizeMultilingual } from "../../../packages/core/src/p66-multilingual-tokenizer.ts";

/* --------------------------------------------------------------- constants */

export const MULTILINGUAL_BENCHMARK_SCHEMA =
  "cortex/multilingual-benchmark@1" as const;
export const MULTILINGUAL_BENCHMARK_ID = "p66_multilingual_code_switch" as const;

export const MULTILINGUAL_SLICE_IDS = [
  "en",
  "de",
  "es",
  "fr",
  "pt",
  "zh",
  "ja",
  "ko",
  "ar",
  "hi",
  "ru",
  "code_switch",
] as const;
export type MultilingualSliceId = (typeof MULTILINGUAL_SLICE_IDS)[number];

export const MULTILINGUAL_LANGUAGE_SLICE_IDS = MULTILINGUAL_SLICE_IDS.filter(
  (id): id is Exclude<MultilingualSliceId, "code_switch"> => id !== "code_switch",
);

export const SPEC25_MULTILINGUAL_GATE = {
  /** Floor for equal-weight macro nDCG@10 delta vs baseline arm. */
  macroDeltaFloor: 0.05,
  /** Floor for the worst single-slice nDCG@10 delta vs baseline arm. */
  worstLanguageFloor: -0.02,
} as const;

export const MULTILINGUAL_METRIC_CUTOFFS = { ndcg: 10, recall: 5, mrr: 10 } as const;
export const MULTILINGUAL_DEFAULT_SEED = 42;
export const MULTILINGUAL_DEFAULT_RESAMPLES = 2000;

export type MultilingualCorpusKind =
  | "authored_diagnostic"
  | "official_external"
  | "unmeasured";

export type ExternalMultilingualDatasetId = "miracl" | "mr_tydi" | "mkqa";

export interface MultilingualSliceMeta {
  id: MultilingualSliceId;
  label: string;
  scripts: readonly string[];
  codeSwitching: boolean;
}

export const MULTILINGUAL_SLICE_META: Readonly<
  Record<MultilingualSliceId, MultilingualSliceMeta>
> = {
  en: { id: "en", label: "English", scripts: ["latin"], codeSwitching: false },
  de: { id: "de", label: "German", scripts: ["latin"], codeSwitching: false },
  es: { id: "es", label: "Spanish", scripts: ["latin"], codeSwitching: false },
  fr: { id: "fr", label: "French", scripts: ["latin"], codeSwitching: false },
  pt: { id: "pt", label: "Portuguese", scripts: ["latin"], codeSwitching: false },
  zh: { id: "zh", label: "Chinese (Simplified)", scripts: ["han"], codeSwitching: false },
  ja: {
    id: "ja",
    label: "Japanese",
    scripts: ["han", "hiragana", "katakana"],
    codeSwitching: false,
  },
  ko: { id: "ko", label: "Korean", scripts: ["hangul"], codeSwitching: false },
  ar: { id: "ar", label: "Arabic", scripts: ["arabic"], codeSwitching: false },
  hi: { id: "hi", label: "Hindi", scripts: ["devanagari"], codeSwitching: false },
  ru: { id: "ru", label: "Russian", scripts: ["cyrillic"], codeSwitching: false },
  code_switch: {
    id: "code_switch",
    label: "Code-switching (mixed scripts)",
    scripts: ["latin", "devanagari", "han", "greek"],
    codeSwitching: true,
  },
};

/* ------------------------------------------------------------------- types */

export class MultilingualProtocolError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "MultilingualProtocolError";
  }
}

export interface MultilingualDocument {
  id: string;
  title: string;
  text: string;
}

export interface MultilingualQuery {
  id: string;
  query: string;
  /** docId -> graded relevance (> 0 relevant, higher is better). */
  relevance: Record<string, number>;
}

export interface MultilingualSlice {
  id: MultilingualSliceId;
  label: string;
  scripts: readonly string[];
  corpusKind: MultilingualCorpusKind;
  /** Dataset provenance; null only when unmeasured without a source. */
  dataset: "authored_diagnostic" | ExternalMultilingualDatasetId | null;
  status: "measured" | "unmeasured";
  unmeasuredReason?: string;
  split: string;
  docs: MultilingualDocument[];
  queries: MultilingualQuery[];
  splitHash: string;
  notes: string[];
}

export interface MultilingualCorpus {
  id: string;
  corpusKind: "authored_diagnostic" | "official_external";
  /** True only when all 12 slices are measured. */
  complete: boolean;
  slices: Record<MultilingualSliceId, MultilingualSlice>;
  splitHash: string;
  notes: string[];
}

export interface MultilingualSliceMetrics {
  ndcgAt10: number;
  recallAt5: number;
  mrrAt10: number;
}

export interface MultilingualArm {
  id: string;
  retrieve(request: {
    sliceId: MultilingualSliceId;
    query: { id: string; query: string };
    documents: readonly MultilingualDocument[];
    topK: number;
  }): readonly string[] | Promise<readonly string[]>;
}

/* ------------------------------------------------------------- helpers */

function round6(value: number): number {
  const rounded = Number(value.toFixed(6));
  return rounded === 0 ? 0 : rounded;
}

function meanOf(values: readonly number[]): number {
  if (values.length === 0) return 0;
  let total = 0;
  for (const value of values) total += value;
  return total / values.length;
}

function quantileSorted(sorted: readonly number[], q: number): number {
  if (sorted.length === 0) return 0;
  if (sorted.length === 1) return sorted[0] ?? 0;
  const position = (sorted.length - 1) * q;
  const lower = Math.floor(position);
  const upper = Math.ceil(position);
  const lowValue = sorted[lower] ?? 0;
  const highValue = sorted[upper] ?? lowValue;
  return lowValue + (highValue - lowValue) * (position - lower);
}

function sortedPositiveRelevance(
  relevance: Readonly<Record<string, number>>,
): Map<string, number> {
  const map = new Map<string, number>();
  for (const docId of Object.keys(relevance).sort()) {
    const grade = Number(relevance[docId]);
    if (Number.isFinite(grade) && grade > 0) map.set(docId, grade);
  }
  return map;
}

export function computeMultilingualSplitHash(
  sliceId: MultilingualSliceId,
  docs: readonly MultilingualDocument[],
  queries: readonly MultilingualQuery[],
): string {
  const canonical = {
    sliceId,
    docs: docs
      .map((doc) => ({ id: doc.id, title: doc.title, text: doc.text }))
      .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)),
    queries: queries
      .map((query) => ({
        id: query.id,
        query: query.query,
        relevance: Object.keys(query.relevance)
          .sort()
          .map((docId) => [docId, query.relevance[docId]] as const),
      }))
      .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)),
  };
  return sha256Hex(canonicalJson(canonical));
}

/* -------------------------------------------------- external loader types */

export interface OfficialMultilingualSplitRef {
  sliceId: MultilingualSliceId;
  dataset: ExternalMultilingualDatasetId;
  /** Upstream language code used as the cache directory name. */
  language: string;
  split: string;
  license: string;
  upstreamUrl: string;
  /** True when the source is a normalized cache split rather than native. */
  normalized?: boolean;
  notes: readonly string[];
}

/**
 * Default official cache split per slice. MIRACL covers 10 slices including
 * all languages except Portuguese; MKQA supplies Portuguese and the
 * normalized code-switch cache split (no native code-switch track exists in
 * MIRACL / Mr. TyDi / MKQA, so it is unmeasured unless cached).
 */
export const OFFICIAL_MULTILINGUAL_SPLITS: Readonly<
  Record<MultilingualSliceId, OfficialMultilingualSplitRef>
> = {
  en: splitRef("en", "miracl", "en", "test", "Apache-2.0 (MIRACL)"),
  de: splitRef("de", "miracl", "de", "test", "Apache-2.0 (MIRACL)"),
  es: splitRef("es", "miracl", "es", "test", "Apache-2.0 (MIRACL)"),
  fr: splitRef("fr", "miracl", "fr", "test", "Apache-2.0 (MIRACL)"),
  pt: splitRef(
    "pt",
    "mkqa",
    "pt",
    "test",
    "Apache-2.0 (MKQA); Wikimedia CC BY-SA passages",
    true,
    ["MIRACL has no Portuguese track; MKQA provides Portuguese queries over a paired passage corpus."],
  ),
  zh: splitRef("zh", "miracl", "zh", "test", "Apache-2.0 (MIRACL)"),
  ja: splitRef("ja", "miracl", "ja", "test", "Apache-2.0 (MIRACL)"),
  ko: splitRef("ko", "miracl", "ko", "test", "Apache-2.0 (MIRACL)"),
  ar: splitRef("ar", "miracl", "ar", "test", "Apache-2.0 (MIRACL)"),
  hi: splitRef("hi", "miracl", "hi", "test", "Apache-2.0 (MIRACL)"),
  ru: splitRef("ru", "miracl", "ru", "test", "Apache-2.0 (MIRACL)"),
  code_switch: splitRef(
    "code_switch",
    "mkqa",
    "code_switch",
    "test",
    "Apache-2.0 (MKQA); see upstream terms",
    true,
    [
      "No native code-switched split exists in MIRACL, Mr. TyDi or MKQA; this descriptor is measured only when a Cortex-normalized cached code-switch JSONL split is present, otherwise unmeasured.",
    ],
  ),
};

function splitRef(
  sliceId: MultilingualSliceId,
  dataset: ExternalMultilingualDatasetId,
  language: string,
  split: string,
  license: string,
  normalized = false,
  notes: readonly string[] = [],
): OfficialMultilingualSplitRef {
  const urls: Record<ExternalMultilingualDatasetId, string> = {
    miracl: "https://huggingface.co/datasets/miracl/miracl",
    mr_tydi: "https://huggingface.co/datasets/castorini/mr.tydi",
    mkqa: "https://huggingface.co/datasets/apple/mkqa",
  };
  return {
    sliceId,
    dataset,
    language,
    split,
    license,
    upstreamUrl: urls[dataset],
    ...(normalized ? { normalized: true } : {}),
    notes,
  };
}

export interface ExternalSliceLoadResult {
  ref: OfficialMultilingualSplitRef;
  status: "measured" | "unmeasured";
  corpusKind: "official_external" | "unmeasured";
  unmeasuredReason?: string;
  docs: MultilingualDocument[];
  queries: MultilingualQuery[];
  sourceFiles?: readonly string[];
  splitHash: string;
  notes: string[];
}

export interface MultilingualExternalLoader {
  readonly id: string;
  loadSlice(ref: OfficialMultilingualSplitRef): Promise<ExternalSliceLoadResult>;
}

/**
 * Cached JSONL layout accepted by `createCachedMultilingualLoader` (checked in
 * order under `cacheDir`):
 *
 *   multilingual/<dataset>/<language>/<split>/
 *   <dataset>/<language>/<split>/
 *   <dataset>/<language>/
 *
 * Each complete directory contains `corpus.jsonl` (`docid|_id|id`, `title?`,
 * `text|contents|content`), `queries.jsonl` (`query_id|_id|id`, `query|text`)
 * and `qrels.jsonl` or qrels TSV at `qrels.jsonl`, `qrels.tsv`,
 * `qrels/<split>.{jsonl,tsv}` or `qrels/test.{jsonl,tsv}`. Unjudged queries are
 * dropped; qrels referencing missing queries/documents make the split
 * unmeasured rather than silently corrupt.
 */
export interface CachedMultilingualLoaderOptions {
  cacheDir: string;
}

export interface OfficialMultilingualCorpusOptions extends CachedMultilingualLoaderOptions {
  descriptors?: Partial<Record<MultilingualSliceId, OfficialMultilingualSplitRef>>;
  loader?: MultilingualExternalLoader;
}

/* -------------------------------------------------- cached JSONL parsing */

type JsonRecord = Record<string, unknown>;

function isRecord(value: unknown): value is JsonRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function pickString(row: JsonRecord, keys: readonly string[]): string | null {
  for (const key of keys) {
    const value = row[key];
    if (typeof value === "string" && value.trim().length > 0) return value.trim();
  }
  return null;
}

function pickNumber(row: JsonRecord, keys: readonly string[]): number | null {
  for (const key of keys) {
    const value = row[key];
    if (typeof value === "number" && Number.isFinite(value)) return value;
    if (typeof value === "string" && value.trim().length > 0) {
      const parsed = Number(value);
      if (Number.isFinite(parsed)) return parsed;
    }
  }
  return null;
}

function parseJsonlRecords(raw: string, label: string): JsonRecord[] {
  const rows: JsonRecord[] = [];
  const lines = raw.split(/\r?\n/u);
  for (let index = 0; index < lines.length; index += 1) {
    const trimmed = (lines[index] ?? "").trim();
    if (trimmed.length === 0) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      throw new Error(`${label}: invalid JSON on line ${index + 1}`);
    }
    if (!isRecord(parsed)) throw new Error(`${label}: line ${index + 1} is not an object`);
    rows.push(parsed);
  }
  return rows;
}

function parseQrelsTsv(raw: string): JsonRecord[] {
  const rows: JsonRecord[] = [];
  for (const line of raw.split(/\r?\n/u)) {
    const trimmed = line.trim();
    if (trimmed.length === 0) continue;
    const cells = trimmed.split(/\t/u);
    if (cells.length < 3) throw new Error("qrels TSV requires 3 tab-separated columns");
    const score = Number(cells[2]);
    if (!Number.isFinite(score)) continue; // header line
    rows.push({ query_id: cells[0], docid: cells[1], score });
  }
  return rows;
}

function parseCorpusRows(rows: readonly JsonRecord[]): MultilingualDocument[] {
  const docs: MultilingualDocument[] = [];
  const seen = new Set<string>();
  for (const row of rows) {
    const id = pickString(row, ["docid", "_id", "id", "doc_id"]);
    const text = pickString(row, ["text", "contents", "content"]);
    const title = pickString(row, ["title"]) ?? "";
    if (id === null || text === null) throw new Error("corpus row missing id or text");
    if (seen.has(id)) throw new Error(`duplicate corpus id "${id}"`);
    seen.add(id);
    docs.push({ id, title, text });
  }
  if (docs.length === 0) throw new Error("corpus is empty");
  return docs;
}

function parseQueryRows(
  rows: readonly JsonRecord[],
  qrelsByQuery: ReadonlyMap<string, Map<string, number>>,
): MultilingualQuery[] {
  const queries: MultilingualQuery[] = [];
  const seen = new Set<string>();
  for (const row of rows) {
    const id = pickString(row, ["query_id", "_id", "id", "qid"]);
    const text = pickString(row, ["query", "text", "question"]);
    if (id === null || text === null) throw new Error("query row missing id or text");
    if (seen.has(id)) throw new Error(`duplicate query id "${id}"`);
    seen.add(id);
    const relevance = qrelsByQuery.get(id);
    if (!relevance || relevance.size === 0) continue; // unjudged query
    queries.push({ id, query: text, relevance: Object.fromEntries(relevance) });
  }
  if (queries.length === 0) throw new Error("no judged queries in cached split");
  return queries;
}

function parseQrelsRows(rows: readonly JsonRecord[]): Map<string, Map<string, number>> {
  const byQuery = new Map<string, Map<string, number>>();
  for (const row of rows) {
    const queryId = pickString(row, ["query_id", "queryId", "query-id", "qid"]);
    const docId = pickString(row, ["docid", "doc_id", "corpus-id", "corpus_id", "docId", "_id"]);
    const score = pickNumber(row, ["score", "relevance", "label"]);
    if (queryId === null || docId === null || score === null || score <= 0) continue;
    let bucket = byQuery.get(queryId);
    if (!bucket) {
      bucket = new Map<string, number>();
      byQuery.set(queryId, bucket);
    }
    bucket.set(docId, Math.max(bucket.get(docId) ?? 0, score));
  }
  if (byQuery.size === 0) throw new Error("qrels contain no positive judgements");
  return byQuery;
}

function cacheCandidateRoots(cacheDir: string, ref: OfficialMultilingualSplitRef): string[] {
  return [
    join(cacheDir, "multilingual", ref.dataset, ref.language, ref.split),
    join(cacheDir, ref.dataset, ref.language, ref.split),
    join(cacheDir, ref.dataset, ref.language),
  ];
}

function findQrelsPath(root: string, split: string): string | null {
  const candidates = [
    join(root, "qrels.jsonl"),
    join(root, "qrels.tsv"),
    join(root, "qrels", `${split}.jsonl`),
    join(root, "qrels", `${split}.tsv`),
    join(root, "qrels", "test.jsonl"),
    join(root, "qrels", "test.tsv"),
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

function unmeasuredResult(
  ref: OfficialMultilingualSplitRef,
  reason: string,
  notes: string[] = [],
): ExternalSliceLoadResult {
  return {
    ref,
    status: "unmeasured",
    corpusKind: "unmeasured",
    unmeasuredReason: reason,
    docs: [],
    queries: [],
    splitHash: computeMultilingualSplitHash(ref.sliceId, [], []),
    notes: [...ref.notes, ...notes],
  };
}

export function createCachedMultilingualLoader(
  options: CachedMultilingualLoaderOptions,
): MultilingualExternalLoader {
  return {
    id: "cached-jsonl-v1",
    async loadSlice(ref) {
      for (const root of cacheCandidateRoots(options.cacheDir, ref)) {
        const corpusPath = join(root, "corpus.jsonl");
        const queriesPath = join(root, "queries.jsonl");
        if (!existsSync(corpusPath) || !existsSync(queriesPath)) continue;
        const qrelsPath = findQrelsPath(root, ref.split);
        if (qrelsPath === null) continue;
        try {
          const corpusRaw = readFileSync(corpusPath, "utf8");
          const queriesRaw = readFileSync(queriesPath, "utf8");
          const qrelsRaw = readFileSync(qrelsPath, "utf8");
          const docs = parseCorpusRows(parseJsonlRecords(corpusRaw, "corpus.jsonl"));
          const qrelsRows = qrelsPath.endsWith(".tsv")
            ? parseQrelsTsv(qrelsRaw)
            : parseJsonlRecords(qrelsRaw, "qrels.jsonl");
          const qrelsByQuery = parseQrelsRows(qrelsRows);
          const docIds = new Set(docs.map((doc) => doc.id));
          for (const [queryId, rels] of qrelsByQuery) {
            for (const docId of rels.keys()) {
              if (!docIds.has(docId)) {
                throw new Error(`qrels query "${queryId}" references missing doc "${docId}"`);
              }
            }
          }
          // Unknown qrel query ids must not silently inflate validation.
          const queryRows = parseJsonlRecords(queriesRaw, "queries.jsonl");
          const knownQueries = new Set<string>();
          for (const row of queryRows) {
            const id = pickString(row, ["query_id", "_id", "id", "qid"]);
            if (id !== null) knownQueries.add(id);
          }
          for (const queryId of qrelsByQuery.keys()) {
            if (!knownQueries.has(queryId)) {
              throw new Error(`qrels reference missing query "${queryId}"`);
            }
          }
          const queries = parseQueryRows(queryRows, qrelsByQuery);
          return {
            ref,
            status: "measured",
            corpusKind: "official_external",
            docs,
            queries,
            sourceFiles: [corpusPath, queriesPath, qrelsPath].map((path) => path.slice(options.cacheDir.length).replace(/^[/\\]+/u, "")),
            splitHash: computeMultilingualSplitHash(ref.sliceId, docs, queries),
            notes: [...ref.notes],
          };
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          return unmeasuredResult(ref, `invalid_cached_split: ${message}`);
        }
      }
      return unmeasuredResult(ref, "missing_cache_file");
    },
  };
}

export async function loadOfficialMultilingualCorpus(
  options: OfficialMultilingualCorpusOptions,
): Promise<MultilingualCorpus> {
  const loader = options.loader ?? createCachedMultilingualLoader({ cacheDir: options.cacheDir });
  const slices = {} as Record<MultilingualSliceId, MultilingualSlice>;
  for (const sliceId of MULTILINGUAL_SLICE_IDS) {
    const meta = MULTILINGUAL_SLICE_META[sliceId];
    const ref = options.descriptors?.[sliceId] ?? OFFICIAL_MULTILINGUAL_SPLITS[sliceId];
    const loaded = await loader.loadSlice(ref);
    const status = loaded.status;
    const corpusKind: MultilingualCorpusKind =
      status === "measured" ? "official_external" : "unmeasured";
    slices[sliceId] = {
      id: sliceId,
      label: meta.label,
      scripts: meta.scripts,
      corpusKind,
      dataset: ref.dataset,
      status,
      ...(loaded.unmeasuredReason ? { unmeasuredReason: loaded.unmeasuredReason } : {}),
      split: ref.split,
      docs: loaded.docs,
      queries: loaded.queries,
      splitHash: loaded.splitHash,
      notes: loaded.notes.length > 0
        ? [...loaded.notes]
        : [`official source ${ref.dataset}/${ref.language}/${ref.split}`],
    };
  }
  const ordered = MULTILINGUAL_SLICE_IDS.map((id) => slices[id]);
  const measured = ordered.filter((slice) => slice.status === "measured");
  const complete = measured.length === MULTILINGUAL_SLICE_IDS.length;
  return {
    id: MULTILINGUAL_BENCHMARK_ID,
    corpusKind: "official_external",
    complete,
    slices,
    splitHash: sha256Hex(canonicalJson(ordered.map((slice) => [slice.id, slice.splitHash]))),
    notes: [
      `${measured.length}/${MULTILINGUAL_SLICE_IDS.length} official_external slices measured from cached JSONL splits`,
      "Missing or invalid cached splits remain unmeasured; authored diagnostic data is never substituted.",
    ],
  };
}

/* ----------------------------------------------------- authored corpus */

function makeSlice(
  sliceId: MultilingualSliceId,
  dataset: "authored_diagnostic" | ExternalMultilingualDatasetId,
  corpusKind: MultilingualCorpusKind,
  status: "measured" | "unmeasured",
  split: string,
  docs: MultilingualDocument[],
  queries: MultilingualQuery[],
  notes: string[],
  unmeasuredReason?: string,
): MultilingualSlice {
  const meta = MULTILINGUAL_SLICE_META[sliceId];
  return {
    id: sliceId,
    label: meta.label,
    scripts: meta.scripts,
    corpusKind,
    dataset,
    status,
    ...(unmeasuredReason ? { unmeasuredReason } : {}),
    split,
    docs,
    queries,
    splitHash: computeMultilingualSplitHash(sliceId, docs, queries),
    notes,
  };
}

function doc(id: string, title: string, text: string): MultilingualDocument {
  return { id, title, text };
}

function query(
  id: string,
  text: string,
  relevance: Record<string, number>,
): MultilingualQuery {
  return { id, query: text, relevance };
}

export function createAuthoredDiagnosticCorpus(): MultilingualCorpus {
  const slices = {} as Record<MultilingualSliceId, MultilingualSlice>;
  const note = "authored_diagnostic corpus; not an official MIRACL, Mr. TyDi or MKQA split";

  slices.en = makeSlice(
    "en",
    "authored_diagnostic",
    "authored_diagnostic",
    "measured",
    "diagnostic",
    [
      doc("en-d1", "Tide tables and coastal flooding", "Tide tables predict the time and height of high and low water along a coast, and forecasters combine them with storm surge warnings to predict coastal flooding."),
      doc("en-d2", "Tide pools of the rocky coast", "Tide pools form in rocky hollows along the coast at low water and shelter barnacles and small fish until the sea returns."),
      doc("en-d3", "Feeding a sourdough starter", "A sourdough starter stays active when fed flour and water at a balanced feeding ratio by weight every day."),
      doc("en-d4", "Commercial yeast bread", "Commercial yeast makes bread rise quickly, but it does not maintain a sourdough starter culture between bakes."),
      doc("en-d5", "Total solar eclipse corona", "During a total solar eclipse the Moon covers the Sun and the solar corona appears as a pearly white halo around the Sun."),
      doc("en-d6", "Partial solar eclipse safety", "A partial solar eclipse leaves a crescent of the Sun visible, so viewers need certified eclipse glasses and never see the full corona."),
    ],
    [
      query("en-q1", "When do tide tables predict coastal flooding?", { "en-d1": 2 }),
      query("en-q2", "Which feeding ratio keeps a sourdough starter active?", { "en-d3": 2 }),
      query("en-q3", "What is visible around the Sun during a total solar eclipse?", { "en-d5": 2 }),
    ],
    [note],
  );

  slices.de = makeSlice(
    "de",
    "authored_diagnostic",
    "authored_diagnostic",
    "measured",
    "diagnostic",
    [
      doc("de-d1", "Wärmepumpe im Winter", "Eine Wärmepumpe entzieht der Außenluft Wärme und senkt mit Fußbodenheizung den Heizenergieverbrauch im Winter deutlich."),
      doc("de-d2", "Gasheizung im Vergleich", "Eine Gasheizung heizt Räume schnell, verbraucht im Winter aber mehr fossile Energie als eine Wärmepumpe."),
      doc("de-d3", "Glasflaschen richtig trennen", "Gebrauchte Glasflaschen werden nach Farben getrennt in den Glascontainer geworfen und gehören nicht in die gelbe Tonne."),
      doc("de-d4", "Plastik und Aluminium", "Verpackungen aus Plastik und Aluminium gehören in die gelbe Tonne oder zum Wertstoffhof."),
      doc("de-d5", "Traditioneller Apfelstrudel", "Für traditionellen Apfelstrudel rollt man einen dünnen Teig aus Mehl, Ei und Wasser und füllt ihn mit Äpfeln, Zimt und Rosinen."),
      doc("de-d6", "Apfelstrudel aus dem Supermarkt", "Apfelstrudel aus dem Supermarkt enthält viel Zucker, aber selten frisch gerollten Strudelteig."),
    ],
    [
      query("de-q1", "Wie senkt eine Wärmepumpe den Heizenergieverbrauch im Winter?", { "de-d1": 2 }),
      query("de-q2", "Wohin gehören gebrauchte Glasflaschen in Deutschland?", { "de-d3": 2 }),
      query("de-q3", "Wie wird traditioneller Apfelstrudel zubereitet?", { "de-d5": 2 }),
    ],
    [note],
  );

  slices.es = makeSlice(
    "es",
    "authored_diagnostic",
    "authored_diagnostic",
    "measured",
    "diagnostic",
    [
      doc("es-d1", "Paneles solares fotovoltaicos", "Los paneles solares fotovoltaicos captan la energía renovable del sol y la convierten en electricidad para hogares y fábricas."),
      doc("es-d2", "Calentadores solares de agua", "Los calentadores solares aprovechan el calor del sol para calentar agua, pero no generan electricidad."),
      doc("es-d3", "Por qué tiembla la tierra", "Durante un terremoto tiembla la tierra porque las placas tectónicas liberan energía acumulada en la corteza."),
      doc("es-d4", "Temblores volcánicos", "Los volcanes pueden provocar temblores locales cuando el magma asciende hacia la superficie."),
      doc("es-d5", "Gazpacho andaluz tradicional", "El gazpacho andaluz tradicional se prepara triturando tomate, pepino, pimiento, ajo, aceite de oliva y vinagre."),
      doc("es-d6", "Sopa fría de melón", "En verano se sirve una sopa fría de melón y menta parecida al gazpacho andaluz."),
    ],
    [
      query("es-q1", "¿Qué energía renovable captan los paneles solares fotovoltaicos?", { "es-d1": 2 }),
      query("es-q2", "¿Por qué tiembla la tierra durante un terremoto?", { "es-d3": 2 }),
      query("es-q3", "¿Cómo se prepara el gazpacho andaluz tradicional?", { "es-d5": 2 }),
    ],
    [note],
  );

  slices.fr = makeSlice(
    "fr",
    "authored_diagnostic",
    "authored_diagnostic",
    "measured",
    "diagnostic",
    [
      doc("fr-d1", "Éolienne en mer", "Une éolienne en mer convertit l'énergie renouvelable du vent en électricité grâce à ses pales géantes."),
      doc("fr-d2", "Panneau solaire sur le toit", "Un panneau solaire fixé sur le toit capte la lumière du soleil pour produire de l'électricité."),
      doc("fr-d3", "Bibliothèque nationale", "La bibliothèque nationale conserve les livres anciens dans des salles climatisées à faible humidité et à température stable."),
      doc("fr-d4", "Bibliothèque municipale", "La bibliothèque municipale prête des romans récents et des bandes dessinées aux habitants du quartier."),
      doc("fr-d5", "Fondue savoyarde traditionnelle", "La fondue savoyarde traditionnelle utilise du beaufort, du comté et de l'emmental fondus avec du vin blanc."),
      doc("fr-d6", "Raclette savoyarde", "La raclette savoyarde fait fondre du fromage à table et se déguste avec des pommes de terre."),
    ],
    [
      query("fr-q1", "Quelle énergie renouvelable une éolienne en mer produit-elle ?", { "fr-d1": 2 }),
      query("fr-q2", "Comment la bibliothèque nationale conserve-t-elle les livres anciens ?", { "fr-d3": 2 }),
      query("fr-q3", "Quels fromages entrent dans la fondue savoyarde traditionnelle ?", { "fr-d5": 2 }),
    ],
    [note],
  );

  slices.pt = makeSlice(
    "pt",
    "authored_diagnostic",
    "authored_diagnostic",
    "measured",
    "diagnostic",
    [
      doc("pt-d1", "Floresta amazônica", "A floresta amazônica é o maior bioma tropical do Brasil e abriga milhões de espécies de plantas e animais."),
      doc("pt-d2", "Cerrado brasileiro", "O cerrado brasileiro é uma savana com árvores retorcidas e nasce nos planaltos do centro-oeste."),
      doc("pt-d3", "Maré alta e navegação", "A maré alta aumenta a profundidade da água e permite que navios maiores entrem no porto com segurança."),
      doc("pt-d4", "Marés baixas na praia", "Marés baixas deixam bancos de areia expostos na praia e atraem aves que procuram alimento."),
      doc("pt-d5", "Pão de queijo mineiro", "O pão de queijo mineiro usa polvilho azedo, queijo minas, ovos e leite; o polvilho dá liga à massa e garante textura elástica."),
      doc("pt-d6", "Pão de queijo congelado", "O pão de queijo congelado pode ser assado direto no forno, mas fica mais seco que a receita fresca."),
    ],
    [
      query("pt-q1", "Qual bioma brasileiro abriga a maior floresta tropical do mundo?", { "pt-d1": 2 }),
      query("pt-q2", "Como a maré alta afeta a navegação em um porto?", { "pt-d3": 2 }),
      query("pt-q3", "Qual ingrediente dá liga ao pão de queijo mineiro?", { "pt-d5": 2 }),
    ],
    [note],
  );

  slices.zh = makeSlice(
    "zh",
    "authored_diagnostic",
    "authored_diagnostic",
    "measured",
    "diagnostic",
    [
      doc("zh-d1", "太阳能电池板", "太阳能电池板利用光伏效应把阳光直接转换成电能，供家庭和工厂使用。"),
      doc("zh-d2", "太阳能热水器", "太阳能热水器吸收阳光加热水箱里的水，但不产生电能。"),
      doc("zh-d3", "长江三峡大坝", "长江三峡大坝位于中国湖北省宜昌市的三峡河段，是世界最大的水电站。"),
      doc("zh-d4", "黄河小浪底大坝", "黄河小浪底大坝位于河南省，主要用于防洪和调水调沙。"),
      doc("zh-d5", "春节贴春联", "春节时人们贴春联表达辞旧迎新和吉祥祝福，红纸黑字增添节日气氛。"),
      doc("zh-d6", "中秋节赏月", "中秋节时家人团聚赏月吃月饼，寄托思念亲人的情感。"),
    ],
    [
      query("zh-q1", "太阳能电池板如何把阳光转换成电能？", { "zh-d1": 2 }),
      query("zh-q2", "长江三峡大坝位于哪里？", { "zh-d3": 2 }),
      query("zh-q3", "春节时人们为什么要贴春联？", { "zh-d5": 2 }),
    ],
    [note],
  );

  slices.ja = makeSlice(
    "ja",
    "authored_diagnostic",
    "authored_diagnostic",
    "measured",
    "diagnostic",
    [
      doc("ja-d1", "新幹線の路線", "新幹線は日本の主要都市を結ぶ高速鉄道で、東京駅から博多駅まで運行しています。"),
      doc("ja-d2", "在来線の特急列車", "在来線の特急列車は地域の駅に停車しながら海岸沿いを走ります。"),
      doc("ja-d3", "富士山の標高", "富士山の標高は三千七百七十六メートルで、静岡県と山梨県にまたがっています。"),
      doc("ja-d4", "富士山の登山", "富士山は夏に登山客でにぎわい、山頂からご来光を眺めることができます。"),
      doc("ja-d5", "味噌汁のだし", "味噌汁のだしは昆布やかつお節から取り、豆腐やわかめを入れて仕上げます。"),
      doc("ja-d6", "味噌ラーメン", "味噌ラーメンは豚骨スープに味噌を溶かし、チャーシューをのせて食べます。"),
    ],
    [
      query("ja-q1", "新幹線はどこを走る高速鉄道ですか？", { "ja-d1": 2 }),
      query("ja-q2", "富士山の標高は何メートルですか？", { "ja-d3": 2 }),
      query("ja-q3", "味噌汁のだしは何から作られますか？", { "ja-d5": 2 }),
    ],
    [note],
  );

  slices.ko = makeSlice(
    "ko",
    "authored_diagnostic",
    "authored_diagnostic",
    "measured",
    "diagnostic",
    [
      doc("ko-d1", "제주도와 한라산", "제주도에 있는 한라산은 높이 1950미터의 휴화산으로 유네스코 생물권보전지역입니다."),
      doc("ko-d2", "제주도 해변", "제주도의 해변은 검은 현무암 모래와 맑은 바다로 관광객에게 인기가 많습니다."),
      doc("ko-d3", "한글의 창제", "한글은 조선의 세종대왕이 1443년에 만들었고 1446년에 반포한 문자입니다."),
      doc("ko-d4", "한글날 기념 행사", "한글날은 매년 10월 9일이며 세종문화회관에서 기념 행사가 열립니다."),
      doc("ko-d5", "김치 발효 채소", "김치를 담글 때 배추와 무를 소금에 절여 고춧가루, 마늘, 생강과 함께 발효시킵니다."),
      doc("ko-d6", "김치찌개", "김치찌개는 잘 익은 김치와 돼지고기를 넣고 끓인 매운 찌개입니다."),
    ],
    [
      query("ko-q1", "제주도에서 유명한 화산은 무엇인가요?", { "ko-d1": 2 }),
      query("ko-q2", "한글은 누가 언제 만들었나요?", { "ko-d3": 2 }),
      query("ko-q3", "김치를 발효시킬 때 필요한 채소는 무엇인가요?", { "ko-d5": 2 }),
    ],
    [note],
  );

  slices.ar = makeSlice(
    "ar",
    "authored_diagnostic",
    "authored_diagnostic",
    "measured",
    "diagnostic",
    [
      doc("ar-d1", "الألواح الشمسية", "تنتج الألواح الشمسية الكهرباء من ضوء الشمس عبر الخلايا الكهروضوئية، وهي طاقة متجددة نظيفة."),
      doc("ar-d2", "سخانات المياه الشمسية", "سخانات المياه الشمسية تسخن الماء بأشعة الشمس دون أن تنتج الكهرباء."),
      doc("ar-d3", "نهر النيل", "نهر النيل أطول أنهار العالم، يجري من بحيرة فيكتوريا شمالًا حتى يصب في البحر المتوسط."),
      doc("ar-d4", "نهر الأمازون", "نهر الأمازون أكبر الأنهار من حيث حجم المياه ويجري في أمريكا الجنوبية."),
      doc("ar-d5", "القهوة العربية", "تحضر القهوة العربية التقليدية بتحميص حبوب البن الخفيف وغليها مع الهيل والزعفران وتقدم مع التمر."),
      doc("ar-d6", "القهوة التركية", "القهوة التركية تطحن ناعمة وتغلى مع السكر في ركوة صغيرة وتقدم في فناجين صغيرة."),
    ],
    [
      query("ar-q1", "ما هي الطاقة المتجددة التي تنتجها الألواح الشمسية؟", { "ar-d1": 2 }),
      query("ar-q2", "ما أطول نهر في العالم وأين يجري؟", { "ar-d3": 2 }),
      query("ar-q3", "كيف تحضر القهوة العربية التقليدية؟", { "ar-d5": 2 }),
    ],
    [note],
  );

  slices.hi = makeSlice(
    "hi",
    "authored_diagnostic",
    "authored_diagnostic",
    "measured",
    "diagnostic",
    [
      doc("hi-d1", "सौर पैनल और बिजली", "सौर पैनल सूर्य के प्रकाश को विद्युत ऊर्जा में बदलते हैं और घरों तक बिजली पहुँचाते हैं।"),
      doc("hi-d2", "सौर जल हीटर", "सौर जल हीटर सूर्य की गर्मी से पानी गर्म करते हैं, पर बिजली नहीं बनाते।"),
      doc("hi-d3", "गंगा नदी का उद्गम", "गंगा नदी हिमालय में गंगोत्री ग्लेशियर से निकलती है और उत्तर भारत के मैदानों से बहती है।"),
      doc("hi-d4", "यमुना नदी", "यमुना नदी हिमालय की यमुनोत्री से निकलकर गंगा में मिलती है।"),
      doc("hi-d5", "योग और स्वास्थ्य", "योग का नियमित अभ्यास लचीलापन बढ़ाता है, तनाव घटाता है और स्वास्थ्य के लिए लाभदायक है।"),
      doc("hi-d6", "योग और व्यायाम", "व्यायाम की तुलना में योग धीमा होता है, पर श्वास और संतुलन सुधारने में मदद करता है।"),
    ],
    [
      query("hi-q1", "सौर पैनल सूर्य के प्रकाश को किस ऊर्जा में बदलते हैं?", { "hi-d1": 2 }),
      query("hi-q2", "गंगा नदी कहाँ से निकलती है?", { "hi-d3": 2 }),
      query("hi-q3", "योग का अभ्यास स्वास्थ्य के लिए कैसे लाभदायक है?", { "hi-d5": 2 }),
    ],
    [note],
  );

  slices.ru = makeSlice(
    "ru",
    "authored_diagnostic",
    "authored_diagnostic",
    "measured",
    "diagnostic",
    [
      doc("ru-d1", "Солнечные панели", "Солнечные панели преобразуют энергию солнечного света в электричество с помощью фотоэлементов."),
      doc("ru-d2", "Солнечные коллекторы", "Солнечные коллекторы нагревают воду для дома, но электричество не вырабатывают."),
      doc("ru-d3", "Река Волга", "Река Волга берёт начало на Валдайской возвышенности и впадает в Каспийское море."),
      doc("ru-d4", "Река Обь", "Река Обь протекает по Западной Сибири и впадает в Карское море."),
      doc("ru-d5", "Традиционный борщ", "Традиционный борщ варят из свёклы, капусты, картофеля, моркови и томата с говяжьим бульоном."),
      doc("ru-d6", "Щи со сметаной", "Щи готовят из капусты и щавеля на мясном бульоне и подают со сметаной."),
    ],
    [
      query("ru-q1", "Какие панели преобразуют солнечный свет в электричество?", { "ru-d1": 2 }),
      query("ru-q2", "Откуда берёт начало река Волга?", { "ru-d3": 2 }),
      query("ru-q3", "Из каких продуктов варят традиционный борщ?", { "ru-d5": 2 }),
    ],
    [note],
  );

  slices.code_switch = makeSlice(
    "code_switch",
    "authored_diagnostic",
    "authored_diagnostic",
    "measured",
    "diagnostic",
    [
      doc("cs-d1", "Hauptbahnhof train station platform", "Der Zug fährt am Hauptbahnhof von Gleis 7 ab; the train station platform is announced on the board."),
      doc("cs-d2", "Station luggage lockers", "The station has luggage lockers and a bakery; buses stop outside for easy transfers."),
      doc("cs-d4", "Paneer sandwich recipe", "Paneer sandwich recipe: toast paneer cubes with bread, butter and black pepper for a quick breakfast."),
      doc("cs-d3", "पनीर butter recipe", "पनीर butter recipe बनाएं: भूनें प्याज और टमाटर, फिर मलाई और paneer cubes डालें और धनिया से garnish करें।"),
      doc("cs-d6", "餐厅 dining room layout ideas storage", "餐厅 dining room layout ideas storage: 安装开放式置物架和香料架，并给罐子贴上标签方便烹饪。"),
      doc("cs-d5", "餐厅 dining room layout ideas", "餐厅 dining room layout ideas: 把圆桌放在窗边，加暖色吊灯并留出通道。"),
      doc("cs-d8", "Greek yogurt dessert", "Greek yogurt με μέλι and walnuts is served as a chilled dessert, not a salad."),
      doc("cs-d7", "χωριάτικη σαλάτα Greek salad", "A χωριάτικη σαλάτα Greek salad combines ripe tomatoes, cucumber, red onion, feta cheese, olives, olive oil and oregano."),
    ],
    [
      query("cs-q1", "Wo fährt der Zug ab, which train station platform is it?", { "cs-d1": 2 }),
      query("cs-q2", "पनीर butter recipe कैसे बनाएं step by step?", { "cs-d3": 2 }),
      query("cs-q3", "餐厅 dining room layout ideas 圆桌 窗边?", { "cs-d5": 2 }),
      query("cs-q4", "What ingredients go into a χωριάτικη σαλάτα Greek salad?", { "cs-d7": 2 }),
    ],
    [note, "authored mixed-script code-switching topics: EN+DE, HI+EN, ZH+EN, EN+EL(Greek)"],
  );

  const ordered = MULTILINGUAL_SLICE_IDS.map((id) => slices[id]);
  return {
    id: MULTILINGUAL_BENCHMARK_ID,
    corpusKind: "authored_diagnostic",
    complete: true,
    slices,
    splitHash: sha256Hex(canonicalJson(ordered.map((slice) => [slice.id, slice.splitHash]))),
    notes: [note],
  };
}

/* --------------------------------------------------- diagnostic reference arms */

function foldLatin(token: string): string {
  return token
    .normalize("NFD")
    .replace(/\p{M}+/gu, "")
    .toLowerCase()
    .replace(/ß/gu, "ss")
    .replace(/æ/gu, "ae")
    .replace(/œ/gu, "oe")
    .replace(/ø/gu, "o");
}

function normalizeArabic(token: string): string {
  return token
    .replace(/[\u064B-\u065F\u0670\u0640]/gu, "")
    .replace(/[أإآٱ]/gu, "ا")
    .replace(/ة/gu, "ه")
    .replace(/ى/gu, "ي")
    .replace(/^ال(?=.{3,})/u, "");
}

function pushCjkTokens(out: string[], run: string, prefix: string): void {
  const chars = [...run];
  for (const ch of chars) out.push(`${prefix}:${ch}`);
  if (chars.length >= 2) {
    for (let i = 0; i + 1 < chars.length; i += 1) {
      out.push(`${prefix}:${chars[i]}${chars[i + 1]}`);
    }
  }
}

export function tokenizeDiagnosticAsciiLatin(text: string): string[] {
  const matches = text.toLowerCase().match(/\p{Script=Latin}(?:\p{Script=Latin}|\p{M})*/gu) ?? [];
  return matches;
}

export function tokenizeDiagnosticUnicode(text: string): string[] {
  const normalized = text.normalize("NFC");
  const tokens: string[] = [];
  const patterns: Array<{ script: string; regex: RegExp }> = [
    { script: "cjk", regex: /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]+/gu },
    { script: "hangul", regex: /\p{Script=Hangul}+/gu },
    { script: "arabic", regex: /[\p{Script=Arabic}\p{M}]+/gu },
    { script: "devanagari", regex: /[\p{Script=Devanagari}\p{M}]+/gu },
    { script: "cyrillic", regex: /\p{Script=Cyrillic}+/gu },
    { script: "greek", regex: /[\p{Script=Greek}\p{M}]+/gu },
    { script: "latin", regex: /\p{Script=Latin}(?:\p{Script=Latin}|\p{M})*/gu },
  ];
  for (const { script, regex } of patterns) {
    for (const match of normalized.matchAll(regex)) {
      const raw = match[0];
      if (raw.length === 0) continue;
      if (script === "cjk") {
        pushCjkTokens(tokens, raw, "cjk");
      } else if (script === "hangul") {
        const chars = [...raw];
        tokens.push(`hangul:${raw}`);
        for (const ch of chars) tokens.push(`hangul:${ch}`);
        for (let i = 0; i + 1 < chars.length; i += 1) {
          tokens.push(`hangul:${chars[i]}${chars[i + 1]}`);
        }
      } else if (script === "arabic") {
        const folded = normalizeArabic(raw);
        if (folded.length > 0) tokens.push(`arabic:${folded}`);
      } else if (script === "devanagari") {
        tokens.push(`devanagari:${raw}`);
      } else if (script === "cyrillic") {
        const folded = raw.toLowerCase().replace(/ё/gu, "е");
        tokens.push(`cyrillic:${folded}`);
      } else if (script === "greek") {
        const folded = raw
          .normalize("NFD")
          .replace(/\p{M}+/gu, "")
          .toLowerCase();
        if (folded.length > 0) tokens.push(`greek:${folded}`);
      } else {
        const folded = foldLatin(raw);
        if (folded.length > 0) tokens.push(`latin:${folded}`);
      }
    }
  }
  return tokens;
}

function createLexicalScanArm(
  id: string,
  tokenize: (text: string) => string[],
): MultilingualArm {
  return {
    id,
    retrieve({ query, documents, topK }) {
      const queryTokens = new Set(tokenize(query.query));
      if (queryTokens.size === 0) return documents.slice(0, topK).map((d) => d.id);
      const docSets = documents.map((d) => new Set(tokenize(`${d.title} ${d.text}`)));
      const idf = new Map<string, number>();
      for (const token of queryTokens) {
        let df = 0;
        for (const set of docSets) if (set.has(token)) df += 1;
        idf.set(token, Math.log(1 + (documents.length + 1) / (df + 1)));
      }
      const scored = documents.map((d, index) => {
        let score = 0;
        const set = docSets[index] ?? new Set<string>();
        for (const token of queryTokens) {
          if (set.has(token)) score += idf.get(token) ?? 0;
        }
        return { id: d.id, score, index };
      });
      scored.sort((a, b) => b.score - a.score || a.index - b.index);
      return scored.slice(0, topK).map((entry) => entry.id);
    },
  };
}

/** Deterministic Latin-only diagnostic reference arm (baseline proxy). */
export function createDiagnosticAsciiBaselineArm(): MultilingualArm {
  return createLexicalScanArm("authored_ascii_baseline", tokenizeDiagnosticAsciiLatin);
}

/** Deterministic multi-script diagnostic reference arm (candidate proxy). */
export function createDiagnosticUnicodeCandidateArm(): MultilingualArm {
  return createLexicalScanArm("authored_unicode_candidate", tokenizeDiagnosticUnicode);
}

/**
 * Candidate arm backed by the production multilingual tokenizer: script-aware
 * exact/folded tokens, canonicalized Arabic, CJK/Kana unigrams + bigrams +
 * bounded trigrams and clean code-switch segmentation. Latency is linear in
 * text length and needs no corpus, dictionary or model.
 */
export function createCoreMultilingualCandidateArm(): MultilingualArm {
  return createLexicalScanArm("core_multilingual_candidate", (text) =>
    tokenizeMultilingual(text),
  );
}

/* ----------------------------------------------------------- scoring + gate */

export interface Spec25GateResult {
  status: "pass" | "fail" | "unmeasured";
  passed: boolean;
  macroDeltaFloor: number;
  worstLanguageFloor: number;
  macroDeltaPasses: boolean | null;
  worstLanguagePasses: boolean | null;
  missingSlices: MultilingualSliceId[];
  reasons: string[];
}

export interface Spec25GateInput {
  measuredSliceIds: readonly MultilingualSliceId[];
  macroDelta: number | null;
  worstLanguageDelta: number | null;
  worstLanguage?: MultilingualSliceId | null;
}

export function evaluateSpec25MultilingualGate(
  input: Spec25GateInput,
): Spec25GateResult {
  const measuredSet = new Set(input.measuredSliceIds);
  const missingSlices = MULTILINGUAL_SLICE_IDS.filter((id) => !measuredSet.has(id));
  const reasons: string[] = [];
  let macroDeltaPasses: boolean | null = null;
  let worstLanguagePasses: boolean | null = null;
  if (input.macroDelta !== null && Number.isFinite(input.macroDelta)) {
    macroDeltaPasses = input.macroDelta >= SPEC25_MULTILINGUAL_GATE.macroDeltaFloor;
    if (!macroDeltaPasses) {
      reasons.push(
        `macro_delta_below_floor:${round6(input.macroDelta)}<${SPEC25_MULTILINGUAL_GATE.macroDeltaFloor}`,
      );
    }
  }
  if (input.worstLanguageDelta !== null && Number.isFinite(input.worstLanguageDelta)) {
    worstLanguagePasses =
      input.worstLanguageDelta >= SPEC25_MULTILINGUAL_GATE.worstLanguageFloor;
    if (!worstLanguagePasses) {
      const worst = input.worstLanguage ?? "unknown";
      reasons.push(
        `worst_language_delta_below_floor:${worst}:${round6(input.worstLanguageDelta)}<${SPEC25_MULTILINGUAL_GATE.worstLanguageFloor}`,
      );
    }
  }
  if (missingSlices.length > 0) {
    reasons.push(`unmeasured_slices:${missingSlices.join(",")}`);
  }
  if (missingSlices.length > 0) {
    return {
      status: "unmeasured",
      passed: false,
      macroDeltaFloor: SPEC25_MULTILINGUAL_GATE.macroDeltaFloor,
      worstLanguageFloor: SPEC25_MULTILINGUAL_GATE.worstLanguageFloor,
      macroDeltaPasses,
      worstLanguagePasses,
      missingSlices,
      reasons: [...reasons, "gate requires all 12 measured slices; unmeasured is never pass"],
    };
  }
  if (macroDeltaPasses === null || worstLanguagePasses === null) {
    return {
      status: "unmeasured",
      passed: false,
      macroDeltaFloor: SPEC25_MULTILINGUAL_GATE.macroDeltaFloor,
      worstLanguageFloor: SPEC25_MULTILINGUAL_GATE.worstLanguageFloor,
      macroDeltaPasses,
      worstLanguagePasses,
      missingSlices: [],
      reasons: [...reasons, "missing_delta_measurement"],
    };
  }
  const passed = macroDeltaPasses && worstLanguagePasses;
  return {
    status: passed ? "pass" : "fail",
    passed,
    macroDeltaFloor: SPEC25_MULTILINGUAL_GATE.macroDeltaFloor,
    worstLanguageFloor: SPEC25_MULTILINGUAL_GATE.worstLanguageFloor,
    macroDeltaPasses,
    worstLanguagePasses,
    missingSlices: [],
    reasons: passed ? ["spec25_multilingual_floors_met"] : reasons,
  };
}

/* ------------------------------------------------------------- evaluation */

export interface ArmSliceEvaluation extends MultilingualSliceMetrics {
  nQueries: number;
}

export interface SliceDelta extends MultilingualSliceMetrics {
  worstMetric: "ndcgAt10";
}

export interface PerLanguageReport {
  sliceId: MultilingualSliceId;
  label: string;
  scripts: readonly string[];
  corpusKind: MultilingualCorpusKind;
  dataset: "authored_diagnostic" | ExternalMultilingualDatasetId | null;
  status: "measured" | "unmeasured";
  unmeasuredReason?: string;
  split: string;
  splitHash: string;
  nDocs: number;
  nQueries: number;
  arms: Record<string, ArmSliceEvaluation>;
  /** Deltas vs baseline arm; present only for measured slices. */
  deltasVsBaseline?: Record<string, MultilingualSliceMetrics>;
}

export interface MacroAverage extends MultilingualSliceMetrics {
  nSlices: number;
  sliceIds: MultilingualSliceId[];
}

export interface PairedBootstrapReport {
  seed: number;
  resamples: number;
  stratification: "per_slice_paired";
  slicesBootstrapped: MultilingualSliceId[];
  macroDeltaCi95: [number, number];
  worstLanguageDeltaCi95: [number, number];
  perLanguageDeltaCi95: Partial<Record<MultilingualSliceId, [number, number]>>;
}

export interface MultilingualComparison {
  baselineArm: string;
  candidateArm: string;
  macroDelta: number;
  macroDeltaRecallAt5: number;
  macroDeltaMrrAt10: number;
  worstLanguage: MultilingualSliceId | null;
  worstLanguageDelta: number | null;
  perLanguageDeltas: Partial<Record<MultilingualSliceId, SliceDelta>>;
  pairedBootstrap: PairedBootstrapReport;
  spec25Gate: Spec25GateResult;
}

export interface MultilingualEvaluationReport {
  schema: typeof MULTILINGUAL_BENCHMARK_SCHEMA;
  benchmark: typeof MULTILINGUAL_BENCHMARK_ID;
  corpusKind: "authored_diagnostic" | "official_external";
  corpusComplete: boolean;
  splitHash: string;
  sliceOrder: readonly MultilingualSliceId[];
  arms: string[];
  baselineArm: string;
  candidateArm: string;
  perLanguage: PerLanguageReport[];
  macro: {
    byArm: Record<string, MacroAverage>;
    baseline: MacroAverage;
    candidate: MacroAverage;
  };
  comparison: MultilingualComparison;
  bootstrap: { seed: number; resamples: number };
  notes: string[];
}

export interface EvaluateMultilingualOptions {
  baselineArm: string;
  candidateArm?: string;
  bootstrapSeed?: number;
  bootstrapResamples?: number;
}

interface QueryMetricRow {
  queryId: string;
  metrics: MultilingualSliceMetrics;
}

function scoreRanking(
  rankedIds: readonly string[],
  relevance: Readonly<Record<string, number>>,
  knownDocIds: ReadonlySet<string>,
): MultilingualSliceMetrics {
  const deduped: string[] = [];
  const seen = new Set<string>();
  for (const id of rankedIds) {
    if (typeof id !== "string" || !knownDocIds.has(id) || seen.has(id)) continue;
    seen.add(id);
    deduped.push(id);
  }
  const graded = sortedPositiveRelevance(relevance);
  const relevant = new Set(graded.keys());
  const ndcg = ndcgAtK(deduped, graded, MULTILINGUAL_METRIC_CUTOFFS.ndcg);
  const recall = recallAtK(deduped, relevant, MULTILINGUAL_METRIC_CUTOFFS.recall);
  const mrr = mrrAtK(deduped, relevant, MULTILINGUAL_METRIC_CUTOFFS.mrr);
  return { ndcgAt10: ndcg, recallAt5: recall, mrrAt10: mrr };
}

function meanMetrics(rows: readonly QueryMetricRow[]): MultilingualSliceMetrics {
  const ndcg = meanOf(rows.map((row) => row.metrics.ndcgAt10));
  const recall = meanOf(rows.map((row) => row.metrics.recallAt5));
  const mrr = meanOf(rows.map((row) => row.metrics.mrrAt10));
  return { ndcgAt10: ndcg, recallAt5: recall, mrrAt10: mrr };
}

function roundMetrics(metrics: MultilingualSliceMetrics): MultilingualSliceMetrics {
  return {
    ndcgAt10: round6(metrics.ndcgAt10),
    recallAt5: round6(metrics.recallAt5),
    mrrAt10: round6(metrics.mrrAt10),
  };
}

export async function evaluateMultilingualBenchmark(
  corpus: MultilingualCorpus,
  arms: readonly MultilingualArm[],
  options: EvaluateMultilingualOptions,
): Promise<MultilingualEvaluationReport> {
  if (arms.length === 0) throw new MultilingualProtocolError("at least one arm is required");
  const armIds = arms.map((arm) => arm.id);
  if (new Set(armIds).size !== armIds.length) {
    throw new MultilingualProtocolError("duplicate arm ids");
  }
  const baseline = arms.find((arm) => arm.id === options.baselineArm);
  if (!baseline) {
    throw new MultilingualProtocolError(`baseline arm "${options.baselineArm}" not found`);
  }
  let candidateArmId = options.candidateArm;
  if (candidateArmId === undefined) {
    const others = armIds.filter((id) => id !== baseline.id);
    if (others.length !== 1) {
      throw new MultilingualProtocolError(
        "candidateArm is required when there is not exactly one non-baseline arm",
      );
    }
    candidateArmId = others[0];
  }
  const candidate = arms.find((arm) => arm.id === candidateArmId);
  if (!candidate) {
    throw new MultilingualProtocolError(`candidate arm "${candidateArmId}" not found`);
  }
  if (candidate.id === baseline.id) {
    throw new MultilingualProtocolError("candidate arm must differ from baseline arm");
  }
  const seed = options.bootstrapSeed ?? MULTILINGUAL_DEFAULT_SEED;
  const resamples = options.bootstrapResamples ?? MULTILINGUAL_DEFAULT_RESAMPLES;
  if (!Number.isInteger(seed)) throw new MultilingualProtocolError("bootstrapSeed must be an integer");
  if (!Number.isInteger(resamples) || resamples < 1) {
    throw new MultilingualProtocolError("bootstrapResamples must be a positive integer");
  }

  const perLanguage: PerLanguageReport[] = [];
  const perLanguageRows = new Map<
    MultilingualSliceId,
    { baseline: QueryMetricRow[]; candidate: QueryMetricRow[] }
  >();
  const armSliceAggregates = new Map<string, Map<MultilingualSliceId, ArmSliceEvaluation>>();
  const armSliceRaw = new Map<string, Map<MultilingualSliceId, MultilingualSliceMetrics>>();
  for (const arm of arms) {
    armSliceAggregates.set(arm.id, new Map());
    armSliceRaw.set(arm.id, new Map());
  }

  for (const sliceId of MULTILINGUAL_SLICE_IDS) {
    const slice = corpus.slices[sliceId];
    if (!slice) throw new MultilingualProtocolError(`corpus missing slice "${sliceId}"`);
    if (slice.status === "unmeasured") {
      perLanguage.push({
        sliceId,
        label: slice.label,
        scripts: slice.scripts,
        corpusKind: slice.corpusKind,
        dataset: slice.dataset,
        status: "unmeasured",
        ...(slice.unmeasuredReason ? { unmeasuredReason: slice.unmeasuredReason } : {}),
        split: slice.split,
        splitHash: slice.splitHash,
        nDocs: 0,
        nQueries: 0,
        arms: {},
      });
      continue;
    }
    const knownDocIds = new Set(slice.docs.map((d) => d.id));
    const documents = Object.freeze(
      slice.docs.map((d) => Object.freeze({ id: d.id, title: d.title, text: d.text })),
    );
    const armMetrics: Record<string, ArmSliceEvaluation> = {};
    const rowsByArm = new Map<string, QueryMetricRow[]>();
    for (const arm of arms) {
      const rows: QueryMetricRow[] = [];
      for (const q of slice.queries) {
        const request = Object.freeze({
          sliceId,
          query: Object.freeze({ id: q.id, query: q.query }),
          documents,
          topK: MULTILINGUAL_METRIC_CUTOFFS.ndcg,
        });
        let ranked: readonly string[];
        try {
          ranked = await arm.retrieve(request);
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          throw new MultilingualProtocolError(
            `arm "${arm.id}" failed on ${sliceId}/${q.id}: ${message}`,
          );
        }
        if (!Array.isArray(ranked)) {
          throw new MultilingualProtocolError(
            `arm "${arm.id}" returned a non-array ranking on ${sliceId}/${q.id}`,
          );
        }
        rows.push({ queryId: q.id, metrics: scoreRanking(ranked, q.relevance, knownDocIds) });
      }
      rowsByArm.set(arm.id, rows);
      const aggregate = meanMetrics(rows);
      armMetrics[arm.id] = { ...roundMetrics(aggregate), nQueries: rows.length };
      armSliceAggregates.get(arm.id)?.set(sliceId, {
        ...roundMetrics(aggregate),
        nQueries: rows.length,
      });
      armSliceRaw.get(arm.id)?.set(sliceId, aggregate);
    }
    const deltas: Record<string, MultilingualSliceMetrics> = {};
    const baseAggregate = armSliceRaw.get(baseline.id)?.get(sliceId);
    for (const arm of arms) {
      if (arm.id === baseline.id) continue;
      const agg = armSliceRaw.get(arm.id)?.get(sliceId);
      if (!agg || !baseAggregate) continue;
      deltas[arm.id] = {
        ndcgAt10: round6(agg.ndcgAt10 - baseAggregate.ndcgAt10),
        recallAt5: round6(agg.recallAt5 - baseAggregate.recallAt5),
        mrrAt10: round6(agg.mrrAt10 - baseAggregate.mrrAt10),
      };
    }
    perLanguage.push({
      sliceId,
      label: slice.label,
      scripts: slice.scripts,
      corpusKind: slice.corpusKind,
      dataset: slice.dataset,
      status: "measured",
      split: slice.split,
      splitHash: slice.splitHash,
      nDocs: slice.docs.length,
      nQueries: slice.queries.length,
      arms: armMetrics,
      deltasVsBaseline: deltas,
    });
    const baseRows = rowsByArm.get(baseline.id) ?? [];
    const candRows = rowsByArm.get(candidate.id) ?? [];
    perLanguageRows.set(sliceId, { baseline: baseRows, candidate: candRows });
  }

  // Equal-weight macro averages across measured slices, per arm.
  const macroByArm: Record<string, MacroAverage> = {};
  for (const arm of arms) {
    const measuredSlices = MULTILINGUAL_SLICE_IDS.filter(
      (sliceId) => perLanguageRows.has(sliceId),
    );
    const metricRows = measuredSlices.map((sliceId) => {
      const agg = armSliceAggregates.get(arm.id)?.get(sliceId);
      return agg ?? { ndcgAt10: 0, recallAt5: 0, mrrAt10: 0, nQueries: 0 };
    });
    macroByArm[arm.id] = {
      ndcgAt10: round6(meanOf(metricRows.map((row) => row.ndcgAt10))),
      recallAt5: round6(meanOf(metricRows.map((row) => row.recallAt5))),
      mrrAt10: round6(meanOf(metricRows.map((row) => row.mrrAt10))),
      nSlices: measuredSlices.length,
      sliceIds: measuredSlices,
    };
  }

  const measuredSliceIds = MULTILINGUAL_SLICE_IDS.filter((id) => perLanguageRows.has(id));
  const measuredBaseMacro = macroByArm[baseline.id]!;
  const measuredCandMacro = macroByArm[candidate.id]!;

  // Raw (unrounded) per-slice deltas for gate + bootstrap.
  const rawDeltas = new Map<MultilingualSliceId, MultilingualSliceMetrics>();
  for (const sliceId of measuredSliceIds) {
    const rows = perLanguageRows.get(sliceId);
    if (!rows) continue;
    const base = meanMetrics(rows.baseline);
    const cand = meanMetrics(rows.candidate);
    rawDeltas.set(sliceId, {
      ndcgAt10: cand.ndcgAt10 - base.ndcgAt10,
      recallAt5: cand.recallAt5 - base.recallAt5,
      mrrAt10: cand.mrrAt10 - base.mrrAt10,
    });
  }
  const rawMacroDelta: MultilingualSliceMetrics = {
    ndcgAt10: meanOf(measuredSliceIds.map((id) => rawDeltas.get(id)?.ndcgAt10 ?? 0)),
    recallAt5: meanOf(measuredSliceIds.map((id) => rawDeltas.get(id)?.recallAt5 ?? 0)),
    mrrAt10: meanOf(measuredSliceIds.map((id) => rawDeltas.get(id)?.mrrAt10 ?? 0)),
  };

  let worstLanguage: MultilingualSliceId | null = null;
  let worstLanguageDelta: number | null = null;
  for (const sliceId of measuredSliceIds) {
    const delta = rawDeltas.get(sliceId)?.ndcgAt10 ?? 0;
    if (worstLanguageDelta === null || delta < worstLanguageDelta) {
      worstLanguage = sliceId;
      worstLanguageDelta = delta;
    }
  }

  // Stratified paired bootstrap: resample matched queries within each slice.
  const rng = mulberry32(seed);
  const perSliceNdcgDeltas = new Map<MultilingualSliceId, number[]>();
  for (const sliceId of measuredSliceIds) {
    const rows = perLanguageRows.get(sliceId);
    if (!rows) continue;
    const byQuery = new Map<string, number>();
    for (const row of rows.candidate) byQuery.set(row.queryId, row.metrics.ndcgAt10);
    const deltas = rows.baseline.map(
      (row) => (byQuery.get(row.queryId) ?? 0) - row.metrics.ndcgAt10,
    );
    perSliceNdcgDeltas.set(sliceId, deltas);
  }
  const macroSamples = new Array<number>(resamples);
  const worstSamples = new Array<number>(resamples);
  const perSliceSamples = new Map<MultilingualSliceId, number[]>();
  for (const sliceId of measuredSliceIds) {
    perSliceSamples.set(sliceId, new Array<number>(resamples));
  }
  const canBootstrap = measuredSliceIds.length > 0;
  if (canBootstrap) {
    for (let r = 0; r < resamples; r += 1) {
      let macroSum = 0;
      let worstReplicate = Number.POSITIVE_INFINITY;
      for (const sliceId of measuredSliceIds) {
        const deltas = perSliceNdcgDeltas.get(sliceId) ?? [];
        const n = deltas.length;
        let sliceSum = 0;
        if (n > 0) {
          for (let i = 0; i < n; i += 1) {
            const index = Math.min(n - 1, Math.floor(rng() * n));
            sliceSum += deltas[index] ?? 0;
          }
          sliceSum /= n;
        }
        perSliceSamples.get(sliceId)![r] = sliceSum;
        macroSum += sliceSum;
        if (sliceSum < worstReplicate) worstReplicate = sliceSum;
      }
      macroSamples[r] = macroSum / measuredSliceIds.length;
      worstSamples[r] = Number.isFinite(worstReplicate) ? worstReplicate : 0;
    }
  } else {
    macroSamples.fill(0);
    worstSamples.fill(0);
  }
  const quantileCi = (values: number[]): [number, number] => {
    const sorted = [...values].sort((a, b) => a - b);
    return [round6(quantileSorted(sorted, 0.025)), round6(quantileSorted(sorted, 0.975))];
  };
  const perLanguageDeltaCi95: Partial<Record<MultilingualSliceId, [number, number]>> = {};
  for (const sliceId of measuredSliceIds) {
    perLanguageDeltaCi95[sliceId] = quantileCi(perSliceSamples.get(sliceId) ?? [0]);
  }
  const pairedBootstrap: PairedBootstrapReport = {
    seed,
    resamples,
    stratification: "per_slice_paired",
    slicesBootstrapped: measuredSliceIds,
    macroDeltaCi95: quantileCi(macroSamples),
    worstLanguageDeltaCi95: quantileCi(worstSamples),
    perLanguageDeltaCi95,
  };

  const perLanguageDeltas: Partial<Record<MultilingualSliceId, SliceDelta>> = {};
  for (const sliceId of measuredSliceIds) {
    const delta = rawDeltas.get(sliceId);
    if (!delta) continue;
    perLanguageDeltas[sliceId] = {
      ndcgAt10: round6(delta.ndcgAt10),
      recallAt5: round6(delta.recallAt5),
      mrrAt10: round6(delta.mrrAt10),
      worstMetric: "ndcgAt10",
    };
  }
  const spec25Gate = evaluateSpec25MultilingualGate({
    measuredSliceIds,
    macroDelta: measuredSliceIds.length > 0 ? rawMacroDelta.ndcgAt10 : null,
    worstLanguageDelta,
    worstLanguage,
  });

  const comparison: MultilingualComparison = {
    baselineArm: baseline.id,
    candidateArm: candidate.id,
    macroDelta: measuredSliceIds.length > 0 ? round6(rawMacroDelta.ndcgAt10) : 0,
    macroDeltaRecallAt5: measuredSliceIds.length > 0 ? round6(rawMacroDelta.recallAt5) : 0,
    macroDeltaMrrAt10: measuredSliceIds.length > 0 ? round6(rawMacroDelta.mrrAt10) : 0,
    worstLanguage,
    worstLanguageDelta: worstLanguageDelta === null ? null : round6(worstLanguageDelta),
    perLanguageDeltas,
    pairedBootstrap,
    spec25Gate,
  };

  const measuredCount = measuredSliceIds.length;
  return {
    schema: MULTILINGUAL_BENCHMARK_SCHEMA,
    benchmark: MULTILINGUAL_BENCHMARK_ID,
    corpusKind: corpus.corpusKind,
    corpusComplete: measuredCount === MULTILINGUAL_SLICE_IDS.length,
    splitHash: corpus.splitHash,
    sliceOrder: [...MULTILINGUAL_SLICE_IDS],
    arms: armIds,
    baselineArm: baseline.id,
    candidateArm: candidate.id,
    perLanguage,
    macro: {
      byArm: macroByArm,
      baseline: measuredBaseMacro,
      candidate: measuredCandMacro,
    },
    comparison,
    bootstrap: { seed, resamples },
    notes: [
      ...corpus.notes,
      `macro averages are equal-weight across ${measuredCount}/12 measured slices`,
      "worstLanguageDelta and the Spec 25 gate use nDCG@10",
    ],
  };
}

if (import.meta.main) {
  const corpus = createAuthoredDiagnosticCorpus();
  const baseline = createDiagnosticAsciiBaselineArm();
  const candidate = createCoreMultilingualCandidateArm();
  const report = await evaluateMultilingualBenchmark(corpus, [baseline, candidate], {
    baselineArm: baseline.id,
    candidateArm: candidate.id,
  });
  console.log(JSON.stringify(report, null, 2));
}
