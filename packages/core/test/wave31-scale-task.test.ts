/**
 * Wave 31 Slice C — large-graph `entity_degrees` cache, FTS-only `task`
 * beliefs, per-scope ontology policy, recall cosine dedup and page listing.
 *
 * Five cohesive contracts, all hermetic (in-memory SQLite, zero network):
 *
 *  1. **Large-graph speed.** A synthetic **100,000-entity / 500,000-relation**
 *     scope — carrying the exact live production corpus on top (1,615
 *     transcripts / 68,863 active chunks, hash-embedded and Tier D enriched) —
 *     answers `queryGraphCore(..., { limit: 120 })` through the additive
 *     `entity_degrees` cache and the watermark-validated coverage memo: one
 *     cold call populates both, then the warm p50 must stay under 50 ms (the
 *     pre-31K-2 plan joined and sorted all 100k cached rows, ~85–124 ms, and
 *     the un-memoized coverage regroup cost another ~87 ms at corpus scale).
 *     The cached answer is checked for correctness (top-degree node, edges,
 *     connected-entity count, exact degree sum, document/chunk totals) against
 *     a direct recount, and every corpus change (append, retraction, embedding,
 *     enrichment) is proven to invalidate the memo immediately.
 *  2. **Cache accuracy.** `insertRelation`, `upsertEnrichedRelation`,
 *     `deleteRelationsByBelief`, `promoteAutoGraphUncapped`,
 *     `scrubEvidenceProvenance` and `engine.forget()` all leave
 *     `entity_degrees` byte-equal to a from-scratch recount.
 *  3. **`task` is FTS-only.** A `"task"` belief writes zero `vectors` rows, is
 *     skipped by `reembedScope()`, is still returned by FTS `recall()`, while
 *     `"instruction"` is embedded normally and `forget()` works on both.
 *  4. **Scope ontology policy.** `createScope` / `updateScope` persist a valid
 *     `ScopeOntology` (round-tripped through `scopes.policy_json`) and reject an
 *     invalid one with `invalid_request`, `ontology: null` removes it.
 *  5. **Recall cosine dedup + page listing.** `dedupCosineThreshold: 0.65`
 *     drops a lower-ranked near-duplicate while keeping distinct items, and
 *     `listKnowledgePages()` returns the live pages sorted by slug, skipping a
 *     manifest-only page with zero active sections.
 */

import { describe, expect, test } from "bun:test";

import {
  CortexEngine,
  CortexError,
  ONTOLOGY_SCHEMA_VERSION,
  WriteGateway,
  createKnowledgePage,
  ensureEnrichmentSchema,
  generateKeypair,
  listKnowledgePages,
  listScopeDocuments,
  openDatabase,
  queryGraphCore,
  type BeliefRecord,
  type DatabaseHandle,
  type EntityNode,
  type PrincipalKeypair,
  type ScopeOntology,
} from "../src/index.ts";

const NOW = 1_000;
const SCOPE = "scope:w31-c";

// ---------------------------------------------------------------------------
// Fixture helpers
// ---------------------------------------------------------------------------

interface Fixture {
  engine: CortexEngine;
  human: PrincipalKeypair;
  scopeId: string;
}

function setup(): Fixture {
  const engine = new CortexEngine({ now: () => NOW });
  const human = generateKeypair("human:w31-c", "human");
  engine.registerPrincipal(human);
  const scope = engine.createScope({ id: SCOPE, name: "wave31 c", kind: "team" }, human);
  ensureEnrichmentSchema(engine.db);
  return { engine, human, scopeId: scope.id };
}

function entity(scopeId: string, name: string): EntityNode {
  return {
    id: `ent_${name.replace(/[^a-z0-9]+/giu, "_").toLowerCase()}`,
    scopeId,
    name,
    normalizedName: name.toLowerCase(),
    kind: "manual",
    createdAt: NOW,
    createdBy: "human:w31-c",
  };
}

/** Cached `entity_degrees` rows for one scope, keyed by entity id. */
function cachedDegrees(db: DatabaseHandle, scopeId: string): Map<string, number> {
  const map = new Map<string, number>();
  for (const row of db
    .prepare("SELECT entity_id, degree FROM entity_degrees WHERE scope_id = ? ORDER BY entity_id")
    .all<{ entity_id: string; degree: number }>(scopeId)) {
    map.set(row.entity_id, Number(row.degree));
  }
  return map;
}

/** Exact incidence degree recomputed straight from `relations` in SQL. */
function recountDegrees(db: DatabaseHandle, scopeId: string): Map<string, number> {
  const map = new Map<string, number>();
  for (const row of db
    .prepare(
      `SELECT entity_id, COUNT(*) AS degree FROM (
         SELECT from_entity_id AS entity_id FROM relations WHERE scope_id = ?
         UNION ALL
         SELECT to_entity_id AS entity_id FROM relations WHERE scope_id = ?
       ) GROUP BY entity_id ORDER BY entity_id`,
    )
    .all<{ entity_id: string; degree: number }>(scopeId, scopeId)) {
    map.set(row.entity_id, Number(row.degree));
  }
  return map;
}

/** The cache holds exactly the positive-degree rows of a recount. */
function expectDegreesAccurate(engine: CortexEngine, scopeId: string): void {
  const expected = recountDegrees(engine.db, scopeId);
  const cached = cachedDegrees(engine.db, scopeId);
  expect([...cached.keys()].sort()).toEqual([...expected.keys()].sort());
  for (const [entityId, degree] of expected) {
    expect(cached.get(entityId)).toBe(degree);
  }
}

function relationCount(db: DatabaseHandle, scopeId: string): number {
  const row = db
    .prepare("SELECT COUNT(*) AS n FROM relations WHERE scope_id = ?")
    .get<{ n: number }>(scopeId);
  return Number(row?.n ?? 0);
}

// ---------------------------------------------------------------------------
// 1. 100k-entity / 500k-relation benchmark — with the live corpus on top
// ---------------------------------------------------------------------------

describe("entity_degrees on a 100k-entity / 500k-relation scope", () => {
  const SCOPE_ID = "scope:w31-scale";
  const ENTITY_COUNT = 100_000;
  const RELATION_COUNT = 500_000;
  const HUB_ROWS = 100_000;
  const HUB_ID = "ent_scale_000000";
  const CORE_LIMIT = 120;
  // The exact live Coolify corpus shape: 1,615 transcripts / 68,863 chunks.
  const DOC_COUNT = 1_615;
  const CHUNK_COUNT = 68_863;
  const HASH_EMBEDDER = "cortex-ngram-hash-8";

  interface ScaleFixture {
    db: DatabaseHandle;
    insertChunk: (input: {
      chunkId: string;
      seq: number;
      sourceUri: string;
      status?: "active" | "retracted";
      /** Write the Tier A hash vector (default `true`). */
      embedded?: boolean;
      /** Write the Tier D `enrichment_state` row (default `true`). */
      enriched?: boolean;
    }) => void;
    embed: (chunkId: string, embedderId: string) => void;
    enrich: (chunkId: string) => void;
  }

  function seedLargeGraph(): ScaleFixture {
    const db = openDatabase(":memory:");
    const gateway = new WriteGateway({ db });
    gateway.initSchema();
    ensureEnrichmentSchema(db);
    db.prepare(
      `INSERT INTO scopes (id, name, kind, policy_json, created_at, created_by)
       VALUES (?, 'w31 scale', 'team', '{}', ?, 'system:bench')`,
    ).run(SCOPE_ID, NOW);
    const insertEntity = db.prepare(
      `INSERT INTO entities (id, scope_id, name, normalized_name, kind, created_at, created_by)
       VALUES (?, ?, ?, ?, 'manual', ?, 'system:bench')`,
    );
    const insertRelation = db.prepare(
      `INSERT INTO relations
       (id, scope_id, from_entity_id, to_entity_id, predicate, belief_id, weight, created_at)
       VALUES (?, ?, ?, ?, ?, NULL, 1, ?)`,
    );
    const chunkRow = db.prepare(
      `INSERT INTO evidence
       (id, scope_id, content_hash, content, source_uri, source_class, recorded_by, asserted_by,
        retrieved_at, valid_at, recorded_at, expired_at, status, integrity, embedder_id, dim,
        crypto_shred, key_id, signature, seq, metadata_json, media_json)
       VALUES (?, ?, ?, ?, ?, 'transcript', 'system:bench', 'system:bench',
               ?, NULL, ?, NULL, ?, 'trusted_human', ?, 8,
               1, NULL, 'sig', ?, NULL, NULL)`,
    );
    const vectorRow = db.prepare(
      `INSERT OR REPLACE INTO vectors
       (owner_id, owner_type, scope_id, embedder_id, dim, binary, int8, float)
       VALUES (?, 'evidence', ?, ?, 8, ?, ?, ?)`,
    );
    const enrichmentRow = db.prepare(
      `INSERT OR REPLACE INTO enrichment_state
       (evidence_id, scope_id, content_hash, model_id, entities_extracted, relations_extracted,
        beliefs_extracted, enriched_at)
       VALUES (?, ?, ?, 'bench-model', 0, 0, 0, ?)`,
    );
    const blob = new Uint8Array(8);
    const id = (index: number): string => `ent_scale_${String(index).padStart(6, "0")}`;
    const chunkIdOf = (index: number): string => `ev_scale_${String(index).padStart(6, "0")}`;
    const sourceUriOf = (doc: number): string => `evidence://meeting-${doc}.txt`;
    /** 1,615 transcripts, 68,863 chunks, every chunk hash-embedded and enriched. */
    const insertChunk = (input: {
      chunkId: string;
      seq: number;
      sourceUri: string;
      status?: "active" | "retracted";
      embedded?: boolean;
      enriched?: boolean;
    }): void => {
      const status = input.status ?? "active";
      chunkRow.run(
        input.chunkId,
        SCOPE_ID,
        `sha256:scale-${input.seq}`,
        `Transcript chunk ${input.seq}: the platform sync covered latency, rollout and federation.`,
        input.sourceUri,
        NOW,
        NOW,
        status,
        HASH_EMBEDDER,
        input.seq,
      );
      if (status !== "active") return;
      if (input.embedded ?? true) {
        vectorRow.run(input.chunkId, SCOPE_ID, HASH_EMBEDDER, blob, blob, blob);
      }
      if (input.enriched ?? true) {
        enrichmentRow.run(input.chunkId, SCOPE_ID, `sha256:scale-${input.seq}`, NOW);
      }
    };

    db.transaction(() => {
      for (let index = 0; index < ENTITY_COUNT; index += 1) {
        insertEntity.run(
          id(index),
          SCOPE_ID,
          `Scale Entity ${index}`,
          `scale entity ${index}`,
          NOW,
        );
      }
      // 100k hub rows: ent_000001..ent_001000 --hub_<i>--> ent_000000. The
      // predicate differs per row, so every (from, to, predicate) triple is
      // unique and the hub's incidence degree is exactly 100,000.
      let relationIndex = 0;
      for (let index = 0; index < HUB_ROWS; index += 1) {
        insertRelation.run(
          `rel_scale_${String(relationIndex).padStart(6, "0")}`,
          SCOPE_ID,
          id(1 + (index % 1000)),
          HUB_ID,
          `hub_${index}`,
          NOW,
        );
        relationIndex += 1;
      }
      // 400k unique co-occurrence rows: `from` repeats once per full pass over
      // the entity table, so every (from, to, predicate) triple stays unique.
      for (let index = 0; index < RELATION_COUNT - HUB_ROWS; index += 1) {
        const from = index % ENTITY_COUNT;
        const to = (Math.floor(index / ENTITY_COUNT) + index) % ENTITY_COUNT;
        insertRelation.run(
          `rel_scale_${String(relationIndex).padStart(6, "0")}`,
          SCOPE_ID,
          id(from),
          id(to),
          "co_occurs",
          NOW,
        );
        relationIndex += 1;
      }
      // The live corpus rides on the same scope: coverage must not re-group all
      // 68,863 chunks on every warm graph call.
      for (let index = 0; index < CHUNK_COUNT; index += 1) {
        insertChunk({
          chunkId: chunkIdOf(index),
          seq: index + 1,
          sourceUri: sourceUriOf(index % DOC_COUNT),
        });
      }
    });
    // `auto_entity_stats` is populated for every entity: this is the shape the
    // 31C review measured, where the doc-frequency join forced a 100k-row temp
    // B-tree sort on every warm call.
    db.prepare(
      `INSERT INTO auto_entity_stats (scope_id, normalized_name, doc_freq)
       SELECT ?, normalized_name, ? FROM entities WHERE scope_id = ?`,
    ).run(SCOPE_ID, 1, SCOPE_ID);
    return {
      db,
      insertChunk,
      embed: (chunkId, embedderId) =>
        vectorRow.run(chunkId, SCOPE_ID, embedderId, blob, blob, blob),
      // Tier D enrichment is only counted when it carries the *current*
      // evidence content hash, so the helper reads it back like the enricher.
      enrich: (chunkId) => {
        const hash = db
          .prepare("SELECT content_hash FROM evidence WHERE id = ?")
          .get<{ content_hash: string }>(chunkId)?.content_hash ?? "";
        enrichmentRow.run(chunkId, SCOPE_ID, hash, NOW + 1);
      },
    };
  }

  test("one cold populate then warm p50 < 50 ms, with exact results", () => {
    const fixture = seedLargeGraph();
    const { db } = fixture;
    try {
      expect(relationCount(db, SCOPE_ID)).toBe(RELATION_COUNT);
      const degreesBefore = db
        .prepare("SELECT COUNT(*) AS n FROM entity_degrees WHERE scope_id = ?")
        .get<{ n: number }>(SCOPE_ID);
      expect(Number(degreesBefore?.n ?? 0)).toBe(0);

      // Cold: lazy population runs the single INSERT..SELECT pass; the first
      // coverage read runs the full 68,863-chunk group.
      const coldStarted = performance.now();
      const cold = queryGraphCore(db, SCOPE_ID, { limit: CORE_LIMIT });
      const coldMs = performance.now() - coldStarted;
      expect(coldMs).toBeGreaterThan(0);

      const cachedRows = db
        .prepare("SELECT COUNT(*) AS n FROM entity_degrees WHERE scope_id = ?")
        .get<{ n: number }>(SCOPE_ID);
      expect(Number(cachedRows?.n ?? 0)).toBe(ENTITY_COUNT);

      // Correctness: hub first, exact degrees, connected count and the corpus.
      const hubDegree = recountDegrees(db, SCOPE_ID).get(HUB_ID);
      expect(hubDegree).toBeGreaterThan(HUB_ROWS);
      expect(cold.nodes.length).toBe(CORE_LIMIT);
      expect(cold.nodes[0]?.id).toBe(HUB_ID);
      expect(cold.nodes[0]?.degree).toBe(hubDegree as number);
      expect(cold.stats.relations).toBe(RELATION_COUNT);
      expect(cold.stats.entities).toBe(ENTITY_COUNT);
      expect(cold.stats.connectedEntities).toBe(ENTITY_COUNT);
      expect(cold.stats.documents).toBe(DOC_COUNT);
      expect(cold.stats.evidence).toBe(CHUNK_COUNT);
      expect(cold.stats.enrichedEvidence).toBe(CHUNK_COUNT);
      expect(cold.stats.embeddedEvidence).toBe(0);
      expect(cold.stats.graphComplete).toBe(true);
      expect(cold.edges.length).toBeGreaterThan(0);
      const coldIds = new Set(cold.nodes.map((node) => node.id));
      for (const edge of cold.edges) {
        expect(coldIds.has(edge.source)).toBe(true);
        expect(coldIds.has(edge.target)).toBe(true);
      }
      // The cached degree sum is exactly 2 x relations (one per endpoint).
      const sum = db
        .prepare("SELECT COALESCE(SUM(degree), 0) AS total FROM entity_degrees WHERE scope_id = ?")
        .get<{ total: number }>(SCOPE_ID);
      expect(Number(sum?.total ?? 0)).toBe(RELATION_COUNT * 2);

      // Warm: seven identical calls. The top-K seek answers the graph and the
      // watermark-validated coverage memo answers the corpus counters without
      // regrouping 68,863 chunks.
      const samples: number[] = [];
      for (let run = 0; run < 7; run += 1) {
        const started = performance.now();
        const result = queryGraphCore(db, SCOPE_ID, { limit: CORE_LIMIT });
        samples.push(performance.now() - started);
        expect(result.nodes.length).toBe(CORE_LIMIT);
        expect(result.nodes[0]?.id).toBe(HUB_ID);
        expect(result.nodes[0]?.degree).toBe(hubDegree as number);
        expect(result.stats.connectedEntities).toBe(ENTITY_COUNT);
        expect(result.stats.documents).toBe(DOC_COUNT);
        expect(result.stats.evidence).toBe(CHUNK_COUNT);
      }
      samples.sort((left, right) => left - right);
      const p50 = samples[3] as number;
      // 31K-2: 85-124 ms before the top-K rewrite; the live-corpus shape (with
      // 1,615 docs / 68,863 chunks) measured 87.1 ms before the coverage memo.
      expect(p50).toBeLessThan(50);

      // --- Cache invalidation: the watermark must move on ANY corpus change ---

      // (a) A newly added document is visible on the very next call.
      const beforeAdd = queryGraphCore(db, SCOPE_ID, { limit: 5 }).stats;
      fixture.insertChunk({
        chunkId: "ev_scale_late",
        seq: CHUNK_COUNT + 1,
        sourceUri: "evidence://meeting-late.txt",
        embedded: false,
        enriched: false,
      });
      const afterAdd = queryGraphCore(db, SCOPE_ID, { limit: 5 }).stats;
      expect(afterAdd.documents).toBe(beforeAdd.documents + 1);
      expect(afterAdd.evidence).toBe(beforeAdd.evidence + 1);
      // The new document is an unenriched one, so the Tier partition moved too.
      expect(afterAdd.unenrichedDocuments).toBe(beforeAdd.unenrichedDocuments + 1);
      expect(afterAdd.graphComplete).toBe(false);

      // (b) A retracted document drops out immediately (no stale cache).
      const retractedDocChunks = Number(
        db
          .prepare(
            `SELECT COUNT(*) AS n FROM evidence
              WHERE scope_id = ? AND source_uri = ? AND status = 'active'`,
          )
          .get<{ n: number }>(SCOPE_ID, "evidence://meeting-0.txt")?.n ?? 0,
      );
      expect(retractedDocChunks).toBeGreaterThan(1);
      db.prepare(
        `UPDATE evidence SET status = 'retracted', expired_at = ?
          WHERE scope_id = ? AND source_uri = ? AND status = 'active'`,
      ).run(NOW, SCOPE_ID, "evidence://meeting-0.txt");
      const afterRetract = queryGraphCore(db, SCOPE_ID, { limit: 5 }).stats;
      expect(afterRetract.documents).toBe(afterAdd.documents - 1);
      expect(afterRetract.evidence).toBe(afterAdd.evidence - retractedDocChunks);

      // (c) A verdict about embeddings moves with a new dense vector.
      const beforeEmbed = queryGraphCore(db, SCOPE_ID, { limit: 5 }).stats;
      fixture.embed("ev_scale_late", "text-embedding-bench");
      const afterEmbed = queryGraphCore(db, SCOPE_ID, { limit: 5 }).stats;
      expect(afterEmbed.embeddedEvidence).toBe(beforeEmbed.embeddedEvidence + 1);
      expect(afterEmbed.enrichedEvidence).toBe(beforeEmbed.enrichedEvidence);

      // (d) Tier D enrichment of a previously unenriched chunk moves too.
      fixture.enrich("ev_scale_late");
      const afterEnrich = queryGraphCore(db, SCOPE_ID, { limit: 5 }).stats;
      expect(afterEnrich.enrichedEvidence).toBe(afterEmbed.enrichedEvidence + 1);
      // Every remaining active chunk is now enriched again.
      expect(afterEnrich.unenrichedDocuments).toBe(afterRetract.unenrichedDocuments - 1);
      expect(afterEnrich.graphComplete).toBe(true);

      // The memo hands out copies: mutating one answer never poisons the next.
      const documents = listScopeDocuments(db, SCOPE_ID);
      documents.coverage.totalDocuments = 999_999;
      documents.coverage.totalChunks = -1;
      const reread = listScopeDocuments(db, SCOPE_ID);
      expect(reread.coverage.totalDocuments).toBe(afterEnrich.documents);
      expect(reread.coverage.totalChunks).toBe(afterEnrich.evidence);
    } finally {
      db.close();
    }
  }, 30_000);

  test("connectedOnly=false appends the same deterministic unconnected tail", () => {
    const db = openDatabase(":memory:");
    try {
      const gateway = new WriteGateway({ db });
      gateway.initSchema();
      ensureEnrichmentSchema(db);
      const insertEntity = db.prepare(
        `INSERT INTO entities (id, scope_id, name, normalized_name, kind, created_at, created_by)
         VALUES (?, ?, ?, ?, 'manual', ?, 'system:bench')`,
      );
      db.transaction(() => {
        for (const name of ["alpha", "beta", "gamma", "delta"]) {
          insertEntity.run(`ent_${name}`, SCOPE_ID, name, name, NOW);
        }
      });
      db.prepare(
        `INSERT INTO auto_entity_stats (scope_id, normalized_name, doc_freq)
         VALUES (?, 'delta', 9), (?, 'gamma', 1)`,
      ).run(SCOPE_ID, SCOPE_ID);
      const gatewayRelation = (from: string, to: string): void => {
        gateway.insertRelation({
          id: `rel_${from}_${to}`,
          scopeId: SCOPE_ID,
          fromEntityId: from,
          toEntityId: to,
          predicate: "co_occurs",
          createdAt: NOW,
        });
      };
      gatewayRelation("ent_alpha", "ent_beta");

      const connected = queryGraphCore(db, SCOPE_ID, { connectedOnly: true, limit: 10 });
      expect(connected.nodes.map((node) => node.id)).toEqual(["ent_alpha", "ent_beta"]);
      const all = queryGraphCore(db, SCOPE_ID, { connectedOnly: false, limit: 10 });
      // Connected first (degree desc), then unconnected by doc_freq desc, name asc.
      expect(all.nodes.map((node) => node.id)).toEqual([
        "ent_alpha",
        "ent_beta",
        "ent_delta",
        "ent_gamma",
      ]);
      expect(all.nodes[2]?.degree).toBe(0);
      expect(all.stats.connectedEntities).toBe(2);
    } finally {
      db.close();
    }
  });
});

// ---------------------------------------------------------------------------
// 2. Cache accuracy across every write path
// ---------------------------------------------------------------------------

describe("entity_degrees stays accurate across write paths", () => {
  test("insertRelation, OR-IGNORE no-op, upsert, delete and forget", async () => {
    const { engine, human, scopeId } = setup();
    const gateway = engine.writeGateway;
    try {
      const alpha = engine.writeGateway.upsertEntity(entity(scopeId, "Alpha"));
      const beta = engine.writeGateway.upsertEntity(entity(scopeId, "Beta"));
      const gamma = engine.writeGateway.upsertEntity(entity(scopeId, "Gamma"));
      const delta = engine.writeGateway.upsertEntity(entity(scopeId, "Delta"));

      gateway.insertRelation({
        id: "rel_ab",
        scopeId,
        fromEntityId: alpha.id,
        toEntityId: beta.id,
        predicate: "mentions",
        createdAt: NOW,
      });
      expect([...cachedDegrees(engine.db, scopeId)]).toEqual([
        [alpha.id, 1],
        [beta.id, 1],
      ]);

      // A second insert of the same UNIQUE(scope, from, to, predicate) tuple is
      // ignored and must not double-count.
      gateway.insertRelation({
        id: "rel_ab_duplicate",
        scopeId,
        fromEntityId: alpha.id,
        toEntityId: beta.id,
        predicate: "mentions",
        createdAt: NOW,
      });
      expect(cachedDegrees(engine.db, scopeId).get(alpha.id)).toBe(1);
      expect(cachedDegrees(engine.db, scopeId).get(beta.id)).toBe(1);

      // Enriched relation: a NEW row bumps both endpoints; a re-upsert of the
      // same tuple updates in place and must not bump again.
      engine.enrichmentStore.upsertEnrichedRelation({
        scopeId,
        fromEntityId: gamma.id,
        toEntityId: delta.id,
        predicate: "works_at",
        evidenceIds: [],
      });
      engine.enrichmentStore.upsertEnrichedRelation({
        scopeId,
        fromEntityId: gamma.id,
        toEntityId: delta.id,
        predicate: "works_at",
        evidenceIds: [],
      });
      expect(cachedDegrees(engine.db, scopeId).get(gamma.id)).toBe(1);
      expect(cachedDegrees(engine.db, scopeId).get(delta.id)).toBe(1);
      expectDegreesAccurate(engine, scopeId);

      // deleteRelationsByBelief decrements exactly the deleted rows.
      gateway.insertRelation({
        id: "rel_belief",
        scopeId,
        fromEntityId: alpha.id,
        toEntityId: gamma.id,
        predicate: "supports",
        beliefId: "bel_test",
        createdAt: NOW,
      });
      expect(cachedDegrees(engine.db, scopeId).get(alpha.id)).toBe(2);
      gateway.deleteRelationsByBelief("bel_test");
      expect(cachedDegrees(engine.db, scopeId).get(alpha.id)).toBe(1);
      expect(cachedDegrees(engine.db, scopeId).get(gamma.id)).toBe(1);
      expectDegreesAccurate(engine, scopeId);

      // gate: engine.forget() deletes a belief's relations and decrements.
      const support = await engine.recordEvidence(
        {
          scopeId,
          content: "Beta reports to Alpha on zzq platform duty.",
          sourceUri: "evidence://w31-forget-1",
        },
        human,
      );
      const belief = await engine.assertBelief(
        {
          scopeId,
          kind: "fact",
          claimKey: "w31-c.forget",
          content: "Beta reports to Alpha on zzq platform duty.",
          derivedFrom: [support.id],
          entities: ["Alpha", "Beta"],
          relations: [{ from: "Alpha", predicate: "manages", to: "Beta" }],
        },
        human,
      );
      expectDegreesAccurate(engine, scopeId);
      const relationsWithBelief = relationCount(engine.db, scopeId);
      expect(relationsWithBelief).toBe(3);
      engine.forget({ scopeId, beliefId: belief.id, reason: "w31-c test" }, human);
      expect(relationCount(engine.db, scopeId)).toBe(relationsWithBelief - 1);
      expectDegreesAccurate(engine, scopeId);
    } finally {
      engine.close();
    }
  });

  test("promoteAutoGraphUncapped and engine.forget() on auto relations", async () => {
    const { engine, human, scopeId } = setup();
    try {
      // Two co-occurring names in one owner document drive a promoted edge.
      engine.writeGateway.insertAutoEntityLinks(scopeId, "ev_w31_1", [
        { normalizedName: "aurora alpha", displayName: "Aurora Alpha", weight: 1, isTitle: true },
        { normalizedName: "borealis beta", displayName: "Borealis Beta", weight: 1, isTitle: false },
      ]);
      const promoted = engine.promoteAutoGraph(scopeId, { minCooccurrence: 1 });
      expect(promoted.relations).toBe(1);
      expectDegreesAccurate(engine, scopeId);
      const promotedDegrees = cachedDegrees(engine.db, scopeId);
      expect([...promotedDegrees.values()].sort()).toEqual([1, 1]);

      // Idempotent re-promotion keeps the cache identical (no double-count).
      engine.promoteAutoGraph(scopeId, { minCooccurrence: 1 });
      expect(cachedDegrees(engine.db, scopeId)).toEqual(promotedDegrees);
      expectDegreesAccurate(engine, scopeId);

      // Forgetting the evidence that produced the co-occurrence clears it.
      await engine.recordEvidence(
        { scopeId, content: "Aurora Alpha and Borealis Beta co-occurred.", sourceUri: "evidence://ev_w31_1", evidenceId: "ev_w31_1" },
        human,
      );
      engine.forget({ scopeId, evidenceId: "ev_w31_1", reason: "w31-c test" }, human);
      engine.writeGateway.deleteAutoEntityLinksForOwner("ev_w31_1");
      engine.promoteAutoGraph(scopeId, { minCooccurrence: 1 });
      expectDegreesAccurate(engine, scopeId);
      expect(relationCount(engine.db, scopeId)).toBe(0);
      expect(cachedDegrees(engine.db, scopeId).size).toBe(0);
    } finally {
      engine.close();
    }
  });

  test("scrubEvidenceProvenance rebuilds the cache after relation deletes", async () => {
    const { engine, scopeId } = setup();
    try {
      const store = engine.enrichmentStore;
      const keeper = store.upsertEnrichedEntity({
        scopeId,
        name: "Keeper Node",
        kind: "System",
        evidenceIds: ["ev_keep"],
        modelId: "test-model",
      });
      const gone = store.upsertEnrichedEntity({
        scopeId,
        name: "Gone Node",
        kind: "System",
        evidenceIds: ["ev_drop"],
        modelId: "test-model",
      });
      store.upsertEnrichedEntity({
        scopeId,
        name: "Iso Node",
        kind: "System",
        evidenceIds: ["ev_keep"],
        modelId: "test-model",
      });
      store.upsertEnrichedRelation({
        scopeId,
        fromEntityId: keeper.id,
        toEntityId: gone.id,
        predicate: "works_at",
        evidenceIds: ["ev_drop"],
      });
      expect(cachedDegrees(engine.db, scopeId).get(keeper.id)).toBe(1);
      expectDegreesAccurate(engine, scopeId);

      const scrubbed = store.scrubEvidenceProvenance(scopeId, ["ev_drop"]);
      expect(scrubbed.relationsRemoved).toBe(1);
      expect(relationCount(engine.db, scopeId)).toBe(0);
      // `gone` is LLM-created with empty provenance, so it is deleted too; no
      // degree row may survive for it or for the removed relation.
      expect(cachedDegrees(engine.db, scopeId).size).toBe(0);
      expectDegreesAccurate(engine, scopeId);
    } finally {
      engine.close();
    }
  });

  test("engine.recomputeScopeDegrees rebuilds from relations", () => {
    const { engine, scopeId } = setup();
    try {
      const alpha = engine.writeGateway.upsertEntity(entity(scopeId, "Recompute Alpha"));
      const beta = engine.writeGateway.upsertEntity(entity(scopeId, "Recompute Beta"));
      engine.writeGateway.insertRelation({
        id: "rel_recompute",
        scopeId,
        fromEntityId: alpha.id,
        toEntityId: beta.id,
        predicate: "mentions",
        createdAt: NOW,
      });
      // Corrupt the cache on purpose; the public rebuild must heal it.
      engine.db.prepare("UPDATE entity_degrees SET degree = 99 WHERE scope_id = ?").run(scopeId);
      expect(cachedDegrees(engine.db, scopeId).get(alpha.id)).toBe(99);
      const rebuilt = engine.recomputeScopeDegrees(scopeId);
      expect(rebuilt).toBe(2);
      expect(cachedDegrees(engine.db, scopeId).get(alpha.id)).toBe(1);
      expectDegreesAccurate(engine, scopeId);
    } finally {
      engine.close();
    }
  });
});

// ---------------------------------------------------------------------------
// 3. Ephemeral FTS-only `task` kind
// ---------------------------------------------------------------------------

describe("task beliefs are FTS-only", () => {
  function vectorCount(engine: CortexEngine, beliefId: string): number {
    const row = engine.db
      .prepare("SELECT COUNT(*) AS n FROM vectors WHERE owner_id = ? AND owner_type = 'belief'")
      .get<{ n: number }>(beliefId);
    return Number(row?.n ?? 0);
  }

  test("task: no vector, still FTS-recallable, skipped by reembed, forgettable", async () => {
    const { engine, human, scopeId } = setup();
    try {
      const parent = await engine.recordEvidence(
        {
          scopeId,
          content: "Standup notes: rotate the staging zzqtoken credentials before Friday.",
          sourceUri: "evidence://w31-task-1",
        },
        human,
      );
      const task = await engine.assertBelief(
        {
          scopeId,
          kind: "task",
          claimKey: "w31-c.task.rotate",
          content: "Rotate the staging zzqtoken credentials before Friday standup.",
          derivedFrom: [parent.id],
        },
        human,
      );
      expect(task.kind).toBe("task");
      expect(vectorCount(engine, task.id)).toBe(0);

      const instruction = await engine.assertBelief(
        {
          scopeId,
          kind: "instruction",
          claimKey: "w31-c.instruction.style",
          content: "Answer with zzqstyle terse bullet points and cite the source.",
          derivedFrom: [parent.id],
        },
        human,
      );
      expect(instruction.kind).toBe("instruction");
      expect(vectorCount(engine, instruction.id)).toBe(1);

      const fts = await engine.recall({ scopeId, query: "zzqtoken", k: 5 });
      expect(fts.items.some((item) => item.id === task.id)).toBe(true);
      const instructionHit = await engine.recall({ scopeId, query: "zzqstyle", k: 5 });
      expect(instructionHit.items.some((item) => item.id === instruction.id)).toBe(true);

      // A second `task` through the batch path stays vector-free too.
      const batch = await engine.assertBeliefBatch(
        [
          {
            scopeId,
            kind: "task",
            claimKey: "w31-c.task.next",
            content: "Book the zzqroom for the retro.",
            derivedFrom: [parent.id],
          },
          {
            scopeId,
            kind: "fact",
            claimKey: "w31-c.fact.batch",
            content: "The zzqroom seats twelve people.",
            derivedFrom: [parent.id],
          },
        ],
        human,
      );
      expect(batch.failed).toEqual([]);
      expect(batch.beliefs.length).toBe(2);
      const queued = batch.beliefs.find((belief) => belief.claimKey === "w31-c.task.next");
      expect(queued).toBeDefined();
      expect(vectorCount(engine, queued!.id)).toBe(0);
      const fact = batch.beliefs.find((belief) => belief.claimKey === "w31-c.fact.batch");
      expect(vectorCount(engine, fact!.id)).toBe(1);

      // `reembedScope()` must never create a dense vector for a `task` row.
      const progress = await engine.reembedScope(scopeId);
      expect(progress.failed).toBe(0);
      expect(vectorCount(engine, task.id)).toBe(0);
      expect(vectorCount(engine, queued!.id)).toBe(0);
      expect(vectorCount(engine, instruction.id)).toBe(1);

      // `forget()` is clean on a belief with no vector row.
      const forgotten = engine.forget({ scopeId, beliefId: task.id, reason: "w31-c test" }, human);
      expect(forgotten.retractedBeliefIds).toContain(task.id);
      expect(engine.getBelief(task.id)?.standing).toBe("retracted");
    } finally {
      engine.close();
    }
  });
});

// ---------------------------------------------------------------------------
// 4. Per-scope ontology policy
// ---------------------------------------------------------------------------

function sampleOntology(): ScopeOntology {
  return {
    schemaVersion: ONTOLOGY_SCHEMA_VERSION,
    entityTypes: {
      Engineer: { description: "A person who designs or builds systems." },
      System: { description: "A deployed software system." },
    },
    edgeTypes: {
      WORKS_ON: { description: "An engineer works on a system." },
      OWNS: { description: "A team or person owns a system." },
    },
    edgeTypeMap: [
      { sourceType: "Engineer", targetType: "System", allowedPredicates: ["WORKS_ON"] },
    ],
    allowOtherPredicates: true,
  };
}

describe("scope ontology policy", () => {
  test("createScope persists and reloads a valid ontology", () => {
    const engine = new CortexEngine({ now: () => NOW });
    const human = generateKeypair("human:w31-c-onto", "human");
    engine.registerPrincipal(human);
    try {
      const ontology = sampleOntology();
      const scope = engine.createScope(
        { id: "scope:w31-onto", name: "ontology scope", kind: "team", ontology },
        human,
      );
      expect(scope.ontology).toEqual(ontology);
      // Reloaded through the policy column, not the in-memory object.
      const reloaded = engine.getScope(scope.id);
      expect(reloaded?.ontology).toEqual(ontology);
      expect(engine.listScopes().find((row) => row.id === scope.id)?.ontology).toEqual(ontology);
      const raw = engine.db
        .prepare("SELECT policy_json FROM scopes WHERE id = ?")
        .get<{ policy_json: string }>(scope.id);
      expect(JSON.parse(String(raw?.policy_json)).ontology).toEqual(ontology);
    } finally {
      engine.close();
    }
  });

  test("invalid ontology is rejected with invalid_request and writes nothing", () => {
    const engine = new CortexEngine({ now: () => NOW });
    const human = generateKeypair("human:w31-c-bad", "human");
    engine.registerPrincipal(human);
    try {
      const invalid = {
        schemaVersion: ONTOLOGY_SCHEMA_VERSION,
        entityTypes: {},
        edgeTypes: {},
      } as ScopeOntology;
      let error: unknown;
      try {
        engine.createScope({ id: "scope:w31-bad", name: "bad", ontology: invalid }, human);
      } catch (thrown) {
        error = thrown;
      }
      expect(error).toBeInstanceOf(CortexError);
      expect((error as CortexError).code).toBe("invalid_request");
      expect(Array.isArray((error as CortexError).details?.["issues"])).toBe(true);
      expect(engine.getScope("scope:w31-bad")).toBeUndefined();
    } finally {
      engine.close();
    }
  });

  test("updateScope attaches, edits and removes the ontology with an audit entry", () => {
    const { engine, human, scopeId } = setup();
    try {
      const ontology = sampleOntology();
      const attached = engine.updateScope(scopeId, { ontology }, human);
      expect(attached.ontology).toEqual(ontology);
      expect(engine.getScope(scopeId)?.ontology).toEqual(ontology);

      const renamed = engine.updateScope(scopeId, { name: "renamed scope" }, human);
      expect(renamed.name).toBe("renamed scope");
      expect(renamed.ontology).toEqual(ontology);
      const auditTypes = engine.writeGateway
        .auditEntries(scopeId)
        .map((entry) => entry.entryType);
      expect(auditTypes).toContain("scope.update");

      let invalidError: unknown;
      try {
        engine.updateScope(scopeId, { ontology: { schemaVersion: ONTOLOGY_SCHEMA_VERSION, entityTypes: {}, edgeTypes: {} } as ScopeOntology }, human);
      } catch (thrown) {
        invalidError = thrown;
      }
      expect((invalidError as CortexError).code).toBe("invalid_request");
      expect(engine.getScope(scopeId)?.ontology).toEqual(ontology);

      const removed = engine.updateScope(scopeId, { ontology: null }, human);
      expect(removed.ontology).toBeUndefined();
      expect(engine.getScope(scopeId)?.ontology).toBeUndefined();
    } finally {
      engine.close();
    }
  });
});

// ---------------------------------------------------------------------------
// 5. Recall cosine dedup + knowledge page listing
// ---------------------------------------------------------------------------

describe("recall dedupCosineThreshold", () => {
  test("0.65 drops a near-duplicate and keeps distinct items", async () => {
    const { engine, human, scopeId } = setup();
    try {
      const base =
        "The zzqrouter deploys behind the edge proxy and rate-limits every tenant request.";
      const duplicate =
        "The zzqrouter deploys behind the edge proxy and rate-limits every tenant request!";
      const distinct =
        "Quarterly zzqrouter budget review moved the finance planning window to March.";
      const first = await engine.recordEvidence(
        { scopeId, content: base, sourceUri: "evidence://w31-dedup-1" },
        human,
      );
      const second = await engine.recordEvidence(
        { scopeId, content: duplicate, sourceUri: "evidence://w31-dedup-2" },
        human,
      );
      const third = await engine.recordEvidence(
        { scopeId, content: distinct, sourceUri: "evidence://w31-dedup-3" },
        human,
      );

      const plain = await engine.recall({ scopeId, query: "zzqrouter", k: 8 });
      const plainIds = plain.items.map((item) => item.id);
      expect(plainIds).toContain(first.id);
      expect(plainIds).toContain(second.id);

      const deduped = await engine.recall({
        scopeId,
        query: "zzqrouter",
        k: 8,
        dedupCosineThreshold: 0.65,
      });
      const dedupedIds = deduped.items.map((item) => item.id);
      // Exactly one of the two near-identical passages survives, and the
      // distinct passage is never the one dropped.
      const survivors = [first.id, second.id].filter((id) => dedupedIds.includes(id));
      expect(survivors.length).toBe(1);
      expect(dedupedIds).toContain(third.id);
      expect(deduped.items.length).toBeLessThan(plain.items.length);
      expect(deduped.stats.returned).toBe(deduped.items.length);
    } finally {
      engine.close();
    }
  });
});

describe("listKnowledgePages", () => {
  test("lists live pages sorted by slug and skips a manifest-only page", async () => {
    const { engine, human, scopeId } = setup();
    try {
      const evidence = await engine.recordEvidence(
        {
          scopeId,
          content:
            "The delta service owns billing. Billing settles nightly at 02:00 UTC.",
          sourceUri: "evidence://w31-pages-1",
        },
        human,
      );
      const buildPage = async (slug: string, heading: string): Promise<void> => {
        await createKnowledgePage(engine, human, {
          scopeId,
          slug,
          title: `${heading} page`,
          sections: [
            {
              sectionKey: "overview",
              heading,
              body: `${heading} owns the settlement window.`,
              derivedFromIds: [evidence.id],
              quotes: [{ evidenceId: evidence.id, quote: "owns" }],
            },
          ],
        });
      };
      await buildPage("beta-page", "Beta");
      await buildPage("alpha-page", "Alpha");

      // A manifest-only slug (no live section) must be skipped, not listed.
      await engine.assertBelief(
        {
          scopeId,
          kind: "summary",
          claimKey: "page:ghost-page",
          content: "Ghost page manifest without any section.",
          derivedFrom: [evidence.id],
          metadata: { pageSlug: "ghost-page", pageMeta: true, pageTitle: "Ghost" },
        },
        human,
      );

      const pages = listKnowledgePages(engine, scopeId);
      expect(pages.map((page) => page.slug)).toEqual(["alpha-page", "beta-page"]);
      for (const page of pages) {
        expect(page.sections.length).toBe(1);
        expect(page.sections[0]?.heading).toBe(page.slug.startsWith("alpha") ? "Alpha" : "Beta");
      }
    } finally {
      engine.close();
    }
  });
});

// ---------------------------------------------------------------------------
// Type-only sanity: the widened BeliefKind keeps existing kinds intact.
// ---------------------------------------------------------------------------

describe("BeliefKind widening", () => {
  test("task and instruction co-exist with the legacy kinds", () => {
    const kinds: BeliefRecord["kind"][] = [
      "fact",
      "entity",
      "relation",
      "procedure",
      "summary",
      "community",
      "task",
      "instruction",
    ];
    expect(kinds.length).toBe(8);
  });
});
