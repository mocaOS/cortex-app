/**
 * Wave 106 p106-29 — aggregate vector-slab memory cap negative counterexamples
 * with matched exact-cap recovery controls.
 *
 * Contract under test (doc 28 §3.E, plan slot 106):
 *   - A process aggregate byte ceiling (`maxVectorSlabBytes`) is reserved
 *     BEFORE any flat vector slab allocation, including staging/refresh copies
 *     and pinned old slabs. `reservedSlabBytes <= maxVectorSlabBytes` must
 *     hold at every observable point.
 *   - Refusal or eviction at the ceiling must fall back to the bounded verified
 *     path (`ensureVectorIndexScopeHydrated` binary partitions + SQLite exact
 *     shortlist rescoring), never exceed the ceiling, and never serve stale
 *     slab data.
 *   - Existing per-snapshot cost gates remain intact: 4,095 and 4,096 rows are
 *     within the gate; 4,097 rows MUST trigger the 4,096-row gate even when
 *     the byte budget is large enough for 4,097 rows.
 *
 * Negative counterexamples:
 *   C1  maxVectorSlabBytes = exactBytes - 1 (one byte under the exact slab
 *       requirement) MUST refuse the snapshot slab and take the bounded
 *       verified fallback while `reservedSlabBytes <= maxVectorSlabBytes`.
 *   C2  4,097 rows MUST trigger the 4,096-row per-snapshot gate; 4,095 and
 *       4,096 rows stay within it.
 *   C3  Refreshing a warm snapshot after a raw vector change with an exact-cap
 *       budget must not double-reserve the pinned old slab plus the new copy:
 *       it must release/evict first or take the bounded fallback.
 *
 * Matched recovery controls keep the same fixtures/queries and change only the
 * budget to exactBytes (or 2 * exactBytes for the refresh copy), proving the
 * negative assertions reject only the one-byte-under cap, the 4,097th row, or
 * an unaccounted concurrent copy — not snapshot allocation in general.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { CortexEngine, generateKeypair, type Embedder } from "../src/index.ts";
import {
  cosineFloat32,
  float32ToBytes,
  int8ToBytes,
  quantizeBinary,
  quantizeInt8,
  uint32ToBytes,
} from "../src/embedder.ts";
import { scopedVectorSlabBytes } from "../src/p61-shortlist-batch.ts";

const NOW = 1_760_000_000_000;
const engines: CortexEngine[] = [];
afterEach(() => {
  while (engines.length > 0) {
    try {
      engines.pop()?.close();
    } catch {
      // ignore close errors from a failed fixture
    }
  }
});

function basis(dim: number, index: number): Float32Array {
  const vec = new Float32Array(dim);
  vec[index % dim] = 1;
  return vec;
}

function blobs(vec: Float32Array) {
  return {
    binary: uint32ToBytes(quantizeBinary(vec)),
    int8: int8ToBytes(quantizeInt8(vec)),
    float: float32ToBytes(vec),
  };
}

function makeEmbedder(
  id: string,
  vector: Float32Array | ((text: string) => Float32Array),
  minCosine?: number,
): Embedder {
  const current = typeof vector === "function" ? vector : () => vector;
  return {
    id,
    dim: current("").length,
    ...(minCosine === undefined ? {} : { minCosine }),
    async embed(text: string) {
      return current(text);
    },
    async embedBatch(texts: string[]) {
      return texts.map((text) => current(text));
    },
  };
}

function fixture(scopeId: string, embedder: Embedder, maxVectorSlabBytes: number) {
  const engine = new CortexEngine({
    dbPath: ":memory:",
    embedder,
    maxVectorSlabBytes,
  } as never);
  engines.push(engine);
  const signer = generateKeypair(`human:${scopeId}`, "human");
  engine.registerPrincipal(signer);
  engine.createScope({ id: scopeId, name: scopeId, kind: "private" }, signer);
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
  const updateStmt = engine.db.prepare(
    "UPDATE vectors SET binary = ?, int8 = ?, float = ? WHERE owner_id = ?",
  );
  const insertEvidence = (
    id: string,
    vec: Float32Array,
    seq: number,
    content = "warehouse ledger entry",
  ) => {
    evidenceStmt.run(
      id,
      scopeId,
      content,
      `hash_${id}`,
      `doc://${id}`,
      signer.principalId,
      signer.principalId,
      NOW,
      NOW,
      embedder.id,
      embedder.dim,
      seq,
    );
    const b = blobs(vec);
    vectorStmt.run(id, "evidence", scopeId, embedder.id, vec.length, b.binary, b.int8, b.float);
  };
  const updateVector = (id: string, vec: Float32Array) => {
    const b = blobs(vec);
    updateStmt.run(b.binary, b.int8, b.float, id);
  };
  return { engine, embedder, scopeId, signer, insertEvidence, updateVector };
}

interface SnapshotInternals {
  scopedVectorSnapshotFor(
    scopeId: string,
    embedderId: string,
    dim: number,
  ): { size: number; matchingFlatSlabs(scopes: string[], dim: number): unknown[] } | undefined;
  scopedVectorSnapshotCache: Map<string, unknown>;
}
const internals = (engine: CortexEngine): SnapshotInternals =>
  engine as unknown as SnapshotInternals;

/** Reads a numeric reserved-slab-bytes counter from the engine/stats surface. */
function findReservedNumber(
  value: unknown,
  depth = 0,
  seen = new Set<unknown>(),
): number | undefined {
  if (depth > 4 || value === null || value === undefined) return undefined;
  if (typeof value === "number") return Number.isFinite(value) ? value : undefined;
  if (typeof value !== "object") return undefined;
  if (seen.has(value)) return undefined;
  seen.add(value);
  const record = value as Record<string, unknown>;
  let keys: string[];
  try {
    keys = Object.keys(record);
  } catch {
    return undefined;
  }
  const ordered = [
    ...keys.filter((key) => /reservedSlabBytes|reserved.*slab.*bytes/i.test(key)),
    ...keys.filter((key) => /reserved/i.test(key) && !/max|cap|limit/i.test(key)),
    ...keys.filter(
      (key) => /slab.*bytes|bytes.*slab/i.test(key) && !/max|cap|limit/i.test(key),
    ),
  ];
  for (const key of ordered) {
    let entry: unknown;
    try {
      entry = record[key];
    } catch {
      continue;
    }
    if (typeof entry === "number" && Number.isFinite(entry)) return entry;
    if (typeof entry === "function") {
      try {
        const output = (entry as () => unknown).call(record);
        if (typeof output === "number" && Number.isFinite(output)) return output;
        const nested = findReservedNumber(output, depth + 1, seen);
        if (nested !== undefined) return nested;
      } catch {
        // ignore optional getter failures
      }
    } else if (typeof entry === "object" && entry !== null) {
      const nested = findReservedNumber(entry, depth + 1, seen);
      if (nested !== undefined) return nested;
    }
  }
  for (const key of keys) {
    let entry: unknown;
    try {
      entry = record[key];
    } catch {
      continue;
    }
    if (typeof entry === "object" && entry !== null) {
      const nested = findReservedNumber(entry, depth + 1, seen);
      if (nested !== undefined) return nested;
    }
  }
  return undefined;
}

function readReservedSlabBytes(engine: CortexEngine): number | undefined {
  const surface = engine as unknown as Record<string, unknown>;
  const directKeys = [
    "reservedSlabBytes",
    "reservedVectorSlabBytes",
    "vectorSlabReservedBytes",
    "reservedSlabByteCount",
  ];
  for (const key of directKeys) {
    let entry: unknown;
    try {
      entry = surface[key];
    } catch {
      continue;
    }
    if (typeof entry === "number" && Number.isFinite(entry)) return entry;
    if (typeof entry === "function") {
      try {
        const output = (entry as () => unknown).call(engine);
        if (typeof output === "number" && Number.isFinite(output)) return output;
        const nested = findReservedNumber(output);
        if (nested !== undefined) return nested;
      } catch {
        // ignore optional getter failures
      }
    }
  }
  const statMethods = [
    "vectorMemoryStats",
    "vectorResidencyStats",
    "vectorSlabStats",
    "vectorSnapshotStats",
    "vectorSlabMemoryStats",
    "slabMemoryStats",
    "memoryStats",
    "residencyStats",
    "vectorMemory",
  ];
  for (const name of statMethods) {
    let method: unknown;
    try {
      method = surface[name];
    } catch {
      continue;
    }
    if (typeof method === "function") {
      try {
        const output = (method as () => unknown).call(engine);
        const found = findReservedNumber(output);
        if (found !== undefined) return found;
      } catch {
        // ignore optional stat method failures
      }
    }
  }
  for (const key of Object.keys(surface)) {
    if (/reserved/i.test(key) && /slab|byte|vector/i.test(key) && !/max|cap|limit/i.test(key)) {
      const entry = surface[key];
      if (typeof entry === "number" && Number.isFinite(entry)) return entry;
    }
  }
  if (typeof surface.stats === "function") {
    try {
      const found = findReservedNumber((surface.stats as () => unknown).call(engine));
      if (found !== undefined) return found;
    } catch {
      // ignore optional stats() failures
    }
  }
  const vectorIndex = surface.vectorIndex as Record<string, unknown> | undefined;
  if (vectorIndex && typeof vectorIndex === "object") {
    const found = findReservedNumber(vectorIndex);
    if (found !== undefined) return found;
  }
  return undefined;
}

function readPeakReservedSlabBytes(engine: CortexEngine): number | undefined {
  const surface = engine as unknown as Record<string, unknown>;
  const directKeys = [
    "peakReservedSlabBytes",
    "peakSlabBytes",
    "maxReservedSlabBytes",
    "peakReservedVectorSlabBytes",
  ];
  for (const key of directKeys) {
    try {
      const entry = surface[key];
      if (typeof entry === "number" && Number.isFinite(entry)) return entry;
    } catch {
      // ignore
    }
  }
  for (const name of [
    "vectorMemoryStats",
    "vectorResidencyStats",
    "vectorSlabStats",
    "vectorSnapshotStats",
    "memoryStats",
  ]) {
    try {
      const method = surface[name];
      if (typeof method !== "function") continue;
      const output = (method as () => unknown).call(engine) as Record<string, unknown> | null;
      if (!output || typeof output !== "object") continue;
      for (const key of Object.keys(output)) {
        if (/peak/i.test(key) && /(reserved|slab|byte)/i.test(key)) {
          const v = output[key];
          if (typeof v === "number" && Number.isFinite(v)) return v;
        }
      }
    } catch {
      // ignore
    }
  }
  return undefined;
}

interface ReservationTracker {
  sample(): number | undefined;
  maxObserved: number;
  samples: number;
}

function createTracker(engine: CortexEngine, cap: number): ReservationTracker {
  const tracker: ReservationTracker = {
    maxObserved: 0,
    samples: 0,
    sample() {
      const value = readReservedSlabBytes(engine);
      expect(typeof value).toBe("number");
      if (typeof value !== "number") return undefined;
      expect(Number.isFinite(value)).toBe(true);
      expect(value).toBeGreaterThanOrEqual(0);
      expect(value).toBeLessThanOrEqual(cap);
      tracker.samples += 1;
      if (value > tracker.maxObserved) tracker.maxObserved = value;
      return value;
    },
  };
  return tracker;
}

function instrumentSnapshotCache(engine: CortexEngine, tracker: ReservationTracker): () => void {
  const cache = internals(engine).scopedVectorSnapshotCache as unknown as {
    set(key: string, value: unknown): unknown;
    delete(key: string): unknown;
    clear(): unknown;
  };
  if (!cache || typeof cache.set !== "function") return () => {};
  const target = cache as unknown as Record<string, unknown>;
  const hadSet = Object.prototype.hasOwnProperty.call(cache, "set");
  const hadDelete = Object.prototype.hasOwnProperty.call(cache, "delete");
  const hadClear = Object.prototype.hasOwnProperty.call(cache, "clear");
  const prevSet = cache.set;
  const prevDelete = cache.delete;
  const prevClear = cache.clear;
  cache.set = function (key: string, value: unknown) {
    tracker.sample();
    const out = prevSet.call(cache, key, value);
    tracker.sample();
    return out;
  };
  cache.delete = function (key: string) {
    tracker.sample();
    const out = prevDelete.call(cache, key);
    tracker.sample();
    return out;
  };
  cache.clear = function () {
    tracker.sample();
    const out = prevClear.call(cache);
    tracker.sample();
    return out;
  };
  return () => {
    if (hadSet) target.set = prevSet;
    else delete target.set;
    if (hadDelete) target.delete = prevDelete;
    else delete target.delete;
    if (hadClear) target.clear = prevClear;
    else delete target.clear;
  };
}

function instrumentGateway(
  engine: CortexEngine,
  tracker: ReservationTracker,
): { sqlLog: string[]; exactParamCounts: number[]; restore(): void } {
  const gw = engine.writeGateway as unknown as {
    get(sql: string, params?: unknown[]): unknown;
    all(sql: string, params?: unknown[]): unknown;
  };
  const rawGet = gw.get;
  const rawAll = gw.all;
  const sqlLog: string[] = [];
  const exactParamCounts: number[] = [];
  gw.get = function (sql: string, params: unknown[] = []) {
    tracker.sample();
    sqlLog.push(sql);
    const out = rawGet.call(gw, sql, params);
    tracker.sample();
    return out;
  };
  gw.all = function (sql: string, params: unknown[] = []) {
    tracker.sample();
    sqlLog.push(sql);
    if (/SELECT\s+owner_id,\s*float\s+FROM\s+vectors\s+WHERE\s+owner_id\s+IN/i.test(sql)) {
      exactParamCounts.push(Array.isArray(params) ? params.length : 0);
    }
    const out = rawAll.call(gw, sql, params);
    tracker.sample();
    return out;
  };
  return {
    sqlLog,
    exactParamCounts,
    restore() {
      gw.get = rawGet;
      gw.all = rawAll;
    },
  };
}

const SNAPSHOT_FLOAT_SELECT =
  /SELECT\s+v\.owner_id,\s*v\.owner_type,\s*v\.scope_id,\s*v\.float/i;

describe("p106-29 aggregate vector slab cap negative counterexamples", () => {
  test("C1: maxVectorSlabBytes = exactBytes - 1 refuses the slab and takes bounded verified fallback", async () => {
    const dim = 64;
    const rows = 4;
    const exactBytes = scopedVectorSlabBytes(dim, rows);
    const cap = exactBytes - 1;
    const queryVec = basis(dim, 0);
    const embedder = makeEmbedder(`test:p106-29-one-under@${dim}`, () => queryVec);
    const f = fixture("scope:p106-29-one-under", embedder, cap);
    const targetId = "ev_c1_target";
    f.engine.db.transaction(() => {
      f.insertEvidence(targetId, new Float32Array(queryVec), 1, "zephyr quartz nebula ledger");
      for (let n = 1; n < rows; n += 1) {
        f.insertEvidence(
          `ev_c1_other_${n}`,
          basis(dim, n),
          n + 1,
          `archive passage ${n}`,
        );
      }
    });

    const token = `reserved-${Math.random().toString(36).slice(2)}`;
    const tracker = createTracker(f.engine, cap);
    // The aggregate reservation surface must exist and start at <= cap.
    expect(typeof readReservedSlabBytes(f.engine)).toBe("number");
    expect(tracker.sample()).toBe(0);
    const restoreCache = instrumentSnapshotCache(f.engine, tracker);
    const gatewaySpy = instrumentGateway(f.engine, tracker);
    try {
      const snapshot = internals(f.engine).scopedVectorSnapshotFor(
        f.scopeId,
        embedder.id,
        dim,
      );
      // One byte under exactBytes: allocation is refused, no slab is cached.
      expect(snapshot).toBeUndefined();
      expect(internals(f.engine).scopedVectorSnapshotCache.size).toBe(0);
      expect(tracker.sample()).toBe(0);
      expect(readPeakReservedSlabBytes(f.engine) ?? 0).toBeLessThanOrEqual(cap);
      expect(gatewaySpy.sqlLog.some((sql) => SNAPSHOT_FLOAT_SELECT.test(sql))).toBe(false);

      // Bounded verified fallback: hydrate binary partitions, exact-rescore the
      // bounded SQLite shortlist, and return the correct target.
      expect(f.engine.vectorIndex.size(f.scopeId, embedder.id)).toBe(0);
      const recalled = await f.engine.recall({
        scopeId: f.scopeId,
        query: `zephyr quartz nebula ${token}`,
        k: 3,
      });
      expect(recalled.status).toBe("ok");
      expect(recalled.items[0]?.id).toBe(targetId);
      expect(recalled.stats.vector?.bestScore ?? 0).toBeGreaterThan(0.99);
      expect(recalled.stats.vector?.bestScore ?? 0).toBeLessThanOrEqual(1 + 1e-6);
      expect(f.engine.vectorIndex.size(f.scopeId, embedder.id)).toBe(rows);
      expect(internals(f.engine).scopedVectorSnapshotCache.size).toBe(0);
      expect(gatewaySpy.sqlLog.some((sql) => SNAPSHOT_FLOAT_SELECT.test(sql))).toBe(false);
      expect(gatewaySpy.exactParamCounts.length).toBeGreaterThan(0);
      expect(Math.max(...gatewaySpy.exactParamCounts)).toBeLessThanOrEqual(64);
      expect(tracker.samples).toBeGreaterThan(0);
      expect(tracker.maxObserved).toBeLessThanOrEqual(cap);
      expect(readPeakReservedSlabBytes(f.engine) ?? 0).toBeLessThanOrEqual(cap);
    } finally {
      gatewaySpy.restore();
      restoreCache();
    }
  });

  test("C2: 4,097 rows triggers the 4,096-row snapshot gate while 4,095 and 4,096 stay within it", async () => {
    const dim = 32;
    const targetId = "ev_c2_target";
    const cases = [4_095, 4_096, 4_097] as const;
    for (const rows of cases) {
      const exactBytes = scopedVectorSlabBytes(dim, rows);
      // For 4,097 this budget is large enough to fit its slab bytes, so only
      // the 4,096-row per-snapshot gate can refuse it.
      const cap = exactBytes;
      const queryVec = basis(dim, 0);
      const embedder = makeEmbedder(
        `test:p106-29-rows-${rows}@${dim}`,
        () => queryVec,
      );
      const f = fixture(`scope:p106-29-rows-${rows}`, embedder, cap);
      f.engine.db.transaction(() => {
        f.insertEvidence(targetId, new Float32Array(queryVec), 1, "zephyr quartz nebula target");
        for (let n = 1; n < rows; n += 1) {
          f.insertEvidence(
            `ev_c2_row_${String(n).padStart(5, "0")}`,
            basis(dim, 1 + (n % (dim - 1))),
            n + 1,
            `archive passage ${n}`,
          );
        }
      });

      const tracker = createTracker(f.engine, cap);
      expect(typeof readReservedSlabBytes(f.engine)).toBe("number");
      expect(tracker.sample()).toBe(0);
      const restoreCache = instrumentSnapshotCache(f.engine, tracker);
      const gatewaySpy = instrumentGateway(f.engine, tracker);
      try {
        const snapshot = internals(f.engine).scopedVectorSnapshotFor(
          f.scopeId,
          embedder.id,
          dim,
        );
        if (rows < 4_097) {
          expect(snapshot).toBeDefined();
          expect(snapshot?.size).toBe(rows);
          expect(internals(f.engine).scopedVectorSnapshotCache.size).toBe(1);
          expect(tracker.sample()).toBeGreaterThan(0);
          expect(tracker.maxObserved).toBeLessThanOrEqual(cap);
          expect(readPeakReservedSlabBytes(f.engine) ?? 0).toBeLessThanOrEqual(cap);
          const [slab] = (snapshot?.matchingFlatSlabs([f.scopeId], dim) ?? []) as Array<{
            ids: string[];
            vectorSlab: Float32Array;
          }>;
          expect(slab).toBeDefined();
          if (!slab) throw new Error("missing flat slab");
          expect(slab.ids).toContain(targetId);
          expect(slab.vectorSlab.length).toBe(rows * dim);
        } else {
          // 4,097 rows: byte budget fits, but row gate MUST refuse the snapshot.
          expect(snapshot).toBeUndefined();
          expect(internals(f.engine).scopedVectorSnapshotCache.size).toBe(0);
          expect(tracker.sample()).toBe(0);
          expect(readPeakReservedSlabBytes(f.engine) ?? 0).toBeLessThanOrEqual(cap);
          expect(gatewaySpy.sqlLog.some((sql) => SNAPSHOT_FLOAT_SELECT.test(sql))).toBe(false);

          expect(f.engine.vectorIndex.size(f.scopeId, embedder.id)).toBe(0);
          const recalled = await f.engine.recall({
            scopeId: f.scopeId,
            query: "zephyr quartz nebula",
            k: 3,
          });
          expect(recalled.status).toBe("ok");
          expect(recalled.items[0]?.id).toBe(targetId);
          expect(recalled.stats.vector?.bestScore ?? 0).toBeGreaterThan(0.99);
          expect(f.engine.vectorIndex.size(f.scopeId, embedder.id)).toBe(rows);
          expect(internals(f.engine).scopedVectorSnapshotCache.size).toBe(0);
          expect(gatewaySpy.sqlLog.some((sql) => SNAPSHOT_FLOAT_SELECT.test(sql))).toBe(false);
          expect(gatewaySpy.exactParamCounts.length).toBeGreaterThan(0);
          expect(Math.max(...gatewaySpy.exactParamCounts)).toBeLessThanOrEqual(64);
          expect(tracker.samples).toBeGreaterThan(0);
          expect(tracker.maxObserved).toBeLessThanOrEqual(cap);
          expect(readPeakReservedSlabBytes(f.engine) ?? 0).toBeLessThanOrEqual(cap);
        }
      } finally {
        gatewaySpy.restore();
        restoreCache();
      }
    }
  }, 30_000);

  test("C3: exact-cap refresh must release the pinned old slab or fall back without double-reserving", async () => {
    const dim = 16;
    const rows = 2;
    const exactBytes = scopedVectorSlabBytes(dim, rows);
    const cap = exactBytes;
    const oldVec = basis(dim, 0);
    const newVec = basis(dim, 3);
    const embedder = makeEmbedder(`test:p106-29-refresh@${dim}`, () => oldVec);
    const f = fixture("scope:p106-29-refresh", embedder, cap);
    const targetId = "ev_c3_refresh";
    f.insertEvidence(targetId, new Float32Array(oldVec), 1, "refresh target old direction");
    f.insertEvidence("ev_c3_other", basis(dim, 1), 2, "refresh other");

    const tracker = createTracker(f.engine, cap);
    expect(typeof readReservedSlabBytes(f.engine)).toBe("number");
    expect(tracker.sample()).toBe(0);
    const restoreCache = instrumentSnapshotCache(f.engine, tracker);
    try {
      const warm = internals(f.engine).scopedVectorSnapshotFor(
        f.scopeId,
        embedder.id,
        dim,
      );
      expect(warm).toBeDefined();
      expect(warm?.size).toBe(rows);
      expect(tracker.sample()).toBeGreaterThan(0);
      expect(tracker.maxObserved).toBeLessThanOrEqual(cap);

      // Raw out-of-band vector change: the cached old slab is stale and must
      // not be served; its pin must be accounted while refreshing.
      f.updateVector(targetId, newVec);
      const fresh = internals(f.engine).scopedVectorSnapshotFor(
        f.scopeId,
        embedder.id,
        dim,
      );
      expect(tracker.maxObserved).toBeLessThanOrEqual(cap);
      expect(readPeakReservedSlabBytes(f.engine) ?? 0).toBeLessThanOrEqual(cap);
      expect(tracker.sample()).toBeLessThanOrEqual(cap);

      if (fresh === undefined) {
        // Bounded fallback allowed when the exact-cap slab cannot be replaced
        // without temporarily exceeding the ceiling; no stale entry remains.
        expect(internals(f.engine).scopedVectorSnapshotCache.size).toBe(0);
      } else {
        expect(fresh).not.toBe(warm);
        expect(fresh.size).toBe(rows);
        expect(internals(f.engine).scopedVectorSnapshotCache.size).toBe(1);
        const [slab] = fresh.matchingFlatSlabs([f.scopeId], dim) as Array<{
          ids: string[];
          vectorSlab: Float32Array;
        }>;
        expect(slab).toBeDefined();
          if (!slab) throw new Error("missing flat slab");
        const index = slab.ids.indexOf(targetId);
        expect(index).toBeGreaterThanOrEqual(0);
        expect(slab.vectorSlab[index * dim]).toBe(0);
        expect(slab.vectorSlab[index * dim + 3]).toBeCloseTo(1, 6);
      }
    } finally {
      restoreCache();
    }
  });
});

describe("p106-29 aggregate vector slab cap matched exact-cap recovery controls", () => {
  test("R1: exactBytes cap allows the exact-cap snapshot and recall matches reference", async () => {
    const dim = 64;
    const rows = 4;
    const exactBytes = scopedVectorSlabBytes(dim, rows);
    const queryVec = basis(dim, 0);
    const embedder = makeEmbedder(`test:p106-29-exact@${dim}`, () => queryVec);
    const f = fixture("scope:p106-29-exact", embedder, exactBytes);
    const targetId = "ev_r1_target";
    f.engine.db.transaction(() => {
      f.insertEvidence(targetId, new Float32Array(queryVec), 1, "zephyr quartz nebula ledger");
      for (let n = 1; n < rows; n += 1) {
        f.insertEvidence(`ev_r1_other_${n}`, basis(dim, n), n + 1, `archive passage ${n}`);
      }
    });

    const tracker = createTracker(f.engine, exactBytes);
    expect(tracker.sample()).toBe(0);
    const restoreCache = instrumentSnapshotCache(f.engine, tracker);
    const gatewaySpy = instrumentGateway(f.engine, tracker);
    try {
      const snapshot = internals(f.engine).scopedVectorSnapshotFor(
        f.scopeId,
        embedder.id,
        dim,
      );
      expect(snapshot).toBeDefined();
      expect(snapshot?.size).toBe(rows);
      expect(internals(f.engine).scopedVectorSnapshotCache.size).toBe(1);
      const reserved = tracker.sample();
      expect(reserved).toBeGreaterThan(0);
      expect(reserved).toBeLessThanOrEqual(exactBytes);
      expect(tracker.maxObserved).toBeLessThanOrEqual(exactBytes);
      expect(readPeakReservedSlabBytes(f.engine) ?? 0).toBeLessThanOrEqual(exactBytes);
      const [slab] = (snapshot?.matchingFlatSlabs([f.scopeId], dim) ?? []) as Array<{
        ids: string[];
        vectorSlab: Float32Array;
      }>;
      expect(slab).toBeDefined();
          if (!slab) throw new Error("missing flat slab");
      const index = slab.ids.indexOf(targetId);
      expect(index).toBeGreaterThanOrEqual(0);
      expect(slab.vectorSlab[index * dim]).toBeCloseTo(1, 6);
      expect(cosineFloat32(queryVec, queryVec)).toBeCloseTo(1, 6);

      const recalled = await f.engine.recall({
        scopeId: f.scopeId,
        query: "zephyr quartz nebula ledger",
        k: 3,
      });
      expect(recalled.status).toBe("ok");
      expect(recalled.items[0]?.id).toBe(targetId);
      expect(recalled.stats.vector?.bestScore ?? 0).toBeGreaterThan(0.99);
      expect(internals(f.engine).scopedVectorSnapshotCache.size).toBe(1);
      expect(tracker.maxObserved).toBeLessThanOrEqual(exactBytes);
      expect(gatewaySpy.sqlLog.some((sql) => SNAPSHOT_FLOAT_SELECT.test(sql))).toBe(true);
    } finally {
      gatewaySpy.restore();
      restoreCache();
    }
  });

  test("R2: exactBytes cap allows both 4,095 and 4,096 row snapshots (gate is exactly 4,096)", () => {
    const dim = 32;
    for (const rows of [4_095, 4_096] as const) {
      const exactBytes = scopedVectorSlabBytes(dim, rows);
      const embedder = makeEmbedder(`test:p106-29-control-rows-${rows}@${dim}`, basis(dim, 0));
      const f = fixture(`scope:p106-29-control-rows-${rows}`, embedder, exactBytes);
      f.engine.db.transaction(() => {
        for (let n = 0; n < rows; n += 1) {
          f.insertEvidence(
            `ev_r2_row_${String(n).padStart(5, "0")}`,
            basis(dim, 0),
            n + 1,
            `archive passage ${n}`,
          );
        }
      });
      const tracker = createTracker(f.engine, exactBytes);
      expect(tracker.sample()).toBe(0);
      const restoreCache = instrumentSnapshotCache(f.engine, tracker);
      try {
        const snapshot = internals(f.engine).scopedVectorSnapshotFor(
          f.scopeId,
          embedder.id,
          dim,
        );
        expect(snapshot).toBeDefined();
        expect(snapshot?.size).toBe(rows);
        expect(internals(f.engine).scopedVectorSnapshotCache.size).toBe(1);
        expect(tracker.sample()).toBeGreaterThan(0);
        expect(tracker.maxObserved).toBeLessThanOrEqual(exactBytes);
      } finally {
        restoreCache();
      }
    }
  }, 30_000);

  test("R3: doubled exactBytes cap allows a fresh refreshed snapshot and releases the old slab", () => {
    const dim = 16;
    const rows = 2;
    const exactBytes = scopedVectorSlabBytes(dim, rows);
    const cap = exactBytes * 2;
    const oldVec = basis(dim, 0);
    const newVec = basis(dim, 3);
    const embedder = makeEmbedder(`test:p106-29-refresh-control@${dim}`, () => oldVec);
    const f = fixture("scope:p106-29-refresh-control", embedder, cap);
    const targetId = "ev_r3_refresh";
    f.insertEvidence(targetId, new Float32Array(oldVec), 1, "refresh target old direction");
    f.insertEvidence("ev_r3_other", basis(dim, 1), 2, "refresh other");

    const tracker = createTracker(f.engine, cap);
    expect(tracker.sample()).toBe(0);
    const restoreCache = instrumentSnapshotCache(f.engine, tracker);
    try {
      const warm = internals(f.engine).scopedVectorSnapshotFor(f.scopeId, embedder.id, dim);
      expect(warm).toBeDefined();
      expect(warm?.size).toBe(rows);
      expect(tracker.sample()).toBeGreaterThan(0);
      f.updateVector(targetId, newVec);
      const fresh = internals(f.engine).scopedVectorSnapshotFor(f.scopeId, embedder.id, dim);
      expect(fresh).toBeDefined();
      expect(fresh).not.toBe(warm);
      expect(fresh?.size).toBe(rows);
      expect(internals(f.engine).scopedVectorSnapshotCache.size).toBe(1);
      expect(tracker.sample()).toBeGreaterThan(0);
      expect(tracker.maxObserved).toBeLessThanOrEqual(cap);
      const [slab] = (fresh?.matchingFlatSlabs([f.scopeId], dim) ?? []) as Array<{
        ids: string[];
        vectorSlab: Float32Array;
      }>;
      if (!slab) throw new Error("missing flat slab");
      const index = slab.ids.indexOf(targetId);
      expect(index).toBeGreaterThanOrEqual(0);
      expect(slab.vectorSlab[index * dim]).toBe(0);
      expect(slab.vectorSlab[index * dim + 3]).toBeCloseTo(1, 6);
    } finally {
      restoreCache();
    }
  });
});
