/**
 * Wave 36 (D2) — typed anchor binding and the zero-LLM surface containment gate.
 *
 * GroundRAG's lesson is that a grounded answer is bound to an **anchor
 * surface**, not to a similarity neighbourhood: a passage is only evidence for
 * the question when the text actually contains the anchor (or one of its
 * aliases) as a surface, or at least four fifths of its significant tokens.
 * Without that gate the top of the ranking drifts to a *sibling entity* — the
 * same document family, the wrong subject — and every downstream module happily
 * composes on the wrong anchor.
 *
 * {@link verifyAnchorContainment} is the deterministic gate: diacritics and
 * case are folded, punctuation becomes whitespace, and the anchor is matched as
 * a whole word/phrase. A multi-word anchor with at least two significant
 * tokens also matches at `>= 80%` token containment, so a paraphrase that keeps
 * the subject and the relation still grounds.
 *
 * {@link filterOrRepairByAnchor} applies the gate to a candidate list. When the
 * head has drifted it reports `headDrifted`, emits a deterministic repair query
 * (`"<anchor> <missingRelation>"`, token-deduped) and reorders the list so every
 * grounded candidate precedes every drifted one. The reorder is strictly
 * permutation-only: no candidate is dropped, invented or duplicated.
 *
 * Pure and deterministic: no model, no network, no clock, no randomness.
 */

/** Shortest anchor / alias that can ground anything (normalised chars). */
const ANCHOR_MIN_CHARS = 2;
/** Shortest token counted as "significant" for the token-subset fallback. */
const SIGNIFICANT_TOKEN_MIN_CHARS = 3;
/** Token containment required for the multi-word fallback. */
const TOKEN_CONTAINMENT_THRESHOLD = 0.8;
/** Significant tokens the fallback needs before it may fire at all. */
const TOKEN_SUBSET_MIN_TOKENS = 2;
/** Characters kept per repair-query token to keep the query compact. */
const REPAIR_TOKEN_MAX_CHARS = 64;

function clampText(value: string): string {
  return String(value ?? "")
    .replace(/\s+/gu, " ")
    .trim();
}

interface SurfaceToken {
  token: string;
  /** Separator before this token in the folded original (may be whitespace). */
  separatorBefore: string;
}

/**
 * Folds diacritics, case and punctuation into word tokens while retaining the
 * original separator before each token. The separator lets exact-surface
 * matching distinguish `v4.2` from `v4.2.1` (punctuated numeric continuation)
 * without losing punctuation-as-space matching (`Aurel Substrate` matches
 * `aurel-substrate`).
 */
function surfaceTokensOf(value: string): SurfaceToken[] {
  const folded = String(value ?? "")
    .normalize("NFKD")
    .replace(/\p{M}+/gu, "")
    .toLowerCase();
  const tokens: SurfaceToken[] = [];
  let previousEnd = 0;
  for (const match of folded.matchAll(/[\p{L}\p{N}]+/gu)) {
    const start = match.index ?? 0;
    const token = match[0];
    const separatorBefore = folded.slice(previousEnd, start);
    tokens.push({ token, separatorBefore });
    previousEnd = start + token.length;
  }
  return tokens;
}

/** Folds diacritics, case and punctuation into space-separated word tokens. */
function normalizeSurface(value: string): string {
  return surfaceTokensOf(value)
    .map((entry) => entry.token)
    .join(" ");
}

function tokensOf(normalized: string): string[] {
  return normalized.length === 0 ? [] : normalized.split(" ");
}

/**
 * Exact phrase containment over folded token sequences. A contiguous token
 * match is rejected when it is only a prefix/suffix of a punctuated numeric
 * version or code (`v4.2` inside `v4.2.1`, `Orion-9` inside `Orion-9.1`), or
 * when it starts inside another punctuated version token (`v4.2.0` for `2.0`).
 * Whitespace-separated numbers (`Orion-9 3 times`) still match.
 */
function containsExactSurface(anchorTokens: readonly string[], content: string): boolean {
  if (anchorTokens.length === 0) return false;
  const contentTokens = surfaceTokensOf(content);
  if (contentTokens.length < anchorTokens.length) return false;
  for (let start = 0; start + anchorTokens.length <= contentTokens.length; start += 1) {
    let matches = true;
    for (let offset = 0; offset < anchorTokens.length; offset += 1) {
      if (contentTokens[start + offset]?.token !== anchorTokens[offset]) {
        matches = false;
        break;
      }
    }
    if (!matches) continue;
    const first = contentTokens[start];
    const previous = start > 0 ? contentTokens[start - 1] : undefined;
    if (
      first !== undefined &&
      previous !== undefined &&
      first.separatorBefore.length > 0 &&
      !/\s/u.test(first.separatorBefore) &&
      /\d$/u.test(previous.token)
    ) {
      continue;
    }
    const next = contentTokens[start + anchorTokens.length];
    if (
      next !== undefined &&
      next.separatorBefore.length > 0 &&
      !/\s/u.test(next.separatorBefore) &&
      /^\d+$/u.test(next.token)
    ) {
      continue;
    }
    return true;
  }
  return false;
}

export type AnchorMatchKind = "exact" | "token_subset" | "none";

export interface AnchorContainmentInput {
  /** The anchor surface the answer must bind to. */
  anchor: string;
  /** Alternative surfaces of the same anchor (len >= 2 after normalisation). */
  aliases?: readonly string[];
  /** Passage text that is tested. */
  content: string;
}

export interface AnchorContainmentResult {
  grounded: boolean;
  /** The surface that grounded the passage (`undefined` when drifted). */
  matchedSurface: string | undefined;
  matchKind: AnchorMatchKind;
}

const NOT_GROUNDED: AnchorContainmentResult = {
  grounded: false,
  matchedSurface: undefined,
  matchKind: "none",
};

/**
 * Deterministic anchor containment check (zero LLM).
 *
 * - `exact` — the normalised content contains the normalised anchor or one of
 *   the normalised aliases (aliases shorter than 2 characters are ignored) as a
 *   whole word/phrase.
 * - `token_subset` — a multi-word anchor with at least two significant tokens
 *   (`len >= 3`) whose significant tokens are at least 80% contained as whole
 *   words. `matchedSurface` is then the anchor itself.
 * - `none` — otherwise.
 *
 * An anchor shorter than 2 normalised characters never grounds anything.
 */
export function verifyAnchorContainment(
  input: AnchorContainmentInput,
): AnchorContainmentResult {
  const anchorNormalized = normalizeSurface(input.anchor);
  if (anchorNormalized.length < ANCHOR_MIN_CHARS) return NOT_GROUNDED;

  const contentNormalized = normalizeSurface(input.content);
  if (contentNormalized.length === 0) return NOT_GROUNDED;
  const anchorTokens = tokensOf(anchorNormalized);

  if (containsExactSurface(anchorTokens, input.content)) {
    return {
      grounded: true,
      matchedSurface: clampText(input.anchor),
      matchKind: "exact",
    };
  }

  const seenAliases = new Set<string>([anchorNormalized]);
  for (const rawAlias of input.aliases ?? []) {
    const aliasNormalized = normalizeSurface(rawAlias);
    if (aliasNormalized.length < ANCHOR_MIN_CHARS) continue;
    if (seenAliases.has(aliasNormalized)) continue;
    seenAliases.add(aliasNormalized);
    if (containsExactSurface(tokensOf(aliasNormalized), input.content)) {
      return {
        grounded: true,
        matchedSurface: clampText(rawAlias),
        matchKind: "exact",
      };
    }
  }

  const significant: string[] = [];
  const seenTokens = new Set<string>();
  for (const token of anchorTokens) {
    if (token.length < SIGNIFICANT_TOKEN_MIN_CHARS) continue;
    if (seenTokens.has(token)) continue;
    seenTokens.add(token);
    significant.push(token);
  }
  if (significant.length < TOKEN_SUBSET_MIN_TOKENS) return NOT_GROUNDED;

  const contentTokens = new Set(tokensOf(contentNormalized));
  let hits = 0;
  for (const token of significant) {
    if (contentTokens.has(token)) hits += 1;
  }
  if (hits / significant.length < TOKEN_CONTAINMENT_THRESHOLD) return NOT_GROUNDED;

  return {
    grounded: true,
    matchedSurface: clampText(input.anchor),
    matchKind: "token_subset",
  };
}

/**
 * Builds the deterministic repair query `"<anchor> <missingRelation>"`: both
 * pieces are whitespace-collapsed, split into tokens, token-deduped
 * case-insensitively (first occurrence wins) and re-joined with single spaces.
 */
export function buildRepairQuery(anchor: string, missingRelation?: string): string {
  const tokens: string[] = [];
  const seen = new Set<string>();
  for (const piece of [anchor, missingRelation ?? ""]) {
    for (const token of clampText(piece).split(" ")) {
      if (token.length === 0) continue;
      const trimmed = token.slice(0, REPAIR_TOKEN_MAX_CHARS);
      const key = trimmed.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      tokens.push(trimmed);
    }
  }
  return tokens.join(" ");
}

/** The minimal shape the anchor gate needs from a candidate. */
export interface AnchoredCandidate {
  id: string;
  content: string;
  score: number;
}

export interface FilterOrRepairByAnchorInput<T extends AnchoredCandidate> {
  /** Candidates in the caller's score order (rank 0 first). */
  candidates: readonly T[];
  anchor: string;
  aliases?: readonly string[];
  /** Relation the answer still needs; appended to the repair query. */
  missingRelation?: string;
}

export interface FilterOrRepairByAnchorResult<T> {
  /** Grounded candidates first, drifted ones second — strictly a permutation. */
  reordered: T[];
  /** Candidates whose surface grounds the anchor, in input order. */
  grounded: T[];
  /** Candidates whose surface drifted to a sibling entity, in input order. */
  drifted: T[];
  /** True when the rank-0 candidate is not grounded (head drift). */
  headDrifted: boolean;
  /** Deterministic repair query, present only when the head drifted. */
  repairQuery: string | undefined;
  /** True when the anchor was unusable and the gate did not filter anything. */
  failedOpen: boolean;
}

/**
 * Applies the anchor containment gate to a candidate list and repairs head
 * drift.
 *
 * The list is split into `grounded` / `drifted` with
 * {@link verifyAnchorContainment}; `reordered` is `[...grounded, ...drifted]`,
 * so membership is preserved exactly. When `candidates[0]` is not grounded the
 * head has drifted to a sibling entity: `headDrifted` is set and a repair query
 * is emitted from the anchor plus `missingRelation`. An anchor shorter than 2
 * normalised characters (or an empty candidate list) fails open: nothing is
 * reclassified, `headDrifted` stays `false` and no repair query is emitted.
 */
export function filterOrRepairByAnchor<T extends AnchoredCandidate>(
  input: FilterOrRepairByAnchorInput<T>,
): FilterOrRepairByAnchorResult<T> {
  const candidates = [...(input.candidates ?? [])];
  const anchorNormalized = normalizeSurface(input.anchor);
  if (candidates.length === 0 || anchorNormalized.length < ANCHOR_MIN_CHARS) {
    return {
      reordered: candidates,
      grounded: [],
      drifted: [],
      headDrifted: false,
      repairQuery: undefined,
      failedOpen: true,
    };
  }

  const grounded: T[] = [];
  const drifted: T[] = [];
  for (const candidate of candidates) {
    const verdict = verifyAnchorContainment({
      anchor: input.anchor,
      aliases: input.aliases,
      content: candidate.content,
    });
    if (verdict.grounded) grounded.push(candidate);
    else drifted.push(candidate);
  }

  const reordered = [...grounded, ...drifted];
  const head = candidates[0];
  const headDrifted = head !== undefined && !grounded.some((c) => c === head);
  const repairQuery = headDrifted
    ? buildRepairQuery(input.anchor, input.missingRelation)
    : undefined;

  return {
    reordered,
    grounded,
    drifted,
    headDrifted,
    repairQuery: repairQuery === "" ? undefined : repairQuery,
    failedOpen: false,
  };
}
