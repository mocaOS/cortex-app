import { afterEach, describe, expect, test } from "bun:test";
import { CortexEngine, generateKeypair, type Embedder, type Reranker } from "../src/index.ts";
import {
  cosineFloat32,
  float32ToBytes,
  int8ToBytes,
  quantizeBinary,
  quantizeInt8,
  uint32ToBytes,
} from "../src/embedder.ts";
import {
  buildScopedVectorIndexFromRawBlobs,
  type ScopedVectorIndex,
} from "../src/p61-shortlist-batch.ts";

const NOW = 1_760_000_000_000;
const engines: CortexEngine[] = [];
afterEach(() => {
  while (engines.length > 0) engines.pop()?.close();
});

interface SnapshotInternals {
  scopedVectorSnapshotFor(
    scopeId: string,
    embedderId: string,
    dim: number,
  ): ScopedVectorIndex | undefined;
  scopedVectorSnapshotCache: Map<string, unknown>;
}
type Gateway = {
  get(sql: string, params?: unknown[]): unknown;
  all(sql: string, params?: unknown[]): unknown;
};
interface TextSpy {
  readEvidenceText(...args: unknown[]): string;
}
const internals = (engine: CortexEngine): SnapshotInternals =>
  engine as unknown as SnapshotInternals;
const gateway = (engine: CortexEngine): Gateway =>
  engine.writeGateway as unknown as Gateway;

function basis(dim: number, index: number): Float32Array {
  const vec = new Float32Array(dim);
  vec[index] = 1;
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

function fixture(scopeId: string, embedder: Embedder, reranker?: Reranker) {
  const engine = new CortexEngine({
    dbPath: ":memory:",
    embedder,
    ...(reranker === undefined ? {} : { reranker }),
  });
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
  const beliefStmt = engine.db.prepare(`
    INSERT INTO beliefs
      (id, scope_id, kind, claim_key, content, content_hash, normalized_content,
       normalized_claim, integrity, standing, author_principal_id,
       owner_principal_id, recorded_at, payload_hash, signature, seq)
    VALUES
      (?, ?, 'fact', ?, ?, ?, ?, ?, 'verified_internal', ?, ?, ?, ?, ?, 'sig', ?)
  `);
  const vectorStmt = engine.db.prepare(`
    INSERT INTO vectors
      (owner_id, owner_type, scope_id, embedder_id, dim, binary, int8, float)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const updateStmt = engine.db.prepare(
    "UPDATE vectors SET binary = ?, int8 = ?, float = ? WHERE owner_id = ?",
  );
  const insertVector = (id: string, ownerType: "evidence" | "belief", vec: Float32Array) => {
    const b = blobs(vec);
    vectorStmt.run(id, ownerType, scopeId, embedder.id, vec.length, b.binary, b.int8, b.float);
  };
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
    insertVector(id, "evidence", vec);
  };
  const insertBelief = (id: string, vec: Float32Array, seq: number, standing = "active") => {
    const content = `belief ${id} standing ${standing}`;
    beliefStmt.run(
      id,
      scopeId,
      `claim-${id}`,
      content,
      `hash_${id}`,
      content.toLowerCase(),
      `claim ${id}`,
      standing,
      signer.principalId,
      signer.principalId,
      NOW,
      `payload_${id}`,
      seq,
    );
    insertVector(id, "belief", vec);
  };
  const updateVector = (id: string, vec: Float32Array) => {
    const b = blobs(vec);
    updateStmt.run(b.binary, b.int8, b.float, id);
  };
  return { engine, embedder, scopeId, signer, insertEvidence, insertBelief, updateVector };
}

describe("vector snapshot cost gate", () => {
  test("fromRawBlobs compacts mostly-empty large slabs while small slabs keep zero-copy subarrays", () => {
    const smallDim = 64;
    const smallCapacity = 200;
    const smallRows = Array.from({ length: 20 }, (_, i) => ({
      id: `small-${String(i).padStart(2, "0")}`,
      scopeId: "scope:a",
      itemType: "evidence" as const,
      floatBytes: float32ToBytes(basis(smallDim, i % smallDim)),
    }));
    const small = buildScopedVectorIndexFromRawBlobs(smallRows, smallDim, smallCapacity);
    expect(small.size).toBe(20);
    const [smallSlab] = small.matchingFlatSlabs(["scope:a"], smallDim);
    expect(smallSlab?.vectorSlab.length).toBe(20 * smallDim);
    // Small over-allocated slabs keep the original backing buffer via subarray.
    expect(smallSlab?.vectorSlab.buffer.byteLength).toBe(smallCapacity * smallDim * 4);
    expect(smallSlab?.binarySlab.length).toBe(20 * Math.ceil(smallDim / 32));

    const largeDim = 2_048;
    const largeCapacity = 2_048;
    const largeRows = Array.from({ length: 10 }, (_, i) => ({
      id: `large-${String(i).padStart(2, "0")}`,
      scopeId: "scope:large",
      itemType: "evidence" as const,
      floatBytes: float32ToBytes(basis(largeDim, i % largeDim)),
    }));
    const large = buildScopedVectorIndexFromRawBlobs(largeRows, largeDim, largeCapacity);
    expect(large.size).toBe(10);
    const [largeSlab] = large.matchingFlatSlabs(["scope:large"], largeDim);
    // >4 MiB backing slab with <=25% capacity filled is copied to release dead tail.
    expect(largeSlab?.vectorSlab.length).toBe(10 * largeDim);
    expect(largeSlab?.vectorSlab.buffer.byteLength).toBe(10 * largeDim * 4);
    expect(largeSlab?.binarySlab.length).toBe(10 * Math.ceil(largeDim / 32));
    expect(largeSlab?.itemTypes.length).toBe(10);
  });

  test("byte cap skips the snapshot independently of small row counts", () => {
    const dim = 1_100_000;
    const vector = basis(dim, 0);
    const embedder = makeEmbedder(`test:oversized@${dim}`, vector);
    const f = fixture("scope:oversized-dim", embedder);
    f.insertEvidence("ev_huge", vector, 1);
    // One row is below the row cap, but min capacity 16 × dim × Float32 exceeds 64 MiB.
    expect(internals(f.engine).scopedVectorSnapshotFor(f.scopeId, embedder.id, dim)).toBeUndefined();
    expect(internals(f.engine).scopedVectorSnapshotCache.size).toBe(0);
  });

  test("failed and underestimated sizing counts skip the snapshot and recall falls back", async () => {
    const dim = 16;
    const query = basis(dim, 0);
    const embedder = makeEmbedder(`test:sizing@${dim}`, query);
    const f = fixture("scope:sizing-probe", embedder);
    f.insertEvidence("ev_target", query, 1, "probe target evidence fallback");
    f.insertEvidence("ev_other", basis(dim, 1), 2, "probe other evidence note");
    const i = internals(f.engine);
    const gw = gateway(f.engine);
    const originalGet = f.engine.writeGateway.get.bind(f.engine.writeGateway);
    let mode: "throw" | number = "throw";
    gw.get = (sql, params = []) => {
      const normalized = sql.replace(/\s+/g, " ").trim();
      if (normalized.startsWith("SELECT COUNT(*) AS n") && normalized.includes("FROM vectors")) {
        if (mode === "throw") throw new Error("sizing count unavailable");
        return { n: mode };
      }
      return originalGet(sql, params);
    };
    try {
      expect(i.scopedVectorSnapshotFor(f.scopeId, embedder.id, dim)).toBeUndefined();
      expect(i.scopedVectorSnapshotCache.size).toBe(0);
      const recalled = await f.engine.recall({
        scopeId: f.scopeId,
        query: "probe target evidence fallback",
        k: 3,
      });
      expect(recalled.status).toBe("ok");
      expect(recalled.items.some((item) => item.id === "ev_target")).toBe(true);
      expect(recalled.stats.vector?.candidates ?? 0).toBeGreaterThanOrEqual(1);
      mode = 1; // underestimates the 2 real rows: overflow must skip the snapshot
      expect(i.scopedVectorSnapshotFor(f.scopeId, embedder.id, dim)).toBeUndefined();
      expect(i.scopedVectorSnapshotCache.size).toBe(0);
    } finally {
      gw.get = originalGet;
    }
  });

  test("small snapshot omits superseded beliefs without copying the slab and refreshes after a raw vector change", async () => {
    const dim = 16;
    const oldVec = basis(dim, 0);
    const newVec = basis(dim, 3);
    let queryVec = oldVec;
    const embedder = makeEmbedder(`test:small@${dim}`, () => queryVec);
    const f = fixture("scope:small-snapshot", embedder);
    f.insertEvidence("ev_small", oldVec, 1, "small scope evidence changed vector probe");
    f.insertBelief("bl_active", basis(dim, 1), 1, "active");
    f.insertBelief("bl_superseded", basis(dim, 2), 2, "superseded");
    const i = internals(f.engine);
    const snapshot = i.scopedVectorSnapshotFor(f.scopeId, embedder.id, dim);
    expect(snapshot?.size).toBe(2);
    const [slab] = snapshot!.matchingFlatSlabs([f.scopeId], dim);
    expect([...slab!.ids].sort()).toEqual(["bl_active", "ev_small"]);
    expect(slab!.ids).not.toContain("bl_superseded");
    expect(slab!.vectorSlab.length).toBe(2 * dim);
    expect(slab!.vectorSlab.buffer.byteLength).toBe(16 * dim * 4);
    f.updateVector("ev_small", newVec);
    const fresh = i.scopedVectorSnapshotFor(f.scopeId, embedder.id, dim);
    expect(fresh).toBeDefined();
    expect(fresh).not.toBe(snapshot);
    const [freshSlab] = fresh!.matchingFlatSlabs([f.scopeId], dim);
    const index = freshSlab!.ids.indexOf("ev_small");
    expect(index).toBeGreaterThanOrEqual(0);
    expect(freshSlab!.vectorSlab[index * dim]).toBe(0);
    expect(freshSlab!.vectorSlab[index * dim + 3]).toBeCloseTo(1, 6);
    expect(freshSlab!.ids).not.toContain("bl_superseded");
    queryVec = newVec;
    const recalled = await f.engine.recall({
      scopeId: f.scopeId,
      query: "small scope evidence changed vector probe",
      k: 3,
    });
    expect(recalled.status).toBe("ok");
    expect(recalled.items.some((item) => item.id === "ev_small")).toBe(true);
  });

  test("raw rows past the row cap purge a warm snapshot; recall hydrates, exact-rescores and refreshes after a raw vector change", async () => {
    const dim = 64;
    let queryVec = basis(dim, 0);
    queryVec[1] = 0.05;
    const trapVec = new Float32Array(dim);
    trapVec[0] = 0.6;
    trapVec[1] = 1;
    // Same binary signature, distinct cosines: Hamming cannot rank them.
    expect(Array.from(quantizeBinary(queryVec))).toEqual(Array.from(quantizeBinary(trapVec)));
    expect(cosineFloat32(queryVec, trapVec)).toBeGreaterThan(0.45);
    expect(cosineFloat32(queryVec, trapVec)).toBeLessThan(0.9);
    const embedder = makeEmbedder(`test:large@${dim}`, () => queryVec, 0.45);
    const f = fixture("scope:large-snapshot", embedder);
    const text = "ordinary warehouse ledger note";
    f.insertEvidence("ev_z_target", new Float32Array(queryVec), 1, text);
    f.insertEvidence("ev_a_trap", trapVec, 2, text);
    const i = internals(f.engine);
    const warm = i.scopedVectorSnapshotFor(f.scopeId, embedder.id, dim);
    expect(warm?.size).toBe(2);
    expect(i.scopedVectorSnapshotCache.size).toBe(1);
    const FILLER = 4_097;
    f.engine.db.transaction(() => {
      for (let n = 0; n < FILLER; n += 1) {
        f.insertEvidence(
          `ev_row_${String(n).padStart(5, "0")}`,
          basis(dim, 4 + (n % (dim - 4))),
          n + 3,
          `archive passage ${n}`,
        );
      }
    });
    expect(i.scopedVectorSnapshotFor(f.scopeId, embedder.id, dim)).toBeUndefined();
    expect(i.scopedVectorSnapshotCache.size).toBe(0);
    expect(f.engine.vectorIndex.size(f.scopeId, embedder.id)).toBe(0);
    const gw = gateway(f.engine);
    const originalAll = f.engine.writeGateway.all.bind(f.engine.writeGateway);
    const allCalls: Array<{ sql: string; params: unknown[] }> = [];
    gw.all = (sql, params = []) => {
      allCalls.push({ sql, params });
      return originalAll(sql, params);
    };
    try {
      const first = await f.engine.recall({
        scopeId: f.scopeId,
        query: "zephyr quartz nebula",
        k: 3,
      });
      expect(first.status).toBe("ok");
      expect(first.items[0]?.id).toBe("ev_z_target");
      expect(first.stats.vector?.candidates ?? 0).toBeGreaterThanOrEqual(2);
      expect(first.stats.vector?.bestScore ?? 0).toBeGreaterThan(0.99);
      expect(f.engine.vectorIndex.size(f.scopeId, embedder.id)).toBe(FILLER + 2);
      // Raw post-warm change: swap target to an orthogonal vector (unique binary
      // bits), then query along a different direction. Stale binary/exact caches miss it.
      const orthVec = new Float32Array(dim);
      orthVec[2] = 1;
      orthVec[3] = 0.2;
      f.updateVector("ev_z_target", orthVec);
      queryVec = new Float32Array(dim);
      queryVec[2] = 0.5;
      queryVec[3] = 1;
      const expectedScore = cosineFloat32(queryVec, orthVec);
      expect(expectedScore).toBeGreaterThan(0.45);
      expect(expectedScore).toBeLessThan(0.9);
      const second = await f.engine.recall({
        scopeId: f.scopeId,
        query: "orthogonal followup inventory",
        k: 3,
      });
      expect(second.status).toBe("ok");
      expect(second.items[0]?.id).toBe("ev_z_target");
      expect(second.stats.vector?.bestScore ?? 0).toBeCloseTo(expectedScore, 3);
      expect(second.stats.vector?.bestScore ?? 0).toBeLessThan(0.9);
      const unbounded = allCalls.filter((call) =>
        /binary,\s*float\s+FROM\s+vectors/i.test(call.sql),
      );
      expect(unbounded).toEqual([]);
      const exact = allCalls.filter((call) =>
        /SELECT owner_id, float FROM vectors WHERE owner_id IN/i.test(call.sql),
      );
      expect(exact.length).toBeGreaterThan(0);
      expect(Math.max(...exact.map((call) => call.params.length))).toBeLessThanOrEqual(64);

      // A governed write on the warm >4,096-row scope must advance the
      // hydrated epoch incrementally instead of forcing a paged reload.
      const deltaVec = new Float32Array(dim);
      deltaVec[6] = 1;
      deltaVec[7] = 0.2;
      queryVec = deltaVec;
      const written = await f.engine.recordEvidence(
        {
          scopeId: f.scopeId,
          content: "governed incremental delta unique warehouse query",
        },
        f.signer,
      );
      allCalls.length = 0;
      const afterWrite = await f.engine.recall({
        scopeId: f.scopeId,
        query: "governed incremental delta unique warehouse query",
        k: 3,
      });
      const pagedReloads = allCalls.filter((call) =>
        /v\.rowid\s+AS\s+rowid/i.test(call.sql),
      );
      expect(pagedReloads).toHaveLength(0);
      expect(afterWrite.status).toBe("ok");
      expect(afterWrite.items[0]?.id).toBe(written.id);
      expect(afterWrite.stats.vector?.bestScore ?? 0).toBeGreaterThan(0.99);
      expect(f.engine.vectorIndex.has(written.id)).toBe(true);
    } finally {
      gw.all = originalAll;
    }
  });

  test("empty-text sampling caps read attempts well below a 4,100+ row scope", async () => {
    const dim = 16;
    const query = basis(dim, 0);
    const embedder = makeEmbedder(`test:sampling@${dim}`, query);
    const reranker: Reranker = {
      id: "test:sampling-adaptive-reranker",
      mode: "onnx",
      async rerank() {
        return [];
      },
    };
    const f = fixture("scope:empty-sampling", embedder, reranker);
    const EMPTY_ROWS = 4_200;
    const lastId = `ev_${String(EMPTY_ROWS).padStart(5, "0")}`;
    f.engine.db.transaction(() => {
      for (let n = 0; n < EMPTY_ROWS; n += 1) {
        f.insertEvidence(
          `ev_${String(n).padStart(5, "0")}`,
          basis(dim, 1),
          n + 1,
          "",
        );
      }
      f.insertEvidence(
        lastId,
        new Float32Array(query),
        EMPTY_ROWS + 1,
        "zephyr quartz nebula last dense hit",
      );
    });
    const total = EMPTY_ROWS + 1;
    const spyTarget = f.engine as unknown as TextSpy;
    const originalRead = spyTarget.readEvidenceText.bind(spyTarget);
    const visited = new Set<string>();
    spyTarget.readEvidenceText = (...args) => {
      if (typeof args[0] === "string") visited.add(args[0]);
      return originalRead(...args);
    };
    try {
      const recalled = await f.engine.recall({
        scopeId: f.scopeId,
        query: "zephyr quartz nebula",
        k: 3,
      });
      expect(recalled.status).toBe("ok");
      expect(recalled.items[0]?.id).toBe(lastId);
      expect(visited.has(lastId)).toBe(true);
      // Each sampling loop is capped at 2,000 attempts; other bounded legs may
      // touch a few extra rows, but far fewer than the full 4,201-row scope.
      expect(visited.size).toBeLessThan(total * 0.75);
    } finally {
      spyTarget.readEvidenceText = originalRead;
    }
  });

  test(
    "cooperative binary hydration yields to concurrent callers and publishes once",
    async () => {
      const dim = 32;
      const initialQuery = basis(dim, 0);
      const deltaVector = new Float32Array(dim);
      deltaVector[2] = 1;
      deltaVector[3] = 0.2;
      const deltaQuery = "delta replay brand new query direction";
      const embedder = makeEmbedder(
        `test:hydrate@${dim}`,
        (text: string) => (text.includes("delta replay") ? deltaVector : initialQuery),
        0.45,
      );
      const f = fixture("scope:cooperative-hydrate", embedder);
      const ROWS = 15_000;
      const targetId = "hydrate_target";
      f.engine.db.transaction(() => {
        f.insertEvidence(targetId, new Float32Array(initialQuery), 1);
        for (let n = 1; n < ROWS; n += 1) {
          f.insertEvidence(
            `hydrate_row_${String(n).padStart(5, "0")}`,
            basis(dim, 1),
            n + 1,
          );
        }
      });
      const gw = gateway(f.engine);
      const originalAll = f.engine.writeGateway.all.bind(f.engine.writeGateway);
      const pagePattern = /v\.rowid\s+AS\s+rowid/i;
      let pageCount = 0;
      let seenWhileLoading = -1;
      let writtenId = "";
      let writeFailure: unknown;
      let resolveYield: () => void = () => {};
      let resolveWrite: () => void = () => {};
      const yielded = new Promise<void>((resolve) => {
        resolveYield = resolve;
      });
      const writeFinished = new Promise<void>((resolve) => {
        resolveWrite = resolve;
      });
      gw.all = (sql, params = []) => {
        if (/FROM vectors v/i.test(sql) && pagePattern.test(sql)) {
          pageCount += 1;
          if (pageCount === 1) {
            setImmediate(() => {
              seenWhileLoading = f.engine.vectorIndex.size(f.scopeId);
              resolveYield();
              void (async () => {
                try {
                  const written = await f.engine.recordEvidence(
                    { scopeId: f.scopeId, content: deltaQuery },
                    f.signer,
                  );
                  writtenId = written.id;
                } catch (error) {
                  writeFailure = error;
                } finally {
                  resolveWrite();
                }
              })();
            });
          }
        }
        return originalAll(sql, params);
      };
      try {
        const results = await Promise.all([
          f.engine.recall({ scopeId: f.scopeId, query: "zephyr quartz nebula", k: 3 }),
          f.engine.recall({
            scopeId: f.scopeId,
            query: "orthogonal followup inventory",
            k: 3,
          }),
        ]);
        await yielded;
        await writeFinished;
        expect(writeFailure).toBeUndefined();
        expect(writtenId.length).toBeGreaterThan(0);
        expect(seenWhileLoading).toBe(0);
        for (const result of results) {
          expect(result.status).toBe("ok");
          expect(result.items[0]?.id).toBe(targetId);
        }
        const deltaRecall = await f.engine.recall({
          scopeId: f.scopeId,
          query: deltaQuery,
          k: 3,
        });
        expect(deltaRecall.status).toBe("ok");
        expect(deltaRecall.items[0]?.id).toBe(writtenId);
        expect(deltaRecall.stats.vector?.bestScore ?? 0).toBeGreaterThan(0.99);
        expect(f.engine.vectorIndex.size(f.scopeId, embedder.id)).toBe(ROWS + 1);
        const expectedPages = Math.ceil(ROWS / 512);
        expect(pageCount).toBeGreaterThanOrEqual(expectedPages - 1);
        expect(pageCount).toBeLessThanOrEqual(expectedPages + 2);
      } finally {
        gw.all = originalAll;
      }
    },
    30_000,
  );
});
