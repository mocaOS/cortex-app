/**
 * Pure corpus-level BM25+ with title/field weighting for the lexical rescore.
 *
 * This module is the single pure home for the JavaScript-side lexical scorer:
 * a compact Porter stemmer, sub-word token expansion (hyphen, underscore and
 * letter/digit boundaries), and an Okapi BM25+ field score with a weighted
 * title region. It uses no model, clock, randomness or database handle, so the
 * same inputs always produce the same score and the helper is unit-testable.
 */

import { isRetrievalStopword } from "./stopwords.ts";

const STEM_CACHE_LIMIT = 65_536;
const stemCache = new Map<string, string>();

const GREEK_LETTER_NAMES: Readonly<Record<string, string>> = {
  "α": "alpha", "β": "beta", "γ": "gamma", "δ": "delta", "ε": "epsilon",
  "ζ": "zeta", "η": "eta", "θ": "theta", "ι": "iota", "κ": "kappa",
  "λ": "lambda", "μ": "mu", "ν": "nu", "ξ": "xi", "ο": "omicron",
  "π": "pi", "ρ": "rho", "σ": "sigma", "ς": "sigma", "τ": "tau",
  "υ": "upsilon", "φ": "phi", "χ": "chi", "ψ": "psi", "ω": "omega",
};

/** Bidirectional British/American spelling pairs (pure lexical variants). */
const SPELLING_PAIRS: ReadonlyArray<readonly [string, string]> = [
  ["ageing", "aging"], ["tumour", "tumor"], ["oestrogen", "estrogen"],
  ["oesophagus", "esophagus"], ["paediatric", "pediatric"], ["leukaemia", "leukemia"],
  ["anaemia", "anemia"], ["haemoglobin", "hemoglobin"], ["foetal", "fetal"],
  ["foetus", "fetus"], ["diarrhoea", "diarrhea"], ["oedema", "edema"],
  ["aetiology", "etiology"], ["orthopaedic", "orthopedic"], ["gynaecology", "gynecology"],
  ["coeliac", "celiac"], ["caesarean", "cesarean"], ["haemorrhage", "hemorrhage"],
  ["programme", "program"], ["colour", "color"], ["behaviour", "behavior"],
  ["favour", "favor"], ["labour", "labor"], ["neighbour", "neighbor"],
  ["honour", "honor"], ["humour", "humor"], ["vapour", "vapor"],
  ["odour", "odor"], ["rumour", "rumor"], ["splendour", "splendor"],
  ["centre", "center"], ["metre", "meter"], ["litre", "liter"],
  ["fibre", "fiber"], ["theatre", "theater"], ["calibre", "caliber"],
  ["analyse", "analyze"], ["organise", "organize"], ["realise", "realize"],
  ["recognise", "recognize"], ["characterise", "characterize"],
  ["defence", "defense"], ["offence", "offense"], ["licence", "license"],
  ["catalogue", "catalog"], ["dialogue", "dialog"], ["analogue", "analog"],
  ["modelling", "modeling"], ["labelled", "labeled"], ["signalling", "signaling"],
  ["travelling", "traveling"], ["travelled", "traveled"], ["cancelled", "canceled"],
  ["modelled", "modeled"], ["labelled", "labeled"], ["fuelled", "fueled"],
  ["programmes", "programs"], ["tumours", "tumors"], ["oestrogens", "estrogens"],
  ["paediatrics", "pediatrics"], ["defences", "defenses"], ["centres", "centers"],
  ["metres", "meters"], ["litres", "liters"], ["fibres", "fibers"], ["colours", "colors"],
  ["behaviours", "behaviors"], ["favours", "favors"], ["tumour", "tumor"],
  ["tumoural", "tumoral"], ["haematology", "hematology"], ["haematopoietic", "hematopoietic"],
  ["haematopoiesis", "hematopoiesis"], ["oesophageal", "esophageal"],
  ["gastro-oesophageal", "gastro-esophageal"], ["leukaemic", "leukemic"],
  ["anaemic", "anemic"], ["arachidonic", "arachidonic"],
  ["macrophage", "macrophage"], ["programing", "programming"],
  ["sulphur", "sulfur"], ["sulphate", "sulfate"], ["sulphide", "sulfide"],
  ["aluminium", "aluminum"], ["artefact", "artifact"], ["artefacts", "artifacts"],
  ["manoeuvre", "maneuver"], ["manoeuvres", "maneuvers"], ["oedema", "edema"],
];
const SPELLING_VARIANT_MAP: ReadonlyMap<string, string[]> = (() => {
  const map = new Map<string, string[]>();
  const add = (left: string, right: string): void => {
    const l = map.get(left) ?? [];
    if (!l.includes(right)) l.push(right);
    map.set(left, l);
    const r = map.get(right) ?? [];
    if (!r.includes(left)) r.push(left);
    map.set(right, r);
  };
  for (const [british, american] of SPELLING_PAIRS) add(british, american);
  return map;
})();

function stripDiacritics(value: string): string {
  let hasNonAscii = false;
  for (const code of value) {
    if (code.codePointAt(0)! > 127) { hasNonAscii = true; break; }
  }
  if (!hasNonAscii) return value;
  return value.normalize("NFD").replace(/\p{M}+/gu, "");
}

function replaceGreekLetters(lower: string): string {
  let result = lower;
  for (const [symbol, name] of Object.entries(GREEK_LETTER_NAMES)) {
    if (result.includes(symbol)) result = result.split(symbol).join(name);
  }
  return result;
}

/**
 * Canonical lexical surface: lowercased, Greek letters spelled out,
 * diacritics stripped, and British/American spelling mapped to one form
 * before stemming. Applied identically to queries and documents.
 */
const CANONICAL_CACHE_LIMIT = 65_536;
const canonicalCache = new Map<string, string>();

export function canonicalLexicalWord(word: string): string {
  const raw = String(word ?? "");
  const cached = canonicalCache.get(raw);
  if (cached !== undefined) return cached;
  let value = stripDiacritics(replaceGreekLetters(raw.normalize("NFKC").toLowerCase()));
  if (value.length === 0) {
    if (canonicalCache.size >= CANONICAL_CACHE_LIMIT) canonicalCache.clear();
    canonicalCache.set(raw, value);
    return value;
  }
  const pairs = SPELLING_VARIANT_MAP.get(value);
  if (pairs !== undefined && pairs.length > 0) {
    // Deterministically prefer the shorter (usually American) variant.
    let best = value;
    for (const candidate of pairs) {
      if (candidate.length < best.length || (candidate.length === best.length && candidate < best)) {
        best = candidate;
      }
    }
    value = best;
  }
  // ae/oe -> e (haemoglobin -> hemoglobin, oestrogen -> estrogen, paediatric).
  value = value.replace(/ae/gu, "e").replace(/oe/gu, "e");
  // British -ise/-isation -> -ize/-ization, -yse -> -yze.
  value = value
    .replace(/([a-z])isation$/u, "$1ization")
    .replace(/([a-z])ise$/u, "$1ize")
    .replace(/([a-z])ised$/u, "$1ized")
    .replace(/([a-z])ises$/u, "$1izes")
    .replace(/([a-z])ising$/u, "$1izing")
    .replace(/([a-z])yse$/u, "$1yze")
    .replace(/([a-z])ysed$/u, "$1yzed")
    .replace(/([a-z])ysing$/u, "$1yzing");
  // British doubled l before ing/ed/er (travelling -> traveling).
  value = value.replace(/ll(ing|ed|er|ers|ings)$/u, "l$1");
  // -mme -> -m (programme -> program).
  value = value.replace(/mme(s?)$/u, "m$1");
  // -our -> -or for the common non-exception British forms.
  if (
    value.length > 4 &&
    value.endsWith("our") &&
    !/^(four|hour|pour|sour|tour|your|flour|detour|contour|amour|velour|devour|scour|dour|lour)$/u.test(value)
  ) {
    value = `${value.slice(0, -3)}or`;
  }
  if (canonicalCache.size >= CANONICAL_CACHE_LIMIT) canonicalCache.clear();
  canonicalCache.set(raw, value);
  return value;
}

/**
 * Extra surface spellings of one query token for FTS recall (Greek letter
 * names/symbols, British/American alternatives and a few productive suffix
 * swaps). Used only to broaden the FTS candidate query; ranking uses the
 * canonical stem.
 */
export function lexicalSpellingVariants(token: string): string[] {
  const raw = String(token ?? "").normalize("NFKC").toLowerCase();
  if (raw.length === 0) return [];
  const out = new Set<string>();
  const add = (value: string): void => {
    if (value.length > 0 && value !== raw && /^[\p{L}\p{N}]+$/u.test(value)) out.add(value);
  };
  for (const [symbol, name] of Object.entries(GREEK_LETTER_NAMES)) {
    if (raw === name) add(symbol);
    if (raw.includes(symbol)) add(raw.split(symbol).join(name));
    if (raw.includes(name)) add(raw.split(name).join(symbol));
  }
  const lower = stripDiacritics(raw);
  const direct = SPELLING_VARIANT_MAP.get(lower);
  if (direct !== undefined) for (const variant of direct) add(variant);
  if (lower.endsWith("s")) {
    const singular = SPELLING_VARIANT_MAP.get(lower.slice(0, -1));
    if (singular !== undefined) for (const variant of singular) add(`${variant}s`);
  }
  // Productive ise/ize and yse/yze swaps.
  const canonical = canonicalLexicalWord(lower);
  if (lower !== canonical) add(canonical);
  if (lower.endsWith("ize")) add(`${lower.slice(0, -3)}ise`);
  if (lower.endsWith("ise")) add(`${lower.slice(0, -3)}ize`);
  if (lower.endsWith("izing")) add(`${lower.slice(0, -5)}ising`);
  if (lower.endsWith("ising")) add(`${lower.slice(0, -5)}izing`);
  if (lower.endsWith("ized")) add(`${lower.slice(0, -4)}ised`);
  if (lower.endsWith("ised")) add(`${lower.slice(0, -4)}ized`);
  if (lower.endsWith("ization")) add(`${lower.slice(0, -7)}isation`);
  if (lower.endsWith("isation")) add(`${lower.slice(0, -7)}ization`);
  if (lower.endsWith("ysed")) add(`${lower.slice(0, -4)}yzed`);
  if (lower.endsWith("yzed")) add(`${lower.slice(0, -4)}ysed`);
  if (lower.endsWith("ysing")) add(`${lower.slice(0, -5)}yzing`);
  if (lower.endsWith("yzing")) add(`${lower.slice(0, -5)}ysing`);
  if (lower.endsWith("yse")) add(`${lower.slice(0, -3)}yze`);
  if (lower.endsWith("yze")) add(`${lower.slice(0, -3)}yse`);
  // British doubled l before -ing/-ed/-er.
  if (/([^l])(ing|ed|er|ers|ings)$/u.test(lower) && !lower.endsWith("ll")) {
    const match = /^([a-z]*)(ing|ed|er|ers|ings)$/u.exec(lower);
    if (match !== null && match[1]!.length > 0) add(`${match[1]}l${match[2]}`);
  }
  // -or -> -our productive (color -> colour, tumor -> tumour).
  if (lower.length > 3 && lower.endsWith("or") && !lower.endsWith("our")) {
    add(`${lower.slice(0, -2)}our`);
  }
  if (lower.length > 4 && lower.endsWith("our")) {
    add(`${lower.slice(0, -3)}or`);
  }
  return [...out];
}

/** Classic Porter stemmer, pure and deterministic (lowercase ASCII fast path). */
export function lexicalPorterStem(word: string): string {
  const input = String(word ?? "").toLowerCase();
  if (input.length <= 2) return input;
  const cached = stemCache.get(input);
  if (cached !== undefined) return cached;
  const stemmed = porter(canonicalLexicalWord(input));
  if (stemCache.size >= STEM_CACHE_LIMIT) stemCache.clear();
  stemCache.set(input, stemmed);
  return stemmed;
}

function porter(word: string): string {
  const isCons = (w: string, i: number): boolean => {
    const c = w.charCodeAt(i);
    if (c === 97 || c === 101 || c === 105 || c === 111 || c === 117) return false; // a e i o u
    if (c === 121) return i === 0 ? true : !isCons(w, i - 1); // y
    return true;
  };
  const measure = (w: string): number => {
    let m = 0;
    let i = 0;
    const n = w.length;
    while (i < n && isCons(w, i)) i += 1;
    while (i < n) {
      while (i < n && !isCons(w, i)) i += 1;
      if (i >= n) break;
      m += 1;
      while (i < n && isCons(w, i)) i += 1;
    }
    return m;
  };
  const hasVowel = (w: string): boolean => {
    for (let i = 0; i < w.length; i += 1) if (!isCons(w, i)) return true;
    return false;
  };
  const doubleCons = (w: string): boolean => {
    const n = w.length;
    if (n < 2) return false;
    return w.charCodeAt(n - 1) === w.charCodeAt(n - 2) && isCons(w, n - 1);
  };
  const cvc = (w: string): boolean => {
    const n = w.length;
    if (n < 3) return false;
    if (!isCons(w, n - 1) || isCons(w, n - 2) || !isCons(w, n - 3)) return false;
    const c = w.charCodeAt(n - 1);
    return c !== 119 && c !== 120 && c !== 121; // w x y
  };
  let w = word;
  if (w.endsWith("sses")) w = w.slice(0, -2);
  else if (w.endsWith("ies")) w = w.slice(0, -2);
  else if (w.endsWith("ss")) {
    // keep
  } else if (w.endsWith("s")) w = w.slice(0, -1);
  let step1b2 = false;
  if (w.endsWith("eed")) {
    const stem = w.slice(0, -3);
    if (measure(stem) > 0) w = `${stem}ee`;
  } else if (w.endsWith("ed")) {
    const stem = w.slice(0, -2);
    if (hasVowel(stem)) {
      w = stem;
      step1b2 = true;
    }
  } else if (w.endsWith("ing")) {
    const stem = w.slice(0, -3);
    if (hasVowel(stem)) {
      w = stem;
      step1b2 = true;
    }
  }
  if (step1b2) {
    if (w.endsWith("at") || w.endsWith("bl") || w.endsWith("iz")) w = `${w}e`;
    else if (doubleCons(w) && !/[lsz]$/u.test(w)) w = w.slice(0, -1);
    else if (measure(w) === 1 && cvc(w)) w = `${w}e`;
  }
  if (w.endsWith("y")) {
    const stem = w.slice(0, -1);
    if (hasVowel(stem)) w = `${stem}i`;
  }
  const step2: ReadonlyArray<readonly [string, string]> = [
    ["ational", "ate"],
    ["tional", "tion"],
    ["enci", "ence"],
    ["anci", "ance"],
    ["izer", "ize"],
    ["bli", "ble"],
    ["alli", "al"],
    ["entli", "ent"],
    ["eli", "e"],
    ["ousli", "ous"],
    ["ization", "ize"],
    ["ation", "ate"],
    ["ator", "ate"],
    ["alism", "al"],
    ["iveness", "ive"],
    ["fulness", "ful"],
    ["ousness", "ous"],
    ["aliti", "al"],
    ["iviti", "ive"],
    ["biliti", "ble"],
    ["logi", "log"],
  ];
  for (const [suffix, replacement] of step2) {
    if (!w.endsWith(suffix)) continue;
    const stem = w.slice(0, -suffix.length);
    if (measure(stem) > 0) w = `${stem}${replacement}`;
    break;
  }
  const step3: ReadonlyArray<readonly [string, string]> = [
    ["icate", "ic"],
    ["ative", ""],
    ["alize", "al"],
    ["iciti", "ic"],
    ["ical", "ic"],
    ["ful", ""],
    ["ness", ""],
  ];
  for (const [suffix, replacement] of step3) {
    if (!w.endsWith(suffix)) continue;
    const stem = w.slice(0, -suffix.length);
    if (measure(stem) > 0) w = `${stem}${replacement}`;
    break;
  }
  const step4 = [
    "al",
    "ance",
    "ence",
    "er",
    "ic",
    "able",
    "ible",
    "ant",
    "ement",
    "ment",
    "ent",
    "ou",
    "ism",
    "ate",
    "iti",
    "ous",
    "ive",
    "ize",
  ];
  for (const suffix of step4) {
    if (!w.endsWith(suffix)) continue;
    const stem = w.slice(0, -suffix.length);
    if (measure(stem) > 1) w = stem;
    break;
  }
  if (w.endsWith("ion")) {
    const stem = w.slice(0, -3);
    if (measure(stem) > 1 && /[st]$/u.test(stem)) w = stem;
  }
  if (w.endsWith("e")) {
    const stem = w.slice(0, -1);
    const m = measure(stem);
    if (m > 1 || (m === 1 && !cvc(stem))) w = stem;
  }
  if (measure(w) > 1 && doubleCons(w) && w.endsWith("l")) w = w.slice(0, -1);
  return w;
}

/**
 * Expand one raw word group into the sub-word forms the scorer reads:
 * the group itself, hyphen/underscore parts plus their join, and adjacent
 * letter/digit joins (`bcl-2` -> `bcl-2`, `bcl`, `2`, `bcl2`; `foxo3a` ->
 * `foxo3a`, `foxo`, `3`, `a`, `foxo3`, `3a`).
 */
function expandGroup(group: string, out: string[]): void {
  out.push(group);
  if (/[-_]/u.test(group)) {
    const parts = group.split(/[-_]+/u).filter((part) => part.length > 0);
    for (const part of parts) out.push(part);
    if (parts.length > 1) out.push(parts.join(""));
  }
  let hasLetter = false;
  let hasDigit = false;
  for (const code of group) {
    if (code >= "0" && code <= "9") hasDigit = true;
    else if (code >= "a" && code <= "z") hasLetter = true;
    else if (code.codePointAt(0)! > 127 && /\p{L}/u.test(code)) hasLetter = true;
  }
  if (!hasLetter || !hasDigit) return;
  const parts = group.match(/\p{L}+|\p{N}+/gu) ?? [];
  for (const part of parts) out.push(part);
  for (let index = 0; index + 1 < parts.length; index += 1) {
    out.push(`${parts[index] ?? ""}${parts[index + 1] ?? ""}`);
  }
}

const TOKEN_GROUP_PATTERN = /[\p{L}\p{N}]+(?:[-_][\p{L}\p{N}]+)*/gu;

export interface LexicalFieldCounts {
  titleLength: number;
  bodyLength: number;
  titleTf: Map<string, number>;
  bodyTf: Map<string, number>;
  /** Field-weighted (`titleWeight * titleTf + bodyTf`) stem frequencies. */
  weightedTf?: Map<string, number>;
  /** One surface token seen for each stem (for FTS expansion queries). */
  rawByStem?: Map<string, string>;
}

/**
 * Tokenize one field into expanded raw tokens, counting every token in the
 * length while recording the stem frequency of stems present in `queryStems`.
 */
function scanField(
  text: string,
  queryStems: ReadonlySet<string>,
  titleTf: Map<string, number>,
  bodyTf: Map<string, number>,
  isTitle: boolean,
): number {
  if (text.length === 0) return 0;
  const lowered = text.toLowerCase();
  const groups = lowered.match(TOKEN_GROUP_PATTERN) ?? [];
  const scratch: string[] = [];
  const target = isTitle ? titleTf : bodyTf;
  let length = 0;
  for (const group of groups) {
    scratch.length = 0;
    expandGroup(group, scratch);
    length += scratch.length;
    if (queryStems.size === 0) continue;
    for (const raw of scratch) {
      const stemmed = lexicalPorterStem(raw);
      if (queryStems.has(stemmed)) target.set(stemmed, (target.get(stemmed) ?? 0) + 1);
    }
  }
  return length;
}

/**
 * Title/body field counts for one document text: the first line is the title
 * region (only when the text has a newline; a single-line passage has no
 * separate title so the title boost is neutral for it), the rest is body.
 */
export function analyzeLexicalField(
  text: string,
  queryStems: ReadonlySet<string>,
): LexicalFieldCounts {
  const titleTf = new Map<string, number>();
  const bodyTf = new Map<string, number>();
  const newline = text.indexOf("\n");
  if (newline < 0) {
    const bodyLength = scanField(text, queryStems, titleTf, bodyTf, false);
    return { titleLength: 0, bodyLength, titleTf, bodyTf };
  }
  const titleLength = scanField(text.slice(0, newline), queryStems, titleTf, bodyTf, true);
  const bodyLength = scanField(text.slice(newline + 1), queryStems, titleTf, bodyTf, false);
  return { titleLength, bodyLength, titleTf, bodyTf };
}

/** Scan a field and record the stem frequency of every token. */
function scanAllField(
  text: string,
  target: Map<string, number>,
  rawByStem: Map<string, string>,
): number {
  if (text.length === 0) return 0;
  const groups = text.toLowerCase().match(TOKEN_GROUP_PATTERN) ?? [];
  const scratch: string[] = [];
  let length = 0;
  for (const group of groups) {
    scratch.length = 0;
    expandGroup(group, scratch);
    length += scratch.length;
    for (const raw of scratch) {
      const stemmed = lexicalPorterStem(raw);
      target.set(stemmed, (target.get(stemmed) ?? 0) + 1);
      if (!rawByStem.has(stemmed)) rawByStem.set(stemmed, raw);
    }
  }
  return length;
}

/**
 * Full-title/body stem frequency analysis of one document, independent of the
 * query so a per-scope cache can reuse it across every recall on the scope.
 */
export function analyzeLexicalDocument(text: string): LexicalFieldCounts {
  const titleTf = new Map<string, number>();
  const bodyTf = new Map<string, number>();
  const rawByStem = new Map<string, string>();
  const newline = text.indexOf("\n");
  if (newline < 0) {
    const bodyLength = scanAllField(text, bodyTf, rawByStem);
    return { titleLength: 0, bodyLength, titleTf, bodyTf, rawByStem };
  }
  const titleLength = scanAllField(text.slice(0, newline), titleTf, rawByStem);
  const bodyLength = scanAllField(text.slice(newline + 1), bodyTf, rawByStem);
  return { titleLength, bodyLength, titleTf, bodyTf, rawByStem };
}

/**
 * Combined single-pass corpus document analysis: fielded stem counts shared by
 * the BM25+ scorer, the ordered stem sequence used for local co-occurrence,
 * and the content-word character n-gram counts used by the lexical cosine leg.
 * Every component is byte-identical to `analyzeLexicalDocument`,
 * `lexicalStemSequence` and `analyzeLexicalCharNgrams` on the same text.
 */
export interface LexicalCorpusDocumentAnalysis {
  counts: LexicalFieldCounts;
  sequence: string[];
  charCounts: Map<string, number>;
}

function scanCharGramsField(lowered: string, target: Map<string, number>): void {
  if (lowered.length === 0) return;
  const words = lowered.match(/[\p{L}\p{N}]+/gu) ?? [];
  for (const word of words) {
    if (word.length < 3 || isRetrievalStopword(word)) continue;
    const padded = `${word}$`;
    for (let index = 0; index + LEXICAL_CHAR_NGRAM <= padded.length; index += 1) {
      const gram = padded.slice(index, index + LEXICAL_CHAR_NGRAM);
      target.set(gram, (target.get(gram) ?? 0) + 1);
    }
  }
}

function scanFullField(
  text: string,
  target: Map<string, number>,
  rawByStem: Map<string, string>,
  sequence: string[],
  charCounts: Map<string, number>,
): number {
  if (text.length === 0) return 0;
  const lowered = text.toLowerCase();
  const groups = lowered.match(TOKEN_GROUP_PATTERN) ?? [];
  const scratch: string[] = [];
  let length = 0;
  for (const group of groups) {
    scratch.length = 0;
    expandGroup(group, scratch);
    length += scratch.length;
    for (const raw of scratch) {
      const stemmed = lexicalPorterStem(raw);
      target.set(stemmed, (target.get(stemmed) ?? 0) + 1);
      if (!rawByStem.has(stemmed)) rawByStem.set(stemmed, raw);
      if (stemmed.length > 0) sequence.push(stemmed);
    }
  }
  scanCharGramsField(lowered, charCounts);
  return length;
}

export function analyzeLexicalCorpusDocument(text: string): LexicalCorpusDocumentAnalysis {
  const titleTf = new Map<string, number>();
  const bodyTf = new Map<string, number>();
  const rawByStem = new Map<string, string>();
  const sequence: string[] = [];
  const charCounts = new Map<string, number>();
  const newline = text.indexOf("\n");
  let titleLength = 0;
  let bodyLength = 0;
  if (newline < 0) {
    bodyLength = scanFullField(text, bodyTf, rawByStem, sequence, charCounts);
  } else {
    titleLength = scanFullField(
      text.slice(0, newline),
      titleTf,
      rawByStem,
      sequence,
      charCounts,
    );
    bodyLength = scanFullField(
      text.slice(newline + 1),
      bodyTf,
      rawByStem,
      sequence,
      charCounts,
    );
  }
  const weightedTf = new Map<string, number>();
  const titleWeight = LEXICAL_BM25_PLUS.titleWeight;
  for (const [stem, tf] of titleTf) weightedTf.set(stem, titleWeight * tf);
  for (const [stem, tf] of bodyTf) {
    weightedTf.set(stem, (weightedTf.get(stem) ?? 0) + tf);
  }
  return {
    counts: { titleLength, bodyLength, titleTf, bodyTf, weightedTf, rawByStem },
    sequence,
    charCounts,
  };
}

/**
 * Expanded token stems in document order, including stopwords, for local
 * co-occurrence windows and proximity statistics. Lowercased and Porter-stemmed
 * with the same sub-word expansion as the field analyzer so a stem key always
 * matches `analyzeLexicalDocument`'s `titleTf` / `bodyTf` keys.
 */
export function lexicalStemSequence(text: string): string[] {
  if (text.length === 0) return [];
  const groups = text.toLowerCase().match(TOKEN_GROUP_PATTERN) ?? [];
  const scratch: string[] = [];
  const out: string[] = [];
  for (const group of groups) {
    scratch.length = 0;
    expandGroup(group, scratch);
    for (const raw of scratch) {
      const stem = lexicalPorterStem(raw);
      if (stem.length > 0) out.push(stem);
    }
  }
  return out;
}

/**
 * Raw content token count of a query: hyphen/underscore-separated groups and
 * their parts after stopword removal, without sub-word or Porter expansion.
 * A general query-thinness proxy: short keyword queries have little context
 * for disambiguation, while long declarative sentences carry their own wording.
 */
export function lexicalContentTokenCount(text: string): number {
  if (text.length === 0) return 0;
  const groups = text.toLowerCase().match(TOKEN_GROUP_PATTERN) ?? [];
  let count = 0;
  for (const group of groups) {
    const parts = group.split(/[-_]+/u).filter((part) => part.length > 0);
    for (const part of parts) {
      if (!isRetrievalStopword(part)) count += 1;
    }
  }
  return count;
}

/** Count expanded raw tokens in one text region (corpus average length). */
export function countLexicalTokens(text: string): number {
  if (text.length === 0) return 0;
  const groups = text.toLowerCase().match(TOKEN_GROUP_PATTERN) ?? [];
  const scratch: string[] = [];
  let count = 0;
  for (const group of groups) {
    scratch.length = 0;
    expandGroup(group, scratch);
    count += scratch.length;
  }
  return count;
}

/** Weighted title+body token length for a document text. */
export function lexicalWeightedLength(text: string, titleWeight: number): number {
  const newline = text.indexOf("\n");
  if (newline < 0) return countLexicalTokens(text);
  return (
    titleWeight * countLexicalTokens(text.slice(0, newline)) +
    countLexicalTokens(text.slice(newline + 1))
  );
}

/** Character n-gram width for the sub-word TF-IDF cosine lexical view. */
export const LEXICAL_CHAR_NGRAM = 4;

/**
 * Character n-gram term counts over content words (length >= 3, stopwords
 * removed), with a trailing word-boundary marker so `gene$` differs from
 * `generation`. General sub-word morphology/proximity signal, independent of
 * the Porter stemmer.
 */
export function analyzeLexicalCharNgrams(
  text: string,
  n = LEXICAL_CHAR_NGRAM,
): Map<string, number> {
  const counts = new Map<string, number>();
  if (text.length === 0) return counts;
  const width = Math.max(2, Math.floor(n));
  const words = String(text ?? "").toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
  for (const word of words) {
    if (word.length < 3 || isRetrievalStopword(word)) continue;
    const padded = `${word}$`;
    for (let index = 0; index + width <= padded.length; index += 1) {
      const gram = padded.slice(index, index + width);
      counts.set(gram, (counts.get(gram) ?? 0) + 1);
    }
  }
  return counts;
}

export interface LexicalCharVector {
  /** L2-weighted sparse vector (normalised by `norm` on cosine use). */
  weights: Map<string, number>;
  norm: number;
}

/**
 * Build a sublinear TF-IDF character n-gram vector from precomputed counts.
 * Grams absent from `idf` contribute zero, so an OOV query gram cannot inflate
 * the query norm. The returned vector is unnormalised; cosine divides by norm.
 */
export function lexicalCharVectorFromCounts(
  counts: ReadonlyMap<string, number>,
  idf: ReadonlyMap<string, number>,
): LexicalCharVector {
  const weights = new Map<string, number>();
  let normSquared = 0;
  for (const [gram, tf] of counts) {
    const idfValue = idf.get(gram);
    if (idfValue === undefined || !(idfValue > 0) || !(tf > 0)) continue;
    const weight = (1 + Math.log(tf)) * idfValue;
    weights.set(gram, weight);
    normSquared += weight * weight;
  }
  return { weights, norm: Math.sqrt(normSquared) };
}

/** Cosine similarity of two sparse character n-gram vectors in `[0, 1]`. */
export function lexicalCharVectorCosine(
  left: LexicalCharVector,
  right: LexicalCharVector,
): number {
  if (left.norm <= 0 || right.norm <= 0 || left.weights.size === 0 || right.weights.size === 0) {
    return 0;
  }
  const [small, large] =
    left.weights.size <= right.weights.size ? [left, right] : [right, left];
  let dot = 0;
  for (const [gram, weight] of small.weights) {
    const other = large.weights.get(gram);
    if (other !== undefined) dot += weight * other;
  }
  if (!(dot > 0)) return 0;
  const score = dot / (left.norm * right.norm);
  return Number.isFinite(score) ? Math.max(0, Math.min(1, score)) : 0;
}

export const LEXICAL_BM25_PLUS = {
  k1: 1.2,
  b: 0.75,
  delta: 0.5,
  titleWeight: 5,
} as const;

/** Okapi BM25 query-frequency saturation constant `k3` (Robertson & Zaragoza 2009). */
export const LEXICAL_BM25_QUERY_K3 = 1.2;

/**
 * Standard Okapi BM25 query-term weight `((k3 + 1) * qtf) / (k3 + qtf)`.
 *
 * A term occurring once in the query has weight `1`, so short deduplicated
 * queries are unchanged; repeated query terms gain a saturating weight up to
 * `k3 + 1` (2.2) instead of dominating the score linearly.
 */
export function lexicalBm25QueryTermWeight(
  qtf: number,
  k3: number = LEXICAL_BM25_QUERY_K3,
): number {
  if (!Number.isFinite(qtf) || qtf <= 0) return 0;
  const constant = Number.isFinite(k3) && k3 > 0 ? k3 : LEXICAL_BM25_QUERY_K3;
  return ((constant + 1) * qtf) / (constant + qtf);
}

export interface Bm25PlusOptions {
  k1?: number;
  b?: number;
  delta?: number;
  titleWeight?: number;
  /** Extra additive body term weights from document-side corpus expansion. */
  extraTf?: ReadonlyMap<string, number>;
}

/**
 * Okapi BM25+ field score over pre-analysed title/body counts.
 *
 * `idf` is keyed by stem; `stemWeights` carries each query stem's weight
 * (defaults to 1 per provided stem). Length normalisation uses the weighted
 * field length relative to the corpus average weighted length, and `delta`
 * adds the BM25+ lower-bound bonus per matched query stem.
 */
export function lexicalBm25PlusScore(
  counts: LexicalFieldCounts,
  stemWeights: ReadonlyMap<string, number>,
  idf: ReadonlyMap<string, number>,
  averageWeightedLength: number,
  options: Bm25PlusOptions = {},
): number {
  const k1 = options.k1 ?? LEXICAL_BM25_PLUS.k1;
  const b = options.b ?? LEXICAL_BM25_PLUS.b;
  const delta = options.delta ?? LEXICAL_BM25_PLUS.delta;
  const titleWeight = options.titleWeight ?? LEXICAL_BM25_PLUS.titleWeight;
  const length = titleWeight * counts.titleLength + counts.bodyLength;
  const norm = 1 - b + (b * length) / Math.max(1, averageWeightedLength);
  let score = 0;
  for (const [stem, weight] of stemWeights) {
    if (weight <= 0) continue;
    const tf =
      titleWeight * (counts.titleTf.get(stem) ?? 0) +
      (counts.bodyTf.get(stem) ?? 0) +
      (options.extraTf?.get(stem) ?? 0);
    if (tf <= 0) continue;
    const stemIdf = idf.get(stem) ?? 0;
    if (stemIdf <= 0) continue;
    score += weight * stemIdf * ((tf * (k1 + 1)) / (tf + k1 * norm) + delta);
  }
  return score;
}
