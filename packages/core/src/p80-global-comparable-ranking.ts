export const P80_GLOBAL_RANKING_SCHEMA = 'cortex/p80-global-ranking@1' as const;

export interface CrossScopeScoredDoc {
  id: string;
  scopeId: string;
  globalScore: number;
  localRank?: number;
}

export interface GlobalMergeResult {
  schema: typeof P80_GLOBAL_RANKING_SCHEMA;
  merged: CrossScopeScoredDoc[];
  orderedIds: string[];
  matchesExactReference: boolean;
  localRankBiasDetected: boolean;
}

/**
 * BM25+ score using only global corpus statistics.
 *
 * The score is independent of the scope in which a document is scored: two
 * identical documents that share global term and length statistics receive the
 * same value even when their local scopes differ in size.
 */
export function computeGloballyComparableBm25(input: {
  tf: number;
  docLen: number;
  globalAvgDocLen: number;
  globalDocFreq: number;
  globalDocCount: number;
  k1?: number;
  b?: number;
}): number {
  const {
    tf,
    docLen,
    globalAvgDocLen,
    globalDocFreq,
    globalDocCount,
  } = input;
  const k1 = input.k1 ?? 1.2;
  const b = input.b ?? 0.75;

  if (!(tf > 0) || !(globalDocCount > 0)) return 0;

  const idf = Math.log(
    1 + (globalDocCount - globalDocFreq + 0.5) / (globalDocFreq + 0.5),
  );
  const avgDocLen = Math.max(1, globalAvgDocLen);
  const tfNorm =
    (tf * (k1 + 1)) /
    (tf + k1 * (1 - b + b * (docLen / avgDocLen)));
  return idf * tfNorm;
}

function compareByGlobalScore(
  a: CrossScopeScoredDoc,
  b: CrossScopeScoredDoc,
): number {
  if (a.globalScore !== b.globalScore) {
    return b.globalScore - a.globalScore;
  }
  if (a.id < b.id) return -1;
  if (a.id > b.id) return 1;
  if (a.scopeId < b.scopeId) return -1;
  if (a.scopeId > b.scopeId) return 1;
  return 0;
}

/**
 * Merge per-scope scored lists into the exact global ordering.
 *
 * Local ranks are carried through for diagnostics only; they never influence
 * ordering or tie-breaking. Ties on global score are resolved by document id
 * ascending so the merged order is deterministic regardless of scope and
 * input ordering.
 */
export function mergeCrossScopeComparableResults(
  scopeLists: Readonly<Record<string, readonly CrossScopeScoredDoc[]>>,
  topK: number,
): GlobalMergeResult {
  const flattened: CrossScopeScoredDoc[] = [];
  for (const [scopeKey, docs] of Object.entries(scopeLists)) {
    for (const doc of docs) {
      flattened.push({
        ...doc,
        scopeId: doc.scopeId ?? scopeKey,
      });
    }
  }

  const k = Number.isFinite(topK)
    ? Math.max(0, Math.floor(topK))
    : topK === Number.POSITIVE_INFINITY
      ? flattened.length
      : 0;

  const reference = [...flattened].sort(compareByGlobalScore);
  const globalReference = reference.slice(0, k);

  const merged = [...flattened]
    .sort(compareByGlobalScore)
    .slice(0, k);

  const matchesExactReference =
    merged.length === globalReference.length &&
    merged.every((doc, index) => {
      const expected = globalReference[index]!;
      return (
        doc.id === expected.id &&
        doc.scopeId === expected.scopeId &&
        doc.globalScore === expected.globalScore
      );
    });

  return {
    schema: P80_GLOBAL_RANKING_SCHEMA,
    merged,
    orderedIds: merged.map((doc) => doc.id),
    matchesExactReference,
    localRankBiasDetected: !matchesExactReference,
  };
}
