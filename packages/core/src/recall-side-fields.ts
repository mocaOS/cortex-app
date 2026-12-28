/**
 * p93-14 — restrict recall side fields to the final proof envelope.
 * Pure/read-only: side fields spend only remaining tokens, match supports or
 * headings/pageSlug, and filter/omit on history, labels, evidenceOnly, source
 * filter and empty responses. Matched withheld/blocked blocks keep null
 * diagnostics. Zero writes.
 */
import { estimateTokensCount } from "./excerpt.ts";
import type {
  LivingRecallProjection,
  ProjectedLivingBlock,
} from "./p74-living-recall.ts";
import { recallItemMatchesSourceFilter } from "./source-filter.ts";
import { isRetrievalStopword } from "./stopwords.ts";
import type { RecallRequest, RecallResponse, WatchDelta } from "./types.ts";

type SideRequest = RecallRequest & {
  pageSlug?: string; referenceTime?: number; timeZone?: string;
  eventInterval?: { start: number; end: number };
  labels?: unknown; sourceContextTokens?: number;
};
function finite(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}
function cost(value: unknown): number {
  return estimateTokensCount(JSON.stringify(value) ?? "");
}
function terms(text: string): Set<string> {
  const out = new Set<string>();
  for (const match of text.normalize("NFKC").toLowerCase().matchAll(/[\p{L}\p{N}]+/gu)) {
    const token = match[0];
    if (token.length >= 2 && !isRetrievalStopword(token)) out.add(token);
  }
  return out;
}
function blockRelevant(
  block: ProjectedLivingBlock,
  queryTerms: ReadonlySet<string>,
  includedIds: ReadonlySet<string>,
  pageSlug: string | undefined,
): boolean {
  if (pageSlug !== undefined && block.slug !== pageSlug) return false;
  if (block.supportIds.some((id) => includedIds.has(id))) return true;
  if (pageSlug !== undefined) return true;
  if (queryTerms.size === 0) return false;
  const blockTerms = terms(`${block.heading}\n${block.slug}\n${block.text ?? ""}`);
  for (const term of queryTerms) if (blockTerms.has(term)) return true;
  return false;
}

export function scopeRecallSideFields(response: RecallResponse, request: RecallRequest): RecallResponse {
  const req = request as SideRequest;
  const items = Array.isArray(response.items) ? response.items : [];
  const history =
    req.includeHistory === true ||
    finite(req.asOfValid) !== undefined ||
    finite(req.asOfRecorded) !== undefined;
  const labels = req.labels !== undefined && req.labels !== null;
  if (history || req.evidenceOnly === true || labels) {
    const { livingBlocks: _omitted, ...rest } = response;
    return { ...rest, watchDeltas: [] };
  }

  const sf = req.sourceFilter;
  const hasSourceFilter =
    sf !== undefined && ((sf.include?.length ?? 0) > 0 || (sf.exclude?.length ?? 0) > 0);
  const itemScopes = new Set<string>();
  const includedIds = new Set<string>();
  const eligibleItems =
    hasSourceFilter && sf !== undefined
      ? items.filter((item) => recallItemMatchesSourceFilter(item, sf))
      : items;
  for (const item of items) itemScopes.add(item.scopeId);
  for (const item of eligibleItems) {
    includedIds.add(item.id);
    for (const id of item.derivedFrom ?? []) includedIds.add(id);
    for (const citation of item.citations ?? []) includedIds.add(citation.evidenceId);
    for (const alt of item.contestedAlternatives ?? []) includedIds.add(alt.beliefId);
  }
  const requestedScopes = new Set<string>();
  if (typeof req.scopeId === "string" && req.scopeId !== "*") requestedScopes.add(req.scopeId);
  if (Array.isArray(req.scopeIds)) {
    for (const id of req.scopeIds) if (typeof id === "string" && id !== "*") requestedScopes.add(id);
  }
  const allowedScopes = itemScopes.size > 0 ? itemScopes : requestedScopes;
  const pageSlug = typeof req.pageSlug === "string" && req.pageSlug.trim().length > 0 ? req.pageSlug.trim() : undefined;
  const queryTerms = terms(typeof req.query === "string" ? req.query : "");
  const isEmpty = response.status === "nothing_known" || items.length === 0;
  const maxTokens = finite(req.maxTokens) ?? 2000;
  const used =
    finite(response.stats?.usedTokens) ??
    estimateTokensCount(typeof response.fencedContext === "string" ? response.fencedContext : "");
  let sideBudget = Math.max(0, maxTokens - used);
  const sublimit = finite(req.sourceContextTokens);
  if (sublimit !== undefined) sideBudget = Math.min(sideBudget, Math.max(0, sublimit));

  let livingBlocks: LivingRecallProjection | undefined;
  const original = response.livingBlocks;
  if (original !== undefined) {
    const inScope = (b: ProjectedLivingBlock): boolean =>
      allowedScopes.size === 0 || allowedScopes.has(b.scopeId);
    const matches = (b: ProjectedLivingBlock): boolean =>
      inScope(b) && blockRelevant(b, queryTerms, includedIds, pageSlug);
    const sourceEligible = (b: ProjectedLivingBlock): boolean =>
      !hasSourceFilter ||
      (b.supportIds.length > 0 && b.supportIds.every((id) => includedIds.has(id)));
    const projection: LivingRecallProjection = {
      schema: original.schema,
      activeBlocks: [],
      withheldBlocks: (original.withheldBlocks ?? [])
        .filter(matches)
        .map((b) => ({ ...b, text: null })),
      blockedBlocks: (original.blockedBlocks ?? [])
        .filter(matches)
        .map((b) => ({ ...b, text: null })),
      wroteToStorage: false,
    };
    if (!isEmpty) {
      for (const candidate of (original.activeBlocks ?? []).filter(
        (b) => matches(b) && sourceEligible(b),
      )) {
        const next: LivingRecallProjection = {
          ...projection,
          activeBlocks: [...projection.activeBlocks, candidate],
        };
        if (cost(next) <= sideBudget) projection.activeBlocks.push(candidate);
      }
    }
    livingBlocks = projection;
  }

  let watchDeltas: WatchDelta[] = Array.isArray(response.watchDeltas) ? response.watchDeltas : [];
  if (isEmpty) {
    watchDeltas = [];
  } else {
    watchDeltas = watchDeltas.filter((delta) => {
      if (allowedScopes.size > 0 && !allowedScopes.has(delta.scopeId)) return false;
      if (hasSourceFilter && !includedIds.has(delta.targetId)) return false;
      if (pageSlug !== undefined && !includedIds.has(delta.targetId)) return false;
      return true;
    });
  }
  const remainingForWatch = Math.max(0, sideBudget - (livingBlocks ? cost(livingBlocks) : 0));
  const budgetedWatch: WatchDelta[] = [];
  for (const delta of watchDeltas) {
    const next = [...budgetedWatch, delta];
    if (cost(next) <= remainingForWatch) budgetedWatch.push(delta);
  }
  const { livingBlocks: _originalLiving, ...rest } = response;
  return { ...rest, watchDeltas: budgetedWatch, ...(livingBlocks !== undefined ? { livingBlocks } : {}) };
}
