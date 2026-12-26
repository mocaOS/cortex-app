/**
 * Independent positive control for structured ingest metadata parity across
 * the file, folder and HTTP batch ingestion routes.
 *
 * Imports only the frozen consumer surface from
 * `../src/p77-ingest-metadata.ts`. The same source, revision, chunk and
 * coordinates normalized through any route must yield byte-identical
 * `idempotencyKey` and `locatorCoordinates` values.
 */

import { describe, expect, test } from "bun:test";

import {
  P77_INGEST_METADATA_SCHEMA,
  deduplicateBatchReplay,
  normalizeStructuredIngestMetadata,
  type BatchReplayResult,
  type IngestRouteKind,
  type NormalizedIngestEnvelope,
} from "../src/p77-ingest-metadata.ts";

const ROUTES: readonly IngestRouteKind[] = ["file", "folder", "http_batch"];

const SOURCE = {
  scopeId: "scope:positive-ingest-parity",
  sourceId: "source:positive-q4-report",
  sourceUri: "file:///srv/corpus/q4-report.pdf",
  revisionHash: "a".repeat(64),
  chunkIndex: 3,
} as const;

const BASE_LOCATOR: Record<string, unknown> = {
  page: 4,
  tableIndex: 1,
  row: 2,
  col: 3,
  header: "Amount",
  headerPath: ["Financials", "Q4"],
  unit: "USD",
  bbox: { x: 72, y: 144, width: 240, height: 36 },
};

function normalizeForRoute(
  route: IngestRouteKind,
  locatorCoordinates: Record<string, unknown> | null = structuredClone(
    BASE_LOCATOR,
  ),
): NormalizedIngestEnvelope {
  return normalizeStructuredIngestMetadata({
    ...SOURCE,
    route,
    locatorCoordinates,
  });
}

function canonicalBytes(value: unknown): string {
  function sort(value: unknown): unknown {
    if (Array.isArray(value)) return value.map(sort);
    if (value !== null && typeof value === "object") {
      const entries = Object.entries(value as Record<string, unknown>)
        .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
        .map(([key, entryValue]) => [key, sort(entryValue)]);
      return Object.fromEntries(entries);
    }
    return value;
  }
  return JSON.stringify(sort(value));
}

describe("p77 ingest metadata positive control", () => {
  test("frozen schema and source fields are preserved on every route", () => {
    expect(P77_INGEST_METADATA_SCHEMA).toBe("cortex/p77-ingest-metadata@1");

    const envelopes = ROUTES.map((route) => normalizeForRoute(route));
    expect(envelopes).toHaveLength(3);

    for (const [index, route] of ROUTES.entries()) {
      const envelope = envelopes[index];
      expect(envelope).toBeDefined();
      if (envelope === undefined) continue;

      expect(envelope.schema).toBe(P77_INGEST_METADATA_SCHEMA);
      expect(envelope.route).toBe(route);
      expect(envelope.scopeId).toBe(SOURCE.scopeId);
      expect(envelope.sourceId).toBe(SOURCE.sourceId);
      expect(envelope.sourceUri).toBe(SOURCE.sourceUri);
      expect(envelope.revisionHash).toBe(SOURCE.revisionHash);
      expect(envelope.chunkIndex).toBe(SOURCE.chunkIndex);
      expect(typeof envelope.idempotencyKey).toBe("string");
      expect(envelope.idempotencyKey.length).toBeGreaterThan(0);
      expect(envelope.locatorCoordinates).toEqual(BASE_LOCATOR);
    }
  });

  test("file, folder and http_batch normalize to byte-identical idempotencyKey and locatorCoordinates", () => {
    const byRoute = new Map<IngestRouteKind, NormalizedIngestEnvelope>();
    for (const route of ROUTES) {
      byRoute.set(route, normalizeForRoute(route));
    }

    const file = byRoute.get("file");
    const folder = byRoute.get("folder");
    const httpBatch = byRoute.get("http_batch");
    expect(file).toBeDefined();
    expect(folder).toBeDefined();
    expect(httpBatch).toBeDefined();
    if (file === undefined || folder === undefined || httpBatch === undefined) {
      return;
    }

    const referenceKeyBytes = Buffer.from(file.idempotencyKey, "utf8");
    const referenceLocatorBytes = Buffer.from(
      JSON.stringify(file.locatorCoordinates),
      "utf8",
    );
    const referenceCanonicalLocatorBytes = Buffer.from(
      canonicalBytes(file.locatorCoordinates),
      "utf8",
    );

    for (const other of [folder, httpBatch]) {
      expect(Buffer.from(other.idempotencyKey, "utf8").equals(referenceKeyBytes)).toBe(true);
      expect(other.idempotencyKey).toBe(file.idempotencyKey);

      expect(
        Buffer.from(JSON.stringify(other.locatorCoordinates), "utf8").equals(
          referenceLocatorBytes,
        ),
      ).toBe(true);
      expect(
        Buffer.from(canonicalBytes(other.locatorCoordinates), "utf8").equals(
          referenceCanonicalLocatorBytes,
        ),
      ).toBe(true);
      expect(other.locatorCoordinates).toEqual(file.locatorCoordinates);
    }
  });

  test("cross-route duplicates collapse to one replay key", () => {
    const envelopes = ROUTES.map((route) => normalizeForRoute(route));
    const first = envelopes[0];
    expect(first).toBeDefined();
    if (first === undefined) return;

    const replay: BatchReplayResult = deduplicateBatchReplay(
      new Set([first.idempotencyKey]),
      envelopes,
    );

    expect(replay.accepted).toHaveLength(0);
    expect(replay.duplicateCount).toBe(ROUTES.length);
    expect(replay.skippedDuplicateKeys).toEqual(
      ROUTES.map(() => first.idempotencyKey),
    );
  });
});
