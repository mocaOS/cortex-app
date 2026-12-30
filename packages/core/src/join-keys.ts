/**
 * Wave 35 (W35-J3) — the join-key index: rare cross-document keys, zero tokens.
 *
 * Some strings are, by construction, almost unique to the document that carries
 * them: `2024-03-01`, `ISO-27001`, `CVE-2024-1234`, `v2.4`, `55,555`,
 * `1.4 nm`, `240 GB`, `DOC-000123`. Two documents that mention the *same* such
 * value are talking about the same thing — a bridge no embedding has to be
 * paid for.
 *
 * {@link extractJoinKeys} is a pure extractor over four high-precision
 * families:
 *
 *  - `date`       ISO (`YYYY-MM-DD`), `Month DD, YYYY`, `DD. Monat YYYY` and
 *                 month + year. A **bare four-digit year is never a key** — a
 *                 year appears in almost every document of a corpus and would
 *                 only ever be suppressed by the df gate after paying for it.
 *  - `code`       `CVE-…`, `ISO-27001`, `Node-3`, `v2.4` and the generic
 *                 `[A-Za-z]{1,6}-\d{1,6}` shape.
 *  - `quantity`   thousands-grouped numbers (`55,555`) and number + unit
 *                 (`1.4 nm`, `240 GB`, `12 km`, `55 %`) with unit normalisation.
 *  - `identifier` `\d{6,}` and `[A-Z]{1,4}\d{4,}`.
 *
 * The df gate is what keeps the index honest: a key is only a bridge when
 * `2 <= df <= min(8, max(3, ceil(0.03 · activeEvidence)))` — rare enough to be
 * a join, frequent enough to be shared. A hub ("Figure-1" in every document)
 * falls out automatically instead of needing a stopword list.
 */

export const JOIN_KEY_FAMILIES = ["date", "code", "quantity", "identifier"] as const;
export type JoinKeyFamily = (typeof JOIN_KEY_FAMILIES)[number];

/** Mentions stored per chunk (a dense table of codes still bounds itself). */
export const MAX_JOIN_KEY_MENTIONS_PER_CHUNK = 24;
/** Only the head of a chunk is scanned, exactly like the Auto-KG extractor. */
export const MAX_JOIN_KEY_SCAN_CHARS = 12_000;

/** A key must be carried by at least this many documents to be a bridge. */
export const JOIN_KEY_DF_FLOOR = 2;
/** …and by at most {@link joinKeyDfCeiling} documents. */
export const JOIN_KEY_DF_CEILING = 8;
/** The scaled part of the ceiling: `ceil(0.03 · activeEvidence)`. */
export const JOIN_KEY_DF_RATIO = 0.03;
/** Directed `join_key` links that may touch one evidence id. */
export const MAX_JOIN_KEY_LINKS_PER_EVIDENCE = 6;
/** Links per active evidence row of the scope (the scaled total budget). */
export const JOIN_KEY_LINKS_PER_EVIDENCE = 6;
/** Hard ceiling on directed `join_key` links per scope. */
export const MAX_JOIN_KEY_LINKS_TOTAL = 20_000;
/** Confidence of a join-key link: a rare exact key, below a typed relation. */
export const JOIN_KEY_LINK_CONFIDENCE = 0.8;

/** One extracted mention. `surface` is the text as written. */
export interface JoinKeyMention {
  family: JoinKeyFamily;
  surface: string;
  normalized: string;
  startOffset: number;
  endOffset: number;
}

/**
 * One stored mention as the planner reads it (the store's `JoinKeyMentionRow`
 * projected to the three fields the plan needs).
 */
export interface JoinKeyMentionRef {
  evidenceId: string;
  family: JoinKeyFamily;
  normalized: string;
  surface?: string;
}

/** One canonical join-key bridge (semantic direction). */
export interface JoinKeyBridge {
  family: JoinKeyFamily;
  normalized: string;
  srcEvidenceId: string;
  dstEvidenceId: string;
  /** Distinct documents carrying the key (the gate input, reported for audit). */
  documentFrequency: number;
}

/** One directed `join_key` evidence link. */
export interface JoinKeyLink {
  family: JoinKeyFamily;
  normalized: string;
  srcEvidenceId: string;
  dstEvidenceId: string;
}

export interface PlanJoinKeyBridgesInput {
  scopeId: string;
  mentions: readonly JoinKeyMentionRef[];
  /** Evidence id → source document key (`sourceUri`, else `evidence://<id>`). */
  documentKeyOf: (evidenceId: string) => string;
  activeEvidenceCount?: number;
  /** Overrides the computed ceiling (tests pin the gate). */
  dfCeiling?: number;
  maxLinksPerEvidence?: number;
  maxTotalLinks?: number;
}

export interface JoinKeyBridgePlan {
  scopeId: string;
  bridges: JoinKeyBridge[];
  dfCeiling: number;
  /** Keys rejected by the floor / ceiling, with their observed df. */
  suppressed: Array<{ normalized: string; family: JoinKeyFamily; df: number; reason: "floor" | "ceiling" }>;
  scannedKeys: number;
  scannedMentions: number;
  cappedBy: "links-per-evidence" | "total" | null;
}

// ---------------------------------------------------------------------------
// Extraction
// ---------------------------------------------------------------------------

const MONTHS: Readonly<Record<string, number>> = {
  january: 1,
  february: 2,
  march: 3,
  april: 4,
  may: 5,
  june: 6,
  july: 7,
  august: 8,
  september: 9,
  october: 10,
  november: 11,
  december: 12,
  januar: 1,
  februar: 2,
  "märz": 3,
  maerz: 3,
  mai: 5,
  juni: 6,
  juli: 7,
  oktober: 10,
  dezember: 12,
};

const MONTH_PATTERN =
  "january|february|march|april|may|june|july|august|september|october|november|december|januar|februar|märz|maerz|mai|juni|juli|oktober|dezember";

const UNIT_WORDS: Readonly<Record<string, string>> = {
  nanometer: "nm",
  nanometers: "nm",
  nanometre: "nm",
  nanometres: "nm",
  micrometer: "um",
  micrometers: "um",
  micrometre: "um",
  micrometres: "um",
  millimeter: "mm",
  millimeters: "mm",
  millimetre: "mm",
  millimetres: "mm",
  centimeter: "cm",
  centimeters: "cm",
  centimetre: "cm",
  centimetres: "cm",
  kilometer: "km",
  kilometers: "km",
  kilometre: "km",
  kilometres: "km",
  kilogram: "kg",
  kilograms: "kg",
  kilogramme: "kg",
  kilogrammes: "kg",
  milligram: "mg",
  milligrams: "mg",
  gram: "g",
  grams: "g",
  kilobyte: "KB",
  kilobytes: "KB",
  megabyte: "MB",
  megabytes: "MB",
  gigabyte: "GB",
  gigabytes: "GB",
  terabyte: "TB",
  terabytes: "TB",
  millisecond: "ms",
  milliseconds: "ms",
  second: "s",
  seconds: "s",
  minute: "min",
  minutes: "min",
  hour: "h",
  hours: "h",
  kilometerperhour: "km/h",
};

const SYMBOL_UNITS: Readonly<Record<string, string>> = {
  nm: "nm",
  "µm": "um",
  um: "um",
  mm: "mm",
  cm: "cm",
  km: "km",
  kg: "kg",
  mg: "mg",
  g: "g",
  kb: "KB",
  mb: "MB",
  gb: "GB",
  tb: "TB",
  ms: "ms",
  s: "s",
  min: "min",
  h: "h",
  khz: "kHz",
  mhz: "MHz",
  ghz: "GHz",
  kw: "kW",
  mw: "MW",
  gw: "GW",
  rpm: "rpm",
  dpi: "dpi",
  px: "px",
  "%": "%",
  "€": "EUR",
  $: "USD",
  eur: "EUR",
  usd: "USD",
};

const SYMBOL_UNIT_PATTERN =
  "nm|µm|um|mm|cm|km|kg|mg|g|KB|MB|GB|TB|kb|mb|gb|tb|ms|min|s|h|kHz|MHz|GHz|kW|MW|GW|rpm|DPI|dpi|px|%|€|\\$|EUR|USD";

const WORD_UNIT_PATTERN = Object.keys(UNIT_WORDS)
  .sort((left, right) => right.length - left.length)
  .join("|");

/** Canonical numeric text: unified decimal point, no trailing zeros. */
function normalizeNumberText(raw: string): string {
  let cleaned = raw.replace(/\s/gu, "");
  if (/^\d{1,3}(?:[,.]\d{3})+$/u.test(cleaned)) {
    // Thousands groups (`55,555`, `1.234.567`): every separator is a grouping.
    cleaned = cleaned.replace(/[,.]/gu, "");
  } else {
    // A single separator is a decimal point, whichever convention was used.
    cleaned = cleaned.replace(/,/gu, ".");
  }
  const value = Number(cleaned);
  if (!Number.isFinite(value)) return raw.trim();
  if (Number.isInteger(value)) return String(value);
  return String(value);
}

function pad2(value: number): string {
  return String(value).padStart(2, "0");
}

/** `YYYY-MM-DD` when the pieces are a real calendar date, else `undefined`. */
function isoDate(year: number, month: number, day: number): string | undefined {
  if (!Number.isFinite(year) || !Number.isFinite(month) || !Number.isFinite(day)) return undefined;
  if (month < 1 || month > 12 || day < 1 || day > 31) return undefined;
  return `${year}-${pad2(month)}-${pad2(day)}`;
}

function monthNumber(name: string): number | undefined {
  return MONTHS[name.toLowerCase()];
}

const ISO_DATE_RE = /(?<![\d-])(\d{4})-(\d{2})-(\d{2})(?![\d-])/gu;
const EN_MONTH_DAY_YEAR_RE = new RegExp(
  `\\b(${MONTH_PATTERN})\\s+(\\d{1,2})(?:st|nd|rd|th)?,?\\s+(\\d{4})\\b`,
  "giu",
);
const DE_DAY_MONTH_YEAR_RE = new RegExp(
  `\\b(\\d{1,2})\\.\\s*(${MONTH_PATTERN})\\s+(\\d{4})\\b`,
  "giu",
);
const MONTH_YEAR_RE = new RegExp(`\\b(${MONTH_PATTERN})\\s+(\\d{4})\\b`, "giu");
const CVE_RE = /\bCVE-(\d{4})-(\d{4,7})\b/giu;
const VERSION_RE = /\bv(\d{1,3}(?:\.\d{1,3}){1,3})\b/giu;
const CODE_RE = /\b([A-Za-z]{1,6})-(\d{1,6})\b/gu;
const THOUSANDS_RE = /\b(\d{1,3}(?:,\d{3})+)\b/gu;
const SYMBOL_QUANTITY_RE = new RegExp(
  `(?<![\\d.,])(\\d+(?:[.,]\\d+)?)\\s?(${SYMBOL_UNIT_PATTERN})(?![\\p{L}\\p{N}])`,
  "giu",
);
const WORD_QUANTITY_RE = new RegExp(
  `(?<![\\d.,])(\\d+(?:[.,]\\d+)?)\\s+(${WORD_UNIT_PATTERN})\\b`,
  "giu",
);
const LONG_DIGITS_RE = /\b\d{6,}\b/gu;
const ALNUM_IDENTIFIER_RE = /\b[A-Z]{1,4}\d{4,}\b/gu;

interface RawMatch {
  family: JoinKeyFamily;
  surface: string;
  normalized: string;
  startOffset: number;
  endOffset: number;
}

/**
 * Extracts the join keys of one chunk.
 *
 * Pure and deterministic: the four families are scanned in a fixed order, an
 * overlap keeps the earlier (then longer) match, and the result is capped at
 * {@link MAX_JOIN_KEY_MENTIONS_PER_CHUNK}. A bare four-digit year never
 * appears: every date branch requires a month, a day or both.
 */
export function extractJoinKeys(content: string): JoinKeyMention[] {
  if (typeof content !== "string" || content.trim().length === 0) return [];
  const text =
    content.length > MAX_JOIN_KEY_SCAN_CHARS ? content.slice(0, MAX_JOIN_KEY_SCAN_CHARS) : content;
  const found: RawMatch[] = [];

  const push = (
    family: JoinKeyFamily,
    surface: string,
    normalized: string,
    startOffset: number,
  ): void => {
    const key = normalized.trim();
    if (key.length < 2) return;
    found.push({
      family,
      surface: surface.trim(),
      normalized: key,
      startOffset,
      endOffset: startOffset + surface.length,
    });
  };

  // ---- date ------------------------------------------------------------
  for (const match of text.matchAll(ISO_DATE_RE)) {
    const normalized = isoDate(Number(match[1]), Number(match[2]), Number(match[3]));
    if (normalized === undefined) continue;
    push("date", match[0], normalized, match.index ?? 0);
  }
  for (const match of text.matchAll(EN_MONTH_DAY_YEAR_RE)) {
    const month = monthNumber(match[1] ?? "");
    if (month === undefined) continue;
    const normalized = isoDate(Number(match[3]), month, Number(match[2]));
    if (normalized === undefined) continue;
    push("date", match[0], normalized, match.index ?? 0);
  }
  for (const match of text.matchAll(DE_DAY_MONTH_YEAR_RE)) {
    const month = monthNumber(match[2] ?? "");
    if (month === undefined) continue;
    const normalized = isoDate(Number(match[3]), month, Number(match[1]));
    if (normalized === undefined) continue;
    push("date", match[0], normalized, match.index ?? 0);
  }
  for (const match of text.matchAll(MONTH_YEAR_RE)) {
    const month = monthNumber(match[1] ?? "");
    const year = Number(match[2]);
    if (month === undefined || !Number.isFinite(year)) continue;
    push("date", match[0], `${year}-${pad2(month)}`, match.index ?? 0);
  }

  // ---- code ------------------------------------------------------------
  for (const match of text.matchAll(CVE_RE)) {
    push("code", match[0], `cve-${match[1]}-${match[2]}`.toLowerCase(), match.index ?? 0);
  }
  for (const match of text.matchAll(VERSION_RE)) {
    push("code", match[0], `v${match[1]}`.toLowerCase(), match.index ?? 0);
  }
  for (const match of text.matchAll(CODE_RE)) {
    const prefix = (match[1] ?? "").toLowerCase();
    const digits = match[2] ?? "";
    if (prefix.length === 0 || digits.length === 0) continue;
    push("code", match[0], `${prefix}-${digits}`, match.index ?? 0);
  }

  // ---- quantity --------------------------------------------------------
  for (const match of text.matchAll(THOUSANDS_RE)) {
    const digits = (match[1] ?? "").replace(/,/gu, "");
    push("quantity", match[0], digits, match.index ?? 0);
  }
  for (const match of text.matchAll(SYMBOL_QUANTITY_RE)) {
    const unitRaw = match[2] ?? "";
    const unit = SYMBOL_UNITS[unitRaw.toLowerCase()] ?? SYMBOL_UNITS[unitRaw] ?? unitRaw;
    const value = normalizeNumberText(match[1] ?? "");
    const normalized = unit === "%" ? `${value}%` : `${value} ${unit}`.toLowerCase();
    push("quantity", match[0], normalized, match.index ?? 0);
  }
  for (const match of text.matchAll(WORD_QUANTITY_RE)) {
    const unit = UNIT_WORDS[(match[2] ?? "").toLowerCase()];
    if (unit === undefined) continue;
    const value = normalizeNumberText(match[1] ?? "");
    push("quantity", match[0], `${value} ${unit}`.toLowerCase(), match.index ?? 0);
  }

  // ---- identifier ------------------------------------------------------
  for (const match of text.matchAll(LONG_DIGITS_RE)) {
    push("identifier", match[0], match[0], match.index ?? 0);
  }
  for (const match of text.matchAll(ALNUM_IDENTIFIER_RE)) {
    push("identifier", match[0], match[0].toUpperCase(), match.index ?? 0);
  }

  // ---- overlap resolution ---------------------------------------------
  found.sort((left, right) => {
    if (left.startOffset !== right.startOffset) return left.startOffset - right.startOffset;
    const leftLength = left.endOffset - left.startOffset;
    const rightLength = right.endOffset - right.startOffset;
    if (leftLength !== rightLength) return rightLength - leftLength;
    if (left.family !== right.family) return left.family < right.family ? -1 : 1;
    return left.normalized < right.normalized ? -1 : left.normalized > right.normalized ? 1 : 0;
  });

  const out: JoinKeyMention[] = [];
  const seen = new Set<string>();
  let cursor = -1;
  for (const match of found) {
    if (match.startOffset < cursor) continue;
    const dedupe = `${match.family}\u0000${match.normalized}`;
    if (seen.has(dedupe)) continue;
    seen.add(dedupe);
    cursor = match.endOffset;
    out.push({
      family: match.family,
      surface: match.surface,
      normalized: match.normalized,
      startOffset: match.startOffset,
      endOffset: match.endOffset,
    });
    if (out.length >= MAX_JOIN_KEY_MENTIONS_PER_CHUNK) break;
  }
  return out;
}

/** `min(8, max(3, ceil(0.03 · activeEvidence)))` — the scaled df ceiling. */
export function joinKeyDfCeiling(activeEvidenceCount: number): number {
  const count =
    typeof activeEvidenceCount === "number" && Number.isFinite(activeEvidenceCount)
      ? Math.max(0, Math.trunc(activeEvidenceCount))
      : 0;
  return Math.min(
    JOIN_KEY_DF_CEILING,
    Math.max(3, Math.ceil(JOIN_KEY_DF_RATIO * count)),
  );
}

/** Total directed-link budget of a scope. */
export function joinKeyLinkBudget(activeEvidenceCount: number): number {
  const count =
    typeof activeEvidenceCount === "number" && Number.isFinite(activeEvidenceCount)
      ? Math.max(0, Math.trunc(activeEvidenceCount))
      : 0;
  if (count === 0) return MAX_JOIN_KEY_LINKS_TOTAL;
  return Math.min(MAX_JOIN_KEY_LINKS_TOTAL, count * JOIN_KEY_LINKS_PER_EVIDENCE);
}

/**
 * Plans the cross-document `join_key` bridges of one scope.
 *
 * Pure: the caller loads the stored mentions, the planner groups them by
 * `(family, normalized)`, applies the df gate, pairs distinct documents in
 * ascending evidence-id order and caps the directed links per evidence and per
 * scope. A key whose df is too high is reported in `suppressed` instead of
 * silently disappearing, so a run can explain why a hub produced no bridge.
 */
export function planJoinKeyBridges(input: PlanJoinKeyBridgesInput): JoinKeyBridgePlan {
  const dfCeiling =
    typeof input.dfCeiling === "number" && Number.isFinite(input.dfCeiling)
      ? Math.max(JOIN_KEY_DF_FLOOR, Math.trunc(input.dfCeiling))
      : joinKeyDfCeiling(input.activeEvidenceCount ?? 0);
  const maxLinksPerEvidence =
    typeof input.maxLinksPerEvidence === "number" && Number.isFinite(input.maxLinksPerEvidence)
      ? Math.max(1, Math.trunc(input.maxLinksPerEvidence))
      : MAX_JOIN_KEY_LINKS_PER_EVIDENCE;
  const maxTotalLinks =
    typeof input.maxTotalLinks === "number" && Number.isFinite(input.maxTotalLinks)
      ? Math.max(0, Math.trunc(input.maxTotalLinks))
      : joinKeyLinkBudget(input.activeEvidenceCount ?? 0);

  const plan: JoinKeyBridgePlan = {
    scopeId: input.scopeId,
    bridges: [],
    dfCeiling,
    suppressed: [],
    scannedKeys: 0,
    scannedMentions: 0,
    cappedBy: null,
  };

  const docCache = new Map<string, string>();
  const documentOf = (evidenceId: string): string => {
    const cached = docCache.get(evidenceId);
    if (cached !== undefined) return cached;
    let key = "";
    try {
      key = input.documentKeyOf(evidenceId);
    } catch {
      key = "";
    }
    const resolved =
      typeof key === "string" && key.trim().length > 0 ? key.trim() : `evidence://${evidenceId}`;
    docCache.set(evidenceId, resolved);
    return resolved;
  };

  // ---- group by (family, normalized) -----------------------------------
  const groups = new Map<string, { family: JoinKeyFamily; normalized: string; evidence: Set<string> }>();
  const seenMentions = new Set<string>();
  for (const row of input.mentions) {
    if (typeof row !== "object" || row === null) continue;
    const evidenceId = typeof row.evidenceId === "string" ? row.evidenceId.trim() : "";
    const normalized = typeof row.normalized === "string" ? row.normalized.trim() : "";
    const family = row.family;
    if (evidenceId.length === 0 || normalized.length === 0) continue;
    if (family !== "date" && family !== "code" && family !== "quantity" && family !== "identifier") {
      continue;
    }
    const dedupe = `${evidenceId}\u0000${family}\u0000${normalized}`;
    if (seenMentions.has(dedupe)) continue;
    seenMentions.add(dedupe);
    plan.scannedMentions += 1;
    const groupKey = `${family}\u0000${normalized}`;
    let group = groups.get(groupKey);
    if (group === undefined) {
      group = { family, normalized, evidence: new Set<string>() };
      groups.set(groupKey, group);
    }
    group.evidence.add(evidenceId);
  }
  plan.scannedKeys = groups.size;

  const linksPerEvidence = new Map<string, number>();
  let totalLinks = 0;

  /** Bounded audit trail: a 100k-mention scope must not build a 100k array. */
  const MAX_SUPPRESSED_REPORTED = 200;
  const recordSuppressed = (
    group: { family: JoinKeyFamily; normalized: string },
    df: number,
    reason: "floor" | "ceiling",
  ): void => {
    if (plan.suppressed.length >= MAX_SUPPRESSED_REPORTED) return;
    plan.suppressed.push({
      normalized: group.normalized,
      family: group.family,
      df,
      reason,
    });
  };

  for (const groupKey of [...groups.keys()].sort()) {
    const group = groups.get(groupKey);
    if (group === undefined) continue;
    // df is counted in *documents*, not chunks: ten chunks of one document are
    // one document, exactly like the corroboration rule of the claim algebra.
    const docs = new Map<string, string[]>();
    for (const evidenceId of group.evidence) {
      const doc = documentOf(evidenceId);
      const list = docs.get(doc);
      if (list === undefined) docs.set(doc, [evidenceId]);
      else list.push(evidenceId);
    }
    for (const list of docs.values()) list.sort();
    const df = docs.size;
    if (df < JOIN_KEY_DF_FLOOR) {
      recordSuppressed(group, df, "floor");
      continue;
    }
    if (df > dfCeiling) {
      recordSuppressed(group, df, "ceiling");
      continue;
    }
    const docKeys = [...docs.keys()].sort();
    outer: for (let left = 0; left < docKeys.length; left += 1) {
      const leftIds = docs.get(docKeys[left] ?? "") ?? [];
      for (let right = left + 1; right < docKeys.length; right += 1) {
        const rightIds = docs.get(docKeys[right] ?? "") ?? [];
        // One bridge per document pair: the lowest evidence id of each side is
        // the deterministic representative (a replayed run writes the same row).
        const src = leftIds[0];
        const dst = rightIds[0];
        if (src === undefined || dst === undefined || src === dst) continue;
        if (totalLinks + 2 > maxTotalLinks) {
          plan.cappedBy = "total";
          break outer;
        }
        // A bridge becomes two directed links touching each endpoint (one out,
        // one in), so the per-evidence cap is counted on directed rows.
        if (
          (linksPerEvidence.get(src) ?? 0) + 2 > maxLinksPerEvidence ||
          (linksPerEvidence.get(dst) ?? 0) + 2 > maxLinksPerEvidence
        ) {
          plan.cappedBy = plan.cappedBy ?? "links-per-evidence";
          continue;
        }
        plan.bridges.push({
          family: group.family,
          normalized: group.normalized,
          srcEvidenceId: src,
          dstEvidenceId: dst,
          documentFrequency: df,
        });
        linksPerEvidence.set(src, (linksPerEvidence.get(src) ?? 0) + 2);
        linksPerEvidence.set(dst, (linksPerEvidence.get(dst) ?? 0) + 2);
        totalLinks += 2;
      }
    }
  }

  return plan;
}

/** Expands each bridge into the two directed `join_key` links the store writes. */
export function bidirectionalJoinKeyLinks(
  bridges: readonly JoinKeyBridge[],
): JoinKeyLink[] {
  const out: JoinKeyLink[] = [];
  const seen = new Set<string>();
  for (const bridge of bridges) {
    const directions: Array<[string, string]> = [
      [bridge.srcEvidenceId, bridge.dstEvidenceId],
      [bridge.dstEvidenceId, bridge.srcEvidenceId],
    ];
    for (const [src, dst] of directions) {
      if (src === dst) continue;
      const key = `${src}\u0000${dst}\u0000${bridge.family}\u0000${bridge.normalized}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({
        family: bridge.family,
        normalized: bridge.normalized,
        srcEvidenceId: src,
        dstEvidenceId: dst,
      });
    }
  }
  return out;
}
