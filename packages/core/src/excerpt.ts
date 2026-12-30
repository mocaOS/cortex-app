/**
 * Query-focused excerpting and recall packing.
 *
 * {@link extractQueryFocusedExcerpt} in `reranker.ts` solved the first half of
 * the problem: keep a document's leading header plus the single densest
 * query-matched body window so a 20k-char transcript never overflows a
 * cross-encoder context slot. That is still the right shape for a reranker
 * document, but it loses two things a recall pack cannot afford to lose:
 *
 * 1. A second, equally relevant occurrence (a decision at the top and its
 *    correction 11k chars later) inside the same budget.
 * 2. A verbatim belief quote whose wording shares no lexical overlap with the
 *    query, because query-term scoring alone cannot find it.
 *
 * {@link extractMultiWindowExcerpt} therefore keeps the same header + body
 * contract, but can place up to three non-overlapping windows, always tries a
 * quote anchor first, and still expands to a single full-budget window when
 * the whole query is answered in one place. {@link packRecallItems} then
 * spreads a token budget fairly across the top-k candidates instead of the
 * legacy "break once full" behaviour, which returned one 8k-char session and
 * dropped the other nine.
 *
 * Both functions are pure, deterministic and dependency-free besides the
 * shared bilingual stopword list.
 */

import { isRetrievalStopword, retrievalStem } from "./stopwords.ts";
import {
  isUtf16HighSurrogate,
  isUtf16LowSurrogate,
} from "./utf8-spans.ts";
import {
  filterEvidenceOnlyItems,
  packEvidenceBundle,
  type EvidenceBundleItem,
  type EvidenceOnlyFilterOptions,
} from "./p59-evidence-bundle.ts";
import type { EvidenceLocator } from "./evidence-locator.ts";
import type { RecallItem } from "./types.ts";

/** Default character budget for one excerpt (≈800 tokens at 4 chars/token). */
export const DEFAULT_EXCERPT_MAX_CHARS = 3_200;

const WINDOW_SEPARATOR = "\n...\n";
const MAX_QUERY_TERMS = 16;
const DEFAULT_HEADER_MAX_CHARS = 220;
const HEADER_SNAP_MIN_CHARS = 40;
const BOUNDARY_SNAP_CHARS = 32;
const MIN_EXCERPT_WINDOW = 32;
const MAX_STRUCTURED_SEEDS = 64;

function splitsSurrogatePair(text: string, index: number): boolean {
  if (index <= 0 || index >= text.length) return false;
  return (
    isUtf16HighSurrogate(text.charCodeAt(index - 1)) &&
    isUtf16LowSurrogate(text.charCodeAt(index))
  );
}

function safeBoundaryIndex(text: string, index: number, delta: -1 | 1): number {
  const clamped = Math.max(0, Math.min(text.length, Math.floor(index)));
  return splitsSurrogatePair(text, clamped) ? clamped + delta : clamped;
}

function safeEndIndex(text: string, index: number): number {
  return safeBoundaryIndex(text, index, -1);
}

function safeStartIndex(text: string, index: number): number {
  return safeBoundaryIndex(text, index, 1);
}

function safeSlice(text: string, start: number, end = text.length): string {
  const from = safeStartIndex(text, start);
  return text.slice(from, Math.max(from, safeEndIndex(text, end)));
}

interface FoldedText {
  folded: string;
  startAt: number[];
  endAt: number[];
  toFolded: number[];
}

/** Case-folded lookup view with offsets back to native code-point spans. */
function foldLookup(text: string): FoldedText {
  const lowers: string[] = [];
  let expectedLength = 0;
  for (const char of text) {
    const lower = char.toLowerCase();
    lowers.push(lower);
    expectedLength += lower.length;
  }
  const wholeLower = text.toLowerCase();
  const folded =
    wholeLower.length === expectedLength ? wholeLower : lowers.join("");
  const startAt: number[] = [];
  const endAt: number[] = [];
  const toFolded = new Array<number>(text.length + 1).fill(0);
  let original = 0;
  let foldedIndex = 0;
  let charIndex = 0;
  for (const char of text) {
    const lowerLength = (lowers[charIndex] ?? "").length;
    charIndex += 1;
    const nextOriginal = original + char.length;
    toFolded[original] = foldedIndex;
    for (let unit = original + 1; unit < nextOriginal; unit += 1) {
      toFolded[unit] = foldedIndex;
    }
    for (let offset = 0; offset < lowerLength; offset += 1) {
      startAt.push(original);
      endAt.push(offset === 0 ? original : nextOriginal);
    }
    foldedIndex += lowerLength;
    original = nextOriginal;
    toFolded[original] = foldedIndex;
  }
  startAt.push(text.length);
  endAt.push(text.length);
  toFolded[text.length] = foldedIndex;
  return { folded, startAt, endAt, toFolded };
}

/**
 * Coarse token estimate used for packing decisions: four characters per token,
 * never less than one token for a non-empty-or-empty string. Deliberately
 * model-agnostic; the recall budget only needs a stable monotone estimate.
 */
export function estimateTokensCount(text: string): number {
  return Math.max(1, Math.ceil(text.length / 4));
}

export interface MultiWindowExcerptOptions {
  /**
   * Verbatim strings (quotes, beliefs, identifiers) that must survive any
   * excerpt. The longest matching quote anchors window #1 even when the query
   * itself shares no vocabulary with it.
   */
  quotes?: readonly string[];
  /** Upper bound on excerpt windows (clamped to 1..3, default 2). */
  maxWindows?: number;
  /** Upper bound on the retained header, default 220 chars. */
  headerMaxChars?: number;
}

interface HeaderSlice {
  header: string;
  headerEnd: number;
}

interface ScannedWindow {
  start: number;
  size: number;
  score: number;
  hits: Set<string>;
  anchorStart?: number;
  anchorLength?: number;
}

interface QuoteAnchor {
  start: number;
  length: number;
}

function extractHeader(
  document: string,
  maxChars: number,
  headerMaxChars: number,
): HeaderSlice {
  const budget = Math.min(headerMaxChars, Math.floor(maxChars * 0.14));
  if (budget <= 0) return { header: "", headerEnd: 0 };
  let headerEnd = safeEndIndex(document, budget);
  const headerSlice = document.slice(0, headerEnd);
  const lastBreak = Math.max(
    headerSlice.lastIndexOf("\n"),
    headerSlice.lastIndexOf(" "),
  );
  if (lastBreak >= HEADER_SNAP_MIN_CHARS) headerEnd = lastBreak;
  return { header: safeSlice(document, 0, headerEnd).trimEnd(), headerEnd };
}

function extractQueryTerms(query: string): string[] {
  const words = foldLookup(query).folded.match(/[\p{L}\p{N}]{3,}/gu) ?? [];
  const terms: string[] = [];
  const seen = new Set<string>();
  for (const word of words) {
    if (seen.has(word) || isRetrievalStopword(word)) continue;
    seen.add(word);
    terms.push(word);
    if (terms.length >= MAX_QUERY_TERMS) break;
  }
  return terms;
}

function findQuoteAnchor(
  document: string,
  quotes: readonly string[] | undefined,
  fromIndex: number,
  foldedDocument?: FoldedText,
): QuoteAnchor | null {
  if (!quotes || quotes.length === 0) return null;
  const folded = foldedDocument ?? foldLookup(document);
  let best: QuoteAnchor | null = null;
  for (const raw of quotes) {
    const quote = raw.trim();
    if (quote.length === 0) continue;
    const foldedQuote = foldLookup(quote).folded;
    if (foldedQuote.length === 0) continue;
    let searchFrom = 0;
    let index = folded.folded.indexOf(foldedQuote, searchFrom);
    while (index !== -1) {
      const start = folded.startAt[index] ?? 0;
      const end =
        folded.endAt[index + foldedQuote.length] ?? document.length;
      if (start >= fromIndex && end > start) {
        const length = end - start;
        if (best === null || length > best.length) {
          best = { start, length };
        }
        break;
      }
      searchFrom = index + 1;
      index = folded.folded.indexOf(foldedQuote, searchFrom);
    }
  }
  return best;
}

function scoreWindow(
  foldedDocument: FoldedText,
  start: number,
  size: number,
  terms: readonly string[],
): { score: number; hits: Set<string> } {
  const maxIndex = foldedDocument.toFolded.length - 1;
  const from =
    foldedDocument.toFolded[Math.max(0, Math.min(maxIndex, start))] ?? 0;
  const to =
    foldedDocument.toFolded[Math.max(0, Math.min(maxIndex, start + size))] ?? 0;
  const window = foldedDocument.folded.slice(from, Math.max(from, to));
  const hits = new Set<string>();
  let total = 0;
  for (const term of terms) {
    let index = window.indexOf(term);
    if (index === -1) continue;
    hits.add(term);
    while (index !== -1) {
      total += 1;
      index = window.indexOf(term, index + term.length);
    }
  }
  return { score: hits.size * 10 + Math.min(total, 20), hits };
}

function findQuoteRanges(
  text: string,
  quotes: readonly string[] | undefined,
): Array<{ start: number; end: number }> {
  if (!quotes || quotes.length === 0) return [];
  const folded = foldLookup(text);
  const ranges: Array<{ start: number; end: number }> = [];
  for (const raw of quotes) {
    const quote = raw.trim();
    if (quote.length === 0) continue;
    const foldedQuote = foldLookup(quote).folded;
    if (foldedQuote.length === 0) continue;
    let from = 0;
    while (from <= folded.folded.length - foldedQuote.length) {
      const index = folded.folded.indexOf(foldedQuote, from);
      if (index === -1) break;
      const start = folded.startAt[index] ?? 0;
      const end = folded.endAt[index + foldedQuote.length] ?? text.length;
      if (end > start) ranges.push({ start, end });
      from = index + Math.max(1, foldedQuote.length);
    }
  }
  return ranges;
}

function trimExcerptToBudget(
  text: string,
  maxChars: number,
  quotes?: readonly string[],
): string {
  if (maxChars <= 0) return "";
  if (text.length <= maxChars) return text;
  let end = safeEndIndex(text, maxChars);
  if (quotes && quotes.length > 0) {
    const ranges = findQuoteRanges(text, quotes).sort(
      (left, right) => right.start - left.start,
    );
    for (const range of ranges) {
      if (range.start < end && end < range.end) {
        end = safeEndIndex(text, range.start);
      }
    }
  }
  return text.slice(0, end);
}

function windowsOverlap(a: ScannedWindow, b: ScannedWindow): boolean {
  return a.start < b.start + b.size && b.start < a.start + a.size;
}

function findNextWhitespace(
  document: string,
  from: number,
  limit: number,
): number {
  const end = Math.min(limit, document.length);
  for (let index = from; index < end; index += 1) {
    const char = document[index];
    if (char === undefined) break;
    if (char === " " || char === "\n" || char === "\t" || char === "\r") {
      return index;
    }
  }
  return -1;
}

function findPreviousWhitespace(
  document: string,
  fromExclusive: number,
  limit: number,
): number {
  for (let index = fromExclusive - 1; index >= limit; index -= 1) {
    const char = document[index];
    if (char === undefined) break;
    if (char === " " || char === "\n" || char === "\t" || char === "\r") {
      return index;
    }
  }
  return -1;
}

/**
 * Extracts a bounded, query-focused, optionally quote-anchored excerpt from
 * `document`. Documents already within `maxChars` are returned verbatim.
 *
 * Layout: `header` then up to `maxWindows` non-overlapping body windows joined
 * with `"\n...\n"`, in chronological order. Every window is scored as
 * `distinctQueryTerms * 10 + min(totalTermHits, 20)`. A quote match always
 * claims window #1 and is not displaced by query scoring; the scan never
 * selects a window that would merely duplicate the header. If nothing matches
 * (no quote, no query terms, all-zero scores), the result is the plain
 * `document.slice(0, maxChars)` prefix, matching the legacy contract.
 */
export function extractMultiWindowExcerpt(
  query: string,
  document: string,
  maxChars: number = DEFAULT_EXCERPT_MAX_CHARS,
  options: MultiWindowExcerptOptions = {},
): string {
  if (maxChars <= 0 || document.length <= maxChars) return document;

  const terms = extractQueryTerms(query);
  const headerSlice = extractHeader(
    document,
    maxChars,
    options.headerMaxChars ?? DEFAULT_HEADER_MAX_CHARS,
  );
  let header = headerSlice.header;
  let headerEnd = headerSlice.headerEnd;
  const foldedDocument = foldLookup(document);
  let anchor = findQuoteAnchor(document, options.quotes, 0, foldedDocument);
  if (anchor && anchor.start + anchor.length <= headerEnd) {
    // A quote wholly inside the retained header is already preserved; look for
    // a body quote instead.
    anchor = findQuoteAnchor(document, options.quotes, headerEnd, foldedDocument);
  }
  if (anchor && anchor.start < headerEnd) {
    // A quote straddling the header boundary ends the header before it so the
    // verbatim quote is never split across the header and a window.
    headerEnd = anchor.start;
    header = safeSlice(document, 0, headerEnd).trimEnd();
  }
  const requestedWindows = Math.max(
    1,
    Math.min(3, Math.floor(options.maxWindows ?? 2)),
  );

  // The header costs one separator per following window; a headerless layout
  // only needs separators between windows.
  const fixedCost = (count: number): number =>
    header.length > 0
      ? header.length + WINDOW_SEPARATOR.length * count
      : WINDOW_SEPARATOR.length * Math.max(0, count - 1);

  const singleWindowBudget = maxChars - fixedCost(1);
  if (singleWindowBudget < MIN_EXCERPT_WINDOW) {
    return trimExcerptToBudget(document, maxChars, options.quotes);
  }
  if (anchor && anchor.length > singleWindowBudget) anchor = null;
  let plannedWindows = requestedWindows;
  let perWindow = Math.floor(
    (maxChars - fixedCost(plannedWindows)) / plannedWindows,
  );
  while (
    plannedWindows > 1 &&
    (perWindow < 120 || (anchor !== null && anchor.length > perWindow))
  ) {
    plannedWindows -= 1;
    perWindow = Math.floor((maxChars - fixedCost(plannedWindows)) / plannedWindows);
  }

  const chosen: ScannedWindow[] = [];

  if (anchor) {
    const half = Math.floor(Math.max(0, perWindow - anchor.length) / 2);
    let start = anchor.start - half;
    if (start < headerEnd) start = headerEnd;
    if (start > anchor.start) start = anchor.start;
    const scored = scoreWindow(foldedDocument, start, perWindow, terms);
    chosen.push({
      start,
      size: perWindow,
      score: scored.score,
      hits: scored.hits,
      anchorStart: anchor.start,
      anchorLength: anchor.length,
    });
  }

  // Sliding scan across the whole body plus the exact tail window.
  const stride = Math.max(64, Math.floor(perWindow / 6));
  const lastStart = Math.max(0, document.length - perWindow);
  const scan: ScannedWindow[] = [];
  let start = headerEnd;
  while (start <= lastStart) {
    const scored = scoreWindow(foldedDocument, start, perWindow, terms);
    if (scored.score > 0) {
      scan.push({ start, size: perWindow, score: scored.score, hits: scored.hits });
    }
    start += stride;
  }
  if (lastStart >= headerEnd) {
    const scored = scoreWindow(foldedDocument, lastStart, perWindow, terms);
    if (scored.score > 0) {
      scan.push({
        start: lastStart,
        size: perWindow,
        score: scored.score,
        hits: scored.hits,
      });
    }
  }

  scan.sort((a, b) => b.score - a.score || a.start - b.start);
  while (chosen.length < plannedWindows) {
    const next = scan.find(
      (candidate) =>
        candidate.score > 0 &&
        !chosen.some((existing) => windowsOverlap(candidate, existing)),
    );
    if (!next) break;
    chosen.push(next);
  }

  if (chosen.length === 0) {
    return trimExcerptToBudget(document, maxChars, options.quotes);
  }

  // A lone window (nothing else scored, or only one window fits) is expanded
  // to use the full remaining body budget instead of leaving a gap.
  const finalBudget =
    chosen.length === 1
      ? singleWindowBudget
      : Math.floor((maxChars - fixedCost(chosen.length)) / chosen.length);

  const ordered = [...chosen].sort((a, b) => a.start - b.start);
  const pieces: string[] = [];
  let previousEnd = headerEnd;

  for (let index = 0; index < ordered.length; index += 1) {
    const window = ordered[index];
    if (!window) continue;
    const next = ordered[index + 1];
    const lowerBound = Math.max(
      headerEnd,
      index === 0 ? headerEnd : previousEnd,
    );
    const anchorStart = window.anchorStart;
    const anchorEnd =
      anchorStart === undefined
        ? undefined
        : anchorStart + (window.anchorLength ?? 0);
    const upperBound = Math.max(
      next ? next.start : document.length,
      anchorEnd ?? 0,
    );

    let start =
      anchorStart === undefined
        ? window.start
        : anchorStart -
          Math.floor(Math.max(0, finalBudget - (window.anchorLength ?? 0)) / 2);
    if (start < lowerBound) start = lowerBound;
    if (anchorStart !== undefined && start > anchorStart) start = anchorStart;
    if (anchorStart !== undefined && anchorEnd !== undefined) {
      if (start + finalBudget < anchorEnd) start = anchorEnd - finalBudget;
      if (start > anchorStart) start = anchorStart;
    }
    start = Math.max(lowerBound, Math.min(start, Math.max(lowerBound, upperBound - 1)));
    start = safeStartIndex(document, start);

    let end = Math.min(start + finalBudget, document.length, upperBound);
    if (anchorEnd !== undefined && end < anchorEnd) {
      end = Math.min(Math.max(anchorEnd, lowerBound + 1), document.length, upperBound);
    }
    end = Math.max(start, safeEndIndex(document, end));

    // Snap forward to a clean word start, but never across a quote anchor.
    let snappedStart = start;
    if (document[snappedStart] !== undefined && !isWhitespaceChar(document[snappedStart])) {
      const breakIndex = findNextWhitespace(
        document,
        snappedStart,
        snappedStart + BOUNDARY_SNAP_CHARS,
      );
      if (
        breakIndex !== -1 &&
        (anchorStart === undefined || breakIndex + 1 <= anchorStart)
      ) {
        snappedStart = breakIndex + 1;
      }
    }

    // Snap the end back to a clean word boundary without losing a quote tail.
    let snappedEnd = Math.max(snappedStart + 1, safeEndIndex(document, end));
    if (snappedEnd <= document.length) {
      const breakIndex = findPreviousWhitespace(
        document,
        snappedEnd,
        Math.max(snappedStart + 1, snappedEnd - BOUNDARY_SNAP_CHARS),
      );
      if (
        breakIndex !== -1 &&
        breakIndex > snappedStart &&
        (anchorEnd === undefined || breakIndex >= anchorEnd)
      ) {
        snappedEnd = breakIndex;
      }
    }
    snappedEnd = safeEndIndex(document, Math.min(document.length, snappedEnd));

    let body = safeSlice(document, snappedStart, snappedEnd).trim();
    if (anchorStart !== undefined && anchorEnd !== undefined) {
      if (!(snappedStart <= anchorStart && snappedEnd >= anchorEnd)) {
        // Safety net: never drop the anchored quote.
        const paddedStart = Math.max(headerEnd, Math.min(anchorStart, snappedStart));
        const paddedEnd = Math.min(document.length, Math.max(anchorEnd, snappedEnd));
        snappedEnd = safeEndIndex(document, paddedEnd);
        body = safeSlice(document, paddedStart, snappedEnd).trim();
      }
    }
    if (body.length > 0) pieces.push(body);
    previousEnd = Math.max(previousEnd, snappedEnd);
  }

  if (pieces.length === 0) {
    return trimExcerptToBudget(document, maxChars, options.quotes);
  }
  const combined =
    header.length > 0
      ? `${header}${WINDOW_SEPARATOR}${pieces.join(WINDOW_SEPARATOR)}`
      : pieces.join(WINDOW_SEPARATOR);
  return trimExcerptToBudget(combined, maxChars, options.quotes);
}

function isWhitespaceChar(char: string | undefined): boolean {
  return char === " " || char === "\n" || char === "\t" || char === "\r" || char === undefined;
}

interface QueryStemWeight {
  stem: string;
  weight: number;
}

interface ScoredStructuredLine {
  ordinal: number;
  text: string;
  score: number;
  hits: number;
}

function buildQueryStemWeights(query: string): QueryStemWeight[] {
  const weights = new Map<string, number>();
  for (const term of extractQueryTerms(query)) {
    const stem = retrievalStem(term);
    if (stem.length < 2) continue;
    weights.set(stem, (weights.get(stem) ?? 0) + 1);
  }
  return [...weights.entries()].map(([stem, weight]) => ({ stem, weight }));
}

interface QueryStemInfo {
  bit: number;
  weight: number;
}

function scoreStructuredLine(
  line: string,
  stemInfo: ReadonlyMap<string, QueryStemInfo>,
  stemCache: Map<string, string>,
): { score: number; hits: number } {
  let mask = 0;
  let coverage = 0;
  let hits = 0;
  const spaced = line.replace(/([a-z0-9])([A-Z])/g, "$1 $2").toLowerCase();
  let start = -1;
  const length = spaced.length;
  for (let index = 0; index < length; index += 1) {
    const code = spaced.charCodeAt(index);
    const isToken =
      (code >= 48 && code <= 57) ||
      (code >= 97 && code <= 122) ||
      (code >= 192 && code <= 383 && code !== 215 && code !== 247);
    if (!isToken) {
      if (start >= 0) {
        if (index - start >= 3) {
          const token = spaced.slice(start, index);
          let stem = stemCache.get(token);
          if (stem === undefined) {
            stem = retrievalStem(token);
            stemCache.set(token, stem);
          }
          const info = stemInfo.get(stem);
          if (info !== undefined) {
            if ((mask & info.bit) === 0) {
              mask |= info.bit;
              coverage += info.weight;
            }
            hits += info.weight;
          }
        }
        start = -1;
      }
      continue;
    }
    if (start < 0) start = index;
  }
  if (start >= 0 && length - start >= 3) {
    const token = spaced.slice(start);
    let stem = stemCache.get(token);
    if (stem === undefined) {
      stem = retrievalStem(token);
      stemCache.set(token, stem);
    }
    const info = stemInfo.get(stem);
    if (info !== undefined) {
      if ((mask & info.bit) === 0) {
        mask |= info.bit;
        coverage += info.weight;
      }
      hits += info.weight;
    }
  }
  return { score: coverage * 10 + Math.min(hits, 20), hits };
}

function truncateStructuredHeader(line: string, limit: number): string {
  if (limit <= 0) return "";
  if (line.length <= limit) return line;
  let cut = safeEndIndex(line, limit);
  const slice = line.slice(0, cut);
  const breakIndex = Math.max(slice.lastIndexOf(" "), slice.lastIndexOf("\t"));
  if (breakIndex >= Math.floor(limit * 0.6)) cut = breakIndex;
  return safeSlice(line, 0, cut).trimEnd();
}

function clipStructuredLine(
  line: string,
  stemWeights: readonly QueryStemWeight[],
  budget: number,
): string {
  if (budget <= 0) return "";
  if (line.length <= budget) return line;
  const foldedLine = foldLookup(line);
  let matchIndex = -1;
  let matchLength = 0;
  for (const { stem } of stemWeights) {
    const index = foldedLine.folded.indexOf(stem);
    if (index === -1) continue;
    const originalIndex = foldedLine.startAt[index] ?? 0;
    if (matchIndex === -1 || originalIndex < matchIndex) {
      matchIndex = originalIndex;
      const originalEnd =
        foldedLine.endAt[index + stem.length] ?? originalIndex;
      matchLength = Math.max(0, originalEnd - originalIndex);
    }
  }
  let start =
    matchIndex === -1
      ? 0
      : Math.max(0, matchIndex - Math.floor(budget / 3));
  if (matchIndex !== -1) {
    if (matchIndex < start) start = matchIndex;
    const matchEnd = matchIndex + matchLength;
    if (matchEnd > start + budget) start = Math.max(0, matchEnd - budget);
    if (matchIndex < start) start = Math.max(0, matchIndex);
  }
  if (start + budget > line.length) start = Math.max(0, line.length - budget);
  start = safeStartIndex(line, start);
  let end = safeEndIndex(line, Math.min(line.length, start + budget));
  if (start > 0 && !isWhitespaceChar(line[start - 1]) && !isWhitespaceChar(line[start])) {
    for (let index = start; index < Math.min(end, start + 16); index += 1) {
      if (isWhitespaceChar(line[index])) {
        if (matchIndex === -1 || index + 1 <= matchIndex) {
          start = safeStartIndex(line, index + 1);
        }
        break;
      }
    }
  }
  if (end < line.length && !isWhitespaceChar(line[end - 1]) && !isWhitespaceChar(line[end])) {
    const matchEnd = matchIndex === -1 ? -1 : matchIndex + matchLength;
    for (let index = end - 1; index > Math.max(start, end - 16); index -= 1) {
      if (isWhitespaceChar(line[index])) {
        if (index >= matchEnd) end = safeEndIndex(line, index);
        break;
      }
    }
  }
  return safeSlice(line, start, end).trim();
}

function renderStructuredLines(
  selected: ReadonlyMap<number, string>,
): string {
  const ordinals = [...selected.keys()].sort((left, right) => left - right);
  const groups: string[] = [];
  let group: string[] = [];
  let previous = -2;
  for (const ordinal of ordinals) {
    const text = selected.get(ordinal);
    if (text === undefined) continue;
    if (group.length > 0 && ordinal === previous + 1) {
      group.push(text);
    } else {
      if (group.length > 0) groups.push(group.join("\n"));
      group = [text];
    }
    previous = ordinal;
  }
  if (group.length > 0) groups.push(group.join("\n"));
  return groups.join(WINDOW_SEPARATOR);
}

/**
 * Query-line-anchored excerpt for structured/multi-line documents (XML
 * Markdown, GFM tables, bulleted clauses). Scores compact lines by distinct
 * query-token coverage after {@link retrievalStem} folding so an `"approved"`
 * query matches an `"approval"` line, then keeps the compact title/header line
 * plus the highest-scoring lines and their immediate neighbours inside
 * `maxChars`. Returns `null` when the document is not line-structured or no
 * line matches, so the caller falls back to the paragraph window selector.
 */
function extractStructuredLineExcerpt(
  query: string,
  document: string,
  maxChars: number,
  quotes: readonly string[] | undefined,
): string | null {
  if (maxChars <= 0 || document.length <= maxChars) return null;
  if (!document.includes("\n")) return null;
  // A matched quote must stay verbatim; let the quote-anchored selector own it.
  // Use the same case-insensitive lookup as the anchor so any quote it would
  // recognize is never dropped by structured line scoring.
  if (quotes && findQuoteAnchor(document, quotes, 0) !== null) return null;
  const queryStems = buildQueryStemWeights(query);
  if (queryStems.length === 0) return null;
  const stemInfo = new Map<string, QueryStemInfo>();
  queryStems.forEach(({ stem, weight }, index) => {
    stemInfo.set(stem, { bit: 1 << index, weight });
  });

  const lines = document.split("\n");
  const entries: string[] = [];
  for (const raw of lines) {
    const text = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
    if (text.trim().length > 0) entries.push(text);
  }
  if (entries.length < 3) return null;
  const compactLimit = Math.max(96, Math.floor(maxChars * 0.9));
  let compactCount = 0;
  for (const text of entries) {
    if (text.length <= compactLimit) compactCount += 1;
  }
  if (compactCount < 3) return null;

  const rankedSeeds: ScoredStructuredLine[] = [];
  const stemCache = new Map<string, string>();
  const beatsValues = (
    score: number,
    hits: number,
    ordinal: number,
    existing: ScoredStructuredLine,
  ): boolean => {
    if (score !== existing.score) return score > existing.score;
    if (hits !== existing.hits) return hits > existing.hits;
    const leftHeader = ordinal === 0 ? 1 : 0;
    const rightHeader = existing.ordinal === 0 ? 1 : 0;
    if (leftHeader !== rightHeader) return leftHeader < rightHeader;
    return ordinal < existing.ordinal;
  };
  for (let ordinal = 0; ordinal < entries.length; ordinal += 1) {
    const text = entries[ordinal];
    if (text === undefined) continue;
    const result = scoreStructuredLine(text, stemInfo, stemCache);
    if (result.score <= 0) continue;
    const worst = rankedSeeds[rankedSeeds.length - 1];
    if (worst !== undefined && !beatsValues(result.score, result.hits, ordinal, worst)) {
      if (rankedSeeds.length < MAX_STRUCTURED_SEEDS) {
        rankedSeeds.push({ ordinal, text, score: result.score, hits: result.hits });
      }
      continue;
    }
    let position = rankedSeeds.length;
    for (let index = 0; index < rankedSeeds.length; index += 1) {
      const existing = rankedSeeds[index];
      if (
        existing !== undefined &&
        beatsValues(result.score, result.hits, ordinal, existing)
      ) {
        position = index;
        break;
      }
    }
    if (position < MAX_STRUCTURED_SEEDS) {
      rankedSeeds.splice(position, 0, {
        ordinal,
        text,
        score: result.score,
        hits: result.hits,
      });
      if (rankedSeeds.length > MAX_STRUCTURED_SEEDS) rankedSeeds.pop();
    }
  }
  if (rankedSeeds.length === 0) return null;

  const headerEntry = entries[0];
  if (headerEntry === undefined) return null;
  const headerLimit =
    headerEntry.length <= Math.floor(maxChars * 0.5)
      ? headerEntry.length
      : Math.max(40, Math.min(220, Math.floor(maxChars * 0.35)));
  const headerText = truncateStructuredHeader(headerEntry, headerLimit);
  if (headerText.length === 0) return null;

  const selected = new Map<number, string>();
  selected.set(0, headerText);
  let renderedLength = headerText.length;

  const separatorLength = (left: number, right: number): number =>
    right === left + 1 ? 1 : WINDOW_SEPARATOR.length;

  // Length delta of inserting one line at `ordinal`, computed in O(selected)
  // without copying the map or re-rendering the whole excerpt.
  const insertionDelta = (ordinal: number, textLength: number): number => {
    let previous: number | undefined;
    let next: number | undefined;
    for (const existing of selected.keys()) {
      if (existing < ordinal && (previous === undefined || existing > previous)) {
        previous = existing;
      }
      if (existing > ordinal && (next === undefined || existing < next)) {
        next = existing;
      }
    }
    let delta = textLength;
    if (previous !== undefined) delta += separatorLength(previous, ordinal);
    if (next !== undefined) delta += separatorLength(ordinal, next);
    if (previous !== undefined && next !== undefined) {
      delta -= separatorLength(previous, next);
    }
    return delta;
  };

  const tryAdd = (ordinal: number, text: string): boolean => {
    if (selected.has(ordinal)) return false;
    const delta = insertionDelta(ordinal, text.length);
    if (renderedLength + delta > maxChars) return false;
    selected.set(ordinal, text);
    renderedLength += delta;
    return true;
  };

  for (const seed of rankedSeeds) {
    if (maxChars - renderedLength <= 0) break;
    if (!selected.has(seed.ordinal)) {
      if (!tryAdd(seed.ordinal, seed.text)) {
        const overhead = insertionDelta(seed.ordinal, 0);
        const available = maxChars - renderedLength - overhead;
        if (available >= 16) {
          const clipped = clipStructuredLine(seed.text, queryStems, available);
          if (clipped.length > 0) tryAdd(seed.ordinal, clipped);
        }
      }
    }
    for (const neighbourOrdinal of [seed.ordinal - 1, seed.ordinal + 1]) {
      if (maxChars - renderedLength <= 0) break;
      if (neighbourOrdinal < 0 || neighbourOrdinal >= entries.length) continue;
      if (selected.has(neighbourOrdinal)) continue;
      const neighbour = entries[neighbourOrdinal];
      if (neighbour === undefined) continue;
      if (!tryAdd(neighbourOrdinal, neighbour)) continue;
    }
  }

  if (selected.size < 2) return null;
  const rendered = renderStructuredLines(selected);
  return rendered.length > 0 && rendered.length <= maxChars ? rendered : null;
}

export interface PackRecallItemsOptions {
  query: string;
  k: number;
  maxTokens: number;
  quotesById?: ReadonlyMap<string, readonly string[]>;
  /** Preserve legacy verbatim packing (break once full) when true. */
  fullContent?: boolean;
  /** Minimum char budget per packed item when fairly sharing maxTokens (default 240). */
  minItemChars?: number;
  /**
   * Wave 59 complete-set-first citation-safe pack guard: run
   * `packEvidenceBundle` over the candidate set first so decisive items retain
   * whole quotes/locators and the final trim never slices a quote mid-span.
   */
  evidenceBundlePack?: boolean;
  /**
   * Optional locators by candidate id, used by the evidence-bundle guard to
   * account for full citation envelopes (source, revision, quote, locator).
   */
  locatorsById?: ReadonlyMap<string, EvidenceLocator>;
  /** Optional content hashes / source URIs by candidate id for bundle packing. */
  sourceUriById?: ReadonlyMap<string, string>;
  contentHashById?: ReadonlyMap<string, string>;
}

/**
 * Evidence-only recall projection helper (Spec 24 §6): exact immutable
 * evidence passages with independently verified locators, excluding beliefs
 * and unverified derivations. Kept here so the packing and evidence-only
 * surfaces share one implementation in `excerpt.ts`.
 */
export function projectEvidenceOnlyRecallItems(
  items: readonly RecallItem[],
  options: EvidenceOnlyFilterOptions = {},
): RecallItem[] {
  return filterEvidenceOnlyItems(items, options);
}

function buildRecallEvidenceBundle<T extends { id: string; content: string }>(
  candidates: readonly T[],
  options: PackRecallItemsOptions,
): string[] {
  const maxTokens = Math.max(1, Math.floor(options.maxTokens));
  const bundleItems: EvidenceBundleItem[] = candidates.map((candidate, index) => {
    const locator = options.locatorsById?.get(candidate.id);
    const sourceUri =
      options.sourceUriById?.get(candidate.id) ??
      (locator !== undefined && typeof locator.sourceUri === "string"
        ? locator.sourceUri
        : undefined);
    const contentHash =
      options.contentHashById?.get(candidate.id) ??
      (locator !== undefined && typeof locator.contentHash === "string"
        ? locator.contentHash
        : undefined);
    const locatorExtra =
      locator !== undefined
        ? (locator as unknown as Record<string, unknown>)
        : undefined;
    const revision =
      typeof locatorExtra?.revision === "string" ? locatorExtra.revision : undefined;
    const symbolId =
      typeof locatorExtra?.symbolId === "string" ? locatorExtra.symbolId : undefined;
    return {
      id: candidate.id,
      quote: candidate.content,
      role: index === 0 ? "decisive_quote" : "supporting_quote",
      required: index === 0 || index < Math.max(1, Math.min(3, candidates.length)),
      ...(locator !== undefined ? { locator } : {}),
      ...(sourceUri !== undefined ? { sourceUri } : {}),
      ...(contentHash !== undefined ? { contentHash } : {}),
      ...(revision !== undefined ? { revision } : {}),
      ...(symbolId !== undefined ? { symbolId } : {}),
      ...((candidate as { score?: number }).score !== undefined
        ? { score: (candidate as { score?: number }).score as number }
        : {}),
    };
  });
  const bundle = packEvidenceBundle(bundleItems, {
    maxTokens,
    fence: true,
    includeOptional: false,
  });
  // Whole required items that fit the exact serialized envelope are protected
  // from excerpt/trim; clipped ones are excerpted normally below.
  return bundle.items
    .filter((entry) => entry.required)
    .map((entry) => entry.id);
}

export interface PackedRecallResult<T> {
  items: T[];
  usedTokens: number;
  excerptedCount: number;
}

function countTokens<T extends { content: string }>(items: readonly T[]): number {
  return items.reduce((sum, item) => sum + estimateTokensCount(item.content), 0);
}

function excerptItemContent(
  query: string,
  content: string,
  maxChars: number,
  quotes: readonly string[] | undefined,
  maxWindows: number,
): string {
  const structured = extractStructuredLineExcerpt(query, content, maxChars, quotes);
  if (structured !== null) return structured;
  return extractMultiWindowExcerpt(query, content, maxChars, {
    quotes,
    maxWindows,
  });
}

/**
 * Packs up to `k` recall candidates into `maxTokens`.
 *
 * Fast path: when the whole top-k already fits, the items are returned
 * untouched (bit-for-bit backward compatible with the legacy packer).
 *
 * Legacy path (`fullContent`, `k <= 1`, or a single candidate): keep whole
 * items until the budget is full, then verbatim-slice the first item (or
 * excerpt it when it is the sole candidate) exactly like before.
 *
 * Fair path (many long candidates over budget): every selected item keeps its
 * header and gets a share of the remaining character budget; short items stay
 * 100% verbatim and their unused room is redistributed to longer items, with a
 * mild rank tilt favouring the top of the list. A final integer pass keeps
 * `usedTokens <= maxTokens` even when per-item rounding would overshoot.
 */
export function packRecallItems<T extends { id: string; content: string }>(
  candidates: readonly T[],
  options: PackRecallItemsOptions,
): PackedRecallResult<T> {
  const top = candidates.slice(0, Math.max(1, Math.floor(options.k)));
  if (top.length === 0) {
    return { items: [], usedTokens: 0, excerptedCount: 0 };
  }

  const totalTokens = countTokens(top);
  if (totalTokens <= options.maxTokens) {
    return { items: [...top], usedTokens: totalTokens, excerptedCount: 0 };
  }
  if (options.maxTokens <= 0) {
    return { items: [], usedTokens: 0, excerptedCount: 0 };
  }
  let protectedIds = new Set<string>();
  if (options.evidenceBundlePack === true) {
    try {
      protectedIds = new Set(buildRecallEvidenceBundle(top, options));
    } catch {
      protectedIds = new Set();
    }
  }

  if (options.fullContent === true || options.k <= 1 || top.length === 1) {
    const packed: T[] = [];
    let usedTokens = 0;
    let excerptedCount = 0;
    for (const item of top) {
      const cost = estimateTokensCount(item.content);
      if (usedTokens + cost <= options.maxTokens) {
        packed.push(item);
        usedTokens += cost;
        continue;
      }
      if (packed.length === 0 && item.content.length > 16) {
        const charBudget =
          options.maxTokens >= 4
            ? Math.max(16, options.maxTokens * 4)
            : Math.max(0, options.maxTokens * 4);
        let content: string;
        if (options.fullContent === true) {
          content = safeSlice(item.content, 0, charBudget);
        } else {
          content = excerptItemContent(
            options.query,
            item.content,
            charBudget,
            options.quotesById?.get(item.id),
            2,
          );
        }
        if (content !== item.content) excerptedCount += 1;
        packed.push({ ...item, content });
        usedTokens += estimateTokensCount(content);
      }
      break;
    }
    return { items: packed, usedTokens, excerptedCount };
  }

  const totalCharBudget = Math.max(64, options.maxTokens * 4);
  const minItemChars = Math.max(64, Math.floor(options.minItemChars ?? 240));
  const targetCount = Math.min(
    top.length,
    Math.max(1, Math.floor(totalCharBudget / minItemChars)),
  );
  const selected = top.slice(0, targetCount);

  const budgets: Array<number | undefined> = new Array<number | undefined>(
    selected.length,
  ).fill(undefined);
  let remainingChars = totalCharBudget;

  // Rank-weighted water-filling with a guaranteed per-item floor. Short items
  // (<= minItemChars) claim their exact length so they stay 100% verbatim.
  // Long items are guaranteed the floor plus a modest rank-weighted share
  // (rank 1: 1.5, ranks 2-3: 1.25, ranks 4+: 1.0) of what remains; items whose
  // weighted share covers their whole content are finalized verbatim and their
  // unused room returns to the pool. Any item whose weighted share falls below
  // the floor is frozen at the floor first, so no candidate that fits is ever
  // dropped unfairly when the budget is tight.
  const rankWeight = (index: number): number =>
    index === 0 ? 1.5 : index <= 2 ? 1.25 : 1.0;

  for (let index = 0; index < selected.length; index += 1) {
    const length = selected[index]?.content.length ?? 0;
    if (length <= minItemChars) {
      budgets[index] = length;
      remainingChars -= length;
    }
  }

  let activeIndices = selected
    .map((_item, index) => index)
    .filter(
      (index) =>
        budgets[index] === undefined &&
        (selected[index]?.content.length ?? 0) > minItemChars,
    );

  while (activeIndices.length > 0) {
    const weightSum = activeIndices.reduce(
      (sum, index) => sum + rankWeight(index),
      0,
    );
    const shares = new Map<number, number>();
    for (const index of activeIndices) {
      shares.set(index, (remainingChars * rankWeight(index)) / weightSum);
    }
    const contentLength = (index: number): number =>
      selected[index]?.content.length ?? 0;

    // 1. Freeze items whose weighted share cannot meet the minimum floor.
    const underFloor = activeIndices.filter(
      (index) => (shares.get(index) ?? 0) < minItemChars,
    );
    if (underFloor.length > 0) {
      for (const index of underFloor) {
        budgets[index] = minItemChars;
        remainingChars -= minItemChars;
      }
      const frozen = new Set(underFloor);
      activeIndices = activeIndices.filter((index) => !frozen.has(index));
      continue;
    }

    // 2. An item whose share covers its whole content becomes verbatim and
    //    releases its unused allocation back to the pool.
    const finalizeIndex = activeIndices
      .filter((index) => contentLength(index) <= (shares.get(index) ?? 0))
      .sort((left, right) => contentLength(left) - contentLength(right))[0];
    if (finalizeIndex !== undefined) {
      const length = contentLength(finalizeIndex);
      budgets[finalizeIndex] = length;
      remainingChars -= length;
      activeIndices = activeIndices.filter((index) => index !== finalizeIndex);
      continue;
    }

    // 3. Modest rank-weighted split; multiples of four keep ceil(share / 4)
    //    exact in token space and never overshoot the remaining budget.
    for (const index of activeIndices) {
      const share = Math.floor(shares.get(index) ?? 0);
      const aligned = share - (share % 4);
      budgets[index] = aligned >= minItemChars ? aligned : share;
    }
    activeIndices = [];
  }

  const items: T[] = [];
  let excerptedCount = 0;
  selected.forEach((item, index) => {
    const budget = budgets[index] ?? item.content.length;
    if (item.content.length <= budget) {
      items.push(item);
      return;
    }
    const content = excerptItemContent(
      options.query,
      item.content,
      budget,
      options.quotesById?.get(item.id),
      budget >= 800 ? 2 : 1,
    );
    if (content !== item.content) excerptedCount += 1;
    items.push({ ...item, content });
  });

  let usedTokens = countTokens(items);
  for (let index = items.length - 1; index >= 0 && usedTokens > options.maxTokens; index -= 1) {
    const item = items[index];
    if (!item) continue;
    const overflow = usedTokens - options.maxTokens;
    const trimChars = Math.min(item.content.length - 1, overflow * 4 + 3);
    if (trimChars <= 0) continue;
    const targetChars = Math.max(1, item.content.length - trimChars);
    let content: string;
    if (options.evidenceBundlePack === true) {
      const anchored = excerptItemContent(
        options.query,
        item.content,
        targetChars,
        options.quotesById?.get(item.id),
        1,
      );
      if (anchored.length <= targetChars && anchored.length > 0) {
        content = anchored;
      } else {
        // Prefer a word/sentence boundary over slicing inside a word/quote.
        const slice = trimExcerptToBudget(
          item.content,
          targetChars,
          options.quotesById?.get(item.id),
        );
        const boundary = Math.max(
          slice.lastIndexOf("\n"),
          slice.lastIndexOf(" "),
          slice.lastIndexOf("."),
        );
        content =
          boundary >= Math.floor(targetChars * 0.6)
            ? safeSlice(slice, 0, boundary)
            : slice;
      }
    } else {
      content = trimExcerptToBudget(
        item.content,
        targetChars,
        options.quotesById?.get(item.id),
      );
    }
    if (content !== item.content) excerptedCount += protectedIds.has(item.id) ? 0 : 1;
    items[index] = {
      ...item,
      content,
    };
    usedTokens = countTokens(items);
  }

  // If a protected decisive item was still clipped only by rounding overflow,
  // restore it verbatim when its own content fits the standalone budget.
  if (protectedIds.size > 0 && options.maxTokens > 0) {
    const firstId = top[0]?.id;
    if (firstId !== undefined && protectedIds.has(firstId)) {
      const original = top[0];
      const current = items[0];
      if (
        original !== undefined &&
        current !== undefined &&
        current.id === firstId &&
        current.content !== original.content &&
        estimateTokensCount(original.content) <= options.maxTokens
      ) {
        const otherTokens = items
          .slice(1)
          .reduce((sum, entry) => sum + estimateTokensCount(entry.content), 0);
        if (otherTokens + estimateTokensCount(original.content) <= options.maxTokens) {
          items[0] = { ...current, content: original.content };
          usedTokens = countTokens(items);
          excerptedCount = Math.max(0, excerptedCount - 1);
        }
      }
    }
  }

  return { items, usedTokens, excerptedCount };
}
