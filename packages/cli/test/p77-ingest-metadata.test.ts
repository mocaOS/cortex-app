import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";

import {
  P77_INGEST_METADATA_SCHEMA,
  deduplicateBatchReplay,
  normalizeStructuredIngestMetadata,
  type IngestRouteKind,
} from "../src/p77-ingest-metadata.ts";

const baseInput = {
  scopeId: "scope-1",
  sourceId: "source-1",
  sourceUri: "file:///docs/report.pdf",
  revisionHash: "a".repeat(64),
  chunkIndex: 0,
  locatorCoordinates: { page: 3, cell: { row: 2, col: 1 }, labels: ["b", "a"] },
};

describe("normalizeStructuredIngestMetadata", () => {
  test("emits a canonical envelope carrying the schema and all structured fields", () => {
    const envelope = normalizeStructuredIngestMetadata({
      route: "file",
      ...baseInput,
    });

    expect(envelope.schema).toBe(P77_INGEST_METADATA_SCHEMA);
    expect(envelope.route).toBe("file");
    expect(envelope.scopeId).toBe("scope-1");
    expect(envelope.sourceId).toBe("source-1");
    expect(envelope.sourceUri).toBe("file:///docs/report.pdf");
    expect(envelope.revisionHash).toBe("a".repeat(64));
    expect(envelope.chunkIndex).toBe(0);
    expect(envelope.locatorCoordinates).toEqual({
      cell: { col: 1, row: 2 },
      labels: ["b", "a"],
      page: 3,
    });
  });

  test("computes a deterministic SHA-256 idempotency key over identity fields", () => {
    const envelope = normalizeStructuredIngestMetadata({ route: "file", ...baseInput });
    const expected = createHash("sha256")
      .update(
        JSON.stringify({
          scopeId: baseInput.scopeId,
          sourceId: baseInput.sourceId,
          revisionHash: baseInput.revisionHash,
          chunkIndex: baseInput.chunkIndex,
        }),
      )
      .digest("hex");

    expect(envelope.idempotencyKey).toBe(expected);
    expect(envelope.idempotencyKey).toMatch(/^[0-9a-f]{64}$/);
    expect(envelope.idempotencyKey).toBe(
      normalizeStructuredIngestMetadata({ route: "file", ...baseInput }).idempotencyKey,
    );
  });

  test("keeps idempotency key and locator coordinates identical across ingest routes", () => {
    const routes: IngestRouteKind[] = ["file", "folder", "http_batch"];
    const envelopes = routes.map((route) =>
      normalizeStructuredIngestMetadata({
        route,
        ...baseInput,
        locatorCoordinates: { page: 3, labels: ["b", "a"], cell: { row: 2, col: 1 } },
      }),
    );

    for (const envelope of envelopes) {
      expect(envelope.idempotencyKey).toBe(envelopes[0]!.idempotencyKey);
      expect(envelope.locatorCoordinates).toEqual(envelopes[0]!.locatorCoordinates);
      expect(JSON.stringify(envelope.locatorCoordinates)).toBe(
        JSON.stringify(envelopes[0]!.locatorCoordinates),
      );
    }
    expect(new Set(envelopes.map((envelope) => envelope.route)).size).toBe(3);
  });

  test("changes the idempotency key when any identity field changes", () => {
    const baseline = normalizeStructuredIngestMetadata({
      route: "file",
      ...baseInput,
    }).idempotencyKey;

    const variants = [
      { ...baseInput, scopeId: "scope-2" },
      { ...baseInput, sourceId: "source-2" },
      { ...baseInput, revisionHash: "b".repeat(64) },
      { ...baseInput, chunkIndex: 1 },
    ];
    for (const variant of variants) {
      expect(
        normalizeStructuredIngestMetadata({ route: "file", ...variant }).idempotencyKey,
      ).not.toBe(baseline);
    }
  });

  test("does not depend on route or sourceUri for idempotency", () => {
    const fileEnvelope = normalizeStructuredIngestMetadata({
      route: "file",
      ...baseInput,
    });
    const httpEnvelope = normalizeStructuredIngestMetadata({
      route: "http_batch",
      ...baseInput,
      sourceUri: "upload://report.pdf",
    });

    expect(httpEnvelope.idempotencyKey).toBe(fileEnvelope.idempotencyKey);
    expect(httpEnvelope.sourceUri).toBe("upload://report.pdf");
  });

  test("normalizes missing and null locator coordinates to null", () => {
    const { locatorCoordinates: _omitted, ...withoutCoordinates } = baseInput;
    const missing = normalizeStructuredIngestMetadata({
      route: "folder",
      ...withoutCoordinates,
    });
    const explicitNull = normalizeStructuredIngestMetadata({
      route: "http_batch",
      ...baseInput,
      locatorCoordinates: null,
    });

    expect(missing.locatorCoordinates).toBeNull();
    expect(explicitNull.locatorCoordinates).toBeNull();
  });

  test("canonicalizes nested locator objects and isolates them from input mutation", () => {
    const locatorCoordinates: Record<string, unknown> = {
      nested: { z: 1, a: undefined, m: [3, { y: 2, x: 1 }] },
      page: 4,
      empty: null,
    };
    const envelope = normalizeStructuredIngestMetadata({
      route: "file",
      ...baseInput,
      locatorCoordinates,
    });

    locatorCoordinates.page = 99;
    (locatorCoordinates.nested as { z: number }).z = 99;

    expect(envelope.locatorCoordinates).toEqual({
      empty: null,
      nested: { m: [3, { x: 1, y: 2 }], z: 1 },
      page: 4,
    });
    const keys = Object.keys(envelope.locatorCoordinates!);
    expect(keys).toEqual([...keys].sort());
    const nestedKeys = Object.keys(
      envelope.locatorCoordinates!.nested as Record<string, unknown>,
    );
    expect(nestedKeys).toEqual([...nestedKeys].sort());
  });
});

describe("deduplicateBatchReplay", () => {
  test("skips keys already present in existingKeys and accepts unseen items", () => {
    const prior = normalizeStructuredIngestMetadata({
      route: "file",
      ...baseInput,
      chunkIndex: 0,
    });
    const fresh = normalizeStructuredIngestMetadata({
      route: "file",
      ...baseInput,
      chunkIndex: 1,
    });

    const result = deduplicateBatchReplay([prior.idempotencyKey], [prior, fresh]);

    expect(result.accepted).toEqual([fresh]);
    expect(result.skippedDuplicateKeys).toEqual([prior.idempotencyKey]);
    expect(result.duplicateCount).toBe(1);
  });

  test("skips in-batch duplicates while keeping the first occurrence", () => {
    const first = normalizeStructuredIngestMetadata({ route: "folder", ...baseInput });
    const second = normalizeStructuredIngestMetadata({
      route: "http_batch",
      ...baseInput,
      sourceUri: "upload://report.pdf",
    });
    const fresh = normalizeStructuredIngestMetadata({
      route: "file",
      ...baseInput,
      chunkIndex: 2,
    });

    const result = deduplicateBatchReplay([], [first, second, fresh, first]);

    expect(result.accepted).toEqual([first, fresh]);
    expect(result.skippedDuplicateKeys).toEqual([
      first.idempotencyKey,
      first.idempotencyKey,
    ]);
    expect(result.duplicateCount).toBe(2);
  });

  test("replaying a partial batch accepts only unseen chunks", () => {
    const envelopes = [0, 1, 2, 3].map((chunkIndex) =>
      normalizeStructuredIngestMetadata({ route: "file", ...baseInput, chunkIndex }),
    );
    const priorKeys = [envelopes[0]!.idempotencyKey, envelopes[1]!.idempotencyKey];

    const replay = deduplicateBatchReplay(priorKeys, envelopes);

    expect(replay.accepted.map((envelope) => envelope.chunkIndex)).toEqual([2, 3]);
    expect(replay.skippedDuplicateKeys).toEqual(priorKeys);
    expect(replay.duplicateCount).toBe(2);
  });

  test("accepts all fresh envelopes when no keys are known", () => {
    const envelopes = [0, 1].map((chunkIndex) =>
      normalizeStructuredIngestMetadata({ route: "http_batch", ...baseInput, chunkIndex }),
    );

    const result = deduplicateBatchReplay([], envelopes);

    expect(result.accepted).toEqual(envelopes);
    expect(result.skippedDuplicateKeys).toEqual([]);
    expect(result.duplicateCount).toBe(0);
  });

  test("returns empty results for an empty incoming batch", () => {
    const result = deduplicateBatchReplay(["existing-key"], []);

    expect(result.accepted).toEqual([]);
    expect(result.skippedDuplicateKeys).toEqual([]);
    expect(result.duplicateCount).toBe(0);
  });
});
