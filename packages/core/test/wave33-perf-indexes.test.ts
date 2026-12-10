/**
 * Wave 33 — the three production-perf indexes (purely additive, no schema bump).
 *
 * Profiling the live corpus (68,863 chunks / 92,378 entities / 500,000
 * relations) found three hot lookups with no usable index:
 *
 *  1. `relations` only carried `(scope_id, from_entity_id)`, so the reverse
 *     incidence — `mergeEntityInto`'s retarget and the orphan-entity probe,
 *     both `WHERE scope_id = ? AND to_entity_id = ?` — scanned the whole table.
 *     `idx_relations_scope_to (scope_id, to_entity_id)` fixes it.
 *  2. `entity_links` only carried `(entity_id)` without the leading scope
 *     column, so scope-partitioned readers fell back to scanning. The
 *     `idx_entity_links_scope_entity (scope_id, entity_id)` covering index
 *     makes them O(1).
 *  3. `evidence` had no `(scope_id, source_uri, content_hash)` index, so
 *     connector incremental sync's per-document
 *     `GROUP BY content_hash` walked the whole scope instead of seeking to the
 *     single changed `source_uri`. `idx_evidence_scope_uri_hash` makes that a
 *     covering range seek whose trailing column also supplies the group order
 *     (no temp B-tree).
 *
 * The contracts proven here:
 *
 *  * A fresh `CortexEngine` creates all three indexes in `sqlite_master`.
 *  * Re-opening an existing pre-index database (the indexes dropped, rows
 *    already present) recreates all three from the idempotent
 *    `CREATE INDEX IF NOT EXISTS` — no schema version bump, no data loss.
 *  * `EXPLAIN QUERY PLAN` for each of the three hot statements names the
 *    intended index, and the evidence group-by needs no temp B-tree.
 */

import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { CortexEngine, openDatabase, type DatabaseHandle } from "../src/index.ts";

const NOW = 1_000;

const HOT_STATEMENTS: ReadonlyArray<{ name: string; sql: string; params: string[]; index: string }> =
  [
    {
      name: "relations reverse incidence (mergeEntityInto / orphan probe)",
      sql: "SELECT 1 FROM relations WHERE scope_id = ? AND to_entity_id = ? LIMIT 1",
      params: ["scope:perf", "ent_b"],
      index: "idx_relations_scope_to",
    },
    {
      name: "entity_links scope-partitioned lookup (orphan check)",
      sql: "SELECT 1 FROM entity_links WHERE scope_id = ? AND entity_id = ? LIMIT 1",
      params: ["scope:perf", "ent_b"],
      index: "idx_entity_links_scope_entity",
    },
    {
      name: "evidence per-source content-hash group (connector sync)",
      sql: "SELECT content_hash, COUNT(*) FROM evidence WHERE scope_id = ? AND source_uri = ? GROUP BY content_hash",
      params: ["scope:perf", "file:///doc.md"],
      index: "idx_evidence_scope_uri_hash",
    },
  ];

const INDEX_NAMES = HOT_STATEMENTS.map((statement) => statement.index);

function queryPlan(db: DatabaseHandle, sql: string, params: readonly string[]): string[] {
  const rows = db
    .prepare(`EXPLAIN QUERY PLAN ${sql}`)
    .all<{ detail: string }>(...params);
  return rows.map((row) => row.detail);
}

function indexRows(db: DatabaseHandle, names: readonly string[]): Array<{ name: string; sql: string }> {
  return db
    .prepare(
      `SELECT name, sql FROM sqlite_master
        WHERE type = 'index' AND name IN (${names.map(() => "?").join(", ")})
        ORDER BY name`,
    )
    .all<{ name: string; sql: string }>(...names);
}

/** Asserts that every hot statement plans through its intended index. */
function expectPlansUseIndexes(db: DatabaseHandle): void {
  for (const statement of HOT_STATEMENTS) {
    const plan = queryPlan(db, statement.sql, statement.params).join("\n");
    expect(plan).toContain(statement.index);
    expect(plan).not.toContain("SCAN ");
    expect(plan).not.toContain("TEMP B-TREE");
  }
}

describe("wave 33 perf indexes", () => {
  test("a fresh CortexEngine creates the three additive indexes", () => {
    const engine = new CortexEngine({ now: () => NOW });
    try {
      const rows = indexRows(engine.db, INDEX_NAMES);
      expect(rows.map((row) => row.name)).toEqual([...INDEX_NAMES].sort());
      // Exact column order matters: the leading scope column is what makes
      // each lookup a seek instead of a scan.
      expect(rows.find((row) => row.name === "idx_relations_scope_to")?.sql).toContain(
        "relations(scope_id, to_entity_id)",
      );
      expect(rows.find((row) => row.name === "idx_entity_links_scope_entity")?.sql).toContain(
        "entity_links(scope_id, entity_id)",
      );
      expect(rows.find((row) => row.name === "idx_evidence_scope_uri_hash")?.sql).toContain(
        "evidence(scope_id, source_uri, content_hash)",
      );

      expectPlansUseIndexes(engine.db);
    } finally {
      engine.close();
    }
  });

  test("reopening a pre-index database recreates all three indexes without touching rows", () => {
    const dir = mkdtempSync(join(tmpdir(), "cortex-w33-perf-"));
    const dbPath = join(dir, "cortex.sqlite");
    try {
      // Build a database the way a pre-33 deployment left it, then strip the
      // three indexes and plant rows that a rebuild must preserve.
      const first = new CortexEngine({ dbPath, now: () => NOW });
      try {
        for (const name of INDEX_NAMES) first.db.exec(`DROP INDEX ${name}`);
        first.db
          .prepare(
            `INSERT INTO relations (id, scope_id, from_entity_id, to_entity_id, predicate, created_at)
             VALUES (?, ?, ?, ?, ?, ?)`,
          )
          .run("rel_1", "scope:perf", "ent_a", "ent_b", "knows", NOW);
        first.db
          .prepare(
            `INSERT INTO entity_links (id, scope_id, subject_type, subject_id, entity_id, relation, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?)`,
          )
          .run("link_1", "scope:perf", "evidence", "ev_1", "ent_b", "mention", NOW);
      } finally {
        first.close();
      }

      // Sanity: the pre-index database really is missing the indexes, and the
      // reverse-incidence lookup that froze production scans instead of seeking.
      const preIndex = openDatabase(dbPath);
      try {
        expect(indexRows(preIndex, INDEX_NAMES)).toEqual([]);
        const relationsStatement = HOT_STATEMENTS[0]!;
        const plan = queryPlan(preIndex, relationsStatement.sql, relationsStatement.params).join(
          "\n",
        );
        // Pre-33 behaviour: no reverse-incidence index exists, so SQLite walks
        // every relation of the scope through the UNIQUE constraint index and
        // filters `to_entity_id` per row — the production freeze.
        expect(plan).not.toContain("idx_relations_scope_to");
        expect(plan).toContain("sqlite_autoindex_relations_2 (scope_id=?)");
      } finally {
        preIndex.close();
      }

      // Re-opening through the engine is the upgrade path: the additive
      // `CREATE INDEX IF NOT EXISTS` statements run on the existing file.
      const reopened = new CortexEngine({ dbPath, now: () => NOW });
      try {
        expect(indexRows(reopened.db, INDEX_NAMES).map((row) => row.name)).toEqual(
          [...INDEX_NAMES].sort(),
        );
        expectPlansUseIndexes(reopened.db);

        const relation = reopened.db
          .prepare("SELECT to_entity_id FROM relations WHERE id = ?")
          .get<{ to_entity_id: string }>("rel_1");
        expect(relation?.to_entity_id).toBe("ent_b");
        const link = reopened.db
          .prepare("SELECT entity_id FROM entity_links WHERE id = ?")
          .get<{ entity_id: string }>("link_1");
        expect(link?.entity_id).toBe("ent_b");
      } finally {
        reopened.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("the indexes stay idempotent across repeated engine opens", () => {
    const engine = new CortexEngine({ now: () => NOW });
    try {
      // Re-running the schema (and the enrichment schema) must not duplicate
      // or replace an index: every statement is CREATE INDEX IF NOT EXISTS.
      engine.writeGateway.initSchema();
      engine.writeGateway.initSchema();
      const rows = indexRows(engine.db, INDEX_NAMES);
      expect(rows.map((row) => row.name)).toEqual([...INDEX_NAMES].sort());
      expect(
        engine.db
          .prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'index' AND name = ?")
          .get<{ n: number }>("idx_relations_scope_to")?.n,
      ).toBe(1);
    } finally {
      engine.close();
    }
  });
});
