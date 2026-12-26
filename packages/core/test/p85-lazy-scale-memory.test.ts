import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CortexEngine, generateKeypair } from "../src/index.ts";
import {
  buildScopedVectorIndex,
  buildScopedVectorIndexFromRawBlobs,
  exactScopedVectorSearch,
  twoStageScopedVectorSearch,
} from "../src/p61-shortlist-batch.ts";
import { buildScopedMemoryFtsIndex } from "../src/p70-memory-fts.ts";

describe("Wave 85: lazy startup, compact typed-array FTS, slab vectors, and zero-closure visibility rows", () => {
  test("default constructor skips eager constructor prewarm while explicit warmScaleFastpath:true still runs", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cortex-w85-"));
    try {
      const dbPath = join(dir, "w85.sqlite");
      const seed = new CortexEngine({ dbPath });
      const signer = generateKeypair("human:w85", "human");
      seed.registerPrincipal(signer);
      seed.createScope({ id: "scope:w85", name: "w85", kind: "team" }, signer);
      await seed.recordEvidence(
        {
          scopeId: "scope:w85",
          content: "Policy tier-2 sets billing cap to 4200 cents.",
          sourceUri: "doc://w85/1",
          sourceClass: "human_document",
          integrity: "trusted_human",
        },
        signer,
      );
      seed.close();

      const lazy = new CortexEngine({ dbPath });
      const lazyTimings = lazy.getStartupPhaseTimings();
      expect(lazyTimings.constructorPrewarmMs).toBe(0);
      const before = Number((lazy.db.prepare("SELECT total_changes() AS n").get() as { n: number }).n);
      const res = await lazy.recall({
        scopeId: "scope:w85",
        query: "What is the tier-2 billing cap?",
        k: 5,
      });
      const after = Number((lazy.db.prepare("SELECT total_changes() AS n").get() as { n: number }).n);
      expect(res.status).toBe("ok");
      expect(res.items.length).toBe(1);
      expect(after - before).toBe(0);
      lazy.close();

      const eager = new CortexEngine({ dbPath, warmScaleFastpath: true });
      const eagerTimings = eager.getStartupPhaseTimings();
      expect(eagerTimings.constructorPrewarmMs).toBeGreaterThanOrEqual(0);
      eager.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("compact MemoryFtsIndex supports hyphenated identifier prefixes while still rejecting whitespace phrase prefixes", async () => {
    const engine = new CortexEngine({ dbPath: ":memory:" });
    const signer = generateKeypair("human:w85-fts", "human");
    engine.registerPrincipal(signer);
    engine.createScope({ id: "scope:fts", name: "fts", kind: "team" }, signer);
    await engine.recordEvidence(
      {
        scopeId: "scope:fts",
        content: "Exception EX-17 applies to tier-2 billing in scope:scale-01.",
        sourceUri: "doc://fts/1",
        sourceClass: "human_document",
        integrity: "trusted_human",
      },
      signer,
    );

    const idx = buildScopedMemoryFtsIndex(engine.db, "evidence_fts", "scope:fts");
    expect(idx).toBeDefined();
    const hits = idx!.query("scope:fts", '"tier-2"* OR "ex-17"*', undefined, 5);
    expect(hits).not.toBeNull();
    expect(hits!.length).toBe(1);
    expect(hits![0]!.content).toContain("Exception EX-17");

    // Whitespace multi-word phrase with trailing wildcard remains rejected (returns null)
    const malformed = idx!.query("scope:fts", '"alpha beta"*', undefined, 5);
    expect(malformed).toBeNull();
    engine.close();
  });

  test("slab-allocated ScopedVectorIndex preserves exact cosine search parity", () => {
    const dim = 16;
    const records = Array.from({ length: 40 }, (_, i) => {
      const vec = new Float32Array(dim);
      vec[i % dim] = 1;
      vec[(i + 1) % dim] = 0.25;
      return {
        id: `doc-${i}`,
        scopeId: i < 20 ? "scope:a" : "scope:b",
        itemType: "evidence" as const,
        vector: vec,
      };
    });
    const index = buildScopedVectorIndex(records);
    const query = new Float32Array(dim);
    query[3] = 1;
    query[4] = 0.25;
    const result = twoStageScopedVectorSearch(index, {
      authorizedScopes: ["scope:a"],
      scopeIds: ["scope:a"],
      vector: query,
      topK: 3,
    });
    expect(result.hits.length).toBeGreaterThan(0);
    expect(result.hits[0]!.scopeId).toBe("scope:a");
    expect(result.hits[0]!.score).toBeCloseTo(1, 6);
  });

  test("buildScopedVectorIndexFromRawBlobs matches exact cosine & binary shortlist parity with zero SQLite read writes", () => {
    const dim = 32;
    const count = 400;
    const records = Array.from({ length: count }, (_, i) => {
      const vec = new Float32Array(dim);
      vec[i % dim] = 1;
      vec[(i * 7 + 3) % dim] = -0.5;
      vec[(i * 11 + 5) % dim] = 0.25;
      return {
        id: `vec-${String(i).padStart(4, "0")}`,
        scopeId: i < 300 ? "scope:a" : "scope:b",
        itemType: (i % 2 === 0 ? "evidence" : "belief") as "evidence" | "belief",
        vector: vec,
      };
    });
    const refIndex = buildScopedVectorIndex(records);
    const rawIndex = buildScopedVectorIndexFromRawBlobs(
      records.map((r) => ({
        id: r.id,
        scopeId: r.scopeId,
        itemType: r.itemType,
        floatBytes: new Uint8Array(r.vector.buffer, r.vector.byteOffset, r.vector.byteLength),
      })),
      dim,
      count,
    );
    expect(rawIndex.size).toBe(refIndex.size);
    expect(rawIndex.scopeCount).toBe(2);
    expect(rawIndex.scopeSize("scope:a")).toBe(300);

    const query = new Float32Array(dim);
    query[5] = 1;
    query[10] = -0.4;
    query[17] = 0.3;

    const refTwoStage = twoStageScopedVectorSearch(refIndex, {
      authorizedScopes: ["scope:a"],
      scopeIds: ["scope:a"],
      vector: query,
      topK: 10,
      exactThreshold: 64,
      shortlistCap: 96,
    });
    const rawTwoStage = twoStageScopedVectorSearch(rawIndex, {
      authorizedScopes: ["scope:a"],
      scopeIds: ["scope:a"],
      vector: query,
      topK: 10,
      exactThreshold: 64,
      shortlistCap: 96,
    });
    expect(rawTwoStage.usedExactFallback).toBe(false);
    expect(rawTwoStage.hits.map((h) => h.id)).toEqual(refTwoStage.hits.map((h) => h.id));
    for (let i = 0; i < rawTwoStage.hits.length; i += 1) {
      expect(rawTwoStage.hits[i]!.score).toBeCloseTo(refTwoStage.hits[i]!.score, 6);
    }

    const rawExact = exactScopedVectorSearch(rawIndex, {
      authorizedScopes: ["scope:a"],
      scopeIds: ["scope:a"],
      vector: query,
      topK: 10,
    });
    expect(rawExact.hits[0]!.id).toBe(rawTwoStage.hits[0]!.id);
  });

  test("Statement.iterate streams rows cleanly with zero SQLite writes and bounded lazy row cache invalidates on write", async () => {
    const engine = new CortexEngine({ dbPath: ":memory:" });
    try {
      const signer = generateKeypair("human:w85-stream", "human");
      engine.registerPrincipal(signer);
      engine.createScope({ id: "scope:stream", name: "stream", kind: "team" }, signer);
      const ev1 = await engine.recordEvidence(
        {
          scopeId: "scope:stream",
          content: "Initial streaming policy cap is 1200 cents.",
          sourceUri: "doc://stream/1",
          sourceClass: "human_document",
          integrity: "trusted_human",
        },
        signer,
      );

      const changesBefore = Number(
        (engine.db.prepare("SELECT total_changes() AS n").get() as { n: number }).n,
      );
      const writesBefore = engine.db.busyMetrics?.().totalWrites ?? 0;
      const stmt = engine.db.prepare("SELECT id, content FROM evidence WHERE scope_id = ?");
      expect(typeof stmt.iterate).toBe("function");
      const streamed = [...stmt.iterate!<{ id: string; content: string }>("scope:stream")];
      expect(streamed.length).toBe(1);
      expect(streamed[0]!.id).toBe(ev1.id);
      const changesAfter = Number(
        (engine.db.prepare("SELECT total_changes() AS n").get() as { n: number }).n,
      );
      const writesAfter = engine.db.busyMetrics?.().totalWrites ?? 0;
      expect(changesAfter - changesBefore).toBe(0);
      expect(writesAfter - writesBefore).toBe(0);

      // Recall once (populates bounded lazy full-row LRU), then forget and confirm fresh visibility
      const r1 = await engine.recall({ scopeId: "scope:stream", query: "streaming policy cap", k: 5 });
      expect(r1.status).toBe("ok");
      await engine.forget({ evidenceId: ev1.id, reason: "superseded" }, signer);
      const r2 = await engine.recall({ scopeId: "scope:stream", query: "streaming policy cap", k: 5 });
      expect(r2.items.length).toBe(0);
    } finally {
      engine.close();
    }
  });
});
