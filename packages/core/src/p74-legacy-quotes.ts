/**
 * Read-only projection of legacy string quotes stored on belief metadata.
 *
 * Legacy rows persist quote text without an evidence binding. Projection never
 * rewrites or repairs those rows: it only classifies each quote against the
 * current same-scope parent snapshots so callers can distinguish an
 * unambiguous old match from an ambiguous, withdrawn or unverified one.
 */

export const P74_LEGACY_QUOTES_SCHEMA = "cortex/p74-legacy-quotes@1" as const;

export interface LegacyParentView {
  evidenceId: string;
  scopeId: string;
  content: string | null;
  contentHash: string;
  active: boolean;
}

export interface LegacyQuoteProjection {
  quote: string;
  status:
    | "unambiguous_legacy"
    | "legacy_ambiguous"
    | "legacy_unverified"
    | "parent_withdrawn";
  matchedEvidenceId: string | null;
  candidateEvidenceIds: string[];
  verifiedAt: null;
}

function nfcCollapsedWhitespace(value: string): string {
  return value.normalize("NFC").replace(/\s+/gu, " ").trim();
}

function sortedUniqueIds(ids: readonly string[]): string[] {
  return [...new Set(ids)].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

function collapseInScopeParents(
  parents: readonly LegacyParentView[],
  scopeId: string,
): LegacyParentView[] {
  const byEvidenceId = new Map<string, LegacyParentView>();
  for (const parent of parents) {
    if (parent.scopeId !== scopeId) continue;
    const existing = byEvidenceId.get(parent.evidenceId);
    if (existing === undefined) {
      byEvidenceId.set(parent.evidenceId, {
        ...parent,
        active: parent.active === true,
      });
      continue;
    }
    byEvidenceId.set(parent.evidenceId, {
      ...existing,
      active: existing.active === true && parent.active === true,
      content: existing.content !== null ? existing.content : parent.content,
    });
  }
  return [...byEvidenceId.values()];
}

export function projectLegacyStringQuotes(
  rawQuotes: readonly string[],
  parents: readonly LegacyParentView[],
  scopeId: string,
): LegacyQuoteProjection[] {
  const projections: LegacyQuoteProjection[] = [];
  const inScopeParents = collapseInScopeParents(parents, scopeId);

  for (const raw of rawQuotes) {
    if (typeof raw !== "string") continue;
    const quote = raw;
    const normalizedQuote = nfcCollapsedWhitespace(quote);

    if (normalizedQuote.length === 0) {
      projections.push({
        quote,
        status: "legacy_unverified",
        matchedEvidenceId: null,
        candidateEvidenceIds: [],
        verifiedAt: null,
      });
      continue;
    }

    const activeMatches: LegacyParentView[] = [];
    const withdrawnMatches: LegacyParentView[] = [];
    const withdrawnMatchingIds: string[] = [];
    for (const parent of inScopeParents) {
      const withdrawn = parent.active !== true || parent.content === null;
      const matches =
        typeof parent.content === "string" &&
        nfcCollapsedWhitespace(parent.content).includes(normalizedQuote);
      if (withdrawn) {
        withdrawnMatches.push(parent);
        if (matches) withdrawnMatchingIds.push(parent.evidenceId);
      } else if (matches) {
        activeMatches.push(parent);
      }
    }
    const activeMatchingIds = activeMatches.map((parent) => parent.evidenceId);
    const matchingIds = [...activeMatchingIds, ...withdrawnMatchingIds];

    if (activeMatches.length === 1) {
      const matchedEvidenceId = activeMatches[0]!.evidenceId;
      projections.push({
        quote,
        status: "unambiguous_legacy",
        matchedEvidenceId,
        candidateEvidenceIds: sortedUniqueIds(matchingIds),
        verifiedAt: null,
      });
      continue;
    }

    if (activeMatches.length > 1) {
      projections.push({
        quote,
        status: "legacy_ambiguous",
        matchedEvidenceId: null,
        candidateEvidenceIds: sortedUniqueIds(activeMatchingIds),
        verifiedAt: null,
      });
      continue;
    }

    if (withdrawnMatches.length > 0) {
      const candidateIds =
        withdrawnMatchingIds.length > 0
          ? withdrawnMatchingIds
          : withdrawnMatches.map((parent) => parent.evidenceId);
      projections.push({
        quote,
        status: "parent_withdrawn",
        matchedEvidenceId: null,
        candidateEvidenceIds: sortedUniqueIds(candidateIds),
        verifiedAt: null,
      });
      continue;
    }

    projections.push({
      quote,
      status: "legacy_unverified",
      matchedEvidenceId: null,
      candidateEvidenceIds: [],
      verifiedAt: null,
    });
  }
  return projections;
}

type UnknownRecord = Record<string, unknown>;

function isRecord(value: unknown): value is UnknownRecord {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isStructuredQuoteEntry(entry: unknown): boolean {
  if (!isRecord(entry)) return false;
  return typeof entry.quote === "string";
}

const STRUCTURED_QUOTE_KEYS = [
  "pageQuotes",
  "quotesByEvidence",
  "quoteBindings",
  "pinnedQuotes",
] as const;

export function classifyStoredQuoteMetadata(
  metadata: Readonly<Record<string, unknown>> | null | undefined,
): {
  format: "none" | "structured" | "legacy_strings" | "mixed";
  structuredCount: number;
  legacyStringCount: number;
} {
  if (!isRecord(metadata)) {
    return { format: "none", structuredCount: 0, legacyStringCount: 0 };
  }

  let structuredCount = 0;
  let legacyStringCount = 0;

  const quotes = metadata["quotes"];
  if (Array.isArray(quotes)) {
    for (const entry of quotes) {
      if (typeof entry === "string") {
        legacyStringCount += 1;
      } else if (isStructuredQuoteEntry(entry)) {
        structuredCount += 1;
      }
    }
  }

  for (const key of STRUCTURED_QUOTE_KEYS) {
    const raw = metadata[key];
    if (!Array.isArray(raw)) continue;
    for (const entry of raw) {
      if (isStructuredQuoteEntry(entry)) structuredCount += 1;
    }
  }

  const format =
    structuredCount === 0 && legacyStringCount === 0
      ? "none"
      : structuredCount > 0 && legacyStringCount === 0
        ? "structured"
        : structuredCount === 0 && legacyStringCount > 0
          ? "legacy_strings"
          : "mixed";

  return { format, structuredCount, legacyStringCount };
}
