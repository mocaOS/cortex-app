import { describe, expect, test } from "bun:test";
import {
  bytesToFloat32,
  float32ToBytes,
  quantizeBinary,
  quantizeInt8,
} from "../src/embedder.ts";
import {
  VECTOR_CHURN_DEFAULT_MAX_DELTA_ROWS,
  VectorChurnTracker,
} from "../src/p97-vector-delta.ts";
import {
  InMemoryVectorIndex,
  type VectorIndexRow,
  type VectorIndexSearchResult,
} from "../src/vector-index.ts";

const SCOPE = "scope:p106-18-replay";
const EMBEDDER = "p106-18:embed@64";
const DIM = 64;
const EPOCH = "epoch-p106-18-1";
const WRITER_ID = "engine-writer-b";
const READER_ID = "engine-warm-reader-a";
const COLD_ID = "engine-cold-reference";
const BASE_ROWS = 64;
const BATCH_SIZES = [1, 511, 512] as const;
const TOTAL_DELTA_ROWS = BATCH_SIZES.reduce((sum, n) => sum + n, 0);
const TOTAL_ROWS = BASE_ROWS + TOTAL_DELTA_ROWS;
const TOP_K = 12;
const SHORTLIST_K = 64;

interface AuthoritativeEntry {
  ownerId: string;
  vector: Float32Array;
}

function keyFor(itemType: string, itemId: string): string {
  return `${itemType}:${itemId}`;
}

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function makeVector(rand: () => number, ordinal: number): Float32Array {
  const vector = new Float32Array(DIM);
  for (let i = 0; i < DIM; i += 1) {
    vector[i] = rand() * 2 - 1;
  }
  const bumpIndex = ordinal % DIM;
  vector[bumpIndex] = (vector[bumpIndex] as number) + 0.75 + (ordinal % 13) * 0.03;
  return vector;
}

function toRow(entry: AuthoritativeEntry, vector: Float32Array = entry.vector): VectorIndexRow {
  return {
    ownerId: entry.ownerId,
    ownerType: "evidence",
    scopeId: SCOPE,
    embedderId: EMBEDDER,
    dim: DIM,
    binary: quantizeBinary(vector),
    int8: quantizeInt8(vector),
  };
}

describe("p106-18 cross-process incremental vector replay parity", () => {
  test("warm reader replays 1, 511 and 512 contiguous committed mutations incrementally and matches a cold reference engine", () => {
    expect(VECTOR_CHURN_DEFAULT_MAX_DELTA_ROWS).toBe(512);

    const rand = mulberry32(0x9e3779b9);
    let ordinal = 0;
    const makeEntry = (ownerId: string): AuthoritativeEntry => {
      const vector = makeVector(rand, ordinal);
      ordinal += 1;
      return { ownerId, vector };
    };

    const baselineEntries = Array.from({ length: BASE_ROWS }, (_, i) =>
      makeEntry(`base-${String(i).padStart(4, "0")}`),
    );
    const batchEntries = BATCH_SIZES.map((size, batchIndex) =>
      Array.from({ length: size }, (_, i) =>
        makeEntry(`b${batchIndex}-${String(i).padStart(4, "0")}`),
      ),
    );

    // Authoritative committed store shared across engines (stands in for the
    // SQLite committed rows); each engine owns an independent index + tracker.
    const authoritative: AuthoritativeEntry[] = [];
    const exactById = new Map<string, Float32Array>();
    const writerIndex = new InMemoryVectorIndex();
    const warmIndex = new InMemoryVectorIndex();

    const commitToAuthority = (entry: AuthoritativeEntry): void => {
      authoritative.push(entry);
      exactById.set(keyFor("evidence", entry.ownerId), entry.vector);
    };
    for (const entry of baselineEntries) {
      commitToAuthority(entry);
      writerIndex.upsert(toRow(entry));
      warmIndex.upsert(toRow(entry));
    }

    const writerTracker = new VectorChurnTracker({ processId: WRITER_ID });
    const warmTracker = new VectorChurnTracker({ processId: READER_ID });
    expect(warmTracker.maxDeltaRows).toBe(512);

    const writerBaseline = writerTracker.observeCommittedHead(SCOPE, {
      epoch: EPOCH,
      committedRows: BASE_ROWS,
      writerId: WRITER_ID,
    });
    expect(writerBaseline).toMatchObject({
      scopeId: SCOPE,
      mode: "full_rebuild",
      replayEligible: false,
      deltaRows: null,
      reason: "initial_load",
    });

    const warmBaseline = warmTracker.observeCommittedHead(SCOPE, {
      epoch: EPOCH,
      committedRows: BASE_ROWS,
      writerId: WRITER_ID,
    });
    expect(warmBaseline).toMatchObject({
      scopeId: SCOPE,
      mode: "full_rebuild",
      replayEligible: false,
      deltaRows: null,
      reason: "initial_load",
    });
    const warmFullReloadsAfterWarmup = warmBaseline.telemetry.fullReloads;
    expect(warmFullReloadsAfterWarmup).toBe(1);
    expect(warmBaseline.telemetry).toEqual({
      scopeId: SCOPE,
      fullReloads: 1,
      incrementalUpdates: 0,
      pagesRead: 0,
      externalEpochChanges: 0,
    });

    let committedRows = BASE_ROWS;
    let pagesTotal = 0;
    const replayedDecisions: Array<{ mode: string; deltaRows: number | null; reason: string }> = [];

    for (let batchIndex = 0; batchIndex < batchEntries.length; batchIndex += 1) {
      const entries = batchEntries[batchIndex] as AuthoritativeEntry[];
      const size = entries.length;
      const expectedCommittedRows = committedRows + size;
      for (const entry of entries) {
        commitToAuthority(entry);
        writerIndex.upsert(toRow(entry));
      }
      committedRows = expectedCommittedRows;

      const pagesRead = Math.max(1, Math.ceil(size / 64));
      pagesTotal += pagesRead;

      // Writer engine (process B) commits a contiguous compatible mutation batch.
      const writerDecision = writerTracker.recordCommittedChange({
        scopeId: SCOPE,
        writerId: WRITER_ID,
        epoch: EPOCH,
        deltaRows: size,
        pagesRead,
      });
      expect(writerDecision).toMatchObject({
        scopeId: SCOPE,
        mode: "incremental",
        replayEligible: true,
        deltaRows: size,
        reason: "delta_within_bound",
      });
      expect(writerDecision.telemetry.fullReloads).toBe(writerBaseline.telemetry.fullReloads);
      expect(writerDecision.telemetry.incrementalUpdates).toBe(batchIndex + 1);
      expect(writerDecision.telemetry.externalEpochChanges).toBe(0);

      // Warm reader (process A) observes the new committed head in the same
      // epoch; 1, 511 and 512 rows are all inside the 512-row replay window.
      const warmDecision = warmTracker.observeCommittedHead(SCOPE, {
        epoch: EPOCH,
        committedRows,
        writerId: WRITER_ID,
      });
      expect(warmDecision).toMatchObject({
        scopeId: SCOPE,
        mode: "incremental",
        replayEligible: true,
        deltaRows: size,
        reason: "delta_within_bound",
      });
      expect(warmDecision.telemetry.fullReloads).toBe(warmFullReloadsAfterWarmup);
      expect(warmDecision.telemetry.incrementalUpdates).toBe(batchIndex + 1);
      expect(warmDecision.telemetry.externalEpochChanges).toBe(0);

      // Warm reader applies ONLY the delta rows, never clearing/rebuilding scope.
      for (const entry of entries) {
        warmIndex.upsert(toRow(entry));
      }
      const warmTelemetry = warmTracker.recordPagesRead(SCOPE, pagesRead);
      expect(warmTelemetry.pagesRead).toBe(pagesTotal);
      expect(warmTelemetry.fullReloads).toBe(warmFullReloadsAfterWarmup);
      expect(warmIndex.size(SCOPE, EMBEDDER)).toBe(committedRows);

      replayedDecisions.push({
        mode: warmDecision.mode,
        deltaRows: warmDecision.deltaRows,
        reason: warmDecision.reason,
      });
    }

    expect(TOTAL_DELTA_ROWS).toBe(1024);
    expect(committedRows).toBe(TOTAL_ROWS);
    expect(replayedDecisions).toEqual([
      { mode: "incremental", deltaRows: 1, reason: "delta_within_bound" },
      { mode: "incremental", deltaRows: 511, reason: "delta_within_bound" },
      { mode: "incremental", deltaRows: 512, reason: "delta_within_bound" },
    ]);
    expect(replayedDecisions.filter((decision) => decision.mode !== "incremental")).toEqual([]);
    expect(warmTracker.canReplayDelta(512)).toBe(true);
    expect(warmTracker.canReplayDelta(513)).toBe(false);
    expect(warmTracker.telemetry(SCOPE)).toEqual({
      scopeId: SCOPE,
      fullReloads: warmFullReloadsAfterWarmup,
      incrementalUpdates: 3,
      pagesRead: pagesTotal,
      externalEpochChanges: 0,
    });

    // Freshly reopened cold reference engine: new index built from the full
    // authoritative committed log, with vectors round-tripped through bytes.
    const coldIndex = new InMemoryVectorIndex();
    const coldExact = new Map<string, Float32Array>();
    for (const entry of authoritative) {
      const reopenedVector = bytesToFloat32(float32ToBytes(entry.vector));
      coldExact.set(keyFor("evidence", entry.ownerId), reopenedVector);
      coldIndex.upsert(toRow(entry, reopenedVector));
    }
    const coldTracker = new VectorChurnTracker({ processId: COLD_ID });
    const coldStart = coldTracker.observeCommittedHead(SCOPE, {
      epoch: EPOCH,
      committedRows: TOTAL_ROWS,
      writerId: WRITER_ID,
    });
    expect(coldStart).toMatchObject({
      scopeId: SCOPE,
      mode: "full_rebuild",
      replayEligible: false,
      deltaRows: null,
      reason: "initial_load",
    });
    expect(warmIndex.size(SCOPE, EMBEDDER)).toBe(TOTAL_ROWS);
    expect(coldIndex.size(SCOPE, EMBEDDER)).toBe(TOTAL_ROWS);
    expect(warmIndex.stats()).toEqual(coldIndex.stats());

    const searchFor = (
      index: InMemoryVectorIndex,
      exactMap: Map<string, Float32Array>,
      vector: Float32Array,
      fullExact: boolean,
    ): { result: VectorIndexSearchResult; exactScored: number } => {
      let exactScored = 0;
      const result = index.search({
        scopeId: SCOPE,
        embedderId: EMBEDDER,
        dim: DIM,
        vector,
        topK: TOP_K,
        shortlistK: SHORTLIST_K,
        minCosine: -2,
        exactThreshold: fullExact ? TOTAL_ROWS : 0,
        exactVectors: (candidates) => {
          const resolved = new Map<string, Float32Array>();
          for (const candidate of candidates) {
            const key = keyFor(candidate.itemType, candidate.itemId);
            const exact = exactMap.get(key);
            if (exact) {
              resolved.set(key, exact);
              exactScored += 1;
            }
          }
          return resolved;
        },
      });
      return { result, exactScored };
    };

    const assertParity = (
      queryVector: Float32Array,
      fullExact: boolean,
      label: string,
    ): VectorIndexSearchResult => {
      const warmSearch = searchFor(warmIndex, exactById, queryVector, fullExact);
      const coldSearch = searchFor(coldIndex, coldExact, queryVector, fullExact);
      const warm = warmSearch.result;
      const cold = coldSearch.result;

      expect(warm.scanned, label).toBe(TOTAL_ROWS);
      expect(cold.scanned, label).toBe(TOTAL_ROWS);
      expect(warm.shortlisted, label).toBe(cold.shortlisted);
      expect(warm.hits.length, label).toBeGreaterThan(0);
      expect(warm.hits.length, label).toBe(cold.hits.length);
      expect(warmSearch.exactScored, label).toBeGreaterThan(0);
      expect(warmSearch.exactScored, label).toBe(coldSearch.exactScored);

      // Exact hit ordering including itemType, itemId and stage-1 distance.
      expect(
        warm.hits.map((hit) => `${hit.itemType}:${hit.itemId}:${hit.distance}`),
        label,
      ).toEqual(cold.hits.map((hit) => `${hit.itemType}:${hit.itemId}:${hit.distance}`));

      for (let i = 0; i < warm.hits.length; i += 1) {
        const warmHit = warm.hits[i] as (typeof warm.hits)[number];
        const coldHit = cold.hits[i] as (typeof cold.hits)[number];
        expect(Math.abs(warmHit.score - coldHit.score), `${label}:score[${i}]`).toBeLessThanOrEqual(1e-6);
      }
      return warm;
    };

    const findByOwner = (ownerId: string): AuthoritativeEntry =>
      authoritative.find((entry) => entry.ownerId === ownerId) as AuthoritativeEntry;

    // Planted queries from each committed mutation batch must be visible to
    // the warm reader as top-1 and parity-equal to the cold reference engine.
    for (const plantedId of ["b0-0000", "b1-0000", "b2-0000"]) {
      const planted = findByOwner(plantedId);
      for (const fullExact of [false, true]) {
        const warm = assertParity(
          new Float32Array(planted.vector),
          fullExact,
          `planted:${plantedId}:${fullExact ? "full-exact" : "shortlist"}`,
        );
        expect(warm.hits[0]?.itemId, plantedId).toBe(plantedId);
      }
    }

    const baselinePlanted = findByOwner("base-0000");
    const baselineWarm = assertParity(
      new Float32Array(baselinePlanted.vector),
      false,
      "planted:base-0000",
    );
    expect(baselineWarm.hits[0]?.itemId).toBe("base-0000");

    const mixedRand = mulberry32(0x12345678);
    const mixedQuery = new Float32Array(DIM);
    for (let i = 0; i < DIM; i += 1) {
      mixedQuery[i] = mixedRand() * 2 - 1;
    }
    assertParity(mixedQuery, false, "mixed:shortlist");
    assertParity(mixedQuery, true, "mixed:full-exact");
  });
});
