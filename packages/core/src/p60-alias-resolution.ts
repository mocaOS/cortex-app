/**
 * Wave 60 — conservative, zero-LLM alias and typo entity resolution.
 *
 * This module adds an auditable deterministic alias channel on top of the
 * entropy-gated blocking resolver in `entity-resolution.ts`:
 *
 *  - `matchConservativeAliasOrTypo` decides one candidate pair using
 *    Damerau-Levenshtein distance conditioned on token length, Shannon
 *    entropy, kind/scope/namespace compatibility, identity-property
 *    conflicts, character trigrams, prefixes/suffixes and exact token
 *    alignment.  Discriminating qualifiers (legal suffixes vs. distinct
 *    words, region codes, numbered/versioned variants, short codes) never
 *    collapse.
 *  - `BoundedAliasIndex` blocks by normalized prefixes, consonant skeletons,
 *    cumulative token prefixes, acronyms and normalized identity properties
 *    (email/domain/ticker/slug/GitHub/handle/ORCID/DOI/ISBN/URL).  Every
 *    added entity is indexed even when it falls beyond a newest-first
 *    window (`windowSize`, default 5_000), so older canonicals remain
 *    reachable deterministically.
 *  - `selectCanonicalMergeWinner` + `AliasRedirectLedger` orient merges
 *    deterministically and preserve a replayable alias redirect history.
 *
 * No clock, random source, model or network is consulted; every result is a
 * pure function of its inputs and options.
 */

import { canonicalize, normalizeValueText, sha256Hex } from "./crypto.ts";
import {
  DEFAULT_IDENTITY_KEYS,
  kindsCompatible,
  shannonEntropy,
  type EntityCandidate,
} from "./entity-resolution.ts";

export const ALIAS_PROVENANCE_SCHEMA = "cortex/alias-provenance@1" as const;

export const DEFAULT_ALIAS_WINDOW_SIZE = 5_000;
export const DEFAULT_MAX_CANDIDATES_PER_LOOKUP = 256;
export const MIN_ALIAS_ENTROPY_BITS = 1.5;
export const MIN_ALIAS_TOKEN_LENGTH = 5;
export const MIN_ALIAS_TRIGRAM_DICE = 0.4;
export const MIN_ALIAS_PREFIX_LENGTH = 2;
export const MIN_ACRONYM_LENGTH = 3;

// ---------------------------------------------------------------------------
// 1. Public candidate / decision types
// ---------------------------------------------------------------------------

export interface AliasResolvableEntity extends EntityCandidate {
  /** Scope identity; when either side declares a scope, both must agree. */
  scopeId?: string;
  /** Alias accepted for `scopeId`. */
  scope?: string;
  /** Explicit namespace (`code:symbol`, `entity`, …); inferred when absent. */
  namespace?: string;
  /** Curated/canonical preference for merge direction. */
  canonical?: boolean;
  curated?: boolean;
  /** Higher degree wins merge direction. */
  degree?: number;
  /** Older (smaller) timestamp wins merge direction. */
  createdAt?: number;
  /** Origin marker (`human:*`, `llm:*`, …) used for curated ordering. */
  createdBy?: string;
  /** Extract/model-authored marker; curated entries beat these. */
  auto?: boolean;
  source?: string;
}

export type AliasResolvableInput = AliasResolvableEntity | string;

export type AliasMatchChannel =
  | "identity_property"
  | "exact_name"
  | "alias"
  | "legal_suffix"
  | "acronym"
  | "typo";

export type AliasMatchRejection =
  | "missing_name"
  | "scope_mismatch"
  | "namespace_mismatch"
  | "kind_incompatible"
  | "identity_conflict"
  | "code_symbol_requires_exact"
  | "short_code"
  | "low_entropy"
  | "numbered_variant"
  | "qualifier_mismatch"
  | "token_count_mismatch"
  | "token_alignment_failed"
  | "edit_distance_too_high"
  | "prefix_mismatch"
  | "suffix_mismatch"
  | "trigram_mismatch"
  | "no_exact_anchor";

export interface AliasMatchOptions {
  minEntropyBits?: number;
  minTokenLength?: number;
  minTrigramDice?: number;
  minPrefixLength?: number;
  /** Optional hard cap on per-token edit distance (never below 1). */
  maxEditDistance?: number;
  identityKeys?: readonly string[];
  legalSuffixes?: readonly string[];
  /** Default `true`: explicit scopes must agree (one-sided scope refuses). */
  requireScopeMatch?: boolean;
}

export interface AliasMatchResult {
  matched: boolean;
  /** Present exactly when `matched` is `true`. */
  channel?: AliasMatchChannel;
  score: number;
  reasons: AliasMatchRejection[];
  reason?: AliasMatchRejection;
  identityKey?: string;
  matchedValue: string;
  editDistance?: number;
  normalizedExisting: string;
  normalizedIncoming: string;
}

interface ResolvedMatchOptions {
  minEntropyBits: number;
  minTokenLength: number;
  minTrigramDice: number;
  minPrefixLength: number;
  maxEditDistance: number | undefined;
  identityKeys: ReadonlySet<string>;
  legalSuffixes: ReadonlySet<string>;
  requireScopeMatch: boolean;
}

// ---------------------------------------------------------------------------
// 2. Normalization helpers
// ---------------------------------------------------------------------------

const SIMPLE_IDENTITY_VALUE = /^[a-z0-9][a-z0-9._@-]*$/;
const IDENTITY_ALNUM = /[^a-z0-9]+/g;
const TOKEN_SPLIT = /[\p{L}\p{N}]+/gu;

const LEGAL_SUFFIX_LIST: readonly string[] = [
  "ag",
  "aktiengesellschaft",
  "as",
  "bv",
  "co",
  "company",
  "corp",
  "corporation",
  "gmbh",
  "incorporated",
  "inc",
  "kg",
  "limited",
  "llc",
  "llp",
  "lp",
  "ltd",
  "nv",
  "oy",
  "plc",
  "pte",
  "pty",
  "sa",
  "sas",
  "spa",
  "srl",
  "ug",
];

const ACRONYM_STOPWORDS: ReadonlySet<string> = new Set([
  "a",
  "an",
  "and",
  "da",
  "de",
  "del",
  "den",
  "der",
  "do",
  "e",
  "for",
  "la",
  "of",
  "the",
  "van",
  "von",
  "y",
]);

const ROMAN_NUMERAL = /^(?:i|ii|iii|iv|v|vi|vii|viii|ix|x|xi|xii)$/;

const CODE_KINDS: ReadonlySet<string> = new Set([
  "call",
  "class",
  "code",
  "code_symbol",
  "codesymbol",
  "constant",
  "constructor",
  "definition",
  "enum",
  "field",
  "function",
  "identifier",
  "import",
  "interface",
  "method",
  "module",
  "namespace",
  "parameter",
  "property",
  "reference",
  "symbol",
  "type",
  "variable",
]);

function round6(value: number): number {
  return Math.round(value * 1e6) / 1e6;
}

function coerceCandidate(
  input: AliasResolvableInput,
  fallbackId: string,
): AliasResolvableEntity {
  if (typeof input === "string") return { id: fallbackId, name: input };
  return input;
}

function normalizeIdentityKey(key: string): string {
  return key
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "");
}

function normalizeIdentityValue(value: string): string {
  if (typeof value !== "string") return "";
  let text = value.trim().toLowerCase();
  const schemeIndex = text.indexOf("://");
  if (schemeIndex > 0 && schemeIndex <= 16) text = text.slice(schemeIndex + 3);
  if (text.startsWith("www.")) text = text.slice(4);
  while (text.length > 0 && text.charCodeAt(text.length - 1) === 0x2f) {
    text = text.slice(0, -1);
  }
  if (text.length === 0) return "";
  if (SIMPLE_IDENTITY_VALUE.test(text)) return text.replace(IDENTITY_ALNUM, "");
  return normalizeValueText(text).replace(/\s+/g, "");
}

interface IdentityEntry {
  key: string;
  value: string;
}

function identityEntriesOf(
  entity: AliasResolvableEntity,
  allowed: ReadonlySet<string>,
): IdentityEntry[] {
  const properties = entity.identityProperties;
  if (!properties) return [];
  const byKey = new Map<string, string>();
  for (const rawKey of Object.keys(properties).sort()) {
    const key = normalizeIdentityKey(rawKey);
    if (key.length === 0 || !allowed.has(key)) continue;
    const rawValue = properties[rawKey];
    if (typeof rawValue !== "string") continue;
    const value = normalizeIdentityValue(rawValue);
    if (value.length === 0) continue;
    if (!byKey.has(key)) byKey.set(key, value);
  }
  return [...byKey.entries()]
    .map(([key, value]) => ({ key, value }))
    .sort((left, right) => left.key.localeCompare(right.key));
}

interface IdentityAnalysis {
  matches: IdentityEntry[];
  conflicts: Array<{ key: string; existing: string; incoming: string }>;
}

function analyzeIdentities(
  existing: AliasResolvableEntity,
  incoming: AliasResolvableEntity,
  allowed: ReadonlySet<string>,
): IdentityAnalysis {
  const left = new Map(identityEntriesOf(existing, allowed).map((entry) => [entry.key, entry.value]));
  const right = new Map(identityEntriesOf(incoming, allowed).map((entry) => [entry.key, entry.value]));
  const matches: IdentityEntry[] = [];
  const conflicts: Array<{ key: string; existing: string; incoming: string }> = [];
  for (const key of [...new Set([...left.keys(), ...right.keys()])].sort()) {
    const a = left.get(key);
    const b = right.get(key);
    if (a === undefined || b === undefined) continue;
    if (a === b) matches.push({ key, value: a });
    else conflicts.push({ key, existing: a, incoming: b });
  }
  return { matches, conflicts };
}

function scopeOf(entity: AliasResolvableEntity): string | undefined {
  const raw = entity.scopeId ?? entity.scope;
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function scopesCompatible(
  existing: AliasResolvableEntity,
  incoming: AliasResolvableEntity,
  requireScopeMatch: boolean,
): boolean {
  if (!requireScopeMatch) return true;
  const left = scopeOf(existing);
  const right = scopeOf(incoming);
  if (left === undefined && right === undefined) return true;
  if (left === undefined || right === undefined) return false;
  return left === right;
}

function normalizedKindKey(kind: string | undefined): string {
  if (typeof kind !== "string") return "";
  return normalizeValueText(kind).replace(/\s+/g, "");
}

function namespaceOf(entity: AliasResolvableEntity): string {
  if (typeof entity.namespace === "string" && entity.namespace.trim().length > 0) {
    return entity.namespace.trim().toLowerCase();
  }
  if (entity.id.startsWith("code:symbol:")) return "code:symbol";
  if (entity.id.startsWith("code:")) return "code";
  if (typeof entity.name === "string" && entity.name.startsWith("code:symbol:")) {
    return "code:symbol";
  }
  const kind = normalizedKindKey(entity.kind);
  if (kind.length > 0 && CODE_KINDS.has(kind)) return "code:symbol";
  return "entity";
}

function namespacesCompatible(
  existing: AliasResolvableEntity,
  incoming: AliasResolvableEntity,
): boolean {
  return namespaceOf(existing) === namespaceOf(incoming);
}

function isCodeNamespace(namespace: string): boolean {
  return namespace === "code" || namespace.startsWith("code:") || namespace.startsWith("code_");
}

interface RawTokens {
  rawTokens: string[];
  tokens: string[];
}

function rawTokensOf(text: string): RawTokens {
  const folded = text
    .normalize("NFKC")
    .toLowerCase()
    .normalize("NFKD")
    .replace(/\p{M}+/gu, "");
  const rawTokens = folded.match(TOKEN_SPLIT) ?? [];
  const normalized = normalizeValueText(text);
  const tokens = normalized.length > 0 ? normalized.split(" ").filter((token) => token.length > 0) : [];
  return { rawTokens, tokens };
}

interface Surface {
  display: string;
  normalized: string;
  tokens: string[];
  rawTokens: string[];
  compact: string;
  isAlias: boolean;
}

function surfacesOf(entity: AliasResolvableEntity): Surface[] {
  const out: Surface[] = [];
  const seen = new Set<string>();
  const add = (display: string, isAlias: boolean): void => {
    if (typeof display !== "string") return;
    const normalized = normalizeValueText(display);
    if (normalized.length === 0 || seen.has(normalized)) return;
    seen.add(normalized);
    const { rawTokens, tokens } = rawTokensOf(display);
    out.push({
      display,
      normalized,
      tokens,
      rawTokens,
      compact: normalized.replace(/\s+/g, ""),
      isAlias,
    });
  };
  add(entity.name, false);
  const aliases = Array.isArray(entity.aliases) ? [...entity.aliases].sort() : [];
  for (const alias of aliases) {
    if (typeof alias === "string") add(alias, true);
  }
  return out;
}

function commonPrefixLength(a: string, b: string): number {
  const limit = Math.min(a.length, b.length);
  let index = 0;
  while (index < limit && a.charCodeAt(index) === b.charCodeAt(index)) index += 1;
  return index;
}

function trigramSet(text: string): Set<string> {
  const set = new Set<string>();
  if (text.length === 0) return set;
  if (text.length <= 3) {
    set.add(text);
    return set;
  }
  for (let index = 0; index + 3 <= text.length; index += 1) {
    set.add(text.slice(index, index + 3));
  }
  return set;
}

function trigramDice(a: string, b: string): number {
  if (a === b) return 1;
  const left = trigramSet(a);
  const right = trigramSet(b);
  if (left.size === 0 || right.size === 0) return 0;
  const [small, large] = left.size <= right.size ? [left, right] : [right, left];
  let shared = 0;
  for (const gram of small) if (large.has(gram)) shared += 1;
  return (2 * shared) / (left.size + right.size);
}

/** Optimal-string-alignment Damerau-Levenshtein distance (transposition = 1). */
export function damerauLevenshteinDistance(a: string, b: string): number {
  if (a === b) return 0;
  if (a.length === 0) return b.length;
  if (b.length === 0) return a.length;
  const rows = a.length + 1;
  const cols = b.length + 1;
  const matrix: number[][] = Array.from({ length: rows }, () => new Array<number>(cols).fill(0));
  for (let i = 0; i < rows; i += 1) matrix[i]![0] = i;
  for (let j = 0; j < cols; j += 1) matrix[0]![j] = j;
  for (let i = 1; i < rows; i += 1) {
    for (let j = 1; j < cols; j += 1) {
      const cost = a.charCodeAt(i - 1) === b.charCodeAt(j - 1) ? 0 : 1;
      let best = Math.min(
        (matrix[i - 1]![j] ?? 0) + 1,
        (matrix[i]![j - 1] ?? 0) + 1,
        (matrix[i - 1]![j - 1] ?? 0) + cost,
      );
      if (
        i > 1 &&
        j > 1 &&
        a.charCodeAt(i - 1) === b.charCodeAt(j - 2) &&
        a.charCodeAt(i - 2) === b.charCodeAt(j - 1)
      ) {
        best = Math.min(best, (matrix[i - 2]![j - 2] ?? 0) + 1);
      }
      matrix[i]![j] = best;
    }
  }
  return matrix[rows - 1]![cols - 1] ?? Math.max(a.length, b.length);
}

/** Remove vowels and collapse consecutive duplicate consonants. */
export function consonantSkeleton(text: string): string {
  const compact = normalizeValueText(text).replace(/\s+/g, "");
  const consonants = compact.replace(/[aeiou]/g, "");
  let out = "";
  let previous = "";
  for (const char of consonants) {
    if (char !== previous) out += char;
    previous = char;
  }
  return out;
}

function acronymOfTokens(tokens: readonly string[]): string | undefined {
  if (tokens.length < 2) return undefined;
  const significant = tokens.filter((token) => token.length > 0 && !ACRONYM_STOPWORDS.has(token));
  const source = significant.length >= 2 ? significant : tokens;
  if (source.length < 2) return undefined;
  let acronym = "";
  for (const token of source) acronym += token.charAt(0);
  return acronym.length >= MIN_ACRONYM_LENGTH ? acronym : undefined;
}

function stripLegalSuffix(
  tokens: readonly string[],
  rawTokens: readonly string[],
  legalSuffixes: ReadonlySet<string>,
): { tokens: string[]; rawTokens: string[] } {
  const norm = [...tokens];
  const raw = [...rawTokens];
  const aligned = raw.length === tokens.length;
  while (norm.length > 1 && legalSuffixes.has(norm[norm.length - 1] ?? "")) {
    if (aligned) {
      // Require the original last token to be alphabetic so numeric qualifiers
      // whose digits fold to homoglyph letters ("54" -> "sa", "45" -> "as")
      // are never mistaken for corporate legal suffixes.
      const rawLast = raw[raw.length - 1] ?? "";
      if (!/^\p{L}+$/u.test(rawLast)) break;
    }
    norm.pop();
    if (aligned) raw.pop();
  }
  return { tokens: norm, rawTokens: aligned ? raw : [] };
}

function isPluralEquivalent(a: string, b: string): boolean {
  if (a === b) return false;
  const [short, long] = a.length <= b.length ? [a, b] : [b, a];
  if (short.length < 3) return false;
  if (long === `${short}s`) return true;
  if (short.endsWith("y") && long === `${short.slice(0, -1)}ies`) return true;
  if (short.endsWith("x") && long === `${short}es`) return true;
  return false;
}

function containsDigit(token: string): boolean {
  return /[0-9]/.test(token);
}

// ---------------------------------------------------------------------------
// 3. Conservative typo matcher
// ---------------------------------------------------------------------------

interface TypoEvaluation {
  matched: boolean;
  score: number;
  matchedValue: string;
  editDistance?: number;
  reasons: AliasMatchRejection[];
}

function isVariableQualifier(rawA: string, rawB: string): AliasMatchRejection | undefined {
  if (rawA === rawB) return undefined;
  if (containsDigit(rawA) || containsDigit(rawB)) return "numbered_variant";
  if (ROMAN_NUMERAL.test(rawA) || ROMAN_NUMERAL.test(rawB)) return "numbered_variant";
  if (rawA.length === 1 || rawB.length === 1) return "qualifier_mismatch";
  if (rawA.length <= 2 || rawB.length <= 2) return "qualifier_mismatch";
  return undefined;
}

function evaluateTypoSurface(
  left: Surface,
  right: Surface,
  options: ResolvedMatchOptions,
): TypoEvaluation {
  const coreLeft = stripLegalSuffix(left.tokens, left.rawTokens, options.legalSuffixes);
  const coreRight = stripLegalSuffix(right.tokens, right.rawTokens, options.legalSuffixes);
  const tokensA = coreLeft.tokens;
  const tokensB = coreRight.tokens;
  const fallback = (reason: AliasMatchRejection): TypoEvaluation => ({
    matched: false,
    score: 0,
    matchedValue: "",
    reasons: [reason],
  });
  if (tokensA.length === 0 || tokensB.length === 0) return fallback("short_code");
  if (tokensA.length !== tokensB.length) return fallback("token_count_mismatch");

  // Numbered/versioned/roman/single-letter qualifier differences never fuzzy-match.
  const rawA = coreLeft.rawTokens.length === tokensA.length ? coreLeft.rawTokens : [];
  const rawB = coreRight.rawTokens.length === tokensB.length ? coreRight.rawTokens : [];
  for (let index = 0; index < tokensA.length; index += 1) {
    const normA = tokensA[index] ?? "";
    const normB = tokensB[index] ?? "";
    if (normA === normB) continue;
    const rawTokenA = rawA[index];
    const rawTokenB = rawB[index];
    if (rawTokenA !== undefined && rawTokenB !== undefined) {
      const qualifier = isVariableQualifier(rawTokenA, rawTokenB);
      if (qualifier) return fallback(qualifier);
    }
  }

  const coreCompactA = tokensA.join("");
  const coreCompactB = tokensB.join("");
  const entropyA = shannonEntropy(tokensA.join(" "));
  const entropyB = shannonEntropy(tokensB.join(" "));
  if (
    (coreCompactA.length < 6 && tokensA.length < 2) ||
    (coreCompactB.length < 6 && tokensB.length < 2)
  ) {
    return fallback("short_code");
  }
  if (entropyA < options.minEntropyBits || entropyB < options.minEntropyBits) {
    return fallback("low_entropy");
  }

  let exactCount = 0;
  let totalDistance = 0;
  let changedCount = 0;
  for (let index = 0; index < tokensA.length; index += 1) {
    const tokenA = tokensA[index] ?? "";
    const tokenB = tokensB[index] ?? "";
    if (tokenA === tokenB) {
      exactCount += 1;
      continue;
    }
    if (isPluralEquivalent(tokenA, tokenB)) {
      changedCount += 1;
      totalDistance += 1;
      continue;
    }
    const minLength = Math.min(tokenA.length, tokenB.length);
    const maxLength = Math.max(tokenA.length, tokenB.length);
    if (minLength < options.minTokenLength) return fallback("short_code");
    if (rawA[index] !== undefined && rawB[index] !== undefined) {
      const rA = rawA[index] ?? "";
      const rB = rawB[index] ?? "";
      if (containsDigit(rA) || containsDigit(rB)) {
        if (rA !== rB) return fallback("numbered_variant");
      }
    }
    const distance = damerauLevenshteinDistance(tokenA, tokenB);
    const derivedAllowance = minLength >= 10 ? 2 : 1;
    const allowance =
      options.maxEditDistance === undefined
        ? derivedAllowance
        : Math.max(1, Math.min(options.maxEditDistance, derivedAllowance));
    if (distance > allowance) return fallback("edit_distance_too_high");
    if (commonPrefixLength(tokenA, tokenB) < options.minPrefixLength) {
      return fallback("prefix_mismatch");
    }
    if (tokenA.charAt(tokenA.length - 1) !== tokenB.charAt(tokenB.length - 1)) {
      return fallback("suffix_mismatch");
    }
    if (trigramDice(tokenA, tokenB) < options.minTrigramDice) {
      return fallback("trigram_mismatch");
    }
    changedCount += 1;
    totalDistance += distance;
  }

  if (changedCount === 0) {
    // Same core tokens after stripping a legal suffix: still a legal-suffix match.
    return {
      matched: true,
      score: 0.98,
      matchedValue: tokensA.join(" "),
      editDistance: 0,
      reasons: [],
    };
  }
  if (tokensA.length >= 2 && exactCount < 1) return fallback("no_exact_anchor");

  const denominator = Math.max(coreCompactA.length, coreCompactB.length, 1);
  const score = round6(Math.max(0, Math.min(1, 1 - totalDistance / denominator)));
  return {
    matched: true,
    score: Math.max(score, 0.5),
    matchedValue: tokensA.join(" "),
    editDistance: totalDistance,
    reasons: [],
  };
}

function resolveOptions(options: AliasMatchOptions = {}): ResolvedMatchOptions {
  const finiteOr = (value: number | undefined, fallback: number): number =>
    typeof value === "number" && Number.isFinite(value) ? value : fallback;
  const legal = options.legalSuffixes ?? LEGAL_SUFFIX_LIST;
  const identityKeys = options.identityKeys ?? DEFAULT_IDENTITY_KEYS;
  return {
    minEntropyBits: finiteOr(options.minEntropyBits, MIN_ALIAS_ENTROPY_BITS),
    minTokenLength: Math.max(
      1,
      Math.trunc(finiteOr(options.minTokenLength, MIN_ALIAS_TOKEN_LENGTH)),
    ),
    minTrigramDice: finiteOr(options.minTrigramDice, MIN_ALIAS_TRIGRAM_DICE),
    minPrefixLength: Math.max(
      1,
      Math.trunc(finiteOr(options.minPrefixLength, MIN_ALIAS_PREFIX_LENGTH)),
    ),
    maxEditDistance:
      typeof options.maxEditDistance === "number" && Number.isFinite(options.maxEditDistance)
        ? Math.trunc(options.maxEditDistance)
        : undefined,
    identityKeys: new Set(identityKeys.map(normalizeIdentityKey)),
    legalSuffixes: new Set(legal.map((suffix) => normalizeValueText(suffix))),
    requireScopeMatch: options.requireScopeMatch !== false,
  };
}

/**
 * Conservative zero-LLM alias/typo decision for one existing/incoming pair.
 *
 * Checks run in this order: missing name → scope → namespace → kind →
 * identity conflict → shared identity property → exact normalized name/alias
 * → legal suffix → acronym → Damerau-Levenshtein typo.  Any discriminating
 * difference returns `matched: false` with machine-readable reasons.
 */
export function matchConservativeAliasOrTypo(
  existingInput: AliasResolvableInput,
  incomingInput: AliasResolvableInput,
  options: AliasMatchOptions = {},
): AliasMatchResult {
  const existing = coerceCandidate(existingInput, "candidate:existing");
  const incoming = coerceCandidate(incomingInput, "candidate:incoming");
  const resolved = resolveOptions(options);
  const surfacesExisting = surfacesOf(existing);
  const surfacesIncoming = surfacesOf(incoming);
  const primaryExisting = surfacesExisting[0]?.normalized ?? normalizeValueText(existing.name);
  const primaryIncoming = surfacesIncoming[0]?.normalized ?? normalizeValueText(incoming.name);

  const failure = (
    reasons: AliasMatchRejection[],
    extras: Partial<AliasMatchResult> = {},
  ): AliasMatchResult => ({
    matched: false,
    score: 0,
    reasons,
    reason: reasons[0],
    matchedValue: "",
    normalizedExisting: primaryExisting,
    normalizedIncoming: primaryIncoming,
    ...extras,
  });
  const success = (
    channel: AliasMatchChannel,
    score: number,
    matchedValue: string,
    extras: Partial<AliasMatchResult> = {},
  ): AliasMatchResult => ({
    matched: true,
    channel,
    score: round6(score),
    reasons: [],
    matchedValue,
    normalizedExisting: primaryExisting,
    normalizedIncoming: primaryIncoming,
    ...extras,
  });

  if (surfacesExisting.length === 0 || surfacesIncoming.length === 0) {
    return failure(["missing_name"]);
  }

  const guardReasons: AliasMatchRejection[] = [];
  if (!scopesCompatible(existing, incoming, resolved.requireScopeMatch)) {
    guardReasons.push("scope_mismatch");
  }
  if (!namespacesCompatible(existing, incoming)) guardReasons.push("namespace_mismatch");
  if (!kindsCompatible(existing.kind, incoming.kind)) guardReasons.push("kind_incompatible");
  const identity = analyzeIdentities(existing, incoming, resolved.identityKeys);
  if (identity.conflicts.length > 0) guardReasons.push("identity_conflict");
  if (guardReasons.length > 0) return failure(guardReasons);

  // A shared normalized identity property is decisive after guard checks.
  const identityMatch = identity.matches[0];
  if (identityMatch) {
    return success(
      "identity_property",
      1,
      `${identityMatch.key}=${identityMatch.value}`,
      { identityKey: identityMatch.key },
    );
  }

  // Exact normalized primary/alias equality (diacritics/homoglyphs/punctuation folded).
  let aliasExact = false;
  for (const left of surfacesExisting) {
    for (const right of surfacesIncoming) {
      if (left.normalized !== right.normalized) continue;
      if (left.isAlias || right.isAlias) aliasExact = true;
      else {
        return success("exact_name", 1, left.normalized);
      }
    }
  }
  if (aliasExact) {
    for (const left of surfacesExisting) {
      for (const right of surfacesIncoming) {
        if (left.normalized === right.normalized) return success("alias", 1, left.normalized);
      }
    }
  }

  const existingNamespace = namespaceOf(existing);
  if (isCodeNamespace(existingNamespace)) {
    return failure(["code_symbol_requires_exact"]);
  }

  // Legal-suffix normalization (only trailing, known corporate suffixes).
  for (const left of surfacesExisting) {
    const coreLeft = stripLegalSuffix(left.tokens, left.rawTokens, resolved.legalSuffixes);
    if (coreLeft.tokens.length === 0) continue;
    for (const right of surfacesIncoming) {
      const coreRight = stripLegalSuffix(right.tokens, right.rawTokens, resolved.legalSuffixes);
      if (coreRight.tokens.length === 0) continue;
      if (coreLeft.tokens.join(" ") === coreRight.tokens.join(" ")) {
        return success("legal_suffix", 0.98, coreLeft.tokens.join(" "));
      }
    }
  }

  // Derived acronyms (MIT-style); exact alias hits were already handled above.
  for (const left of surfacesExisting) {
    for (const right of surfacesIncoming) {
      const pairs: Array<[Surface, Surface]> = [
        [left, right],
        [right, left],
      ];
      for (const [multi, single] of pairs) {
        const acronym = acronymOfTokens(multi.tokens);
        if (!acronym) continue;
        if (single.tokens.length !== 1) continue;
        const short = single.tokens[0] ?? "";
        if (short.length < MIN_ACRONYM_LENGTH || short !== acronym) continue;
        if (shannonEntropy(short) < resolved.minEntropyBits) continue;
        return success("acronym", 0.96, short);
      }
    }
  }

  // Damerau-Levenshtein typo evaluation across all normalized surfaces.
  const candidates: Array<{ evaluation: TypoEvaluation; left: Surface; right: Surface }> = [];
  for (const left of surfacesExisting) {
    for (const right of surfacesIncoming) {
      const evaluation = evaluateTypoSurface(left, right, resolved);
      if (evaluation.matched) candidates.push({ evaluation, left, right });
    }
  }
  if (candidates.length > 0) {
    candidates.sort(
      (a, b) =>
        b.evaluation.score - a.evaluation.score ||
        (a.left.normalized < b.left.normalized ? -1 : a.left.normalized > b.left.normalized ? 1 : 0) ||
        (a.right.normalized < b.right.normalized ? -1 : a.right.normalized > b.right.normalized ? 1 : 0),
    );
    const best = candidates[0] as { evaluation: TypoEvaluation; left: Surface; right: Surface };
    return success("typo", best.evaluation.score, best.evaluation.matchedValue, {
      editDistance: best.evaluation.editDistance,
      normalizedExisting: best.left.normalized,
      normalizedIncoming: best.right.normalized,
    });
  }

  let bestFailure: TypoEvaluation | undefined;
  for (const left of surfacesExisting) {
    for (const right of surfacesIncoming) {
      const evaluation = evaluateTypoSurface(left, right, resolved);
      if (bestFailure === undefined) bestFailure = evaluation;
    }
  }
  return failure(bestFailure?.reasons.length ? bestFailure.reasons : ["token_alignment_failed"]);
}

// ---------------------------------------------------------------------------
// 4. Deterministic canonical winner and alias provenance
// ---------------------------------------------------------------------------

export type CanonicalWinnerReason =
  | "same_id"
  | "curated"
  | "degree"
  | "older_created_at"
  | "smaller_id"
  | "larger_id";

export interface CanonicalWinnerOptions {
  /** Final id tie-break direction. Default `"smaller_id"`. */
  tieBreak?: "smaller_id" | "larger_id";
}

export interface CanonicalMergeWinnerDecision {
  winnerId: string;
  loserId: string;
  canonicalId: string;
  aliasId: string;
  winnerName: string;
  loserName: string;
  reason: CanonicalWinnerReason;
  winner: AliasResolvableEntity;
  loser: AliasResolvableEntity;
}

function numericOr(value: number | undefined, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

function curatedRank(entity: AliasResolvableEntity): number {
  if (entity.curated === true || entity.canonical === true) return 2;
  if (entity.curated === false || entity.canonical === false || entity.auto === true) return 0;
  const marker = (entity.createdBy ?? entity.source ?? "").trim().toLowerCase();
  if (marker.length > 0) {
    if (/^(llm|extractor|auto|model|inferred|generated)(?:[:_-]|$)/.test(marker)) return 0;
    if (/^(human|curated|user|seed|operator)(?:[:_-]|$)/.test(marker)) return 2;
  }
  return 1;
}

/** Negative when `left` is the preferred canonical over `right`. */
function compareCanonicalPreference(
  left: AliasResolvableEntity | undefined,
  right: AliasResolvableEntity | undefined,
  tieBreak: "smaller_id" | "larger_id" = "smaller_id",
): number {
  const a = left ?? { id: "", name: "" };
  const b = right ?? { id: "", name: "" };
  const rankDiff = curatedRank(a) - curatedRank(b);
  if (rankDiff !== 0) return rankDiff > 0 ? -1 : 1;
  const degreeDiff = numericOr(a.degree, 0) - numericOr(b.degree, 0);
  if (degreeDiff !== 0) return degreeDiff > 0 ? -1 : 1;
  const createdDiff =
    numericOr(a.createdAt, Number.POSITIVE_INFINITY) -
    numericOr(b.createdAt, Number.POSITIVE_INFINITY);
  if (createdDiff !== 0 && !Number.isNaN(createdDiff)) return createdDiff < 0 ? -1 : 1;
  if (a.id !== b.id) {
    const smaller = a.id < b.id;
    return tieBreak === "smaller_id" ? (smaller ? -1 : 1) : smaller ? 1 : -1;
  }
  return 0;
}

/**
 * Deterministically orient one merge: curated > extractor/auto, then higher
 * degree, then older `createdAt`, then smaller id (unless overridden). The
 * decision is independent of argument order.
 */
export function selectCanonicalMergeWinner(
  leftInput: AliasResolvableInput,
  rightInput: AliasResolvableInput,
  options: CanonicalWinnerOptions = {},
): CanonicalMergeWinnerDecision {
  const left = coerceCandidate(leftInput, "candidate:left");
  const right = coerceCandidate(rightInput, "candidate:right");
  const tieBreak = options.tieBreak === "larger_id" ? "larger_id" : "smaller_id";
  if (left.id === right.id) {
    return {
      winnerId: left.id,
      loserId: right.id,
      canonicalId: left.id,
      aliasId: right.id,
      winnerName: left.name,
      loserName: right.name,
      reason: "same_id",
      winner: left,
      loser: right,
    };
  }

  let reason: CanonicalWinnerReason;
  const rankLeft = curatedRank(left);
  const rankRight = curatedRank(right);
  if (rankLeft !== rankRight) {
    reason = "curated";
  } else {
    const degreeLeft = numericOr(left.degree, 0);
    const degreeRight = numericOr(right.degree, 0);
    if (degreeLeft !== degreeRight) {
      reason = "degree";
    } else {
      const createdLeft = numericOr(left.createdAt, Number.POSITIVE_INFINITY);
      const createdRight = numericOr(right.createdAt, Number.POSITIVE_INFINITY);
      if (createdLeft !== createdRight) {
        reason = "older_created_at";
      } else {
        reason = tieBreak;
      }
    }
  }
  const order = compareCanonicalPreference(left, right, tieBreak);
  const winner = order <= 0 ? left : right;
  const loser = order <= 0 ? right : left;
  if (reason === "curated" && curatedRank(winner) === curatedRank(loser)) {
    reason = "curated";
  }
  return {
    winnerId: winner.id,
    loserId: loser.id,
    canonicalId: winner.id,
    aliasId: loser.id,
    winnerName: winner.name,
    loserName: loser.name,
    reason,
    winner,
    loser,
  };
}

export interface AliasRedirectRecord {
  order: number;
  aliasId: string;
  canonicalId: string;
  aliasName: string;
  canonicalName: string;
  channel: AliasMatchChannel;
  score: number;
  matchedValue: string;
  identityKey?: string;
  winnerReason?: CanonicalWinnerReason;
  /** Surface forms absorbed with this redirect (name + explicit aliases). */
  aliasForms?: string[];
}

export interface AliasProvenanceSnapshot {
  schema: typeof ALIAS_PROVENANCE_SCHEMA;
  records: AliasRedirectRecord[];
  /** Every alias id mapped to its final surviving canonical root. */
  redirects: Record<string, string>;
  /** One-step redirects as recorded at merge time. */
  directRedirects: Record<string, string>;
  /** Canonical root id → sorted alias surface forms it absorbed. */
  aliases: Record<string, string[]>;
  digest: string;
}

/**
 * Auditable alias redirect history. Merges append records; resolution follows
 * transitive redirects deterministically; snapshots replay byte-identically.
 */
export class AliasRedirectLedger {
  private readonly direct = new Map<string, string>();
  private readonly recordsList: AliasRedirectRecord[] = [];
  private nextOrder = 1;

  get size(): number {
    return this.recordsList.length;
  }

  get entries(): readonly AliasRedirectRecord[] {
    return this.recordsList;
  }

  private appendRecord(record: AliasRedirectRecord): AliasRedirectRecord {
    const frozen: AliasRedirectRecord = {
      ...record,
      ...(record.aliasForms !== undefined ? { aliasForms: [...record.aliasForms] } : {}),
    };
    this.recordsList.push(frozen);
    this.direct.set(frozen.aliasId, frozen.canonicalId);
    if (frozen.order >= this.nextOrder) this.nextOrder = frozen.order + 1;
    return frozen;
  }

  /** Append a merge record; the winner decision orients the redirect. */
  recordDecision(
    decision: CanonicalMergeWinnerDecision,
    match: AliasMatchResult,
  ): AliasRedirectRecord {
    const forms = new Set<string>();
    if (decision.loserName.trim().length > 0) forms.add(decision.loserName);
    if (Array.isArray(decision.loser.aliases)) {
      for (const alias of decision.loser.aliases) {
        if (typeof alias === "string" && alias.trim().length > 0) forms.add(alias);
      }
    }
    const record: AliasRedirectRecord = {
      order: this.nextOrder,
      aliasId: decision.loserId,
      canonicalId: decision.winnerId,
      aliasName: decision.loserName,
      canonicalName: decision.winnerName,
      channel: match.channel ?? "exact_name",
      score: round6(match.score),
      matchedValue: match.matchedValue,
      ...(match.identityKey !== undefined ? { identityKey: match.identityKey } : {}),
      winnerReason: decision.reason,
      ...(forms.size > 0 ? { aliasForms: [...forms].sort() } : {}),
    };
    return this.appendRecord(record);
  }

  /** Select the winner and append the corresponding alias redirect. */
  recordMerge(
    leftInput: AliasResolvableInput,
    rightInput: AliasResolvableInput,
    match: AliasMatchResult,
    options: CanonicalWinnerOptions = {},
  ): { decision: CanonicalMergeWinnerDecision; record: AliasRedirectRecord } {
    const left = coerceCandidate(leftInput, "candidate:left");
    const right = coerceCandidate(rightInput, "candidate:right");
    const decision = selectCanonicalMergeWinner(left, right, options);
    const record = this.recordDecision(decision, match);
    return { decision, record };
  }

  /** Follow direct redirects from `id` to its surviving canonical id. */
  resolve(id: string): string {
    let current = id;
    const seen = new Set<string>();
    while (this.direct.has(current)) {
      const next = this.direct.get(current) ?? current;
      if (next === current || seen.has(next)) break;
      seen.add(current);
      current = next;
    }
    return current;
  }

  redirectPath(id: string): string[] {
    const path: string[] = [id];
    let current = id;
    const seen = new Set<string>([id]);
    while (this.direct.has(current)) {
      const next = this.direct.get(current) ?? current;
      if (next === current || seen.has(next)) break;
      seen.add(next);
      path.push(next);
      current = next;
    }
    return path;
  }

  historyFor(id: string): AliasRedirectRecord[] {
    return this.recordsList
      .filter((record) => record.aliasId === id || record.canonicalId === id)
      .map((record) => ({
        ...record,
        ...(record.aliasForms !== undefined ? { aliasForms: [...record.aliasForms] } : {}),
      }));
  }

  /** Alias surface forms that resolved to `canonicalId`. */
  aliasesFor(canonicalId: string): string[] {
    const root = this.resolve(canonicalId);
    const forms = new Set<string>();
    for (const record of this.recordsList) {
      if (this.resolve(record.aliasId) !== root) continue;
      if (record.aliasName.trim().length > 0) forms.add(record.aliasName);
      for (const form of record.aliasForms ?? []) {
        if (form.trim().length > 0) forms.add(form);
      }
    }
    return [...forms].sort();
  }

  snapshot(): AliasProvenanceSnapshot {
    const records = this.recordsList.map((record) => ({
      ...record,
      ...(record.aliasForms !== undefined ? { aliasForms: [...record.aliasForms] } : {}),
    }));
    const directRedirects: Record<string, string> = {};
    const redirects: Record<string, string> = {};
    const aliasIds = [...this.direct.keys()].sort();
    for (const aliasId of aliasIds) {
      directRedirects[aliasId] = this.direct.get(aliasId) ?? aliasId;
      redirects[aliasId] = this.resolve(aliasId);
    }

    const formMap = new Map<string, Set<string>>();
    for (const record of records) {
      const root = this.resolve(record.aliasId);
      const forms = formMap.get(root) ?? new Set<string>();
      if (record.aliasName.trim().length > 0) forms.add(record.aliasName);
      for (const form of record.aliasForms ?? []) {
        if (form.trim().length > 0) forms.add(form);
      }
      formMap.set(root, forms);
    }
    const aliases: Record<string, string[]> = {};
    for (const root of [...formMap.keys()].sort()) {
      const forms = formMap.get(root);
      if (forms && forms.size > 0) aliases[root] = [...forms].sort();
    }

    const payload = {
      schema: ALIAS_PROVENANCE_SCHEMA,
      records,
      redirects,
      directRedirects,
      aliases,
    };
    const digest = sha256Hex(canonicalize(payload));
    return { ...payload, digest };
  }

  /** Rebuild a ledger from recorded merges; replay is byte-deterministic. */
  static fromRecords(records: readonly AliasRedirectRecord[]): AliasRedirectLedger {
    const ledger = new AliasRedirectLedger();
    const ordered = [...records].sort(
      (left, right) =>
        left.order - right.order ||
        (left.aliasId < right.aliasId ? -1 : left.aliasId > right.aliasId ? 1 : 0) ||
        (left.canonicalId < right.canonicalId ? -1 : left.canonicalId > right.canonicalId ? 1 : 0),
    );
    for (const record of ordered) {
      const copied: AliasRedirectRecord = {
        order: record.order,
        aliasId: record.aliasId,
        canonicalId: record.canonicalId,
        aliasName: record.aliasName,
        canonicalName: record.canonicalName,
        channel: record.channel,
        score: record.score,
        matchedValue: record.matchedValue,
        ...(record.identityKey !== undefined ? { identityKey: record.identityKey } : {}),
        ...(record.winnerReason !== undefined ? { winnerReason: record.winnerReason } : {}),
        ...(record.aliasForms !== undefined ? { aliasForms: [...record.aliasForms] } : {}),
      };
      ledger.appendRecord(copied);
    }
    return ledger;
  }
}

export function replayAliasProvenance(
  records: readonly AliasRedirectRecord[],
): AliasProvenanceSnapshot {
  return AliasRedirectLedger.fromRecords(records).snapshot();
}

// ---------------------------------------------------------------------------
// 5. Overflow-safe indexed candidate blocking
// ---------------------------------------------------------------------------

export interface BoundedAliasIndexOptions {
  /** Newest-first window size; entries beyond it stay indexed as overflow. Default 5_000. */
  windowSize?: number;
  /** Deterministic cap on candidates returned by one lookup. Default 256. */
  maxCandidatesPerLookup?: number;
  identityKeys?: readonly string[];
  legalSuffixes?: readonly string[];
  /** Skip ultra-common blocking buckets above this size (overflow-safe). */
  maxBlockBucketSize?: number;
}

export interface BoundedAliasIndexStats {
  size: number;
  windowSize: number;
  inWindow: number;
  overflow: number;
  keyCount: number;
}

export interface AliasIndexCandidateHit {
  id: string;
  keyHits: number;
  blockScore: number;
  inWindow: boolean;
  fromOverflow: boolean;
}

export interface AliasIndexLookupResult {
  candidateIds: string[];
  candidates: AliasIndexCandidateHit[];
  totalBlockedCandidates: number;
  truncated: boolean;
}

const PREFIX_LENGTHS: readonly number[] = [2, 3, 4, 5, 6, 8, 12, 20, 32];

function blockKeyWeight(key: string): number {
  if (key.startsWith("identity:") || key.startsWith("name:")) return 1000;
  if (key.startsWith("core:")) return 900;
  if (key.startsWith("acronym:")) return 800;
  if (key.startsWith("tokseq:")) {
    const length = Number(key.split(":")[1] ?? 0);
    return 300 + (Number.isFinite(length) ? length * 10 : 0);
  }
  if (key.startsWith("skelseq:")) {
    const length = Number(key.split(":")[1] ?? 0);
    return 180 + (Number.isFinite(length) ? length * 10 : 0);
  }
  if (key.startsWith("skeleton:")) return 200;
  if (key.startsWith("prefix:")) {
    const length = Number(key.split(":")[1] ?? 0);
    return 100 + (Number.isFinite(length) ? length * 5 : 0);
  }
  if (key.startsWith("token:")) return 50 + key.length;
  return 10;
}

export class BoundedAliasIndex<C extends AliasResolvableEntity = AliasResolvableEntity> {
  private readonly allowedIdentityKeys: ReadonlySet<string>;
  private readonly legalSuffixes: ReadonlySet<string>;
  private readonly windowSize: number;
  private readonly maxCandidatesPerLookup: number;
  private readonly maxBlockBucketSize: number;
  private readonly entities = new Map<string, C>();
  private readonly blocks = new Map<string, string[]>();
  private readonly order: string[] = [];
  private readonly inWindow = new Set<string>();
  private readonly overflow = new Set<string>();

  constructor(entries: readonly C[] = [], options: BoundedAliasIndexOptions = {}) {
    const requestedWindow =
      typeof options.windowSize === "number" && Number.isFinite(options.windowSize)
        ? Math.max(0, Math.trunc(options.windowSize))
        : DEFAULT_ALIAS_WINDOW_SIZE;
    this.windowSize = requestedWindow;
    const requestedCap =
      typeof options.maxCandidatesPerLookup === "number" &&
      Number.isFinite(options.maxCandidatesPerLookup)
        ? Math.max(1, Math.trunc(options.maxCandidatesPerLookup))
        : DEFAULT_MAX_CANDIDATES_PER_LOOKUP;
    this.maxCandidatesPerLookup = requestedCap;
    const requestedBucket =
      typeof options.maxBlockBucketSize === "number" &&
      Number.isFinite(options.maxBlockBucketSize)
        ? Math.max(1, Math.trunc(options.maxBlockBucketSize))
        : 4_096;
    this.maxBlockBucketSize = requestedBucket;
    this.allowedIdentityKeys = new Set(
      (options.identityKeys ?? DEFAULT_IDENTITY_KEYS).map(normalizeIdentityKey),
    );
    this.legalSuffixes = new Set(
      (options.legalSuffixes ?? LEGAL_SUFFIX_LIST).map((suffix) => normalizeValueText(suffix)),
    );

    const wrapped = entries.map((entity, inputIndex) => ({ entity, inputIndex }));
    const hasTimestamps = wrapped.some(
      (entry) => typeof entry.entity.createdAt === "number" && Number.isFinite(entry.entity.createdAt),
    );
    const ordered = hasTimestamps
      ? [...wrapped].sort((left, right) => {
          const createdLeft = numericOr(left.entity.createdAt, Number.NEGATIVE_INFINITY);
          const createdRight = numericOr(right.entity.createdAt, Number.NEGATIVE_INFINITY);
          if (createdLeft !== createdRight) return createdRight - createdLeft;
          if (left.entity.id !== right.entity.id) {
            return left.entity.id < right.entity.id ? 1 : -1;
          }
          return left.inputIndex - right.inputIndex;
        })
      : wrapped;
    for (const { entity } of ordered) this.addInternal(entity, true);
  }

  get size(): number {
    return this.entities.size;
  }

  get stats(): BoundedAliasIndexStats {
    return {
      size: this.entities.size,
      windowSize: this.windowSize,
      inWindow: this.inWindow.size,
      overflow: this.overflow.size,
      keyCount: this.blocks.size,
    };
  }

  get windowIds(): string[] {
    return this.order.filter((id) => this.inWindow.has(id));
  }

  get overflowIds(): string[] {
    return this.order.filter((id) => this.overflow.has(id));
  }

  has(id: string): boolean {
    return this.entities.has(id);
  }

  get(id: string): C | undefined {
    return this.entities.get(id);
  }

  values(): C[] {
    return this.order
      .map((id) => this.entities.get(id))
      .filter((entity): entity is C => entity !== undefined);
  }

  isOverflow(id: string): boolean {
    return this.overflow.has(id);
  }

  private addInternal(entity: C, fromConstructor: boolean): boolean {
    if (this.entities.has(entity.id)) return false;
    this.entities.set(entity.id, entity);
    this.order.push(entity.id);
    const position = this.order.length - 1;
    if (position < this.windowSize) this.inWindow.add(entity.id);
    else this.overflow.add(entity.id);
    for (const key of this.blockingKeys(entity)) {
      const bucket = this.blocks.get(key);
      if (bucket) bucket.push(entity.id);
      else this.blocks.set(key, [entity.id]);
    }
    // Constructor inserts in ranked newest-first order; public add() appends.
    void fromConstructor;
    return true;
  }

  add(entity: C): boolean {
    return this.addInternal(entity, false);
  }

  addAll(entries: readonly C[]): number {
    let added = 0;
    for (const entity of entries) if (this.add(entity)) added += 1;
    return added;
  }

  /** Deterministic blocking keys for one candidate. */
  blockingKeys(entity: AliasResolvableEntity): string[] {
    const keys = new Set<string>();
    for (const identity of identityEntriesOf(entity, this.allowedIdentityKeys)) {
      keys.add(`identity:${identity.key}:${identity.value}`);
    }
    for (const surface of surfacesOf(entity)) {
      const { normalized, compact, tokens } = surface;
      keys.add(`name:${normalized}`);
      const lengths = new Set<number>(PREFIX_LENGTHS);
      if (compact.length > 0) lengths.add(compact.length);
      for (const length of lengths) {
        if (length > 0 && length <= compact.length) {
          keys.add(`prefix:${length}:${compact.slice(0, length)}`);
        }
      }
      for (const token of tokens) {
        if (token.length >= 2) keys.add(`token:${token}`);
      }
      for (let length = 1; length <= tokens.length; length += 1) {
        const tokenPrefix = tokens.slice(0, length).join(" ");
        keys.add(`tokseq:${length}:${tokenPrefix}`);
        const skeleton = consonantSkeleton(tokenPrefix);
        if (skeleton.length > 0) keys.add(`skelseq:${length}:${skeleton}`);
      }
      const fullSkeleton = consonantSkeleton(normalized);
      if (fullSkeleton.length > 0) keys.add(`skeleton:${fullSkeleton}`);
      const acronym = acronymOfTokens(tokens);
      if (acronym) keys.add(`acronym:${acronym}`);
      const core = stripLegalSuffix(tokens, surface.rawTokens, this.legalSuffixes);
      if (core.tokens.length > 0) keys.add(`core:${core.tokens.join(" ")}`);
    }
    return [...keys].sort();
  }

  lookup(entity: AliasResolvableEntity, excludeId?: string): AliasIndexLookupResult {
    type MutableHit = { keyHits: number; blockScore: number; scoreSum: number };
    const hits = new Map<string, MutableHit>();
    for (const key of this.blockingKeys(entity)) {
      const bucket = this.blocks.get(key);
      if (!bucket) continue;
      if (bucket.length > this.maxBlockBucketSize) continue;
      const weight = blockKeyWeight(key);
      for (const id of bucket) {
        if (id === excludeId) continue;
        const current = hits.get(id);
        if (current) {
          current.keyHits += 1;
          current.scoreSum += weight;
          if (weight > current.blockScore) current.blockScore = weight;
        } else {
          hits.set(id, { keyHits: 1, blockScore: weight, scoreSum: weight });
        }
      }
    }
    const candidates: AliasIndexCandidateHit[] = [...hits.entries()].map(([id, hit]) => ({
      id,
      keyHits: hit.keyHits,
      blockScore: hit.blockScore,
      inWindow: this.inWindow.has(id),
      fromOverflow: this.overflow.has(id),
    }));
    const withScore = candidates.map((candidate) => ({
      candidate,
      scoreSum: hits.get(candidate.id)?.scoreSum ?? 0,
    }));
    withScore.sort((left, right) => {
      const a = left.candidate;
      const b = right.candidate;
      if (b.blockScore !== a.blockScore) return b.blockScore - a.blockScore;
      if (right.scoreSum !== left.scoreSum) return right.scoreSum - left.scoreSum;
      if (b.keyHits !== a.keyHits) return b.keyHits - a.keyHits;
      const preference = compareCanonicalPreference(
        this.entities.get(a.id),
        this.entities.get(b.id),
      );
      if (preference !== 0) return preference;
      return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
    });
    const sorted = withScore.map((entry) => entry.candidate);
    const truncated = sorted.length > this.maxCandidatesPerLookup;
    const capped = truncated ? sorted.slice(0, this.maxCandidatesPerLookup) : sorted;
    return {
      candidateIds: capped.map((candidate) => candidate.id),
      candidates: capped,
      totalBlockedCandidates: sorted.length,
      truncated,
    };
  }

  lookupIds(entity: AliasResolvableEntity, excludeId?: string): string[] {
    return this.lookup(entity, excludeId).candidateIds;
  }
}

export function buildBoundedAliasIndex<C extends AliasResolvableEntity>(
  entries: readonly C[] = [],
  options: BoundedAliasIndexOptions = {},
): BoundedAliasIndex<C> {
  return new BoundedAliasIndex(entries, options);
}

// ---------------------------------------------------------------------------
// 5b. Query-time deterministic alias / acronym / parenthetical equivalences
// ---------------------------------------------------------------------------

/** One deterministic alias ↔ canonical surface equivalence. */
export interface DeterministicAliasPair {
  alias: string;
  canonical: string;
}

/** Strip a trailing English possessive (`ACME's` → `ACME`). */
export function stripPossessiveSuffix(surface: string): string {
  const trimmed = surface.trim();
  if (trimmed.length === 0) return trimmed;
  return trimmed.replace(/(?:['’]s|['’])$/u, "").trim();
}

/** Word tokens of a canonical name (letters / digits separated at punctuation). */
function aliasNameTokens(name: string): string[] {
  return name
    .normalize("NFC")
    .split(/[^\p{L}\p{N}]+/u)
    .filter((token) => token.length > 0);
}

const ALIAS_INITIAL_CONNECTORS: ReadonlySet<string> = new Set([
  "a", "an", "and", "at", "by", "de", "del", "der", "die", "das", "du", "e",
  "el", "for", "im", "in", "la", "le", "of", "on", "or", "the", "to", "und",
  "van", "von", "y", "zu", "zum", "zur", "&",
]);

/**
 * Deterministic acronym/initialism test with numeric-suffix support.
 *
 * Besides the classic content-initials rule (`ACME` → `Acme Research
 * Institute`) this accepts alphanumeric short forms (`N2` → `NOVA-2`, `ISO-3`
 * → `International Standards Office 3`, `NL7` → `Northwind Lab 7`) and a
 * trailing-digit form whose canonical entity lacks the final standalone number
 * (`NL7` → `Northwind Lab`, so the caller can synthesise `Northwind Lab 7`).
 * Pure string work.
 */
export function acronymAliasMatches(surface: string, canonical: string): boolean {
  const cleaned = stripPossessiveSuffix(surface).trim();
  if (cleaned.length === 0) return false;
  const upper = cleaned
    .normalize("NFC")
    .replace(/[^\p{L}\p{N}]/gu, "")
    .toUpperCase();
  if (upper.length < 2 || upper.length > 10) return false;
  if (!/\p{L}/u.test(upper)) return false;
  const tokens = aliasNameTokens(canonical);
  if (tokens.length < 2) return false;
  const initialOf = (token: string): string => {
    const normalized = token.normalize("NFC");
    return (normalized[0] ?? "").toUpperCase();
  };
  const allInitials = tokens.map(initialOf).join("");
  if (upper === allInitials) return true;
  const contentInitials = tokens
    .filter((token) => !ALIAS_INITIAL_CONNECTORS.has(token.toLowerCase()))
    .map(initialOf)
    .join("");
  if (contentInitials.length >= 2 && upper === contentInitials) return true;
  // Trailing numeric qualifier missing from the canonical entity name
  // (`NL7` against `Northwind Lab`): digits-only suffix after the initials.
  if (
    allInitials.length >= 2 &&
    upper.startsWith(allInitials) &&
    /^\d+$/u.test(upper.slice(allInitials.length))
  ) {
    return true;
  }
  return false;
}

const EXPLICIT_ALIAS_NAME =
  "[A-Z][\\p{L}\\p{N}&.'’-]*(?:\\s+(?:[A-Z0-9][\\p{L}\\p{N}&.'’-]*|of|the|and|for|de|der|la|le|van|von|&)){0,7}";
const EXPLICIT_ALIAS_SHORT = "[A-Z][A-Z0-9&'-]{1,9}";
const PARENTHETICAL_ALIAS_RE = new RegExp(
  `(${EXPLICIT_ALIAS_NAME})\\s*\\(\\s*(${EXPLICIT_ALIAS_SHORT})\\s*\\)`,
  "gu",
);
const AKA_FORWARD_RE = new RegExp(
  `\\b(${EXPLICIT_ALIAS_SHORT})\\s*,\\s*(?:also\\s+known\\s+as|a\\.?k\\.?a\\.?)\\s+(${EXPLICIT_ALIAS_NAME})`,
  "gu",
);
const AKA_REVERSE_RE = new RegExp(
  `(${EXPLICIT_ALIAS_NAME})\\s*,?\\s*(?:also\\s+known\\s+as|known\\s+as|known\\s+(?:to\\s+[\\p{L}]+(?:\\s+[\\p{L}]+){0,2}\\s+)?as|a\\.?k\\.?a\\.?)\\s+(${EXPLICIT_ALIAS_SHORT})\\b`,
  "gu",
);

function trimCanonicalArticle(name: string): string {
  const trimmed = name.trim().replace(/^(?:the|a|an)\s+/iu, "");
  return trimmed.length >= 2 ? trimmed : name.trim();
}

/**
 * Extract deterministic explicit alias pairs from one text:
 *  - `"Full Name (ACR)"` parenthetical definitions;
 *  - `"ACR, also known as Full Name"` / `"Full Name, also known as ACR"` /
 *    `"Full Name, known to members as ACR"` constructions.
 *
 * Every candidate pair is validated by {@link acronymAliasMatches}, deduped
 * and sorted deterministically. Never guesses without an acronym witness.
 */
export function extractDeterministicAliasPairs(
  text: string,
): DeterministicAliasPair[] {
  if (typeof text !== "string" || text.length < 6) return [];
  const found = new Map<string, DeterministicAliasPair>();
  const add = (aliasRaw: string, canonicalRaw: string): void => {
    const alias = stripPossessiveSuffix(aliasRaw).trim();
    const canonical = trimCanonicalArticle(canonicalRaw);
    if (alias.length < 2 || canonical.length < 2) return;
    if (normalizeValueText(alias) === normalizeValueText(canonical)) return;
    if (!acronymAliasMatches(alias, canonical)) return;
    const key = `${alias.toUpperCase()}\u0000${canonical.toLowerCase()}`;
    if (!found.has(key)) found.set(key, { alias, canonical });
  };
  for (const match of text.matchAll(PARENTHETICAL_ALIAS_RE)) {
    add(match[2] ?? "", match[1] ?? "");
  }
  for (const match of text.matchAll(AKA_FORWARD_RE)) {
    add(match[1] ?? "", match[2] ?? "");
  }
  for (const match of text.matchAll(AKA_REVERSE_RE)) {
    add(match[2] ?? "", match[1] ?? "");
  }
  return [...found.values()].sort(
    (left, right) =>
      (left.alias < right.alias ? -1 : left.alias > right.alias ? 1 : 0) ||
      (left.canonical < right.canonical
        ? -1
        : left.canonical > right.canonical
          ? 1
          : 0),
  );
}

/**
 * Derive deterministic acronym pairs among a scope's known entity names.
 *
 * A short all-caps/alphanumeric entity (`NL7`, `CR`, `NOVA-2`) pairs with
 * the unique multi-word entity whose initials it abbreviates. When the short
 * form carries a trailing number the canonical entity name lacks (`NL7` vs
 * `Northwind Lab`), the synthesised canonical surface (`Northwind Lab 7`) is
 * added.
 * Ambiguous short forms fail closed.
 */
export function deriveEntityAcronymPairs(
  names: readonly string[],
): DeterministicAliasPair[] {
  const cleaned = [...new Set(names.map((name) => name.trim()).filter((name) => name.length >= 2))];
  const multiWord = cleaned.filter((name) => aliasNameTokens(name).length >= 2);
  const shortForms = cleaned.filter((name) => {
    const compact = name.replace(/[^\p{L}\p{N}]/gu, "");
    return (
      compact.length >= 2 &&
      compact.length <= 10 &&
      /^[A-Z0-9]+$/u.test(compact) &&
      /\p{L}/u.test(compact) &&
      aliasNameTokens(name).length <= 1
    );
  });
  const pairs: DeterministicAliasPair[] = [];
  const seen = new Set<string>();
  const add = (alias: string, canonical: string): void => {
    const key = `${alias.toUpperCase()}\u0000${canonical.toLowerCase()}`;
    if (seen.has(key)) return;
    seen.add(key);
    pairs.push({ alias, canonical });
  };
  for (const short of shortForms) {
    const matches = multiWord.filter((full) => acronymAliasMatches(short, full));
    const unique = [...new Set(matches.map((name) => name.toLowerCase()))];
    if (unique.length !== 1) continue;
    const canonical = matches.find((name) => name.toLowerCase() === unique[0]) as string;
    const upper = short.replace(/[^\p{L}\p{N}]/gu, "").toUpperCase();
    const initials = aliasNameTokens(canonical).map((token) => (token[0] ?? "").toUpperCase()).join("");
    let display = canonical;
    if (
      upper.startsWith(initials) &&
      /^\d+$/u.test(upper.slice(initials.length)) &&
      !aliasNameTokens(canonical).some((token) => /^\d+$/u.test(token))
    ) {
      display = `${canonical} ${upper.slice(initials.length)}`;
    }
    add(short, display);
    add(display, short);
  }
  return pairs.sort(
    (left, right) =>
      (left.alias < right.alias ? -1 : left.alias > right.alias ? 1 : 0) ||
      (left.canonical < right.canonical
        ? -1
        : left.canonical > right.canonical
          ? 1
          : 0),
  );
}

// ---------------------------------------------------------------------------
// 6. Indexed conservative resolution + provenance
// ---------------------------------------------------------------------------

export interface ConservativeAliasResolutionOptions extends AliasMatchOptions {
  windowSize?: number;
  maxCandidatesPerLookup?: number;
  /** Reusable prebuilt index; when absent, `existing` seeds a fresh index. */
  index?: BoundedAliasIndex;
}

export interface AliasMergeDecision {
  incomingId: string;
  existingId: string;
  winnerId: string;
  loserId: string;
  canonicalId: string;
  aliasId: string;
  channel: AliasMatchChannel;
  score: number;
  matchedValue: string;
  identityKey?: string;
  editDistance?: number;
  winnerReason: CanonicalWinnerReason;
  aliasRedirect: {
    aliasId: string;
    canonicalId: string;
    aliasName: string;
    canonicalName: string;
  };
}

export interface ConservativeAliasAmbiguousPair {
  incomingId: string;
  candidateIds: string[];
  score: number;
  reasons: string[];
}

export interface ConservativeAliasResolutionStats {
  incomingCount: number;
  existingCount: number;
  indexedCount: number;
  overflowIndexedCount: number;
  candidateLookups: number;
  candidatesExamined: number;
  matched: number;
  ambiguous: number;
  unmatched: number;
}

export interface ConservativeAliasResolutionResult {
  merges: AliasMergeDecision[];
  ambiguousPairs: ConservativeAliasAmbiguousPair[];
  unmatched: string[];
  provenance: AliasProvenanceSnapshot;
  stats: ConservativeAliasResolutionStats;
}

export function resolveConservativeAliasOrTypos(
  incoming: readonly AliasResolvableEntity[],
  existing: readonly AliasResolvableEntity[],
  options: ConservativeAliasResolutionOptions = {},
): ConservativeAliasResolutionResult {
  const index =
    options.index ??
    new BoundedAliasIndex(existing, {
      windowSize: options.windowSize,
      maxCandidatesPerLookup: options.maxCandidatesPerLookup,
      identityKeys: options.identityKeys,
      legalSuffixes: options.legalSuffixes,
    });
  if (options.index) {
    for (const entity of existing) {
      if (!index.has(entity.id)) index.add(entity as AliasResolvableEntity);
    }
  }
  const existingById = new Map<string, AliasResolvableEntity>();
  for (const entity of existing) existingById.set(entity.id, entity);
  for (const entity of index.values()) {
    if (!existingById.has(entity.id)) existingById.set(entity.id, entity);
  }

  const merges: AliasMergeDecision[] = [];
  const ambiguousPairs: ConservativeAliasAmbiguousPair[] = [];
  const unmatched: string[] = [];
  const ledger = new AliasRedirectLedger();
  const seenIncoming = new Set<string>();
  let candidateLookups = 0;
  let candidatesExamined = 0;

  for (const entity of incoming) {
    if (seenIncoming.has(entity.id)) continue;
    seenIncoming.add(entity.id);
    const lookup = index.lookup(entity, entity.id);
    candidateLookups += 1;
    const matched: Array<{ existingId: string; other: AliasResolvableEntity; match: AliasMatchResult }> =
      [];
    for (const existingId of lookup.candidateIds) {
      const other = index.get(existingId) ?? existingById.get(existingId);
      if (!other) continue;
      candidatesExamined += 1;
      const match = matchConservativeAliasOrTypo(other, entity, options);
      if (match.matched) matched.push({ existingId, other, match });
    }
    if (matched.length === 0) {
      unmatched.push(entity.id);
      continue;
    }
    matched.sort((left, right) => {
      if (right.match.score !== left.match.score) return right.match.score - left.match.score;
      const preference = compareCanonicalPreference(left.other, right.other);
      if (preference !== 0) return preference;
      return left.existingId < right.existingId ? -1 : left.existingId > right.existingId ? 1 : 0;
    });
    const top = matched[0] as { existingId: string; other: AliasResolvableEntity; match: AliasMatchResult };
    const second = matched[1];
    if (second && Math.abs(second.match.score - top.match.score) < 1e-9) {
      ambiguousPairs.push({
        incomingId: entity.id,
        candidateIds: matched
          .filter((entry) => Math.abs(entry.match.score - top.match.score) < 1e-9)
          .map((entry) => entry.existingId)
          .sort(),
        score: top.match.score,
        reasons: ["multiple_alias_winners"],
      });
      continue;
    }
    const decision = selectCanonicalMergeWinner(top.other, entity);
    const record = ledger.recordDecision(decision, top.match);
    merges.push({
      incomingId: entity.id,
      existingId: top.existingId,
      winnerId: decision.winnerId,
      loserId: decision.loserId,
      canonicalId: decision.canonicalId,
      aliasId: decision.aliasId,
      channel: top.match.channel ?? "exact_name",
      score: top.match.score,
      matchedValue: top.match.matchedValue,
      ...(top.match.identityKey !== undefined ? { identityKey: top.match.identityKey } : {}),
      ...(top.match.editDistance !== undefined ? { editDistance: top.match.editDistance } : {}),
      winnerReason: decision.reason,
      aliasRedirect: {
        aliasId: record.aliasId,
        canonicalId: record.canonicalId,
        aliasName: record.aliasName,
        canonicalName: record.canonicalName,
      },
    });
  }

  return {
    merges,
    ambiguousPairs,
    unmatched,
    provenance: ledger.snapshot(),
    stats: {
      incomingCount: incoming.length,
      existingCount: existing.length,
      indexedCount: index.size,
      overflowIndexedCount: index.stats.overflow,
      candidateLookups,
      candidatesExamined,
      matched: merges.length,
      ambiguous: ambiguousPairs.length,
      unmatched: unmatched.length,
    },
  };
}

/** Convenience alias for callers wiring the conservative alias channel. */
export function resolveEntityCandidatesWithAliasResolution(
  incoming: readonly AliasResolvableEntity[],
  existing: readonly AliasResolvableEntity[],
  options: ConservativeAliasResolutionOptions = {},
): ConservativeAliasResolutionResult {
  return resolveConservativeAliasOrTypos(incoming, existing, options);
}

// ---------------------------------------------------------------------------
// Wave 105 — scoped, time-valid, evidence-rooted alias bridges
// ---------------------------------------------------------------------------

export type AliasBridgeLifecycle = "active" | "withdrawn" | "retracted" | "reopened";

export interface AliasBridgeEvidenceRef {
  bridgeId: string;
  bridgeScopeId: string;
  evidenceId: string;
  evidenceScopeId: string;
  evidenceRevision?: string;
}

export interface AliasBridge {
  id: string;
  scopeId: string;
  canonicalScopeId?: string;
  alias: string;
  canonicalId: string;
  canonicalName?: string;
  evidenceId: string;
  evidenceScopeId?: string;
  evidenceRevision?: string;
  validFrom?: number;
  validTo?: number;
  lifecycle: AliasBridgeLifecycle;
  reopenedAt?: number;
  revision?: number | string;
}

export interface ScopedAliasResolutionCandidate {
  canonicalId: string;
  canonicalName?: string;
  bridgeEvidence: AliasBridgeEvidenceRef[];
}

export interface ScopedAliasResolution {
  outcome: "expanded" | "unresolved" | "clarify";
  originalSpelling: string;
  aliasSurface: string;
  canonicalId?: string;
  canonicalName?: string;
  scopeId: string;
  bridgeEvidence: AliasBridgeEvidenceRef[];
  candidates: ScopedAliasResolutionCandidate[];
  clarificationQuestion?: string;
  failClosed: boolean;
}

export interface ScopedAliasBridgeInput {
  surface: string;
  scopeId: string;
  bridges: readonly AliasBridge[];
  clock?: number;
  now?: number;
  liveEvidenceIds?: ReadonlySet<string>;
  liveEvidence?: ReadonlyMap<string, { scopeId?: string; revision?: string }>;
}

function bridgeEvidenceRef(bridge: AliasBridge): AliasBridgeEvidenceRef {
  return {
    bridgeId: bridge.id,
    bridgeScopeId: bridge.scopeId,
    evidenceId: bridge.evidenceId,
    evidenceScopeId: bridge.evidenceScopeId ?? bridge.scopeId,
    ...(bridge.evidenceRevision !== undefined
      ? { evidenceRevision: String(bridge.evidenceRevision) }
      : {}),
  };
}

function bridgeUsable(
  bridge: AliasBridge,
  scopeId: string,
  clock: number,
  input: ScopedAliasBridgeInput,
): boolean {
  if (bridge.scopeId !== scopeId) return false;
  if ((bridge.canonicalScopeId ?? bridge.scopeId) !== scopeId) return false;
  if ((bridge.evidenceScopeId ?? bridge.scopeId) !== scopeId) return false;
  if (bridge.lifecycle === "withdrawn" || bridge.lifecycle === "retracted") return false;
  if (bridge.lifecycle === "reopened") {
    const revisionNumber = typeof bridge.revision === "number" ? bridge.revision : Number(bridge.revision ?? 0);
    if (!Number.isFinite(revisionNumber) || revisionNumber <= 0) return false;
    if (bridge.reopenedAt === undefined || bridge.reopenedAt > clock) return false;
  }
  if (bridge.validFrom !== undefined && Number.isFinite(bridge.validFrom) && clock < bridge.validFrom) {
    return false;
  }
  if (bridge.validTo !== undefined && Number.isFinite(bridge.validTo) && clock >= bridge.validTo) {
    return false;
  }
  if (input.liveEvidence !== undefined) {
    const live = input.liveEvidence.get(bridge.evidenceId);
    if (live === undefined) return false;
    if (live.scopeId !== undefined && live.scopeId !== scopeId) return false;
  }
  if (input.liveEvidenceIds !== undefined && !input.liveEvidenceIds.has(bridge.evidenceId)) {
    return false;
  }
  return true;
}

export function resolveScopedAliasBridge(input: ScopedAliasBridgeInput): ScopedAliasResolution {
  const originalSpelling = input.surface;
  const normalized = normalizeValueText(stripPossessiveSuffix(input.surface.trim()));
  const clock = input.clock ?? input.now ?? Number.POSITIVE_INFINITY;
  const base: ScopedAliasResolution = {
    outcome: "unresolved",
    originalSpelling,
    aliasSurface: originalSpelling,
    scopeId: input.scopeId,
    bridgeEvidence: [],
    candidates: [],
    failClosed: false,
  };
  if (normalized.length === 0) return base;
  const inScopeMatched = input.bridges.filter(
    (bridge) =>
      bridge.scopeId === input.scopeId &&
      (bridge.canonicalScopeId ?? bridge.scopeId) === input.scopeId &&
      (bridge.evidenceScopeId ?? bridge.scopeId) === input.scopeId &&
      normalizeValueText(stripPossessiveSuffix(bridge.alias.trim())) === normalized,
  );
  if (inScopeMatched.length === 0) return base;
  const usable = inScopeMatched.filter((bridge) => bridgeUsable(bridge, input.scopeId, clock, input));
  const rejected = inScopeMatched.length - usable.length;
  if (usable.length === 0) {
    return { ...base, failClosed: rejected > 0 };
  }
  const byCanonical = new Map<string, ScopedAliasResolutionCandidate>();
  for (const bridge of usable) {
    const existing = byCanonical.get(bridge.canonicalId);
    const ref = bridgeEvidenceRef(bridge);
    if (existing === undefined) {
      byCanonical.set(bridge.canonicalId, {
        canonicalId: bridge.canonicalId,
        ...(bridge.canonicalName !== undefined ? { canonicalName: bridge.canonicalName } : {}),
        bridgeEvidence: [ref],
      });
    } else {
      existing.bridgeEvidence.push(ref);
    }
  }
  const candidates = [...byCanonical.values()].sort((left, right) =>
    left.canonicalId < right.canonicalId ? -1 : left.canonicalId > right.canonicalId ? 1 : 0,
  );
  if (candidates.length > 1) {
    const labels = candidates
      .map((candidate) => candidate.canonicalName ?? candidate.canonicalId)
      .join(", ");
    return {
      ...base,
      outcome: "clarify",
      candidates,
      clarificationQuestion: `Which "${originalSpelling}" do you mean: ${labels}?`,
      failClosed: false,
    };
  }
  const winner = candidates[0]!;
  return {
    ...base,
    outcome: "expanded",
    canonicalId: winner.canonicalId,
    ...(winner.canonicalName !== undefined ? { canonicalName: winner.canonicalName } : {}),
    bridgeEvidence: winner.bridgeEvidence,
    candidates,
    failClosed: rejected > 0 ? false : false,
  };
}

export function hasWithdrawnBridgeForSurface(
  bridges: readonly AliasBridge[],
  surface: string,
  scopeId: string,
  clock: number = Number.POSITIVE_INFINITY,
  liveEvidenceIds?: ReadonlySet<string>,
): boolean {
  const normalized = normalizeValueText(stripPossessiveSuffix(String(surface ?? "").trim()));
  if (normalized.length === 0) return false;
  for (const bridge of bridges) {
    if (bridge.scopeId !== scopeId) continue;
    if (normalizeValueText(stripPossessiveSuffix(bridge.alias.trim())) !== normalized) continue;
    const input: ScopedAliasBridgeInput = {
      surface,
      scopeId,
      bridges,
      clock,
      ...(liveEvidenceIds !== undefined ? { liveEvidenceIds } : {}),
    };
    if (!bridgeUsable(bridge, scopeId, clock, input)) {
      return true;
    }
  }
  return false;
}
