export const P80_SCOPED_SHORTLIST_SCHEMA = 'cortex/p80-scoped-shortlist@1' as const;

export interface ScopedShortlistDoc {
  id: string;
  scopeId: string;
  score: number;
  relevant?: boolean;
}

export interface ScopedShortlistResult {
  schema: typeof P80_SCOPED_SHORTLIST_SCHEMA;
  selectedIds: string[];
  authorizedTotal: number;
  selectivity: number;
  recallVsAuthorizedOracle: number;
  unauthorizedLeakedCount: number;
}

function compareDocs(a: ScopedShortlistDoc, b: ScopedShortlistDoc): number {
  if (a.score !== b.score) return b.score - a.score;
  if (a.id < b.id) return -1;
  if (a.id > b.id) return 1;
  return 0;
}

export function selectAuthorizedScopedShortlist(input: {
  docs: readonly ScopedShortlistDoc[];
  authorizedScopes: readonly string[];
  topK: number;
  filterBeforeTopK?: boolean;
}): ScopedShortlistResult {
  const { docs, authorizedScopes, topK, filterBeforeTopK = true } = input;
  const authSet = new Set(authorizedScopes);
  const k = Number.isFinite(topK) ? Math.max(0, Math.floor(topK)) : 0;

  const sorted = [...docs].sort(compareDocs);
  const authorizedSorted = sorted.filter((doc) => authSet.has(doc.scopeId));
  const authorizedTotal = authorizedSorted.length;
  const selectivity = docs.length > 0 ? authorizedTotal / docs.length : 0;

  const oracleDocs = authorizedSorted.slice(0, k);
  const oracleIds = new Set(oracleDocs.map((doc) => doc.id));

  let selectedDocs: ScopedShortlistDoc[];
  if (filterBeforeTopK) {
    selectedDocs = oracleDocs;
  } else {
    selectedDocs = sorted.slice(0, k).filter((doc) => authSet.has(doc.scopeId));
  }

  const selectedIds = selectedDocs.map((doc) => doc.id);
  const matchedOracle = selectedIds.reduce(
    (count, id) => count + (oracleIds.has(id) ? 1 : 0),
    0,
  );
  const recallVsAuthorizedOracle =
    oracleIds.size === 0 ? 1 : matchedOracle / oracleIds.size;
  const unauthorizedLeakedCount = selectedDocs.reduce(
    (count, doc) => count + (authSet.has(doc.scopeId) ? 0 : 1),
    0,
  );

  return {
    schema: P80_SCOPED_SHORTLIST_SCHEMA,
    selectedIds,
    authorizedTotal,
    selectivity,
    recallVsAuthorizedOracle,
    unauthorizedLeakedCount,
  };
}
