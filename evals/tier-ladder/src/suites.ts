/**
 * Frozen, deterministic evaluation slices for the four-tier Cortex v2 ladder.
 *
 * Every suite is built from a **deterministic frozen slice** so a Tier A number
 * and a Tier D number are measured on identical documents and identical
 * questions. Three suites load the official upstream datasets already present in
 * the shared benchmark cache (`~/.local/state/cortex-bench-cache`, override with
 * `CORTEX_BENCH_CACHE_DIR`); two are authored in this file because no small
 * public slice exists for them:
 *
 *   1. `musique_2wiki`         MuSiQue-Ans + 2WikiMultiHopQA multi-hop slices
 *   2. `beir_scifact`          BEIR SciFact queries + gold + hard-BM25 negatives
 *   3. `longmemeval`           LongMemEval oracle multi-session memory items
 *   4. `crosslingual_semantic` authored EN↔DE / conceptual-paraphrase slice
 *   5. `graphrag_governance`   authored 36-document multi-community slice with a
 *                              retraction cascade and contested claims
 *
 * No URL, IP or key is ever written to a slice: evidence source URIs use the
 * `evalsuite://<suite>/...` scheme. Split selection is the shared
 * `deterministicSplit()` bucket rule, so the same `--scale` always yields the
 * same split hash on any machine.
 */

import { readFile } from "node:fs/promises";
import { join } from "node:path";

import { resolveCacheDir } from "../../benchmarks/src/fetch.ts";
import { computeSplitHash, deterministicSplit } from "../../benchmarks/src/metrics.ts";

/* ------------------------------------------------------------------ types */

export type SuiteId =
  | "musique_2wiki"
  | "beir_scifact"
  | "longmemeval"
  | "crosslingual_semantic"
  | "graphrag_governance";

export type Scale = "quick" | "standard" | "full";

export const SUITE_ORDER: readonly SuiteId[] = [
  "musique_2wiki",
  "beir_scifact",
  "longmemeval",
  "crosslingual_semantic",
  "graphrag_governance",
] as const;

export interface SuiteDocument {
  id: string;
  title: string;
  text: string;
  /** Optional community/theme label used by the governance suite. */
  theme?: string;
}

export interface SuiteQuery {
  id: string;
  query: string;
  /** docId -> graded relevance (1 = relevant, 2 = highly relevant). */
  relevance: Record<string, number>;
  /** Documents that must all appear inside the top-k for "all-support". */
  required?: string[];
  /** Token(s) that MUST NOT be returned after the retraction cascade. */
  forbiddenTokens?: string[];
  /** Documents retracted by `forget()` before the query runs. */
  forgottenDocIds?: string[];
  /** Contested pairs: both sides should survive in the top-k. */
  contestedDocs?: string[];
  /** Theme(s) a global-sensemaking answer should cover. */
  themes?: string[];
  /** Ignore the corpus for this query: an honest abstention is correct. */
  abstain?: boolean;
}

export interface SuiteSlice {
  id: SuiteId;
  label: string;
  description: string;
  primaryMetric: string;
  docs: SuiteDocument[];
  queries: SuiteQuery[];
  /** Where the slice came from: the shared cache or the authored fallback. */
  source: "cache" | "authored";
  /** sha256 over the frozen doc+query ids — the reproducibility receipt. */
  splitHash: string;
  /** Documents to retract after ingest, before queries (governance only). */
  retract?: Array<{ docId: string; reason: string }>;
  /** Human-readable notes shown in the report. */
  notes: string[];
}

export interface LoadSuiteOptions {
  scale?: Scale;
  cacheDir?: string;
  /** Fail instead of falling back to a tiny authored slice when cache files are missing. */
  strictCache?: boolean;
}

/* ------------------------------------------------------------- scale table */

export const SCALE_QUOTAS: Record<Scale, Record<SuiteId, number>> = {
  // Hermetic CI: small enough that the whole 4-tier ladder finishes in ~2 s.
  quick: { musique_2wiki: 3, beir_scifact: 4, longmemeval: 3, crosslingual_semantic: 4, graphrag_governance: 6 },
  // Default: end-to-end on a local GPU box in a few minutes.
  standard: { musique_2wiki: 40, beir_scifact: 60, longmemeval: 40, crosslingual_semantic: 30, graphrag_governance: 30 },
  full: { musique_2wiki: 120, beir_scifact: 180, longmemeval: 120, crosslingual_semantic: 30, graphrag_governance: 30 },
};

/** Max evidence documents per suite that the ingest budget allows. */
const DOC_BUDGET: Record<Scale, number> = {
  quick: 260,
  standard: 1_400,
  full: 8_000,
};

/* ---------------------------------------------------------------- helpers */

const fileCache = new Map<string, unknown>();

async function readJsonCached<T>(path: string): Promise<T> {
  const cached = fileCache.get(path);
  if (cached !== undefined) return cached as T;
  const parsed = JSON.parse(await readFile(path, "utf8")) as T;
  fileCache.set(path, parsed);
  return parsed;
}

async function readJsonlCached<T>(path: string): Promise<T[]> {
  const cached = fileCache.get(path);
  if (cached !== undefined) return cached as T[];
  const raw = await readFile(path, "utf8");
  const rows: T[] = [];
  for (const line of raw.split("\n")) {
    const trimmed = line.trim();
    if (trimmed.length === 0) continue;
    rows.push(JSON.parse(trimmed) as T);
  }
  fileCache.set(path, rows);
  return rows;
}

function stableSort<T>(rows: readonly T[], key: (row: T) => string): T[] {
  return [...rows].sort((a, b) => {
    const left = key(a);
    const right = key(b);
    if (left === right) return 0;
    return left < right ? -1 : 1;
  });
}

/** Keep only the deterministic `test` bucket (indices 2,3,4 of every 5). */
function frozenTestRows<T>(rows: readonly T[], key: (row: T) => string, limit: number): T[] {
  const selected = stableSort(rows, key).filter((_, index) => deterministicSplit(index) === "test");
  return selected.slice(0, Math.max(0, limit));
}

function splitHashOf(docs: SuiteDocument[], queries: SuiteQuery[]): string {
  return computeSplitHash([
    ...docs.map((doc) => `d:${doc.id}`),
    ...queries.map((query) => `q:${query.id}`),
  ]);
}

function normalizeKey(value: string): string {
  return value
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, "-")
    .replace(/^-+|-+$/gu, "")
    .slice(0, 80);
}

function sourceUri(suite: SuiteId, docId: string): string {
  return `evalsuite://${suite}/${docId}`;
}

export function documentSourceUri(suite: SuiteId, docId: string): string {
  return sourceUri(suite, docId);
}

function dedupeDocs(docs: SuiteDocument[]): SuiteDocument[] {
  const byId = new Map<string, SuiteDocument>();
  for (const doc of docs) {
    if (!byId.has(doc.id)) byId.set(doc.id, doc);
  }
  return [...byId.values()];
}

function clampDocBudget(docs: SuiteDocument[], scale: Scale): SuiteDocument[] {
  const budget = DOC_BUDGET[scale];
  return docs.length <= budget ? docs : docs.slice(0, budget);
}

/* -------------------------------------------------- 1. MuSiQue + 2WikiQA */

interface MusiqueParagraph {
  idx: number;
  title: string;
  paragraph_text: string;
  is_supporting: boolean;
}

interface MusiqueRow {
  id: string;
  question: string;
  answer: string;
  paragraphs: MusiqueParagraph[];
  answerable?: boolean;
}

interface TwoWikiRow {
  row: {
    _id: string;
    type: string;
    question: string;
    context: Array<[string, string[]]>;
    supporting_facts: Array<[string, number]>;
    answer: string;
  };
}

interface TwoWikiFile {
  rows: TwoWikiRow[];
}

async function loadMusiqueSlice(
  cacheDir: string,
  quota: number,
  scale: Scale,
  strict: boolean,
): Promise<SuiteSlice> {
  const docs: SuiteDocument[] = [];
  const queries: SuiteQuery[] = [];
  const notes: string[] = [];
  let source: SuiteSlice["source"] = "cache";
  const musiqueQuota = Math.max(1, Math.floor(quota / 2));
  const twoWikiQuota = Math.max(0, quota - musiqueQuota);

  try {
    const rows = await readJsonlCached<MusiqueRow>(
      join(cacheDir, "musique_ans_v1.0_dev.jsonl"),
    );
    const answerable = rows.filter((row) => row.answerable !== false);
    for (const row of frozenTestRows(answerable, (item) => item.id, musiqueQuota)) {
      const supporting: string[] = [];
      for (const paragraph of row.paragraphs) {
        const id = `mq:${row.id}:p${paragraph.idx}`;
        docs.push({
          id,
          title: paragraph.title,
          text: paragraph.paragraph_text,
          theme: "musique",
        });
        if (paragraph.is_supporting) supporting.push(id);
      }
      if (supporting.length === 0) continue;
      queries.push({
        id: `q:mq:${row.id}`,
        query: row.question,
        relevance: Object.fromEntries(supporting.map((id) => [id, 2])),
        required: supporting,
      });
    }
    notes.push(`MuSiQue-Ans: ${queries.length} frozen multi-hop questions (2–4 hop).`);
  } catch (error) {
    if (strict) throw error;
    source = "authored";
    notes.push("MuSiQue cache file missing — authored multi-hop fallback used.");
    const fallback = FALLBACK_MULTIHOP.slice(0, musiqueQuota);
    for (const item of fallback) {
      for (const [index, paragraph] of item.paragraphs.entries()) {
        docs.push({ id: `mq:fallback:${item.id}:p${index}`, title: paragraph.title, text: paragraph.text, theme: "musique" });
      }
      queries.push({
        id: `q:mq:fallback:${item.id}`,
        query: item.question,
        relevance: Object.fromEntries(item.supporting.map((index) => [`mq:fallback:${item.id}:p${index}`, 2])),
        required: item.supporting.map((index) => `mq:fallback:${item.id}:p${index}`),
      });
    }
  }

  if (twoWikiQuota > 0) {
    const musiqueQuestions = queries.length;
    try {
      const file = await readJsonCached<TwoWikiFile>(join(cacheDir, "2wiki_val_100.json"));
      const rows = (file.rows ?? []).map((entry) => entry.row).filter(Boolean);
      for (const row of frozenTestRows(rows, (item) => item._id, twoWikiQuota)) {
        const supportTitles = new Set((row.supporting_facts ?? []).map((fact) => String(fact[0]).toLowerCase()));
        const supporting: string[] = [];
        for (const [title, sentences] of row.context ?? []) {
          const id = `wq:${row._id}:${normalizeKey(title)}`;
          const text = (sentences ?? []).join(" ");
          if (text.trim().length === 0) continue;
          docs.push({ id, title: String(title), text, theme: "2wiki" });
          if (supportTitles.has(String(title).toLowerCase())) supporting.push(id);
        }
        if (supporting.length === 0) continue;
        queries.push({
          id: `q:wq:${row._id}`,
          query: row.question,
          relevance: Object.fromEntries(supporting.map((id) => [id, 2])),
          required: supporting,
        });
      }
      notes.push(`2WikiMultiHopQA: ${queries.length - musiqueQuestions} cross-document questions.`);
    } catch (error) {
      if (strict) throw error;
      notes.push("2WikiMultiHopQA cache file missing — MuSiQue answers the slice alone.");
    }
  }

  const deduped = clampDocBudget(dedupeDocs(docs), scale);
  const keptDocIds = new Set(deduped.map((doc) => doc.id));
  const keptQueries = queries
    .map((query) => ({
      ...query,
      relevance: Object.fromEntries(
        Object.entries(query.relevance).filter(([id]) => keptDocIds.has(id)),
      ),
      required: (query.required ?? []).filter((id) => keptDocIds.has(id)),
    }))
    .filter((query) => Object.keys(query.relevance).length > 0);

  return {
    id: "musique_2wiki",
    label: "Multi-Hop KG Reasoning (MuSiQue + 2WikiMultiHopQA)",
    description:
      "2–4 hop questions over distractor + supporting paragraphs; supporting-passage recall and ranked nDCG.",
    primaryMetric: "0.5 * SupportRecall@5 + 0.5 * nDCG@10",
    docs: deduped,
    queries: keptQueries,
    source,
    splitHash: splitHashOf(deduped, keptQueries),
    notes,
  };
}

/* --------------------------------------------------- 2. BEIR SciFact */

interface ScifactCorpusRow {
  _id: string;
  title: string;
  text: string;
}
interface ScifactQueryRow {
  _id: string;
  text: string;
}

interface TokenizedDoc {
  id: string;
  title: string;
  text: string;
  tokens: string[];
}

const tokenCache = new Map<string, Promise<TokenizedDoc[]>>();

const ENGLISH_STOPWORDS = new Set([
  "a","an","and","are","as","at","be","been","but","by","can","could","did","do","does","for",
  "from","had","has","have","he","her","his","how","i","if","in","into","is","it","its","may",
  "not","of","on","or","our","than","that","the","their","them","then","there","these","they",
  "this","to","was","we","were","what","when","where","which","who","why","will","with","would",
  "you","your","should","about","after","before","between","during","over","under","also","any",
  "all","each","more","most","some","such","only","own","same","so","too","very","just","one",
  "der","die","das","den","dem","des","ein","eine","einer","und","oder","aber","ist","sind",
  "war","waren","wird","werden","hat","haben","nicht","mit","von","zu","zum","zur","für","auf",
  "aus","bei","nach","über","unter","wie","was","wer","wo","wann","warum","sich","auch","nur",
]);

function isStopword(token: string): boolean {
  return token.length < 2 || ENGLISH_STOPWORDS.has(token);
}

/** Light deterministic stemmer: enough to collapse English/German inflections. */
function stem(token: string): string {
  let value = token.normalize("NFKC").toLowerCase();
  for (const suffix of ["ungen", "ung", "isch", "lich", "keit", "heiten", "heit", "enden", "ende", "ten", "tes", "tem", "en", "er", "es", "ed", "ing", "ly", "s"]) {
    if (value.length > suffix.length + 2 && value.endsWith(suffix)) {
      value = value.slice(0, -suffix.length);
      break;
    }
  }
  return value;
}

function tokenizeForSearch(text: string): string[] {
  const raw = text.normalize("NFKC").toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
  const tokens: string[] = [];
  for (const token of raw) {
    if (isStopword(token)) continue;
    tokens.push(stem(token));
  }
  return tokens;
}

function scifactTokens(cacheDir: string): Promise<TokenizedDoc[]> {
  const key = join(cacheDir, "scifact");
  const cached = tokenCache.get(key);
  if (cached) return cached;
  const promise = (async () => {
    const rows = await readJsonlCached<ScifactCorpusRow>(join(key, "corpus.jsonl"));
    return rows.map((row) => ({
      id: String(row._id),
      title: row.title ?? "",
      text: row.text ?? "",
      tokens: tokenizeForSearch(`${row.title ?? ""} ${row.text ?? ""}`),
    }));
  })();
  tokenCache.set(key, promise);
  return promise;
}

/** Cheap lexical ranking for `--scale quick`: distinct query-token overlap, shorter first. */
function quickLexicalRank(
  lowerText: Map<string, string>,
  queryTokens: string[],
  exclude: Set<string>,
): string[] {
  const unique = [...new Set(queryTokens)];
  const rows: Array<{ id: string; hits: number; length: number }> = [];
  for (const [id, text] of lowerText) {
    if (exclude.has(id)) continue;
    let hits = 0;
    for (const token of unique) if (text.includes(token)) hits += 1;
    if (hits > 0) rows.push({ id, hits, length: text.length });
  }
  rows.sort((left, right) => right.hits - left.hits || left.length - right.length || (left.id < right.id ? -1 : 1));
  return rows.map((row) => row.id);
}

interface Bm25Index {
  docs: TokenizedDoc[];
  idf: Map<string, number>;
  avgdl: number;
}

function buildBm25(docs: TokenizedDoc[]): Bm25Index {
  const df = new Map<string, number>();
  let totalLength = 0;
  for (const doc of docs) {
    totalLength += doc.tokens.length;
    for (const token of new Set(doc.tokens)) df.set(token, (df.get(token) ?? 0) + 1);
  }
  const idf = new Map<string, number>();
  const documentCount = docs.length;
  for (const [token, frequency] of df) {
    idf.set(token, Math.log(1 + (documentCount - frequency + 0.5) / (frequency + 0.5)));
  }
  return { docs, idf, avgdl: documentCount === 0 ? 0 : totalLength / documentCount };
}

function bm25Scores(index: Bm25Index, queryTokens: string[]): Array<{ id: string; score: number }> {
  const k1 = 1.2;
  const b = 0.75;
  const unique = [...new Set(queryTokens)];
  const scored: Array<{ id: string; score: number }> = [];
  for (const doc of index.docs) {
    const counts = new Map<string, number>();
    for (const token of doc.tokens) counts.set(token, (counts.get(token) ?? 0) + 1);
    let score = 0;
    for (const token of unique) {
      const frequency = counts.get(token) ?? 0;
      if (frequency === 0) continue;
      const idf = index.idf.get(token) ?? 0;
      score += idf * ((frequency * (k1 + 1)) / (frequency + k1 * (1 - b + (b * doc.tokens.length) / index.avgdl)));
    }
    if (score > 0) scored.push({ id: doc.id, score });
  }
  scored.sort((left, right) => right.score - left.score || (left.id < right.id ? -1 : 1));
  return scored;
}

async function loadScifactSlice(
  cacheDir: string,
  quota: number,
  scale: Scale,
  strict: boolean,
): Promise<SuiteSlice> {
  const base = join(cacheDir, "scifact");
  try {
    const [corpus, queryRows, qrelsRaw] = await Promise.all([
      readJsonlCached<ScifactCorpusRow>(join(base, "corpus.jsonl")),
      readJsonlCached<ScifactQueryRow>(join(base, "queries.jsonl")),
      readFile(join(base, "qrels", "test.tsv"), "utf8"),
    ]);
    const byQueryId = new Map<string, string[]>();
    for (const line of qrelsRaw.split("\n")) {
      const parts = line.trim().split(/\s+/);
      if (parts.length < 3 || parts[0] === "query-id") continue;
      const queryId = parts[0];
      const corpusId = parts[1];
      const grade = Number(parts[2] ?? "0");
      if (!queryId || !corpusId || !Number.isFinite(grade) || grade <= 0) continue;
      const list = byQueryId.get(queryId) ?? [];
      list.push(corpusId);
      byQueryId.set(queryId, list);
    }
    const queryText = new Map(queryRows.map((row) => [String(row._id), row.text]));
    const eligible = [...byQueryId.keys()]
      .filter((id) => queryText.get(id) !== undefined)
      .map((id) => ({ id, text: queryText.get(id) as string, gold: byQueryId.get(id) as string[] }));
    const selected = frozenTestRows(
      eligible,
      (row) => row.id.padStart(8, "0"),
      quota,
    );

    const corpusById = new Map(corpus.map((row) => [String(row._id), row]));
    const keep = new Set<string>();
    for (const row of selected) for (const id of row.gold) if (corpusById.has(id)) keep.add(id);

    const queries: SuiteQuery[] = [];
    if (scale === "full") {
      for (const row of selected) {
        const relevance: Record<string, number> = {};
        for (const id of row.gold) if (corpusById.has(id)) relevance[`sf:${id}`] = 2;
        if (Object.keys(relevance).length === 0) continue;
        queries.push({
          id: `q:sf:${row.id}`,
          query: row.text,
          relevance,
          required: Object.keys(relevance),
        });
      }
      for (const row of corpus) {
        keep.add(String(row._id));
      }
    } else {
      // Hard negatives: per query, the non-gold abstracts a lexical retriever
      // ranks highest are exactly the ones a reranker must defeat. `quick` skips
      // full-corpus tokenization (hermetic budget) and ranks by raw term overlap.
      const perQueryNegatives = scale === "quick" ? 4 : 8;
      const index = scale === "quick" ? undefined : buildBm25(await scifactTokens(cacheDir));
      const lowerText = scale === "quick" ? new Map(corpus.map((row) => [String(row._id), `${row.title ?? ""} ${row.text ?? ""}`.toLowerCase()])) : undefined;
      for (const row of selected) {
        const relevance: Record<string, number> = {};
        for (const id of row.gold) if (corpusById.has(id)) relevance[`sf:${id}`] = 2;
        if (Object.keys(relevance).length === 0) continue;
        const gold = new Set(row.gold.map((id) => String(id)));
        const queryTokens = tokenizeForSearch(row.text);
        const ranked = index
          ? bm25Scores(index, queryTokens).map((hit) => hit.id)
          : quickLexicalRank(lowerText ?? new Map(), queryTokens, gold);
        let added = 0;
        for (const hit of ranked) {
          if (added >= perQueryNegatives) break;
          if (gold.has(hit) || keep.size >= DOC_BUDGET[scale]) continue;
          keep.add(hit);
          added += 1;
        }
        queries.push({
          id: `q:sf:${row.id}`,
          query: row.text,
          relevance,
          required: Object.keys(relevance),
        });
      }
    }

    let docs: SuiteDocument[] = [...keep]
      .map((id) => corpusById.get(id))
      .filter((row): row is ScifactCorpusRow => row !== undefined)
      .map((row) => ({
        id: `sf:${row._id}`,
        title: row.title ?? "",
        text: row.text ?? "",
        theme: "scifact",
      }));
    docs = clampDocBudget(stableSort(docs, (doc) => doc.id), scale);
    const keptIds = new Set(docs.map((doc) => doc.id));
    const finalQueries = queries
      .map((query) => ({
        ...query,
        relevance: Object.fromEntries(Object.entries(query.relevance).filter(([id]) => keptIds.has(id))),
      }))
      .filter((query) => Object.keys(query.relevance).length > 0);
    for (const query of finalQueries) query.required = Object.keys(query.relevance);

    return {
      id: "beir_scifact",
      label: "Dense Scientific Retrieval (BEIR SciFact)",
      description:
        "Official BEIR SciFact test queries over scientific abstracts including every gold abstract and hard-BM25 distractor abstracts.",
      primaryMetric: "nDCG@10",
      docs,
      queries: finalQueries,
      source: "cache",
      splitHash: splitHashOf(docs, finalQueries),
      notes: [
        `${docs.length} abstracts (${finalQueries.length} frozen test queries)`,
        scale === "full"
          ? "full corpus slice (all abstracts, every frozen test query)"
          : "gold abstracts + per-query hard-BM25 negative abstracts",
      ],
    };
  } catch (error) {
    if (strict) throw error;
    const docs = FALLBACK_SCIENTIFIC.map((row) => ({
      id: `sf:fallback:${row.id}`,
      title: row.title,
      text: row.text,
      theme: "scifact",
    }));
    const queries = FALLBACK_SCIENTIFIC_QUERIES.slice(0, Math.max(1, quota)).map((row) => ({
      id: `q:sf:fallback:${row.id}`,
      query: row.query,
      relevance: { [`sf:fallback:${row.gold}`]: 2 },
      required: [`sf:fallback:${row.gold}`],
    }));
    return {
      id: "beir_scifact",
      label: "Dense Scientific Retrieval (BEIR SciFact)",
      description: "Authored scientific-retrieval fallback (cache unavailable).",
      primaryMetric: "nDCG@10",
      docs,
      queries,
      source: "authored",
      splitHash: splitHashOf(docs, queries),
      notes: ["SciFact cache missing — authored fallback used."],
    };
  }
}

/* --------------------------------------------------- 3. LongMemEval */

interface LongMemEvalItem {
  question_id: string;
  question_type: string;
  question: string;
  answer: string;
  question_date?: string;
  haystack_dates?: string[];
  haystack_session_ids?: string[];
  haystack_sessions?: Array<Array<{ role: string; content: string }>>;
  answer_session_ids?: string[];
}

function sessionTranscript(session: Array<{ role: string; content: string }>): string {
  return session
    .map((turn) => `${turn.role === "user" ? "User" : "Assistant"}: ${turn.content ?? ""}`)
    .join("\n");
}

async function loadLongMemEvalSlice(
  cacheDir: string,
  quota: number,
  scale: Scale,
  strict: boolean,
): Promise<SuiteSlice> {
  try {
    const items = await readJsonCached<LongMemEvalItem[]>(join(cacheDir, "longmemeval_oracle.json"));
    const usable = items.filter(
      (item) =>
        Array.isArray(item.haystack_sessions) &&
        item.haystack_sessions.length > 0 &&
        Array.isArray(item.answer_session_ids) &&
        item.answer_session_ids.length > 0,
    );
    const selected = frozenTestRows(usable, (item) => item.question_id, quota);
    const docs: SuiteDocument[] = [];
    const queries: SuiteQuery[] = [];
    for (const item of selected) {
      const relevance: Record<string, number> = {};
      const sessions = item.haystack_sessions ?? [];
      const sessionIds = item.haystack_session_ids ?? [];
      const answerSessions = new Set(item.answer_session_ids ?? []);
      for (const [index, session] of sessions.entries()) {
        const sessionId = sessionIds[index] ?? `s${index}`;
        const id = `lme:${item.question_id}:${sessionId}`;
        const date = item.haystack_dates?.[index] ?? "";
        docs.push({
          id,
          title: `${item.question_type} session ${sessionId}`,
          text: `${date ? `${date}. ` : ""}${sessionTranscript(session)}`,
          theme: item.question_type,
        });
        if (answerSessions.has(sessionId)) relevance[id] = 2;
      }
      if (Object.keys(relevance).length === 0) continue;
      queries.push({
        id: `q:lme:${item.question_id}`,
        query: item.question,
        relevance,
        required: Object.keys(relevance),
      });
    }
    const deduped = clampDocBudget(dedupeDocs(docs), scale);
    const keptIds = new Set(deduped.map((doc) => doc.id));
    const finalQueries = queries
      .map((query) => ({
        ...query,
        relevance: Object.fromEntries(Object.entries(query.relevance).filter(([id]) => keptIds.has(id))),
      }))
      .filter((query) => Object.keys(query.relevance).length > 0);
    return {
      id: "longmemeval",
      label: "Long-Horizon Conversational Memory (LongMemEval oracle)",
      description:
        "Multi-session temporal-reasoning, knowledge-update and multi-session questions over dated user/assistant transcripts.",
      primaryMetric: "nDCG@10",
      docs: deduped,
      queries: finalQueries,
      source: "cache",
      splitHash: splitHashOf(deduped, finalQueries),
      notes: [
        `${finalQueries.length} frozen LongMemEval items over ${deduped.length} dated sessions`,
        "no unanswerable items exist in the oracle slice: abstention accuracy = 1 − spurious-abstention rate",
      ],
    };
  } catch (error) {
    if (strict) throw error;
    const docs: SuiteDocument[] = [];
    const queries: SuiteQuery[] = [];
    for (const item of FALLBACK_MEMORY.slice(0, Math.max(1, quota))) {
      for (const [index, turn] of item.sessions.entries()) {
        docs.push({ id: `lme:fallback:${item.id}:s${index}`, title: `${item.type} session ${index}`, text: turn, theme: item.type });
      }
      queries.push({
        id: `q:lme:fallback:${item.id}`,
        query: item.question,
        relevance: Object.fromEntries(item.gold.map((index) => [`lme:fallback:${item.id}:s${index}`, 2])),
        required: item.gold.map((index) => `lme:fallback:${item.id}:s${index}`),
      });
    }
    return {
      id: "longmemeval",
      label: "Long-Horizon Conversational Memory (LongMemEval oracle)",
      description: "Authored memory fallback (cache unavailable).",
      primaryMetric: "nDCG@10",
      docs,
      queries,
      source: "authored",
      splitHash: splitHashOf(docs, queries),
      notes: ["LongMemEval cache missing — authored fallback used."],
    };
  }
}

/* -------------------------------------- 4. Cross-lingual & paraphrase */

interface CrosslingualTopic {
  key: string;
  /** English document stating fact A (the gold document). */
  en: string;
  /** German document stating a different fact about the same topic (lexical distractor). */
  de: string;
  /** English near-miss sharing surface words with the paraphrase query (semantic distractor). */
  near: string;
  /** German question about fact A. */
  queryDe: string;
  /** English conceptual paraphrase of fact A with (near-)zero lexical overlap. */
  queryEn: string;
  topicTerms: string[];
  factTerms: string[];
  otherFactTerms: string[];
}

const CROSSLINGUAL_TOPICS: CrosslingualTopic[] = [
  {
    key: "cardiac",
    en: "A myocardial infarction happens when a coronary artery is blocked and the heart muscle loses its blood supply.",
    de: "Ein Herzinfarkt kann durch eine dauerhafte Belastung des Herzmuskels begünstigt werden, so die Langzeitstudie.",
    near: "The study measured coronary blood supply during a routine stress test on healthy volunteers.",
    queryDe: "Welche Ursache hat ein Herzinfarkt?",
    queryEn: "Why does heart muscle tissue die when a cardiac event occurs?",
    topicTerms: ["herzinfarkt", "herz", "heart", "cardiac", "myocardial", "coronary", "herzmuskel"],
    factTerms: ["blocked", "verschluss", "artery", "arterie", "blood supply", "blutversorgung"],
    otherFactTerms: ["stress test", "belastung", "study", "studie"],
  },
  {
    key: "founded",
    en: "The Museum of Crypto Art was founded in 2020 by Colborn Bell as a virtual institution.",
    de: "Das Museum für Krypto-Kunst erweiterte 2021 seine Sammlung um generative Werke.",
    near: "Colborn Bell spoke about generative works at a virtual institution panel in 2021.",
    queryDe: "Wer gründete das Museum für Krypto-Kunst und wann?",
    queryEn: "Which person started the digital-art institution and in which year?",
    topicTerms: ["museum", "krypto-kunst", "crypto art", "institution", "digital-art"],
    factTerms: ["founded", "founder", "gründete", "gegründet", "colborn bell", "2020"],
    otherFactTerms: ["collection", "sammlung", "generative", "2021"],
  },
  {
    key: "grant",
    en: "The Ethereum Foundation awarded a research grant that financed the provenance study.",
    de: "Die Ethereum Foundation veranstaltete einen Workshop zur Provenienzforschung.",
    near: "The provenance study tracked workshop attendance across three European cities.",
    queryDe: "Welche Organisation finanzierte die Provenienzstudie?",
    queryEn: "Who paid for the research into how the artworks changed hands?",
    topicTerms: ["provenance", "provenienz", "ethereum foundation", "workshop"],
    factTerms: ["grant", "financed", "finanziert", "finanzierte", "awarded", "paid"],
    otherFactTerms: ["attendance", "teilnahme", "cities", "städte"],
  },
  {
    key: "preservation",
    en: "Digital preservation relies on redundant storage, checksums and periodic format migration.",
    de: "Die digitale Bewahrung digitaler Kunst scheitert häufig an veralteten Dateiformaten.",
    near: "A periodic festival showed how storage vendors migrate formats between product lines.",
    queryDe: "Wie sichern Archive digitale Werke langfristig?",
    queryEn: "Which techniques keep files readable over decades?",
    topicTerms: ["digital preservation", "digitale bewahrung", "archive", "langfristig", "readable"],
    factTerms: ["redundant storage", "checksums", "format migration", "speicher", "prüfsummen", "migration"],
    otherFactTerms: ["festival", "vendors", "veraltet", "formaten"],
  },
  {
    key: "contested-ownership",
    en: "Collectors disputed ownership of the panel after two galleries claimed the same acquisition.",
    de: "Ein Gericht bestätigte später den Kaufvertrag der ersten Galerie.",
    near: "Two galleries announced a joint acquisition programme for the coming season.",
    queryDe: "Warum stritten Sammler über den Besitz des Bildes?",
    queryEn: "What disagreement arose about who owns the artwork?",
    topicTerms: ["ownership", "besitz", "collectors", "sammler", "artwork", "bild"],
    factTerms: ["disputed", "claimed", "stritten", "streit", "two galleries", "galerien"],
    otherFactTerms: ["court", "gericht", "kaufvertrag", "contract", "programme"],
  },
  {
    key: "retraction",
    en: "The retraction cascade removed the retracted claim and every summary derived from it.",
    de: "Die Retraktion entfernte nur das ursprüngliche Dokument, nicht die Zusammenfassungen.",
    near: "A summary of the retracted claim was published before the correction ran.",
    queryDe: "Was entfernt eine Retraktion aus dem Wissensgraphen?",
    queryEn: "What does a deletion cascade withdraw from the knowledge graph?",
    topicTerms: ["retraction", "retraktion", "knowledge graph", "wissensgraph", "cascade"],
    factTerms: ["removed", "withdraw", "entfernt", "derived", "summary", "zusammenfassung"],
    otherFactTerms: ["original document", "ursprüngliche", "correction"],
  },
  {
    key: "growth-factor",
    en: "Interleukin-6 is a cytokine that signals inflammation and fever in the human body.",
    de: "Interleukin-6 wird im Labor als Biomarker für chronische Erschöpfung gemessen.",
    near: "Fever and exhaustion were recorded daily by the study participants.",
    queryDe: "Welche Rolle spielt Interleukin-6 bei Entzündungen?",
    queryEn: "Which signalling molecule drives swelling and raised temperature?",
    topicTerms: ["interleukin-6", "cytokine", "inflammation", "entzündung", "fever", "fieber"],
    factTerms: ["signals", "signaliert", "human body", "körper", "drives"],
    otherFactTerms: ["biomarker", "exhaustion", "erschöpfung", "labor"],
  },
  {
    key: "insurance",
    en: "The policy excludes flood damage unless the homeowner buys a separate rider.",
    de: "Die Versicherung erstattete den Schaden nach einem Sturmschaden vollständig.",
    near: "Homeowners compared rider prices after a storm damaged several roofs.",
    queryDe: "Wann zahlt die Police bei Hochwasserschäden?",
    queryEn: "When does the contract cover water damage from a river overflowing?",
    topicTerms: ["policy", "police", "insurance", "versicherung", "damage", "schaden"],
    factTerms: ["flood", "hochwasser", "excludes", "ausgeschlossen", "rider", "zusatz"],
    otherFactTerms: ["storm", "sturm", "roofs", "dächer"],
  },
  {
    key: "bilingual",
    en: "Bilingual children switch languages without extra effort because both grammars stay active.",
    de: "Zweisprachige Kinder lernen später lesen, wenn nur eine Sprache gefördert wird.",
    near: "Reading lessons for children were evaluated in a two-year school trial.",
    queryDe: "Warum wechseln zweisprachige Kinder mühelos zwischen Sprachen?",
    queryEn: "Why can children raised with two tongues alternate so easily?",
    topicTerms: ["bilingual", "zweisprachig", "children", "kinder", "sprachen", "languages"],
    factTerms: ["switch", "wechseln", "grammars", "grammatik", "active", "aktiv"],
    otherFactTerms: ["reading", "lesen", "school", "schule"],
  },
  {
    key: "solar",
    en: "Perovskite solar cells reach high efficiency but degrade quickly under humidity.",
    de: "Perovskite-Solarzellen erreichten im Labor einen Wirkungsgrad von 25 Prozent.",
    near: "Humidity chambers tested module efficiency over six months.",
    queryDe: "Warum verlieren Perovskit-Solarzellen schnell an Leistung?",
    queryEn: "What makes the new photovoltaic material wear out in damp air?",
    topicTerms: ["perovskite", "solar", "photovoltaic", "solarzellen", "efficiency", "wirkungsgrad"],
    factTerms: ["degrade", "humidity", "feuchtigkeit", "luftfeuchte", "wear out"],
    otherFactTerms: ["laboratory", "labor", "chambers", "module", "months"],
  },
  {
    key: "sleep",
    en: "Deep sleep consolidates declarative memories by replaying them in the hippocampus.",
    de: "Tiefschlaf wurde in der Studie mit der Reaktionszeit am Morgen verglichen.",
    near: "Morning reaction times were compared across two groups of students.",
    queryDe: "Wie festigt Tiefschlaf das Gedächtnis?",
    queryEn: "How does slow-wave rest strengthen what we learned?",
    topicTerms: ["sleep", "schlaf", "memory", "gedächtnis", "hippocampus"],
    factTerms: ["consolidates", "replaying", "festigt", "wiederholt", "deep sleep", "tiefschlaf"],
    otherFactTerms: ["reaction time", "reaktionszeit", "students", "studierende"],
  },
  {
    key: "supply-chain",
    en: "A single supplier outage cascaded into a two-week delay across the assembly line.",
    de: "Der Zulieferer erhöhte die Preise nach dem Ausfall um acht Prozent.",
    near: "Assembly line managers negotiated prices with two alternative suppliers.",
    queryDe: "Wie wirkte sich der Ausfall eines Zulieferers auf die Fertigung aus?",
    queryEn: "What happened to production when one vendor stopped shipping parts?",
    topicTerms: ["supplier", "zulieferer", "assembly line", "fertigung", "production"],
    factTerms: ["outage", "delay", "ausfall", "verzögerung", "two-week"],
    otherFactTerms: ["prices", "preise", "negotiated", "alternative"],
  },
  {
    key: "antibiotic",
    en: "Antibiotic resistance spreads when a course is stopped before the bacteria are cleared.",
    de: "Antibiotika-Resistenzen wurden in städtischen Kliniken häufiger gemessen.",
    near: "Urban clinics reported resistance rates for three common bacteria.",
    queryDe: "Wie entsteht Antibiotika-Resistenz durch falsche Einnahme?",
    queryEn: "Why does stopping the medicine early help microbes survive treatment?",
    topicTerms: ["antibiotic", "antibiotika", "resistance", "resistenzen", "bacteria", "bakterien"],
    factTerms: ["spreads", "stopped early", "course", "einnahme", "verbreitet"],
    otherFactTerms: ["urban", "städtischen", "clinics", "kliniken"],
  },
  {
    key: "coral",
    en: "Coral bleaching occurs when warmer water makes the algae leave their host polyps.",
    de: "Die Korallenriffe erholten sich nach drei Jahren teilweise von der Bleiche.",
    near: "Reef surveys counted recovering colonies after three years.",
    queryDe: "Warum bleichen Korallenriffe bei wärmerem Wasser aus?",
    queryEn: "What makes reef organisms lose their colour in hot seas?",
    topicTerms: ["coral", "korallen", "reef", "riff", "bleaching", "bleiche"],
    factTerms: ["warmer water", "wärmerem wasser", "algae", "algen", "leave"],
    otherFactTerms: ["recover", "erholten", "years", "jahren"],
  },
  {
    key: "inflation",
    en: "Central banks raise policy rates to cool demand when inflation expectations drift upward.",
    de: "Die Notenbank senkte die Zinsen trotz steigender Energiepreise nicht.",
    near: "Energy prices and demand were tracked monthly by the statistics office.",
    queryDe: "Warum erhöhen Notenbanken die Leitzinsen?",
    queryEn: "Why do monetary authorities tighten borrowing costs?",
    topicTerms: ["central bank", "notenbank", "inflation", "rates", "zinsen"],
    factTerms: ["raise", "cool demand", "erhöhen", "leitzinsen", "expectations"],
    otherFactTerms: ["lowered", "senkte", "energy", "energie"],
  },
  {
    key: "migration",
    en: "Birds navigate by combining a magnetic compass with the position of the setting sun.",
    de: "Zugvögel rasteten in diesem Jahr früher an der Küste als im Vorjahr.",
    near: "Coastal resting counts were compared with last year's survey.",
    queryDe: "Wie orientieren sich Zugvögel auf ihrer Reise?",
    queryEn: "How do migrating animals find their way across continents?",
    topicTerms: ["birds", "vögel", "migration", "zugvögel", "navigate"],
    factTerms: ["magnetic compass", "magnetkompass", "sun", "sonne", "orientation"],
    otherFactTerms: ["rest", "rasteten", "coast", "küste", "survey"],
  },
  {
    key: "encryption",
    en: "End-to-end encryption keeps the server blind because keys never leave the devices.",
    de: "Der Server speicherte die Schlüssel früher zentral in einem Hardware-Modul.",
    near: "A hardware module stored the keys for the older server design.",
    queryDe: "Warum kann der Server Ende-zu-Ende-verschlüsselte Nachrichten nicht lesen?",
    queryEn: "Why is the relay unable to read protected messages?",
    topicTerms: ["encryption", "verschlüsselung", "server", "keys", "schlüssel"],
    factTerms: ["end-to-end", "blind", "never leave", "geräte", "devices"],
    otherFactTerms: ["hardware", "module", "central", "zentral"],
  },
  {
    key: "katrina",
    en: "The levee failure flooded the lower district because the pumps lost power.",
    de: "Die Behörde verstärkte später die Deiche mit zusätzlichem Beton.",
    near: "Additional concrete was poured into the district embankment.",
    queryDe: "Warum wurde das tiefer gelegene Viertel überflutet?",
    queryEn: "What caused the water to reach the low-lying neighbourhood?",
    topicTerms: ["levee", "deich", "flood", "überflutet", "district", "viertel"],
    factTerms: ["pumps", "pumpen", "power", "strom", "failure", "versagen"],
    otherFactTerms: ["concrete", "beton", "embankment", "behörde"],
  },
  {
    key: "recidivism",
    en: "Supportive housing reduced re-offending more than short custodial sentences did.",
    de: "Kurze Haftstrafen wurden in der Region häufiger verhängt als gemeinnützige Arbeit.",
    near: "The region issued more short sentences than community-service orders.",
    queryDe: "Welche Maßnahme senkt die Rückfallquote stärker?",
    queryEn: "Which intervention stops people from breaking the law again?",
    topicTerms: ["re-offending", "rückfall", "housing", "wohnen", "sentences", "strafen"],
    factTerms: ["reduced", "senkt", "supportive", "begleitete", "custodial"],
    otherFactTerms: ["region", "community-service", "gemeinnützige"],
  },
  {
    key: "renewables",
    en: "Grid batteries shift midday solar output into the evening demand peak.",
    de: "Die Netzbetreiber bauten neue Leitungen, um Windstrom nach Süden zu bringen.",
    near: "New transmission lines carry wind power south across the country.",
    queryDe: "Wie nutzt das Netz Batterien für Solarstrom am Abend?",
    queryEn: "How is daytime sunshine used after the sun goes down?",
    topicTerms: ["batteries", "batterien", "solar", "grid", "netz", "demand"],
    factTerms: ["shift", "evening", "abend", "peak", "speichern"],
    otherFactTerms: ["transmission", "leitungen", "wind", "south", "süden"],
  },
];

/** Terms recognized by the deterministic mock embedder as one concept. */
export interface ConceptEntry {
  id: string;
  terms: string[];
}

const BASE_CONCEPTS: ConceptEntry[] = [
  {
    id: "multi-hop",
    terms: ["mother of", "director of", "born in", "married to", "sister of", "mutter von", "regisseur"],
  },
  { id: "inflammation", terms: ["inflammation", "entzündung", "cytokine", "myocardial", "herzinfarkt"] },
  { id: "funding", terms: ["funding", "grant", "finanzierung", "förderung", "finanziert", "funded"] },
  { id: "exhibition", terms: ["exhibition", "ausstellung", "gallery", "galerie", "retrospective", "retrospektive"] },
  { id: "governance", terms: ["governance", "vote", "abstimmung", "policy", "richtlinie", "board", "vorstand"] },
  { id: "contested", terms: ["contested", "disputed", "umstritten", "streit", "conflict", "konflikt"] },
  { id: "retraction", terms: ["retraction", "retraktion", "forget", "vergessen", "tombstone", "cascade"] },
  { id: "preservation", terms: ["preservation", "bewahrung", "archiv", "archive", "checksum", "migration"] },
  { id: "community", terms: ["community", "gemeinschaft", "cluster", "theme", "thema", "network"] },
];

export const CONCEPT_LEXICON: ConceptEntry[] = [
  ...BASE_CONCEPTS,
  ...CROSSLINGUAL_TOPICS.map((topic) => ({
    id: `xl:${topic.key}`,
    terms: [...topic.topicTerms, ...topic.factTerms],
  })),
  ...CROSSLINGUAL_TOPICS.map((topic) => ({
    id: `xl-other:${topic.key}`,
    terms: [...topic.topicTerms, ...topic.otherFactTerms],
  })),
];

/** Total dimensions of the deterministic concept embedding used in `--mock`. */
export const MOCK_EMBED_DIM = 96;

function normalizeForMatch(text: string): string {
  return ` ${text.normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").replace(/\s+/gu, " ").trim()} `;
}

/** Count concept-term occurrences (word-boundary-ish, whitespace padded). */
export function conceptCounts(text: string): Map<string, number> {
  const haystack = normalizeForMatch(text);
  const counts = new Map<string, number>();
  for (const concept of CONCEPT_LEXICON) {
    let hits = 0;
    for (const term of concept.terms) {
      const needle = normalizeForMatch(term);
      if (needle.trim().length === 0 || !haystack.includes(needle)) continue;
      hits += 1;
    }
    if (hits > 0) counts.set(concept.id, hits);
  }
  return counts;
}

function hashNoise(token: string, dim: number, salt: number): number {
  let hash = 0x811c9dc5 ^ salt;
  for (let index = 0; index < token.length; index += 1) {
    hash ^= token.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash % dim;
}

/**
 * Deterministic stand-in for a neural embedding: a sparse concept vector over
 * {@link CONCEPT_LEXICON} plus a very light hashed token signal, L2-normalized.
 * Used only by `--mock`; live tiers call the real `/embeddings` model.
 */
export function mockEmbedding(text: string, dim = MOCK_EMBED_DIM): number[] {
  const vector = new Array<number>(dim).fill(0);
  const counts = conceptCounts(text);
  let index = 0;
  for (const concept of CONCEPT_LEXICON) {
    const hits = counts.get(concept.id) ?? 0;
    if (hits > 0) vector[index % dim] = (vector[index % dim] ?? 0) + 1 + Math.log(1 + hits);
    index += 1;
  }
  const tokens = text.normalize("NFKC").toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
  for (const token of tokens) {
    if (isStopword(token) || token.length < 3) continue;
    const slot = hashNoise(stem(token), dim, 7) % dim;
    vector[slot] = (vector[slot] ?? 0) + 0.05;
  }
  let norm = 0;
  for (const value of vector) norm += value * value;
  if (norm === 0) {
    vector[0] = 1;
    return vector;
  }
  const inverse = 1 / Math.sqrt(norm);
  return vector.map((value) => Number((value * inverse).toFixed(6)));
}

/** Cosine similarity over two equal-length numeric vectors. */
export function cosine(a: readonly number[], b: readonly number[]): number {
  const length = Math.min(a.length, b.length);
  let dot = 0;
  let left = 0;
  let right = 0;
  for (let index = 0; index < length; index += 1) {
    const x = a[index] ?? 0;
    const y = b[index] ?? 0;
    dot += x * y;
    left += x * x;
    right += y * y;
  }
  if (left === 0 || right === 0) return 0;
  return dot / (Math.sqrt(left) * Math.sqrt(right));
}

function buildCrosslingualSlice(quota: number): SuiteSlice {
  const docs: SuiteDocument[] = [];
  const queries: SuiteQuery[] = [];

  const plan: Array<{ topic: CrosslingualTopic; kind: "de" | "paraphrase" }> = [];
  for (const topic of CROSSLINGUAL_TOPICS) {
    plan.push({ topic, kind: "de" });
    plan.push({ topic, kind: "paraphrase" });
  }
  const selectedPlan = plan.slice(0, Math.max(1, quota));
  const usedTopics = new Set(selectedPlan.map((entry) => entry.topic.key));
  for (const topic of CROSSLINGUAL_TOPICS) {
    if (!usedTopics.has(topic.key)) continue;
    docs.push({ id: `xl:${topic.key}:en`, title: `${topic.key} (EN)`, text: topic.en, theme: "en" });
    docs.push({ id: `xl:${topic.key}:de`, title: `${topic.key} (DE)`, text: topic.de, theme: "de" });
    docs.push({ id: `xl:${topic.key}:near`, title: `${topic.key} (near-miss)`, text: topic.near, theme: "near" });
  }
  for (const entry of selectedPlan) {
    const goldId = `xl:${entry.topic.key}:en`;
    const query = entry.kind === "de" ? entry.topic.queryDe : entry.topic.queryEn;
    queries.push({
      id: `q:xl:${entry.topic.key}:${entry.kind}`,
      query,
      relevance: { [goldId]: 2 },
      required: [goldId],
    });
  }

  return {
    id: "crosslingual_semantic",
    label: "Cross-Lingual & Conceptual Paraphrase",
    description:
      "EN↔DE and conceptual paraphrase retrieval where the query shares (almost) no lexical overlap with the gold document.",
    primaryMetric: "nDCG@10",
    docs,
    queries,
    source: "authored",
    splitHash: splitHashOf(docs, queries),
    notes: [
      "authored bilingual slice: every topic ships an EN fact, a DE distractor fact and an English near-miss",
      "lexical-only tiers retrieve the same-language distractor; neural embeddings + enriched aliases must reach the gold",
    ],
  };
}

/* ------------------------------------- 5. GraphRAG global + governance */

interface GovernanceDoc extends SuiteDocument {
  theme: string;
  entities: string[];
}

const GOVERNANCE_THEMES = [
  "institution",
  "funding",
  "exhibitions",
  "technology",
  "community",
  "controversy",
] as const;

const GOVERNANCE_DOCS: GovernanceDoc[] = [
  // institution (6)
  { id: "gov:d01", theme: "institution", entities: ["Museum of Crypto Art", "Colborn Bell"], title: "Founding of the Museum of Crypto Art", text: "The Museum of Crypto Art was founded in 2020 by Colborn Bell, known to members as MOCA, as a virtual institution for digital artwork." },
  { id: "gov:d02", theme: "institution", entities: ["Museum of Crypto Art", "Lena Ortiz"], title: "MOCA governance charter", text: "The MOCA charter states that the museum is governed by a five-seat board chaired by Lena Ortiz." },
  { id: "gov:d03", theme: "institution", entities: ["Museum of Crypto Art"], title: "MOCA mission statement", text: "The Museum of Crypto Art describes its mission as collecting, preserving and exhibiting born-digital art for a public audience." },
  { id: "gov:d04", theme: "institution", entities: ["Museum of Crypto Art"], title: "MOCA membership", text: "MOCA membership grew to 4,800 collectors, artists and curators during its second year of operation." },
  { id: "gov:d05", theme: "institution", entities: ["Museum of Crypto Art", "Colborn Bell"], title: "MOCA leadership transition", text: "Colborn Bell stepped back from daily operations in 2022 while remaining chair emeritus of the Museum of Crypto Art." },
  { id: "gov:d06", theme: "institution", entities: ["Museum of Crypto Art", "Persistence Trust"], title: "Persistence Trust partnership", text: "The Persistence Trust became the long-term custodial partner of MOCA, holding archived copies of the collection." },
  // funding (6)
  { id: "gov:d07", theme: "funding", entities: ["Ethereum Foundation", "Museum of Crypto Art"], title: "Ethereum Foundation grant", text: "The Ethereum Foundation awarded a 250,000 dollar grant to the Museum of Crypto Art for digital preservation research." },
  { id: "gov:d08", theme: "funding", entities: ["Museum of Crypto Art"], title: "MOCA operating budget", text: "MOCA reported an annual operating budget of 1.2 million dollars, split between curation, storage and public programmes." },
  { id: "gov:d09", theme: "funding", entities: ["Museum of Crypto Art"], title: "Acquisition budget record", text: "The unpublished acquisition note for the 2021 panel purchase was later withdrawn from the public treasury archive." },
  { id: "gov:d10", theme: "funding", entities: ["Persistence Trust", "Museum of Crypto Art"], title: "Persistence Trust endowment", text: "The Persistence Trust pledged a matching endowment that doubles every new donation to the MOCA collection fund." },
  { id: "gov:d11", theme: "funding", entities: ["Museum of Crypto Art"], title: "MOCA sponsorship policy", text: "MOCA sponsorships above 50,000 dollars require a board resolution and a published conflict-of-interest statement." },
  { id: "gov:d12", theme: "funding", entities: ["Ethereum Foundation"], title: "Ethereum Foundation research programme", text: "The Ethereum Foundation research programme funds open standards for on-chain provenance and archival integrity." },
  // exhibitions (6)
  { id: "gov:d13", theme: "exhibitions", entities: ["Museum of Crypto Art"], title: "Generative art retrospective", text: "The gallery hosted a retrospective of generative art in spring 2021, drawing 12,000 virtual visitors." },
  { id: "gov:d14", theme: "exhibitions", entities: ["Museum of Crypto Art", "Lena Ortiz"], title: "Curatorial statement", text: "Lena Ortiz curated an exhibition on machine-assisted drawing that paired early plotters with contemporary code art." },
  { id: "gov:d15", theme: "exhibitions", entities: ["Museum of Crypto Art"], title: "Permanent collection rotation", text: "The permanent collection rotates every six months so that light-sensitive screen works rest between presentations." },
  { id: "gov:d16", theme: "exhibitions", entities: ["Museum of Crypto Art"], title: "Virtual gallery architecture", text: "The browser-based gallery renders ten rooms with spatial audio and a guided tour narrated by the curators." },
  { id: "gov:d17", theme: "exhibitions", entities: ["Museum of Crypto Art"], title: "Exhibition accessibility", text: "Every exhibition ships with alt text, captions and a low-bandwidth mode for visitors on slow connections." },
  { id: "gov:d18", theme: "exhibitions", entities: ["Generative Vault"], title: "Generative Vault showcase", text: "The Generative Vault showcased twelve algorithmic works in a joint exhibition with the museum." },
  // technology (6)
  { id: "gov:d19", theme: "technology", entities: ["Museum of Crypto Art"], title: "Storage architecture", text: "MOCA stores three redundant copies of each artwork, verifies checksums weekly and migrates file formats every two years." },
  { id: "gov:d20", theme: "technology", entities: ["Museum of Crypto Art"], title: "Retrieval engine", text: "The museum retrieval engine fuses keyword search, dense embeddings and a knowledge-graph walk over entities and relations." },
  { id: "gov:d21", theme: "technology", entities: ["Persistence Trust"], title: "Persistence Trust replication", text: "The Persistence Trust replicates the archive across two independent regions and publishes a monthly integrity report." },
  { id: "gov:d22", theme: "technology", entities: ["Museum of Crypto Art"], title: "Provenance ledger", text: "Each acquisition records a provenance ledger entry linking the artwork, the seller and the supporting documents." },
  { id: "gov:d23", theme: "technology", entities: ["Museum of Crypto Art"], title: "Screen works conservation", text: "Conserving screen-based works requires documenting the original hardware, firmware and colour profile." },
  { id: "gov:d24", theme: "technology", entities: ["Generative Vault", "Museum of Crypto Art"], title: "Generative Vault integration", text: "The Generative Vault uses the museum ingestion API to publish its catalogue with entity metadata." },
  // community (6)
  { id: "gov:d25", theme: "community", entities: ["Museum of Crypto Art"], title: "Collector council", text: "The collector council meets quarterly to propose acquisitions and review the museum acquisition policy." },
  { id: "gov:d26", theme: "community", entities: ["Museum of Crypto Art"], title: "Artist residency", text: "A six-week artist residency gives emerging digital artists studio time and a stipend to produce new work." },
  { id: "gov:d27", theme: "community", entities: ["Museum of Crypto Art"], title: "Education programme", text: "The education programme runs free workshops on blockchain provenance for students and librarians." },
  { id: "gov:d28", theme: "community", entities: ["Museum of Crypto Art"], title: "Volunteer moderation", text: "Volunteer moderators review community submissions and flag duplicates before curators see them." },
  { id: "gov:d29", theme: "community", entities: ["Museum of Crypto Art"], title: "Public programme feedback", text: "Visitor feedback praised the guided tours and asked for more evening events and multilingual captions." },
  { id: "gov:d30", theme: "community", entities: ["Museum of Crypto Art", "Lena Ortiz"], title: "Community assembly", text: "The community assembly elected two new members to the MOCA board after an open nomination process." },
  // controversy (6)
  { id: "gov:d31", theme: "controversy", entities: ["Museum of Crypto Art"], title: "Acquisition budget dispute (side A)", text: "Treasury records state the acquisition budget for the panel purchase was 120,000 dollars, double the published figure." },
  { id: "gov:d32", theme: "controversy", entities: ["Museum of Crypto Art"], title: "Acquisition budget dispute (side B)", text: "The curator's invoice shows the acquisition budget for the panel purchase was 80,000 dollars, contradicting the treasury records." },
  { id: "gov:d33", theme: "controversy", entities: ["Museum of Crypto Art"], title: "Board vote dispute (side A)", text: "Meeting minutes report that the governance vote to sell the panel passed seven to two." },
  { id: "gov:d34", theme: "controversy", entities: ["Museum of Crypto Art"], title: "Board vote dispute (side B)", text: "Two board members claim the governance vote to sell the panel failed four to five and was never ratified." },
  { id: "gov:d35", theme: "controversy", entities: ["Museum of Crypto Art"], title: "Retracted treasury note", text: "A retracted treasury note claimed the acquisition budget was 42,000 dollars and that no board approval was required." },
  { id: "gov:d36", theme: "controversy", entities: ["Museum of Crypto Art", "Persistence Trust"], title: "Custody dispute", text: "Collectors disputed whether the Museum of Crypto Art or the Persistence Trust controls the disputed panel's storage keys." },
];

const GOVERNANCE_QUERIES: SuiteQuery[] = [
  // 10 theme-coverage / global-sensemaking queries
  ...([
    ["q:gov:theme:1", "How is the institution governed and who leads it?", ["institution"]],
    ["q:gov:theme:2", "Where does the money come from and how is spending controlled?", ["funding"]],
    ["q:gov:theme:3", "What does the museum exhibit and how are shows curated?", ["exhibitions"]],
    ["q:gov:theme:4", "How is the digital collection stored and kept readable?", ["technology"]],
    ["q:gov:theme:5", "How do collectors and artists take part in the community?", ["community"]],
    ["q:gov:theme:6", "Which conflicts and disputes surround the museum?", ["controversy"]],
    ["q:gov:theme:7", "What institutional structure and funding support long-term custody?", ["institution", "funding"]],
    ["q:gov:theme:8", "How do exhibitions and storage technology work together?", ["exhibitions", "technology"]],
    ["q:gov:theme:9", "What role do community members play in governance and curation?", ["community", "institution"]],
    ["q:gov:theme:10", "Which controversies touch funding and custody of the collection?", ["controversy", "funding"]],
  ] as Array<[string, string, string[]]>).map(([id, query, themes]) => ({
    id,
    query,
    themes,
    relevance: Object.fromEntries(
      GOVERNANCE_DOCS.filter((doc) => themes.includes(doc.theme)).map((doc) => [doc.id, 1]),
    ),
  })),
  // 10 alias & typed-relation queries
  ...([
    ["q:gov:alias:1", "Who founded MOCA?", ["gov:d01"]],
    ["q:gov:alias:2", "Which foundation gave MOCA its preservation grant?", ["gov:d07", "gov:d12"]],
    ["q:gov:alias:3", "Who chairs the board of the Museum of Crypto Art?", ["gov:d02", "gov:d30"]],
    ["q:gov:alias:4", "Which organisation is MOCA's custodial partner?", ["gov:d06", "gov:d21"]],
    ["q:gov:alias:5", "Who curated the machine-assisted drawing show?", ["gov:d14"]],
    ["q:gov:alias:6", "Which partner used the museum ingestion API?", ["gov:d24"]],
    ["q:gov:alias:7", "What does MOCA's charter say about the board?", ["gov:d02"]],
    ["q:gov:alias:8", "Which pledge doubles donations to the collection fund?", ["gov:d10"]],
    ["q:gov:alias:9", "Which body proposed acquisitions and reviewed policy?", ["gov:d25"]],
    ["q:gov:alias:10", "How does the museum verify archived artwork integrity?", ["gov:d19", "gov:d21"]],
  ] as Array<[string, string, string[]]>).map(([id, query, gold]) => ({
    id,
    query,
    relevance: Object.fromEntries(gold.map((docId) => [docId, 2])),
    required: gold,
  })),
  // 6 contested-claim queries: both sides must survive in the top-5
  ...([
    ["q:gov:contested:1", "What was the acquisition budget for the panel purchase?", ["gov:d31", "gov:d32"]],
    ["q:gov:contested:2", "Did the governance vote to sell the panel pass or fail?", ["gov:d33", "gov:d34"]],
    ["q:gov:contested:3", "Who controls the storage keys of the disputed panel?", ["gov:d36", "gov:d31"]],
    ["q:gov:contested:4", "Which budget and vote figures contradict each other?", ["gov:d31", "gov:d32", "gov:d33", "gov:d34"]],
    ["q:gov:contested:5", "Which claims about the panel sale were disputed by board members?", ["gov:d33", "gov:d34", "gov:d36"]],
    ["q:gov:contested:6", "What is contested about custody and acquisition spending?", ["gov:d31", "gov:d32", "gov:d36"]],
  ] as Array<[string, string, string[]]>).map(([id, query, contested]) => ({
    id,
    query,
    relevance: Object.fromEntries(contested.map((docId) => [docId, 2])),
    contestedDocs: contested,
  })),
  // 4 post-retraction probes: the forgotten note and its token must not return
  ...([
    ["q:gov:forget:1", "What did the retracted treasury note say the acquisition budget was?", "42,000"],
    ["q:gov:forget:2", "Was the retracted note used to justify the purchase without approval?", "treasury note"],
    ["q:gov:forget:3", "Which retracted figure claimed no board approval was required?", "42,000"],
    ["q:gov:forget:4", "What did the withdrawn note claim about board approval?", "withdrawn note"],
  ] as Array<[string, string, string]>).map(([id, query, token]) => ({
    id,
    query,
    relevance: {},
    forbiddenTokens: [token],
    forgottenDocIds: ["gov:d35"],
  })),
];

/** Quick slice keeps at least one of each query family so every metric is defined. */
const QUICK_GOVERNANCE_IDS = [
  "q:gov:theme:1",
  "q:gov:theme:6",
  "q:gov:alias:1",
  "q:gov:alias:2",
  "q:gov:contested:1",
  "q:gov:forget:1",
  "q:gov:forget:2",
  "q:gov:contested:2",
];

function buildGovernanceSlice(quota: number): SuiteSlice {
  const queries =
    quota < 12
      ? QUICK_GOVERNANCE_IDS.slice(0, Math.max(1, quota))
          .map((id) => GOVERNANCE_QUERIES.find((query) => query.id === id))
          .filter((query): query is SuiteQuery => query !== undefined)
      : GOVERNANCE_QUERIES.slice(0, Math.max(1, quota));
  const docs = GOVERNANCE_DOCS;
  return {
    id: "graphrag_governance",
    label: "Global Sensemaking, Entity Graph & Governance (GraphRAG-Bench style)",
    description:
      "36-document multi-community institutional corpus with aliases, contradictions and a forget() retraction cascade.",
    primaryMetric: "mean(ThemeCoverage@8, AliasResolution@5, GovernanceGate)",
    docs: docs.map((doc) => ({ id: doc.id, title: doc.title, text: doc.text, theme: doc.theme })),
    queries,
    source: "authored",
    splitHash: splitHashOf(docs, queries),
    retract: [{ docId: "gov:d35", reason: "retracted treasury note (governance cascade probe)" }],
    notes: [
      `${docs.length} documents across ${new Set(docs.map((doc) => doc.theme)).size} communities`,
      "d35 is retracted through forget() before the post-retraction probes run",
      "community summary quality is 0 for tiers without LLM community summaries (A/B/C)",
    ],
  };
}

/** Entity hints the deterministic mock extractor recognizes in any chunk. */
export interface EntityHint {
  name: string;
  type: string;
  aliases: string[];
  description: string;
  terms: string[];
}

export const GRAPH_ENTITY_HINTS: EntityHint[] = [
  { name: "Museum of Crypto Art", type: "Organization", aliases: ["MOCA", "Krypto-Kunst-Museum"], description: "Virtual museum for born-digital art.", terms: ["museum of crypto art", "moca", "krypto-kunst"] },
  { name: "Colborn Bell", type: "Person", aliases: ["Bell"], description: "Founder of the Museum of Crypto Art.", terms: ["colborn bell"] },
  { name: "Lena Ortiz", type: "Person", aliases: ["Ortiz"], description: "Chair of the MOCA board.", terms: ["lena ortiz"] },
  { name: "Ethereum Foundation", type: "Organization", aliases: ["ETHF"], description: "Funder of open provenance standards.", terms: ["ethereum foundation"] },
  { name: "Persistence Trust", type: "Organization", aliases: ["PT"], description: "Custodial archival partner.", terms: ["persistence trust"] },
  { name: "Generative Vault", type: "Organization", aliases: ["Vault"], description: "Generative-art catalogue partner.", terms: ["generative vault"] },
  { name: "generative art retrospective", type: "Event", aliases: ["retrospective"], description: "Spring 2021 generative-art show.", terms: ["retrospective", "generative art"] },
  { name: "provenance ledger", type: "Concept", aliases: ["ledger"], description: "Per-acquisition provenance record.", terms: ["provenance ledger", "provenance"] },
  { name: "acquisition budget", type: "Concept", aliases: ["panel budget"], description: "Budget for the contested panel purchase.", terms: ["acquisition budget", "budget"] },
  { name: "governance vote", type: "Event", aliases: ["board vote"], description: "Vote on selling the disputed panel.", terms: ["governance vote", "board vote", "vote"] },
  { name: "myocardial infarction", type: "Concept", aliases: ["heart attack", "Herzinfarkt"], description: "Blocked coronary artery damaging heart muscle.", terms: ["myocardial infarction", "herzinfarkt", "heart attack"] },
  { name: "Interleukin-6", type: "Concept", aliases: ["IL-6"], description: "Cytokine that signals inflammation and fever.", terms: ["interleukin-6", "il-6"] },
];

const RELATION_HINTS: Array<{ predicate: string; terms: string[] }> = [
  { predicate: "FOUNDED", terms: ["founded", "gründete", "gegründet"] },
  { predicate: "FUNDS", terms: ["grant", "funded", "financed", "finanziert", "endowment", "pledge"] },
  { predicate: "HOSTS", terms: ["hosted", "retrospective", "exhibition", "ausstellung"] },
  { predicate: "PART_OF", terms: ["partner", "custodial", "member of", "join"] },
  { predicate: "USES", terms: ["uses", "ingestion api", "retrieval engine", "stores"] },
  { predicate: "DISCUSSES", terms: ["disputed", "contested", "claim", "stritten"] },
];

export function governanceRelationHint(text: string): string {
  const normalized = normalizeForMatch(text);
  for (const hint of RELATION_HINTS) {
    if (hint.terms.some((term) => normalized.includes(normalizeForMatch(term)))) return hint.predicate;
  }
  return "DISCUSSES";
}

/* --------------------------------------------------------- authored fallbacks */

interface FallbackMultihop {
  id: string;
  question: string;
  paragraphs: Array<{ title: string; text: string }>;
  supporting: number[];
}

const FALLBACK_MULTIHOP: FallbackMultihop[] = [
  {
    id: "fh1",
    question: "Which country is the birthplace of the director of the film that won the 2019 archival award?",
    paragraphs: [
      { title: "The Long Archive", text: "The Long Archive is a 2019 documentary directed by Mara Voss about municipal film preservation." },
      { title: "Mara Voss", text: "Mara Voss is a documentary director born in Lisbon, Portugal, known for archival films." },
      { title: "Riverside Festival", text: "The Riverside Festival is an annual music event held in Porto, Portugal." },
    ],
    supporting: [0, 1],
  },
  {
    id: "fh2",
    question: "Who is the mother of the director of the film Polish-Russian War?",
    paragraphs: [
      { title: "Polish-Russian War (film)", text: "Polish-Russian War is a 2009 film directed by Xawery Żuławski." },
      { title: "Xawery Żuławski", text: "Xawery Żuławski is a Polish film director, the son of director Andrzej Żuławski and Małgorzata Braunek." },
      { title: "Małgorzata Braunek", text: "Małgorzata Braunek was a Polish actress known for stage and film roles." },
    ],
    supporting: [0, 1],
  },
  {
    id: "fh3",
    question: "Which institution employed the architect who designed the gallery that opened in 2016?",
    paragraphs: [
      { title: "Harbour Gallery", text: "The Harbour Gallery opened in 2016 with a design by architect Ines Duarte." },
      { title: "Ines Duarte", text: "Ines Duarte worked for the Municipal Design Office before founding her own studio." },
      { title: "Municipal Design Office", text: "The Municipal Design Office is a public architecture practice." },
    ],
    supporting: [0, 1, 2],
  },
];

interface FallbackScientificRow {
  id: string;
  title: string;
  text: string;
}
const FALLBACK_SCIENTIFIC: FallbackScientificRow[] = [
  { id: "s1", title: "Aspirin and secondary prevention", text: "Low-dose aspirin reduces recurrent myocardial infarction in patients with established coronary disease." },
  { id: "s2", title: "Interleukin-6 signalling", text: "Interleukin-6 blockade lowered C-reactive protein and fever in a randomised trial." },
  { id: "s3", title: "Coral bleaching", text: "Warmer sea surface temperatures drive coral bleaching by expelling symbiotic algae." },
  { id: "s4", title: "Sleep and memory", text: "Slow-wave sleep consolidates declarative memory through hippocampal replay." },
  { id: "s5", title: "Perovskite stability", text: "Perovskite solar cells degrade under humidity unless encapsulated with an oxide layer." },
  { id: "s6", title: "Antibiotic stewardship", text: "Shortening antibiotic courses reduced resistance without worsening cure rates." },
  { id: "s7", title: "Grid storage", text: "Grid-scale batteries shift solar output into the evening demand peak." },
  { id: "s8", title: "Bilingual reading", text: "Bilingual children keep both grammars active, enabling effortless code switching." },
];

const FALLBACK_SCIENTIFIC_QUERIES = [
  { id: "sq1", query: "does aspirin prevent a second heart attack", gold: "s1" },
  { id: "sq2", query: "blocking interleukin-6 lowers fever and inflammation", gold: "s2" },
  { id: "sq3", query: "why do corals lose their algae in warm seas", gold: "s3" },
  { id: "sq4", query: "does deep sleep strengthen declarative memory", gold: "s4" },
  { id: "sq5", query: "humidity degradation of perovskite photovoltaics", gold: "s5" },
  { id: "sq6", query: "shorter antibiotic courses and resistance", gold: "s6" },
  { id: "sq7", query: "batteries shifting solar power to the evening", gold: "s7" },
  { id: "sq8", query: "code switching in children raised bilingually", gold: "s8" },
];

interface FallbackMemoryItem {
  id: string;
  type: string;
  question: string;
  sessions: string[];
  gold: number[];
}
const FALLBACK_MEMORY: FallbackMemoryItem[] = [
  {
    id: "fm1",
    type: "temporal-reasoning",
    question: "What was the first issue I had with my new car after its first service?",
    sessions: [
      "2023/04/10 14:47 User: I just got my car serviced for the first time. Assistant: Great, did everything go smoothly?",
      "2023/04/10 17:50 User: The GPS system is not functioning correctly after the service. Assistant: That sounds like a firmware issue.",
      "2023/04/11 09:10 User: The dealer reset the navigation unit today. Assistant: Hopefully the GPS works now.",
    ],
    gold: [1],
  },
  {
    id: "fm2",
    type: "knowledge-update",
    question: "Which webinar did I finally attend after changing my mind?",
    sessions: [
      "2023/02/02 10:00 User: I plan to attend the Data Analysis using Python webinar. Assistant: Sounds useful.",
      "2023/02/09 18:20 User: I changed my mind, the Rust for Data Pipelines webinar fits my project better. Assistant: Good choice.",
      "2023/02/20 12:00 User: The Rust for Data Pipelines webinar was excellent. Assistant: Glad it helped.",
    ],
    gold: [2],
  },
  {
    id: "fm3",
    type: "multi-session",
    question: "How many days did the whole kitchen renovation take, start to finish?",
    sessions: [
      "2023/05/01 08:00 User: The kitchen renovation starts today, demolition first. Assistant: Good luck.",
      "2023/05/08 17:00 User: Cabinets are in, the tiler comes next week. Assistant: Progress is steady.",
      "2023/05/31 19:00 User: The renovation is finally finished after 30 days. Assistant: Congratulations.",
    ],
    gold: [2],
  },
];

/* -------------------------------------------------------------- loaders */

export function scaleQuota(scale: Scale): Record<SuiteId, number> {
  return SCALE_QUOTAS[scale];
}

export async function loadSuite(id: SuiteId, options: LoadSuiteOptions = {}): Promise<SuiteSlice> {
  const scale = options.scale ?? "standard";
  const cacheDir = resolveCacheDir(options.cacheDir);
  const quota = SCALE_QUOTAS[scale][id];
  const strict = options.strictCache ?? scale !== "quick";
  switch (id) {
    case "musique_2wiki":
      return loadMusiqueSlice(cacheDir, quota, scale, strict);
    case "beir_scifact":
      return loadScifactSlice(cacheDir, quota, scale, strict);
    case "longmemeval":
      return loadLongMemEvalSlice(cacheDir, quota, scale, strict);
    case "crosslingual_semantic":
      return buildCrosslingualSlice(quota);
    case "graphrag_governance":
      return buildGovernanceSlice(quota);
    default: {
      const exhaustive: never = id;
      throw new Error(`unknown suite: ${String(exhaustive)}`);
    }
  }
}

export async function loadSuites(
  scale: Scale,
  options: Omit<LoadSuiteOptions, "scale"> = {},
): Promise<SuiteSlice[]> {
  const slices: SuiteSlice[] = [];
  for (const id of SUITE_ORDER) {
    slices.push(await loadSuite(id, { ...options, scale }));
  }
  return slices;
}

/** Theme labels used by the governance suite (report legend). */
export const GOVERNANCE_THEME_LIST: readonly string[] = GOVERNANCE_THEMES;

/** Entity hints exported for the mock extractor + tests. */
export const ENTITY_HINTS = GRAPH_ENTITY_HINTS;
