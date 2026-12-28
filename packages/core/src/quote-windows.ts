/**
 * Pack decisive quote spans into atomic, merged UTF-8-bounded windows.
 *
 * A caller supplies UTF-16 spans that must survive into an answer verbatim
 * (for example verified decisive quotes within one source parent). Overlapping
 * or touching spans merge into one window so shared bytes are counted once;
 * distinct spans stay separate and sorted by start. Every decisive span is
 * indivisible: if the merged windows cost more than `maxBytes` UTF-8 bytes, the
 * whole unit is withheld and `[]` is returned instead of cropping a span.
 *
 * Pure, deterministic and dependency-free. Spans use half-open UTF-16 offsets
 * safe for `String.prototype.slice`; offsets that split a surrogate pair,
 * invert, fall outside the text or are non-integers are rejected.
 */

export interface QuoteWindow {
  /** Half-open UTF-16 start offset, safe for `String.prototype.slice`. */
  start: number;
  /** Half-open UTF-16 end offset, exclusive. */
  end: number;
  /** Exact source text slice `text.slice(start, end)`. */
  text: string;
}

export interface QuoteSpanInput {
  /** Half-open UTF-16 start offset. */
  start: number;
  /** Half-open UTF-16 end offset, exclusive. */
  end: number;
}

const UTF8_ENCODER = new TextEncoder();

/**
 * True when `index` lies on a UTF-16 code-unit boundary, i.e. not between a
 * high surrogate and its following low surrogate.
 */
function isUtf16Boundary(text: string, index: number): boolean {
  if (index <= 0 || index >= text.length) return true;
  const before = text.charCodeAt(index - 1);
  const after = text.charCodeAt(index);
  const highBefore = before >= 0xd800 && before <= 0xdbff;
  const lowAfter = after >= 0xdc00 && after <= 0xdfff;
  return !(highBefore && lowAfter);
}

function validateSpan(
  text: string,
  span: QuoteSpanInput,
  index: number,
): void {
  if (
    !Number.isInteger(span.start) ||
    !Number.isInteger(span.end)
  ) {
    throw new RangeError(
      `quoteWindows: span ${index} offsets must be integers`,
    );
  }
  if (span.start < 0 || span.end > text.length || span.start >= span.end) {
    throw new RangeError(
      `quoteWindows: span ${index} [${span.start}, ${span.end}) is outside ` +
        `text length ${text.length} or empty`,
    );
  }
  if (
    !isUtf16Boundary(text, span.start) ||
    !isUtf16Boundary(text, span.end)
  ) {
    throw new RangeError(
      `quoteWindows: span ${index} splits a UTF-16 surrogate pair`,
    );
  }
}

/**
 * Merge overlapping or touching decisive spans into sorted, non-overlapping
 * windows. Returns `[]` when the complete set exceeds `maxBytes`.
 */
export function quoteWindows(
  text: string,
  spans: readonly QuoteSpanInput[],
  maxBytes: number,
): QuoteWindow[] {
  if (typeof text !== "string") {
    throw new TypeError("quoteWindows: text must be a string");
  }
  if (!Number.isFinite(maxBytes) || maxBytes < 0) {
    throw new RangeError("quoteWindows: maxBytes must be non-negative and finite");
  }
  if (spans.length === 0) return [];

  const ordered: { start: number; end: number }[] = [];
  for (let index = 0; index < spans.length; index += 1) {
    const span = spans[index];
    if (span === undefined) {
      throw new RangeError(`quoteWindows: span ${index} is missing`);
    }
    validateSpan(text, span, index);
    ordered.push({ start: span.start, end: span.end });
  }
  ordered.sort((a, b) => a.start - b.start || a.end - b.end);

  const merged: { start: number; end: number }[] = [];
  for (const span of ordered) {
    const last = merged[merged.length - 1];
    if (last !== undefined && span.start <= last.end) {
      if (span.end > last.end) last.end = span.end;
    } else {
      merged.push({ start: span.start, end: span.end });
    }
  }

  const budget = Math.floor(maxBytes);
  const windows: QuoteWindow[] = [];
  let usedBytes = 0;
  for (const window of merged) {
    const slice = text.slice(window.start, window.end);
    usedBytes += UTF8_ENCODER.encode(slice).byteLength;
    if (usedBytes > budget) return [];
    windows.push({ start: window.start, end: window.end, text: slice });
  }
  return windows;
}
