/**
 * Long-query stratification and bounded query-token pooling.
 *
 * Token pooling preserves order, deduplicates tokens and always keeps both the
 * opening terms and the decisive end terms of a long query. Only interior
 * unique tokens compete for the remaining slots, ranked by caller-supplied
 * IDF when available and by token length otherwise.
 */

export const P79_LONG_QUERY_POOLING_SCHEMA =
  "cortex/p79-long-query-pooling@1" as const;

export interface QueryStratification {
  schema: typeof P79_LONG_QUERY_POOLING_SCHEMA;
  lengthBucket: "short" | "medium" | "long";
  tokenCount: number;
  uniqueTokenCount: number;
  repetitionRatio: number;
  informationDensity: number;
}

export interface PooledQueryTokens {
  schema: typeof P79_LONG_QUERY_POOLING_SCHEMA;
  maxTokens: number;
  tokens: string[];
  truncatedCount: number;
  endTermPreserved: boolean;
  paddingArtifactDetected: boolean;
  stratification: QueryStratification;
}

const DEFAULT_MAX_TOKENS = 32;
const RESERVED_HEAD_TOKENS = 2;
const RESERVED_TAIL_TOKENS = 4;

function tokenizeQuery(query: string): string[] {
  const lowered = query.toLowerCase();
  return lowered.match(/[\p{L}\p{N}]+/gu) ?? [];
}

function resolveMaxTokens(value: number | undefined): number {
  if (value === undefined) return DEFAULT_MAX_TOKENS;
  if (!Number.isFinite(value)) return value === Infinity ? Number.MAX_SAFE_INTEGER : DEFAULT_MAX_TOKENS;
  return Math.max(0, Math.floor(value));
}

export function stratifyQueryProfile(query: string): QueryStratification {
  const tokens = tokenizeQuery(query);
  const tokenCount = tokens.length;
  const uniqueTokenCount = new Set(tokens).size;
  const repetitionRatio =
    tokenCount > 0 ? 1 - uniqueTokenCount / tokenCount : 0;
  const informationDensity =
    tokenCount > 0 ? uniqueTokenCount / tokenCount : 0;
  const lengthBucket =
    tokenCount <= 8 ? "short" : tokenCount <= 24 ? "medium" : "long";

  return {
    schema: P79_LONG_QUERY_POOLING_SCHEMA,
    lengthBucket,
    tokenCount,
    uniqueTokenCount,
    repetitionRatio,
    informationDensity,
  };
}

function interiorScore(
  token: string,
  idfMap: Readonly<Record<string, number>> | undefined,
): number {
  if (idfMap !== undefined) {
    const raw = idfMap[token];
    if (typeof raw === "number" && Number.isFinite(raw)) return raw;
    return 0;
  }
  return token.length;
}

export function poolBoundedQueryTokens(
  query: string,
  options?: { maxTokens?: number; idfMap?: Readonly<Record<string, number>> },
): PooledQueryTokens {
  const stratification = stratifyQueryProfile(query);
  const maxTokens = resolveMaxTokens(options?.maxTokens);
  const tokens = tokenizeQuery(query);

  const uniqueTokens: string[] = [];
  const seen = new Set<string>();
  for (const token of tokens) {
    if (seen.has(token)) continue;
    seen.add(token);
    uniqueTokens.push(token);
  }

  const paddingArtifactDetected =
    stratification.repetitionRatio >= 0.35 && stratification.tokenCount >= 16;

  if (uniqueTokens.length <= maxTokens) {
    return {
      schema: P79_LONG_QUERY_POOLING_SCHEMA,
      maxTokens,
      tokens: uniqueTokens,
      truncatedCount: 0,
      endTermPreserved:
        uniqueTokens.length > 0 &&
        uniqueTokens.includes(uniqueTokens[uniqueTokens.length - 1]!),
      paddingArtifactDetected,
      stratification,
    };
  }

  const selectedIndices = new Set<number>();
  const total = uniqueTokens.length;

  if (maxTokens < RESERVED_HEAD_TOKENS + RESERVED_TAIL_TOKENS) {
    // Very small budgets prioritize the decisive tail terms, then the head.
    const tailStart = Math.max(0, total - Math.min(RESERVED_TAIL_TOKENS, maxTokens));
    for (let i = tailStart; i < total && selectedIndices.size < maxTokens; i += 1) {
      selectedIndices.add(i);
    }
    for (
      let i = 0;
      i < Math.min(RESERVED_HEAD_TOKENS, total) && selectedIndices.size < maxTokens;
      i += 1
    ) {
      selectedIndices.add(i);
    }
  } else {
    for (let i = 0; i < RESERVED_HEAD_TOKENS; i += 1) selectedIndices.add(i);
    for (let i = total - RESERVED_TAIL_TOKENS; i < total; i += 1) {
      selectedIndices.add(i);
    }

    const remainingSlots = maxTokens - selectedIndices.size;
    if (remainingSlots > 0) {
      const interior: { index: number; score: number; token: string }[] = [];
      for (let i = RESERVED_HEAD_TOKENS; i < total - RESERVED_TAIL_TOKENS; i += 1) {
        const token = uniqueTokens[i]!;
        interior.push({
          index: i,
          score: interiorScore(token, options?.idfMap),
          token,
        });
      }
      interior.sort((a, b) => {
        if (b.score !== a.score) return b.score - a.score;
        if (b.token.length !== a.token.length) return b.token.length - a.token.length;
        return a.index - b.index;
      });
      for (const item of interior.slice(0, remainingSlots)) {
        selectedIndices.add(item.index);
      }
    }
  }

  const selected = [...selectedIndices].sort((a, b) => a - b);
  const pooled = selected.map((index) => uniqueTokens[index]!);
  const lastToken = uniqueTokens[total - 1]!;

  return {
    schema: P79_LONG_QUERY_POOLING_SCHEMA,
    maxTokens,
    tokens: pooled,
    truncatedCount: total - pooled.length,
    endTermPreserved: pooled.includes(lastToken),
    paddingArtifactDetected,
    stratification,
  };
}
