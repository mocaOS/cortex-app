/**
 * W106 p106-28 negative controls — Lane 4 race:
 * cancel/abort cooperative hydration midway and deletion visibility during hydration.
 *
 * Spec 28 §3.E requires:
 *   - progress advances only through the last effect durably applied: an
 *     observed committed delta that is cancelled before publication must leave
 *     appliedCursor unchanged and remain replayable on retry;
 *   - an aborted/partial cooperative slab is discarded (never published) and a
 *     later retry converges to exact cold-reference parity;
 *   - a deletion committed during hydration must never be hidden behind a
 *     published warm index;
 *   - matched controls prove the same harness passes when the delta is applied
 *     and when the deletion is governed/fenced during hydration.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CortexEngine,
  VectorChurnTracker,
  generateKeypair,
  type Embedder,
  type PrincipalKeypair,
} from "../src/index.ts";
import {
  float32ToBytes,
  int8ToBytes,
  quantizeBinary,
  quantizeInt8,
  uint32ToBytes,
} from "../src/embedder.ts";

const NOW = 1_780_000_000_000;
const VECTOR_SCOPE = "scope:p106-28-vector";
const FTS_SCOPE = "scope:p106-28-fts";
// MAX_EAGER_VECTOR_HYDRATION_ROWS = 10_000 forces lazy cooperative hydration.
const VECTOR_ROWS = 10_200;
// MEMORY_FTS_SYNC_BUILD_MAX_ROWS = 4_000 forces cooperative FTS hydration.
const FTS_ROWS = 4_200;
const TARGET_A = "ev_p10628_hydration_target";
const TARGET_B = "ev_p10628_hydration_runner";
const FTS_TARGET = "ev_p10628_fts_deleted";
const FTS_SIBLING = "ev_p10628_fts_kept";

const engines: CortexEngine[] = [];
const tempDirs: string[] = [];

afterEach(() => {
  while (engines.length > 0) {
    try {
      engines.pop()?.close();
    } catch {
      /* already closed by the test */
    }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) {
      try {
        rmSync(dir, { recursive: true, force: true });
      } catch {
        /* best-effort cleanup */
      }
    }
  }
});

function basis(dim: number, index: number): Float32Array {
  const vec = new Float32Array(dim);
  vec[index] = 1;
  return vec;
}

function makeEmbedder(id: string, queryVec: Float32Array): Embedder {
  return {
    id,
    dim: queryVec.length,
    minCosine: 0.45,
    async embed() {
      return queryVec;
    },
    async embedBatch(texts: string[]) {
      return texts.map(() => queryVec);
    },
    async embedQuery() {
      return queryVec;
    },
  };
}

function vectorBlobs(vec: Float32Array) {
  return {
    binary: uint32ToBytes(quantizeBinary(vec)),
    int8: int8ToBytes(quantizeInt8(vec)),
    float: float32ToBytes(vec),
  };
}

function makeTempDbPath(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return join(dir, "cortex.sqlite");
}

function seedVectorStore(dbPath: string): {
  embedder: Embedder;
  queryVec: Float32Array;
} {
  const queryVec = basis(16, 0);
  const runnerVec = new Float32Array(16);
  runnerVec[0] = 0.8;
  runnerVec[1] = 0.6;
  const embedder = makeEmbedder("test:p106-28-vector@16", queryVec);

  const seed = new CortexEngine({ dbPath, now: () => NOW, embedder });
  try {
    const signer = generateKeypair("human:p106-28-vector", "human");
    seed.registerPrincipal(signer);
    seed.createScope({ id: VECTOR_SCOPE, name: VECTOR_SCOPE, kind: "private" }, signer);
    const insEvidence = seed.db.prepare(
      `INSERT INTO evidence
        (id, scope_id, content, content_hash, source_uri, source_class,
         recorded_by, asserted_by, retrieved_at, recorded_at, status,
         integrity, embedder_id, dim, crypto_shred, signature, seq)
       VALUES (?, ?, ?, ?, ?, 'seed', ?, ?, ?, ?, 'active',
               'verified_internal', ?, ?, 0, 'sig', ?)`,
    );
    const insVector = seed.db.prepare(
      `INSERT INTO vectors
        (owner_id, owner_type, scope_id, embedder_id, dim, binary, int8, float)
       VALUES (?, 'evidence', ?, ?, ?, ?, ?, ?)`,
    );
    seed.db.transaction(() => {
      for (let i = 0; i < VECTOR_ROWS; i += 1) {
        const id =
          i === 0
            ? TARGET_A
            : i === 1
              ? TARGET_B
              : `ev_p10628_filler_${String(i).padStart(5, "0")}`;
        const vec =
          i === 0
            ? new Float32Array(queryVec)
            : i === 1
              ? new Float32Array(runnerVec)
              : basis(16, 1 + (i % 15));
        const content =
          i === 0
            ? "p10628 vector hydration target alpha unique"
            : i === 1
              ? "p10628 vector hydration runner beta unique"
              : `p10628 filler record ${i}`;
        insEvidence.run(
          id,
          VECTOR_SCOPE,
          content,
          `hash_${id}`,
          `doc://p10628/${id}`,
          signer.principalId,
          signer.principalId,
          NOW,
          NOW,
          embedder.id,
          embedder.dim,
          i + 1,
        );
        const blobs = vectorBlobs(vec);
        insVector.run(id, VECTOR_SCOPE, embedder.id, embedder.dim, blobs.binary, blobs.int8, blobs.float);
      }
    });
  } finally {
    seed.close();
  }
  return { embedder, queryVec };
}

function openDiskVectorEngine(dbPath: string, embedder: Embedder): CortexEngine {
  const engine = new CortexEngine({ dbPath, now: () => NOW, embedder });
  engines.push(engine);
  return engine;
}

function seedFtsStore(): {
  engine: CortexEngine;
  signer: PrincipalKeypair;
} {
  const engine = new CortexEngine({ dbPath: ":memory:", now: () => NOW });
  engines.push(engine);
  const signer = generateKeypair("human:p106-28-fts", "human");
  engine.registerPrincipal(signer);
  engine.createScope({ id: FTS_SCOPE, name: FTS_SCOPE, kind: "private" }, signer);
  engine.db.transaction(() => {
    const insEvidence = engine.db.prepare(
      `INSERT INTO evidence
        (id, scope_id, content, content_hash, source_uri, source_class,
         recorded_by, asserted_by, retrieved_at, recorded_at, status,
         integrity, embedder_id, dim, crypto_shred, signature, seq)
       VALUES (?, ?, ?, ?, ?, 'seed', ?, ?, ?, ?, 'active',
               'verified_internal', ?, ?, 0, 'sig', ?)`,
    );
    const insFts = engine.db.prepare(
      "INSERT INTO evidence_fts (id, scope_id, content) VALUES (?, ?, ?)",
    );
    for (let i = 0; i < FTS_ROWS; i += 1) {
      const id =
        i === 0 ? FTS_TARGET : i === 1 ? FTS_SIBLING : `ev_p10628_fts_${String(i).padStart(5, "0")}`;
      const text =
        i === 0
          ? "p10628deletetoken deletion committed during cooperative hydration target"
          : i === 1
            ? "p10628kepttoken surviving sibling passage during cooperative hydration"
            : `seeded archive passage ${i} group ${i % 40} telemetry record`;
      insEvidence.run(
        id,
        FTS_SCOPE,
        text,
        `hash_${id}`,
        `doc://p10628-fts/${id}`,
        signer.principalId,
        signer.principalId,
        NOW,
        NOW,
        engine.embedder.id,
        engine.embedder.dim,
        i + 1,
      );
      insFts.run(id, FTS_SCOPE, text);
    }
  });
  return { engine, signer };
}

async function drainFtsBuilds(engine: CortexEngine): Promise<void> {
  const internals = engine as unknown as {
    scopedMemoryFtsBuilds: Map<string, { promise: Promise<void> }>;
  };
  for (let pass = 0; pass < 4; pass += 1) {
    const inflight = [...internals.scopedMemoryFtsBuilds.values()].map((entry) => entry.promise);
    if (inflight.length === 0) return;
    await Promise.allSettled(inflight);
  }
}

function normalizeCursor(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "bigint") return Number(value);
  if (value !== null && typeof value === "object") {
    const obj = value as Record<string, unknown>;
    for (const key of ["rows", "committedRows", "cursor", "appliedRows", "position", "value"]) {
      const normalized = normalizeCursor(obj[key]);
      if (normalized !== undefined) return normalized;
    }
  }
  return undefined;
}

/**
 * Reads the durable/applied cursor without assuming one private spelling:
 * prefers an explicit applied cursor API/field and falls back to the legacy
 * `committedRows` state only when no separate applied field exists.
 */
function readAppliedCursor(tracker: VectorChurnTracker, scopeId: string): number | undefined {
  const t = tracker as unknown as Record<string, any>;
  for (const name of ["appliedCursorFor", "getAppliedCursor", "appliedRowsFor", "getAppliedRows"]) {
    const fn = t[name];
    if (typeof fn === "function") {
      try {
        const value = fn.call(t, scopeId);
        if (value !== undefined && value !== null) return normalizeCursor(value);
      } catch {
        /* try next shape */
      }
    }
  }
  for (const name of ["appliedCursor", "appliedCursors", "appliedRows"]) {
    if (!(name in t)) continue;
    const value = t[name];
    if (typeof value === "function") {
      try {
        const result = value.call(t, scopeId);
        if (result !== undefined && result !== null) return normalizeCursor(result);
      } catch {
        /* ignore */
      }
    } else if (value instanceof Map) {
      const result = value.get(scopeId);
      if (result !== undefined && result !== null) return normalizeCursor(result);
    } else if (value !== null && typeof value === "object") {
      const result = (value as Record<string, unknown>)[scopeId];
      if (result !== undefined && result !== null) return normalizeCursor(result);
    } else if (typeof value === "number") {
      return value;
    }
  }
  const scopes = t.scopes;
  const state =
    scopes instanceof Map
      ? scopes.get(scopeId)
      : scopes !== null && typeof scopes === "object"
        ? (scopes as Record<string, unknown>)[scopeId]
        : undefined;
  if (state !== null && typeof state === "object") {
    const record = state as Record<string, unknown>;
    for (const key of [
      "appliedCursor",
      "appliedRows",
      "appliedCommittedRows",
      "applied",
      "durableCursor",
      "publishedCursor",
    ]) {
      if (key in record) return normalizeCursor(record[key]);
    }
    if ("committedRows" in record) return normalizeCursor(record.committedRows);
  }
  return undefined;
}

function tryApplyDecision(
  tracker: VectorChurnTracker,
  scopeId: string,
  decision: { deltaRows: number | null; reason?: string },
): boolean {
  const t = tracker as unknown as Record<string, any>;
  const rows = decision.deltaRows ?? 0;
  for (const name of ["commitAppliedDelta", "commitAppliedHead", "commitApplied", "applyDecision", "markApplied"]) {
    const fn = t[name];
    if (typeof fn !== "function") continue;
    const attempts = [
      () => fn.call(t, scopeId, decision),
      () => fn.call(t, scopeId, rows),
      () => fn.call(t, scopeId, decision.reason, rows),
      () => fn.call(t, scopeId),
    ];
    for (const attempt of attempts) {
      try {
        attempt();
        return true;
      } catch {
        /* try another argument shape */
      }
    }
  }
  return false;
}

function busyWait(ms: number): void {
  const start = performance.now();
  while (performance.now() - start < ms) {
    /* force the hydration yield budget to elapse deterministically */
  }
}

// ---------------------------------------------------------------------------
// C1: cancelled observed delta leaves appliedCursor unchanged; retry replays.
// ---------------------------------------------------------------------------

describe("p106-28 C1: cancel midway leaves appliedCursor unchanged and retry converges", () => {
  test("cancelled observed delta does not advance the applied cursor and re-observation still sees the whole delta", () => {
    const tracker = new VectorChurnTracker({ processId: "writer-a", maxDeltaRows: 512 });
    const initial = tracker.observeCommittedHead(VECTOR_SCOPE, {
      epoch: "epoch-1",
      committedRows: 10,
      writerId: "writer-a",
    });
    expect(initial.mode).toBe("full_rebuild");
    expect(initial.reason).toBe("initial_load");

    const cursorBefore = readAppliedCursor(tracker, VECTOR_SCOPE);
    const decision = tracker.observeCommittedHead(VECTOR_SCOPE, {
      epoch: "epoch-1",
      committedRows: 12,
      writerId: "writer-a",
    });
    expect(decision.mode).toBe("incremental");
    expect(decision.reason).toBe("delta_within_bound");
    expect(decision.deltaRows).toBe(2);

    // Cancellation before publication: the observation alone must never move
    // the applied cursor. On the baseline single-cursor tracker this advances
    // committedRows from 10 to 12 during decision.
    const cursorAfterCancelledDecision = readAppliedCursor(tracker, VECTOR_SCOPE);
    if (cursorBefore !== undefined || cursorAfterCancelledDecision !== undefined) {
      expect(cursorAfterCancelledDecision).toEqual(cursorBefore);
    }

    // Retry after cancel: the same committed head must still present the full
    // delta rather than collapsing to noop/zero. Baseline returns noop/0.
    const retry = tracker.observeCommittedHead(VECTOR_SCOPE, {
      epoch: "epoch-1",
      committedRows: 12,
      writerId: "writer-a",
    });
    expect(retry.mode).toBe("incremental");
    expect(retry.reason).toBe("delta_within_bound");
    expect(retry.deltaRows).toBe(2);
    expect(retry.replayEligible).toBe(true);

    // Matched recovery control: explicit apply confirmation advances the
    // cursor together with publication and converges the next observation.
    if (tryApplyDecision(tracker, VECTOR_SCOPE, retry)) {
      const converged = tracker.observeCommittedHead(VECTOR_SCOPE, {
        epoch: "epoch-1",
        committedRows: 12,
        writerId: "writer-a",
      });
      expect(converged.mode).toBe("noop");
      expect(converged.reason).toBe("up_to_date");
      expect(converged.deltaRows).toBe(0);
      expect(readAppliedCursor(tracker, VECTOR_SCOPE)).toBe(12);
    }
  });

  test("aborted vector cooperative hydration discards the partial slab and retry matches the cold reference", async () => {
    const dbPath = makeTempDbPath("cortex-p106-28-vec-abort-");
    const { embedder } = seedVectorStore(dbPath);
    const engine = openDiskVectorEngine(dbPath, embedder);
    const internals = engine as unknown as {
      ensureVectorIndexScopeHydrated(scopeId: string): Promise<void>;
      hydratedVectorScopes: Map<string, string>;
      pendingVectorScopeHydrations: Map<string, unknown>;
    };
    const gateway = engine.writeGateway as unknown as {
      all(sql: string, params?: unknown[]): unknown;
    };
    const originalAll = gateway.all.bind(gateway);
    const pagePattern = /v\.rowid\s+AS\s+rowid/i;
    let pageCount = 0;
    gateway.all = (sql: string, params: unknown[] = []) => {
      if (pagePattern.test(sql)) {
        pageCount += 1;
        if (pageCount === 2) {
          throw new Error("p106-28 simulated cancel mid hydration");
        }
      }
      return originalAll(sql, params);
    };

    let engineClosed = false;
    try {
      await expect(internals.ensureVectorIndexScopeHydrated(VECTOR_SCOPE)).rejects.toThrow(
        /p106-28 simulated cancel mid hydration/,
      );
      expect(pageCount).toBe(2);
      expect(engine.vectorIndex.size(VECTOR_SCOPE, embedder.id)).toBe(0);
      expect(engine.vectorIndex.has(TARGET_A)).toBe(false);
      expect(engine.vectorIndex.has(TARGET_B)).toBe(false);
      expect(internals.hydratedVectorScopes.has(VECTOR_SCOPE)).toBe(false);
      expect(internals.pendingVectorScopeHydrations.has(VECTOR_SCOPE)).toBe(false);

      // Retry on the same engine after restoring the page reader converges to
      // the complete slab (exact parity with the cold reopened reference).
      gateway.all = originalAll;
      await internals.ensureVectorIndexScopeHydrated(VECTOR_SCOPE);
      expect(internals.hydratedVectorScopes.has(VECTOR_SCOPE)).toBe(true);
      expect(engine.vectorIndex.size(VECTOR_SCOPE, embedder.id)).toBe(VECTOR_ROWS);
      expect(engine.vectorIndex.has(TARGET_A)).toBe(true);
      expect(engine.vectorIndex.has(TARGET_B)).toBe(true);

      const query = "p10628 vector hydration";
      const warm = await engine.recall({ scopeId: VECTOR_SCOPE, query, k: 5 });
      expect(warm.status).toBe("ok");
      expect(warm.items.map((item) => item.id)).toEqual([TARGET_A, TARGET_B]);
      const warmBest = warm.stats.vector?.bestScore ?? 0;
      expect(warmBest).toBeCloseTo(1, 6);

      engine.close();
      engineClosed = true;
      const reference = new CortexEngine({ dbPath, now: () => NOW, embedder });
      engines.push(reference);
      const cold = await reference.recall({ scopeId: VECTOR_SCOPE, query, k: 5 });
      expect(cold.status).toBe("ok");
      expect(warm.items.map((item) => item.id)).toEqual(cold.items.map((item) => item.id));
      expect(warmBest).toBeCloseTo(cold.stats.vector?.bestScore ?? 0, 6);
    } finally {
      gateway.all = originalAll;
      if (!engineClosed) {
        try {
          engine.close();
        } catch {
          /* closed */
        }
      }
    }
  });

  test("engine.close abort midway drops the staged slab and a fresh retry converges to cold parity", async () => {
    const dbPath = makeTempDbPath("cortex-p106-28-vec-close-");
    const { embedder } = seedVectorStore(dbPath);
    const engine = openDiskVectorEngine(dbPath, embedder);
    const internals = engine as unknown as {
      ensureVectorIndexScopeHydrated(scopeId: string): Promise<void>;
      hydratedVectorScopes: Map<string, string>;
      pendingVectorScopeHydrations: Map<string, unknown>;
    };
    const gateway = engine.writeGateway as unknown as {
      all(sql: string, params?: unknown[]): unknown;
    };
    const originalAll = gateway.all.bind(gateway);
    const pagePattern = /v\.rowid\s+AS\s+rowid/i;
    let pageCount = 0;
    let closeScheduled = false;
    gateway.all = (sql: string, params: unknown[] = []) => {
      const rows = originalAll(sql, params);
      if (pagePattern.test(sql)) {
        pageCount += 1;
        if (pageCount === 1 && !closeScheduled) {
          closeScheduled = true;
          setImmediate(() => {
            try {
              engine.close();
            } catch {
              /* closed */
            }
          });
          // Let the 8 ms hydration yield budget elapse so the scheduled close
          // runs at the cooperative boundary after page 1.
          busyWait(12);
        }
      }
      return rows;
    };

    await expect(internals.ensureVectorIndexScopeHydrated(VECTOR_SCOPE)).rejects.toThrow(
      /vector scope hydration aborted: engine closed/,
    );
    expect(pageCount).toBe(1);
    expect(engine.vectorIndex.size(VECTOR_SCOPE, embedder.id)).toBe(0);
    expect(engine.vectorIndex.has(TARGET_A)).toBe(false);
    expect(engine.vectorIndex.has(TARGET_B)).toBe(false);
    expect(internals.hydratedVectorScopes.has(VECTOR_SCOPE)).toBe(false);
    expect(internals.pendingVectorScopeHydrations.has(VECTOR_SCOPE)).toBe(false);

    const retry = openDiskVectorEngine(dbPath, embedder);
    const query = "p10628 vector hydration";
    const recovered = await retry.recall({ scopeId: VECTOR_SCOPE, query, k: 5 });
    expect(recovered.status).toBe("ok");
    expect(recovered.items.map((item) => item.id)).toEqual([TARGET_A, TARGET_B]);
    expect(retry.vectorIndex.size(VECTOR_SCOPE, embedder.id)).toBe(VECTOR_ROWS);

    retry.close();
    const reference = new CortexEngine({ dbPath, now: () => NOW, embedder });
    engines.push(reference);
    const cold = await reference.recall({ scopeId: VECTOR_SCOPE, query, k: 5 });
    expect(cold.status).toBe("ok");
    expect(recovered.items.map((item) => item.id)).toEqual(cold.items.map((item) => item.id));
    expect(recovered.stats.vector?.bestScore ?? 0).toBeCloseTo(
      cold.stats.vector?.bestScore ?? 0,
      6,
    );
  });
});

// ---------------------------------------------------------------------------
// C2: deletion committed during hydration is never hidden behind warm index.
// ---------------------------------------------------------------------------

describe("p106-28 C2: deletion during hydration must never be hidden behind the published warm index", () => {
  test("raw same-connection deletion committed during cooperative FTS hydration is absent from the published warm index", async () => {
    const { engine, signer } = seedFtsStore();
    const db = engine.db as unknown as {
      prepare(sql: string): any;
      transaction<T>(fn: () => T): T;
    };
    const originalPrepare = db.prepare.bind(db);
    let chunkRead = 0;
    let deletionCommitted = false;
    db.prepare = (sql: string) => {
      const stmt = originalPrepare(sql);
      const isChunkRead =
        /FROM\s+evidence_fts_content/i.test(sql) ||
        (/FROM\s+evidence_fts/i.test(sql) && /rowid\s*>\s*\?/i.test(sql));
      if (!isChunkRead) return stmt;
      const wrapped = Object.create(stmt) as { all: (...args: unknown[]) => unknown[] };
      wrapped.all = (...args: unknown[]) => {
        const rows = stmt.all(...args) as unknown[];
        chunkRead += 1;
        if (!deletionCommitted && rows.length > 0) {
          deletionCommitted = true;
          setImmediate(() => {
            try {
              db.transaction(() => {
                originalPrepare("DELETE FROM evidence WHERE id = ?").run(FTS_TARGET);
                originalPrepare("DELETE FROM evidence_fts WHERE id = ?").run(FTS_TARGET);
              });
            } catch {
              /* surface via assertions if deletion failed */
            }
          });
        }
        return rows;
      };
      return wrapped;
    };

    try {
      await engine.prewarmScope(FTS_SCOPE, { includeEntityIndex: false });
    } finally {
      db.prepare = originalPrepare;
    }
    expect(chunkRead).toBeGreaterThanOrEqual(1);
    expect(deletionCommitted).toBe(true);

    const internals = engine as unknown as {
      memoryFtsIndexFor(table: "evidence_fts" | "belief_fts", scopeId: string): any;
      ftsIndexStateForScope(scopeId: string): "warm" | "building" | "sqlite_fallback";
      scopedMemoryFtsBuilds: Map<string, unknown>;
    };
    await drainFtsBuilds(engine);
    let warmIndex = internals.memoryFtsIndexFor("evidence_fts", FTS_SCOPE);
    if (warmIndex === undefined || internals.ftsIndexStateForScope(FTS_SCOPE) !== "warm") {
      // A fenced implementation may discard the first build and require the
      // next warm request to cooperate again. Give it that clean retry.
      await engine.prewarmScope(FTS_SCOPE, { includeEntityIndex: false });
      await drainFtsBuilds(engine);
      warmIndex = internals.memoryFtsIndexFor("evidence_fts", FTS_SCOPE);
    }
    expect(internals.ftsIndexStateForScope(FTS_SCOPE)).toBe("warm");
    expect(warmIndex).toBeDefined();
    expect(warmIndex.size).toBe(FTS_ROWS - 1);
    expect(warmIndex.docIds ?? []).not.toContain(FTS_TARGET);

    const deletedHits =
      warmIndex.query(FTS_SCOPE, '"p10628deletetoken"*', undefined, 10) ?? [];
    expect(deletedHits.some((hit: { id: string }) => hit.id === FTS_TARGET)).toBe(false);
    expect(deletedHits).toHaveLength(0);
    const keptHits = warmIndex.query(FTS_SCOPE, '"p10628kepttoken"*', undefined, 10) ?? [];
    expect(keptHits.some((hit: { id: string }) => hit.id === FTS_SIBLING)).toBe(true);

    const deletedRecall = await engine.recall({
      scopeId: FTS_SCOPE,
      query: "p10628deletetoken",
      k: 5,
    });
    expect(deletedRecall.items.some((item) => item.id === FTS_TARGET)).toBe(false);
    const keptRecall = await engine.recall({
      scopeId: FTS_SCOPE,
      query: "p10628kepttoken",
      k: 5,
    });
    expect(keptRecall.items.some((item) => item.id === FTS_SIBLING)).toBe(true);
  });

  test("matched recovery control: governed forget during cooperative FTS hydration removes the deletion from the published warm index", async () => {
    const { engine, signer } = seedFtsStore();
    const db = engine.db as unknown as {
      prepare(sql: string): any;
    };
    const originalPrepare = db.prepare.bind(db);
    let chunkRead = 0;
    let deletionCommitted = false;
    db.prepare = (sql: string) => {
      const stmt = originalPrepare(sql);
      const isChunkRead =
        /FROM\s+evidence_fts_content/i.test(sql) ||
        (/FROM\s+evidence_fts/i.test(sql) && /rowid\s*>\s*\?/i.test(sql));
      if (!isChunkRead) return stmt;
      const wrapped = Object.create(stmt) as { all: (...args: unknown[]) => unknown[] };
      wrapped.all = (...args: unknown[]) => {
        const rows = stmt.all(...args) as unknown[];
        chunkRead += 1;
        if (!deletionCommitted && rows.length > 0) {
          deletionCommitted = true;
          setImmediate(() => {
            try {
              engine.forget(
                {
                  scopeId: FTS_SCOPE,
                  evidenceId: FTS_TARGET,
                  reason: "p106-28 governed forget during cooperative hydration",
                },
                signer,
              );
            } catch {
              /* surface via assertions */
            }
          });
        }
        return rows;
      };
      return wrapped;
    };

    try {
      await engine.prewarmScope(FTS_SCOPE, { includeEntityIndex: false });
    } finally {
      db.prepare = originalPrepare;
    }
    expect(chunkRead).toBeGreaterThanOrEqual(1);
    expect(deletionCommitted).toBe(true);
    await drainFtsBuilds(engine);

    const internals = engine as unknown as {
      memoryFtsIndexFor(table: "evidence_fts" | "belief_fts", scopeId: string): any;
      ftsIndexStateForScope(scopeId: string): "warm" | "building" | "sqlite_fallback";
    };
    const warmIndex = internals.memoryFtsIndexFor("evidence_fts", FTS_SCOPE);
    expect(internals.ftsIndexStateForScope(FTS_SCOPE)).toBe("warm");
    expect(warmIndex).toBeDefined();
    expect(warmIndex.size).toBe(FTS_ROWS - 1);
    const deletedHits =
      warmIndex.query(FTS_SCOPE, '"p10628deletetoken"*', undefined, 10) ?? [];
    expect(deletedHits.some((hit: { id: string }) => hit.id === FTS_TARGET)).toBe(false);
    const keptHits = warmIndex.query(FTS_SCOPE, '"p10628kepttoken"*', undefined, 10) ?? [];
    expect(keptHits.some((hit: { id: string }) => hit.id === FTS_SIBLING)).toBe(true);
  });

  test("vector deletion committed during cooperative vector hydration is discarded before publication", async () => {
    const dbPath = makeTempDbPath("cortex-p106-28-vec-del-");
    const { embedder } = seedVectorStore(dbPath);
    const engine = openDiskVectorEngine(dbPath, embedder);
    const db = engine.db as unknown as {
      prepare(sql: string): any;
      transaction<T>(fn: () => T): T;
    };
    const originalPrepare = db.prepare.bind(db);
    const gateway = engine.writeGateway as unknown as {
      all(sql: string, params?: unknown[]): unknown;
    };
    const originalAll = gateway.all.bind(gateway);
    const pagePattern = /v\.rowid\s+AS\s+rowid/i;
    let pageCount = 0;
    let deleteScheduled = false;
    gateway.all = (sql: string, params: unknown[] = []) => {
      const rows = originalAll(sql, params);
      if (pagePattern.test(sql)) {
        pageCount += 1;
        if (pageCount === 1 && !deleteScheduled) {
          deleteScheduled = true;
          setImmediate(() => {
            try {
              db.transaction(() => {
                originalPrepare("DELETE FROM evidence WHERE id = ?").run(TARGET_A);
                originalPrepare("DELETE FROM vectors WHERE owner_id = ?").run(TARGET_A);
              });
            } catch {
              /* surface via assertions */
            }
          });
          busyWait(12);
        }
      }
      return rows;
    };
    try {
      await (engine as unknown as {
        ensureVectorIndexScopeHydrated(scopeId: string): Promise<void>;
      }).ensureVectorIndexScopeHydrated(VECTOR_SCOPE);
    } finally {
      gateway.all = originalAll;
    }
    expect(deleteScheduled).toBe(true);
    expect(engine.vectorIndex.size(VECTOR_SCOPE, embedder.id)).toBe(VECTOR_ROWS - 1);
    expect(engine.vectorIndex.has(TARGET_A)).toBe(false);
    expect(engine.vectorIndex.has(TARGET_B)).toBe(true);
    const recalled = await engine.recall({
      scopeId: VECTOR_SCOPE,
      query: "p10628 vector hydration",
      k: 5,
    });
    expect(recalled.status).toBe("ok");
    expect(recalled.items.some((item) => item.id === TARGET_A)).toBe(false);
    expect(recalled.items.some((item) => item.id === TARGET_B)).toBe(true);
  });
});
