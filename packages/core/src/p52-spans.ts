/**
 * W52 §4.2 — final excerpt coverage checks.
 *
 * A packed result is only supported when the **returned excerpts** still
 * contain every decisive quote from the resolution basis. A document id, a
 * packed item header or a matching numeric value with a different unit is not
 * enough. This module is the pure, deterministic final gate before a resolved
 * value is returned:
 *
 *  - {@link findQuoteSpans} locates exact quote occurrences with UTF-16 code
 *    unit, Unicode code point and UTF-8 byte offsets (verbatim; no case or
 *    whitespace folding, so the returned offsets round-trip through
 *    `String.prototype.slice`).
 *  - {@link quoteEntailsValueUnit} checks that a quote actually states the
 *    requested exact value and unit; the unit is matched as a bounded phrase
 *    so the same value with a different unit (`4 hours` vs `4 days`) fails.
 *  - {@link checkExcerptCoverage} binds every required quote to the named
 *    source identity (`scopeId`, `evidenceId`/excerpt `id`, `contentHash`,
 *    optional `beliefId`) and verifies it occurs wholly inside one returned
 *    excerpt. Duplicate quotes in an unrelated source do not satisfy the
 *    requirement. A quote split across excerpts is reported separately and is
 *    not silently re-assembled. When the named live parent's `sourceContent`
 *    is supplied, a quote absent from the parent fails as ungrounded and a
 *    quote present on the parent but absent from the returned excerpts is
 *    reported as lost after packing (for example, under a tight token budget).
 *  - The returned set is checked against the caller's token budget using the
 *    packer's estimate by default, or measured per-excerpt `tokens` / a caller
 *    supplied estimator. Missing required support demotes the result.
 *
 * Everything is pure: no I/O, clock, model or randomness. The caller supplies
 * live state and authorization snapshots.
 */

import { estimateTokensCount } from "./excerpt.ts";
import { sha256Hex } from "./crypto.ts";
import {
  encodeUtf8,
  findUtf8ByteSpans,
  isUtf8CodePointBoundary,
  measureUtf8Prefix,
  verifyUtf8ByteSlice,
  verifyUtf8ByteSpan,
  type Utf8ByteLocator,
  type Utf8SpanReason,
} from "./utf8-spans.ts";
export {
  UTF8_BYTE_LOCATOR_UNIT,
  measureUtf8Prefix,
  readUtf8ByteSpan,
  utf16OffsetToUtf8Byte,
  utf8ByteToUtf16Offset,
  verifyUtf8ByteSlice,
  verifyUtf8ByteSpan,
  type ReadUtf8ByteSpanResult,
  type Utf8ByteLocator,
  type Utf8PrefixOffsets,
  type Utf8SpanReason,
  type VerifiedUtf8ByteSpan,
} from "./utf8-spans.ts";

/** One decisive quote that must survive into the returned excerpts. */
export interface RequiredQuote {
  /** Stable requirement label used in diagnostics; defaults to `requirement-N`. */
  id?: string;
  /** Verbatim quote from the named live parent. Must be non-empty. */
  quote: string;
  /** Source scope; when present, the excerpt must carry the same scope. */
  scopeId?: string;
  /** Evidence id; when present, the excerpt's `evidenceId` or `id` must match. */
  evidenceId?: string;
  /** Content digest; when present, the excerpt must carry the same digest. */
  contentHash?: string;
  /** Optional belief id; compared when the excerpt also carries one. */
  beliefId?: string;
  /**
   * Full content of the named live parent, when available. Supplying it
   * distinguishes an ungrounded quote from a quote lost during excerpt packing.
   */
  sourceContent?: string;
  /** Alias for sourceContent. */
  parentContent?: string;
  /** Optional authorized parent revision identifier. */
  revision?: string;
  /** Optional current active revision identifier (stale when different). */
  activeRevision?: string;
  /** Optional declarative UTF-8 byte locator on the parent/excerpt. */
  locator?: Utf8ByteLocator;
  /** Optional declared parent UTF-8 byte range. */
  byteStart?: number;
  byteEnd?: number;
  /** Expected exact value stated by the quote (for example `"4"`). */
  value?: string;
  /** Expected unit stated by the quote (for example `"hours"`). */
  unit?: string;
}

/** One excerpt actually returned to the reader. */
export interface ReturnedExcerpt {
  /** Excerpt or evidence id; used as the evidence id when `evidenceId` is omitted. */
  id?: string;
  /** Optional separate citation/excerpt id (diagnostic only). */
  excerptId?: string;
  scopeId?: string;
  evidenceId?: string;
  contentHash?: string;
  beliefId?: string;
  /** Returned excerpt text visible to the reader. */
  content: string;
  /** Optional parent revision identifier. */
  revision?: string;
  /** Optional parent-relative base offsets for this returned window. */
  byteStart?: number;
  byteEnd?: number;
  /** Measured reader tokens for this excerpt; defaults to the packer estimate. */
  tokens?: number;
}

/** One exact occurrence of a quote. Offsets are half-open (`start < end`). */
export interface QuoteSpan {
  /** Zero-based occurrence index among identical spans in the same text. */
  occurrence: number;
  /** UTF-16 code-unit offsets, safe for `String.prototype.slice`. */
  utf16Start: number;
  utf16End: number;
  /** Unicode code-point offsets (astral-safe; not grapheme clusters). */
  codePointStart: number;
  codePointEnd: number;
  /** UTF-8 byte offsets in the original text. */
  utf8ByteStart: number;
  utf8ByteEnd: number;
  /** Byte-offset aliases equal to utf8ByteStart/utf8ByteEnd. */
  byteStart: number;
  byteEnd: number;
}

/** A located required quote together with the excerpt that carries it. */
export interface QuoteMatch extends QuoteSpan {
  excerptIndex: number;
  excerptId?: string;
  scopeId?: string;
  evidenceId?: string;
  contentHash?: string;
  /** Parent-relative verified byte window when sourceContent is present. */
  parentUtf8ByteStart?: number;
  parentUtf8ByteEnd?: number;
  parentByteStart?: number;
  parentByteEnd?: number;
  sourceVerified?: boolean;
  revision?: string;
}

/** Stable, content-free reasons a required quote did not survive. */
export type ExcerptCoverageReason =
  | "empty_quote"
  | "quote_missing_from_source"
  | "value_unit_mismatch"
  | "quote_split_across_excerpts"
  | "source_mismatch"
  | "quote_lost_after_packing"
  | "quote_not_in_excerpts"
  | "over_budget"
  | "parent_unavailable"
  | "byte_range_mismatch"
  | "revision_mismatch"
  | "locator_invalid"
  | "stale_revision"
  | "invalid_locator"
  | "locator_split_code_point"
  | "locator_out_of_range"
  | "locator_quote_mismatch";

/** Per-requirement coverage outcome. */
export interface RequirementCoverage {
  id: string;
  quote: string;
  covered: boolean;
  /** First exact match in the first matching excerpt (when covered). */
  match?: QuoteMatch;
  /** All exact matches across matching excerpts, in excerpt order. */
  matches: QuoteMatch[];
  /** False only when `sourceContent` was supplied and omitted the quote. */
  groundedInSource?: boolean;
  /** Whether the quote itself entails the requested value and unit. */
  valueUnitMatched: boolean;
  /** Optional UTF-8 span reason when a declared locator failed. */
  spanReason?: Utf8SpanReason;
  /** True when the exact quote appears only in another source identity. */
  seenInOtherSource: boolean;
  /** True when the quote fragments span multiple matching excerpts. */
  splitAcrossExcerpts: boolean;
  reason?: ExcerptCoverageReason;
}

export interface ExcerptCoverageInput {
  requiredQuotes: readonly RequiredQuote[];
  excerpts: readonly ReturnedExcerpt[];
  /** Caller's output token budget; returned excerpts must fit inside it. */
  maxTokens?: number;
  /** Pure seam for a custom/measured token estimator (default: packer estimate). */
  estimateTokens?: (content: string) => number;
}

export interface ExcerptCoverageResult {
  /** True iff every required quote is covered and the token budget is met. */
  ok: boolean;
  /** Spec §4.2(5): true when missing support must demote the result. */
  demote: boolean;
  coveredCount: number;
  /** Requirement ids that were not covered. */
  missing: string[];
  requirements: RequirementCoverage[];
  /** Total tokens of the returned excerpts (measured or estimated). */
  usedTokens: number;
  budgetExceeded: boolean;
  maxTokens?: number;
  /** `"over_budget"` or the first failed requirement's reason. */
  reason?: ExcerptCoverageReason;
}

/**
 * All exact, case-sensitive occurrences of `quote` in `text`. Overlapping
 * occurrences are included in ascending offset order. Spans that would split
 * a UTF-16 surrogate pair / UTF-8 code point are rejected.
 */
export function findQuoteSpans(text: string, quote: string): QuoteSpan[] {
  if (
    typeof text !== "string" ||
    typeof quote !== "string" ||
    text.length === 0 ||
    quote.length === 0 ||
    quote.length > text.length
  ) {
    return [];
  }
  const textBytes = encodeUtf8(text);
  const quoteBytes = encodeUtf8(quote);
  const spans: QuoteSpan[] = [];
  let from = 0;
  let occurrence = 0;
  while (from <= text.length - quote.length) {
    const start = text.indexOf(quote, from);
    if (start === -1) break;
    const end = start + quote.length;
    const startOffsets = measureUtf8Prefix(text, start);
    const endOffsets = measureUtf8Prefix(text, end);
    if (startOffsets !== null && endOffsets !== null) {
      const byteBoundaryOk =
        isUtf8CodePointBoundary(textBytes, startOffsets.utf8ByteOffset) &&
        isUtf8CodePointBoundary(textBytes, endOffsets.utf8ByteOffset);
      if (
        byteBoundaryOk &&
        startOffsets.utf8ByteOffset <= endOffsets.utf8ByteOffset &&
        endOffsets.utf8ByteOffset <= textBytes.length &&
        endOffsets.utf8ByteOffset - startOffsets.utf8ByteOffset === quoteBytes.length &&
        text.slice(start, end) === quote
      ) {
        spans.push({
          occurrence,
          utf16Start: start,
          utf16End: end,
          codePointStart: startOffsets.codePointOffset,
          codePointEnd: endOffsets.codePointOffset,
          utf8ByteStart: startOffsets.utf8ByteOffset,
          utf8ByteEnd: endOffsets.utf8ByteOffset,
          byteStart: startOffsets.utf8ByteOffset,
          byteEnd: endOffsets.utf8ByteOffset,
        });
        occurrence += 1;
      }
    }
    from = start + 1;
  }
  return spans;
}

function normalizePhrase(value: string): string {
  return String(value ?? "")
    .normalize("NFC")
    .toLowerCase()
    .replace(/\s+/gu, " ")
    .trim();
}

function isWordLikeChar(char: string | undefined): boolean {
  return char !== undefined && /[\p{L}\p{N}]/u.test(char);
}

function charBefore(text: string, index: number): string | undefined {
  if (index <= 0) return undefined;
  const low = text.charCodeAt(index - 1);
  if (low >= 0xdc00 && low <= 0xdfff && index >= 2) {
    const high = text.charCodeAt(index - 2);
    if (high >= 0xd800 && high <= 0xdbff) return text.slice(index - 2, index);
  }
  return text[index - 1];
}

function charAt(text: string, index: number): string | undefined {
  if (index < 0 || index >= text.length) return undefined;
  const point = text.codePointAt(index);
  return point === undefined ? undefined : String.fromCodePoint(point);
}

function containsBoundedPhrase(
  haystack: string,
  needle: string,
  numericBoundary: boolean,
): boolean {
  if (needle.length === 0) return false;
  const startsDigit = /^[0-9]/u.test(needle);
  const endsDigit = /[0-9]$/u.test(needle);
  let from = 0;
  while (from <= haystack.length - needle.length) {
    const index = haystack.indexOf(needle, from);
    if (index === -1) return false;
    const before = charBefore(haystack, index);
    const after = charAt(haystack, index + needle.length);
    let bounded = !isWordLikeChar(before) && !isWordLikeChar(after);
    if (bounded && numericBoundary) {
      // Exact values must not match inside a different number: `4` is not
      // entailed by `40`, `4.5`, `4,000` or `-4`.
      if (
        startsDigit &&
        (before === "-" || before === "." || before === ",")
      ) {
        bounded = false;
      }
      if (
        endsDigit &&
        (after === "." || after === "," || after === ":")
      ) {
        bounded = false;
      }
    }
    if (bounded) return true;
    from = index + 1;
  }
  return false;
}

/** Unit variants are limited to bounded alphabetic singular/plural forms. */
function unitVariants(phrase: string): string[] {
  const variants = [phrase];
  const words = phrase.split(" ");
  const last = words[words.length - 1];
  if (last === undefined || !/^[\p{L}]{3,}$/u.test(last)) return variants;
  const stem = words.slice(0, -1);
  const push = (candidate: string): void => {
    if (!variants.includes(candidate)) variants.push(candidate);
  };
  if (last.endsWith("s")) {
    push([...stem, last.slice(0, -1)].join(" "));
    if (last.endsWith("es") && last.length >= 4) {
      push([...stem, last.slice(0, -2)].join(" "));
    }
  } else {
    push([...stem, `${last}s`].join(" "));
  }
  if (last.endsWith("e")) {
    push([...stem, `${last}n`].join(" "));
    push([...stem, `${last}en`].join(" "));
  }
  if (last.endsWith("en")) {
    push([...stem, last.slice(0, -1)].join(" "));
    push([...stem, last.slice(0, -2)].join(" "));
  }
  return variants;
}

function hasValueStartBoundary(
  haystack: string,
  index: number,
  phrase: string,
): boolean {
  const before = charBefore(haystack, index);
  if (isWordLikeChar(before)) return false;
  if (
    /^[0-9]/u.test(phrase) &&
    (before === "-" || before === "." || before === ",")
  ) {
    return false;
  }
  return true;
}

function bindsFollowingUnit(
  haystack: string,
  valueEnd: number,
  unitVariantsList: readonly string[],
): boolean {
  const lastValueChar = charBefore(haystack, valueEnd) ?? "";
  const valueEndsLetter = /^\p{L}$/u.test(lastValueChar);
  let position = valueEnd;
  // Zero or a short run of whitespace/punctuation may bind a value to its
  // unit (`4 hours`, `4-hour`, `4 (hours)`, `4%`); intervening letters or
  // digits (another measurement such as `4 days; 2 hours` or `4.5 hours`)
  // break the binding.
  let skipped = 0;
  while (position <= haystack.length && skipped <= 8) {
    for (const variant of unitVariantsList) {
      if (variant.length === 0) continue;
      if (!haystack.startsWith(variant, position)) continue;
      if (
        position === valueEnd &&
        valueEndsLetter &&
        /^\p{L}/u.test(variant)
      ) {
        continue;
      }
      if (isWordLikeChar(charAt(haystack, position + variant.length))) {
        continue;
      }
      return true;
    }
    if (position >= haystack.length) break;
    const char = charAt(haystack, position);
    if (char === undefined || !/[\p{P}\s]/u.test(char)) break;
    position += char.length;
    skipped += 1;
  }
  return false;
}

function valueIsBoundToUnit(
  haystack: string,
  valuePhrase: string,
  unitPhrase: string,
): boolean {
  const variants = unitVariants(unitPhrase);
  let from = 0;
  while (from <= haystack.length - valuePhrase.length) {
    const index = haystack.indexOf(valuePhrase, from);
    if (index === -1) return false;
    if (
      hasValueStartBoundary(haystack, index, valuePhrase) &&
      bindsFollowingUnit(haystack, index + valuePhrase.length, variants)
    ) {
      return true;
    }
    from = index + 1;
  }
  return false;
}

/**
 * True when `text` states the requested exact `value` and/or `unit` as
 * bounded, case-insensitive phrases. Values are matched exactly (no numeric
 * coercion); units additionally allow a bounded singular/plural variant so
 * `"hour"` / `"hours"` match while `"days"` never matches `"hours"`.
 *
 * When both `value` and `unit` are supplied they must bind as one measurement:
 * the value is immediately followed (allowing only whitespace/punctuation) by
 * that unit, so `"Approved for 4 days; 2 hours requested"` does not entail
 * `4 hours` merely because both tokens occur somewhere in the quote.
 */
export function quoteEntailsValueUnit(
  text: string,
  value?: string,
  unit?: string,
): boolean {
  const haystack = normalizePhrase(text);
  if (value !== undefined && unit !== undefined) {
    const valuePhrase = normalizePhrase(value);
    const unitPhrase = normalizePhrase(unit);
    if (valuePhrase.length === 0 || unitPhrase.length === 0) return false;
    return valueIsBoundToUnit(haystack, valuePhrase, unitPhrase);
  }
  if (value !== undefined) {
    const phrase = normalizePhrase(value);
    if (phrase.length === 0 || !containsBoundedPhrase(haystack, phrase, true)) {
      return false;
    }
  }
  if (unit !== undefined) {
    const phrase = normalizePhrase(unit);
    if (phrase.length === 0) return false;
    if (
      !unitVariants(phrase).some((variant) =>
        containsBoundedPhrase(haystack, variant, false),
      )
    ) {
      return false;
    }
  }
  return true;
}

function excerptEvidenceId(excerpt: ReturnedExcerpt): string | undefined {
  return excerpt.evidenceId ?? excerpt.id;
}

function excerptDisplayId(excerpt: ReturnedExcerpt): string | undefined {
  return excerpt.excerptId ?? excerpt.id ?? excerpt.evidenceId;
}

function matchesSourceIdentity(
  requirement: RequiredQuote,
  excerpt: ReturnedExcerpt,
): boolean {
  if (requirement.scopeId !== undefined && excerpt.scopeId !== requirement.scopeId) {
    return false;
  }
  if (requirement.evidenceId !== undefined) {
    if (excerptEvidenceId(excerpt) !== requirement.evidenceId) return false;
  }
  if (
    requirement.contentHash !== undefined &&
    excerpt.contentHash !== requirement.contentHash
  ) {
    return false;
  }
  if (
    requirement.revision !== undefined &&
    excerpt.revision !== undefined &&
    requirement.revision !== excerpt.revision
  ) {
    return false;
  }
  if (requirement.beliefId !== undefined) {
    if (excerpt.beliefId !== undefined) {
      if (excerpt.beliefId !== requirement.beliefId) return false;
    } else {
      const hasOtherIdentity =
        requirement.scopeId !== undefined ||
        requirement.evidenceId !== undefined ||
        requirement.contentHash !== undefined;
      if (!hasOtherIdentity && excerptEvidenceId(excerpt) !== requirement.beliefId) {
        return false;
      }
    }
  }
  return true;
}

function detectSplitAcrossExcerpts(
  contents: readonly string[],
  quote: string,
): boolean {
  if (contents.length < 2 || quote.length < 2) return false;
  for (let leftIndex = 0; leftIndex < contents.length; leftIndex += 1) {
    const left = contents[leftIndex] ?? "";
    for (let rightIndex = leftIndex + 1; rightIndex < contents.length; rightIndex += 1) {
      const right = contents[rightIndex] ?? "";
      if (left.length === 0 || right.length === 0) continue;
      for (let cut = 1; cut < quote.length; cut += 1) {
        const prefix = quote.slice(0, cut);
        const suffix = quote.slice(cut);
        if (left.endsWith(prefix) && right.startsWith(suffix)) return true;
        const trimmedPrefix = prefix.trimEnd();
        const trimmedSuffix = suffix.trimStart();
        if (
          trimmedPrefix.length > 0 &&
          trimmedSuffix.length > 0 &&
          (trimmedPrefix !== prefix || trimmedSuffix !== suffix) &&
          left.trimEnd().endsWith(trimmedPrefix) &&
          right.trimStart().startsWith(trimmedSuffix)
        ) {
          return true;
        }
      }
    }
  }
  return false;
}

function toQuoteMatch(
  span: QuoteSpan,
  excerptIndex: number,
  excerpt: ReturnedExcerpt,
  parent?: {
    byteStart: number;
    byteEnd: number;
    verified: boolean;
    revision?: string;
  },
): QuoteMatch {
  const excerptId = excerptDisplayId(excerpt);
  const scopeId = excerpt.scopeId;
  const evidenceId = excerptEvidenceId(excerpt);
  const contentHash = excerpt.contentHash;
  const match: QuoteMatch = {
    ...span,
    excerptIndex,
  };
  if (parent !== undefined) {
    match.parentUtf8ByteStart = parent.byteStart;
    match.parentUtf8ByteEnd = parent.byteEnd;
    match.parentByteStart = parent.byteStart;
    match.parentByteEnd = parent.byteEnd;
    match.byteStart = parent.byteStart;
    match.byteEnd = parent.byteEnd;
    match.sourceVerified = parent.verified;
    if (parent.revision !== undefined) match.revision = parent.revision;
  }
  if (excerptId !== undefined) match.excerptId = excerptId;
  if (scopeId !== undefined) match.scopeId = scopeId;
  if (evidenceId !== undefined) match.evidenceId = evidenceId;
  if (contentHash !== undefined) match.contentHash = contentHash;
  return match;
}

function isSha256Hex(value: unknown): value is string {
  return typeof value === "string" && /^[0-9a-f]{64}$/i.test(value);
}

function evaluateRequirement(
  requirement: RequiredQuote,
  requirementId: string,
  excerpts: readonly ReturnedExcerpt[],
): RequirementCoverage {
  const quote = typeof requirement.quote === "string" ? requirement.quote : "";
  const matches: QuoteMatch[] = [];
  let seenInOtherSource = false;
  const matchingContents: string[] = [];
  const sourceContent = requirement.sourceContent ?? requirement.parentContent;
  const staleRevision =
    typeof requirement.revision === "string" &&
    typeof requirement.activeRevision === "string" &&
    requirement.revision !== requirement.activeRevision;
  const locatorDeclared = requirement.locator !== undefined;
  let locatorFailure:
    | { reason: ExcerptCoverageReason; spanReason?: Utf8SpanReason }
    | undefined;
  if (locatorDeclared && sourceContent !== undefined) {
    const verification = verifyUtf8ByteSpan(sourceContent, requirement.locator, quote);
    if (!verification.ok) {
      const mapped: ExcerptCoverageReason =
        verification.reason === "out_of_range"
          ? "locator_out_of_range"
          : verification.reason === "split_code_point"
            ? "locator_split_code_point"
            : verification.reason === "quote_mismatch" ||
                verification.reason === "invalid_utf8"
              ? "locator_quote_mismatch"
              : "invalid_locator";
      locatorFailure = { reason: mapped, spanReason: verification.reason };
    }
  } else if (locatorDeclared && sourceContent === undefined) {
    locatorFailure = { reason: "parent_unavailable" };
  }
  const hasDeclaredRange =
    requirement.byteStart !== undefined || requirement.byteEnd !== undefined;
  const declaredRangeValid =
    !hasDeclaredRange ||
    (typeof requirement.byteStart === "number" &&
      typeof requirement.byteEnd === "number" &&
      Number.isSafeInteger(requirement.byteStart) &&
      Number.isSafeInteger(requirement.byteEnd) &&
      requirement.byteStart >= 0 &&
      requirement.byteEnd > requirement.byteStart);
  const declaredRange =
    declaredRangeValid && hasDeclaredRange
      ? {
          start: requirement.byteStart as number,
          end: requirement.byteEnd as number,
        }
      : undefined;
  const digestBound =
    sourceContent !== undefined &&
    isSha256Hex(requirement.contentHash) &&
    sha256Hex(sourceContent).toLowerCase() === requirement.contentHash.toLowerCase();
  const sourceSpans =
    sourceContent !== undefined && typeof quote === "string" && quote.length > 0
      ? findQuoteSpans(sourceContent, quote)
      : [];
  let byteRangeMismatch = false;
  let parentUnavailable =
    (hasDeclaredRange || requirement.revision !== undefined) &&
    sourceContent === undefined;
  if (sourceContent !== undefined && declaredRange !== undefined) {
    const verified = verifyUtf8ByteSlice(
      sourceContent,
      quote,
      declaredRange.start,
      declaredRange.end,
    );
    if (!verified) {
      byteRangeMismatch = true;
    } else if (!sourceSpans.some(
      (span) =>
        span.utf8ByteStart === declaredRange.start &&
        span.utf8ByteEnd === declaredRange.end,
    )) {
      byteRangeMismatch = true;
    }
  } else if (hasDeclaredRange && !declaredRangeValid) {
    byteRangeMismatch = true;
  }

  let revisionMismatch = false;
  const excerptSpans = excerpts.map((excerpt) => {
    const content = typeof excerpt.content === "string" ? excerpt.content : "";
    let matchesIdentity = matchesSourceIdentity(requirement, excerpt);
    if (
      matchesIdentity &&
      requirement.revision !== undefined &&
      excerpt.revision !== undefined &&
      requirement.revision !== excerpt.revision
    ) {
      revisionMismatch = true;
      matchesIdentity = false;
    }
    if (matchesIdentity && digestBound) {
      if (isSha256Hex(excerpt.contentHash)) {
        if (sha256Hex(content).toLowerCase() !== excerpt.contentHash.toLowerCase()) {
          matchesIdentity = false;
        }
      } else if (excerpt.contentHash !== undefined) {
        // A digest-bound requirement with a non-digest excerpt hash cannot
        // prove content integrity; fail closed when content mutates.
        if (sha256Hex(content).toLowerCase() !== sha256Hex(sourceContent as string).toLowerCase()) {
          matchesIdentity = false;
        }
      }
    }
    return { excerpt, content, spans: findQuoteSpans(content, quote), matchesIdentity };
  });

  for (let index = 0; index < excerptSpans.length; index += 1) {
    const entry = excerptSpans[index];
    if (entry === undefined) continue;
    if (entry.matchesIdentity) {
      matchingContents.push(entry.content);
      let base: number | undefined;
      if (sourceContent !== undefined) {
        if (
          typeof entry.excerpt.byteStart === "number" &&
          Number.isSafeInteger(entry.excerpt.byteStart) &&
          entry.excerpt.byteStart >= 0
        ) {
          base = entry.excerpt.byteStart;
        } else if (entry.content === sourceContent) {
          base = 0;
        } else {
          const baseSpans = findUtf8ByteSpans(sourceContent, entry.content);
          base = baseSpans.length > 0
            ? baseSpans[0]!.start
            : (entry.content.length === 0 ? 0 : undefined);
        }
      }
      for (const span of entry.spans) {
        let parent:
          | { byteStart: number; byteEnd: number; verified: boolean; revision?: string }
          | undefined;
        if (sourceContent !== undefined) {
          let parentStart: number;
          let parentEnd: number;
          if (base !== undefined) {
            parentStart = base + span.utf8ByteStart;
            parentEnd = base + span.utf8ByteEnd;
          } else if (sourceSpans.length === 1) {
            parentStart = sourceSpans[0]!.utf8ByteStart;
            parentEnd = sourceSpans[0]!.utf8ByteEnd;
          } else {
            continue;
          }
          const verified = verifyUtf8ByteSlice(
            sourceContent,
            quote,
            parentStart,
            parentEnd,
          );
          if (!verified) continue;
          if (
            declaredRange !== undefined &&
            (declaredRange.start !== parentStart || declaredRange.end !== parentEnd)
          ) {
            byteRangeMismatch = true;
            continue;
          }
          parent = {
            byteStart: parentStart,
            byteEnd: parentEnd,
            verified: true,
            ...(requirement.revision !== undefined ? { revision: requirement.revision } : {}),
          };
        } else if (hasDeclaredRange) {
          continue;
        }
        matches.push(toQuoteMatch(span, index, entry.excerpt, parent));
      }
    } else if (entry.spans.length > 0) {
      seenInOtherSource = true;
    }
  }

  const valueUnitMatched = quoteEntailsValueUnit(
    quote,
    requirement.value,
    requirement.unit,
  );
  const splitAcrossExcerpts =
    matches.length === 0 && detectSplitAcrossExcerpts(matchingContents, quote);

  let groundedInSource: boolean | undefined;
  if (sourceContent !== undefined) {
    if (parentUnavailable || byteRangeMismatch) groundedInSource = false;
    else groundedInSource = sourceSpans.length > 0;
  }

  const base = {
    id: requirementId,
    quote,
    matches,
    valueUnitMatched,
    seenInOtherSource,
    splitAcrossExcerpts,
  };

  if (quote.trim().length === 0) {
    return { ...base, covered: false, reason: "empty_quote" };
  }
  if (staleRevision) {
    return { ...base, covered: false, reason: "stale_revision" };
  }
  if (locatorFailure !== undefined) {
    return {
      ...base,
      ...(locatorFailure.spanReason !== undefined
        ? { spanReason: locatorFailure.spanReason }
        : {}),
      covered: false,
      reason: locatorFailure.reason,
    };
  }
  if (parentUnavailable) {
    return {
      ...base,
      groundedInSource,
      covered: false,
      reason: "parent_unavailable",
    };
  }
  if (byteRangeMismatch) {
    return {
      ...base,
      groundedInSource,
      covered: false,
      reason: "byte_range_mismatch",
    };
  }
  if (revisionMismatch && matches.length === 0) {
    return {
      ...base,
      groundedInSource,
      covered: false,
      reason: "stale_revision",
    };
  }
  if (groundedInSource === false) {
    return {
      ...base,
      groundedInSource,
      covered: false,
      reason: "quote_missing_from_source",
    };
  }
  if (matches.length > 0) {
    const first = matches[0];
    if (!valueUnitMatched) {
      return {
        ...base,
        groundedInSource,
        covered: false,
        reason: "value_unit_mismatch",
      };
    }
    return { ...base, groundedInSource, covered: true, match: first };
  }
  if (splitAcrossExcerpts) {
    return {
      ...base,
      groundedInSource,
      covered: false,
      reason: "quote_split_across_excerpts",
    };
  }
  if (seenInOtherSource) {
    return {
      ...base,
      groundedInSource,
      covered: false,
      reason: "source_mismatch",
    };
  }
  if (groundedInSource === true) {
    return {
      ...base,
      groundedInSource,
      covered: false,
      reason: "quote_lost_after_packing",
    };
  }
  return {
    ...base,
    groundedInSource,
    covered: false,
    reason: "quote_not_in_excerpts",
  };
}

/**
 * Final excerpt coverage gate for resolution §4.2(5). Returns `ok: false`,
 * `demote: true` and a content-free reason whenever a required quote is absent
 * from its matching returned excerpt(s), is split across excerpts, is not
 * grounded on the supplied live parent, does not entail the requested value
 * and unit, or when the returned excerpts exceed the caller's token budget.
 */
export function checkExcerptCoverage(
  input: ExcerptCoverageInput,
): ExcerptCoverageResult {
  const excerpts = Array.isArray(input.excerpts) ? input.excerpts : [];
  const requiredQuotes = Array.isArray(input.requiredQuotes)
    ? input.requiredQuotes
    : [];
  const estimator = input.estimateTokens ?? estimateTokensCount;

  let usedTokens = 0;
  for (const excerpt of excerpts) {
    const content = typeof excerpt.content === "string" ? excerpt.content : "";
    let tokens: number;
    if (
      typeof excerpt.tokens === "number" &&
      Number.isFinite(excerpt.tokens) &&
      excerpt.tokens >= 0
    ) {
      tokens = excerpt.tokens;
    } else {
      const estimated = estimator(content);
      tokens =
        typeof estimated === "number" && Number.isFinite(estimated) && estimated >= 0
          ? estimated
          : estimateTokensCount(content);
    }
    usedTokens += tokens;
  }

  const maxTokens =
    typeof input.maxTokens === "number" && Number.isFinite(input.maxTokens)
      ? input.maxTokens
      : undefined;
  const budgetExceeded = maxTokens !== undefined && usedTokens > maxTokens;

  const requirements: RequirementCoverage[] = requiredQuotes.map(
    (requirement, index) => {
      const fallbackId = `requirement-${index + 1}`;
      const id =
        typeof requirement.id === "string" && requirement.id.trim().length > 0
          ? requirement.id
          : fallbackId;
      return evaluateRequirement(requirement, id, excerpts);
    },
  );

  const failed = requirements.filter((entry) => !entry.covered);
  const missing = failed.map((entry) => entry.id);
  const ok = !budgetExceeded && failed.length === 0;
  const result: ExcerptCoverageResult = {
    ok,
    demote: !ok,
    coveredCount: requirements.filter((entry) => entry.covered).length,
    missing,
    requirements,
    usedTokens,
    budgetExceeded,
  };
  if (maxTokens !== undefined) result.maxTokens = maxTokens;
  const firstFailure = failed[0];
  if (budgetExceeded) result.reason = "over_budget";
  else if (firstFailure?.reason !== undefined) result.reason = firstFailure.reason;
  return result;
}
