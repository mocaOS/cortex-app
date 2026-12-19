/**
 * Per-document Tier A–D ingestion coverage.
 *
 * Black-box over a real in-memory `CortexEngine`: fresh ingestion is "basic",
 * dense vectors lift a document to "embedded", and only a matching
 * `enrichment_state.content_hash` counts as Tier D. The scope-wide `coverage`
 * block must stay independent of search/paging/filter, and `graphCore()` must
 * report the same totals it can act on.
 */

import { describe, expect, test } from "bun:test";

import {
  CortexEngine,
  DEFAULT_PRIVATE_SCOPE_ID,
  generateKeypair,
  type DatabaseHandle,
  type EvidenceRecord,
  type PrincipalKeypair,
} from "../src/index.ts";
import { listScopeDocuments, queryGraphCore } from "../src/graph-queries.ts";

const ENGINES: CortexEngine[] = [];

function setup(): { engine: CortexEngine; signer: PrincipalKeypair; scopeId: string } {
  const engine = new CortexEngine();
  ENGINES.push(engine);
  const signer = generateKeypair("human:enrichment-coverage", "human");
  engine.registerPrincipal(signer);
  return { engine, signer, scopeId: DEFAULT_PRIVATE_SCOPE_ID };
}

function chunkText(label: string, index: number): string {
  return [
    `${label} research note ${index}.`,
    `The ${label} programme curates digital artwork and publishes collector guides,`,
    `organises themed exhibitions and documents every acquisition decision in detail.`,
  ].join(" ");
}

async function seedDocument(
  engine: CortexEngine,
  signer: PrincipalKeypair,
  sourceUri: string,
  chunkCount = 1,
  label = sourceUri,
): Promise<EvidenceRecord[]> {
  const batch = await engine.recordEvidenceBatch(
    Array.from({ length: chunkCount }, (_, index) => ({
      scopeId: DEFAULT_PRIVATE_SCOPE_ID,
      content: chunkText(label, index),
      sourceUri,
      sourceClass: "test",
      assertedBy: signer.principalId,
    })),
    signer,
  );
  return batch.records;
}

/** Replaces the hash vector of one chunk with a dense (Tier C) embedding. */
function makeDense(engine: CortexEngine, evidenceId: string): void {
  engine.db
    .prepare("UPDATE vectors SET embedder_id = ? WHERE owner_id = ? AND owner_type = 'evidence'")
    .run("bge-m3@1024", evidenceId);
}

function markEnriched(
  engine: CortexEngine,
  records: readonly EvidenceRecord[],
  modelId = "mock/model-tier-d",
  contentHashOverride?: string,
  now = 1_700_000_000_000,
): void {
  for (const record of records) {
    engine.enrichmentStore.markEvidenceEnriched({
      evidenceId: record.id,
      scopeId: DEFAULT_PRIVATE_SCOPE_ID,
      contentHash: contentHashOverride ?? record.contentHash,
      modelId,
      entitiesExtracted: 1,
      relationsExtracted: 1,
      beliefsExtracted: 1,
      now,
    });
  }
}

function findDoc(
  engine: CortexEngine,
  sourceUri: string,
): ReturnType<typeof listScopeDocuments>["documents"][number] {
  const result = listScopeDocuments(engine.db, DEFAULT_PRIVATE_SCOPE_ID, { limit: 200 });
  const doc = result.documents.find((entry) => entry.sourceUri === sourceUri);
  if (!doc) throw new Error(`document ${sourceUri} not listed`);
  return doc;
}

describe("per-document enrichment status", () => {
  test("freshly ingested hash-embedded documents are basic", async () => {
    const { engine, signer } = setup();
    await seedDocument(engine, signer, "upload://tier/basic.md", 2, "Basic");

    const result = listScopeDocuments(engine.db, DEFAULT_PRIVATE_SCOPE_ID);
    const doc = result.documents[0];
    expect(doc?.sourceUri).toBe("upload://tier/basic.md");
    expect(doc?.chunkCount).toBe(2);
    expect(doc?.embeddedChunks).toBe(0);
    expect(doc?.enrichedChunks).toBe(0);
    expect(doc?.enrichmentStatus).toBe("basic");
    expect(doc?.lastEnrichedAt).toBeUndefined();
    expect(doc?.enrichmentModel).toBeUndefined();

    expect(result.coverage.basicDocuments).toBe(1);
    expect(result.coverage.tierDDocuments).toBe(0);
    expect(result.coverage.totalChunks).toBe(2);
    expect(result.coverage.enrichedChunks).toBe(0);
    expect(result.coverage.graphComplete).toBe(false);
  });

  test("dense vectors lift a document to embedded (Tier C)", async () => {
    const { engine, signer } = setup();
    const [first, second] = await seedDocument(engine, signer, "upload://tier/embedded.md", 2, "Embedded");
    makeDense(engine, first!.id);
    makeDense(engine, second!.id);

    const doc = findDoc(engine, "upload://tier/embedded.md");
    expect(doc.embeddedChunks).toBe(2);
    expect(doc.enrichedChunks).toBe(0);
    expect(doc.enrichmentStatus).toBe("embedded");

    const coverage = listScopeDocuments(engine.db, DEFAULT_PRIVATE_SCOPE_ID).coverage;
    expect(coverage.embeddedDocuments).toBe(1);
    expect(coverage.basicDocuments).toBe(0);
    expect(coverage.embeddedChunks).toBe(2);
    expect(coverage.graphComplete).toBe(false);

    // One dense chunk out of two is not "embedded": the whole doc must be dense.
    const partialDense = await seedDocument(engine, signer, "upload://tier/mixed.md", 2, "Mixed");
    makeDense(engine, partialDense[0]!.id);
    const mixed = findDoc(engine, "upload://tier/mixed.md");
    expect(mixed.embeddedChunks).toBe(1);
    expect(mixed.enrichmentStatus).toBe("basic");
  });

  test("one enriched chunk out of two is partial", async () => {
    const { engine, signer } = setup();
    const records = await seedDocument(engine, signer, "upload://tier/partial.md", 2, "Partial");
    markEnriched(engine, records.slice(0, 1));

    const doc = findDoc(engine, "upload://tier/partial.md");
    expect(doc.chunkCount).toBe(2);
    expect(doc.enrichedChunks).toBe(1);
    expect(doc.enrichmentStatus).toBe("partial");
    expect(doc.lastEnrichedAt).toBe(1_700_000_000_000);
    expect(doc.enrichmentModel).toBe("mock/model-tier-d");

    const coverage = listScopeDocuments(engine.db, DEFAULT_PRIVATE_SCOPE_ID).coverage;
    expect(coverage.partialDocuments).toBe(1);
    expect(coverage.tierDDocuments).toBe(0);
    expect(coverage.enrichedChunks).toBe(1);
    expect(coverage.unenrichedChunks).toBe(1);
  });

  test("a fully enriched document is Tier D with model and timestamp", async () => {
    const { engine, signer } = setup();
    const records = await seedDocument(engine, signer, "upload://tier/done.md", 2, "Done");
    markEnriched(engine, records);

    const doc = findDoc(engine, "upload://tier/done.md");
    expect(doc.enrichedChunks).toBe(2);
    expect(doc.enrichmentStatus).toBe("tier_d");
    expect(doc.lastEnrichedAt).toBe(1_700_000_000_000);
    expect(doc.enrichmentModel).toBe("mock/model-tier-d");

    const coverage = listScopeDocuments(engine.db, DEFAULT_PRIVATE_SCOPE_ID).coverage;
    expect(coverage.tierDDocuments).toBe(1);
    expect(coverage.enrichedChunks).toBe(2);
    expect(coverage.unenrichedChunks).toBe(0);
    expect(coverage.unenrichedDocuments).toBe(0);
    expect(coverage.graphComplete).toBe(true);
  });

  test("a stale enrichment hash never counts as enriched", async () => {
    const { engine, signer } = setup();
    const records = await seedDocument(engine, signer, "upload://tier/stale.md", 2, "Stale");
    markEnriched(engine, records, "mock/model-old", "stale-content-hash");

    const doc = findDoc(engine, "upload://tier/stale.md");
    expect(doc.enrichedChunks).toBe(0);
    expect(doc.enrichmentStatus).toBe("basic");
    expect(doc.lastEnrichedAt).toBeUndefined();
    expect(doc.enrichmentModel).toBeUndefined();

    const coverage = listScopeDocuments(engine.db, DEFAULT_PRIVATE_SCOPE_ID).coverage;
    expect(coverage.enrichedChunks).toBe(0);
    expect(coverage.graphComplete).toBe(false);
  });

  test("enrichmentModel is the model behind lastEnrichedAt, not the lexical max", async () => {
    const { engine, signer } = setup();
    const records = await seedDocument(engine, signer, "upload://tier/models.md", 2, "Models");
    // "zzz-older" sorts highest lexicographically but ran first; the reported
    // model must follow the timestamp, so the newer "aaa-newer" wins.
    markEnriched(engine, [records[0]!], "zzz-older", undefined, 100);
    markEnriched(engine, [records[1]!], "aaa-newer", undefined, 200);

    const doc = findDoc(engine, "upload://tier/models.md");
    expect(doc.enrichedChunks).toBe(2);
    expect(doc.enrichmentStatus).toBe("tier_d");
    expect(doc.lastEnrichedAt).toBe(200);
    expect(doc.enrichmentModel).toBe("aaa-newer");
  });

  test("expired-but-active evidence is excluded everywhere", async () => {
    const { engine, signer } = setup();
    const live = await seedDocument(engine, signer, "upload://tier/live.md", 1, "Live");
    const expired = await seedDocument(engine, signer, "upload://tier/expired.md", 2, "Expired");
    engine.db
      .prepare("UPDATE evidence SET expired_at = ? WHERE id IN (?, ?)")
      .run(1_700_000_000_000, expired[0]!.id, expired[1]!.id);

    const result = listScopeDocuments(engine.db, DEFAULT_PRIVATE_SCOPE_ID);
    expect(result.total).toBe(1);
    expect(result.documents.map((doc) => doc.sourceUri)).toEqual(["upload://tier/live.md"]);
    expect(result.coverage.totalDocuments).toBe(1);
    expect(result.coverage.totalChunks).toBe(1);
    expect(result.coverage.unenrichedChunks).toBe(1);

    // The enrichment queue and progress counters use the same predicate, so
    // document coverage, graph stats and the queue can never disagree.
    const progress = engine.enrichmentStore.enrichmentProgress(DEFAULT_PRIVATE_SCOPE_ID);
    expect(progress.activeEvidence).toBe(1);
    const queue = engine.enrichmentStore.listUnenrichedEvidenceIds(DEFAULT_PRIVATE_SCOPE_ID);
    expect(queue.map((entry) => entry.id)).toEqual([live[0]!.id]);

    const core = queryGraphCore(engine.db, DEFAULT_PRIVATE_SCOPE_ID);
    expect(core.stats.documents).toBe(result.coverage.totalDocuments);
    expect(core.stats.evidence).toBe(progress.activeEvidence);
    expect(core.stats.unenrichedEvidence).toBe(queue.length);
    expect(core.stats.graphComplete).toBe(false);
  });
});

describe("scope-wide coverage and enrichment filters", () => {
  async function seedLadder(): Promise<{
    engine: CortexEngine;
    uris: { basic: string; embedded: string; partial: string; tierD: string; stale: string };
  }> {
    const { engine, signer } = setup();
    const uris = {
      basic: "upload://ladder/basic.md",
      embedded: "upload://ladder/embedded.md",
      partial: "upload://ladder/partial.md",
      tierD: "upload://ladder/tier-d.md",
      stale: "upload://ladder/stale.md",
    };
    await seedDocument(engine, signer, uris.basic, 1, "Basic");
    const embedded = await seedDocument(engine, signer, uris.embedded, 1, "Embedded");
    makeDense(engine, embedded[0]!.id);
    const partial = await seedDocument(engine, signer, uris.partial, 2, "Partial");
    markEnriched(engine, partial.slice(0, 1));
    const tierD = await seedDocument(engine, signer, uris.tierD, 1, "Done");
    markEnriched(engine, tierD);
    const stale = await seedDocument(engine, signer, uris.stale, 1, "Stale");
    markEnriched(engine, stale, "mock/model-old", "stale-content-hash");
    return { engine, uris };
  }

  test("coverage describes the whole scope while filters narrow only the page", async () => {
    const { engine, uris } = await seedLadder();
    const covered = listScopeDocuments(engine.db, DEFAULT_PRIVATE_SCOPE_ID).coverage;
    expect(covered).toMatchObject({
      totalDocuments: 5,
      tierDDocuments: 1,
      partialDocuments: 1,
      embeddedDocuments: 1,
      basicDocuments: 2,
      unenrichedDocuments: 4,
      totalChunks: 6,
      embeddedChunks: 1,
      enrichedChunks: 2,
      unenrichedChunks: 4,
      graphComplete: false,
    });

    const tierD = listScopeDocuments(engine.db, DEFAULT_PRIVATE_SCOPE_ID, { enrichment: "tier_d" });
    expect(tierD.total).toBe(1);
    expect(tierD.documents.map((doc) => doc.sourceUri)).toEqual([uris.tierD]);
    expect(tierD.coverage).toEqual(covered);

    const enrichedAlias = listScopeDocuments(engine.db, DEFAULT_PRIVATE_SCOPE_ID, {
      enrichment: "enriched",
    });
    expect(enrichedAlias.documents.map((doc) => doc.sourceUri)).toEqual([uris.tierD]);

    const partial = listScopeDocuments(engine.db, DEFAULT_PRIVATE_SCOPE_ID, { enrichment: "partial" });
    expect(partial.documents.map((doc) => doc.sourceUri)).toEqual([uris.partial]);

    const embedded = listScopeDocuments(engine.db, DEFAULT_PRIVATE_SCOPE_ID, {
      enrichment: "embedded",
    });
    expect(embedded.documents.map((doc) => doc.sourceUri)).toEqual([uris.embedded]);

    const basic = listScopeDocuments(engine.db, DEFAULT_PRIVATE_SCOPE_ID, { enrichment: "basic" });
    expect(basic.documents.map((doc) => doc.sourceUri).sort()).toEqual(
      [uris.basic, uris.stale].sort(),
    );

    const unenriched = listScopeDocuments(engine.db, DEFAULT_PRIVATE_SCOPE_ID, {
      enrichment: "unenriched",
    });
    expect(unenriched.total).toBe(4);
    expect(unenriched.documents.some((doc) => doc.sourceUri === uris.tierD)).toBe(false);
    expect(unenriched.coverage).toEqual(covered);

    const gapsAlias = listScopeDocuments(engine.db, DEFAULT_PRIVATE_SCOPE_ID, { enrichment: "gaps" });
    expect(gapsAlias.total).toBe(4);

    // Unknown filter values never hide documents.
    const all = listScopeDocuments(engine.db, DEFAULT_PRIVATE_SCOPE_ID, { enrichment: "all" });
    expect(all.total).toBe(5);
    const unknown = listScopeDocuments(engine.db, DEFAULT_PRIVATE_SCOPE_ID, {
      enrichment: "not-a-tier",
    });
    expect(unknown.total).toBe(5);
  });

  test("paged lists keep the filtered total and build the grouped snapshot once", async () => {
    const { engine } = await seedLadder();
    const first = listScopeDocuments(engine.db, DEFAULT_PRIVATE_SCOPE_ID, { limit: 2 });
    expect(first.documents).toHaveLength(2);
    expect(first.total).toBe(5);

    const second = listScopeDocuments(engine.db, DEFAULT_PRIVATE_SCOPE_ID, { limit: 2, offset: 2 });
    expect(second.documents).toHaveLength(2);
    expect(second.total).toBe(5);

    // A page past the end has no `COUNT(*) OVER ()` row to report, so the
    // fallback count answers instead of inventing a total of 0.
    const pastEnd = listScopeDocuments(engine.db, DEFAULT_PRIVATE_SCOPE_ID, {
      limit: 2,
      offset: 50,
    });
    expect(pastEnd.documents).toHaveLength(0);
    expect(pastEnd.total).toBe(5);

    const filtered = listScopeDocuments(engine.db, DEFAULT_PRIVATE_SCOPE_ID, {
      enrichment: "unenriched",
      limit: 1,
    });
    expect(filtered.documents).toHaveLength(1);
    expect(filtered.total).toBe(4);

    // One grouped pass builds the unified snapshot (page + filtered total +
    // scope-wide coverage together); a warm read on the same handle performs
    // zero grouped scans.
    let groupedScans = 0;
    const counting: DatabaseHandle = {
      driver: engine.db.driver,
      path: engine.db.path,
      exec: (sql) => engine.db.exec(sql),
      prepare: (sql) => {
        if (/WITH docs AS/.test(sql)) groupedScans += 1;
        return engine.db.prepare(sql);
      },
      transaction: (fn) => engine.db.transaction(fn),
      close: () => engine.db.close(),
    };
    const page = listScopeDocuments(counting, DEFAULT_PRIVATE_SCOPE_ID, { limit: 2 });
    expect(page.total).toBe(5);
    expect(groupedScans).toBe(1);
    const warmPage = listScopeDocuments(counting, DEFAULT_PRIVATE_SCOPE_ID, { limit: 2 });
    expect(warmPage.total).toBe(5);
    expect(groupedScans).toBe(1);
  });

  test("graphCore reports the same enrichment totals", async () => {
    const { engine } = await seedLadder();
    const coverage = listScopeDocuments(engine.db, DEFAULT_PRIVATE_SCOPE_ID).coverage;
    const core = queryGraphCore(engine.db, DEFAULT_PRIVATE_SCOPE_ID);
    expect(core.stats.enrichedEvidence).toBe(coverage.enrichedChunks);
    expect(core.stats.unenrichedEvidence).toBe(coverage.unenrichedChunks);
    expect(core.stats.embeddedEvidence).toBe(coverage.embeddedChunks);
    expect(core.stats.enrichedDocuments).toBe(coverage.tierDDocuments);
    expect(core.stats.unenrichedDocuments).toBe(coverage.unenrichedDocuments);
    expect(core.stats.graphComplete).toBe(false);

    // Engine-level wrapper forwards the same additive stats.
    const viaEngine = engine.graphCore(DEFAULT_PRIVATE_SCOPE_ID);
    expect(viaEngine.stats).toMatchObject({
      enrichedEvidence: 2,
      unenrichedEvidence: 4,
      embeddedEvidence: 1,
      enrichedDocuments: 1,
      unenrichedDocuments: 4,
      graphComplete: false,
    });
  });

  test("listUnenrichedEvidenceIds honours a sourceUris filter", async () => {
    const { engine, signer } = setup();
    const first = await seedDocument(engine, signer, "upload://target/first.md", 2, "First");
    const second = await seedDocument(engine, signer, "upload://target/second.md", 1, "Second");

    const scoped = engine.enrichmentStore.listUnenrichedEvidenceIds(DEFAULT_PRIVATE_SCOPE_ID, {
      sourceUris: ["upload://target/first.md"],
    });
    expect(scoped.map((entry) => entry.id).sort()).toEqual(first.map((record) => record.id).sort());

    const both = engine.enrichmentStore.listUnenrichedEvidenceIds(DEFAULT_PRIVATE_SCOPE_ID, {
      sourceUris: ["upload://target/first.md", "upload://target/second.md"],
    });
    expect(both).toHaveLength(3);

    // Omitted filter keeps the whole scope, exactly as before.
    const all = engine.enrichmentStore.listUnenrichedEvidenceIds(DEFAULT_PRIVATE_SCOPE_ID);
    expect(all).toHaveLength(3);

    // Already-enriched chunks drop out of a targeted queue.
    markEnriched(engine, second);
    const after = engine.enrichmentStore.listUnenrichedEvidenceIds(DEFAULT_PRIVATE_SCOPE_ID, {
      sourceUris: ["upload://target/second.md"],
    });
    expect(after).toHaveLength(0);
  });

  test("a legacy database without enrichment_state degrades to zero", async () => {
    const { engine, signer } = setup();
    await seedDocument(engine, signer, "upload://legacy/doc.md", 2, "Legacy");
    engine.db.exec("DROP TABLE enrichment_state");

    const result = listScopeDocuments(engine.db, DEFAULT_PRIVATE_SCOPE_ID);
    expect(result.documents[0]?.enrichedChunks).toBe(0);
    expect(result.documents[0]?.enrichmentStatus).toBe("basic");
    expect(result.coverage.enrichedChunks).toBe(0);
    expect(result.coverage.totalChunks).toBe(2);
    expect(result.coverage.graphComplete).toBe(false);

    const filtered = listScopeDocuments(engine.db, DEFAULT_PRIVATE_SCOPE_ID, {
      enrichment: "unenriched",
    });
    expect(filtered.total).toBe(1);

    const core = queryGraphCore(engine.db, DEFAULT_PRIVATE_SCOPE_ID);
    expect(core.stats.enrichedEvidence).toBe(0);
    expect(core.stats.unenrichedEvidence).toBe(2);
    expect(core.stats.graphComplete).toBe(false);
  });
});
