/**
 * Wave 59 (Spec 24 §6) — zero-key CPU structured lexical candidates.
 *
 * Three pure, deterministic pieces that lift Tier A / zero-key lexical recall
 * on code symbols, qualified paths, exact versions, rare technical terms and
 * bilingual (EN/DE) queries without regressing near-name precision:
 *
 *  1. {@link extractStructuredLexicalTokens} — a structure-preserving query
 *     tokenizer. Exact identifiers (`legacy_tax`, `formatDuration`,
 *     `PascalCase`, `kebab-case`), qualified paths (`src/foo/bar.ts#fn`),
 *     versions (`v2.1.5`), codes (`OB-14`, `ISO-8601`), dotted keys
 *     (`duration.unit`) are preserved as atomic tokens *alongside* their split
 *     sub-tokens. German umlauts/eszett (`ä→ae`, `ö→oe`, `ü→ue`, `ß→ss`)
 *     plus a simple-fold variant are carried in `variants`, and known German
 *     compounds are split into constituents. Every token carries a smoothed
 *     IDF weight (`idf`), from supplied document frequencies when available
 *     or from a deterministic structural rarity prior otherwise.
 *
 *  2. {@link buildStructuredFtsQueries} — a strict FTS5 query builder with
 *     three tiers: exact phrase/identifier (`exact`), rare-term AND (`rareAnd`)
 *     and relaxed OR fallback (`relaxedOr`). Every term is emitted as an FTS5
 *     quoted string (embedded `"` doubled, control characters stripped), so
 *     treating characters such as `#`, `:`, `/`, `.`, `-`, `*`, `^`, `(`, `)`
 *     as syntax can never break SQLite FTS5. Versions stay atomic phrases
 *     (`"v2.1.0"`), so `v1.2.0` never leaks into a `v2.1.0` query through
 *     numeric sub-tokens.
 *
 *  3. {@link scoreStructuredLexicalMatch} — an exact-identifier and
 *     property-aware scorer. It rewards exact version/symbol/path/dotted-key
 *     hits, penalizes version mismatches (`v1.4` vs `v2.2`) and wrong-property
 *     siblings, distinguishes a code definition from an incidental comment,
 *     demotes near-name siblings (`legacy_tariff` for `legacy_tax`) and fuses
 *     exact/structural evidence with rare-token IDF coverage, bigram proximity
 *     and BM25 (caller-supplied or internal length-normalized estimate).
 *
 * Pure: no model, no network, no clock, no randomness, no environment, no
 * database access. Inputs are never mutated.
 */

import { isRetrievalStopword, retrievalStem, splitGermanCompound } from "./stopwords.ts";

/** Character cap scanned per candidate so cost stays linear in candidate count. */
export const MAX_LEXICAL_CANDIDATE_SCAN_CHARS = 32_000;
/** Default BM25 saturation constant (mirrors fts-fast `raw / (raw + 2.5)`). */
export const STRUCTURED_LEXICAL_BM25_SATURATION = 2.5;
/** Gaussian-smoothed IDF floor (matches bilingual-anchor). */
const IDF_FLOOR = 0.15;
/** Default proximity window between two query terms, in characters. */
const DEFAULT_PROXIMITY_WINDOW_CHARS = 160;
/** Max occurrences recorded per query token for proximity / counting. */
const MAX_OCCURRENCES_PER_TOKEN = 12;

export type StructuredLexicalTokenKind =
  | "identifier"
  | "path"
  | "version"
  | "code"
  | "dotted_key"
  | "acronym"
  | "word"
  | "number"
  | "stopword";

export interface StructuredLexicalToken {
  /** Original span from the query. */
  raw: string;
  /** Lowercased, umlaut-transliterated canonical surface (punctuation kept). */
  canonical: string;
  kind: StructuredLexicalTokenKind;
  /** True when the exact structured spelling carries identity. */
  exact: boolean;
  /** Split constituents (camel/snake/kebab/path/dotted/version/code parts). */
  subtokens: string[];
  /** Normalized match keys: translit, simple umlaut fold, compact, expanded. */
  variants: string[];
  /** German compound constituents when detected; `[]` otherwise. */
  compoundParts: string[];
  stopword: boolean;
  /** Smoothed inverse document frequency (>= {@link IDF_FLOOR}). */
  idf: number;
  /** Query weight: `idf * structuralPriority`. */
  weight: number;
  /** 0-based first-occurrence order in the query. */
  position: number;
  /** Number of occurrences in the query (>= 1). */
  frequency: number;
  /** Qualified path/symbol base before `#`/`::` (path tokens only). */
  pathPart: string;
  /** Symbol fragment after `#`/`::` (path tokens only, `""` without one). */
  fragment: string;
  /** Path or dotted-key segments; `[]` for other kinds. */
  segments: string[];
}

export interface StructuredLexicalExtractionOptions {
  /** Corpus document count used with `documentFrequencies`. */
  corpusSize?: number;
  /** Optional observed document frequencies keyed by canonical/variant token. */
  documentFrequencies?:
    | ReadonlyMap<string, number>
    | Readonly<Record<string, number>>;
  /** Keep stopwords flagged in the output (default false). */
  keepStopwords?: boolean;
}

const KNOWN_FILE_EXTENSIONS: ReadonlySet<string> = new Set([
  "ts", "tsx", "js", "jsx", "mjs", "cjs", "json", "jsonc", "md", "mdx", "py",
  "go", "rs", "java", "kt", "kts", "scala", "cpp", "cc", "cxx", "hpp", "hh",
  "c", "h", "cs", "rb", "php", "swift", "yml", "yaml", "toml", "xml", "html",
  "htm", "css", "scss", "less", "sql", "sh", "bash", "zsh", "fish", "ps1",
  "txt", "lock", "env", "ini", "cfg", "conf", "proto", "graphql", "gql", "vue",
  "svelte", "wasm", "csv", "tsv", "pdf", "png", "jpg", "jpeg", "svg", "webp",
]);

const TRANSLIT_UMLAUTS: Readonly<Record<string, string>> = {
  "ä": "ae",
  "ö": "oe",
  "ü": "ue",
  "ß": "ss",
  "æ": "ae",
  "œ": "oe",
  "ø": "o",
  "đ": "d",
  "ł": "l",
};

const SIMPLE_UMLAUTS: Readonly<Record<string, string>> = {
  "ä": "a",
  "ö": "o",
  "ü": "u",
  "ß": "ss",
  "æ": "a",
  "œ": "o",
  "ø": "o",
  "đ": "d",
  "ł": "l",
};

function transliterateGerman(text: string): string {
  return text.replace(/[äöüßæœøđł]/gu, (ch) => TRANSLIT_UMLAUTS[ch] ?? ch);
}

function simpleFoldGerman(text: string): string {
  return text.replace(/[äöüßæœøđł]/gu, (ch) => SIMPLE_UMLAUTS[ch] ?? ch);
}

/** Strip combining diacritics after NFD; keeps precomposed non-German letters. */
function stripCombining(text: string): string {
  return text.normalize("NFD").replace(/[\u0300-\u036f]/gu, "").normalize("NFC");
}

/**
 * Canonical lexical normalization: NFKC, lowercase, German umlaut/eszett
 * transliteration (`ä→ae`, `ö→oe`, `ü→ue`, `ß→ss`), other diacritics stripped.
 * Punctuation is preserved so structural forms stay distinguishable.
 */
/** ASCII fast path: NFKC/diacritic folds are no-ops on 7-bit text. */
function isAsciiText(text: string): boolean {
  for (let index = 0; index < text.length; index += 1) {
    if (text.charCodeAt(index) > 127) return false;
  }
  return true;
}

export function normalizeLexicalSurface(text: string): string {
  const raw = typeof text === "string" ? text : String(text ?? "");
  if (raw.length === 0) return "";
  if (isAsciiText(raw)) return raw.toLowerCase();
  const lowered = raw.normalize("NFKC").toLowerCase();
  return stripCombining(transliterateGerman(lowered));
}

/** Simple umlaut fold used as an additional match plane (`ä→a`, `ü→u`). */
export function foldLexicalSimple(text: string): string {
  const raw = typeof text === "string" ? text : String(text ?? "");
  if (raw.length === 0) return "";
  if (isAsciiText(raw)) return raw.toLowerCase();
  const lowered = raw.normalize("NFKC").toLowerCase();
  return stripCombining(simpleFoldGerman(lowered));
}

/**
 * All canonical match keys for one token/word: translit form, simple umlaut
 * fold (when different), and a long-token `ae/oe/ue → a/o/u` expansion so
 * `Kuendigungsfrist`, `Kündigungsfrist` and `Kundigungsfrist` converge.
 */
export function lexicalWordVariants(word: string): string[] {
  const translit = normalizeLexicalSurface(word);
  if (translit.length === 0) return [];
  const variants: string[] = [translit];
  const simple = foldLexicalSimple(word);
  if (simple.length > 0 && !variants.includes(simple)) variants.push(simple);
  if (translit.length >= 8) {
    const expanded = translit.replace(/ae/gu, "a").replace(/oe/gu, "o").replace(/ue/gu, "u");
    if (expanded.length > 0 && !variants.includes(expanded)) variants.push(expanded);
  }
  return variants;
}

/** Split a camelCase / PascalCase / acronym word into lowercase parts. */
function splitCamelWord(raw: string): string[] {
  const separated = raw
    .replace(/([\p{Ll}\p{N}])([\p{Lu}])/gu, "$1 $2")
    .replace(/([\p{Lu}]+)([\p{Lu}][\p{Ll}])/gu, "$1 $2");
  const parts = separated.split(/\s+/u).filter((part) => part.length > 0);
  return parts.map((part) => normalizeLexicalSurface(part));
}

/** Split any structured token on separators, then camel boundaries. */
function splitStructuralParts(raw: string): string[] {
  const parts: string[] = [];
  const seen = new Set<string>();
  for (const segment of raw.split(/[^\p{L}\p{N}]+/u)) {
    if (segment.length === 0) continue;
    for (const piece of splitCamelWord(segment)) {
      if (piece.length === 0 || seen.has(piece)) continue;
      seen.add(piece);
      parts.push(piece);
    }
  }
  return parts;
}

function clamp(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  if (value < min) return min;
  if (value > max) return max;
  return value;
}

function clamp01(value: number): number {
  if (!Number.isFinite(value) || value <= 0) return 0;
  if (value >= 1) return 1;
  return value;
}

const PATH_PATTERN =
  /(?:(?:\p{L}[\p{L}\p{N}_-]*):)?(?:\.{1,2}\/)?(?:[\p{L}\p{N}_.-]+\/)+[\p{L}\p{N}_.-]+(?:#{1,2}[\p{L}\p{N}_.$-]+|::[\p{L}\p{N}_.$-]+)?/uy;
const FILE_SYMBOL_PATTERN =
  /\p{L}[\p{L}\p{N}_-]*(?:\.[\p{L}][\p{L}\p{N}_]*)+#{1,2}[\p{L}\p{N}_.$-]+/uy;
const VERSION_PATTERN =
  /[vV]\d+(?:\.\d+)*(?:-[0-9A-Za-z]+(?:[.-][0-9A-Za-z]+)*)?(?:\+[0-9A-Za-z]+(?:[.-][0-9A-Za-z]+)*)?|\d+(?:\.\d+){1,4}(?:-[0-9A-Za-z]+(?:[.-][0-9A-Za-z]+)*)?(?:\+[0-9A-Za-z]+(?:[.-][0-9A-Za-z]+)*)?/uy;
const DOTTED_KEY_PATTERN =
  /\p{L}[\p{L}\p{N}_]*(?:\.\p{L}[\p{L}\p{N}_]*)+/uy;
const HYPHEN_PATTERN = /\p{L}[\p{L}\p{N}]*(?:-[A-Za-z0-9]+)+/uy;
const SNAKE_PATTERN = /[\p{L}\p{N}]*(?:_[\p{L}\p{N}]+)+/uy;
const WORD_PATTERN = /[\p{L}\p{N}]+/uy;

interface RawTokenSpan {
  raw: string;
  kind: StructuredLexicalTokenKind;
  exact: boolean;
  pathPart: string;
  fragment: string;
  segments: string[];
}

function hasCamelBoundary(raw: string): boolean {
  return /[\p{Ll}\p{N}][\p{Lu}]/u.test(raw) || /[\p{Lu}]{2,}[\p{Lu}][\p{Ll}]/u.test(raw);
}

function classifyAlnumWord(raw: string): RawTokenSpan {
  const stripped = raw.toLowerCase();
  if (/^\d+(?:[.,]\d+)?$/u.test(raw)) {
    return { raw, kind: "number", exact: false, pathPart: "", fragment: "", segments: [] };
  }
  if (/^0x[0-9a-f]+$/iu.test(raw)) {
    return { raw, kind: "code", exact: true, pathPart: "", fragment: "", segments: [stripped] };
  }
  if (/^\p{Lu}[\p{Lu}\p{N}]{1,7}$/u.test(raw) && /\p{Lu}/u.test(raw) && !hasCamelBoundary(raw)) {
    return { raw, kind: "acronym", exact: true, pathPart: "", fragment: "", segments: [stripped] };
  }
  if (hasCamelBoundary(raw) && !/^[A-Z]+$/u.test(raw)) {
    return { raw, kind: "identifier", exact: true, pathPart: "", fragment: "", segments: splitStructuralParts(raw) };
  }
  if (/[A-Za-z]/u.test(raw) && /\d/u.test(raw) && raw.length <= 10) {
    return { raw, kind: "code", exact: true, pathPart: "", fragment: "", segments: [stripped] };
  }
  const normalized = normalizeLexicalSurface(raw);
  return { raw, kind: "word", exact: false, pathPart: "", fragment: "", segments: [normalized] };
}

function classifyHyphenated(raw: string): RawTokenSpan {
  const normalized = normalizeLexicalSurface(raw);
  const segments = splitStructuralParts(raw);
  const hasDigit = /\d/u.test(raw);
  const hasNumericSegment = raw.split("-").some((part) => /^\d+$/u.test(part));
  const hasUpper = /\p{Lu}/u.test(raw);
  if (hasNumericSegment || (hasDigit && hasUpper) || (/^[\p{Lu}\p{N}-]+$/u.test(raw) && hasDigit)) {
    return { raw, kind: "code", exact: true, pathPart: "", fragment: "", segments };
  }
  return {
    raw,
    kind: "identifier",
    exact: true,
    pathPart: "",
    fragment: "",
    segments: segments.length > 0 ? segments : [normalized],
  };
}

function classifyDotted(raw: string): RawTokenSpan {
  const normalized = normalizeLexicalSurface(raw);
  const segments = normalized.split(".").filter((part) => part.length > 0);
  const last = segments[segments.length - 1] ?? "";
  if (KNOWN_FILE_EXTENSIONS.has(last)) {
    return {
      raw,
      kind: "path",
      exact: true,
      pathPart: normalized,
      fragment: "",
      segments,
    };
  }
  return {
    raw,
    kind: "dotted_key",
    exact: true,
    pathPart: "",
    fragment: "",
    segments,
  };
}

function parsePathSpan(raw: string): RawTokenSpan {
  // Drop an optional `scheme:` prefix (e.g. `symbol:src/foo.ts#fn`).
  let body = raw;
  const schemeMatch = /^([\p{L}][\p{L}\p{N}_-]*):(.+)$/u.exec(raw);
  if (schemeMatch !== null && schemeMatch[2] !== undefined && schemeMatch[2].includes("/")) {
    body = schemeMatch[2];
  }
  const normalized = normalizeLexicalSurface(body);
  const hashIndex = normalized.search(/#|::/u);
  let pathPart = normalized;
  let fragment = "";
  if (hashIndex >= 0) {
    pathPart = normalized.slice(0, hashIndex);
    fragment = normalized.slice(hashIndex).replace(/^#{1,2}|^::/u, "");
  }
  const segments = splitStructuralParts(pathPart);
  if (fragment.length > 0) {
    for (const part of splitStructuralParts(fragment)) {
      if (!segments.includes(part)) segments.push(part);
    }
  }
  return { raw, kind: "path", exact: true, pathPart, fragment, segments };
}

function stickyMatch(pattern: RegExp, text: string, index: number): string | undefined {
  pattern.lastIndex = index;
  const match = pattern.exec(text);
  if (match === null) return undefined;
  return match[0];
}

function boundaryAfterOk(text: string, end: number): boolean {
  if (end >= text.length) return true;
  return !/[\p{L}\p{N}_]/u.test(text[end] ?? "");
}

function nextRawSpan(query: string, index: number): { span: RawTokenSpan; end: number } | undefined {
  const rest = query.slice(index);
  if (rest.length === 0) return undefined;
  const ch = query[index] ?? "";
  if (!/[\p{L}\p{N}_.\/#]/u.test(ch)) return undefined;

  // 1. Qualified path / symbol (`src/foo/bar.ts#fn`, `symbol:src/...`).
  const path = stickyMatch(PATH_PATTERN, query, index);
  if (path !== undefined && boundaryAfterOk(query, index + path.length)) {
    return { span: parsePathSpan(path), end: index + path.length };
  }
  // 2. `file.ts#fn` without slash.
  const fileSymbol = stickyMatch(FILE_SYMBOL_PATTERN, query, index);
  if (fileSymbol !== undefined && boundaryAfterOk(query, index + fileSymbol.length)) {
    return { span: parsePathSpan(fileSymbol), end: index + fileSymbol.length };
  }
  // 3. Versions (`v2.1.5`, `1.2.3`, `v2`), before dotted keys.
  const version = stickyMatch(VERSION_PATTERN, query, index);
  if (version !== undefined && boundaryAfterOk(query, index + version.length)) {
    const end = index + version.length;
    const afterDotDigit = query[end] === "." && /\d/u.test(query[end + 1] ?? "");
    if (!afterDotDigit) {
      const normalized = normalizeLexicalSurface(version);
      const segments = normalized.split(/[.\-+]/u).filter((part) => part.length > 0);
      return {
        span: {
          raw: version,
          kind: "version",
          exact: true,
          pathPart: "",
          fragment: "",
          segments,
        },
        end,
      };
    }
  }
  // 4. Dotted keys (`duration.unit`) and standalone filenames (`foo.ts`).
  const dotted = stickyMatch(DOTTED_KEY_PATTERN, query, index);
  if (dotted !== undefined && boundaryAfterOk(query, index + dotted.length)) {
    return { span: classifyDotted(dotted), end: index + dotted.length };
  }
  // 5. Hyphenated codes / kebab identifiers (`OB-14`, `ISO-8601`, `legacy-tax`).
  const hyphen = stickyMatch(HYPHEN_PATTERN, query, index);
  if (hyphen !== undefined && boundaryAfterOk(query, index + hyphen.length)) {
    return { span: classifyHyphenated(hyphen), end: index + hyphen.length };
  }
  // 6. snake_case identifiers.
  const snake = stickyMatch(SNAKE_PATTERN, query, index);
  if (snake !== undefined && boundaryAfterOk(query, index + snake.length)) {
    const segments = splitStructuralParts(snake);
    return {
      span: {
        raw: snake,
        kind: "identifier",
        exact: true,
        pathPart: "",
        fragment: "",
        segments: segments.length > 0 ? segments : [normalizeLexicalSurface(snake)],
      },
      end: index + snake.length,
    };
  }
  // 7. Plain alphanumeric word / camelCase / PascalCase / acronym / number.
  const word = stickyMatch(WORD_PATTERN, query, index);
  if (word !== undefined && boundaryAfterOk(query, index + word.length)) {
    return { span: classifyAlnumWord(word), end: index + word.length };
  }
  return undefined;
}

function resolveDocFreq(
  frequencies:
    | ReadonlyMap<string, number>
    | Readonly<Record<string, number>>
    | undefined,
  keys: readonly string[],
): number | undefined {
  if (frequencies === undefined) return undefined;
  let best: number | undefined;
  for (const key of keys) {
    let value: number | undefined;
    if (frequencies instanceof Map) {
      value = frequencies.get(key);
    } else {
      const record = frequencies as Readonly<Record<string, number>>;
      value = Object.prototype.hasOwnProperty.call(record, key) ? record[key] : undefined;
    }
    if (typeof value !== "number" || !Number.isFinite(value) || value < 0) continue;
    // A token is as common as its most frequent variant.
    if (best === undefined || value > best) best = value;
  }
  return best;
}

function heuristicIdf(
  kind: StructuredLexicalTokenKind,
  canonical: string,
  segments: readonly string[],
): number {
  if (kind === "stopword") return 0.15;
  const length = Math.max(1, canonical.length);
  let idf = 0.7 + Math.log2(1 + Math.min(length, 28) / 4);
  switch (kind) {
    case "path":
      idf += 1.6;
      break;
    case "version":
      idf += 1.5;
      break;
    case "code":
      idf += 1.4;
      break;
    case "dotted_key":
      idf += 1.2;
      break;
    case "identifier":
      idf += 0.9;
      break;
    case "acronym":
      idf += 0.8;
      break;
    case "number":
      idf += 0.5;
      break;
    default:
      break;
  }
  if (/\d/u.test(canonical)) idf += 0.35;
  if (segments.length >= 2) idf += 0.3;
  if (canonical.includes("_") || canonical.includes("/") || canonical.includes(".")) idf += 0.2;
  return clamp(idf, 0.3, 4.5);
}

function structuralPriority(kind: StructuredLexicalTokenKind): number {
  switch (kind) {
    case "path":
      return 2.2;
    case "version":
      return 1.9;
    case "code":
      return 1.7;
    case "dotted_key":
      return 1.5;
    case "identifier":
      return 1.35;
    case "acronym":
      return 1.1;
    case "number":
      return 0.85;
    case "stopword":
      return 0.25;
    default:
      return 1;
  }
}

function fetchDocumentFrequency(
  frequencies:
    | ReadonlyMap<string, number>
    | Readonly<Record<string, number>>
    | undefined,
  keys: readonly string[],
): number | undefined {
  return resolveDocFreq(frequencies, keys);
}

/**
 * Structure-preserving, bilingual query tokenizer.
 *
 * Scans the query left to right and preserves exact structured forms as
 * atomic tokens while emitting their split sub-tokens. Stopwords are omitted
 * unless `keepStopwords` is set; tokens keep first-appearance order and are
 * deduplicated (`frequency` / `weight` reflect repeats).
 */
export function extractStructuredLexicalTokens(
  query: string,
  options: StructuredLexicalExtractionOptions = {},
): StructuredLexicalToken[] {
  const text = typeof query === "string" ? query.normalize("NFKC") : String(query ?? "");
  if (text.length === 0) return [];
  const keepStopwords = options.keepStopwords === true;
  const frequencies = options.documentFrequencies;
  const corpusSizeRaw = options.corpusSize;
  let corpusSize =
    typeof corpusSizeRaw === "number" && Number.isFinite(corpusSizeRaw) && corpusSizeRaw > 0
      ? corpusSizeRaw
      : 0;
  if (corpusSize === 0 && frequencies !== undefined) {
    const values = frequencies instanceof Map ? [...frequencies.values()] : Object.values(frequencies);
    let maxFreq = 0;
    for (const value of values) {
      if (typeof value === "number" && Number.isFinite(value) && value > maxFreq) maxFreq = value;
    }
    corpusSize = Math.max(maxFreq + 1, 1);
  }

  const tokens: StructuredLexicalToken[] = [];
  const byKey = new Map<string, StructuredLexicalToken>();
  let position = 0;
  let index = 0;

  while (index < text.length) {
    const next = nextRawSpan(text, index);
    if (next === undefined) {
      index += 1;
      continue;
    }
    index = next.end;
    const span = next.span;
    const canonical = normalizeLexicalSurface(span.raw);
    if (canonical.length === 0) continue;

    const stopword = span.kind === "word" && isRetrievalStopword(canonical);
    const kind: StructuredLexicalTokenKind = stopword ? "stopword" : span.kind;
    if (stopword && !keepStopwords) continue;

    const variants = new Set<string>();
    const addVariant = (value: string): void => {
      if (typeof value === "string" && value.length > 0 && !variants.has(value)) variants.add(value);
    };
    if (span.kind === "word") {
      for (const variant of lexicalWordVariants(span.raw)) addVariant(variant);
    } else {
      for (const variant of lexicalWordVariants(canonical)) addVariant(variant);
      addVariant(canonical);
      if (span.segments.length >= 2) {
        const joined = span.segments.join("");
        if (joined.length > 0) addVariant(joined);
      }
    }

    const subtokens: string[] = [];
    const seenSub = new Set<string>();
    for (const part of span.segments) {
      if (part.length === 0 || seenSub.has(part)) continue;
      seenSub.add(part);
      subtokens.push(part);
    }

    const compoundParts: string[] = [];
    if (span.kind === "word" && canonical.length >= 10) {
      const simpleCanonical = simpleFoldGerman(canonical);
      const rawParts = splitGermanCompound(span.raw);
      const parts =
        rawParts.length > 0
          ? rawParts
          : simpleCanonical !== canonical
            ? splitGermanCompound(simpleCanonical)
            : splitGermanCompound(canonical);
      for (const part of parts) {
        const normalizedPart = normalizeLexicalSurface(part);
        if (normalizedPart.length === 0 || compoundParts.includes(normalizedPart)) continue;
        compoundParts.push(normalizedPart);
      }
    }

    const lookupKeys = [...variants];
    const observedDf = fetchDocumentFrequency(frequencies, lookupKeys);
    const idf =
      observedDf !== undefined
        ? Math.max(IDF_FLOOR, Math.log((corpusSize + 1) / (observedDf + 1)))
        : heuristicIdf(kind, canonical, span.segments);
    const weight = idf * structuralPriority(kind);
    const variantList = [...variants];

    const dedupeKey = `${kind}\u0000${canonical}`;
    const existing = byKey.get(dedupeKey);
    if (existing !== undefined) {
      existing.frequency += 1;
      continue;
    }

    const token: StructuredLexicalToken = {
      raw: span.raw,
      canonical,
      kind,
      exact: span.exact && kind !== "stopword",
      subtokens,
      variants: variantList,
      compoundParts,
      stopword,
      idf,
      weight,
      position,
      frequency: 1,
      pathPart: span.pathPart,
      fragment: span.fragment,
      segments: span.segments,
    };
    byKey.set(dedupeKey, token);
    tokens.push(token);
    position += 1;
  }

  return tokens;
}

// ---------------------------------------------------------------------------
// 2. Safe tiered FTS5 query builder
// ---------------------------------------------------------------------------

export type StructuredFtsTierKind = "exact" | "rare_and" | "relaxed_or";

export interface StructuredFtsQueryTier {
  tier: StructuredFtsTierKind;
  /** Human-readable tier label (`exact_phrase`, `rare_and`, `relaxed_or`). */
  label: "exact_phrase" | "rare_and" | "relaxed_or";
  /** Complete FTS5 MATCH expression; `""` when the tier has no usable term. */
  expression: string;
  /** Raw terms/groups included in this tier (diagnostic order). */
  terms: string[];
  precision: "high" | "medium" | "low";
}

export interface StructuredFtsQuerySet {
  /** Canonical token list used to build the tiers. */
  tokens: StructuredLexicalToken[];
  /** Exact phrase / identifier tier expression. */
  exact: string;
  /** Rare-term AND tier expression. */
  rareAnd: string;
  /** Relaxed OR fallback expression. */
  relaxedOr: string;
  /** All three tiers, precision order. */
  tiers: StructuredFtsQueryTier[];
  /** Non-empty expressions in precision order (exact → rareAnd → relaxedOr). */
  expressions: string[];
  /** True when at least one tier has a non-empty expression. */
  hasTerms: boolean;
}

export interface StructuredFtsQueryOptions {
  /** Max terms/groups in the exact tier (default 8). */
  maxExactTerms?: number;
  /** Max terms/groups in the rare AND tier (default 6). */
  maxRareTerms?: number;
  /** Max terms/groups in the relaxed OR tier (default 16). */
  maxRelaxedTerms?: number;
  /** Passed through to the tokenizer when given a raw query. */
  corpusSize?: number;
  documentFrequencies?:
    | ReadonlyMap<string, number>
    | Readonly<Record<string, number>>;
  keepStopwords?: boolean;
}

const FTS_CONTROL_CHARS = /[\u0000-\u001f\u007f]/gu;

/**
 * Quote one term as an FTS5 string literal. Returns `""` when the term has no
 * letter/digit left after control-character stripping. Embedded double quotes
 * are doubled per the FTS5 string-literal grammar, and surrounding whitespace
 * is collapsed so the phrase never depends on accidental whitespace.
 */
export function escapeFts5Phrase(term: string): string {
  const raw = typeof term === "string" ? term : String(term ?? "");
  if (raw.length === 0) return "";
  const cleaned = raw
    .normalize("NFKC")
    .replace(FTS_CONTROL_CHARS, " ")
    .replace(/\s+/gu, " ")
    .trim();
  // FTS5 needs at least one token character; punctuation-only phrases are empty.
  if (!/[\p{L}\p{N}]/u.test(cleaned)) return "";
  return `"${cleaned.replace(/"/gu, '""')}"`;
}

function groupFtsVariants(terms: readonly string[], maxVariants = 4): string {
  const quoted: string[] = [];
  const seen = new Set<string>();
  for (const term of terms) {
    const escaped = escapeFts5Phrase(term);
    if (escaped.length === 0 || seen.has(escaped)) continue;
    seen.add(escaped);
    quoted.push(escaped);
    if (quoted.length >= maxVariants) break;
  }
  if (quoted.length === 0) return "";
  if (quoted.length === 1) return quoted[0]!;
  return `(${quoted.join(" OR ")})`;
}

function termGroupForToken(token: StructuredLexicalToken): string {
  // Exact structured forms stay atomic; variants cover umlaut/compound folds.
  const terms: string[] = [token.raw];
  if (token.kind === "word") {
    for (const variant of token.variants) terms.push(variant);
    if (terms.length === 1) terms.push(token.canonical);
  } else if (token.kind === "identifier" || token.kind === "path" || token.kind === "dotted_key") {
    terms.push(token.canonical);
  } else if (token.kind === "version" || token.kind === "code") {
    // Keep versions/codes atomic so numeric pieces cannot collapse versions.
    terms.push(token.canonical);
  } else if (token.kind === "acronym" || token.kind === "number") {
    terms.push(token.canonical);
  }
  return groupFtsVariants(terms);
}

function isStructuredExactToken(token: StructuredLexicalToken): boolean {
  return (
    token.kind === "identifier" ||
    token.kind === "path" ||
    token.kind === "version" ||
    token.kind === "code" ||
    token.kind === "dotted_key" ||
    token.kind === "acronym"
  );
}

function joinFtsGroups(groups: readonly string[], operator: "AND" | "OR"): string {
  const filtered = groups.filter((group) => group.length > 0);
  if (filtered.length === 0) return "";
  if (filtered.length === 1) return filtered[0]!;
  return filtered.join(` ${operator} `);
}

function resolvePositiveInt(value: number | undefined, fallback: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  const floored = Math.floor(value);
  return floored > 0 ? floored : fallback;
}

function tokenInputToTokens(
  input: string | readonly StructuredLexicalToken[],
  options: StructuredFtsQueryOptions,
): StructuredLexicalToken[] {
  if (typeof input === "string") {
    return extractStructuredLexicalTokens(input, {
      corpusSize: options.corpusSize,
      documentFrequencies: options.documentFrequencies,
      keepStopwords: options.keepStopwords,
    });
  }
  return [...input];
}

/**
 * Build three tiered, FTS5-safe MATCH expressions for a query.
 *
 * - `exact`: quoted exact structured identifiers/symbols/versions/codes/dotted
 *   keys joined with AND; when the query has only generic words, the quoted
 *   full query phrase (or the single quoted token).
 * - `rareAnd`: the highest-IDF terms (structured forms plus rare content
 *   words) joined with AND — high precision, keeps rare technical terms.
 * - `relaxedOr`: quoted tokens, style/umlaut variants and split sub-tokens
 *   joined with OR — recall fallback. Version/code tokens stay atomic so
 *   `v1.2.0` is never OR-ed into `1`/`2`/`0` and cannot match `v2.1.0` by
 *   numeric coincidence.
 *
 * Every emitted term is an FTS5 quoted string literal; all joins are explicit
 * uppercase operators. A query with no letter/digit tokens yields empty tiers
 * (`hasTerms: false`), never an invalid expression.
 */
export function buildStructuredFtsQueries(
  input: string | readonly StructuredLexicalToken[],
  options: StructuredFtsQueryOptions = {},
): StructuredFtsQuerySet {
  const tokens = tokenInputToTokens(input, options);
  const maxExact = resolvePositiveInt(options.maxExactTerms, 8);
  const maxRare = resolvePositiveInt(options.maxRareTerms, 6);
  const maxRelaxed = resolvePositiveInt(options.maxRelaxedTerms, 16);

  const exactGroups: string[] = [];
  const exactTerms: string[] = [];
  const structured = tokens.filter((token) => isStructuredExactToken(token));
  if (structured.length > 0) {
    for (const token of structured) {
      if (exactGroups.length >= maxExact) break;
      const group = termGroupForToken(token);
      if (group.length === 0) continue;
      exactGroups.push(group);
      exactTerms.push(token.raw);
    }
  } else if (tokens.length > 0) {
    if (tokens.length === 1) {
      const token = tokens[0]!;
      const group = termGroupForToken(token);
      if (group.length > 0) {
        exactGroups.push(group);
        exactTerms.push(token.raw);
      }
    } else {
      const rawQuery = tokens.map((token) => token.raw).join(" ");
      const phrase = escapeFts5Phrase(rawQuery);
      if (phrase.length > 0) {
        exactGroups.push(phrase);
        exactTerms.push(rawQuery);
      } else {
        for (const token of tokens.slice(0, maxExact)) {
          const group = termGroupForToken(token);
          if (group.length === 0) continue;
          exactGroups.push(group);
          exactTerms.push(token.raw);
        }
      }
    }
  }
  const exact = joinFtsGroups(exactGroups, "AND");

  // Rare AND: highest IDF first; structured tokens get a small tie-break boost.
  const rareRanked = [...tokens]
    .filter((token) => !token.stopword && escapeFts5Phrase(token.raw).length > 0)
    .sort((a, b) => {
      const aScore = a.weight;
      const bScore = b.weight;
      if (bScore !== aScore) return bScore - aScore;
      if (a.position !== b.position) return a.position - b.position;
      return a.canonical < b.canonical ? -1 : a.canonical > b.canonical ? 1 : 0;
    });
  const rareGroups: string[] = [];
  const rareTerms: string[] = [];
  const usedRareKeys = new Set<string>();
  for (const token of rareRanked) {
    if (rareGroups.length >= maxRare) break;
    const group = termGroupForToken(token);
    if (group.length === 0 || usedRareKeys.has(group)) continue;
    usedRareKeys.add(group);
    rareGroups.push(group);
    rareTerms.push(token.raw);
  }
  const rareAnd = joinFtsGroups(rareGroups, "AND");

  // Relaxed OR: full tokens + variants + safe split sub-tokens/compound parts.
  const relaxedGroups: string[] = [];
  const relaxedTerms: string[] = [];
  const usedRelaxed = new Set<string>();
  const pushRelaxedTerm = (term: string): boolean => {
    if (relaxedGroups.length >= maxRelaxed) return false;
    const escaped = escapeFts5Phrase(term);
    if (escaped.length === 0 || usedRelaxed.has(escaped)) return true;
    // Avoid standalone one-character alphabetic noise.
    if (term.trim().length === 1 && /^\p{L}$/u.test(term.trim())) return true;
    usedRelaxed.add(escaped);
    relaxedGroups.push(escaped);
    relaxedTerms.push(term);
    return true;
  };

  for (const token of tokens) {
    if (relaxedGroups.length >= maxRelaxed) break;
    if (token.stopword) continue;
    const fullGroup = termGroupForToken(token);
    if (fullGroup.length > 0 && !usedRelaxed.has(fullGroup)) {
      // Add the raw token first, then its umlaut/word variants.
      if (!pushRelaxedTerm(token.raw)) break;
      if (token.kind === "word") {
        for (const variant of token.variants) {
          if (variant === token.canonical) continue;
          if (!pushRelaxedTerm(variant)) break;
        }
      }
    }
    if (token.kind === "version" || token.kind === "code") continue;
    for (const sub of token.subtokens) {
      if (relaxedGroups.length >= maxRelaxed) break;
      if (!pushRelaxedTerm(sub)) break;
    }
    for (const part of token.compoundParts) {
      if (relaxedGroups.length >= maxRelaxed) break;
      if (!pushRelaxedTerm(part)) break;
    }
    for (const variant of token.variants) {
      if (relaxedGroups.length >= maxRelaxed) break;
      if (variant === token.canonical) continue;
      if (!pushRelaxedTerm(variant)) break;
    }
  }
  const relaxedOr = joinFtsGroups(relaxedGroups, "OR");

  const tiers: StructuredFtsQueryTier[] = [
    {
      tier: "exact",
      label: "exact_phrase",
      expression: exact,
      terms: exactTerms,
      precision: "high",
    },
    {
      tier: "rare_and",
      label: "rare_and",
      expression: rareAnd,
      terms: rareTerms,
      precision: "medium",
    },
    {
      tier: "relaxed_or",
      label: "relaxed_or",
      expression: relaxedOr,
      terms: relaxedTerms,
      precision: "low",
    },
  ];
  const expressions = tiers
    .map((tier) => tier.expression)
    .filter((expression) => expression.length > 0);

  return {
    tokens,
    exact,
    rareAnd,
    relaxedOr,
    tiers,
    expressions,
    hasTerms: expressions.length > 0,
  };
}

// ---------------------------------------------------------------------------
// 3. Exact-identifier, property-aware lexical scorer
// ---------------------------------------------------------------------------

export type StructuredLexicalCandidateKind =
  | "code_definition"
  | "code_reference"
  | "comment"
  | "prose"
  | "config"
  | "unknown";

export interface StructuredLexicalCandidate {
  id: string;
  content: string;
  title?: string;
  path?: string;
  symbol?: string;
  kind?: StructuredLexicalCandidateKind | string;
  isComment?: boolean;
  /** Precomputed BM25 relevance magnitude (e.g. `-bm25(...)` or `max(0, -rank)`). */
  bm25?: number;
  /** Explicit document version metadata (e.g. `"v2.1.5"`). */
  version?: string;
  /** Structured property map or key list (`duration.unit` → `"ms"`). */
  properties?: Readonly<Record<string, string>> | readonly string[];
  /** Extra searchable fields (e.g. `{ signature: "...", heading: "..." }`). */
  fields?: Readonly<Record<string, string>>;
}

export type StructuredLexicalMatchContext =
  | "definition"
  | "reference"
  | "prose"
  | "comment"
  | "none";

export interface StructuredLexicalFusionWeights {
  exact: number;
  rareIdf: number;
  proximity: number;
  bm25: number;
}

export const DEFAULT_STRUCTURED_LEXICAL_WEIGHTS: StructuredLexicalFusionWeights = {
  exact: 0.36,
  rareIdf: 0.28,
  proximity: 0.14,
  bm25: 0.22,
};

export interface StructuredLexicalScoreOptions {
  corpusSize?: number;
  documentFrequencies?:
    | ReadonlyMap<string, number>
    | Readonly<Record<string, number>>;
  keepStopwords?: boolean;
  weights?: Partial<StructuredLexicalFusionWeights>;
  bm25Saturation?: number;
  averageDocumentLength?: number;
  proximityWindowChars?: number;
  /** Max results for {@link scoreStructuredLexicalCandidates}. */
  maxResults?: number;
  /** Minimum fused score for {@link scoreStructuredLexicalCandidates}. */
  minScore?: number;
}

export interface StructuredLexicalScore {
  id: string;
  /** Fused score clamped to `[0, 1]`. */
  score: number;
  /** IDF-weighted fraction carried by exact structured tokens (context-adjusted). */
  exactScore: number;
  /** Rare-token IDF weighted query coverage (context-adjusted), in `[0, 1]`. */
  rareIdfScore: number;
  /** Unweighted context-adjusted query token coverage, in `[0, 1]`. */
  coverage: number;
  /** Ordered bigram proximity score, in `[0, 1]`. */
  bigramScore: number;
  /** BM25 component normalized to `[0, 1]`. */
  bm25Score: number;
  /** Lexical mix before bonuses and penalties. */
  fusedBase: number;
  definitionBonus: number;
  commentPenalty: number;
  versionPenalty: number;
  propertyPenalty: number;
  symbolPenalty: number;
  nearNamePenalty: number;
  /** Total penalty subtracted (bounded). */
  totalPenalty: number;
  matchedExact: string[];
  matchedRare: string[];
  matchedSubtokens: string[];
  versionMatches: string[];
  versionMismatches: string[];
  propertyMatches: string[];
  propertyMismatches: string[];
  definitionHits: number;
  referenceHits: number;
  commentHits: number;
  /** True when structured tokens matched only inside comments. */
  incidentalCommentOnly: boolean;
  /** Strongest context among structured exact matches. */
  matchContext: StructuredLexicalMatchContext;
}

interface MatchContextResult {
  context: StructuredLexicalMatchContext;
  definitionHits: number;
  referenceHits: number;
  commentHits: number;
  propertyContext: boolean;
}

interface OccurrenceSearch {
  found: boolean;
  strength: number;
  exact: boolean;
  count: number;
  offsets: number[];
  matchedVariant: string;
}

interface CandidatePlanes {
  /** Scanned raw content (bounded). */
  content: string;
  translit: string;
  simple: string;
  /** All searchable fields concatenated with `\n`, normalized. */
  allTranslit: string;
  allSimple: string;
  metadata: string[];
  metadataTranslit: string[];
  metadataSimple: string[];
  forcedComment: boolean;
  forcedDefinition: boolean;
}

function normalizeMetadata(candidate: StructuredLexicalCandidate): string[] {
  const metadata: string[] = [];
  if (typeof candidate.title === "string" && candidate.title.length > 0) metadata.push(candidate.title);
  if (typeof candidate.path === "string" && candidate.path.length > 0) metadata.push(candidate.path);
  if (typeof candidate.symbol === "string" && candidate.symbol.length > 0) metadata.push(candidate.symbol);
  if (typeof candidate.version === "string" && candidate.version.length > 0) metadata.push(candidate.version);
  if (Array.isArray(candidate.properties)) {
    for (const key of candidate.properties) {
      if (typeof key === "string" && key.length > 0) metadata.push(key);
    }
  } else if (candidate.properties !== undefined && typeof candidate.properties === "object") {
    for (const key of Object.keys(candidate.properties)) metadata.push(key);
  }
  if (candidate.fields !== undefined) {
    for (const value of Object.values(candidate.fields)) {
      if (typeof value === "string" && value.length > 0) metadata.push(value);
    }
  }
  return metadata;
}

const PLANES_CONTENT_CACHE = new Map<string, CandidatePlanes>();
const PLANES_CONTENT_CACHE_LIMIT = 8192;
const PLANES_METADATA_CACHE = new Map<string, CandidatePlanes>();
const PLANES_METADATA_CACHE_LIMIT = 8192;

function cachePlanes(
  cache: Map<string, CandidatePlanes>,
  limit: number,
  key: string,
  planes: CandidatePlanes,
): CandidatePlanes {
  if (cache.size >= limit) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
  cache.set(key, planes);
  return planes;
}

function buildCandidatePlanes(candidate: StructuredLexicalCandidate): CandidatePlanes {
  const rawContent = typeof candidate.content === "string" ? candidate.content : String(candidate.content ?? "");
  const content =
    rawContent.length > MAX_LEXICAL_CANDIDATE_SCAN_CHARS
      ? rawContent.slice(0, MAX_LEXICAL_CANDIDATE_SCAN_CHARS)
      : rawContent;
  const metadata = normalizeMetadata(candidate);
  const cacheKey =
    metadata.length === 0 ? content : `${content}\u0000${metadata.join("\u0001")}`;
  const cache =
    metadata.length === 0 ? PLANES_CONTENT_CACHE : PLANES_METADATA_CACHE;
  const cachedPlanes = cache.get(cacheKey);
  if (cachedPlanes !== undefined) {
    cache.delete(cacheKey);
    cache.set(cacheKey, cachedPlanes);
    return cachedPlanes;
  }
  const metadataTranslit = metadata.map((value) => normalizeLexicalSurface(value));
  const metadataSimple = metadata.map((value) => foldLexicalSimple(value));

  const contentAscii = isAsciiText(content);
  const translit = normalizeLexicalSurface(content);
  const simple = contentAscii ? translit : foldLexicalSimple(content);
  const allTranslit = [translit, ...metadataTranslit].join("\n");
  const allSimple =
    contentAscii && metadata.every(isAsciiText)
      ? allTranslit
      : [simple, ...metadataSimple].join("\n");

  const kind = typeof candidate.kind === "string" ? candidate.kind : "";
  const forcedComment = candidate.isComment === true || kind === "comment";
  const forcedDefinition = kind === "code_definition";

  return cachePlanes(
    cache,
    metadata.length === 0 ? PLANES_CONTENT_CACHE_LIMIT : PLANES_METADATA_CACHE_LIMIT,
    cacheKey,
    {
      content,
      translit,
      simple,
      allTranslit,
      allSimple,
      metadata,
      metadataTranslit,
      metadataSimple,
      forcedComment,
      forcedDefinition,
    },
  );
}

function isWordChar(ch: string | undefined): boolean {
  if (ch === undefined || ch.length === 0) return false;
  const code = ch.charCodeAt(0);
  if (
    (code >= 48 && code <= 57) ||
    (code >= 65 && code <= 90) ||
    (code >= 97 && code <= 122) ||
    code === 95
  ) {
    return true;
  }
  if (code < 128) return false;
  return /[\p{L}\p{N}_]/u.test(ch);
}

/**
 * Find boundary-aware occurrences of `needle` in `haystack`. Version-shaped
 * needles reject punctuated numeric continuations (`v2.1` inside `v2.1.5`)
 * and `legacy_tax` rejects `legacy_tax2`.
 */
function findOccurrences(
  haystack: string,
  needle: string,
  options: { version: boolean; limit: number },
): number[] {
  if (needle.length === 0 || haystack.length < needle.length) return [];
  const offsets: number[] = [];
  let from = 0;
  while (from <= haystack.length - needle.length && offsets.length < options.limit) {
    const at = haystack.indexOf(needle, from);
    if (at < 0) break;
    from = at + 1;
    const before = at > 0 ? haystack[at - 1] : undefined;
    const afterIndex = at + needle.length;
    const after = afterIndex < haystack.length ? haystack[afterIndex] : undefined;
    if (isWordChar(before) || isWordChar(after)) continue;
    if (options.version) {
      if (after === "." && /\d/u.test(haystack[afterIndex + 1] ?? "")) continue;
      if (before === "." && /\d/u.test(haystack[at - 2] ?? "")) continue;
      if (after === "-" && /[0-9A-Za-z]/u.test(haystack[afterIndex + 1] ?? "")) continue;
      if (before === "-" && /[0-9A-Za-z]/u.test(haystack[at - 2] ?? "")) continue;
      if (before === "v" && /\d/u.test(haystack[at - 2] ?? "")) continue;
    }
    offsets.push(at);
  }
  return offsets;
}

function searchPlane(
  planes: CandidatePlanes,
  needles: readonly string[],
  version: boolean,
  metadataOnly = false,
): OccurrenceSearch {
  const duplicatePlanes = !metadataOnly && planes.allSimple === planes.allTranslit;
  const haystacks = metadataOnly
    ? [...planes.metadataTranslit, ...planes.metadataSimple]
    : duplicatePlanes
      ? [planes.allTranslit]
      : [planes.allTranslit, planes.allSimple];
  const offsets: number[] = [];
  let matchedVariant = "";
  for (const needle of needles) {
    if (needle.length === 0) continue;
    for (const haystack of haystacks) {
      const found = findOccurrences(haystack, needle, {
        version,
        limit: MAX_OCCURRENCES_PER_TOKEN,
      });
      if (found.length > 0 && matchedVariant.length === 0) matchedVariant = needle;
      if (duplicatePlanes) {
        // Preserve the historical double-plane offset count exactly without
        // scanning the identical ASCII simple plane a second time.
        for (let pass = 0; pass < 2; pass += 1) {
          for (const offset of found) {
            if (offsets.length < MAX_OCCURRENCES_PER_TOKEN) offsets.push(offset);
          }
        }
      } else {
        for (const offset of found) {
          if (offsets.length < MAX_OCCURRENCES_PER_TOKEN) offsets.push(offset);
        }
      }
    }
    if (offsets.length >= MAX_OCCURRENCES_PER_TOKEN) break;
  }
  offsets.sort((a, b) => a - b);
  return {
    found: offsets.length > 0,
    strength: offsets.length > 0 ? 1 : 0,
    exact: offsets.length > 0,
    count: offsets.length,
    offsets,
    matchedVariant,
  };
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

const TOKEN_NEEDLES_CACHE = new WeakMap<StructuredLexicalToken, string[]>();
const PATH_NEEDLES_CACHE = new WeakMap<StructuredLexicalToken, PathParts>();

function tokenSearchNeedles(token: StructuredLexicalToken): string[] {
  const cached = TOKEN_NEEDLES_CACHE.get(token);
  if (cached !== undefined) return cached;
  const needles: string[] = [];
  const add = (value: string): void => {
    if (value.length > 0 && !needles.includes(value)) needles.push(value);
  };
  add(token.canonical);
  for (const variant of token.variants) add(variant);
  if (token.kind === "word") {
    for (const variant of lexicalWordVariants(token.raw)) add(variant);
  }
  TOKEN_NEEDLES_CACHE.set(token, needles);
  return needles;
}

interface PathParts {
  pathPart: string;
  fragment: string;
  needles: string[];
}

function pathNeedles(token: StructuredLexicalToken): PathParts {
  const cached = PATH_NEEDLES_CACHE.get(token);
  if (cached !== undefined) return cached;
  const needles: string[] = [];
  const add = (value: string): void => {
    if (value.length > 0 && !needles.includes(value)) needles.push(value);
  };
  add(token.canonical);
  add(token.pathPart);
  for (const variant of token.variants) add(variant);
  if (token.fragment.length > 0) add(token.fragment);
  const parts = { pathPart: token.pathPart, fragment: token.fragment, needles };
  PATH_NEEDLES_CACHE.set(token, parts);
  return parts;
}

function candidateHasTokenWord(haystack: string, keys: readonly string[]): boolean {
  for (const key of keys) {
    if (key.length === 0) continue;
    if (findOccurrences(haystack, key, { version: false, limit: 1 }).length > 0) return true;
  }
  return false;
}

interface TokenMatch {
  strength: number;
  exact: boolean;
  matchedSubtokens: string[];
  offsets: number[];
  versionRelation: "exact" | "prefix" | "mismatch" | "none";
  matchedVersion: string;
  propertyRelation: "exact" | "sibling" | "none";
  siblingProperty: string;
  symbolRelation: "exact" | "wrong_fragment" | "wrong_path" | "none";
  nearName: boolean;
  nearNameValue: string;
  matchedVariant: string;
}

function emptyTokenMatch(): TokenMatch {
  return {
    strength: 0,
    exact: false,
    matchedSubtokens: [],
    offsets: [],
    versionRelation: "none",
    matchedVersion: "",
    propertyRelation: "none",
    siblingProperty: "",
    symbolRelation: "none",
    nearName: false,
    nearNameValue: "",
    matchedVariant: "",
  };
}

function extractCandidateVersions(planes: CandidatePlanes): string[] {
  const versions: string[] = [];
  const seen = new Set<string>();
  const pattern =
    /(?<![\p{L}\p{N}_.-])[vV]?\d+(?:\.\d+){1,4}(?:-[0-9A-Za-z]+(?:[.-][0-9A-Za-z]+)*)?(?![\p{L}\p{N}_])/gu;
  for (const source of [planes.content, ...planes.metadata]) {
    for (const match of source.matchAll(pattern)) {
      const normalized = normalizeLexicalSurface(match[0]);
      if (normalized.length > 0 && !seen.has(normalized)) {
        seen.add(normalized);
        versions.push(normalized);
      }
    }
  }
  return versions;
}

function versionSegments(version: string): string[] {
  return version
    .replace(/^v/u, "")
    .split(/[.\-+]/u)
    .filter((part) => part.length > 0);
}

function versionRelationOf(
  queryVersion: string,
  candidateVersion: string,
): "exact" | "prefix" | "mismatch" {
  const q = normalizeLexicalSurface(queryVersion).replace(/^v/u, "");
  const c = normalizeLexicalSurface(candidateVersion).replace(/^v/u, "");
  if (q === c) return "exact";
  const qs = versionSegments(q);
  const cs = versionSegments(c);
  const shorter = qs.length <= cs.length ? qs : cs;
  const longer = qs.length <= cs.length ? cs : qs;
  if (shorter.length > 0 && shorter.every((part, index) => longer[index] === part)) {
    return "prefix";
  }
  return "mismatch";
}

const PLANES_IDENTIFIERS_CACHE = new WeakMap<CandidatePlanes, string[]>();

function candidateTextIdentifiers(text: string): string[] {
  const tokens = text.match(/[\p{L}\p{N}_][\p{L}\p{N}_-]*/gu) ?? [];
  const result: string[] = [];
  const seen = new Set<string>();
  for (const token of tokens) {
    if (!/[_\-]|[\p{Ll}][\p{Lu}]/u.test(token)) continue;
    const normalized = normalizeLexicalSurface(token);
    if (normalized.length < 4 || seen.has(normalized)) continue;
    seen.add(normalized);
    result.push(normalized);
  }
  return result;
}

function candidatePlanesIdentifiers(planes: CandidatePlanes): string[] {
  const cached = PLANES_IDENTIFIERS_CACHE.get(planes);
  if (cached !== undefined) return cached;
  const identifiers = candidateTextIdentifiers(planes.content);
  PLANES_IDENTIFIERS_CACHE.set(planes, identifiers);
  return identifiers;
}

function isNearName(queryCanonical: string, candidateToken: string): boolean {
  if (queryCanonical.length < 4 || candidateToken.length < 4) return false;
  if (queryCanonical === candidateToken) return false;
  const qParts = queryCanonical.split(/[_\-]/u).filter((part) => part.length > 0);
  const cParts = candidateToken.split(/[_\-]/u).filter((part) => part.length > 0);
  if (qParts.length >= 2 && cParts.length >= 2) {
    if (qParts[0] === cParts[0] && qParts[qParts.length - 1] !== cParts[cParts.length - 1]) {
      return true;
    }
  }
  // High character-prefix similarity (e.g. `legacy_ta` vs `legacy_tariff`).
  let common = 0;
  const minLength = Math.min(queryCanonical.length, candidateToken.length);
  while (common < minLength && queryCanonical[common] === candidateToken[common]) common += 1;
  if (common >= 5 && common / Math.max(queryCanonical.length, candidateToken.length) >= 0.6) {
    return true;
  }
  // Same length-3 stem with a small edit distance on short identifiers.
  if (Math.abs(queryCanonical.length - candidateToken.length) <= 2) {
    let shared = 0;
    const limit = Math.min(queryCanonical.length, candidateToken.length);
    for (let index = 0; index < limit; index += 1) {
      if (queryCanonical[index] === candidateToken[index]) shared += 1;
    }
    if (shared >= queryCanonical.length - 1 && queryCanonical.length >= 6) return true;
  }
  return false;
}

function computeTokenMatch(
  token: StructuredLexicalToken,
  planes: CandidatePlanes,
  candidateVersions: readonly string[],
): TokenMatch {
  const match = emptyTokenMatch();
  const versionShaped = token.kind === "version";
  const needles = tokenSearchNeedles(token);

  if (token.kind === "path") {
    const parts = pathNeedles(token);
    const full = searchPlane(planes, parts.needles.filter((needle) => needle !== parts.pathPart || parts.fragment.length === 0), versionShaped);
    // Full-symbol search should prefer the complete canonical/fragment form.
    const fullNeedles = token.fragment.length > 0
      ? [token.canonical, ...token.variants.filter((variant) => variant.includes("#") || variant.includes("::"))]
      : [token.canonical, token.pathPart, ...token.variants];
    const fullMatch = searchPlane(planes, fullNeedles, false);
    if (fullMatch.found) {
      match.strength = 1;
      match.exact = true;
      match.offsets = fullMatch.offsets;
      match.matchedVariant = fullMatch.matchedVariant;
      match.symbolRelation = "exact";
      return match;
    }
    // Metadata path + definition/mention of the fragment also constitutes a hit.
    if (parts.fragment.length > 0) {
      const pathNeedlesList = [parts.pathPart];
      const pathMatch = searchPlane(planes, pathNeedlesList, false);
      const fragmentMatch = searchPlane(planes, [parts.fragment, ...token.variants.filter((variant) => !variant.includes("/") && !variant.includes("#"))], false);
      if (pathMatch.found && fragmentMatch.found) {
        match.strength = 1;
        match.exact = true;
        match.offsets = fragmentMatch.offsets;
        match.matchedVariant = parts.fragment;
        match.symbolRelation = "exact";
        return match;
      }
      if (pathMatch.found && !fragmentMatch.found) {
        // Same path, different symbol fragment.
        match.strength = 0.28;
        match.offsets = pathMatch.offsets;
        match.symbolRelation = "wrong_fragment";
        match.matchedVariant = parts.pathPart;
        return match;
      }
      if (!pathMatch.found && fragmentMatch.found) {
        // Same identifier, another path/scope.
        match.strength = 0.32;
        match.offsets = fragmentMatch.offsets;
        match.symbolRelation = "wrong_path";
        match.matchedVariant = parts.fragment;
        return match;
      }
    } else if (parts.pathPart.length > 0) {
      const pathOnly = searchPlane(planes, [parts.pathPart, ...token.variants], false);
      if (pathOnly.found) {
        match.strength = 0.9;
        match.offsets = pathOnly.offsets;
        match.symbolRelation = "wrong_fragment";
        match.matchedVariant = parts.pathPart;
      }
    }
    if (full.found) {
      match.strength = Math.max(match.strength, 0.8);
      match.offsets = full.offsets;
    }
  } else if (token.kind === "version") {
    const found = searchPlane(planes, needles, true);
    if (found.found) {
      match.strength = 1;
      match.exact = true;
      match.offsets = found.offsets;
      match.matchedVariant = found.matchedVariant;
      match.versionRelation = "exact";
      match.matchedVersion = found.matchedVariant;
      return match;
    }
    // Compare against candidate versions: prefix-compatible is partial; any
    // other version present is a mismatch (reported for the penalty).
    let bestRelation: "prefix" | "mismatch" | "none" = "none";
    let bestVersion = "";
    for (const candidateVersion of candidateVersions) {
      const relation = versionRelationOf(token.canonical, candidateVersion);
      if (relation === "exact") {
        match.strength = 1;
        match.exact = true;
        match.versionRelation = "exact";
        match.matchedVersion = candidateVersion;
        match.matchedVariant = candidateVersion;
        return match;
      }
      if (relation === "prefix") {
        bestRelation = "prefix";
        if (bestVersion.length === 0) bestVersion = candidateVersion;
      } else if (bestRelation === "none") {
        bestRelation = "mismatch";
        if (bestVersion.length === 0) bestVersion = candidateVersion;
      }
    }
    if (bestRelation === "prefix") {
      match.strength = 0.5;
      match.versionRelation = "prefix";
      match.matchedVersion = bestVersion;
      return match;
    }
    if (bestRelation === "mismatch") {
      match.versionRelation = "mismatch";
      match.matchedVersion = bestVersion;
      match.strength = 0;
      return match;
    }
  } else if (token.kind === "dotted_key") {
    const found = searchPlane(planes, needles, false);
    if (found.found) {
      match.strength = 1;
      match.exact = true;
      match.offsets = found.offsets;
      match.matchedVariant = found.matchedVariant;
      match.propertyRelation = "exact";
      return match;
    }
    // Wrong property sibling under the same namespace (`duration.other`).
    const namespace = token.segments[0] ?? "";
    const leaf = token.segments[token.segments.length - 1] ?? "";
    if (namespace.length > 0) {
      const siblingPattern = new RegExp(
        `${escapeRegExp(namespace)}\\.([\\p{L}\\p{N}_]+)`,
        "gu",
      );
      for (const source of [planes.translit, planes.simple]) {
        for (const sibling of source.matchAll(siblingPattern)) {
          const otherLeaf = sibling[1] ?? "";
          if (otherLeaf.length === 0 || otherLeaf === leaf) continue;
          match.propertyRelation = "sibling";
          match.siblingProperty = `${namespace}.${otherLeaf}`;
          match.strength = 0;
          return match;
        }
      }
    }
    // Bare leaf fallback (property leaf mentioned without its namespace).
    if (leaf.length >= 3 && candidateHasTokenWord(planes.allTranslit, [leaf])) {
      match.strength = 0.16;
      match.offsets = findOccurrences(planes.translit, leaf, { version: false, limit: MAX_OCCURRENCES_PER_TOKEN });
    }
  } else if (token.kind === "code") {
    const found = searchPlane(planes, needles, false);
    if (found.found) {
      match.strength = 1;
      match.exact = true;
      match.offsets = found.offsets;
      match.matchedVariant = found.matchedVariant;
      return match;
    }
    // Code sibling (`OB-14` vs `OB-15`): same alpha prefix, different digits.
    const prefixPart = /^([\p{L}]+)[-_]?\d/u.exec(token.canonical)?.[1] ?? "";
    if (prefixPart.length >= 2) {
      const siblingPattern = new RegExp(
        `${escapeRegExp(prefixPart)}[-_]?\\d[\\p{L}\\p{N}_.-]*`,
        "gu",
      );
      for (const source of [planes.translit, planes.simple]) {
        for (const sibling of source.matchAll(siblingPattern)) {
          const value = sibling[0] ?? "";
          if (normalizeLexicalSurface(value) === token.canonical) continue;
          match.nearName = true;
          match.nearNameValue = value;
          break;
        }
        if (match.nearName) break;
      }
    }
    for (const sub of token.subtokens) {
      if (/^\d+$/u.test(sub)) continue;
      if (candidateHasTokenWord(planes.allTranslit, [sub])) match.matchedSubtokens.push(sub);
    }
    if (match.matchedSubtokens.length > 0) {
      match.strength = 0.28 * (match.matchedSubtokens.length / Math.max(1, token.subtokens.length));
    }
  } else {
    const found = searchPlane(planes, needles, false);
    if (found.found) {
      match.strength = 1;
      match.exact = true;
      match.offsets = found.offsets;
      match.matchedVariant = found.matchedVariant;
      return match;
    }
    if (token.kind === "word") {
      // Stem-based inflection match, conservative (never bare prefix).
      const stem = retrievalStem(token.canonical);
      if (stem.length >= 3) {
        const stemMatch = searchPlane(planes, [stem], false);
        if (stemMatch.found) {
          match.strength = 0.68;
          match.offsets = stemMatch.offsets;
          match.matchedVariant = stem;
          return match;
        }
      }
      // German compound analytic match: all constituents present separately.
      if (token.compoundParts.length >= 2) {
        let matchedParts = 0;
        for (const part of token.compoundParts) {
          const keys = lexicalWordVariants(part);
          if (candidateHasTokenWord(planes.allTranslit, keys) || candidateHasTokenWord(planes.allSimple, keys)) {
            matchedParts += 1;
          }
        }
        if (matchedParts > 0) {
          match.strength = 0.72 * (matchedParts / token.compoundParts.length);
          match.offsets = [];
          return match;
        }
      }
      // Query constituent inside a candidate German compound (`Frist` in
      // `Kündigungsfrist` or `Kündigung` in `Kündigungsfrist`).
      if (
        token.canonical.length > 0 &&
        planes.translit.includes(token.canonical)
      ) {
        const canonicalKeys = lexicalWordVariants(token.canonical);
        for (const candidateWord of candidateLongWords(planes)) {
          if (candidateWord === token.canonical) continue;
          if (!candidateWord.includes(token.canonical)) continue;
          const expanded = candidateWord
            .replace(/ae/gu, "a")
            .replace(/oe/gu, "o")
            .replace(/ue/gu, "u");
          let parts = splitGermanCompound(candidateWord);
          if (parts.length === 0 && expanded !== candidateWord) {
            parts = splitGermanCompound(expanded);
          }
          if (parts.length === 0) continue;
          const partKeys = parts.flatMap((part) => lexicalWordVariants(part));
          if (canonicalKeys.some((key) => partKeys.includes(key))) {
            match.strength = Math.max(match.strength, 0.62);
            break;
          }
        }
      }
      if (match.strength > 0) return match;
    } else {
      // Subtoken fallback and near-name detection for identifiers/acronyms.
      const subParts = token.subtokens.filter((part) => part.length > 0);
      for (const sub of subParts) {
        if (sub.length < 2 && !/\d/u.test(sub)) continue;
        if (candidateHasTokenWord(planes.allTranslit, lexicalWordVariants(sub))) {
          match.matchedSubtokens.push(sub);
        }
      }
      if (subParts.length > 0 && match.matchedSubtokens.length > 0) {
        match.strength = 0.55 * (match.matchedSubtokens.length / subParts.length);
      }
      if (token.kind === "identifier" || token.kind === "acronym") {
        for (const identifier of candidatePlanesIdentifiers(planes)) {
          if (isNearName(token.canonical, identifier)) {
            match.nearName = true;
            match.nearNameValue = identifier;
            break;
          }
        }
      }
    }
  }

  return match;
}

// ---- Comment / definition context -----------------------------------------

interface Segment {
  text: string;
  comment: boolean;
}

function splitLineSegments(line: string, inBlock: boolean): { segments: Segment[]; inBlock: boolean } {
  const segments: Segment[] = [];
  let block = inBlock;
  let remaining = line;
  while (remaining.length > 0) {
    if (block) {
      const end = remaining.indexOf("*/");
      if (end < 0) {
        segments.push({ text: remaining, comment: true });
        remaining = "";
      } else {
        segments.push({ text: remaining.slice(0, end), comment: true });
        remaining = remaining.slice(end + 2);
        block = false;
      }
      continue;
    }
    const blockStart = remaining.indexOf("/*");
    const lineStart = remaining.indexOf("//");
    const hashMatch = /(?:^|\s)#(?:\s|$|[^#])/u.exec(remaining);
    const hashStart = hashMatch !== null ? (hashMatch.index ?? 0) + (/^\s/.test(hashMatch[0]) ? 1 : 0) : -1;
    const sqlMatch = /(?:^|\s)--(?:\s|$)/u.exec(remaining);
    const sqlStart = sqlMatch !== null ? (sqlMatch.index ?? 0) + (/^\s/.test(sqlMatch[0]) ? 1 : 0) : -1;
    const candidates = [blockStart, lineStart, hashStart, sqlStart].filter((value) => value >= 0);
    if (candidates.length === 0) {
      segments.push({ text: remaining, comment: false });
      remaining = "";
      continue;
    }
    const start = Math.min(...candidates);
    if (start > remaining.length) break;
    if (start > 0) {
      // Ignore `//` inside a URL scheme (`http://`).
      if (lineStart === start && remaining[start - 1] === ":") {
        segments.push({ text: remaining.slice(0, start + 2), comment: false });
        remaining = remaining.slice(start + 2);
        continue;
      }
      segments.push({ text: remaining.slice(0, start), comment: false });
    }
    const tail = remaining.slice(start);
    if (blockStart === start) {
      const end = tail.indexOf("*/", 2);
      if (end < 0) {
        segments.push({ text: tail.slice(2), comment: true });
        remaining = "";
        block = true;
      } else {
        segments.push({ text: tail.slice(2, end), comment: true });
        remaining = tail.slice(end + 2);
      }
    } else if (lineStart === start) {
      segments.push({ text: tail.slice(2), comment: true });
      remaining = "";
    } else if (hashStart === start) {
      segments.push({ text: tail.slice(1), comment: true });
      remaining = "";
    } else {
      segments.push({ text: tail.slice(2), comment: true });
      remaining = "";
    }
  }
  return { segments, inBlock: block };
}

function leafForDefinition(token: StructuredLexicalToken): string {
  if (token.kind === "path" && token.fragment.length > 0) return token.fragment;
  if (token.kind === "path" && token.pathPart.length > 0) {
    const parts = token.pathPart.split("/");
    return parts[parts.length - 1] ?? token.pathPart;
  }
  if (token.kind === "dotted_key") {
    const parts = token.segments;
    return parts[parts.length - 1] ?? token.canonical;
  }
  return token.canonical;
}

const DEFINITION_KEYWORD_HINT =
  /(?:^|[^\p{L}\p{N}_])(?:function|def|fn|func|class|interface|type|enum|struct|trait|impl|namespace|const|let|var|val|module)\s/u;
const DEFINITION_CONST_HINT =
  /(?:^|[^\p{L}\p{N}_])(?:const|let|var|val)\s/u;

interface DefinitionPattern {
  regex: RegExp;
  /** Cheap necessary-condition precheck; a false skip is exact. */
  pre?: (normalized: string) => boolean;
}

const DEFINITION_REGEX_CACHE = new WeakMap<StructuredLexicalToken, DefinitionPattern[]>();

function definitionRegexes(token: StructuredLexicalToken): DefinitionPattern[] {
  const cached = DEFINITION_REGEX_CACHE.get(token);
  if (cached !== undefined) return cached;
  const leaf = normalizeLexicalSurface(leafForDefinition(token));
  if (leaf.length === 0) {
    DEFINITION_REGEX_CACHE.set(token, []);
    return [];
  }
  const escaped = escapeRegExp(leaf);
  const styleVariants = new Set<string>([escaped]);
  if (token.kind === "identifier" && token.subtokens.length >= 2) {
    const camel = token.subtokens
      .map((part, index) => (index === 0 ? part : part.charAt(0).toUpperCase() + part.slice(1)))
      .join("");
    styleVariants.add(escapeRegExp(camel));
    styleVariants.add(escapeRegExp(token.subtokens.join("_")));
    styleVariants.add(escapeRegExp(token.subtokens.join("-")));
  }
  const leafAlt = [...styleVariants].join("|");
  const hasColonOrEquals = (value: string): boolean =>
    value.includes(":") || value.includes("=");
  const patterns: DefinitionPattern[] = [
    {
      regex: new RegExp(
        `(?:^|[^\\p{L}\\p{N}_])(?:export\\s+|default\\s+|async\\s+|public\\s+|private\\s+|protected\\s+|static\\s+|final\\s+|abstract\\s+)*(?:function|def|fn|func|class|interface|type|enum|struct|trait|impl|namespace|const|let|var|val|module)\\s+(?:<[^>]*>\\s+)?(?:${leafAlt})(?![\\p{L}\\p{N}_])`,
        "u",
      ),
      pre: (value) => DEFINITION_KEYWORD_HINT.test(value),
    },
    {
      regex: new RegExp(
        `(?:^|[^\\p{L}\\p{N}_])(?:${leafAlt})\\s*(?:<[^>]*>)?\\s*\\([^)]*\\)\\s*(?::\\s*[^={\\n;]+)?(?:\\{|=>)`,
        "u",
      ),
      pre: (value) => value.includes("("),
    },
    {
      regex: new RegExp(
        `(?:^|[^\\p{L}\\p{N}_])(?:const|let|var|val)\\s+(?:${leafAlt})\\s*[:=]`,
        "u",
      ),
      pre: (value) => DEFINITION_CONST_HINT.test(value),
    },
    {
      regex: new RegExp(`(?:^|[^\\s\\p{L}\\p{N}])(?:${leafAlt})\\s*[:=]`, "u"),
      pre: hasColonOrEquals,
    },
  ];
  if (token.kind === "dotted_key") {
    const fullEscaped = escapeRegExp(token.canonical);
    patterns.unshift(
      {
        regex: new RegExp(`(?:["'\`]?)${fullEscaped}(?:["'\`]?)\\s*[:=]`, "u"),
        pre: hasColonOrEquals,
      },
      { regex: new RegExp(`(?:^|\\s)${fullEscaped}(?:\\s|$)`, "u") },
    );
  }
  DEFINITION_REGEX_CACHE.set(token, patterns);
  return patterns;
}

function segmentContainsToken(
  normalizedSegment: string,
  token: StructuredLexicalToken,
): boolean {
  if (normalizedSegment.length === 0) return false;
  if (token.kind === "path") {
    const parts = pathNeedles(token);
    const needles = [token.canonical, ...token.variants, parts.pathPart, parts.fragment].filter(
      (value) => value.length > 0,
    );
    for (const needle of needles) {
      if (findOccurrences(normalizedSegment, needle, { version: false, limit: 1 }).length > 0) {
        return true;
      }
    }
    return false;
  }
  const needles = tokenSearchNeedles(token);
  for (const needle of needles) {
    if (findOccurrences(normalizedSegment, needle, { version: token.kind === "version", limit: 1 }).length > 0) {
      return true;
    }
  }
  if (token.kind === "dotted_key") {
    for (const needle of [token.canonical, ...token.variants]) {
      if (normalizedSegment.includes(needle)) return true;
    }
  }
  return false;
}

function isDefinitionInSegment(
  rawSegment: string,
  token: StructuredLexicalToken,
  preNormalized?: string,
  knownContains?: boolean,
): boolean {
  const normalized = preNormalized ?? normalizeLexicalSurface(rawSegment);
  const contains =
    knownContains !== undefined ? knownContains : segmentContainsToken(normalized, token);
  if (!contains) return false;
  for (const pattern of definitionRegexes(token)) {
    if (pattern.pre !== undefined && !pattern.pre(normalized)) continue;
    if (pattern.regex.test(normalized)) return true;
  }
  // Qualified path/symbol definition: path in code segment plus leaf token.
  if (token.kind === "path") {
    const leaf = normalizeLexicalSurface(leafForDefinition(token));
    if (leaf.length > 0 && new RegExp(`\\b${escapeRegExp(leaf)}\\b`, "u").test(normalized)) {
      if (findOccurrences(normalized, token.pathPart, { version: false, limit: 1 }).length > 0) {
        return true;
      }
    }
  }
  return false;
}

interface NormalizedLexicalSegment {
  text: string;
  comment: boolean;
  translit: string;
  simple: string;
}

const PLANES_SEGMENTS_CACHE = new WeakMap<CandidatePlanes, NormalizedLexicalSegment[]>();
const PLANES_HAS_COMMENTS_CACHE = new WeakMap<CandidatePlanes, boolean>();

function planesHaveCommentSegments(planes: CandidatePlanes): boolean {
  const cached = PLANES_HAS_COMMENTS_CACHE.get(planes);
  if (cached !== undefined) return cached;
  const hasComments = normalizedSegments(planes).some((segment) => segment.comment);
  PLANES_HAS_COMMENTS_CACHE.set(planes, hasComments);
  return hasComments;
}

function normalizedSegments(planes: CandidatePlanes): NormalizedLexicalSegment[] {
  const cached = PLANES_SEGMENTS_CACHE.get(planes);
  if (cached !== undefined) return cached;
  const out: NormalizedLexicalSegment[] = [];
  let inBlock = false;
  for (const line of planes.content.split("\n")) {
    const split = splitLineSegments(line, inBlock);
    inBlock = split.inBlock;
    for (const segment of split.segments) {
      if (segment.text.trim().length === 0) continue;
      const translit = normalizeLexicalSurface(segment.text);
      out.push({
        text: segment.text,
        comment: segment.comment,
        translit,
        simple: isAsciiText(segment.text) ? translit : foldLexicalSimple(segment.text),
      });
    }
  }
  PLANES_SEGMENTS_CACHE.set(planes, out);
  return out;
}

function classifyTokenContext(
  planes: CandidatePlanes,
  token: StructuredLexicalToken,
): MatchContextResult {
  const result: MatchContextResult = {
    context: "none",
    definitionHits: 0,
    referenceHits: 0,
    commentHits: 0,
    propertyContext: false,
  };
  if (!isStructuredExactToken(token) && token.kind !== "word") return result;

  if (planes.forcedComment) {
    const hit = segmentContainsToken(planes.translit, token);
    if (hit) {
      result.commentHits = 1;
      result.context = "comment";
    }
    return result;
  }

  // A non-structured word token's context only matters when it is comment-only
  // (factor 0.8 vs 1); prose documents without any comment segment need no
  // segment/definition scan per matched word.
  if (!token.exact && token.kind === "word" && !planesHaveCommentSegments(planes)) {
    result.context = "prose";
    return result;
  }

  // Metadata symbol/path equality counts as identity/definition context.
  for (let index = 0; index < planes.metadataTranslit.length; index += 1) {
    const metaTranslit = planes.metadataTranslit[index] ?? "";
    const metaSimple = planes.metadataSimple[index] ?? "";
    const metaHas = (needle: string): boolean =>
      needle.length > 0 &&
      (findOccurrences(metaTranslit, needle, { version: false, limit: 1 }).length > 0 ||
        findOccurrences(metaSimple, needle, { version: false, limit: 1 }).length > 0);
    if (token.kind === "path") {
      if (token.fragment.length > 0) {
        if (metaHas(token.canonical) || (metaHas(token.pathPart) && metaHas(token.fragment))) {
          result.definitionHits += 1;
          result.context = "definition";
        }
        // Path-only metadata identifies the file but does not classify a
        // fragment mention; line scanning decides definition vs comment.
      } else if (metaHas(token.canonical) || metaHas(token.pathPart)) {
        result.definitionHits += 1;
        result.context = "definition";
      }
    } else if (token.kind === "dotted_key") {
      const needles = [token.canonical, ...token.variants];
      if (needles.some((needle) => metaHas(needle))) {
        result.definitionHits += 1;
        result.propertyContext = true;
        result.context = "definition";
      }
    } else if (token.kind === "identifier" || token.kind === "code" || token.kind === "acronym") {
      const needles = [token.canonical, ...token.variants];
      if (needles.some((needle) => metaHas(needle))) {
        result.definitionHits += 1;
        result.context = "definition";
      }
    }
  }

  for (const segment of normalizedSegments(planes)) {
    const segmentTranslit = segment.translit;
    const segmentSimple = segment.simple;
    const translitPlaneHit = segmentContainsToken(segmentTranslit, token);
    const hit =
      translitPlaneHit ||
      (segmentSimple !== segmentTranslit && segmentContainsToken(segmentSimple, token));
    if (!hit) continue;
    if (segment.comment) {
      result.commentHits += 1;
      continue;
    }
    // Live code / prose segment.
    const propertyHit =
      token.kind === "dotted_key" &&
      /[:=]\s*["'\w]/u.test(segment.text) &&
      (segmentTranslit.includes(token.canonical) || token.variants.some((variant) => segmentTranslit.includes(variant)));
    if (propertyHit) result.propertyContext = true;
    if (
      isDefinitionInSegment(segment.text, token, segmentTranslit, translitPlaneHit) ||
      planes.forcedDefinition
    ) {
      result.definitionHits += 1;
    } else {
      result.referenceHits += 1;
    }
  }

  if (result.definitionHits > 0) result.context = "definition";
  else if (result.referenceHits > 0) result.context = planes.forcedDefinition ? "definition" : "reference";
  else if (result.commentHits > 0) result.context = "comment";
  else if (result.context === "none" && token.kind === "word") {
    const hit = segmentContainsToken(planes.translit, token) || segmentContainsToken(planes.simple, token);
    if (hit) result.context = "prose";
  }
  return result;
}

function contextFactor(
  context: StructuredLexicalMatchContext,
  structured: boolean,
): number {
  if (!structured) return context === "comment" ? 0.8 : 1;
  switch (context) {
    case "definition":
      return 1;
    case "reference":
      return 0.92;
    case "prose":
      return 0.9;
    case "comment":
      return 0.45;
    case "none":
    default:
      return 1;
  }
}

// ---- Internal BM25-ish fallback -------------------------------------------

const PLANES_WORD_COUNT_CACHE = new WeakMap<CandidatePlanes, number>();
const PLANES_LONG_WORDS_CACHE = new WeakMap<CandidatePlanes, string[]>();

function candidateLongWords(planes: CandidatePlanes): string[] {
  const cached = PLANES_LONG_WORDS_CACHE.get(planes);
  if (cached !== undefined) return cached;
  const words = (planes.translit.match(/[\p{L}]+/gu) ?? []).filter((word) => word.length >= 10);
  PLANES_LONG_WORDS_CACHE.set(planes, words);
  return words;
}

function countCandidateWords(planes: CandidatePlanes): number {
  const cached = PLANES_WORD_COUNT_CACHE.get(planes);
  if (cached !== undefined) return cached;
  const matches = planes.translit.match(/[\p{L}\p{N}_]+/gu);
  const count = matches === null ? 0 : matches.length;
  PLANES_WORD_COUNT_CACHE.set(planes, count);
  return count;
}

function internalBm25(
  tokens: readonly StructuredLexicalToken[],
  matches: ReadonlyMap<number, { match: TokenMatch; context: MatchContextResult; tf: number }>,
  docLength: number,
  averageDocumentLength: number,
): number {
  const k1 = 1.2;
  const b = 0.75;
  const avg = averageDocumentLength > 0 ? averageDocumentLength : 200;
  let raw = 0;
  for (const token of tokens) {
    const entry = matches.get(token.position);
    if (entry === undefined) continue;
    const tf = Math.max(0, entry.tf);
    if (tf <= 0) continue;
    const numerator = tf * (k1 + 1);
    const denominator = tf + k1 * (1 - b + (b * docLength) / avg);
    const normalized = denominator > 0 ? numerator / denominator : 0;
    const contextWeight = contextFactor(entry.context.context, token.exact);
    raw += token.weight * normalized * contextWeight;
  }
  return raw;
}

function computeBigramProximity(
  tokens: readonly StructuredLexicalToken[],
  matches: ReadonlyMap<number, { match: TokenMatch; context: MatchContextResult; tf: number }>,
  windowChars: number,
): number {
  if (tokens.length === 0) return 0;
  if (tokens.length === 1) {
    const entry = matches.get(tokens[0]!.position);
    return entry !== undefined && entry.match.strength >= 0.95 ? 1 : 0;
  }
  let totalWeight = 0;
  let matchedWeight = 0;
  for (let index = 0; index + 1 < tokens.length; index += 1) {
    const left = tokens[index]!;
    const right = tokens[index + 1]!;
    const pairWeight = Math.min(left.weight, right.weight);
    totalWeight += pairWeight;
    const leftMatch = matches.get(left.position)?.match;
    const rightMatch = matches.get(right.position)?.match;
    if (leftMatch === undefined || rightMatch === undefined) continue;
    if (leftMatch.offsets.length === 0 || rightMatch.offsets.length === 0) continue;
    let bestCredit = 0;
    for (const leftOffset of leftMatch.offsets) {
      for (const rightOffset of rightMatch.offsets) {
        const gap = rightOffset - leftOffset;
        if (gap >= 0 && gap <= windowChars) {
          bestCredit = Math.max(bestCredit, 1);
        } else if (gap < 0 && -gap <= windowChars) {
          bestCredit = Math.max(bestCredit, 0.6);
        }
      }
    }
    matchedWeight += pairWeight * bestCredit;
  }
  return totalWeight > 0 ? clamp01(matchedWeight / totalWeight) : 0;
}

function contextRank(context: StructuredLexicalMatchContext): number {
  switch (context) {
    case "definition":
      return 4;
    case "reference":
      return 3;
    case "prose":
      return 2;
    case "comment":
      return 1;
    default:
      return 0;
  }
}

function resolveWeights(
  input: Partial<StructuredLexicalFusionWeights> | undefined,
): StructuredLexicalFusionWeights {
  const base = DEFAULT_STRUCTURED_LEXICAL_WEIGHTS;
  const pick = (value: number | undefined, fallback: number): number =>
    typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : fallback;
  const resolved = {
    exact: pick(input?.exact, base.exact),
    rareIdf: pick(input?.rareIdf, base.rareIdf),
    proximity: pick(input?.proximity, base.proximity),
    bm25: pick(input?.bm25, base.bm25),
  };
  const sum = resolved.exact + resolved.rareIdf + resolved.proximity + resolved.bm25;
  if (sum <= 0) return { ...base };
  return resolved;
}

function tokenizeQueryForScore(
  query: string | readonly StructuredLexicalToken[],
  options: StructuredLexicalScoreOptions,
): StructuredLexicalToken[] {
  if (typeof query === "string") {
    return extractStructuredLexicalTokens(query, {
      corpusSize: options.corpusSize,
      documentFrequencies: options.documentFrequencies,
      keepStopwords: options.keepStopwords,
    });
  }
  return [...query];
}

/**
 * Score one candidate against a query with exact-identifier, property-aware,
 * version-aware lexical evidence.
 *
 * Components: `exactScore` (structured exact tokens, context-adjusted),
 * `rareIdfScore` (IDF-weighted coverage), `bigramScore` (ordered query bigram
 * proximity within {@link StructuredLexicalScoreOptions.proximityWindowChars}),
 * and `bm25Score` (caller-supplied BM25 magnitude or internal length-normalized
 * estimate). Additive definition bonus and bounded penalties for version
 * mismatch, wrong-property siblings, wrong path/fragment and near-name
 * siblings produce the final `[0, 1]` score.
 */
export function scoreStructuredLexicalMatch(
  query: string | readonly StructuredLexicalToken[],
  candidate: StructuredLexicalCandidate,
  options: StructuredLexicalScoreOptions = {},
): StructuredLexicalScore {
  const tokens = tokenizeQueryForScore(query, options);
  const id = typeof candidate?.id === "string" ? candidate.id : String(candidate?.id ?? "");
  const empty: StructuredLexicalScore = {
    id,
    score: 0,
    exactScore: 0,
    rareIdfScore: 0,
    coverage: 0,
    bigramScore: 0,
    bm25Score: 0,
    fusedBase: 0,
    definitionBonus: 0,
    commentPenalty: 0,
    versionPenalty: 0,
    propertyPenalty: 0,
    symbolPenalty: 0,
    nearNamePenalty: 0,
    totalPenalty: 0,
    matchedExact: [],
    matchedRare: [],
    matchedSubtokens: [],
    versionMatches: [],
    versionMismatches: [],
    propertyMatches: [],
    propertyMismatches: [],
    definitionHits: 0,
    referenceHits: 0,
    commentHits: 0,
    incidentalCommentOnly: false,
    matchContext: "none",
  };
  if (tokens.length === 0) return empty;

  const weights = resolveWeights(options.weights);
  const planes = buildCandidatePlanes(candidate);
  const hasVersionToken = tokens.some((token) => token.kind === "version");
  const candidateVersions = hasVersionToken
    ? [
        ...extractCandidateVersions(planes),
        ...(typeof candidate.version === "string" ? [normalizeLexicalSurface(candidate.version)] : []),
      ].filter((value, index, list) => value.length > 0 && list.indexOf(value) === index)
    : [];

  interface Entry {
    token: StructuredLexicalToken;
    match: TokenMatch;
    context: MatchContextResult;
    factor: number;
    tf: number;
  }
  const entries: Entry[] = [];
  const effectiveByPosition = new Map<number, number>();
  let totalWeight = 0;
  let structuredWeightTotal = 0;
  for (const token of tokens) {
    totalWeight += token.weight;
    if (token.exact) structuredWeightTotal += token.weight;
  }

  const matchedExact: string[] = [];
  const matchedRare: string[] = [];
  const matchedSubtokens: string[] = [];
  const versionMatches: string[] = [];
  const versionMismatches: string[] = [];
  const propertyMatches: string[] = [];
  const propertyMismatches: string[] = [];
  let definitionHits = 0;
  let referenceHits = 0;
  let commentHits = 0;
  let bestContext: StructuredLexicalMatchContext = "none";

  const rareThresholdIdf = (() => {
    if (tokens.length === 0) return Infinity;
    const sorted = tokens.map((token) => token.idf).sort((a, b) => b - a);
    return sorted[Math.min(sorted.length - 1, Math.max(0, Math.floor(sorted.length / 2)))] ?? Infinity;
  })();

  for (const token of tokens) {
    const match = computeTokenMatch(token, planes, candidateVersions);
    const context = computeTokenContext(planes, token, match);
    const structured = token.exact;
    const factor = contextFactor(context.context, structured);
    const effectiveStrength = match.strength * factor;
    const tf = Math.max(match.offsets.length, match.strength >= 0.95 ? 1 : 0);
    entries.push({ token, match, context, factor, tf });
    if (match.strength > 0) {
      if (match.strength >= 0.95 && token.exact && match.exact) {
        if (!matchedExact.includes(token.raw)) matchedExact.push(token.raw);
      }
      if (token.idf >= rareThresholdIdf && match.strength >= 0.6) {
        if (!matchedRare.includes(token.raw)) matchedRare.push(token.raw);
      }
      for (const sub of match.matchedSubtokens) {
        if (!matchedSubtokens.includes(sub)) matchedSubtokens.push(sub);
      }
    }
    if (token.kind === "version") {
      if (match.versionRelation === "exact") versionMatches.push(token.raw);
      else if (match.versionRelation === "mismatch" && match.matchedVersion.length > 0) {
        versionMismatches.push(match.matchedVersion);
      }
    }
    if (token.kind === "dotted_key") {
      if (match.propertyRelation === "exact") propertyMatches.push(token.canonical);
      else if (match.propertyRelation === "sibling" && match.siblingProperty.length > 0) {
        propertyMismatches.push(match.siblingProperty);
      }
    }
    if (structured && match.strength >= 0.95 && match.exact) {
      definitionHits += context.definitionHits;
      referenceHits += context.referenceHits;
      commentHits += context.commentHits;
      if (contextRank(context.context) > contextRank(bestContext)) bestContext = context.context;
    }
    // Keep effective strength for accumulation below.
    effectiveByPosition.set(token.position, effectiveStrength);
  }

  // Accumulate weighted components.
  let matchedWeighted = 0;
  let matchedUnweighted = 0;
  let exactMatchedWeighted = 0;
  let definitionShare = 0;
  let commentOnlyShare = 0;
  let structuredMatchedCount = 0;
  let structuredCommentOnlyCount = 0;
  let versionMismatchWeight = 0;
  let versionTotalWeight = 0;
  let propertyMismatchWeight = 0;
  let propertyTotalWeight = 0;
  let symbolMismatchWeight = 0;
  let symbolTotalWeight = 0;
  let nearNameWeight = 0;
  let structuredTotalWeight = 0;
  let incidentCommentStructuredMatched = 0;

  for (const entry of entries) {
    const { token, match, context } = entry;
    const effective = effectiveByPosition.get(token.position) ?? 0;
    matchedWeighted += effective * token.weight;
    matchedUnweighted += Math.min(1, effective);
    if (token.exact) {
      structuredTotalWeight += token.weight;
      if (effective > 0) structuredMatchedCount += 1;
      if (match.strength >= 0.95 && match.exact) {
        const structuredEffective = effective * token.weight;
        exactMatchedWeighted += structuredEffective;
        if (context.context === "definition") definitionShare += token.weight;
        if (context.context === "comment" && context.referenceHits === 0) {
          commentOnlyShare += token.weight;
          structuredCommentOnlyCount += 1;
          incidentCommentStructuredMatched += 1;
        }
      }
    }
    if (token.kind === "version") {
      versionTotalWeight += token.weight;
      if (match.versionRelation === "mismatch") versionMismatchWeight += token.weight;
    }
    if (token.kind === "dotted_key") {
      propertyTotalWeight += token.weight;
      if (match.propertyRelation === "sibling") propertyMismatchWeight += token.weight;
    }
    if (token.kind === "path") {
      symbolTotalWeight += token.weight;
      if (match.symbolRelation === "wrong_fragment" || match.symbolRelation === "wrong_path") {
        symbolMismatchWeight += token.weight;
      }
    }
    if ((token.kind === "identifier" || token.kind === "code" || token.kind === "acronym") && match.strength < 0.95) {
      if (match.nearName) nearNameWeight += token.weight;
    }
  }

  const rareIdfScore = totalWeight > 0 ? clamp01(matchedWeighted / totalWeight) : 0;
  const coverage = tokens.length > 0 ? clamp01(matchedUnweighted / tokens.length) : 0;
  const exactDenominator = totalWeight > 0 ? totalWeight : 1;
  const exactScore = clamp01(exactMatchedWeighted / exactDenominator);
  const proximityWindow =
    typeof options.proximityWindowChars === "number" &&
    Number.isFinite(options.proximityWindowChars) &&
    options.proximityWindowChars > 0
      ? options.proximityWindowChars
      : DEFAULT_PROXIMITY_WINDOW_CHARS;
  const entryMatches = matchEntries(entries);
  const bigramScore = computeBigramProximity(tokens, entryMatches, proximityWindow);

  // BM25 component: caller-supplied relevance or internal estimate.
  const saturation =
    typeof options.bm25Saturation === "number" &&
    Number.isFinite(options.bm25Saturation) &&
    options.bm25Saturation > 0
      ? options.bm25Saturation
      : STRUCTURED_LEXICAL_BM25_SATURATION;
  let bm25Score: number;
  if (typeof candidate.bm25 === "number" && Number.isFinite(candidate.bm25) && candidate.bm25 !== 0) {
    const magnitude = Math.abs(candidate.bm25);
    bm25Score = magnitude / (magnitude + saturation);
  } else {
    const docLength = countCandidateWords(planes);
    const avgDocLength =
      typeof options.averageDocumentLength === "number" &&
      Number.isFinite(options.averageDocumentLength) &&
      options.averageDocumentLength > 0
        ? options.averageDocumentLength
        : 200;
    const internalRaw = internalBm25(
      tokens,
      entryMatches,
      docLength,
      avgDocLength,
    );
    const internalDenominator = Math.max(1, totalWeight);
    bm25Score = clamp01(internalRaw / (internalRaw + internalDenominator));
  }

  const fusedBase =
    weights.exact * exactScore +
    weights.rareIdf * rareIdfScore +
    weights.proximity * bigramScore +
    weights.bm25 * bm25Score;

  const definitionBonus =
    structuredWeightTotal > 0
      ? clamp(0.12 * (definitionShare / structuredWeightTotal), 0, 0.12)
      : 0;

  const computePenalty = (
    mismatchWeight: number,
    totalKindWeight: number,
    scale: number,
    floorShare = 0,
  ): number => {
    if (mismatchWeight <= 0 || totalKindWeight <= 0) return 0;
    const share = mismatchWeight / totalKindWeight;
    return scale * Math.max(floorShare, share);
  };

  const versionPenalty = computePenalty(versionMismatchWeight, versionTotalWeight, 0.3, 0.5);
  const propertyPenalty = computePenalty(propertyMismatchWeight, propertyTotalWeight, 0.24, 0.5);
  const symbolPenalty = computePenalty(symbolMismatchWeight, symbolTotalWeight, 0.2, 0.5);
  const nearNamePenalty = computePenalty(
    nearNameWeight,
    structuredTotalWeight > 0 ? structuredTotalWeight : 1,
    0.14,
    0.5,
  );

  const structuredMatchedAny = structuredMatchedCount > 0;
  const commentOnly =
    structuredMatchedAny &&
    structuredCommentOnlyCount === structuredMatchedCount &&
    structuredCommentOnlyCount > 0;
  const commentPenalty =
    structuredWeightTotal > 0
      ? clamp(
          (0.16 * (commentOnlyShare / structuredWeightTotal)) +
            (commentOnly ? 0.12 : 0),
          0,
          0.28,
        )
      : 0;

  const totalPenalty = Math.min(
    0.65,
    versionPenalty + propertyPenalty + symbolPenalty + nearNamePenalty + commentPenalty,
  );
  const score = clamp01(fusedBase + definitionBonus - totalPenalty);

  return {
    id,
    score,
    exactScore,
    rareIdfScore,
    coverage,
    bigramScore,
    bm25Score,
    fusedBase,
    definitionBonus,
    commentPenalty,
    versionPenalty,
    propertyPenalty,
    symbolPenalty,
    nearNamePenalty,
    totalPenalty,
    matchedExact,
    matchedRare,
    matchedSubtokens,
    versionMatches,
    versionMismatches,
    propertyMatches,
    propertyMismatches,
    definitionHits,
    referenceHits,
    commentHits,
    incidentalCommentOnly: commentOnly,
    matchContext: bestContext,
  };
}

// Helpers declared after use to keep the scorer body readable.
function matchEntries(
  entries: ReadonlyArray<{
    token: StructuredLexicalToken;
    match: TokenMatch;
    context: MatchContextResult;
    factor: number;
    tf: number;
  }>,
): Map<number, { match: TokenMatch; context: MatchContextResult; tf: number }> {
  const map = new Map<number, { match: TokenMatch; context: MatchContextResult; tf: number }>();
  for (const entry of entries) {
    map.set(entry.token.position, {
      match: entry.match,
      context: entry.context,
      tf: entry.tf,
    });
  }
  return map;
}

const EMPTY_MATCH_CONTEXT: MatchContextResult = {
  context: "none",
  definitionHits: 0,
  referenceHits: 0,
  commentHits: 0,
  propertyContext: false,
};

function computeTokenContext(
  planes: CandidatePlanes,
  token: StructuredLexicalToken,
  match: TokenMatch,
): MatchContextResult {
  // With zero match strength the context never contributes to the score
  // (effective strength = strength * contextFactor = 0) and no context-only
  // penalty applies, so scanning every line of a long document would be pure
  // waste for unmatched query tokens.
  if (match.strength <= 0) return EMPTY_MATCH_CONTEXT;
  const result = classifyTokenContext(planes, token);
  if (match.strength > 0 && result.context === "none" && token.kind === "word") {
    result.context = "prose";
  }
  if (match.propertyRelation === "exact" && result.propertyContext) {
    result.context = "definition";
  }
  return result;
}

/**
 * Rank candidates by {@link scoreStructuredLexicalMatch}, ties broken by `id`
 * ascending. Supports `maxResults` / `minScore` options.
 */
export function scoreStructuredLexicalCandidates<T extends StructuredLexicalCandidate>(
  query: string | readonly StructuredLexicalToken[],
  candidates: readonly T[],
  options: StructuredLexicalScoreOptions = {},
): Array<StructuredLexicalScore & { id: string }> {
  if (candidates.length === 0) return [];
  const tokens = tokenizeQueryForScore(query, options);
  if (tokens.length === 0) return [];
  const maxResultsRaw = options.maxResults;
  const maxResults =
    typeof maxResultsRaw === "number" && Number.isFinite(maxResultsRaw)
      ? Math.max(0, Math.floor(maxResultsRaw))
      : candidates.length;
  if (maxResults === 0) return [];
  const minScore =
    typeof options.minScore === "number" && Number.isFinite(options.minScore)
      ? options.minScore
      : 0;

  const scored: StructuredLexicalScore[] = [];
  for (const candidate of candidates) {
    const result = scoreStructuredLexicalMatch(tokens, candidate, options);
    if (result.score >= minScore) scored.push(result);
  }
  scored.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    if (b.exactScore !== a.exactScore) return b.exactScore - a.exactScore;
    if (a.id === b.id) return 0;
    return a.id < b.id ? -1 : 1;
  });
  return scored.slice(0, maxResults);
}
