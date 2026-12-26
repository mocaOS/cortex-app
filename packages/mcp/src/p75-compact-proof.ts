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
  qfsrPreserved: boolean;
  duplicateBodyDetected: boolean;
  issues: string[];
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
  if (
    standardId !== null &&
    compactId !== null &&
    standardId !== compactId
  ) {
    return false;
  }
  return true;
}

function unwrapStructured(value: JsonRecord): JsonRecord {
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

export function preserveDecisiveCompactProof(
  compactResult: Record<string, unknown>,
  standardStructured: Record<string, unknown>,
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
          if (
            conflictKey(compactAlternatives[alternativeIndex]) === key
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
    qfsrPreserved,
    duplicateBodyDetected,
    issues: uniqueIssues,
  };
}
