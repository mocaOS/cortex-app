/**
 * Contextual passage windows and document-level aggregation for long documents.
 *
 * A long document is split into fixed-size character windows that slide by
 * `windowChars - overlapChars`, so evidence straddling a window boundary is
 * wholly contained in an adjacent overlapping window. Every window carries a
 * contextual title prefix, and tokens repeated across at least half of the
 * windows (or repeated n-grams inside a window) raise that window's
 * boilerplate ratio.
 *
 * Aggregation scores each window's contextual unique query-term weighted
 * coverage, damped by its boilerplate ratio, and reports MaxP (the best
 * window), a pooled contextual score over the top two windows, and the
 * best window index. Repeated boilerplate is therefore demoted and never
 * displaces a unique matching field.
 */

export const P79_PASSAGE_AGGREGATION_SCHEMA = "cortex/p79-passage-aggregation@1" as const;

export interface PassageWindow {
  docId: string;
  windowIndex: number;
  startChar: number;
  endChar: number;
  titlePrefix: string;
  text: string;
  boilerplateRatio: number;
}

export interface DocumentAggregationResult {
  schema: typeof P79_PASSAGE_AGGREGATION_SCHEMA;
  docId: string;
  maxPScore: number;
  pooledContextualScore: number;
  bestWindowIndex: number;
  boilerplateDemoted: boolean;
  windowScores: number[];
}

const DEFAULT_WINDOW_CHARS = 400;
const DEFAULT_OVERLAP_CHARS = 120;
const DEFAULT_MAX_WINDOWS = 40;
const BOILERPLATE_SHARE_THRESHOLD = 0.5;
const BOILERPLATE_DAMPING = 0.65;
const BOILERPLATE_DEMOTION_THRESHOLD = 0.4;
const POOL_TOP_WEIGHT = 0.7;
const POOL_SECOND_WEIGHT = 0.3;

function tokenizeText(text: string): string[] {
  if (typeof text !== "string" || text.length === 0) return [];
  const matches = text.toLowerCase().match(/[\p{L}\p{N}]+/gu);
  return matches ?? [];
}

function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0;
  if (value <= 0) return 0;
  if (value >= 1) return 1;
  return value;
}

function finiteIntegerOr(value: number | undefined, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) ? Math.floor(value) : fallback;
}

function internalNgramRepetitionRatio(tokens: readonly string[]): number {
  if (tokens.length < 4) return 0;
  const bigramCounts = new Map<string, number>();
  const bigramKeys: string[] = [];
  for (let index = 0; index < tokens.length - 1; index += 1) {
    const key = `${tokens[index]} ${tokens[index + 1]}`;
    bigramKeys.push(key);
    bigramCounts.set(key, (bigramCounts.get(key) ?? 0) + 1);
  }
  const covered = new Array<boolean>(tokens.length).fill(false);
  for (let index = 0; index < bigramKeys.length; index += 1) {
    const count = bigramCounts.get(bigramKeys[index]!) ?? 0;
    if (count >= 2) {
      covered[index] = true;
      covered[index + 1] = true;
    }
  }
  let coveredCount = 0;
  for (const flag of covered) {
    if (flag) coveredCount += 1;
  }
  return coveredCount / tokens.length;
}

function computeBoilerplateRatios(windowTexts: readonly string[]): number[] {
  const tokenized = windowTexts.map((windowText) => tokenizeText(windowText));
  const windowCount = tokenized.length;

  if (windowCount >= 3) {
    const documentFrequency = new Map<string, number>();
    for (const tokens of tokenized) {
      for (const token of new Set(tokens)) {
        documentFrequency.set(token, (documentFrequency.get(token) ?? 0) + 1);
      }
    }
    const minimumRepeatedWindows = Math.ceil(windowCount * BOILERPLATE_SHARE_THRESHOLD);
    return tokenized.map((tokens) => {
      if (tokens.length === 0) return 0;
      let repeatedCount = 0;
      for (const token of tokens) {
        if ((documentFrequency.get(token) ?? 0) >= minimumRepeatedWindows) {
          repeatedCount += 1;
        }
      }
      const crossWindowRatio = repeatedCount / tokens.length;
      const internalRatio = internalNgramRepetitionRatio(tokens);
      return clamp01(Math.max(crossWindowRatio, internalRatio));
    });
  }

  return tokenized.map((tokens) => clamp01(internalNgramRepetitionRatio(tokens)));
}

export function buildContextualPassageWindows(input: {
  docId: string;
  title?: string;
  text: string;
  windowChars?: number;
  overlapChars?: number;
  maxWindows?: number;
}): PassageWindow[] {
  const docId = typeof input?.docId === "string" ? input.docId : String(input?.docId ?? "");
  const titlePrefix = typeof input?.title === "string" ? input.title.trim() : "";
  const sourceText = typeof input?.text === "string" ? input.text : "";
  const windowChars = Math.max(1, finiteIntegerOr(input?.windowChars, DEFAULT_WINDOW_CHARS));
  const overlapChars = Math.max(0, finiteIntegerOr(input?.overlapChars, DEFAULT_OVERLAP_CHARS));
  const maxWindows = Math.max(0, finiteIntegerOr(input?.maxWindows, DEFAULT_MAX_WINDOWS));

  if (sourceText.length === 0 || maxWindows === 0) return [];

  const stride = Math.max(1, windowChars - overlapChars);
  const slices: Array<{ startChar: number; endChar: number; text: string }> = [];
  let startChar = 0;
  while (startChar < sourceText.length && slices.length < maxWindows) {
    const endChar = Math.min(sourceText.length, startChar + windowChars);
    slices.push({ startChar, endChar, text: sourceText.slice(startChar, endChar) });
    if (endChar >= sourceText.length) break;
    startChar += stride;
  }

  const boilerplateRatios = computeBoilerplateRatios(slices.map((slice) => slice.text));

  return slices.map((slice, windowIndex) => ({
    docId,
    windowIndex,
    startChar: slice.startChar,
    endChar: slice.endChar,
    titlePrefix,
    text: slice.text,
    boilerplateRatio: boilerplateRatios[windowIndex] ?? 0,
  }));
}

function normalizeQueryTokens(queryTokens: readonly string[]): string[] {
  const uniqueTokens: string[] = [];
  const seen = new Set<string>();
  if (!Array.isArray(queryTokens)) return uniqueTokens;
  for (const rawToken of queryTokens) {
    if (typeof rawToken !== "string") continue;
    for (const token of tokenizeText(rawToken)) {
      if (!seen.has(token)) {
        seen.add(token);
        uniqueTokens.push(token);
      }
    }
  }
  return uniqueTokens;
}

function tokenWeight(
  idfMap: Readonly<Record<string, number>> | undefined,
  token: string,
): number {
  const rawWeight = idfMap ? idfMap[token] : undefined;
  return typeof rawWeight === "number" && Number.isFinite(rawWeight) && rawWeight > 0
    ? rawWeight
    : 1;
}

export function scorePassageAggregation(input: {
  queryTokens: readonly string[];
  windows: readonly PassageWindow[];
  idfMap?: Readonly<Record<string, number>>;
}): DocumentAggregationResult {
  const windows = Array.isArray(input?.windows) ? input.windows : [];
  const idfMap = input?.idfMap;
  const queryTokens = normalizeQueryTokens(input?.queryTokens ?? []);
  const weights = queryTokens.map((token) => tokenWeight(idfMap, token));
  const totalWeight = weights.reduce((sum, weight) => sum + weight, 0);

  const windowScores: number[] = [];
  let maxPScore = 0;
  let bestWindowIndex = -1;

  for (let windowIndex = 0; windowIndex < windows.length; windowIndex += 1) {
    const window = windows[windowIndex]!;
    const titlePrefix = typeof window?.titlePrefix === "string" ? window.titlePrefix : "";
    const windowText = typeof window?.text === "string" ? window.text : "";
    const contextualTokens = new Set(tokenizeText(`${titlePrefix} ${windowText}`));

    let matchedWeight = 0;
    if (totalWeight > 0) {
      for (let tokenIndex = 0; tokenIndex < queryTokens.length; tokenIndex += 1) {
        if (contextualTokens.has(queryTokens[tokenIndex]!)) {
          matchedWeight += weights[tokenIndex]!;
        }
      }
    }
    const coverage = totalWeight > 0 ? matchedWeight / totalWeight : 0;
    const rawRatio = typeof window?.boilerplateRatio === "number" ? window.boilerplateRatio : 0;
    const boilerplateRatio = clamp01(rawRatio);
    const score = coverage * (1 - BOILERPLATE_DAMPING * boilerplateRatio);
    windowScores.push(score);

    if (bestWindowIndex === -1 || score > maxPScore) {
      maxPScore = score;
      bestWindowIndex = windowIndex;
    }
  }

  const sortedScores = [...windowScores].sort((a, b) => b - a);
  const top1 = sortedScores[0] ?? 0;
  const top2 = sortedScores[1] ?? 0;
  const pooledContextualScore = POOL_TOP_WEIGHT * top1 + POOL_SECOND_WEIGHT * top2;

  const boilerplateDemoted = windows.some((window) => {
    const rawRatio = typeof window?.boilerplateRatio === "number" ? window.boilerplateRatio : 0;
    return clamp01(rawRatio) >= BOILERPLATE_DEMOTION_THRESHOLD;
  });

  return {
    schema: P79_PASSAGE_AGGREGATION_SCHEMA,
    docId: windows[0]?.docId ?? "",
    maxPScore,
    pooledContextualScore,
    bestWindowIndex,
    boilerplateDemoted,
    windowScores,
  };
}
