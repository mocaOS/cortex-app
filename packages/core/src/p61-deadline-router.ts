/**
 * Wave 61 (p61-deadline) — bounded recall budget allocation, end-to-end
 * deadline / `AbortSignal` propagation and adaptive graph escalation routing.
 *
 * Spec 24 §8 ("Spend work only where it changes an outcome") asks for three
 * tightly-coupled controls:
 *
 * 1. **Budget allocation** ({@link createRecallDeadlineContext}). An ergonomic
 *    `budget: "low" | "mid" | "high"` preset maps deterministically onto
 *    candidate / rerank / graph-hop caps and per-stage time slices. The final
 *    slice of every context is always reserved, and marked `protected`, for
 *    evidence / sufficiency verification: freshness and citation checks are
 *    never the work stage that gets squeezed out to meet a deadline.
 *
 * 2. **Adaptive escalation** ({@link decideAdaptiveGraphEscalation}). The fast
 *    pass escalates to deeper graph / multi-hop / decomposer work only when its
 *    support is genuinely incomplete — low facet coverage, an unresolved
 *    multi-hop entity bridge, or ambiguous high-entropy top scores — and only
 *    while the remaining deadline budget (after the protected verification
 *    slice) and hop cap can still pay for it. A confident direct single-hop
 *    query stays on the fast path instead of paying an unnecessary escalation
 *    (attacking Tier D's 59.6% escalation rate).
 *
 * 3. **Honest degradation** ({@link checkRecallDeadline},
 *    {@link settleRecallOutcome}). When the deadline expires or the caller's
 *    signal aborts, the result is the typed
 *    `{ degraded: true, incompleteReason: "deadline_exceeded" | "aborted",
 *    queueWaitMs, stagesCompleted }` shape. An older cached decision is never
 *    substituted to meet a deadline (attacking Tier D's 10.50 s p95 latency).
 *
 * Everything is pure and deterministic: the clock is an injected `now` seam
 * (defaulting to `Date.now`), the signal is a caller-owned `AbortSignal`, and
 * every branch is derived from plain values. No I/O, model, DB or env input.
 */

import {
  hasPossessiveOrChainedBridge,
  hasRelativeBridgeClause,
  type ConfidenceAssessment,
  type ConfidenceComponents,
  type RoutingDecision,
} from "./confidence-router.ts";
import { decomposeQuery, type QueryDecomposition } from "./decompose.ts";
import { MAX_POLICY_DEPTH } from "./traversal-policy.ts";

// ---------------------------------------------------------------------------
// Public constants and shapes
// ---------------------------------------------------------------------------

export const RECALL_BUDGET_PRESETS = ["low", "mid", "high"] as const;
export type RecallBudgetPreset = (typeof RECALL_BUDGET_PRESETS)[number];

/** Ordered recall stages; `verify` is the protected final slice. */
export const RECALL_STAGES = ["candidate", "rerank", "graph", "verify"] as const;
export type RecallStageName = (typeof RECALL_STAGES)[number];

/** Hard upper bound for any caller-supplied or preset deadline. */
export const MAX_RECALL_DEADLINE_MS = 60_000;
/** Share of the end-to-end deadline reserved for evidence/sufficiency verification. */
export const VERIFY_RESERVE_RATIO = 0.2;
/** Floor of the protected verification slice while any budget remains. */
export const MIN_VERIFY_RESERVE_MS = 20;

/** Work-stage split (percent) of the non-verification budget; graph takes the rest. */
const CANDIDATE_WORK_PERCENT = 25;
const RERANK_WORK_PERCENT = 35;

/** Fast-path support is incomplete below this facet coverage ratio. */
export const MIN_FACET_COVERAGE_FOR_FAST_PATH = 0.6;
/** Normalised Shannon entropy at or above which top scores are ambiguous. */
export const HIGH_SCORE_ENTROPY_THRESHOLD = 0.85;
/** Largest top-1/top-2 gap that still counts as an ambiguous flat window. */
export const MAX_AMBIGUOUS_TOP_GAP = 0.12;
/** Minimum non-verification work budget (ms) needed to start an escalation. */
export const MIN_ESCALATION_WORK_MS = 100;

/** Deterministic preset → candidate / hop / rerank caps. */
export interface RecallBudgetCaps {
  preset: RecallBudgetPreset;
  /** Max candidates scanned before reranking. */
  candidateCap: number;
  /** Max graph hops this preset may walk (bounded by `MAX_POLICY_DEPTH`). */
  maxHops: number;
  /** Max candidates sent to the reranker. */
  rerankCap: number;
  /** Default end-to-end deadline (ms) when caller supplies none. */
  defaultDeadlineMs: number;
}

export const RECALL_BUDGET_CAPS: Readonly<Record<RecallBudgetPreset, RecallBudgetCaps>> = {
  low: {
    preset: "low",
    candidateCap: 16,
    maxHops: 1,
    rerankCap: 6,
    defaultDeadlineMs: 1_200,
  },
  mid: {
    preset: "mid",
    candidateCap: 48,
    maxHops: 2,
    rerankCap: 12,
    defaultDeadlineMs: 4_000,
  },
  high: {
    preset: "high",
    candidateCap: 128,
    maxHops: 4,
    rerankCap: 24,
    defaultDeadlineMs: 8_000,
  },
};

export interface RecallStageBudget {
  stage: RecallStageName;
  /** Time slice within the remaining budget after queue wait. */
  budgetMs: number;
  /** Absolute epoch-ms deadline for this stage. */
  deadlineAt: number;
  /** True only for the protected evidence/sufficiency verification slice. */
  protected: boolean;
}

export interface RecallDeadlineContext {
  budget: RecallBudgetPreset;
  caps: RecallBudgetCaps;
  /** Effective total end-to-end deadline before queue wait, after clamp. */
  deadlineMs: number;
  /** Time already spent queued before the context started. */
  queueWaitMs: number;
  /** Absolute enqueue timestamp (`createdAt - queueWaitMs`). */
  queuedAt: number;
  /** Context creation timestamp. */
  createdAt: number;
  /** Absolute end-to-end deadline. */
  deadlineAt: number;
  /** Budget remaining at creation after queue wait. */
  remainingMs: number;
  /** Protected verification slice reserved from remaining budget. */
  verifyReserveMs: number;
  /** Per-stage slices summing to `remainingMs`. */
  stages: Readonly<Record<RecallStageName, RecallStageBudget>>;
  /** Caller-owned cancellation signal propagated to every stage. */
  signal?: AbortSignal;
  /** Pure clock seam; defaults to `Date.now`. */
  now: () => number;
}

export interface CreateRecallDeadlineContextInput {
  /** Ergonomic preset; invalid/absent values default to `"mid"`. */
  budget?: RecallBudgetPreset;
  /** End-to-end budget in ms measured from enqueue; defaults per preset. */
  deadlineMs?: number;
  signal?: AbortSignal;
  /** Pure clock seam; defaults to `Date.now`. */
  now?: () => number;
  /** Time already spent queued before this context was created. */
  queueWaitMs?: number;
  /** Absolute enqueue timestamp; derives `queueWaitMs` when given. */
  queuedAt?: number;
}

export type DegradationReason = "deadline_exceeded" | "aborted";

export interface DegradedRecallOutcome {
  degraded: true;
  incompleteReason: DegradationReason;
  queueWaitMs: number;
  stagesCompleted: RecallStageName[];
  /** Protected verification slice; positive whenever any budget remains. */
  verifyReserveMs: number;
  /** Verification remained protected even though work stopped early. */
  verifyProtected: true;
  /** No stale/cached decision was substituted to meet the deadline. */
  servedStale: false;
  /** First stage not yet completed when the stop was detected, if any. */
  stoppedAtStage?: RecallStageName;
  /** Unused budget left at the stop instant. */
  remainingMs: number;
}

export type DeadlineCheck =
  | {
      degraded: false;
      remainingMs: number;
      stagesCompleted: RecallStageName[];
      verifyReserveMs: number;
      verifyProtected: true;
    }
  | DegradedRecallOutcome;

// ---------------------------------------------------------------------------
// Deterministic coercion helpers
// ---------------------------------------------------------------------------

function finiteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0;
  if (value <= 0) return 0;
  if (value >= 1) return 1;
  return value;
}

function safeReadClock(clock: (() => number) | undefined): number | undefined {
  if (typeof clock !== "function") return undefined;
  try {
    const value = clock();
    return finiteNumber(value) ? value : undefined;
  } catch {
    return undefined;
  }
}

function resolveTime(context: RecallDeadlineContext, nowMs?: number): number {
  if (finiteNumber(nowMs)) return nowMs;
  return safeReadClock(context.now) ?? context.createdAt;
}

function normalizeStages(stages: readonly RecallStageName[] | undefined): RecallStageName[] {
  const out: RecallStageName[] = [];
  if (!Array.isArray(stages)) return out;
  for (const stage of stages) {
    if ((RECALL_STAGES as readonly string[]).includes(stage) && !out.includes(stage)) {
      out.push(stage);
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Budget preset and deadline allocator
// ---------------------------------------------------------------------------

/**
 * Maps an ergonomic budget preset plus an optional end-to-end `deadlineMs`,
 * queue wait and `AbortSignal` into per-stage time budgets.
 *
 * The deadline is measured from enqueue: `deadlineAt = queuedAt + deadlineMs`,
 * so `queueWaitMs` consumes the end-to-end budget instead of silently extending
 * it. Every non-zero remaining budget always reserves a protected final slice
 * for evidence/sufficiency verification (`stages.verify.protected === true`),
 * and work stages may only run before `verifyStartAt`. The sum of all stage
 * budgets equals `remainingMs`, so work slices can never lend away the
 * verification slice.
 */
export function createRecallDeadlineContext(
  input: CreateRecallDeadlineContextInput = {},
): RecallDeadlineContext {
  const preset: RecallBudgetPreset = (RECALL_BUDGET_PRESETS as readonly string[]).includes(
    input.budget as string,
  )
    ? (input.budget as RecallBudgetPreset)
    : "mid";
  const caps: RecallBudgetCaps = { ...RECALL_BUDGET_CAPS[preset] };

  const clock: () => number = typeof input.now === "function" ? input.now : Date.now;
  const createdAt = safeReadClock(clock) ?? Date.now();

  const deadlineMs =
    finiteNumber(input.deadlineMs) && input.deadlineMs >= 0
      ? Math.min(MAX_RECALL_DEADLINE_MS, Math.floor(input.deadlineMs))
      : caps.defaultDeadlineMs;

  const explicitQueueWait =
    finiteNumber(input.queueWaitMs) && input.queueWaitMs >= 0
      ? Math.floor(input.queueWaitMs)
      : undefined;
  const rawQueuedAt =
    finiteNumber(input.queuedAt) && input.queuedAt <= createdAt
      ? Math.floor(input.queuedAt)
      : undefined;
  const queueWaitMs =
    explicitQueueWait !== undefined
      ? explicitQueueWait
      : rawQueuedAt !== undefined
        ? Math.max(0, createdAt - rawQueuedAt)
        : 0;
  const queuedAt =
    rawQueuedAt !== undefined && explicitQueueWait === undefined
      ? rawQueuedAt
      : createdAt - queueWaitMs;
  const deadlineAt = queuedAt + deadlineMs;
  const remainingMs = Math.max(0, deadlineAt - createdAt);

  const nominalVerifyReserveMs =
    deadlineMs <= 0
      ? 0
      : Math.min(
          deadlineMs,
          Math.max(MIN_VERIFY_RESERVE_MS, Math.round(deadlineMs * VERIFY_RESERVE_RATIO)),
        );
  // The protected slice is capped by what is actually left after queue wait,
  // so it is never an impossible promise; it only vanishes when nothing remains.
  const verifyReserveMs = Math.min(remainingMs, nominalVerifyReserveMs);
  const workMs = Math.max(0, remainingMs - verifyReserveMs);
  const candidateMs = Math.floor((workMs * CANDIDATE_WORK_PERCENT) / 100);
  const rerankMs = Math.min(workMs - candidateMs, Math.floor((workMs * RERANK_WORK_PERCENT) / 100));
  const graphMs = Math.max(0, workMs - candidateMs - rerankMs);

  let cursor = remainingMs > 0 ? createdAt : deadlineAt;
  const candidateDeadline = cursor + candidateMs;
  const candidate: RecallStageBudget = {
    stage: "candidate",
    budgetMs: candidateMs,
    deadlineAt: candidateDeadline,
    protected: false,
  };
  cursor = candidateDeadline;
  const rerankDeadline = cursor + rerankMs;
  const rerank: RecallStageBudget = {
    stage: "rerank",
    budgetMs: rerankMs,
    deadlineAt: rerankDeadline,
    protected: false,
  };
  cursor = rerankDeadline;
  const graphDeadline = cursor + graphMs;
  const graph: RecallStageBudget = {
    stage: "graph",
    budgetMs: graphMs,
    deadlineAt: graphDeadline,
    protected: false,
  };
  cursor = graphDeadline;
  const verify: RecallStageBudget = {
    stage: "verify",
    budgetMs: verifyReserveMs,
    deadlineAt: cursor + verifyReserveMs,
    protected: true,
  };

  return {
    budget: preset,
    caps,
    deadlineMs,
    queueWaitMs,
    queuedAt,
    createdAt,
    deadlineAt,
    remainingMs,
    verifyReserveMs,
    stages: { candidate, rerank, graph, verify },
    ...(input.signal !== undefined ? { signal: input.signal } : {}),
    now: clock,
  };
}

/** Absolute epoch-ms instant at which the protected verification slice starts. */
export function verifyStartAt(context: RecallDeadlineContext): number {
  return context.deadlineAt - context.verifyReserveMs;
}

/** End-to-end budget remaining at `nowMs` (defaults to the context clock). */
export function remainingRecallBudgetMs(
  context: RecallDeadlineContext,
  nowMs?: number,
): number {
  return Math.max(0, context.deadlineAt - resolveTime(context, nowMs));
}

/**
 * Remaining budget for one stage. Work stages are additionally capped at
 * `verifyStartAt`, so overrunning rerank/graph can never steal from the
 * protected verification slice.
 */
export function remainingStageBudgetMs(
  context: RecallDeadlineContext,
  stage: RecallStageName,
  nowMs?: number,
): number {
  const stageBudget = context.stages[stage];
  const current = resolveTime(context, nowMs);
  const limit = stageBudget.protected
    ? context.deadlineAt
    : Math.min(stageBudget.deadlineAt, verifyStartAt(context));
  return Math.max(0, limit - current);
}

export interface StageAllowance {
  allowed: boolean;
  remainingMs: number;
  protectedSliceMs: number;
  reason?: DegradationReason | "stage_budget_exhausted";
}

/** Whether a stage may start/continue now without touching the verify slice. */
export function checkStageAllowance(
  context: RecallDeadlineContext,
  stage: RecallStageName,
  nowMs?: number,
): StageAllowance {
  const current = resolveTime(context, nowMs);
  if (context.signal?.aborted === true) {
    return {
      allowed: false,
      remainingMs: 0,
      protectedSliceMs: context.verifyReserveMs,
      reason: "aborted",
    };
  }
  if (current >= context.deadlineAt) {
    return {
      allowed: false,
      remainingMs: 0,
      protectedSliceMs: context.verifyReserveMs,
      reason: "deadline_exceeded",
    };
  }
  const stageBudget = context.stages[stage];
  const limit = stageBudget.protected
    ? context.deadlineAt
    : Math.min(stageBudget.deadlineAt, verifyStartAt(context));
  const remainingMs = Math.max(0, limit - current);
  if (remainingMs <= 0) {
    return {
      allowed: false,
      remainingMs: 0,
      protectedSliceMs: context.verifyReserveMs,
      reason: "stage_budget_exhausted",
    };
  }
  return {
    allowed: true,
    remainingMs,
    protectedSliceMs: context.verifyReserveMs,
  };
}

// ---------------------------------------------------------------------------
// Honest degradation on timeout / abort
// ---------------------------------------------------------------------------

function buildDegradedOutcome(
  context: RecallDeadlineContext,
  incompleteReason: DegradationReason,
  completed: RecallStageName[],
  remainingMs: number,
): DegradedRecallOutcome {
  const nextStage = RECALL_STAGES.find((stage) => !completed.includes(stage));
  const outcome: DegradedRecallOutcome = {
    degraded: true,
    incompleteReason,
    queueWaitMs: context.queueWaitMs,
    stagesCompleted: completed,
    verifyReserveMs: context.verifyReserveMs,
    verifyProtected: true,
    servedStale: false,
    remainingMs,
  };
  if (nextStage !== undefined) outcome.stoppedAtStage = nextStage;
  return outcome;
}

/**
 * Checks the deadline and abort signal. An explicit abort wins over an expired
 * deadline so a cancelled request reports `"aborted"`. When degraded, the
 * protected verification slice is still reported (`verifyProtected: true`) and
 * no cached/stale value is implied (`servedStale: false`).
 */
export function checkRecallDeadline(
  context: RecallDeadlineContext,
  stagesCompleted: readonly RecallStageName[] = [],
  nowMs?: number,
): DeadlineCheck {
  const completed = normalizeStages(stagesCompleted);
  const current = resolveTime(context, nowMs);
  const remainingMs = Math.max(0, context.deadlineAt - current);
  if (context.signal?.aborted === true) {
    return buildDegradedOutcome(context, "aborted", completed, remainingMs);
  }
  if (current >= context.deadlineAt) {
    return buildDegradedOutcome(context, "deadline_exceeded", completed, remainingMs);
  }
  return {
    degraded: false,
    remainingMs,
    stagesCompleted: completed,
    verifyReserveMs: context.verifyReserveMs,
    verifyProtected: true,
  };
}

export interface CachedRecallDecision<T> {
  value: T;
  /** True only when keyed by current scope, visibility revision, model and options. */
  fresh: boolean;
  revision?: string;
  cachedAt?: number;
}

export interface SettleRecallOutcomeInput<T> {
  context: RecallDeadlineContext;
  stagesCompleted?: readonly RecallStageName[];
  freshDecision?: T;
  cachedDecision?: CachedRecallDecision<T>;
  /** Required cache revision when a cached decision may be served. */
  requiredRevision?: string;
  nowMs?: number;
}

export type SettledRecallOutcome<T> =
  | {
      degraded: false;
      stagesCompleted: RecallStageName[];
      remainingMs: number;
      verifyReserveMs: number;
      verifyProtected: true;
      decision: T | undefined;
      fromCache: boolean;
      staleCacheDropped: boolean;
      servedStale: false;
    }
  | (DegradedRecallOutcome & {
      decision: undefined;
      fromCache: false;
      staleCacheDropped: boolean;
    });

/**
 * Settles a recall outcome against the deadline/abort gate.
 *
 * On timeout/abort, the typed degraded result always wins: no fresh or cached
 * decision is returned (`decision: undefined`, `fromCache: false`,
 * `servedStale: false`) and the stale cache is explicitly flagged dropped. On a
 * live context, a fresh decision wins over cache; a cached entry is served only
 * when marked `fresh` and matching `requiredRevision`.
 */
export function settleRecallOutcome<T>(
  input: SettleRecallOutcomeInput<T>,
): SettledRecallOutcome<T> {
  const check = checkRecallDeadline(input.context, input.stagesCompleted ?? [], input.nowMs);
  const hasCached = input.cachedDecision !== undefined;
  if (check.degraded) {
    return {
      ...check,
      decision: undefined,
      fromCache: false,
      staleCacheDropped: hasCached,
    };
  }
  const cached = input.cachedDecision;
  const cacheFresh =
    cached !== undefined &&
    cached.fresh === true &&
    (input.requiredRevision === undefined || cached.revision === input.requiredRevision);

  if (input.freshDecision !== undefined) {
    return {
      degraded: false,
      stagesCompleted: check.stagesCompleted,
      remainingMs: check.remainingMs,
      verifyReserveMs: check.verifyReserveMs,
      verifyProtected: true,
      decision: input.freshDecision,
      fromCache: false,
      staleCacheDropped: hasCached && !cacheFresh,
      servedStale: false,
    };
  }
  if (cached !== undefined && cacheFresh) {
    return {
      degraded: false,
      stagesCompleted: check.stagesCompleted,
      remainingMs: check.remainingMs,
      verifyReserveMs: check.verifyReserveMs,
      verifyProtected: true,
      decision: cached.value,
      fromCache: true,
      staleCacheDropped: false,
      servedStale: false,
    };
  }
  return {
    degraded: false,
    stagesCompleted: check.stagesCompleted,
    remainingMs: check.remainingMs,
    verifyReserveMs: check.verifyReserveMs,
    verifyProtected: true,
    decision: undefined,
    fromCache: false,
    staleCacheDropped: hasCached,
    servedStale: false,
  };
}

// ---------------------------------------------------------------------------
// Adaptive escalation routing
// ---------------------------------------------------------------------------

export type AdaptiveEscalationReason =
  | "low_facet_coverage"
  | "unresolved_entity_bridge"
  | "ambiguous_top_scores";

export type EscalationSuppressionReason =
  | "insufficient_remaining_budget"
  | "hop_cap_exhausted"
  | "graph_unavailable";

export type EscalationTarget = "graph" | "multihop" | "decomposer";

export interface AdaptiveEscalationInput {
  context: RecallDeadlineContext;
  /** Optional zero-oracle router assessment from `assessConfidence()`. */
  assessment?: ConfidenceAssessment;
  /** Optional precomputed routing decision from `routeQuery()`. */
  routing?: RoutingDecision;
  /** Optional query text for zero-LLM structural bridge detection. */
  query?: string;
  /** Optional decomposition; derived from `query` when absent. */
  decomposition?: QueryDecomposition;
  /** Explicit facet coverage in `[0, 1]`; overrides assessment/facet counts. */
  facetCoverage?: number;
  facetCount?: number;
  coveredFacetCount?: number;
  /** Calibrated top scores of the fast-pass window for entropy ambiguity. */
  topScores?: readonly number[];
  /** Explicit unresolved bridge signal. */
  unresolvedBridge?: boolean;
  /** True when a structural bridge the query names was already resolved. */
  bridgeResolved?: boolean;
  /** Set false to disable escalation entirely (e.g. graph-off ablation). */
  graphAvailable?: boolean;
  /** Minimum non-verification work budget (ms) required to escalate. */
  minEscalationBudgetMs?: number;
  stagesCompleted?: readonly RecallStageName[];
  nowMs?: number;
}

export interface AdaptiveEscalationCommon {
  verifyReserveMs: number;
  remainingMs: number;
  queueWaitMs: number;
  stagesCompleted: RecallStageName[];
  caps: RecallBudgetCaps;
  servedStale: false;
}

export type AdaptiveEscalationDecision =
  | ({
      degraded: false;
      route: "fast_path" | "escalated";
      escalate: boolean;
      reasons: AdaptiveEscalationReason[];
      suppressedReasons: EscalationSuppressionReason[];
      target?: EscalationTarget;
      requiredHops: number;
    } & AdaptiveEscalationCommon)
  | (DegradedRecallOutcome & {
      route: "degraded";
      escalate: false;
      reasons: [];
      suppressedReasons: [];
      caps: RecallBudgetCaps;
    });

function sanitizeTopScores(scores: readonly number[] | undefined): number[] {
  if (!Array.isArray(scores)) return [];
  const out: number[] = [];
  for (const score of scores) {
    if (!finiteNumber(score)) continue;
    const clamped = clamp01(score);
    if (clamped > 0) out.push(clamped);
  }
  return out;
}

/** Normalised Shannon entropy of the top-score distribution (`0..1`). */
function normalizedScoreEntropy(scores: readonly number[]): number {
  if (scores.length < 2) return 0;
  let total = 0;
  for (const score of scores) total += score;
  if (total <= 0) return 0;
  let entropy = 0;
  for (const score of scores) {
    const p = score / total;
    if (p > 0) entropy -= p * Math.log(p);
  }
  return clamp01(entropy / Math.log(scores.length));
}

function resolveFacetCoverage(
  input: AdaptiveEscalationInput,
  components: ConfidenceComponents | undefined,
): number | undefined {
  if (finiteNumber(input.facetCoverage)) return clamp01(input.facetCoverage);
  if (finiteNumber(input.facetCount) && input.facetCount > 0) {
    const covered =
      finiteNumber(input.coveredFacetCount) && input.coveredFacetCount > 0
        ? input.coveredFacetCount
        : 0;
    return clamp01(covered / input.facetCount);
  }
  if (components !== undefined && finiteNumber(components.facetCoverage)) {
    return clamp01(components.facetCoverage);
  }
  return undefined;
}

function assessmentAmbiguous(components: ConfidenceComponents | undefined): boolean {
  if (components === undefined) return false;
  return components.marginTop1Top5 < 0.05 && components.calTop1 < 0.6;
}

/**
 * Decides whether the fast pass should escalate to deeper graph / multi-hop /
 * decomposer work.
 *
 * Escalation is triggered only by genuine incompleteness:
 *   - `low_facet_coverage`: facet coverage below
 *     {@link MIN_FACET_COVERAGE_FOR_FAST_PATH};
 *   - `unresolved_entity_bridge`: explicit signal or a structural relative /
 *     possessive / nested multi-hop bridge that `bridgeResolved !== true`;
 *   - `ambiguous_top_scores`: high normalised entropy with a flat top gap (or a
 *     flat low-top1 assessment when no score list is supplied).
 *
 * When triggered, escalation must also fit the preset hop cap, `graphAvailable`,
 * and the remaining deadline budget after excluding the protected verification
 * slice (`remainingMs - verifyReserveMs >= minEscalationBudgetMs`). If any
 * blocker applies, the decision stays `fast_path` with `escalate: false`,
 * preserves `reasons` for diagnostics and lists the blockers in
 * `suppressedReasons`. An expired deadline or aborted signal returns the typed
 * degraded outcome immediately.
 */
export function decideAdaptiveGraphEscalation(
  input: AdaptiveEscalationInput,
): AdaptiveEscalationDecision {
  const context = input.context;
  const completed = normalizeStages(input.stagesCompleted ?? []);
  const current = resolveTime(context, input.nowMs);
  const remainingMs = Math.max(0, context.deadlineAt - current);

  if (context.signal?.aborted === true) {
    return {
      ...buildDegradedOutcome(context, "aborted", completed, remainingMs),
      route: "degraded",
      escalate: false,
      reasons: [],
      suppressedReasons: [],
      caps: { ...context.caps },
    };
  }
  if (current >= context.deadlineAt) {
    return {
      ...buildDegradedOutcome(context, "deadline_exceeded", completed, remainingMs),
      route: "degraded",
      escalate: false,
      reasons: [],
      suppressedReasons: [],
      caps: { ...context.caps },
    };
  }

  const components = input.assessment?.components ?? input.routing?.components;
  const reasons: AdaptiveEscalationReason[] = [];

  const facetCoverage = resolveFacetCoverage(input, components);
  if (facetCoverage !== undefined && facetCoverage < MIN_FACET_COVERAGE_FOR_FAST_PATH) {
    reasons.push("low_facet_coverage");
  }

  const decomposition =
    input.decomposition ??
    (typeof input.query === "string" && input.query.trim().length > 0
      ? decomposeQuery(input.query)
      : undefined);
  const structuralBridge =
    decomposition?.kind === "nested_multihop" ||
    (typeof input.query === "string" &&
      input.query.trim().length > 0 &&
      (hasRelativeBridgeClause(input.query) || hasPossessiveOrChainedBridge(input.query)));
  if (input.unresolvedBridge === true || (structuralBridge && input.bridgeResolved !== true)) {
    reasons.push("unresolved_entity_bridge");
  }

  const topScores = sanitizeTopScores(input.topScores);
  let ambiguousTopScores = false;
  if (topScores.length >= 2) {
    const sorted = [...topScores].sort((a, b) => b - a);
    const topGap = (sorted[0] ?? 0) - (sorted[1] ?? 0);
    const entropy = normalizedScoreEntropy(topScores);
    ambiguousTopScores =
      entropy >= HIGH_SCORE_ENTROPY_THRESHOLD && topGap <= MAX_AMBIGUOUS_TOP_GAP;
  } else if (topScores.length === 0) {
    ambiguousTopScores = assessmentAmbiguous(components);
  }
  if (ambiguousTopScores) reasons.push("ambiguous_top_scores");

  const base = {
    degraded: false as const,
    verifyReserveMs: context.verifyReserveMs,
    remainingMs,
    queueWaitMs: context.queueWaitMs,
    stagesCompleted: completed,
    caps: { ...context.caps },
    servedStale: false as const,
  };

  if (reasons.length === 0) {
    return {
      ...base,
      route: "fast_path",
      escalate: false,
      reasons: [],
      suppressedReasons: [],
      requiredHops: 1,
    };
  }

  let target: EscalationTarget;
  let requiredHops: number;
  if (reasons.includes("unresolved_entity_bridge")) {
    const subQueries = decomposition?.subQueries.length ?? 0;
    const isMultiHopShape =
      decomposition?.kind === "nested_multihop" ||
      decomposition?.kind === "comparison" ||
      subQueries >= 2;
    target = isMultiHopShape ? "multihop" : "graph";
    requiredHops = Math.min(MAX_POLICY_DEPTH, Math.max(2, isMultiHopShape ? subQueries : 2));
  } else if (reasons.includes("low_facet_coverage")) {
    target = "decomposer";
    requiredHops = 1;
  } else {
    target = "graph";
    requiredHops = 2;
  }

  const suppressedReasons: EscalationSuppressionReason[] = [];
  const minWorkMs =
    finiteNumber(input.minEscalationBudgetMs) && input.minEscalationBudgetMs >= 0
      ? Math.floor(input.minEscalationBudgetMs)
      : MIN_ESCALATION_WORK_MS;
  const workRemainingMs = Math.max(0, remainingMs - context.verifyReserveMs);
  if (input.graphAvailable === false) suppressedReasons.push("graph_unavailable");
  if (requiredHops > context.caps.maxHops) suppressedReasons.push("hop_cap_exhausted");
  if (workRemainingMs < minWorkMs) suppressedReasons.push("insufficient_remaining_budget");

  if (suppressedReasons.length > 0) {
    return {
      ...base,
      route: "fast_path",
      escalate: false,
      reasons,
      suppressedReasons,
      target,
      requiredHops,
    };
  }

  return {
    ...base,
    route: "escalated",
    escalate: true,
    reasons,
    suppressedReasons: [],
    target,
    requiredHops,
  };
}
