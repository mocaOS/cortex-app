/**
 * Wave 74 — evidence-specific quote binding, verification and read projection.
 *
 * A quote verified against an evidence parent is pinned to that exact parent
 * identity, immutable revision and verbatim span. Projection joins stored
 * bindings back onto current parent snapshots without borrowing a sibling
 * parent's text, leaking withdrawn content or repairing legacy rows.
 */

import { sha256Hex } from "./crypto.ts";

export const P74_QUOTE_BINDING_SCHEMA = "cortex/p74-quote-binding@1" as const;

export interface PinnedQuoteBinding {
  evidenceId: string;
  quote: string;
  scopeId: string;
  revision: string;
  startOffset: number;
  endOffset: number;
  quoteDigest: string;
  verifiedAt: string;
}

export interface QuoteParentSnapshot {
  evidenceId: string;
  scopeId: string;
  content: string | null;
  contentHash: string;
  active: boolean;
  sourceUri?: string;
}

export interface QuoteBindingInput {
  evidenceId?: string;
  evidence_id?: string;
  quote: string;
}

export interface QuoteBindingValidationResult {
  ok: boolean;
  bindings: PinnedQuoteBinding[];
  errors: Array<{
    code:
      | "quote_empty"
      | "parent_missing"
      | "parent_withdrawn"
      | "parent_cross_scope"
      | "quote_not_verbatim"
      | "ambiguous_parent";
    evidenceId?: string;
    quote: string;
    message: string;
  }>;
}

type QuoteBindingError = QuoteBindingValidationResult["errors"][number];
type QuoteBindingErrorCode = QuoteBindingError["code"];

type ProjectedVerifiedCitation = {
  evidenceId: string;
  contentHash: string;
  sourceUri?: string;
  quote: string | null;
  quoteDigest: string | null;
  verifiedAt: string | null;
  status: "verified" | "withdrawn" | "unverified" | "legacy_ambiguous";
};

type UnknownRecord = Record<string, unknown>;

interface StoredStructuredQuote {
  evidenceId: string;
  quote: string;
  scopeId?: string;
  revision?: string;
  quoteDigest?: string;
  verifiedAt?: string | null;
}

interface ParsedStoredQuotes {
  structured: StoredStructuredQuote[];
  legacy: string[];
}

const LOWERCASE_HEX_64 = /^[0-9a-f]{64}$/u;

function isRecord(value: unknown): value is UnknownRecord {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function trimmedString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function pushError(
  errors: QuoteBindingError[],
  code: QuoteBindingErrorCode,
  quote: string,
  message: string,
  evidenceId?: string,
): void {
  errors.push({
    code,
    ...(evidenceId !== undefined ? { evidenceId } : {}),
    quote,
    message,
  });
}

function nfcCollapsedWhitespace(value: string): string {
  return value.normalize("NFC").replace(/\s+/gu, " ").trim();
}

interface OffsetNormalizedContent {
  normalized: string;
  starts: number[];
  ends: number[];
}

/**
 * Build the NFC + whitespace-collapsed form of `content` while retaining a
 * UTF-16 original-index span for every normalized code unit.
 */
function normalizeWithOffsets(content: string): OffsetNormalizedContent {
  const chunks: string[] = [];
  const starts: number[] = [];
  const ends: number[] = [];
  let index = 0;
  while (index < content.length) {
    const codePoint = content.codePointAt(index) as number;
    const width = codePoint > 0xffff ? 2 : 1;
    const char = content.slice(index, index + width);
    if (/\s/u.test(char)) {
      let end = index + width;
      while (end < content.length) {
        const nextCodePoint = content.codePointAt(end) as number;
        const nextWidth = nextCodePoint > 0xffff ? 2 : 1;
        const nextChar = content.slice(end, end + nextWidth);
        if (!/\s/u.test(nextChar)) break;
        end += nextWidth;
      }
      chunks.push(" ");
      starts.push(index);
      ends.push(end);
      index = end;
      continue;
    }
    let end = index + width;
    while (end < content.length) {
      const nextCodePoint = content.codePointAt(end) as number;
      const nextWidth = nextCodePoint > 0xffff ? 2 : 1;
      const nextChar = content.slice(end, end + nextWidth);
      if (!/^\p{M}/u.test(nextChar)) break;
      end += nextWidth;
    }
    const cluster = content.slice(index, end);
    const normalizedCluster = cluster.normalize("NFC");
    for (let offset = 0; offset < normalizedCluster.length; offset += 1) {
      starts.push(index);
      ends.push(end);
    }
    chunks.push(normalizedCluster);
    index = end;
  }

  let normalized = chunks.join("");
  let leading = 0;
  while (leading < normalized.length && normalized[leading] === " ") leading += 1;
  let trailing = normalized.length;
  while (trailing > leading && normalized[trailing - 1] === " ") trailing -= 1;
  normalized = normalized.slice(leading, trailing);
  return {
    normalized,
    starts: starts.slice(leading, trailing),
    ends: ends.slice(leading, trailing),
  };
}

interface VerbatimSpan {
  startOffset: number;
  endOffset: number;
}

/**
 * Locate the earliest original-content span whose NFC/whitespace-collapsed
 * form equals the normalized quote. Returns null when the quote is not
 * verbatim.
 */
function findVerbatimSpan(quote: string, content: string): VerbatimSpan | null {
  const normalizedQuote = nfcCollapsedWhitespace(quote);
  if (normalizedQuote.length === 0) return null;
  const mapped = normalizeWithOffsets(content);
  const matchStart = mapped.normalized.indexOf(normalizedQuote);
  if (matchStart < 0) return null;
  const matchEnd = matchStart + normalizedQuote.length - 1;
  const startOffset = mapped.starts[matchStart];
  const endOffset = mapped.ends[matchEnd];
  if (
    startOffset === undefined ||
    endOffset === undefined ||
    startOffset < 0 ||
    endOffset <= startOffset ||
    endOffset > content.length
  ) {
    return null;
  }
  return { startOffset, endOffset };
}

function dedupeParents(
  parents: readonly QuoteParentSnapshot[],
): QuoteParentSnapshot[] {
  const ordered: QuoteParentSnapshot[] = [];
  const seen = new Set<string>();
  for (const parent of parents) {
    if (seen.has(parent.evidenceId)) continue;
    seen.add(parent.evidenceId);
    ordered.push(parent);
  }
  return ordered;
}

function bindingFor(
  parent: QuoteParentSnapshot,
  quote: string,
  span: VerbatimSpan,
  verifiedAtIso: string,
): PinnedQuoteBinding {
  return {
    evidenceId: parent.evidenceId,
    quote,
    scopeId: parent.scopeId,
    revision: parent.contentHash,
    startOffset: span.startOffset,
    endOffset: span.endOffset,
    quoteDigest: sha256Hex(quote),
    verifiedAt: verifiedAtIso,
  };
}

export function verifyAndPinQuotes(
  inputs: readonly (string | QuoteBindingInput)[],
  parents: readonly QuoteParentSnapshot[],
  scopeId: string,
  verifiedAtIso: string,
): QuoteBindingValidationResult {
  const bindings: PinnedQuoteBinding[] = [];
  const errors: QuoteBindingError[] = [];
  const uniqueParents = dedupeParents(parents);
  const seenBindings = new Set<string>();

  const addBinding = (binding: PinnedQuoteBinding): void => {
    const key = `${binding.evidenceId}\u0000${binding.quote}`;
    if (seenBindings.has(key)) return;
    seenBindings.add(key);
    bindings.push(binding);
  };

  for (const input of inputs) {
    let rawQuote = "";
    let explicitEvidenceId: string | undefined;

    if (typeof input === "string") {
      rawQuote = input;
    } else if (isRecord(input)) {
      const entry = input as QuoteBindingInput;
      if (typeof entry.quote === "string") rawQuote = entry.quote;
      explicitEvidenceId =
        trimmedString(entry.evidenceId) ?? trimmedString(entry.evidence_id);
    }

    const quote = rawQuote.trim();
    if (quote.length === 0) {
      pushError(
        errors,
        "quote_empty",
        "",
        "quote is empty after trimming",
        explicitEvidenceId,
      );
      continue;
    }

    if (explicitEvidenceId !== undefined) {
      const parent = uniqueParents.find(
        (candidate) => candidate.evidenceId === explicitEvidenceId,
      );
      if (parent === undefined) {
        pushError(
          errors,
          "parent_missing",
          quote,
          `quote cites evidence ${explicitEvidenceId} which is missing from parent snapshots`,
          explicitEvidenceId,
        );
        continue;
      }
      if (parent.scopeId !== scopeId) {
        pushError(
          errors,
          "parent_cross_scope",
          quote,
          `quote cites evidence ${explicitEvidenceId} which lives in another scope`,
          explicitEvidenceId,
        );
        continue;
      }
      if (!parent.active) {
        pushError(
          errors,
          "parent_withdrawn",
          quote,
          `quote cites evidence ${explicitEvidenceId} which is withdrawn`,
          explicitEvidenceId,
        );
        continue;
      }
      if (typeof parent.content !== "string") {
        pushError(
          errors,
          "quote_not_verbatim",
          quote,
          `quote is not verbatim in cited evidence ${explicitEvidenceId}`,
          explicitEvidenceId,
        );
        continue;
      }
      const span = findVerbatimSpan(quote, parent.content);
      if (span === null) {
        pushError(
          errors,
          "quote_not_verbatim",
          quote,
          `quote is not verbatim in cited evidence ${explicitEvidenceId}`,
          explicitEvidenceId,
        );
        continue;
      }
      addBinding(bindingFor(parent, quote, span, verifiedAtIso));
      continue;
    }

    const inScopeMatches: QuoteParentSnapshot[] = [];
    for (const parent of uniqueParents) {
      if (parent.scopeId !== scopeId) continue;
      if (typeof parent.content !== "string") continue;
      if (findVerbatimSpan(quote, parent.content) === null) continue;
      inScopeMatches.push(parent);
    }

    if (inScopeMatches.length > 1) {
      pushError(
        errors,
        "ambiguous_parent",
        quote,
        `quote appears verbatim in ${inScopeMatches.length} same-scope parents`,
      );
      continue;
    }
    if (inScopeMatches.length === 1) {
      const parent = inScopeMatches[0]!;
      if (!parent.active) {
        pushError(
          errors,
          "parent_withdrawn",
          quote,
          "quote appears only in a withdrawn same-scope parent",
          parent.evidenceId,
        );
        continue;
      }
      const span = findVerbatimSpan(quote, parent.content as string);
      if (span === null) {
        pushError(
          errors,
          "quote_not_verbatim",
          quote,
          "quote is not verbatim in any active in-scope parent",
        );
        continue;
      }
      addBinding(bindingFor(parent, quote, span, verifiedAtIso));
      continue;
    }

    const crossScopeParent = uniqueParents.find(
      (parent) =>
        parent.scopeId !== scopeId &&
        parent.active &&
        typeof parent.content === "string" &&
        findVerbatimSpan(quote, parent.content) !== null,
    );
    if (crossScopeParent !== undefined) {
      pushError(
        errors,
        "parent_cross_scope",
        quote,
        "quote appears verbatim only in an out-of-scope parent",
        crossScopeParent.evidenceId,
      );
      continue;
    }

    pushError(
      errors,
      "quote_not_verbatim",
      quote,
      "quote is not verbatim in any active in-scope parent",
    );
  }

  return { ok: errors.length === 0, bindings, errors };
}

function collectStoredEntry(
  entry: unknown,
  parsed: ParsedStoredQuotes,
): void {
  if (typeof entry === "string") {
    const quote = entry.trim();
    if (quote.length > 0) parsed.legacy.push(quote);
    return;
  }
  if (!isRecord(entry)) return;

  const quote = trimmedString(entry.quote);
  if (quote === undefined) return;

  const evidenceId =
    trimmedString(entry.evidenceId) ?? trimmedString(entry.evidence_id);
  if (evidenceId === undefined) {
    parsed.legacy.push(quote);
    return;
  }

  const scopeId =
    typeof entry.scopeId === "string"
      ? entry.scopeId
      : typeof entry.scope_id === "string"
        ? entry.scope_id
        : undefined;
  const revision = trimmedString(entry.revision);
  const quoteDigest =
    trimmedString(entry.quoteDigest) ?? trimmedString(entry.quote_digest);
  const verifiedAtRaw =
    typeof entry.verifiedAt === "string"
      ? entry.verifiedAt
      : typeof entry.verified_at === "string"
        ? entry.verified_at
        : null;

  parsed.structured.push({
    evidenceId,
    quote,
    ...(scopeId !== undefined ? { scopeId } : {}),
    ...(revision !== undefined ? { revision } : {}),
    ...(quoteDigest !== undefined ? { quoteDigest } : {}),
    verifiedAt: verifiedAtRaw,
  });
}

const NESTED_STORED_KEYS = [
  "quotes",
  "bindings",
  "quoteBindings",
  "pinnedQuotes",
] as const;

function parseStoredQuotes(value: unknown, parsed: ParsedStoredQuotes, depth = 0): void {
  if (depth > 3 || value === null || value === undefined) return;

  if (typeof value === "string") {
    const trimmed = value.trim();
    if (trimmed.startsWith("[") || trimmed.startsWith("{")) {
      try {
        const json: unknown = JSON.parse(trimmed);
        if (json !== null && typeof json === "object") {
          parseStoredQuotes(json, parsed, depth + 1);
          return;
        }
      } catch {
        // Not JSON: treat as a single legacy quote string.
      }
    }
    if (trimmed.length > 0) parsed.legacy.push(trimmed);
    return;
  }

  if (Array.isArray(value)) {
    for (const entry of value) collectStoredEntry(entry, parsed);
    return;
  }

  if (!isRecord(value)) return;

  let hadNested = false;
  for (const key of NESTED_STORED_KEYS) {
    if (!(key in value)) continue;
    const nested = value[key];
    if (nested === undefined || nested === null) continue;
    hadNested = true;
    if (Array.isArray(nested)) {
      for (const entry of nested) collectStoredEntry(entry, parsed);
    } else if (typeof nested === "string") {
      parseStoredQuotes(nested, parsed, depth + 1);
    } else if (isRecord(nested)) {
      collectStoredEntry(nested, parsed);
    }
  }
  if (!hadNested) collectStoredEntry(value, parsed);
}

function baseCitation(parent: QuoteParentSnapshot): {
  evidenceId: string;
  contentHash: string;
  sourceUri?: string;
} {
  return {
    evidenceId: parent.evidenceId,
    contentHash: parent.contentHash,
    ...(parent.sourceUri !== undefined ? { sourceUri: parent.sourceUri } : {}),
  };
}

function unverifiedCitation(
  parent: QuoteParentSnapshot,
  status: "unverified" | "legacy_ambiguous",
): ProjectedVerifiedCitation {
  return {
    ...baseCitation(parent),
    quote: null,
    quoteDigest: null,
    verifiedAt: null,
    status,
  };
}

export function projectVerifiedCitationsForParents(
  storedQuotes: unknown,
  parents: readonly QuoteParentSnapshot[],
  scopeId: string,
): ProjectedVerifiedCitation[] {
  const parsed: ParsedStoredQuotes = { structured: [], legacy: [] };
  parseStoredQuotes(storedQuotes, parsed);

  const structuredByEvidence = new Map<string, StoredStructuredQuote[]>();
  for (const binding of parsed.structured) {
    const bindingScope = trimmedString(binding.scopeId);
    if (bindingScope !== undefined && bindingScope !== scopeId) {
      continue;
    }
    const list = structuredByEvidence.get(binding.evidenceId) ?? [];
    list.push(binding);
    structuredByEvidence.set(binding.evidenceId, list);
  }

  const uniqueParents = dedupeParents(parents);
  const legacyQuotes = [...new Set(parsed.legacy)];
  const ambiguousEvidenceIds = new Set<string>();
  const uniqueLegacyByEvidence = new Map<string, string>();

  for (const quote of legacyQuotes) {
    const matchedIds: string[] = [];
    const seenIds = new Set<string>();
    for (const parent of uniqueParents) {
      if (parent.scopeId !== scopeId || !parent.active) continue;
      if (typeof parent.content !== "string") continue;
      if (findVerbatimSpan(quote, parent.content) === null) continue;
      if (seenIds.has(parent.evidenceId)) continue;
      seenIds.add(parent.evidenceId);
      matchedIds.push(parent.evidenceId);
    }
    if (matchedIds.length > 1) {
      for (const evidenceId of matchedIds) {
        if (!uniqueLegacyByEvidence.has(evidenceId)) {
          ambiguousEvidenceIds.add(evidenceId);
        }
      }
    } else if (matchedIds.length === 1) {
      const evidenceId = matchedIds[0]!;
      if (!uniqueLegacyByEvidence.has(evidenceId)) {
        uniqueLegacyByEvidence.set(evidenceId, quote);
      }
    }
  }

  const projected: ProjectedVerifiedCitation[] = [];
  for (const parent of uniqueParents) {
    if (parent.scopeId !== scopeId) continue;

    if (!parent.active || typeof parent.content !== "string") {
      projected.push({
        ...baseCitation(parent),
        quote: null,
        quoteDigest: null,
        verifiedAt: null,
        status: "withdrawn",
      });
      continue;
    }

    const structured = structuredByEvidence.get(parent.evidenceId);
    if (structured !== undefined && structured.length > 0) {
      const matched = structured.find((binding) => {
        if (
          binding.revision !== undefined &&
          binding.revision.length > 0 &&
          binding.revision !== parent.contentHash
        ) {
          return false;
        }
        return findVerbatimSpan(binding.quote, parent.content as string) !== null;
      });
      if (matched === undefined) {
        projected.push(unverifiedCitation(parent, "unverified"));
        continue;
      }
      const quote = matched.quote.trim();
      const quoteDigest =
        matched.quoteDigest !== undefined &&
        LOWERCASE_HEX_64.test(matched.quoteDigest)
          ? matched.quoteDigest
          : sha256Hex(quote);
      const verifiedAt =
        typeof matched.verifiedAt === "string" && matched.verifiedAt.length > 0
          ? matched.verifiedAt
          : null;
      projected.push({
        ...baseCitation(parent),
        quote,
        quoteDigest,
        verifiedAt,
        status: "verified",
      });
      continue;
    }

    if (ambiguousEvidenceIds.has(parent.evidenceId)) {
      projected.push(unverifiedCitation(parent, "legacy_ambiguous"));
      continue;
    }

    const legacyQuote = uniqueLegacyByEvidence.get(parent.evidenceId);
    if (
      legacyQuote !== undefined &&
      typeof parent.content === "string" &&
      findVerbatimSpan(legacyQuote, parent.content) !== null
    ) {
      projected.push({
        ...baseCitation(parent),
        quote: legacyQuote,
        quoteDigest: sha256Hex(legacyQuote),
        verifiedAt: null,
        status: "verified",
      });
      continue;
    }

    projected.push(unverifiedCitation(parent, "unverified"));
  }
  return projected;
}

function legacySentinel(quote: string): PinnedQuoteBinding {
  return {
    evidenceId: "",
    quote,
    scopeId: "",
    revision: "",
    startOffset: -1,
    endOffset: -1,
    quoteDigest: sha256Hex(quote),
    verifiedAt: "",
  };
}

function normalizeExistingBinding(entry: unknown): PinnedQuoteBinding | null {
  if (typeof entry === "string") {
    const quote = entry.trim();
    if (quote.length === 0) return null;
    return legacySentinel(quote);
  }
  if (!isRecord(entry)) return null;

  const rawQuote = trimmedString(entry.quote);
  if (rawQuote === undefined) return null;
  const quote = rawQuote;

  const evidenceId =
    trimmedString(entry.evidenceId) ?? trimmedString(entry.evidence_id) ?? "";
  const scopeId =
    typeof entry.scopeId === "string"
      ? entry.scopeId.trim()
      : typeof entry.scope_id === "string"
        ? entry.scope_id.trim()
        : "";
  const revision =
    typeof entry.revision === "string" ? entry.revision.trim() : "";
  const normalizeOffset = (value: unknown): number =>
    typeof value === "number" && Number.isInteger(value) && value >= 0
      ? value
      : -1;
  const startOffset = normalizeOffset(
    typeof entry.startOffset === "number"
      ? entry.startOffset
      : entry.start_offset,
  );
  const endOffset = normalizeOffset(
    typeof entry.endOffset === "number" ? entry.endOffset : entry.end_offset,
  );
  const verifiedAt =
    typeof entry.verifiedAt === "string"
      ? entry.verifiedAt
      : typeof entry.verified_at === "string"
        ? entry.verified_at
        : "";
  const rawDigest =
    trimmedString(entry.quoteDigest) ?? trimmedString(entry.quote_digest);
  const quoteDigest =
    rawDigest !== undefined && LOWERCASE_HEX_64.test(rawDigest)
      ? rawDigest
      : sha256Hex(quote);

  return {
    evidenceId,
    quote,
    scopeId,
    revision,
    startOffset,
    endOffset,
    quoteDigest,
    verifiedAt,
  };
}

function existingBindingEntries(existing: unknown): unknown[] {
  if (existing === null || existing === undefined) return [];
  if (Array.isArray(existing)) return existing;
  if (typeof existing === "string") {
    const trimmed = existing.trim();
    if (trimmed.startsWith("[") || trimmed.startsWith("{")) {
      try {
        const json: unknown = JSON.parse(trimmed);
        return existingBindingEntries(json);
      } catch {
        return existing.trim().length > 0 ? [existing] : [];
      }
    }
    return existing.trim().length > 0 ? [existing] : [];
  }
  if (isRecord(existing)) {
    const entries: unknown[] = [];
    for (const key of NESTED_STORED_KEYS) {
      const nested = existing[key];
      if (Array.isArray(nested)) {
        entries.push(...nested);
      } else if (isRecord(nested)) {
        entries.push(nested);
      } else if (typeof nested === "string") {
        entries.push(...existingBindingEntries(nested));
      }
    }
    if (entries.length > 0) return entries;
    return [existing];
  }
  return [];
}

export function mergePinnedQuoteBindings(
  existing: unknown,
  incoming: readonly PinnedQuoteBinding[],
): PinnedQuoteBinding[] {
  const merged: PinnedQuoteBinding[] = [];
  const indexByKey = new Map<string, number>();

  const add = (binding: PinnedQuoteBinding | null): void => {
    if (binding === null) return;
    const key = `${binding.evidenceId}\u0000${binding.quote}`;
    const existingIndex = indexByKey.get(key);
    if (existingIndex !== undefined) {
      merged[existingIndex] = binding;
      return;
    }
    indexByKey.set(key, merged.length);
    merged.push(binding);
  };

  for (const entry of existingBindingEntries(existing)) {
    add(normalizeExistingBinding(entry));
  }
  for (const binding of incoming) {
    add(normalizeExistingBinding(binding));
  }

  return merged;
}
