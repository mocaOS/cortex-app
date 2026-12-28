/**
 * Compact MCP proof parity helpers.
 *
 * Compaction keeps one canonical copy of item text in
 * `structuredContent.items[].text` and a short summary in `content[0].text`,
 * but it can still strip decisive proof fields: clarification requests, living
 * blocks, per-item verified citations and contested alternatives. These
 * helpers clone a compact result, restore those fields from the standard
 * structured payload and verify parity without mutating either input.
 *
 * Zero `packages/cli` imports: this is part of the standalone
 * `@mocaos/cortex-mcp` package.
 */

import { projectQfsrEnvelope } from "@mocaos/cortex-core";

export const P75_COMPACT_PROOF_SCHEMA = "cortex/p75-compact-proof@1" as const;

export interface CompactProofParityReport {
  schema: typeof P75_COMPACT_PROOF_SCHEMA;
  ok: boolean;
  standardBytes: number;
  compactBytes: number;
  preservedQuoteCount: number;
  preservedConflictCount: number;
  clarificationPreserved: boolean;
  livingBlocksPreserved: boolean;
  resolutionPreserved: boolean;
  recallRestrictionsPreserved: boolean;
  timeInterpretationPreserved: boolean;
  qfsrPreserved: boolean;
  duplicateBodyDetected: boolean;
  issues: string[];
}

export interface CompactProofPreservationResult {
  ok: boolean;
  droppedFields: string[];
}

type JsonRecord = Record<string, unknown>;

function isRecord(value: unknown): value is JsonRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function cloneJson<T>(value: T): T {
  if (Array.isArray(value)) {
    return value.map((entry) => cloneJson(entry)) as unknown as T;
  }
  if (isRecord(value)) {
    const out: JsonRecord = {};
    for (const [key, entry] of Object.entries(value)) out[key] = cloneJson(entry);
    return out as T;
  }
  return value;
}

function utf8Bytes(value: unknown): number {
  const json = JSON.stringify(value) ?? "null";
  return new TextEncoder().encode(json).byteLength;
}

function ownField(
  record: JsonRecord,
  key: string,
): { present: boolean; value: unknown } {
  if (
    Object.prototype.hasOwnProperty.call(record, key) &&
    record[key] !== undefined
  ) {
    return { present: true, value: record[key] };
  }
  return { present: false, value: undefined };
}

/**
 * Read a canonical snake_case proof field, falling back to its camelCase alias
 * and to a nested `explanation` copy emitted by legacy handlers.
 */
function extractDecisiveField(
  record: JsonRecord,
  snake: string,
  camel: string,
): { present: boolean; value: unknown } {
  const direct = ownField(record, snake);
  if (direct.present) return direct;
  const camelDirect = ownField(record, camel);
  if (camelDirect.present) return camelDirect;
  const explanation = record.explanation;
  if (isRecord(explanation)) {
    const nestedSnake = ownField(explanation, snake);
    if (nestedSnake.present) return nestedSnake;
    const nestedCamel = ownField(explanation, camel);
    if (nestedCamel.present) return nestedCamel;
  }
  return { present: false, value: undefined };
}

function normalizedDecisiveValue(
  record: JsonRecord,
  snake: string,
  camel: string,
): unknown {
  const extracted = extractDecisiveField(record, snake, camel);
  return extracted.present ? extracted.value : null;
}

function deepEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (Array.isArray(a) && Array.isArray(b)) {
    if (a.length !== b.length) return false;
    for (let index = 0; index < a.length; index += 1) {
      if (!deepEqual(a[index], b[index])) return false;
    }
    return true;
  }
  if (isRecord(a) && isRecord(b)) {
    const aKeys = Object.keys(a).filter((key) => a[key] !== undefined);
    const bKeys = Object.keys(b).filter((key) => b[key] !== undefined);
    if (aKeys.length !== bKeys.length) return false;
    for (const key of aKeys) {
      if (!Object.prototype.hasOwnProperty.call(b, key)) return false;
      if (!deepEqual(a[key], b[key])) return false;
    }
    return true;
  }
  return false;
}

function stableJson(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map((entry) => stableJson(entry)).join(",")}]`;
  }
  if (isRecord(value)) {
    const keys = Object.keys(value)
      .filter((key) => value[key] !== undefined)
      .sort();
    return `{${keys
      .map((key) => `${JSON.stringify(key)}:${stableJson(value[key])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

function citationQuote(citation: unknown): string | null {
  if (!isRecord(citation)) return null;
  const quote = citation.quote;
  if (typeof quote !== "string" || quote.trim().length === 0) return null;
  return quote;
}

function citationVerifiedAt(citation: unknown): unknown {
  if (!isRecord(citation)) return undefined;
  const snake = citation.verified_at;
  if (snake !== undefined) return snake;
  return citation.verifiedAt;
}

function hasVerifiedTimestamp(citation: unknown): boolean {
  const value = citationVerifiedAt(citation);
  if (typeof value === "string") return value.trim().length > 0;
  if (typeof value === "number") return Number.isFinite(value);
  return value !== null && value !== undefined && value !== false;
}

function citationEvidenceId(citation: unknown): string | null {
  if (!isRecord(citation)) return null;
  const value = citation.evidence_id ?? citation.evidenceId;
  return typeof value === "string" && value.length > 0 ? value : null;
}

function isDecisiveCitation(citation: unknown): citation is JsonRecord {
  return (
    isRecord(citation) &&
    citationQuote(citation) !== null &&
    hasVerifiedTimestamp(citation)
  );
}

function decisiveCitations(item: unknown): JsonRecord[] {
  if (!isRecord(item) || !Array.isArray(item.citations)) return [];
  return item.citations.filter((entry): entry is JsonRecord =>
    isDecisiveCitation(entry),
  );
}

function itemAlternatives(item: unknown): unknown[] {
  if (!isRecord(item)) return [];
  const snake = item.contested_alternatives;
  if (Array.isArray(snake)) return snake;
  const camel = item.contestedAlternatives;
  if (Array.isArray(camel)) return camel;
  return [];
}

function topLevelAlternatives(record: JsonRecord): unknown[] | null {
  const direct = ownField(record, "contested_alternatives");
  if (direct.present && Array.isArray(direct.value)) return direct.value;
  const camel = ownField(record, "contestedAlternatives");
  if (camel.present && Array.isArray(camel.value)) return camel.value;
  return null;
}

function alternativesPreserved(expected: unknown[], actual: unknown[]): boolean {
  const used = new Set<number>();
  for (const alternative of expected) {
    const key = conflictKey(alternative);
    let matched = -1;
    for (let index = 0; index < actual.length; index += 1) {
      if (used.has(index)) continue;
      const candidate = actual[index];
      if (conflictKey(candidate) === key && deepEqual(alternative, candidate)) {
        matched = index;
        break;
      }
    }
    if (matched < 0) return false;
    used.add(matched);
  }
  return true;
}

function conflictKey(value: unknown): string {
  if (isRecord(value)) {
    const beliefId = value.belief_id ?? value.beliefId;
    const text = value.text;
    const hasId = typeof beliefId === "string" && beliefId.length > 0;
    const hasText = typeof text === "string";
    if (hasId || hasText) {
      return JSON.stringify({
        beliefId: hasId ? beliefId : null,
        text: hasText ? text : null,
      });
    }
  }
  return stableJson(value);
}

function citationsEquivalentForPreservation(
  standardCitation: JsonRecord,
  compactCitation: JsonRecord,
): boolean {
  const standardQuote = citationQuote(standardCitation);
  const compactQuote = citationQuote(compactCitation);
  if (
    standardQuote === null ||
    compactQuote === null ||
    standardQuote !== compactQuote
  ) {
    return false;
  }
  if (!hasVerifiedTimestamp(compactCitation)) return false;
  if (
    !deepEqual(
      citationVerifiedAt(standardCitation),
      citationVerifiedAt(compactCitation),
    )
  ) {
    return false;
  }
  const standardId = citationEvidenceId(standardCitation);
  const compactId = citationEvidenceId(compactCitation);
  if (standardId !== null && compactId !== standardId) {
    return false;
  }
  return true;
}

function unwrapStructured(value: unknown): JsonRecord {
  if (!isRecord(value)) return {};
  if (
    isRecord(value.structuredContent) &&
    !Array.isArray(value.items) &&
    !("status" in value)
  ) {
    return value.structuredContent;
  }
  if (isRecord(value.result)) {
    if (isRecord(value.result.structuredContent)) {
      return value.result.structuredContent;
    }
    if (!("status" in value)) return value.result;
  }
  return value;
}

function standardHasDuplicatedBody(standard: JsonRecord): boolean {
  const fenced = standard.fenced_context;
  if (typeof fenced !== "string" || fenced.length === 0) return false;
  for (const item of itemsOf(standard)) {
    const text = item.text;
    if (typeof text !== "string") continue;
    const trimmed = text.trim();
    if (trimmed.length > 0 && fenced.includes(trimmed)) return true;
  }
  return false;
}

function isRawStructuredShape(value: JsonRecord): boolean {
  return (
    !("content" in value) &&
    (Array.isArray(value.items) || typeof value.status === "string")
  );
}

function itemsOf(structured: JsonRecord): JsonRecord[] {
  if (!Array.isArray(structured.items)) return [];
  return structured.items.filter((entry): entry is JsonRecord =>
    isRecord(entry),
  );
}

function firstContentText(result: JsonRecord): string | null {
  if (Array.isArray(result.content)) {
    const first = result.content[0];
    if (typeof first === "string") return first;
    if (isRecord(first) && typeof first.text === "string") return first.text;
  }
  if (typeof result.text === "string") return result.text;
  return null;
}

function detectDuplicateBody(
  contentText: string | null,
  compactStructured: JsonRecord,
  standard: JsonRecord,
): boolean {
  if (contentText === null || contentText.length === 0) return false;
  const candidateTexts = new Set<string>();
  for (const item of [
    ...itemsOf(compactStructured),
    ...itemsOf(standard),
  ]) {
    if (typeof item.text !== "string") continue;
    if (item.text.trim().length < 8) continue;
    candidateTexts.add(item.text);
  }
  for (const itemText of candidateTexts) {
    if (contentText.includes(itemText)) return true;
    const escaped = JSON.stringify(itemText).slice(1, -1);
    if (escaped.length > 0 && escaped !== itemText) {
      if (contentText.includes(escaped)) return true;
    }
  }
  return false;
}

/**
 * Clone a compact MCP result and restore decisive proof fields from the
 * standard structured payload:
 *   - top-level `clarification_needed` and `living_blocks`,
 *   - per-item verified `citations` (non-empty `quote` + `verified_at`),
 *   - per-item `contested_alternatives`.
 *
 * `content[0].text` is left untouched so the compact single-copy summary is
 * preserved and item body text is never duplicated into the text content.
 */
function projectStandardQfsr(
  standard: JsonRecord,
  compact: boolean,
): JsonRecord | undefined {
  const explanation = standard.explanation;
  if (isRecord(explanation) && isRecord(explanation.qfsrDecision)) {
    return cloneJson(
      projectQfsrEnvelope(
        explanation.qfsrDecision as unknown as Parameters<
          typeof projectQfsrEnvelope
        >[0],
        { compact },
      ),
    ) as unknown as JsonRecord;
  }
  const direct = ownField(standard, "qfsr");
  if (direct.present && isRecord(direct.value)) {
    const cloned = cloneJson(direct.value);
    cloned.compact = compact;
    return cloned;
  }
  return undefined;
}

const RECALL_REQUIRED_FIELDS = [
  "status",
  "k",
  "recall_id",
  "items",
  "fenced_context",
  "stats",
];

const RECALL_ITEM_REQUIRED_FIELDS = new Set([
  "id",
  "type",
  "text",
  "instruction",
  "score",
  "citations",
  "integrity_level",
]);

const DECISIVE_TOP_FIELDS = new Set([
  "resolution",
  "clarification_needed",
  "clarificationNeeded",
  "living_blocks",
  "livingBlocks",
  "recall_restrictions",
  "recallRestrictions",
  "time_interpretation",
  "timeInterpretation",
  "contested_alternatives",
  "contestedAlternatives",
  "qfsr",
]);

function readBudgetTokens(structured: JsonRecord): number | null {
  const stats = isRecord(structured.stats) ? structured.stats : null;
  const tokens =
    stats !== null && isRecord(stats.tokens) ? stats.tokens : null;
  const budget = tokens?.budget;
  return typeof budget === "number" && Number.isFinite(budget) && budget > 0
    ? budget
    : null;
}

export interface CompactProofPreserveOptions {
  /** Optional byte ceiling from the caller's serialized token budget. */
  maxBytes?: number;
}

/**
 * True when the standard recall payload carries at least one decisive proof
 * field that must survive compaction under every budget.
 */
export function hasDecisiveProofFields(
  structuredInput: Record<string, unknown>,
): boolean {
  const standard = unwrapStructured(structuredInput);
  for (const [snake, camel] of [
    ["resolution", "resolution"],
    ["clarification_needed", "clarificationNeeded"],
    ["living_blocks", "livingBlocks"],
    ["recall_restrictions", "recallRestrictions"],
    ["time_interpretation", "timeInterpretation"],
  ] as const) {
    if (extractDecisiveField(standard, snake, camel).present) return true;
  }
  if (ownField(standard, "qfsr").present && standard.qfsr !== null) return true;
  const topAlternatives = topLevelAlternatives(standard);
  if (topAlternatives !== null && topAlternatives.length > 0) return true;
  for (const item of itemsOf(standard)) {
    if (decisiveCitations(item).length > 0) return true;
    if (itemAlternatives(item).length > 0) return true;
  }
  return false;
}

/**
 * Trim only non-decisive overhead when a preserved compact response exceeds
 * its serialized byte budget. Decisive proof fields are never removed.
 */
function fitPreservedToBudget(
  cloned: JsonRecord,
  structured: JsonRecord,
  budgetBytes: number,
  budgetTokens?: number,
): void {
  const limit = Math.max(0, Math.floor(budgetBytes));
  const fits = (): boolean => utf8Bytes(cloned) <= limit;
  if (fits()) return;
  if (!isRecord(structured) || !Array.isArray(structured.items)) return;

  const keepTop = new Set([...RECALL_REQUIRED_FIELDS, ...DECISIVE_TOP_FIELDS]);
  for (const key of Object.keys(structured)) {
    if (!keepTop.has(key)) delete structured[key];
  }
  if (isRecord(structured.stats)) {
    const stats = structured.stats;
    const tokens = isRecord(stats.tokens) ? stats.tokens : {};
    structured.stats = {
      candidates: typeof stats.candidates === "number" ? stats.candidates : 0,
      returned: structured.items.length,
      arms: {},
      abstained: typeof stats.abstained === "boolean" ? stats.abstained : false,
      latency_ms: 0,
      embedder_id: "e",
      tokens: {
        budget:
          typeof tokens.budget === "number"
            ? tokens.budget
            : budgetTokens !== undefined
              ? Math.floor(budgetTokens)
              : 0,
        evidence: 0,
        beliefs: 0,
      },
    };
  }
  const items = itemsOf(structured);
  for (const item of items) {
    for (const key of Object.keys(item)) {
      if (
        !RECALL_ITEM_REQUIRED_FIELDS.has(key) &&
        key !== "contested_alternatives" &&
        key !== "contestedAlternatives"
      ) {
        delete item[key];
      }
    }
    if (isRecord(item.score)) {
      item.score = {
        fused:
          typeof item.score.fused === "number" ? item.score.fused : 0,
      };
    }
    if (Array.isArray(item.citations)) {
      item.citations = item.citations.filter(
        (entry) => isDecisiveCitation(entry),
      );
    }
  }
  if (fits()) return;

  if (Array.isArray(cloned.content)) {
    const first = cloned.content[0];
    if (isRecord(first) && typeof first.text === "string") {
      first.text = "structuredContent;budgetTruncated=true";
    }
  }
  if (isRecord(cloned._meta)) cloned._meta = { budgetTruncated: true };
  if (fits()) return;

  while (!fits()) {
    let longest: JsonRecord | null = null;
    let longestLength = 0;
    for (const item of items) {
      if (typeof item.text !== "string") continue;
      const length = Array.from(item.text).length;
      if (length > longestLength) {
        longest = item;
        longestLength = length;
      }
    }
    if (longest === null || typeof longest.text !== "string") break;
    const chars = Array.from(longest.text);
    if (chars.length <= 1) {
      longest.text = "";
      break;
    }
    longest.text = chars.slice(0, Math.floor(chars.length / 2)).join("");
  }
  if (fits()) return;

  if (typeof structured.fenced_context === "string") {
    structured.fenced_context = "";
  }
  if (typeof structured.recall_id === "string" && structured.recall_id.length > 2) {
    structured.recall_id = "rc";
  }
  if (fits()) return;

  if ("resultType" in cloned) delete cloned.resultType;
  if (fits()) return;

  if (typeof structured.recall_id === "string" && structured.recall_id.length > 1) {
    structured.recall_id = "r";
  }
  if (isRecord(structured.stats) && typeof structured.stats.embedder_id === "string") {
    structured.stats.embedder_id = "e";
  }
}

export function preserveDecisiveCompactProof(
  compactResult: Record<string, unknown>,
  standardStructured: Record<string, unknown>,
  options: CompactProofPreserveOptions = {},
): Record<string, unknown> {
  const cloned = cloneJson(compactResult);
  const standard = unwrapStructured(standardStructured);

  let compactStructured: JsonRecord;
  if (isRecord(cloned.structuredContent)) {
    compactStructured = cloned.structuredContent;
  } else if (isRawStructuredShape(cloned)) {
    compactStructured = cloned;
  } else {
    compactStructured = {};
    cloned.structuredContent = compactStructured;
  }

  const clarification = extractDecisiveField(
    standard,
    "clarification_needed",
    "clarificationNeeded",
  );
  if (clarification.present) {
    compactStructured.clarification_needed = cloneJson(clarification.value);
  } else {
    delete compactStructured.clarification_needed;
    delete compactStructured.clarificationNeeded;
  }

  const livingBlocks = extractDecisiveField(
    standard,
    "living_blocks",
    "livingBlocks",
  );
  if (livingBlocks.present) {
    compactStructured.living_blocks = cloneJson(livingBlocks.value);
  } else {
    delete compactStructured.living_blocks;
    delete compactStructured.livingBlocks;
  }

  const compactQfsr = projectStandardQfsr(standard, true);
  if (compactQfsr !== undefined) {
    compactStructured.qfsr = compactQfsr;
  } else {
    delete compactStructured.qfsr;
  }

  const resolution = extractDecisiveField(
    standard,
    "resolution",
    "resolution",
  );
  if (resolution.present) {
    compactStructured.resolution = cloneJson(resolution.value);
  } else {
    delete compactStructured.resolution;
  }

  const recallRestrictions = extractDecisiveField(
    standard,
    "recall_restrictions",
    "recallRestrictions",
  );
  if (recallRestrictions.present) {
    compactStructured.recall_restrictions = cloneJson(
      recallRestrictions.value,
    );
  } else {
    delete compactStructured.recall_restrictions;
    delete compactStructured.recallRestrictions;
  }

  const timeInterpretation = extractDecisiveField(
    standard,
    "time_interpretation",
    "timeInterpretation",
  );
  if (timeInterpretation.present) {
    compactStructured.time_interpretation = cloneJson(
      timeInterpretation.value,
    );
  } else {
    delete compactStructured.time_interpretation;
    delete compactStructured.timeInterpretation;
  }

  const standardTopAlternatives = topLevelAlternatives(standard);
  if (standardTopAlternatives !== null) {
    compactStructured.contested_alternatives = cloneJson(
      standardTopAlternatives,
    );
  }

  const standardItems = itemsOf(standard);
  const standardById = new Map<string, JsonRecord>();
  for (const item of standardItems) {
    if (typeof item.id === "string" && !standardById.has(item.id)) {
      standardById.set(item.id, item);
    }
  }

  const compactItems = itemsOf(compactStructured);
  for (let index = 0; index < compactItems.length; index += 1) {
    const compactItem = compactItems[index];
    if (compactItem === undefined) continue;
    const itemId = compactItem.id;
    const standardItem =
      typeof itemId === "string"
        ? standardById.get(itemId)
        : standardItems[index];
    if (standardItem === undefined) continue;

    const standardDecisiveCitations = decisiveCitations(standardItem);
    if (standardDecisiveCitations.length > 0) {
      const existing: unknown[] = Array.isArray(compactItem.citations)
        ? compactItem.citations
        : [];
      const merged = existing.map((entry) => cloneJson(entry));
      for (const standardCitation of standardDecisiveCitations) {
        const standardQuote = citationQuote(standardCitation);
        const standardId = citationEvidenceId(standardCitation);
        let matchedIndex = -1;
        for (let citationIndex = 0; citationIndex < merged.length; citationIndex += 1) {
          const entry = merged[citationIndex];
          if (!isRecord(entry)) continue;
          if (citationQuote(entry) !== standardQuote) continue;
          const entryId = citationEvidenceId(entry);
          if (
            entryId !== null &&
            standardId !== null &&
            entryId !== standardId
          ) {
            continue;
          }
          matchedIndex = citationIndex;
          break;
        }
        if (matchedIndex >= 0) {
          merged[matchedIndex] = cloneJson(standardCitation);
        } else {
          merged.push(cloneJson(standardCitation));
        }
      }
      compactItem.citations = merged;
    }

    const standardAlternativesRaw = Array.isArray(
      standardItem.contested_alternatives,
    )
      ? standardItem.contested_alternatives
      : Array.isArray(standardItem.contestedAlternatives)
        ? standardItem.contestedAlternatives
        : undefined;
    if (standardAlternativesRaw !== undefined) {
      compactItem.contested_alternatives = cloneJson(standardAlternativesRaw);
    }
  }

  const budgetTokens = readBudgetTokens(compactStructured);
  const explicitBytes =
    typeof options.maxBytes === "number" &&
    Number.isFinite(options.maxBytes) &&
    options.maxBytes > 0
      ? Math.floor(options.maxBytes)
      : null;
  const budgetBytes =
    explicitBytes ?? (budgetTokens !== null ? Math.floor(budgetTokens) * 4 : null);
  if (budgetBytes !== null) {
    fitPreservedToBudget(
      cloned,
      compactStructured,
      budgetBytes,
      budgetTokens ?? undefined,
    );
  }
  return cloned;
}

/**
 * Measure compact-vs-standard proof parity. `ok` is true only when no decisive
 * field is lost and `content[0].text` does not duplicate full item bodies.
 */
export function verifyCompactVsStandardProofParity(
  standardStructured: Record<string, unknown>,
  compactResult: Record<string, unknown>,
): CompactProofParityReport {
  const standard = unwrapStructured(standardStructured);
  const issues: string[] = [];

  const hasCompactStructured = isRecord(compactResult.structuredContent);
  const rawCompactShape =
    !hasCompactStructured && isRawStructuredShape(compactResult);
  const compactStructured: JsonRecord = hasCompactStructured
    ? (compactResult.structuredContent as JsonRecord)
    : rawCompactShape
      ? compactResult
      : {};

  if (!hasCompactStructured && !rawCompactShape) {
    issues.push(
      "missing_structured_content: compact result is missing structuredContent (legacy fallback)",
    );
  }

  const standardBytes = utf8Bytes(standardStructured);
  const compactBytes = utf8Bytes(compactResult);
  const compactContentBytes = utf8Bytes(compactStructured);

  const ownTopTruncated = Object.prototype.hasOwnProperty.call(
    compactResult,
    "budgetTruncated",
  );
  const topTruncated = compactResult.budgetTruncated;
  const metaRecord = isRecord(compactResult._meta)
    ? compactResult._meta
    : isRecord(compactResult.meta)
      ? compactResult.meta
      : null;
  const ownMetaTruncated =
    metaRecord !== null &&
    Object.prototype.hasOwnProperty.call(metaRecord, "budgetTruncated");
  const metaTruncated =
    metaRecord !== null ? metaRecord.budgetTruncated : undefined;
  if (
    (ownTopTruncated && topTruncated === true && metaTruncated !== true) ||
    (ownMetaTruncated && metaTruncated === true && topTruncated !== true)
  ) {
    issues.push(
      "budget_truncated_marker_mismatch: top budgetTruncated and _meta.budgetTruncated disagree",
    );
  }

  const statsRecord = isRecord(compactStructured.stats)
    ? compactStructured.stats
    : null;
  const tokensRecord =
    statsRecord !== null && isRecord(statsRecord.tokens)
      ? statsRecord.tokens
      : null;
  const budgetValue = tokensRecord?.budget;
  if (
    typeof budgetValue === "number" &&
    Number.isFinite(budgetValue) &&
    budgetValue > 0
  ) {
    const budgetBytes = Math.floor(budgetValue) * 4;
    if (compactBytes > budgetBytes) {
      issues.push(
        "compact_budget_exceeded: compact wire bytes exceed the stats.tokens budget",
      );
    }
  }

  const standardDuplicatedBody = standardHasDuplicatedBody(standard);
  const overheadOk =
    compactContentBytes <= standardBytes &&
    (!standardDuplicatedBody || compactBytes <= standardBytes);
  if (!overheadOk) {
    issues.push(
      "compact_overhead_exceeded: compact bytes exceed the standard proof baseline",
    );
  }

  const contentText = firstContentText(compactResult);
  const duplicateBodyDetected = detectDuplicateBody(
    contentText,
    compactStructured,
    standard,
  );
  if (duplicateBodyDetected) {
    issues.push(
      "duplicate_recall_body: content[0].text duplicates full item text alongside structuredContent.items",
    );
  }

  const standardClarification = normalizedDecisiveValue(
    standard,
    "clarification_needed",
    "clarificationNeeded",
  );
  const compactClarification = normalizedDecisiveValue(
    compactStructured,
    "clarification_needed",
    "clarificationNeeded",
  );
  const clarificationPreserved = deepEqual(
    standardClarification,
    compactClarification,
  );
  if (!clarificationPreserved) {
    issues.push(
      "lost_clarification: clarification_needed not preserved in compact structuredContent",
    );
  }

  const standardLivingBlocks = normalizedDecisiveValue(
    standard,
    "living_blocks",
    "livingBlocks",
  );
  const compactLivingBlocks = normalizedDecisiveValue(
    compactStructured,
    "living_blocks",
    "livingBlocks",
  );
  const livingBlocksPreserved = deepEqual(
    standardLivingBlocks,
    compactLivingBlocks,
  );
  if (!livingBlocksPreserved) {
    issues.push(
      "lost_living_blocks: living_blocks not preserved in compact structuredContent",
    );
  }

  const standardResolution = normalizedDecisiveValue(
    standard,
    "resolution",
    "resolution",
  );
  const compactResolution = normalizedDecisiveValue(
    compactStructured,
    "resolution",
    "resolution",
  );
  const resolutionPreserved = deepEqual(
    standardResolution,
    compactResolution,
  );
  if (!resolutionPreserved) {
    issues.push(
      "lost_resolution: resolution not preserved in compact structuredContent",
    );
  }

  const recallRestrictionsPreserved = deepEqual(
    normalizedDecisiveValue(
      standard,
      "recall_restrictions",
      "recallRestrictions",
    ),
    normalizedDecisiveValue(
      compactStructured,
      "recall_restrictions",
      "recallRestrictions",
    ),
  );
  if (!recallRestrictionsPreserved) {
    issues.push(
      "lost_recall_restrictions: recall_restrictions not preserved in compact structuredContent",
    );
  }

  const timeInterpretationPreserved = deepEqual(
    normalizedDecisiveValue(
      standard,
      "time_interpretation",
      "timeInterpretation",
    ),
    normalizedDecisiveValue(
      compactStructured,
      "time_interpretation",
      "timeInterpretation",
    ),
  );
  if (!timeInterpretationPreserved) {
    issues.push(
      "lost_time_interpretation: time_interpretation not preserved in compact structuredContent",
    );
  }

  const standardQfsr = projectStandardQfsr(standard, false);
  const compactQfsrRaw = ownField(compactStructured, "qfsr");
  const compactQfsr =
    compactQfsrRaw.present && isRecord(compactQfsrRaw.value)
      ? (compactQfsrRaw.value as JsonRecord)
      : undefined;
  const qfsrPreserved = deepEqual(
    standardQfsr === undefined ? null : { ...standardQfsr, compact: false },
    compactQfsr === undefined ? null : { ...compactQfsr, compact: false },
  );
  if (!qfsrPreserved) {
    issues.push(
      "lost_qfsr: qfsr envelope not preserved in compact structuredContent",
    );
  }

  const standardItems = itemsOf(standard);
  const compactItems = itemsOf(compactStructured);
  const compactById = new Map<string, JsonRecord>();
  for (const item of compactItems) {
    if (typeof item.id === "string" && !compactById.has(item.id)) {
      compactById.set(item.id, item);
    }
  }

  let preservedQuoteCount = 0;
  let preservedConflictCount = 0;

  for (let index = 0; index < standardItems.length; index += 1) {
    const standardItem = standardItems[index];
    if (standardItem === undefined) continue;
    const itemId =
      typeof standardItem.id === "string" ? standardItem.id : `#${index}`;
    const compactItem =
      typeof standardItem.id === "string"
        ? compactById.get(standardItem.id)
        : compactItems[index];

    const standardCitations = decisiveCitations(standardItem);
    if (standardCitations.length > 0) {
      const compactCitations =
        isRecord(compactItem) && Array.isArray(compactItem.citations)
          ? compactItem.citations.filter((entry): entry is JsonRecord =>
              isRecord(entry),
            )
          : [];
      const usedCitationIndexes = new Set<number>();
      for (const standardCitation of standardCitations) {
        let matchedIndex = -1;
        for (
          let citationIndex = 0;
          citationIndex < compactCitations.length;
          citationIndex += 1
        ) {
          if (usedCitationIndexes.has(citationIndex)) continue;
          const compactCitation = compactCitations[citationIndex];
          if (compactCitation === undefined) continue;
          if (
            citationsEquivalentForPreservation(
              standardCitation,
              compactCitation,
            )
          ) {
            matchedIndex = citationIndex;
            break;
          }
        }
        if (matchedIndex >= 0) {
          usedCitationIndexes.add(matchedIndex);
          preservedQuoteCount += 1;
        } else {
          const quote = citationQuote(standardCitation) ?? "";
          issues.push(`lost_quote: item ${itemId} lost verified quote "${quote}"`);
        }
      }
    }

    const standardAlternatives = itemAlternatives(standardItem);
    if (standardAlternatives.length > 0) {
      const compactAlternatives =
        isRecord(compactItem) && Array.isArray(compactItem.contested_alternatives)
          ? compactItem.contested_alternatives
          : isRecord(compactItem) &&
              Array.isArray(compactItem.contestedAlternatives)
            ? compactItem.contestedAlternatives
            : [];
      const usedAlternativeIndexes = new Set<number>();
      let missingAlternatives = 0;
      for (const alternative of standardAlternatives) {
        const key = conflictKey(alternative);
        let matchedIndex = -1;
        for (
          let alternativeIndex = 0;
          alternativeIndex < compactAlternatives.length;
          alternativeIndex += 1
        ) {
          if (usedAlternativeIndexes.has(alternativeIndex)) continue;
          const compactAlternative = compactAlternatives[alternativeIndex];
          if (
            conflictKey(compactAlternative) === key &&
            deepEqual(alternative, compactAlternative)
          ) {
            matchedIndex = alternativeIndex;
            break;
          }
        }
        if (matchedIndex >= 0) {
          usedAlternativeIndexes.add(matchedIndex);
          preservedConflictCount += 1;
        } else {
          missingAlternatives += 1;
        }
      }
      if (missingAlternatives > 0) {
        issues.push(
          `lost_conflict: item ${itemId} lost ${missingAlternatives} contested_alternatives conflict pair(s)`,
        );
      }
    }
  }

  const standardTopAlternatives = topLevelAlternatives(standard);
  if (
    standardTopAlternatives !== null &&
    standardTopAlternatives.length > 0 &&
    !alternativesPreserved(
      standardTopAlternatives,
      topLevelAlternatives(compactStructured) ?? [],
    )
  ) {
    issues.push(
      "lost_conflict: top-level contested_alternatives not preserved in compact structuredContent",
    );
  }

  const uniqueIssues = [...new Set(issues)];
  return {
    schema: P75_COMPACT_PROOF_SCHEMA,
    ok: uniqueIssues.length === 0,
    standardBytes,
    compactBytes,
    preservedQuoteCount,
    preservedConflictCount,
    clarificationPreserved,
    livingBlocksPreserved,
    resolutionPreserved,
    recallRestrictionsPreserved,
    timeInterpretationPreserved,
    qfsrPreserved,
    duplicateBodyDetected,
    issues: uniqueIssues,
  };
}

const CANONICAL_OUTPUT_REQUIRED_FIELDS: ReadonlyArray<{
  match: (record: JsonRecord) => boolean;
  fields: readonly string[];
}> = [
  {
    match: (record) => "status" in record && "items" in record,
    fields: ["status", "items", "stats", "fenced_context", "recall_id", "k"],
  },
  {
    match: (record) => "belief_id" in record && "payload_hash" in record,
    fields: [
      "belief_id",
      "standing",
      "integrity_level",
      "payload_hash",
      "verifier",
      "signature",
    ],
  },
  {
    match: (record) => "tombstone_id" in record || "retracted_evidence_ids" in record,
    fields: [
      "tombstone_id",
      "retracted_evidence_ids",
      "retracted_belief_ids",
      "surviving_independent_ids",
      "audit_hash",
      "signature",
    ],
  },
  {
    match: (record) =>
      "mode" in record && "scope" in record && "truncated" in record,
    fields: ["mode", "scope", "truncated"],
  },
  {
    match: (record) =>
      "evidence_id" in record && "content_hash" in record,
    fields: [
      "evidence_id",
      "content_hash",
      "signature",
      "recorded_at",
      "seq",
      "inserted",
    ],
  },
  {
    match: (record) => "scopes" in record && !("status" in record),
    fields: ["scopes"],
  },
  {
    match: (record) =>
      "watches" in record || "deltas" in record || "cursor" in record,
    fields: ["watches", "deltas", "cursor"],
  },
  {
    match: (record) => "work_orders" in record,
    fields: ["work_orders"],
  },
];

function requiredFieldsFor(record: JsonRecord): readonly string[] {
  for (const entry of CANONICAL_OUTPUT_REQUIRED_FIELDS) {
    if (entry.match(record)) return entry.fields;
  }
  return [];
}

function fieldPresent(record: JsonRecord, field: string): boolean {
  return ownField(record, field).present;
}

export function verifyCompactProofPreservation(
  full: unknown,
  compact: unknown,
): CompactProofPreservationResult {
  const standard = unwrapStructured(full);
  const compactStructured = unwrapStructured(compact);
  const dropped = new Set<string>();
  const drop = (field: string): void => {
    dropped.add(field);
  };

  if (
    !deepEqual(
      normalizedDecisiveValue(standard, "resolution", "resolution"),
      normalizedDecisiveValue(compactStructured, "resolution", "resolution"),
    )
  ) {
    drop("resolution");
  }
  if (
    !deepEqual(
      normalizedDecisiveValue(
        standard,
        "clarification_needed",
        "clarificationNeeded",
      ),
      normalizedDecisiveValue(
        compactStructured,
        "clarification_needed",
        "clarificationNeeded",
      ),
    )
  ) {
    drop("clarification_needed");
  }
  if (
    !deepEqual(
      normalizedDecisiveValue(standard, "living_blocks", "livingBlocks"),
      normalizedDecisiveValue(
        compactStructured,
        "living_blocks",
        "livingBlocks",
      ),
    )
  ) {
    drop("living_blocks");
  }
  if (
    !deepEqual(
      normalizedDecisiveValue(
        standard,
        "recall_restrictions",
        "recallRestrictions",
      ),
      normalizedDecisiveValue(
        compactStructured,
        "recall_restrictions",
        "recallRestrictions",
      ),
    )
  ) {
    drop("recall_restrictions");
  }
  if (
    !deepEqual(
      normalizedDecisiveValue(
        standard,
        "time_interpretation",
        "timeInterpretation",
      ),
      normalizedDecisiveValue(
        compactStructured,
        "time_interpretation",
        "timeInterpretation",
      ),
    )
  ) {
    drop("time_interpretation");
  }

  const standardQfsr = projectStandardQfsr(standard, false);
  const compactQfsrRaw = ownField(compactStructured, "qfsr");
  const compactQfsr =
    compactQfsrRaw.present && isRecord(compactQfsrRaw.value)
      ? (compactQfsrRaw.value as JsonRecord)
      : undefined;
  if (
    !deepEqual(
      standardQfsr === undefined ? null : { ...standardQfsr, compact: false },
      compactQfsr === undefined ? null : { ...compactQfsr, compact: false },
    )
  ) {
    drop("qfsr");
  }

  const standardTopAlternatives = topLevelAlternatives(standard);
  if (
    standardTopAlternatives !== null &&
    standardTopAlternatives.length > 0 &&
    !alternativesPreserved(
      standardTopAlternatives,
      topLevelAlternatives(compactStructured) ?? [],
    )
  ) {
    drop("contested_alternatives");
  }

  const standardItems = itemsOf(standard);
  const compactItems = itemsOf(compactStructured);
  const compactById = new Map<string, JsonRecord>();
  for (const item of compactItems) {
    if (typeof item.id === "string" && !compactById.has(item.id)) {
      compactById.set(item.id, item);
    }
  }

  for (let index = 0; index < standardItems.length; index += 1) {
    const standardItem = standardItems[index];
    if (standardItem === undefined) continue;
    const compactItem =
      typeof standardItem.id === "string"
        ? compactById.get(standardItem.id)
        : compactItems[index];
    if (!isRecord(compactItem)) {
      drop("items");
    }

    const standardAlternatives = itemAlternatives(standardItem);
    if (
      standardAlternatives.length > 0 &&
      !alternativesPreserved(
        standardAlternatives,
        isRecord(compactItem) ? itemAlternatives(compactItem) : [],
      )
    ) {
      drop("contested_alternatives");
    }

    const standardCitations = decisiveCitations(standardItem);
    if (standardCitations.length > 0) {
      const compactCitations =
        isRecord(compactItem) && Array.isArray(compactItem.citations)
          ? compactItem.citations.filter((entry): entry is JsonRecord =>
              isRecord(entry),
            )
          : [];
      const usedCitationIndexes = new Set<number>();
      for (const standardCitation of standardCitations) {
        let matched = false;
        for (
          let citationIndex = 0;
          citationIndex < compactCitations.length;
          citationIndex += 1
        ) {
          if (usedCitationIndexes.has(citationIndex)) continue;
          const compactCitation = compactCitations[citationIndex];
          if (
            compactCitation !== undefined &&
            citationsEquivalentForPreservation(
              standardCitation,
              compactCitation,
            )
          ) {
            usedCitationIndexes.add(citationIndex);
            matched = true;
            break;
          }
        }
        if (!matched) {
          drop("citations");
          drop("verified_quotes");
        }
      }
    }

    if (isRecord(compactItem) && "status" in standard && "items" in standard) {
      for (const key of ["id", "type", "text", "instruction", "score", "citations", "integrity_level"]) {
        if (fieldPresent(standardItem, key) && !fieldPresent(compactItem, key)) {
          drop(key);
        }
      }
    }
  }

  for (const field of requiredFieldsFor(standard)) {
    if (fieldPresent(standard, field) && !fieldPresent(compactStructured, field)) {
      drop(field);
    }
  }

  const droppedFields = [...dropped];
  return { ok: droppedFields.length === 0, droppedFields };
}
