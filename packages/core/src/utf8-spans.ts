/**
 * Canonical UTF-8 byte <-> UTF-16 offset conversion, boundary checks and
 * round-trip byte-span verification shared by p52, p77 and the SDK grounding
 * verifier. Pure and dependency-free.
 */

export const UTF8_BYTE_LOCATOR_UNIT = "utf8_byte" as const;

export type Utf8SpanReason =
  | "invalid_text"
  | "invalid_locator"
  | "invalid_unit"
  | "invalid_offsets"
  | "out_of_range"
  | "split_code_point"
  | "invalid_utf8"
  | "quote_mismatch";

export interface Utf8ByteLocator {
  unit?: unknown;
  start?: unknown;
  end?: unknown;
  byteStart?: unknown;
  byteEnd?: unknown;
  utf8ByteStart?: unknown;
  utf8ByteEnd?: unknown;
  quote?: unknown;
  expectedQuote?: unknown;
}

export interface ReadUtf8ByteSpanResult {
  ok: boolean;
  reason?: Utf8SpanReason;
  byteStart?: number;
  byteEnd?: number;
}

export interface VerifiedUtf8ByteSpan extends ReadUtf8ByteSpanResult {
  ok: true;
  byteStart: number;
  byteEnd: number;
  utf16Start: number;
  utf16End: number;
  codePointStart: number;
  codePointEnd: number;
  quote: string;
  bytes: Uint8Array;
  text: string;
}

export interface Utf8PrefixOffsets {
  utf16Offset: number;
  codePointOffset: number;
  utf8ByteOffset: number;
}

const ENCODER = new TextEncoder();
const FATAL_DECODER = new TextDecoder("utf-8", { fatal: true });

export function encodeUtf8(text: string): Uint8Array {
  return ENCODER.encode(text);
}

export function isUtf16HighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}

export function isUtf16LowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff;
}

export function isUtf8CodePointBoundary(bytes: Uint8Array, offset: number): boolean {
  if (!Number.isSafeInteger(offset) || offset < 0 || offset > bytes.length) return false;
  if (offset === 0 || offset === bytes.length) return true;
  const byte = bytes[offset]!;
  return (byte & 0xc0) !== 0x80;
}

function isUtf16Boundary(text: string, offset: number): boolean {
  if (!Number.isSafeInteger(offset) || offset < 0 || offset > text.length) return false;
  if (offset === 0 || offset === text.length) return true;
  const code = text.charCodeAt(offset);
  if (isUtf16LowSurrogate(code) && offset > 0 && isUtf16HighSurrogate(text.charCodeAt(offset - 1))) {
    return false;
  }
  return true;
}

/** Prefix offsets for a UTF-16 boundary; null when the offset splits a pair. */
export function measureUtf8Prefix(text: string, utf16End: number): Utf8PrefixOffsets | null {
  if (typeof text !== "string") return null;
  if (!Number.isSafeInteger(utf16End) || utf16End < 0 || utf16End > text.length) return null;
  if (!isUtf16Boundary(text, utf16End)) return null;
  let codePointOffset = 0;
  let utf8ByteOffset = 0;
  let index = 0;
  while (index < utf16End) {
    const code = text.charCodeAt(index);
    if (
      isUtf16HighSurrogate(code) &&
      index + 1 < text.length &&
      isUtf16LowSurrogate(text.charCodeAt(index + 1))
    ) {
      if (index + 1 >= utf16End) return null;
      codePointOffset += 1;
      utf8ByteOffset += 4;
      index += 2;
      continue;
    }
    codePointOffset += 1;
    if (code <= 0x7f) utf8ByteOffset += 1;
    else if (code <= 0x7ff) utf8ByteOffset += 2;
    else utf8ByteOffset += 3;
    index += 1;
  }
  return { utf16Offset: utf16End, codePointOffset, utf8ByteOffset };
}

/** UTF-8 prefix offsets for a UTF-16 offset; null if split/out of range. */
export function utf16OffsetToUtf8Byte(
  text: string,
  utf16Offset: number,
): Utf8PrefixOffsets | null {
  return measureUtf8Prefix(text, utf16Offset);
}

/** UTF-16/code-point prefix offsets for a UTF-8 byte boundary; null if split. */
export function utf8ByteToUtf16Offset(
  text: string,
  byteOffset: number,
): Utf8PrefixOffsets | null {
  if (typeof text !== "string") return null;
  if (!Number.isSafeInteger(byteOffset) || byteOffset < 0) return null;
  const totalBytes = ENCODER.encode(text).byteLength;
  if (byteOffset > totalBytes) return null;
  let utf8Bytes = 0;
  let codePoints = 0;
  let index = 0;
  while (index < text.length && utf8Bytes < byteOffset) {
    const code = text.charCodeAt(index);
    const isPair =
      isUtf16HighSurrogate(code) &&
      index + 1 < text.length &&
      isUtf16LowSurrogate(text.charCodeAt(index + 1));
    const width = isPair
      ? 4
      : code <= 0x7f
        ? 1
        : code <= 0x7ff
          ? 2
          : 3;
    if (utf8Bytes + width > byteOffset) return null;
    utf8Bytes += width;
    codePoints += 1;
    index += isPair ? 2 : 1;
  }
  if (utf8Bytes !== byteOffset) return null;
  return { utf16Offset: index, codePointOffset: codePoints, utf8ByteOffset: byteOffset };
}

export function utf8ByteLength(text: string): number {
  return ENCODER.encode(text).byteLength;
}

export function codePointOffset(text: string, utf16Offset: number): number {
  const offsets = measureUtf8Prefix(text, utf16Offset);
  return offsets === null ? -1 : offsets.codePointOffset;
}

export interface Utf8ByteSpanInput {
  unit?: unknown;
  start?: unknown;
  end?: unknown;
  byteStart?: unknown;
  byteEnd?: unknown;
  utf8ByteStart?: unknown;
  utf8ByteEnd?: unknown;
  quote?: unknown;
  expectedQuote?: unknown;
}

export type Utf8ByteSpanVerification = VerifiedUtf8ByteSpan | (ReadUtf8ByteSpanResult & { ok: false });

/** Validate a declarative UTF-8 byte locator without touching parent text. */
export function readUtf8ByteSpan(
  locator: unknown,
  options: { requireUnit?: boolean; expectedQuoteByteLength?: number } = {},
): ReadUtf8ByteSpanResult {
  if (locator === null || typeof locator !== "object" || Array.isArray(locator)) {
    return { ok: false, reason: "invalid_locator" };
  }
  const span = locator as Record<string, unknown>;
  const requireUnit = options.requireUnit !== false;
  const unit = span["unit"];
  if (requireUnit) {
    if (unit !== UTF8_BYTE_LOCATOR_UNIT) {
      return { ok: false, reason: unit === undefined ? "invalid_unit" : "invalid_unit" };
    }
  } else if (unit !== undefined && unit !== UTF8_BYTE_LOCATOR_UNIT) {
    return { ok: false, reason: "invalid_unit" };
  }
  const hasStartEnd = span["start"] !== undefined || span["end"] !== undefined;
  const hasByteStartEnd = span["byteStart"] !== undefined || span["byteEnd"] !== undefined;
  const hasUtf8StartEnd = span["utf8ByteStart"] !== undefined || span["utf8ByteEnd"] !== undefined;
  const presentKinds =
    (hasStartEnd ? 1 : 0) + (hasByteStartEnd ? 1 : 0) + (hasUtf8StartEnd ? 1 : 0);
  if (presentKinds === 0) return { ok: false, reason: "invalid_offsets" };
  if (presentKinds > 1) return { ok: false, reason: "invalid_offsets" };
  const start = hasByteStartEnd
    ? span["byteStart"]
    : hasUtf8StartEnd
      ? span["utf8ByteStart"]
      : span["start"];
  const end = hasByteStartEnd
    ? span["byteEnd"]
    : hasUtf8StartEnd
      ? span["utf8ByteEnd"]
      : span["end"];
  if (
    typeof start !== "number" ||
    typeof end !== "number" ||
    !Number.isSafeInteger(start) ||
    !Number.isSafeInteger(end) ||
    start < 0 ||
    end <= start
  ) {
    return { ok: false, reason: "invalid_offsets" };
  }
  if (
    options.expectedQuoteByteLength !== undefined &&
    end - start !== options.expectedQuoteByteLength
  ) {
    return { ok: false, reason: "invalid_offsets" };
  }
  return { ok: true, byteStart: start, byteEnd: end };
}

function reject(
  reason: Utf8SpanReason,
): ReadUtf8ByteSpanResult & { ok: false } {
  return { ok: false, reason };
}

/**
 * Verify a half-open UTF-8 byte span against parent content. Rejects
 * non-boundary offsets, fatal-decodes and re-encodes the slice, and optionally
 * compares to an expected quote.
 */
export function verifyUtf8ByteSpan(
  content: string,
  locator: unknown,
  expectedQuote?: string | { quote?: unknown; expectedQuote?: unknown },
): Utf8ByteSpanVerification {
  if (typeof content !== "string") return reject("invalid_text");
  const declared = readUtf8ByteSpan(locator);
  if (!declared.ok || declared.byteStart === undefined || declared.byteEnd === undefined) {
    return { ok: false, reason: declared.reason ?? "invalid_locator" };
  }
  const start = declared.byteStart;
  const end = declared.byteEnd;
  const bytes = ENCODER.encode(content);
  if (start > bytes.length || end > bytes.length) return reject("out_of_range");
  const startOffsets = utf8ByteToUtf16Offset(content, start);
  const endOffsets = utf8ByteToUtf16Offset(content, end);
  if (startOffsets === null || endOffsets === null) return reject("split_code_point");
  const roundStart = utf16OffsetToUtf8Byte(content, startOffsets.utf16Offset);
  const roundEnd = utf16OffsetToUtf8Byte(content, endOffsets.utf16Offset);
  if (
    roundStart === null ||
    roundEnd === null ||
    roundStart.utf8ByteOffset !== start ||
    roundEnd.utf8ByteOffset !== end
  ) {
    return reject("split_code_point");
  }
  const sliced = bytes.subarray(start, end);
  let decoded: string;
  try {
    decoded = FATAL_DECODER.decode(sliced);
  } catch {
    return reject("invalid_utf8");
  }
  const expectedSliceText = content.slice(startOffsets.utf16Offset, endOffsets.utf16Offset);
  const reencoded = ENCODER.encode(expectedSliceText);
  if (decoded !== expectedSliceText || reencoded.length !== sliced.length) {
    return reject("invalid_utf8");
  }
  for (let index = 0; index < reencoded.length; index += 1) {
    if (reencoded[index] !== sliced[index]) return reject("invalid_utf8");
  }
  let quote: unknown;
  if (typeof expectedQuote === "string") quote = expectedQuote;
  else if (expectedQuote !== undefined && expectedQuote !== null) {
    if (typeof expectedQuote.quote === "string") quote = expectedQuote.quote;
    else if (typeof expectedQuote.expectedQuote === "string") quote = expectedQuote.expectedQuote;
  }
  if (quote === undefined && locator !== null && typeof locator === "object") {
    const l = locator as Record<string, unknown>;
    if (typeof l["quote"] === "string") quote = l["quote"];
    else if (typeof l["expectedQuote"] === "string") quote = l["expectedQuote"];
  }
  if (typeof quote === "string") {
    if (decoded !== quote) return reject("quote_mismatch");
    const quoteBytes = ENCODER.encode(quote);
    if (quoteBytes.length !== sliced.length) return reject("quote_mismatch");
    for (let index = 0; index < sliced.length; index += 1) {
      if (quoteBytes[index] !== sliced[index]) return reject("quote_mismatch");
    }
  }
  return {
    ok: true,
    byteStart: start,
    byteEnd: end,
    utf16Start: startOffsets.utf16Offset,
    utf16End: endOffsets.utf16Offset,
    codePointStart: startOffsets.codePointOffset,
    codePointEnd: endOffsets.codePointOffset,
    quote: decoded,
    bytes: sliced,
    text: decoded,
  };
}

export function verifyUtf8ByteSlice(
  content: string,
  quote: string,
  byteStart: number,
  byteEnd: number,
): boolean {
  const result = verifyUtf8ByteSpan(
    content,
    { unit: UTF8_BYTE_LOCATOR_UNIT, start: byteStart, end: byteEnd },
    quote,
  );
  return result.ok;
}

/**
 * Find every verified half-open UTF-8 byte span of `quote` inside `content`.
 * Candidate matches that split a UTF-8 code point or fail round-trip
 * verification are skipped.
 */
export function findUtf8ByteSpans(
  content: string,
  quote: string,
): Array<{ start: number; end: number }> {
  if (
    typeof content !== "string" ||
    typeof quote !== "string" ||
    quote.length === 0
  ) {
    return [];
  }
  const haystack = ENCODER.encode(content);
  const needle = ENCODER.encode(quote);
  if (needle.length === 0 || needle.length > haystack.length) return [];
  const spans: Array<{ start: number; end: number }> = [];
  for (
    let start = 0;
    start <= haystack.length - needle.length;
    start += 1
  ) {
    let matched = true;
    for (let index = 0; index < needle.length; index += 1) {
      if (haystack[start + index] !== needle[index]) {
        matched = false;
        break;
      }
    }
    if (!matched) continue;
    const end = start + needle.length;
    if (
      !isUtf8CodePointBoundary(haystack, start) ||
      !isUtf8CodePointBoundary(haystack, end)
    ) {
      continue;
    }
    if (verifyUtf8ByteSlice(content, quote, start, end)) {
      spans.push({ start, end });
    }
  }
  return spans;
}
