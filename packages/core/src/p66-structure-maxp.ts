/**
 * Structure-aware passage segmentation, MaxP document scoring, and bounded
 * recall-oriented query expansion.
 *
 * Three pure, deterministic helpers built on the shared lexical vocabulary
 * (`lexical-bm25.ts` / `stopwords.ts`):
 *
 *  1. {@link segmentStructuredPassages} — splits a document along markdown
 *     heading, blank-line paragraph, sentence, and fenced-code-block
 *     boundaries. Every returned passage carries exact UTF-16 `startOffset` /
 *     `endOffset` offsets (`text.slice(startOffset, endOffset) === passage.text`)
 *     and its heading path. Sentences and code blocks are never split, so a
 *     single oversized sentence or code block becomes one oversized passage
 *     rather than a mid-unit cut.
 *
 *  2. {@link scoreDocumentMaxP} — fielded BM25+ over `title`, `heading`, and
 *     `body`, plus a MaxP passage field:
 *     `score = max_p BM25+(q, p) + beta * docBM25+(q, d)`.
 *     Passage-local length normalisation rescues a relevant sentence buried
 *     deep inside a long multi-paragraph document without inflating short
 *     exact-match documents.
 *
 *  3. {@link expandRecallCandidatesWithCooccurrence} — bounded IDF-weighted
 *     co-occurrence / RM3-style expansion from pure corpus statistics with
 *     strict stopword, numeric-noise, document-frequency, and exact-claim
 *     guards.
 *
 * No model, clock, randomness, environment variable, or database access.
 * Inputs are never mutated.
 */

import { canonicalLexicalWord, lexicalPorterStem } from "./lexical-bm25.ts";
import { isRetrievalStopword } from "./stopwords.ts";

// Shared tokenizer (mirrors lexical-bm25's sub-word expansion).
const TOKEN_GROUP_PATTERN = /[\p{L}\p{N}]+(?:[-_][\p{L}\p{N}]+)*/gu;

function expandTokenGroup(group: string): string[] {
  const out: string[] = [group];
  if (/[-_]/u.test(group)) {
    const parts = group.split(/[-_]+/u).filter((part) => part.length > 0);
    for (const part of parts) out.push(part);
    if (parts.length > 1) out.push(parts.join(""));
  }
  let hasLetter = false;
  let hasDigit = false;
  for (const ch of group) {
    if (ch >= "0" && ch <= "9") hasDigit = true;
    else if (ch.codePointAt(0)! > 127 && /\p{L}/u.test(ch)) hasLetter = true;
    else if (ch >= "a" && ch <= "z") hasLetter = true;
  }
  if (!hasLetter || !hasDigit) return out;
  const parts = group.match(/\p{L}+|\p{N}+/gu) ?? [];
  for (const part of parts) out.push(part);
  for (let index = 0; index + 1 < parts.length; index += 1) {
    out.push(`${parts[index] ?? ""}${parts[index + 1] ?? ""}`);
  }
  return out;
}

function rawTokensFromText(text: string): string[] {
  const lowered = text.toLowerCase();
  const groups = lowered.match(TOKEN_GROUP_PATTERN) ?? [];
  const out: string[] = [];
  for (const group of groups) {
    for (const token of expandTokenGroup(group)) out.push(token);
  }
  return out;
}

type NumericLookup = ReadonlyMap<string, number> | Readonly<Record<string, number>>;

function lookupNumeric(
  source: NumericLookup | undefined | null,
  key: string,
): number | undefined {
  if (source === undefined || source === null) return undefined;
  if (source instanceof Map) {
    const value = source.get(key);
    return typeof value === "number" && Number.isFinite(value) ? value : undefined;
  }
  if (typeof source === "object") {
    if (!Object.prototype.hasOwnProperty.call(source, key)) return undefined;
    const value = (source as Readonly<Record<string, unknown>>)[key];
    return typeof value === "number" && Number.isFinite(value) ? value : undefined;
  }
  return undefined;
}

function clampNumber(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  if (value < min) return min;
  if (value > max) return max;
  return value;
}

function finiteNonNegative(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : fallback;
}

function finitePositive(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : fallback;
}

const BM25_IDF_CACHE_LIMIT = 65_536;
const bm25IdfCache = new Map<string, number>();

function bm25PlusIdf(documentCount: number, documentFrequency: number): number {
  const n = Math.max(1, Math.floor(finitePositive(documentCount, 1)));
  const df = clampNumber(finiteNonNegative(documentFrequency, 0), 0, n);
  const key = `${n}\u0000${df}`;
  const cached = bm25IdfCache.get(key);
  if (cached !== undefined) return cached;
  const value = Math.max(1e-6, Math.log(1 + (n - df + 0.5) / (df + 0.5)));
  if (bm25IdfCache.size >= BM25_IDF_CACHE_LIMIT) bm25IdfCache.clear();
  bm25IdfCache.set(key, value);
  return value;
}

/* ========================================================================== */
/* 1. Structure-aware passage segmentation                                    */
/* ========================================================================== */

export type StructuredPassageKind =
  | "heading"
  | "paragraph"
  | "sentence"
  | "code"
  | "mixed";

export interface StructuredHeadingInput {
  text: string;
  level?: number;
  startOffset?: number;
  offset?: number;
}

export type StructuredHeadingSpec = string | StructuredHeadingInput;

export interface StructuredPassageSegmentationOptions {
  /** Document title stored on each passage (not part of the heading path). */
  title?: string;
  /** Optional pre-parsed headings; omitted headings are detected markdown ATX/Setext. */
  headings?: readonly StructuredHeadingSpec[];
  /** Preferred maximum passage characters (default 1200). */
  maxChars?: number;
  /** Overlap carried from the previous passage within one section (default 0). */
  overlapChars?: number;
}

export interface StructuredPassage {
  index: number;
  text: string;
  startOffset: number;
  endOffset: number;
  headingPath: string[];
  title: string;
  kind: StructuredPassageKind;
}

export interface PassageLocatorVerification {
  valid: boolean;
  errors: string[];
}

interface TextLine {
  start: number;
  end: number;
  nextStart: number;
  raw: string;
}

interface SpecialSpan {
  startOffset: number;
  endOffset: number;
  startLine: number;
  endLine: number;
}

interface HeadingSpan extends SpecialSpan {
  text: string;
  level: number;
}

interface SegmentUnit {
  start: number;
  end: number;
  kind: StructuredPassageKind;
  headingPath: string[];
  sectionId: number;
}

function splitTextLines(text: string): TextLine[] {
  const lines: TextLine[] = [];
  let position = 0;
  while (position < text.length) {
    const newline = text.indexOf("\n", position);
    const end = newline < 0 ? text.length : newline;
    const nextStart = newline < 0 ? text.length : newline + 1;
    const raw = text.slice(position, end).replace(/\r$/u, "");
    lines.push({ start: position, end, nextStart, raw });
    position = nextStart;
  }
  return lines;
}

function findCodeBlocks(lines: readonly TextLine[]): SpecialSpan[] {
  const spans: SpecialSpan[] = [];
  let index = 0;
  while (index < lines.length) {
    const line = lines[index]!;
    const open = /^ {0,3}(`{3,}|~{3,})/u.exec(line.raw);
    if (open === null || open[1] === undefined) {
      index += 1;
      continue;
    }
    const marker = open[1];
    const fenceChar = marker[0]!;
    const fenceLength = marker.length;
    let endLine = lines.length - 1;
    let found = false;
    for (let probe = index + 1; probe < lines.length; probe += 1) {
      const candidate = lines[probe]!;
      const close = /^ {0,3}(`{3,}|~{3,})[ \t]*$/u.exec(candidate.raw);
      if (
        close !== null &&
        close[1] !== undefined &&
        close[1][0] === fenceChar &&
        close[1].length >= fenceLength
      ) {
        endLine = probe;
        found = true;
        break;
      }
    }
    spans.push({
      startOffset: line.start,
      endOffset: lines[endLine]!.end,
      startLine: index,
      endLine: found ? endLine : lines.length - 1,
    });
    index = endLine + 1;
  }
  return spans;
}

function stripMarkdownHeading(raw: string): { text: string; level?: number } {
  const match = /^ {0,3}(#{1,6})(?:[ \t]+(.*))?$/u.exec(raw);
  if (match === null) return { text: raw.trim() };
  const content = (match[2] ?? "")
    .replace(/[ \t]+#+[ \t]*$/u, "")
    .trim();
  return { text: content, level: match[1]!.length };
}

function findAutoHeadings(
  lines: readonly TextLine[],
  codeSpans: readonly SpecialSpan[],
): HeadingSpan[] {
  const inCode = new Array<boolean>(lines.length).fill(false);
  for (const span of codeSpans) {
    for (let line = span.startLine; line <= span.endLine && line < lines.length; line += 1) {
      inCode[line] = true;
    }
  }
  const headings: HeadingSpan[] = [];
  let index = 0;
  while (index < lines.length) {
    if (inCode[index] === true) {
      index += 1;
      continue;
    }
    const line = lines[index]!;
    const atx = /^ {0,3}#{1,6}(?:[ \t]+.*)?$/u.exec(line.raw);
    if (atx !== null) {
      const parsed = stripMarkdownHeading(line.raw);
      if (parsed.text.length > 0) {
        headings.push({
          startOffset: line.start,
          endOffset: line.end,
          startLine: index,
          endLine: index,
          text: parsed.text,
          level: parsed.level ?? 1,
        });
      }
      index += 1;
      continue;
    }
    // Setext heading: text line followed by === or --- underline.
    if (index + 1 < lines.length && inCode[index + 1] !== true && line.raw.trim().length > 0) {
      const underline = /^ {0,3}(=+|-+)[ \t]*$/u.exec(lines[index + 1]!.raw);
      if (underline !== null && underline[1] !== undefined) {
        headings.push({
          startOffset: line.start,
          endOffset: lines[index + 1]!.end,
          startLine: index,
          endLine: index + 1,
          text: line.raw.trim(),
          level: underline[1][0] === "=" ? 1 : 2,
        });
        index += 2;
        continue;
      }
    }
    index += 1;
  }
  return headings;
}

function findExplicitHeadings(
  text: string,
  lines: readonly TextLine[],
  codeSpans: readonly SpecialSpan[],
  specs: readonly StructuredHeadingSpec[],
): HeadingSpan[] {
  const inCode = new Array<boolean>(lines.length).fill(false);
  for (const span of codeSpans) {
    for (let line = span.startLine; line <= span.endLine && line < lines.length; line += 1) {
      inCode[line] = true;
    }
  }
  const headings: HeadingSpan[] = [];
  const usedLines = new Set<number>();
  let searchCursor = 0;

  const lineAt = (offset: number): number => {
    for (let index = 0; index < lines.length; index += 1) {
      const line = lines[index]!;
      if (offset >= line.start && offset <= line.end) return index;
    }
    return -1;
  };

  for (const spec of specs) {
    const specObject: StructuredHeadingInput =
      typeof spec === "string" ? { text: spec } : spec;
    if (specObject === null || typeof specObject !== "object") continue;
    const rawText = typeof specObject.text === "string" ? specObject.text : "";
    const stripped = stripMarkdownHeading(rawText);
    const headingText = stripped.text;
    if (headingText.length === 0) continue;
    const explicitOffset =
      typeof specObject.startOffset === "number" && Number.isFinite(specObject.startOffset)
        ? specObject.startOffset
        : typeof specObject.offset === "number" && Number.isFinite(specObject.offset)
          ? specObject.offset
          : undefined;

    if (explicitOffset !== undefined) {
      const clamped = clampNumber(Math.floor(explicitOffset), 0, text.length);
      const lineIndex = lineAt(clamped);
      const line = lineIndex >= 0 ? lines[lineIndex]! : undefined;
      const startOffset = line !== undefined ? line.start : clamped;
      const endOffset =
        line !== undefined
          ? line.end
          : Math.min(text.length, clamped + Math.max(1, headingText.length));
      if (endOffset <= startOffset) continue;
      if (lineIndex >= 0 && inCode[lineIndex] === true) continue;
      headings.push({
        startOffset,
        endOffset,
        startLine: lineIndex >= 0 ? lineIndex : 0,
        endLine: lineIndex >= 0 ? lineIndex : 0,
        text: headingText,
        level:
          typeof specObject.level === "number" && Number.isFinite(specObject.level)
            ? clampNumber(Math.floor(specObject.level), 1, 6)
            : stripped.level ?? 1,
      });
      continue;
    }

    let foundLine = -1;
    for (let index = 0; index < lines.length; index += 1) {
      if (inCode[index] === true || usedLines.has(index)) continue;
      const line = lines[index]!;
      if (line.start < searchCursor) continue;
      const parsed = stripMarkdownHeading(line.raw);
      if (parsed.text === headingText || line.raw.trim() === headingText) {
        foundLine = index;
        break;
      }
    }
    if (foundLine >= 0) {
      usedLines.add(foundLine);
      const line = lines[foundLine]!;
      const parsed = stripMarkdownHeading(line.raw);
      headings.push({
        startOffset: line.start,
        endOffset: line.end,
        startLine: foundLine,
        endLine: foundLine,
        text: headingText,
        level:
          typeof specObject.level === "number" && Number.isFinite(specObject.level)
            ? clampNumber(Math.floor(specObject.level), 1, 6)
            : parsed.level ?? stripped.level ?? 1,
      });
      searchCursor = line.end;
      continue;
    }
    const substring = text.indexOf(headingText, searchCursor);
    if (substring >= 0) {
      headings.push({
        startOffset: substring,
        endOffset: substring + headingText.length,
        startLine: 0,
        endLine: 0,
        text: headingText,
        level:
          typeof specObject.level === "number" && Number.isFinite(specObject.level)
            ? clampNumber(Math.floor(specObject.level), 1, 6)
            : stripped.level ?? 1,
      });
      searchCursor = substring + headingText.length;
    }
  }
  return headings;
}

function resolveHeadings(
  text: string,
  lines: readonly TextLine[],
  codeSpans: readonly SpecialSpan[],
  explicit: readonly StructuredHeadingSpec[] | undefined,
): HeadingSpan[] {
  const auto = findAutoHeadings(lines, codeSpans);
  const manual =
    Array.isArray(explicit) && explicit.length > 0
      ? findExplicitHeadings(text, lines, codeSpans, explicit)
      : [];
  const byStart = new Map<number, HeadingSpan>();
  for (const heading of auto) byStart.set(heading.startOffset, heading);
  for (const heading of manual) byStart.set(heading.startOffset, heading);
  const sorted = [...byStart.values()].sort((left, right) => left.startOffset - right.startOffset);
  const result: HeadingSpan[] = [];
  for (const heading of sorted) {
    if (!(heading.endOffset > heading.startOffset)) continue;
    const inCodeBlock = codeSpans.some(
      (span) => heading.startOffset >= span.startOffset && heading.endOffset <= span.endOffset,
    );
    if (inCodeBlock) continue;
    const previous = result[result.length - 1];
    if (previous !== undefined && heading.startOffset < previous.endOffset) continue;
    result.push(heading);
  }
  return result;
}

const ABBREVIATIONS: ReadonlySet<string> = new Set([
  "e.g", "i.e", "eg", "ie", "vs", "etc", "fig", "figs", "eq", "eqs", "no", "nos",
  "vol", "pp", "p", "dr", "mr", "mrs", "ms", "prof", "sr", "jr", "st", "inc",
  "ltd", "co", "corp", "dept", "univ", "approx", "ca", "cf", "ref", "refs",
  "sec", "ch", "min", "max", "jan", "feb", "mar", "apr", "jun", "jul", "aug",
  "sep", "sept", "oct", "nov", "dec",
]);

function trimSpan(text: string, start: number, end: number): { start: number; end: number } {
  let left = start;
  let right = end;
  while (left < right && /\s/u.test(text[left]!)) left += 1;
  while (right > left && /\s/u.test(text[right - 1]!)) right -= 1;
  return { start: left, end: right };
}

function isAbbreviationBefore(text: string, sentenceStart: number, periodIndex: number): boolean {
  const before = text.slice(sentenceStart, periodIndex);
  const tokenMatch = /[\p{L}\p{N}]+(?:\.[\p{L}\p{N}]+)*$/u.exec(before.trimEnd());
  const token = tokenMatch?.[0]?.toLowerCase() ?? "";
  if (token.length === 0) return false;
  if (ABBREVIATIONS.has(token)) return true;
  const lastSegment = token.includes(".") ? token.slice(token.lastIndexOf(".") + 1) : token;
  if (ABBREVIATIONS.has(lastSegment)) return true;
  if (/^[\p{Lu}]$/u.test(tokenMatch?.[0] ?? "")) return true;
  if (lastSegment === "al" && /\bet\s+al$/iu.test(before.trimEnd())) return true;
  return false;
}

function splitParagraphSentences(
  text: string,
  paragraphStart: number,
  paragraphEnd: number,
): Array<{ start: number; end: number }> {
  const trimmed = trimSpan(text, paragraphStart, paragraphEnd);
  if (trimmed.end <= trimmed.start) return [];

  const boundaryPositions: number[] = [];
  // List-item line starts are preferred boundaries.
  let lineStart = trimmed.start;
  while (lineStart < trimmed.end) {
    const newline = text.indexOf("\n", lineStart);
    const lineEnd = newline < 0 || newline >= trimmed.end ? trimmed.end : newline;
    const lineText = text.slice(lineStart, lineEnd);
    if (lineStart > trimmed.start && /^[ \t]*(?:[-*+•]\s+|\d+[.)]\s+)/u.test(lineText)) {
      let markerStart = lineStart;
      while (markerStart < lineEnd && /[ \t]/u.test(text[markerStart]!)) markerStart += 1;
      if (markerStart > trimmed.start) boundaryPositions.push(markerStart);
    }
    if (newline < 0 || newline >= trimmed.end) break;
    lineStart = newline + 1;
  }

  let index = trimmed.start;
  while (index < trimmed.end) {
    const ch = text[index]!;
    if (!".[!?…。！？]".includes(ch)) {
      index += 1;
      continue;
    }
    let end = index + 1;
    while (end < trimmed.end && /[.!?…。！？"'”’\])}]/u.test(text[end]!)) end += 1;
    if (end < trimmed.end && !/\s/u.test(text[end]!)) {
      index = end;
      continue;
    }
    let nextNonWhitespace = end;
    while (nextNonWhitespace < trimmed.end && /\s/u.test(text[nextNonWhitespace]!)) {
      nextNonWhitespace += 1;
    }
    if (nextNonWhitespace >= trimmed.end) {
      index = end;
      continue;
    }
    if (ch === "." && isAbbreviationBefore(text, trimmed.start, index)) {
      index = end;
      continue;
    }
    const nextChar = text[nextNonWhitespace]!;
    // Lowercase continuation after a period is almost always an abbreviation,
    // decimal, or initial; keeping it avoids mid-sentence cuts.
    if (/[\p{Ll}]/u.test(nextChar)) {
      index = end;
      continue;
    }
    boundaryPositions.push(end);
    index = end;
  }

  boundaryPositions.sort((left, right) => left - right);
  const uniqueBoundaries: number[] = [];
  for (const boundary of boundaryPositions) {
    if (boundary > trimmed.start && boundary < trimmed.end) {
      const previousBoundary = uniqueBoundaries[uniqueBoundaries.length - 1];
      if (previousBoundary === undefined || boundary > previousBoundary) {
        uniqueBoundaries.push(boundary);
      }
    }
  }
  const sentences: Array<{ start: number; end: number }> = [];
  let cursor = trimmed.start;
  for (const boundary of [...uniqueBoundaries, trimmed.end]) {
    const span = trimSpan(text, cursor, boundary);
    if (span.end > span.start) sentences.push(span);
    cursor = boundary;
  }
  return sentences;
}

function parsePlainRegion(
  text: string,
  regionStart: number,
  regionEnd: number,
  headingPath: readonly string[],
  sectionId: number,
  units: SegmentUnit[],
): void {
  if (regionEnd <= regionStart) return;
  const slice = text.slice(regionStart, regionEnd);
  const separator = /\r?\n(?:[ \t]*\r?\n)+/gu;
  const pushParagraph = (rawStart: number, rawEnd: number): void => {
    const trimmed = trimSpan(text, rawStart, rawEnd);
    if (trimmed.end <= trimmed.start) return;
    const sentences = splitParagraphSentences(text, trimmed.start, trimmed.end);
    if (sentences.length === 0) return;
    for (const sentence of sentences) {
      units.push({
        start: sentence.start,
        end: sentence.end,
        kind: sentences.length > 1 ? "sentence" : "paragraph",
        headingPath: [...headingPath],
        sectionId,
      });
    }
  };
  let cursor = 0;
  let match: RegExpExecArray | null;
  separator.lastIndex = 0;
  while ((match = separator.exec(slice)) !== null) {
    if (match[0].length === 0) {
      separator.lastIndex += 1;
      continue;
    }
    const segmentStart = regionStart + cursor;
    const segmentEnd = regionStart + match.index;
    pushParagraph(segmentStart, segmentEnd);
    cursor = match.index + match[0].length;
  }
  pushParagraph(regionStart + cursor, regionEnd);
}

function buildSegmentUnits(
  text: string,
  lines: readonly TextLine[],
  codeSpans: readonly SpecialSpan[],
  headings: readonly HeadingSpan[],
): SegmentUnit[] {
  interface SpecialEvent {
    startOffset: number;
    endOffset: number;
    kind: "heading" | "code";
    heading?: HeadingSpan;
  }
  const events: SpecialEvent[] = [];
  for (const code of codeSpans) {
    events.push({ startOffset: code.startOffset, endOffset: code.endOffset, kind: "code" });
  }
  for (const heading of headings) {
    events.push({
      startOffset: heading.startOffset,
      endOffset: heading.endOffset,
      kind: "heading",
      heading,
    });
  }
  events.sort((left, right) => left.startOffset - right.startOffset);

  const units: SegmentUnit[] = [];
  const headingStack: Array<{ level: number; text: string }> = [];
  let headingPath: string[] = [];
  let sectionId = 0;
  let cursor = 0;

  for (const event of events) {
    if (event.startOffset < cursor) continue;
    if (event.startOffset > cursor) {
      parsePlainRegion(text, cursor, event.startOffset, headingPath, sectionId, units);
    }
    if (event.kind === "heading" && event.heading !== undefined) {
      const heading = event.heading;
      while (
        headingStack.length > 0 &&
        headingStack[headingStack.length - 1]!.level >= heading.level
      ) {
        headingStack.pop();
      }
      headingStack.push({ level: heading.level, text: heading.text });
      headingPath = headingStack.map((entry) => entry.text);
      sectionId += 1;
      units.push({
        start: heading.startOffset,
        end: heading.endOffset,
        kind: "heading",
        headingPath: [...headingPath],
        sectionId,
      });
    } else if (event.kind === "code") {
      // Interior headings inside fenced code were excluded above; the whole
      // fence stays one indivisible unit.
      units.push({
        start: event.startOffset,
        end: event.endOffset,
        kind: "code",
        headingPath: [...headingPath],
        sectionId,
      });
    }
    cursor = event.endOffset;
  }
  if (cursor < text.length) {
    parsePlainRegion(text, cursor, text.length, headingPath, sectionId, units);
  }
  // Text lines are only used for heading/code detection; reference for clarity.
  void lines;
  return units;
}

/**
 * Split a document into structure-aware passages with exact, slice-verified
 * `startOffset` / `endOffset` locators and heading paths.
 *
 * Boundaries prefer headings, blank-line paragraphs, and sentence ends; a
 * sentence or fenced code block is never split even when it exceeds
 * `maxChars`. Overlap only duplicates whole trailing units within one
 * heading section so locators and heading paths stay exact.
 */
export function segmentStructuredPassages(
  text: string,
  options: StructuredPassageSegmentationOptions = {},
): StructuredPassage[] {
  const source = typeof text === "string" ? text : String(text ?? "");
  if (source.length === 0) return [];
  const maxChars = Math.max(
    1,
    Math.floor(
      finitePositive(options.maxChars, 1200),
    ),
  );
  const overlapChars = Math.max(
    0,
    Math.min(maxChars, Math.floor(finiteNonNegative(options.overlapChars, 0))),
  );
  const title = typeof options.title === "string" ? options.title : "";
  const lines = splitTextLines(source);
  const codeSpans = findCodeBlocks(lines);
  const headings = resolveHeadings(source, lines, codeSpans, options.headings);
  const units = buildSegmentUnits(source, lines, codeSpans, headings);
  if (units.length === 0) return [];

  const passages: StructuredPassage[] = [];
  let previousChunkStart = 0;
  let previousChunkEnd = -1;
  let previousSectionId = -1;
  let unitIndex = 0;

  while (unitIndex < units.length) {
    const firstUnit = units[unitIndex]!;
    let overlapStart = unitIndex;
    if (
      overlapChars > 0 &&
      unitIndex > 0 &&
      firstUnit.sectionId === previousSectionId &&
      previousChunkEnd === unitIndex - 1
    ) {
      const previousEndOffset = units[previousChunkEnd]!.end;
      let candidate = previousChunkEnd;
      while (candidate > previousChunkStart) {
        const spanStart = units[candidate - 1]!.start;
        if (previousEndOffset - spanStart > overlapChars) break;
        candidate -= 1;
      }
      if (previousEndOffset - units[candidate]!.start <= overlapChars) {
        overlapStart = candidate;
      }
    }

    // First actual unit must be included; drop overlap if it cannot fit.
    if (
      overlapStart < unitIndex &&
      units[unitIndex]!.end - units[overlapStart]!.start > maxChars
    ) {
      overlapStart = unitIndex;
    }

    let endUnit = unitIndex;
    const chunkStartOffset = units[overlapStart]!.start;
    while (endUnit + 1 < units.length) {
      const next = units[endUnit + 1]!;
      if (next.sectionId !== firstUnit.sectionId) break;
      if (next.end - chunkStartOffset > maxChars) break;
      endUnit += 1;
    }
    if (endUnit === unitIndex && units[unitIndex]!.end - chunkStartOffset > maxChars) {
      // An indivisible sentence or code block exceeds maxChars on its own.
      overlapStart = unitIndex;
    }
    const startOffset = units[overlapStart]!.start;
    const endOffset = units[endUnit]!.end;
    const singleKind = overlapStart === endUnit;
    passages.push({
      index: passages.length,
      text: source.slice(startOffset, endOffset),
      startOffset,
      endOffset,
      headingPath: [...units[unitIndex]!.headingPath],
      title,
      kind: singleKind ? units[unitIndex]!.kind : "mixed",
    });
    previousChunkStart = overlapStart;
    previousChunkEnd = endUnit;
    previousSectionId = firstUnit.sectionId;
    unitIndex = endUnit + 1;
  }

  return passages;
}

/**
 * Verify exact passage locators against the source document. Offsets must be
 * integers in bounds, `text.slice(startOffset, endOffset)` must equal the
 * passage text, and `headingPath` must be a string array.
 */
export function verifyStructuredPassageLocators(
  text: string,
  passages: readonly StructuredPassage[],
): PassageLocatorVerification {
  const source = typeof text === "string" ? text : String(text ?? "");
  const errors: string[] = [];
  if (!Array.isArray(passages)) {
    return { valid: false, errors: ["passages is not an array"] };
  }
  for (let index = 0; index < passages.length; index += 1) {
    const passage = passages[index];
    if (passage === undefined || passage === null) {
      errors.push(`passage ${index} is missing`);
      continue;
    }
    if (!Number.isInteger(passage.startOffset) || !Number.isInteger(passage.endOffset)) {
      errors.push(`passage ${index} has non-integer offsets`);
      continue;
    }
    if (passage.startOffset < 0 || passage.endOffset > source.length) {
      errors.push(`passage ${index} offsets out of bounds`);
      continue;
    }
    if (passage.endOffset <= passage.startOffset) {
      errors.push(`passage ${index} has empty or reversed span`);
      continue;
    }
    if (source.slice(passage.startOffset, passage.endOffset) !== passage.text) {
      errors.push(`passage ${index} text does not match source slice`);
    }
    if (
      !Array.isArray(passage.headingPath) ||
      passage.headingPath.some((entry: unknown) => typeof entry !== "string")
    ) {
      errors.push(`passage ${index} has invalid headingPath`);
    }
  }
  return { valid: errors.length === 0, errors };
}

/** Alias kept for callers that name the helper tersely. */
export const verifyPassageLocators = verifyStructuredPassageLocators;

/* ========================================================================== */
/* 2. Fielded BM25+ with MaxP aggregation                                     */
/* ========================================================================== */

export interface MaxPWeights {
  title?: number;
  titleWeight?: number;
  heading?: number;
  headingWeight?: number;
  body?: number;
  bodyWeight?: number;
  bestPassage?: number;
  bestPassageWeight?: number;
  passageWeight?: number;
  /** Parent-document weight in `max_p BM25+(q, p) + beta * docBM25+(q, d)`. */
  beta?: number;
  k1?: number;
  b?: number;
  delta?: number;
}

export interface ResolvedMaxPWeights {
  title: number;
  heading: number;
  body: number;
  bestPassage: number;
  beta: number;
  k1: number;
  b: number;
  delta: number;
}

export const DEFAULT_MAXP_WEIGHTS: Readonly<ResolvedMaxPWeights> = {
  title: 5,
  heading: 2,
  body: 1,
  bestPassage: 1,
  beta: 0.35,
  k1: 1.2,
  b: 0.75,
  delta: 0.5,
};

export interface MaxPCorpusStats {
  documentCount?: number;
  corpusSize?: number;
  totalDocuments?: number;
  documentFrequency?: NumericLookup;
  documentFrequencies?: NumericLookup;
  df?: NumericLookup;
  /** Direct IDF lookup; takes precedence over document frequencies. */
  idf?: NumericLookup;
  termIdf?: NumericLookup;
  averageBodyLength?: number;
  averageDocumentLength?: number;
  averageTitleLength?: number;
  averageHeadingLength?: number;
  averagePassageLength?: number;
}

export interface MaxPDocumentPassage {
  text: string;
  title?: string;
  documentTitle?: string;
  filename?: string;
  headingPath?: readonly string[] | string;
  heading?: string;
  startOffset?: number;
  endOffset?: number;
}

export interface MaxPPassageSegmentationOptions {
  /** Preferred maximum characters per passage before word-splitting (default 600). */
  maxChars?: number;
  /** Hard cap on returned passages (default 40). */
  maxPassages?: number;
}

/**
 * Plain-text passage segmentation for MaxP scoring.
 *
 * The first line is treated as the document title when a newline separates it
 * from the body; the body is split on blank-line paragraphs and sentence
 * boundaries, with over-long sentences word-chunked at `maxChars`. Each
 * returned passage carries the title so a relevant sentence is scored with the
 * document's title context without diluting its body term frequencies across
 * unrelated paragraphs.
 */
export function segmentMaxPDocumentPassages(
  text: string,
  options: MaxPPassageSegmentationOptions = {},
): MaxPDocumentPassage[] {
  const raw = String(text ?? "");
  const trimmed = raw.trim();
  if (trimmed.length === 0) return [];
  let title = "";
  let body = trimmed;
  const newline = trimmed.indexOf("\n");
  if (newline >= 0) {
    title = trimmed.slice(0, newline).trim();
    body = trimmed.slice(newline + 1).trim();
  }
  if (body.length === 0) {
    return title.length > 0 ? [{ text: title, title }] : [];
  }
  const maxChars = Math.max(40, Math.floor(finitePositive(options.maxChars, 600)));
  const maxPassages = Math.max(
    1,
    Math.min(64, Math.floor(finiteNonNegative(options.maxPassages, 40))),
  );
  const chunks: string[] = [];
  for (const paragraph of body.split(/\n\s*\n+/u)) {
    const trimmedParagraph = paragraph.trim();
    if (trimmedParagraph.length === 0) continue;
    const sentences =
      trimmedParagraph.match(/[^.!?]+[.!?]+(?:\s+|$)|[^.!?]+$/gu) ?? [trimmedParagraph];
    for (const sentence of sentences) {
      const candidate = sentence.trim();
      if (candidate.length === 0) continue;
      if (candidate.length <= maxChars) {
        chunks.push(candidate);
        continue;
      }
      let buffer = "";
      for (const word of candidate.split(/\s+/u)) {
        if (buffer.length > 0 && buffer.length + 1 + word.length > maxChars) {
          chunks.push(buffer);
          buffer = word;
        } else {
          buffer = buffer.length === 0 ? word : `${buffer} ${word}`;
        }
      }
      if (buffer.length > 0) chunks.push(buffer);
    }
  }
  const list = chunks.length > 0 ? chunks : [body];
  return list.slice(0, maxPassages).map((passageText) => ({
    text: passageText,
    ...(title.length > 0 ? { title } : {}),
  }));
}

export interface MaxPFieldScores {
  title: number;
  heading: number;
  body: number;
  doc: number;
  bestPassage: number;
}

export interface MaxPDocumentScore {
  score: number;
  docScore: number;
  bestPassageScore: number;
  maxPassageScore: number;
  beta: number;
  bestPassageIndex: number;
  passageCount: number;
  fieldScores: MaxPFieldScores;
  passageScores: number[];
  matchedTerms: string[];
  queryTerms: string[];
  effectiveQueryWeights: Record<string, number>;
  weights: ResolvedMaxPWeights;
}

export type QueryTermsInput =
  | readonly string[]
  | ReadonlyMap<string, number>
  | Readonly<Record<string, number>>;

interface FieldAnalysis {
  length: number;
  tf: Map<string, number>;
}

interface NormalizedQuery {
  /** Content stems after stopword filtering (fallback unfiltered for scoring). */
  scoringStems: Map<string, number>;
  /** Strictly content stems used as expansion anchors. */
  contentStems: Map<string, number>;
  rawByStem: Map<string, string>;
  rawEntries: string[];
}

function normalizeQueryTerms(input: QueryTermsInput | null | undefined): NormalizedQuery {
  const entries: Array<{ raw: string; weight: number }> = [];
  if (Array.isArray(input)) {
    for (const value of input) {
      if (typeof value === "string") entries.push({ raw: value, weight: 1 });
    }
  } else if (input instanceof Map) {
    for (const [key, value] of input) {
      if (typeof key !== "string") continue;
      const weight = finiteNonNegative(value, 0);
      if (weight > 0) entries.push({ raw: key, weight });
    }
  } else if (input !== null && typeof input === "object") {
    const record = input as Readonly<Record<string, unknown>>;
    for (const key of Object.keys(record)) {
      const weight = finiteNonNegative(record[key], 0);
      if (weight > 0) entries.push({ raw: key, weight });
    }
  }

  const content = new Map<string, number>();
  const fallback = new Map<string, number>();
  const rawByStem = new Map<string, string>();

  for (const entry of entries) {
    const groups = entry.raw.toLowerCase().match(TOKEN_GROUP_PATTERN) ?? [];
    for (const group of groups) {
      for (const token of expandTokenGroup(group)) {
        if (token.length === 0) continue;
        const stem = lexicalPorterStem(token);
        if (stem.length === 0) continue;
        if (!rawByStem.has(stem)) rawByStem.set(stem, canonicalLexicalWord(token) || token);
        fallback.set(stem, (fallback.get(stem) ?? 0) + entry.weight);
        if (isRetrievalStopword(token) || isRetrievalStopword(canonicalLexicalWord(token))) {
          continue;
        }
        content.set(stem, (content.get(stem) ?? 0) + entry.weight);
      }
    }
  }

  const scoringStems = content.size > 0 ? content : fallback;
  return {
    scoringStems,
    contentStems: content,
    rawByStem,
    rawEntries: entries.map((entry) => entry.raw),
  };
}

function analyzeFieldText(text: string, queryStems: ReadonlySet<string>): FieldAnalysis {
  const tf = new Map<string, number>();
  if (typeof text !== "string" || text.length === 0) return { length: 0, tf };
  const lowered = text.toLowerCase();
  const groups = lowered.match(TOKEN_GROUP_PATTERN) ?? [];
  let length = 0;
  for (const group of groups) {
    const tokens = expandTokenGroup(group);
    length += tokens.length;
    if (queryStems.size === 0) continue;
    for (const raw of tokens) {
      const stem = lexicalPorterStem(raw);
      if (queryStems.has(stem)) tf.set(stem, (tf.get(stem) ?? 0) + 1);
    }
  }
  return { length, tf };
}

function mergeFieldAnalyses(analyses: readonly FieldAnalysis[]): FieldAnalysis {
  const tf = new Map<string, number>();
  let length = 0;
  for (const analysis of analyses) {
    length += analysis.length;
    for (const [stem, count] of analysis.tf) {
      tf.set(stem, (tf.get(stem) ?? 0) + count);
    }
  }
  return { length, tf };
}

function resolveMaxPWeights(weights: MaxPWeights | null | undefined): ResolvedMaxPWeights {
  const source = weights !== null && typeof weights === "object" ? weights : {};
  const pick = (first: unknown, second: unknown, fallback: number): number => {
    const firstValue = finiteNonNegative(first, Number.NaN);
    if (Number.isFinite(firstValue)) return firstValue;
    return finiteNonNegative(second, fallback);
  };
  const k1Raw = finiteNonNegative(source.k1, DEFAULT_MAXP_WEIGHTS.k1);
  const bRaw = finiteNonNegative(source.b, DEFAULT_MAXP_WEIGHTS.b);
  return {
    title: pick(source.title, source.titleWeight, DEFAULT_MAXP_WEIGHTS.title),
    heading: pick(source.heading, source.headingWeight, DEFAULT_MAXP_WEIGHTS.heading),
    body: pick(source.body, source.bodyWeight, DEFAULT_MAXP_WEIGHTS.body),
    bestPassage: pick(
      source.bestPassage,
      source.bestPassageWeight ?? source.passageWeight,
      DEFAULT_MAXP_WEIGHTS.bestPassage,
    ),
    beta: pick(source.beta, undefined, DEFAULT_MAXP_WEIGHTS.beta),
    k1: k1Raw,
    b: clampNumber(bRaw, 0, 1),
    delta: finiteNonNegative(source.delta, DEFAULT_MAXP_WEIGHTS.delta),
  };
}

function resolveDfMap(stats: MaxPCorpusStats | null | undefined): NumericLookup | undefined {
  if (stats === null || typeof stats !== "object") return undefined;
  return stats.documentFrequency ?? stats.documentFrequencies ?? stats.df;
}

function resolveIdfMap(stats: MaxPCorpusStats | null | undefined): NumericLookup | undefined {
  if (stats === null || typeof stats !== "object") return undefined;
  return stats.idf ?? stats.termIdf;
}

function resolveCorpusDocumentCount(stats: MaxPCorpusStats | null | undefined): number {
  if (stats === null || typeof stats !== "object") return 1;
  for (const candidate of [stats.documentCount, stats.corpusSize, stats.totalDocuments]) {
    if (typeof candidate === "number" && Number.isFinite(candidate) && candidate > 0) {
      return candidate;
    }
  }
  return 1;
}

function resolveTermIdf(
  stem: string,
  raw: string | undefined,
  stats: MaxPCorpusStats | null | undefined,
  idfMap: NumericLookup | undefined,
  dfMap: NumericLookup | undefined,
  documentCount: number,
): number {
  const directKeys = raw !== undefined && raw !== stem ? [stem, raw] : [stem];
  for (const key of directKeys) {
    const direct = lookupNumeric(idfMap, key);
    if (direct !== undefined) return Math.max(0, direct);
  }
  let df = 0;
  for (const key of directKeys) {
    const value = lookupNumeric(dfMap, key);
    if (value !== undefined) {
      df = Math.max(0, value);
      break;
    }
  }
  // `stats` reference is only used for future extensibility; idf from df.
  void stats;
  return bm25PlusIdf(documentCount, df);
}

function fieldBm25Plus(
  analysis: FieldAnalysis,
  averageLength: number,
  fieldWeight: number,
  queryWeights: ReadonlyMap<string, number>,
  idfByStem: ReadonlyMap<string, number>,
  k1: number,
  b: number,
  delta: number,
): number {
  if (fieldWeight <= 0 || analysis.length <= 0 || queryWeights.size === 0) return 0;
  const avg = Math.max(1, averageLength);
  const norm = 1 - b + (b * analysis.length) / avg;
  let total = 0;
  for (const [stem, queryWeight] of queryWeights) {
    if (queryWeight <= 0) continue;
    const tf = analysis.tf.get(stem) ?? 0;
    if (tf <= 0) continue;
    const idf = idfByStem.get(stem) ?? 0;
    if (idf <= 0) continue;
    total += queryWeight * idf * ((tf * (k1 + 1)) / (tf + k1 * norm) + delta);
  }
  const result = fieldWeight * total;
  return Number.isFinite(result) ? result : 0;
}

function passageHeadingText(passage: MaxPDocumentPassage): string {
  const parts: string[] = [];
  if (Array.isArray(passage.headingPath)) {
    for (const entry of passage.headingPath) {
      if (typeof entry === "string" && entry.trim().length > 0) parts.push(entry.trim());
    }
  } else if (typeof passage.headingPath === "string" && passage.headingPath.trim().length > 0) {
    parts.push(passage.headingPath.trim());
  }
  if (typeof passage.heading === "string" && passage.heading.trim().length > 0) {
    if (!parts.includes(passage.heading.trim())) parts.push(passage.heading.trim());
  }
  return [...new Set(parts)].join(" ");
}

function passageTitleText(passage: MaxPDocumentPassage): string {
  for (const candidate of [passage.title, passage.documentTitle, passage.filename]) {
    if (typeof candidate === "string" && candidate.trim().length > 0) return candidate.trim();
  }
  return "";
}

/**
 * Fielded BM25+ over `title`, `heading`, and `body`, with a MaxP passage field:
 *
 *     docScore = BM25+_title + BM25+_heading + BM25+_body
 *     bestPassage = max_p BM25+(q, p)
 *     score = bestPassage * bestPassageWeight + beta * docScore
 *
 * Each passage is scored with passage-local body length relative to the corpus
 * average passage length, so a relevant sentence buried in a long document is
 * not diluted by surrounding paragraphs. The corpus prior (`beta * docScore`)
 * still rewards document-wide evidence. Inputs are not mutated.
 */
export function scoreDocumentMaxP(
  queryTerms: QueryTermsInput,
  docPassages: readonly MaxPDocumentPassage[],
  corpusStats: MaxPCorpusStats = {},
  weights: MaxPWeights = {},
): MaxPDocumentScore {
  const resolvedWeights = resolveMaxPWeights(weights);
  const normalizedQuery = normalizeQueryTerms(queryTerms);
  const queryWeights = normalizedQuery.scoringStems;
  const queryStems = new Set(queryWeights.keys());
  const stats = corpusStats !== null && typeof corpusStats === "object" ? corpusStats : {};
  const documentCount = resolveCorpusDocumentCount(stats);
  const dfMap = resolveDfMap(stats);
  const idfMap = resolveIdfMap(stats);

  const idfByStem = new Map<string, number>();
  const effectiveQueryWeights: Record<string, number> = {};
  for (const [stem, weight] of queryWeights) {
    const idf = resolveTermIdf(
      stem,
      normalizedQuery.rawByStem.get(stem),
      stats,
      idfMap,
      dfMap,
      documentCount,
    );
    idfByStem.set(stem, idf);
    effectiveQueryWeights[stem] = weight * idf;
  }

  const passages = Array.isArray(docPassages) ? docPassages : [];
  const passageList = passages.filter(
    (passage): passage is MaxPDocumentPassage =>
      passage !== null && typeof passage === "object",
  );
  if (passageList.length === 0 || queryWeights.size === 0) {
    return {
      score: 0,
      docScore: 0,
      bestPassageScore: 0,
      maxPassageScore: 0,
      beta: resolvedWeights.beta,
      bestPassageIndex: -1,
      passageCount: passageList.length,
      fieldScores: { title: 0, heading: 0, body: 0, doc: 0, bestPassage: 0 },
      passageScores: passageList.map(() => 0),
      matchedTerms: [],
      queryTerms: [...queryStems],
      effectiveQueryWeights,
      weights: resolvedWeights,
    };
  }

  let docTitle = "";
  for (const passage of passageList) {
    const title = passageTitleText(passage);
    if (title.length > 0) {
      docTitle = title;
      break;
    }
  }

  const titleCache = new Map<string, FieldAnalysis>();
  const headingCache = new Map<string, FieldAnalysis>();
  const analyzeTitle = (title: string): FieldAnalysis => {
    let cached = titleCache.get(title);
    if (cached === undefined) {
      cached = analyzeFieldText(title, queryStems);
      titleCache.set(title, cached);
    }
    return cached;
  };
  const analyzeHeading = (heading: string): FieldAnalysis => {
    let cached = headingCache.get(heading);
    if (cached === undefined) {
      cached = analyzeFieldText(heading, queryStems);
      headingCache.set(heading, cached);
    }
    return cached;
  };

  const bodyAnalyses: FieldAnalysis[] = [];
  const headingAnalyses: FieldAnalysis[] = [];
  const headingSeen = new Set<string>();
  const passageBodyAnalyses: FieldAnalysis[] = [];
  const passageHeadingAnalyses: FieldAnalysis[] = [];
  const passageTitleAnalyses: FieldAnalysis[] = [];

  for (const passage of passageList) {
    const bodyText = typeof passage.text === "string" ? passage.text : "";
    const bodyAnalysis = analyzeFieldText(bodyText, queryStems);
    passageBodyAnalyses.push(bodyAnalysis);
    bodyAnalyses.push(bodyAnalysis);
    const headingText = passageHeadingText(passage);
    const headingAnalysis = analyzeHeading(headingText);
    passageHeadingAnalyses.push(headingAnalysis);
    if (headingText.length > 0 && !headingSeen.has(headingText)) {
      headingSeen.add(headingText);
      headingAnalyses.push(headingAnalysis);
    }
    const title = passageTitleText(passage) || docTitle;
    passageTitleAnalyses.push(analyzeTitle(title));
  }

  const docTitleAnalysis = analyzeTitle(docTitle);
  const docBodyAnalysis = mergeFieldAnalyses(bodyAnalyses);
  const docHeadingAnalysis = mergeFieldAnalyses(headingAnalyses);

  const avgPassageLength = finitePositive(
    stats.averagePassageLength,
    Math.max(1, docBodyAnalysis.length / Math.max(1, passageList.length)),
  );
  const avgBodyLength = finitePositive(
    stats.averageBodyLength ?? stats.averageDocumentLength,
    Math.max(1, docBodyAnalysis.length),
  );
  const avgTitleLength = finitePositive(stats.averageTitleLength, Math.max(1, docTitleAnalysis.length));
  const avgHeadingLength = finitePositive(
    stats.averageHeadingLength,
    Math.max(1, docHeadingAnalysis.length),
  );

  const scoreField = (
    analysis: FieldAnalysis,
    averageLength: number,
    weight: number,
  ): number =>
    fieldBm25Plus(
      analysis,
      averageLength,
      weight,
      queryWeights,
      idfByStem,
      resolvedWeights.k1,
      resolvedWeights.b,
      resolvedWeights.delta,
    );

  const docTitleScore = scoreField(docTitleAnalysis, avgTitleLength, resolvedWeights.title);
  const docHeadingScore = scoreField(docHeadingAnalysis, avgHeadingLength, resolvedWeights.heading);
  const docBodyScore = scoreField(docBodyAnalysis, avgBodyLength, resolvedWeights.body);
  const docScore = docTitleScore + docHeadingScore + docBodyScore;

  const passageScores: number[] = [];
  let bestPassageIndex = 0;
  let bestPassageRaw = 0;
  for (let index = 0; index < passageList.length; index += 1) {
    const titleScore = scoreField(
      passageTitleAnalyses[index]!,
      avgTitleLength,
      resolvedWeights.title,
    );
    const headingScore = scoreField(
      passageHeadingAnalyses[index]!,
      avgHeadingLength,
      resolvedWeights.heading,
    );
    const bodyScore = scoreField(
      passageBodyAnalyses[index]!,
      avgPassageLength,
      resolvedWeights.body,
    );
    const passageScore = titleScore + headingScore + bodyScore;
    passageScores.push(passageScore);
    if (passageScore > bestPassageRaw) {
      bestPassageRaw = passageScore;
      bestPassageIndex = index;
    }
  }

  const bestPassageScore = resolvedWeights.bestPassage * bestPassageRaw;
  const rawTotal = bestPassageScore + resolvedWeights.beta * docScore;
  const score = Number.isFinite(rawTotal) ? Math.max(0, rawTotal) : 0;

  const matchedSet = new Set<string>();
  for (const analysis of [docTitleAnalysis, docHeadingAnalysis, docBodyAnalysis]) {
    for (const [stem, count] of analysis.tf) {
      if (count > 0 && queryWeights.has(stem)) matchedSet.add(stem);
    }
  }
  const matchedTerms = [...queryStems].filter((stem) => matchedSet.has(stem));

  return {
    score,
    docScore,
    bestPassageScore,
    maxPassageScore: bestPassageScore,
    beta: resolvedWeights.beta,
    bestPassageIndex,
    passageCount: passageList.length,
    fieldScores: {
      title: docTitleScore,
      heading: docHeadingScore,
      body: docBodyScore,
      doc: docScore,
      bestPassage: bestPassageScore,
    },
    passageScores,
    matchedTerms,
    queryTerms: [...queryStems],
    effectiveQueryWeights,
    weights: resolvedWeights,
  };
}

function analyzeFieldTextAll(text: string): FieldAnalysis {
  const tf = new Map<string, number>();
  if (typeof text !== "string" || text.length === 0) return { length: 0, tf };
  const lowered = text.toLowerCase();
  const groups = lowered.match(TOKEN_GROUP_PATTERN) ?? [];
  let length = 0;
  for (const group of groups) {
    let simple = true;
    for (let index = 0; index < group.length; index += 1) {
      const code = group.charCodeAt(index);
      if (
        (code < 97 || code > 122) ||
        (code >= 48 && code <= 57)
      ) {
        if ((code >= 48 && code <= 57) || code === 45 || code === 95) {
          simple = false;
          break;
        }
      }
    }
    if (simple) {
      length += 1;
      const stem = lexicalPorterStem(group);
      if (stem.length > 0) tf.set(stem, (tf.get(stem) ?? 0) + 1);
      continue;
    }
    const tokens = expandTokenGroup(group);
    length += tokens.length;
    for (const raw of tokens) {
      const stem = lexicalPorterStem(raw);
      if (stem.length > 0) tf.set(stem, (tf.get(stem) ?? 0) + 1);
    }
  }
  return { length, tf };
}

function mergeFieldAnalysesAll(analyses: readonly FieldAnalysis[]): FieldAnalysis {
  const tf = new Map<string, number>();
  let length = 0;
  for (const analysis of analyses) {
    length += analysis.length;
    for (const [stem, count] of analysis.tf) {
      tf.set(stem, (tf.get(stem) ?? 0) + count);
    }
  }
  return { length, tf };
}

/**
 * Query-independent field analysis of one MaxP document: every title,
 * heading and passage is tokenized once so repeated queries only score the
 * precomputed term frequencies. Scoring with
 * {@link scoreAnalyzedDocumentMaxP} is byte-identical to
 * `scoreDocumentMaxP` for the same passages and corpus statistics.
 */
export interface AnalyzedMaxPDocument {
  passageCount: number;
  passageBody: FieldAnalysis[];
  passageHeading: FieldAnalysis[];
  passageTitle: FieldAnalysis[];
  docTitle: FieldAnalysis;
  docHeading: FieldAnalysis;
  docBody: FieldAnalysis;
}

export function analyzeMaxPDocumentPassages(
  docPassages: readonly MaxPDocumentPassage[],
): AnalyzedMaxPDocument {
  const passages = Array.isArray(docPassages) ? docPassages : [];
  const passageList = passages.filter(
    (passage): passage is MaxPDocumentPassage =>
      passage !== null && typeof passage === "object",
  );
  if (passageList.length === 0) {
    const empty = (): FieldAnalysis => ({ length: 0, tf: new Map<string, number>() });
    return {
      passageCount: 0,
      passageBody: [],
      passageHeading: [],
      passageTitle: [],
      docTitle: empty(),
      docHeading: empty(),
      docBody: empty(),
    };
  }
  let docTitle = "";
  for (const passage of passageList) {
    const title = passageTitleText(passage);
    if (title.length > 0) {
      docTitle = title;
      break;
    }
  }
  const titleCache = new Map<string, FieldAnalysis>();
  const headingCache = new Map<string, FieldAnalysis>();
  const analyzeTitle = (title: string): FieldAnalysis => {
    let cached = titleCache.get(title);
    if (cached === undefined) {
      cached = analyzeFieldTextAll(title);
      titleCache.set(title, cached);
    }
    return cached;
  };
  const analyzeHeading = (heading: string): FieldAnalysis => {
    let cached = headingCache.get(heading);
    if (cached === undefined) {
      cached = analyzeFieldTextAll(heading);
      headingCache.set(heading, cached);
    }
    return cached;
  };
  const bodyAnalyses: FieldAnalysis[] = [];
  const headingAnalyses: FieldAnalysis[] = [];
  const headingSeen = new Set<string>();
  const passageBody: FieldAnalysis[] = [];
  const passageHeading: FieldAnalysis[] = [];
  const passageTitle: FieldAnalysis[] = [];
  for (const passage of passageList) {
    const bodyText = typeof passage.text === "string" ? passage.text : "";
    const bodyAnalysis = analyzeFieldTextAll(bodyText);
    passageBody.push(bodyAnalysis);
    bodyAnalyses.push(bodyAnalysis);
    const headingText = passageHeadingText(passage);
    const headingAnalysis = analyzeHeading(headingText);
    passageHeading.push(headingAnalysis);
    if (headingText.length > 0 && !headingSeen.has(headingText)) {
      headingSeen.add(headingText);
      headingAnalyses.push(headingAnalysis);
    }
    const title = passageTitleText(passage) || docTitle;
    passageTitle.push(analyzeTitle(title));
  }
  const docTitleAnalysis = analyzeTitle(docTitle);
  const docBodyAnalysis = mergeFieldAnalysesAll(bodyAnalyses);
  const docHeadingAnalysis = mergeFieldAnalysesAll(headingAnalyses);
  return {
    passageCount: passageList.length,
    passageBody,
    passageHeading,
    passageTitle,
    docTitle: docTitleAnalysis,
    docHeading: docHeadingAnalysis,
    docBody: docBodyAnalysis,
  };
}

export interface PreparedMaxPScoring {
  queryWeights: Map<string, number>;
  queryStems: Set<string>;
  queryStemList: string[];
  scoringEntries: Array<{ stem: string; weightedIdf: number }>;
  idfByStem: Map<string, number>;
  effectiveQueryWeights: Record<string, number>;
  stats: MaxPCorpusStats;
  resolvedWeights: ResolvedMaxPWeights;
}

export function prepareMaxPScoring(
  queryTerms: QueryTermsInput,
  corpusStats: MaxPCorpusStats = {},
  weights: MaxPWeights = {},
): PreparedMaxPScoring {
  const resolvedWeights = resolveMaxPWeights(weights);
  const normalizedQuery = normalizeQueryTerms(queryTerms);
  const queryWeights = normalizedQuery.scoringStems;
  const queryStems = new Set(queryWeights.keys());
  const queryStemList = [...queryStems];
  const stats = corpusStats !== null && typeof corpusStats === "object" ? corpusStats : {};
  const documentCount = resolveCorpusDocumentCount(stats);
  const dfMap = resolveDfMap(stats);
  const idfMap = resolveIdfMap(stats);
  const idfByStem = new Map<string, number>();
  const effectiveQueryWeights: Record<string, number> = {};
  for (const [stem, weight] of queryWeights) {
    const idf = resolveTermIdf(
      stem,
      normalizedQuery.rawByStem.get(stem),
      stats,
      idfMap,
      dfMap,
      documentCount,
    );
    idfByStem.set(stem, idf);
    effectiveQueryWeights[stem] = weight * idf;
  }
  const scoringEntries: Array<{ stem: string; weightedIdf: number }> = [];
  for (const [stem, weight] of queryWeights) {
    if (weight <= 0) continue;
    const idf = idfByStem.get(stem) ?? 0;
    if (!(idf > 0)) continue;
    scoringEntries.push({ stem, weightedIdf: weight * idf });
  }
  return {
    queryWeights,
    queryStems,
    queryStemList,
    scoringEntries,
    idfByStem,
    effectiveQueryWeights,
    stats,
    resolvedWeights,
  };
}

export function scoreAnalyzedDocumentWithPrepared(
  prepared: PreparedMaxPScoring,
  analyzed: AnalyzedMaxPDocument,
): MaxPDocumentScore {
  const { queryWeights, queryStems, queryStemList, scoringEntries, stats, resolvedWeights } = prepared;
  const passageCount = analyzed.passageCount;
  if (passageCount === 0 || queryWeights.size === 0) {
    return {
      score: 0,
      docScore: 0,
      bestPassageScore: 0,
      maxPassageScore: 0,
      beta: resolvedWeights.beta,
      bestPassageIndex: -1,
      passageCount,
      fieldScores: { title: 0, heading: 0, body: 0, doc: 0, bestPassage: 0 },
      passageScores: new Array<number>(passageCount).fill(0),
      matchedTerms: [],
      queryTerms: [...queryStemList],
      effectiveQueryWeights: { ...prepared.effectiveQueryWeights },
      weights: resolvedWeights,
    };
  }

  const docTitleAnalysis = analyzed.docTitle;
  const docHeadingAnalysis = analyzed.docHeading;
  const docBodyAnalysis = analyzed.docBody;
  const avgPassageLength = finitePositive(
    stats.averagePassageLength,
    Math.max(1, docBodyAnalysis.length / Math.max(1, passageCount)),
  );
  const avgBodyLength = finitePositive(
    stats.averageBodyLength ?? stats.averageDocumentLength,
    Math.max(1, docBodyAnalysis.length),
  );
  const avgTitleLength = finitePositive(
    stats.averageTitleLength,
    Math.max(1, docTitleAnalysis.length),
  );
  const avgHeadingLength = finitePositive(
    stats.averageHeadingLength,
    Math.max(1, docHeadingAnalysis.length),
  );

  const scoreField = (
    analysis: FieldAnalysis,
    averageLength: number,
    weight: number,
  ): number => {
    if (weight <= 0 || analysis.length <= 0 || scoringEntries.length === 0) return 0;
    const avg = Math.max(1, averageLength);
    const norm = 1 - resolvedWeights.b + (resolvedWeights.b * analysis.length) / avg;
    let total = 0;
    for (const entry of scoringEntries) {
      const tf = analysis.tf.get(entry.stem) ?? 0;
      if (tf <= 0) continue;
      total +=
        entry.weightedIdf *
        ((tf * (resolvedWeights.k1 + 1)) / (tf + resolvedWeights.k1 * norm) +
          resolvedWeights.delta);
    }
    const result = weight * total;
    return Number.isFinite(result) ? result : 0;
  };

  const docTitleScore = scoreField(docTitleAnalysis, avgTitleLength, resolvedWeights.title);
  const docHeadingScore = scoreField(docHeadingAnalysis, avgHeadingLength, resolvedWeights.heading);
  const docBodyScore = scoreField(docBodyAnalysis, avgBodyLength, resolvedWeights.body);
  const docScore = docTitleScore + docHeadingScore + docBodyScore;

  const passageScores: number[] = [];
  let bestPassageIndex = 0;
  let bestPassageRaw = 0;
  const titleScoreCache = new Map<FieldAnalysis, number>();
  const headingScoreCache = new Map<FieldAnalysis, number>();
  for (let index = 0; index < passageCount; index += 1) {
    const titleAnalysis = analyzed.passageTitle[index]!;
    let titleScore = titleScoreCache.get(titleAnalysis);
    if (titleScore === undefined) {
      titleScore = scoreField(titleAnalysis, avgTitleLength, resolvedWeights.title);
      titleScoreCache.set(titleAnalysis, titleScore);
    }
    const headingAnalysis = analyzed.passageHeading[index]!;
    let headingScore = headingScoreCache.get(headingAnalysis);
    if (headingScore === undefined) {
      headingScore = scoreField(headingAnalysis, avgHeadingLength, resolvedWeights.heading);
      headingScoreCache.set(headingAnalysis, headingScore);
    }
    const bodyScore = scoreField(
      analyzed.passageBody[index]!,
      avgPassageLength,
      resolvedWeights.body,
    );
    const passageScore = titleScore + headingScore + bodyScore;
    passageScores.push(passageScore);
    if (passageScore > bestPassageRaw) {
      bestPassageRaw = passageScore;
      bestPassageIndex = index;
    }
  }

  const bestPassageScore = resolvedWeights.bestPassage * bestPassageRaw;
  const rawTotal = bestPassageScore + resolvedWeights.beta * docScore;
  const score = Number.isFinite(rawTotal) ? Math.max(0, rawTotal) : 0;

  const matchedSet = new Set<string>();
  for (const analysis of [docTitleAnalysis, docHeadingAnalysis, docBodyAnalysis]) {
    for (const [stem, count] of analysis.tf) {
      if (count > 0 && queryWeights.has(stem)) matchedSet.add(stem);
    }
  }
  const matchedTerms = queryStemList.filter((stem) => matchedSet.has(stem));

  return {
    score,
    docScore,
    bestPassageScore,
    maxPassageScore: bestPassageScore,
    beta: resolvedWeights.beta,
    bestPassageIndex,
    passageCount,
    fieldScores: {
      title: docTitleScore,
      heading: docHeadingScore,
      body: docBodyScore,
      doc: docScore,
      bestPassage: bestPassageScore,
    },
    passageScores,
    matchedTerms,
    queryTerms: [...queryStemList],
    effectiveQueryWeights: { ...prepared.effectiveQueryWeights },
    weights: resolvedWeights,
  };
}

export function scoreAnalyzedDocumentMaxPValue(
  prepared: PreparedMaxPScoring,
  analyzed: AnalyzedMaxPDocument,
): number {
  const { queryWeights, scoringEntries, stats, resolvedWeights } = prepared;
  const passageCount = analyzed.passageCount;
  if (passageCount === 0 || queryWeights.size === 0) return 0;
  const docTitleAnalysis = analyzed.docTitle;
  const docHeadingAnalysis = analyzed.docHeading;
  const docBodyAnalysis = analyzed.docBody;
  const avgPassageLength = finitePositive(
    stats.averagePassageLength,
    Math.max(1, docBodyAnalysis.length / Math.max(1, passageCount)),
  );
  const avgBodyLength = finitePositive(
    stats.averageBodyLength ?? stats.averageDocumentLength,
    Math.max(1, docBodyAnalysis.length),
  );
  const avgTitleLength = finitePositive(
    stats.averageTitleLength,
    Math.max(1, docTitleAnalysis.length),
  );
  const avgHeadingLength = finitePositive(
    stats.averageHeadingLength,
    Math.max(1, docHeadingAnalysis.length),
  );
  const scoreField = (
    analysis: FieldAnalysis,
    averageLength: number,
    weight: number,
  ): number => {
    if (weight <= 0 || analysis.length <= 0 || scoringEntries.length === 0) return 0;
    const avg = Math.max(1, averageLength);
    const norm = 1 - resolvedWeights.b + (resolvedWeights.b * analysis.length) / avg;
    let total = 0;
    for (const entry of scoringEntries) {
      const tf = analysis.tf.get(entry.stem) ?? 0;
      if (tf <= 0) continue;
      total +=
        entry.weightedIdf *
        ((tf * (resolvedWeights.k1 + 1)) / (tf + resolvedWeights.k1 * norm) +
          resolvedWeights.delta);
    }
    const result = weight * total;
    return Number.isFinite(result) ? result : 0;
  };
  const docTitleScore = scoreField(docTitleAnalysis, avgTitleLength, resolvedWeights.title);
  const docHeadingScore = scoreField(docHeadingAnalysis, avgHeadingLength, resolvedWeights.heading);
  const docBodyScore = scoreField(docBodyAnalysis, avgBodyLength, resolvedWeights.body);
  const docScore = docTitleScore + docHeadingScore + docBodyScore;
  let bestPassageRaw = 0;
  const titleScoreCache = new Map<FieldAnalysis, number>();
  const headingScoreCache = new Map<FieldAnalysis, number>();
  for (let index = 0; index < passageCount; index += 1) {
    const titleAnalysis = analyzed.passageTitle[index]!;
    let titleScore = titleScoreCache.get(titleAnalysis);
    if (titleScore === undefined) {
      titleScore = scoreField(titleAnalysis, avgTitleLength, resolvedWeights.title);
      titleScoreCache.set(titleAnalysis, titleScore);
    }
    const headingAnalysis = analyzed.passageHeading[index]!;
    let headingScore = headingScoreCache.get(headingAnalysis);
    if (headingScore === undefined) {
      headingScore = scoreField(headingAnalysis, avgHeadingLength, resolvedWeights.heading);
      headingScoreCache.set(headingAnalysis, headingScore);
    }
    const bodyScore = scoreField(analyzed.passageBody[index]!, avgPassageLength, resolvedWeights.body);
    const passageScore = titleScore + headingScore + bodyScore;
    if (passageScore > bestPassageRaw) bestPassageRaw = passageScore;
  }
  const bestPassageScore = resolvedWeights.bestPassage * bestPassageRaw;
  const rawTotal = bestPassageScore + resolvedWeights.beta * docScore;
  return Number.isFinite(rawTotal) ? Math.max(0, rawTotal) : 0;
}

export function scoreAnalyzedDocumentMaxP(
  queryTerms: QueryTermsInput,
  analyzed: AnalyzedMaxPDocument,
  corpusStats: MaxPCorpusStats = {},
  weights: MaxPWeights = {},
): MaxPDocumentScore {
  return scoreAnalyzedDocumentWithPrepared(
    prepareMaxPScoring(queryTerms, corpusStats, weights),
    analyzed,
  );
}

/* ========================================================================== */
/* 3. Bounded co-occurrence / RM3-style recall expansion                      */
/* ========================================================================== */

export interface CooccurrenceIndexDocument {
  id?: string | number;
  terms?: readonly string[];
  tokens?: readonly string[];
  text?: string;
}

export interface CooccurrenceCorpusIndex {
  documentCount?: number;
  corpusSize?: number;
  totalDocuments?: number;
  documents?:
    | readonly CooccurrenceIndexDocument[]
    | ReadonlyMap<string | number, CooccurrenceIndexDocument | readonly string[] | string>;
  postings?:
    | ReadonlyMap<string, readonly (string | number)[] | ReadonlySet<string | number> | number>
    | Readonly<Record<string, readonly (string | number)[] | number>>;
  documentFrequency?: NumericLookup;
  documentFrequencies?: NumericLookup;
  termDocFreq?: NumericLookup;
  df?: NumericLookup;
  cooccurrence?: ReadonlyMap<string, ReadonlyMap<string, number> | Readonly<Record<string, number>>>
    | Readonly<Record<string, Readonly<Record<string, number>>>>;
  termCooccurrence?: ReadonlyMap<string, ReadonlyMap<string, number> | Readonly<Record<string, number>>>
    | Readonly<Record<string, Readonly<Record<string, number>>>>;
  surfaceTerms?: ReadonlyMap<string, string> | Readonly<Record<string, string>>;
  /** Optional caller-owned per-candidate surface/noise/df metadata cache. */
  candidateMetaCache?: Map<
    string,
    { raw: string; noisy: boolean; minTermLength: number; df: number | null }
  >;
  /** Optional caller-owned per-anchor filtered direct-candidate cache. */
  anchorEntryCache?: Map<
    string,
    Array<{
      stem: string;
      raw: string;
      df: number;
      cIdf: number;
      count: number;
      logCount: number;
      baseScore: number;
      fallbackDf: boolean;
    }>
  >;
}

export type CooccurrenceCorpusIndexInput =
  | CooccurrenceCorpusIndex
  | readonly CooccurrenceIndexDocument[];

export interface CooccurrenceExpansionOptions {
  /** Maximum expansion terms returned (default 8, hard cap 64). */
  maxExpansionTerms?: number;
  /** Minimum document frequency for an expansion term (default 2). */
  minDocFreq?: number;
  /** Maximum document-frequency ratio in `(0, 1]` (default 0.35). */
  maxDocFreqRatio?: number;
  /** Local token window radius around an anchor occurrence (default 24). */
  windowSize?: number;
  /** Minimum expansion token length (default 2). */
  minTermLength?: number;
  /** Upper bound on normalized expansion weight (default 0.35). */
  maxExpansionWeightRatio?: number;
}

export interface RecallExpansionCandidate {
  /** Canonical Porter stem used for scoring. */
  term: string;
  /** Representative surface token from the corpus (or canonical stem). */
  surface: string;
  /** Normalized co-occurrence score in `(0, 1]`. */
  score: number;
  /** Bounded fusion weight `score * maxExpansionWeightRatio`. */
  weight: number;
  rawScore: number;
  idf: number;
  documentFrequency: number;
  docFreqRatio: number;
  cooccurrenceCount: number;
  anchors: string[];
}

export interface RecallExpansionResult {
  queryTerms: string[];
  anchors: string[];
  expandedTerms: RecallExpansionCandidate[];
  candidates: RecallExpansionCandidate[];
  expansionTerms: string[];
  expandedQueryTerms: string[];
  suppressed: boolean;
  suppressedReason: string | null;
  isExactClaimQuery: boolean;
  documentCount: number;
  applied: boolean;
  options: {
    maxExpansionTerms: number;
    minDocFreq: number;
    maxDocFreqRatio: number;
    windowSize: number;
    minTermLength: number;
    maxExpansionWeightRatio: number;
  };
}

const EXPANSION_NOISE_TERMS: ReadonlySet<string> = new Set([
  "fig", "figs", "figure", "figures", "table", "tables", "eq", "eqs", "equation",
  "section", "sections", "appendix", "supplement", "supplementary", "abstract",
  "introduction", "background", "objective", "objectives", "method", "methods",
  "result", "results", "conclusion", "conclusions", "discussion", "reference",
  "references", "study", "studies", "trial", "trials", "group", "groups",
  "patient", "patients", "data", "analysis", "significant", "significantly",
  "compare", "compared", "association", "associated", "effect", "effects",
  "risk", "risks", "level", "levels", "value", "values", "mean", "median",
  "range", "total", "number", "using", "used", "use", "based", "show", "showed",
  "shows", "shown", "found", "observe", "observed", "report", "reported",
  "include", "included", "including", "respectively", "however", "therefore",
  "doi", "pmid", "pmcid", "copyright", "supplemental", "online", "available",
]);

const EXACT_CLAIM_QUOTED = /["“”][^"“”\n]{1,160}["“”]/u;
const EXACT_CLAIM_VERSION = /\bv?\d+(?:\.\d+){1,4}\b/u;
const EXACT_CLAIM_QUANTITY =
  /\b\d+(?:[.,]\d+)?\s*(?:%|mg|µg|μg|ug|ng|ml|cl|dl|l|kg|g|mm|cm|m|km|hz|khz|mhz|ghz|ms|sec|s|min|minutes?|h|hours?|days?|weeks?|months?|years?|fold|x)\b/iu;

function detectExactClaimQuery(rawEntries: readonly string[]): string | null {
  const joined = rawEntries.join(" ").trim();
  if (joined.length === 0) return null;
  if (EXACT_CLAIM_QUOTED.test(joined)) return "quoted_phrase";
  if (EXACT_CLAIM_VERSION.test(joined)) return "version_literal";
  if (EXACT_CLAIM_QUANTITY.test(joined)) return "numeric_quantity";
  const tokens = joined.match(/[\p{L}\p{N}]+(?:[-_./#][\p{L}\p{N}]+)*/gu) ?? [];
  if (tokens.length === 1) {
    const only = tokens[0]!;
    const structured = /[\d_./#-]/u.test(only) || /^[A-Z]{2,}$/u.test(only);
    if (structured) return "single_exact_identifier";
  }
  return null;
}

interface NormalizedExpansionOptions {
  maxExpansionTerms: number;
  minDocFreq: number;
  maxDocFreqRatio: number;
  windowSize: number;
  minTermLength: number;
  maxExpansionWeightRatio: number;
}

function resolveExpansionOptions(
  options: CooccurrenceExpansionOptions | null | undefined,
): NormalizedExpansionOptions {
  const source = options !== null && typeof options === "object" ? options : {};
  const maxTermsRaw = finiteNonNegative(source.maxExpansionTerms, 8);
  const minDfRaw = finiteNonNegative(source.minDocFreq, 2);
  const ratioRaw = finiteNonNegative(source.maxDocFreqRatio, 0.35);
  const windowRaw = finitePositive(source.windowSize, 24);
  const minLenRaw = finitePositive(source.minTermLength, 2);
  const weightRatioRaw = finiteNonNegative(source.maxExpansionWeightRatio, 0.35);
  return {
    maxExpansionTerms: Math.min(64, Math.floor(maxTermsRaw)),
    minDocFreq: Math.max(1, Math.floor(minDfRaw)),
    maxDocFreqRatio: ratioRaw > 0 ? clampNumber(ratioRaw, 1e-6, 1) : 1e-6,
    windowSize: clampNumber(Math.floor(windowRaw), 1, 128),
    minTermLength: clampNumber(Math.floor(minLenRaw), 2, 32),
    maxExpansionWeightRatio: clampNumber(weightRatioRaw, 0, 1),
  };
}

interface IndexedCorpusDocument {
  id: string;
  tokens: string[];
  exactOrder: boolean;
}

interface PreparedCorpusIndex {
  documents: IndexedCorpusDocument[];
  computedDf: Map<string, number>;
  explicitDfMaps: NumericLookup[];
  directCooccurrence: Map<string, Map<string, number>>;
  surfaceByStem: Map<string, string>;
  explicitSurfaceTerms?: ReadonlyMap<string, string> | Readonly<Record<string, string>>;
  anchorEntryCache?: CooccurrenceCorpusIndex["anchorEntryCache"];
  candidateMetaCache?: CooccurrenceCorpusIndex["candidateMetaCache"];
  documentsUniqueTokens: boolean;
  documentCount: number;
  documentCountExplicit: boolean;
}

function surfaceForStem(prepared: PreparedCorpusIndex, stem: string): string {
  const explicit = prepared.explicitSurfaceTerms;
  if (explicit instanceof Map) {
    const surface = explicit.get(stem);
    if (typeof surface === "string" && surface.length > 0) return surface;
  } else if (explicit !== undefined && explicit !== null && typeof explicit === "object") {
    if (Object.prototype.hasOwnProperty.call(explicit, stem)) {
      const surface = (explicit as Readonly<Record<string, unknown>>)[stem];
      if (typeof surface === "string" && surface.length > 0) return surface;
    }
  }
  return prepared.surfaceByStem.get(stem) ?? stem;
}

function normalizeIndexObject(input: CooccurrenceCorpusIndexInput | null | undefined): CooccurrenceCorpusIndex {
  if (Array.isArray(input)) return { documents: input } as CooccurrenceCorpusIndex;
  if (input instanceof Map) {
    return { documents: input as ReadonlyMap<string | number, CooccurrenceIndexDocument | readonly string[] | string> } as CooccurrenceCorpusIndex;
  }
  if (input !== null && typeof input === "object") return input as CooccurrenceCorpusIndex;
  return {};
}

const STEM_KEY_CACHE_LIMIT = 131_072;
const stemKeyCache = new Map<string, string>();

function stemKeyOf(rawTerm: string): string {
  const lowered = rawTerm.toLowerCase().trim();
  if (lowered.length === 0) return "";
  const cached = stemKeyCache.get(lowered);
  if (cached !== undefined) return cached;
  let result: string;
  if (/^[\p{L}\p{N}]+$/u.test(lowered)) {
    result = lexicalPorterStem(lowered);
  } else {
    const tokens = rawTokensFromText(lowered);
    result = tokens.length === 0 ? "" : lexicalPorterStem(tokens[0]!);
  }
  if (stemKeyCache.size >= STEM_KEY_CACHE_LIMIT) stemKeyCache.clear();
  stemKeyCache.set(lowered, result);
  return result;
}

/** Pre-warm the normalized stem-key cache for a corpus vocabulary. */
export function warmStemKeyCache(terms: Iterable<string>): void {
  for (const term of terms) stemKeyOf(term);
}

/** Deterministic normalized stem key used for co-occurrence neighbor keys. */
export function normalizedStemKey(term: string): string {
  return stemKeyOf(term);
}

/** Pre-warm candidate surface/noise/df metadata for a corpus vocabulary. */
export function prewarmCandidateMetaCache(
  cache: Map<string, { raw: string; noisy: boolean; minTermLength: number; df: number | null }>,
  candidates: Iterable<string>,
  surfaceByStem: ReadonlyMap<string, string>,
  df: ReadonlyMap<string, number>,
  minTermLength = 2,
): void {
  for (const candidate of candidates) {
    if (cache.has(candidate)) continue;
    const raw = surfaceByStem.get(candidate);
    if (raw === undefined || raw.length === 0) continue;
    const noisy = isExpansionNoiseTerm(candidate, raw, minTermLength);
    const dfValue = noisy ? null : df.get(candidate) ?? df.get(raw) ?? null;
    cache.set(candidate, { raw, noisy, minTermLength, df: dfValue });
  }
}

function stemSequenceOf(
  text: string,
  surfaceByStem?: Map<string, string>,
): string[] {
  const stems: string[] = [];
  for (const raw of rawTokensFromText(text)) {
    const stem = lexicalPorterStem(raw);
    if (stem.length > 0) {
      stems.push(stem);
      if (surfaceByStem !== undefined) populateSurface(surfaceByStem, stem, raw);
    }
  }
  return stems;
}

function documentTextFromEntry(entry: CooccurrenceIndexDocument | readonly string[] | string): string {
  if (typeof entry === "string") return entry;
  if (Array.isArray(entry)) {
    return (entry as readonly string[]).filter((part) => typeof part === "string").join(" ");
  }
  if (entry !== null && typeof entry === "object") {
    const doc = entry as CooccurrenceIndexDocument;
    if (Array.isArray(doc.terms)) return doc.terms.filter((part) => typeof part === "string").join(" ");
    if (Array.isArray(doc.tokens)) return doc.tokens.filter((part) => typeof part === "string").join(" ");
    if (typeof doc.text === "string") return doc.text;
  }
  return "";
}

function documentIdFromEntry(
  entry: CooccurrenceIndexDocument | readonly string[] | string,
  fallback: string,
): string {
  if (entry !== null && typeof entry === "object" && !Array.isArray(entry)) {
    const id = (entry as CooccurrenceIndexDocument).id;
    if (typeof id === "string" && id.length > 0) return id;
    if (typeof id === "number" && Number.isFinite(id)) return String(id);
  }
  return fallback;
}

function populateSurface(
  surfaceByStem: Map<string, string>,
  stem: string,
  raw: string,
): void {
  if (stem.length === 0 || raw.length === 0) return;
  if (!surfaceByStem.has(stem)) surfaceByStem.set(stem, raw);
}

const normalizedCooccurrenceCache = new WeakMap<object, Map<string, number>>();

function mergeDirectCooccurrence(
  target: Map<string, Map<string, number>>,
  lookup:
    | ReadonlyMap<string, ReadonlyMap<string, number> | Readonly<Record<string, number>>>
    | Readonly<Record<string, Readonly<Record<string, number>>>>
    | undefined,
): void {
  if (lookup === undefined || lookup === null) return;
  const addNormalized = (anchor: string, normalized: Map<string, number>): void => {
    const existing = target.get(anchor);
    if (existing === undefined) {
      target.set(anchor, normalized);
      return;
    }
    if (existing === normalized) return;
    const merged = new Map<string, number>(existing);
    for (const [neighbor, count] of normalized) {
      merged.set(neighbor, (merged.get(neighbor) ?? 0) + count);
    }
    target.set(anchor, merged);
  };
  const process = (
    key: string,
    neighbors: ReadonlyMap<string, number> | Readonly<Record<string, number>> | undefined,
  ): void => {
    const anchor = stemKeyOf(key);
    if (anchor.length === 0 || neighbors === undefined || neighbors === null) return;
    if (neighbors instanceof Map) {
      let normalized = normalizedCooccurrenceCache.get(neighbors as object);
      if (normalized === undefined) {
        normalized = new Map<string, number>();
        for (const [neighborKey, count] of neighbors) {
          if (typeof count !== "number" || !Number.isFinite(count) || count <= 0) continue;
          const neighbor = stemKeyOf(neighborKey);
          if (neighbor.length === 0) continue;
          normalized.set(neighbor, (normalized.get(neighbor) ?? 0) + count);
        }
        normalizedCooccurrenceCache.set(neighbors as object, normalized);
      }
      addNormalized(anchor, normalized);
      return;
    }
    if (typeof neighbors !== "object") return;
    let map = target.get(anchor);
    if (map === undefined) {
      map = new Map<string, number>();
      target.set(anchor, map);
    }
    for (const neighborKey of Object.keys(neighbors)) {
      const count = (neighbors as Readonly<Record<string, unknown>>)[neighborKey];
      if (typeof count !== "number" || !Number.isFinite(count) || count <= 0) continue;
      const neighbor = stemKeyOf(neighborKey);
      if (neighbor.length === 0) continue;
      map.set(neighbor, (map.get(neighbor) ?? 0) + count);
    }
  };
  if (lookup instanceof Map) {
    for (const [key, neighbors] of lookup) process(String(key), neighbors);
  } else if (typeof lookup === "object") {
    for (const key of Object.keys(lookup)) {
      const neighbors = (lookup as Readonly<Record<string, Readonly<Record<string, number>>>>)[key];
      process(key, neighbors);
    }
  }
}

function prepareCorpusIndex(input: CooccurrenceCorpusIndexInput | null | undefined): PreparedCorpusIndex {
  const index = normalizeIndexObject(input);
  const documents: IndexedCorpusDocument[] = [];
  const computedDf = new Map<string, number>();
  const surfaceByStem = new Map<string, string>();
  const directCooccurrence = new Map<string, Map<string, number>>();

  // Explicit document-frequency maps (checked in deterministic order).
  const explicitDfMaps: NumericLookup[] = [];
  for (const candidate of [index.documentFrequency, index.documentFrequencies, index.termDocFreq, index.df]) {
    if (candidate !== undefined && candidate !== null) explicitDfMaps.push(candidate);
  }

  // Documents array or map.
  if (Array.isArray(index.documents)) {
    let fallbackId = 0;
    for (const entry of index.documents) {
      const id = documentIdFromEntry(entry, `doc-${fallbackId}`);
      fallbackId += 1;
      const tokens = stemSequenceOf(documentTextFromEntry(entry), surfaceByStem);
      documents.push({ id, tokens, exactOrder: true });
    }
  } else if (index.documents instanceof Map) {
    for (const [key, entry] of index.documents) {
      const id = String(key);
      const tokens = stemSequenceOf(documentTextFromEntry(entry), surfaceByStem);
      documents.push({ id, tokens, exactOrder: true });
    }
  }

  // Postings fallback when no docs were supplied.
  let documentsUniqueTokens = false;
  if (documents.length === 0 && index.postings !== undefined && index.postings !== null) {
    const docTerms = new Map<string, string[]>();
    const postingsLookup = index.postings;
    const processPosting = (
      term: string,
      value: readonly (string | number)[] | ReadonlySet<string | number> | number,
    ): void => {
      const stem = stemKeyOf(term);
      if (stem.length === 0) return;
      populateSurface(surfaceByStem, stem, term.toLowerCase());
      if (typeof value === "number") {
        if (Number.isFinite(value) && value > 0) {
          const existing = lookupNumeric(index.documentFrequency, stem) ??
            lookupNumeric(index.documentFrequencies, stem) ??
            lookupNumeric(index.termDocFreq, stem) ??
            lookupNumeric(index.df, stem);
          if (existing === undefined) computedDf.set(stem, Math.max(computedDf.get(stem) ?? 0, Math.floor(value)));
        }
        return;
      }
      const values = value instanceof Set ? [...value] : Array.isArray(value) ? value : [];
      for (const rawDocId of values) {
        const docId = String(rawDocId);
        let tokens = docTerms.get(docId);
        if (tokens === undefined) {
          tokens = [stem];
          docTerms.set(docId, tokens);
        } else if (!tokens.includes(stem)) {
          tokens.push(stem);
        }
      }
    };
    if (postingsLookup instanceof Map) {
      for (const [term, value] of postingsLookup) processPosting(term, value);
    } else if (typeof postingsLookup === "object") {
      const record = postingsLookup as Readonly<Record<string, readonly (string | number)[] | number>>;
      for (const term of Object.keys(record)) processPosting(term, record[term]!);
    }
    for (const [docId, tokens] of docTerms) {
      documents.push({ id: docId, tokens, exactOrder: false });
    }
    documentsUniqueTokens = true;
  }

  // Compute document frequencies from document token sets.
  if (documents.length > 0) {
    for (const doc of documents) {
      if (documentsUniqueTokens) {
        for (const stem of doc.tokens) {
          computedDf.set(stem, (computedDf.get(stem) ?? 0) + 1);
        }
      } else {
        const unique = new Set(doc.tokens);
        for (const stem of unique) {
          computedDf.set(stem, (computedDf.get(stem) ?? 0) + 1);
        }
      }
    }
  }

  // Surface terms passed explicitly (looked up lazily to avoid copying the
  // full corpus surface map on every expansion call).
  const explicitSurfaceTerms =
    index.surfaceTerms !== undefined && index.surfaceTerms !== null
      ? index.surfaceTerms
      : undefined;

  mergeDirectCooccurrence(directCooccurrence, index.cooccurrence);
  mergeDirectCooccurrence(directCooccurrence, index.termCooccurrence);

  let explicitCount: number | undefined;
  for (const candidate of [index.documentCount, index.corpusSize, index.totalDocuments]) {
    if (typeof candidate === "number" && Number.isFinite(candidate) && candidate > 0) {
      explicitCount = candidate;
      break;
    }
  }
  const uniqueDocIds = new Set(documents.map((doc) => doc.id)).size;
  let documentCount = explicitCount ?? (uniqueDocIds > 0 ? uniqueDocIds : 0);
  const documentCountExplicit = documentCount > 0;
  if (documentCount <= 0) {
    let maxDf = 0;
    for (const candidateMaps of [computedDf, ...explicitDfMaps]) {
      for (const value of candidateMaps instanceof Map ? candidateMaps.values() : Object.values(candidateMaps)) {
        if (typeof value === "number" && Number.isFinite(value) && value > maxDf) maxDf = value;
      }
    }
    documentCount = Math.max(1, maxDf);
  }

  return {
    documents,
    computedDf,
    explicitDfMaps,
    directCooccurrence,
    surfaceByStem,
    ...(explicitSurfaceTerms !== undefined ? { explicitSurfaceTerms } : {}),
    ...(index.anchorEntryCache !== undefined
      ? { anchorEntryCache: index.anchorEntryCache }
      : {}),
    ...(index.candidateMetaCache !== undefined
      ? { candidateMetaCache: index.candidateMetaCache }
      : {}),
    documentsUniqueTokens,
    documentCount,
    documentCountExplicit,
  };
}

function lookupDfForStem(prepared: PreparedCorpusIndex, stem: string, raw?: string): number | undefined {
  for (const map of prepared.explicitDfMaps) {
    if (map instanceof Map) {
      const direct = map.get(stem);
      if (typeof direct === "number" && Number.isFinite(direct)) return Math.max(0, direct);
      if (raw !== undefined && raw !== stem) {
        const rawValue = map.get(raw);
        if (typeof rawValue === "number" && Number.isFinite(rawValue)) {
          return Math.max(0, rawValue);
        }
      }
    } else if (typeof map === "object" && map !== null) {
      if (Object.prototype.hasOwnProperty.call(map, stem)) {
        const value = (map as Readonly<Record<string, unknown>>)[stem];
        if (typeof value === "number" && Number.isFinite(value)) return Math.max(0, value);
      }
      if (raw !== undefined && raw !== stem && Object.prototype.hasOwnProperty.call(map, raw)) {
        const value = (map as Readonly<Record<string, unknown>>)[raw];
        if (typeof value === "number" && Number.isFinite(value)) return Math.max(0, value);
      }
    }
  }
  return prepared.computedDf.get(stem);
}

const EXPANSION_NOISE_CACHE_LIMIT = 131_072;
const expansionNoiseCache = new Map<string, boolean>();

function isExpansionNoiseTerm(stem: string, raw: string, minTermLength: number): boolean {
  const key = `${minTermLength}\u0000${stem}\u0000${raw}`;
  const cached = expansionNoiseCache.get(key);
  if (cached !== undefined) return cached;
  let noisy: boolean;
  if (stem.length < minTermLength) {
    noisy = true;
  } else if (!/\p{L}/u.test(stem)) {
    noisy = true;
  } else if (isRetrievalStopword(stem) || isRetrievalStopword(raw)) {
    noisy = true;
  } else {
    const canonicalRaw = canonicalLexicalWord(raw);
    noisy =
      isRetrievalStopword(canonicalRaw) ||
      EXPANSION_NOISE_TERMS.has(stem) ||
      EXPANSION_NOISE_TERMS.has(raw) ||
      EXPANSION_NOISE_TERMS.has(canonicalRaw);
  }
  if (expansionNoiseCache.size >= EXPANSION_NOISE_CACHE_LIMIT) expansionNoiseCache.clear();
  expansionNoiseCache.set(key, noisy);
  return noisy;
}

/** Query anchor stems the expansion scorer actually uses for `queryTerms`. */
export function normalizedQueryAnchorStems(queryTerms: QueryTermsInput): string[] {
  const normalizedQuery = normalizeQueryTerms(queryTerms);
  const anchors: string[] = [];
  for (const stem of normalizedQuery.contentStems.keys()) {
    const raw = normalizedQuery.rawByStem.get(stem) ?? stem;
    if (isExpansionNoiseTerm(stem, raw, 2)) continue;
    if (!/\p{L}/u.test(stem)) continue;
    anchors.push(stem);
  }
  return anchors;
}

/**
 * Bounded, pure corpus-statistics term expansion.
 *
 * Uses IDF-weighted local co-occurrence (or explicit co-occurrence counts)
 * over documents containing query anchors, combined with a strict noise and
 * document-frequency filter. Exact-claim queries (quoted phrases, versions,
 * numeric quantities, single structured identifiers) suppress expansion so
 * short exact lookups do not drift. Candidate weights are normalized and
 * capped by `maxExpansionWeightRatio`.
 */
export function expandRecallCandidatesWithCooccurrence(
  queryTerms: QueryTermsInput,
  corpusIndex: CooccurrenceCorpusIndexInput,
  options: CooccurrenceExpansionOptions = {},
): RecallExpansionResult {
  const resolved = resolveExpansionOptions(options);
  const normalizedQuery = normalizeQueryTerms(queryTerms);
  const rawEntries = normalizedQuery.rawEntries;
  const prepared = prepareCorpusIndex(corpusIndex);
  const exactClaimReason = detectExactClaimQuery(rawEntries);
  const isExactClaimQuery = exactClaimReason !== null;

  const anchors: string[] = [];
  const anchorWeights = new Map<string, number>();
  for (const [stem, weight] of normalizedQuery.contentStems) {
    const raw = normalizedQuery.rawByStem.get(stem) ?? stem;
    if (isExpansionNoiseTerm(stem, raw, 2)) continue;
    if (/\p{L}/u.test(stem) === false) continue;
    anchors.push(stem);
    anchorWeights.set(stem, weight);
  }
  const anchorSet = new Set(anchors);

  const baseResult = (overrides: Partial<RecallExpansionResult>): RecallExpansionResult => ({
    queryTerms: [...anchors],
    anchors: [...anchors],
    expandedTerms: [],
    candidates: [],
    expansionTerms: [],
    expandedQueryTerms: [...anchors],
    suppressed: false,
    suppressedReason: null,
    isExactClaimQuery,
    documentCount: prepared.documentCount,
    applied: false,
    options: {
      maxExpansionTerms: resolved.maxExpansionTerms,
      minDocFreq: resolved.minDocFreq,
      maxDocFreqRatio: resolved.maxDocFreqRatio,
      windowSize: resolved.windowSize,
      minTermLength: resolved.minTermLength,
      maxExpansionWeightRatio: resolved.maxExpansionWeightRatio,
    },
    ...overrides,
  });

  if (exactClaimReason !== null) {
    return baseResult({ suppressed: true, suppressedReason: exactClaimReason });
  }
  if (anchors.length === 0 || resolved.maxExpansionTerms === 0) {
    return baseResult({});
  }

  const anchorIdf = new Map<string, number>();
  for (const anchor of anchors) {
    const raw = normalizedQuery.rawByStem.get(anchor);
    const df = lookupDfForStem(prepared, anchor, raw) ?? 0;
    anchorIdf.set(anchor, bm25PlusIdf(prepared.documentCount, df));
  }

  // cooccurrenceByAnchor: anchor -> candidate -> count (local or doc level).
  const cooccurrenceByAnchor = new Map<string, Map<string, number>>();
  const addCooccurrence = (anchor: string, candidate: string, count: number): void => {
    if (anchor.length === 0 || candidate.length === 0 || count <= 0) return;
    let map = cooccurrenceByAnchor.get(anchor);
    if (map === undefined) {
      map = new Map<string, number>();
      cooccurrenceByAnchor.set(anchor, map);
    }
    map.set(candidate, (map.get(candidate) ?? 0) + count);
  };

  // Local window co-occurrence over ordered document token sequences, or
  // document-level co-occurrence for postings-only indexes.
  let documentCooccurrenceActive = false;
  for (const doc of prepared.documents) {
    if (doc.tokens.length === 0) continue;
    if (doc.exactOrder) {
      documentCooccurrenceActive = true;
      const window = resolved.windowSize;
      for (let position = 0; position < doc.tokens.length; position += 1) {
        const token = doc.tokens[position]!;
        if (!anchorSet.has(token)) continue;
        const from = Math.max(0, position - window);
        const to = Math.min(doc.tokens.length - 1, position + window);
        for (let neighborPosition = from; neighborPosition <= to; neighborPosition += 1) {
          if (neighborPosition === position) continue;
          const neighbor = doc.tokens[neighborPosition]!;
          if (neighbor === token || anchorSet.has(neighbor)) continue;
          addCooccurrence(token, neighbor, 1);
        }
      }
    } else {
      const unique = prepared.documentsUniqueTokens ? doc.tokens : [...new Set(doc.tokens)];
      let anchorInDoc = false;
      let outsideInDoc = false;
      for (const token of unique) {
        if (anchorSet.has(token)) anchorInDoc = true;
        else outsideInDoc = true;
      }
      if (!anchorInDoc || !outsideInDoc) continue;
      documentCooccurrenceActive = true;
      for (const anchor of unique) {
        if (!anchorSet.has(anchor)) continue;
        for (const neighbor of unique) {
          if (neighbor === anchor || anchorSet.has(neighbor)) continue;
          addCooccurrence(anchor, neighbor, 1);
        }
      }
    }
  }

  const anchorEntryCache = prepared.anchorEntryCache;
  // Explicit co-occurrence maps.
  if (documentCooccurrenceActive && anchorEntryCache === undefined) {
    for (const anchor of anchors) {
      const direct = prepared.directCooccurrence.get(anchor);
      if (direct === undefined) continue;
      for (const [candidate, count] of direct) addCooccurrence(anchor, candidate, count);
    }
  }

  interface ScoredCandidate {
    stem: string;
    rawScore: number;
    cooccurrenceCount: number;
    anchors: string[];
  }
  const scored = new Map<string, ScoredCandidate>();
  const cacheOptionsTag = `${prepared.documentCount}\u0000${
    prepared.documentCountExplicit ? 1 : 0
  }\u0000${resolved.minDocFreq}\u0000${resolved.maxDocFreqRatio}\u0000${resolved.minTermLength}`;

  for (const anchor of anchors) {
    const aIdf = anchorIdf.get(anchor) ?? 1;
    const aWeight = anchorWeights.get(anchor) ?? 1;
    if (anchorEntryCache === undefined) {
      const map = documentCooccurrenceActive
        ? cooccurrenceByAnchor.get(anchor)
        : prepared.directCooccurrence.get(anchor);
      if (map === undefined) continue;
      for (const [candidate, count] of map) {
        if (candidate === anchor || anchorSet.has(candidate)) continue;
        const candidateRaw = surfaceForStem(prepared, candidate);
        if (isExpansionNoiseTerm(candidate, candidateRaw, resolved.minTermLength)) continue;
        const candidateDf = lookupDfForStem(prepared, candidate, candidateRaw);
        const df = candidateDf ?? Math.max(1, Math.min(prepared.documentCount, Math.ceil(count)));
        if (df < resolved.minDocFreq) continue;
        if (prepared.documentCountExplicit && prepared.documentCount > 0) {
          const ratio = df / prepared.documentCount;
          if (ratio > resolved.maxDocFreqRatio) continue;
        }
        const cIdf = bm25PlusIdf(prepared.documentCount, df);
        const rawScore = aWeight * aIdf * cIdf * Math.log1p(count);
        if (!(rawScore > 0)) continue;
        let existing = scored.get(candidate);
        if (existing === undefined) {
          existing = { stem: candidate, rawScore: 0, cooccurrenceCount: 0, anchors: [] };
          scored.set(candidate, existing);
        }
        existing.rawScore += rawScore;
        existing.cooccurrenceCount += count;
        if (!existing.anchors.includes(anchor)) existing.anchors.push(anchor);
      }
      continue;
    }
    const directMap = prepared.directCooccurrence.get(anchor);
    const docMap = documentCooccurrenceActive ? cooccurrenceByAnchor.get(anchor) : undefined;
    const hasDocExtra = docMap !== undefined && docMap.size > 0;
    const applyEntry = (entry: {
      stem: string;
      raw: string;
      df: number;
      cIdf: number;
      count: number;
      logCount: number;
      baseScore: number;
      fallbackDf: boolean;
    }): void => {
      const candidate = entry.stem;
      if (candidate === anchor || anchorSet.has(candidate)) return;
      const extra = hasDocExtra ? docMap.get(candidate) ?? 0 : 0;
      const combined = entry.count + extra;
      let cIdf = entry.cIdf;
      if (entry.fallbackDf) {
        const df = Math.max(1, Math.min(prepared.documentCount, Math.ceil(combined)));
        if (df < resolved.minDocFreq) return;
        if (prepared.documentCountExplicit && prepared.documentCount > 0) {
          const ratio = df / prepared.documentCount;
          if (ratio > resolved.maxDocFreqRatio) return;
        }
        cIdf = bm25PlusIdf(prepared.documentCount, df);
      }
      const rawScore =
        !entry.fallbackDf && extra === 0 && aWeight === 1
          ? entry.baseScore
          : aWeight * aIdf * cIdf * (extra === 0 ? entry.logCount : Math.log1p(combined));
      if (!(rawScore > 0)) return;
      let existing = scored.get(candidate);
      if (existing === undefined) {
        existing = { stem: candidate, rawScore: 0, cooccurrenceCount: 0, anchors: [] };
        scored.set(candidate, existing);
      }
      existing.rawScore += rawScore;
      existing.cooccurrenceCount += combined;
      if (!existing.anchors.includes(anchor)) existing.anchors.push(anchor);
    };
    const cacheKey = `${anchor}\u0000${cacheOptionsTag}`;
    let entries = anchorEntryCache.get(cacheKey);
    let builtNow = false;
    if (entries === undefined) {
      builtNow = true;
      entries = [];
      const metaCache = prepared.candidateMetaCache;
      if (directMap !== undefined) {
        for (const [candidate, count] of directMap) {
          let meta = metaCache?.get(candidate);
          if (meta === undefined || meta.minTermLength !== resolved.minTermLength) {
            const candidateRaw = surfaceForStem(prepared, candidate);
            const noisy = isExpansionNoiseTerm(candidate, candidateRaw, resolved.minTermLength);
            const dfValue = noisy ? null : lookupDfForStem(prepared, candidate, candidateRaw) ?? null;
            meta = {
              raw: candidateRaw,
              noisy,
              minTermLength: resolved.minTermLength,
              df: dfValue,
            };
            if (metaCache !== undefined) metaCache.set(candidate, meta);
          }
          if (meta.noisy) continue;
          const candidateRaw = meta.raw;
          const candidateDf = meta.df === null ? undefined : meta.df;
          let entry: {
            stem: string;
            raw: string;
            df: number;
            cIdf: number;
            count: number;
            logCount: number;
            baseScore: number;
            fallbackDf: boolean;
          };
          if (candidateDf === undefined) {
            entry = {
              stem: candidate,
              raw: candidateRaw,
              df: 0,
              cIdf: 0,
              count,
              logCount: Math.log1p(count),
              baseScore: 0,
              fallbackDf: true,
            };
          } else {
            if (candidateDf < resolved.minDocFreq) continue;
            if (prepared.documentCountExplicit && prepared.documentCount > 0) {
              const ratio = candidateDf / prepared.documentCount;
              if (ratio > resolved.maxDocFreqRatio) continue;
            }
            entry = {
              stem: candidate,
              raw: candidateRaw,
              df: candidateDf,
              cIdf: bm25PlusIdf(prepared.documentCount, candidateDf),
              count,
              logCount: Math.log1p(count),
              baseScore:
                aIdf *
                bm25PlusIdf(prepared.documentCount, candidateDf) *
                Math.log1p(count),
              fallbackDf: false,
            };
          }
          entries.push(entry);
          applyEntry(entry);
        }
      }
      anchorEntryCache.set(cacheKey, entries);
    } else {
    }
    if (!builtNow) {
      for (const entry of entries) applyEntry(entry);
    }
    if (docMap !== undefined && docMap.size > 0) {
      for (const [candidate, count] of docMap) {
        if (directMap !== undefined && directMap.has(candidate)) continue;
        if (candidate === anchor || anchorSet.has(candidate)) continue;
        const candidateRaw = surfaceForStem(prepared, candidate);
        if (isExpansionNoiseTerm(candidate, candidateRaw, resolved.minTermLength)) continue;
        const candidateDf = lookupDfForStem(prepared, candidate, candidateRaw);
        const df = candidateDf ?? Math.max(1, Math.min(prepared.documentCount, Math.ceil(count)));
        if (df < resolved.minDocFreq) continue;
        if (prepared.documentCountExplicit && prepared.documentCount > 0) {
          const ratio = df / prepared.documentCount;
          if (ratio > resolved.maxDocFreqRatio) continue;
        }
        const cIdf = bm25PlusIdf(prepared.documentCount, df);
        const rawScore = aWeight * aIdf * cIdf * Math.log1p(count);
        if (!(rawScore > 0)) continue;
        let existing = scored.get(candidate);
        if (existing === undefined) {
          existing = { stem: candidate, rawScore: 0, cooccurrenceCount: 0, anchors: [] };
          scored.set(candidate, existing);
        }
        existing.rawScore += rawScore;
        existing.cooccurrenceCount += count;
        if (!existing.anchors.includes(anchor)) existing.anchors.push(anchor);
      }
    }
  }

  const ordered = [...scored.values()].sort((left, right) => {
    if (right.rawScore !== left.rawScore) return right.rawScore - left.rawScore;
    if (right.cooccurrenceCount !== left.cooccurrenceCount) {
      return right.cooccurrenceCount - left.cooccurrenceCount;
    }
    return left.stem.localeCompare(right.stem);
  }).slice(0, resolved.maxExpansionTerms);

  const topScore = ordered.length > 0 ? Math.max(ordered[0]!.rawScore, 1e-12) : 1;
  const candidates: RecallExpansionCandidate[] = ordered.map((entry) => {
    const rawSurface = surfaceForStem(prepared, entry.stem);
    const df = lookupDfForStem(prepared, entry.stem, rawSurface) ??
      Math.max(1, Math.min(prepared.documentCount, Math.ceil(entry.cooccurrenceCount)));
    const idf = bm25PlusIdf(prepared.documentCount, df);
    const score = clampNumber(entry.rawScore / topScore, 0, 1);
    return {
      term: entry.stem,
      surface: rawSurface,
      score,
      weight: score * resolved.maxExpansionWeightRatio,
      rawScore: entry.rawScore,
      idf,
      documentFrequency: df,
      docFreqRatio: prepared.documentCount > 0 ? df / prepared.documentCount : 0,
      cooccurrenceCount: entry.cooccurrenceCount,
      anchors: entry.anchors.sort((left, right) => left.localeCompare(right)),
    };
  });

  const expansionTerms = candidates.map((candidate) => candidate.term);
  return baseResult({
    expandedTerms: candidates,
    candidates: [...candidates],
    expansionTerms,
    expandedQueryTerms: [...anchors, ...expansionTerms],
    applied: candidates.length > 0,
  });
}
