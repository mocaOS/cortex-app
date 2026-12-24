/**
 * Wave 52 (W52 §4.2) — global scoped excerpt packing and final quote coverage.
 *
 * Pairs with `p52-candidates.ts`: candidates already admitted by scoped
 * identity are packed under one caller budget, then the **returned excerpts**
 * are checked with `p52-spans.ts` so missing required support demotes the
 * result.
 *
 *  - Deduplication is by scoped identity `(scopeId, evidenceId)`; a duplicated
 *    evidence id in another scope stays a distinct candidate.
 *  - The combined pool is capped at 40 unique candidates before `k` and
 *    `maxTokens` clipping. By default candidates are ranked globally by score
 *    then input order; disabling `globalPacking` uses a fixed per-scope
 *    round-robin allocation as the ablation control.
 *  - Packing uses `packRecallItems` with required quotes anchored by scoped
 *    identity, measures actual reader tokens through the pure seam, returns
 *    both the packer estimate and measured total, and drops trailing items if
 *    either exceeds `maxTokens` (demoting when a required quote is lost).
 *  - Basis and alternative quotes are checked together against the returned
 *    excerpts; repeated references to one returned span consume budget once.
 *
 * Pure: no I/O, clock, database, model or randomness unless the caller supplies
 * a pure `now` on the cancellation signal.
 */

import { estimateTokensCount, packRecallItems } from "./excerpt.ts";
import { scopedIdentityKey } from "./p52-refs.ts";
import {
  checkExcerptCoverage,
  type ExcerptCoverageReason,
  type ExcerptCoverageResult,
  type RequiredQuote,
} from "./p52-spans.ts";
import type { ResolutionFetchAblation, ResolutionStopSignal } from "./p52-candidates.ts";
import type { SourceRef } from "./types.ts";

export const MAX_EXCERPT_POOL = 40;

/** Structural candidate accepted by the global packer (`ScopedCandidate` fits). */
export interface PackableScopedCandidate {
  projectId?: string;
  scopeId: string;
  evidenceId: string;
  content: string;
  contentHash?: string;
  beliefId?: string;
  stage?: string;
  score?: number;
  tokens?: number;
}

export interface PackScopedExcerptsInput {
  candidates: readonly PackableScopedCandidate[];
  query: string;
  /** Caller k; output never exceeds it. */
  k: number;
  /** Caller maxTokens; both estimate and measured reader tokens stay within it. */
  maxTokens: number;
  /** Decisive basis quotes that must survive into the returned excerpts. */
  requiredQuotes?: readonly RequiredQuote[];
  /** Conflicting-support alternative quotes, budgeted with basis quotes. */
  alternativeQuotes?: readonly RequiredQuote[];
  /** Pure seam for actual reader token counts; defaults to packer estimate. */
  measureReaderTokens?: (
    content: string,
    candidate: PackableScopedCandidate,
  ) => number;
  signal?: ResolutionStopSignal;
  ablation?: ResolutionFetchAblation;
}

export interface PackedScopedExcerpt {
  /** Scoped identity used as the stable packer id. */
  id: string;
  projectId?: string;
  scopeId: string;
  evidenceId: string;
  content: string;
  contentHash?: string;
  beliefId?: string;
  stage?: string;
  estimatedTokens: number;
  measuredTokens: number;
}

export interface ScopedExcerptPack {
  validRequest: boolean;
  items: PackedScopedExcerpt[];
  /** True when unique admitted candidates exceeded the pool cap of 40. */
  poolOverflow: boolean;
  /** Packer estimate summed over the final returned items. */
  estimatedTokens: number;
  /** Actual reader tokens summed over the final returned items. */
  measuredTokens: number;
  coverage: ExcerptCoverageResult | null;
  ok: boolean;
  demote: boolean;
  missing: string[];
  reason?: ExcerptCoverageReason;
  budgetTrimmed: boolean;
  stopped: boolean;
  cancelled: boolean;
  deadlineExceeded: boolean;
}

interface ExcerptStopCheck {
  stopped: boolean;
  cancelled: boolean;
  deadlineExceeded: boolean;
}

function excerptStopCheck(
  signal: ResolutionStopSignal | undefined,
  ablation: ResolutionFetchAblation | undefined,
): ExcerptStopCheck {
  const enabled = ablation?.cancellation !== false;
  const rawNow = signal?.now === undefined ? 0 : signal.now();
  const nowMs =
    typeof rawNow === "number" && Number.isFinite(rawNow) ? rawNow : 0;
  const cancelled = enabled && signal?.cancelled === true;
  const deadlineExceeded =
    enabled &&
    typeof signal?.deadlineAt === "number" &&
    Number.isFinite(signal.deadlineAt) &&
    nowMs >= signal.deadlineAt;
  return { stopped: cancelled || deadlineExceeded, cancelled, deadlineExceeded };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNonEmptyText(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function candidateValid(raw: unknown): raw is PackableScopedCandidate {
  if (!isRecord(raw)) return false;
  if (!isNonEmptyText(raw.scopeId)) return false;
  if (!isNonEmptyText(raw.evidenceId)) return false;
  if (typeof raw.content !== "string") return false;
  if (raw.projectId !== undefined && typeof raw.projectId !== "string") return false;
  if (raw.contentHash !== undefined && typeof raw.contentHash !== "string") return false;
  if (raw.beliefId !== undefined && typeof raw.beliefId !== "string") return false;
  if (raw.stage !== undefined && typeof raw.stage !== "string") return false;
  if (raw.score !== undefined && !isFiniteNumber(raw.score)) return false;
  if (
    raw.tokens !== undefined &&
    (!isFiniteNumber(raw.tokens) || raw.tokens < 0)
  ) {
    return false;
  }
  return true;
}

function globalScoreOrder(
  candidates: readonly PackableScopedCandidate[],
): PackableScopedCandidate[] {
  return candidates
    .map((candidate, index) => ({ candidate, index }))
    .sort((left, right) => {
      const leftScore = left.candidate.score ?? Number.NEGATIVE_INFINITY;
      const rightScore = right.candidate.score ?? Number.NEGATIVE_INFINITY;
      if (leftScore !== rightScore) return rightScore - leftScore;
      return left.index - right.index;
    })
    .map((entry) => entry.candidate);
}

/**
 * Ablation control: fixed allocation across scopes (round-robin in first-seen
 * scope order, input order within a scope) instead of one global score rank.
 */
function fixedScopeAllocationOrder(
  candidates: readonly PackableScopedCandidate[],
): PackableScopedCandidate[] {
  const byScope = new Map<string, PackableScopedCandidate[]>();
  const scopeOrder: string[] = [];
  for (const candidate of candidates) {
    const scopeId = candidate.scopeId.trim();
    let list = byScope.get(scopeId);
    if (list === undefined) {
      list = [];
      byScope.set(scopeId, list);
      scopeOrder.push(scopeId);
    }
    list.push(candidate);
  }
  const out: PackableScopedCandidate[] = [];
  let round = 0;
  let added = true;
  while (added) {
    added = false;
    for (const scopeId of scopeOrder) {
      const list = byScope.get(scopeId) ?? [];
      const next = list[round];
      if (next !== undefined) {
        out.push(next);
        added = true;
      }
    }
    round += 1;
  }
  return out;
}

/**
 * Builds `RequiredQuote` requirements from contract `SourceRef`s. The quote is
 * bound to its scope, evidence, content hash and optional belief; callers pass
 * basis refs as `requiredQuotes` and alternatives as `alternativeQuotes`.
 */
export function requiredQuotesFromSourceRefs(
  refs: readonly SourceRef[],
  options: { idPrefix?: string } = {},
): RequiredQuote[] {
  const prefix = options.idPrefix ?? "quote";
  const list = Array.isArray(refs) ? refs : [];
  return list.map((ref, index) => ({
    id: `${prefix}-${index + 1}`,
    quote: ref.quote,
    scopeId: ref.scopeId,
    evidenceId: ref.evidenceId,
    contentHash: ref.contentHash,
    ...(ref.beliefId !== undefined ? { beliefId: ref.beliefId } : {}),
  }));
}

function buildQuotesById(
  pool: readonly PackableScopedCandidate[],
  requirements: readonly RequiredQuote[],
): Map<string, string[]> {
  const map = new Map<string, Set<string>>();
  const add = (id: string, quote: string): void => {
    if (quote.trim().length === 0) return;
    let set = map.get(id);
    if (set === undefined) {
      set = new Set<string>();
      map.set(id, set);
    }
    set.add(quote);
  };
  for (const requirement of requirements) {
    if (!isRecord(requirement)) continue;
    if (typeof requirement.quote !== "string") continue;
    const scopeId =
      typeof requirement.scopeId === "string" ? requirement.scopeId.trim() : undefined;
    const evidenceId =
      typeof requirement.evidenceId === "string"
        ? requirement.evidenceId.trim()
        : undefined;
    for (const candidate of pool) {
      if (evidenceId !== undefined && candidate.evidenceId.trim() !== evidenceId) {
        continue;
      }
      if (scopeId !== undefined && candidate.scopeId.trim() !== scopeId) continue;
      if (scopeId === undefined && evidenceId === undefined) continue;
      const id = scopedIdentityKey({
        scopeId: candidate.scopeId.trim(),
        evidenceId: candidate.evidenceId.trim(),
      });
      add(id, requirement.quote);
    }
  }
  return new Map(
    [...map.entries()].map(([id, quotes]) => [id, [...quotes]]),
  );
}

function emptyPack(
  validRequest: boolean,
  stoppedCheck: ExcerptStopCheck,
  overrides: Partial<ScopedExcerptPack> = {},
): ScopedExcerptPack {
  return {
    validRequest,
    items: [],
    poolOverflow: false,
    estimatedTokens: 0,
    measuredTokens: 0,
    coverage: null,
    ok: false,
    demote: true,
    missing: [],
    budgetTrimmed: false,
    stopped: stoppedCheck.stopped,
    cancelled: stoppedCheck.cancelled,
    deadlineExceeded: stoppedCheck.deadlineExceeded,
    ...overrides,
  };
}

/**
 * Packs scoped candidates globally under one `k` and `maxTokens` budget, then
 * verifies every basis/alternative quote survives in the returned excerpts.
 * Missing required support or a measured-budget clip demotes the result.
 */
export function packScopedExcerpts(
  input: PackScopedExcerptsInput,
): ScopedExcerptPack {
  const stopBefore = excerptStopCheck(input?.signal, input?.ablation);
  if (
    !isRecord(input) ||
    !Array.isArray(input.candidates) ||
    typeof input.query !== "string" ||
    !isFiniteNumber(input.k) ||
    !isFiniteNumber(input.maxTokens) ||
    input.maxTokens < 0
  ) {
    return emptyPack(false, stopBefore);
  }
  if (stopBefore.stopped) return emptyPack(true, stopBefore);

  const rawCandidates: PackableScopedCandidate[] = [];
  for (const raw of input.candidates) {
    if (candidateValid(raw)) rawCandidates.push(raw);
  }
  const useGlobalPacking = input.ablation?.globalPacking !== false;
  const ordered = useGlobalPacking
    ? globalScoreOrder(rawCandidates)
    : fixedScopeAllocationOrder(rawCandidates);

  const seen = new Set<string>();
  const unique: PackableScopedCandidate[] = [];
  for (const candidate of ordered) {
    const identity = scopedIdentityKey({
      scopeId: candidate.scopeId.trim(),
      evidenceId: candidate.evidenceId.trim(),
    });
    if (seen.has(identity)) continue;
    seen.add(identity);
    unique.push(candidate);
  }
  const poolOverflow = unique.length > MAX_EXCERPT_POOL;
  const pool = unique.slice(0, MAX_EXCERPT_POOL);

  const basisRequirements = Array.isArray(input.requiredQuotes)
    ? (input.requiredQuotes.filter(isRecord) as unknown as RequiredQuote[])
    : [];
  const alternativeRequirements = Array.isArray(input.alternativeQuotes)
    ? (input.alternativeQuotes.filter(isRecord) as unknown as RequiredQuote[])
    : [];
  const requirements = [...basisRequirements, ...alternativeRequirements];

  const effectiveK = Math.max(0, Math.trunc(input.k));
  if (pool.length === 0 || effectiveK === 0) {
    const coverage = checkExcerptCoverage({
      requiredQuotes: requirements,
      excerpts: [],
      maxTokens: input.maxTokens,
    });
    const stopAfter = excerptStopCheck(input.signal, input.ablation);
    if (stopAfter.stopped) return emptyPack(true, stopAfter);
    const emptyResult: ScopedExcerptPack = {
      validRequest: true,
      items: [],
      poolOverflow,
      estimatedTokens: 0,
      measuredTokens: 0,
      coverage,
      ok: coverage.ok,
      demote: coverage.demote,
      missing: [...coverage.missing],
      budgetTrimmed: false,
      stopped: false,
      cancelled: false,
      deadlineExceeded: false,
    };
    if (coverage.reason !== undefined) emptyResult.reason = coverage.reason;
    return emptyResult;
  }

  const packerCandidates = pool.map((candidate) => ({
    ...candidate,
    id: scopedIdentityKey({
      scopeId: candidate.scopeId.trim(),
      evidenceId: candidate.evidenceId.trim(),
    }),
  }));
  const packerById = new Map(packerCandidates.map((item) => [item.id, item]));
  const quotesById = buildQuotesById(pool, requirements);
  const packed = packRecallItems(packerCandidates, {
    query: input.query,
    k: effectiveK,
    maxTokens: input.maxTokens,
    quotesById,
  });

  const measure =
    typeof input.measureReaderTokens === "function"
      ? input.measureReaderTokens
      : (content: string): number => estimateTokensCount(content);

  const built: PackedScopedExcerpt[] = [];
  for (const item of packed.items.slice(0, effectiveK)) {
    const source = packerById.get(item.id) ?? item;
    const measuredRaw = measure(item.content, source);
    const measured =
      isFiniteNumber(measuredRaw) && measuredRaw >= 0
        ? measuredRaw
        : estimateTokensCount(item.content);
    const estimated = estimateTokensCount(item.content);
    const excerpt: PackedScopedExcerpt = {
      id: item.id,
      scopeId: item.scopeId.trim(),
      evidenceId: item.evidenceId.trim(),
      content: item.content,
      estimatedTokens: estimated,
      measuredTokens: measured,
    };
    if (item.projectId !== undefined) excerpt.projectId = item.projectId;
    if (item.contentHash !== undefined) excerpt.contentHash = item.contentHash;
    if (item.beliefId !== undefined) excerpt.beliefId = item.beliefId;
    if (item.stage !== undefined) excerpt.stage = item.stage;
    built.push(excerpt);
  }

  // Cap output by both packer estimate and measured reader tokens. Dropping a
  // trailing excerpt may remove decisive support; coverage below demotes it.
  let finalItems = built;
  let budgetTrimmed = false;
  const sumEstimated = (items: readonly PackedScopedExcerpt[]): number =>
    items.reduce((sum, item) => sum + item.estimatedTokens, 0);
  const sumMeasured = (items: readonly PackedScopedExcerpt[]): number =>
    items.reduce((sum, item) => sum + item.measuredTokens, 0);
  while (
    finalItems.length > 0 &&
    (sumEstimated(finalItems) > input.maxTokens ||
      sumMeasured(finalItems) > input.maxTokens)
  ) {
    finalItems = finalItems.slice(0, -1);
    budgetTrimmed = true;
  }

  const stopAfter = excerptStopCheck(input.signal, input.ablation);
  if (stopAfter.stopped) return emptyPack(true, stopAfter);

  const returnedExcerpts = finalItems.map((item) => ({
    id: item.evidenceId,
    excerptId: item.id,
    scopeId: item.scopeId,
    evidenceId: item.evidenceId,
    ...(item.contentHash !== undefined ? { contentHash: item.contentHash } : {}),
    ...(item.beliefId !== undefined ? { beliefId: item.beliefId } : {}),
    content: item.content,
    tokens: item.measuredTokens,
  }));
  // Packer estimates are needed separately from measured reader tokens for
  // budget telemetry; checkExcerptCoverage here uses measured tokens.
  const coverage = checkExcerptCoverage({
    requiredQuotes: requirements,
    excerpts: returnedExcerpts,
    maxTokens: input.maxTokens,
  });
  const estimatedTokens = sumEstimated(finalItems);
  const measuredTokens = sumMeasured(finalItems);
  const result: ScopedExcerptPack = {
    validRequest: true,
    items: finalItems,
    poolOverflow,
    estimatedTokens,
    measuredTokens,
    coverage,
    ok: coverage.ok,
    demote: coverage.demote,
    missing: [...coverage.missing],
    budgetTrimmed,
    stopped: false,
    cancelled: false,
    deadlineExceeded: false,
  };
  if (coverage.reason !== undefined) result.reason = coverage.reason;
  return result;
}
