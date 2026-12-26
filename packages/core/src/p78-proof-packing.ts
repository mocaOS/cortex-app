/**
 * Indivisible proof-path packing under a caller token cap.
 *
 * Each candidate path is an all-or-nothing unit: when selected it contributes
 * every one of its spans, and when it does not fit the remaining budget it is
 * dropped whole. Support spans shared between paths are deduplicated by span id
 * and by exact normalized text, so a span already present in the packed output
 * costs no additional tokens and is never serialized twice.
 *
 * Selection is greedy and deterministic: at each step the remaining path with
 * the highest marginal support gain per marginal token is chosen, with ties
 * broken by path id ascending. Marginal tokens only count spans that are not
 * yet present in the packed output.
 */

export const P78_PROOF_PACKING_SCHEMA = "cortex/p78-proof-packing@1" as const;

export interface ProofSpanPiece {
  spanId: string;
  text: string;
  tokens: number;
}

export interface IndivisibleProofPath {
  pathId: string;
  supportGain: number;
  spans: readonly ProofSpanPiece[];
}

export interface ProofPackingResult {
  schema: typeof P78_PROOF_PACKING_SCHEMA;
  budgetTokens: number;
  usedTokens: number;
  packedPathIds: string[];
  packedSpans: ProofSpanPiece[];
  droppedPathIds: string[];
  truncatedDetected: boolean;
  duplicatedTextDetected: boolean;
  totalSupportGain: number;
}

interface PreparedPath {
  path: IndivisibleProofPath;
  uniqueSpans: ProofSpanPiece[];
}

interface MarginalCandidate {
  path: IndivisibleProofPath;
  marginalTokens: number;
  newSpans: ProofSpanPiece[];
}

function normalizeSpanText(text: string): string {
  return text.replace(/\s+/gu, " ").trim();
}

function spanTokens(span: ProofSpanPiece): number {
  return typeof span.tokens === "number" &&
    Number.isFinite(span.tokens) &&
    span.tokens > 0
    ? span.tokens
    : 0;
}

function compareIds(a: string, b: string): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

function dedupePathSpans(spans: readonly ProofSpanPiece[]): ProofSpanPiece[] {
  const seenIds = new Set<string>();
  const seenTexts = new Set<string>();
  const unique: ProofSpanPiece[] = [];
  for (const span of spans) {
    const normalizedText = normalizeSpanText(span.text);
    if (seenIds.has(span.spanId) || seenTexts.has(normalizedText)) {
      continue;
    }
    seenIds.add(span.spanId);
    seenTexts.add(normalizedText);
    unique.push(span);
  }
  return unique;
}

function computeMarginal(
  prepared: PreparedPath,
  packedSpanIds: ReadonlySet<string>,
  packedTexts: ReadonlySet<string>,
): MarginalCandidate {
  let marginalTokens = 0;
  const newSpans: ProofSpanPiece[] = [];
  for (const span of prepared.uniqueSpans) {
    const normalizedText = normalizeSpanText(span.text);
    if (packedSpanIds.has(span.spanId) || packedTexts.has(normalizedText)) {
      continue;
    }
    marginalTokens += spanTokens(span);
    newSpans.push(span);
  }
  return {
    path: prepared.path,
    marginalTokens,
    newSpans,
  };
}

function marginalRatio(supportGain: number, marginalTokens: number): number {
  if (marginalTokens > 0) {
    return supportGain / marginalTokens;
  }
  if (supportGain > 0) return Number.POSITIVE_INFINITY;
  if (supportGain < 0) return Number.NEGATIVE_INFINITY;
  return 0;
}

function compareCandidates(a: MarginalCandidate, b: MarginalCandidate): number {
  const aRatio = marginalRatio(a.path.supportGain, a.marginalTokens);
  const bRatio = marginalRatio(b.path.supportGain, b.marginalTokens);
  if (aRatio > bRatio) return -1;
  if (aRatio < bRatio) return 1;
  return compareIds(a.path.pathId, b.path.pathId);
}

export function packIndivisibleProofPaths(
  paths: readonly IndivisibleProofPath[],
  budgetTokens: number,
): ProofPackingResult {
  const remaining: PreparedPath[] = paths.map((path) => ({
    path,
    uniqueSpans: dedupePathSpans(path.spans),
  }));
  const packedPathIds: string[] = [];
  const packedSpans: ProofSpanPiece[] = [];
  const droppedPathIds: string[] = [];
  const packedSpanIds = new Set<string>();
  const packedTexts = new Set<string>();
  let usedTokens = 0;
  let totalSupportGain = 0;

  while (remaining.length > 0) {
    let bestIndex = 0;
    let bestMarginal = computeMarginal(
      remaining[0] as PreparedPath,
      packedSpanIds,
      packedTexts,
    );
    for (let index = 1; index < remaining.length; index += 1) {
      const prepared = remaining[index] as PreparedPath;
      const marginal = computeMarginal(prepared, packedSpanIds, packedTexts);
      if (compareCandidates(marginal, bestMarginal) < 0) {
        bestIndex = index;
        bestMarginal = marginal;
      }
    }

    const chosen = remaining.splice(bestIndex, 1)[0] as PreparedPath;
    if (usedTokens + bestMarginal.marginalTokens <= budgetTokens) {
      packedPathIds.push(chosen.path.pathId);
      usedTokens += bestMarginal.marginalTokens;
      totalSupportGain += chosen.path.supportGain;
      for (const span of bestMarginal.newSpans) {
        packedSpans.push(span);
        packedSpanIds.add(span.spanId);
        packedTexts.add(normalizeSpanText(span.text));
      }
    } else {
      droppedPathIds.push(chosen.path.pathId);
    }
  }

  const outputSpanIds = new Set<string>();
  const outputTexts = new Set<string>();
  let duplicatedTextDetected = false;
  for (const span of packedSpans) {
    const normalizedText = normalizeSpanText(span.text);
    if (outputSpanIds.has(span.spanId) || outputTexts.has(normalizedText)) {
      duplicatedTextDetected = true;
      break;
    }
    outputSpanIds.add(span.spanId);
    outputTexts.add(normalizedText);
  }

  return {
    schema: P78_PROOF_PACKING_SCHEMA,
    budgetTokens,
    usedTokens,
    packedPathIds,
    packedSpans,
    droppedPathIds,
    truncatedDetected: false,
    duplicatedTextDetected,
    totalSupportGain,
  };
}
