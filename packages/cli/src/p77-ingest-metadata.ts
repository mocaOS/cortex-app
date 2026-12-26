/**
 * Structured ingestion metadata normalization and batch replay deduplication.
 *
 * File, folder and HTTP batch ingest routes must describe the same underlying
 * source revision with the same identity. The idempotency key deliberately
 * excludes the route and the transport URI so a replayed batch cannot create
 * duplicate evidence for the same revision chunk.
 */

import { createHash } from "node:crypto";

export const P77_INGEST_METADATA_SCHEMA = "cortex/p77-ingest-metadata@1" as const;

export type IngestRouteKind = "file" | "folder" | "http_batch";

export interface NormalizedIngestEnvelope {
  schema: typeof P77_INGEST_METADATA_SCHEMA;
  route: IngestRouteKind;
  scopeId: string;
  sourceId: string;
  sourceUri: string;
  revisionHash: string;
  chunkIndex: number;
  idempotencyKey: string;
  locatorCoordinates: Record<string, unknown> | null;
}

export interface BatchReplayResult {
  accepted: NormalizedIngestEnvelope[];
  skippedDuplicateKeys: string[];
  duplicateCount: number;
}

function canonicalizeLocatorValue(value: unknown): unknown {
  if (value === null) return null;
  if (typeof value === "string" || typeof value === "boolean") return value;
  if (typeof value === "number") {
    if (!Number.isFinite(value)) return null;
    return Object.is(value, -0) ? 0 : value;
  }
  if (Array.isArray(value)) {
    return value.map((entry) =>
      entry === undefined ? null : canonicalizeLocatorValue(entry),
    );
  }
  if (value instanceof Date) {
    return value.toISOString();
  }
  if (typeof value === "object") {
    const source = value as Record<string, unknown>;
    const canonical: Record<string, unknown> = {};
    for (const key of Object.keys(source).sort()) {
      const entry = source[key];
      if (entry === undefined) continue;
      canonical[key] = canonicalizeLocatorValue(entry);
    }
    return canonical;
  }
  return null;
}

function normalizeLocatorCoordinates(
  locatorCoordinates: Record<string, unknown> | null | undefined,
): Record<string, unknown> | null {
  if (locatorCoordinates === null || locatorCoordinates === undefined) {
    return null;
  }
  const canonical = canonicalizeLocatorValue(locatorCoordinates);
  return canonical !== null && typeof canonical === "object" && !Array.isArray(canonical)
    ? (canonical as Record<string, unknown>)
    : null;
}

function computeIdempotencyKey(input: {
  scopeId: string;
  sourceId: string;
  revisionHash: string;
  chunkIndex: number;
}): string {
  const payload = JSON.stringify({
    scopeId: input.scopeId,
    sourceId: input.sourceId,
    revisionHash: input.revisionHash,
    chunkIndex: input.chunkIndex,
  });
  return createHash("sha256").update(payload).digest("hex");
}

export function normalizeStructuredIngestMetadata(input: {
  route: IngestRouteKind;
  scopeId: string;
  sourceId: string;
  sourceUri: string;
  revisionHash: string;
  chunkIndex: number;
  locatorCoordinates?: Record<string, unknown> | null;
}): NormalizedIngestEnvelope {
  return {
    schema: P77_INGEST_METADATA_SCHEMA,
    route: input.route,
    scopeId: input.scopeId,
    sourceId: input.sourceId,
    sourceUri: input.sourceUri,
    revisionHash: input.revisionHash,
    chunkIndex: input.chunkIndex,
    idempotencyKey: computeIdempotencyKey({
      scopeId: input.scopeId,
      sourceId: input.sourceId,
      revisionHash: input.revisionHash,
      chunkIndex: input.chunkIndex,
    }),
    locatorCoordinates: normalizeLocatorCoordinates(input.locatorCoordinates),
  };
}

export function deduplicateBatchReplay(
  existingKeys: Iterable<string>,
  incoming: readonly NormalizedIngestEnvelope[],
): BatchReplayResult {
  const seen = new Set<string>(existingKeys);
  const accepted: NormalizedIngestEnvelope[] = [];
  const skippedDuplicateKeys: string[] = [];

  for (const envelope of incoming) {
    if (seen.has(envelope.idempotencyKey)) {
      skippedDuplicateKeys.push(envelope.idempotencyKey);
      continue;
    }
    seen.add(envelope.idempotencyKey);
    accepted.push(envelope);
  }

  return {
    accepted,
    skippedDuplicateKeys,
    duplicateCount: skippedDuplicateKeys.length,
  };
}
