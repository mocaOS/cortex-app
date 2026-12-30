/**
 * Wave 106 — p106-22 lane 6 selective scope invalidation positive control.
 *
 * Independent end-to-end fixture on a real CortexEngine + SQLite store:
 *  - Seeding makes both scopes exceed MAX_SCOPED_VECTOR_SNAPSHOT_ROWS (4_096),
 *    so recall exercises the per-scope InMemoryVectorIndex partition
 *    (`replaceScope` hydration) instead of the small-scope exact snapshot.
 *  - Warming scope A and scope B hydrates exactly one partition per scope
 *    (one `replaceScope(scopeId, ...)` + clearance of that scope only).
 *  - Governed writes/deletes in scope B (`recordEvidence` + `forget`) advance
 *    only scope B's vectors/evidence epoch, mutate only B's partition
 *    incrementally, and leave scope A's hydrated partition, epoch, and recall
 *    results untouched (zero A reloads/rebuilds, zero A cache invalidation).
 *  - Scope B's fresh recall reflects the new write and excludes the deleted
 *    document; scope A's recall cache still hits and returns byte-identical
 *    items.
 *  - Also pins the p80 scoped epoch LRU contract with vector-partition values:
 *    B epoch replacement / invalidation keeps hot A resident by identity.
 */

import { afterEach, describe, expect, test } from "bun:test";

import {
  CortexEngine,
  createScopedEpochLruCache,
  generateKeypair,
  type Embedder,
  type PrincipalKeypair,
  type RecallResponse,
} from "../src/index.ts";
import {
  float32ToBytes,
  int8ToBytes,
  quantizeBinary,
  quantizeInt8,
  uint32ToBytes,
} from "../src/embedder.ts";

const NOW = 1_700_300_000_000;
const SCOPE_A = "scope:w106-p106-22-hot-a";
const SCOPE_B = "scope:w106-p106-22-churn-b";
const DIM = 16;
const FILLER_ROWS = 4_097; // > MAX_SCOPED_VECTOR_SNAPSHOT_ROWS (4_096)

const engines: CortexEngine[] = [];
afterEach(() => {
  for (const engine of engines.splice(0)) {
    try {
      engine.close();
    } catch {
      /* already closed */
    }
  }
});

function basis(index: number, extra?: readonly [number, number]): Float32Array {
  const vec = new Float32Array(DIM);
  vec[index] = 1;
  if (extra !== undefined) vec[extra[0]] = extra[1];
  return vec;
}

function makeVectorBlobs(vec: Float32Array) {
  return {
    binary: uint32ToBytes(quantizeBinary(vec)),
    int8: int8ToBytes(quantizeInt8(vec)),
    float: float32ToBytes(vec),
  };
}

interface QueryEmbedder {
  embedder: Embedder;
  setQuery(vec: Float32Array): void;
}

function makeQueryEmbedder(): QueryEmbedder {
  let query = basis(0);
  const embedder: Embedder = {
    id: `test:w106-p106-22-selective@${DIM}`,
    dim: DIM,
    minCosine: 0.2,
    async embed(_text: string): Promise<Float32Array> {
      return query.slice();
    },
    async embedBatch(texts: string[]): Promise<Float32Array[]> {
      return texts.map(() => query.slice());
    },
  };
  return {
    embedder,
    setQuery(vec: Float32Array): void {
      query = vec;
    },
  };
}

interface EngineInternals {
  hydratedVectorScopes: Map<string, string>;
  scopedVectorSnapshotCache: Map<string, unknown>;
  vectorScopeEpochs(scopeId: string): string;
}

interface GatewayInternals {
  all(sql: string, params?: unknown[]): unknown;
}

interface VectorFixture {
  engine: CortexEngine;
  signer: PrincipalKeypair;
  embedder: Embedder;
  setQuery(vec: Float32Array): void;
  internals: EngineInternals;
  gateway: GatewayInternals;
  replaceCalls: string[];
  clearCalls: Array<string | undefined>;
  hydrationPageScopeCalls: string[];
}

function buildFixture(): VectorFixture {
  const { embedder, setQuery } = makeQueryEmbedder();
  const engine = new CortexEngine({
    dbPath: ":memory:",
    embedder,
    now: () => NOW,
  });
  engines.push(engine);

  const signer = generateKeypair("human:w106-p106-22", "human");
  engine.registerPrincipal(signer);
  engine.createScope({ id: SCOPE_A, name: "Hot A", kind: "team" }, signer);
  engine.createScope({ id: SCOPE_B, name: "Churn B", kind: "team" }, signer);

  const queryA = basis(0, [1, 0.05]);
  const queryB = basis(2, [3, 0.05]);
  setQuery(queryA);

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

  const insertRaw = (
    scopeId: string,
    id: string,
    vec: Float32Array,
    seq: number,
    content: string,
  ): void => {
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
      DIM,
      seq,
    );
    const blobs = makeVectorBlobs(vec);
    vectorStmt.run(
      id,
      "evidence",
      scopeId,
      embedder.id,
      DIM,
      blobs.binary,
      blobs.int8,
      blobs.float,
    );
  };

  engine.db.exec("BEGIN");
  try {
    for (let i = 0; i < FILLER_ROWS; i += 1) {
      insertRaw(
        SCOPE_A,
        `a_fill_${String(i).padStart(5, "0")}`,
        basis(4 + (i % (DIM - 4))),
        i + 1,
        `amber alpha filler note ${i}`,
      );
    }
    insertRaw(
      SCOPE_A,
      "a_target",
      queryA,
      FILLER_ROWS + 1,
      "amber alpha beacon retention target in hot scope a",
    );
    for (let i = 0; i < FILLER_ROWS; i += 1) {
      insertRaw(
        SCOPE_B,
        `b_fill_${String(i).padStart(5, "0")}`,
        basis(4 + (i % (DIM - 4))),
        i + 1,
        `bravo hatch filler note ${i}`,
      );
    }
    insertRaw(
      SCOPE_B,
      "b_old",
      queryB,
      FILLER_ROWS + 1,
      "bravo hatch old marker scheduled for governed deletion in scope b",
    );
    engine.db.exec("COMMIT");
  } catch (error) {
    engine.db.exec("ROLLBACK");
    throw error;
  }

  const internals = engine as unknown as EngineInternals;
  const gateway = engine.writeGateway as unknown as GatewayInternals;

  const replaceCalls: string[] = [];
  const clearCalls: Array<string | undefined> = [];
  const hydrationPageScopeCalls: string[] = [];

  const vectorIndex = engine.vectorIndex as unknown as {
    replaceScope(scopeId: string, staged: unknown): void;
    clear(scopeId?: string): void;
  };
  const originalReplace = vectorIndex.replaceScope.bind(vectorIndex);
  vectorIndex.replaceScope = (scopeId: string, staged: unknown): void => {
    replaceCalls.push(scopeId);
    originalReplace(scopeId, staged);
  };
  const originalClear = vectorIndex.clear.bind(vectorIndex);
  vectorIndex.clear = (scopeId?: string): void => {
    clearCalls.push(scopeId);
    originalClear(scopeId);
  };

  const originalAll = gateway.all.bind(gateway);
  gateway.all = (sql: string, params: unknown[] = []): unknown => {
    if (/FROM\s+vectors\s+v[\s\S]*v\.rowid\s*>\s*\?/iu.test(sql)) {
      const scopeId = params[0];
      if (typeof scopeId === "string") hydrationPageScopeCalls.push(scopeId);
    }
    return originalAll(sql, params);
  };

  return {
    engine,
    signer,
    embedder,
    setQuery,
    internals,
    gateway,
    replaceCalls,
    clearCalls,
    hydrationPageScopeCalls,
  };
}

function itemSnapshot(response: RecallResponse) {
  return response.items.map((item) => ({
    id: item.id,
    scopeId: item.scopeId,
    score: item.score,
    content: item.content,
  }));
}

function callsForScope(
  calls: readonly (string | undefined)[],
  scopeId: string,
): number {
  return calls.filter((scopeIdHit) => scopeIdHit === scopeId).length;
}

describe("w106 p106-22 selective scope invalidation positive control", () => {
  test("governed writes/deletes in scope B keep scope A's warm vector partition hot and leave scope A recall identical", async () => {
    const f = buildFixture();
    const idA = "amber alpha beacon retention target hot";
    const idB = "bravo hatch old marker deletion";

    // Both scopes are above the exact-snapshot row cap, so warming recall
    // hydrates one per-scope InMemoryVectorIndex partition per scope.
    expect(f.internals.scopedVectorSnapshotCache.size).toBe(0);

    f.setQuery(basis(0, [1, 0.05]));
    const aWarm = await f.engine.recall({
      scopeId: SCOPE_A,
      query: idA,
      k: 5,
      recordTrace: true,
    });
    expect(aWarm.status).toBe("ok");
    expect(aWarm.items.map((item) => item.id)).toContain("a_target");
    expect(callsForScope(f.replaceCalls, SCOPE_A)).toBe(1);
    expect(callsForScope(f.hydrationPageScopeCalls, SCOPE_A)).toBeGreaterThan(0);

    f.setQuery(basis(2, [3, 0.05]));
    const bWarm = await f.engine.recall({
      scopeId: SCOPE_B,
      query: idB,
      k: 5,
      recordTrace: true,
    });
    expect(bWarm.status).toBe("ok");
    expect(bWarm.items.map((item) => item.id)).toContain("b_old");
    expect(callsForScope(f.replaceCalls, SCOPE_B)).toBe(1);
    expect(callsForScope(f.hydrationPageScopeCalls, SCOPE_B)).toBeGreaterThan(0);

    // Warm scope A twice more (forced through recall core) before touching B.
    f.setQuery(basis(0, [1, 0.05]));
    const aBaseline = await f.engine.recall({
      scopeId: SCOPE_A,
      query: idA,
      k: 5,
      recordTrace: true,
    });
    expect(aBaseline.status).toBe("ok");
    expect(itemSnapshot(aBaseline)).toEqual(itemSnapshot(aWarm));
    expect(callsForScope(f.replaceCalls, SCOPE_A)).toBe(1);
    expect(callsForScope(f.hydrationPageScopeCalls, SCOPE_A)).toBeGreaterThan(0);

    // Warm normal recall caches for A and B (revision-safe response LRU).
    const cachedA1 = await f.engine.recall({ scopeId: SCOPE_A, query: idA, k: 5 });
    const cachedA2 = await f.engine.recall({ scopeId: SCOPE_A, query: idA, k: 5 });
    expect(cachedA1.stats.recallCache?.hit).toBe(false);
    expect(cachedA2.stats.recallCache?.hit).toBe(true);
    expect(itemSnapshot(cachedA2)).toEqual(itemSnapshot(cachedA1));
    f.setQuery(basis(2, [3, 0.05]));
    const cachedB1 = await f.engine.recall({ scopeId: SCOPE_B, query: idB, k: 5 });
    const cachedB2 = await f.engine.recall({ scopeId: SCOPE_B, query: idB, k: 5 });
    expect(cachedB1.stats.recallCache?.hit).toBe(false);
    expect(cachedB2.stats.recallCache?.hit).toBe(true);

    const beforeAReplace = callsForScope(f.replaceCalls, SCOPE_A);
    const beforeAHydration = callsForScope(f.hydrationPageScopeCalls, SCOPE_A);
    const beforeBReplace = callsForScope(f.replaceCalls, SCOPE_B);
    const beforeBHydration = callsForScope(f.hydrationPageScopeCalls, SCOPE_B);
    const beforeAClear = callsForScope(f.clearCalls, SCOPE_A);
    const beforeBClear = callsForScope(f.clearCalls, SCOPE_B);
    const epochABefore = f.internals.hydratedVectorScopes.get(SCOPE_A);
    const epochBBefore = f.internals.hydratedVectorScopes.get(SCOPE_B);
    expect(epochABefore).toBeDefined();
    expect(epochBBefore).toBeDefined();
    const aSizeBefore = f.engine.vectorIndex.size(SCOPE_A, f.embedder.id);
    const bSizeBefore = f.engine.vectorIndex.size(SCOPE_B, f.embedder.id);
    expect(aSizeBefore).toBe(FILLER_ROWS + 1);
    expect(bSizeBefore).toBe(FILLER_ROWS + 1);

    // Governed write in scope B: new evidence+vector lands only in B.
    f.setQuery(basis(2, [3, 0.05]));
    const bNew = await f.engine.recordEvidence(
      {
        scopeId: SCOPE_B,
        evidenceId: "b_new",
        content: "bravo hatch new marker written through governed recordEvidence in scope b",
        sourceClass: "test",
        assertedBy: f.signer.principalId,
        cryptoShred: false,
      },
      f.signer,
    );
    expect(bNew.id).toBe("b_new");
    expect(f.engine.vectorIndex.has("b_new")).toBe(true);
    expect(f.engine.vectorIndex.size(SCOPE_B, f.embedder.id)).toBe(bSizeBefore + 1);
    expect(f.engine.vectorIndex.size(SCOPE_A, f.embedder.id)).toBe(aSizeBefore);

    // Governed delete in scope B: old evidence+vector removed only from B.
    const forgotten = f.engine.forget(
      {
        scopeId: SCOPE_B,
        evidenceId: "b_old",
        reason: "p106-22 governed deletion positive control",
      },
      f.signer,
    );
    expect(forgotten.retractedEvidenceIds).toContain("b_old");
    expect(f.engine.vectorIndex.has("b_old")).toBe(false);
    expect(f.engine.vectorIndex.has("b_new")).toBe(true);
    expect(f.engine.vectorIndex.size(SCOPE_B, f.embedder.id)).toBe(bSizeBefore);
    expect(f.engine.vectorIndex.size(SCOPE_A, f.embedder.id)).toBe(aSizeBefore);

    // Zero reloads/rebuilds/clears on either warm partition from B churn.
    expect(callsForScope(f.replaceCalls, SCOPE_A)).toBe(beforeAReplace);
    expect(callsForScope(f.hydrationPageScopeCalls, SCOPE_A)).toBe(beforeAHydration);
    expect(callsForScope(f.clearCalls, SCOPE_A)).toBe(beforeAClear);
    expect(callsForScope(f.replaceCalls, SCOPE_B)).toBe(beforeBReplace);
    expect(callsForScope(f.hydrationPageScopeCalls, SCOPE_B)).toBe(beforeBHydration);
    expect(callsForScope(f.clearCalls, SCOPE_B)).toBe(beforeBClear);

    // Selective epoch invalidation: A's hydrated epoch is untouched, B advances.
    expect(f.internals.hydratedVectorScopes.get(SCOPE_A)).toBe(epochABefore);
    expect(f.internals.hydratedVectorScopes.get(SCOPE_B)).not.toBe(epochBBefore);
    expect(f.internals.hydratedVectorScopes.get(SCOPE_B)).toBe(
      f.internals.vectorScopeEpochs(SCOPE_B),
    );

    // Scope A forced-core recall stays identical and reuses hot partition.
    f.setQuery(basis(0, [1, 0.05]));
    const aAfter = await f.engine.recall({
      scopeId: SCOPE_A,
      query: idA,
      k: 5,
      recordTrace: true,
    });
    expect(aAfter.status).toBe("ok");
    expect(itemSnapshot(aAfter)).toEqual(itemSnapshot(aBaseline));
    expect(aAfter.fencedContext).toBe(aBaseline.fencedContext);
    expect(aAfter.items.map((item) => item.id)).toContain("a_target");
    expect(callsForScope(f.replaceCalls, SCOPE_A)).toBe(beforeAReplace);
    expect(callsForScope(f.hydrationPageScopeCalls, SCOPE_A)).toBe(beforeAHydration);

    // Scope A cached recall still hits after B churn (A entry not invalidated).
    const cachedAAfter = await f.engine.recall({ scopeId: SCOPE_A, query: idA, k: 5 });
    expect(cachedAAfter.stats.recallCache?.hit).toBe(true);
    expect(itemSnapshot(cachedAAfter)).toEqual(itemSnapshot(cachedA1));
    const cacheStats = f.engine.recallCacheStats();
    expect(cacheStats.scopeInvalidations).toBeGreaterThanOrEqual(1);

    // Scope B old cached answer was invalidated and reflects deletion.
    const staleB = await f.engine.recall({ scopeId: SCOPE_B, query: idB, k: 5 });
    expect(staleB.stats.recallCache?.hit).toBe(false);
    expect(staleB.items.map((item) => item.id)).not.toContain("b_old");

    // Scope B fresh recall surfaces the governed write immediately.
    const freshB = await f.engine.recall({
      scopeId: SCOPE_B,
      query: "bravo hatch new marker governed write",
      k: 5,
    });
    expect(freshB.status).toBe("ok");
    expect(freshB.stats.recallCache?.hit).toBe(false);
    expect(freshB.items.map((item) => item.id)).toContain("b_new");
    expect(freshB.items.map((item) => item.id)).not.toContain("b_old");
    expect(callsForScope(f.replaceCalls, SCOPE_B)).toBe(beforeBReplace);
    expect(callsForScope(f.hydrationPageScopeCalls, SCOPE_B)).toBe(beforeBHydration);
    const freshBRepeat = await f.engine.recall({
      scopeId: SCOPE_B,
      query: "bravo hatch new marker governed write",
      k: 5,
    });
    expect(freshBRepeat.stats.recallCache?.hit).toBe(true);
    expect(itemSnapshot(freshBRepeat)).toEqual(itemSnapshot(freshB));
  });

  test("p80 scoped epoch LRU preserves hot scope A vector rows across scope B epoch write and invalidation", () => {
    interface VectorPartitionValue {
      scopeId: string;
      ids: readonly string[];
      generation: number;
    }

    const cache = createScopedEpochLruCache<VectorPartitionValue>({
      maxScopes: 8,
      maxTotalRows: 128,
    });

    const hotA: VectorPartitionValue = {
      scopeId: SCOPE_A,
      ids: ["a_target", "a_fill_00000", "a_fill_00001"],
      generation: 1,
    };
    const coldBv1: VectorPartitionValue = {
      scopeId: SCOPE_B,
      ids: ["b_old"],
      generation: 1,
    };
    const coldBv2: VectorPartitionValue = {
      scopeId: SCOPE_B,
      ids: ["b_new"],
      generation: 2,
    };

    cache.set(SCOPE_A, "epoch:a:1", hotA, 3);
    cache.set(SCOPE_B, "epoch:b:1", coldBv1, 1);

    expect(cache.get(SCOPE_A, "epoch:a:1")).toBe(hotA);
    expect(cache.peek(SCOPE_A)?.value).toBe(hotA);

    // B write advances only B's epoch and replaces B's vector partition value.
    cache.set(SCOPE_B, "epoch:b:2", coldBv2, 1);
    expect(cache.get(SCOPE_A, "epoch:a:1")).toBe(hotA);
    expect(cache.get(SCOPE_B, "epoch:b:2")).toBe(coldBv2);
    expect(cache.hasFresh(SCOPE_A, "epoch:a:1")).toBe(true);
    expect(cache.hasFresh(SCOPE_B, "epoch:b:1")).toBe(false);
    expect(cache.stats().staleWithheld).toBe(0);
    expect(cache.stats().misses).toBe(0);
    expect(cache.stats().evictions).toBe(0);

    // B delete invalidates only B; hot A stays resident by object identity.
    expect(cache.invalidateScope(SCOPE_B)).toBe(true);
    expect(cache.hasFresh(SCOPE_B, "epoch:b:2")).toBe(false);
    expect(cache.get(SCOPE_A, "epoch:a:1")).toBe(hotA);
    expect(cache.peek(SCOPE_A)?.value).toBe(hotA);
    expect(cache.stats().cachedScopes).toBe(1);
    expect(cache.stats().totalRows).toBe(3);
    expect(cache.stats().staleWithheld).toBe(0);
    expect(cache.stats().misses).toBe(0);
    expect(cache.stats().evictions).toBe(0);
  });
});
