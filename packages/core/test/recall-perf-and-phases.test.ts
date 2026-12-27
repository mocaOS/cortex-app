/**
 * W4-P1 — core recall hot-path performance, belief lookup indexes and phase
 * timings (doc 21 §1 and §2.1).
 *
 * The contracts proven here, one describe block each:
 *
 *  1. **Covering indexes.** A fresh engine creates the six additive indexes of
 *     doc 21 §1.1/§1.2, and `EXPLAIN QUERY PLAN` proves every hot statement
 *     seeks through its intended index — in particular that neither belief
 *     lookup scans the scope's `beliefs` table, and that the `beyond_reachability`
 *     health count is an index probe instead of a `LIKE` scan.
 *  2. **Indexed belief lookups.** `activeBeliefsByClaim` /
 *     `activeBeliefsByNormalizedClaim` return exactly the live rows they used to
 *     (across the exact-key / normalized-key split), newest-last in `seq` order.
 *  3. **Two-stage derived-vector scans.** `searchEvidenceContextDense`,
 *     `searchTripleVectors` and `searchEntityVectors` return the same top-K ids,
 *     order and scores as a brute-force exact cosine over the same visible set —
 *     the Hamming shortlist is a prefilter, never a ranking change.
 *  4. **Visibility memo invalidation.** A write is visible on the very next
 *     recall and a `forget()` is absent on the very next recall (zero stale
 *     cache hits), even though the lightweight projection is memoized.
 *  5. **Query-embedding LRU.** A second recall of the identical query issues
 *     zero additional `embedQuery` calls and reports `phases.embedCacheHit`.
 *  6. **Rerank-score LRU.** A second recall of the identical query/window issues
 *     zero additional `/rerank` calls and reports `phases.rerankCacheHits > 0`.
 *  7. **Phase stats.** `stats.phases` carries every documented field as a finite
 *     non-negative number (plus the two cache counters).
 *  8. **Bounded mention SQL.** `listSubjectMentionsByEntity(..., limit)` honours
 *     the SQL `LIMIT` while keeping the deterministic order prefix.
 *  9. **Zero new `CORTEX_*` env vars.** None of the touched sources reads
 *     `process.env`, so `arch.env_budget` (wave28-invariants) cannot move.
 */

import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  bytesToFloat32,
  cosineFloat32,
  type Embedder,
  float32ToBytes,
  generateKeypair,
  quantizeBinary,
  uint32ToBytes,
  type RecallPhaseStats,
  type Reranker,
  type RerankResult,
  type SubjectMentionClass,
} from "../src/index.ts";
import {
  CortexEngine,
  DeterministicMultilingualEmbedder,
  ensureEnrichmentSchema,
  openDatabase,
  type DatabaseHandle,
  type PrincipalKeypair,
} from "../src/index.ts";
import { searchEvidenceContextDense } from "../src/context-index.ts";
import { searchEntityVectors, searchTripleVectors } from "../src/triple-index.ts";

const NOW = 1_000;
const SCOPE = "scope:w4p1-recall-perf";
const CONTEXT_EMBEDDER = "test:w4p1-context@32";
const TRIPLE_EMBEDDER = "test:w4p1-triple@32";
const DIM = 32;

// ---------------------------------------------------------------------------
// Fixtures & helpers
// ---------------------------------------------------------------------------

interface Fixture {
  engine: CortexEngine;
  human: PrincipalKeypair;
  scopeId: string;
}

function setup(): Fixture {
  const engine = new CortexEngine({ now: () => NOW });
  const human = generateKeypair("human:w4p1", "human");
  engine.registerPrincipal(human);
  const scope = engine.createScope(
    { id: SCOPE, name: "W4-P1 recall perf", kind: "team" },
    human,
  );
  ensureEnrichmentSchema(engine.db);
  return { engine, human, scopeId: scope.id };
}

/** L2-normalized sparse vector so cosine values are stable and readable. */
function vector(specs: Array<[number, number]>): Float32Array {
  const vec = new Float32Array(DIM);
  for (const [index, value] of specs) vec[index] = value;
  let sum = 0;
  for (let i = 0; i < vec.length; i += 1) sum += (vec[i] ?? 0) * (vec[i] ?? 0);
  if (sum === 0) return vec;
  const inv = 1 / Math.sqrt(sum);
  for (let i = 0; i < vec.length; i += 1) vec[i] = (vec[i] ?? 0) * inv;
  return vec;
}

function queryPlan(db: DatabaseHandle, sql: string, params: readonly string[]): string[] {
  return db
    .prepare(`EXPLAIN QUERY PLAN ${sql}`)
    .all<{ detail: string }>(...params)
    .map((row) => row.detail);
}

function indexNames(db: DatabaseHandle, names: readonly string[]): string[] {
  return db
    .prepare(
      `SELECT name FROM sqlite_master
        WHERE type = 'index' AND name IN (${names.map(() => "?").join(", ")})
        ORDER BY name`,
    )
    .all<{ name: string }>(...names)
    .map((row) => row.name);
}

/** Brute-force exact-cosine ranking of an explicit candidate set. */
function exactRanking(
  query: Float32Array,
  entries: ReadonlyArray<{ id: string; vector: Float32Array }>,
  minCosine: number,
): Array<{ id: string; score: number }> {
  return entries
    .map((entry) => ({ id: entry.id, score: cosineFloat32(query, entry.vector) }))
    .filter((entry) => Number.isFinite(entry.score) && entry.score >= minCosine)
    .sort((a, b) => b.score - a.score || (a.id < b.id ? -1 : 1));
}

interface CountingEmbedder extends Embedder {
  queryCalls: number;
  batchCalls: number;
}

/** Deterministic embedder that counts query-side embedding round-trips. */
function countingEmbedder(): CountingEmbedder {
  const inner = new DeterministicMultilingualEmbedder(256);
  const wrapper: CountingEmbedder = {
    id: inner.id,
    dim: inner.dim,
    queryCalls: 0,
    batchCalls: 0,
    embed: (text: string) => inner.embed(text),
    embedBatch: (texts: string[]) => {
      wrapper.batchCalls += 1;
      return inner.embedBatch(texts);
    },
    embedQuery: (query: string) => {
      wrapper.queryCalls += 1;
      return inner.embed(query);
    },
    embedSync: (text: string) => inner.embedSync(text),
  };
  return wrapper;
}

interface CountingReranker extends Reranker {
  calls: number;
  documentsScored: number;
}

/** Deterministic cross-encoder stand-in that counts `/rerank` round-trips. */
function countingReranker(): CountingReranker {
  const reranker: CountingReranker = {
    id: "test:w4p1-counting-reranker",
    mode: "gpu",
    calls: 0,
    documentsScored: 0,
    rerank: async (query: string, documents: string[]): Promise<RerankResult[]> => {
      reranker.calls += 1;
      reranker.documentsScored += documents.length;
      const queryTokens = new Set(
        query
          .toLowerCase()
          .split(/[^\p{L}\p{N}]+/u)
          .filter((token) => token.length > 1),
      );
      return documents
        .map((document, index) => {
          const tokens = document
            .toLowerCase()
            .split(/[^\p{L}\p{N}]+/u)
            .filter((token) => token.length > 1);
          let overlap = 0;
          for (const token of tokens) if (queryTokens.has(token)) overlap += 1;
          const score = tokens.length === 0 ? 0 : Math.min(1, overlap / tokens.length);
          return { index, score };
        })
        .sort((a, b) => b.score - a.score || a.index - b.index);
    },
  };
  return reranker;
}

// ---------------------------------------------------------------------------
// 1 — covering indexes & query plans
// ---------------------------------------------------------------------------

/**
 * The additive indexes of doc 21 §1.1/§1.2.
 *
 * `triple_vectors` needs no scan index of its own: `relation_id` is the
 * PRIMARY KEY, so `idx_triple_vectors_scope (scope_id, embedder_id, dim)`
 * already seeks the partition and supplies the id.
 */
const NEW_INDEXES = [
  "idx_entity_links_scope_subject",
  "idx_derivations_scope_parent",
  "idx_beliefs_scope_claim_seq",
  "idx_beliefs_scope_normclaim_seq",
  "idx_evidence_context_scan",
  "idx_entity_vectors_scan",
  "idx_traversal_traces_beyond",
] as const;

/** Hot statements, mirrored from the implementation they must serve. */
const HOT_STATEMENTS: ReadonlyArray<{
  name: string;
  sql: string;
  params: string[];
  index: string;
}> = [
  {
    name: "activeBeliefsByClaim (exact claim key, seq order)",
    sql: `SELECT * FROM beliefs
           WHERE scope_id = ? AND claim_key = ? AND standing NOT IN ('retracted','superseded')
             AND expired_at IS NULL
           ORDER BY seq`,
    params: [SCOPE, "payments.vendor#sla"],
    index: "idx_beliefs_scope_claim_seq",
  },
  {
    name: "activeBeliefsByNormalizedClaim (normalized arm)",
    sql: `SELECT * FROM beliefs
           WHERE scope_id = ? AND normalized_claim = ?
             AND standing NOT IN ('retracted','superseded')
             AND expired_at IS NULL
           ORDER BY seq`,
    params: [SCOPE, "payments vendor sla"],
    index: "idx_beliefs_scope_normclaim_seq",
  },
  {
    name: "entity_links scope+subject corroboration",
    sql: "SELECT * FROM entity_links WHERE scope_id = ? AND subject_id IN (?, ?)",
    params: [SCOPE, "ev_one", "ev_two"],
    index: "idx_entity_links_scope_subject",
  },
  {
    name: "derivations scope+parent expansion",
    sql: "SELECT * FROM derivations WHERE scope_id = ? AND parent_id IN (?, ?)",
    params: [SCOPE, "ev_one", "ev_two"],
    index: "idx_derivations_scope_parent",
  },
  {
    name: "traversal_traces beyond_reachability health count",
    sql: "SELECT COUNT(*) FROM traversal_traces WHERE beyond_reachability = 1",
    params: [],
    index: "idx_traversal_traces_beyond",
  },
];

/**
 * Stage-2 statements of the two-stage dense scans (doc 21 §1.1), mirrored from
 * the implementation. Each one must be a PRIMARY KEY seek: adding `scope_id`
 * to the WHERE clause lets the planner prefer the scope index and re-scan the
 * whole partition once per 200-id chunk.
 */
const STAGE_TWO_STATEMENTS: ReadonlyArray<{
  name: string;
  sql: string;
  params: string[];
  pkIndex: string;
  scopeIndex: string;
}> = [
  {
    name: "evidence_context stage 2 (context_text + float by PK)",
    sql: `SELECT evidence_id, scope_id, context_text, float
           FROM evidence_context WHERE evidence_id IN (?, ?)`,
    params: ["ev_ctx_0", "ev_ctx_1"],
    pkIndex: "sqlite_autoindex_evidence_context_1",
    scopeIndex: "idx_evidence_context_scan",
  },
  {
    name: "triple_vectors stage 2 (metadata + float by PK)",
    sql: `SELECT relation_id, scope_id, from_entity_id, to_entity_id, predicate, triple_text,
                 source_evidence_ids_json, float
           FROM triple_vectors WHERE relation_id IN (?, ?)`,
    params: ["rel_0", "rel_1"],
    pkIndex: "sqlite_autoindex_triple_vectors_1",
    scopeIndex: "idx_triple_vectors_scope",
  },
  {
    name: "entity_vectors stage 2 (summary + float by PK)",
    sql: `SELECT entity_id, scope_id, text_summary, float
           FROM entity_vectors WHERE entity_id IN (?, ?)`,
    params: ["ent_0", "ent_1"],
    pkIndex: "sqlite_autoindex_entity_vectors_1",
    scopeIndex: "idx_entity_vectors_scan",
  },
];

describe("W4-P1 covering indexes (doc 21 §1.1/§1.2)", () => {
  test("a fresh engine creates every additive index and the trace column", () => {
    const { engine } = setup();
    try {
      expect(indexNames(engine.db, NEW_INDEXES)).toEqual([...NEW_INDEXES].sort());
      const columns = engine.db
        .prepare("PRAGMA table_info(traversal_traces)")
        .all<{ name: string; type: string; dflt_value: string | null; notnull: number }>();
      const beyond = columns.find((column) => column.name === "beyond_reachability");
      expect(beyond).toBeDefined();
      expect(beyond?.type).toBe("INTEGER");
      expect(beyond?.notnull).toBe(1);
      expect(beyond?.dflt_value).toBe("0");
    } finally {
      engine.close();
    }
  });

  test("every hot statement plans through its intended index (no scope scan)", () => {
    const { engine } = setup();
    try {
      for (const statement of HOT_STATEMENTS) {
        const plan = queryPlan(engine.db, statement.sql, statement.params).join("\n");
        expect({ name: statement.name, plan }).toEqual({
          name: statement.name,
          plan: expect.stringContaining(statement.index),
        });
        // A full table scan of the scope's rows is exactly what these indexes
        // exist to remove; a `SCAN beliefs`/`SCAN entity_links` would mean the
        // planner ignored the index.
        expect(plan).not.toContain("SCAN beliefs");
        expect(plan).not.toContain("SCAN entity_links");
        expect(plan).not.toContain("SCAN derivations");
        expect(plan).not.toContain("SCAN traversal_traces");
      }
    } finally {
      engine.close();
    }
  });

  test("every stage-2 dense fetch plans an instant PRIMARY KEY seek", () => {
    const { engine } = setup();
    try {
      for (const statement of STAGE_TWO_STATEMENTS) {
        const plan = queryPlan(engine.db, statement.sql, statement.params).join("\n");
        expect({ name: statement.name, plan }).toEqual({
          name: statement.name,
          plan: expect.stringContaining(statement.pkIndex),
        });
        // The scope index would mean one partition re-scan per id chunk.
        expect({ name: statement.name, plan }).toEqual({
          name: statement.name,
          plan: expect.not.stringContaining(statement.scopeIndex),
        });
        expect(plan).toContain("SEARCH");
      }
    } finally {
      engine.close();
    }
  });

  test("recordTraversalTrace flags beyond_reachability and the index answers the count", () => {
    const { engine, scopeId } = setup();
    try {
      engine.enrichmentStore.recordTraversalTrace({
        scopeId,
        queryHash: "qh-1",
        confidence: 0.4,
        tau: 0.55,
        policyJson: "{}",
        reasonCodes: ["beyond_reachability", "tau_low"],
        rounds: 1,
        llmCalls: 0,
        evidenceIds: [],
      });
      engine.enrichmentStore.recordTraversalTrace({
        scopeId,
        queryHash: "qh-2",
        confidence: 0.9,
        tau: 0.55,
        policyJson: "{}",
        reasonCodes: ["tau_high"],
        rounds: 2,
        llmCalls: 0,
        evidenceIds: [],
      });
      const flagged = engine.db
        .prepare(
          "SELECT query_hash FROM traversal_traces WHERE beyond_reachability = 1 ORDER BY query_hash",
        )
        .all<{ query_hash: string }>();
      expect(flagged.map((row) => row.query_hash)).toEqual(["qh-1"]);
      const plan = queryPlan(
        engine.db,
        "SELECT COUNT(*) FROM traversal_traces WHERE beyond_reachability = 1",
        [],
      ).join("\n");
      expect(plan).toContain("idx_traversal_traces_beyond");
    } finally {
      engine.close();
    }
  });
});

// ---------------------------------------------------------------------------
// 2 — indexed belief lookups (doc 21 §2.1)
// ---------------------------------------------------------------------------

type BeliefLookupEngine = {
  activeBeliefsByClaim(scopeId: string, claimKey: string): Array<{ id: string; seq: number }>;
  activeBeliefsByNormalizedClaim(
    scopeId: string,
    claimKey: string,
  ): Array<{ id: string; seq: number }>;
};

describe("W4-P1 indexed belief lookups (doc 21 §2.1)", () => {
  test("exact and normalized claim lookups return the same live rows in seq order", async () => {
    const { engine, human, scopeId } = setup();
    try {
      const parent = await engine.recordEvidence(
        {
          scopeId,
          content: "The vendor contract states the service level agreement window.",
          sourceClass: "test",
          assertedBy: human.principalId,
        },
        human,
      );
      const dotted = await engine.assertBelief(
        {
          scopeId,
          kind: "fact",
          claimKey: "payments.vendor#sla",
          content: "The vendor SLA is 99.9 percent.",
          derivedFrom: [parent.id],
        },
        human,
      );
      // Same claim, spelled the way a normalized identity sees it.
      const spaced = await engine.assertBelief(
        {
          scopeId,
          kind: "fact",
          claimKey: "payments vendor sla",
          content: "The vendor SLA is 99.95 percent after the renegotiation.",
          derivedFrom: [parent.id],
        },
        human,
      );
      const retracted = await engine.assertBelief(
        {
          scopeId,
          kind: "fact",
          claimKey: "payments.vendor#sla",
          content: "The vendor SLA is 98 percent.",
          derivedFrom: [parent.id],
        },
        human,
      );
      engine.forget(
        { scopeId, beliefId: retracted.id, reason: "superseded claim", cryptoShred: false },
        human,
      );

      const helper = engine as unknown as BeliefLookupEngine;
      const exact = helper.activeBeliefsByClaim(scopeId, "payments.vendor#sla");
      // The exact arm sees both dotted assertions and neither of the other
      // claim shapes; the forgotten row is gone.
      expect(exact.map((row) => row.id)).toEqual([dotted.id]);
      expect(exact.map((row) => row.id)).not.toContain(retracted.id);
      expect(exact.map((row) => row.id)).not.toContain(spaced.id);
      // `seq` order is ascending: the older belief first.
      const seqs = exact.map((row) => row.seq);
      expect([...seqs].sort((a, b) => a - b)).toEqual(seqs);

      // The normalized arm must see BOTH spellings: the exact arm and the
      // normalized arm are merged and deduped by id.
      const normalized = helper.activeBeliefsByNormalizedClaim(scopeId, "payments.vendor#sla");
      const normalizedIds = normalized.map((row) => row.id);
      expect(normalizedIds).toContain(dotted.id);
      expect(normalizedIds).toContain(spaced.id);
      expect(new Set(normalizedIds).size).toBe(normalizedIds.length);
      const normalizedSeqs = normalized.map((row) => row.seq);
      expect([...normalizedSeqs].sort((a, b) => a - b)).toEqual(normalizedSeqs);
      expect(normalizedIds).not.toContain(retracted.id);
    } finally {
      engine.close();
    }
  });
});

// ---------------------------------------------------------------------------
// 3 — two-stage derived-vector scans (doc 21 §1.1)
// ---------------------------------------------------------------------------

describe("W4-P1 two-stage derived-vector scans (doc 21 §1.1)", () => {
  test("searchEvidenceContextDense matches brute-force exact cosine", () => {
    const db = openDatabase(":memory:");
    try {
      ensureEnrichmentSchema(db);
      const entries: Array<{ id: string; vector: Float32Array }> = [];
      const insert = db.prepare(
        `INSERT INTO evidence_context
         (evidence_id, scope_id, context_text, model_id, embedder_id, dim, binary, float, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      for (let i = 0; i < 12; i += 1) {
        const vec = vector([
          [i, 1],
          [i + 12, 0.4],
          [(i * 3) % DIM, 0.15],
        ]);
        entries.push({ id: `ev_ctx_${i}`, vector: vec });
        insert.run(
          `ev_ctx_${i}`,
          SCOPE,
          `context header ${i}`,
          "test:model",
          CONTEXT_EMBEDDER,
          DIM,
          uint32ToBytes(quantizeBinary(vec)),
          float32ToBytes(vec),
          NOW,
        );
      }
      const query = vector([
        [7, 1],
        [19, 0.4],
      ]);
      const visible = new Set(entries.map((entry) => entry.id));
      const hits = searchEvidenceContextDense(db, {
        scopeId: SCOPE,
        embedderId: CONTEXT_EMBEDDER,
        queryVector: query,
        visibleEvidenceIds: visible,
        topK: 5,
        minCosine: 0.1,
      });
      const expected = exactRanking(query, entries, 0.1).slice(0, 5);
      expect(hits.map((hit) => hit.evidenceId)).toEqual(expected.map((entry) => entry.id));
      for (let index = 0; index < hits.length; index += 1) {
        expect(hits[index]!.score).toBeCloseTo(expected[index]!.score, 6);
      }
      // Stage 2 still carries the context text the lexical leg needs.
      expect(hits[0]!.contextText.length).toBeGreaterThan(0);
    } finally {
      db.close();
    }
  });

  test("searchTripleVectors matches brute-force exact cosine", () => {
    const db = openDatabase(":memory:");
    try {
      ensureEnrichmentSchema(db);
      const entries: Array<{ id: string; vector: Float32Array }> = [];
      const insert = db.prepare(
        `INSERT INTO triple_vectors
         (relation_id, scope_id, from_entity_id, to_entity_id, predicate, triple_text,
          source_evidence_ids_json, embedder_id, dim, binary, float, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      for (let i = 0; i < 15; i += 1) {
        const vec = vector([
          [i, 1],
          [(i + 9) % DIM, 0.5],
        ]);
        entries.push({ id: `rel_${i}`, vector: vec });
        insert.run(
          `rel_${i}`,
          SCOPE,
          `ent_from_${i}`,
          `ent_to_${i}`,
          "related_to",
          `triple text ${i}`,
          JSON.stringify([`ev_${i}`]),
          TRIPLE_EMBEDDER,
          DIM,
          uint32ToBytes(quantizeBinary(vec)),
          float32ToBytes(vec),
          NOW,
        );
      }
      const query = vector([
        [4, 1],
        [13, 0.5],
      ]);
      const visible = new Set(["ev_4", "ev_5", "ev_6"]);
      const hits = searchTripleVectors(db, {
        scopeId: SCOPE,
        embedderId: TRIPLE_EMBEDDER,
        queryVector: query,
        topK: 4,
        minCosine: 0.05,
        visibleEvidenceIds: visible,
      });
      const expected = exactRanking(query, entries, 0.05).filter((entry) =>
        visible.has(`ev_${entry.id.split("_")[1]}`),
      );
      expect(hits.map((hit) => hit.relationId)).toEqual(
        expected.slice(0, hits.length).map((entry) => entry.id),
      );
      for (let index = 0; index < hits.length; index += 1) {
        expect(hits[index]!.score).toBeCloseTo(expected[index]!.score, 6);
        expect(hits[index]!.tripleText).toBe(`triple text ${expected[index]!.id.split("_")[1]}`);
      }
    } finally {
      db.close();
    }
  });

  test("searchEntityVectors matches brute-force exact cosine", () => {
    const db = openDatabase(":memory:");
    try {
      ensureEnrichmentSchema(db);
      const entries: Array<{ id: string; vector: Float32Array }> = [];
      const insert = db.prepare(
        `INSERT INTO entity_vectors
         (entity_id, scope_id, embedder_id, dim, text_summary, binary, float, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      for (let i = 0; i < 10; i += 1) {
        const vec = vector([
          [i + 2, 1],
          [(i * 5) % DIM, 0.3],
        ]);
        entries.push({ id: `ent_${i}`, vector: vec });
        insert.run(
          `ent_${i}`,
          SCOPE,
          TRIPLE_EMBEDDER,
          DIM,
          `entity summary ${i}`,
          uint32ToBytes(quantizeBinary(vec)),
          float32ToBytes(vec),
          NOW,
        );
      }
      const query = vector([
        [6, 1],
        [3, 0.3],
      ]);
      const hits = searchEntityVectors(db, {
        scopeId: SCOPE,
        embedderId: TRIPLE_EMBEDDER,
        queryVector: query,
        topK: 3,
        minCosine: 0.05,
      });
      const expected = exactRanking(query, entries, 0.05).slice(0, 3);
      expect(hits.map((hit) => hit.entityId)).toEqual(expected.map((entry) => entry.id));
      for (let index = 0; index < hits.length; index += 1) {
        expect(hits[index]!.score).toBeCloseTo(expected[index]!.score, 6);
        expect(hits[index]!.textSummary).toBe(
          `entity summary ${expected[index]!.id.split("_")[1]}`,
        );
      }
    } finally {
      db.close();
    }
  });

  test("stage 2 only reads the shortlisted float blobs (a NULL float row is skipped)", () => {
    const db = openDatabase(":memory:");
    try {
      ensureEnrichmentSchema(db);
      const insert = db.prepare(
        `INSERT INTO evidence_context
         (evidence_id, scope_id, context_text, model_id, embedder_id, dim, binary, float, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      const vec = vector([[1, 1]]);
      insert.run(
        "ev_partial",
        SCOPE,
        "partial row",
        "test:model",
        CONTEXT_EMBEDDER,
        DIM,
        uint32ToBytes(quantizeBinary(vec)),
        null,
        NOW,
      );
      const hits = searchEvidenceContextDense(db, {
        scopeId: SCOPE,
        embedderId: CONTEXT_EMBEDDER,
        queryVector: vec,
        visibleEvidenceIds: new Set(["ev_partial"]),
        topK: 5,
        minCosine: 0,
      });
      expect(hits).toEqual([]);
      const stored = db
        .prepare("SELECT float FROM evidence_context WHERE evidence_id = ?")
        .get<{ float: Uint8Array | null }>("ev_partial");
      expect(stored?.float).toBeNull();
      // The exact vector written on the other side still decodes.
      expect(bytesToFloat32(float32ToBytes(vec)).length).toBe(DIM);
    } finally {
      db.close();
    }
  });
});

// ---------------------------------------------------------------------------
// 4 — visibility memo invalidation
// ---------------------------------------------------------------------------

describe("W4-P1 visibility memo (doc 21 §1.2)", () => {
  test("a write is visible on the next recall and a forget is absent on the next recall", async () => {
    const { engine, human, scopeId } = setup();
    try {
      const first = await engine.recordEvidence(
        {
          scopeId,
          content: "ALPHA-QUASAR-7 is the ledger codename for the settlement window.",
          sourceClass: "test",
          assertedBy: human.principalId,
        },
        human,
      );
      const before = await engine.recall({ scopeId, query: "ALPHA-QUASAR-7 ledger codename" });
      expect(before.items.map((item) => item.id)).toContain(first.id);

      // A brand-new write must invalidate the memoized projection immediately.
      const second = await engine.recordEvidence(
        {
          scopeId,
          content: "BRAVO-NEBULA-9 is the ledger codename for the reconciliation window.",
          sourceClass: "test",
          assertedBy: human.principalId,
        },
        human,
      );
      const afterWrite = await engine.recall({ scopeId, query: "BRAVO-NEBULA-9 ledger codename" });
      expect(afterWrite.items.map((item) => item.id)).toContain(second.id);

      // A forget must drop the row from the very next projection.
      engine.forget({ scopeId, evidenceId: second.id, reason: "test withdrawal" }, human);
      const afterForget = await engine.recall({ scopeId, query: "BRAVO-NEBULA-9 ledger codename" });
      expect(afterForget.items.map((item) => item.id)).not.toContain(second.id);
      // The untouched sibling stays visible: the invalidation is not a nuke.
      const stillThere = await engine.recall({ scopeId, query: "ALPHA-QUASAR-7 ledger codename" });
      expect(stillThere.items.map((item) => item.id)).toContain(first.id);
    } finally {
      engine.close();
    }
  });

  test("a legacy database without a projection column falls back without throwing", async () => {
    const { engine, human, scopeId } = setup();
    try {
      const parent = await engine.recordEvidence(
        {
          scopeId,
          content: "ECHO-VECTOR-4 ledger entry for the quarterly settlement.",
          sourceClass: "test",
          assertedBy: human.principalId,
        },
        human,
      );
      const belief = await engine.assertBelief(
        {
          scopeId,
          kind: "fact",
          claimKey: "echo.vector#settlement",
          content: "ECHO-VECTOR-4 settles on the fourteenth day.",
          derivedFrom: [parent.id],
        },
        human,
      );
      const warm = await engine.recall({ scopeId, query: "ECHO-VECTOR-4 settlement" });
      expect(warm.items.map((item) => item.id)).toContain(parent.id);

      // Pre-Wave-4 database: the projection column is missing, so the
      // lightweight read throws and the engine must fall back to `SELECT *`
      // (full rows) instead of assigning heavy columns onto the getter-only
      // lazy prototype (which threw `TypeError: readonly property`).
      engine.db.exec("ALTER TABLE beliefs DROP COLUMN supersedes_belief_id");
      (engine as unknown as { noteScopeWrite(scopeId?: string): void }).noteScopeWrite(scopeId);
      const after = await engine.recall({ scopeId, query: "ECHO-VECTOR-4 settlement" });
      expect(after.items.map((item) => item.id)).toContain(parent.id);
      expect(after.items.map((item) => item.id)).toContain(belief.id);
      // The fallback carries the heavy columns through untouched.
      expect(after.items.find((item) => item.id === parent.id)?.content).toContain("ECHO-VECTOR-4");
    } finally {
      engine.close();
    }
  });

  test("retracting a belief removes it from the next recall", async () => {
    const { engine, human, scopeId } = setup();
    try {
      const parent = await engine.recordEvidence(
        {
          scopeId,
          content: "The operations runbook names the rotation cadence for CHARLIE-ORBIT-3.",
          sourceClass: "test",
          assertedBy: human.principalId,
        },
        human,
      );
      const belief = await engine.assertBelief(
        {
          scopeId,
          kind: "fact",
          claimKey: "ops.runbook#rotation",
          content: "CHARLIE-ORBIT-3 rotation happens every fourteen days.",
          derivedFrom: [parent.id],
        },
        human,
      );
      const before = await engine.recall({ scopeId, query: "CHARLIE-ORBIT-3 rotation" });
      expect(before.items.map((item) => item.id)).toContain(belief.id);
      engine.forget({ scopeId, beliefId: belief.id, reason: "test withdrawal" }, human);
      const after = await engine.recall({ scopeId, query: "CHARLIE-ORBIT-3 rotation" });
      expect(after.items.map((item) => item.id)).not.toContain(belief.id);
    } finally {
      engine.close();
    }
  });
});

// ---------------------------------------------------------------------------
// 5/6/7 — LRU caches and phase stats
// ---------------------------------------------------------------------------

async function seedRecallCorpus(fixture: Fixture): Promise<void> {
  const { engine, human, scopeId } = fixture;
  const docs = [
    "DELTA-COMET-2 gate review: the settlement window closes on the fourteenth day.",
    "The reconciliation window for DELTA-COMET-2 opens after the settlement window closes.",
    "Unrelated passage about weather stations and their instrument calibration schedule.",
    "DELTA-COMET-2 requires a second reviewer before the settlement window closes.",
  ];
  for (const content of docs) {
    await engine.recordEvidence(
      { scopeId, content, sourceClass: "test", assertedBy: human.principalId },
      human,
    );
  }
}

describe("W4-P1 LRU caches and phase stats (doc 21 §1.2/§1.3)", () => {
  test("a repeated identical query embeds zero additional times", async () => {
    const embedder = countingEmbedder();
    const engine = new CortexEngine({ now: () => NOW, embedder });
    const human = generateKeypair("human:w4p1-embed", "human");
    engine.registerPrincipal(human);
    const scope = engine.createScope({ id: SCOPE, name: "embed LRU", kind: "team" }, human);
    try {
      await seedRecallCorpus({ engine, human, scopeId: scope.id });
      const request = { scopeId: scope.id, query: "DELTA-COMET-2 settlement window" };
      const first = await engine.recall(request);
      expect(embedder.queryCalls).toBeGreaterThan(0);
      expect(first.stats.phases?.embedCacheHit).toBe(false);

      const callsAfterFirst = embedder.queryCalls;
      const batchAfterFirst = embedder.batchCalls;
      const second = await engine.recall(request);
      expect(embedder.queryCalls).toBe(callsAfterFirst);
      expect(embedder.batchCalls).toBe(batchAfterFirst);
      expect(second.stats.phases?.embedCacheHit).toBe(true);
      // The cached vector is a copy: same hits, same order as the first pass.
      expect(second.items.map((item) => item.id)).toEqual(first.items.map((item) => item.id));
      expect(second.items.map((item) => item.score)).toEqual(first.items.map((item) => item.score));
    } finally {
      engine.close();
    }
  });

  test("a repeated identical query/window reranks zero additional times", async () => {
    const reranker = countingReranker();
    const engine = new CortexEngine({ now: () => NOW, reranker });
    const human = generateKeypair("human:w4p1-rerank", "human");
    engine.registerPrincipal(human);
    const scope = engine.createScope({ id: SCOPE, name: "rerank LRU", kind: "team" }, human);
    try {
      await seedRecallCorpus({ engine, human, scopeId: scope.id });
      const request = {
        scopeId: scope.id,
        query: "DELTA-COMET-2 settlement window closes",
        rerank: true,
        ablation: { hopChains: false },
      };
      const first = await engine.recall(request);
      expect(reranker.calls).toBeGreaterThan(0);
      expect(first.stats.reranked).toBe(true);
      expect(first.stats.phases?.rerankCacheHits ?? 0).toBe(0);

      const callsAfterFirst = reranker.calls;
      const documentsAfterFirst = reranker.documentsScored;
      const second = await engine.recall(request);
      expect(reranker.calls).toBe(callsAfterFirst);
      expect(reranker.documentsScored).toBe(documentsAfterFirst);
      expect(second.stats.phases?.rerankCacheHits ?? 0).toBeGreaterThan(0);
      expect(second.items.map((item) => item.id)).toEqual(first.items.map((item) => item.id));
    } finally {
      engine.close();
    }
  });

  test("stats.phases is populated as finite non-negative numbers", async () => {
    const fixture = setup();
    try {
      await seedRecallCorpus(fixture);
      const response = await fixture.engine.recall({
        scopeId: fixture.scopeId,
        query: "DELTA-COMET-2 settlement window",
        k: 4,
      });
      const phases = response.stats.phases as RecallPhaseStats | undefined;
      expect(phases).toBeDefined();
      const numericFields: Array<keyof RecallPhaseStats> = [
        "visibilityMs",
        "embedMs",
        "ftsMs",
        "vectorMs",
        "contextMs",
        "tripleMs",
        "pprMs",
        "propositionLiftMs",
        "fusionMs",
        "rerankHttpMs",
        "chainScoringMs",
        "excerptMs",
        "decryptMs",
        "dbMs",
      ];
      for (const field of numericFields) {
        const value = phases?.[field];
        expect(typeof value).toBe("number");
        expect(Number.isFinite(value as number)).toBe(true);
        expect(value as number).toBeGreaterThanOrEqual(0);
      }
      expect(typeof phases?.embedCacheHit).toBe("boolean");
      expect(typeof phases?.rerankCacheHits).toBe("number");
      expect(phases?.rerankCacheHits as number).toBeGreaterThanOrEqual(0);
      // Rounding contract: at most two decimals.
      for (const field of numericFields) {
        const value = phases?.[field] as number;
        expect(Math.round(value * 100) / 100).toBe(value);
      }
      // The historical total is still there (the engine clock is pinned in
      // tests, so only `phases` carries real wall-clock durations).
      expect(response.stats.elapsedMs).toBeGreaterThanOrEqual(0);
    } finally {
      fixture.engine.close();
    }
  });
});

// ---------------------------------------------------------------------------
// 8 — bounded mention SQL
// ---------------------------------------------------------------------------

describe("W4-P1 bounded mention SQL (doc 21 §1.2)", () => {
  test("listSubjectMentionsByEntity honours the SQL LIMIT and keeps the order prefix", () => {
    const { engine, scopeId } = setup();
    try {
      const mentions = Array.from({ length: 9 }, (_, index) => ({
        sentenceIndex: index,
        startOffset: index * 10,
        endOffset: index * 10 + 6,
        entityId: "ent_bounded",
        surface: "Aurora",
        normalizedSurface: "aurora",
        mentionClass: "primary" as SubjectMentionClass,
        sentenceText: `Aurora sentence ${index}.`,
      }));
      engine.enrichmentStore.upsertSubjectMentions(scopeId, "ev_bounded", mentions, NOW);

      const unbounded = engine.enrichmentStore.listSubjectMentionsByEntity(scopeId, [
        "ent_bounded",
      ]);
      expect(unbounded.length).toBe(9);
      const bounded = engine.enrichmentStore.listSubjectMentionsByEntity(
        scopeId,
        ["ent_bounded"],
        ["primary"],
        3,
      );
      expect(bounded.length).toBe(3);
      expect(bounded.map((row) => row.id)).toEqual(unbounded.slice(0, 3).map((row) => row.id));
      // The deterministic order is `entity_id, sentence_index, start_offset, id`.
      expect(bounded.map((row) => row.sentenceIndex)).toEqual([0, 1, 2]);
      expect(
        engine.enrichmentStore.listSubjectMentionsByEntity(scopeId, ["ent_bounded"], ["primary"], 0),
      ).toEqual([]);
    } finally {
      engine.close();
    }
  });
});

// ---------------------------------------------------------------------------
// 8b — multi-scope dense prescreen after a database reopen
// ---------------------------------------------------------------------------

interface ScopeSignal {
  scopeId: string;
  lexical: number;
  dense: number;
  nonEmpty: boolean;
}

type PrescreenEngine = {
  prescreenRecallScopes(
    scopeIds: readonly string[],
    query: string,
    queryVector: Float32Array | undefined,
  ): Promise<ScopeSignal[]>;
};

/**
 * 32-dim embedder for the reopen probe: the needle passage and the query land
 * on the same axis (cosine 1), every haystack passage on an orthogonal one
 * (cosine 0). Lexically the query and the haystacks share no token, so only
 * the dense probe can identify the needle scope.
 */
class PrescreenEmbedder implements Embedder {
  readonly id = "test:w4p1-prescreen@32";
  readonly dim = 32;

  embedSync(text: string): Float32Array {
    const vector = new Float32Array(this.dim);
    const key = text.toLowerCase();
    if (key.includes("needle")) {
      vector[0] = 1;
      return vector;
    }
    vector[1 + (key.length % 8)] = 1;
    return vector;
  }

  async embed(text: string): Promise<Float32Array> {
    return this.embedSync(text);
  }

  async embedBatch(texts: string[]): Promise<Float32Array[]> {
    return texts.map((text) => this.embedSync(text));
  }
}

describe("W4-P1 multi-scope dense prescreen after reopen (doc 21 §1.2)", () => {
  test("a reopened engine still finds the semantic needle with a non-zero dense signal", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cortex-w4p1-prescreen-"));
    const dbPath = join(dir, "cortex.sqlite");
    const embedder = new PrescreenEmbedder();
    const scopeIds = Array.from({ length: 8 }, (_, index) => `scope:w4p1-probe-${index}`);
    const needleScope = scopeIds[5] as string;
    const query = "needle horizon";
    try {
      const first = new CortexEngine({ dbPath, now: () => NOW, embedder });
      const human = generateKeypair("human:w4p1-prescreen", "human");
      first.registerPrincipal(human);
      try {
        for (const [index, scopeId] of scopeIds.entries()) {
          first.createScope({ id: scopeId, name: `probe ${index}`, kind: "team" }, human);
          await first.recordEvidence(
            {
              scopeId,
              content:
                scopeId === needleScope
                  ? "The needle sits in this scope and nowhere else."
                  : `Haystack ledger entry ${index} with unrelated filing notes.`,
              sourceClass: "test",
              assertedBy: human.principalId,
            },
            human,
          );
        }
      } finally {
        first.close();
      }

      // Reopen: `hydrateVectorIndex()` rebuilds the binary partitions from
      // SQLite and (doc 21 §1.2) deliberately skips the `int8` mirror, so the
      // prescreen's stage-2 rescore MUST resolve exact float vectors.
      const reopened = new CortexEngine({ dbPath, now: () => NOW, embedder });
      try {
        const queryVector = embedder.embedSync(query);
        const signals = await (reopened as unknown as PrescreenEngine).prescreenRecallScopes(
          scopeIds,
          query,
          queryVector,
        );
        expect(signals.length).toBe(scopeIds.length);
        const needle = signals.find((signal) => signal.scopeId === needleScope);
        expect(needle).toBeDefined();
        // The regression this pins: without exact vectors every reopened score
        // is 0 and the real needle reads as "no dense signal".
        expect(needle?.dense).toBeGreaterThan(0.9);
        expect(needle?.nonEmpty).toBe(true);
        const haystacks = signals.filter((signal) => signal.scopeId !== needleScope);
        expect(haystacks.length).toBe(scopeIds.length - 1);
        for (const signal of haystacks) {
          expect(signal.dense).toBeLessThanOrEqual(1e-6);
        }
        // The needle is also the single best dense scope of the federation.
        const best = Math.max(...signals.map((signal) => signal.dense));
        expect(best).toBe(needle?.dense ?? -1);
      } finally {
        reopened.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

// ---------------------------------------------------------------------------
// 9 — zero new env vars
// ---------------------------------------------------------------------------

describe("W4-P1 zero new CORTEX_* environment variables", () => {
  test("none of the touched perf sources reads process.env", () => {
    const root = join(import.meta.dir, "..", "src");
    const files = [
      "sqlite.ts",
      "gateway.ts",
      "enrichment-store.ts",
      "context-index.ts",
      "triple-index.ts",
      "vector-index.ts",
      "types.ts",
      "engine.ts",
    ];
    for (const file of files) {
      const source = readFileSync(join(root, file), "utf8");
      expect({ file, readsEnv: source.includes("process.env") }).toEqual({
        file,
        readsEnv: false,
      });
    }
  });
});
