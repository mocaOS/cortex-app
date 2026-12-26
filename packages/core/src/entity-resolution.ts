/**
 * Wave 30 slice L — deterministic entity resolution *ahead* of the LLM.
 *
 * Graphiti Z2's #1 graph-quality complaint is duplicate nodes: the extractor
 * writes "Acme", "Acme Corp" and "ACME Corporation" as three entities and every
 * downstream query fragments across them. The fix is a blocking stage that runs
 * before any alias model is asked anything — cheap deterministic channels
 * first, an LLM only for the genuinely ambiguous residue.
 *
 * Three channels, always in this order:
 *
 * 1. **Identity properties** (`email`, `domain`, `ticker`, `slug`, `github`, …)
 *    compared on normalized values. Two records that share a normalized
 *    domain are the same organization; this is decisive and never guessed.
 * 2. **Exact normalized name / alias** via `normalizeValueText`, which folds
 *    case, diacritics, punctuation and the cross-script homoglyphs that make
 *    "Аcme" (Cyrillic А) a separate node. If *several* distinct existing
 *    entities answer to the same string the pair is escalated to
 *    `ambiguousPairs` instead of silently picking one.
 * 3. **Entropy-gated MinHash/LSH + optional embedding similarity.** Squared
 *    against garbage merges: a name only enters fuzzy matching if it clears a
 *    Shannon-entropy gate (`>= 1.5` bits) *and* is either long enough (`>= 6`
 *    normalized characters) or word-bearing (`>= 2` tokens). That is what keeps
 *    `"v1"`, `"v2"`, `"AA"`, `"111111"` from collapsing into each other while
 *    still catching `"Museum of Crypto Arts"` → `"Museum of Crypto Art"`.
 *    Only *compatible* kinds may auto-merge, and at most one existing entity
 *    may win that auto-merge; a kind collision or a multi-winner tie is
 *    escalated to `ambiguousPairs` (reasons `kind_incompatible` /
 *    `multiple_lsh_winners`) instead of being picked by input order. An
 *    unrecognized kind (`"planet"`) is never assumed compatible with a
 *    different one (`"person"`).
 *
 * Every number here is a pure function of the input: 32 *fixed* integer hash
 * permutations (built once from a constant xorshift seed), no
 * `Math.random()`, no clock, no sockets, no model. A benchmark replay produces
 * byte-identical output on any machine.
 */

import { normalizeValueText } from "./crypto.ts";
import {
  BoundedAliasIndex,
  damerauLevenshteinDistance,
  matchConservativeAliasOrTypo,
  type AliasMatchChannel,
  type AliasResolvableEntity,
} from "./p60-alias-resolution.ts";

// ---------------------------------------------------------------------------
// 1. Shannon entropy and the fuzzy-eligibility gate
// ---------------------------------------------------------------------------

/** Minimum base-2 entropy for a name to enter fuzzy matching. */
export const MIN_FUZZY_ENTROPY_BITS = 1.5;
/** Minimum normalized length that makes repeated characters improbable. */
export const MIN_FUZZY_LENGTH = 6;
/** Two or more word tokens are distinctive even when short. */
export const MIN_FUZZY_TOKENS = 2;

/**
 * Exact base-2 Shannon entropy of the normalized characters of `text`.
 *
 * Whitespace is dropped first: it is an artefact of tokenization, not
 * information, and keeping it would let `"a a a a"` clear the gate on space
 * variety alone. Characters are folded through `normalizeValueText`, so
 * `"111111"` is measured as `"llllll"` (homoglyph folding of `1` → `l`) and
 * scores 0 — exactly the garbage-merge shape the gate exists to reject.
 */
export function shannonEntropy(text: string): number {
  if (typeof text !== "string") throw new TypeError("shannonEntropy: expected string");
  return entropyOfCompact(compactNormalized(normalizeValueText(text)));
}

function entropyOfCompact(compact: string): number {
  const total = compact.length;
  if (total === 0) return 0;

  // Fast path: normalized Latin text is ASCII, and a 128-slot count array is
  // several times faster than a `Map` while summing in the same code-point
  // order — so the float result is bit-identical to the general path.
  let ascii = true;
  for (let index = 0; index < total; index += 1) {
    if (compact.charCodeAt(index) > 0x7e) {
      ascii = false;
      break;
    }
  }

  let entropy = 0;
  if (ascii) {
    const counts = new Int32Array(0x7f);
    for (let index = 0; index < total; index += 1) {
      const code = compact.charCodeAt(index);
      counts[code] = (counts[code] ?? 0) + 1;
    }
    for (let code = 0; code < counts.length; code += 1) {
      const count = counts[code] ?? 0;
      if (count === 0) continue;
      const probability = count / total;
      entropy -= probability * Math.log2(probability);
    }
  } else {
    const counts = new Map<string, number>();
    for (const char of compact) {
      counts.set(char, (counts.get(char) ?? 0) + 1);
    }
    for (const char of [...counts.keys()].sort()) {
      const probability = (counts.get(char) ?? 0) / total;
      entropy -= probability * Math.log2(probability);
    }
  }
  // `-0` is a real float; normalise it so equality checks and snapshots agree.
  return entropy === 0 ? 0 : entropy;
}

/**
 * `true` when `name` is distinctive enough to be compared fuzzily.
 *
 * Requires `shannonEntropy(name) >= 1.5` **and** (`normalized.length >= 6` or
 * `tokens >= 2`). Short codes (`"v1"`, `"v2"`, `"A1"`), low-variety strings
 * (`"aaaaaa"`, `"111111"`) and single short tokens (`"AA"`) all fail.
 */
export function isFuzzyEligible(name: string): boolean {
  if (typeof name !== "string") return false;
  const normalized = normalizeValueText(name);
  return isEligibleCompact(normalized, compactNormalized(normalized));
}

function isEligibleCompact(normalized: string, compact: string): boolean {
  if (compact.length === 0) return false;
  if (entropyOfCompact(compact) < MIN_FUZZY_ENTROPY_BITS) return false;
  if (normalized.length >= MIN_FUZZY_LENGTH) return true;
  const tokens = normalized.split(" ").filter((token) => token.length > 0);
  return tokens.length >= MIN_FUZZY_TOKENS;
}

// ---------------------------------------------------------------------------
// 2. Deterministic MinHash + LSH
// ---------------------------------------------------------------------------

/** Character shingle width. */
export const SHINGLE_SIZE = 3;
/** 32 permutations → ~0.03 Jaccard error. */
export const MINHASH_PERMUTATIONS = 32;
/** 4 bands × 8 rows: `1 - (1 - J⁸)⁴ ≈ 0.895` at `J = 0.9`, `≈ 0.982` at `J = 0.945`. */
export const LSH_BAND_COUNT = 4;
/** Rows per band (`32 / 4`). */
export const LSH_ROWS_PER_BAND = MINHASH_PERMUTATIONS / LSH_BAND_COUNT;
/**
 * Whole-word features only make sense for multi-word names, and only for
 * tokens long enough to carry information. Letting `"of"` or a 3-char token in
 * would lower the similarity of a plural variant (`arts`/`art`) below the
 * auto-merge threshold while adding no discriminative power — those tokens are
 * already fully represented by their character shingles.
 */
const MIN_TOKEN_FEATURE_LENGTH = 5;

const TOKEN_PATTERN = /[\p{L}\p{N}]+/gu;

function compactNormalized(normalized: string): string {
  return normalized.replace(/\s+/g, "");
}

function shinglesOfCompact(compact: string, width: number): Set<string> {
  const shingles = new Set<string>();
  if (compact.length === 0) return shingles;
  if (compact.length <= width) {
    shingles.add(compact);
    return shingles;
  }
  for (let index = 0; index + width <= compact.length; index += 1) {
    shingles.add(compact.slice(index, index + width));
  }
  return shingles;
}

/**
 * Features of an already-normalized name. One normalization feeds the shingle
 * set, the token set and (through the set) the MinHash signature, which is what
 * keeps blocking 1,000 entities inside a few tens of milliseconds.
 */
function featuresOfCompact(normalized: string, compact: string): Set<string> {
  const features = shinglesOfCompact(compact, SHINGLE_SIZE);
  const tokens = normalized.match(TOKEN_PATTERN) ?? [];
  if (tokens.length >= 2) {
    for (const token of tokens) {
      if (token.length >= MIN_TOKEN_FEATURE_LENGTH) features.add(`w:${token}`);
    }
  }
  return features;
}

/**
 * Unique, sorted 3-character shingles over the normalized compacted text.
 * Word boundaries are deliberately *not* preserved: the cross-word shingles
 * are what make a plural/typo variant stay above 0.9.
 */
export function characterShingles(text: string, size: number = SHINGLE_SIZE): string[] {
  if (typeof text !== "string") throw new TypeError("characterShingles: expected string");
  const width = Number.isFinite(size) ? Math.max(1, Math.trunc(size)) : SHINGLE_SIZE;
  const compact = compactText(text);
  return [...shinglesOfCompact(compact, width)].sort();
}

function compactText(text: string): string {
  return compactNormalized(normalizeValueText(text));
}

/**
 * Feature set used by both MinHash and exact Jaccard: character shingles plus,
 * for multi-word names, the distinctive word tokens. Token features give
 * word-order invariance ("Crypto Art Museum" still shares `w:crypto`,
 * `w:museum`) without diluting near-identical names.
 */
export function entityNameFeatures(name: string): string[] {
  if (typeof name !== "string") throw new TypeError("entityNameFeatures: expected string");
  const normalized = normalizeValueText(name);
  return [...featuresOfCompact(normalized, compactNormalized(normalized))].sort();
}

function jaccardOfSets(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 && b.size === 0) return 1;
  if (a.size === 0 || b.size === 0) return 0;
  const [small, large] = a.size <= b.size ? [a, b] : [b, a];
  let intersection = 0;
  for (const value of small) {
    if (large.has(value)) intersection += 1;
  }
  return intersection / (a.size + b.size - intersection);
}

/** Exact Jaccard similarity of two names over {@link entityNameFeatures}. */
export function jaccardSimilarity(a: string, b: string): number {
  const left = normalizeValueText(a);
  const right = normalizeValueText(b);
  return jaccardOfSets(
    featuresOfCompact(left, compactNormalized(left)),
    featuresOfCompact(right, compactNormalized(right)),
  );
}

/** 32-bit FNV-1a; the only string → integer hash in this file. */
function fnv1a(text: string): number {
  let hash = 0x811c9dc5;
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash >>> 0;
}

/** Integer avalanche (Murmur3 finalizer shape); keeps permutation outputs flat. */
function mix32(input: number): number {
  let hash = input >>> 0;
  hash ^= hash >>> 16;
  hash = Math.imul(hash, 0x7feb352d) >>> 0;
  hash ^= hash >>> 15;
  hash = Math.imul(hash, 0x846ca68b) >>> 0;
  hash ^= hash >>> 16;
  return hash >>> 0;
}

function xorshift32(seed: number): number {
  let value = seed >>> 0;
  value ^= (value << 13) >>> 0;
  value ^= value >>> 17;
  value ^= (value << 5) >>> 0;
  return value >>> 0;
}

/**
 * The 32 permutations. Built once at module load from a fixed seed, so every
 * process and every machine derives the same multipliers and addends. Odd
 * multipliers keep the map `x ↦ mul·x + add (mod 2³²)` a bijection.
 */
const MINHASH_PERMUTATION_SEEDS: ReadonlyArray<{ mul: number; add: number }> = (() => {
  const seeds: Array<{ mul: number; add: number }> = [];
  let state = 0x9e3779b9;
  for (let index = 0; index < MINHASH_PERMUTATIONS; index += 1) {
    state = xorshift32(state);
    const mul = state | 1;
    state = xorshift32(state);
    seeds.push({ mul: mul >>> 0, add: state });
  }
  return seeds;
})();

/**
 * 32-value MinHash signature over {@link entityNameFeatures}.
 *
 * Deterministic: the same name returns the same 32 unsigned 32-bit integers in
 * every run, on every machine. An empty feature set yields all-`0xffffffff`.
 */
export function minHashSignature(name: string): number[] {
  if (typeof name !== "string") throw new TypeError("minHashSignature: expected string");
  const normalized = normalizeValueText(name);
  return Array.from(
    signatureOfFeatures(featuresOfCompact(normalized, compactNormalized(normalized))),
  );
}

const PERMUTATION_MULTIPLIERS: Uint32Array = Uint32Array.from(
  MINHASH_PERMUTATION_SEEDS.map((seed) => seed.mul),
);
const PERMUTATION_ADDENDS: Uint32Array = Uint32Array.from(
  MINHASH_PERMUTATION_SEEDS.map((seed) => seed.add),
);

function signatureOfFeatures(features: Iterable<string>): Uint32Array {
  const signature = new Uint32Array(MINHASH_PERMUTATIONS).fill(0xffffffff);
  for (const feature of features) {
    // One avalanche per *feature*, then a cheap affine family per permutation.
    // `mul` is odd, so each permutation is a bijection on 2³²; running it on an
    // already well-mixed base keeps the minima close to min-wise independent
    // without paying an avalanche 32 times per feature.
    const base = mix32(fnv1a(feature));
    for (let index = 0; index < MINHASH_PERMUTATIONS; index += 1) {
      const hashed =
        (Math.imul(base, PERMUTATION_MULTIPLIERS[index] ?? 1) + (PERMUTATION_ADDENDS[index] ?? 0)) >>>
        0;
      if (hashed < signature[index]!) signature[index] = hashed;
    }
  }
  return signature;
}

/**
 * The 4 LSH band keys of a signature (8 hashes per band).
 *
 * Two signatures share a key only when all eight hashes of that band are
 * identical — the classic banding rule, so the collision probability is
 * `Jaccard⁸` per band and `1 - (1 - J⁸)⁴` overall.
 */
export function lshBands(signature: ArrayLike<number>): string[] {
  if (signature.length < MINHASH_PERMUTATIONS) {
    throw new Error(
      `lshBands: expected >= ${MINHASH_PERMUTATIONS} signature values, got ${signature.length}`,
    );
  }
  const bands: string[] = [];
  for (let band = 0; band < LSH_BAND_COUNT; band += 1) {
    const rows: string[] = [];
    for (let row = 0; row < LSH_ROWS_PER_BAND; row += 1) {
      const value = signature[band * LSH_ROWS_PER_BAND + row] ?? 0;
      rows.push((value >>> 0).toString(16).padStart(8, "0"));
    }
    bands.push(`b${band}:${rows.join("")}`);
  }
  return bands;
}

/**
 * Numeric form of {@link lshBands}, used inside the resolver's hot loop:
 * `band · 2³² + FNV(8 hashes)` fits in a double exactly, so a `Map<number, …>`
 * replaces 4 × 32 hex conversions per entity. Band equality is decided on the
 * same 8 hashes (one 32-bit fold), so the only change is that a collision can
 * add a *candidate* pair — never drop one. Exact Jaccard still decides merges.
 */
function bandKeysOfSignature(signature: ArrayLike<number>): number[] {
  const keys: number[] = [];
  for (let band = 0; band < LSH_BAND_COUNT; band += 1) {
    let hash = 0x811c9dc5;
    for (let row = 0; row < LSH_ROWS_PER_BAND; row += 1) {
      hash ^= signature[band * LSH_ROWS_PER_BAND + row] ?? 0;
      hash = Math.imul(hash, 0x01000193) >>> 0;
    }
    keys.push(band * 0x100000000 + hash);
  }
  return keys;
}

// ---------------------------------------------------------------------------
// 3. Kind compatibility and embedding similarity
// ---------------------------------------------------------------------------

/**
 * Synonym groups. Kinds inside one group are the same *type of thing*
 * (`organization`/`company`/`museum`), so a merge across them is safe. Kinds
 * from different groups (`person` vs `organization`) must never be
 * auto-merged even when the names are identical — that is the "Mercury"
 * problem, and it is escalated for adjudication instead.
 */
const KIND_GROUPS: readonly (readonly string[])[] = [
  ["person", "people", "human", "individual", "author", "agent", "user", "researcher", "employee"],
  [
    "organization",
    "organisation",
    "org",
    "company",
    "corporation",
    "corp",
    "institution",
    "museum",
    "ngo",
    "startup",
    "vendor",
    "team",
    "group",
    "agency",
    "university",
  ],
  [
    "project",
    "product",
    "software",
    "application",
    "app",
    "service",
    "platform",
    "repo",
    "repository",
    "library",
    "package",
    "model",
    "tool",
  ],
  ["concept", "topic", "theme", "idea", "field", "discipline", "category"],
  ["place", "location", "city", "country", "region", "address", "venue"],
  ["event", "conference", "meetup", "workshop", "release"],
  ["artifact", "document", "paper", "publication", "book", "article", "dataset", "file", "image"],
];

const KIND_GROUP_OF: ReadonlyMap<string, number> = (() => {
  const index = new Map<string, number>();
  KIND_GROUPS.forEach((group, groupIndex) => {
    for (const kind of group) index.set(kind, groupIndex);
  });
  return index;
})();

function normalizeKind(kind: string): string {
  const key = normalizeValueText(kind).replace(/\s+/g, "");
  if (key.length === 0) return "";
  if (KIND_GROUP_OF.has(key)) return key;
  if (key.endsWith("s")) {
    const singular = key.slice(0, -1);
    if (KIND_GROUP_OF.has(singular)) return singular;
  }
  return key;
}

/**
 * Kinds that carry no type information (`"entity"`, `"thing"`, …). Only these
 * are treated like a missing kind; any other unrecognized kind is a *claim*
 * (`"planet"`, `"planetoid"`) and must not be assumed compatible.
 */
const GENERIC_KINDS: ReadonlySet<string> = new Set([
  "entity",
  "thing",
  "unknown",
  "other",
  "item",
  "node",
  "any",
]);

/**
 * `true` when two kinds may describe the same entity.
 *
 * A *missing* (or generic) kind is unknown, not different: callers that omit
 * `kind` opt into comparison. An unrecognized kind is different — it is a
 * positive claim the schema cannot align — so `"planet"` and `"person"` are
 * incompatible even though neither is in {@link KIND_GROUPS}. Silently
 * treating unknown kinds as compatible is how a planet named "Mercury" gets
 * merged with the singer.
 */
export function kindsCompatible(a?: string, b?: string): boolean {
  if (typeof a !== "string" || typeof b !== "string") return true;
  const left = normalizeKind(a);
  const right = normalizeKind(b);
  if (left.length === 0 || right.length === 0) return true;
  if (GENERIC_KINDS.has(left) || GENERIC_KINDS.has(right)) return true;
  if (left === right) return true;
  const leftGroup = KIND_GROUP_OF.get(left);
  const rightGroup = KIND_GROUP_OF.get(right);
  // At least one side is outside the synonym table: compatible only when the
  // normalized strings are equal (handled above), never by omission.
  if (leftGroup === undefined || rightGroup === undefined) return false;
  return leftGroup === rightGroup;
}

/** Cosine similarity; `0` for mismatched dimensions or a zero vector. */
export function cosineSimilarity(a: ArrayLike<number>, b: ArrayLike<number>): number {
  if (!a || !b) return 0;
  if (a.length === 0 || a.length !== b.length) return 0;
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let index = 0; index < a.length; index += 1) {
    const left = a[index] ?? 0;
    const right = b[index] ?? 0;
    dot += left * right;
    normA += left * left;
    normB += right * right;
  }
  if (normA === 0 || normB === 0) return 0;
  const cosine = dot / (Math.sqrt(normA) * Math.sqrt(normB));
  if (!Number.isFinite(cosine)) return 0;
  return Math.max(-1, Math.min(1, cosine));
}

// ---------------------------------------------------------------------------
// 4. Candidate model
// ---------------------------------------------------------------------------

/** One entity offered to the resolver, incoming or already stored. */
export interface EntityCandidate {
  /** Stable id. Two candidates with the same id are the same node. */
  id: string;
  /** Display name; the primary fuzzy signal. */
  name: string;
  /** Optional type (`person`, `organization`, `project`, …). */
  kind?: string;
  /** Alternative surface forms, matched exactly after normalization. */
  aliases?: readonly string[];
  /** Values that identify the entity globally (`domain`, `email`, `ticker`, …). */
  identityProperties?: Record<string, string>;
  /** Optional embedding; enables the semantic channel. */
  embedding?: Float32Array | readonly number[];
}

/** Identity properties that participate in exact blocking. */
export const DEFAULT_IDENTITY_KEYS: readonly string[] = [
  "email",
  "domain",
  "ticker",
  "slug",
  "github",
  "handle",
  "orcid",
  "doi",
  "isbn",
  "url",
];

export const DEFAULT_LSH_JACCARD_THRESHOLD = 0.9;
export const DEFAULT_EMBEDDING_COSINE_THRESHOLD = 0.88;
export const DEFAULT_AMBIGUOUS_COSINE_FLOOR = 0.76;
export const DEFAULT_AMBIGUOUS_JACCARD_FLOOR = 0.65;
export const DEFAULT_MAX_AMBIGUOUS_PER_INCOMING = 3;

export interface EntityResolutionOptions {
  /** Window for the overflow-safe conservative alias index. Default `5000`. */
  aliasWindowSize?: number;
  /** Deterministic cap on alias candidates per lookup. Default `256`. */
  maxAliasCandidatesPerLookup?: number;
  /** Disable the conservative alias/typo fallback channel (default enabled). */
  conservativeAliases?: boolean;
  /** Jaccard at or above which a pair merges without an LLM. Default `0.9`. */
  lshJaccardThreshold?: number;
  /**
   * Cosine that marks an ambiguous pair as a *strong* semantic signal
   * (`strongEmbedding: true`) for the adjudicator's ranking. Every
   * embedding-only pair at or above `ambiguousCosineFloor` is surfaced, never
   * dropped in the gap below this threshold. Default `0.88`.
   */
  embeddingCosineThreshold?: number;
  /** Lowest cosine worth surfacing for adjudication. Default `0.76`. */
  ambiguousCosineFloor?: number;
  /** Lowest Jaccard worth surfacing for adjudication. Default `0.65`. */
  ambiguousJaccardFloor?: number;
  /**
   * Ambiguous pairs kept per incoming entity, best first. Applies to every
   * channel, including identity-property collisions. Default `3`; non-finite
   * values fall back to the default and negatives mean "keep none".
   */
  maxAmbiguousPerIncoming?: number;
  /** Overrides {@link DEFAULT_IDENTITY_KEYS}. */
  identityKeys?: readonly string[];
  /**
   * Maximum number of sign-bit nearest existing embeddings passed to the exact
   * Float32 cosine stage per incoming entity. This is the knob that replaces
   * the old O(n²) embedding scan: the binary shortlist is O(n · words) per
   * query and bounded to `K` exact cosines. Default
   * {@link DEFAULT_VECTOR_SHORTLIST_SIZE} (`32`).
   */
  vectorShortlistSize?: number;
}

export type ExactMatchChannel = "identity_property" | "exact_name";

export type AmbiguousReason =
  | "ambiguous_exact_name"
  | "ambiguous_identity_property"
  | "kind_incompatible"
  | "moderate_jaccard"
  | "embedding_similarity"
  | "multiple_lsh_winners"
  | "multiple_alias_winners";

/** A deterministic merge: one incoming id ↦ one existing id. */
export interface ExactMatch {
  incomingId: string;
  existingId: string;
  channel: ExactMatchChannel;
  /** Identity key that matched, when `channel` is `"identity_property"`. */
  identityKey?: string;
  /** The shared normalized value (`domain=acme.example`, `acme corp`, …). */
  matchedValue: string;
}

/**
 * A fuzzy merge backed by exact Jaccard above `lshJaccardThreshold`.
 *
 * At most one auto-merge is emitted per incoming entity; when several existing
 * entities clear the threshold the tie is escalated as `ambiguousPairs`
 * (`multiple_lsh_winners`) instead of being resolved by input order.
 */
export interface LshAutoMerge {
  incomingId: string;
  existingId: string;
  jaccard: number;
  /** How many of the 4 LSH bands the two signatures shared. */
  sharedBands: number;
  /** Conservative alias channel when the merge came from the alias fallback. */
  aliasChannel?: AliasMatchChannel;
  /** Conservative alias match score when `aliasChannel` is present. */
  aliasScore?: number;
}

/**
 * A deterministic conservative alias/typo merge from the Wave 60 fallback
 * channel (`matchConservativeAliasOrTypo`). Kept separate from
 * {@link LshAutoMerge} so pre-alias callers that inspect LSH merges keep the
 * exact historic shape while the alias channel remains auditable.
 */
export interface AliasAutoMerge {
  incomingId: string;
  existingId: string;
  channel: AliasMatchChannel;
  score: number;
  matchedValue: string;
  identityKey?: string;
  editDistance?: number;
}

/** A pair the deterministic channels cannot settle; ask an LLM or a human. */
export interface AmbiguousPair {
  incomingId: string;
  existingId: string;
  /** Ranking score in `[0, 1]`: the strongest single signal. */
  score: number;
  jaccard?: number;
  cosine?: number;
  /**
   * `true` when the embedding cosine clears `embeddingCosineThreshold`
   * (default `0.88`) — a strong semantic signal for the adjudicator, never a
   * merge on its own.
   */
  strongEmbedding?: boolean;
  reasons: AmbiguousReason[];
}

export interface EntityResolutionStats {
  incomingCount: number;
  existingCount: number;
  exactMatches: number;
  lshAutoMerges: number;
  aliasMerges: number;
  aliasLookups: number;
  ambiguousPairs: number;
  novelEntities: number;
  /** Existing entities that cleared the entropy gate and entered the LSH index. */
  fuzzyEligibleExisting: number;
  identityComparisons: number;
  nameComparisons: number;
  lshComparisons: number;
  jaccardComparisons: number;
  embeddingComparisons: number;
  /** Blocking index builds performed by this resolution (`1` normally, `0` with a reused index). */
  indexRebuilds: number;
  /** Distinct candidate pairs surfaced by the blocking channels for decisioning. */
  candidatesProcessed: number;
  /** Exact Float32 cosine evaluations performed after the binary vector shortlist. */
  cosineEvaluations: number;
}

export interface EntityResolutionResult {
  exactMatches: ExactMatch[];
  lshAutoMerges: LshAutoMerge[];
  aliasMerges: AliasAutoMerge[];
  ambiguousPairs: AmbiguousPair[];
  /**
   * Ids of incoming entities with no deterministic and no ambiguous match.
   *
   * Accounting invariant: every incoming entity id appears in at least one of
   * `exactMatches`, `lshAutoMerges`, `ambiguousPairs` or `novelEntities`. A
   * channel that would emit nothing (for example every ambiguous candidate
   * dropped by `maxAmbiguousPerIncoming: 0`) falls back here instead of
   * silently dropping the entity.
   */
  novelEntities: string[];
  stats: EntityResolutionStats;
}

// ---------------------------------------------------------------------------
// 5. Normalization helpers for the exact channels
// ---------------------------------------------------------------------------

const SIMPLE_IDENTITY_VALUE = /^[a-z0-9][a-z0-9._@-]*$/;
const IDENTITY_ALNUM = /[^a-z0-9]+/g;

/**
 * Canonical identity token.
 *
 * The overwhelming majority of identity values (`acme.example`,
 * `holdings-42`, `alice@example.org`) are already lowercase ASCII, so they take
 * a four-regex path instead of `normalizeValueText`'s NFKC + NFKD + homoglyph
 * fold. That keeps the O(existing) index build cheap while never merging two
 * *different* values: non-ASCII input still goes through the full canonical
 * normalization.
 */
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

function normalizeIdentityKey(key: string): string {
  const lowered = key.trim().toLowerCase();
  const simple = lowered.replace(/[^a-z0-9]+/g, "_");
  return simple.replace(/^_+|_+$/g, "");
}

function identityEntries(
  entity: EntityCandidate,
  allowedKeys: ReadonlySet<string>,
): Array<[string, string]> {
  const properties = entity.identityProperties;
  if (!properties) return [];
  const entries: Array<[string, string]> = [];
  for (const rawKey of Object.keys(properties).sort()) {
    const key = normalizeIdentityKey(rawKey);
    if (!allowedKeys.has(key)) continue;
    const rawValue = properties[rawKey];
    if (typeof rawValue !== "string") continue;
    const value = normalizeIdentityValue(rawValue);
    if (value.length === 0) continue;
    entries.push([key, value]);
  }
  return entries;
}

function normalizedNames(primary: string, aliases: readonly string[] | undefined): string[] {
  if (aliases === undefined || aliases.length === 0) return primary.length > 0 ? [primary] : [];
  const names = new Set<string>();
  if (primary.length > 0) names.add(primary);
  for (const alias of aliases) {
    if (typeof alias !== "string") continue;
    const normalized = normalizeValueText(alias);
    if (normalized.length > 0) names.add(normalized);
  }
  return [...names].sort();
}

function hasEmbedding(entity: EntityCandidate): boolean {
  const embedding = entity.embedding;
  return embedding !== undefined && embedding !== null && embedding.length > 0;
}

function round(value: number): number {
  return Math.round(value * 1e6) / 1e6;
}

function compareIds(a: { id: string }, b: { id: string }): number {
  if (a.id < b.id) return -1;
  if (a.id > b.id) return 1;
  return 0;
}

function clamp01(value: number, fallback: number): number {
  if (!Number.isFinite(value)) return fallback;
  return Math.max(0, Math.min(1, value));
}

// ---------------------------------------------------------------------------
// 6. The resolver
// ---------------------------------------------------------------------------

interface PairRecord {
  sharedBands: number;
  cosine?: number;
}

interface IdentityHit {
  id: string;
  keys: Set<string>;
  values: string[];
  compatible: boolean;
}

// ---------------------------------------------------------------------------
// 6. Reusable blocking index (build once, query many, add incrementally)
// ---------------------------------------------------------------------------

/** Default sign-bit vector shortlist width (`K`). */
export const DEFAULT_VECTOR_SHORTLIST_SIZE = 32;

export interface EntityBlockingIndexOptions {
  /** Overrides {@link DEFAULT_IDENTITY_KEYS}. */
  identityKeys?: readonly string[];
  /** Sign-bit shortlist width before exact cosine. Default `32`. */
  vectorShortlistSize?: number;
  /** Window for the overflow-safe conservative alias index. Default `5000`. */
  aliasWindowSize?: number;
  /** Deterministic cap on alias candidates per lookup. Default `256`. */
  maxAliasCandidatesPerLookup?: number;
  /** Skip ultra-common alias blocking buckets above this size. */
  maxAliasBlockBucketSize?: number;
}

export interface EntityIdentityHit {
  existingId: string;
  key: string;
  value: string;
}

export interface EntityFuzzyLookup {
  /** Incoming feature set when the entropy gate admitted the name. */
  features: Set<string> | undefined;
  /** Existing ids sharing at least one LSH band, mapped to their shared band count. */
  sharedBands: Map<string, number>;
}

const POPCOUNT_16: Uint8Array = (() => {
  const table = new Uint8Array(1 << 16);
  for (let index = 1; index < table.length; index += 1) {
    table[index] = (table[index >>> 1] ?? 0) + (index & 1);
  }
  return table;
})();

function popcount32(value: number): number {
  const unsigned = value >>> 0;
  return (POPCOUNT_16[unsigned & 0xffff] ?? 0) + (POPCOUNT_16[unsigned >>> 16] ?? 0);
}

/**
 * Pack the sign of each embedding coordinate into 32-bit words (`1` when the
 * coordinate is negative, `0` otherwise). Hamming distance between two sign
 * words is the binary-quantized shortlist metric; exact Float32 cosine still
 * decides every shortlisted pair.
 */
function packSignBits(embedding: ArrayLike<number>): Uint32Array {
  const words = new Uint32Array(Math.max(1, Math.ceil(embedding.length / 32)));
  for (let index = 0; index < embedding.length; index += 1) {
    const value = embedding[index] ?? 0;
    if (value < 0) {
      const wordIndex = index >>> 5;
      words[wordIndex] = ((words[wordIndex] ?? 0) | (1 << (index & 31))) >>> 0;
    }
  }
  return words;
}

/**
 * Deterministic blocking index over the existing side of an entity-resolution
 * pass. Stores all four blocking structures once so repeated/batched queries
 * (and newly accepted canonical entities via {@link add}) never rebuild them.
 */
export class EntityBlockingIndex {
  private readonly allowedIdentityKeys: ReadonlySet<string>;
  private readonly vectorShortlistSize: number;
  private readonly entityById = new Map<string, EntityCandidate>();
  private readonly identityIndex = new Map<string, string[]>();
  private readonly nameIndex = new Map<string, string[]>();
  private readonly bandIndex = new Map<number, string[]>();
  private readonly fuzzyFeaturesById = new Map<string, Set<string>>();
  private readonly embeddingIds: string[] = [];
  private readonly embeddingBits: Uint32Array[] = [];
  private readonly aliasWindowSize: number | undefined;
  private readonly maxAliasCandidatesPerLookup: number;
  private readonly maxAliasBlockBucketSize: number;
  private aliasIndex: BoundedAliasIndex | undefined;
  private fuzzyEligibleCount = 0;

  constructor(
    existing: readonly EntityCandidate[] = [],
    options: EntityBlockingIndexOptions = {},
  ) {
    this.allowedIdentityKeys = new Set(
      (options.identityKeys ?? DEFAULT_IDENTITY_KEYS).map(normalizeIdentityKey),
    );
    const requestedShortlist =
      options.vectorShortlistSize ?? DEFAULT_VECTOR_SHORTLIST_SIZE;
    this.vectorShortlistSize = Number.isFinite(requestedShortlist)
      ? Math.max(1, Math.trunc(requestedShortlist))
      : DEFAULT_VECTOR_SHORTLIST_SIZE;
    this.aliasWindowSize = options.aliasWindowSize;
    this.maxAliasCandidatesPerLookup = options.maxAliasCandidatesPerLookup ?? 32;
    this.maxAliasBlockBucketSize = options.maxAliasBlockBucketSize ?? 512;
    this.allowedIdentityKeys = new Set(
      (options.identityKeys ?? DEFAULT_IDENTITY_KEYS).map(normalizeIdentityKey),
    );
    for (const entity of existing) this.add(entity);
  }

  /** Number of unique existing entities currently indexed. */
  get size(): number {
    return this.entityById.size;
  }

  /** Existing entities that cleared the entropy gate and entered the LSH index. */
  get fuzzyEligibleExisting(): number {
    return this.fuzzyEligibleCount;
  }

  has(id: string): boolean {
    return this.entityById.has(id);
  }

  get(id: string): EntityCandidate | undefined {
    return this.entityById.get(id);
  }

  getFuzzyFeatures(id: string): Set<string> | undefined {
    return this.fuzzyFeaturesById.get(id);
  }

  /**
   * Add one entity to every blocking structure. Returns `false` (and changes
   * nothing) when an entity with the same id was already indexed — matching
   * the resolver's first-wins duplicate-id rule.
   */
  add(entity: EntityCandidate): boolean {
    if (this.entityById.has(entity.id)) return false;
    this.entityById.set(entity.id, entity);
    if (this.aliasIndex !== undefined) this.aliasIndex.add(entity as AliasResolvableEntity);

    const primaryNormalized = normalizeValueText(entity.name);
    for (const [key, value] of identityEntries(entity, this.allowedIdentityKeys)) {
      pushIndex(this.identityIndex, `${key}\u0000${value}`, entity.id);
    }
    for (const name of normalizedNames(primaryNormalized, entity.aliases)) {
      pushIndex(this.nameIndex, name, entity.id);
    }
    const compact = compactNormalized(primaryNormalized);
    if (isEligibleCompact(primaryNormalized, compact)) {
      this.fuzzyEligibleCount += 1;
      const features = featuresOfCompact(primaryNormalized, compact);
      this.fuzzyFeaturesById.set(entity.id, features);
      for (const band of bandKeysOfSignature(signatureOfFeatures(features))) {
        const bucket = this.bandIndex.get(band);
        if (bucket) bucket.push(entity.id);
        else this.bandIndex.set(band, [entity.id]);
      }
    }
    if (hasEmbedding(entity)) {
      this.embeddingIds.push(entity.id);
      this.embeddingBits.push(packSignBits(entity.embedding ?? []));
    }
    return true;
  }

  /** All exact identity-property hits for `entity`, in deterministic key order. */
  lookupIdentityHits(entity: EntityCandidate): EntityIdentityHit[] {
    const hits: EntityIdentityHit[] = [];
    for (const [key, value] of identityEntries(entity, this.allowedIdentityKeys)) {
      const bucket = this.identityIndex.get(`${key}\u0000${value}`);
      if (!bucket) continue;
      for (const existingId of bucket) hits.push({ existingId, key, value });
    }
    return hits;
  }

  /** Exact normalized-name/alias hits keyed by existing id, preserving name-key order. */
  lookupNameHits(entity: EntityCandidate, excludeId?: string): Map<string, string[]> {
    const primaryNormalized = normalizeValueText(entity.name);
    const hits = new Map<string, string[]>();
    for (const nameKey of normalizedNames(primaryNormalized, entity.aliases)) {
      const bucket = this.nameIndex.get(nameKey);
      if (!bucket) continue;
      for (const existingId of bucket) {
        if (existingId === excludeId) continue;
        const values = hits.get(existingId);
        if (values) values.push(nameKey);
        else hits.set(existingId, [nameKey]);
      }
    }
    return hits;
  }

  /**
   * LSH candidate lookup for an already-normalized incoming name. Returns the
   * incoming feature set (when eligible) plus each candidate's shared-band
   * count. Byte-identical to the inline MinHash/LSH logic it replaces.
   */
  lookupFuzzyCandidates(
    primaryNormalized: string,
    excludeId?: string,
  ): EntityFuzzyLookup {
    const compact = compactNormalized(primaryNormalized);
    if (!isEligibleCompact(primaryNormalized, compact)) {
      return { features: undefined, sharedBands: new Map<string, number>() };
    }
    const features = featuresOfCompact(primaryNormalized, compact);
    const sharedBands = new Map<string, number>();
    for (const band of bandKeysOfSignature(signatureOfFeatures(features))) {
      const bucket = this.bandIndex.get(band);
      if (!bucket) continue;
      for (const existingId of bucket) {
        if (existingId === excludeId) continue;
        sharedBands.set(existingId, (sharedBands.get(existingId) ?? 0) + 1);
      }
    }
    return { features, sharedBands };
  }

  /**
   * Binary-quantized embedding shortlist: the up-to-`K` existing entities
   * whose sign-bit words are closest in Hamming distance to `embedding`.
   * Ties break on index insertion order so the shortlist is deterministic.
   */
  lookupEmbeddingShortlist(
    embedding: ArrayLike<number>,
    excludeId?: string,
  ): EntityCandidate[] {
    const total = this.embeddingIds.length;
    if (total === 0 || embedding.length === 0) return [];
    const queryBits = packSignBits(embedding);
    const queryWordCount = queryBits.length;
    const limit = this.vectorShortlistSize;
    const bestIndices: number[] = [];
    const bestDistances: number[] = [];
    let count = 0;

    const better = (
      distance: number,
      insertionIndex: number,
      otherDistance: number,
      otherIndex: number,
    ): boolean =>
      distance < otherDistance ||
      (distance === otherDistance && insertionIndex < otherIndex);

    for (let insertionIndex = 0; insertionIndex < total; insertionIndex += 1) {
      const id = this.embeddingIds[insertionIndex];
      if (id === undefined || id === excludeId) continue;
      const candidateBits = this.embeddingBits[insertionIndex];
      if (candidateBits === undefined) continue;
      let distance = 0;
      if (candidateBits.length === queryWordCount) {
        for (let word = 0; word < queryWordCount; word += 1) {
          distance += popcount32((queryBits[word] ?? 0) ^ (candidateBits[word] ?? 0));
        }
      } else {
        const wordCount = Math.max(queryWordCount, candidateBits.length);
        for (let word = 0; word < wordCount; word += 1) {
          distance += popcount32((queryBits[word] ?? 0) ^ (candidateBits[word] ?? 0));
        }
      }

      if (count < limit) {
        let position = count;
        while (
          position > 0 &&
          better(
            distance,
            insertionIndex,
            bestDistances[position - 1] ?? 0,
            bestIndices[position - 1] ?? 0,
          )
        ) {
          bestDistances[position] = bestDistances[position - 1] ?? 0;
          bestIndices[position] = bestIndices[position - 1] ?? 0;
          position -= 1;
        }
        bestDistances[position] = distance;
        bestIndices[position] = insertionIndex;
        count += 1;
      } else if (
        better(
          distance,
          insertionIndex,
          bestDistances[limit - 1] ?? Number.POSITIVE_INFINITY,
          bestIndices[limit - 1] ?? Number.POSITIVE_INFINITY,
        )
      ) {
        let position = limit - 1;
        while (
          position > 0 &&
          better(
            distance,
            insertionIndex,
            bestDistances[position - 1] ?? 0,
            bestIndices[position - 1] ?? 0,
          )
        ) {
          bestDistances[position] = bestDistances[position - 1] ?? 0;
          bestIndices[position] = bestIndices[position - 1] ?? 0;
          position -= 1;
        }
        bestDistances[position] = distance;
        bestIndices[position] = insertionIndex;
      }
    }

    const shortlist: EntityCandidate[] = [];
    for (const insertionIndex of bestIndices) {
      const id = this.embeddingIds[insertionIndex];
      if (id === undefined) continue;
      const entity = this.entityById.get(id);
      if (entity) shortlist.push(entity);
    }
    return shortlist;
  }

  /**
   * Conservative alias/typo candidates for one incoming entity, including
   * entries beyond the newest-first window via the overflow-safe alias index.
   */
  lookupAliasCandidates(entity: EntityCandidate): EntityCandidate[] {
    if (this.aliasIndex === undefined) {
      this.aliasIndex = new BoundedAliasIndex(this.values(), {
        ...(this.aliasWindowSize !== undefined ? { windowSize: this.aliasWindowSize } : {}),
        maxCandidatesPerLookup: this.maxAliasCandidatesPerLookup,
        maxBlockBucketSize: this.maxAliasBlockBucketSize,
        identityKeys: [...this.allowedIdentityKeys],
      });
    }
    const lookup = this.aliasIndex.lookup(entity as AliasResolvableEntity, entity.id);
    const out: EntityCandidate[] = [];
    for (const id of lookup.candidateIds) {
      const indexed = this.entityById.get(id);
      if (indexed) {
        out.push(indexed);
        continue;
      }
      const alias = this.aliasIndex.get(id) as EntityCandidate | undefined;
      if (alias) out.push(alias);
    }
    return out;
  }

  /** Snapshot of all indexed candidates in insertion order. */
  values(): EntityCandidate[] {
    return [...this.entityById.values()];
  }
}

function pushIndex(index: Map<string, string[]>, key: string, id: string): void {
  const bucket = index.get(key);
  if (!bucket) {
    index.set(key, [id]);
    return;
  }
  if (!bucket.includes(id)) bucket.push(id);
}

/** Build a reusable blocking index over `existing` in one pass. */
export function buildEntityBlockingIndex(
  existing: readonly EntityCandidate[],
  options: EntityBlockingIndexOptions = {},
): EntityBlockingIndex {
  return new EntityBlockingIndex(existing, options);
}

export function resolveEntityCandidates(
  incoming: readonly EntityCandidate[],
  existing: readonly EntityCandidate[],
  options: EntityResolutionOptions = {},
): EntityResolutionResult {
  const index = buildEntityBlockingIndex(existing, {
    identityKeys: options.identityKeys,
    vectorShortlistSize: options.vectorShortlistSize,
    aliasWindowSize: options.aliasWindowSize,
    maxAliasCandidatesPerLookup: options.maxAliasCandidatesPerLookup,
  });
  return resolveWithIndex(incoming, index, options, existing.length, 1);
}

/**
 * Resolve incoming candidates against a reusable {@link EntityBlockingIndex}.
 *
 * Callers that process many batches against the same existing set (or accept
 * canonical entities incrementally with {@link EntityBlockingIndex.add}) call
 * this instead of {@link resolveEntityCandidates} to avoid rebuilding the
 * index for every batch. The index's identity-key and vector-shortlist settings
 * govern its lookups; `options` still controls thresholds, ambiguous caps and
 * `maxAmbiguousPerIncoming`.
 */
export function resolveEntityCandidatesWithIndex(
  incoming: readonly EntityCandidate[],
  index: EntityBlockingIndex,
  options: EntityResolutionOptions = {},
): EntityResolutionResult {
  return resolveWithIndex(incoming, index, options, index.size, 0);
}

/**
 * Run the three blocking channels and return a fully deterministic plan.
 *
 * Order matters: identity beats name beats fuzzy, and the first channel that
 * produces a decision owns the incoming entity. Every emitted list is in input
 * order, and every per-entity ranking breaks ties on id, so two calls with the
 * same arrays produce deeply equal results.
 */
const ALIAS_LEGAL_SUFFIXES: ReadonlySet<string> = new Set([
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
]);

const ALIAS_ACRONYM_STOPWORDS: ReadonlySet<string> = new Set([
  "a", "an", "and", "da", "de", "del", "den", "der", "do", "e", "for", "la", "of", "the", "van", "von", "y",
]);

function aliasSurfaces(entity: AliasResolvableEntity): string[][] {
  const out: string[][] = [];
  const seen = new Set<string>();
  const add = (value: string): void => {
    const normalized = normalizeValueText(value);
    if (normalized.length === 0 || seen.has(normalized)) return;
    seen.add(normalized);
    out.push(normalized.split(" ").filter((token) => token.length > 0));
  };
  if (typeof entity.name === "string") add(entity.name);
  for (const alias of entity.aliases ?? []) if (typeof alias === "string") add(alias);
  return out;
}

function stripAliasLegalSuffix(tokens: readonly string[]): string[] {
  const out = [...tokens];
  while (out.length > 1 && ALIAS_LEGAL_SUFFIXES.has(out[out.length - 1] ?? "")) out.pop();
  return out;
}

function isAliasPluralEquivalent(a: string, b: string): boolean {
  if (a === b) return false;
  const [short, long] = a.length <= b.length ? [a, b] : [b, a];
  if (short.length < 3) return false;
  if (long === `${short}s`) return true;
  if (short.endsWith("y") && long === `${short.slice(0, -1)}ies`) return true;
  if (short.endsWith("x") && long === `${short}es`) return true;
  return false;
}

function aliasAcronym(tokens: readonly string[]): string | undefined {
  if (tokens.length < 2) return undefined;
  const significant = tokens.filter((token) => token.length > 0 && !ALIAS_ACRONYM_STOPWORDS.has(token));
  const source = significant.length >= 2 ? significant : tokens;
  if (source.length < 2) return undefined;
  let out = "";
  for (const token of source) out += token.charAt(0);
  return out.length >= 3 ? out : undefined;
}

/** Cheap necessary-condition prefilter before the conservative p60 matcher. */
function likelyConservativeAlias(
  existing: AliasResolvableEntity,
  incoming: AliasResolvableEntity,
): boolean {
  if (
    existing.identityProperties &&
    incoming.identityProperties &&
    Object.keys(existing.identityProperties).length > 0 &&
    Object.keys(incoming.identityProperties).length > 0
  ) {
    return true;
  }
  const leftSurfaces = aliasSurfaces(existing);
  const rightSurfaces = aliasSurfaces(incoming);
  if (leftSurfaces.length === 0 || rightSurfaces.length === 0) return false;
  for (const rawLeft of leftSurfaces) {
    for (const rawRight of rightSurfaces) {
      if (
        rawLeft.length === rawRight.length &&
        rawLeft.every((token, index) => token === rawRight[index])
      ) {
        return true;
      }
      const left = stripAliasLegalSuffix(rawLeft);
      const right = stripAliasLegalSuffix(rawRight);
      if (left.length === 1 && right.length >= 2) {
        const acronym = aliasAcronym(right);
        if (acronym && left[0] === acronym) return true;
      }
      if (right.length === 1 && left.length >= 2) {
        const acronym = aliasAcronym(left);
        if (acronym && right[0] === acronym) return true;
      }
      if (left.length !== right.length) continue;
      let exactCount = 0;
      let changedCount = 0;
      let possible = true;
      for (let index = 0; index < left.length; index += 1) {
        const tokenA = left[index] ?? "";
        const tokenB = right[index] ?? "";
        if (tokenA === tokenB) {
          exactCount += 1;
          continue;
        }
        if (isAliasPluralEquivalent(tokenA, tokenB)) {
          changedCount += 1;
          continue;
        }
        const minLength = Math.min(tokenA.length, tokenB.length);
        const maxLength = Math.max(tokenA.length, tokenB.length);
        if (minLength < 5) {
          possible = false;
          break;
        }
        let prefix = 0;
        while (prefix < minLength && tokenA.charCodeAt(prefix) === tokenB.charCodeAt(prefix)) prefix += 1;
        if (prefix < 2) {
          possible = false;
          break;
        }
        if (tokenA.charAt(tokenA.length - 1) !== tokenB.charAt(tokenB.length - 1)) {
          possible = false;
          break;
        }
        if (maxLength - minLength > 2) {
          possible = false;
          break;
        }
        const allowance = minLength >= 10 ? 2 : 1;
        if (damerauLevenshteinDistance(tokenA, tokenB) > allowance) {
          possible = false;
          break;
        }
        changedCount += 1;
      }
      if (!possible) continue;
      if (changedCount === 0) return true;
      if (left.length >= 2 && exactCount < 1) continue;
      return true;
    }
  }
  return false;
}

function resolveWithIndex(
  incoming: readonly EntityCandidate[],
  index: EntityBlockingIndex,
  options: EntityResolutionOptions,
  existingCount: number,
  indexRebuilds: number,
): EntityResolutionResult {
  const lshJaccardThreshold = clamp01(
    options.lshJaccardThreshold ?? DEFAULT_LSH_JACCARD_THRESHOLD,
    DEFAULT_LSH_JACCARD_THRESHOLD,
  );
  const embeddingCosineThreshold = clamp01(
    options.embeddingCosineThreshold ?? DEFAULT_EMBEDDING_COSINE_THRESHOLD,
    DEFAULT_EMBEDDING_COSINE_THRESHOLD,
  );
  const ambiguousCosineFloor = clamp01(
    options.ambiguousCosineFloor ?? DEFAULT_AMBIGUOUS_COSINE_FLOOR,
    DEFAULT_AMBIGUOUS_COSINE_FLOOR,
  );
  const ambiguousJaccardFloor = clamp01(
    options.ambiguousJaccardFloor ?? DEFAULT_AMBIGUOUS_JACCARD_FLOOR,
    DEFAULT_AMBIGUOUS_JACCARD_FLOOR,
  );
  const requestedMaxAmbiguous =
    options.maxAmbiguousPerIncoming ?? DEFAULT_MAX_AMBIGUOUS_PER_INCOMING;
  // NaN/±Infinity fall back to the default; negatives mean "keep none" so a
  // caller can ask for pure exact/auto-merge behaviour without a surrogate.
  const maxAmbiguous = Number.isFinite(requestedMaxAmbiguous)
    ? Math.max(0, Math.trunc(requestedMaxAmbiguous))
    : DEFAULT_MAX_AMBIGUOUS_PER_INCOMING;

  const stats: EntityResolutionStats = {
    incomingCount: incoming.length,
    existingCount,
    exactMatches: 0,
    lshAutoMerges: 0,
    aliasMerges: 0,
    aliasLookups: 0,
    ambiguousPairs: 0,
    novelEntities: 0,
    fuzzyEligibleExisting: index.fuzzyEligibleExisting,
    identityComparisons: 0,
    nameComparisons: 0,
    lshComparisons: 0,
    jaccardComparisons: 0,
    embeddingComparisons: 0,
    indexRebuilds,
    candidatesProcessed: 0,
    cosineEvaluations: 0,
  };

  const exactMatches: ExactMatch[] = [];
  const lshAutoMerges: LshAutoMerge[] = [];
  const aliasMerges: AliasAutoMerge[] = [];
  const ambiguousPairs: AmbiguousPair[] = [];
  const novelEntities: string[] = [];
  const seenIncoming = new Set<string>();

  const pushAmbiguous = (pair: AmbiguousPair): void => {
    ambiguousPairs.push(pair);
  };

  for (const entity of incoming) {
    if (seenIncoming.has(entity.id)) continue;
    seenIncoming.add(entity.id);

    // Output-accounting invariant: every incoming entity must land in exactly
    // one of the four buckets. `emittedBefore` counts what this iteration has
    // produced so far; `settle` is called before every channel exit and falls
    // back to `novelEntities` when the channel had nothing to emit (e.g. an
    // ambiguous cap of 0).
    const emittedBefore =
      exactMatches.length + lshAutoMerges.length + aliasMerges.length + ambiguousPairs.length;
    const settle = (): void => {
      if (
        exactMatches.length + lshAutoMerges.length + aliasMerges.length + ambiguousPairs.length ===
        emittedBefore
      ) {
        novelEntities.push(entity.id);
      }
    };

    // The same id on both sides *is* the same node; report the trivially true
    // merge instead of asking the channels to rediscover it.
    if (index.has(entity.id)) {
      exactMatches.push({
        incomingId: entity.id,
        existingId: entity.id,
        channel: "identity_property",
        identityKey: "id",
        matchedValue: entity.id,
      });
      settle();
      continue;
    }

    // --- Channel 1: identity properties -----------------------------------
    const identityHits = new Map<string, IdentityHit>();
    for (const hitEntry of index.lookupIdentityHits(entity)) {
      const existingId = hitEntry.existingId;
      if (existingId === entity.id) continue;
      const other = index.get(existingId);
      if (!other) continue;
      stats.identityComparisons += 1;
      const hit = identityHits.get(existingId) ?? {
        id: existingId,
        keys: new Set<string>(),
        values: [],
        compatible: false,
      };
      hit.keys.add(hitEntry.key);
      hit.values.push(`${hitEntry.key}=${hitEntry.value}`);
      hit.compatible = hit.compatible || kindsCompatible(entity.kind, other.kind);
      identityHits.set(existingId, hit);
    }

    if (identityHits.size > 0) {
      stats.candidatesProcessed += identityHits.size;
      const hits = [...identityHits.values()].sort(
        (left, right) => right.keys.size - left.keys.size || compareIds(left, right),
      );
      const compatibleHits = hits.filter((hit) => hit.compatible);
      const incompatibleHits = hits.filter((hit) => !hit.compatible);
      const best = compatibleHits[0];
      if (best) {
        const sortedKeys = [...best.keys].sort();
        exactMatches.push({
          incomingId: entity.id,
          existingId: best.id,
          channel: "identity_property",
          identityKey: sortedKeys[0] ?? "",
          matchedValue: best.values.slice().sort().join("|"),
        });
      }
      // One combined budget for the residue: a shared domain can legitimately
      // have several owners, and compatible + incompatible hits must not each
      // get their own slice of `maxAmbiguousPerIncoming`.
      const extras: AmbiguousPair[] = [];
      for (const extra of compatibleHits.slice(best ? 1 : 0)) {
        extras.push({
          incomingId: entity.id,
          existingId: extra.id,
          score: 1,
          reasons: ["ambiguous_identity_property"],
        });
      }
      for (const extra of incompatibleHits) {
        extras.push({
          incomingId: entity.id,
          existingId: extra.id,
          score: 1,
          reasons: ["ambiguous_identity_property", "kind_incompatible"],
        });
      }
      for (const pair of extras.slice(0, maxAmbiguous)) pushAmbiguous(pair);
      settle();
      continue;
    }

    // --- Channel 2: exact normalized name / alias -------------------------
    const primaryNormalized = normalizeValueText(entity.name);
    const nameHits = index.lookupNameHits(entity, entity.id);
    for (const values of nameHits.values()) stats.nameComparisons += values.length;

    if (nameHits.size === 1) {
      stats.candidatesProcessed += 1;
      const [existingId, values] = [...nameHits.entries()][0] ?? ["", []];
      const other = index.get(existingId);
      if (other) {
        const matchedValue = values.slice().sort()[0] ?? "";
        if (kindsCompatible(entity.kind, other.kind)) {
          exactMatches.push({
            incomingId: entity.id,
            existingId,
            channel: "exact_name",
            matchedValue,
          });
        } else if (maxAmbiguous > 0) {
          pushAmbiguous({
            incomingId: entity.id,
            existingId,
            score: 1,
            reasons: ["ambiguous_exact_name", "kind_incompatible"],
          });
        }
        settle();
        continue;
      }
    } else if (nameHits.size > 1) {
      stats.candidatesProcessed += nameHits.size;
      // Several distinct existing entities answer to the same string: never
      // pick one silently, hand the whole set to adjudication.
      for (const existingId of [...nameHits.keys()].sort().slice(0, maxAmbiguous)) {
        const other = index.get(existingId);
        const compatible = other ? kindsCompatible(entity.kind, other.kind) : true;
        const reasons: AmbiguousReason[] = ["ambiguous_exact_name"];
        if (!compatible) reasons.push("kind_incompatible");
        pushAmbiguous({
          incomingId: entity.id,
          existingId,
          score: 1,
          reasons,
        });
      }
      settle();
      continue;
    }

    // --- Channel 3: entropy-gated MinHash/LSH + embeddings ----------------
    const fuzzyLookup = index.lookupFuzzyCandidates(primaryNormalized, entity.id);
    const incomingFeatures = fuzzyLookup.features;
    const pairs = new Map<string, PairRecord>();
    for (const [existingId, sharedBands] of fuzzyLookup.sharedBands) {
      pairs.set(existingId, { sharedBands });
    }

    if (hasEmbedding(entity)) {
      // Sign-bit binary shortlist narrows the embedding channel to at most
      // `K` nearest candidates before the exact Float32 cosine runs.
      const shortlist = index.lookupEmbeddingShortlist(entity.embedding ?? [], entity.id);
      for (const other of shortlist) {
        if (other.id === entity.id) continue;
        // Incompatible kinds are not skipped: they must reach adjudication with
        // `kind_incompatible`, exactly like the identity and name channels.
        stats.embeddingComparisons += 1;
        stats.cosineEvaluations += 1;
        const cosine = cosineSimilarity(entity.embedding ?? [], other.embedding ?? []);
        if (cosine < ambiguousCosineFloor) continue;
        const record = pairs.get(other.id) ?? { sharedBands: 0 };
        record.cosine = record.cosine === undefined ? cosine : Math.max(record.cosine, cosine);
        pairs.set(other.id, record);
      }
    }

    stats.candidatesProcessed += pairs.size;
    const autoMerges: LshAutoMerge[] = [];
    const candidates: AmbiguousPair[] = [];

    for (const [existingId, record] of pairs) {
      const other = index.get(existingId);
      if (!other) continue;
      const compatibleKinds = kindsCompatible(entity.kind, other.kind);

      const otherFeatures = index.getFuzzyFeatures(existingId);
      let jaccard: number | undefined;
      if (incomingFeatures && otherFeatures) {
        stats.lshComparisons += 1;
        stats.jaccardComparisons += 1;
        jaccard = jaccardOfSets(incomingFeatures, otherFeatures);
      }

      const lexicalAboveFloor = jaccard !== undefined && jaccard >= ambiguousJaccardFloor;
      const semanticAboveFloor =
        record.cosine !== undefined && record.cosine >= ambiguousCosineFloor;
      if (!lexicalAboveFloor && !semanticAboveFloor) continue;

      // A string metric may only merge same-type entities.
      if (compatibleKinds && jaccard !== undefined && jaccard >= lshJaccardThreshold) {
        autoMerges.push({
          incomingId: entity.id,
          existingId,
          jaccard: round(jaccard),
          sharedBands: record.sharedBands,
        });
        continue;
      }

      const reasons: AmbiguousReason[] = [];
      if (!compatibleKinds) reasons.push("kind_incompatible");
      if (jaccard !== undefined && jaccard >= ambiguousJaccardFloor && jaccard < lshJaccardThreshold) {
        reasons.push("moderate_jaccard");
      }
      if (semanticAboveFloor) reasons.push("embedding_similarity");

      const pair: AmbiguousPair = {
        incomingId: entity.id,
        existingId,
        score: round(Math.max(jaccard ?? 0, record.cosine ?? 0)),
        reasons,
      };
      if (jaccard !== undefined) pair.jaccard = round(jaccard);
      if (record.cosine !== undefined) {
        pair.cosine = round(record.cosine);
        if (record.cosine >= embeddingCosineThreshold) pair.strongEmbedding = true;
      }
      candidates.push(pair);
    }

    autoMerges.sort(
      (left, right) =>
        right.jaccard - left.jaccard ||
        (left.existingId < right.existingId ? -1 : left.existingId > right.existingId ? 1 : 0),
    );

    // At most one auto-merge per incoming entity: two same-type names both above
    // 0.9 are a tie the string metric cannot settle, so they go to adjudication
    // rather than letting input order pick the winner.
    if (autoMerges.length > 1) {
      for (const merge of autoMerges) {
        const record = pairs.get(merge.existingId);
        const pair: AmbiguousPair = {
          incomingId: merge.incomingId,
          existingId: merge.existingId,
          score: record?.cosine === undefined ? merge.jaccard : Math.max(merge.jaccard, round(record.cosine)),
          jaccard: merge.jaccard,
          reasons: ["multiple_lsh_winners"],
        };
        if (record?.cosine !== undefined) {
          pair.cosine = round(record.cosine);
          if (record.cosine >= embeddingCosineThreshold) pair.strongEmbedding = true;
        }
        candidates.push(pair);
      }
      autoMerges.length = 0;
    }

    candidates.sort(
      (left, right) =>
        right.score - left.score ||
        (left.existingId < right.existingId ? -1 : left.existingId > right.existingId ? 1 : 0),
    );
    const capped = candidates.slice(0, maxAmbiguous);

    for (const merge of autoMerges) lshAutoMerges.push(merge);
    for (const pair of capped) pushAmbiguous(pair);

    // --- Channel 4: conservative alias / typo fallback --------------------
    // Runs only when the exact, identity, LSH and embedding channels produced
    // no decision. Uses the overflow-safe index so older canonicals beyond the
    // newest-first window remain reachable deterministically.
    if (
      options.conservativeAliases !== false &&
      exactMatches.length + lshAutoMerges.length + aliasMerges.length + ambiguousPairs.length ===
        emittedBefore
    ) {
      stats.aliasLookups += 1;
      const aliasCandidates = index.lookupAliasCandidates(entity);
      const aliasMatches: Array<{
        existingId: string;
        other: EntityCandidate;
        channel: AliasMatchChannel;
        score: number;
        matchedValue: string;
        identityKey?: string;
        editDistance?: number;
      }> = [];
      for (const other of aliasCandidates) {
        stats.nameComparisons += 1;
        const otherAlias = other as AliasResolvableEntity;
        const incomingAlias = entity as AliasResolvableEntity;
        if (!likelyConservativeAlias(otherAlias, incomingAlias)) continue;
        const match = matchConservativeAliasOrTypo(otherAlias, incomingAlias, {
          ...(options.identityKeys !== undefined ? { identityKeys: options.identityKeys } : {}),
        });
        if (!match.matched) continue;
        aliasMatches.push({
          existingId: other.id,
          other,
          channel: match.channel ?? "exact_name",
          score: match.score,
          matchedValue: match.matchedValue,
          ...(match.identityKey !== undefined ? { identityKey: match.identityKey } : {}),
          ...(match.editDistance !== undefined ? { editDistance: match.editDistance } : {}),
        });
      }
      if (aliasMatches.length > 0) {
        stats.candidatesProcessed += aliasMatches.length;
        aliasMatches.sort(
          (left, right) =>
            right.score - left.score ||
            (left.existingId < right.existingId ? -1 : left.existingId > right.existingId ? 1 : 0),
        );
        const top = aliasMatches[0] as (typeof aliasMatches)[number];
        const tied = aliasMatches.filter(
          (entry) => Math.abs(entry.score - top.score) < 1e-9,
        );
        if (tied.length > 1) {
          for (const entry of tied.slice(0, maxAmbiguous)) {
            pushAmbiguous({
              incomingId: entity.id,
              existingId: entry.existingId,
              score: round(entry.score),
              reasons: ["multiple_alias_winners"],
            });
          }
        } else {
          aliasMerges.push({
            incomingId: entity.id,
            existingId: top.existingId,
            channel: top.channel,
            score: round(top.score),
            matchedValue: top.matchedValue,
            ...(top.identityKey !== undefined ? { identityKey: top.identityKey } : {}),
            ...(top.editDistance !== undefined ? { editDistance: top.editDistance } : {}),
          });
        }
      }
    }

    settle();
  }

  stats.exactMatches = exactMatches.length;
  stats.lshAutoMerges = lshAutoMerges.length;
  stats.aliasMerges = aliasMerges.length;
  stats.ambiguousPairs = ambiguousPairs.length;
  stats.novelEntities = novelEntities.length;

  return { exactMatches, lshAutoMerges, aliasMerges, ambiguousPairs, novelEntities, stats };
}
