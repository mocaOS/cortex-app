/**
 * W5-A — O(1) materialized visibility maps, zero-scan watermarks and bounded
 * indexed PPR ego-graph queries.
 *
 * The contracts proven here, one describe block each:
 *
 *  1. **Zero-scan warm visibility.** A second identical live recall issues no
 *     `SELECT … FROM evidence WHERE scope_id = ?` / `… FROM beliefs WHERE
 *     scope_id = ?` projection and no `SUM(CASE …)` watermark scan at all, and
 *     reuses the *same* materialized `id -> row` Map instance in O(1)
 *     (`phases.visibilityMs` far below 5 ms even on a seeded corpus).
 *  1b. **Unrelated writes never bust a warm recall.** The daemon's
 *     authenticated-path `UPDATE api_keys SET request_count = …` and its
 *     `traversal_traces` insert move `total_changes()` yet leave the scope's
 *     `scope_change_epochs` counters untouched, so recall #2 still does zero
 *     projection reads; a write into `scope:repo-b` likewise leaves
 *     `scope:repo-a` warm.
 *  2. **Full invalidation.** The materialized live maps are dropped by every
 *     mutation channel: `recordEvidence`, `assertBelief`, `forget`, raw SQL on
 *     this connection (the `scope_change_epochs` triggers) and a commit from an
 *     external SQLite connection (`PRAGMA data_version` + the same triggers).
 *  3. **Covering indexes.** `EXPLAIN QUERY PLAN` proves each split PPR arm
 *     seeks its intended index (`idx_synonym_edges_a_cos`/`_b_cos`,
 *     `idx_relations_scope_from`/`_to`, `idx_semantic_gain_src`/`_dst`), that
 *     single-seed arms are served in index order with no temp B-tree
 *     (`idx_auto_ent_name_weight`, `idx_auto_ent_owner_weight`,
 *     `idx_semantic_gain_src_gain`/`_dst_gain`), and that
 *     `listSubjectMentionsByEntity` — planned without `INDEXED BY` — reads
 *     through `idx_subject_mentions_entity_order_v2` and still works after that
 *     index is dropped.
 *  4. **Bounded synonym fan-out.** `loadSynonymNeighbors` caps each indexed arm
 *     at `limitPerArm` (256 by default) while preserving the exact
 *     deterministic `(entity_a, entity_b)` order and the strongest cosines.
 *  5. **Hub fan-out bound.** `buildEgoGraph` on a hub with 1,000+ evidence
 *     links, 1,000+ relations and 500+ synonym edges stays inside
 *     `PPR_MAX_NODES` / `PPR_MAX_EDGES`, finishes in bounded time, and the full
 *     `recall` still surfaces the exact hit.
 *  6. **Zero new `CORTEX_*` env vars** (`arch.env_budget` cannot move).
 */

import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  ApiKeyStore,
  CortexEngine,
  ensureEnrichmentSchema,
  generateKeypair,
  openDatabase,
  type DatabaseHandle,
  type PrincipalKeypair,
  type RecallPhaseStats,
} from "../src/index.ts";
import { loadSynonymNeighbors } from "../src/triple-index.ts";

const NOW = 1_000;
const SCOPE = "scope:w5a-vis-and-ppr-perf";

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
  const human = generateKeypair("human:w5a", "human");
  engine.registerPrincipal(human);
  const scope = engine.createScope({ id: SCOPE, name: "W5-A vis & ppr perf", kind: "team" }, human);
  ensureEnrichmentSchema(engine.db);
  return { engine, human, scopeId: scope.id };
}

function queryPlan(db: DatabaseHandle, sql: string, params: readonly (string | number)[]): string[] {
  return db
    .prepare(`EXPLAIN QUERY PLAN ${sql}`)
    .all<{ detail: string }>(...(params as never[]))
    .map((row) => row.detail);
}

/** Minimal typed window onto the private perf surface under test. */
type PerfInternals = {
  dbTotalChanges(): number;
  dbDataVersion(): number;
  scopeTableEpoch(
    scopeId: string,
    tableName: "evidence" | "beliefs" | "entities" | "entity_aliases",
  ): number;
  scopeLiveEvidenceMap(scopeId: string): Map<string, { id: string }>;
  scopeLiveBeliefMap(scopeId: string): Map<string, { id: string }>;
  buildEgoGraph(
    scopeId: string,
    seedItems: Array<{ id: string; type: "evidence" | "belief" }>,
    denseScores: Map<string, number>,
    evidenceVisible: Map<string, unknown>,
    beliefsVisible: Map<string, unknown>,
    matchedEntities: Array<{ id: string; name: string; normalized_name: string }>,
    autoSeeds: Array<{ normalizedName: string; specificity: number }>,
    itemSeedScores: Map<string, number>,
    wave27?: Record<string, unknown>,
  ): {
    nodes: Array<{ id: string; type: string }>;
    edges: Array<{ source: string; target: string; weight: number }>;
    subjectMentionsUsed: number;
    gainEdgesUsed: number;
    evidenceLinksUsed: number;
  };
};

function internals(engine: CortexEngine): PerfInternals {
  return engine as unknown as PerfInternals;
}

/**
 * The lightweight visibility projections are the only statements whose SELECT
 * list carries the projection-only columns; these predicates identify them
 * without matching the many other `FROM evidence` / `FROM beliefs` reads a
 * recall legitimately issues.
 */
function isEvidenceProjection(sql: string): boolean {
  return sql.includes("crypto_shred") && /FROM\s+evidence/iu.test(sql);
}

function isBeliefProjection(sql: string): boolean {
  return sql.includes("supersedes_belief_id") && /FROM\s+beliefs/iu.test(sql);
}

/** Records every SQL string the engine prepares while `fn` runs. */
async function capturePrepare<T>(
  engine: CortexEngine,
  fn: () => Promise<T> | T,
): Promise<{ result: T; sqls: string[] }> {
  const db = engine.db as unknown as { prepare(sql: string): unknown };
  const original = db.prepare.bind(engine.db);
  const sqls: string[] = [];
  db.prepare = (sql: string) => {
    sqls.push(sql);
    return original(sql);
  };
  try {
    const result = await fn();
    return { result, sqls };
  } finally {
    delete (db as { prepare?: unknown }).prepare;
  }
}

async function seedCorpus(fixture: Fixture): Promise<{ evidenceId: string; beliefId: string }> {
  const { engine, human, scopeId } = fixture;
  const parent = await engine.recordEvidence(
    {
      scopeId,
      content: "W5A-ALPHA-7 is the ledger codename for the settlement window.",
      sourceClass: "test",
      assertedBy: human.principalId,
    },
    human,
  );
  await engine.recordEvidence(
    {
      scopeId,
      content: "Unrelated passage about weather stations and their calibration schedule.",
      sourceClass: "test",
      assertedBy: human.principalId,
    },
    human,
  );
  const belief = await engine.assertBelief(
    {
      scopeId,
      kind: "fact",
      claimKey: "w5a.settlement#window",
      content: "W5A-ALPHA-7 closes on the fourteenth day of the settlement window.",
      derivedFrom: [parent.id],
    },
    human,
  );
  return { evidenceId: parent.id, beliefId: belief.id };
}

// ---------------------------------------------------------------------------
// 1 — zero-scan warm visibility
// ---------------------------------------------------------------------------

describe("W5-A zero-scan warm visibility", () => {
  test("a second live recall reads zero evidence/belief pages and reuses the materialized map", async () => {
    const fixture = setup();
    const { engine, scopeId } = fixture;
    try {
      const { evidenceId } = await seedCorpus(fixture);
      const request = { scopeId, query: "W5A-ALPHA-7 settlement window" };

      // Warm: builds the projection + the materialized live maps.
      const warm = await engine.recall(request);
      expect(warm.items.map((item) => item.id)).toContain(evidenceId);

      const evidenceMapBefore = internals(engine).scopeLiveEvidenceMap(scopeId);
      const beliefMapBefore = internals(engine).scopeLiveBeliefMap(scopeId);

      const { result: second, sqls } = await capturePrepare(engine, () => engine.recall(request));

      // The lightweight visibility projections are the only statements whose
      // SELECT list carries the projection-only columns.
      expect(sqls.filter(isEvidenceProjection)).toEqual([]);
      expect(sqls.filter(isBeliefProjection)).toEqual([]);
      // The old full-table `SUM(CASE …)` watermark scan is gone entirely.
      expect(sqls.filter((sql) => sql.includes("SUM(CASE"))).toEqual([]);
      // The watermark itself is the O(1) per-(scope, table) epoch seek plus
      // `PRAGMA data_version`; no connection-wide counter is read.
      expect(sqls.some((sql) => sql.includes("scope_change_epochs"))).toBe(true);
      expect(sqls.some((sql) => /PRAGMA\s+data_version/iu.test(sql))).toBe(true);

      // Same materialized Map instance: O(1), zero allocations.
      expect(internals(engine).scopeLiveEvidenceMap(scopeId)).toBe(evidenceMapBefore);
      expect(internals(engine).scopeLiveBeliefMap(scopeId)).toBe(beliefMapBefore);

      // Both recalls answer identically.
      expect(second.items.map((item) => item.id)).toEqual(warm.items.map((item) => item.id));
      expect(second.stats.phases?.visibilityMs).toBeLessThan(5);

      // The watermark counter is a cheap number.
      expect(typeof internals(engine).dbTotalChanges()).toBe("number");
      expect(Number.isFinite(internals(engine).dbTotalChanges())).toBe(true);
    } finally {
      engine.close();
    }
  });

  test("the temporal/history paths still build a filtered map (and stay correct)", async () => {
    const fixture = setup();
    const { engine, scopeId } = fixture;
    try {
      const { evidenceId, beliefId } = await seedCorpus(fixture);
      const request = { scopeId, query: "W5A-ALPHA-7 settlement window" };
      // Warm the live maps first, so a later filtered read cannot be them.
      const warm = await engine.recall(request);
      expect(warm.items.map((item) => item.id)).toContain(evidenceId);

      // A raw retraction keeps the FTS row; only visibility changes. The live
      // path must hide it, `includeHistory` must still build the row.
      engine.db
        .prepare("UPDATE evidence SET status = 'retracted' WHERE id = ?")
        .run(evidenceId);

      const live = await engine.recall(request);
      expect(live.items.map((item) => item.id)).not.toContain(evidenceId);
      expect(live.items.map((item) => item.id)).toContain(beliefId);

      const history = await engine.recall({ ...request, includeHistory: true });
      expect(history.items.map((item) => item.id)).toContain(evidenceId);
      expect(history.items.map((item) => item.id)).toContain(beliefId);

      // A temporal window is the third branch: both rows exist at `NOW`, and
      // neither existed one tick before it.
      const asOf = await engine.recall({ ...request, asOfRecorded: NOW });
      expect(asOf.items.map((item) => item.id)).toContain(beliefId);
      const before = await engine.recall({ ...request, asOfRecorded: NOW - 1 });
      expect(before.items.map((item) => item.id)).not.toContain(beliefId);
    } finally {
      engine.close();
    }
  });
});

// ---------------------------------------------------------------------------
// 1b — writes the memos do not read must not bust a warm recall
// ---------------------------------------------------------------------------

describe("W5-A unrelated-write cache survival", () => {
  test("an authenticated request's api_keys usage update and traversal trace keep the warm maps", async () => {
    const fixture = setup();
    const { engine, human, scopeId } = fixture;
    try {
      const { evidenceId } = await seedCorpus(fixture);
      const request = { scopeId, query: "W5A-ALPHA-7 settlement window" };
      const warm = await engine.recall(request);
      expect(warm.items.map((item) => item.id)).toContain(evidenceId);
      const evidenceMapBefore = internals(engine).scopeLiveEvidenceMap(scopeId);
      const beliefMapBefore = internals(engine).scopeLiveBeliefMap(scopeId);
      const changesBefore = internals(engine).dbTotalChanges();

      // Exactly what the daemon does on an authenticated POST /v1/recall: the
      // key store bumps request_count on the SAME connection, then a trace row
      // is written. Both move `total_changes()`, neither touches the scope's
      // visibility tables.
      const keyStore = new ApiKeyStore(engine.db, () => NOW);
      const created = keyStore.create({ name: "w5a-agent", role: "read", scopes: [scopeId] });
      const first = keyStore.verify(created.key);
      expect(first.ok).toBe(true);
      const second = keyStore.verify(created.key);
      expect(second.ok).toBe(true);
      expect(second.ok ? second.record.requestCount : -1).toBe(2);

      engine.enrichmentStore.recordTraversalTrace({
        scopeId,
        queryHash: "w5a-auth-path",
        confidence: 0.9,
        tau: 0.55,
        policyJson: "{}",
        reasonCodes: ["tau_high"],
        rounds: 1,
        llmCalls: 0,
        evidenceIds: [evidenceId],
      });

      // The adversary's premise: a connection-wide counter really did move.
      expect(internals(engine).dbTotalChanges()).toBeGreaterThan(changesBefore);

      const { result: third, sqls } = await capturePrepare(engine, () => engine.recall(request));
      expect(sqls.filter(isEvidenceProjection)).toEqual([]);
      expect(sqls.filter(isBeliefProjection)).toEqual([]);
      expect(internals(engine).scopeLiveEvidenceMap(scopeId)).toBe(evidenceMapBefore);
      expect(internals(engine).scopeLiveBeliefMap(scopeId)).toBe(beliefMapBefore);
      expect(third.items.map((item) => item.id)).toEqual(warm.items.map((item) => item.id));
      expect(third.stats.phases?.visibilityMs).toBeLessThan(5);

      // And the original human is still the untouched sibling case: an
      // evidence write does invalidate (the trigger is not a no-op).
      const epochBefore = internals(engine).scopeTableEpoch(scopeId, "evidence");
      engine.db.exec(`UPDATE evidence SET status = 'active' WHERE id = '${evidenceId}'`);
      expect(internals(engine).scopeTableEpoch(scopeId, "evidence")).toBeGreaterThan(epochBefore);
    } finally {
      engine.close();
    }
  });

  test("a write into scope:repo-b keeps scope:repo-a's warm maps", async () => {
    const fixture = setup();
    const { engine, human, scopeId } = fixture;
    const scopeB = engine.createScope(
      { id: "scope:w5a-repo-b", name: "repo b", kind: "team" },
      human,
    ).id;
    try {
      const { evidenceId } = await seedCorpus(fixture);
      const request = { scopeId, query: "W5A-ALPHA-7 settlement window" };
      const warm = await engine.recall(request);
      expect(warm.items.map((item) => item.id)).toContain(evidenceId);
      const evidenceMapBefore = internals(engine).scopeLiveEvidenceMap(scopeId);
      const epochBefore = internals(engine).scopeTableEpoch(scopeId, "evidence");

      // A real engine write into another scope: bumps only repo-b.
      const other = await engine.recordEvidence(
        {
          scopeId: scopeB,
          content: "W5A-SIERRA-5 belongs to the second repository only.",
          sourceClass: "test",
          assertedBy: human.principalId,
        },
        human,
      );
      expect(internals(engine).scopeTableEpoch(scopeId, "evidence")).toBe(epochBefore);
      expect(internals(engine).scopeTableEpoch(scopeB, "evidence")).toBeGreaterThan(0);

      const { result: second, sqls } = await capturePrepare(engine, () => engine.recall(request));
      expect(sqls.filter(isEvidenceProjection)).toEqual([]);
      expect(sqls.filter(isBeliefProjection)).toEqual([]);
      expect(internals(engine).scopeLiveEvidenceMap(scopeId)).toBe(evidenceMapBefore);
      expect(second.items.map((item) => item.id)).toEqual(warm.items.map((item) => item.id));
      expect(second.stats.phases?.visibilityMs).toBeLessThan(5);

      // The other scope sees its own write on the very next recall.
      const otherRecall = await engine.recall({
        scopeId: scopeB,
        query: "W5A-SIERRA-5 second repository",
      });
      expect(otherRecall.items.map((item) => item.id)).toContain(other.id);
    } finally {
      engine.close();
    }
  });
});

// ---------------------------------------------------------------------------
// 2 — full invalidation of the materialized maps
// ---------------------------------------------------------------------------

describe("W5-A materialized map invalidation", () => {
  test("recordEvidence, assertBelief and forget invalidate immediately", async () => {
    const fixture = setup();
    const { engine, human, scopeId } = fixture;
    try {
      await seedCorpus(fixture);
      await engine.recall({ scopeId, query: "W5A-ALPHA-7 settlement" });
      const evidenceMap = internals(engine).scopeLiveEvidenceMap(scopeId);

      const added = await engine.recordEvidence(
        {
          scopeId,
          content: "W5A-BRAVO-9 is the reconciliation ledger codename.",
          sourceClass: "test",
          assertedBy: human.principalId,
        },
        human,
      );
      // A new Map (new watermark) that already contains the write.
      const afterWrite = internals(engine).scopeLiveEvidenceMap(scopeId);
      expect(afterWrite).not.toBe(evidenceMap);
      expect(afterWrite.has(added.id)).toBe(true);
      const recallAfterWrite = await engine.recall({
        scopeId,
        query: "W5A-BRAVO-9 reconciliation ledger",
      });
      expect(recallAfterWrite.items.map((item) => item.id)).toContain(added.id);

      const beliefMap = internals(engine).scopeLiveBeliefMap(scopeId);
      const belief = await engine.assertBelief(
        {
          scopeId,
          kind: "fact",
          claimKey: "w5a.reconciliation#cadence",
          content: "W5A-BRAVO-9 reconciles every fourteenth day.",
          derivedFrom: [added.id],
        },
        human,
      );
      const afterBelief = internals(engine).scopeLiveBeliefMap(scopeId);
      expect(afterBelief).not.toBe(beliefMap);
      expect(afterBelief.has(belief.id)).toBe(true);
      const recallAfterBelief = await engine.recall({
        scopeId,
        query: "W5A-BRAVO-9 reconciles fourteenth day",
      });
      expect(recallAfterBelief.items.map((item) => item.id)).toContain(belief.id);

      engine.forget(
        { scopeId, evidenceId: added.id, reason: "test withdrawal", cryptoShred: false },
        human,
      );
      const afterForget = internals(engine).scopeLiveEvidenceMap(scopeId);
      expect(afterForget.has(added.id)).toBe(false);
      const recallAfterForget = await engine.recall({
        scopeId,
        query: "W5A-BRAVO-9 reconciliation ledger",
      });
      expect(recallAfterForget.items.map((item) => item.id)).not.toContain(added.id);
    } finally {
      engine.close();
    }
  });

  test("raw SQL on the same connection is caught by the scope_change_epochs trigger", async () => {
    const fixture = setup();
    const { engine, scopeId } = fixture;
    try {
      const { evidenceId } = await seedCorpus(fixture);
      await engine.recall({ scopeId, query: "W5A-ALPHA-7 settlement" });
      const before = internals(engine).scopeLiveEvidenceMap(scopeId);
      expect(before.has(evidenceId)).toBe(true);
      const epochBefore = internals(engine).scopeTableEpoch(scopeId, "evidence");

      // Bypasses WriteGateway AND noteScopeWrite: only the SQL trigger moves.
      engine.db.exec(`UPDATE evidence SET status = 'retracted' WHERE id = '${evidenceId}'`);
      expect(internals(engine).scopeTableEpoch(scopeId, "evidence")).toBeGreaterThan(epochBefore);

      const after = internals(engine).scopeLiveEvidenceMap(scopeId);
      expect(after).not.toBe(before);
      expect(after.has(evidenceId)).toBe(false);
      const recall = await engine.recall({ scopeId, query: "W5A-ALPHA-7 settlement" });
      expect(recall.items.map((item) => item.id)).not.toContain(evidenceId);
    } finally {
      engine.close();
    }
  });

  test("a commit from an external connection is caught by PRAGMA data_version", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cortex-w5a-external-"));
    const dbPath = join(dir, "cortex.sqlite");
    const engine = new CortexEngine({ dbPath, now: () => NOW });
    const human = generateKeypair("human:w5a-external", "human");
    engine.registerPrincipal(human);
    const scope = engine.createScope(
      { id: "scope:w5a-external", name: "external writer", kind: "team" },
      human,
    );
    try {
      const doc = await engine.recordEvidence(
        {
          scopeId: scope.id,
          content: "W5A-CHARLIE-3 external commit probe for the ledger window.",
          sourceClass: "test",
          assertedBy: human.principalId,
        },
        human,
      );
      const warm = await engine.recall({ scopeId: scope.id, query: "W5A-CHARLIE-3 ledger" });
      expect(warm.items.map((item) => item.id)).toContain(doc.id);
      const mapBefore = internals(engine).scopeLiveEvidenceMap(scope.id);
      const versionBefore = internals(engine).dbDataVersion();
      const epochBefore = internals(engine).scopeTableEpoch(scope.id, "evidence");

      const external = openDatabase(dbPath);
      try {
        external
          .prepare("UPDATE evidence SET status = 'retracted' WHERE id = ?")
          .run(doc.id);
      } finally {
        external.close();
      }

      expect(internals(engine).dbDataVersion()).not.toBe(versionBefore);
      // The trigger is part of the schema, so it fires for the external
      // writer too: both watermark components move.
      expect(internals(engine).scopeTableEpoch(scope.id, "evidence")).toBeGreaterThan(epochBefore);
      const mapAfter = internals(engine).scopeLiveEvidenceMap(scope.id);
      expect(mapAfter).not.toBe(mapBefore);
      expect(mapAfter.has(doc.id)).toBe(false);

      const after = await engine.recall({ scopeId: scope.id, query: "W5A-CHARLIE-3 ledger" });
      expect(after.items.map((item) => item.id)).not.toContain(doc.id);
    } finally {
      engine.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

// ---------------------------------------------------------------------------
// 3 — EXPLAIN QUERY PLAN proofs for every split PPR arm
// ---------------------------------------------------------------------------

/**
 * The exact statements the PPR ego-graph issues, mirrored from the
 * implementation (production shape: an `IN` list of several seeds). Each must be
 * an index seek (`SEARCH … USING INDEX`), never a whole-table scan.
 */
const PPR_ARM_STATEMENTS: ReadonlyArray<{
  name: string;
  sql: string;
  params: Array<string | number>;
  index: string;
  forbiddenScan: string;
}> = [
  {
    name: "synonym_edges arm A (entity_a)",
    sql: `SELECT entity_a, entity_b, cosine FROM synonym_edges
           WHERE scope_id = ? AND entity_a IN (?, ?) AND cosine >= ?
           ORDER BY cosine DESC, entity_a ASC, entity_b ASC LIMIT ?`,
    params: [SCOPE, "ent_a", "ent_b", 0.82, 256],
    index: "idx_synonym_edges_a_cos",
    forbiddenScan: "SCAN synonym_edges",
  },
  {
    name: "synonym_edges arm B (entity_b)",
    sql: `SELECT entity_a, entity_b, cosine FROM synonym_edges
           WHERE scope_id = ? AND entity_b IN (?, ?) AND cosine >= ?
           ORDER BY cosine DESC, entity_a ASC, entity_b ASC LIMIT ?`,
    params: [SCOPE, "ent_a", "ent_b", 0.82, 256],
    index: "idx_synonym_edges_b_cos",
    forbiddenScan: "SCAN synonym_edges",
  },
  {
    name: "relations arm A (from_entity_id)",
    sql: `SELECT id, from_entity_id, to_entity_id, predicate, weight FROM relations
           WHERE scope_id = ? AND from_entity_id IN (?, ?) LIMIT 1600`,
    params: [SCOPE, "ent_a", "ent_b"],
    index: "idx_relations_scope_from",
    forbiddenScan: "SCAN relations",
  },
  {
    name: "relations arm B (to_entity_id)",
    sql: `SELECT id, from_entity_id, to_entity_id, predicate, weight FROM relations
           WHERE scope_id = ? AND to_entity_id IN (?, ?) LIMIT 1600`,
    params: [SCOPE, "ent_a", "ent_b"],
    index: "idx_relations_scope_to",
    forbiddenScan: "SCAN relations",
  },
  {
    // Multi-seed arms sort in a temp B-tree (the ORDER BY starts with `gain`,
    // not the endpoint), but the covering `_gain` index keeps the scan
    // index-only; SQLite prefers the narrower endpoint index here.
    name: "semantic_gain_edges arm A (src)",
    sql: `SELECT src_evidence_id, dst_evidence_id, gain, integrity,
                 src_content_hash, dst_content_hash
            FROM semantic_gain_edges WHERE scope_id = ? AND src_evidence_id IN (?, ?)
           ORDER BY gain DESC, src_evidence_id ASC, dst_evidence_id ASC LIMIT 96`,
    params: [SCOPE, "ev_a", "ev_b"],
    index: "idx_semantic_gain_src",
    forbiddenScan: "SCAN semantic_gain_edges",
  },
  {
    name: "semantic_gain_edges arm B (dst)",
    sql: `SELECT src_evidence_id, dst_evidence_id, gain, integrity,
                 src_content_hash, dst_content_hash
            FROM semantic_gain_edges WHERE scope_id = ? AND dst_evidence_id IN (?, ?)
           ORDER BY gain DESC, src_evidence_id ASC, dst_evidence_id ASC LIMIT 96`,
    params: [SCOPE, "ev_a", "ev_b"],
    index: "idx_semantic_gain_dst",
    forbiddenScan: "SCAN semantic_gain_edges",
  },
  {
    // A single-name seed is exactly `IN (?)`, which the covering index serves
    // in its declared order — no temp B-tree.
    name: "auto_entity_links by name (weight DESC, owner_id ASC)",
    sql: `SELECT normalized_name, display_name, owner_id, weight, is_title
            FROM auto_entity_links WHERE scope_id = ? AND normalized_name IN (?)
           ORDER BY weight DESC, owner_id ASC LIMIT 600`,
    params: [SCOPE, "aurora"],
    index: "idx_auto_ent_name_weight",
    forbiddenScan: "SCAN auto_entity_links",
  },
  {
    name: "auto_entity_links by owner (weight DESC, normalized_name ASC)",
    sql: `SELECT normalized_name, display_name, owner_id, weight, is_title
            FROM auto_entity_links WHERE scope_id = ? AND owner_id IN (?)
           ORDER BY weight DESC, normalized_name ASC LIMIT 600`,
    params: [SCOPE, "ev_a"],
    index: "idx_auto_ent_owner_weight",
    forbiddenScan: "SCAN auto_entity_links",
  },
  {
    // No INDEXED BY: the planner picks the ordered covering index on its own.
    name: "subject_mentions by entity (deterministic order prefix)",
    sql: `SELECT * FROM subject_mentions
           WHERE scope_id = ? AND entity_id IN (?, ?) AND mention_class IN (?, ?)
           ORDER BY entity_id ASC, sentence_index ASC, start_offset ASC, id ASC LIMIT ?`,
    params: [SCOPE, "ent_a", "ent_b", "primary", "explicit", 256],
    index: "idx_subject_mentions_entity_order_v2",
    forbiddenScan: "SCAN subject_mentions",
  },
];

/**
 * The same arms with one seed. With a single `IN (?)` SQLite treats the value
 * as an equality and the covering sort index serves the ORDER BY directly, so
 * these must show no temp B-tree.
 */
const SINGLE_SEED_SORTED_ARMS: ReadonlyArray<{
  name: string;
  sql: string;
  params: Array<string | number>;
  index: string;
}> = [
  {
    name: "synonym_edges arm A (single seed)",
    sql: `SELECT entity_a, entity_b, cosine FROM synonym_edges
           WHERE scope_id = ? AND entity_a IN (?) AND cosine >= ?
           ORDER BY cosine DESC, entity_a ASC, entity_b ASC LIMIT ?`,
    params: [SCOPE, "ent_a", 0.82, 256],
    index: "idx_synonym_edges_a_cos",
  },
  {
    name: "synonym_edges arm B (single seed)",
    sql: `SELECT entity_a, entity_b, cosine FROM synonym_edges
           WHERE scope_id = ? AND entity_b IN (?) AND cosine >= ?
           ORDER BY cosine DESC, entity_a ASC, entity_b ASC LIMIT ?`,
    params: [SCOPE, "ent_a", 0.82, 256],
    index: "idx_synonym_edges_b_cos",
  },
  {
    name: "semantic_gain_edges arm A (single seed)",
    sql: `SELECT src_evidence_id, dst_evidence_id, gain, integrity,
                 src_content_hash, dst_content_hash
            FROM semantic_gain_edges WHERE scope_id = ? AND src_evidence_id IN (?)
           ORDER BY gain DESC, src_evidence_id ASC, dst_evidence_id ASC LIMIT 96`,
    params: [SCOPE, "ev_a"],
    index: "idx_semantic_gain_src_gain",
  },
  {
    name: "semantic_gain_edges arm B (single seed)",
    sql: `SELECT src_evidence_id, dst_evidence_id, gain, integrity,
                 src_content_hash, dst_content_hash
            FROM semantic_gain_edges WHERE scope_id = ? AND dst_evidence_id IN (?)
           ORDER BY gain DESC, src_evidence_id ASC, dst_evidence_id ASC LIMIT 96`,
    params: [SCOPE, "ev_a"],
    index: "idx_semantic_gain_dst_gain",
  },
];

describe("W5-A PPR covering indexes", () => {
  test("a fresh engine creates the new covering indexes", () => {
    const { engine } = setup();
    try {
      const names = [
        "idx_auto_ent_name_weight",
        "idx_auto_ent_owner_weight",
        "idx_subject_mentions_entity_order_v2",
        "idx_synonym_edges_a_cos",
        "idx_synonym_edges_b_cos",
        "idx_semantic_gain_src_gain",
        "idx_semantic_gain_dst_gain",
      ] as const;
      const found = engine.db
        .prepare(
          `SELECT name FROM sqlite_master WHERE type = 'index'
             AND name IN (${names.map(() => "?").join(", ")}) ORDER BY name`,
        )
        .all<{ name: string }>(...names)
        .map((row) => row.name);
      expect(found).toEqual([...names].sort());
      // The superseded v1 mention index is gone, so only one ordered index
      // exists per table.
      const superseded = engine.db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = ?")
        .all<{ name: string }>("idx_subject_mentions_entity_order");
      expect(superseded).toEqual([]);
    } finally {
      engine.close();
    }
  });

  test("every split PPR arm seeks its intended index (no full scan)", () => {
    const { engine } = setup();
    try {
      for (const statement of PPR_ARM_STATEMENTS) {
        const plan = queryPlan(engine.db, statement.sql, statement.params).join("\n");
        expect({ name: statement.name, plan }).toEqual({
          name: statement.name,
          plan: expect.stringContaining(statement.index),
        });
        expect({ name: statement.name, plan }).toEqual({
          name: statement.name,
          plan: expect.not.stringContaining(statement.forbiddenScan),
        });
      }
    } finally {
      engine.close();
    }
  });

  test("single-seed arms are served in index order (no temp B-tree sort)", () => {
    const { engine } = setup();
    try {
      for (const statement of SINGLE_SEED_SORTED_ARMS) {
        const plan = queryPlan(engine.db, statement.sql, statement.params).join("\n");
        expect({ name: statement.name, plan }).toEqual({
          name: statement.name,
          plan: expect.stringContaining(statement.index),
        });
        expect({ name: statement.name, plan }).toEqual({
          name: statement.name,
          plan: expect.not.stringContaining("TEMP B-TREE"),
        });
      }
      // The auto_entity_links and subject_mentions single-seed plans too.
      for (const statement of PPR_ARM_STATEMENTS.filter(
        (entry) =>
          entry.name.startsWith("auto_entity_links") ||
          entry.name.startsWith("subject_mentions"),
      )) {
        const plan = queryPlan(engine.db, statement.sql, statement.params).join("\n");
        expect({ name: statement.name, plan }).toEqual({
          name: statement.name,
          plan: expect.not.stringContaining("TEMP B-TREE"),
        });
      }
    } finally {
      engine.close();
    }
  });

  test("listSubjectMentionsByEntity issues the ordered read with no INDEXED BY", () => {
    const { engine, scopeId } = setup();
    try {
      engine.enrichmentStore.upsertSubjectMentions(
        scopeId,
        "ev_mentions",
        [
          {
            sentenceIndex: 0,
            startOffset: 0,
            endOffset: 6,
            entityId: "ent_a",
            surface: "Aurora",
            normalizedSurface: "aurora",
            mentionClass: "primary",
            sentenceText: "Aurora sentence.",
          },
        ],
        NOW,
      );
      const db = engine.db as unknown as { prepare(sql: string): unknown };
      const original = db.prepare.bind(engine.db);
      const sqls: string[] = [];
      db.prepare = (sql: string) => {
        sqls.push(sql);
        return original(sql);
      };
      try {
        const rows = engine.enrichmentStore.listSubjectMentionsByEntity(
          scopeId,
          ["ent_a"],
          ["primary"],
          16,
        );
        expect(rows.length).toBe(1);
      } finally {
        delete (db as { prepare?: unknown }).prepare;
      }
      const statement = sqls.find((sql) => /FROM\s+subject_mentions/iu.test(sql));
      expect(statement).toBeDefined();
      // No INDEXED BY: a missing index can never throw "no such index".
      expect(statement).not.toContain("INDEXED BY");
      const plan = queryPlan(engine.db, statement as string, [
        scopeId,
        "ent_a",
        "primary",
        16,
      ]).join("\n");
      expect(plan).toContain("idx_subject_mentions_entity_order_v2");
      expect(plan).not.toContain("SCAN subject_mentions");
    } finally {
      engine.close();
    }
  });

  test("listSubjectMentionsByEntity survives the ordered index being dropped", () => {
    const { engine, scopeId } = setup();
    try {
      engine.enrichmentStore.upsertSubjectMentions(
        scopeId,
        "ev_dropped_index",
        [
          {
            sentenceIndex: 0,
            startOffset: 0,
            endOffset: 6,
            entityId: "ent_a",
            surface: "Aurora",
            normalizedSurface: "aurora",
            mentionClass: "primary",
            sentenceText: "Aurora sentence.",
          },
          {
            sentenceIndex: 1,
            startOffset: 20,
            endOffset: 26,
            entityId: "ent_a",
            surface: "Aurora",
            normalizedSurface: "aurora",
            mentionClass: "explicit",
            sentenceText: "Another Aurora sentence.",
          },
        ],
        NOW,
      );
      // Simulate an operator / legacy database that dropped the index. The
      // read must still answer (no "SQLiteError: no such index").
      engine.db.exec("DROP INDEX IF EXISTS idx_subject_mentions_entity_order_v2");
      const rows = engine.enrichmentStore.listSubjectMentionsByEntity(
        scopeId,
        ["ent_a"],
        ["primary", "explicit"],
        16,
      );
      expect(rows.map((row) => row.sentenceIndex)).toEqual([0, 1]);
      // And the plan is still an index-backed seek, just a different one.
      const plan = queryPlan(
        engine.db,
        `SELECT * FROM subject_mentions
          WHERE scope_id = ? AND entity_id IN (?) AND mention_class IN (?, ?)
          ORDER BY entity_id ASC, sentence_index ASC, start_offset ASC, id ASC LIMIT ?`,
        [scopeId, "ent_a", "primary", "explicit", 16],
      ).join("\n");
      expect(plan).not.toContain("no such index");
      expect(plan).toContain("SEARCH subject_mentions");
    } finally {
      engine.close();
    }
  });
});

// ---------------------------------------------------------------------------
// 4 — bounded synonym fan-out
// ---------------------------------------------------------------------------

describe("W5-A bounded synonym fan-out", () => {
  test("each indexed arm is capped at limitPerArm while keeping order and top cosines", () => {
    const db = openDatabase(":memory:");
    try {
      ensureEnrichmentSchema(db);
      const scopeId = "scope:w5a-synonyms";
      const insert = db.prepare(
        `INSERT INTO synonym_edges (scope_id, entity_a, entity_b, cosine, embedder_id, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      );
      // A hub with 500 synonym edges; every cosine is distinct so the top-N
      // selection is unambiguous.
      const total = 500;
      for (let i = 0; i < total; i += 1) {
        const alias = `ent_alias_${String(i).padStart(4, "0")}`;
        insert.run(scopeId, "ent_hub", alias, 0.82 + i * 0.0001, "test:syn", NOW);
      }
      // An unrelated edge that must never be returned.
      insert.run(scopeId, "ent_other", "ent_unrelated", 0.99, "test:syn", NOW);

      const bounded = loadSynonymNeighbors(db, scopeId, ["ent_hub"], 0.82);
      expect(bounded.length).toBe(256);
      // Deterministic `(entity_a, entity_b)` order of the legacy read.
      const sorted = [...bounded].sort((a, b) =>
        a.entityA === b.entityA
          ? a.entityB < b.entityB
            ? -1
            : 1
          : a.entityA < b.entityA
            ? -1
            : 1,
      );
      expect(bounded).toEqual(sorted);
      // The 256 strongest cosines survive; the weakest 244 do not.
      const expectedTop = Array.from({ length: 256 }, (_, i) => total - 1 - i)
        .map((i) => `ent_alias_${String(i).padStart(4, "0")}`)
        .sort();
      expect(bounded.map((edge) => edge.entityB)).toEqual(expectedTop);
      expect(bounded.some((edge) => edge.entityB === "ent_unrelated")).toBe(false);

      // The per-arm cap is a parameter, not a constant.
      expect(loadSynonymNeighbors(db, scopeId, ["ent_hub"], 0.82, 10).length).toBe(10);
      // Arm B is indexed independently: querying an alias finds the hub edge.
      const reverse = loadSynonymNeighbors(db, scopeId, ["ent_alias_0499"], 0.82);
      expect(reverse.length).toBe(1);
      expect(reverse[0]!.entityA).toBe("ent_hub");
      expect(reverse[0]!.entityB).toBe("ent_alias_0499");
    } finally {
      db.close();
    }
  });
});

// ---------------------------------------------------------------------------
// 5 — hub fan-out bound
// ---------------------------------------------------------------------------

interface HubFixture {
  engine: CortexEngine;
  scopeId: string;
  hitId: string;
  evidenceCount: number;
  relationCount: number;
  synonymCount: number;
}

async function setupHub(): Promise<HubFixture> {
  const fixture = setup();
  const { engine, human, scopeId } = fixture;
  const hit = await engine.recordEvidence(
    {
      scopeId,
      content: "W5A-HUBFAN-42 payment gateway incident review with the settlement window.",
      sourceClass: "test",
      assertedBy: human.principalId,
    },
    human,
  );

  const evidenceCount = 1_100;
  const relationCount = 1_100;
  const synonymCount = 520;

  engine.db.exec("BEGIN IMMEDIATE");
  try {
    const insertEvidence = engine.db.prepare(
      `INSERT INTO evidence
         (id, scope_id, content_hash, content, source_uri, source_class, recorded_by,
          asserted_by, retrieved_at, valid_at, recorded_at, expired_at, status, integrity,
          embedder_id, dim, crypto_shred, key_id, signature, seq)
       VALUES (?, ?, ?, NULL, NULL, 'bulk', ?, ?, ?, NULL, ?, NULL, 'active',
               'verified_internal', 'test:bulk', 256, 1, NULL, '', ?)`,
    );
    const insertLink = engine.db.prepare(
      `INSERT INTO entity_links
         (id, scope_id, subject_type, subject_id, entity_id, relation, created_at)
       VALUES (?, ?, 'evidence', ?, 'ent_hub', 'mentions', ?)`,
    );
    const insertRelation = engine.db.prepare(
      `INSERT INTO relations
         (id, scope_id, from_entity_id, to_entity_id, predicate, belief_id, weight, created_at)
       VALUES (?, ?, 'ent_hub', ?, 'related_to', NULL, NULL, ?)`,
    );
    for (let i = 0; i < evidenceCount; i += 1) {
      const id = `ev_bulk_${String(i).padStart(4, "0")}`;
      insertEvidence.run(
        id,
        scopeId,
        `hash_bulk_${i}`,
        human.principalId,
        human.principalId,
        NOW,
        NOW,
        100_000 + i,
      );
      insertLink.run(`el_auto_bulk_${String(i).padStart(4, "0")}`, scopeId, id, NOW);
    }
    for (let i = 0; i < relationCount; i += 1) {
      insertRelation.run(
        `rel_auto_bulk_${String(i).padStart(4, "0")}`,
        scopeId,
        `ent_topic_${String(i).padStart(4, "0")}`,
        NOW,
      );
    }
    const insertSynonym = engine.db.prepare(
      `INSERT INTO synonym_edges (scope_id, entity_a, entity_b, cosine, embedder_id, updated_at)
       VALUES (?, 'ent_hub', ?, ?, 'test:syn', ?)`,
    );
    for (let i = 0; i < synonymCount; i += 1) {
      insertSynonym.run(
        scopeId,
        `ent_syn_${String(i).padStart(4, "0")}`,
        0.82 + i * 0.0001,
        NOW,
      );
    }
  } finally {
    engine.db.exec("COMMIT");
  }
  // A bulk raw write bypasses `noteScopeWrite`, so the O(1) watermark is what
  // makes the new rows visible — and it must be (total_changes moved).
  return { engine, scopeId, hitId: hit.id, evidenceCount, relationCount, synonymCount };
}

describe("W5-A PPR hub fan-out bound", () => {
  test("buildEgoGraph stays inside its node/edge budgets in bounded time", async () => {
    const hub = await setupHub();
    const { engine, scopeId, hitId } = hub;
    try {
      const live = internals(engine);
      const evidenceMap = live.scopeLiveEvidenceMap(scopeId);
      const beliefMap = live.scopeLiveBeliefMap(scopeId);
      // The raw bulk insert is visible through the O(1) watermark alone.
      expect(evidenceMap.has(hitId)).toBe(true);
      expect(evidenceMap.size).toBeGreaterThanOrEqual(hub.evidenceCount);

      const startedAt = performance.now();
      const graph = live.buildEgoGraph(
        scopeId,
        [{ id: hitId, type: "evidence" }],
        new Map([[hitId, 1]]),
        evidenceMap as unknown as Map<string, unknown>,
        beliefMap as unknown as Map<string, unknown>,
        [{ id: "ent_hub", name: "Hub", normalized_name: "hub" }],
        [],
        new Map(),
        {
          synonymEdges: true,
          wave28: {
            subjectMentions: true,
            semanticGain: true,
            evidenceLinks: true,
          },
        },
      );
      const elapsed = performance.now() - startedAt;

      // Hard bounds of the ego-graph (unchanged by the fan-out).
      expect(graph.nodes.length).toBeLessThanOrEqual(450);
      expect(graph.edges.length).toBeLessThanOrEqual(1_600);
      // The 1,000+ link fan-out is budgeted, not materialized.
      expect(graph.nodes.length).toBeLessThan(450 + 1);
      // No relation star either: only what the walk could reach.
      expect(graph.nodes.filter((node) => node.type === "entity").length).toBeLessThanOrEqual(450);
      expect(elapsed).toBeLessThan(500);
      // The hub itself is part of the graph, and the seed stays visible.
      expect(graph.nodes.some((node) => node.id === "ent_hub")).toBe(true);
      expect(graph.nodes.some((node) => node.id === hitId)).toBe(true);
    } finally {
      engine.close();
    }
  });

  test("a full recall on the hub scope still surfaces the exact hit in bounded time", async () => {
    const hub = await setupHub();
    const { engine, scopeId, hitId } = hub;
    try {
      const startedAt = performance.now();
      const response = await engine.recall({
        scopeId,
        query: "W5A-HUBFAN-42 payment gateway incident",
        k: 8,
      });
      const elapsed = performance.now() - startedAt;
      expect(response.items.map((item) => item.id)).toContain(hitId);
      const phases = response.stats.phases as RecallPhaseStats | undefined;
      expect(typeof phases?.pprMs).toBe("number");
      expect(phases?.pprMs as number).toBeGreaterThanOrEqual(0);
      expect(phases?.pprMs as number).toBeLessThan(500);
      expect(elapsed).toBeLessThan(2_000);
    } finally {
      engine.close();
    }
  });
});

// ---------------------------------------------------------------------------
// 6 — zero new `CORTEX_*` env vars
// ---------------------------------------------------------------------------

describe("W5-A zero new CORTEX_* environment variables", () => {
  const FROZEN_CANONICAL_ENV = new Set<string>([
    "CORTEX_AUTO_ENRICH",
    "CORTEX_DECISION_MODEL",
    "CORTEX_EMBEDDING_API_KEY",
    "CORTEX_EMBEDDING_BASE_URL",
    "CORTEX_EMBEDDING_DIM",
    "CORTEX_EMBEDDING_MODEL",
    "CORTEX_EMBEDDING_MULTIMODAL",
    "CORTEX_EMBEDDING_ONNX_PRESET",
    "CORTEX_EMBED_CONCURRENCY",
    "CORTEX_INGEST_API_KEY",
    "CORTEX_INGEST_BASE_URL",
    "CORTEX_INGEST_CONCURRENCY",
    "CORTEX_INGEST_MODEL",
    "CORTEX_LLM_API_KEY",
    "CORTEX_LLM_BASE_URL",
    "CORTEX_RERANK_API_KEY",
    "CORTEX_RERANK_BASE_URL",
    "CORTEX_RERANK_MODEL",
  ]);
  const RETIRED_ENV_ALIASES = new Set<string>([
    "CORTEX_RERANK",
    "CORTEX_BUILDER_MODEL",
    "CORTEX_BUILDER_BASE_URL",
    "CORTEX_BUILDER_API_KEY",
    "CORTEX_ENRICH_CONCURRENCY",
    "CORTEX_DECISION_BASE_URL",
    "CORTEX_DECISION_API_KEY",
  ]);

  test("arch.env_budget stays inside the frozen inventory", () => {
    const modelConfigPath = join(import.meta.dir, "..", "..", "cli", "src", "model-config.ts");
    const source = readFileSync(modelConfigPath, "utf8");
    const matches = source.match(/\bCORTEX_[A-Z0-9_]+\b/g) ?? [];
    const uniqueRaw = [...new Set(matches)].sort();
    const names = uniqueRaw.filter((name) => !name.endsWith("_"));
    const budget = names.filter((name) => !RETIRED_ENV_ALIASES.has(name));
    expect(budget.length).toBeLessThanOrEqual(24);
    expect(budget.filter((name) => !FROZEN_CANONICAL_ENV.has(name))).toEqual([]);
  });

  test("none of the touched perf sources reads process.env", () => {
    const root = join(import.meta.dir, "..", "src");
    for (const file of ["gateway.ts", "enrichment-store.ts", "triple-index.ts", "engine.ts"]) {
      const source = readFileSync(join(root, file), "utf8");
      expect({ file, readsEnv: source.includes("process.env") }).toEqual({
        file,
        readsEnv: false,
      });
    }
  });
});
