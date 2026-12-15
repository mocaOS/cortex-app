/**
 * Canonical source reconciliation for bulk ingest (Defects 2.2 / 2.3).
 *
 * An ingest run that carries an interim Markdown conversion (Tier D header,
 * `## Page N` sections), a renamed copy (`report (1).pdf`), a second batch of
 * the same body or a re-upload of an already-stored URI must not silently
 * become a *second* document. This module answers one question, synchronously
 * and deterministically, before any evidence is written:
 *
 *   "Which already-active document in this **exactly one** scope does this
 *    incoming file represent — and should the runtime attach its media to that
 *    document, supersede it, or insert a new one?"
 *
 * Everything here is read-only and strictly `scope_id`-isolated: no helper
 * accepts more than one scope, and every SQL statement pins `scope_id = ?`
 * (the `evidence` table's `idx_evidence_scope_uri_hash` / `idx_evidence_scope_seq`
 * indexes cover those seeks). No environment variable is read; the caller owns
 * the mode (`auto` | `attach_media` | `supersede` | `none`).
 *
 * The expensive part is bounded on purpose: candidate Markdown documents are
 * shortlisted by name (`MAX_MARKDOWN_CANDIDATES`), verified from at most
 * `MAX_RECONCILE_CHUNKS` decrypted chunks / `MAX_RECONCILE_TEXT_CHARS` of
 * plaintext, and compared with a 5,000-token Jaccard cap — a 300-document scope
 * never turns one upload into a corpus scan.
 *
 * False merges are the failure mode that matters: `README.pdf` must never eat
 * an unrelated `README.md`, so every candidate must clear a similarity floor
 * (`0.45`, or `0.20` when the document itself declares the incoming filename),
 * an ambiguous tie refuses instead of guessing, and two raw files that merely
 * share a stem (`budget.docx` vs `budget.xlsx`) are never merged because only
 * *converted Markdown* siblings are ever candidates.
 */

import { CortexError } from "@mocaos/cortex-core";

import type { CortexEngine, EvidenceRecord } from "@mocaos/cortex-core";

/** How an ingest run reconciles an incoming file against active evidence. */
export type IngestReconcileMode = "auto" | "attach_media" | "supersede" | "none";

/** One already-active document of a scope, in deterministic reading order. */
export interface ActiveDocumentRef {
  sourceUri: string;
  /** First active evidence id (canonical parent for vision image registration). */
  evidenceId: string;
  /** All active evidence ids belonging to this sourceUri in deterministic order. */
  evidenceIds: string[];
}

/** An active document that the incoming file was matched against. */
export interface ReconcileTarget extends ActiveDocumentRef {
  matchKind: "exact_uri" | "body_hash" | "markdown_sibling" | "copy_suffix";
  /** Token-level Jaccard similarity in [0, 1] (1.0 for exact body hash). */
  similarity: number;
}

export type ReconcileAction =
  | "insert"
  | "unchanged_attach_media"
  | "attach_media"
  | "supersede";

/** The plan one incoming file resolves to; `target` is absent only for `insert`. */
export interface ReconcilePlan {
  action: ReconcileAction;
  /** The active document the action refers to, with the reason it matched. */
  target?: ReconcileTarget;
}

export interface ReconcilePlanOptions {
  mode: IngestReconcileMode;
  /** Opt-in whole-body duplicate detection (the job's `dedupeByContent`). */
  dedupeByContent?: boolean;
  /** Source URI the incoming rows would be written under. */
  sourceUri: string;
  /** Original filename of the incoming file (drives stem matching). */
  filename: string;
  /** Parsed Markdown body of the incoming file. */
  markdown: string;
  /** Normalized whole-body hash (`normalizedBodySha256`) when available. */
  normalizedBodySha256?: string;
  /** Evidence ids the write of this file would produce / did produce. */
  newEvidenceIds?: readonly string[];
  /** Body hash → source URI of earlier files in the same job. */
  seenBodyHashes?: ReadonlyMap<string, string>;
}

/**
 * Upper bound on unique tokens compared per document.
 *
 * Jaccard over the first 5,000 distinct word tokens keeps one comparison O(N)
 * on a 500-page conversion without ever touching the whole corpus.
 */
const MAX_SIMILARITY_TOKENS = 5_000;

/** Chunks of one candidate document decrypted for verification. */
const MAX_RECONCILE_CHUNKS = 32;

/** Plaintext of one candidate document decrypted for verification. */
const MAX_RECONCILE_TEXT_CHARS = 64 * 1024;

/** Name-matched Markdown candidates verified per incoming file. */
const MAX_MARKDOWN_CANDIDATES = 8;

/**
 * Name-filtered Markdown sources one reconciliation may read back.
 *
 * The cap is a cost bound only, never a positional cut: the SQL `LIKE` needles
 * already restrict the scan to names that can be siblings, so a document at
 * position 2,051 of a large scope is inside the first rows, not beyond them.
 */
const MAX_LISTED_MARKDOWN_SOURCES = 5_000;

/** Similarity a candidate must reach when the document declares its source. */
const DECLARED_SOURCE_MIN_SIMILARITY = 0.2;

/** Similarity a same-stem/same-path candidate must reach on its own. */
const SIBLING_MIN_SIMILARITY = 0.45;

/**
 * Similarity a stem-matched fallback sibling must reach before it becomes the
 * media parent of a tombstone-blocked upload (unless the sibling explicitly
 * declares the incoming source/filename, or is the exact same source URI).
 */
const MEDIA_FALLBACK_MIN_SIMILARITY = 0.25;

/** Similarity a copy-suffixed incoming file (`foo (1).pdf`) must reach. */
const COPY_SUFFIX_MIN_SIMILARITY = 0.7;

/**
 * Similarity a copy-suffixed raw file (`foo (1).docx`) must reach against an
 * already-active raw canonical document (`foo.docx`).
 *
 * Deliberately higher than the Markdown-conversion floor: a genuinely
 * different document that merely happens to share a name (`report (1).docx`
 * vs `report.docx`) must never be collapsed just because the names line up.
 */
const COPY_SUFFIX_RAW_MIN_SIMILARITY = 0.85;

/** `auto` mode keeps an existing document at or above this similarity. */
const AUTO_ATTACH_MIN_SIMILARITY = 0.7;

/** Lead over the runner-up that makes the best candidate unambiguous. */
const UNIQUE_LEAD_MARGIN = 0.05;

const MARKDOWN_EXTENSIONS: ReadonlySet<string> = new Set(["md", "markdown", "mdx"]);

const URI_SCHEME = /^([a-z][a-z0-9+.-]*):\/\//iu;

/** v1 migration / `download-zip` id prefix (`a1b2c3d4--report.md`). */
const LEGACY_ID_PREFIX = /^(?:[0-9a-f]{8}--)+/iu;

/**
 * Browsers/v1 export copy suffix (`report (1).ext`, `report - Kopie (2).ext`).
 *
 * Only parenthesized 1–3 digit copy indexes and `- Kopie` / `- Copy` count:
 * bracketed years (`Spec [2026].pdf`) and four-digit parenthesized years
 * (`Report (2026).pdf`) are part of the document name, never a copy suffix.
 */
const COPY_SUFFIX =
  /(?:\s*\(\d{1,3}\)|\s*-\s*(?:Kopie|Copy)(?:\s*\(\d{1,3}\))?)$/iu;

/** `> Collection:` / `> Source:` / `> Legacy-ID:` / `> Page:` quote headers. */
const QUOTE_HEADER = /^>+\s*(?:Collection|Source|Legacy-ID|Page):.*$/iu;

/** `## Page 12` OCR section markers (whole line is boilerplate). */
const PAGE_HEADING = /^#{1,6}\s+page\s+\d+\s*$/iu;

/** ATX heading marker; the heading *text* still carries document content. */
const HEADING_MARKER = /^#{1,6}\s+/u;

/** Horizontal rule; pure separator, never a token. */
const HORIZONTAL_RULE = /^[-*_]{3,}$/u;

/** Lowercased Unicode word tokens of at least three characters. */
const WORD_TOKEN = /\p{L}[\p{L}\p{N}]{2,}/gu;

/** `> Source: <name>` declarations inside an existing interim conversion. */
const SOURCE_DECLARATION = /^[ \t]*>+[ \t]*Source:[ \t]*(\S.*)$/gimu;

/** Everything a caller needs to reason about one path segment or file name. */
export interface CanonicalStemInfo {
  /** Lowercased URI scheme without `://` ("" when the input is a bare path). */
  scheme: string;
  /** Directories of the normalized path, `/`-joined ("" at the root). */
  dir: string;
  /** Final path segment, original case, copy suffix retained. */
  base: string;
  /** Lowercased final extension without the dot ("" when there is none). */
  ext: string;
  /** `base` minus its final extension (`report.pdf.md` → `report.pdf`). */
  stem: string;
  /** `base` minus a trailing Markdown extension (`report.pdf.md` → `report.pdf`). */
  innerBase: string;
  /** `innerBase` minus its final extension (`report.pdf.md` → `report`). */
  innerStem: string;
  /** Lowercased extension of `innerBase` ("" when there is none). */
  innerExt: string;
  /** `stem` with a v1 id prefix removed (`a1b2c3d4--report.md` → `report`). */
  cleanStem: string;
  /** `cleanStem` with a copy suffix removed (`report (1).docx` → `report`). */
  strippedCopyStem: string;
  /** True when `strippedCopyStem` differs from `cleanStem`. */
  hasCopySuffix: boolean;
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

/** Lowercased extension of a single path segment ("" for none / dotfiles). */
function extensionOf(name: string): string {
  const dot = name.lastIndexOf(".");
  if (dot <= 0 || dot === name.length - 1) return "";
  return name.slice(dot + 1).toLowerCase();
}

/** Remove `<8hex>--` prefixes a v1 export prepended to its document names. */
function stripLegacyIdPrefix(stem: string): string {
  const stripped = stem.replace(LEGACY_ID_PREFIX, "").trim();
  return stripped.length > 0 ? stripped : stem;
}

/** Remove a download copy suffix (`report (1)` → `report`). */
function stripCopySuffix(stem: string): string {
  const stripped = stem.replace(COPY_SUFFIX, "").trim();
  return stripped.length > 0 ? stripped : stem;
}

/**
 * Decompose a filename or source URI into the exact identities reconciliation
 * compares: scheme, directory, base, extension, the interim-Markdown inner
 * stem, the v1-cleaned stem and the copy-suffix-free stem.
 *
 * `upload://Standards/report.pdf.md` → `{ scheme: "upload", dir: "Standards",
 * base: "report.pdf.md", ext: "md", stem: "report.pdf", innerBase:
 * "report.pdf", innerStem: "report", innerExt: "pdf", cleanStem: "report.pdf",
 * strippedCopyStem: "report.pdf" }`, which is exactly what the sibling tiers
 * need to see the PDF behind the conversion. The input is NFC-normalized so a
 * macOS NFD name and an NFC name decompose identically.
 */
export function canonicalStemInfo(filenameOrUri: string): CanonicalStemInfo {
  // macOS exports NFD (`A\u0308pfel`) while most other sources are NFC
  // (`Äpfel`); one spelling keeps every comparison below meaningful.
  const raw = (typeof filenameOrUri === "string" ? filenameOrUri : "").normalize("NFC").trim();
  // Query strings and fragments never identify the document.
  let rest = raw.replace(/[?#].*$/u, "");
  let scheme = "";
  const schemeMatch = URI_SCHEME.exec(rest);
  if (schemeMatch !== null) {
    scheme = (schemeMatch[1] ?? "").toLowerCase();
    rest = rest.slice(schemeMatch[0].length);
  }
  const path = rest
    .replace(/\\/gu, "/")
    .replace(/\/{2,}/gu, "/")
    .replace(/^\/+/u, "")
    .replace(/\/+$/u, "");
  const segments = path.split("/").filter((segment) => segment.length > 0);
  const base = segments.length > 0 ? (segments[segments.length - 1] as string) : "";
  const dir = segments.slice(0, -1).join("/");
  const ext = extensionOf(base);
  const stem = ext.length > 0 ? base.slice(0, base.length - ext.length - 1) : base;
  // Interim conversion names keep the original extension *inside* the stem
  // (`report.pdf.md`), so a raw `report.pdf` can be recognised as its source.
  const innerBase = MARKDOWN_EXTENSIONS.has(ext) ? stem : base;
  const innerExt = extensionOf(innerBase);
  const innerStem =
    innerExt.length > 0 ? innerBase.slice(0, innerBase.length - innerExt.length - 1) : innerBase;
  const cleanStem = stripLegacyIdPrefix(stem);
  const strippedCopyStem = stripCopySuffix(cleanStem);
  return {
    scheme,
    dir,
    base,
    ext,
    stem,
    innerBase,
    innerStem,
    innerExt,
    cleanStem,
    strippedCopyStem,
    hasCopySuffix: strippedCopyStem !== cleanStem,
  };
}

/** One Markdown document reduced to comparable tokens. */
function tokenizeForSimilarity(markdown: string): Set<string> {
  const tokens = new Set<string>();
  for (const rawLine of markdown.split(/\r?\n/u)) {
    const line = rawLine.trim();
    if (line.length === 0) continue;
    // Boilerplate an interim conversion adds on top of the raw text.
    if (QUOTE_HEADER.test(line)) continue;
    if (PAGE_HEADING.test(line)) continue;
    if (HORIZONTAL_RULE.test(line)) continue;
    const body = line.replace(HEADING_MARKER, "").toLowerCase();
    const matches = body.match(WORD_TOKEN);
    if (matches === null) continue;
    for (const token of matches) {
      tokens.add(token);
      if (tokens.size >= MAX_SIMILARITY_TOKENS) return tokens;
    }
  }
  return tokens;
}

/**
 * Exact Jaccard similarity `|A ∩ B| / |A ∪ B|` over lowercased word tokens
 * (words of three characters or more), after removing the boilerplate an
 * interim Markdown conversion adds (`> Collection: …`, `> Source: …`,
 * `## Page 1`, horizontal rules, heading markers).
 *
 * Capped at the first {@link MAX_SIMILARITY_TOKENS} distinct tokens per
 * document so one comparison stays O(N) on a very large conversion. Returns
 * `0` when either side has no token at all — two empty bodies are *not* a
 * match, so a symbol-only or image-only file never reconciles by accident.
 */
export function tokenJaccardSimilarity(leftMarkdown: string, rightMarkdown: string): number {
  const left = tokenizeForSimilarity(typeof leftMarkdown === "string" ? leftMarkdown : "");
  const right = tokenizeForSimilarity(typeof rightMarkdown === "string" ? rightMarkdown : "");
  if (left.size === 0 || right.size === 0) return 0;
  const [small, large] = left.size <= right.size ? [left, right] : [right, left];
  let shared = 0;
  for (const token of small) {
    if (large.has(token)) shared += 1;
  }
  return shared / (small.size + large.size - shared);
}

/**
 * Parse the operator's reconciliation mode.
 *
 * Case-insensitive, `attach-media` accepted as a spelling of `attach_media`.
 * An absent value (undefined / null / empty string) falls back to `auto`;
 * anything unrecognised is a caller error, never a silent `auto`.
 */
export function parseIngestReconcileMode(
  raw: unknown,
  fallback: IngestReconcileMode = "auto",
): IngestReconcileMode {
  if (raw === undefined || raw === null) return fallback;
  if (typeof raw !== "string") {
    throw new CortexError(
      "invalid_request",
      `reconcile mode must be one of auto, attach_media, supersede, none (got ${typeof raw})`,
      { value: String(raw) },
    );
  }
  const normalized = raw.trim().toLowerCase().replace(/[-\s]+/gu, "_");
  if (normalized.length === 0) return fallback;
  if (
    normalized === "auto" ||
    normalized === "attach_media" ||
    normalized === "supersede" ||
    normalized === "none"
  ) {
    return normalized;
  }
  throw new CortexError(
    "invalid_request",
    `reconcile mode "${raw.trim()}" is not one of auto, attach_media, supersede, none`,
    { value: raw },
  );
}

/**
 * The active document that carries `bodySha256` in its first chunk metadata.
 *
 * The stamp lives on exactly one row per document (`normalizedBodySha256`), so
 * this scope-scoped `instr` scan returns the canonical source URI **and** the
 * document's first active evidence id — the parent any embedded image must be
 * registered against, not the raw row that happened to carry the stamp.
 */
export function findActiveDocumentByBodyHash(
  engine: CortexEngine,
  scopeId: string,
  bodySha256: string,
): ActiveDocumentRef | undefined {
  if (!isNonEmptyString(scopeId) || !isNonEmptyString(bodySha256)) return undefined;
  let sourceUri: string | undefined;
  try {
    const row = engine.db
      .prepare(
        `SELECT source_uri FROM evidence
          WHERE scope_id = ? AND status = 'active'
            AND source_uri IS NOT NULL
            AND instr(COALESCE(metadata_json, ''), ?) > 0
          ORDER BY recorded_at ASC, seq ASC
          LIMIT 1`,
      )
      .get<{ source_uri: string | null }>(scopeId, `"normalizedBodySha256":"${bodySha256}"`);
    sourceUri = row?.source_uri ?? undefined;
  } catch {
    return undefined;
  }
  if (!isNonEmptyString(sourceUri)) return undefined;
  return findActiveDocumentBySourceUri(engine, scopeId, sourceUri);
}

/**
 * Every active evidence id of one source URI, in reading order.
 *
 * `evidenceId` is the first row (`recorded_at`, then `seq`), which is the
 * canonical parent for vision image registration; `evidenceIds` is the whole
 * set a supersede has to retract when the file changed.
 */
export function findActiveDocumentBySourceUri(
  engine: CortexEngine,
  scopeId: string,
  sourceUri: string,
): ActiveDocumentRef | undefined {
  if (!isNonEmptyString(scopeId) || !isNonEmptyString(sourceUri)) return undefined;
  let rows: Array<{ id: string }> = [];
  try {
    rows = engine.db
      .prepare(
        `SELECT id FROM evidence
          WHERE scope_id = ? AND status = 'active' AND source_uri = ?
          ORDER BY recorded_at ASC, seq ASC`,
      )
      .all<{ id: string }>(scopeId, sourceUri);
  } catch {
    return undefined;
  }
  const evidenceIds = rows.map((row) => row.id).filter(isNonEmptyString);
  const evidenceId = evidenceIds[0];
  if (evidenceId === undefined) return undefined;
  return { sourceUri, evidenceId, evidenceIds };
}

/** Escape SQL `LIKE` metacharacters so a filename is matched literally. */
function escapeLikePattern(value: string): string {
  return value.replace(/[%_\\]/gu, "\\$&");
}

/**
 * SQL `LIKE` needles for a stem across every spelling a stored URI can take.
 *
 * Lowercased for ASCII case folding, original case because SQLite's `lower()`
 * is ASCII-only, and NFC *and* NFD because macOS exports NFD while
 * `canonicalStemInfo()` normalizes to NFC. Both `/` (ordinary path segment)
 * and `--` (v1 `<8hex>--` prefix) are covered.
 */
function stemLikePatterns(stems: readonly string[]): string[] {
  const patterns: string[] = [];
  const seen = new Set<string>();
  for (const stem of stems) {
    const trimmed = stem.trim();
    if (trimmed.length === 0) continue;
    for (const spelling of [trimmed, trimmed.toLowerCase()]) {
      for (const form of [spelling.normalize("NFC"), spelling.normalize("NFD")]) {
        for (const prefix of ["/", "--"]) {
          const pattern = `%${prefix}${escapeLikePattern(form)}%`;
          if (seen.has(pattern)) continue;
          seen.add(pattern);
          patterns.push(pattern);
        }
      }
    }
  }
  return patterns;
}

/**
 * Active `.md` / `.markdown` / `.mdx` source URIs of one scope whose *name*
 * can be a sibling of the incoming document.
 *
 * The name filter lives in SQL, not in a blind `LIMIT` over the scope: the
 * `LIKE` needles cover `<stem>.md`, `<stem>.<ext>.md` under any directory and
 * the v1 `<8hex>--<stem>.md` form, so a sibling at position 2,051 of a large
 * scope is still found. Every spelling the pair of names can take is included
 * (lowercased for ASCII case folding, original case because SQLite's
 * `lower()` is ASCII-only, and NFC *and* NFD because macOS exports NFD while
 * `canonicalStemInfo()` normalizes to NFC). The trailing `LIMIT` is a cost
 * bound on a one-character stem, not a positional cut: rows only reach it
 * after the name filter already selected them.
 */
function listActiveMarkdownSources(
  engine: CortexEngine,
  scopeId: string,
  incoming: CanonicalStemInfo,
): string[] {
  const patterns = stemLikePatterns([incoming.stem, incoming.strippedCopyStem]);
  if (patterns.length === 0) return [];
  try {
    const rows = engine.db
      .prepare(
        `SELECT DISTINCT source_uri FROM evidence
          WHERE scope_id = ? AND status = 'active' AND source_uri IS NOT NULL
            AND (lower(source_uri) LIKE '%.md'
              OR lower(source_uri) LIKE '%.markdown'
              OR lower(source_uri) LIKE '%.mdx')
            AND (${patterns.map(() => `lower(source_uri) LIKE ? ESCAPE '\\'`).join(" OR ")})
          ORDER BY source_uri ASC
          LIMIT ?`,
      )
      .all<{ source_uri: string | null }>(scopeId, ...patterns, MAX_LISTED_MARKDOWN_SOURCES);
    return rows
      .map((row) => row.source_uri)
      .filter((uri): uri is string => isNonEmptyString(uri));
  } catch {
    return [];
  }
}

/**
 * Active non-vision source URIs of one scope whose *name* can be a raw
 * canonical sibling of the incoming file (`foo (1).docx` → `foo.docx`).
 *
 * Same name-filter-in-SQL discipline as {@link listActiveMarkdownSources}:
 * the needles constrain the scan to the stem under `/` or a v1 `--` prefix,
 * and `vision://` derived records are excluded so an image capture can never
 * become a document target.
 */
function listActiveRawSources(
  engine: CortexEngine,
  scopeId: string,
  incoming: CanonicalStemInfo,
): string[] {
  const patterns = stemLikePatterns([incoming.strippedCopyStem]);
  if (patterns.length === 0) return [];
  try {
    const rows = engine.db
      .prepare(
        `SELECT DISTINCT source_uri FROM evidence
          WHERE scope_id = ? AND status = 'active' AND source_uri IS NOT NULL
            AND source_uri NOT LIKE 'vision://%'
            AND (${patterns.map(() => `lower(source_uri) LIKE ? ESCAPE '\\'`).join(" OR ")})
          ORDER BY source_uri ASC
          LIMIT ?`,
      )
      .all<{ source_uri: string | null }>(scopeId, ...patterns, MAX_LISTED_MARKDOWN_SOURCES);
    return rows
      .map((row) => row.source_uri)
      .filter((uri): uri is string => isNonEmptyString(uri));
  } catch {
    return [];
  }
}

/**
 * Does a name the existing document *declares* (its metadata or its
 * `> Source:` header) refer to the incoming document?
 *
 * Compared at every granularity `canonicalStemInfo` exposes, so
 * `report.pdf`, `report.pdf.md`, `a1b2c3d4--report.md` and `report (1).pdf`
 * all declare the same source document.
 */
function declaredNameMatchesIncoming(declared: string, incoming: CanonicalStemInfo): boolean {
  const info = canonicalStemInfo(declared);
  if (info.base.length === 0) return false;
  const incomingBase = incoming.base.toLowerCase();
  const incomingStem = incoming.stem.toLowerCase();
  const incomingCopy = incoming.strippedCopyStem.toLowerCase();
  const identities = [
    info.base.toLowerCase(),
    info.stem.toLowerCase(),
    info.innerBase.toLowerCase(),
    info.cleanStem.toLowerCase(),
    info.strippedCopyStem.toLowerCase(),
  ];
  return identities.some(
    (identity) =>
      identity.length > 0 &&
      (identity === incomingBase || identity === incomingStem || identity === incomingCopy),
  );
}

/**
 * Stricter variant used by the tombstone-blocked media fallback.
 *
 * Requires the declared source/filename to name the incoming file's *full
 * basename* (ignoring a copy suffix on the incoming name), not merely its
 * stem: a `README.md` does not explicitly declare `README.pdf`, while
 * `> Source: broken.pdf` or `originalFilename: "broken.pdf"` does. Without
 * this, two unrelated same-stem documents at similarity `0` would still share
 * a media parent.
 */
function declaredNameExplicitlyMatchesIncoming(
  declared: string,
  incoming: CanonicalStemInfo,
): boolean {
  const info = canonicalStemInfo(declared);
  if (info.base.length === 0) return false;
  const targets = new Set<string>();
  if (incoming.base.length > 0) targets.add(incoming.base.toLowerCase());
  if (incoming.hasCopySuffix && incoming.strippedCopyStem.length > 0) {
    const ext = incoming.ext.length > 0 ? `.${incoming.ext}` : "";
    targets.add(`${incoming.strippedCopyStem}${ext}`.toLowerCase());
  }
  if (targets.has(info.base.toLowerCase())) return true;
  // An interim name (`broken.pdf.md`) carries the source basename inside.
  return info.innerBase.length > 0 && targets.has(info.innerBase.toLowerCase());
}

interface CandidatePlaintext {
  text: string;
  /** The document names the incoming file (metadata or `> Source:` header). */
  declaredSourceMatch: boolean;
  /** The declared source/filename names the incoming full basename. */
  explicitNameMatch: boolean;
}

/**
 * Decrypted head of one candidate document, bounded to
 * {@link MAX_RECONCILE_CHUNKS} chunks / {@link MAX_RECONCILE_TEXT_CHARS}.
 *
 * `engine.getEvidence()` transparently decrypts `cryptoShred: true` rows, and a
 * row whose key is gone simply contributes no text — reconciliation is
 * fail-safe, never fatal.
 */
function loadCandidatePlaintext(
  engine: CortexEngine,
  target: ActiveDocumentRef,
  incoming: CanonicalStemInfo,
): CandidatePlaintext {
  let text = "";
  let declaredSourceMatch = false;
  let explicitNameMatch = false;
  for (const id of target.evidenceIds.slice(0, MAX_RECONCILE_CHUNKS)) {
    let record: EvidenceRecord | undefined;
    try {
      record = engine.getEvidence(id);
    } catch {
      record = undefined;
    }
    if (record === undefined) continue;
    const content = typeof record.content === "string" ? record.content : "";
    if (!declaredSourceMatch || !explicitNameMatch) {
      const metadata = record.metadata ?? {};
      for (const key of ["originalFilename", "filename"]) {
        const value = metadata[key];
        if (typeof value !== "string") continue;
        if (!declaredSourceMatch && declaredNameMatchesIncoming(value, incoming)) {
          declaredSourceMatch = true;
        }
        if (!explicitNameMatch && declaredNameExplicitlyMatchesIncoming(value, incoming)) {
          explicitNameMatch = true;
        }
      }
    }
    if ((!declaredSourceMatch || !explicitNameMatch) && content.length > 0) {
      for (const match of content.matchAll(SOURCE_DECLARATION)) {
        const declared = (match[1] ?? "").trim();
        if (declared.length === 0) continue;
        if (!declaredSourceMatch && declaredNameMatchesIncoming(declared, incoming)) {
          declaredSourceMatch = true;
        }
        if (!explicitNameMatch && declaredNameExplicitlyMatchesIncoming(declared, incoming)) {
          explicitNameMatch = true;
        }
        if (declaredSourceMatch && explicitNameMatch) break;
      }
    }
    if (content.length > 0 && text.length < MAX_RECONCILE_TEXT_CHARS) {
      text += `${content}\n`;
    }
    if (text.length >= MAX_RECONCILE_TEXT_CHARS) break;
  }
  return {
    text: text.slice(0, MAX_RECONCILE_TEXT_CHARS),
    declaredSourceMatch,
    explicitNameMatch,
  };
}

/** How a candidate relates by name: exact path, basename, or copy suffix. */
type SiblingTier = 1 | 2 | 3;

/**
 * Classify one Markdown candidate against the incoming file's names.
 *
 * Strict priority: an exact path sibling outranks a basename sibling, which
 * outranks a copy-suffix sibling. Similarity decides acceptance later; this
 * step only decides which gate applies.
 */
function classifySiblingTier(
  incomingPath: CanonicalStemInfo,
  incomingName: CanonicalStemInfo,
  candidate: CanonicalStemInfo,
): SiblingTier | undefined {
  const incomingBase = incomingName.base.toLowerCase();
  const incomingStem = incomingName.stem.toLowerCase();
  // Tier 1: the same directory, same document, `.md` appended
  // (`sub/doc.pdf.md`, `sub/doc.md`).
  if (
    candidate.scheme === incomingPath.scheme &&
    candidate.dir.toLowerCase() === incomingPath.dir.toLowerCase() &&
    incomingPath.base.length > 0
  ) {
    const siblingBase = `${incomingPath.base}.md`.toLowerCase();
    const siblingStem = `${incomingPath.stem}.md`.toLowerCase();
    const candidateBase = candidate.base.toLowerCase();
    if (candidateBase === siblingBase || candidateBase === siblingStem) return 1;
  }
  // Tier 2: same document anywhere in the scope, by basename
  // (`Standards/doc.pdf.md`, `Standards/doc.md`, `a1b2c3d4--doc.md`).
  const candidateInnerBase = candidate.innerBase.toLowerCase();
  const candidateCleanStem = candidate.cleanStem.toLowerCase();
  const candidateInnerStem = stripLegacyIdPrefix(candidate.innerStem).toLowerCase();
  const candidateInnerBaseClean = stripLegacyIdPrefix(candidate.innerBase).toLowerCase();
  // The inner stem only names the same document when the conversion kept the
  // incoming extension (`report.pdf.md` for `report.pdf`): `budget.docx.md`
  // must never absorb `budget.xlsx`, however close the text is.
  const incomingExt = incomingName.ext.toLowerCase();
  const innerExtCompatible =
    candidate.innerExt.length === 0 || candidate.innerExt === incomingExt;
  if (
    candidateInnerBase === incomingBase ||
    candidateInnerBaseClean === incomingBase ||
    candidateCleanStem === incomingStem ||
    (candidateInnerStem === incomingStem && innerExtCompatible)
  ) {
    return 2;
  }
  // Tier 3: a download copy of the same document (`foo (1).pdf` →
  // `foo.md` / `foo.pdf.md`), accepted only at high similarity.
  if (!incomingName.hasCopySuffix || incomingName.strippedCopyStem.length === 0) return undefined;
  const copyStem = incomingName.strippedCopyStem.toLowerCase();
  const copyInner = `${copyStem}.${incomingName.ext.toLowerCase()}`;
  if (candidateCleanStem === copyStem) return 3;
  if (candidateInnerBase === copyInner) return 3;
  return undefined;
}

interface VerifiedCandidate {
  target: ReconcileTarget;
  tier: SiblingTier;
}

/**
 * The interim-Markdown document an incoming **raw** file converts from.
 *
 * Only raw non-Markdown files are considered: two ordinary `.md` uploads that
 * merely share a stem are different documents and are never merged. Candidate
 * Markdown documents are shortlisted by name (tier + URI, deterministic),
 * verified against their decrypted head plus their declared
 * `originalFilename` / `filename` / `> Source:` name, and accepted only above
 * the tier's similarity floor.
 *
 * A tie is *refused*, not guessed: when two candidates pass and the best does
 * not lead clearly (and no unique exact-path sibling exists), the caller gets
 * `undefined` and the incoming file stays a separate document.
 */
export function findConvertedMarkdownTarget(
  engine: CortexEngine,
  scopeId: string,
  incomingSourceUri: string,
  incomingFilename: string,
  incomingMarkdown: string,
): ReconcileTarget | undefined {
  if (!isNonEmptyString(scopeId)) return undefined;
  const filename = typeof incomingFilename === "string" ? incomingFilename.trim() : "";
  const sourceUri = typeof incomingSourceUri === "string" ? incomingSourceUri.trim() : "";
  const incomingName =
    filename.length > 0 ? canonicalStemInfo(filename) : canonicalStemInfo(sourceUri);
  const incomingPath = sourceUri.length > 0 ? canonicalStemInfo(sourceUri) : incomingName;
  if (incomingName.base.length === 0) return undefined;
  // Only raw documents: `.md` vs `.md` is never a conversion pair.
  if (MARKDOWN_EXTENSIONS.has(incomingName.ext)) return undefined;
  if (MARKDOWN_EXTENSIONS.has(incomingPath.ext)) return undefined;
  const markdown = typeof incomingMarkdown === "string" ? incomingMarkdown : "";

  const shortlist: Array<{ sourceUri: string; tier: SiblingTier }> = [];
  for (const candidateUri of listActiveMarkdownSources(engine, scopeId, incomingName)) {
    const candidate = canonicalStemInfo(candidateUri);
    const tier = classifySiblingTier(incomingPath, incomingName, candidate);
    if (tier === undefined) continue;
    shortlist.push({ sourceUri: candidateUri, tier });
  }
  shortlist.sort((left, right) =>
    left.tier !== right.tier ? left.tier - right.tier : left.sourceUri < right.sourceUri ? -1 : 1,
  );

  const verified: VerifiedCandidate[] = [];
  for (const candidate of shortlist.slice(0, MAX_MARKDOWN_CANDIDATES)) {
    const ref = findActiveDocumentBySourceUri(engine, scopeId, candidate.sourceUri);
    if (ref === undefined) continue;
    const plaintext = loadCandidatePlaintext(engine, ref, incomingName);
    const similarity = tokenJaccardSimilarity(plaintext.text, markdown);
    const accepted =
      candidate.tier === 3
        ? similarity >= COPY_SUFFIX_MIN_SIMILARITY
        : (plaintext.declaredSourceMatch && similarity >= DECLARED_SOURCE_MIN_SIMILARITY) ||
          similarity >= SIBLING_MIN_SIMILARITY;
    if (!accepted) continue;
    verified.push({
      tier: candidate.tier,
      target: {
        sourceUri: ref.sourceUri,
        evidenceId: ref.evidenceId,
        evidenceIds: ref.evidenceIds,
        matchKind: "markdown_sibling",
        similarity,
      },
    });
  }
  if (verified.length === 0) return undefined;
  verified.sort((left, right) =>
    right.target.similarity !== left.target.similarity
      ? right.target.similarity - left.target.similarity
      : left.tier !== right.tier
        ? left.tier - right.tier
        : left.target.sourceUri < right.target.sourceUri
          ? -1
          : 1,
  );
  if (verified.length === 1) return (verified[0] as VerifiedCandidate).target;
  // An exact path sibling is the document's own conversion, so it wins even
  // when another candidate happens to score marginally higher.
  const exactPath = verified.filter((candidate) => candidate.tier === 1);
  if (exactPath.length === 1) return (exactPath[0] as VerifiedCandidate).target;
  const best = verified[0] as VerifiedCandidate;
  const runnerUp = verified[1] as VerifiedCandidate;
  if (best.target.similarity - runnerUp.target.similarity >= UNIQUE_LEAD_MARGIN) return best.target;
  return undefined;
}

/** Optional in-job context for copy-suffix canonical lookup. */
export interface CopySuffixLookupOptions {
  /** Normalized whole-body hash of the incoming file, when available. */
  normalizedBodySha256?: string;
  /** Body hash → source URI of earlier files in the same job. */
  seenBodyHashes?: ReadonlyMap<string, string>;
}

/**
 * The already-active canonical document a copy-suffixed upload duplicates
 * (`foo (1).docx` → active raw `foo.docx`, or an identical-body canonical
 * document from the same job).
 *
 * Runs only when the incoming filename actually carries a copy suffix, so two
 * ordinary differently named files (`a.md` / `b.md`) keep their distinct
 * provenance roots. Two matching tiers:
 *
 *  1. Body hash (in-job map or stored `normalizedBodySha256`) under a
 *     different active URI → similarity `1`.
 *  2. Same copy-stripped stem + same extension active raw document
 *     (`foo (1).docx` → `foo.docx`, `sub/foo (1).pdf` → `other/foo.pdf`),
 *     verified against decrypted plaintext at {@link
 *     COPY_SUFFIX_RAW_MIN_SIMILARITY} so a genuinely different file that
 *     merely shares the name is never merged.
 */
export function findCopySuffixCanonicalTarget(
  engine: CortexEngine,
  scopeId: string,
  incomingSourceUri: string,
  incomingFilename: string,
  incomingMarkdown: string,
  options: CopySuffixLookupOptions = {},
): ReconcileTarget | undefined {
  if (!isNonEmptyString(scopeId)) return undefined;
  const filename = typeof incomingFilename === "string" ? incomingFilename.trim() : "";
  const sourceUri = typeof incomingSourceUri === "string" ? incomingSourceUri.trim() : "";
  const incomingName = canonicalStemInfo(filename);
  if (!incomingName.hasCopySuffix || incomingName.strippedCopyStem.length === 0) {
    return undefined;
  }

  // Step A: identical body under another URI is the same document, whether it
  // is already committed or still buffered in the same ingest batch
  // (`seenBodyHashes`).
  const bodyHash = isNonEmptyString(options.normalizedBodySha256)
    ? options.normalizedBodySha256
    : undefined;
  if (bodyHash !== undefined) {
    const seenSourceUri = options.seenBodyHashes?.get(bodyHash);
    if (isNonEmptyString(seenSourceUri) && seenSourceUri !== sourceUri) {
      const seen = findActiveDocumentBySourceUri(engine, scopeId, seenSourceUri);
      if (seen !== undefined) {
        return { ...seen, matchKind: "copy_suffix", similarity: 1 };
      }
      // Still buffered in the same batch: not in SQLite yet. Return a
      // placeholder ref so the ingest layer attaches media via the pending
      // receipt once `flush()` commits the canonical document.
      return {
        sourceUri: seenSourceUri,
        evidenceId: "",
        evidenceIds: [],
        matchKind: "copy_suffix",
        similarity: 1,
      };
    }
    const byHash = findActiveDocumentByBodyHash(engine, scopeId, bodyHash);
    if (byHash !== undefined && byHash.sourceUri !== sourceUri) {
      return { ...byHash, matchKind: "copy_suffix", similarity: 1 };
    }
  }

  // Step B: same copy-stripped stem + extension active raw document.
  const strippedStem = incomingName.strippedCopyStem.toLowerCase();
  const candidates: Array<{ sourceUri: string; info: CanonicalStemInfo }> = [];
  for (const candidateUri of listActiveRawSources(engine, scopeId, incomingName)) {
    if (candidateUri === sourceUri) continue;
    const info = canonicalStemInfo(candidateUri);
    if (info.base.length === 0) continue;
    if (info.ext !== incomingName.ext) continue;
    if (info.strippedCopyStem.length === 0) continue;
    if (info.strippedCopyStem.toLowerCase() !== strippedStem) continue;
    candidates.push({ sourceUri: candidateUri, info });
  }
  // Prefer the canonical `foo.docx` over another copy `foo (2).docx`; break
  // ties by URI so the result never depends on row order.
  candidates.sort((left, right) => {
    const leftCopy = left.info.hasCopySuffix ? 1 : 0;
    const rightCopy = right.info.hasCopySuffix ? 1 : 0;
    if (leftCopy !== rightCopy) return leftCopy - rightCopy;
    return left.sourceUri < right.sourceUri ? -1 : left.sourceUri > right.sourceUri ? 1 : 0;
  });

  const markdown = typeof incomingMarkdown === "string" ? incomingMarkdown : "";
  let best: ReconcileTarget | undefined;
  for (const candidate of candidates.slice(0, MAX_MARKDOWN_CANDIDATES)) {
    const ref = findActiveDocumentBySourceUri(engine, scopeId, candidate.sourceUri);
    if (ref === undefined) continue;
    const plaintext = loadCandidatePlaintext(engine, ref, incomingName);
    const similarity = tokenJaccardSimilarity(plaintext.text, markdown);
    if (similarity < COPY_SUFFIX_RAW_MIN_SIMILARITY) continue;
    if (best === undefined || similarity > best.similarity) {
      best = {
        sourceUri: ref.sourceUri,
        evidenceId: ref.evidenceId,
        evidenceIds: ref.evidenceIds,
        matchKind: "copy_suffix",
        similarity,
      };
    }
  }
  return best;
}

/**
 * Any active canonical sibling a tombstone-blocked raw upload can still
 * attach its embedded media to.
 *
 * Called by the ingest layer after a `recordEvidenceBatch()` was completely
 * tombstone-blocked (`blocked.length > 0 && records.length === 0`), where
 * {@link resolveReconcilePlan} returned `insert` because the body did not
 * clear a similarity gate. The media still belongs to the document the file
 * represents, so this falls back from the verified matchers to a deterministic
 * stem match:
 *
 *  1. verified interim-Markdown conversion ({@link findConvertedMarkdownTarget});
 *  2. verified copy-suffix canonical document ({@link findCopySuffixCanonicalTarget});
 *  3. active stem-matched `.md` document (tier 1 → 2 → 3, then URI);
 *  4. active stem-matched raw document with the same extension (canonical
 *     before copy-suffixed, then URI).
 *
 * Read-only, scope-isolated, and fail-safe: `undefined` when nothing matches.
 */
export function findAnyCanonicalSiblingForMedia(
  engine: CortexEngine,
  scopeId: string,
  incomingSourceUri: string,
  incomingFilename: string,
  incomingMarkdown: string,
): ReconcileTarget | undefined {
  if (!isNonEmptyString(scopeId)) return undefined;
  const filename = typeof incomingFilename === "string" ? incomingFilename.trim() : "";
  const sourceUri = typeof incomingSourceUri === "string" ? incomingSourceUri.trim() : "";
  const markdown = typeof incomingMarkdown === "string" ? incomingMarkdown : "";
  const incomingName =
    filename.length > 0 ? canonicalStemInfo(filename) : canonicalStemInfo(sourceUri);
  const incomingPath = sourceUri.length > 0 ? canonicalStemInfo(sourceUri) : incomingName;
  if (incomingName.base.length === 0) return undefined;

  const verifiedMarkdown = findConvertedMarkdownTarget(
    engine,
    scopeId,
    sourceUri,
    filename,
    markdown,
  );
  if (verifiedMarkdown !== undefined) return verifiedMarkdown;

  const verifiedCopy = findCopySuffixCanonicalTarget(
    engine,
    scopeId,
    sourceUri,
    filename,
    markdown,
  );
  if (verifiedCopy !== undefined) return verifiedCopy;

  // Unverified stem match by tier for an active interim Markdown sibling.
  // The fallback is only safe with an explicit source/filename match, an
  // exact URI match, or a real content overlap — never by stem alone.
  const markdownCandidates: Array<{ sourceUri: string; tier: SiblingTier }> = [];
  for (const candidateUri of listActiveMarkdownSources(engine, scopeId, incomingName)) {
    const info = canonicalStemInfo(candidateUri);
    const tier = classifySiblingTier(incomingPath, incomingName, info);
    if (tier === undefined) continue;
    markdownCandidates.push({ sourceUri: candidateUri, tier });
  }
  markdownCandidates.sort((left, right) =>
    left.tier !== right.tier ? left.tier - right.tier : left.sourceUri < right.sourceUri ? -1 : 1,
  );
  for (const candidate of markdownCandidates) {
    const ref = findActiveDocumentBySourceUri(engine, scopeId, candidate.sourceUri);
    if (ref === undefined) continue;
    const plaintext = loadCandidatePlaintext(engine, ref, incomingName);
    const similarity = tokenJaccardSimilarity(plaintext.text, markdown);
    const accepted =
      candidate.sourceUri === sourceUri ||
      plaintext.explicitNameMatch ||
      similarity >= MEDIA_FALLBACK_MIN_SIMILARITY;
    if (!accepted) continue;
    return {
      sourceUri: ref.sourceUri,
      evidenceId: ref.evidenceId,
      evidenceIds: ref.evidenceIds,
      matchKind: "markdown_sibling",
      similarity,
    };
  }

  // Last resort: an active raw document with the same stem and extension.
  const strippedStem = incomingName.strippedCopyStem.toLowerCase();
  const rawCandidates: Array<{ sourceUri: string; info: CanonicalStemInfo }> = [];
  for (const candidateUri of listActiveRawSources(engine, scopeId, incomingName)) {
    const info = canonicalStemInfo(candidateUri);
    if (info.base.length === 0 || info.ext !== incomingName.ext) continue;
    if (info.strippedCopyStem.length === 0) continue;
    if (info.strippedCopyStem.toLowerCase() !== strippedStem) continue;
    rawCandidates.push({ sourceUri: candidateUri, info });
  }
  rawCandidates.sort((left, right) => {
    const leftCopy = left.info.hasCopySuffix ? 1 : 0;
    const rightCopy = right.info.hasCopySuffix ? 1 : 0;
    if (leftCopy !== rightCopy) return leftCopy - rightCopy;
    return left.sourceUri < right.sourceUri ? -1 : left.sourceUri > right.sourceUri ? 1 : 0;
  });
  for (const candidate of rawCandidates) {
    const ref = findActiveDocumentBySourceUri(engine, scopeId, candidate.sourceUri);
    if (ref === undefined) continue;
    const plaintext = loadCandidatePlaintext(engine, ref, incomingName);
    const similarity = tokenJaccardSimilarity(plaintext.text, markdown);
    const accepted =
      candidate.sourceUri === sourceUri ||
      plaintext.explicitNameMatch ||
      similarity >= MEDIA_FALLBACK_MIN_SIMILARITY;
    if (!accepted) continue;
    return {
      sourceUri: ref.sourceUri,
      evidenceId: ref.evidenceId,
      evidenceIds: ref.evidenceIds,
      matchKind: "copy_suffix",
      similarity,
    };
  }
  return undefined;
}

/**
 * Alias used by the tombstone-blocked supersede/insert recovery path.
 *
 * See {@link findAnyCanonicalSiblingForMedia}.
 */
export const findTombstoneBlockedCanonicalTarget = findAnyCanonicalSiblingForMedia;

/** Order-insensitive identity of two evidence id sets (never empty == empty). */
function sameEvidenceIdSet(existing: readonly string[], incoming: readonly string[]): boolean {
  if (incoming.length === 0 || existing.length !== incoming.length) return false;
  const existingIds = new Set(existing);
  return incoming.every((id) => existingIds.has(id));
}

/**
 * Does the already-active document carry this exact normalized body hash?
 *
 * The pre-write check R2a needs: the caller can ask before the new chunk ids
 * exist, so an identical body under the same `sourceUri` is recognised from the
 * stored `metadata.normalizedBodySha256` stamp instead of being superseded (or
 * duplicated) just because the id set was not known yet.
 */
function storedBodyHashMatches(
  engine: CortexEngine,
  existing: ActiveDocumentRef,
  bodyHash: string | undefined,
): boolean {
  if (bodyHash === undefined) return false;
  for (const id of existing.evidenceIds.slice(0, 4)) {
    let record: EvidenceRecord | undefined;
    try {
      record = engine.getEvidence(id);
    } catch {
      return false;
    }
    const stored = record?.metadata?.normalizedBodySha256;
    if (typeof stored === "string" && stored.length > 0) return stored === bodyHash;
  }
  return false;
}

/**
 * Decide what to do with one incoming file, before any evidence is written.
 *
 * Order (each step is scope-isolated and read-only):
 *
 *  1. `mode: "none"` without `dedupeByContent` → `insert`.
 *  2. Exact `sourceUri` already active → the same chunk set *or* the same
 *     normalized body hash means `unchanged_attach_media` (media is still
 *     registered onto the canonical parent), a different one means `supersede`
 *     with *every* stale id. With `mode: "none"` the identical-body case is
 *     still recognised, but a changed file is never superseded.
 *  3. `dedupeByContent` hit (in-job map or metadata body hash) under another
 *     URI → `attach_media`: the text is skipped, the media is not.
 *  4. A copy-suffixed upload (`foo (1).docx`) matching an already-active
 *     canonical document (`findCopySuffixCanonicalTarget`) → `attach_media`
 *     (no duplicate text; embedded media still attaches to the canonical doc).
 *  5. An interim-Markdown sibling (`findConvertedMarkdownTarget`): `auto`
 *     keeps a high-similarity conversion (`attach_media`, preserving the
 *     existing Tier D enrichment) and supersedes a stale/incomplete one.
 *  6. Otherwise → `insert`.
 *
 * Every non-`insert` plan carries a `target` with `matchKind` and
 * `similarity`, so the caller branches on one shape.
 */
export function resolveReconcilePlan(
  engine: CortexEngine,
  scopeId: string,
  options: ReconcilePlanOptions,
): ReconcilePlan {
  const mode = options.mode;
  const sourceUri = typeof options.sourceUri === "string" ? options.sourceUri : "";
  const filename = typeof options.filename === "string" ? options.filename : "";
  const markdown = typeof options.markdown === "string" ? options.markdown : "";
  const dedupeByContent = options.dedupeByContent === true;
  const newEvidenceIds = [...(options.newEvidenceIds ?? [])];
  const bodyHash = isNonEmptyString(options.normalizedBodySha256)
    ? options.normalizedBodySha256
    : undefined;

  if (mode === "none" && !dedupeByContent) return { action: "insert" };

  if (sourceUri.length > 0) {
    const existing = findActiveDocumentBySourceUri(engine, scopeId, sourceUri);
    if (existing !== undefined) {
      const unchanged =
        sameEvidenceIdSet(existing.evidenceIds, newEvidenceIds) ||
        storedBodyHashMatches(engine, existing, bodyHash);
      if (mode !== "none") {
        return {
          action: unchanged ? "unchanged_attach_media" : "supersede",
          target: {
            ...existing,
            matchKind: "exact_uri",
            similarity: unchanged ? 1 : 0,
          },
        };
      }
      // `none` never supersedes, but `dedupeByContent` still recognises an
      // identical body under the same URI instead of inserting a twin.
      if (unchanged) {
        return {
          action: "unchanged_attach_media",
          target: { ...existing, matchKind: "exact_uri", similarity: 1 },
        };
      }
    }
  }

  if (dedupeByContent) {
    let duplicate: ActiveDocumentRef | undefined;
    const seenSourceUri =
      bodyHash !== undefined ? options.seenBodyHashes?.get(bodyHash) : undefined;
    if (bodyHash !== undefined) {
      if (isNonEmptyString(seenSourceUri) && seenSourceUri !== sourceUri) {
        duplicate = findActiveDocumentBySourceUri(engine, scopeId, seenSourceUri);
      }
      if (duplicate === undefined) {
        const byHash = findActiveDocumentByBodyHash(engine, scopeId, bodyHash);
        if (byHash !== undefined && byHash.sourceUri !== sourceUri) duplicate = byHash;
      }
    }
    if (duplicate !== undefined) {
      const target: ReconcileTarget = { ...duplicate, matchKind: "body_hash", similarity: 1 };
      return { action: "attach_media", target };
    }
  }

  if (mode !== "none") {
    const copyTarget = findCopySuffixCanonicalTarget(engine, scopeId, sourceUri, filename, markdown, {
      ...(bodyHash !== undefined ? { normalizedBodySha256: bodyHash } : {}),
      ...(options.seenBodyHashes !== undefined ? { seenBodyHashes: options.seenBodyHashes } : {}),
    });
    if (copyTarget !== undefined) return { action: "attach_media", target: copyTarget };
    const sibling = findConvertedMarkdownTarget(engine, scopeId, sourceUri, filename, markdown);
    if (sibling !== undefined) {
      if (mode === "attach_media") return { action: "attach_media", target: sibling };
      if (mode === "supersede") return { action: "supersede", target: sibling };
      if (sibling.similarity >= AUTO_ATTACH_MIN_SIMILARITY) {
        return { action: "attach_media", target: sibling };
      }
      return { action: "supersede", target: sibling };
    }
  }

  return { action: "insert" };
}
