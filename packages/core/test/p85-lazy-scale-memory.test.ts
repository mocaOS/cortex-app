import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CortexEngine, generateKeypair } from "../src/index.ts";
import { buildScopedVectorIndex, twoStageScopedVectorSearch } from "../src/p61-shortlist-batch.ts";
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
});
