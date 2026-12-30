import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { CortexEngine, generateKeypair, type Embedder } from "../src/index.ts";
import {
  float32ToBytes,
  int8ToBytes,
  quantizeBinary,
  quantizeInt8,
  uint32ToBytes,
} from "../src/embedder.ts";
import { scopedVectorSlabBytes } from "../src/p61-shortlist-batch.ts";

const DIM = 64;
const QUERY_TEXT = "zephyr quartz nebula";
const NOW = 1_760_000_000_000;
const MAX_SNAPSHOT_ROWS = 4_096;
const MAX_SNAPSHOT_BYTES = 64 * 1024 * 1024;
const SMALL_ROWS = 32;

const QUERY_VECTOR = (() => {
  const v = new Float32Array(DIM);
  v[0] = 1;
  v[1] = 0.25;
  v[2] = -0.125;
  v[3] = 0.5;
  for (let i = 4; i < DIM; i += 1) v[i] = (((i * 37) % 11) - 5) / 100;
  return v;
})();

const liveEngines: CortexEngine[] = [];
const tempDirs: string[] = [];

afterEach(() => {
  while (liveEngines.length > 0) {
    try {
      liveEngines.pop()?.close();
    } catch {
      // already closed
    }
  }
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop() as string, { recursive: true, force: true });
  }
});

function tempDbPath(label: string): string {
  const dir = mkdtempSync(join(tmpdir(), `cortex-p106-21-${label}-`));
  tempDirs.push(dir);
  return join(dir, "store.sqlite");
}

function makeEmbedder(id: string): Embedder {
  return {
    id,
    dim: DIM,
    minCosine: 0,
    async embed() {
      return new Float32Array(QUERY_VECTOR);
    },
    async embedBatch(texts: string[]) {
      return texts.map(() => new Float32Array(QUERY_VECTOR));
    },
  };
}

function rowVector(scopeOrdinal: number, rowIndex: number): Float32Array {
  if (rowIndex === 0) return new Float32Array(QUERY_VECTOR);
  const vector = new Float32Array(DIM);
  let seed =
    (Math.imul(scopeOrdinal + 1, 0x9e3779b1) +
      Math.imul(rowIndex + 1, 0x85ebca6b)) >>>
    0;
  for (let i = 0; i < DIM; i += 1) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    vector[i] = seed / 0xffffffff - 0.5;
  }
  return vector;
}

function blobs(vector: Float32Array) {
  return {
    binary: uint32ToBytes(quantizeBinary(vector)),
    int8: int8ToBytes(quantizeInt8(vector)),
    float: float32ToBytes(vector),
  };
}

function openEngine(
  dbPath: string,
  embedder: Embedder,
  maxVectorSlabBytes?: number,
): CortexEngine {
  const options: Record<string, unknown> = { dbPath, embedder };
  if (maxVectorSlabBytes !== undefined) {
    options.maxVectorSlabBytes = maxVectorSlabBytes;
  }
  const engine = new CortexEngine(options as never);
  liveEngines.push(engine);
  return engine;
}

interface ScopeSpec {
  scopeId: string;
  rows: number;
}

function seedScopes(
  dbPath: string,
  embedder: Embedder,
  specs: readonly ScopeSpec[],
  maxVectorSlabBytes?: number,
): CortexEngine {
  const engine = openEngine(dbPath, embedder, maxVectorSlabBytes);
  const signer = generateKeypair("human:p106-21-seed", "human");
  engine.registerPrincipal(signer);
  for (const spec of specs) {
    engine.createScope(
      { id: spec.scopeId, name: spec.scopeId, kind: "private" },
      signer,
    );
  }
  const evidenceStmt = engine.db.prepare(`
    INSERT INTO evidence
      (id, scope_id, content, content_hash, source_uri, source_class,
       recorded_by, asserted_by, retrieved_at, recorded_at, status,
       integrity, embedder_id, dim, crypto_shred, signature, seq)
    VALUES
      (?, ?, ?, ?, ?, 'seed', ?, ?, ?, ?, 'active',
       'verified_internal', ?, ?, 0, 'sig', ?)
  `);
  const vectorStmt = engine.db.prepare(`
    INSERT INTO vectors
      (owner_id, owner_type, scope_id, embedder_id, dim, binary, int8, float)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `);
  let seq = 1;
  engine.db.transaction(() => {
    for (let scopeOrdinal = 0; scopeOrdinal < specs.length; scopeOrdinal += 1) {
      const spec = specs[scopeOrdinal] as ScopeSpec;
      for (let row = 0; row < spec.rows; row += 1) {
        const id = `${spec.scopeId}#row-${String(row).padStart(5, "0")}`;
        const vector = rowVector(scopeOrdinal, row);
        const b = blobs(vector);
        evidenceStmt.run(
          id,
          spec.scopeId,
          `archive ledger entry ${row}`,
          `hash_${id}`,
          `doc://${id}`,
          signer.principalId,
          signer.principalId,
          NOW,
          NOW,
          embedder.id,
          DIM,
          seq,
        );
        vectorStmt.run(
          id,
          "evidence",
          spec.scopeId,
          embedder.id,
          DIM,
          b.binary,
          b.int8,
          b.float,
        );
        seq += 1;
      }
    }
  });
  return engine;
}

interface RecallReference {
  status: string;
  ids: string[];
  scores: number[];
  bestScore: number;
}

function referenceOf(response: {
  status: string;
  items: Array<{ id: string; score: number }>;
  stats: { vector?: { bestScore?: number } };
}): RecallReference {
  return {
    status: response.status,
    ids: response.items.map((item) => item.id),
    scores: response.items.map((item) => item.score),
    bestScore: response.stats.vector?.bestScore ?? 0,
  };
}

async function coldReferences(
  dbPath: string,
  embedder: Embedder,
  scopeIds: readonly string[],
): Promise<Map<string, RecallReference>> {
  const options: Record<string, unknown> = {
    dbPath,
    embedder,
    maxVectorSlabBytes: MAX_SNAPSHOT_BYTES,
  };
  const cold = new CortexEngine(options as never);
  try {
    const refs = new Map<string, RecallReference>();
    for (const scopeId of scopeIds) {
      const response = await cold.recall({
        scopeId,
        query: QUERY_TEXT,
        k: 5,
      });
      refs.set(scopeId, referenceOf(response as never));
    }
    return refs;
  } finally {
    cold.close();
  }
}

function expectRecallParity(
  actual: unknown,
  reference: RecallReference | undefined,
  label: string,
): RecallReference {
  expect(reference, `${label}: cold reference exists`).toBeDefined();
  const got = referenceOf(actual as never);
  const ref = reference as RecallReference;
  expect(got.status, `${label}: status`).toBe("ok");
  expect(got.status, `${label}: status matches cold reference`).toBe(ref.status);
  expect(got.ids.length, `${label}: non-empty hits`).toBeGreaterThan(0);
  expect(got.ids, `${label}: exact item order`).toEqual(ref.ids);
  for (let i = 0; i < ref.scores.length; i += 1) {
    expect(
      Math.abs((got.scores[i] as number) - (ref.scores[i] as number)),
      `${label}: score error at rank ${i}`,
    ).toBeLessThanOrEqual(1e-6);
  }
  expect(
    Math.abs(got.bestScore - ref.bestScore),
    `${label}: best vector score`,
  ).toBeLessThanOrEqual(1e-6);
  return got;
}

function snapshotIndexFromValue(value: unknown): Record<string, unknown> | undefined {
  if (value === null || typeof value !== "object") return undefined;
  const record = value as Record<string, unknown>;
  if (record.flatSlabs instanceof Map || record.buckets instanceof Map) {
    return record;
  }
  if (record.index !== undefined) return snapshotIndexFromValue(record.index);
  if (record.value !== undefined) return snapshotIndexFromValue(record.value);
  return undefined;
}

function snapshotCache(engine: CortexEngine): Map<string, unknown> {
  const anyEngine = engine as unknown as Record<string, unknown>;
  if (anyEngine.scopedVectorSnapshotCache instanceof Map) {
    return anyEngine.scopedVectorSnapshotCache as Map<string, unknown>;
  }
  for (const key of Object.keys(anyEngine)) {
    if (!/snapshot/i.test(key) || !/cache/i.test(key)) continue;
    const candidate = anyEngine[key];
    if (candidate instanceof Map) return candidate as Map<string, unknown>;
  }
  for (const key of Object.keys(anyEngine)) {
    const candidate = anyEngine[key];
    if (!(candidate instanceof Map) || candidate.size === 0) continue;
    for (const value of candidate.values()) {
      if (snapshotIndexFromValue(value) !== undefined) {
        return candidate as Map<string, unknown>;
      }
    }
  }
  throw new Error("p106-21: scoped vector snapshot cache not found");
}

function cachedSnapshotIndex(
  engine: CortexEngine,
  scopeId: string,
): Record<string, unknown> | undefined {
  for (const [key, value] of snapshotCache(engine)) {
    const index = snapshotIndexFromValue(value);
    if (index === undefined) continue;
    const flat = index.flatSlabs;
    if (flat instanceof Map && flat.has(scopeId)) return index;
    const buckets = index.buckets;
    if (buckets instanceof Map && buckets.has(scopeId)) return index;
    if (String(key).split("\u0000")[0] === scopeId) return index;
  }
  return undefined;
}

function cachedScopes(engine: CortexEngine): string[] {
  const scopes = new Set<string>();
  for (const [key, value] of snapshotCache(engine)) {
    const index = snapshotIndexFromValue(value);
    let found = false;
    const flat = index?.flatSlabs;
    if (flat instanceof Map) {
      for (const slab of flat.values()) {
        const slabScope = (slab as Record<string, unknown>).scopeId;
        if (typeof slabScope === "string") scopes.add(slabScope);
        found = true;
      }
    }
    const buckets = index?.buckets;
    if (buckets instanceof Map) {
      for (const scopeId of buckets.keys()) {
        if (typeof scopeId === "string") scopes.add(scopeId);
      }
      found = true;
    }
    if (!found) {
      const prefix = String(key).split("\u0000")[0];
      if (prefix) scopes.add(prefix);
    }
  }
  return [...scopes].sort();
}

function expectCachedScopes(engine: CortexEngine, expected: readonly string[]): void {
  expect(cachedScopes(engine)).toEqual([...expected].sort());
}

function typedBufferBytes(scopeIndex: Record<string, unknown>, scopeId?: string): number {
  const buffers = new Set<object>();
  const collect = (slab: Record<string, unknown>) => {
    for (const field of ["vectorSlab", "binarySlab", "normSqs", "itemTypes"]) {
      const view = slab[field];
      if (view === null || typeof view !== "object") continue;
      const buffer = (view as { buffer?: unknown }).buffer;
      if (buffer !== null && typeof buffer === "object") buffers.add(buffer);
    }
  };
  const flat = scopeIndex.flatSlabs;
  if (flat instanceof Map) {
    for (const slab of flat.values()) {
      if (
        scopeId !== undefined &&
        (slab as Record<string, unknown>).scopeId !== scopeId
      ) {
        continue;
      }
      collect(slab as Record<string, unknown>);
    }
  }
  const buckets = scopeIndex.buckets;
  if (buckets instanceof Map) {
    for (const entries of buckets.values()) {
      if (!Array.isArray(entries)) continue;
      for (const entry of entries) {
        const record = entry as Record<string, unknown>;
        if (scopeId !== undefined && record.scopeId !== scopeId) continue;
        collect(record);
      }
    }
  }
  let total = 0;
  for (const buffer of buffers) {
    const byteLength = (buffer as { byteLength?: unknown }).byteLength;
    if (typeof byteLength === "number" && Number.isFinite(byteLength)) {
      total += byteLength;
    }
  }
  return total;
}

function measuredSnapshotBytes(engine: CortexEngine): number {
  const buffers = new Set<object>();
  for (const [, value] of snapshotCache(engine)) {
    const index = snapshotIndexFromValue(value);
    if (index === undefined) continue;
    const flat = index.flatSlabs;
    if (flat instanceof Map) {
      for (const slab of flat.values()) {
        for (const field of ["vectorSlab", "binarySlab", "normSqs", "itemTypes"]) {
          const view = (slab as Record<string, unknown>)[field];
          if (view === null || typeof view !== "object") continue;
          const buffer = (view as { buffer?: unknown }).buffer;
          if (buffer !== null && typeof buffer === "object") buffers.add(buffer);
        }
      }
    }
  }
  let total = 0;
  for (const buffer of buffers) {
    const byteLength = (buffer as { byteLength?: unknown }).byteLength;
    if (typeof byteLength === "number" && Number.isFinite(byteLength)) {
      total += byteLength;
    }
  }
  return total;
}

function measuredScopeBytes(engine: CortexEngine, scopeId: string): number {
  let total = 0;
  for (const [, value] of snapshotCache(engine)) {
    const index = snapshotIndexFromValue(value);
    if (index === undefined) continue;
    total += typedBufferBytes(index, scopeId);
  }
  return total;
}

function extractReservedNumber(value: unknown, depth = 0): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (value === null || typeof value !== "object" || depth > 2) return undefined;
  const record = value as Record<string, unknown>;
  for (const field of [
    "reservedBytes",
    "reserved",
    "bytesReserved",
    "usedBytes",
    "currentBytes",
    "allocatedBytes",
    "activeBytes",
    "committedBytes",
  ]) {
    const candidate = record[field];
    if (typeof candidate === "number" && Number.isFinite(candidate)) return candidate;
    if (typeof candidate === "function") {
      try {
        const result = (candidate as () => unknown).call(value);
        if (typeof result === "number" && Number.isFinite(result)) return result;
      } catch {
        // ignore probing failures
      }
    }
  }
  return undefined;
}

function probeReservedBytes(engine: CortexEngine): number | undefined {
  const anyEngine = engine as unknown as Record<string, unknown>;
  for (const name of [
    "vectorSlabReservedBytes",
    "vectorMemoryReservedBytes",
    "getVectorSlabReservedBytes",
    "getVectorMemoryReservedBytes",
    "vectorSlabStats",
    "vectorMemoryStats",
    "getVectorSlabStats",
    "getVectorMemoryStats",
    "vectorMemory",
  ]) {
    const candidate = anyEngine[name];
    if (typeof candidate === "function") {
      try {
        const result = extractReservedNumber(
          (candidate as () => unknown).call(engine),
        );
        if (result !== undefined) return result;
      } catch {
        // ignore probing failures
      }
    } else if (candidate !== undefined) {
      const result = extractReservedNumber(candidate);
      if (result !== undefined) return result;
    }
  }
  for (const key of Object.keys(anyEngine)) {
    if (!/vector/i.test(key)) continue;
    if (!/(budget|reserv|memory|slab|stats|meter|cap)/i.test(key)) continue;
    const result = extractReservedNumber(anyEngine[key]);
    if (result !== undefined) return result;
  }
  return undefined;
}

function expectReservationWithinCap(engine: CortexEngine, cap: number): void {
  const measured = measuredSnapshotBytes(engine);
  expect(measured).toBeGreaterThan(0);
  expect(measured).toBeLessThanOrEqual(cap);
  const reported = probeReservedBytes(engine);
  if (reported !== undefined) {
    expect(reported).toBeGreaterThan(0);
    expect(reported).toBeLessThanOrEqual(cap);
  }
}

describe("p106-21 positive: aggregate vector slab memory cap", () => {
  test("exact-cap maxVectorSlabBytes builds and caches scopes with reservation <= cap and evicts before allocating another", async () => {
    const dbPath = tempDbPath("exact-cap");
    const embedder = makeEmbedder("test:p106-21-exact@64");
    const scopeA = "scope:p106-21:a";
    const scopeB = "scope:p106-21:b";
    const slabBytes = scopedVectorSlabBytes(DIM, SMALL_ROWS);
    expect(slabBytes).toBeGreaterThan(0);

    const warm = seedScopes(
      dbPath,
      embedder,
      [
        { scopeId: scopeA, rows: SMALL_ROWS },
        { scopeId: scopeB, rows: SMALL_ROWS },
      ],
      slabBytes,
    );
    const refs = await coldReferences(dbPath, embedder, [scopeA, scopeB]);

    expectCachedScopes(warm, []);
    expect(measuredSnapshotBytes(warm)).toBe(0);

    const a1 = await warm.recall({ scopeId: scopeA, query: QUERY_TEXT, k: 5 });
    const refA = expectRecallParity(a1, refs.get(scopeA), "exact-cap scope A");
    expectCachedScopes(warm, [scopeA]);
    expect(cachedSnapshotIndex(warm, scopeA)?.size).toBe(SMALL_ROWS);
    expectReservationWithinCap(warm, slabBytes);
    expect(refA.ids[0]).toBe(`${scopeA}#row-00000`);
    expect(a1.stats.vector?.bestScore ?? 0).toBeCloseTo(1, 6);
    expect(measuredScopeBytes(warm, scopeA)).toBeLessThanOrEqual(slabBytes);

    const beforeRepeat = measuredSnapshotBytes(warm);
    const a2 = await warm.recall({ scopeId: scopeA, query: QUERY_TEXT, k: 5 });
    expectRecallParity(a2, refs.get(scopeA), "exact-cap scope A repeat");
    expect(measuredSnapshotBytes(warm)).toBe(beforeRepeat);
    expectCachedScopes(warm, [scopeA]);

    const b1 = await warm.recall({ scopeId: scopeB, query: QUERY_TEXT, k: 5 });
    const refB = expectRecallParity(b1, refs.get(scopeB), "exact-cap scope B after eviction");
    expectCachedScopes(warm, [scopeB]);
    expect(cachedSnapshotIndex(warm, scopeA)).toBeUndefined();
    expect(cachedSnapshotIndex(warm, scopeB)?.size).toBe(SMALL_ROWS);
    expectReservationWithinCap(warm, slabBytes);
    expect(refB.ids[0]).toBe(`${scopeB}#row-00000`);
    expect(b1.stats.vector?.bestScore ?? 0).toBeCloseTo(1, 6);

    const a3 = await warm.recall({ scopeId: scopeA, query: QUERY_TEXT, k: 5 });
    expectRecallParity(a3, refs.get(scopeA), "exact-cap scope A rebuild");
    expectCachedScopes(warm, [scopeA]);
    expect(cachedSnapshotIndex(warm, scopeB)).toBeUndefined();
    expectReservationWithinCap(warm, slabBytes);
  });

  test("deterministic LRU eviction frees cold scopes before allocating new ones and retains parity", async () => {
    const dbPath = tempDbPath("lru");
    const embedder = makeEmbedder("test:p106-21-lru@64");
    const scopeA = "scope:p106-21:lru-a";
    const scopeB = "scope:p106-21:lru-b";
    const scopeC = "scope:p106-21:lru-c";
    const slabBytes = scopedVectorSlabBytes(DIM, SMALL_ROWS);
    const cap = 2 * slabBytes;

    const warm = seedScopes(
      dbPath,
      embedder,
      [
        { scopeId: scopeA, rows: SMALL_ROWS },
        { scopeId: scopeB, rows: SMALL_ROWS },
        { scopeId: scopeC, rows: SMALL_ROWS },
      ],
      cap,
    );
    const refs = await coldReferences(dbPath, embedder, [scopeA, scopeB, scopeC]);

    await warm.recall({ scopeId: scopeA, query: QUERY_TEXT, k: 5 });
    expectCachedScopes(warm, [scopeA]);

    const b1 = await warm.recall({ scopeId: scopeB, query: QUERY_TEXT, k: 5 });
    expectRecallParity(b1, refs.get(scopeB), "LRU initial scope B");
    expectCachedScopes(warm, [scopeA, scopeB]);
    expectReservationWithinCap(warm, cap);

    // Touch A so B becomes the least-recently-used cached scope.
    const aTouch = await warm.recall({ scopeId: scopeA, query: QUERY_TEXT, k: 5 });
    expectRecallParity(aTouch, refs.get(scopeA), "LRU touch scope A");
    expectCachedScopes(warm, [scopeA, scopeB]);
    expectReservationWithinCap(warm, cap);

    // Adding C must evict cold B, keeping touched A, without exceeding cap.
    const c1 = await warm.recall({ scopeId: scopeC, query: QUERY_TEXT, k: 5 });
    expectRecallParity(c1, refs.get(scopeC), "LRU scope C evicts B");
    expectCachedScopes(warm, [scopeA, scopeC]);
    expect(cachedSnapshotIndex(warm, scopeB)).toBeUndefined();
    expectReservationWithinCap(warm, cap);

    // Touch C, then rebuilding B must evict now-cold A and keep C.
    const cTouch = await warm.recall({ scopeId: scopeC, query: QUERY_TEXT, k: 5 });
    expectRecallParity(cTouch, refs.get(scopeC), "LRU touch scope C");
    expectCachedScopes(warm, [scopeA, scopeC]);

    const b2 = await warm.recall({ scopeId: scopeB, query: QUERY_TEXT, k: 5 });
    expectRecallParity(b2, refs.get(scopeB), "LRU rebuild B evicts A");
    expectCachedScopes(warm, [scopeB, scopeC]);
    expect(cachedSnapshotIndex(warm, scopeA)).toBeUndefined();
    expectReservationWithinCap(warm, cap);

    // Rebuilding A next must evict C (the LRU of {B, C}) and stay deterministic.
    const a2 = await warm.recall({ scopeId: scopeA, query: QUERY_TEXT, k: 5 });
    expectRecallParity(a2, refs.get(scopeA), "LRU rebuild A evicts C");
    expectCachedScopes(warm, [scopeA, scopeB]);
    expect(cachedSnapshotIndex(warm, scopeC)).toBeUndefined();
    expectReservationWithinCap(warm, cap);
  });

  test(
    "4,095 and 4,096 snapshot rows stay within per-snapshot caps with exact recall parity",
    async () => {
      const dbPath = tempDbPath("row-caps");
      const embedder = makeEmbedder("test:p106-21-rows@64");
      const rows4095 = 4_095;
      const rows4096 = 4_096;
      const scope4095 = "scope:p106-21:rows-4095";
      const scope4096 = "scope:p106-21:rows-4096";
      expect(rows4095).toBeLessThanOrEqual(MAX_SNAPSHOT_ROWS);
      expect(rows4096).toBeLessThanOrEqual(MAX_SNAPSHOT_ROWS);
      expect(scopedVectorSlabBytes(DIM, rows4095)).toBeLessThanOrEqual(
        MAX_SNAPSHOT_BYTES,
      );
      expect(scopedVectorSlabBytes(DIM, rows4096)).toBeLessThanOrEqual(
        MAX_SNAPSHOT_BYTES,
      );

      const warm = seedScopes(
        dbPath,
        embedder,
        [
          { scopeId: scope4095, rows: rows4095 },
          { scopeId: scope4096, rows: rows4096 },
        ],
        MAX_SNAPSHOT_BYTES,
      );
      const refs = await coldReferences(dbPath, embedder, [scope4095, scope4096]);

      for (const [scopeId, rows] of [
        [scope4095, rows4095],
        [scope4096, rows4096],
      ] as const) {
        const response = await warm.recall({
          scopeId,
          query: QUERY_TEXT,
          k: 8,
        });
        const ref = expectRecallParity(
          response,
          refs.get(scopeId),
          `row-cap ${scopeId}`,
        );
        expect(ref.ids[0]).toBe(`${scopeId}#row-00000`);
        expect(response.stats.vector?.bestScore ?? 0).toBeCloseTo(1, 6);
        const snapshot = cachedSnapshotIndex(warm, scopeId);
        expect(snapshot?.size).toBe(rows);
        const scopeBytes = measuredScopeBytes(warm, scopeId);
        expect(scopeBytes).toBeGreaterThan(0);
        expect(scopeBytes).toBeLessThanOrEqual(MAX_SNAPSHOT_BYTES);
        expect(scopeBytes).toBeLessThanOrEqual(
          scopedVectorSlabBytes(DIM, rows),
        );
      }

      expectCachedScopes(warm, [scope4095, scope4096]);
      expectReservationWithinCap(warm, MAX_SNAPSHOT_BYTES);
    },
    60_000,
  );
});
