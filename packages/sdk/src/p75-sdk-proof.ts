/**
 * Client-side normalization for recall proof fields across SDK transports.
 *
 * The embedded/REST response uses camelCase (`evidenceId`, `quoteDigest`,
 * `verifiedAt`, `sourceUri`, `clarificationNeeded`, `livingBlocks`) while the
 * MCP wire shape uses snake_case (`evidence_id`, `quote_digest`, `verified_at`,
 * `source_uri`, `clarification_needed`, `living_blocks`). Older servers omit
 * every proof extension; normalization still returns a complete typed shape
 * and flags that case through `legacyServerMode`.
 */

export const P75_SDK_PROOF_SCHEMA = "cortex/p75-sdk-proof@1" as const;

export interface NormalizedSdkCitation {
  evidenceId: string;
  quote: string | null;
  quoteDigest: string | null;
  verifiedAt: string | null;
  sourceUri: string | null;
}

export interface NormalizedSdkRecallProof {
  schema: typeof P75_SDK_PROOF_SCHEMA;
  status: string;
  citations: NormalizedSdkCitation[];
  clarificationNeeded: Record<string, unknown> | null;
  livingBlocks: Record<string, unknown> | null;
  legacyServerMode: boolean;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function hasOwn(record: Record<string, unknown>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(record, key);
}

function firstNonEmptyString(
  record: Record<string, unknown>,
  keys: readonly string[],
): string | null {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === "string" && value.length > 0) return value;
  }
  return null;
}

function firstPresent(
  record: Record<string, unknown>,
  keys: readonly string[],
): unknown {
  for (const key of keys) {
    if (hasOwn(record, key)) return record[key];
  }
  return undefined;
}

function selectResponse(raw: Readonly<Record<string, unknown>>): Record<string, unknown> {
  const structured = raw["structuredContent"];
  if (isRecord(structured)) return structured;
  const hasRecallShape =
    hasOwn(raw, "items") ||
    hasOwn(raw, "citations") ||
    hasOwn(raw, "clarificationNeeded") ||
    hasOwn(raw, "clarification_needed") ||
    hasOwn(raw, "livingBlocks") ||
    hasOwn(raw, "living_blocks");
  if (!hasRecallShape) {
    for (const key of ["recall", "result", "data"] as const) {
      const nested = raw[key];
      if (isRecord(nested)) return nested;
    }
  }
  return raw as Record<string, unknown>;
}

function collectRawCitations(
  response: Record<string, unknown>,
): Record<string, unknown>[] {
  const citations: Record<string, unknown>[] = [];
  const collect = (value: unknown): void => {
    if (!Array.isArray(value)) return;
    for (const entry of value) {
      if (isRecord(entry)) citations.push(entry);
    }
  };
  collect(response["citations"]);
  const items = response["items"];
  if (Array.isArray(items)) {
    for (const item of items) {
      if (isRecord(item)) collect(item["citations"]);
    }
  }
  return citations;
}

function normalizeCitation(
  raw: Record<string, unknown>,
): NormalizedSdkCitation {
  const evidenceId =
    firstNonEmptyString(raw, ["evidenceId", "evidence_id", "id"]) ?? "";
  const rawQuote = raw["quote"];
  const quote =
    typeof rawQuote === "string" && rawQuote.trim().length > 0
      ? rawQuote
      : null;
  return {
    evidenceId,
    quote,
    quoteDigest: firstNonEmptyString(raw, [
      "quoteDigest",
      "quote_digest",
    ]),
    verifiedAt: firstNonEmptyString(raw, ["verifiedAt", "verified_at"]),
    sourceUri: firstNonEmptyString(raw, ["sourceUri", "source_uri"]),
  };
}

/**
 * Normalize one REST, embedded or MCP recall response into the SDK proof
 * shape without throwing on omitted optional fields.
 */
export function normalizeSdkRecallProof(
  rawResponse: Readonly<Record<string, unknown>>,
): NormalizedSdkRecallProof {
  const response = selectResponse(rawResponse);
  const rawCitations = collectRawCitations(response);

  const rawClarification =
    firstPresent(response, ["clarificationNeeded", "clarification_needed"]) ??
    (isRecord(response["explanation"])
      ? firstPresent(response["explanation"], [
          "clarificationNeeded",
          "clarification_needed",
        ])
      : undefined);
  const clarificationNeeded = isRecord(rawClarification)
    ? rawClarification
    : null;

  const rawLivingBlocks = firstPresent(response, [
    "livingBlocks",
    "living_blocks",
  ]);
  const livingBlocks = isRecord(rawLivingBlocks) ? rawLivingBlocks : null;

  const hasClarificationKey =
    hasOwn(response, "clarificationNeeded") ||
    hasOwn(response, "clarification_needed");
  const hasLivingBlocksKey =
    hasOwn(response, "livingBlocks") || hasOwn(response, "living_blocks");
  const hasAnyVerifiedAtKey = rawCitations.some(
    (citation) =>
      hasOwn(citation, "verifiedAt") || hasOwn(citation, "verified_at"),
  );
  const legacyServerMode =
    !hasClarificationKey && !hasLivingBlocksKey && !hasAnyVerifiedAtKey;

  const status =
    firstNonEmptyString(response, ["status"]) ??
    firstNonEmptyString(rawResponse, ["status"]) ??
    "unknown";

  return {
    schema: P75_SDK_PROOF_SCHEMA,
    status,
    citations: rawCitations.map(normalizeCitation),
    clarificationNeeded,
    livingBlocks,
    legacyServerMode,
  };
}
