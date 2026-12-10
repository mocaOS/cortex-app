/**
 * Deterministic context headers for retrieval windows.
 *
 * A dense window is a bag of chunk text. When the winning chunk is an
 * `it`/`they` sentence, the window has no idea *whose* `it` it is, and the
 * reranker cannot recover the subject. A context header — title, section,
 * asserted date, then the neighbouring sentence — restores that without an
 * LLM call:
 *
 *     "<title> — <section> — <YYYY-MM-DD>. <neighbour sentence>"
 *
 * Rules that keep it a deterministic, safe addition rather than generated
 * prose:
 *
 * - Empty fields are omitted from the prefix, and the ` — ` separators only
 *   appear between present fields.
 * - The neighbouring sentence is dropped when it is already verbatim inside
 *   the chunk content (no duplicated text in the window).
 * - Nothing meaningful to add (no title, no section, no date, no usable
 *   neighbour) returns `undefined`, so the caller can keep the bare chunk.
 * - The result is whitespace-collapsed and hard-trimmed at a word boundary to
 *   `maxChars` (default 240).
 *
 * Pure: no model, no socket, no clock, no randomness. Identical input yields
 * an identical header.
 */

export interface ContextHeaderInput {
  /** Document title, if known. */
  title?: string | null;
  /** Section/heading path, if known. */
  section?: string | null;
  /** Asserted date of the claim (epoch ms); invalid values are omitted. */
  assertedDateMs?: number | null;
  /** Sentence adjacent to the chunk (previous or next), if known. */
  neighborSentence?: string | null;
  /** The chunk the header would be prepended to. */
  chunkContent?: string | null;
  /** Hard cap in characters; defaults to `240`. */
  maxChars?: number;
}

/** Default header cap; long enough for a title + section + one sentence. */
export const DEFAULT_CONTEXT_HEADER_MAX_CHARS = 240;
/** Separator between the title, section and date fields. */
const HEADER_FIELD_SEPARATOR = " — ";

function collapse(value: string): string {
  return String(value ?? "")
    .replace(/\s+/gu, " ")
    .trim();
}

function pad2(value: number): string {
  return value < 10 ? `0${value}` : String(value);
}

/** `YYYY-MM-DD` in UTC, or `""` for a missing / invalid / implausible date. */
function formatAssertedDate(assertedDateMs: number | null | undefined): string {
  if (typeof assertedDateMs !== "number" || !Number.isFinite(assertedDateMs)) return "";
  const date = new Date(assertedDateMs);
  const time = date.getTime();
  if (!Number.isFinite(time)) return "";
  // A four-digit UTC year keeps the header a stable, sortable date string.
  const year = date.getUTCFullYear();
  if (year < 1000 || year > 9999) return "";
  return `${year}-${pad2(date.getUTCMonth() + 1)}-${pad2(date.getUTCDate())}`;
}

function resolveMaxChars(value: number | undefined): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    return DEFAULT_CONTEXT_HEADER_MAX_CHARS;
  }
  return Math.max(1, Math.floor(value));
}

/**
 * Trims `text` to `maxChars`, preferring the last word boundary.
 *
 * The cut never splits a word; when the first word alone is longer than
 * `maxChars` the hard slice is used so a pathological input still respects the
 * cap. Trailing separators and punctuation left dangling by the cut are
 * removed.
 */
function trimToWordBoundary(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  let slice = text.slice(0, maxChars);
  // If the cut lands exactly on a word boundary the slice is already whole.
  const next = text.charAt(maxChars);
  if (next !== " " && next !== "") {
    const lastSpace = slice.lastIndexOf(" ");
    if (lastSpace > 0) slice = slice.slice(0, lastSpace);
  }
  return slice
    .replace(/[\s,;:.–—-]+$/gu, "")
    .trim();
}

/**
 * Builds the deterministic context header for one chunk, or `undefined` when
 * there is nothing meaningful to add.
 *
 * The prefix is `title`, `section` and the UTC `YYYY-MM-DD` asserted date,
 * joined by ` — ` with empty fields omitted. The neighbour sentence is
 * appended after a `. ` when it is non-empty and not already verbatim inside
 * `chunkContent`. The finished header is whitespace-collapsed and trimmed to
 * `maxChars` (default 240) at a word boundary.
 */
export function buildDeterministicContextHeader(
  input: ContextHeaderInput,
): string | undefined {
  const maxChars = resolveMaxChars(input?.maxChars);
  const title = collapse(input?.title ?? "");
  const section = collapse(input?.section ?? "");
  const date = formatAssertedDate(input?.assertedDateMs);
  const chunkContent = collapse(input?.chunkContent ?? "");

  let neighbor = collapse(input?.neighborSentence ?? "");
  if (neighbor.length > 0 && chunkContent.includes(neighbor)) neighbor = "";

  const fields: string[] = [];
  if (title.length > 0) fields.push(title);
  if (section.length > 0) fields.push(section);
  if (date.length > 0) fields.push(date);

  const base = fields.join(HEADER_FIELD_SEPARATOR);
  let header: string;
  if (base.length > 0 && neighbor.length > 0) header = `${base}. ${neighbor}`;
  else if (base.length > 0) header = base;
  else header = neighbor;

  header = collapse(header);
  if (header.length === 0) return undefined;
  const trimmed = trimToWordBoundary(header, maxChars);
  if (trimmed.length === 0) return undefined;
  return trimmed;
}
