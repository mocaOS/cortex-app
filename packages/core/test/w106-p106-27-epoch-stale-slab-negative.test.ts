import { afterEach, describe, expect, test } from "bun:test";
import { CortexEngine, generateKeypair, type Embedder } from "../src/index.ts";
import {
  float32ToBytes,
  int8ToBytes,
  quantizeBinary,
  quantizeInt8,
  uint32ToBytes,
} from "../src/embedder.ts";
import { readScopeEpochTuple } from "../src/scope-epochs.ts";
import { VectorChurnTracker, type VectorCommittedHead } from "../src/p97-vector-delta.ts";
import type { ScopedVectorIndex } from "../src/p61-shortlist-batch.ts";

const NOW = 1_760_000_000_000;
const DIM = 16;
const SCOPE_A = "scope:w106-p106-27-a";
const SCOPE_B = "scope:w106-p106-27-b";
const EMBEDDER_ID = `test:w106-p106-27@${DIM}`;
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
  scopedVectorSnapshotCache: Map<string, { watermark: string; index: ScopedVectorIndex }>;
}
const internals = (engine: CortexEngine): SnapshotInternals =>
  engine as unknown as SnapshotInternals;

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

function fixture(scopeIds: string[], embedder: Embedder) {
  const engine = new CortexEngine({ dbPath: ":memory:", embedder, now: () => NOW });
  engines.push(engine);
  const signer = generateKeypair("human:w106-p106-27", "human");
  engine.registerPrincipal(signer);
  for (const scopeId of scopeIds) {
    engine.createScope({ id: scopeId, name: scopeId, kind: "private" }, signer);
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
  const updateVectorStmt = engine.db.prepare(
    "UPDATE vectors SET binary = ?, int8 = ?, float = ? WHERE owner_id = ?",
  );
  const insertEvidence = (
    scopeId: string,
    id: string,
    vec: Float32Array,
    seq: number,
    content: string,
    embedderId = embedder.id,
    dim = vec.length,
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
      embedderId,
      dim,
      seq,
    );
    const b = blobs(vec);
    vectorStmt.run(id, "evidence", scopeId, embedderId, dim, b.binary, b.int8, b.float);
  };
  const rawUpdateVector = (id: string, vec: Float32Array) => {
    const b = blobs(vec);
    updateVectorStmt.run(b.binary, b.int8, b.float, id);
  };
  return {
    engine,
    embedder,
    signer,
    insertEvidence,
    rawUpdateVector,
  };
}

function slabDirection(
  index: ScopedVectorIndex,
  scopeId: string,
  dim: number,
  id: string,
): number[] | undefined {
  const [slab] = index.matchingFlatSlabs([scopeId], dim);
  if (!slab) return undefined;
  const at = slab.ids.indexOf(id);
  if (at < 0) return undefined;
  return Array.from(slab.vectorSlab.subarray(at * dim, (at + 1) * dim));
}

function triggerRow(engine: CortexEngine, name: string): { sql: string | null } | null {
  return (
    engine.db
      .prepare("SELECT sql FROM sqlite_master WHERE type = 'trigger' AND name = ?")
      .get<{ sql: string | null }>(name) ?? null
  );
}

describe("p106-27 raw unlogged vector write", () => {
  test("N1a: raw SQL UPDATE bypassing WriteGateway invalidates the warm slab and rebuilds", async () => {
    const dim = DIM;
    const oldVec = basis(dim, 0);
    const newVec = basis(dim, 3);
    let queryVec = oldVec;
    const embedder = makeEmbedder(EMBEDDER_ID, () => queryVec, 0.45);
    const f = fixture([SCOPE_A], embedder);
    f.insertEvidence(SCOPE_A, "ev_raw", oldVec, 1, "opaque archive note alpha");

    const warm = internals(f.engine).scopedVectorSnapshotFor(SCOPE_A, EMBEDDER_ID, dim);
    expect(warm?.size).toBe(1);
    expect(internals(f.engine).scopedVectorSnapshotCache.size).toBe(1);
    const tupleBefore = readScopeEpochTuple(f.engine.db, SCOPE_A, [
      "vectors",
      "evidence",
      "beliefs",
    ]);
    expect(tupleBefore).not.toBeNull();

    // Bypasses WriteGateway AND noteScopeWrite: only the SQLite trigger may move.
    f.rawUpdateVector("ev_raw", newVec);
    queryVec = newVec;

    const tupleAfter = readScopeEpochTuple(f.engine.db, SCOPE_A, [
      "vectors",
      "evidence",
      "beliefs",
    ]);
    expect(tupleAfter).not.toBeNull();
    expect(tupleAfter).not.toBe(tupleBefore);

    const fresh = internals(f.engine).scopedVectorSnapshotFor(SCOPE_A, EMBEDDER_ID, dim);
    expect(fresh).toBeDefined();
    expect(fresh).not.toBe(warm);
    expect(slabDirection(fresh!, SCOPE_A, dim, "ev_raw")?.[3]).toBeCloseTo(1, 5);
    expect(slabDirection(fresh!, SCOPE_A, dim, "ev_raw")?.[0]).toBeCloseTo(0, 5);

    const recalled = await f.engine.recall({
      scopeId: SCOPE_A,
      query: "zephyr quartz nova raw vector probe",
      k: 3,
    });
    expect(recalled.items[0]?.id).toBe("ev_raw");
    expect(recalled.stats.vector?.bestScore ?? 0).toBeGreaterThan(0.99);
  });

  test("N1b: same-named no-op epoch trigger makes coverage mismatch; warm slab must not be reused", async () => {
    const dim = DIM;
    const oldVec = basis(dim, 0);
    const newVec = basis(dim, 4);
    let queryVec = oldVec;
    const embedder = makeEmbedder(EMBEDDER_ID, () => queryVec, 0.45);
    const f = fixture([SCOPE_A], embedder);
    f.insertEvidence(SCOPE_A, "ev_noop", oldVec, 1, "opaque warehouse note beta");

    const warm = internals(f.engine).scopedVectorSnapshotFor(SCOPE_A, EMBEDDER_ID, dim);
    expect(warm?.size).toBe(1);
    expect(internals(f.engine).scopedVectorSnapshotCache.size).toBe(1);

    // Replace the vectors _upd epoch trigger with a same-named no-op body. Name
    // presence alone is not coverage: this trigger never bumps the epoch.
    expect(triggerRow(f.engine, "trg_scope_epoch_vectors_upd")).not.toBeNull();
    f.engine.db.exec(`
      DROP TRIGGER trg_scope_epoch_vectors_upd;
      CREATE TRIGGER trg_scope_epoch_vectors_upd
      AFTER UPDATE ON vectors BEGIN SELECT 1; END;
    `);

    f.rawUpdateVector("ev_noop", newVec);
    queryVec = newVec;

    // Coverage is incomplete/tampered; the tuple must fail closed (null) rather
    // than reporting a covered epoch for a no-op trigger.
    expect(
      readScopeEpochTuple(f.engine.db, SCOPE_A, ["vectors", "evidence", "beliefs"]),
    ).toBeNull();

    const fresh = internals(f.engine).scopedVectorSnapshotFor(SCOPE_A, EMBEDDER_ID, dim);
    expect(fresh).toBeDefined();
    expect(fresh).not.toBe(warm);
    expect(slabDirection(fresh!, SCOPE_A, dim, "ev_noop")?.[4]).toBeCloseTo(1, 5);
    expect(slabDirection(fresh!, SCOPE_A, dim, "ev_noop")?.[0]).toBeCloseTo(0, 5);

    const recalled = await f.engine.recall({
      scopeId: SCOPE_A,
      query: "zephyr quartz nova noop trigger probe",
      k: 3,
    });
    expect(recalled.items[0]?.id).toBe("ev_noop");
    expect(recalled.stats.vector?.bestScore ?? 0).toBeGreaterThan(0.99);
  });

  test("matched recovery control: unrelated-scope raw write keeps scope A warm; governed write refreshes it", async () => {
    const dim = DIM;
    const oldVec = basis(dim, 0);
    const otherVec = basis(dim, 2);
    const governedVec = basis(dim, 5);
    let queryVec = oldVec;
    const embedder = makeEmbedder(EMBEDDER_ID, () => queryVec, 0.45);
    const f = fixture([SCOPE_A, SCOPE_B], embedder);
    f.insertEvidence(SCOPE_A, "ev_keep", oldVec, 1, "opaque archive note gamma");
    f.insertEvidence(SCOPE_B, "ev_other", oldVec, 1, "opaque archive note delta");

    const warmA = internals(f.engine).scopedVectorSnapshotFor(SCOPE_A, EMBEDDER_ID, dim);
    expect(warmA?.size).toBe(1);

    // Raw mutation in an unrelated scope must not blanket-invalidate A.
    f.rawUpdateVector("ev_other", otherVec);
    const stillWarmA = internals(f.engine).scopedVectorSnapshotFor(SCOPE_A, EMBEDDER_ID, dim);
    expect(stillWarmA).toBe(warmA);
    expect(internals(f.engine).scopedVectorSnapshotCache.size).toBe(1);

    // A governed WriteGateway vector write refreshes A through the normal path.
    const b = blobs(governedVec);
    f.engine.writeGateway.insertVector({
      ownerId: "ev_keep",
      ownerType: "evidence",
      scopeId: SCOPE_A,
      embedderId: EMBEDDER_ID,
      dim,
      binary: b.binary,
      int8: b.int8,
      float: b.float,
    });
    queryVec = governedVec;
    const freshA = internals(f.engine).scopedVectorSnapshotFor(SCOPE_A, EMBEDDER_ID, dim);
    expect(freshA).toBeDefined();
    expect(freshA).not.toBe(warmA);
    expect(slabDirection(freshA!, SCOPE_A, dim, "ev_keep")?.[5]).toBeCloseTo(1, 5);
    const recalled = await f.engine.recall({
      scopeId: SCOPE_A,
      query: "zephyr quartz nova governed write probe",
      k: 3,
    });
    expect(recalled.items[0]?.id).toBe("ev_keep");
    expect(recalled.stats.vector?.bestScore ?? 0).toBeGreaterThan(0.99);
  });
});

interface StampOptions {
  embedderId: string;
  dim: number;
  generation: number;
  rawWriteEpoch: number;
  coverage: boolean;
}

function stampedHead(
  epoch: string,
  committedRows: number,
  writerId: string,
  stamp: StampOptions,
): VectorCommittedHead {
  const stampDigest = `${stamp.embedderId}@${stamp.dim}@g${stamp.generation}@r${stamp.rawWriteEpoch}@${stamp.coverage ? "covered" : "unknown"}`;
  const nested = {
    embedderId: stamp.embedderId,
    embedder_id: stamp.embedderId,
    embedder: stamp.embedderId,
    dim: stamp.dim,
    dimension: stamp.dim,
    indexGeneration: stamp.generation,
    generation: stamp.generation,
    rawWriteEpoch: stamp.rawWriteEpoch,
    raw_write_epoch: stamp.rawWriteEpoch,
    triggerCoverage: stamp.coverage,
    coverage: stamp.coverage,
    triggersCovered: stamp.coverage,
    triggerCoverageComplete: stamp.coverage,
    coverageStatus: stamp.coverage ? "covered" : "unknown",
    triggerCoverageStatus: stamp.coverage ? "covered" : "unknown",
    stampDigest,
  };
  return {
    epoch,
    committedRows,
    writerId,
    ...nested,
    stamp: nested,
    indexStamp: nested,
  } as unknown as VectorCommittedHead;
}

function stampedEvent(
  scopeId: string,
  epoch: string,
  writerId: string,
  deltaRows: number,
  stamp: StampOptions,
  pagesRead: number,
) {
  return {
    scopeId,
    writerId,
    epoch,
    deltaRows,
    pagesRead,
    ...(stampedHead(epoch, deltaRows, writerId, stamp) as unknown as Record<string, unknown>),
  };
}

const STAMP_A: StampOptions = {
  embedderId: "test:embed-a@16",
  dim: 16,
  generation: 1,
  rawWriteEpoch: 5,
  coverage: true,
};

describe("p106-27 embedder id / dimension stamp changes", () => {
  test("N2a: embedder ID change on the same epoch and bounded delta must force full rebuild", () => {
    const tracker = new VectorChurnTracker({ processId: "writer-local" });
    const initial = tracker.observeCommittedHead(
      SCOPE_A,
      stampedHead("generation-1", 100, "writer-local", STAMP_A),
    );
    expect(initial).toMatchObject({ mode: "full_rebuild", reason: "initial_load" });

    const changedId = tracker.observeCommittedHead(
      SCOPE_A,
      stampedHead("generation-1", 101, "writer-local", {
        ...STAMP_A,
        embedderId: "test:embed-b@16",
      }),
    );
    expect(changedId.mode).toBe("full_rebuild");
    expect(changedId.reason).not.toBe("delta_within_bound");
    expect(changedId.replayEligible).toBe(false);
    expect(changedId.telemetry.fullReloads).toBeGreaterThan(initial.telemetry.fullReloads);
    expect(changedId.telemetry.incrementalUpdates).toBe(0);

    const changeTracker = new VectorChurnTracker({ processId: "writer-local" });
    changeTracker.recordCommittedChange(
      stampedEvent(SCOPE_A, "generation-1", "writer-local", 1, STAMP_A, 1),
    );
    const eventChangedId = changeTracker.recordCommittedChange(
      stampedEvent(
        SCOPE_A,
        "generation-1",
        "writer-local",
        1,
        { ...STAMP_A, embedderId: "test:embed-b@16" },
        1,
      ),
    );
    expect(eventChangedId.mode).toBe("full_rebuild");
    expect(eventChangedId.replayEligible).toBe(false);
    expect(eventChangedId.telemetry.incrementalUpdates).toBe(0);
  });

  test("N2b: dimension change on the same epoch and bounded delta must force full rebuild", () => {
    const tracker = new VectorChurnTracker({ processId: "writer-local" });
    const initial = tracker.observeCommittedHead(
      SCOPE_A,
      stampedHead("generation-1", 100, "writer-local", STAMP_A),
    );
    expect(initial).toMatchObject({ mode: "full_rebuild", reason: "initial_load" });

    const changedDim = tracker.observeCommittedHead(
      SCOPE_A,
      stampedHead("generation-1", 101, "writer-local", { ...STAMP_A, dim: 32 }),
    );
    expect(changedDim.mode).toBe("full_rebuild");
    expect(changedDim.reason).not.toBe("delta_within_bound");
    expect(changedDim.replayEligible).toBe(false);
    expect(changedDim.telemetry.fullReloads).toBeGreaterThan(initial.telemetry.fullReloads);
    expect(changedDim.telemetry.incrementalUpdates).toBe(0);

    const changeTracker = new VectorChurnTracker({ processId: "writer-local" });
    changeTracker.recordCommittedChange(
      stampedEvent(SCOPE_A, "generation-1", "writer-local", 1, STAMP_A, 1),
    );
    const eventChangedDim = changeTracker.recordCommittedChange(
      stampedEvent(
        SCOPE_A,
        "generation-1",
        "writer-local",
        1,
        { ...STAMP_A, dim: 32 },
        1,
      ),
    );
    expect(eventChangedDim.mode).toBe("full_rebuild");
    expect(eventChangedDim.replayEligible).toBe(false);
    expect(eventChangedDim.telemetry.incrementalUpdates).toBe(0);
  });

  test("N2c: engine dimension change invalidates warm recall/cache instead of serving old slab response", async () => {
    const dims = { current: 16 };
    let queryCalls = 0;
    const mutableEmbedder = {
      id: "test:mutable-dim",
      get dim() {
        return dims.current;
      },
      minCosine: 0.45,
      async embed(_text: string) {
        queryCalls += 1;
        const vec = new Float32Array(dims.current);
        vec[0] = 1;
        return vec;
      },
      async embedBatch(texts: string[]) {
        return Promise.all(texts.map((text) => (this as any).embed(text)));
      },
    } as unknown as Embedder;
    const f = fixture([SCOPE_A], mutableEmbedder);
    const oldVec = basis(16, 0);
    f.insertEvidence(
      SCOPE_A,
      "ev_dim",
      oldVec,
      1,
      "opaque archive note epsilon",
      mutableEmbedder.id,
      16,
    );

    const warm = await f.engine.recall({
      scopeId: SCOPE_A,
      query: "zephyr quartz nova dimension probe",
      k: 3,
    });
    expect(warm.items[0]?.id).toBe("ev_dim");
    queryCalls = 0;

    // Same engine embedder identity but dimension changed (16 -> 8). A warm
    // slab/response from the old 16-d space must not be reused.
    dims.current = 8;
    const afterDimChange = await f.engine.recall({
      scopeId: SCOPE_A,
      query: "zephyr quartz nova dimension probe",
      k: 3,
    });
    // A cache hit on the old 16-d slab would answer without embedding. Any
    // verified rebuild/re-embed after the dim switch re-runs the query embedder.
    expect(queryCalls).toBeGreaterThan(0);
    expect(afterDimChange.status).toBeDefined();
  });

  test("matched recovery control: matching embedder/dim/generation/raw epoch stays incremental", () => {
    const head = (epoch: string, committedRows: number): VectorCommittedHead => ({
      epoch,
      committedRows,
      writerId: "writer-local",
    });
    const tracker = new VectorChurnTracker({ processId: "writer-local" });
    const initial = tracker.observeCommittedHead(SCOPE_A, head("generation-1", 100));
    expect(initial).toMatchObject({ mode: "full_rebuild", reason: "initial_load" });

    const compatible = tracker.observeCommittedHead(SCOPE_A, head("generation-1", 101));
    expect(compatible).toMatchObject({
      mode: "incremental",
      reason: "delta_within_bound",
      replayEligible: true,
      deltaRows: 1,
    });
    expect(compatible.telemetry.incrementalUpdates).toBe(1);
    expect(compatible.telemetry.fullReloads).toBe(1);

    const changeTracker = new VectorChurnTracker({ processId: "writer-local" });
    const first = changeTracker.recordCommittedChange({
      scopeId: SCOPE_A,
      writerId: "writer-local",
      epoch: "generation-1",
      deltaRows: 1,
      pagesRead: 1,
    });
    expect(first).toMatchObject({ mode: "incremental", replayEligible: true });
    const second = changeTracker.recordCommittedChange({
      scopeId: SCOPE_A,
      writerId: "writer-local",
      epoch: "generation-1",
      deltaRows: 1,
      pagesRead: 1,
    });
    expect(second).toMatchObject({
      mode: "incremental",
      replayEligible: true,
      deltaRows: 1,
    });
    expect(second.telemetry.incrementalUpdates).toBe(2);
  });
});
