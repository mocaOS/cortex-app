/**
 * Independent negative/failure controls for structured ingest metadata and
 * batch replay deduplication.
 *
 * Focus: replaying a partial batch that contains both previously recorded
 * keys and duplicate keys created within the incoming batch must accept ONLY
 * unseen chunks, skip every duplicate, and leave zero duplicate evidence in
 * the accepted output.
 *
 * Imports only the frozen contract symbols from
 * "../src/p77-ingest-metadata.ts".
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

const BASE_INPUT = {
  scopeId: "scope:p77-negative",
  sourceId: "source:handbook",
  sourceUri: "file:///docs/handbook.pdf",
  revisionHash: "revision:handbook:v1",
} as const;

function makeEnvelope(
  route: IngestRouteKind,
  chunkIndex: number,
): NormalizedIngestEnvelope {
  return normalizeStructuredIngestMetadata({
    ...BASE_INPUT,
    route,
    chunkIndex,
    locatorCoordinates: {
      page: chunkIndex + 1,
      section: `chunk-${chunkIndex}`,
    },
  });
}

function assertUniqueAccepted(
  result: BatchReplayResult,
  existingKeys: ReadonlySet<string>,
): void {
  const acceptedKeys = result.accepted.map((envelope) => envelope.idempotencyKey);

  // Zero duplicate evidence: no accepted key is repeated and no accepted
  // envelope carries a key that was already recorded or skipped.
  expect(new Set(acceptedKeys).size).toBe(acceptedKeys.length);
  for (const envelope of result.accepted) {
    expect(envelope.schema).toBe(P77_INGEST_METADATA_SCHEMA);
    expect(envelope.schema).toBe("cortex/p77-ingest-metadata@1");
    expect(existingKeys.has(envelope.idempotencyKey)).toBe(false);
  }
}

function assertEveryDuplicateSkipped(
  result: BatchReplayResult,
  duplicateKeys: readonly string[],
): void {
  expect(result.duplicateCount).toBeGreaterThanOrEqual(2);
  expect(result.skippedDuplicateKeys.length).toBeGreaterThanOrEqual(2);
  for (const key of duplicateKeys) {
    expect(result.skippedDuplicateKeys).toContain(key);
  }
  for (const skippedKey of result.skippedDuplicateKeys) {
    expect(typeof skippedKey).toBe("string");
    expect(skippedKey.length).toBeGreaterThan(0);
  }
}

describe("p77-ingest-metadata negative: partial batch replay", () => {
  test("overlapping recorded keys plus in-batch duplicates accept only unseen chunks", () => {
    const recordedChunk0 = makeEnvelope("file", 0);
    const recordedChunk1 = makeEnvelope("folder", 1);
    const existingKeys = [
      recordedChunk0.idempotencyKey,
      recordedChunk1.idempotencyKey,
    ];
    const existingKeySet = new Set(existingKeys);

    const unseenChunk2 = makeEnvelope("http_batch", 2);
    const unseenChunk3 = makeEnvelope("file", 3);

    const incoming: NormalizedIngestEnvelope[] = [
      recordedChunk0, // overlaps previously recorded key
      unseenChunk2, // first occurrence of an unseen chunk
      recordedChunk1, // overlaps previously recorded key
      unseenChunk2, // in-batch duplicate of an unseen chunk
      unseenChunk3, // first occurrence of another unseen chunk
      unseenChunk3, // in-batch duplicate of an unseen chunk
      recordedChunk0, // repeated previously recorded key
    ];

    const result = deduplicateBatchReplay(existingKeys, incoming);

    // Only the two unseen chunks are accepted, each exactly once.
    expect(result.accepted).toHaveLength(2);
    const acceptedKeys = result.accepted.map(
      (envelope) => envelope.idempotencyKey,
    );
    expect(new Set(acceptedKeys)).toEqual(
      new Set([unseenChunk2.idempotencyKey, unseenChunk3.idempotencyKey]),
    );
    expect(acceptedKeys).not.toContain(recordedChunk0.idempotencyKey);
    expect(acceptedKeys).not.toContain(recordedChunk1.idempotencyKey);

    // Route and chunk metadata survive for every accepted unseen envelope.
    expect(result.accepted.map((envelope) => envelope.chunkIndex).sort()).toEqual([
      2, 3,
    ]);
    expect(
      result.accepted.find(
        (envelope) => envelope.idempotencyKey === unseenChunk2.idempotencyKey,
      )?.route,
    ).toBe("http_batch");
    expect(
      result.accepted.find(
        (envelope) => envelope.idempotencyKey === unseenChunk3.idempotencyKey,
      )?.route,
    ).toBe("file");

    assertUniqueAccepted(result, existingKeySet);
    assertEveryDuplicateSkipped(result, [
      recordedChunk0.idempotencyKey,
      recordedChunk1.idempotencyKey,
      unseenChunk2.idempotencyKey,
      unseenChunk3.idempotencyKey,
    ]);

    // The incoming batch itself was not mutated by replay deduplication.
    expect(incoming).toHaveLength(7);
    expect(
      incoming.map((envelope) => envelope.idempotencyKey),
    ).toEqual([
      recordedChunk0.idempotencyKey,
      unseenChunk2.idempotencyKey,
      recordedChunk1.idempotencyKey,
      unseenChunk2.idempotencyKey,
      unseenChunk3.idempotencyKey,
      unseenChunk3.idempotencyKey,
      recordedChunk0.idempotencyKey,
    ]);
  });

  test("a fully duplicate replay accepts nothing and records every duplicate", () => {
    const recorded = [
      makeEnvelope("file", 10),
      makeEnvelope("folder", 11),
      makeEnvelope("http_batch", 12),
    ];
    const existingKeySet = new Set(
      recorded.map((envelope) => envelope.idempotencyKey),
    );

    const incoming: NormalizedIngestEnvelope[] = [
      recorded[0]!,
      recorded[0]!,
      recorded[1]!,
      recorded[2]!,
      recorded[1]!,
    ];

    const result = deduplicateBatchReplay(existingKeySet, incoming);

    expect(result.accepted).toEqual([]);
    assertUniqueAccepted(result, existingKeySet);
    assertEveryDuplicateSkipped(result, [
      recorded[0]!.idempotencyKey,
      recorded[1]!.idempotencyKey,
      recorded[2]!.idempotencyKey,
    ]);
  });

  test("in-batch duplicates of unseen chunks are skipped even with no prior keys", () => {
    const unseenChunk0 = makeEnvelope("file", 20);
    const unseenChunk1 = makeEnvelope("http_batch", 21);

    const incoming: NormalizedIngestEnvelope[] = [
      unseenChunk0,
      unseenChunk0,
      unseenChunk1,
      unseenChunk0,
      unseenChunk1,
    ];

    const result = deduplicateBatchReplay([], incoming);

    expect(result.accepted).toHaveLength(2);
    expect(result.accepted.map((envelope) => envelope.idempotencyKey)).toEqual(
      expect.arrayContaining([
        unseenChunk0.idempotencyKey,
        unseenChunk1.idempotencyKey,
      ]),
    );
    assertUniqueAccepted(result, new Set());
    assertEveryDuplicateSkipped(result, [
      unseenChunk0.idempotencyKey,
      unseenChunk1.idempotencyKey,
    ]);
  });

  test("replaying the accepted output again accepts nothing", () => {
    const recordedChunk = makeEnvelope("file", 30);
    const unseenChunkA = makeEnvelope("folder", 31);
    const unseenChunkB = makeEnvelope("http_batch", 32);

    const first = deduplicateBatchReplay(
      [recordedChunk.idempotencyKey],
      [recordedChunk, unseenChunkA, unseenChunkA, unseenChunkB],
    );

    expect(first.accepted).toHaveLength(2);
    expect(first.duplicateCount).toBeGreaterThanOrEqual(2);

    const allKeysAfterFirst = new Set([
      recordedChunk.idempotencyKey,
      ...first.accepted.map((envelope) => envelope.idempotencyKey),
    ]);
    const second = deduplicateBatchReplay(allKeysAfterFirst, [
      unseenChunkA,
      unseenChunkB,
      recordedChunk,
      unseenChunkA,
    ]);

    expect(second.accepted).toEqual([]);
    expect(second.duplicateCount).toBeGreaterThanOrEqual(2);
    expect(second.skippedDuplicateKeys).toContain(unseenChunkA.idempotencyKey);
    expect(second.skippedDuplicateKeys).toContain(unseenChunkB.idempotencyKey);
    expect(second.skippedDuplicateKeys).toContain(recordedChunk.idempotencyKey);
  });
});
