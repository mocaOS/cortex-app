import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  CortexEngine,
  InMemoryVectorIndex,
  collectLivingPageObservations,
  generateKeypair,
  reembedScopeVectors,
  type Embedder,
} from "../src/index.ts";
import { clearP59MorphCaches } from "../src/p59-default-sufficiency.ts";
import { VectorSlabAccountant } from "../src/vector-slab-accountant.ts";

function makeDeterministicEmbedder(
  id: string,
  dim: number,
  hooks?: {
    onBatchStart?: (size: number) => void;
    onBatchEnd?: () => void;
    delayMs?: number;
  },
): Embedder {
  const vecFor = (text: string): Float32Array => {
    const vec = new Float32Array(dim);
    let h = 2166136261;
    for (let i = 0; i < text.length; i += 1) {
      h ^= text.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
    const idx = Math.abs(h) % dim;
    vec[idx] = 1;
    vec[(idx + 1) % dim] = 0.25;
    const norm = Math.hypot(1, 0.25);
    vec[idx] = 1 / norm;
    vec[(idx + 1) % dim] = 0.25 / norm;
    return vec;
  };
  return {
    id,
    dim,
    minCosine: 0.2,
    async embed(text: string): Promise<Float32Array> {
      return vecFor(text);
    },
    async embedBatch(texts: string[]): Promise<Float32Array[]> {
      hooks?.onBatchStart?.(texts.length);
      try {
        if (hooks?.delayMs && hooks.delayMs > 0) {
          await new Promise((resolve) => setTimeout(resolve, hooks.delayMs));
        }
        return texts.map(vecFor);
      } finally {
        hooks?.onBatchEnd?.();
      }
    },
  };
}

describe("v2.3.7 core memory bounds and O(N) paths", () => {
  test("explainBelief matches graphInspect.why and collectLivingPageObservations avoids full-graph scans", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cortex-v237-lp-"));
    try {
      const engine = new CortexEngine({
        dbPath: join(dir, "lp.db"),
        maxVectorSlabBytes: 32 * 1024 * 1024,
      });
      const kp = generateKeypair("human:v237-lp", "human");
      engine.registerPrincipal(kp);
      const scope = engine.createScope({ name: "lp-scope", kind: "private" }, kp);
      const beliefIds: string[] = [];
      for (let i = 0; i < 40; i += 1) {
        const ev = await engine.recordEvidence(
          {
            scopeId: scope.id,
            content: `Project Orion component_${i} runs on host_${i} with cap ${100 + i} MiB.`,
            sourceClass: "note",
          },
          kp,
        );
        const belief = await engine.assertBelief(
          {
            scopeId: scope.id,
            claimKey: `orion.component.${i}`,
            content: `Component ${i} cap is ${100 + i} MiB.`,
            kind: "fact",
            derivedFrom: [ev.id],
            entities: [`component_${i}`, `host_${i}`],
          },
          kp,
        );
        beliefIds.push(belief.id);
      }

      const inspected = engine.graphInspect(scope.id, { beliefId: beliefIds[0] });
      const explained = engine.explainBelief(scope.id, beliefIds[0]!);
      expect(explained).toEqual(inspected.why);
      expect(engine.explainBelief(scope.id, "bl_does_not_exist")).toBeUndefined();

      let graphInspectCalls = 0;
      const origGraphInspect = engine.graphInspect.bind(engine);
      engine.graphInspect = ((...args: Parameters<typeof engine.graphInspect>) => {
        graphInspectCalls += 1;
        return origGraphInspect(...args);
      }) as typeof engine.graphInspect;

      const observations = collectLivingPageObservations(engine, scope.id);
      expect(observations.length).toBe(40);
      expect(graphInspectCalls).toBe(0);

      engine.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("loadExactVectors tracks real scopeIds and evicts cleanly on scope write without leaking tokens", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cortex-v237-exact-"));
    try {
      const dim = 256;
      const embedder = makeDeterministicEmbedder("test:v237-exact@256", dim);
      // Tight cap refuses the scoped Float32 snapshot while allowing binary partition + exact vector cache.
      const engine = new CortexEngine({
        dbPath: join(dir, "exact.db"),
        embedder,
        maxVectorSlabBytes: 512 * 1024,
      });
      const kp = generateKeypair("human:v237-exact", "human");
      engine.registerPrincipal(kp);
      const scopeA = engine.createScope({ name: "scope-a", kind: "private" }, kp);
      const scopeB = engine.createScope({ name: "scope-b", kind: "private" }, kp);

      for (let i = 0; i < 6; i += 1) {
        await engine.recordEvidence(
          { scopeId: scopeA.id, content: `Alpha dossier item_${i} telemetry alpha_${i}`, sourceClass: "note" },
          kp,
        );
        await engine.recordEvidence(
          { scopeId: scopeB.id, content: `Beta dossier item_${i} telemetry beta_${i}`, sourceClass: "note" },
          kp,
        );
      }

      // Force recall to populate exactVectorCache for scopeA via binary fallback.
      const internals = engine as unknown as {
        exactVectorCache: Map<string, Float32Array>;
        exactVectorCacheScopes: Map<string, string>;
        loadExactVectors(
          candidates: Array<{ itemType: "evidence" | "belief"; itemId: string; scopeId?: string }>,
          defaultScopeId?: string,
        ): Map<string, Float32Array>;
      };
      const rowsA = engine.db
        .prepare("SELECT id FROM evidence WHERE scope_id = ?")
        .all<{ id: string }>(scopeA.id);
      const rowsB = engine.db
        .prepare("SELECT id FROM evidence WHERE scope_id = ?")
        .all<{ id: string }>(scopeB.id);

      internals.loadExactVectors(
        rowsA.map((row) => ({ itemType: "evidence" as const, itemId: row.id })),
        scopeA.id,
      );
      internals.loadExactVectors(
        rowsB.map((row) => ({ itemType: "evidence" as const, itemId: row.id })),
        scopeB.id,
      );
      expect(internals.exactVectorCache.size).toBe(rowsA.length + rowsB.length);
      for (const row of rowsA) {
        expect(internals.exactVectorCacheScopes.get(`evidence:${row.id}`)).toBe(scopeA.id);
      }

      // Writing to scopeA evicts scopeA entries while leaving scopeB intact.
      await engine.recordEvidence(
        { scopeId: scopeA.id, content: "Scope A invalidation write", sourceClass: "note" },
        kp,
      );
      for (const row of rowsA) {
        expect(internals.exactVectorCache.has(`evidence:${row.id}`)).toBe(false);
        expect(internals.exactVectorCacheScopes.has(`evidence:${row.id}`)).toBe(false);
      }
      for (const row of rowsB) {
        expect(internals.exactVectorCache.has(`evidence:${row.id}`)).toBe(true);
      }

      const shed = engine.shedMemoryCaches();
      expect(shed.cachesCleared).toBeGreaterThan(0);
      expect(shed.slabBytesAfter).toBe(0);
      expect(engine.getVectorSlabMemoryStats().reservedBytes).toBe(0);
      expect(engine.vectorSlabStats().activeReservations).toBe(0);

      // Re-reading after shed still recalls cleanly from SQLite.
      const recalled = await engine.recall({
        scopeId: scopeB.id,
        query: "Beta dossier item_0 telemetry beta_0",
        k: 3,
      });
      expect(recalled.status).toBe("ok");
      expect(recalled.items.length).toBeGreaterThan(0);

      clearP59MorphCaches();
      engine.close();
      expect(engine.getVectorSlabMemoryStats().reservedBytes).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("engine-wide embedConcurrency bounds 12 concurrent 2048-d recordEvidenceBatch callers to <= 8 in-flight", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cortex-v237-embed-gate-"));
    try {
      let inFlight = 0;
      let peakInFlight = 0;
      const dim = 2048;
      const embedder = makeDeterministicEmbedder("test:qwen3-2048@2048", dim, {
        delayMs: 12,
        onBatchStart: () => {
          inFlight += 1;
          if (inFlight > peakInFlight) peakInFlight = inFlight;
        },
        onBatchEnd: () => {
          inFlight -= 1;
        },
      });
      const cap = 4 * 1024 * 1024; // Tight 4 MiB slab cap for 2048-d vectors
      const engine = new CortexEngine({
        dbPath: join(dir, "gate.db"),
        embedder,
        embedConcurrency: 8,
        maxVectorSlabBytes: cap,
      });
      const kp = generateKeypair("human:v237-gate", "human");
      engine.registerPrincipal(kp);
      const scope = engine.createScope({ name: "gate-scope", kind: "private" }, kp);

      // 12 concurrent batch ingests (each with 64 items = 2 embed slices -> 24 slices total)
      const jobs = Array.from({ length: 12 }, (_, jobIdx) =>
        engine.recordEvidenceBatch(
          Array.from({ length: 64 }, (_, itemIdx) => ({
            scopeId: scope.id,
            content: `Concurrent batch ${jobIdx} chunk ${itemIdx} vector telemetry record.`,
            sourceClass: "document" as const,
            sourceUri: `upload://batch-${jobIdx}.md`,
          })),
          kp,
        ),
      );
      const results = await Promise.all(jobs);
      const totalCommitted = results.reduce((sum, r) => sum + r.records.length, 0);
      expect(totalCommitted).toBe(12 * 64);
      expect(peakInFlight).toBeLessThanOrEqual(8);
      expect(peakInFlight).toBeGreaterThanOrEqual(2);

      // Slab accounting strictly respects the 4 MiB cap during and after recall.
      const recalled = await engine.recall({
        scopeId: scope.id,
        query: "Concurrent batch 5 chunk 10 vector telemetry record",
        k: 5,
      });
      expect(recalled.status).toBe("ok");
      const slab = engine.getVectorSlabMemoryStats();
      expect(slab.capBytes).toBe(cap);
      expect(slab.reservedBytes).toBeLessThanOrEqual(cap);
      expect(slab.peakReservedBytes).toBeLessThanOrEqual(cap);

      engine.close();
      expect(engine.getVectorSlabMemoryStats().reservedBytes).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("reembedScopeVectors streams across multiple 1024-row keyset windows and resumes cleanly", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cortex-v237-reembed-"));
    try {
      const dim = 64;
      const initialEmbedder = makeDeterministicEmbedder("test:old@64", dim);
      const nextEmbedder = makeDeterministicEmbedder("test:new@64", dim);
      const engine = new CortexEngine({
        dbPath: join(dir, "reembed.db"),
        embedder: initialEmbedder,
        maxVectorSlabBytes: 16 * 1024 * 1024,
      });
      const kp = generateKeypair("human:v237-reembed", "human");
      engine.registerPrincipal(kp);
      const scope = engine.createScope({ name: "reembed-scope", kind: "private" }, kp);

      // Seed 1,150 evidence rows (> REEMBED_SCAN_WINDOW = 1024) in batches.
      const totalRows = 1150;
      for (let start = 0; start < totalRows; start += 250) {
        const count = Math.min(250, totalRows - start);
        await engine.recordEvidenceBatch(
          Array.from({ length: count }, (_, idx) => ({
            scopeId: scope.id,
            content: `Keyset window evidence #${start + idx} for streaming reembed.`,
            sourceClass: "note" as const,
          })),
          kp,
        );
      }

      const firstRun = await reembedScopeVectors({
        gateway: engine.writeGateway,
        embedder: nextEmbedder,
        scopeId: scope.id,
        batchSize: 64,
        concurrency: 4,
        retryDelayMs: 0,
        resolveEvidenceContent: (id) => engine.getEvidence(id)?.content ?? null,
      });
      expect(firstRun.total).toBe(totalRows);
      expect(firstRun.embedded).toBe(totalRows);
      expect(firstRun.failed).toBe(0);
      expect(firstRun.skipped).toBe(0);

      // Second run with same embedder skips all rows across both windows.
      const resumeRun = await reembedScopeVectors({
        gateway: engine.writeGateway,
        embedder: nextEmbedder,
        scopeId: scope.id,
        batchSize: 64,
        concurrency: 4,
        retryDelayMs: 0,
        resolveEvidenceContent: (id) => engine.getEvidence(id)?.content ?? null,
      });
      expect(resumeRun.total).toBe(totalRows);
      expect(resumeRun.embedded).toBe(0);
      expect(resumeRun.skipped).toBe(totalRows);

      engine.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("InMemoryVectorIndex refuses growth cleanly under tight accountant cap without leaking tokens", () => {
    const accountant = new VectorSlabAccountant(1024);
    const index = new InMemoryVectorIndex({ accountant });
    const binary = new Uint32Array(8);
    let accepted = 0;
    let refused = 0;
    for (let i = 0; i < 64; i += 1) {
      const ok = index.upsert({
        ownerId: `ev_${i}`,
        ownerType: "evidence",
        scopeId: "scope:tight",
        embedderId: "test:tight@256",
        dim: 256,
        binary,
      });
      if (ok) accepted += 1;
      else refused += 1;
    }
    expect(refused).toBeGreaterThan(0);
    expect(accountant.reservedBytes).toBeLessThanOrEqual(1024);
    expect(accountant.snapshot().peakReservedBytes).toBeLessThanOrEqual(1024);
    index.clear();
    expect(accountant.reservedBytes).toBe(0);
    expect(accountant.snapshot().activeReservations).toBe(0);
    expect(accepted).toBeGreaterThanOrEqual(0);
  });

  test("engine-wide embedder proxy bounds mixed recordEvidenceBatch + assertBeliefBatch + reembedScopeVectors + direct embed()", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cortex-v237-mixed-embed-"));
    try {
      let inFlight = 0;
      let peakInFlight = 0;
      const embedder = makeDeterministicEmbedder("test:mixed-gate@128", 128, {
        delayMs: 10,
        onBatchStart: () => {
          inFlight += 1;
          if (inFlight > peakInFlight) peakInFlight = inFlight;
        },
        onBatchEnd: () => {
          inFlight -= 1;
        },
      });
      const engine = new CortexEngine({
        dbPath: join(dir, "mixed.db"),
        embedder,
        embedConcurrency: 3,
        maxVectorSlabBytes: 16 * 1024 * 1024,
      });
      const kp = generateKeypair("human:v237-mixed", "human");
      engine.registerPrincipal(kp);
      const scope = engine.createScope({ name: "mixed-scope", kind: "private" }, kp);

      const seed = await engine.recordEvidenceBatch(
        Array.from({ length: 64 }, (_, i) => ({
          scopeId: scope.id,
          content: `Seed document ${i} for mixed concurrency test.`,
          sourceClass: "note" as const,
        })),
        kp,
      );
      const parentId = seed.records[0]!.id;

      // Fire recordEvidenceBatch, assertBeliefBatch, reembedScopeVectors, and direct embedBatch all at once.
      await Promise.all([
        engine.recordEvidenceBatch(
          Array.from({ length: 64 }, (_, i) => ({
            scopeId: scope.id,
            content: `Concurrent batch A item ${i}`,
            sourceClass: "note" as const,
          })),
          kp,
        ),
        engine.assertBeliefBatch(
          Array.from({ length: 64 }, (_, i) => ({
            scopeId: scope.id,
            claimKey: `mixed.claim.${i}`,
            content: `Concurrent belief claim ${i} value=${i}`,
            kind: "fact" as const,
            derivedFrom: [parentId],
          })),
          kp,
        ),
        reembedScopeVectors({
          gateway: engine.writeGateway,
          embedder: engine.embedder,
          scopeId: scope.id,
          batchSize: 16,
          concurrency: 8,
          force: true,
          retryDelayMs: 0,
          resolveEvidenceContent: (id) => engine.getEvidence(id)?.content ?? null,
        }),
        engine.embedder.embedBatch(["direct-1", "direct-2"]),
        engine.embedder.embedBatch(["direct-3", "direct-4"]),
      ]);

      expect(peakInFlight).toBeLessThanOrEqual(3);
      expect(engine.getEmbedConcurrencyStats()).toEqual({ limit: 3, inFlight: 0, queued: 0 });
      engine.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("slab-cap refusal latch prevents repeated refusal thrash across consecutive recalls until watermark moves", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cortex-v237-refusal-latch-"));
    try {
      const dim = 2048;
      const embedder = makeDeterministicEmbedder("test:latch@2048", dim);
      // 120 rows x 2048-d Float32 = ~983 KiB -> cap at 512 KiB refuses snapshot, allows binary index (~32 KiB)
      const cap = 512 * 1024;
      const engine = new CortexEngine({
        dbPath: join(dir, "latch.db"),
        embedder,
        maxVectorSlabBytes: cap,
      });
      const kp = generateKeypair("human:v237-latch", "human");
      engine.registerPrincipal(kp);
      const scope = engine.createScope({ name: "latch-scope", kind: "private" }, kp);
      await engine.recordEvidenceBatch(
        Array.from({ length: 120 }, (_, i) => ({
          scopeId: scope.id,
          content: `Refusal latch telemetry record ${i} target_${i}`,
          sourceClass: "note" as const,
        })),
        kp,
      );

      let refusalCallbacks = 0;
      engine.setVectorSlabRefusalHandler(() => {
        refusalCallbacks += 1;
      });

      const r1 = await engine.recall({ scopeId: scope.id, query: "target_42 telemetry", k: 5 });
      expect(r1.status).toBe("ok");
      expect(r1.items.length).toBeGreaterThan(0);
      const refusalsAfterFirst = engine.getVectorSlabMemoryStats().refusals;
      expect(refusalsAfterFirst).toBeGreaterThan(0);
      expect(refusalCallbacks).toBe(refusalsAfterFirst);

      // 10 repeated recalls with distinct queries must not thrash slab refusals.
      for (let q = 0; q < 10; q += 1) {
        const res = await engine.recall({
          scopeId: scope.id,
          query: `target_${10 + q} telemetry record`,
          k: 5,
        });
        expect(res.status).toBe("ok");
      }
      expect(engine.getVectorSlabMemoryStats().refusals).toBe(refusalsAfterFirst);
      expect(engine.getVectorSlabMemoryStats().peakReservedBytes).toBeLessThanOrEqual(cap);

      engine.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("FTS pendingDeltas overflow (> 4096) aborts safely, serves authoritative SQLite hits and auto-rebuilds without stale/lost rows", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cortex-v237-fts-overflow-"));
    try {
      const engine = new CortexEngine({
        dbPath: join(dir, "fts.db"),
        maxVectorSlabBytes: 32 * 1024 * 1024,
      });
      const kp = generateKeypair("human:v237-fts", "human");
      engine.registerPrincipal(kp);
      const scope = engine.createScope({ name: "fts-overflow", kind: "private" }, kp);

      // Inject an active in-flight build state near the 4096 pendingDeltas cap so the
      // next committed write triggers the overflow path deterministically.
      const internals = engine as unknown as {
        scopedMemoryFtsBuilds: Map<
          string,
          {
            controller: AbortController;
            promise: Promise<void>;
            startDataVersion: number;
            startEpoch: string;
            pendingDeltas: Array<{ kind: string; table: string; scopeId: string; id: string; content: string }>;
            invalidated: boolean;
            overflowAborted: boolean;
          }
        >;
      };
      const controller = new AbortController();
      const key = `evidence_fts\u0000${scope.id}`;
      const fakeDeltas = Array.from({ length: 4096 }, (_, i) => ({
        kind: "upsert",
        table: "evidence_fts",
        scopeId: scope.id,
        id: `ev_fake_${i}`,
        content: `fake ${i}`,
      }));
      const buildState = {
        controller,
        promise: Promise.resolve(),
        startDataVersion: 0,
        startEpoch: "0",
        pendingDeltas: fakeDeltas,
        invalidated: false,
        overflowAborted: false,
      };
      internals.scopedMemoryFtsBuilds.set(key, buildState);

      const needle = "zirconium_overflow_sentinel_9941";
      const committed = await engine.recordEvidence(
        {
          scopeId: scope.id,
          content: `Committed record containing ${needle} after delta cap overflow.`,
          sourceClass: "note",
          cryptoShred: false,
        },
        kp,
      );

      expect(buildState.overflowAborted).toBe(true);
      expect(buildState.invalidated).toBe(true);
      expect(buildState.pendingDeltas.length).toBe(0);
      expect(controller.signal.aborted).toBe(true);
      internals.scopedMemoryFtsBuilds.delete(key);

      // Authoritative SQLite FTS5 immediately sees the committed needle — zero lost/stale state.
      const recalled = await engine.recall({
        scopeId: scope.id,
        query: needle,
        k: 5,
      });
      expect(recalled.status).toBe("ok");
      expect(recalled.items.some((item) => item.id === committed.id)).toBe(true);

      engine.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
