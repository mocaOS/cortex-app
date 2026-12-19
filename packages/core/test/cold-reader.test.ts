/**
 * Wave P4 — cold-reader worker behavioral tests.
 *
 * Exercises the file-backed read-only worker path end-to-end:
 *  - off-thread document/enrichment snapshots match the synchronous SQL oracle;
 *  - warm caches answer with 0 worker IPC and concurrent misses coalesce;
 *  - post-write and post-forget reads are fresh, and a write landing during an
 *    in-flight read can never poison the warm cache with stale rows;
 *  - `:memory:` keeps the synchronous path with zero workers;
 *  - `db.close()` terminates the worker with zero leaked threads.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  CortexEngine,
  activeColdReaderWorkerCount,
  coldReaderDiagnostics,
  ensureScopeDocumentsSnapshotAsync,
  ensureScopeEnrichmentCountsAsync,
  generateKeypair,
  graphInspectFullJsonAsync,
  hasColdReaderWorker,
  listScopeConflicts,
  listScopeConflictsPagedAsync,
  listScopeDocuments,
  listScopeDocumentsAsync,
  openDatabase,
  readScopeDocumentsCoverageAsync,
  readScopeEnrichmentCounts,
  readScopeEnrichmentCountsAsync,
  type PrincipalKeypair,
} from "../src/index.ts";
import { planScopeDocumentsSnapshot } from "../src/graph-queries.ts";
import { planScopeEnrichmentCounts } from "../src/enrichment-store.ts";

const ENGINES: CortexEngine[] = [];
const DIRS: string[] = [];
const SIGNER = generateKeypair("human:cold-reader-test", "human");

afterEach(async () => {
  for (const engine of ENGINES.splice(0)) {
    try {
      engine.close();
    } catch {
      /* already closed */
    }
  }
  for (const dir of DIRS.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
  for (let attempt = 0; attempt < 100 && activeColdReaderWorkerCount() > 0; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
});

function createFileEngine(now?: () => number): { engine: CortexEngine; dbPath: string } {
  const dir = mkdtempSync(join(tmpdir(), "cortex-cold-reader-"));
  DIRS.push(dir);
  const dbPath = join(dir, "cortex.db");
  const engine = new CortexEngine({ dbPath, ...(now ? { now } : {}) });
  ENGINES.push(engine);
  engine.registerPrincipal(SIGNER);
  return { engine, dbPath };
}

function createMemoryEngine(now?: () => number): CortexEngine {
  const engine = new CortexEngine(now ? { now } : {});
  ENGINES.push(engine);
  engine.registerPrincipal(SIGNER);
  return engine;
}

async function seedScope(
  engine: CortexEngine,
  scopeId: string,
  documents: number,
  chunksPerDocument = 2,
): Promise<PrincipalKeypair> {
  engine.createScope({ id: scopeId, name: scopeId, kind: "team" }, SIGNER);
  const inputs = [];
  for (let doc = 0; doc < documents; doc += 1) {
    const sourceUri = `upload://cold-reader/${scopeId}/doc-${doc}.md`;
    for (let chunk = 0; chunk < chunksPerDocument; chunk += 1) {
      inputs.push({
        scopeId,
        content: `Cold reader fixture document ${doc} chunk ${chunk} describing deterministic acquisition notes and exhibition dates.`,
        sourceUri,
        sourceClass: "upload",
        assertedBy: SIGNER.principalId,
        metadata: { title: `Fixture ${doc}`, format: "md" },
      });
    }
  }
  await engine.recordEvidenceBatch(inputs, SIGNER);
  return SIGNER;
}

function sortedSourceUris(result: { documents: Array<{ sourceUri: string }> }): string[] {
  return result.documents.map((doc) => doc.sourceUri).sort();
}

async function seedConflictFixture(
  engine: CortexEngine,
  scopeId: string,
): Promise<{ contestedBeliefId: string; contestedClaimKey: string }> {
  engine.createScope({ id: scopeId, name: scopeId, kind: "team" }, SIGNER);
  const evidence = await engine.recordEvidence(
    {
      scopeId,
      content: "Cold reader conflict fixture evidence about Acme and Beta operations.",
      sourceUri: `upload://cold-reader/${scopeId}/conflicts.md`,
      sourceClass: "upload",
      assertedBy: SIGNER.principalId,
      cryptoShred: false,
    },
    SIGNER,
  );
  await engine.assertBelief(
    {
      scopeId,
      kind: "fact",
      claimKey: "cold.alpha#status",
      content: "Cold Alpha status is green.",
      derivedFrom: [evidence.id],
      entities: [{ name: "Cold Alpha Corp", kind: "organization" }],
      metadata: { source: "cold-reader-test" },
    },
    SIGNER,
  );
  const contested = await engine.assertBelief(
    {
      scopeId,
      kind: "fact",
      claimKey: "cold.alpha#status",
      content: "Cold Alpha status is red.",
      derivedFrom: [evidence.id],
      operation: "contest",
    },
    SIGNER,
  );
  await engine.assertBelief(
    {
      scopeId,
      kind: "fact",
      claimKey: "cold.beta#status",
      content: "Cold Beta status is open.",
      derivedFrom: [evidence.id],
    },
    SIGNER,
  );
  await engine.assertBelief(
    {
      scopeId,
      kind: "fact",
      claimKey: "cold.beta#status",
      content: "Cold Beta status is closed.",
      derivedFrom: [evidence.id],
      operation: "contest",
    },
    SIGNER,
  );
  return { contestedBeliefId: contested.id, contestedClaimKey: "cold.alpha#status" };
}

describe("cold-reader (Wave P4)", () => {
  test("off-thread snapshot and enrichment counts match the synchronous SQL oracle", async () => {
    const { engine, dbPath } = createFileEngine();
    const scopeId = "scope:cold-reader-parity";
    await seedScope(engine, scopeId, 4, 2);

    // Independent handle on the same file-backed store: its caches are cold,
    // so these two calls compute the authoritative synchronous SQL.
    const oracle = openDatabase(dbPath);
    let expectedDocuments: ReturnType<typeof listScopeDocuments>;
    let expectedCounts: ReturnType<typeof readScopeEnrichmentCounts>;
    try {
      expectedDocuments = listScopeDocuments(oracle, scopeId, { limit: 50 });
      expectedCounts = readScopeEnrichmentCounts(oracle, scopeId);
    } finally {
      oracle.close();
    }

    // Concurrent cold misses across documents + enrichment count share ONE
    // single-flight document snapshot job (plus the count job).
    const [documents, counts] = await Promise.all([
      listScopeDocumentsAsync(engine.db, scopeId, { limit: 50 }),
      readScopeEnrichmentCountsAsync(engine.db, scopeId),
    ]);
    expect(documents).toEqual(expectedDocuments);
    expect(counts).toEqual(expectedCounts);
    expect(hasColdReaderWorker(engine.db)).toBe(true);
    const afterCold = coldReaderDiagnostics(engine.db);
    expect(afterCold.jobsPosted).toBe(2);

    // Warm cache: identical answers with zero additional worker IPC.
    const documentsWarm = await listScopeDocumentsAsync(engine.db, scopeId, { limit: 50 });
    const countsWarm = await readScopeEnrichmentCountsAsync(engine.db, scopeId);
    expect(documentsWarm).toEqual(expectedDocuments);
    expect(countsWarm).toEqual(expectedCounts);
    expect(coldReaderDiagnostics(engine.db).jobsPosted).toBe(afterCold.jobsPosted);
  });

  test("ensure* pre-warms caches and becomes a 0-IPC fast path", async () => {
    const { engine } = createFileEngine();
    const scopeId = "scope:cold-reader-ensure";
    await seedScope(engine, scopeId, 3, 1);

    expect(planScopeDocumentsSnapshot(engine.db, scopeId).state).toBe("miss");
    expect(planScopeEnrichmentCounts(engine.db, scopeId).state).toBe("miss");

    await Promise.all([
      ensureScopeDocumentsSnapshotAsync(engine.db, scopeId),
      ensureScopeEnrichmentCountsAsync(engine.db, scopeId),
    ]);
    expect(planScopeDocumentsSnapshot(engine.db, scopeId).state).toBe("warm");
    expect(planScopeEnrichmentCounts(engine.db, scopeId).state).toBe("warm");
    const jobs = coldReaderDiagnostics(engine.db).jobsPosted;

    await ensureScopeDocumentsSnapshotAsync(engine.db, scopeId);
    await ensureScopeEnrichmentCountsAsync(engine.db, scopeId);
    expect(coldReaderDiagnostics(engine.db).jobsPosted).toBe(jobs);
  });

  test("post-write freshness and post-forget absence are exact", async () => {
    const { engine } = createFileEngine();
    const scopeId = "scope:cold-reader-freshness";
    await seedScope(engine, scopeId, 3, 2);

    const initial = await listScopeDocumentsAsync(engine.db, scopeId, { limit: 50 });
    expect(initial.coverage.totalChunks).toBe(6);
    expect(initial.documents).toHaveLength(3);

    const sourceUri = "upload://cold-reader/fresh-write.md";
    await engine.recordEvidenceBatch(
      Array.from({ length: 2 }, (_, chunk) => ({
        scopeId,
        content: `Post-write freshness chunk ${chunk} written after the snapshot was warm.`,
        sourceUri,
        sourceClass: "upload",
        assertedBy: SIGNER.principalId,
        metadata: { title: "Fresh write", format: "md" },
      })),
      SIGNER,
    );

    const afterWrite = await listScopeDocumentsAsync(engine.db, scopeId, { limit: 50 });
    expect(afterWrite.coverage.totalChunks).toBe(8);
    const freshDoc = afterWrite.documents.find((doc) => doc.sourceUri === sourceUri);
    expect(freshDoc?.chunkCount).toBe(2);
    // The freshly rebuilt snapshot is cached; a repeat read posts no job.
    const jobsAfterWrite = coldReaderDiagnostics(engine.db).jobsPosted;
    const afterWriteWarm = await listScopeDocumentsAsync(engine.db, scopeId, { limit: 50 });
    expect(afterWriteWarm.coverage.totalChunks).toBe(8);
    expect(coldReaderDiagnostics(engine.db).jobsPosted).toBe(jobsAfterWrite);

    engine.forgetBySourcePrefix(scopeId, sourceUri, SIGNER);
    const afterForget = await listScopeDocumentsAsync(engine.db, scopeId, { limit: 50 });
    expect(afterForget.coverage.totalChunks).toBe(6);
    expect(afterForget.documents.some((doc) => doc.sourceUri === sourceUri)).toBe(false);
    const coverageAfterForget = await readScopeDocumentsCoverageAsync(engine.db, scopeId);
    expect(coverageAfterForget.totalChunks).toBe(6);
    const countsAfterForget = await readScopeEnrichmentCountsAsync(engine.db, scopeId);
    expect(countsAfterForget.activeEvidence).toBe(6);
    // Even the synchronous cached read agrees: no stale post-forget row remains.
    const syncAfterForget = listScopeDocuments(engine.db, scopeId, { limit: 50 });
    expect(syncAfterForget.documents.some((doc) => doc.sourceUri === sourceUri)).toBe(false);
  });

  test("a write during an in-flight read never poisons the cache with stale rows", async () => {
    const { engine } = createFileEngine();
    const scopeId = "scope:cold-reader-race";
    await seedScope(engine, scopeId, 3, 2);
    const forgottenUri = `upload://cold-reader/${scopeId}/doc-0.md`;

    // Start the cold off-thread read (samples epochBefore and posts the job),
    // then synchronously forget a document before awaiting the promise.
    const pending = listScopeDocumentsAsync(engine.db, scopeId, { limit: 50 });
    engine.forgetBySourcePrefix(scopeId, forgottenUri, SIGNER);
    await pending;

    // Whatever attempt won (the retry sees the new epoch), the cache must never
    // serve the forgotten document.
    const afterRace = await listScopeDocumentsAsync(engine.db, scopeId, { limit: 50 });
    expect(afterRace.documents.some((doc) => doc.sourceUri === forgottenUri)).toBe(false);
    expect(sortedSourceUris(afterRace)).toHaveLength(2);
    const syncRead = listScopeDocuments(engine.db, scopeId, { limit: 50 });
    expect(syncRead.documents.some((doc) => doc.sourceUri === forgottenUri)).toBe(false);
  });

  test(":memory: databases stay on the synchronous path with zero workers", async () => {
    const engine = createMemoryEngine();
    const scopeId = "scope:cold-reader-memory";
    await seedScope(engine, scopeId, 2, 1);

    const documents = await listScopeDocumentsAsync(engine.db, scopeId, { limit: 50 });
    const counts = await readScopeEnrichmentCountsAsync(engine.db, scopeId);
    expect(documents.documents).toHaveLength(2);
    expect(counts.activeEvidence).toBe(2);
    expect(hasColdReaderWorker(engine.db)).toBe(false);
    expect(coldReaderDiagnostics(engine.db)).toEqual({
      hasWorker: false,
      jobsPosted: 0,
      pending: 0,
      inflight: 0,
    });
    await ensureScopeDocumentsSnapshotAsync(engine.db, scopeId);
    await ensureScopeEnrichmentCountsAsync(engine.db, scopeId);
    expect(hasColdReaderWorker(engine.db)).toBe(false);
  });

  test("listScopeConflictsPagedAsync matches listScopeConflicts and warm hits are 0-IPC", async () => {
    const NOW = Date.UTC(2026, 0, 1);
    const { engine } = createFileEngine(() => NOW);
    const scopeId = "scope:cold-reader-conflicts";
    await seedConflictFixture(engine, scopeId);
    const expected = listScopeConflicts(engine, scopeId);
    expect(expected.length).toBe(2);
    expect(expected.map((group) => group.claimKey)).toEqual([
      "cold.alpha#status",
      "cold.beta#status",
    ]);

    const cold = await listScopeConflictsPagedAsync(engine, scopeId, {
      limit: 50,
      offset: 0,
    });
    expect(cold).toEqual({
      scopeId,
      totalGroups: expected.length,
      offset: 0,
      limit: 50,
      hasMore: false,
      conflicts: expected,
    });
    expect(hasColdReaderWorker(engine.db)).toBe(true);
    const posted = coldReaderDiagnostics(engine.db).jobsPosted;
    expect(posted).toBe(1);

    // Warm epoch: identical answer with zero additional worker IPC.
    const warm = await listScopeConflictsPagedAsync(engine, scopeId, {
      limit: 50,
      offset: 0,
    });
    expect(warm).toEqual(cold);
    expect(coldReaderDiagnostics(engine.db).jobsPosted).toBe(posted);

    // Page slice parity and honest hasMore.
    const firstPage = await listScopeConflictsPagedAsync(engine, scopeId, {
      limit: 1,
      offset: 0,
    });
    expect(firstPage.conflicts).toEqual(expected.slice(0, 1));
    expect(firstPage.totalGroups).toBe(expected.length);
    expect(firstPage.hasMore).toBe(true);
    expect(coldReaderDiagnostics(engine.db).jobsPosted).toBe(posted);

    // Filtered reads delegate to the SQL-pushed synchronous path.
    const filtered = await listScopeConflictsPagedAsync(engine, scopeId, {
      query: "alpha",
      limit: 50,
    });
    expect(filtered.conflicts.map((group) => group.claimKey)).toEqual(["cold.alpha#status"]);
    const byKey = await listScopeConflictsPagedAsync(engine, scopeId, {
      claimKey: "cold.beta#status",
    });
    expect(byKey.conflicts.map((group) => group.claimKey)).toEqual(["cold.beta#status"]);
    expect(coldReaderDiagnostics(engine.db).jobsPosted).toBe(posted);
  });

  test("listScopeConflictsPagedAsync is deletion-safe across a mid-flight forget", async () => {
    const NOW = Date.UTC(2026, 0, 1);
    const { engine } = createFileEngine(() => NOW);
    const scopeId = "scope:cold-reader-conflicts-race";
    const seeded = await seedConflictFixture(engine, scopeId);

    // Cold off-thread read starts; forget a contested belief synchronously
    // before the worker response is awaited.
    const pending = listScopeConflictsPagedAsync(engine, scopeId, { limit: 50, offset: 0 });
    engine.forget(
      {
        scopeId,
        beliefId: seeded.contestedBeliefId,
        reason: "cold-reader conflict race forget",
      },
      SIGNER,
    );
    const result = await pending;
    const afterForget = listScopeConflicts(engine, scopeId);
    expect(result.conflicts).toEqual(afterForget);
    expect(result.totalGroups).toBe(afterForget.length);
    expect(
      result.conflicts.some((group) =>
        group.candidates.some((candidate) => candidate.beliefId === seeded.contestedBeliefId),
      ),
    ).toBe(false);
    expect(JSON.stringify(result.conflicts)).not.toContain(seeded.contestedBeliefId);

    // The follow-up read also agrees with the authoritative post-forget state.
    const again = await listScopeConflictsPagedAsync(engine, scopeId, { limit: 50, offset: 0 });
    expect(again.conflicts).toEqual(afterForget);
  });

  test("graphInspectFullJsonAsync matches graphInspect JSON byte-for-byte and is deletion-safe", async () => {
    const { engine } = createFileEngine();
    const scopeId = "scope:cold-reader-graph";
    const seeded = await seedConflictFixture(engine, scopeId);

    const bytes = await graphInspectFullJsonAsync(engine, scopeId);
    expect(bytes).not.toBeNull();
    const decoded = new TextDecoder().decode(bytes as Uint8Array);
    expect(decoded).toBe(JSON.stringify({ success: true, ...engine.graphInspect(scopeId) }));
    expect(hasColdReaderWorker(engine.db)).toBe(true);
    const parsed = JSON.parse(decoded) as {
      success: boolean;
      scopeId: string;
      entities: unknown[];
      contested: unknown[];
    };
    expect(parsed.success).toBe(true);
    expect(parsed.scopeId).toBe(scopeId);
    expect(parsed.entities.length).toBeGreaterThan(0);
    expect(parsed.contested.length).toBeGreaterThan(0);

    // A forget() landing mid-flight discards the worker payload (`null`) so
    // deleted data can never leak; the caller falls back to the sync path.
    const pending = graphInspectFullJsonAsync(engine, scopeId);
    engine.forget(
      {
        scopeId,
        beliefId: seeded.contestedBeliefId,
        reason: "cold-reader graph race forget",
      },
      SIGNER,
    );
    expect(await pending).toBeNull();
    expect(
      JSON.stringify({ success: true, ...engine.graphInspect(scopeId) }),
    ).not.toContain(seeded.contestedBeliefId);
  });

  test("graphInspectFullJsonAsync returns null for :memory: databases", async () => {
    const NOW = Date.UTC(2026, 0, 1);
    const engine = createMemoryEngine(() => NOW);
    const scopeId = "scope:cold-reader-graph-memory";
    await seedConflictFixture(engine, scopeId);
    expect(await graphInspectFullJsonAsync(engine, scopeId)).toBeNull();
    expect(hasColdReaderWorker(engine.db)).toBe(false);
    expect(coldReaderDiagnostics(engine.db).jobsPosted).toBe(0);

    // Unfiltered conflicts async read stays on the synchronous path too.
    const conflicts = await listScopeConflictsPagedAsync(engine, scopeId, {
      limit: 50,
      offset: 0,
    });
    expect(conflicts.conflicts).toEqual(listScopeConflicts(engine, scopeId));
    expect(hasColdReaderWorker(engine.db)).toBe(false);
  });

  test("closing the database terminates the worker with zero leaked threads", async () => {
    const baselineWorkers = activeColdReaderWorkerCount();
    const { engine } = createFileEngine();
    const scopeId = "scope:cold-reader-close";
    await seedScope(engine, scopeId, 2, 1);
    await listScopeDocumentsAsync(engine.db, scopeId, { limit: 50 });
    expect(hasColdReaderWorker(engine.db)).toBe(true);
    expect(activeColdReaderWorkerCount()).toBeGreaterThanOrEqual(baselineWorkers + 1);

    engine.close();
    expect(hasColdReaderWorker(engine.db)).toBe(false);
    for (
      let attempt = 0;
      attempt < 100 && activeColdReaderWorkerCount() > baselineWorkers;
      attempt += 1
    ) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    expect(activeColdReaderWorkerCount()).toBe(baselineWorkers);
  });
});
