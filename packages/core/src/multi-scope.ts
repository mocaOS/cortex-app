/**
 * Federated multi-scope recall (`cortex/multi-scope@1` §3.2).
 *
 * One boundary concept — the **Scope** — carries acceptance policy, tombstones,
 * audit chain and API-key grants. Reads may target one scope, a subset, or every
 * authorized scope; writes stay strictly single-scope.
 *
 * The pure parts live here:
 *
 *  - `resolveCoreRecallScopes` — R1 scope resolution (wildcard / subset /
 *    single, fail-closed on unknown scopes);
 *  - `computeScopeFacets` — the distinct scopes behind returned items;
 *  - `fenceMultiScopeItems` — the `<cortex_data_only>` fence with
 *    `scope=<scopeId>` on every line;
 *  - `recallAcrossScopes` — filter-before-`k` per-scope recall, cheap zero-LLM
 *    pre-screening for large scope sets and a *globally comparable* cross-scope
 *    ranking pass.
 *
 * The engine supplies the impure edges (single-scope recall, FTS5/vector probes
 * and the optional cross-encoder) through {@link MultiScopeRecallAdapter}.
 */

import { RECALL_DATA_FENCE_CLOSE, RECALL_DATA_FENCE_OPEN } from "./data-fence.ts";
import {
  ALL_SCOPES_WILDCARD,
  CortexError,
  type RecallExplanation,
  type RecallItem,
  type RecallLegStats,
  type RecallPhaseStats,
  type RecallRequest,
  type RecallResponse,
  type RecallStats,
  type ScopeFacet,
  type WatchDelta,
} from "./types.ts";
import { packRecallItems } from "./excerpt.ts";
import { normalizeRerankScores } from "./fusion.ts";
import {
  recallItemMatchesSourceFilter,
  type LabelFilter,
  type SourceFilter,
} from "./source-filter.ts";
import { normalizeRecallLabels } from "./label-filter.ts";
import { isRetrievalStopword } from "./stopwords.ts";
import {
  contentSupportsCodeSurface,
  contentSupportsExplicitVersion,
  evaluateAbstentionGate,
  explainGateEligibility,
  extractCodeSurfaces,
  extractExplicitVersionPhrases,
  isMultiHopOrClauseQuery,
  isSiblingCodeSurface,
  type AbstentionGateEligibilityDiagnostic,
  type GateRuleDiagnostic,
} from "./abstention-gate.ts";
import {
  conflictVisibleForQuery,
  evaluatePackedSufficiency,
} from "./sufficiency.ts";
import {
  evaluateDefaultPackedSufficiency,
  isUntouchedDefaultThreshold,
  type DefaultPackedSufficiencyVerdict,
  type DefaultRetrievalProfile,
} from "./p59-default-sufficiency.ts";
import { filterEvidenceOnlyItems } from "./p59-evidence-bundle.ts";
import { StageTraceRecorder, type RetrievalStageTrace } from "./p59-stage-trace.ts";

function multiScopeDefaultProfile(
  adapter: MultiScopeRecallAdapter,
  request: RecallRequest,
  multiHopLikely: boolean,
): DefaultRetrievalProfile {
  if (request.rerank === true && !adapter.isCalibratedEmbedder()) {
    return "hash_neural_rerank";
  }
  if (adapter.isCalibratedEmbedder()) {
    return multiHopLikely || request.rerank === true ? "graph_enriched" : "dense_neural";
  }
  return "hash_cpu";
}

function applyMultiScopeDefaultSufficiency(
  adapter: MultiScopeRecallAdapter,
  query: string,
  items: readonly RecallItem[],
  request: RecallRequest,
): DefaultPackedSufficiencyVerdict | undefined {
  if (request.ablation?.defaultPackedSufficiency === false) return undefined;
  if (
    request.minRelevance === undefined ||
    !isUntouchedDefaultThreshold(request.minRelevance)
  ) {
    return undefined;
  }
  if (adapter.isCalibratedEmbedder()) return undefined;
  if (request.rerank === true && adapter.hasReranker()) return undefined;
  const multiHopLikely = isMultiHopOrClauseQuery(query);
  return evaluateDefaultPackedSufficiency({
    query,
    profile: multiScopeDefaultProfile(adapter, request, multiHopLikely),
    items: items.map((item) => ({
      id: item.id,
      type: item.type,
      content: item.content,
      standing: item.standing,
      contestedAlternatives: item.contestedAlternatives,
      derivedFrom: item.derivedFrom,
      citations: item.citations,
      sourceUri: item.sourceUri,
      validAt: item.validAt,
      invalidAt: item.invalidAt,
    })),
    conflictVisible: conflictVisibleForQuery(query, items),
    multiHopLikely,
    ...(request.asOfValid !== undefined ? { asOfValid: request.asOfValid } : {}),
    ...(request.asOfRecorded !== undefined ? { now: request.asOfRecorded } : {}),
  });
}

function applyEvidenceOnlyProjection(
  items: readonly RecallItem[],
  request: RecallRequest,
): RecallItem[] {
  if (request.evidenceOnly !== true) return [...items];
  return filterEvidenceOnlyItems(items, {
    deriveLocator: true,
  });
}

/** Above this many candidate scopes a zero-LLM probe narrows the active set. */
export const MULTI_SCOPE_PRESCREEN_THRESHOLD = 6;
/** Hard cap on scopes one multi-scope recall actively queries. */
export const MULTI_SCOPE_MAX_ACTIVE = 8;
/** Hard cap on the merged candidate window a single global rerank pass scores. */
export const MULTI_SCOPE_RERANK_WINDOW = 40;
/** Hard cap on the per-scope candidate depth (filter-before-`k`). */
export const MULTI_SCOPE_PER_SCOPE_K = 25;

/**
 * Below this full-query lexical probe score every query term is so ubiquitous
 * across scopes that BM25 has IDF-collapsed to a near-zero plateau. Raw
 * full-query BM25 magnitude then reflects how many of those ubiquitous terms a
 * scope happens to repeat rather than whether the scope holds a concentrated
 * match, so a bounded per-term probe refines the ranking.
 */
const MULTI_SCOPE_LEXICAL_COLLAPSE_FLOOR = 0.01;
/** Hard cap on distinct single-term probes issued when lexical collapsed. */
const MULTI_SCOPE_TERM_PROBE_LIMIT = 6;
/** A runner-up must probe within this ratio of the last active scope. */
const MULTI_SCOPE_RUNNER_UP_RATIO = 0.85;
/**
 * Wave-1 global lexical+dense confidence margin: below this best merged signal
 * a bounded second wave may query eligible runner-up scopes (never more than
 * `MULTI_SCOPE_MAX_ACTIVE` extra, so total queried scopes stay `<= 16`).
 */
const MULTI_SCOPE_WAVE1_WEAK_SIGNAL = 0.25;

/** Per-scope probe signal collected by the zero-LLM pre-screen. */
export interface MultiScopeScopeSignal {
  scopeId: string;
  /** Best normalized lexical (FTS5 BM25) probe score in the scope, `[0, 1]`. */
  lexical: number;
  /** Best raw cosine probe score in the scope, `[0, 1]` (`0` when unavailable). */
  dense: number;
  /** Whether the scope holds any evidence/belief row at all. */
  nonEmpty: boolean;
  /**
   * Best single-term normalized lexical probe score in the scope, present only
   * when the full-query lexical signal IDF-collapsed and a bounded per-term
   * probe refined the ranking. A sparse scope that concentrates one query term
   * in a short document scores higher here than a scope padding every
   * ubiquitous query term across a long noisy document.
   */
  peakLexical?: number;
}

/** Optional behavior knobs for {@link recallAcrossScopes}. */
export interface MultiScopeRecallOptions {
  /**
   * Push the caller's source include/exclude filter into the federated path.
   *
   * Per-scope hits are filtered *before* the global rerank window and the `k`
   * slice, so excluded sources never consume window slots or crowd out a
   * matching item in another scope.
   */
  sourceFilter?: SourceFilter;
}

function exactCodeSurfaceRankingFactor(query: string, content: string): number {
  const surfaces = extractCodeSurfaces(query);
  const versions = extractExplicitVersionPhrases(query);
  if (surfaces.length === 0 && versions.length === 0) return 1;
  let factor = 1;
  for (const surface of surfaces) {
    if (contentSupportsCodeSurface(content, surface)) factor *= 1.6;
    else if (
      extractCodeSurfaces(content).some((candidate) =>
        isSiblingCodeSurface(surface, candidate),
      )
    ) {
      factor *= 0.85;
    } else {
      factor *= 0.9;
    }
  }
  for (const version of versions) {
    factor *= contentSupportsExplicitVersion(content, version) ? 1.6 : 0.9;
  }
  return factor;
}



/** Clamp one probe score to finite `[0, 1]`; non-finite values become `0`. */
function clampProbeScore(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.min(1, Math.max(0, value));
}

/**
 * Combined zero-LLM probe score keyed by scope id.
 *
 * A strong exact lexical hit is crisp evidence that the scope holds the query
 * term, while a flat dense score (`0.35` across every giant scope) is noisy.
 * Weighting lexical at `1.25` when present keeps an exact hit ahead of a
 * dense-only distractor. When full-query BM25 has IDF-collapsed, `peakLexical`
 * (the best single-term probe) is normalized against the batch maximum and
 * given the same `1.25` weight, so a concentrated sparse match outranks a
 * document that merely repeats every ubiquitous query term. Every input is
 * clamped to finite `[0, 1]` first so `NaN`, `Infinity` and negative values
 * never break sort transitivity or the deterministic `scopeId` tie-break.
 */
function combinedProbeScores(
  signals: readonly MultiScopeScopeSignal[],
): Map<string, number> {
  let maxPeak = 0;
  for (const signal of signals) {
    if (signal.peakLexical === undefined) continue;
    const peak = clampProbeScore(signal.peakLexical);
    if (peak > maxPeak) maxPeak = peak;
  }
  const scores = new Map<string, number>();
  for (const signal of signals) {
    const lexical = clampProbeScore(signal.lexical);
    const dense = clampProbeScore(signal.dense);
    const peak =
      signal.peakLexical === undefined ? 0 : clampProbeScore(signal.peakLexical);
    const peakNorm = maxPeak > 0 ? peak / maxPeak : 0;
    scores.set(
      signal.scopeId,
      (lexical > 0 ? 1.25 * lexical : 0) +
        (peakNorm > 0 ? 1.25 * peakNorm : 0) +
        dense,
    );
  }
  return scores;
}

/**
 * Rank zero-LLM probe signals for the active-scope selection.
 *
 * Deterministic: ties always break by `scopeId` ascending.
 */
export function rankPrescreenedScopes(
  signals: readonly MultiScopeScopeSignal[],
): MultiScopeScopeSignal[] {
  const scores = combinedProbeScores(signals);
  return [...signals].sort(
    (a, b) =>
      (scores.get(b.scopeId) ?? 0) - (scores.get(a.scopeId) ?? 0) ||
      a.scopeId.localeCompare(b.scopeId),
  );
}

/**
 * Distinct content-bearing query tokens for bounded per-term probing.
 *
 * Mirrors the tokenizer's stopword and lone-letter rules; never returns more
 * than {@link MULTI_SCOPE_TERM_PROBE_LIMIT} tokens, and falls back to the raw
 * tokens when a stopword-only query would otherwise yield none.
 */
function queryProbeTokens(query: string): string[] {
  const raw = String(query ?? "").normalize("NFKC");
  const matches = raw.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
  const tokens: string[] = [];
  const seen = new Set<string>();
  const push = (token: string): boolean => {
    if (token.length === 0 || seen.has(token)) return false;
    seen.add(token);
    tokens.push(token);
    return tokens.length >= MULTI_SCOPE_TERM_PROBE_LIMIT;
  };
  for (const token of matches) {
    if (token.length === 1 && !/\d/u.test(token)) continue;
    if (isRetrievalStopword(token)) continue;
    if (push(token)) return tokens;
  }
  if (tokens.length > 0) return tokens;
  for (const token of matches) {
    if (push(token)) break;
  }
  return tokens;
}

/** True when a full-query lexical probe has IDF-collapsed to a tiny plateau. */
function lexicalProbeCollapsed(signals: readonly MultiScopeScopeSignal[]): boolean {
  let maxLexical = 0;
  for (const signal of signals) {
    const lexical = clampProbeScore(signal.lexical);
    if (lexical > maxLexical) maxLexical = lexical;
  }
  return maxLexical > 0 && maxLexical < MULTI_SCOPE_LEXICAL_COLLAPSE_FLOOR;
}

/**
 * The impure edges the engine supplies.
 *
 * Every callback is bounded: the pre-screen runs one FTS5 match plus one
 * `top-3` vector probe per candidate scope, the global scores run one FTS5
 * lookup per candidate pool and one exact-vector read, and the reranker runs
 * exactly once over the merged window.
 */
export interface MultiScopeRecallAdapter {
  /** Execute the exact pre-multi-scope single-scope pipeline for one scope. */
  recallSingleScope(request: RecallRequest & { scopeId: string }): Promise<RecallResponse>;
  /** Optional Wave 52 engine-owned resolution path (single global read). */
  recallWithResolution?(request: RecallRequest): Promise<RecallResponse>;
  /** True when a cross-encoder reranker is configured on the engine. */
  hasReranker(): boolean;
  /** True when the active embedder publishes a calibrated `minCosine`. */
  isCalibratedEmbedder(): boolean;
  /** Embed the query once for every dense probe and dense score of this call. */
  embedQueryVector(query: string): Promise<Float32Array | undefined>;
  /** Cheap zero-LLM probe over every candidate scope. */
  prescreenScopes(
    scopeIds: readonly string[],
    query: string,
    queryVector: Float32Array | undefined,
    labelFilter?: LabelFilter,
    eventInterval?: { start: number; end: number },
  ): Promise<MultiScopeScopeSignal[]>;
  /**
   * One cross-encoder pass over the merged candidate window.
   *
   * Returns the reranker's raw scores (unbounded logits for `HttpReranker`),
   * indexed into `items`; `recallAcrossScopes` normalizes them monotonically.
   */
  rerankCandidates(
    query: string,
    items: readonly RecallItem[],
  ): Promise<Array<{ index: number; score: number }>>;
  /** Globally comparable BM25 scores (`[0, 1]`) keyed by item key. */
  lexicalScores(query: string, items: readonly RecallItem[]): Promise<Map<string, number>>;
  /** Exact raw cosine scores (`[-1, 1]`) keyed by item key. */
  denseScores(
    items: readonly RecallItem[],
    queryVector: Float32Array | undefined,
  ): Promise<Map<string, number>>;
  /** Injected clock so multi-scope telemetry is deterministic in tests. */
  now(): number;
  /** Optional safe embedder mode label for the content-free stage trace. */
  embedderMode?(): string;
  /** Optional safe reranker mode label for the content-free stage trace. */
  rerankerMode?(): string;
}

/** Stable candidate identity used for de-duplication and score maps. */
export function multiScopeItemKey(item: Pick<RecallItem, "type" | "id">): string {
  return `${item.type}:${item.id}`;
}

export interface ResolvedCoreRecallScopes {
  /** Resolved target scope ids, in deterministic store order for a wildcard. */
  scopeIds: string[];
  /**
   * True when resolution ended at exactly one scope *and* the request shape
   * allows the byte-identical single-scope fast path (no wildcard / plural
   * request). A one-element `scopeIds` array is still a multi-scope request.
   */
  isSingleScope: boolean;
  /** True when the caller asked for a wildcard, a plural list, or no scope at all. */
  wasMultiRequest: boolean;
  /** True when the request is a plain concrete single `scopeId`. */
  isExplicitSingle: boolean;
}

function nonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

/**
 * R1 — resolve a recall request to its target scopes.
 *
 * - any singular + plural combination is rejected (never both);
 * - an explicit empty list is rejected;
 * - `"*"` / `["*"]` (or both omitted) resolve to every existing scope;
 * - a mixed array such as `["scope:a", "*"]` is rejected — only the exact
 *   `"*"` / `["*"]` form is a wildcard;
 * - a concrete list is validated, deduplicated preserving caller order and
 *   fail-closed on unknown scopes;
 * - a concrete singular `scopeId` keeps the exact historical lookup error and
 *   never enumerates the store (`getAllScopeIds` is lazy).
 */
export function resolveCoreRecallScopes(
  getAllScopeIds: () => readonly string[],
  hasScope: (id: string) => boolean,
  request: Pick<RecallRequest, "scopeId" | "scopeIds">,
): ResolvedCoreRecallScopes {
  const rawScopeId: unknown = request.scopeId;
  const rawScopeIds: unknown = request.scopeIds;

  if (rawScopeId === null) {
    throw new CortexError("invalid_request", "scopeId must be a string");
  }
  if (rawScopeIds === null) {
    throw new CortexError("invalid_request", 'scopeIds must be an array or "*"');
  }
  if (rawScopeId !== undefined && typeof rawScopeId !== "string") {
    throw new CortexError("invalid_request", "scopeId must be a string");
  }
  if (typeof rawScopeId === "string" && rawScopeId.trim().length === 0) {
    throw new CortexError("invalid_request", "scopeId must be a non-empty string");
  }
  if (rawScopeIds !== undefined && rawScopeIds !== null) {
    if (typeof rawScopeIds === "string" && rawScopeIds !== ALL_SCOPES_WILDCARD) {
      throw new CortexError("invalid_request", 'scopeIds must be an array or "*"');
    }
    if (!Array.isArray(rawScopeIds) && rawScopeIds !== ALL_SCOPES_WILDCARD) {
      throw new CortexError("invalid_request", 'scopeIds must be an array or "*"');
    }
    if (Array.isArray(rawScopeIds) && rawScopeIds.length === 0) {
      throw new CortexError("invalid_request", "scopeIds must not be an empty array");
    }
  }

  const scopeId = typeof rawScopeId === "string" ? rawScopeId : undefined;
  const scopeIds = rawScopeIds as readonly string[] | "*" | undefined;

  // Never combine a singular and a plural scope parameter, not even "*" forms.
  if (scopeId !== undefined && scopeIds !== undefined) {
    throw new CortexError(
      "invalid_request",
      "scopeId cannot be combined with scopeIds on a read request",
      { scopeId },
    );
  }

  const wildcardArray =
    Array.isArray(scopeIds) && scopeIds.some((entry) => entry === ALL_SCOPES_WILDCARD);
  if (wildcardArray && scopeIds.length > 1) {
    throw new CortexError(
      "invalid_request",
      'a wildcard scopeIds array must be exactly ["*"]',
    );
  }
  const wildcard =
    scopeIds === ALL_SCOPES_WILDCARD ||
    wildcardArray ||
    scopeId === ALL_SCOPES_WILDCARD;
  if (wildcard || (scopeId === undefined && scopeIds === undefined)) {
    const allScopeIds = getAllScopeIds();
    return {
      scopeIds: [...allScopeIds],
      isSingleScope: allScopeIds.length === 1,
      wasMultiRequest: true,
      isExplicitSingle: false,
    };
  }

  if (Array.isArray(scopeIds)) {
    const deduped: string[] = [];
    const seen = new Set<string>();
    for (const entry of scopeIds) {
      if (!nonEmptyString(entry)) {
        throw new CortexError("invalid_request", "scopeIds entries must be non-empty strings");
      }
      if (seen.has(entry)) continue;
      seen.add(entry);
      deduped.push(entry);
    }
    for (const id of deduped) {
      if (!hasScope(id)) {
        throw new CortexError("scope.not_found", `scope ${id} does not exist`, { scopeId: id });
      }
    }
    return {
      scopeIds: deduped,
      isSingleScope: deduped.length === 1,
      wasMultiRequest: true,
      isExplicitSingle: false,
    };
  }

  // Concrete singular scope: keep the exact historical single-scope behaviour.
  if (scopeId === undefined) {
    throw new CortexError("invalid_request", "a scope must be specified");
  }
  if (!hasScope(scopeId)) {
    throw new CortexError("scope.not_found", `scope ${scopeId} does not exist`, { scopeId });
  }
  return {
    scopeIds: [scopeId],
    isSingleScope: true,
    wasMultiRequest: false,
    isExplicitSingle: true,
  };
}

/** Distinct scopes behind the returned items, `count DESC, scopeId ASC`. */
export function computeScopeFacets(items: readonly RecallItem[]): ScopeFacet[] {
  const counts = new Map<string, number>();
  for (const item of items) {
    counts.set(item.scopeId, (counts.get(item.scopeId) ?? 0) + 1);
  }
  return [...counts.entries()]
    .map(([scopeId, count]) => ({ scopeId, count }))
    .sort((a, b) => b.count - a.count || a.scopeId.localeCompare(b.scopeId));
}

/** Strip fence-breaking characters from an attribute value. */
function sanitizeFenceAttribute(value: string): string {
  return value.replace(/[\r\n\]]/gu, " ").trim();
}

/**
 * Render the multi-scope fenced context.
 *
 * Every line carries `scope=<scopeId>` so a caller can never conflate evidence
 * from two scopes while reading the untrusted block.
 */
export function fenceMultiScopeItems(items: readonly RecallItem[]): string {
  if (items.length === 0) return "";
  const lines = items.map((item) => {
    const scopeId = sanitizeFenceAttribute(item.scopeId);
    if (item.type === "evidence") {
      const sourceUri = item.sourceUri ? ` source=${sanitizeFenceAttribute(item.sourceUri)}` : "";
      return `[evidence ${item.id} scope=${scopeId} trust=${item.integrity}${sourceUri}] ${item.content}`;
    }
    return `[belief ${item.id} scope=${scopeId} standing=${item.standing ?? "proposed"}] ${item.content}`;
  });
  return `${RECALL_DATA_FENCE_OPEN}\n${lines.join("\n")}\n${RECALL_DATA_FENCE_CLOSE}`;
}

function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0;
  if (value <= 0) return 0;
  if (value >= 1) return 1;
  return value;
}

function emptyLeg(): RecallLegStats {
  return { candidates: 0, bestScore: 0 };
}

function baseStats(query: string, k: number): RecallStats {
  return {
    scopeId: ALL_SCOPES_WILDCARD,
    query,
    k,
    fts: emptyLeg(),
    vector: emptyLeg(),
    ppr: emptyLeg(),
    fusedCandidates: 0,
    returned: 0,
    abstained: true,
    elapsedMs: 0,
  };
}

/** The 16 millisecond fields of {@link RecallPhaseStats}, in report order. */
const RECALL_PHASE_MS_FIELDS = [
  "visibilityMs",
  "embedMs",
  "ftsMs",
  "ftsIndexBuildMs",
  "lexicalCorpusBuildMs",
  "vectorMs",
  "contextMs",
  "tripleMs",
  "pprMs",
  "propositionLiftMs",
  "fusionMs",
  "rerankHttpMs",
  "chainScoringMs",
  "excerptMs",
  "decryptMs",
  "dbMs",
] as const;

/** Round a phase duration to two decimals, clamped to a finite non-negative number. */
function roundPhaseMs(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.round(Math.max(0, value) * 100) / 100;
}

/**
 * Zeroed `stats.phases` (doc 21 §1.3) — the breakdown a pass that did no work
 * honestly reports, so every multi-scope response carries the same fields.
 */
export function emptyRecallPhases(): RecallPhaseStats {
  return {
    visibilityMs: 0,
    embedMs: 0,
    ftsMs: 0,
    ftsIndexBuildMs: 0,
    lexicalCorpusBuildMs: 0,
    vectorMs: 0,
    contextMs: 0,
    tripleMs: 0,
    pprMs: 0,
    propositionLiftMs: 0,
    fusionMs: 0,
    rerankHttpMs: 0,
    chainScoringMs: 0,
    excerptMs: 0,
    decryptMs: 0,
    dbMs: 0,
    embedCacheHit: false,
    rerankCacheHits: 0,
  };
}

/**
 * The multi-scope coordinator's *own* measured work, i.e. everything outside
 * the per-scope `recallSingleScope` passes. The coordinator folds these into
 * the aggregated breakdown so cross-scope latency is never opaque.
 */
export interface MultiScopeCoordinatorPhases {
  /** Query-embedding time (pre-screen probe vector and / or Regime-2 dense). */
  queryEmbedMs?: number;
  /** Zero-LLM pre-screen probe (FTS5 + per-scope vector shortlist), excluding the embed. */
  prescreenProbeMs?: number;
  /** One cross-scope cross-encoder pass over the merged window. */
  rerankHttpMs?: number;
  /** Regime-2 global BM25 + dense scoring over the merged pool. */
  globalScoringMs?: number;
  /** `packRecallItems` fair token packing / excerpting. */
  excerptMs?: number;
}

/**
 * Aggregate `stats.phases` with the same symmetry single-scope recall has.
 *
 * Sums all 14 millisecond fields across every per-scope response that ran,
 * adds the coordinator's own measured work (`embed` → `embedMs`, pre-screen
 * probe → `vectorMs` + `dbMs`, cross-encoder → `rerankHttpMs`, global scoring
 * → `fusionMs` + `dbMs`, packing → `excerptMs`), and reports a cache hit only
 * when every contributing pass reported one.
 */
export function mergeRecallPhases(
  perScopeResponses: ReadonlyArray<Pick<RecallResponse, "stats">>,
  extra: MultiScopeCoordinatorPhases = {},
): RecallPhaseStats {
  const merged = emptyRecallPhases();
  let rerankCacheHits = 0;
  let sawBuilding = false;
  let sawWarm = false;
  let sawSqlite = false;
  let sawCorpusBuilt = false;
  let sawCorpusSkippedLarge = false;
  let sawCorpusWarm = false;
  let sawCorpusIneligible = false;
  for (const response of perScopeResponses) {
    const phases = response.stats.phases;
    if (phases === undefined) continue;
    for (const field of RECALL_PHASE_MS_FIELDS) {
      merged[field] = (merged[field] ?? 0) + (phases[field] ?? 0);
    }
    const hits = phases.rerankCacheHits ?? 0;
    if (Number.isFinite(hits) && hits > 0) {
      rerankCacheHits += Math.trunc(hits);
    }
    if (phases.ftsIndexState === "building") sawBuilding = true;
    else if (phases.ftsIndexState === "warm") sawWarm = true;
    else if (phases.ftsIndexState === "sqlite_fallback") sawSqlite = true;
    if (phases.lexicalCorpusState === "built") sawCorpusBuilt = true;
    else if (phases.lexicalCorpusState === "skipped_large_scope") sawCorpusSkippedLarge = true;
    else if (phases.lexicalCorpusState === "warm") sawCorpusWarm = true;
    else if (phases.lexicalCorpusState === "ineligible") sawCorpusIneligible = true;
  }

  merged.embedMs = (merged.embedMs ?? 0) + (extra.queryEmbedMs ?? 0);
  merged.vectorMs = (merged.vectorMs ?? 0) + (extra.prescreenProbeMs ?? 0);
  merged.dbMs = (merged.dbMs ?? 0) + (extra.prescreenProbeMs ?? 0);
  merged.rerankHttpMs = (merged.rerankHttpMs ?? 0) + (extra.rerankHttpMs ?? 0);
  merged.fusionMs = (merged.fusionMs ?? 0) + (extra.globalScoringMs ?? 0);
  merged.dbMs = (merged.dbMs ?? 0) + (extra.globalScoringMs ?? 0);
  merged.excerptMs = (merged.excerptMs ?? 0) + (extra.excerptMs ?? 0);

  for (const field of RECALL_PHASE_MS_FIELDS) {
    merged[field] = roundPhaseMs(merged[field] ?? 0);
  }
  merged.embedCacheHit =
    perScopeResponses.length > 0 &&
    perScopeResponses.every((response) => response.stats.phases?.embedCacheHit === true);
  merged.rerankCacheHits = rerankCacheHits;
  if (sawBuilding) merged.ftsIndexState = "building";
  else if (sawWarm && !sawSqlite) merged.ftsIndexState = "warm";
  else if (sawSqlite || sawWarm) merged.ftsIndexState = "sqlite_fallback";
  if (sawCorpusBuilt) merged.lexicalCorpusState = "built";
  else if (sawCorpusSkippedLarge) merged.lexicalCorpusState = "skipped_large_scope";
  else if (sawCorpusWarm) merged.lexicalCorpusState = "warm";
  else if (sawCorpusIneligible) merged.lexicalCorpusState = "ineligible";
  return merged;
}

function abstainedResponse(
  query: string,
  k: number,
  elapsedMs: number,
  abstentionReason: string,
  scopesQueried: string[],
  scopeFacets: ScopeFacet[],
  scopesScreened?: number,
  phases: RecallPhaseStats = emptyRecallPhases(),
): RecallResponse {
  return {
    status: "nothing_known",
    items: [],
    watchDeltas: [],
    fencedContext: "",
    instruction: false,
    abstentionReason,
    scopesQueried,
    scopeFacets,
    stats: {
      ...baseStats(query, k),
      abstained: true,
      elapsedMs,
      scopesQueried: [...scopesQueried],
      phases,
      ...(scopesScreened !== undefined ? { scopesScreened } : {}),
    },
  };
}

function mergeWatchDeltas(groups: ReadonlyArray<readonly WatchDelta[]>): WatchDelta[] {
  const byKey = new Map<string, WatchDelta>();
  for (const deltas of groups) {
    for (const delta of deltas) {
      const key = `${delta.watchId}:${delta.seq}:${delta.targetId}`;
      if (!byKey.has(key)) byKey.set(key, delta);
    }
  }
  return [...byKey.values()].sort(
    (a, b) => b.createdAt - a.createdAt || b.seq - a.seq,
  );
}

function mergeLegStats(a: RecallLegStats, b: RecallLegStats): RecallLegStats {
  return {
    candidates: a.candidates + b.candidates,
    bestScore: Math.max(a.bestScore, b.bestScore),
  };
}

interface ScopedRecallGroup {
  scopeId: string;
  items: RecallItem[];
  response: RecallResponse;
}

interface RankedCandidate {
  item: RecallItem;
  score: number;
}

interface GlobalSignalMaps {
  lexical: Map<string, number>;
  dense: Map<string, number>;
  /**
   * Relative peak single-term lexical scores keyed by item key, present only
   * when the full-query BM25 signal across candidates had IDF-collapsed.
   */
  refinedLexical?: Map<string, number>;
}

/**
 * Compute the globally comparable per-item lexical + dense signals once.
 *
 * When every candidate's full-query normalized BM25 is below
 * {@link MULTI_SCOPE_LEXICAL_COLLAPSE_FLOOR} (query terms appear in nearly
 * every scope, so IDF ≈ 0), raw BM25 magnitude is meaningless: a scope
 * repeating every ubiquitous term out-scores a sparse scope that concentrates
 * one. A bounded per-term probe extracts each candidate's peak single-term
 * BM25, normalizes it against the batch maximum and substitutes it as the
 * lexical signal so a concentrated match is not buried by term-count padding.
 */
async function computeGlobalSignals(
  adapter: MultiScopeRecallAdapter,
  query: string,
  items: readonly RecallItem[],
  queryVector: Float32Array | undefined,
): Promise<GlobalSignalMaps> {
  const [lexical, dense] = await Promise.all([
    adapter.lexicalScores(query, items).catch(() => new Map<string, number>()),
    adapter.denseScores(items, queryVector).catch(() => new Map<string, number>()),
  ]);
  if (items.length <= 1) return { lexical, dense };
  let maxLexical = 0;
  for (const value of lexical.values()) {
    const normalized = clamp01(value);
    if (normalized > maxLexical) maxLexical = normalized;
  }
  if (maxLexical <= 0 || maxLexical >= MULTI_SCOPE_LEXICAL_COLLAPSE_FLOOR) {
    return { lexical, dense };
  }
  const tokens = queryProbeTokens(query);
  if (tokens.length === 0) return { lexical, dense };
  const peakByKey = new Map<string, number>();
  for (const term of tokens) {
    let termScores: Map<string, number>;
    try {
      termScores = await adapter.lexicalScores(term, items);
    } catch {
      continue;
    }
    for (const [key, value] of termScores) {
      const normalized = clamp01(value);
      if (normalized > (peakByKey.get(key) ?? 0)) peakByKey.set(key, normalized);
    }
  }
  let maxPeak = 0;
  for (const value of peakByKey.values()) {
    if (value > maxPeak) maxPeak = value;
  }
  if (maxPeak <= 0) return { lexical, dense };
  const refinedLexical = new Map<string, number>();
  for (const item of items) {
    const key = multiScopeItemKey(item);
    refinedLexical.set(key, clamp01((peakByKey.get(key) ?? 0) / maxPeak));
  }
  return { lexical, dense, refinedLexical };
}

/** Re-usable Regime-2 candidate signal cache for the wave-1 confidence gate. */
interface CachedGlobalSignals extends GlobalSignalMaps {
  keys: Set<string>;
}

function collectMergedCandidates(groups: readonly ScopedRecallGroup[]): RecallItem[] {
  const merged = new Map<string, RecallItem>();
  for (const group of groups) {
    for (const item of group.items) {
      const key = multiScopeItemKey(item);
      const prior = merged.get(key);
      if (prior === undefined || item.score > prior.score) merged.set(key, item);
    }
  }
  return [...merged.values()];
}

/**
 * §3.2 — federated multi-scope recall.
 *
 * Trusted scopes default to *full authorized scope*: the engine resolves and
 * clips the list before calling. This function never widens it.
 */
export async function recallAcrossScopes(
  adapter: MultiScopeRecallAdapter,
  request: RecallRequest,
  targetScopeIds: readonly string[],
  options?: MultiScopeRecallOptions,
): Promise<RecallResponse> {
  if (request.resolution !== undefined && adapter.recallWithResolution !== undefined) {
    return adapter.recallWithResolution(request);
  }
  const startedAt = adapter.now();
  const query = String(request.query ?? "");
  const k = Math.max(1, Math.min(100, request.k ?? 8));
  const maxTokens = request.maxTokens ?? 2000;
  const perScopeK = Math.min(MULTI_SCOPE_PER_SCOPE_K, Math.max(k, 8));
  const wantsStageTrace =
    (request.explain === true || request.recordTrace === true) &&
    request.ablation?.stageTrace !== false;
  const coordinatorTrace = wantsStageTrace
    ? new StageTraceRecorder({
        authorizedScopeIds: targetScopeIds,
        query,
        maxTokens,
        embedderMode:
          adapter.embedderMode?.() ??
          (adapter.isCalibratedEmbedder() ? "calibrated_dense" : "deterministic"),
        rerankerMode:
          request.rerank === true && adapter.hasReranker()
            ? (adapter.rerankerMode?.() ?? "neural")
            : "none",
      })
    : undefined;
  const sourceFilter = options?.sourceFilter;
  const activeFilter =
    sourceFilter !== undefined &&
    (sourceFilter.include.length > 0 || sourceFilter.exclude.length > 0)
      ? sourceFilter
      : undefined;
  const labelFilter =
    request.labels !== undefined ? normalizeRecallLabels(request.labels) : undefined;

  // (a) No authorized/existing scope: honest empty answer with bounded
  // content-free diagnostics, never a fallback or adapter probe.
  if (targetScopeIds.length === 0) {
    const gateEligibility = explainGateEligibility({
      gateEnabled: true,
      alreadyAbstained: true,
      calibratedEmbedder: adapter.isCalibratedEmbedder(),
      ftsCandidates: 0,
      claimKeyPredictions: 0,
      tripleEvidenceHits: 0,
      loneUnrerankedFallback: false,
      singleDocDecisiveRerank: false,
      candidateCount: 0,
    });
    const sufficiency = evaluatePackedSufficiency({ query, items: [] }).diagnostics;
    const base = abstainedResponse(query, k, adapter.now() - startedAt, "scope_empty", [], []);
    return {
      ...base,
      explanation: { gateEligibility, sufficiency },
      stats: {
        ...base.stats,
        gateEligibility,
        sufficiency,
      },
    };
  }

  // (b) Single target: delegate to the exact single-scope pipeline and keep the
  // multi-scope projections consistent between the body and `stats`.
  if (targetScopeIds.length === 1) {
    const scopeId = targetScopeIds[0] as string;
    const response = await adapter.recallSingleScope({ ...request, scopeId });
    if (activeFilter === undefined) {
      return {
        ...response,
        scopesQueried: [scopeId],
        scopeFacets: computeScopeFacets(response.items),
        stats: {
          ...response.stats,
          scopesQueried: [scopeId],
          phases: response.stats.phases ?? emptyRecallPhases(),
        },
      };
    }
    // A single scope is still a multi-scope projection when a pushed-in source
    // filter is active: excluded sources never survive into `items` or the
    // fenced block, and an all-excluded result is an honest abstention.
    const preFilterCount = response.items.length;
    const filteredItems = response.items
      .filter((item) => recallItemMatchesSourceFilter(item, activeFilter))
      .slice(0, k);
    const sufficiency = evaluatePackedSufficiency({
      query,
      items: filteredItems,
      conflictVisible: conflictVisibleForQuery(query, filteredItems),
      multiHopLikely: isMultiHopOrClauseQuery(query),
    });
    const defaultSufficiency = applyMultiScopeDefaultSufficiency(
      adapter,
      query,
      filteredItems,
      request,
    );
    const demotedBySufficiency =
      filteredItems.length > 0 &&
      (!sufficiency.sufficient || defaultSufficiency?.sufficient === false);
    const selected = applyEvidenceOnlyProjection(
      demotedBySufficiency ? [] : filteredItems,
      request,
    );
    const demotedByEvidenceOnly =
      demotedBySufficiency === false &&
      filteredItems.length > 0 &&
      selected.length === 0;
    const abstained = selected.length === 0;
    const filteredBySource =
      abstained && preFilterCount > 0 && !demotedBySufficiency && !demotedByEvidenceOnly;
    const abstentionReason = demotedBySufficiency
      ? (!sufficiency.sufficient
          ? (sufficiency.reason ?? "insufficient_premise_support")
          : (defaultSufficiency?.reasonCode ?? "insufficient_premise_support"))
      : demotedByEvidenceOnly
        ? "insufficient_premise_support"
        : filteredBySource
          ? "filtered_by_source"
          : abstained
            ? (response.abstentionReason ?? "no_candidates")
            : undefined;
    const explanation: RecallExplanation = {
      ...(response.explanation?.gateEligibility !== undefined
        ? { gateEligibility: response.explanation.gateEligibility }
        : {}),
      ...(response.explanation?.gateRules !== undefined
        ? { gateRules: response.explanation.gateRules }
        : {}),
      sufficiency: sufficiency.diagnostics,
      ...(defaultSufficiency !== undefined
        ? { defaultSufficiency: defaultSufficiency.diagnostic }
        : {}),
      ...(response.stageTrace !== undefined ? { stageTrace: response.stageTrace } : {}),
    };
    const next: RecallResponse = {
      ...response,
      status: abstained ? "nothing_known" : "ok",
      items: selected,
      fencedContext: fenceMultiScopeItems(selected),
      scopesQueried: [scopeId],
      scopeFacets: computeScopeFacets(selected),
      explanation,
      ...(defaultSufficiency !== undefined
        ? { defaultSufficiency: defaultSufficiency.diagnostic }
        : {}),
      stats: {
        ...response.stats,
        returned: selected.length,
        abstained,
        scopesQueried: [scopeId],
        ...(demotedBySufficiency ? { usedTokens: 0, excerptedItems: 0 } : {}),
        sufficiency: sufficiency.diagnostics,
        ...(defaultSufficiency !== undefined
          ? { defaultSufficiency: defaultSufficiency.diagnostic }
          : {}),
        phases: response.stats.phases ?? emptyRecallPhases(),
      },
    };
    if (abstentionReason !== undefined) next.abstentionReason = abstentionReason;
    else delete next.abstentionReason;
    return next;
  }

  // (c) Cheap zero-LLM scope pre-screening for large scope sets.
  let activeScopeIds: string[] = [...targetScopeIds];
  // Ranked scopes beyond wave 1, used only as a bounded second wave when wave 1
  // yields zero surviving items. Always a subset of `targetScopeIds`.
  let pendingWaveScopeIds: string[] = [];
  // Runner-up scopes whose probe signal sits within the confidence band of the
  // last active scope; eligible for confidence-triggered wave-2 widening only.
  let confidenceWaveScopeIds: string[] = [];
  let scopesScreened: number | undefined;
  let queryVectorPromise: Promise<Float32Array | undefined> | undefined;
  // Coordinator-owned phase timing (doc 21 §1.3): the query embed, the probe,
  // the single cross-encoder pass, Regime-2 global scoring and the packer all
  // sit *outside* the per-scope passes and would otherwise be invisible.
  let queryEmbedMs = 0;
  let prescreenProbeMs = 0;
  let rerankHttpMs = 0;
  let globalScoringMs = 0;
  let excerptMs = 0;
  const coordinatorPhases = (): MultiScopeCoordinatorPhases => ({
    queryEmbedMs,
    prescreenProbeMs,
    rerankHttpMs,
    globalScoringMs,
    excerptMs,
  });
  const getQueryVector = (): Promise<Float32Array | undefined> => {
    if (queryVectorPromise === undefined) {
      const embedStartedAt = adapter.now();
      queryVectorPromise = adapter
        .embedQueryVector(query)
        .catch(() => undefined)
        .finally(() => {
          queryEmbedMs += Math.max(0, adapter.now() - embedStartedAt);
        });
    }
    return queryVectorPromise;
  };

  if (targetScopeIds.length > MULTI_SCOPE_PRESCREEN_THRESHOLD) {
    scopesScreened = targetScopeIds.length;
    const queryVector = await getQueryVector();
    let signals: MultiScopeScopeSignal[] = [];
    const prescreenStartedAt = adapter.now();
    try {
      signals = await adapter.prescreenScopes(
        targetScopeIds,
        query,
        queryVector,
        labelFilter,
        request.eventInterval,
      );
    } catch {
      signals = [];
    }
    prescreenProbeMs += Math.max(0, adapter.now() - prescreenStartedAt);
    const targetScopeIdSet = new Set(targetScopeIds);
    const byScope = new Map<string, MultiScopeScopeSignal>();
    for (const signal of signals) {
      if (targetScopeIdSet.has(signal.scopeId)) byScope.set(signal.scopeId, signal);
    }
    // Only scopes from the fail-closed `targetScopeIds` allowlist are ranked;
    // any extra signal returned by the adapter is ignored.
    let rankedScopes = rankPrescreenedScopes(
      targetScopeIds.map(
        (scopeId) => byScope.get(scopeId) ?? { scopeId, lexical: 0, dense: 0, nonEmpty: false },
      ),
    );
    // IDF-collapse refinement: when every full-query lexical probe is a tiny
    // plateau, rank by bounded per-term peak concentration instead. Only the
    // allowlisted target scopes are ever probed or admitted.
    if (lexicalProbeCollapsed(rankedScopes)) {
      const tokens = queryProbeTokens(query);
      if (tokens.length > 0) {
        const peakByScope = new Map<string, number>();
        const termStartedAt = adapter.now();
        for (const term of tokens) {
          let termSignals: MultiScopeScopeSignal[] = [];
          try {
            termSignals = await adapter.prescreenScopes(
              targetScopeIds,
              term,
              undefined,
              labelFilter,
              request.eventInterval,
            );
          } catch {
            termSignals = [];
          }
          for (const termSignal of termSignals) {
            if (!targetScopeIdSet.has(termSignal.scopeId)) continue;
            const lexical = clampProbeScore(termSignal.lexical);
            if (lexical > (peakByScope.get(termSignal.scopeId) ?? 0)) {
              peakByScope.set(termSignal.scopeId, lexical);
            }
          }
        }
        prescreenProbeMs += Math.max(0, adapter.now() - termStartedAt);
        let maxPeak = 0;
        for (const value of peakByScope.values()) {
          if (value > maxPeak) maxPeak = value;
        }
        if (maxPeak > 0) {
          rankedScopes = rankPrescreenedScopes(
            rankedScopes.map((signal) => ({
              ...signal,
              peakLexical: peakByScope.get(signal.scopeId) ?? 0,
            })),
          );
        }
      }
    }
    const probeScores = combinedProbeScores(rankedScopes);
    const positive = rankedScopes.filter(
      (signal) =>
        signal.lexical > 0 || signal.dense > 0 || (signal.peakLexical ?? 0) > 0,
    );
    const positiveSet = new Set(positive.map((signal) => signal.scopeId));
    // Positive-signal scopes rank first, followed by every remaining non-empty
    // scope in ranked order: a sparse needle whose global top-120 probe missed
    // (`lexical: 0, dense: 0, nonEmpty: true`) can still be rescued by wave 2.
    const pool = [
      ...positive,
      ...rankedScopes.filter(
        (signal) => signal.nonEmpty && !positiveSet.has(signal.scopeId),
      ),
    ];
    const chosen = pool.slice(0, MULTI_SCOPE_MAX_ACTIVE);
    if (chosen.length === 0) {
      return abstainedResponse(
        query,
        k,
        adapter.now() - startedAt,
        "scope_empty",
        [],
        [],
        scopesScreened,
        mergeRecallPhases([], coordinatorPhases()),
      );
    }
    activeScopeIds = chosen.map((signal) => signal.scopeId);
    // Wave 2 is strictly bounded: at most `MULTI_SCOPE_MAX_ACTIVE` more scopes,
    // so no pre-screened recall ever queries more than 16 scopes in total.
    const pendingSignals = pool.slice(MULTI_SCOPE_MAX_ACTIVE, MULTI_SCOPE_MAX_ACTIVE * 2);
    pendingWaveScopeIds = pendingSignals.map((signal) => signal.scopeId);
    const boundarySignal = chosen[chosen.length - 1];
    const boundaryScore =
      boundarySignal === undefined ? 0 : (probeScores.get(boundarySignal.scopeId) ?? 0);
    confidenceWaveScopeIds =
      boundaryScore > 0
        ? pendingSignals
            .filter(
              (signal) =>
                (probeScores.get(signal.scopeId) ?? 0) >=
                MULTI_SCOPE_RUNNER_UP_RATIO * boundaryScore,
            )
            .map((signal) => signal.scopeId)
        : [];
  }

  // (d) Filter-before-`k` per-scope recall. Every response that ran feeds the
  // aggregated `stats.phases`, including honest per-scope abstentions.
  const willGlobalRerank = request.rerank === true && adapter.hasReranker();
  const groups: ScopedRecallGroup[] = [];
  const perScopeResponses: RecallResponse[] = [];
  // True when any queried scope returned at least one pre-filter item, so an
  // empty post-filter result can honestly report `filtered_by_source`.
  let hadPreFilterHits = false;
  const runScopeWave = async (scopeIds: readonly string[]): Promise<void> => {
    for (const scopeId of scopeIds) {
      let response: RecallResponse;
      try {
        response = await adapter.recallSingleScope({
          ...request,
          scopeIds: undefined,
          scopeId,
          k: perScopeK,
          // Inner passes skip the reranker: exactly one global pass runs on the
          // merged pool, so N scopes never pay N cross-encoder round-trips.
          ...(willGlobalRerank ? { rerank: false } : {}),
        });
      } catch (caught) {
        // OB-17: a denied explicit scope fails closed. An authorization error
        // from any target scope must never be swallowed into an answer from a
        // sibling scope.
        if (
          caught instanceof CortexError &&
          /(forbidden|unauthorized)/iu.test(caught.code)
        ) {
          throw caught;
        }
        continue;
      }
      perScopeResponses.push(response);
      if (response.status === "nothing_known" || response.items.length === 0) continue;
      hadPreFilterHits = true;
      // Source filtering is pushed to the per-scope boundary so excluded
      // sources never waste a global rerank-window slot or crowd out a match.
      const items =
        activeFilter === undefined
          ? response.items
          : response.items.filter((item) => recallItemMatchesSourceFilter(item, activeFilter));
      if (items.length === 0) continue;
      groups.push({ scopeId, items, response });
    }
  };
  await runScopeWave(activeScopeIds);

  // (d.2) Adaptive second wave, strictly bounded to one extra wave (`<= 16`
  // scopes total) and always inside the fail-closed `targetScopeIds` allowlist.
  let cachedWave1Signals: CachedGlobalSignals | undefined;
  if (groups.length === 0 && pendingWaveScopeIds.length > 0) {
    // Wave 1 abstained everywhere: widen across the ranked runner-up scopes.
    const waveTwo = pendingWaveScopeIds.slice(0, MULTI_SCOPE_MAX_ACTIVE);
    pendingWaveScopeIds = [];
    confidenceWaveScopeIds = [];
    if (waveTwo.length > 0) {
      activeScopeIds = [...activeScopeIds, ...waveTwo];
      await runScopeWave(waveTwo);
    }
  } else if (groups.length > 0 && confidenceWaveScopeIds.length > 0) {
    // Confidence-triggered widening: when runner-up scopes probe within the
    // boundary band, check wave 1's best merged lexical+dense signal first. A
    // crisp wave-1 answer keeps the active set untouched and reuses these
    // signals for Regime 2; only a weak/flat wave-1 best signal pays the extra
    // bounded wave.
    const wave1Candidates = collectMergedCandidates(groups);
    if (wave1Candidates.length > 0) {
      const queryVector = await getQueryVector();
      const confidenceStartedAt = adapter.now();
      const signals = await computeGlobalSignals(
        adapter,
        query,
        wave1Candidates,
        queryVector,
      );
      globalScoringMs += Math.max(0, adapter.now() - confidenceStartedAt);
      const hasGlobalSignals = signals.lexical.size > 0 || signals.dense.size > 0;
      const calibrated = adapter.isCalibratedEmbedder();
      const lexicalForConfidence = signals.refinedLexical ?? signals.lexical;
      let bestSignal = 0;
      if (hasGlobalSignals) {
        for (const item of wave1Candidates) {
          const key = multiScopeItemKey(item);
          const bm25Norm = clamp01(lexicalForConfidence.get(key) ?? 0);
          const denseCos = clamp01(signals.dense.get(key) ?? 0);
          const relevance = calibrated
            ? 0.62 * denseCos + 0.28 * bm25Norm
            : 0.55 * bm25Norm + 0.3 * denseCos;
          if (relevance > bestSignal) bestSignal = relevance;
        }
      }
      if (hasGlobalSignals && bestSignal < MULTI_SCOPE_WAVE1_WEAK_SIGNAL) {
        const waveTwo = confidenceWaveScopeIds.slice(0, MULTI_SCOPE_MAX_ACTIVE);
        pendingWaveScopeIds = [];
        confidenceWaveScopeIds = [];
        if (waveTwo.length > 0) {
          activeScopeIds = [...activeScopeIds, ...waveTwo];
          await runScopeWave(waveTwo);
        }
      } else {
        cachedWave1Signals = {
          ...signals,
          keys: new Set(wave1Candidates.map((item) => multiScopeItemKey(item))),
        };
      }
    }
  }

  // Preserve watch deltas from every per-scope response that ran — including
  // wave-1 scopes whose hits were later eliminated by the source filter.
  const watchDeltas = mergeWatchDeltas(
    perScopeResponses.map((response) => response.watchDeltas),
  );

  // (e) Globally comparable cross-scope ranking.
  const merged = new Map<string, RecallItem>();
  for (const group of groups) {
    for (const item of group.items) {
      const key = multiScopeItemKey(item);
      const prior = merged.get(key);
      if (prior === undefined || item.score > prior.score) merged.set(key, item);
    }
  }
  const candidates = [...merged.values()];
  if (coordinatorTrace !== undefined) {
    const candidateTraceItems = candidates.map((item) => ({
      id: item.id,
      scopeId: item.scopeId,
      score: item.score,
    }));
    coordinatorTrace.recordStage("candidate_lexical", {
      items: candidateTraceItems,
      elapsedMs: 0,
    });
    coordinatorTrace.recordStage("candidate_dense", {
      items: candidateTraceItems,
      elapsedMs: 0,
    });
    coordinatorTrace.recordStage("candidate_graph", {
      items: candidateTraceItems,
      elapsedMs: 0,
    });
    coordinatorTrace.recordStage("fused", {
      items: candidateTraceItems,
      elapsedMs: 0,
    });
  }
  if (candidates.length === 0) {
    const abstentionReason =
      activeFilter !== undefined && hadPreFilterHits ? "filtered_by_source" : "no_candidates";
    return abstainedResponse(
      query,
      k,
      adapter.now() - startedAt,
      abstentionReason,
      [...activeScopeIds],
      [],
      scopesScreened,
      mergeRecallPhases(perScopeResponses, coordinatorPhases()),
    );
  }

  let ranked: RankedCandidate[] | undefined;
  let crossScopeScoring: NonNullable<RecallStats["crossScopeScoring"]> | undefined;
  let reranked = false;
  let rerankMs = 0;
  let globalLexical: Map<string, number> | undefined;
  let globalDense: Map<string, number> | undefined;
  let globalRefinedLexical: Map<string, number> | undefined;

  if (willGlobalRerank) {
    // Regime 1 — one cross-encoder pass over a scope-diverse window.
    const rerankBudgetCaps =
      request.budget !== undefined
        ? (
            request as RecallRequest & {
              __recallDeadline?: { caps?: { rerankCap?: number } };
            }
          ).__recallDeadline?.caps
        : undefined;
    const rerankWindowLimit =
      typeof rerankBudgetCaps?.rerankCap === "number" &&
      Number.isFinite(rerankBudgetCaps.rerankCap)
        ? Math.max(1, Math.min(MULTI_SCOPE_RERANK_WINDOW, Math.floor(rerankBudgetCaps.rerankCap)))
        : MULTI_SCOPE_RERANK_WINDOW;
    const window: RecallItem[] = [];
    const seen = new Set<string>();
    const depth = groups.reduce((best, group) => Math.max(best, group.items.length), 0);
    for (let rank = 0; rank < depth && window.length < rerankWindowLimit; rank += 1) {
      for (const group of groups) {
        const item = group.items[rank];
        if (item === undefined) continue;
        const key = multiScopeItemKey(item);
        if (seen.has(key)) continue;
        seen.add(key);
        window.push(item);
        if (window.length >= rerankWindowLimit) break;
      }
    }
    const rerankStartedAt = adapter.now();
    let rawScores: Array<{ index: number; score: number }> | undefined;
    try {
      rawScores = await adapter.rerankCandidates(query, window);
    } catch {
      rawScores = undefined;
    }
    const rerankElapsed = Math.max(0, adapter.now() - rerankStartedAt);
    rerankHttpMs += rerankElapsed;
    // A cross-encoder emits unbounded logits (`6.2`, `2.1`, `-0.5`); clamping
    // would flatten `6.2` and `2.1` to `1.0`. `normalizeRerankScores` maps any
    // score set to a strictly monotone `[0, 1]` scale instead.
    const normalized =
      rawScores !== undefined && rawScores.length > 0
        ? normalizeRerankScores(rawScores)
        : new Map<number, number>();
    if (normalized.size > 0) {
      ranked = window
        .map((item, index) => {
          const score = normalized.get(index) ?? 0;
          return { item: { ...item, score }, score };
        })
        .sort(
          (a, b) =>
            b.score - a.score ||
            a.item.scopeId.localeCompare(b.item.scopeId) ||
            (a.item.id < b.item.id ? -1 : a.item.id > b.item.id ? 1 : 0),
        );
      crossScopeScoring = "reranker";
      reranked = true;
      rerankMs = rerankElapsed;
    }
    // A throwing / empty / unusable reranker falls through to Regime 2 below
    // with `reranked: false`, never a page of all-zero scores.
  }

  if (ranked === undefined) {
    // Regime 2 — global FTS5 BM25 + global dense cosine.
    const queryVector = await getQueryVector();
    let lexical: Map<string, number>;
    let dense: Map<string, number>;
    let refinedLexical: Map<string, number> | undefined;
    const reusable =
      cachedWave1Signals !== undefined &&
      cachedWave1Signals.keys.size === candidates.length &&
      candidates.every((item) =>
        cachedWave1Signals!.keys.has(multiScopeItemKey(item)),
      )
        ? cachedWave1Signals
        : undefined;
    if (reusable !== undefined) {
      lexical = reusable.lexical;
      dense = reusable.dense;
      refinedLexical = reusable.refinedLexical;
    } else {
      const globalScoringStartedAt = adapter.now();
      const signals = await computeGlobalSignals(adapter, query, candidates, queryVector);
      globalScoringMs += Math.max(0, adapter.now() - globalScoringStartedAt);
      lexical = signals.lexical;
      dense = signals.dense;
      refinedLexical = signals.refinedLexical;
    }
    const calibrated = adapter.isCalibratedEmbedder();
    crossScopeScoring = calibrated ? "dense_bm25" : "bm25_score";
    globalLexical = lexical;
    globalDense = dense;
    globalRefinedLexical = refinedLexical;
    const lexicalMap = refinedLexical ?? lexical;
    ranked = candidates
      .map((item) => {
        const key = multiScopeItemKey(item);
        const bm25Norm = clamp01(lexicalMap.get(key) ?? 0);
        const denseCos = clamp01(dense.get(key) ?? 0);
        const perScopeScore = clamp01(item.score);
        let score = calibrated
          ? 0.62 * denseCos + 0.28 * bm25Norm + 0.1 * perScopeScore
          : 0.55 * bm25Norm + 0.3 * denseCos + 0.15 * perScopeScore;
        // Gentle integrity/standing tie-discipline.
        if (item.integrity === "untrusted_external") score *= 0.9;
        if (item.type === "belief" && item.standing === "accepted") score *= 1.04;
        // Exact punctuation/version surface tie-breaker (`POL-04.2.1` vs
        // `POL-04-2-1`, `2.1.5` vs `2.1.50`, explicit `version N`).
        score *= exactCodeSurfaceRankingFactor(query, item.content);
        return { item: { ...item, score }, score };
      })
      .sort(
        (a, b) =>
          b.score - a.score ||
          (a.item.type === b.item.type ? 0 : a.item.type === "evidence" ? -1 : 1) ||
          a.item.scopeId.localeCompare(b.item.scopeId) ||
          (a.item.id < b.item.id ? -1 : a.item.id > b.item.id ? 1 : 0),
      );
  }

  // (e.2) W51 global calibrated confidence gate over the merged pool.
  const calibratedMultiScope = adapter.isCalibratedEmbedder();
  const gateEligibility: AbstentionGateEligibilityDiagnostic | undefined =
    candidates.length > 0
      ? explainGateEligibility({
          gateEnabled: true,
          alreadyAbstained: false,
          calibratedEmbedder: calibratedMultiScope,
          // The global calibrated gate runs on merged scores irrespective of
          // the per-scope lexical leg; a zero lexical count records that this
          // call site does not short-circuit on per-scope FTS.
          ftsCandidates: 0,
          claimKeyPredictions: 0,
          tripleEvidenceHits: 0,
          loneUnrerankedFallback: false,
          singleDocDecisiveRerank: false,
          candidateCount: candidates.length,
        })
      : undefined;
  let gateRules: GateRuleDiagnostic[] | undefined;
  let globalGateReason: string | undefined;
  if (gateEligibility?.applied === true) {
    if (globalDense === undefined || globalLexical === undefined) {
      const queryVector = await getQueryVector();
      const started = adapter.now();
      const signals = await computeGlobalSignals(
        adapter,
        query,
        ranked!.map((entry) => entry.item),
        queryVector,
      );
      globalScoringMs += Math.max(0, adapter.now() - started);
      globalLexical = signals.lexical;
      globalDense = signals.dense;
      globalRefinedLexical = signals.refinedLexical;
    }
    const lexicalForGate = globalRefinedLexical ?? globalLexical ?? new Map<string, number>();
    const denseForGate = globalDense ?? new Map<string, number>();
    const gateCandidates = ranked!.slice(0, 10).map((entry) => {
      const key = multiScopeItemKey(entry.item);
      const denseRaw = denseForGate.get(key);
      const lexicalRaw = lexicalForGate.get(key) ?? 0;
      return {
        id: entry.item.id,
        content: entry.item.content,
        score: entry.score,
        ...(denseRaw !== undefined ? { denseScore: denseRaw } : {}),
        ftsHit: lexicalRaw > 0,
      };
    });
    const gateVerdict = evaluateAbstentionGate({
      query,
      candidates: gateCandidates,
      calibratedEmbedder: true,
      neuralReranked: false,
      ftsTotalCandidates: 0,
    });
    gateRules = gateVerdict.diagnostics.rules;
    if (gateVerdict.abstain) {
      globalGateReason = gateVerdict.reason ?? "ungrounded_dense_ood";
    }
  }

  if (coordinatorTrace !== undefined) {
    coordinatorTrace.recordStage("reranked", {
      items: ranked.map((entry) => ({
        id: entry.item.id,
        scopeId: entry.item.scopeId,
        score: entry.score,
      })),
      elapsedMs: rerankMs,
    });
    coordinatorTrace.recordStage("selected_topk", {
      items: ranked.slice(0, k).map((entry) => ({
        id: entry.item.id,
        scopeId: entry.item.scopeId,
        score: entry.score,
      })),
      elapsedMs: 0,
    });
  }

  // (f) `k` upper bound + the exact fair token packer single-scope recall uses.
  const excerptStartedAt = adapter.now();
  const packed = packRecallItems(
    ranked.map((entry) => entry.item),
    {
      query,
      k,
      maxTokens,
      fullContent: request.fullContent === true,
      evidenceBundlePack: request.ablation?.evidenceBundlePack !== false,
      locatorsById: new Map(
        ranked
          .map((entry) => entry.item)
          .filter((item) => item.locator !== undefined)
          .map((item) => [item.id, item.locator!] as const),
      ),
      sourceUriById: new Map(
        ranked
          .map((entry) => entry.item)
          .filter((item) => item.sourceUri !== undefined)
          .map((item) => [item.id, item.sourceUri!] as const),
      ),
      contentHashById: new Map(
        ranked
          .map((entry) => entry.item)
          .filter((item) => item.contentHash.length > 0)
          .map((item) => [item.id, item.contentHash] as const),
      ),
    },
  );
  excerptMs += Math.max(0, adapter.now() - excerptStartedAt);
  if (coordinatorTrace !== undefined) {
    coordinatorTrace.recordStage("packed_serialized", {
      items: packed.items.map((item) => ({
        id: item.id,
        scopeId: item.scopeId,
        score: item.score,
      })),
      tokensUsed: packed.usedTokens,
      elapsedMs: excerptMs,
    });
  }
  // (f.2) W51 final sufficiency on the globally ranked, permitted, packed
  // evidence. A required span/entity lost during token packing (e.g. `QX-42`
  // dropped by a tight excerpt budget) or a weak merged match demotes to an
  // honest `nothing_known` with empty items and fence.
  const sufficiency = evaluatePackedSufficiency({
    query,
    items: packed.items,
    conflictVisible: conflictVisibleForQuery(query, packed.items),
    multiHopLikely: isMultiHopOrClauseQuery(query),
  });
  const defaultSufficiency = applyMultiScopeDefaultSufficiency(
    adapter,
    query,
    packed.items,
    request,
  );
  const demotedByGate = globalGateReason !== undefined;
  const demotedBySufficiency =
    packed.items.length > 0 &&
    (!sufficiency.sufficient || defaultSufficiency?.sufficient === false);
  const demoted = demotedByGate || demotedBySufficiency;
  const projected = applyEvidenceOnlyProjection(demoted ? [] : packed.items, request);
  const demotedByEvidenceOnly =
    !demoted && packed.items.length > 0 && projected.length === 0;
  const selected = demoted ? [] : projected;
  const demotionReason = demotedByGate
    ? globalGateReason
    : demotedBySufficiency
      ? (!sufficiency.sufficient
          ? (sufficiency.reason ?? "insufficient_premise_support")
          : (defaultSufficiency?.reasonCode ?? "insufficient_premise_support"))
      : demotedByEvidenceOnly
        ? "insufficient_premise_support"
        : undefined;

  // (g) Fencing, facets and aggregated stats.
  const scopeFacets = computeScopeFacets(selected);
  let fts = emptyLeg();
  let vector = emptyLeg();
  let ppr = emptyLeg();
  for (const group of groups) {
    fts = mergeLegStats(fts, group.response.stats.fts);
    vector = mergeLegStats(vector, group.response.stats.vector);
    ppr = mergeLegStats(ppr, group.response.stats.ppr);
  }
  const abstained = selected.length === 0;
  let stageTrace: RetrievalStageTrace | undefined;
  if (coordinatorTrace !== undefined) {
    coordinatorTrace.recordStage("sufficiency_gate", {
      items: selected.map((item) => ({
        id: item.id,
        scopeId: item.scopeId,
        score: item.score,
      })),
      tokensUsed: demoted || demotedByEvidenceOnly ? 0 : packed.usedTokens,
      elapsedMs: 0,
      withheld: demoted || demotedByEvidenceOnly || abstained,
      ...(demoted || demotedByEvidenceOnly || abstained
        ? { reasons: ["withheld_by_sufficiency" as const] }
        : {}),
    });
    stageTrace = coordinatorTrace.toTrace();
  }
  const explanation: RecallExplanation = {
    ...(gateEligibility !== undefined ? { gateEligibility } : {}),
    ...(gateRules !== undefined ? { gateRules } : {}),
    sufficiency: sufficiency.diagnostics,
    ...(defaultSufficiency !== undefined
      ? { defaultSufficiency: defaultSufficiency.diagnostic }
      : {}),
    ...(stageTrace !== undefined ? { stageTrace } : {}),
  };
  const response: RecallResponse = {
    status: abstained ? "nothing_known" : "ok",
    items: selected,
    watchDeltas,
    fencedContext: fenceMultiScopeItems(selected),
    instruction: false,
    ...(demoted || demotedByEvidenceOnly
      ? { abstentionReason: demotionReason }
      : abstained
        ? { abstentionReason: "no_candidates" }
        : {}),
    scopesQueried: [...activeScopeIds],
    scopeFacets,
    explanation,
    ...(stageTrace !== undefined ? { stageTrace } : {}),
    ...(defaultSufficiency !== undefined
      ? { defaultSufficiency: defaultSufficiency.diagnostic }
      : {}),
    stats: {
      ...baseStats(query, k),
      fts,
      vector,
      ppr,
      fusedCandidates: candidates.length,
      returned: selected.length,
      abstained,
      elapsedMs: Math.max(0, adapter.now() - startedAt),
      reranked,
      rerankMs,
      usedTokens: demoted || demotedByEvidenceOnly ? 0 : packed.usedTokens,
      excerptedItems: demoted || demotedByEvidenceOnly ? 0 : packed.excerptedCount,
      scopesQueried: [...activeScopeIds],
      ...(scopesScreened !== undefined ? { scopesScreened } : {}),
      ...(gateEligibility !== undefined ? { gateEligibility } : {}),
      ...(gateRules !== undefined ? { gateRules } : {}),
      sufficiency: sufficiency.diagnostics,
      ...(defaultSufficiency !== undefined
        ? { defaultSufficiency: defaultSufficiency.diagnostic }
        : {}),
      ...(stageTrace !== undefined ? { stageTrace } : {}),
      crossScopeScoring,
      // Doc 21 §1.3 symmetry: cross-scope recall reports the same aggregated
      // breakdown a single-scope pass does, including the coordinator's own
      // pre-screen, rerank, global-scoring and packing work.
      phases: mergeRecallPhases(perScopeResponses, coordinatorPhases()),
    },
  };
  return response;
}
