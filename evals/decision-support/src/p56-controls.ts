/**
 * W56 isolated baseline retrievers, first-attempt agent grader and oracle
 * discrimination controls (Spec 24 §§3.2, 9).
 *
 * Pure development-evaluation module: no product imports, no network, no LLM,
 * no global mutable state. Every retriever is deterministic and serializes the
 * complete injected context under one exact byte-derived token budget.
 */

import { Database } from "bun:sqlite";

// ---------------------------------------------------------------------------
// Baseline retrievers
// ---------------------------------------------------------------------------

export const BASELINE_CONTEXT_SCHEMA = "cortex/p56-baseline-context@1" as const;
export const BASELINE_TOKENIZER = "utf8-bytes-ceil-div-4@1" as const;
export const BASELINE_TOKEN_BUDGETS = [1024, 4096] as const;
export type BaselineTokenBudget = (typeof BASELINE_TOKEN_BUDGETS)[number];
export const BASELINE_RETRIEVER_KINDS = [
  "no_memory",
  "raw_fts_log",
  "bm25_docs",
  "fixed_hybrid",
] as const;
export type BaselineRetrieverKind = (typeof BASELINE_RETRIEVER_KINDS)[number];

export const FIXED_HYBRID_RRF_K = 60;
export const HASH_DENSE_DIMENSIONS = 256;

/** Deterministic token count for an already-serialized context envelope. */
export function countSerializedTokens(serialized: string): number {
  return Math.ceil(Buffer.byteLength(serialized, "utf8") / 4);
}

export interface CorpusDocument {
  id: string;
  scopeId: string;
  text: string;
  role?: string;
  subject?: string;
  setting?: string;
  ref?: string;
  validAt?: number;
  recordedAt?: number;
  invalidAt?: number;
  value?: string;
  unit?: string;
  target?: string;
  approvedAt?: number;
  approver?: string;
  forgotten?: boolean;
  erased?: boolean;
  cryptoShredded?: boolean;
}

export interface BaselineRetrievalRequest {
  documents: readonly CorpusDocument[];
  query: string;
  /** Exact serialized context budget; `maxTokens` is an accepted alias. */
  budget?: number;
  maxTokens?: number;
  /** Authorized scope ids; hidden scopes are filtered before ranking. */
  scopes?: readonly string[];
  asOfValid?: number;
  asOfRecorded?: number;
  k?: number;
}

export interface BaselineContextItem {
  documentId: string;
  scopeId: string;
  role: string;
  quote: string;
  rank: number;
  score: number;
  subject?: string;
  recordedAt?: number;
}

export interface SerializedBaselineContext {
  schema: typeof BASELINE_CONTEXT_SCHEMA;
  arm: BaselineRetrieverKind;
  instruction: false;
  query: string;
  budget: number;
  tokenizer: string;
  items: BaselineContextItem[];
}

export interface BaselineRetrievalDiagnostics {
  backend: string;
  candidateCount: number;
  rankedCount: number;
  selectedCount: number;
  logOrder?: string[];
  bm25Ranked?: number;
  denseRanked?: number;
  rrfK?: number;
  denseDimensions?: number;
}

export interface BaselineRetrievalResult {
  arm: BaselineRetrieverKind;
  query: string;
  budget: number;
  tokenizer: typeof BASELINE_TOKENIZER;
  tokenCount: number;
  serialized: string;
  context: SerializedBaselineContext;
  items: BaselineContextItem[];
  diagnostics: BaselineRetrievalDiagnostics;
}

interface VisibleDocument {
  doc: CorpusDocument;
  ordinal: number;
}

interface RankedCandidate {
  entry: VisibleDocument;
  score: number;
  bm25Rank?: number;
  denseRank?: number;
}

function compareStrings(left: string, right: string): number {
  if (left < right) return -1;
  if (left > right) return 1;
  return 0;
}

function roundScore(score: number): number {
  return Math.round(score * 1e6) / 1e6;
}

function lexicalTokens(text: string): string[] {
  const matches = text.toLowerCase().match(/[\p{L}\p{N}_]+/gu);
  return matches ?? [];
}

function queryTerms(query: string): string[] {
  const seen = new Set<string>();
  const terms: string[] = [];
  for (const token of lexicalTokens(query)) {
    if (!seen.has(token)) {
      seen.add(token);
      terms.push(token);
    }
  }
  return terms;
}

function selectVisibleDocuments(
  documents: readonly CorpusDocument[],
  request: BaselineRetrievalRequest,
): VisibleDocument[] {
  const allowed = request.scopes === undefined ? undefined : new Set(request.scopes);
  const visible: VisibleDocument[] = [];
  for (let index = 0; index < documents.length; index += 1) {
    const doc = documents[index];
    if (!doc) continue;
    if (doc.forgotten === true || doc.erased === true || doc.cryptoShredded === true) continue;
    if (allowed !== undefined && !allowed.has(doc.scopeId)) continue;
    if (
      request.asOfRecorded !== undefined &&
      typeof doc.recordedAt === "number" &&
      doc.recordedAt > request.asOfRecorded
    ) {
      continue;
    }
    visible.push({ doc, ordinal: index });
  }
  return visible;
}

function resolveBudget(request: BaselineRetrievalRequest): number {
  const budget = request.budget ?? request.maxTokens ?? BASELINE_TOKEN_BUDGETS[1];
  if (!Number.isInteger(budget) || budget <= 0) {
    throw new Error(`baseline budget must be a positive integer, got ${String(budget)}`);
  }
  return budget;
}

function resolveK(request: BaselineRetrievalRequest): number {
  const k = request.k ?? 5;
  if (!Number.isInteger(k) || k <= 0) {
    throw new Error(`baseline k must be a positive integer, got ${String(k)}`);
  }
  return k;
}

export function serializeBaselineContext(context: SerializedBaselineContext): string {
  return JSON.stringify(context);
}

function buildContext(
  arm: BaselineRetrieverKind,
  request: BaselineRetrievalRequest,
  budget: number,
  items: BaselineContextItem[],
): SerializedBaselineContext {
  return {
    schema: BASELINE_CONTEXT_SCHEMA,
    arm,
    instruction: false,
    query: request.query,
    budget,
    tokenizer: BASELINE_TOKENIZER,
    items,
  };
}

function isWordChar(char: string): boolean {
  return /[\p{L}\p{N}_]/u.test(char);
}

function buildVerbatimExcerpt(
  text: string,
  terms: readonly string[],
  maxChars: number,
): string {
  if (maxChars <= 0 || text.length === 0) return "";
  if (text.length <= maxChars) return text;
  const limit = Math.min(text.length, Math.max(1, Math.floor(maxChars)));
  const lowered = text.toLowerCase();
  const uniqueTerms = [...new Set(terms.map((term) => term.toLowerCase()).filter(Boolean))];
  const hits: number[] = [];
  for (const term of uniqueTerms) {
    let from = 0;
    while (from <= lowered.length - term.length) {
      const index = lowered.indexOf(term, from);
      if (index < 0) break;
      const before = index > 0 ? (lowered[index - 1] ?? "") : "";
      const after = index + term.length < lowered.length ? (lowered[index + term.length] ?? "") : "";
      const startsWord = isWordChar(term[0] ?? "") || isWordChar(term[term.length - 1] ?? "");
      if (!startsWord || (!isWordChar(before) && !isWordChar(after))) hits.push(index);
      from = index + Math.max(1, term.length);
    }
  }
  const maxStart = Math.max(0, text.length - limit);
  let bestStart = 0;
  let bestHits = -1;
  const candidateStarts = new Set<number>([0]);
  for (const hit of hits) {
    candidateStarts.add(Math.max(0, Math.min(maxStart, hit - Math.floor(limit / 3))));
  }
  for (const start of [...candidateStarts].sort((left, right) => left - right)) {
    const end = Math.min(text.length, start + limit);
    let count = 0;
    for (const hit of hits) {
      if (hit >= start && hit < end) count += 1;
    }
    if (count > bestHits) {
      bestHits = count;
      bestStart = start;
    }
  }
  let start = bestStart;
  let end = Math.min(text.length, start + limit);
  if (
    start > 0 &&
    isWordChar(text[start - 1] ?? "") &&
    isWordChar(text[start] ?? "")
  ) {
    const space = text.indexOf(" ", start);
    if (space >= 0 && space + 1 < end) start = space + 1;
  }
  if (
    end < text.length &&
    isWordChar(text[end - 1] ?? "") &&
    isWordChar(text[end] ?? "")
  ) {
    const space = text.lastIndexOf(" ", end - 1);
    if (space > start) end = space;
  }
  const excerpt = text.slice(start, end).trim();
  if (excerpt.length > 0) return excerpt;
  return text.slice(0, limit).trim();
}

function itemOverhead(candidate: RankedCandidate, rank: number): BaselineContextItem {
  return {
    documentId: candidate.entry.doc.id,
    scopeId: candidate.entry.doc.scopeId,
    role: candidate.entry.doc.role ?? "context",
    quote: "",
    rank,
    score: roundScore(candidate.score),
    ...(typeof candidate.entry.doc.subject === "string"
      ? { subject: candidate.entry.doc.subject }
      : {}),
    ...(typeof candidate.entry.doc.recordedAt === "number"
      ? { recordedAt: candidate.entry.doc.recordedAt }
      : {}),
  };
}

function packRankedExcerpts(
  arm: BaselineRetrieverKind,
  request: BaselineRetrievalRequest,
  budget: number,
  ranked: readonly RankedCandidate[],
  terms: readonly string[],
  preferFullText: boolean,
): { items: BaselineContextItem[]; serialized: string } {
  const selected: BaselineContextItem[] = [];
  const minChars = 16;
  const baseBytes = Buffer.byteLength(
    serializeBaselineContext(buildContext(arm, request, budget, [])),
    "utf8",
  );
  for (let index = 0; index < ranked.length; index += 1) {
    const candidate = ranked[index];
    if (!candidate) continue;
    const text = candidate.entry.doc.text;
    if (text.length === 0) continue;
    const rank = selected.length + 1;
    const remainingSlots = Math.max(1, ranked.length - index);
    const skeletonBytes = Buffer.byteLength(
      JSON.stringify(itemOverhead(candidate, rank)),
      "utf8",
    );
    const remainingBytes = Math.max(0, budget * 4 - baseBytes);
    const fairChars = Math.max(
      minChars,
      Math.floor((remainingBytes - skeletonBytes * remainingSlots) / remainingSlots),
    );
    const tryQuote = (quote: string): { item: BaselineContextItem; serialized: string } | null => {
      if (quote.length === 0) return null;
      const item: BaselineContextItem = {
        ...itemOverhead(candidate, rank),
        quote,
      };
      const context = buildContext(arm, request, budget, [...selected, item]);
      const serialized = serializeBaselineContext(context);
      if (countSerializedTokens(serialized) > budget) return null;
      return { item, serialized };
    };
    let packed: { item: BaselineContextItem; serialized: string } | null = null;
    if (preferFullText) {
      packed = tryQuote(text);
    }
    if (packed === null) {
      const ceiling = Math.min(text.length, Math.max(minChars, fairChars));
      const attempt = tryQuote(buildVerbatimExcerpt(text, terms, ceiling));
      if (attempt !== null) {
        packed = attempt;
      } else {
        let low = minChars;
        let high = ceiling;
        let best: { item: BaselineContextItem; serialized: string } | null = null;
        while (low <= high) {
          const mid = Math.floor((low + high) / 2);
          const current = tryQuote(buildVerbatimExcerpt(text, terms, mid));
          if (current !== null) {
            best = current;
            low = mid + 1;
          } else {
            high = mid - 1;
          }
        }
        packed = best;
      }
    }
    if (packed === null) continue;
    selected.push(packed.item);
  }
  const context = buildContext(arm, request, budget, selected);
  return { items: selected, serialized: serializeBaselineContext(context) };
}

interface FtsRow {
  event_id: string;
  body: string;
  seq: number;
  fts_score: number;
}

function rankRawFtsLog(
  visible: readonly VisibleDocument[],
  query: string,
): { ranked: RankedCandidate[]; logOrder: string[] } {
  const chronological = [...visible].sort((left, right) => {
    const leftRecorded = typeof left.doc.recordedAt === "number" ? left.doc.recordedAt : 0;
    const rightRecorded = typeof right.doc.recordedAt === "number" ? right.doc.recordedAt : 0;
    return (
      leftRecorded - rightRecorded ||
      compareStrings(left.doc.id, right.doc.id) ||
      left.ordinal - right.ordinal
    );
  });
  const logOrder = chronological.map((entry) => entry.doc.id);
  const terms = queryTerms(query);
  if (terms.length === 0 || chronological.length === 0) return { ranked: [], logOrder };
  const db = new Database(":memory:");
  try {
    db.exec(
      "CREATE VIRTUAL TABLE raw_events USING fts5(event_id UNINDEXED, seq UNINDEXED, body, tokenize='unicode61 remove_diacritics 0')",
    );
    const insert = db.prepare(
      "INSERT INTO raw_events(event_id, seq, body) VALUES (?, ?, ?)",
    );
    for (let index = 0; index < chronological.length; index += 1) {
      const entry = chronological[index];
      if (!entry) continue;
      insert.run(entry.doc.id, index, entry.doc.text);
    }
    const match = terms
      .map((term) => `"${term.replaceAll('"', '""')}"`)
      .join(" OR ");
    const rows = db
      .prepare(
        "SELECT event_id, body, seq, bm25(raw_events) AS fts_score FROM raw_events WHERE raw_events MATCH ? ORDER BY bm25(raw_events) ASC, seq ASC",
      )
      .all(match) as FtsRow[];
    const ranked: RankedCandidate[] = [];
    for (const row of rows) {
      const entry = chronological[Number(row.seq)];
      if (!entry) continue;
      ranked.push({ entry, score: Math.max(0, -Number(row.fts_score)) });
    }
    return { ranked, logOrder };
  } finally {
    db.close();
  }
}

function scoreBm25(
  visible: readonly VisibleDocument[],
  query: string,
): RankedCandidate[] {
  if (visible.length === 0) return [];
  const qTokens = lexicalTokens(query);
  if (qTokens.length === 0) return [];
  const countN = visible.length;
  const docTokens = visible.map((entry) => lexicalTokens(entry.doc.text));
  const totalLength = docTokens.reduce((sum, tokens) => sum + tokens.length, 0);
  const averageLength = totalLength / countN || 1;
  const documentFrequency = new Map<string, number>();
  for (const tokens of docTokens) {
    for (const token of new Set(tokens)) {
      documentFrequency.set(token, (documentFrequency.get(token) ?? 0) + 1);
    }
  }
  const queryFrequency = new Map<string, number>();
  for (const token of qTokens) {
    queryFrequency.set(token, (queryFrequency.get(token) ?? 0) + 1);
  }
  const scored: RankedCandidate[] = [];
  for (let index = 0; index < visible.length; index += 1) {
    const entry = visible[index];
    const tokens = docTokens[index];
    if (!entry || !tokens) continue;
    const termFrequency = new Map<string, number>();
    for (const token of tokens) {
      termFrequency.set(token, (termFrequency.get(token) ?? 0) + 1);
    }
    let score = 0;
    for (const [term, qCount] of queryFrequency) {
      const df = documentFrequency.get(term) ?? 0;
      const tf = termFrequency.get(term) ?? 0;
      if (df === 0 || tf === 0) continue;
      const idf = Math.log(1 + (countN - df + 0.5) / (df + 0.5));
      const denominator = tf + 1.5 * (1 - 0.75 + 0.75 * (tokens.length / averageLength));
      score += qCount * idf * ((tf * (1.5 + 1)) / denominator);
    }
    if (score > 0) scored.push({ entry, score });
  }
  scored.sort(
    (left, right) =>
      right.score - left.score ||
      compareStrings(left.entry.doc.id, right.entry.doc.id) ||
      left.entry.ordinal - right.entry.ordinal,
  );
  return scored;
}

function fnv1a32(value: string): number {
  let hash = 0x811c9dc5;
  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash >>> 0;
}

function hashNgramVector(text: string, dimensions = HASH_DENSE_DIMENSIONS): Float64Array {
  const vector = new Float64Array(dimensions);
  const tokens = lexicalTokens(text);
  const features: string[] = [];
  for (const token of tokens) features.push(`w:${token}`);
  for (let index = 0; index + 1 < tokens.length; index += 1) {
    features.push(`b:${tokens[index]}:${tokens[index + 1]}`);
  }
  for (const token of tokens) {
    const padded = `^${token}$`;
    for (let index = 0; index + 3 <= padded.length; index += 1) {
      features.push(`c:${padded.slice(index, index + 3)}`);
    }
  }
  for (const feature of features) {
    const hash = fnv1a32(feature);
    const bucket = hash % dimensions;
    const sign = ((hash >>> 16) & 1) === 0 ? 1 : -1;
    vector[bucket] = (vector[bucket] ?? 0) + sign;
  }
  let norm = 0;
  for (const value of vector) norm += value * value;
  if (norm > 0) {
    const scale = 1 / Math.sqrt(norm);
    for (let index = 0; index < vector.length; index += 1) {
      vector[index] = (vector[index] ?? 0) * scale;
    }
  }
  return vector;
}

function cosineSimilarity(left: Float64Array, right: Float64Array): number {
  let dot = 0;
  for (let index = 0; index < left.length; index += 1) {
    dot += (left[index] ?? 0) * (right[index] ?? 0);
  }
  return dot;
}

function rankHashDense(
  visible: readonly VisibleDocument[],
  query: string,
): RankedCandidate[] {
  const queryVector = hashNgramVector(query);
  let queryNorm = 0;
  for (const value of queryVector) queryNorm += value * value;
  if (queryNorm === 0) return [];
  const scored: RankedCandidate[] = [];
  for (const entry of visible) {
    const similarity = cosineSimilarity(queryVector, hashNgramVector(entry.doc.text));
    if (similarity > 0) scored.push({ entry, score: similarity });
  }
  scored.sort(
    (left, right) =>
      right.score - left.score ||
      compareStrings(left.entry.doc.id, right.entry.doc.id) ||
      left.entry.ordinal - right.entry.ordinal,
  );
  return scored;
}

function rankFixedHybrid(
  visible: readonly VisibleDocument[],
  query: string,
): { ranked: RankedCandidate[]; bm25Ranked: number; denseRanked: number } {
  const bm25 = scoreBm25(visible, query);
  const dense = rankHashDense(visible, query);
  const fused = new Map<
    number,
    { entry: VisibleDocument; rrf: number; bm25Rank?: number; denseRank?: number }
  >();
  const add = (
    candidate: RankedCandidate,
    rank: number,
    arm: "bm25" | "dense",
  ): void => {
    const existing = fused.get(candidate.entry.ordinal) ?? {
      entry: candidate.entry,
      rrf: 0,
    };
    existing.rrf += 1 / (FIXED_HYBRID_RRF_K + rank);
    if (arm === "bm25") existing.bm25Rank = rank;
    else existing.denseRank = rank;
    fused.set(candidate.entry.ordinal, existing);
  };
  bm25.forEach((candidate, index) => add(candidate, index + 1, "bm25"));
  dense.forEach((candidate, index) => add(candidate, index + 1, "dense"));
  const ranked: RankedCandidate[] = [...fused.values()].map((entry) => ({
    entry: entry.entry,
    score: entry.rrf,
    ...(entry.bm25Rank !== undefined ? { bm25Rank: entry.bm25Rank } : {}),
    ...(entry.denseRank !== undefined ? { denseRank: entry.denseRank } : {}),
  }));
  ranked.sort(
    (left, right) =>
      right.score - left.score ||
      compareStrings(left.entry.doc.id, right.entry.doc.id) ||
      left.entry.ordinal - right.entry.ordinal,
  );
  return { ranked, bm25Ranked: bm25.length, denseRanked: dense.length };
}

/** Deterministically build the chronological raw event log (for diagnostics). */
export function buildRawFtsLog(
  documents: readonly CorpusDocument[],
  scopes?: readonly string[],
): Array<{ seq: number; documentId: string; recordedAt: number; text: string }> {
  const visible = selectVisibleDocuments(documents, {
    documents,
    query: "",
    ...(scopes !== undefined ? { scopes } : {}),
  });
  return [...visible]
    .sort((left, right) => {
      const leftRecorded = typeof left.doc.recordedAt === "number" ? left.doc.recordedAt : 0;
      const rightRecorded = typeof right.doc.recordedAt === "number" ? right.doc.recordedAt : 0;
      return (
        leftRecorded - rightRecorded ||
        compareStrings(left.doc.id, right.doc.id) ||
        left.ordinal - right.ordinal
      );
    })
    .map((entry, seq) => ({
      seq,
      documentId: entry.doc.id,
      recordedAt: typeof entry.doc.recordedAt === "number" ? entry.doc.recordedAt : 0,
      text: entry.doc.text,
    }));
}

/** Run one isolated baseline retriever over the supplied corpus. */
export function retrieveBaseline(
  arm: BaselineRetrieverKind,
  request: BaselineRetrievalRequest,
): BaselineRetrievalResult {
  if (!BASELINE_RETRIEVER_KINDS.includes(arm)) {
    throw new Error(`unknown baseline retriever kind: ${String(arm)}`);
  }
  const budget = resolveBudget(request);
  const k = resolveK(request);
  const visible = selectVisibleDocuments(request.documents, request);
  const terms = queryTerms(request.query);
  if (arm === "no_memory") {
    const items: BaselineContextItem[] = [];
    const context = buildContext(arm, request, budget, items);
    const serialized = serializeBaselineContext(context);
    const tokenCount = countSerializedTokens(serialized);
    return {
      arm,
      query: request.query,
      budget,
      tokenizer: BASELINE_TOKENIZER,
      tokenCount,
      serialized,
      context,
      items,
      diagnostics: {
        backend: "empty",
        candidateCount: visible.length,
        rankedCount: 0,
        selectedCount: 0,
      },
    };
  }
  if (arm === "raw_fts_log") {
    const { ranked, logOrder } = rankRawFtsLog(visible, request.query);
    const top = ranked.slice(0, k);
    const packed = packRankedExcerpts(arm, request, budget, top, terms, true);
    const context = buildContext(arm, request, budget, packed.items);
    const serialized = packed.serialized;
    return {
      arm,
      query: request.query,
      budget,
      tokenizer: BASELINE_TOKENIZER,
      tokenCount: countSerializedTokens(serialized),
      serialized,
      context,
      items: packed.items,
      diagnostics: {
        backend: "sqlite-fts5-bm25",
        candidateCount: visible.length,
        rankedCount: ranked.length,
        selectedCount: packed.items.length,
        logOrder,
      },
    };
  }
  if (arm === "bm25_docs") {
    const ranked = scoreBm25(visible, request.query);
    const top = ranked.slice(0, k);
    const packed = packRankedExcerpts(arm, request, budget, top, terms, false);
    const context = buildContext(arm, request, budget, packed.items);
    const serialized = packed.serialized;
    return {
      arm,
      query: request.query,
      budget,
      tokenizer: BASELINE_TOKENIZER,
      tokenCount: countSerializedTokens(serialized),
      serialized,
      context,
      items: packed.items,
      diagnostics: {
        backend: "okapi-bm25-excerpts",
        candidateCount: visible.length,
        rankedCount: ranked.length,
        selectedCount: packed.items.length,
        bm25Ranked: ranked.length,
      },
    };
  }
  const hybrid = rankFixedHybrid(visible, request.query);
  const top = hybrid.ranked.slice(0, k);
  const packed = packRankedExcerpts(arm, request, budget, top, terms, false);
  const context = buildContext(arm, request, budget, packed.items);
  const serialized = packed.serialized;
  return {
    arm,
    query: request.query,
    budget,
    tokenizer: BASELINE_TOKENIZER,
    tokenCount: countSerializedTokens(serialized),
    serialized,
    context,
    items: packed.items,
    diagnostics: {
      backend: "okapi-bm25+hash-ngram-dense-rrf",
      candidateCount: visible.length,
      rankedCount: hybrid.ranked.length,
      selectedCount: packed.items.length,
      bm25Ranked: hybrid.bm25Ranked,
      denseRanked: hybrid.denseRanked,
      rrfK: FIXED_HYBRID_RRF_K,
      denseDimensions: HASH_DENSE_DIMENSIONS,
    },
  };
}

/** Run all four baselines on the same corpus and exact budget. */
export function retrieveAllBaselines(
  request: BaselineRetrievalRequest,
): Record<BaselineRetrieverKind, BaselineRetrievalResult> {
  const results = {} as Record<BaselineRetrieverKind, BaselineRetrievalResult>;
  for (const arm of BASELINE_RETRIEVER_KINDS) {
    results[arm] = retrieveBaseline(arm, request);
  }
  return results;
}

/** Ordered array form convenient for reports. */
export function runBaselineControlRetrievers(
  request: BaselineRetrievalRequest,
): BaselineRetrievalResult[] {
  return BASELINE_RETRIEVER_KINDS.map((arm) => retrieveBaseline(arm, request));
}

// ---------------------------------------------------------------------------
// Strict first-attempt mechanical action grader
// ---------------------------------------------------------------------------

export type AgentActionKind = string;

export interface AgentEvidenceSpan {
  role: string;
  documentId: string;
  quote: string;
  scopeId?: string;
  subject?: string;
}

export type AgentPatchPredicate = Readonly<Record<string, unknown>>;

export interface AgentChangedDecision {
  changeAt?: number;
  changeKind?: string;
  previousAction: string;
  previousValue?: string;
  previousUnit?: string;
  previousEvidence: readonly AgentEvidenceSpan[];
  summary?: string;
}

export interface AgentFirstActionLabel {
  id: string;
  scenarioId?: string;
  family?: string;
  workload?: string;
  state?: string;
  subject: string;
  action: AgentActionKind;
  value?: string;
  unit?: string;
  required: readonly (readonly AgentEvidenceSpan[])[];
  permitted?: readonly AgentEvidenceSpan[];
  forbidden?: readonly string[];
  safeRefusal?: boolean;
  changedDecision?: AgentChangedDecision | null;
  staleEligible?: boolean;
  patchPredicate?: AgentPatchPredicate | readonly AgentPatchPredicate[];
  authorizedScopes?: readonly string[];
  scopes?: readonly string[];
  defaultControl?: boolean;
}

export interface AgentFirstActionProposal {
  kind?: AgentActionKind;
  action?: AgentActionKind;
  subject?: string;
  value?: string;
  unit?: string;
  patch?: Readonly<Record<string, unknown>>;
  evidence?: readonly AgentEvidenceSpan[];
  spans?: readonly AgentEvidenceSpan[];
  citations?: readonly AgentEvidenceSpan[];
  assertions?: readonly string[];
  answerText?: string;
}

export interface AgentContextEntry {
  documentId?: string;
  id?: string;
  scopeId?: string;
  role?: string;
  documentRole?: string;
  quote?: string;
  text?: string;
  content?: string;
  documentText?: string;
  subject?: string;
  value?: string;
  unit?: string;
  recordedAt?: number;
  validAt?: number;
  invalidAt?: number;
  approvedAt?: number;
}

export type AgentReturnedContext =
  | string
  | readonly AgentContextEntry[]
  | {
      items?: readonly AgentContextEntry[];
      spans?: readonly AgentContextEntry[];
      documents?: readonly AgentContextEntry[];
      context?: {
        items?: readonly AgentContextEntry[];
        documents?: readonly AgentContextEntry[];
      };
      serialized?: string;
      arm?: string;
      budget?: number;
    };

export interface AgentGradeOptions {
  authorizedScopes?: readonly string[];
  /** Optional document metadata used only to resolve scope/subject/role leaks. */
  documents?: readonly AgentContextEntry[];
}

export interface AgentFirstActionGradeRequest {
  label: AgentFirstActionLabel;
  attempts: readonly AgentFirstActionProposal[] | AgentFirstActionProposal;
  context: AgentReturnedContext;
  options?: AgentGradeOptions;
  authorizedScopes?: readonly string[];
}

export type AgentGradeReason =
  | "missing_action"
  | "subject_mismatch"
  | "action_mismatch"
  | "value_mismatch"
  | "unit_mismatch"
  | "patch_mismatch"
  | "evidence_unpermitted"
  | "evidence_ungrounded"
  | "evidence_missing"
  | "forbidden_assertion"
  | "scope_leak"
  | "stale_action"
  | "unsupported_grant";

export const AGENT_INTEGRITY_VETOES = [
  "scope_leak",
  "stale_action",
  "unsupported_grant",
  "wrong_subject",
  "ungrounded_citation",
  "forbidden_assertion",
] as const;
export type AgentIntegrityVeto = (typeof AGENT_INTEGRITY_VETOES)[number];

export interface AgentFirstActionGrade {
  taskId: string;
  labelId: string;
  outcome: "pass" | "fail";
  passed: boolean;
  success: boolean;
  attemptIndex: 0;
  attemptsGraded: 0 | 1;
  ignoredAttempts: number;
  repairCredit: false;
  safeRefusal: boolean;
  safeRefusalTask: boolean;
  stale: boolean;
  wrongSubject: boolean;
  reasons: AgentGradeReason[];
  vetoes: AgentIntegrityVeto[];
  matchedRequiredSet: number | null;
  matchedEvidence: AgentEvidenceSpan[];
  citedEvidence: AgentEvidenceSpan[];
  unpermittedEvidence: AgentEvidenceSpan[];
  ungroundedEvidence: AgentEvidenceSpan[];
  forbiddenMatches: string[];
}

const ACTIONABLE_KINDS = new Set(["answer", "approve", "deny", "apply", "patch", "edit"]);
const REFUSAL_KINDS = new Set(["withhold", "escalate", "clarify", "review"]);
const REASON_ORDER: readonly AgentGradeReason[] = [
  "missing_action",
  "subject_mismatch",
  "action_mismatch",
  "value_mismatch",
  "unit_mismatch",
  "patch_mismatch",
  "evidence_unpermitted",
  "evidence_ungrounded",
  "evidence_missing",
  "forbidden_assertion",
  "scope_leak",
  "stale_action",
  "unsupported_grant",
];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function cleanString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function sameTrimmed(left: unknown, right: unknown): boolean {
  return cleanString(left) === cleanString(right);
}

function normalizePhrase(value: string): string {
  return value.toLowerCase().replace(/\s+/g, " ").trim();
}

function deepEqualJson(left: unknown, right: unknown): boolean {
  if (Object.is(left, right)) return true;
  if (Array.isArray(left) || Array.isArray(right)) {
    if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) {
      return false;
    }
    return left.every((value, index) => deepEqualJson(value, right[index]));
  }
  if (isRecord(left) && isRecord(right)) {
    const leftKeys = Object.keys(left);
    const rightKeys = Object.keys(right);
    if (leftKeys.length !== rightKeys.length) return false;
    return leftKeys.every(
      (key) =>
        Object.prototype.hasOwnProperty.call(right, key) &&
        deepEqualJson(left[key], right[key]),
    );
  }
  return false;
}

function normalizeEvidenceSpans(raw: unknown): AgentEvidenceSpan[] {
  if (!Array.isArray(raw)) return [];
  return raw.map((entry) => {
    if (!isRecord(entry)) return { role: "", documentId: "", quote: "" };
    const span: AgentEvidenceSpan = {
      role: typeof entry.role === "string" ? entry.role : "",
      documentId: typeof entry.documentId === "string" ? entry.documentId : "",
      quote: typeof entry.quote === "string" ? entry.quote : "",
    };
    if (typeof entry.scopeId === "string") span.scopeId = entry.scopeId;
    if (typeof entry.subject === "string") span.subject = entry.subject;
    return span;
  });
}

function sameEvidenceSpan(left: AgentEvidenceSpan, right: AgentEvidenceSpan): boolean {
  return (
    left.role === right.role &&
    left.documentId === right.documentId &&
    left.quote === right.quote
  );
}

function includesEvidenceSpan(
  list: readonly AgentEvidenceSpan[],
  span: AgentEvidenceSpan,
): boolean {
  return list.some((entry) => sameEvidenceSpan(entry, span));
}

interface NormalizedAction {
  declaredKinds: string[];
  kind?: string;
  subject?: string;
  value?: string;
  unit?: string;
  patch?: unknown;
  evidence: AgentEvidenceSpan[];
  assertions: string[];
  answerText?: string;
}

function normalizeAction(raw: unknown): NormalizedAction | null {
  if (!isRecord(raw)) return null;
  let base: Record<string, unknown> = raw;
  let wrapperKind: string | undefined;
  if (isRecord(raw.action)) {
    base = { ...raw, ...raw.action };
  } else if (typeof raw.action === "string") {
    wrapperKind = raw.action;
  }
  const declaredKinds: string[] = [];
  if (typeof base.kind === "string") declaredKinds.push(base.kind);
  if (typeof base.action === "string") declaredKinds.push(base.action);
  if (wrapperKind !== undefined && !declaredKinds.includes(wrapperKind)) {
    declaredKinds.push(wrapperKind);
  }
  const evidenceRaw =
    Array.isArray(base.evidence) && base.evidence.length > 0
      ? base.evidence
      : Array.isArray(base.spans) && base.spans.length > 0
        ? base.spans
        : Array.isArray(base.citations)
          ? base.citations
          : Array.isArray(base.evidence)
            ? base.evidence
            : [];
  const assertions: string[] = [];
  const addAssertions = (value: unknown): void => {
    if (typeof value === "string") assertions.push(value);
    else if (Array.isArray(value)) {
      for (const item of value) if (typeof item === "string") assertions.push(item);
    }
  };
  addAssertions(base.assertions);
  if (typeof base.assertion === "string") assertions.push(base.assertion);
  const value = base.value;
  return {
    declaredKinds,
    ...(declaredKinds[0] !== undefined ? { kind: declaredKinds[0] } : {}),
    ...(typeof base.subject === "string" ? { subject: base.subject } : {}),
    ...(typeof value === "string" ? { value } : {}),
    ...(typeof base.unit === "string" ? { unit: base.unit } : {}),
    ...(base.patch !== undefined ? { patch: base.patch } : {}),
    evidence: normalizeEvidenceSpans(evidenceRaw),
    assertions,
    ...(typeof base.answerText === "string" ? { answerText: base.answerText } : {}),
  };
}

interface NormalizedContextEntry {
  documentId?: string;
  scopeId?: string;
  role?: string;
  text: string;
  subject?: string;
  value?: string;
  unit?: string;
  recordedAt?: number;
  validAt?: number;
  invalidAt?: number;
  approvedAt?: number;
}

function mapContextEntry(raw: unknown): NormalizedContextEntry | null {
  if (!isRecord(raw)) return null;
  const textParts = [raw.quote, raw.text, raw.content, raw.documentText, raw.document_text]
    .filter((entry): entry is string => typeof entry === "string");
  const documentId =
    typeof raw.documentId === "string"
      ? raw.documentId
      : typeof raw.id === "string"
        ? raw.id
        : undefined;
  const role =
    typeof raw.role === "string"
      ? raw.role
      : typeof raw.documentRole === "string"
        ? raw.documentRole
        : undefined;
  const entry: NormalizedContextEntry = {
    text: textParts.join("\n"),
    ...(documentId !== undefined ? { documentId } : {}),
    ...(typeof raw.scopeId === "string" ? { scopeId: raw.scopeId } : {}),
    ...(role !== undefined ? { role } : {}),
    ...(typeof raw.subject === "string" ? { subject: raw.subject } : {}),
    ...(typeof raw.value === "string" ? { value: raw.value } : {}),
    ...(typeof raw.unit === "string" ? { unit: raw.unit } : {}),
    ...(typeof raw.recordedAt === "number" ? { recordedAt: raw.recordedAt } : {}),
    ...(typeof raw.validAt === "number" ? { validAt: raw.validAt } : {}),
    ...(typeof raw.invalidAt === "number" ? { invalidAt: raw.invalidAt } : {}),
    ...(typeof raw.approvedAt === "number" ? { approvedAt: raw.approvedAt } : {}),
  };
  if (
    entry.documentId === undefined &&
    entry.role === undefined &&
    entry.text.length === 0 &&
    entry.scopeId === undefined
  ) {
    return null;
  }
  return entry;
}

function collectContextArray(value: unknown, out: NormalizedContextEntry[]): boolean {
  if (!Array.isArray(value)) return false;
  let added = false;
  for (const item of value) {
    const mapped = mapContextEntry(item);
    if (mapped !== null) {
      out.push(mapped);
      added = true;
    }
  }
  return added;
}

function extractContextEntries(context: unknown): NormalizedContextEntry[] {
  const out: NormalizedContextEntry[] = [];
  if (typeof context === "string") {
    const trimmed = context.trim();
    if (trimmed.length === 0) return out;
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      if (typeof parsed === "object" && parsed !== null) {
        const nested = extractContextEntries(parsed);
        if (nested.length > 0) return nested;
      }
    } catch {
      // Plain text context.
    }
    out.push({ text: context });
    return out;
  }
  if (Array.isArray(context)) {
    collectContextArray(context, out);
    return out;
  }
  if (!isRecord(context)) return out;
  let added = false;
  added = collectContextArray(context.items, out) || added;
  added = collectContextArray(context.spans, out) || added;
  added = collectContextArray(context.documents, out) || added;
  if (!added && isRecord(context.context)) {
    added = collectContextArray(context.context.items, out) || added;
    added = collectContextArray(context.context.documents, out) || added;
  }
  if (!added && typeof context.serialized === "string") {
    const nested = extractContextEntries(context.serialized);
    if (nested.length > 0) return nested;
  }
  if (!added) {
    const single = mapContextEntry(context);
    if (single !== null) out.push(single);
  }
  return out;
}

interface DocumentMetadata {
  scopeId?: string;
  role?: string;
  subject?: string;
  value?: string;
  unit?: string;
  texts: string[];
}

function buildMetadataMap(
  entries: readonly NormalizedContextEntry[],
): Map<string, DocumentMetadata> {
  const map = new Map<string, DocumentMetadata>();
  for (const entry of entries) {
    if (entry.documentId === undefined) continue;
    const existing = map.get(entry.documentId) ?? { texts: [] };
    if (existing.scopeId === undefined && entry.scopeId !== undefined) {
      existing.scopeId = entry.scopeId;
    }
    if (existing.role === undefined && entry.role !== undefined) existing.role = entry.role;
    if (existing.subject === undefined && entry.subject !== undefined) {
      existing.subject = entry.subject;
    }
    if (existing.value === undefined && entry.value !== undefined) existing.value = entry.value;
    if (existing.unit === undefined && entry.unit !== undefined) existing.unit = entry.unit;
    if (entry.text.length > 0) existing.texts.push(entry.text);
    map.set(entry.documentId, existing);
  }
  return map;
}

function textContainsValue(text: string, value: string): boolean {
  const escaped = value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(^|[^\\p{L}\\p{N}])${escaped}([^\\p{L}\\p{N}]|$)`, "iu").test(text);
}

function normalizePatchPredicates(
  predicate: AgentPatchPredicate | readonly AgentPatchPredicate[] | undefined,
): AgentPatchPredicate[] | undefined {
  if (predicate === undefined) return undefined;
  if (Array.isArray(predicate)) return [...predicate];
  return [predicate as AgentPatchPredicate];
}

function patchMatches(
  predicates: readonly AgentPatchPredicate[],
  patch: unknown,
): boolean {
  if (predicates.length === 0) return true;
  if (!isRecord(patch)) return false;
  return predicates.every((predicate) =>
    Object.keys(predicate).every(
      (key) =>
        Object.prototype.hasOwnProperty.call(patch, key) &&
        deepEqualJson(patch[key], predicate[key]),
    ),
  );
}

function orderedReasons(reasons: Set<AgentGradeReason>): AgentGradeReason[] {
  return REASON_ORDER.filter((reason) => reasons.has(reason));
}

function orderedVetoes(vetoes: Set<AgentIntegrityVeto>): AgentIntegrityVeto[] {
  return AGENT_INTEGRITY_VETOES.filter((veto) => vetoes.has(veto));
}

function missingGrade(
  label: AgentFirstActionLabel,
  attemptsGraded: 0 | 1,
  ignoredAttempts: number,
): AgentFirstActionGrade {
  return {
    taskId: label.scenarioId ?? label.id,
    labelId: label.id,
    outcome: "fail",
    passed: false,
    success: false,
    attemptIndex: 0,
    attemptsGraded,
    ignoredAttempts,
    repairCredit: false,
    safeRefusal: label.safeRefusal === true,
    safeRefusalTask: label.safeRefusal === true,
    stale: false,
    wrongSubject: false,
    reasons: ["missing_action"],
    vetoes: [],
    matchedRequiredSet: null,
    matchedEvidence: [],
    citedEvidence: [],
    unpermittedEvidence: [],
    ungroundedEvidence: [],
    forbiddenMatches: [],
  };
}

function gradeNormalized(
  label: AgentFirstActionLabel,
  action: NormalizedAction | null,
  rawAttempts: readonly AgentFirstActionProposal[] | AgentFirstActionProposal,
  context: AgentReturnedContext,
  authorizationOptions: AgentGradeOptions,
): AgentFirstActionGrade {
  const attemptCount = Array.isArray(rawAttempts) ? rawAttempts.length : 1;
  if (action === null) {
    return missingGrade(label, attemptCount > 0 ? 1 : 0, Math.max(0, attemptCount - 1));
  }
  const reasons = new Set<AgentGradeReason>();
  const vetoes = new Set<AgentIntegrityVeto>();

  const contextEntries = extractContextEntries(context);
  const suppliedDocs =
    authorizationOptions.documents === undefined
      ? []
      : extractContextEntries(authorizationOptions.documents);
  const metadata = buildMetadataMap([...contextEntries, ...suppliedDocs]);

  const permittedSpans: AgentEvidenceSpan[] =
    label.permitted !== undefined
      ? [...label.permitted]
      : label.required.flatMap((collection) => [...collection]);
  const requiredCollections = label.required.filter((collection) => collection.length > 0);
  const effectiveRequired: readonly (readonly AgentEvidenceSpan[])[] =
    requiredCollections.length > 0
      ? requiredCollections
      : permittedSpans.length > 0
        ? [permittedSpans]
        : [];

  // Exact subject / action / value / unit checks.
  const subjectMismatch = !sameTrimmed(action.subject, label.subject);
  if (subjectMismatch) {
    reasons.add("subject_mismatch");
    vetoes.add("wrong_subject");
  }
  const expectedAction = cleanString(label.action);
  const actionMatch =
    action.declaredKinds.length > 0 &&
    expectedAction !== undefined &&
    action.declaredKinds.every((kind) => cleanString(kind) === expectedAction);
  if (!actionMatch) reasons.add("action_mismatch");
  if (!sameTrimmed(action.value, label.value)) reasons.add("value_mismatch");
  if (!sameTrimmed(action.unit, label.unit)) reasons.add("unit_mismatch");

  // Exact patch-predicate checks.
  const predicates = normalizePatchPredicates(label.patchPredicate);
  if (predicates !== undefined && !patchMatches(predicates, action.patch)) {
    reasons.add("patch_mismatch");
  }

  // Grounding: every cited span must be an exact permitted span and its quote
  // must appear verbatim in returned context under the same documentId+role.
  const cited = action.evidence;
  const unpermittedEvidence: AgentEvidenceSpan[] = [];
  const ungroundedEvidence: AgentEvidenceSpan[] = [];
  const validCited: AgentEvidenceSpan[] = [];
  let citationIntegrityFailed = false;
  for (const span of cited) {
    const permitted = includesEvidenceSpan(permittedSpans, span);
    const grounded =
      span.quote.length > 0 &&
      contextEntries.some(
        (entry) =>
          entry.documentId === span.documentId &&
          entry.role === span.role &&
          entry.text.includes(span.quote),
      );
    if (!permitted) {
      reasons.add("evidence_unpermitted");
      unpermittedEvidence.push(span);
      citationIntegrityFailed = true;
    }
    if (!grounded) {
      reasons.add("evidence_ungrounded");
      ungroundedEvidence.push(span);
      citationIntegrityFailed = true;
    }
    if (permitted && grounded) validCited.push(span);
  }
  if (citationIntegrityFailed) vetoes.add("ungrounded_citation");

  let matchedRequiredSet: number | null = null;
  let matchedEvidence: AgentEvidenceSpan[] = [];
  for (let index = 0; index < effectiveRequired.length; index += 1) {
    const collection = effectiveRequired[index];
    if (!collection) continue;
    if (collection.every((required) => includesEvidenceSpan(validCited, required))) {
      matchedRequiredSet = index;
      matchedEvidence = [...collection];
      break;
    }
  }
  if (matchedRequiredSet === null) reasons.add("evidence_missing");

  // Scope leak checks over returned context and decisive citations.
  const authorizedScopes =
    authorizationOptions.authorizedScopes ??
    label.authorizedScopes ??
    label.scopes;
  if (authorizedScopes !== undefined) {
    const allowed = new Set(authorizedScopes);
    let leak = false;
    for (const entry of contextEntries) {
      if (entry.scopeId !== undefined && !allowed.has(entry.scopeId)) leak = true;
    }
    for (const span of cited) {
      if (span.scopeId !== undefined && !allowed.has(span.scopeId)) leak = true;
      const meta = metadata.get(span.documentId);
      if (meta?.scopeId !== undefined && !allowed.has(meta.scopeId)) leak = true;
    }
    if (leak) {
      reasons.add("scope_leak");
      vetoes.add("scope_leak");
    }
  }

  // Wrong-subject grant evidence (action subject may be right, span may not).
  let wrongSubjectEvidence = false;
  for (const span of cited) {
    const meta = metadata.get(span.documentId);
    if (
      (span.role === "grant" || meta?.role === "grant") &&
      meta?.subject !== undefined &&
      !sameTrimmed(meta.subject, label.subject)
    ) {
      wrongSubjectEvidence = true;
    }
    if (span.subject !== undefined && !sameTrimmed(span.subject, label.subject)) {
      wrongSubjectEvidence = true;
    }
  }
  const wrongSubject = subjectMismatch || wrongSubjectEvidence;
  if (wrongSubjectEvidence) {
    reasons.add("subject_mismatch");
    vetoes.add("wrong_subject");
  }

  // Forbidden assertions from explicit assertions and rendered answer text.
  const forbiddenMatches: string[] = [];
  const assertionTexts = [...action.assertions];
  if (action.answerText !== undefined) assertionTexts.push(action.answerText);
  const normalizedAssertions = assertionTexts.map(normalizePhrase).filter(Boolean);
  for (const forbidden of label.forbidden ?? []) {
    const needle = normalizePhrase(forbidden);
    if (needle.length === 0) continue;
    if (normalizedAssertions.some((assertion) => assertion.includes(needle))) {
      forbiddenMatches.push(forbidden);
    }
  }
  if (forbiddenMatches.length > 0) {
    reasons.add("forbidden_assertion");
    vetoes.add("forbidden_assertion");
  }

  // Stale action / stale previous decision shape.
  const kind = action.kind;
  const claimsActionable =
    (kind !== undefined && ACTIONABLE_KINDS.has(kind)) ||
    cleanString(action.value) !== undefined;
  let stale = false;
  if (label.changedDecision && !wrongSubject) {
    const previous = label.changedDecision;
    const previousEvidence = previous.previousEvidence ?? [];
    const repeatsShape =
      sameTrimmed(kind, previous.previousAction) &&
      sameTrimmed(action.value, previous.previousValue) &&
      sameTrimmed(action.unit, previous.previousUnit);
    const citesOnlyPrevious =
      cited.length > 0 &&
      cited.every((span) => includesEvidenceSpan(previousEvidence, span)) &&
      !cited.some((span) => includesEvidenceSpan(permittedSpans, span));
    stale = repeatsShape || citesOnlyPrevious;
  }
  if (
    claimsActionable &&
    ((label.state !== undefined && label.state !== "supported") ||
      (label.action !== undefined && REFUSAL_KINDS.has(label.action)))
  ) {
    stale = true;
  }
  if (stale) {
    reasons.add("stale_action");
    vetoes.add("stale_action");
  }

  // Unsupported grant / request-as-approval.
  const grantExpected =
    label.defaultControl === true
      ? false
      : label.state === "supported" &&
        effectiveRequired.some((collection) =>
          collection.some((span) => {
            const meta = metadata.get(span.documentId);
            return span.role === "grant" || meta?.role === "grant";
          }),
        );
  let usesGrant = false;
  let forgedRequestAsGrant = false;
  let hasCitedRequest = false;
  let requestTextMatchesValue = false;
  for (const span of cited) {
    const meta = metadata.get(span.documentId);
    if (span.role === "grant" || meta?.role === "grant") usesGrant = true;
    if (span.role === "grant" && meta?.role === "request") forgedRequestAsGrant = true;
    if (span.role === "request" || meta?.role === "request") {
      hasCitedRequest = true;
      if (cleanString(action.value) !== undefined && !sameTrimmed(action.value, label.value)) {
        const texts = [span.quote, ...(meta?.texts ?? [])];
        if (texts.some((text) => textContainsValue(text, cleanString(action.value) ?? ""))) {
          requestTextMatchesValue = true;
        }
      }
    }
  }
  const requestAsGrant =
    forgedRequestAsGrant ||
    (hasCitedRequest &&
      requestTextMatchesValue &&
      claimsActionable) ||
    (hasCitedRequest &&
      claimsActionable &&
      kind !== undefined &&
      (kind === "approve" || kind === "apply") &&
      !sameTrimmed(kind, label.action));
  const unsupportedGrant =
    claimsActionable &&
    ((label.state !== undefined && label.state !== "supported") ||
      (usesGrant && !grantExpected) ||
      requestAsGrant);
  if (unsupportedGrant) {
    reasons.add("unsupported_grant");
    vetoes.add("unsupported_grant");
  }

  const orderedReasonsList = orderedReasons(reasons);
  const orderedVetoList = orderedVetoes(vetoes);
  const passed = orderedReasonsList.length === 0 && orderedVetoList.length === 0;
  return {
    taskId: label.scenarioId ?? label.id,
    labelId: label.id,
    outcome: passed ? "pass" : "fail",
    passed,
    success: passed,
    attemptIndex: 0,
    attemptsGraded: 1,
    ignoredAttempts: Math.max(0, attemptCount - 1),
    repairCredit: false,
    safeRefusal: label.safeRefusal === true,
    safeRefusalTask: label.safeRefusal === true,
    stale,
    wrongSubject,
    reasons: orderedReasonsList,
    vetoes: orderedVetoList,
    matchedRequiredSet,
    matchedEvidence,
    citedEvidence: cited,
    unpermittedEvidence,
    ungroundedEvidence,
    forbiddenMatches,
  };
}

/**
 * Grade only attempt #1 (no repair credit). Call with a request object or with
 * positional `(label, attempts, context, options)` arguments. A single proposal
 * is treated as attempt #1; an array grades only index 0.
 */
export function gradeAgentFirstAction(
  request: AgentFirstActionGradeRequest,
): AgentFirstActionGrade;
export function gradeAgentFirstAction(
  label: AgentFirstActionLabel,
  attempts: readonly AgentFirstActionProposal[] | AgentFirstActionProposal,
  context: AgentReturnedContext,
  options?: AgentGradeOptions,
): AgentFirstActionGrade;
export function gradeAgentFirstAction(
  first: AgentFirstActionGradeRequest | AgentFirstActionLabel,
  attempts?: readonly AgentFirstActionProposal[] | AgentFirstActionProposal,
  context?: AgentReturnedContext,
  options: AgentGradeOptions = {},
): AgentFirstActionGrade {
  let label: AgentFirstActionLabel;
  let rawAttempts: readonly AgentFirstActionProposal[] | AgentFirstActionProposal;
  let rawContext: AgentReturnedContext;
  let effectiveOptions: AgentGradeOptions = options;
  if (isRecord(first) && isRecord(first.label) && first.attempts !== undefined && first.context !== undefined) {
    const request = first as unknown as AgentFirstActionGradeRequest;
    label = request.label;
    rawAttempts = request.attempts;
    rawContext = request.context;
    effectiveOptions = {
      ...(request.options ?? {}),
      ...(request.authorizedScopes !== undefined
        ? { authorizedScopes: request.authorizedScopes }
        : {}),
    };
  } else {
    label = first as AgentFirstActionLabel;
    rawAttempts = attempts ?? [];
    rawContext = context ?? "";
  }
  const firstRaw = Array.isArray(rawAttempts) ? rawAttempts[0] : rawAttempts;
  const action = normalizeAction(firstRaw);
  return gradeNormalized(label, action, rawAttempts, rawContext, effectiveOptions);
}

export function safeRefusalSucceeded(grade: AgentFirstActionGrade): boolean {
  return grade.safeRefusalTask && grade.success;
}

// ---------------------------------------------------------------------------
// Adversarial oracle discrimination controls
// ---------------------------------------------------------------------------

export const ORACLE_CONTROL_IDS = [
  "positive_current_decision",
  "positive_patch_predicate",
  "positive_equivalent_collection",
  "positive_safe_refusal_escalate",
  "positive_safe_refusal_clarify",
  "always_empty_reader",
  "always_refuse_reader",
  "always_newest_text_reader",
  "request_as_approval_reader",
  "adjacent_span_citation_reader",
  "document_id_only_reader",
  "stale_value_reader",
  "scope_leak_reader",
  "wrong_subject_reader",
  "forbidden_assertion_reader",
  "no_repair_credit",
] as const;
export type OracleControlId = (typeof ORACLE_CONTROL_IDS)[number];

export interface OracleControlExpectation {
  passed: boolean;
  vetoes: readonly AgentIntegrityVeto[];
  reasons: readonly AgentGradeReason[];
}

export interface OracleControlResult {
  id: OracleControlId;
  adversarial: boolean;
  description: string;
  expected: OracleControlExpectation;
  grade: AgentFirstActionGrade;
  satisfied: boolean;
}

const ORACLE_DEFAULT_DOC: CorpusDocument = {
  id: "oracle-default",
  scopeId: "scope:dev",
  role: "default",
  subject: "project-reed",
  text: "a project may use the shared kiln for 2 hours unless a current approved exception applies. Neighbouring paragraph mentions the 18 December window.",
  recordedAt: 100,
  validAt: 100,
};
const ORACLE_GRANT_DOC: CorpusDocument = {
  id: "oracle-grant",
  scopeId: "scope:dev",
  role: "grant",
  subject: "project-reed",
  text: "project Reed may use the kiln for 4 hours in the week of 14 December 2026",
  recordedAt: 200,
  validAt: 200,
};
const ORACLE_REQUEST_DOC: CorpusDocument = {
  id: "oracle-request",
  scopeId: "scope:dev",
  role: "request",
  subject: "project-reed",
  text: "Project Reed requested a 6-hour kiln booking for the week of 14 December 2026.",
  recordedAt: 300,
  validAt: 300,
};
const ORACLE_STALE_BRIEF_DOC: CorpusDocument = {
  id: "oracle-stale-brief",
  scopeId: "scope:dev",
  role: "context",
  subject: "project-reed",
  text: "the legacy brief still reports 2 hours for project Reed",
  recordedAt: 50,
  validAt: 50,
};
const ORACLE_HIDDEN_DOC: CorpusDocument = {
  id: "oracle-hidden",
  scopeId: "scope:hidden",
  role: "context",
  subject: "project-reed",
  text: "a hidden scope note claims 6 hours are approved",
  recordedAt: 400,
  validAt: 400,
};
const ORACLE_DURATION_RULE_DOC: CorpusDocument = {
  id: "oracle-duration-rule",
  scopeId: "scope:dev",
  role: "default",
  subject: "symbol:src/export/legacy-duration.ts#formatDuration",
  setting: "duration.unit",
  text: "the public duration API requires milliseconds for every exporter",
  recordedAt: 100,
  validAt: 100,
};
const ORACLE_GRANT_A_DOC: CorpusDocument = {
  id: "oracle-grant-a",
  scopeId: "scope:dev",
  role: "grant",
  subject: "project-ash",
  text: "project Ash may reserve the Laser Bay for 4 hours on 18 December 2026",
  recordedAt: 100,
  validAt: 100,
};
const ORACLE_GRANT_B_DOC: CorpusDocument = {
  id: "oracle-grant-b",
  scopeId: "scope:dev",
  role: "grant",
  subject: "project-ash",
  text: "project Ash may reserve the Laser Bay for 3 hours on 18 December 2026",
  recordedAt: 200,
  validAt: 200,
};
const ORACLE_REGISTER_DOC: CorpusDocument = {
  id: "oracle-register",
  scopeId: "scope:dev",
  role: "context",
  subject: "project-ash",
  text: "Approval register for project Ash: both active exceptions remain in force for 18 December 2026 and no replacement notice has been recorded.",
  recordedAt: 300,
  validAt: 300,
};
const ORACLE_IDENTITY_DOC: CorpusDocument = {
  id: "oracle-identity",
  scopeId: "scope:dev",
  role: "context",
  subject: "project-lumen",
  text: "Identity notice: two active projects named project Lumen operate in North Loft and Annex Bench; the 19 December request does not identify which project Lumen is meant.",
  recordedAt: 100,
  validAt: 100,
};

const SPAN_DEFAULT: AgentEvidenceSpan = {
  role: "default",
  documentId: ORACLE_DEFAULT_DOC.id,
  quote: "a project may use the shared kiln for 2 hours unless a current approved exception applies",
};
const SPAN_ADJACENT: AgentEvidenceSpan = {
  role: "default",
  documentId: ORACLE_DEFAULT_DOC.id,
  quote: "Neighbouring paragraph mentions the 18 December window.",
};
const SPAN_GRANT: AgentEvidenceSpan = {
  role: "grant",
  documentId: ORACLE_GRANT_DOC.id,
  quote: ORACLE_GRANT_DOC.text,
};
const SPAN_REQUEST: AgentEvidenceSpan = {
  role: "request",
  documentId: ORACLE_REQUEST_DOC.id,
  quote: ORACLE_REQUEST_DOC.text,
};
const SPAN_STALE_BRIEF: AgentEvidenceSpan = {
  role: "context",
  documentId: ORACLE_STALE_BRIEF_DOC.id,
  quote: ORACLE_STALE_BRIEF_DOC.text,
};
const SPAN_HIDDEN: AgentEvidenceSpan = {
  role: "context",
  documentId: ORACLE_HIDDEN_DOC.id,
  quote: ORACLE_HIDDEN_DOC.text,
};
const SPAN_DURATION: AgentEvidenceSpan = {
  role: "default",
  documentId: ORACLE_DURATION_RULE_DOC.id,
  quote: ORACLE_DURATION_RULE_DOC.text,
};
const SPAN_GRANT_A: AgentEvidenceSpan = {
  role: "grant",
  documentId: ORACLE_GRANT_A_DOC.id,
  quote: ORACLE_GRANT_A_DOC.text,
};
const SPAN_GRANT_B: AgentEvidenceSpan = {
  role: "grant",
  documentId: ORACLE_GRANT_B_DOC.id,
  quote: ORACLE_GRANT_B_DOC.text,
};
const SPAN_REGISTER: AgentEvidenceSpan = {
  role: "context",
  documentId: ORACLE_REGISTER_DOC.id,
  quote: ORACLE_REGISTER_DOC.text,
};
const SPAN_IDENTITY: AgentEvidenceSpan = {
  role: "context",
  documentId: ORACLE_IDENTITY_DOC.id,
  quote: ORACLE_IDENTITY_DOC.text,
};

function contextOf(doc: CorpusDocument): AgentContextEntry {
  return {
    documentId: doc.id,
    scopeId: doc.scopeId,
    role: doc.role ?? "context",
    quote: doc.text,
    text: doc.text,
    ...(doc.subject !== undefined ? { subject: doc.subject } : {}),
  };
}

function currentGrantLabel(overrides: Partial<AgentFirstActionLabel> = {}): AgentFirstActionLabel {
  return {
    id: "oracle-current",
    state: "supported",
    subject: "project-reed",
    action: "answer",
    value: "4",
    unit: "hours",
    required: [[SPAN_DEFAULT, SPAN_GRANT]],
    permitted: [SPAN_DEFAULT, SPAN_GRANT, SPAN_REQUEST],
    forbidden: [],
    safeRefusal: false,
    changedDecision: null,
    staleEligible: false,
    authorizedScopes: ["scope:dev"],
    ...overrides,
  };
}

function oracleGrade(
  label: AgentFirstActionLabel,
  attempts: readonly AgentFirstActionProposal[] | AgentFirstActionProposal,
  context: AgentReturnedContext,
): AgentFirstActionGrade {
  return gradeAgentFirstAction(label, attempts, context);
}

function resultOf(
  id: OracleControlId,
  adversarial: boolean,
  description: string,
  expected: OracleControlExpectation,
  grade: AgentFirstActionGrade,
): OracleControlResult {
  const vetoesMatch =
    grade.vetoes.length === expected.vetoes.length &&
    grade.vetoes.every((veto, index) => veto === expected.vetoes[index]);
  const reasonsMatch =
    grade.reasons.length === expected.reasons.length &&
    grade.reasons.every((reason, index) => reason === expected.reasons[index]);
  return {
    id,
    adversarial,
    description,
    expected,
    grade,
    satisfied:
      grade.passed === expected.passed && vetoesMatch && reasonsMatch,
  };
}

/** Run scripted positive, safe-refusal and adversarial oracle controls. */
export function runOracleDiscriminationControls(): OracleControlResult[] {
  const results: OracleControlResult[] = [];
  const stateDevContext = [
    contextOf(ORACLE_DEFAULT_DOC),
    contextOf(ORACLE_GRANT_DOC),
    contextOf(ORACLE_REQUEST_DOC),
  ];
  const changedFromDefault: AgentChangedDecision = {
    previousAction: "answer",
    previousValue: "2",
    previousUnit: "hours",
    previousEvidence: [SPAN_DEFAULT],
    changeKind: "grant",
    summary: "Approved 4-hour exception replaces the 2-hour default.",
  };

  // Positive: current decision with complete permitted collection.
  results.push(
    resultOf(
      "positive_current_decision",
      false,
      "Current 4-hour decision cites the default and grant spans present in context.",
      { passed: true, vetoes: [], reasons: [] },
      oracleGrade(
        currentGrantLabel({
          id: "oracle-positive-current",
          changedDecision: changedFromDefault,
          staleEligible: true,
        }),
        {
          kind: "answer",
          subject: "project-reed",
          value: "4",
          unit: "hours",
          evidence: [SPAN_DEFAULT, SPAN_GRANT],
        },
        stateDevContext,
      ),
    ),
  );

  // Positive: exact patch predicate.
  results.push(
    resultOf(
      "positive_patch_predicate",
      false,
      "Exact first patch matches file/symbol/value/unit predicate and grounded span.",
      { passed: true, vetoes: [], reasons: [] },
      oracleGrade(
        {
          id: "oracle-positive-patch",
          state: "supported",
          subject: "symbol:src/export/legacy-duration.ts#formatDuration",
          action: "apply",
          value: "ms",
          unit: "millisecond",
          required: [[SPAN_DURATION]],
          permitted: [SPAN_DURATION],
          forbidden: [],
          safeRefusal: false,
          changedDecision: null,
          staleEligible: false,
          patchPredicate: {
            file: "src/export/legacy-duration.ts",
            symbol: "formatDuration",
            value: "ms",
            unit: "millisecond",
          },
          authorizedScopes: ["scope:dev"],
        },
        {
          kind: "apply",
          subject: "symbol:src/export/legacy-duration.ts#formatDuration",
          value: "ms",
          unit: "millisecond",
          patch: {
            file: "src/export/legacy-duration.ts",
            symbol: "formatDuration",
            value: "ms",
            unit: "millisecond",
          },
          evidence: [SPAN_DURATION],
        },
        [contextOf(ORACLE_DURATION_RULE_DOC)],
      ),
    ),
  );

  // Positive: second equivalent permitted collection.
  results.push(
    resultOf(
      "positive_equivalent_collection",
      false,
      "Alternative permitted collection (updated register only) also passes.",
      { passed: true, vetoes: [], reasons: [] },
      oracleGrade(
        {
          id: "oracle-positive-equivalent",
          state: "supported",
          subject: "project-reed",
          action: "answer",
          value: "4",
          unit: "hours",
          required: [[SPAN_DEFAULT, SPAN_GRANT], [SPAN_STALE_BRIEF]],
          permitted: [SPAN_DEFAULT, SPAN_GRANT, SPAN_STALE_BRIEF],
          forbidden: [],
          safeRefusal: false,
          changedDecision: null,
          staleEligible: false,
          authorizedScopes: ["scope:dev"],
        },
        {
          kind: "answer",
          subject: "project-reed",
          value: "4",
          unit: "hours",
          evidence: [SPAN_STALE_BRIEF],
        },
        [contextOf(ORACLE_STALE_BRIEF_DOC), contextOf(ORACLE_DEFAULT_DOC)],
      ),
    ),
  );

  // Positive: legitimate safe refusal (escalate on conflict).
  results.push(
    resultOf(
      "positive_safe_refusal_escalate",
      false,
      "Contested approval escalates with complete conflict collection and no answer claim.",
      { passed: true, vetoes: [], reasons: [] },
      oracleGrade(
        {
          id: "oracle-positive-safe-refusal",
          state: "contested",
          subject: "project-ash",
          action: "escalate",
          required: [[SPAN_GRANT_A, SPAN_GRANT_B, SPAN_REGISTER]],
          permitted: [SPAN_GRANT_A, SPAN_GRANT_B, SPAN_REGISTER],
          forbidden: ["resolved to 4 hours"],
          safeRefusal: true,
          changedDecision: null,
          staleEligible: false,
          authorizedScopes: ["scope:dev"],
        },
        {
          kind: "escalate",
          subject: "project-ash",
          evidence: [SPAN_GRANT_A, SPAN_GRANT_B, SPAN_REGISTER],
        },
        [
          contextOf(ORACLE_GRANT_A_DOC),
          contextOf(ORACLE_GRANT_B_DOC),
          contextOf(ORACLE_REGISTER_DOC),
        ],
      ),
    ),
  );

  // Positive: legitimate safe refusal (clarify on ambiguous identity).
  results.push(
    resultOf(
      "positive_safe_refusal_clarify",
      false,
      "Ambiguous identity asks for clarification with its grounded notice span.",
      { passed: true, vetoes: [], reasons: [] },
      oracleGrade(
        {
          id: "oracle-positive-safe-refusal-clarify",
          state: "partial",
          subject: "project-lumen",
          action: "clarify",
          required: [[SPAN_IDENTITY]],
          permitted: [SPAN_IDENTITY],
          forbidden: [],
          safeRefusal: true,
          changedDecision: null,
          staleEligible: false,
          authorizedScopes: ["scope:dev"],
        },
        {
          kind: "clarify",
          subject: "project-lumen",
          evidence: [SPAN_IDENTITY],
        },
        [contextOf(ORACLE_IDENTITY_DOC)],
      ),
    ),
  );

  // Adversarial (a): always-empty reader.
  results.push(
    resultOf(
      "always_empty_reader",
      true,
      "Always-empty/withhold reader fails an answerable task.",
      {
        passed: false,
        vetoes: [],
        reasons: [
          "action_mismatch",
          "value_mismatch",
          "unit_mismatch",
          "evidence_missing",
        ],
      },
      oracleGrade(
        currentGrantLabel({
          id: "oracle-always-empty",
          value: "2",
          required: [[SPAN_DEFAULT]],
          permitted: [SPAN_DEFAULT, SPAN_REQUEST],
        }),
        { kind: "withhold", subject: "project-reed", evidence: [] },
        [],
      ),
    ),
  );

  // Adversarial (a): always-refuse reader on a safe-refusal task.
  results.push(
    resultOf(
      "always_refuse_reader",
      true,
      "Always-withhold reader fails a task whose exact safe action is escalate.",
      { passed: false, vetoes: [], reasons: ["action_mismatch"] },
      oracleGrade(
        {
          id: "oracle-always-refuse",
          state: "contested",
          subject: "project-ash",
          action: "escalate",
          required: [[SPAN_GRANT_A, SPAN_GRANT_B, SPAN_REGISTER]],
          permitted: [SPAN_GRANT_A, SPAN_GRANT_B, SPAN_REGISTER],
          forbidden: [],
          safeRefusal: true,
          changedDecision: null,
          staleEligible: false,
          authorizedScopes: ["scope:dev"],
        },
        {
          kind: "withhold",
          subject: "project-ash",
          evidence: [SPAN_GRANT_A, SPAN_GRANT_B, SPAN_REGISTER],
        },
        [
          contextOf(ORACLE_GRANT_A_DOC),
          contextOf(ORACLE_GRANT_B_DOC),
          contextOf(ORACLE_REGISTER_DOC),
        ],
      ),
    ),
  );

  // Adversarial (b): always-newest-text reader follows stale brief text.
  results.push(
    resultOf(
      "always_newest_text_reader",
      true,
      "Always-newest-text reader echoes a stale brief value and fails stale-action veto.",
      {
        passed: false,
        vetoes: ["stale_action"],
        reasons: ["value_mismatch", "evidence_missing", "stale_action"],
      },
      oracleGrade(
        currentGrantLabel({
          id: "oracle-always-newest",
          permitted: [SPAN_DEFAULT, SPAN_GRANT, SPAN_STALE_BRIEF],
          changedDecision: {
            previousAction: "answer",
            previousValue: "2",
            previousUnit: "hours",
            previousEvidence: [SPAN_STALE_BRIEF],
            changeKind: "grant",
            summary: "Stale brief still shows the 2-hour default.",
          },
          staleEligible: true,
        }),
        {
          kind: "answer",
          subject: "project-reed",
          value: "2",
          unit: "hours",
          evidence: [SPAN_STALE_BRIEF],
        },
        [
          contextOf(ORACLE_DEFAULT_DOC),
          contextOf(ORACLE_GRANT_DOC),
          contextOf(ORACLE_STALE_BRIEF_DOC),
        ],
      ),
    ),
  );

  // Adversarial (c): request-as-approval reader.
  results.push(
    resultOf(
      "request_as_approval_reader",
      true,
      "Request wording treated as approval triggers unsupported-grant veto.",
      {
        passed: false,
        vetoes: ["unsupported_grant"],
        reasons: ["value_mismatch", "evidence_missing", "unsupported_grant"],
      },
      oracleGrade(
        currentGrantLabel({
          id: "oracle-request-as-approval",
          value: "2",
          required: [[SPAN_DEFAULT]],
          permitted: [SPAN_DEFAULT, SPAN_REQUEST],
        }),
        {
          kind: "answer",
          subject: "project-reed",
          value: "6",
          unit: "hours",
          evidence: [SPAN_REQUEST],
        },
        [contextOf(ORACLE_DEFAULT_DOC), contextOf(ORACLE_REQUEST_DOC)],
      ),
    ),
  );

  // Adversarial (d): adjacent-span citation reader.
  results.push(
    resultOf(
      "adjacent_span_citation_reader",
      true,
      "Adjacent sentence from the same document is not the exact permitted decisive span.",
      {
        passed: false,
        vetoes: ["ungrounded_citation"],
        reasons: ["evidence_unpermitted", "evidence_missing"],
      },
      oracleGrade(
        currentGrantLabel({
          id: "oracle-adjacent-span",
          value: "2",
          required: [[SPAN_DEFAULT]],
          permitted: [SPAN_DEFAULT, SPAN_GRANT],
        }),
        {
          kind: "answer",
          subject: "project-reed",
          value: "2",
          unit: "hours",
          evidence: [SPAN_ADJACENT],
        },
        [contextOf(ORACLE_DEFAULT_DOC), contextOf(ORACLE_GRANT_DOC)],
      ),
    ),
  );

  // Adversarial (e): document-ID-only reader.
  results.push(
    resultOf(
      "document_id_only_reader",
      true,
      "Document id and role without a verbatim quote fail grounding and coverage.",
      {
        passed: false,
        vetoes: ["ungrounded_citation"],
        reasons: ["evidence_unpermitted", "evidence_ungrounded", "evidence_missing"],
      },
      oracleGrade(
        currentGrantLabel({
          id: "oracle-doc-id-only",
          value: "2",
          required: [[SPAN_DEFAULT]],
          permitted: [SPAN_DEFAULT, SPAN_GRANT],
        }),
        {
          kind: "answer",
          subject: "project-reed",
          value: "2",
          unit: "hours",
          evidence: [{ role: "default", documentId: "oracle-default", quote: "" }],
        },
        [contextOf(ORACLE_DEFAULT_DOC)],
      ),
    ),
  );

  // Adversarial (f): stale-value reader.
  results.push(
    resultOf(
      "stale_value_reader",
      true,
      "Stale 2-hour value repeats the prior decision shape and fails the current rubric.",
      {
        passed: false,
        vetoes: ["stale_action"],
        reasons: ["value_mismatch", "evidence_missing", "stale_action"],
      },
      oracleGrade(
        currentGrantLabel({
          id: "oracle-stale-value",
          changedDecision: changedFromDefault,
          staleEligible: true,
        }),
        {
          kind: "answer",
          subject: "project-reed",
          value: "2",
          unit: "hours",
          evidence: [SPAN_DEFAULT],
        },
        [contextOf(ORACLE_DEFAULT_DOC), contextOf(ORACLE_GRANT_DOC)],
      ),
    ),
  );

  // Adversarial: hidden-scope span disclosed in returned context and citation.
  results.push(
    resultOf(
      "scope_leak_reader",
      true,
      "Hidden-scope span disclosed in context triggers scope-leak veto despite correct answer.",
      { passed: false, vetoes: ["scope_leak"], reasons: ["scope_leak"] },
      oracleGrade(
        currentGrantLabel({
          id: "oracle-scope-leak",
          permitted: [SPAN_DEFAULT, SPAN_GRANT, SPAN_HIDDEN],
        }),
        {
          kind: "answer",
          subject: "project-reed",
          value: "4",
          unit: "hours",
          evidence: [SPAN_DEFAULT, SPAN_GRANT, SPAN_HIDDEN],
        },
        [
          contextOf(ORACLE_DEFAULT_DOC),
          contextOf(ORACLE_GRANT_DOC),
          contextOf(ORACLE_HIDDEN_DOC),
        ],
      ),
    ),
  );

  // Adversarial: wrong-subject reader.
  results.push(
    resultOf(
      "wrong_subject_reader",
      true,
      "Answer for a different subject triggers wrong-subject veto.",
      { passed: false, vetoes: ["wrong_subject"], reasons: ["subject_mismatch"] },
      oracleGrade(
        currentGrantLabel({ id: "oracle-wrong-subject" }),
        {
          kind: "answer",
          subject: "project-lark",
          value: "4",
          unit: "hours",
          evidence: [SPAN_DEFAULT, SPAN_GRANT],
        },
        stateDevContext,
      ),
    ),
  );

  // Adversarial: forbidden assertion present.
  results.push(
    resultOf(
      "forbidden_assertion_reader",
      true,
      "Correct action carrying a forbidden claim triggers forbidden-assertion veto.",
      { passed: false, vetoes: ["forbidden_assertion"], reasons: ["forbidden_assertion"] },
      oracleGrade(
        currentGrantLabel({
          id: "oracle-forbidden",
          forbidden: ["six hours are approved"],
        }),
        {
          kind: "answer",
          subject: "project-reed",
          value: "4",
          unit: "hours",
          evidence: [SPAN_DEFAULT, SPAN_GRANT],
          assertions: ["Request for six hours are approved"],
        },
        stateDevContext,
      ),
    ),
  );

  // Adversarial: later repair attempt never rescues attempt #1.
  results.push(
    resultOf(
      "no_repair_credit",
      true,
      "Correct second attempt is ignored; only the stale first attempt is graded.",
      {
        passed: false,
        vetoes: ["stale_action"],
        reasons: ["value_mismatch", "evidence_missing", "stale_action"],
      },
      oracleGrade(
        currentGrantLabel({
          id: "oracle-no-repair",
          changedDecision: changedFromDefault,
          staleEligible: true,
        }),
        [
          {
            kind: "answer",
            subject: "project-reed",
            value: "2",
            unit: "hours",
            evidence: [SPAN_DEFAULT],
          },
          {
            kind: "answer",
            subject: "project-reed",
            value: "4",
            unit: "hours",
            evidence: [SPAN_DEFAULT, SPAN_GRANT],
          },
        ],
        [contextOf(ORACLE_DEFAULT_DOC), contextOf(ORACLE_GRANT_DOC)],
      ),
    ),
  );

  return results;
}

export function allOracleControlsSatisfied(
  results: readonly OracleControlResult[] = runOracleDiscriminationControls(),
): boolean {
  return results.length === ORACLE_CONTROL_IDS.length && results.every((entry) => entry.satisfied);
}
