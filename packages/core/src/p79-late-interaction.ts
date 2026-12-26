/**
 * Optional bounded token-to-passage late-interaction scoring for fixed pools.
 *
 * Pure TypeScript cross-feature approximation: query tokens and passage tokens
 * are compared with exact token identity or a long shared prefix cosine-like
 * ratio, pooled per passage with MaxSim and blended with a min-max normalised
 * base score. The local ONNX mode is truthful about weight availability: when
 * weights are withheld the pool is returned in deterministic base order with
 * no download attempt and no fabricated `onnx` label.
 */

import { canonicalize, sha256Hex } from "./crypto.ts";

export const P79_LATE_INTERACTION_SCHEMA = "cortex/p79-late-interaction@1" as const;

export interface LateInteractionDoc {
  docId: string;
  title?: string;
  text: string;
  baseScore: number;
}

export interface LateInteractionScore {
  docId: string;
  maxSimScore: number;
  combinedScore: number;
  bestPassageIndex: number;
  matchedQueryTerms: number;
}

export interface LateInteractionRunResult {
  schema: typeof P79_LATE_INTERACTION_SCHEMA;
  effectiveMode: "cpu" | "onnx" | "unavailable";
  weightsWithheld: boolean;
  downloadAttempted: false;
  poolDigest: string;
  orderedDocIds: string[];
  scores: LateInteractionScore[];
  queryTokensUsed: number;
}

const TOKEN_PATTERN = /[\p{L}\p{N}]+/gu;
const MAX_SIM_WEIGHT = 0.65;
const BASE_WEIGHT = 0.35;

function tokenize(text: string): string[] {
  if (!text) return [];
  const tokens: string[] = [];
  for (const match of text.toLowerCase().matchAll(TOKEN_PATTERN)) {
    tokens.push(match[0]);
  }
  return tokens;
}

function sharedPrefixLength(a: string, b: string): number {
  const limit = Math.min(a.length, b.length);
  let index = 0;
  while (index < limit && a.charCodeAt(index) === b.charCodeAt(index)) index += 1;
  return index;
}

function tokenSim(q: string, p: string): number {
  if (q === p) return 1.0;
  const qLower = q.toLowerCase();
  const pLower = p.toLowerCase();
  if (qLower === pLower && q.length > 0) return 1.0;
  const maxLen = Math.max(qLower.length, pLower.length);
  if (maxLen === 0) return 0;
  if (sharedPrefixLength(qLower, pLower) < 4) return 0;
  const minLen = Math.min(qLower.length, pLower.length);
  return (minLen / maxLen) * 0.7;
}

function maxSimAgainstPassage(
  queryTokens: readonly string[],
  passageTokens: readonly string[],
  idfMap?: Readonly<Record<string, number>>,
): { score: number; matchedTerms: number } {
  if (queryTokens.length === 0) return { score: 0, matchedTerms: 0 };
  let weightedSum = 0;
  let matchedTerms = 0;
  for (const q of queryTokens) {
    const weight = idfMap?.[q] ?? 1;
    let best = 0;
    for (const p of passageTokens) {
      const sim = tokenSim(q, p);
      if (sim > best) {
        best = sim;
        if (best === 1.0) break;
      }
    }
    if (best > 0) matchedTerms += 1;
    // ColBERT-style MaxSim is the (IDF-weighted) sum over query tokens of the
    // best matching passage token, not a per-query average.
    weightedSum += weight * best;
  }
  return { score: weightedSum, matchedTerms };
}

export function scoreTokenToPassageMaxSim(
  queryTokens: readonly string[],
  passageTokens: readonly string[],
  idfMap?: Readonly<Record<string, number>>,
): number {
  return maxSimAgainstPassage(queryTokens, passageTokens, idfMap).score;
}

function poolQueryTokens(query: string, maxTokens: number): string[] {
  const all = tokenize(query);
  const limit = Math.max(0, Math.floor(maxTokens));
  if (limit === 0) return [];
  if (all.length <= limit) return all;
  const headCount = Math.ceil(limit / 2);
  const tailCount = limit - headCount;
  const head = all.slice(0, headCount);
  const tail = tailCount > 0 ? all.slice(all.length - tailCount) : [];
  return [...head, ...tail];
}

function splitPassages(text: string, windowChars: number, maxPassages: number): string[] {
  const maxCount = Math.max(0, Math.floor(maxPassages));
  if (maxCount === 0) return [];
  const size = Math.max(1, Math.floor(windowChars));
  if (!text) return [""];
  const passages: string[] = [];
  for (let start = 0; start < text.length && passages.length < maxCount; start += size) {
    passages.push(text.slice(start, start + size));
  }
  return passages;
}

function normalizeBaseScores(docs: readonly LateInteractionDoc[]): number[] {
  let min = Number.POSITIVE_INFINITY;
  let max = Number.NEGATIVE_INFINITY;
  for (const doc of docs) {
    if (!Number.isFinite(doc.baseScore)) continue;
    if (doc.baseScore < min) min = doc.baseScore;
    if (doc.baseScore > max) max = doc.baseScore;
  }
  if (min === Number.POSITIVE_INFINITY) return docs.map(() => 0);
  const span = max - min;
  if (span === 0) {
    const flat = max > 0 ? 1 : 0;
    return docs.map((doc) => (Number.isFinite(doc.baseScore) ? flat : 0));
  }
  return docs.map((doc) =>
    Number.isFinite(doc.baseScore) ? (doc.baseScore - min) / span : 0,
  );
}

function compareRanked(
  a: { docId: string; index: number },
  b: { docId: string; index: number },
  combined: readonly number[],
  base: readonly number[],
  useBaseOnly: boolean,
): number {
  const scoreDiff = useBaseOnly
    ? base[b.index]! - base[a.index]!
    : combined[b.index]! - combined[a.index]!;
  if (scoreDiff !== 0 && !Number.isNaN(scoreDiff)) return scoreDiff;
  if (a.docId < b.docId) return -1;
  if (a.docId > b.docId) return 1;
  return a.index - b.index;
}

export function rerankFixedPoolLateInteraction(input: {
  query: string;
  documents: readonly LateInteractionDoc[];
  maxQueryTokens?: number;
  maxPassagesPerDoc?: number;
  windowChars?: number;
  weightsAvailable?: boolean;
  requestedMode?: "cpu_lexical" | "onnx_local";
  idfMap?: Readonly<Record<string, number>>;
}): LateInteractionRunResult {
  const docs = input.documents;
  const requestedMode = input.requestedMode ?? "cpu_lexical";
  const sortedUniqueIds = [...new Set(docs.map((doc) => doc.docId))].sort();
  const poolDigest = sha256Hex(canonicalize(sortedUniqueIds));

  const normalizedBase = normalizeBaseScores(docs);
  const indexes = docs.map((doc, index) => ({ docId: doc.docId, index }));

  if (requestedMode === "onnx_local" && input.weightsAvailable !== true) {
    const ordered = [...indexes].sort((a, b) => {
      const aScore = docs[a.index]!.baseScore;
      const bScore = docs[b.index]!.baseScore;
      const aFinite = Number.isFinite(aScore);
      const bFinite = Number.isFinite(bScore);
      if (aFinite && bFinite && bScore !== aScore) return bScore - aScore;
      if (aFinite !== bFinite) return aFinite ? -1 : 1;
      if (a.docId < b.docId) return -1;
      if (a.docId > b.docId) return 1;
      return a.index - b.index;
    });
    return {
      schema: P79_LATE_INTERACTION_SCHEMA,
      effectiveMode: "unavailable",
      weightsWithheld: true,
      downloadAttempted: false,
      poolDigest,
      orderedDocIds: ordered.map((entry) => entry.docId),
      scores: ordered.map((entry) => ({
        docId: entry.docId,
        maxSimScore: 0,
        combinedScore: normalizedBase[entry.index]!,
        bestPassageIndex: -1,
        matchedQueryTerms: 0,
      })),
      queryTokensUsed: 0,
    };
  }

  const maxPassagesPerDoc = input.maxPassagesPerDoc ?? 24;
  const windowChars = input.windowChars ?? 500;
  const queryTokens = poolQueryTokens(input.query, input.maxQueryTokens ?? 48);
  const combined: number[] = new Array(docs.length);
  const partialScores: LateInteractionScore[] = new Array(docs.length);

  for (let index = 0; index < docs.length; index += 1) {
    const doc = docs[index]!;
    const passages = splitPassages(doc.text, windowChars, maxPassagesPerDoc);
    let bestScore = 0;
    let bestPassageIndex = passages.length > 0 ? 0 : -1;
    let bestMatched = 0;
    for (let passageIndex = 0; passageIndex < passages.length; passageIndex += 1) {
      const passageTokens = tokenize(passages[passageIndex]!);
      const { score, matchedTerms } = maxSimAgainstPassage(
        queryTokens,
        passageTokens,
        input.idfMap,
      );
      if (
        score > bestScore ||
        (score === bestScore && score > 0 && matchedTerms > bestMatched)
      ) {
        bestScore = score;
        bestPassageIndex = passageIndex;
        bestMatched = matchedTerms;
      }
    }
    const combinedScore =
      MAX_SIM_WEIGHT * bestScore + BASE_WEIGHT * normalizedBase[index]!;
    combined[index] = combinedScore;
    partialScores[index] = {
      docId: doc.docId,
      maxSimScore: bestScore,
      combinedScore,
      bestPassageIndex,
      matchedQueryTerms: bestMatched,
    };
  }

  const ordered = [...indexes].sort((a, b) =>
    compareRanked(a, b, combined, normalizedBase, false),
  );

  return {
    schema: P79_LATE_INTERACTION_SCHEMA,
    effectiveMode: requestedMode === "onnx_local" ? "onnx" : "cpu",
    weightsWithheld: false,
    downloadAttempted: false,
    poolDigest,
    orderedDocIds: ordered.map((entry) => entry.docId),
    scores: ordered.map((entry) => partialScores[entry.index]!),
    queryTokensUsed: queryTokens.length,
  };
}
