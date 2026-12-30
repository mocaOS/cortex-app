/**
 * Wave 112 Lane 4 (p112-28) — independent negative Bun test for ScopedVectorIndex
 * grow/trim slab accounting.
 *
 * Tight-cap counterexamples:
 *   C1  One byte under the exact old+next grow peak
 *       (Layout(64,128).total + Layout(64,256).total - 1) must refuse the grow
 *       with VectorSlabRefusedError before allocating next-capacity arrays,
 *       release every active initial/grow reservation, and keep peak <= cap.
 *   C2  Trim compaction copy on a >4 MiB mostly-empty slab under an exact
 *       current-layout cap must not .slice() an unaccounted copy: it must either
 *       throw VectorSlabRefusedError (zero leaked tokens) or keep zero-copy
 *       subarray views under the original backing buffers and reservation.
 *   C3  Engine maxVectorSlabBytes tight cap across a trim compaction copy must
 *       enforce the same fail-closed behavior, never exceed the cap in
 *       reservedSlabBytes/peakReservedSlabBytes, and release every initial,
 *       grow and trim token on close.
 *
 * Matched sufficient-cap recovery controls (R1/R2/R3) use the same fixtures
 * and change only the cap to the exact old+copy peak, proving the negative
 * assertions reject only the over-cap copies, not grow/trim in general.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { CortexEngine, generateKeypair, type Embedder } from "../src/index.ts";
import {
  float32ToBytes,
  int8ToBytes,
  quantizeBinary,
  quantizeInt8,
  uint32ToBytes,
} from "../src/embedder.ts";
import {
  VectorSlabRefusedError,
  buildScopedVectorIndexFromRawBlobs,
  scopedVectorSlabLayout,
  type RawScopedVectorBlobRow,
  type ScopedVectorIndex,
} from "../src/p61-shortlist-batch.ts";
import {
  VectorSlabAccountant,
  type VectorSlabReservationToken,
  type VectorSlabReserveRequest,
} from "../src/vector-slab-accountant.ts";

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

class RecordingAccountant extends VectorSlabAccountant {
  readonly requests: VectorSlabReserveRequest[] = [];

  override reserveMany(
    reqs: readonly VectorSlabReserveRequest[],
  ): VectorSlabReservationToken[] | undefined {
    for (const req of reqs) {
      this.requests.push({
        category: req.category,
        bytes: req.bytes,
        scopeId: req.scopeId ?? null,
        label: req.label,
      });
    }
    return super.reserveMany(reqs);
  }

  requestsFor(category: VectorSlabReserveRequest["category"]): VectorSlabReserveRequest[] {
    return this.requests.filter((req) => req.category === category);
  }

  sumBytesFor(category: VectorSlabReserveRequest["category"]): number {
    return this.requestsFor(category).reduce((sum, req) => sum + req.bytes, 0);
  }
}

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

function makeRawRows(dim: number, count: number, scopeId: string): RawScopedVectorBlobRow[] {
  const rows: RawScopedVectorBlobRow[] = [];
  for (let i = 0; i < count; i += 1) {
    rows.push({
      id: `row-${String(i).padStart(4, "0")}`,
      scopeId,
      itemType: "evidence",
      floatBytes: float32ToBytes(basis(dim, i)),
    });
  }
  return rows;
}

function reserveInitial(
  accountant: VectorSlabAccountant,
  dim: number,
  expectedCount: number,
  scopeId: string,
): { layout: ReturnType<typeof scopedVectorSlabLayout>; tokens: VectorSlabReservationToken[] } {
  const layout = scopedVectorSlabLayout(dim, expectedCount);
  const tokens = accountant.reserveMany([
    {
      category: "floatSnapshots",
      bytes: layout.vectorSlab,
      scopeId,
      label: "p112-28-initial-float",
    },
    {
      category: "auxiliaryTypedArrays",
      bytes: layout.binarySlab + layout.normSqs + layout.itemTypes,
      scopeId,
      label: "p112-28-initial-aux",
    },
  ]);
  if (tokens === undefined) throw new Error("initial slab layout must fit the cap");
  return { layout, tokens };
}

function assertReleased(accountant: VectorSlabAccountant, cap: number): void {
  const stats = accountant.snapshot();
  expect(stats.reservedBytes).toBe(0);
  expect(stats.activeReservations).toBe(0);
  expect(stats.compactionBytes).toBe(0);
  expect(stats.peakReservedBytes).toBeLessThanOrEqual(cap);
  expect(() => accountant.assertAtOrUnderLimit()).not.toThrow();
}

function makeEmbedder(id: string, vector: Float32Array): Embedder {
  return {
    id,
    dim: vector.length,
    minCosine: 0,
    async embed() {
      return new Float32Array(vector);
    },
    async embedBatch(texts: string[]) {
      return texts.map(() => new Float32Array(vector));
    },
  };
}

function engineFixture(scopeId: string, embedder: Embedder, maxVectorSlabBytes: number) {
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
  return { engine, embedder, scopeId, signer, insertEvidence, insertBelief };
}

interface SnapshotInternals {
  scopedVectorSnapshotFor(
    scopeId: string,
    embedderId: string,
    dim: number,
  ): ScopedVectorIndex | undefined;
  scopedVectorSnapshotCache: Map<string, unknown>;
}

const internals = (engine: CortexEngine): SnapshotInternals =>
  engine as unknown as SnapshotInternals;

function seedEngineTrimFixture(scopeId: string, embedder: Embedder, maxVectorSlabBytes: number) {
  const dim = embedder.dim;
  const activeRows = 10;
  const deadRows = 590;
  const f = engineFixture(scopeId, embedder, maxVectorSlabBytes);
  const targetId = "ev_p112_28_target";
  f.engine.db.transaction(() => {
    f.insertEvidence(targetId, basis(dim, 0), 1, "zephyr quartz nebula target");
    for (let i = 1; i < activeRows; i += 1) {
      f.insertEvidence(`ev_p112_28_alive_${i}`, basis(dim, i + 1), i + 1, `active passage ${i}`);
    }
    for (let i = 0; i < deadRows; i += 1) {
      f.insertBelief(`bl_p112_28_dead_${i}`, basis(dim, i + 2), 1000 + i, "superseded");
    }
  });
  return { ...f, targetId, dim, activeRows };
}

describe("p112-28 slab grow/trim accounting negative counterexamples", () => {
  test("C1 grow one-byte-under old+next peak refuses, releases all tokens, and never exceeds cap", () => {
    const dim = 64;
    const expected = 128;
    const rows = 129;
    const scopeId = "scope:p112-28-grow-neg";
    const layoutOld = scopedVectorSlabLayout(dim, expected);
    const layoutNext = scopedVectorSlabLayout(dim, expected * 2);
    expect(layoutNext.capacity).toBe(256);
    const cap = layoutOld.totalBytes + layoutNext.totalBytes - 1;
    const accountant = new RecordingAccountant(cap);
    const initial = reserveInitial(accountant, dim, expected, scopeId);
    expect(accountant.reservedBytes).toBe(layoutOld.totalBytes);
    expect(accountant.reservedBytes).toBeLessThanOrEqual(cap);

    const rawRows = makeRawRows(dim, rows, scopeId);
    let built: ScopedVectorIndex | undefined;
    let thrown: unknown;
    try {
      built = buildScopedVectorIndexFromRawBlobs(rawRows, dim, expected, {
        accountant,
        scopeId,
        tokens: initial.tokens,
      });
    } catch (error) {
      thrown = error;
    }

    expect(thrown).toBeInstanceOf(VectorSlabRefusedError);
    expect(built).toBeUndefined();
    expect(accountant.requestsFor("compactionCopies").length).toBeGreaterThan(0);
    expect(accountant.peakReservedBytes).toBeLessThanOrEqual(cap);
    const refusedStats = accountant.snapshot();
    expect(refusedStats.refusals).toBeGreaterThanOrEqual(1);
    expect(refusedStats.reservedBytes).toBe(0);
    expect(refusedStats.activeReservations).toBe(0);
    expect(refusedStats.compactionBytes).toBe(0);
    expect(() => accountant.assertAtOrUnderLimit()).not.toThrow();

    // Releasing caller tokens is idempotent and still leaves zero reservation.
    accountant.releaseMany(initial.tokens);
    assertReleased(accountant, cap);
  });

  test("R1 exact-fit old+next cap allows doubled grow and reconciles final tokens", () => {
    const dim = 64;
    const expected = 128;
    const rows = 129;
    const scopeId = "scope:p112-28-grow-recovery";
    const layoutOld = scopedVectorSlabLayout(dim, expected);
    const layoutNext = scopedVectorSlabLayout(dim, expected * 2);
    const cap = layoutOld.totalBytes + layoutNext.totalBytes;
    const accountant = new RecordingAccountant(cap);
    const initial = reserveInitial(accountant, dim, expected, scopeId);
    const rawRows = makeRawRows(dim, rows, scopeId);

    const index = buildScopedVectorIndexFromRawBlobs(rawRows, dim, expected, {
      accountant,
      scopeId,
      tokens: initial.tokens,
    });
    expect(index.size).toBe(rows);
    const [slab] = index.matchingFlatSlabs([scopeId], dim);
    expect(slab).toBeDefined();
    if (!slab) throw new Error("missing grown slab");
    expect(slab.ids.length).toBe(rows);
    expect(slab.ids[0]).toBe("row-0000");
    expect(slab.ids[rows - 1]).toBe("row-0128");
    expect(slab.vectorSlab.length).toBe(rows * dim);
    expect(slab.vectorSlab.buffer.byteLength).toBe(layoutNext.vectorSlab);
    expect(slab.binarySlab.buffer.byteLength).toBe(layoutNext.binarySlab);
    expect(slab.normSqs.buffer.byteLength).toBe(layoutNext.normSqs);
    expect(slab.itemTypes.buffer.byteLength).toBe(layoutNext.itemTypes);
    expect(slab.vectorSlab[(rows - 1) * dim]).toBeCloseTo(1, 6);

    const stats = accountant.snapshot();
    expect(stats.peakReservedBytes).toBe(cap);
    expect(stats.reservedBytes).toBe(layoutNext.totalBytes);
    expect(stats.floatSnapshotBytes).toBe(layoutNext.vectorSlab);
    expect(stats.auxBytes).toBe(layoutNext.binarySlab + layoutNext.normSqs + layoutNext.itemTypes);
    expect(stats.compactionBytes).toBe(0);
    expect(accountant.sumBytesFor("compactionCopies")).toBe(layoutNext.totalBytes);

    index.releaseSlabTokens();
    accountant.releaseMany(initial.tokens);
    assertReleased(accountant, cap);
  });

  test("C2 trim compaction copy under exact-current-slab cap refuses without slice copy or leaked token", () => {
    const dim = 2048;
    const expected = 2048;
    const rows = 10;
    const scopeId = "scope:p112-28-trim-neg";
    const layoutFull = scopedVectorSlabLayout(dim, expected);
    const layoutCompact = scopedVectorSlabLayout(dim, rows);
    expect(layoutFull.vectorSlab).toBeGreaterThan(4 * 1024 * 1024);
    expect(rows * 4).toBeLessThanOrEqual(layoutFull.capacity);
    const cap = layoutFull.totalBytes;
    const accountant = new RecordingAccountant(cap);
    const initial = reserveInitial(accountant, dim, expected, scopeId);
    expect(accountant.reservedBytes).toBe(cap);
    const rawRows = makeRawRows(dim, rows, scopeId);

    let built: ScopedVectorIndex | undefined;
    let thrown: unknown;
    try {
      built = buildScopedVectorIndexFromRawBlobs(rawRows, dim, expected, {
        accountant,
        scopeId,
        tokens: initial.tokens,
      });
    } catch (error) {
      thrown = error;
    }

    expect(accountant.peakReservedBytes).toBeLessThanOrEqual(cap);
    if (thrown !== undefined) {
      expect(thrown).toBeInstanceOf(VectorSlabRefusedError);
      expect(built).toBeUndefined();
      assertReleased(accountant, cap);
    } else {
      expect(built).toBeDefined();
      const index = built as ScopedVectorIndex;
      expect(index.size).toBe(rows);
      const [slab] = index.matchingFlatSlabs([scopeId], dim);
      expect(slab).toBeDefined();
      if (!slab) throw new Error("missing trim slab");
      // Refused compaction must keep zero-copy subarray views over the full
      // initial backing buffers, not an unaccounted .slice() copy.
      expect(slab.vectorSlab.length).toBe(rows * dim);
      expect(slab.vectorSlab.buffer.byteLength).toBe(layoutFull.vectorSlab);
      expect(slab.binarySlab.length).toBe(rows * Math.ceil(dim / 32));
      expect(slab.binarySlab.buffer.byteLength).toBe(layoutFull.binarySlab);
      expect(slab.normSqs.length).toBe(rows);
      expect(slab.normSqs.buffer.byteLength).toBe(layoutFull.normSqs);
      expect(slab.itemTypes.length).toBe(rows);
      expect(slab.itemTypes.buffer.byteLength).toBe(layoutFull.itemTypes);
      expect(slab.ids).toEqual(rawRows.map((row) => row.id));
      expect(slab.vectorSlab[0]).toBeCloseTo(1, 6);

      const stats = accountant.snapshot();
      expect(stats.reservedBytes).toBe(layoutFull.totalBytes);
      expect(stats.floatSnapshotBytes).toBe(layoutFull.vectorSlab);
      expect(stats.auxBytes).toBe(
        layoutFull.binarySlab + layoutFull.normSqs + layoutFull.itemTypes,
      );
      expect(stats.compactionBytes).toBe(0);
      expect(stats.peakReservedBytes).toBeLessThanOrEqual(cap);
      expect(accountant.requestsFor("compactionCopies").length).toBeGreaterThan(0);
      expect(accountant.sumBytesFor("compactionCopies")).toBeGreaterThan(0);

      index.releaseSlabTokens();
      accountant.releaseMany(initial.tokens);
      assertReleased(accountant, cap);
    }
  });

  test("R2 sufficient cap allows trim compaction with copy reservation and post-trim reconciliation", () => {
    const dim = 2048;
    const expected = 2048;
    const rows = 10;
    const scopeId = "scope:p112-28-trim-recovery";
    const layoutFull = scopedVectorSlabLayout(dim, expected);
    const layoutCompact = scopedVectorSlabLayout(dim, rows);
    const cap = layoutFull.totalBytes + layoutCompact.totalBytes;
    const accountant = new RecordingAccountant(cap);
    const initial = reserveInitial(accountant, dim, expected, scopeId);
    const rawRows = makeRawRows(dim, rows, scopeId);

    const index = buildScopedVectorIndexFromRawBlobs(rawRows, dim, expected, {
      accountant,
      scopeId,
      tokens: initial.tokens,
    });
    expect(index.size).toBe(rows);
    const [slab] = index.matchingFlatSlabs([scopeId], dim);
    expect(slab).toBeDefined();
    if (!slab) throw new Error("missing compacted slab");
    expect(slab.vectorSlab.length).toBe(rows * dim);
    expect(slab.vectorSlab.buffer.byteLength).toBe(layoutCompact.vectorSlab);
    expect(slab.binarySlab.buffer.byteLength).toBe(layoutCompact.binarySlab);
    expect(slab.normSqs.buffer.byteLength).toBe(layoutCompact.normSqs);
    expect(slab.itemTypes.buffer.byteLength).toBe(layoutCompact.itemTypes);
    expect(slab.ids).toEqual(rawRows.map((row) => row.id));
    expect(slab.vectorSlab[0]).toBeCloseTo(1, 6);

    const stats = accountant.snapshot();
    expect(stats.peakReservedBytes).toBe(cap);
    expect(stats.reservedBytes).toBe(layoutCompact.totalBytes);
    expect(stats.floatSnapshotBytes).toBe(layoutCompact.vectorSlab);
    expect(stats.auxBytes).toBe(
      layoutCompact.binarySlab + layoutCompact.normSqs + layoutCompact.itemTypes,
    );
    expect(stats.compactionBytes).toBe(0);
    expect(accountant.sumBytesFor("compactionCopies")).toBe(layoutCompact.totalBytes);

    index.releaseSlabTokens();
    accountant.releaseMany(initial.tokens);
    assertReleased(accountant, cap);
  });

  test("C3 tight maxVectorSlabBytes refuses engine trim compaction copy without over-cap peak or leaked tokens", async () => {
    const dim = 2048;
    const expected = 600;
    const activeRows = 10;
    const layoutFull = scopedVectorSlabLayout(dim, expected);
    const layoutCompact = scopedVectorSlabLayout(dim, activeRows);
    const cap = layoutFull.totalBytes;
    expect(layoutFull.vectorSlab).toBeGreaterThan(4 * 1024 * 1024);
    expect(activeRows * 4).toBeLessThanOrEqual(layoutFull.capacity);
    const embedder = makeEmbedder(`test:p112-28-trim-neg@${dim}`, basis(dim, 0));
    const scopeId = "scope:p112-28-engine-trim-neg";
    const f = seedEngineTrimFixture(scopeId, embedder, cap);

    const snapshot = internals(f.engine).scopedVectorSnapshotFor(scopeId, embedder.id, dim);
    const stats = f.engine.vectorSlabStats();
    expect(stats.capBytes).toBe(cap);
    expect(stats.reservedBytes).toBeLessThanOrEqual(cap);
    expect(stats.peakReservedBytes).toBeLessThanOrEqual(cap);
    expect(f.engine.reservedSlabBytes).toBeLessThanOrEqual(cap);
    expect(f.engine.peakReservedSlabBytes).toBeLessThanOrEqual(cap);

    if (snapshot === undefined) {
      expect(internals(f.engine).scopedVectorSnapshotCache.size).toBe(0);
      expect(stats.reservedBytes).toBe(0);
      expect(stats.activeReservations).toBe(0);
      const recalled = await f.engine.recall({
        scopeId,
        query: "zephyr quartz nebula target",
        k: 3,
      });
      expect(recalled.status).toBe("ok");
      expect(recalled.items[0]?.id).toBe(f.targetId);
      expect(f.engine.reservedSlabBytes).toBeLessThanOrEqual(cap);
      expect(f.engine.peakReservedSlabBytes).toBeLessThanOrEqual(cap);
    } else {
      expect(snapshot.size).toBe(activeRows);
      const [slab] = snapshot.matchingFlatSlabs([scopeId], dim);
      expect(slab).toBeDefined();
      if (!slab) throw new Error("missing engine trim slab");
      expect(slab.vectorSlab.length).toBe(activeRows * dim);
      expect(slab.vectorSlab.buffer.byteLength).toBe(layoutFull.vectorSlab);
      expect(slab.binarySlab.buffer.byteLength).toBe(layoutFull.binarySlab);
      expect(slab.itemTypes.buffer.byteLength).toBe(layoutFull.itemTypes);
      expect(slab.ids).toContain(f.targetId);
      expect(slab.ids).not.toContain("bl_p112_28_dead_0");
      expect(stats.reservedBytes).toBe(layoutFull.totalBytes);
      expect(stats.compactionBytes).toBe(0);
      const recalled = await f.engine.recall({
        scopeId,
        query: "zephyr quartz nebula target",
        k: 3,
      });
      expect(recalled.status).toBe("ok");
      expect(recalled.items[0]?.id).toBe(f.targetId);
      expect(f.engine.reservedSlabBytes).toBeLessThanOrEqual(cap);
      expect(f.engine.peakReservedSlabBytes).toBeLessThanOrEqual(cap);
    }

    f.engine.close();
    const closedStats = f.engine.vectorSlabStats();
    expect(closedStats.reservedBytes).toBe(0);
    expect(closedStats.activeReservations).toBe(0);
    expect(closedStats.peakReservedBytes).toBeLessThanOrEqual(cap);
    // Guard unused local; layoutCompact documents the refused copy size.
    expect(layoutCompact.totalBytes).toBeGreaterThan(0);
  });

  test("R3 sufficient maxVectorSlabBytes allows engine trim compaction and releases tokens on close", async () => {
    const dim = 2048;
    const expected = 600;
    const activeRows = 10;
    const layoutFull = scopedVectorSlabLayout(dim, expected);
    const layoutCompact = scopedVectorSlabLayout(dim, activeRows);
    const cap = layoutFull.totalBytes + layoutCompact.totalBytes;
    const embedder = makeEmbedder(`test:p112-28-trim-recovery@${dim}`, basis(dim, 0));
    const scopeId = "scope:p112-28-engine-trim-recovery";
    const f = seedEngineTrimFixture(scopeId, embedder, cap);

    const snapshot = internals(f.engine).scopedVectorSnapshotFor(scopeId, embedder.id, dim);
    expect(snapshot).toBeDefined();
    if (!snapshot) throw new Error("expected compacted snapshot");
    expect(snapshot.size).toBe(activeRows);
    const [slab] = snapshot.matchingFlatSlabs([scopeId], dim);
    expect(slab).toBeDefined();
    if (!slab) throw new Error("missing compacted engine slab");
    expect(slab.vectorSlab.buffer.byteLength).toBe(layoutCompact.vectorSlab);
    expect(slab.binarySlab.buffer.byteLength).toBe(layoutCompact.binarySlab);
    expect(slab.normSqs.buffer.byteLength).toBe(layoutCompact.normSqs);
    expect(slab.itemTypes.buffer.byteLength).toBe(layoutCompact.itemTypes);
    expect(slab.ids).toContain(f.targetId);
    expect(slab.ids).not.toContain("bl_p112_28_dead_0");

    const stats = f.engine.vectorSlabStats();
    expect(stats.capBytes).toBe(cap);
    expect(stats.peakReservedBytes).toBe(cap);
    expect(stats.reservedBytes).toBe(layoutCompact.totalBytes);
    expect(stats.floatSnapshotBytes).toBe(layoutCompact.vectorSlab);
    expect(stats.auxBytes).toBe(
      layoutCompact.binarySlab + layoutCompact.normSqs + layoutCompact.itemTypes,
    );
    expect(stats.compactionBytes).toBe(0);

    const recalled = await f.engine.recall({
      scopeId,
      query: "zephyr quartz nebula target",
      k: 3,
    });
    expect(recalled.status).toBe("ok");
    expect(recalled.items[0]?.id).toBe(f.targetId);
    expect(f.engine.reservedSlabBytes).toBeLessThanOrEqual(cap);
    expect(f.engine.peakReservedSlabBytes).toBeLessThanOrEqual(cap);

    f.engine.close();
    const closedStats = f.engine.vectorSlabStats();
    expect(closedStats.reservedBytes).toBe(0);
    expect(closedStats.activeReservations).toBe(0);
    expect(closedStats.peakReservedBytes).toBeLessThanOrEqual(cap);
  });
});
