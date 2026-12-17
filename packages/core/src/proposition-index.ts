/**
 * LongMemEval `K = V + fact` / Dense X / PropRAG proposition-to-evidence lift.
 *
 * Retrieval produces belief-level proposition hits from several legs (dense
 * vectors, lexical FTS, PPR). Those hits are not themselves answers: the
 * evidence a user asked about sits one hop below them in the `derivations`
 * graph (`child_id = belief`, `parent_type = 'evidence'`, `parent_id =
 * evidence`). This module propagates a belief hit set down to its parent
 * evidence, using a damped max-plus aggregation so a second corroborating
 * proposition raises an evidence item's score without letting a crowd of weak
 * hits hijack the ranking.
 *
 * The lift is deliberately conservative:
 *  - only beliefs in `visibleBeliefIds` and evidence in `visibleEvidenceIds`
 *    are ever lifted (retracted / cross-scope / invisible ids never leak),
 *  - `derivations` and `beliefs` are both read with an explicit `scope_id`,
 *  - `community` summary beliefs are excluded by default because community
 *    summaries have their own dual-level index and would double-count,
 *  - every returned number is finite.
 *
 * Quoted spans (`metadata_json.quotes`) travel with each evidence lift so the
 * answer layer can highlight verbatim source text instead of paraphrasing it.
 */

import type { DatabaseHandle } from "./sqlite.ts";

export type PropositionLeg = "dense" | "fts" | "ppr";

export interface PropositionHit {
  beliefId: string;
  score: number;
  leg: PropositionLeg;
}

export interface EvidencePropositionLift {
  evidenceId: string;
  score: number;
  topBeliefScore: number;
  /** Best dense-leg score for this evidence, clamped to `[0, 1]` (0 when no dense hit matched). */
  topDenseBeliefScore: number;
  /** Best raw FTS-leg score for this evidence (0 when no FTS hit matched). */
  topFtsBeliefScore: number;
  /** Best PPR-leg score for this evidence (0 when no PPR hit matched). */
  topPprBeliefScore: number;
  /** Sorted deduplicated legs that matched this evidence (`dense`, `fts`, `ppr`). */
  matchedLegs: PropositionLeg[];
  matchedBeliefCount: number;
  matchedBeliefIds: string[];
  matchedQuotes: string[];
}

/**
 * Minimal read-only membership interface for an id set.
 *
 * Deliberately structural: a `ReadonlySet<string>` and a `ReadonlyMap<string,
 * unknown>` both satisfy it (`size` + `has`), so the recall pipeline can pass
 * its materialized `id -> row` visibility maps straight in with **zero** copy —
 * no `new Set(map.keys())` full-scope Set allocations per recall.
 */
export interface IdVisibilitySet {
  readonly size: number;
  has(id: string): boolean;
}

export interface PropagatePropositionsOptions {
  scopeId: string;
  beliefHits: readonly PropositionHit[];
  visibleEvidenceIds: IdVisibilitySet;
  visibleBeliefIds: IdVisibilitySet;
  /** Damping factor for secondary matched beliefs on the same evidence (default 0.25). */
  damping?: number;
  /** Cap secondary belief contributions per evidence item (default 2). */
  maxSecondaryContributions?: number;
  /** Max top beliefs to inspect (default 64). */
  topBeliefsLimit?: number;
  /** Exclude community/summary beliefs if desired; default excludes kind === "community" from quote lift unless enabled. */
  includeCommunityBeliefs?: boolean;
}

export interface QuoteSpan {
  start: number;
  end: number;
  quote: string;
}

const DEFAULT_DAMPING = 0.25;
const DEFAULT_MAX_SECONDARY = 2;
const DEFAULT_TOP_BELIEFS = 64;
const MAX_QUOTES_PER_EVIDENCE = 6;
const IN_CHUNK_SIZE = 200;
const OTHER_LEG_BONUS = 0.15;
const LEG_ORDER: readonly PropositionLeg[] = ["dense", "fts", "ppr"];

interface ScoredBelief {
  beliefId: string;
  score: number;
}

interface BeliefHitSummary {
  /** Combined multi-leg score (best leg + bonus for other legs). */
  score: number;
  /** Best finite positive raw score per leg, used for per-leg reporting and selection. */
  legs: Map<PropositionLeg, number>;
}

interface DerivationRow {
  child_id: string;
  parent_id: string;
  scope_id: string;
  parent_type: string;
}

interface BeliefRow {
  id: string;
  scope_id: string;
  kind: string;
  content: string | null;
  metadata_json: string | null;
}

interface Contribution {
  beliefId: string;
  score: number;
  legs: Map<PropositionLeg, number>;
  quotes: readonly string[];
}

function clampDenseScore(value: number): number {
  if (!Number.isFinite(value) || value <= 0) return 0;
  if (value >= 1) return 1;
  return value;
}

function chunk<T>(items: readonly T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

function placeholders(count: number): string {
  return Array.from({ length: count }, () => "?").join(", ");
}

/**
 * Collapse a multi-leg hit set into one strictly-positive score per belief.
 *
 * Per leg only the best finite positive score counts (duplicate hits from the
 * same leg must not inflate). The overall score is the best leg plus a small
 * bonus for every *other* leg, `maxScore + 0.15 * sumOtherLegScores`, so the
 * result is strictly monotonic in each leg score and never non-finite.
 */
function dedupeBeliefHits(
  hits: readonly PropositionHit[],
  visibleBeliefIds: IdVisibilitySet,
): Map<string, BeliefHitSummary> {
  const legsByBelief = new Map<string, Map<PropositionLeg, number>>();
  for (const hit of hits) {
    if (!hit) continue;
    if (typeof hit.beliefId !== "string" || hit.beliefId.length === 0) continue;
    if (hit.leg !== "dense" && hit.leg !== "fts" && hit.leg !== "ppr") continue;
    if (!Number.isFinite(hit.score) || hit.score <= 0) continue;
    if (!visibleBeliefIds.has(hit.beliefId)) continue;
    let legs = legsByBelief.get(hit.beliefId);
    if (!legs) {
      legs = new Map();
      legsByBelief.set(hit.beliefId, legs);
    }
    const previous = legs.get(hit.leg);
    if (previous === undefined || hit.score > previous) legs.set(hit.leg, hit.score);
  }

  const combined = new Map<string, BeliefHitSummary>();
  for (const [beliefId, legs] of legsByBelief) {
    const values = [...legs.values()].sort((a, b) => b - a);
    const best = values[0];
    if (best === undefined) continue;
    let others = 0;
    for (let i = 1; i < values.length; i += 1) others += values[i] as number;
    let score = best + OTHER_LEG_BONUS * others;
    if (!Number.isFinite(score)) score = best;
    combined.set(beliefId, { score, legs });
  }
  return combined;
}

function compareIds(a: string, b: string): number {
  if (a === b) return 0;
  return a < b ? -1 : 1;
}

/**
 * Rank belief hits per leg so an unbounded raw scale (e.g. BM25 FTS scores in
 * the `4.5–12` range) can never crowd calibrated `[0, 1]` dense scores out of
 * the inspection window. Each leg offers up to `limit` of its own top hits;
 * the union is then ordered by the combined multi-leg score for determinism.
 */
function orderTopBeliefs(combined: Map<string, BeliefHitSummary>, limit: number): ScoredBelief[] {
  const selected = new Map<string, number>();
  for (const leg of LEG_ORDER) {
    const legRanked: Array<{ beliefId: string; legScore: number; score: number }> = [];
    for (const [beliefId, summary] of combined) {
      const legScore = summary.legs.get(leg);
      if (legScore === undefined) continue;
      legRanked.push({ beliefId, legScore, score: summary.score });
    }
    legRanked.sort((a, b) =>
      b.legScore === a.legScore ? compareIds(a.beliefId, b.beliefId) : b.legScore - a.legScore,
    );
    for (const item of legRanked.slice(0, limit)) {
      if (!selected.has(item.beliefId)) selected.set(item.beliefId, item.score);
    }
  }
  return [...selected.entries()]
    .map(([beliefId, score]) => ({ beliefId, score }))
    .sort((a, b) => (b.score === a.score ? compareIds(a.beliefId, b.beliefId) : b.score - a.score));
}

/** Reads `quotes` from metadata JSON, tolerating missing / malformed data. */
function parseQuotes(metadataJson: string | null): string[] {
  if (metadataJson === null || metadataJson.length === 0) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(metadataJson);
  } catch {
    return [];
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return [];
  const raw = (parsed as { quotes?: unknown }).quotes;
  if (!Array.isArray(raw)) return [];
  const quotes: string[] = [];
  for (const value of raw) {
    if (typeof value !== "string") continue;
    if (value.trim().length === 0) continue;
    quotes.push(value);
  }
  return quotes;
}

function normalizeDamping(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value) || value < 0) return DEFAULT_DAMPING;
  return value;
}

function normalizeMaxSecondary(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value) || value < 0) return DEFAULT_MAX_SECONDARY;
  return Math.floor(value);
}

function normalizeTopBeliefsLimit(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value)) return DEFAULT_TOP_BELIEFS;
  return Math.max(0, Math.floor(value));
}

/**
 * Propagate belief-level proposition hits onto their parent evidence.
 *
 * Returns one row per lifted evidence item, sorted by `score DESC,
 * evidenceId ASC`. Evidence with no visible, in-scope, non-community belief
 * parent is omitted entirely.
 */
export function propagatePropositionsToEvidence(
  db: DatabaseHandle,
  options: PropagatePropositionsOptions,
): EvidencePropositionLift[] {
  const { scopeId, beliefHits, visibleEvidenceIds, visibleBeliefIds } = options;
  if (typeof scopeId !== "string" || scopeId.length === 0) return [];
  if (visibleEvidenceIds.size === 0 || visibleBeliefIds.size === 0) return [];

  const damping = normalizeDamping(options.damping);
  const maxSecondary = normalizeMaxSecondary(options.maxSecondaryContributions);
  const topLimit = normalizeTopBeliefsLimit(options.topBeliefsLimit);
  if (topLimit === 0) return [];

  const combined = dedupeBeliefHits(beliefHits, visibleBeliefIds);
  if (combined.size === 0) return [];
  const topBeliefs = orderTopBeliefs(combined, topLimit);
  if (topBeliefs.length === 0) return [];

  // ---- derivations: belief child -> evidence parent, same scope only ----
  //
  // Wave 6 perf: `WHERE scope_id = ? AND … child_id IN (…)` made the planner
  // drive the `(scope_id, …)` index and scan every derivation in the scope
  // (tens or hundreds of thousands of rows on large scopes) because a composite
  // index cannot serve an `IN` on its *third* column efficiently. `child_id` leads
  // `idx_derivations_child`, so the PK-style `child_id IN (…)` seek reads only
  // the handful of rows the chunk names; `scope_id` / `parent_type` are checked
  // in JS instead. Same result set, a fraction of the I/O.
  const edges: DerivationRow[] = [];
  for (const batch of chunk(topBeliefs.map((belief) => belief.beliefId), IN_CHUNK_SIZE)) {
    if (batch.length === 0) continue;
    const rows = db
      .prepare(
        `SELECT child_id, parent_id, scope_id, parent_type FROM derivations
         WHERE child_id IN (${placeholders(batch.length)})`,
      )
      .all<DerivationRow>(...batch);
    for (const row of rows) {
      if (row.scope_id !== scopeId) continue;
      if (row.parent_type !== "evidence") continue;
      edges.push(row);
    }
  }
  if (edges.length === 0) return [];

  // ---- beliefs: kind + metadata for every belief that actually has an edge ----
  //
  // Same fix: `id` is the `beliefs` PRIMARY KEY, so the bare `id IN (…)` seek
  // (`sqlite_autoindex_beliefs_1`) replaces a whole-scope scan on
  // `idx_beliefs_scope_normclaim_seq`. A cross-scope id is filtered in JS.
  const neededBeliefIds = [...new Set(edges.map((edge) => edge.child_id))];
  const beliefs = new Map<string, BeliefRow>();
  for (const batch of chunk(neededBeliefIds, IN_CHUNK_SIZE)) {
    if (batch.length === 0) continue;
    const rows = db
      .prepare(
        `SELECT id, scope_id, kind, content, metadata_json FROM beliefs
         WHERE id IN (${placeholders(batch.length)})`,
      )
      .all<BeliefRow>(...batch);
    for (const row of rows) {
      if (row.scope_id !== scopeId) continue;
      beliefs.set(row.id, row);
    }
  }
  if (beliefs.size === 0) return [];

  const includeCommunity = options.includeCommunityBeliefs === true;
  const scoreByBelief = new Map(topBeliefs.map((belief) => [belief.beliefId, belief.score]));
  const hitByBelief = new Map<string, BeliefHitSummary>();
  for (const belief of topBeliefs) {
    const summary = combined.get(belief.beliefId);
    if (summary) hitByBelief.set(belief.beliefId, summary);
  }

  // evidenceId -> beliefId -> contribution
  const contributions = new Map<string, Map<string, Contribution>>();
  for (const edge of edges) {
    const { child_id: beliefId, parent_id: evidenceId } = edge;
    // STRICT visibility guard: both sides must still be visible to the caller.
    if (!visibleEvidenceIds.has(evidenceId)) continue;
    if (!visibleBeliefIds.has(beliefId)) continue;
    const score = scoreByBelief.get(beliefId);
    if (score === undefined || !Number.isFinite(score)) continue;
    const hit = hitByBelief.get(beliefId);
    const legScores = hit ? new Map(hit.legs) : new Map<PropositionLeg, number>();
    const belief = beliefs.get(beliefId);
    // Row missing => belief is not in this scope (or never persisted): skip.
    if (!belief) continue;
    if (!includeCommunity && belief.kind === "community") continue;
    const quotes = parseQuotes(belief.metadata_json);

    let byEvidence = contributions.get(evidenceId);
    if (!byEvidence) {
      byEvidence = new Map();
      contributions.set(evidenceId, byEvidence);
    }
    const existing = byEvidence.get(beliefId);
    if (!existing) {
      byEvidence.set(beliefId, { beliefId, score, legs: legScores, quotes });
    } else {
      const mergedQuotes = [...existing.quotes];
      for (const quote of quotes) {
        if (!mergedQuotes.includes(quote)) mergedQuotes.push(quote);
      }
      const mergedLegs = new Map(existing.legs);
      for (const [leg, value] of legScores) {
        const previous = mergedLegs.get(leg);
        if (previous === undefined || value > previous) mergedLegs.set(leg, value);
      }
      byEvidence.set(beliefId, {
        beliefId,
        score: Math.max(existing.score, score),
        legs: mergedLegs,
        quotes: mergedQuotes,
      });
    }
  }

  const lifts: EvidencePropositionLift[] = [];
  for (const [evidenceId, byEvidence] of contributions) {
    const ranked = [...byEvidence.values()].sort((a, b) =>
      b.score === a.score ? compareIds(a.beliefId, b.beliefId) : b.score - a.score,
    );
    const best = ranked[0];
    if (!best) continue;

    const secondary = ranked.slice(1, 1 + maxSecondary);
    const secondarySum = secondary.reduce((sum, item) => sum + item.score, 0);
    let score = best.score + damping * secondarySum;
    if (!Number.isFinite(score)) score = best.score;

    const matchedQuotes: string[] = [];
    for (const contribution of ranked) {
      for (const quote of contribution.quotes) {
        if (matchedQuotes.length >= MAX_QUOTES_PER_EVIDENCE) break;
        if (!matchedQuotes.includes(quote)) matchedQuotes.push(quote);
      }
      if (matchedQuotes.length >= MAX_QUOTES_PER_EVIDENCE) break;
    }

    let topDenseBeliefScore = 0;
    let topFtsBeliefScore = 0;
    let topPprBeliefScore = 0;
    const matchedLegSet = new Set<PropositionLeg>();
    for (const contribution of ranked) {
      for (const [leg, raw] of contribution.legs) {
        if (!Number.isFinite(raw)) continue;
        matchedLegSet.add(leg);
        if (leg === "dense") {
          topDenseBeliefScore = Math.max(topDenseBeliefScore, clampDenseScore(raw));
        } else if (leg === "fts") {
          topFtsBeliefScore = Math.max(topFtsBeliefScore, raw);
        } else if (leg === "ppr") {
          topPprBeliefScore = Math.max(topPprBeliefScore, raw);
        }
      }
    }
    const matchedLegs = LEG_ORDER.filter((leg) => matchedLegSet.has(leg));

    lifts.push({
      evidenceId,
      score,
      topBeliefScore: best.score,
      topDenseBeliefScore,
      topFtsBeliefScore,
      topPprBeliefScore,
      matchedLegs,
      matchedBeliefCount: ranked.length,
      matchedBeliefIds: ranked.map((item) => item.beliefId),
      matchedQuotes,
    });
  }

  lifts.sort((a, b) =>
    b.score === a.score ? compareIds(a.evidenceId, b.evidenceId) : b.score - a.score,
  );
  return lifts;
}

/**
 * Locate verbatim quote spans inside evidence content.
 *
 * Exact `indexOf` is preferred; a case-insensitive lookup is the fallback.
 * Overlapping spans are deduplicated by keeping the earlier offset, and the
 * result is sorted by `start ASC` so highlighters can walk it in order.
 */
export function extractQuoteOffsets(content: string, quotes: readonly string[]): QuoteSpan[] {
  if (typeof content !== "string" || content.length === 0) return [];
  const candidates: QuoteSpan[] = [];
  const seenQuotes = new Set<string>();
  for (const quote of quotes) {
    if (typeof quote !== "string" || quote.length === 0) continue;
    if (quote.trim().length === 0) continue;
    if (seenQuotes.has(quote)) continue;
    seenQuotes.add(quote);
    let start = content.indexOf(quote);
    if (start < 0) {
      const lowerContent = content.toLowerCase();
      const lowerQuote = quote.toLowerCase();
      const found = lowerContent.indexOf(lowerQuote);
      if (found >= 0) start = found;
    }
    if (start < 0) continue;
    candidates.push({ start, end: start + quote.length, quote });
  }

  candidates.sort((a, b) => (a.start === b.start ? a.end - b.end : a.start - b.start));
  const spans: QuoteSpan[] = [];
  let lastEnd = -1;
  for (const candidate of candidates) {
    if (candidate.start < lastEnd) continue;
    spans.push(candidate);
    lastEnd = candidate.end;
  }
  return spans;
}
