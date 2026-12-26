/**
 * Multilingual lexical analysis for global languages and code-switched text.
 *
 * Pure, deterministic and dependency-free:
 *
 * - {@link detectScriptProfile} — fast Unicode script distribution classifier
 *   with macro-script code-switch detection (Han + Kana count as one East
 *   Asian writing system, not a code switch).
 * - {@link normalizeMultilingualText} — NFKC + full-width folding, Arabic
 *   alef/teh-marbuta/tashkeel canonicalisation, and a separate folded surface
 *   for Latin diacritics, Cyrillic ё→е and Greek accents. Tokenization keeps
 *   the exact token alongside its folded form.
 * - {@link tokenizeMultilingual} — FTS5-safe tokens for space-delimited
 *   scripts with connector-aware identifiers (`foo_bar`, `v2.1.0`, `HTTP-200`),
 *   plus overlapping CJK/Kana character unigrams, bigrams and bounded
 *   trigrams, segmented cleanly at script boundaries.
 * - {@link scoreMultilingualLexicalMatch} — script-aware lexical similarity
 *   and an `isCrossScriptPair` routing flag for neural fallback.
 */

import { isRetrievalStopword } from "./stopwords.ts";

export type ScriptName =
  | "latin"
  | "cjk"
  | "hiragana_katakana"
  | "hangul"
  | "arabic"
  | "hebrew"
  | "devanagari"
  | "cyrillic"
  | "greek"
  | "other";

export type ScriptClassification = ScriptName | "mixed_code_switch" | "none";

export type ScriptFamily =
  | "latin"
  | "east_asian"
  | "hangul"
  | "arabic"
  | "hebrew"
  | "devanagari"
  | "cyrillic"
  | "greek"
  | "other";

export interface ScriptProfile {
  /** Dominant script, `mixed_code_switch`, or `none` when no letters exist. */
  dominant: ScriptClassification;
  /** Present scripts ordered by descending letter count (stable tie-break). */
  scripts: ScriptName[];
  counts: Record<ScriptName, number>;
  ratios: Record<ScriptName, number>;
  totalLetters: number;
  isMixed: boolean;
  isCodeSwitched: boolean;
  /** True when Han and Kana co-occur (Japanese writing system). */
  hasJapaneseMix: boolean;
  /** Present macro script families ordered by descending letter count. */
  families: ScriptFamily[];
}

export interface NormalizedMultilingualText {
  /**
   * NFKC-normalised, lower-cased surface with full-width ASCII folded and
   * Arabic alef/teh-marbuta/tashkeel canonicalised. Diacritics significant to
   * Latin, Cyrillic and Greek remain for exact token matching.
   */
  normalized: string;
  /**
   * Search-folded surface derived from `normalized`: Latin diacritics and
   * ligatures folded, Cyrillic ё→е, Greek accents and final sigma folded.
   */
  folded: string;
}

export interface MultilingualTokenizeOptions {
  /** Emit overlapping CJK/Kana bigrams (default true). */
  includeCjkBigrams?: boolean;
  /** Emit bounded overlapping CJK/Kana trigrams (default true). */
  includeTrigrams?: boolean;
}

export interface MultilingualLexicalMatch {
  /** Script-aware weighted lexical similarity in [0, 1]. */
  score: number;
  /** Weighted fraction of query content tokens matched. */
  queryCoverage: number;
  /** Weighted fraction of document content tokens matched. */
  documentCoverage: number;
  /** Folded query tokens that contributed a match. */
  matchedTokens: string[];
  /** True when query/document dominant macro scripts differ or do not overlap. */
  isCrossScriptPair: boolean;
  queryScript: ScriptProfile;
  documentScript: ScriptProfile;
}

const SCRIPT_ORDER: ReadonlyArray<ScriptName> = [
  "latin",
  "cjk",
  "hiragana_katakana",
  "hangul",
  "arabic",
  "hebrew",
  "devanagari",
  "cyrillic",
  "greek",
  "other",
];

const FAMILY_ORDER: ReadonlyArray<ScriptFamily> = [
  "latin",
  "east_asian",
  "hangul",
  "arabic",
  "hebrew",
  "devanagari",
  "cyrillic",
  "greek",
  "other",
];

const FAMILY_BY_SCRIPT: Readonly<Record<ScriptName, ScriptFamily>> = {
  latin: "latin",
  cjk: "east_asian",
  hiragana_katakana: "east_asian",
  hangul: "hangul",
  arabic: "arabic",
  hebrew: "hebrew",
  devanagari: "devanagari",
  cyrillic: "cyrillic",
  greek: "greek",
  other: "other",
};

function emptyScriptCounts(): Record<ScriptName, number> {
  return {
    latin: 0,
    cjk: 0,
    hiragana_katakana: 0,
    hangul: 0,
    arabic: 0,
    hebrew: 0,
    devanagari: 0,
    cyrillic: 0,
    greek: 0,
    other: 0,
  };
}

function emptyFamilyCounts(): Record<ScriptFamily, number> {
  return {
    latin: 0,
    east_asian: 0,
    hangul: 0,
    arabic: 0,
    hebrew: 0,
    devanagari: 0,
    cyrillic: 0,
    greek: 0,
    other: 0,
  };
}

/* ------------------------------ code point maps --------------------------- */

function isAsciiLetter(cp: number): boolean {
  return (cp >= 0x41 && cp <= 0x5a) || (cp >= 0x61 && cp <= 0x7a);
}

function isHanCodePoint(cp: number): boolean {
  return (
    (cp >= 0x3400 && cp <= 0x4dbf) ||
    (cp >= 0x4e00 && cp <= 0x9fff) ||
    (cp >= 0xf900 && cp <= 0xfaff) ||
    (cp >= 0x20000 && cp <= 0x2fa1f) ||
    cp === 0x3005 ||
    cp === 0x3007
  );
}

function isHiraganaCodePoint(cp: number): boolean {
  return (cp >= 0x3041 && cp <= 0x3096) || (cp >= 0x309d && cp <= 0x309f);
}

function isKatakanaCodePoint(cp: number): boolean {
  return (
    (cp >= 0x30a1 && cp <= 0x30fa) ||
    cp === 0x30fc ||
    (cp >= 0x30fd && cp <= 0x30ff) ||
    (cp >= 0x31f0 && cp <= 0x31ff) ||
    (cp >= 0xff66 && cp <= 0xff9d)
  );
}

function isCjkRunCodePoint(cp: number): boolean {
  return (
    isHanCodePoint(cp) ||
    isHiraganaCodePoint(cp) ||
    isKatakanaCodePoint(cp) ||
    cp === 0x3099 ||
    cp === 0x309a
  );
}

function isHangulCodePoint(cp: number): boolean {
  return (
    (cp >= 0x1100 && cp <= 0x11ff) ||
    (cp >= 0x3131 && cp <= 0x318e) ||
    (cp >= 0xac00 && cp <= 0xd7a3) ||
    (cp >= 0xa960 && cp <= 0xa97c) ||
    (cp >= 0xd7b0 && cp <= 0xd7c6) ||
    (cp >= 0xffa0 && cp <= 0xffdc)
  );
}

function isArabicCodePoint(cp: number): boolean {
  return (
    (cp >= 0x0600 && cp <= 0x06ff) ||
    (cp >= 0x0750 && cp <= 0x077f) ||
    (cp >= 0x08a0 && cp <= 0x08ff) ||
    (cp >= 0xfb50 && cp <= 0xfdff) ||
    (cp >= 0xfe70 && cp <= 0xfeff)
  );
}

function isArabicMarkCodePoint(cp: number): boolean {
  return (
    (cp >= 0x0610 && cp <= 0x061a) ||
    (cp >= 0x064b && cp <= 0x065f) ||
    cp === 0x0670 ||
    (cp >= 0x06d6 && cp <= 0x06ed) ||
    (cp >= 0x08d3 && cp <= 0x08e1) ||
    (cp >= 0x08e3 && cp <= 0x08ff)
  );
}

function isArabicLetterCodePoint(cp: number): boolean {
  if (!isArabicCodePoint(cp)) return false;
  if ((cp >= 0x0660 && cp <= 0x0669) || (cp >= 0x06f0 && cp <= 0x06f9)) return false;
  if (isArabicMarkCodePoint(cp)) return false;
  if (
    cp === 0x060c ||
    cp === 0x061b ||
    cp === 0x061c ||
    cp === 0x061d ||
    cp === 0x061e ||
    cp === 0x061f ||
    cp === 0x0640 ||
    (cp >= 0x066a && cp <= 0x066d) ||
    cp === 0x06d4 ||
    cp === 0x06dd ||
    cp === 0x06de ||
    cp === 0x06e9 ||
    cp === 0xfd3e ||
    cp === 0xfd3f
  ) {
    return false;
  }
  return true;
}

function isDevanagariRange(cp: number): boolean {
  return cp >= 0x0900 && cp <= 0x097f;
}

function isDevanagariLetterCodePoint(cp: number): boolean {
  if (!isDevanagariRange(cp)) return false;
  return (
    (cp >= 0x0904 && cp <= 0x0939) ||
    cp === 0x093d ||
    cp === 0x0950 ||
    (cp >= 0x0958 && cp <= 0x0961) ||
    (cp >= 0x0972 && cp <= 0x097f)
  );
}

function isDevanagariMarkCodePoint(cp: number): boolean {
  if (!isDevanagariRange(cp)) return false;
  return (
    (cp >= 0x0900 && cp <= 0x0903) ||
    (cp >= 0x093a && cp <= 0x093c) ||
    (cp >= 0x093e && cp <= 0x094f) ||
    (cp >= 0x0951 && cp <= 0x0957) ||
    (cp >= 0x0962 && cp <= 0x0963) ||
    cp === 0x0971
  );
}

function isDevanagariNumberCodePoint(cp: number): boolean {
  return cp >= 0x0966 && cp <= 0x096f;
}

function isGreekLetterCodePoint(cp: number): boolean {
  if (cp >= 0x0370 && cp <= 0x03ff) {
    return !(
      cp === 0x0374 ||
      cp === 0x0375 ||
      cp === 0x037e ||
      cp === 0x0384 ||
      cp === 0x0385 ||
      cp === 0x0387 ||
      cp === 0x03f6
    );
  }
  if (cp >= 0x1f00 && cp <= 0x1fff) {
    return !(
      (cp >= 0x1fbd && cp <= 0x1fc1) ||
      (cp >= 0x1fcd && cp <= 0x1fcf) ||
      (cp >= 0x1fdd && cp <= 0x1fdf) ||
      (cp >= 0x1fed && cp <= 0x1fef) ||
      cp === 0x1ffd ||
      cp === 0x1ffe
    );
  }
  return false;
}

function isCyrillicLetterCodePoint(cp: number): boolean {
  return (
    (cp >= 0x0400 && cp <= 0x0481) ||
    (cp >= 0x048a && cp <= 0x052f) ||
    (cp >= 0x1c80 && cp <= 0x1c88) ||
    (cp >= 0x2de0 && cp <= 0x2dff) ||
    (cp >= 0xa640 && cp <= 0xa69f)
  );
}

function isLatinLetterCodePoint(cp: number): boolean {
  if (isAsciiLetter(cp)) return true;
  if (cp >= 0xff21 && cp <= 0xff3a) return true;
  if (cp >= 0xff41 && cp <= 0xff5a) return true;
  return (
    (cp >= 0x00c0 && cp <= 0x00d6) ||
    (cp >= 0x00d8 && cp <= 0x00f6) ||
    (cp >= 0x00f8 && cp <= 0x02af) ||
    (cp >= 0x1d00 && cp <= 0x1dbf) ||
    (cp >= 0x1e00 && cp <= 0x1eff) ||
    (cp >= 0x2c60 && cp <= 0x2c7f) ||
    (cp >= 0xa720 && cp <= 0xa7ff) ||
    (cp >= 0xab30 && cp <= 0xab6f) ||
    (cp >= 0xfb00 && cp <= 0xfb06)
  );
}

function isHebrewLetterCodePoint(cp: number): boolean {
  return (cp >= 0x05d0 && cp <= 0x05ea) || (cp >= 0x05ef && cp <= 0x05f2);
}

function isHebrewMarkCodePoint(cp: number): boolean {
  return (
    (cp >= 0x0591 && cp <= 0x05bd) ||
    cp === 0x05bf ||
    (cp >= 0x05c1 && cp <= 0x05c2) ||
    (cp >= 0x05c4 && cp <= 0x05c5) ||
    cp === 0x05c7
  );
}

function isGenericCombiningMark(cp: number): boolean {
  return (
    (cp >= 0x0300 && cp <= 0x036f) ||
    (cp >= 0x1ab0 && cp <= 0x1aff) ||
    (cp >= 0x1dc0 && cp <= 0x1dff) ||
    (cp >= 0x20d0 && cp <= 0x20ff) ||
    (cp >= 0xfe20 && cp <= 0xfe2f)
  );
}

function isCommonMarkCodePoint(cp: number): boolean {
  return (
    isGenericCombiningMark(cp) ||
    isArabicMarkCodePoint(cp) ||
    isDevanagariMarkCodePoint(cp) ||
    isHebrewMarkCodePoint(cp) ||
    cp === 0x3099 ||
    cp === 0x309a
  );
}

type GenericLetterKind = "letter" | "number" | "mark" | null;

const GENERIC_LETTER_RE = /^\p{L}$/u;
const GENERIC_NUMBER_RE = /^\p{N}$/u;
const GENERIC_MARK_RE = /^\p{M}$/u;

function genericKindOf(cp: number): GenericLetterKind {
  if ((cp >= 0x30 && cp <= 0x39) || (cp >= 0xff10 && cp <= 0xff19)) return "number";
  if ((cp >= 0x0660 && cp <= 0x0669) || (cp >= 0x06f0 && cp <= 0x06f9)) return "number";
  if (isDevanagariNumberCodePoint(cp)) return "number";
  if (isCommonMarkCodePoint(cp)) return "mark";
  if (cp < 0x80) return null;
  const char = String.fromCodePoint(cp);
  if (GENERIC_MARK_RE.test(char)) return "mark";
  if (GENERIC_NUMBER_RE.test(char)) return "number";
  if (GENERIC_LETTER_RE.test(char)) return "letter";
  return null;
}

function scriptOfLetterCodePoint(cp: number): ScriptName | null {
  if (isAsciiLetter(cp)) return "latin";
  if (isLatinLetterCodePoint(cp)) return "latin";
  if (isHanCodePoint(cp)) return "cjk";
  if (isHiraganaCodePoint(cp) || isKatakanaCodePoint(cp)) return "hiragana_katakana";
  if (isHangulCodePoint(cp)) return "hangul";
  if (isArabicLetterCodePoint(cp)) return "arabic";
  if (isHebrewLetterCodePoint(cp)) return "hebrew";
  if (isDevanagariLetterCodePoint(cp)) return "devanagari";
  if (isCyrillicLetterCodePoint(cp)) return "cyrillic";
  if (isGreekLetterCodePoint(cp)) return "greek";
  return null;
}

function scriptForProfileCodePoint(cp: number): ScriptName | null {
  const script = scriptOfLetterCodePoint(cp);
  if (script !== null) return script;
  if (cp < 0x80) return null;
  if (isCommonMarkCodePoint(cp)) return null;
  const char = String.fromCodePoint(cp);
  if (GENERIC_MARK_RE.test(char)) return null;
  if (GENERIC_LETTER_RE.test(char)) return "other";
  return null;
}

function isNumberCodePoint(cp: number): boolean {
  if (cp >= 0x30 && cp <= 0x39) return true;
  if (cp >= 0xff10 && cp <= 0xff19) return true;
  if (cp >= 0x0660 && cp <= 0x0669) return true;
  if (cp >= 0x06f0 && cp <= 0x06f9) return true;
  if (isDevanagariNumberCodePoint(cp)) return true;
  if (cp < 0x80) return false;
  return GENERIC_NUMBER_RE.test(String.fromCodePoint(cp));
}

function isConnectorCodePoint(cp: number): boolean {
  return cp === 0x5f || cp === 0x2d || cp === 0x2e;
}

function foldAsciiOnly(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    if (value.charCodeAt(index) > 0x7f) return false;
  }
  return true;
}

/* ------------------------------ script profile ---------------------------- */

/**
 * Classify the Unicode script distribution of `text` in a single code-point
 * pass. Han + Kana are treated as one East Asian family for code-switch
 * detection, so ordinary Japanese text is not mislabelled mixed.
 */
export function detectScriptProfile(text: string): ScriptProfile {
  const counts = emptyScriptCounts();
  const value = String(text ?? "");
  const length = value.length;
  let totalLetters = 0;
  for (let index = 0; index < length; ) {
    const first = value.charCodeAt(index);
    let cp = first;
    if (first >= 0xd800 && first <= 0xdbff && index + 1 < length) {
      const low = value.charCodeAt(index + 1);
      if (low >= 0xdc00 && low <= 0xdfff) {
        cp = 0x10000 + ((first - 0xd800) << 10) + (low - 0xdc00);
        index += 2;
      } else {
        index += 1;
      }
    } else {
      index += 1;
    }
    if (cp < 0x80 && !isAsciiLetter(cp)) continue;
    const script = scriptForProfileCodePoint(cp);
    if (script === null) continue;
    counts[script] += 1;
    totalLetters += 1;
  }

  const ratios = emptyScriptCounts();
  const scripts: ScriptName[] = [];
  if (totalLetters > 0) {
    for (const script of SCRIPT_ORDER) {
      const count = counts[script];
      ratios[script] = count / totalLetters;
      if (count > 0) scripts.push(script);
    }
    scripts.sort((left, right) => {
      const delta = counts[right] - counts[left];
      if (delta !== 0) return delta;
      return SCRIPT_ORDER.indexOf(left) - SCRIPT_ORDER.indexOf(right);
    });
  }

  const familyCounts = emptyFamilyCounts();
  for (const script of SCRIPT_ORDER) {
    if (counts[script] > 0) familyCounts[FAMILY_BY_SCRIPT[script]] += counts[script];
  }
  const families: ScriptFamily[] = [];
  let significantFamilies = 0;
  if (totalLetters > 0) {
    for (const family of FAMILY_ORDER) {
      const count = familyCounts[family];
      if (count <= 0) continue;
      families.push(family);
      const ratio = count / totalLetters;
      if ((count >= 2 && ratio >= 0.15) || ratio >= 0.3) significantFamilies += 1;
    }
    families.sort((left, right) => {
      const delta = familyCounts[right] - familyCounts[left];
      if (delta !== 0) return delta;
      return FAMILY_ORDER.indexOf(left) - FAMILY_ORDER.indexOf(right);
    });
  }

  const isMixed = significantFamilies >= 2;
  const dominant: ScriptClassification =
    totalLetters === 0 || scripts.length === 0
      ? "none"
      : isMixed
        ? "mixed_code_switch"
        : scripts[0]!;

  return {
    dominant,
    scripts,
    counts,
    ratios,
    totalLetters,
    isMixed,
    isCodeSwitched: isMixed,
    hasJapaneseMix: counts.cjk > 0 && counts.hiragana_katakana > 0,
    families,
  };
}

/* ------------------------------ normalization ----------------------------- */

const ARABIC_FOLD_MAP: Readonly<Record<string, string>> = {
  "\u0622": "\u0627", // آ -> ا
  "\u0623": "\u0627", // أ -> ا
  "\u0625": "\u0627", // إ -> ا
  "\u0671": "\u0627", // ٱ -> ا
  "\u0629": "\u0647", // ة -> ه
  "\u0649": "\u064a", // ى -> ي
};

function canonicalizeArabic(value: string): string {
  let hasArabic = false;
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code >= 0x0600 && code <= 0x06ff) {
      hasArabic = true;
      break;
    }
  }
  if (!hasArabic) return value;
  let out = "";
  for (const char of value) {
    const cp = char.codePointAt(0)!;
    if (cp === 0x0640 || isArabicMarkCodePoint(cp)) continue;
    const mapped = ARABIC_FOLD_MAP[char];
    out += mapped ?? char;
  }
  return out;
}

const FOLD_CHAR_CACHE = new Map<string, string>();
const FOLD_CHAR_CACHE_LIMIT = 4096;

const SPECIAL_FOLD_MAP: Readonly<Record<string, string>> = {
  "ß": "ss",
  "ẞ": "ss",
  "æ": "ae",
  "œ": "oe",
  "ø": "o",
  "ł": "l",
  "đ": "d",
  "ð": "d",
  "þ": "th",
  "ħ": "h",
  "ı": "i",
  "ŋ": "n",
  "ŧ": "t",
  "ĸ": "k",
  "ſ": "s",
  "ĳ": "ij",
  "ς": "σ",
  "ё": "е",
};

function foldCodePoint(char: string, cp: number): string {
  const direct = SPECIAL_FOLD_MAP[char];
  if (direct !== undefined) return direct;
  if (cp < 0x80) return char;
  if (isGenericCombiningMark(cp)) return "";
  if (isLatinLetterCodePoint(cp)) {
    const decomposed = char.normalize("NFD");
    let stripped = "";
    for (const part of decomposed) {
      const partCp = part.codePointAt(0)!;
      if (partCp >= 0x0300 && partCp <= 0x036f) continue;
      if (partCp >= 0x1ab0 && partCp <= 0x1aff) continue;
      if (partCp >= 0x1dc0 && partCp <= 0x1dff) continue;
      if (partCp >= 0x20d0 && partCp <= 0x20ff) continue;
      stripped += part;
    }
    return stripped;
  }
  if (isGreekLetterCodePoint(cp)) {
    const decomposed = char.normalize("NFD");
    let stripped = "";
    for (const part of decomposed) {
      const partCp = part.codePointAt(0)!;
      if (partCp >= 0x0300 && partCp <= 0x036f) continue;
      if (partCp >= 0x1f00 && partCp <= 0x1fff && part !== decomposed[0]) continue;
      stripped += part;
    }
    if (stripped.length === 0) return char;
    return stripped.replace(/ς/gu, "σ");
  }
  if (isCyrillicLetterCodePoint(cp)) return char;
  return char;
}

function foldText(value: string): string {
  if (value.length === 0 || foldAsciiOnly(value)) return value;
  let out = "";
  for (const char of value) {
    const cp = char.codePointAt(0)!;
    const cached = FOLD_CHAR_CACHE.get(char);
    if (cached !== undefined) {
      out += cached;
      continue;
    }
    const folded = foldCodePoint(char, cp);
    if (FOLD_CHAR_CACHE.size >= FOLD_CHAR_CACHE_LIMIT) FOLD_CHAR_CACHE.clear();
    FOLD_CHAR_CACHE.set(char, folded);
    out += folded;
  }
  return out;
}

/**
 * Normalise multilingual text into an exact canonical surface and a folded
 * search surface. Exact diacritics (Latin accents, Cyrillic ё, Greek tonos)
 * stay intact in `normalized` and are folded in `folded`; Arabic alef forms,
 * teh marbuta, tashkeel and tatweel are canonicalised into `normalized`.
 * NFKC folds full-width ASCII and half-width Katakana.
 */
export function normalizeMultilingualText(text: string): NormalizedMultilingualText {
  const raw = String(text ?? "");
  if (raw.length === 0) return { normalized: "", folded: "" };
  const nfkc = raw.normalize("NFKC").toLowerCase();
  const normalized = canonicalizeArabic(nfkc);
  return { normalized, folded: foldText(normalized) };
}

/* ------------------------------- tokenization ----------------------------- */

type TokenKind = "word" | "cjk_unigram" | "cjk_bigram" | "cjk_trigram";

interface InternalToken {
  kind: TokenKind;
  exact: string;
  folded: string;
  script: ScriptName;
  weight: number;
}

const CJK_WEIGHTS: Readonly<Record<Exclude<TokenKind, "word">, number>> = {
  cjk_unigram: 0.25,
  cjk_bigram: 0.65,
  cjk_trigram: 1,
};

/** Maximum trigram windows emitted per contiguous CJK/Kana run. */
const MAX_CJK_TRIGRAMS_PER_RUN = 64;

const FTS5_SAFE_TOKEN_RE =
  /^[\p{L}\p{N}][\p{L}\p{N}\p{M}]*(?:[._-][\p{L}\p{N}][\p{L}\p{N}\p{M}]*)*$/u;

/** True when a token contains only letters/numbers/marks and internal connectors. */
export function isFts5SafeToken(token: string): boolean {
  return token.length > 0 && FTS5_SAFE_TOKEN_RE.test(token);
}

function tokenLetterScript(cp: number): ScriptName | null {
  const mapped = scriptOfLetterCodePoint(cp);
  if (mapped !== null) return mapped;
  if (cp < 0x80) return null;
  if (isCommonMarkCodePoint(cp)) return null;
  const char = String.fromCodePoint(cp);
  if (GENERIC_MARK_RE.test(char)) return null;
  if (GENERIC_LETTER_RE.test(char)) return "other";
  return null;
}

function tokenizeNormalized(
  normalized: string,
  includeCjkBigrams: boolean,
  includeTrigrams: boolean,
): InternalToken[] {
  const units: InternalToken[] = [];
  if (normalized.length === 0) return units;
  const chars = Array.from(normalized);
  let wordBuf: string[] = [];
  let wordScript: ScriptName | null = null;
  let cjkRun: string[] = [];

  const flushWord = (): void => {
    if (wordBuf.length === 0) return;
    const exact = wordBuf.join("");
    const script = wordScript ?? "latin";
    wordBuf = [];
    wordScript = null;
    if (exact.length === 0) return;
    units.push({
      kind: "word",
      exact,
      folded: foldText(exact),
      script,
      weight: 1,
    });
  };

  const flushCjk = (): void => {
    if (cjkRun.length === 0) return;
    const run = cjkRun;
    cjkRun = [];
    for (const char of run) {
      units.push({
        kind: "cjk_unigram",
        exact: char,
        folded: char,
        script: "cjk",
        weight: CJK_WEIGHTS.cjk_unigram,
      });
    }
    if (includeCjkBigrams && run.length >= 2) {
      for (let index = 0; index + 1 < run.length; index += 1) {
        const gram = `${run[index]!}${run[index + 1]!}`;
        units.push({
          kind: "cjk_bigram",
          exact: gram,
          folded: gram,
          script: "cjk",
          weight: CJK_WEIGHTS.cjk_bigram,
        });
      }
    }
    if (includeTrigrams && run.length >= 3) {
      const limit = Math.min(run.length - 2, MAX_CJK_TRIGRAMS_PER_RUN);
      for (let index = 0; index < limit; index += 1) {
        const gram = `${run[index]!}${run[index + 1]!}${run[index + 2]!}`;
        units.push({
          kind: "cjk_trigram",
          exact: gram,
          folded: gram,
          script: "cjk",
          weight: CJK_WEIGHTS.cjk_trigram,
        });
      }
    }
  };

  for (let index = 0; index < chars.length; index += 1) {
    const char = chars[index]!;
    const cp = char.codePointAt(0)!;

    if (isCjkRunCodePoint(cp)) {
      flushWord();
      if ((cp === 0x3099 || cp === 0x309a) && cjkRun.length > 0) {
        cjkRun[cjkRun.length - 1] = `${cjkRun[cjkRun.length - 1]!}${char}`;
      } else {
        cjkRun.push(char);
      }
      continue;
    }
    if (cjkRun.length > 0 && isCommonMarkCodePoint(cp)) {
      cjkRun[cjkRun.length - 1] = `${cjkRun[cjkRun.length - 1]!}${char}`;
      continue;
    }
    if (cjkRun.length > 0) flushCjk();

    if (isCommonMarkCodePoint(cp)) {
      if (wordBuf.length > 0) wordBuf.push(char);
      continue;
    }

    const letterScript = tokenLetterScript(cp);
    if (letterScript !== null) {
      if (wordBuf.length > 0 && wordScript !== null && wordScript !== letterScript) {
        flushWord();
      }
      if (wordScript === null) wordScript = letterScript;
      wordBuf.push(char);
      continue;
    }

    if (isNumberCodePoint(cp)) {
      wordBuf.push(char);
      continue;
    }

    if (isConnectorCodePoint(cp)) {
      if (wordBuf.length > 0) {
        const next = chars[index + 1];
        let appendConnector = false;
        if (next !== undefined) {
          const nextCp = next.codePointAt(0)!;
          if (isNumberCodePoint(nextCp)) {
            appendConnector = true;
          } else if (!isCjkRunCodePoint(nextCp) && tokenLetterScript(nextCp) !== null) {
            appendConnector = true;
          }
        }
        if (appendConnector) {
          wordBuf.push(char);
          continue;
        }
        flushWord();
      }
      continue;
    }

    if (wordBuf.length > 0) flushWord();
  }
  flushWord();
  flushCjk();
  return units;
}

function emitToken(out: string[], seen: Set<string>, token: string): void {
  if (token.length === 0 || seen.has(token)) return;
  if (!isFts5SafeToken(token)) return;
  seen.add(token);
  out.push(token);
}

/**
 * True when `text` carries a script outside the Latin alphabet (including a
 * Latin/non-Latin code switch). Used to gate multilingual FTS side-indexing so
 * Latin-only text keeps its historical lexical row byte-identically.
 */
export function hasNonLatinScript(text: string): boolean {
  const profile = detectScriptProfile(text);
  if (profile.totalLetters === 0) return false;
  return profile.scripts.some((script) => script !== "latin" && script !== "other");
}

/**
 * FTS5 index content with multilingual auxiliary tokens appended for
 * non-Latin scripts. The original content stays first (so existing phrase and
 * BM25 behaviour is preserved); CJK/Kana n-grams and canonicalized Arabic /
 * Devanagari / Hangul / Cyrillic / Greek / code-switch tokens follow as
 * whitespace-separated searchable terms. Latin-only text is returned verbatim.
 */
export function multilingualFtsContent(content: string): string {
  const raw = String(content ?? "");
  if (raw.length === 0 || !hasNonLatinScript(raw)) return raw;
  const tokens = tokenizeMultilingual(raw);
  if (tokens.length === 0) return raw;
  const seen = new Set<string>();
  const auxiliary: string[] = [];
  for (const token of tokens) {
    if (seen.has(token) || raw.toLowerCase().includes(token) && token.length > 1) {
      // Keep every n-gram/bigram even when the exact surface is present in
      // CJK runs (the original run is one unsearchable token), but avoid
      // repeating whole space-delimited words that already indexed cleanly.
      if (!/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u.test(token)) continue;
    }
    seen.add(token);
    auxiliary.push(token);
  }
  if (auxiliary.length === 0) return raw;
  return `${raw} ${auxiliary.join(" ")}`;
}

/**
 * Tokenize multilingual text into clean, lower-cased, FTS5-safe tokens.
 *
 * Space-delimited scripts preserve connector-aware identifiers and emit both
 * the exact diacritic form and its folded search form. CJK/Kana runs emit
 * overlapping character unigrams, bigrams (when enabled) and bounded trigrams
 * (when enabled). Script boundaries break words cleanly so code-switched
 * strings like `"deploy 日本語 API"` and `"مرحبا TypeScript"` segment without
 * external dictionaries.
 */
export function tokenizeMultilingual(
  text: string,
  options: MultilingualTokenizeOptions = {},
): string[] {
  const includeCjkBigrams = options.includeCjkBigrams ?? true;
  const includeTrigrams = options.includeTrigrams ?? true;
  const { normalized } = normalizeMultilingualText(text);
  const units = tokenizeNormalized(normalized, includeCjkBigrams, includeTrigrams);
  const out: string[] = [];
  const seen = new Set<string>();
  for (const unit of units) {
    if (unit.kind === "word") {
      emitToken(out, seen, unit.exact);
      if (unit.folded !== unit.exact) emitToken(out, seen, unit.folded);
      if (/[._-]/u.test(unit.exact)) {
        const exactParts = unit.exact.split(/[._-]+/u).filter((part) => part.length > 0);
        const foldedParts = unit.folded.split(/[._-]+/u).filter((part) => part.length > 0);
        for (let index = 0; index < exactParts.length; index += 1) {
          const exactPart = exactParts[index]!;
          emitToken(out, seen, exactPart);
          const foldedPart = foldedParts[index];
          if (foldedPart !== undefined && foldedPart !== exactPart) {
            emitToken(out, seen, foldedPart);
          }
        }
      }
    } else {
      emitToken(out, seen, unit.exact);
    }
  }
  return out;
}

/* --------------------------------- scoring -------------------------------- */

interface MatchFeature {
  kind: TokenKind;
  key: string;
  exact: string;
  folded: string;
  script: ScriptName;
  weight: number;
  stopword: boolean;
}

function featureKey(kind: TokenKind, script: ScriptName, folded: string): string {
  return kind === "word" ? `w:${script}:${folded}` : `c:${kind}:${folded}`;
}

function buildFeatures(normalized: string): MatchFeature[] {
  const units = tokenizeNormalized(normalized, true, true);
  const features: MatchFeature[] = [];
  const seen = new Set<string>();
  for (const unit of units) {
    const key = featureKey(unit.kind, unit.script, unit.folded);
    if (seen.has(key)) continue;
    seen.add(key);
    features.push({
      kind: unit.kind,
      key,
      exact: unit.exact,
      folded: unit.folded,
      script: unit.script,
      weight: unit.weight,
      stopword: unit.kind === "word" ? isRetrievalStopword(unit.folded) : false,
    });
  }
  return features;
}

function contentFeatures(features: MatchFeature[]): MatchFeature[] {
  const filtered = features.filter((feature) => !feature.stopword);
  return filtered.length > 0 ? filtered : features;
}

function identifierSubparts(token: string): string[] {
  const parts = new Set<string>();
  const pieces = token.split(/[._-]+/u).filter((piece) => piece.length > 0);
  for (const piece of pieces) {
    parts.add(piece);
    const alnum = piece.match(/\p{L}+|\p{N}+/gu) ?? [];
    if (alnum.length > 1) {
      for (const part of alnum) parts.add(part);
      for (let index = 0; index + 1 < alnum.length; index += 1) {
        parts.add(`${alnum[index]!}${alnum[index + 1]!}`);
      }
    }
  }
  return [...parts];
}

interface DocIndex {
  features: MatchFeature[];
  totalWeight: number;
  exactByKey: Map<string, number>;
  wordByScript: Map<ScriptName, number[]>;
  subwordIndex: Map<string, number[]>;
}

function buildDocIndex(features: MatchFeature[]): DocIndex {
  const exactByKey = new Map<string, number>();
  const wordByScript = new Map<ScriptName, number[]>();
  const subwordIndex = new Map<string, number[]>();
  let totalWeight = 0;
  for (let index = 0; index < features.length; index += 1) {
    const feature = features[index]!;
    totalWeight += feature.weight;
    exactByKey.set(feature.key, index);
    if (feature.kind === "word") {
      const scriptList = wordByScript.get(feature.script);
      if (scriptList !== undefined) scriptList.push(index);
      else wordByScript.set(feature.script, [index]);
      for (const subpart of identifierSubparts(feature.folded)) {
        const subKey = `${feature.script}:${subpart}`;
        const existing = subwordIndex.get(subKey);
        if (existing !== undefined) {
          if (!existing.includes(index)) existing.push(index);
        } else {
          subwordIndex.set(subKey, [index]);
        }
      }
    }
  }
  return { features, totalWeight, exactByKey, wordByScript, subwordIndex };
}

function prefixMatchStrength(queryFolded: string, docFolded: string): number {
  if (/^\p{N}+$/u.test(queryFolded) || /^\p{N}+$/u.test(docFolded)) return 0;
  if (!/\p{L}/u.test(queryFolded) || !/\p{L}/u.test(docFolded)) return 0;
  const qLength = queryFolded.length;
  const dLength = docFolded.length;
  const minLength = Math.min(qLength, dLength);
  if (minLength < 4) return 0;
  let common = 0;
  while (common < minLength && queryFolded[common] === docFolded[common]) {
    common += 1;
  }
  const needed = Math.max(4, Math.ceil(minLength * 0.6));
  if (common < needed) return 0;
  if (common === qLength && common === dLength) return 0;
  return 0.7;
}

function matchWordFeature(
  query: MatchFeature,
  docIndex: DocIndex,
  docFeatureCount: number,
): { strength: number; docIndexes: number[] } {
  const exact = docIndex.exactByKey.get(query.key);
  if (exact !== undefined) return { strength: 1, docIndexes: [exact] };

  const parts = identifierSubparts(query.folded).filter((part) => part !== query.folded);
  if (parts.length > 0) {
    const matchedDocIds = new Set<number>();
    let matchedParts = 0;
    for (const part of parts) {
      const ids = docIndex.subwordIndex.get(`${query.script}:${part}`);
      if (ids === undefined || ids.length === 0) continue;
      matchedParts += 1;
      for (const id of ids) matchedDocIds.add(id);
    }
    if (matchedParts > 0) {
      return {
        strength: 0.85 * (matchedParts / parts.length),
        docIndexes: [...matchedDocIds].filter((id) => id >= 0 && id < docFeatureCount),
      };
    }
  }

  const candidates = docIndex.wordByScript.get(query.script) ?? [];
  let bestIndex = -1;
  let bestStrength = 0;
  for (const candidateIndex of candidates) {
    const candidate = docIndex.features[candidateIndex]!;
    const strength = prefixMatchStrength(query.folded, candidate.folded);
    if (strength > bestStrength) {
      bestStrength = strength;
      bestIndex = candidateIndex;
    }
  }
  if (bestIndex >= 0 && bestStrength > 0) {
    return { strength: bestStrength, docIndexes: [bestIndex] };
  }
  return { strength: 0, docIndexes: [] };
}

function dominantFamily(profile: ScriptProfile): ScriptFamily | null {
  if (profile.totalLetters === 0) return null;
  const familyCounts = emptyFamilyCounts();
  for (const script of SCRIPT_ORDER) {
    if (profile.counts[script] > 0) {
      familyCounts[FAMILY_BY_SCRIPT[script]] += profile.counts[script];
    }
  }
  let best: ScriptFamily | null = null;
  let bestCount = 0;
  for (const family of FAMILY_ORDER) {
    if (familyCounts[family] > bestCount) {
      bestCount = familyCounts[family];
      best = family;
    }
  }
  return best;
}

function isCrossScriptPair(queryScript: ScriptProfile, documentScript: ScriptProfile): boolean {
  if (queryScript.totalLetters === 0 || documentScript.totalLetters === 0) return false;
  const shared = queryScript.families.some((family) => documentScript.families.includes(family));
  if (!shared) return true;
  const qDominant = dominantFamily(queryScript);
  const dDominant = dominantFamily(documentScript);
  return qDominant !== null && dDominant !== null && qDominant !== dDominant;
}

/**
 * Script-aware lexical similarity between a query and a document.
 *
 * Space-delimited scripts match exact/folded tokens plus connector/alnum
 * subwords and conservative prefix variants; CJK/Kana match weighted
 * character unigrams, bigrams and trigrams. The score blends weighted query
 * coverage (70%) with document coverage (30%), clamped to [0, 1].
 * `isCrossScriptPair` flags pairs whose dominant macro scripts differ (or do
 * not overlap) so callers can route them to a neural leg.
 */
export function scoreMultilingualLexicalMatch(
  query: string,
  document: string,
): MultilingualLexicalMatch {
  const queryScript = detectScriptProfile(query);
  const documentScript = detectScriptProfile(document);
  const queryNormalized = normalizeMultilingualText(query).normalized;
  const documentNormalized = normalizeMultilingualText(document).normalized;
  const queryFeatures = contentFeatures(buildFeatures(queryNormalized));
  const documentFeatures = contentFeatures(buildFeatures(documentNormalized));

  const crossScript = isCrossScriptPair(queryScript, documentScript);
  if (queryFeatures.length === 0 || documentFeatures.length === 0) {
    return {
      score: 0,
      queryCoverage: 0,
      documentCoverage: 0,
      matchedTokens: [],
      isCrossScriptPair: crossScript,
      queryScript,
      documentScript,
    };
  }

  const docIndex = buildDocIndex(documentFeatures);
  const docMatched = new Array<number>(documentFeatures.length).fill(0);
  const matchedTokens: string[] = [];
  const matchedSeen = new Set<string>();
  let queryMatchedWeight = 0;
  let queryTotalWeight = 0;

  for (const feature of queryFeatures) {
    queryTotalWeight += feature.weight;
    let strength = 0;
    let docIndexes: number[] = [];
    if (feature.kind === "word") {
      const result = matchWordFeature(feature, docIndex, documentFeatures.length);
      strength = result.strength;
      docIndexes = result.docIndexes;
    } else {
      const exact = docIndex.exactByKey.get(feature.key);
      if (exact !== undefined) {
        strength = 1;
        docIndexes = [exact];
      }
    }
    if (strength <= 0) continue;
    queryMatchedWeight += feature.weight * strength;
    for (const docId of docIndexes) {
      if (docId < 0 || docId >= docMatched.length) continue;
      if (strength > docMatched[docId]!) docMatched[docId] = strength;
    }
    if (!matchedSeen.has(feature.folded)) {
      matchedSeen.add(feature.folded);
      matchedTokens.push(feature.folded);
    }
  }

  const queryCoverage = queryTotalWeight > 0 ? queryMatchedWeight / queryTotalWeight : 0;
  let documentMatchedWeight = 0;
  for (let index = 0; index < documentFeatures.length; index += 1) {
    documentMatchedWeight += documentFeatures[index]!.weight * (docMatched[index] ?? 0);
  }
  const documentCoverage =
    docIndex.totalWeight > 0 ? documentMatchedWeight / docIndex.totalWeight : 0;
  const score =
    queryCoverage <= 0
      ? 0
      : Math.max(0, Math.min(1, 0.7 * queryCoverage + 0.3 * documentCoverage));

  return {
    score,
    queryCoverage,
    documentCoverage,
    matchedTokens,
    isCrossScriptPair: crossScript,
    queryScript,
    documentScript,
  };
}
