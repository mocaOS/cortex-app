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
  hasColdReaderWorker,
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

function createFileEngine(): { engine: CortexEngine; dbPath: string } {
  const dir = mkdtempSync(join(tmpdir(), "cortex-cold-reader-"));
  DIRS.push(dir);
  const dbPath = join(dir, "cortex.db");
  const engine = new CortexEngine({ dbPath });
  ENGINES.push(engine);
  engine.registerPrincipal(SIGNER);
  return { engine, dbPath };
}

function createMemoryEngine(): CortexEngine {
  const engine = new CortexEngine();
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
