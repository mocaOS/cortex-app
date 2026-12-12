/**
 * Wave 7A — bounded contested-surface sibling survey & partial belief indexes.
 *
 * Profiling a large scope showed that `findContestedSiblingEvidence` hydrated
 * every belief derived from the visible anchors (a migrated hub can carry
 * thousands of derivation-linked relation beliefs) and then issued one SQL
 * query per distinct `claim_key`, without first applying the query-token gate.
 * It also answered the reverse-contradiction question with a full-scope
 * `metadata_json LIKE ?` scan, and the contested / opponent / evidence reads
 * fell into SQLite's `scope_id = ?` full-scope-scan trap.
 *
 * The contracts proven here:
 *
 *  * Two tiny partial indexes exist and the hot statements plan through them:
 *    `idx_beliefs_scope_contested`, `idx_beliefs_scope_contradicts`,
 *    `idx_beliefs_scope_claim_seq` (with `ORDER BY seq`, no temp B-tree),
 *    `idx_derivations_child`, and the `beliefs` / `evidence` primary keys.
 *  * Re-opening a database written before the indexes backfills them.
 *  * A mega-hub of thousands of distinct-claim-key beliefs on one anchor chunk
 *    still surfaces BOTH a genuine `contested` dispute and a reverse
 *    `contradictsBeliefIds` dispute, never runs a `metadata_json LIKE` query,
 *    issues at most `MAX_CONTESTED_CLAIM_KEYS` claim-key lookups, and keeps
 *    cross-scope rows out.
 *  * The query-token gate runs before the claim-key lookups, so only matching
 *    anchor claim keys cost a query.
 *  * Every `IN (...)` stays inside `SQL_IN_CHUNK`, so SQLite's variable limit
 *    can never be hit.
 *
 * Wave 8 — `entity_links` seek parity:
 *
 *  * No `entity_links` read issued by the survey carries `DISTINCT entity_id`
 *    or `ORDER BY entity_id`; both forced the scope-wide
 *    `idx_entity_links_scope_entity (scope_id=?)` walk, where the same rows
 *    seek `idx_entity_links_scope_subject (scope_id=? AND subject_id=?)`.
 *  * Step 2c reads the bounded contested + anchor belief set by `subject_id`
 *    instead of fanning out from the anchor entities, so a hub entity linked
 *    to thousands of undisputed beliefs is never traversed.
 *  * The engine's seed-entity lookups (`seedEntityIds`, the bridge seeds, the
 *    typed seed entities and the provenance seeds) keep the same dedupe /
 *    lexicographic order / cap in RAM on top of the same seek shape.
 */

import { describe, expect, test } from "bun:test";

import {
  MAX_ANCHOR_DERIVATION_ROWS,
  MAX_CONTESTED_CLAIM_KEYS,
  MAX_PARTIAL_INDEX_ROWS,
  SQL_IN_CHUNK,
  findContestedSiblingEvidence,
} from "../src/contested-surface.ts";
import { WriteGateway } from "../src/gateway.ts";
import { openDatabase, type DatabaseHandle, type SqlValue, type Statement } from "../src/sqlite.ts";

const SCOPE_ID = "scope:wave7-perf";
const OTHER_SCOPE_ID = "scope:wave7-perf-other";
const NOW = 70_000;

interface Fixture {
  db: DatabaseHandle;
  gateway: WriteGateway;
  scopeId: string;
  evidenceSeq: number;
  beliefSeq: number;
}

function setup(): Fixture {
  const db = openDatabase(":memory:");
  const gateway = new WriteGateway({ db, now: () => NOW });
  gateway.initSchema();
  insertScope(gateway, SCOPE_ID);
  return { db, gateway, scopeId: SCOPE_ID, evidenceSeq: 0, beliefSeq: 0 };
}

function insertScope(gateway: WriteGateway, scopeId: string): void {
  gateway.insertScope({
    id: scopeId,
    name: scopeId,
    kind: "private",
    minDistinctPrincipals: 1,
    minDistinctEvidenceRoots: 1,
    requireHumanApproval: false,
    createdAt: NOW,
    createdBy: "human:wave7",
  });
}

function addEvidence(
  fixture: Fixture,
  id: string,
  options: { scopeId?: string } = {},
): void {
  fixture.evidenceSeq += 1;
  fixture.gateway.insertEvidence(
    {
      id,
      scopeId: options.scopeId ?? fixture.scopeId,
      content: `evidence content for ${id}`,
      contentHash: `hash:${id}`,
      sourceUri: `doc://${id}`,
      sourceClass: "test",
      recordedBy: "human:wave7",
      assertedBy: "human:wave7",
      retrievedAt: NOW,
      recordedAt: NOW,
      status: "active",
      integrity: "verified_internal",
      embedderId: "test:fts-only",
      dim: 0,
      cryptoShred: false,
      signature: "sig",
      seq: fixture.evidenceSeq,
    },
    `evidence content for ${id}`,
  );
}

function addBelief(
  fixture: Fixture,
  input: {
    id: string;
    claimKey: string;
    normalizedContent: string;
    standing: "proposed" | "corroborated" | "accepted" | "contested" | "superseded" | "retracted";
    scopeId?: string;
    metadata?: Record<string, unknown>;
  },
): void {
  fixture.beliefSeq += 1;
  fixture.gateway.insertBelief({
    id: input.id,
    scopeId: input.scopeId ?? fixture.scopeId,
    kind: "fact",
    claimKey: input.claimKey,
    content: input.normalizedContent,
    contentHash: `hash:${input.id}`,
    normalizedContent: input.normalizedContent,
    normalizedClaim: input.claimKey.toLowerCase(),
    integrity: "verified_internal",
    standing: input.standing,
    authorPrincipalId: "human:wave7",
    ownerPrincipalId: "human:wave7",
    recordedAt: NOW,
    payloadHash: `payload:${input.id}`,
    signature: "sig",
    seq: fixture.beliefSeq,
    ...(input.metadata ? { metadata: input.metadata } : {}),
  });
}

function addDerivation(
  fixture: Fixture,
  beliefId: string,
  evidenceId: string,
  scopeId: string = fixture.scopeId,
): void {
  fixture.gateway.insertDerivation({
    childId: beliefId,
    parentType: "evidence",
    parentId: evidenceId,
    edgeStrength: "strict",
    scopeId,
    createdAt: NOW,
  });
}

/**
 * Bulk-seed `count` distinct-claim-key beliefs derived from one anchor chunk,
 * the shape a migrated hub produces. Raw inserts keep the test fast; every row
 * is still a real, live belief the read path must bound.
 */
function seedDistinctClaimHub(fixture: Fixture, anchorEvidenceId: string, count: number): void {
  const insertBelief = fixture.db.prepare(
    `INSERT INTO beliefs (
       id, scope_id, kind, claim_key, content, content_hash, normalized_content,
       normalized_claim, integrity, standing, author_principal_id,
       owner_principal_id, recorded_at, payload_hash, signature, seq
     ) VALUES (?, ?, 'fact', ?, ?, ?, ?, ?, 'verified_internal', 'proposed',
               'human:wave7', 'human:wave7', ?, ?, 'sig', ?)`,
  );
  const insertDerivation = fixture.db.prepare(
    `INSERT INTO derivations (child_id, parent_type, parent_id, edge_strength, scope_id, created_at)
     VALUES (?, 'evidence', ?, 'strict', ?, ?)`,
  );
  fixture.db.transaction(() => {
    for (let index = 0; index < count; index += 1) {
      const id = `b_hub_${index}`;
      const claimKey = `hub.relation.${index}`;
      const content = `relation belief ${index} reports value ${index}`;
      insertBelief.run(
        id,
        fixture.scopeId,
        claimKey,
        content,
        `hash:${id}`,
        content,
        claimKey,
        NOW,
        `payload:${id}`,
        100_000 + index,
      );
      insertDerivation.run(id, anchorEvidenceId, fixture.scopeId, NOW);
    }
  });
}

/**
 * Attach one belief to one entity (`entity_links.subject_type = 'belief'`).
 */
function addBeliefEntityLink(fixture: Fixture, beliefId: string, entityId: string): void {
  fixture.gateway.insertEntityLink({
    id: `link:${beliefId}:${entityId}`,
    scopeId: fixture.scopeId,
    subjectType: "belief",
    subjectId: beliefId,
    entityId,
    relation: "mentions",
    createdAt: NOW,
  });
}

/**
 * Bulk-link `count` ordinary beliefs to one shared entity — the hub shape a
 * heavily mentioned subject produces. Raw inserts keep the fixture cheap; the
 * survey must never read these links, because none of the beliefs is disputed.
 */
function seedEntityHub(fixture: Fixture, entityId: string, count: number): void {
  const insertBelief = fixture.db.prepare(
    `INSERT INTO beliefs (
       id, scope_id, kind, claim_key, content, content_hash, normalized_content,
       normalized_claim, integrity, standing, author_principal_id,
       owner_principal_id, recorded_at, payload_hash, signature, seq
     ) VALUES (?, ?, 'fact', ?, ?, ?, ?, ?, 'verified_internal', 'accepted',
               'human:wave7', 'human:wave7', ?, ?, 'sig', ?)`,
  );
  const insertLink = fixture.db.prepare(
    `INSERT INTO entity_links
       (id, scope_id, subject_type, subject_id, entity_id, relation, created_at)
     VALUES (?, ?, 'belief', ?, ?, 'mentions', ?)`,
  );
  fixture.db.transaction(() => {
    for (let index = 0; index < count; index += 1) {
      const id = `b_entity_hub_${index}`;
      const claimKey = `entity.hub.${index}`;
      const content = `hub belief ${index} reports an unrelated value`;
      insertBelief.run(
        id,
        fixture.scopeId,
        claimKey,
        content,
        `hash:${id}`,
        content,
        claimKey,
        NOW,
        `payload:${id}`,
        200_000 + index,
      );
      insertLink.run(`link:${id}:${entityId}`, fixture.scopeId, id, entityId, NOW);
    }
  });
}

interface QueryStats {
  statements: number;
  metadataLike: number;
  claimKeyLookups: number;
  beliefRowsRead: number;
  maxInParams: number;
  /** Every statement the survey prepared against `entity_links`. */
  entityLinkSql: string[];
  /** Rows those `entity_links` statements returned. */
  entityLinkRowsRead: number;
}

/**
 * Spy on `prepare` and record the statement shapes the function issues. The
 * red-proof asserts are about *which* statements run, not total wall time:
 * zero `metadata_json LIKE` probes, a bounded number of claim-key lookups.
 */
function instrument(db: DatabaseHandle): { db: DatabaseHandle; stats: QueryStats } {
  const stats: QueryStats = {
    statements: 0,
    metadataLike: 0,
    claimKeyLookups: 0,
    beliefRowsRead: 0,
    maxInParams: 0,
    entityLinkSql: [],
    entityLinkRowsRead: 0,
  };
  const wrapped: DatabaseHandle = {
    driver: db.driver,
    path: db.path,
    exec: (sql: string) => db.exec(sql),
    transaction: <T>(fn: () => T) => db.transaction(fn),
    close: () => db.close(),
    prepare: (sql: string): Statement => {
      stats.statements += 1;
      if (/metadata_json\s+LIKE/i.test(sql)) stats.metadataLike += 1;
      if (/claim_key\s*=\s*\?/.test(sql)) stats.claimKeyLookups += 1;
      const readsEntityLinks = /\bentity_links\b/i.test(sql);
      if (readsEntityLinks) stats.entityLinkSql.push(sql);
      const inGroups = [...sql.matchAll(/IN\s*\(([^)]*)\)/gi)];
      for (const match of inGroups) {
        const params = (match[1] ?? "").split(",").filter((part) => part.trim() === "?").length;
        stats.maxInParams = Math.max(stats.maxInParams, params);
      }
      const countsBeliefs = /\bFROM\s+beliefs\b/i.test(sql);
      const statement = db.prepare(sql);
      return {
        run: (...params: SqlValue[]) => statement.run(...params),
        get: <T = Record<string, unknown>>(...params: SqlValue[]) => statement.get<T>(...params),
        all: <T = Record<string, unknown>>(...params: SqlValue[]) => {
          const rows = statement.all<T>(...params);
          if (countsBeliefs) stats.beliefRowsRead += rows.length;
          if (readsEntityLinks) stats.entityLinkRowsRead += rows.length;
          return rows;
        },
        finalize: () => statement.finalize(),
      };
    },
  };
  return { db: wrapped, stats };
}

function queryPlan(db: DatabaseHandle, sql: string, params: readonly SqlValue[]): string[] {
  return db
    .prepare(`EXPLAIN QUERY PLAN ${sql}`)
    .all<{ detail: string }>(...params)
    .map((row) => row.detail);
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

const PARTIAL_INDEXES = ["idx_beliefs_scope_contested", "idx_beliefs_scope_contradicts"] as const;

describe("wave 7a partial belief indexes", () => {
  test("a fresh schema carries both contested-surface partial indexes", () => {
    const fixture = setup();
    try {
      const rows = indexRows(fixture.db, PARTIAL_INDEXES);
      expect(rows.map((row) => row.name)).toEqual([...PARTIAL_INDEXES].sort());
      const contested = rows.find((row) => row.name === "idx_beliefs_scope_contested")?.sql ?? "";
      expect(contested).toContain("beliefs(scope_id, id)");
      expect(contested).toContain("standing = 'contested'");
      expect(contested).toContain("expired_at IS NULL");
      const contradicts = rows.find((row) => row.name === "idx_beliefs_scope_contradicts")?.sql ?? "";
      expect(contradicts).toContain("beliefs(scope_id, id)");
      expect(contradicts).toContain("instr(metadata_json, 'contradictsBeliefIds') > 0");
      expect(contradicts).toContain("standing NOT IN ('retracted', 'superseded')");
    } finally {
      fixture.db.close();
    }
  });

  test("opening a pre-Wave-7 database backfills both indexes without touching rows", () => {
    const fixture = setup();
    try {
      addEvidence(fixture, "ev_anchor");
      addBelief(fixture, {
        id: "b_anchor",
        claimKey: "claim:token-price",
        normalizedContent: "the token price is 100",
        standing: "contested",
      });
      addDerivation(fixture, "b_anchor", "ev_anchor");

      for (const name of PARTIAL_INDEXES) fixture.db.exec(`DROP INDEX ${name}`);
      expect(indexRows(fixture.db, PARTIAL_INDEXES)).toEqual([]);

      // A new gateway on the same file build acts like reopening an older
      // database: the idempotent migration block recreates the indexes.
      const reopened = new WriteGateway({ db: fixture.db, now: () => NOW });
      reopened.initSchema();

      expect(indexRows(fixture.db, PARTIAL_INDEXES)).toHaveLength(PARTIAL_INDEXES.length);
      const count = fixture.db
        .prepare("SELECT COUNT(*) AS n FROM beliefs WHERE scope_id = ?")
        .get<{ n: number }>(SCOPE_ID);
      expect(count?.n).toBe(1);
      const plan = queryPlan(
        fixture.db,
        `SELECT id FROM beliefs
          WHERE scope_id = ? AND standing = 'contested' AND expired_at IS NULL
          ORDER BY id ASC LIMIT ?`,
        [SCOPE_ID, 5],
      ).join("\n");
      expect(plan).toContain("idx_beliefs_scope_contested");
    } finally {
      fixture.db.close();
    }
  });

  test("the bounded constants are the documented values", () => {
    expect(MAX_ANCHOR_DERIVATION_ROWS).toBe(512);
    expect(MAX_CONTESTED_CLAIM_KEYS).toBe(64);
    expect(MAX_PARTIAL_INDEX_ROWS).toBe(512);
    expect(SQL_IN_CHUNK).toBe(200);
  });
});

describe("wave 7a — EXPLAIN QUERY PLAN proofs", () => {
  test("contested and contradicts discovery seek the partial indexes", () => {
    const fixture = setup();
    try {
      const contestedPlan = queryPlan(
        fixture.db,
        `SELECT id, claim_key, normalized_content, standing, metadata_json
           FROM beliefs
          WHERE scope_id = ?
            AND standing = 'contested'
            AND expired_at IS NULL
          ORDER BY id ASC
          LIMIT ?`,
        [SCOPE_ID, MAX_PARTIAL_INDEX_ROWS],
      ).join("\n");
      expect(contestedPlan).toContain("idx_beliefs_scope_contested");
      expect(contestedPlan).not.toContain("SCAN ");

      const contradictsPlan = queryPlan(
        fixture.db,
        `SELECT id, claim_key, normalized_content, standing, metadata_json
           FROM beliefs
          WHERE scope_id = ?
            AND metadata_json IS NOT NULL
            AND instr(metadata_json, 'contradictsBeliefIds') > 0
            AND standing NOT IN ('retracted', 'superseded')
            AND expired_at IS NULL
          ORDER BY id ASC
          LIMIT ?`,
        [SCOPE_ID, MAX_PARTIAL_INDEX_ROWS],
      ).join("\n");
      expect(contradictsPlan).toContain("idx_beliefs_scope_contradicts");
      expect(contradictsPlan).not.toContain("SCAN ");
    } finally {
      fixture.db.close();
    }
  });

  test("same-claim cluster order is index-served with no temp B-tree", () => {
    const fixture = setup();
    try {
      const plan = queryPlan(
        fixture.db,
        `SELECT id, claim_key, normalized_content, standing, metadata_json
           FROM beliefs
          WHERE scope_id = ?
            AND claim_key = ?
            AND standing NOT IN ('retracted', 'superseded')
            AND expired_at IS NULL
          ORDER BY seq ASC
          LIMIT 5`,
        [SCOPE_ID, "claim:token-price"],
      ).join("\n");
      expect(plan).toContain("idx_beliefs_scope_claim_seq");
      expect(plan).not.toContain("TEMP B-TREE");
      expect(plan).not.toContain("SCAN ");
    } finally {
      fixture.db.close();
    }
  });

  test("opponent derivations, evidence state and belief hydration are seeks", () => {
    const fixture = setup();
    try {
      const opponentPlan = queryPlan(
        fixture.db,
        `SELECT child_id AS belief_id, parent_id AS evidence_id, scope_id, parent_type
           FROM derivations
          WHERE child_id IN (?, ?)`,
        ["b_a", "b_b"],
      ).join("\n");
      expect(opponentPlan).toContain("idx_derivations_child");
      expect(opponentPlan).not.toContain("SCAN ");

      const evidencePlan = queryPlan(
        fixture.db,
        "SELECT id, scope_id, status, expired_at FROM evidence WHERE id IN (?, ?)",
        ["ev_a", "ev_b"],
      ).join("\n");
      expect(evidencePlan).toContain("sqlite_autoindex_evidence_1");
      expect(evidencePlan).not.toContain("SCAN ");

      const beliefPlan = queryPlan(
        fixture.db,
        `SELECT id, scope_id, claim_key, normalized_content, standing, expired_at, metadata_json
           FROM beliefs
          WHERE id IN (?, ?)`,
        ["b_a", "b_b"],
      ).join("\n");
      expect(beliefPlan).toContain("sqlite_autoindex_beliefs_1");
      expect(beliefPlan).not.toContain("SCAN ");
    } finally {
      fixture.db.close();
    }
  });
});

describe("wave 7a — bounded contested-surface red-proof", () => {
  test("a distinct-claim mega-hub cannot hide an explicit or reverse dispute", () => {
    const fixture = setup();
    try {
      insertScope(fixture.gateway, OTHER_SCOPE_ID);
      addEvidence(fixture, "ev_hub");
      addEvidence(fixture, "ev_explicit");
      addEvidence(fixture, "ev_reverse");
      addEvidence(fixture, "ev_cross_sibling", { scopeId: OTHER_SCOPE_ID });

      // The migrated-hub shape: thousands of normal beliefs on one chunk.
      seedDistinctClaimHub(fixture, "ev_hub", 4_000);

      // (a) A genuine contested same-claim dispute on the same chunk.
      addBelief(fixture, {
        id: "b_hub_explicit",
        claimKey: "hub.claim.shared",
        normalizedContent: "the shared claim is 100",
        standing: "contested",
      });
      addBelief(fixture, {
        id: "b_hub_explicit_rival",
        claimKey: "hub.claim.shared",
        normalizedContent: "the shared claim is 200",
        standing: "proposed",
      });
      addDerivation(fixture, "b_hub_explicit", "ev_hub");
      addDerivation(fixture, "b_hub_explicit_rival", "ev_explicit");

      // (b) A reverse contradictsBeliefIds dispute pointing at the contested
      // anchor belief from an unrelated claim key.
      addBelief(fixture, {
        id: "b_reverse_referrer",
        claimKey: "hub.other.claim",
        normalizedContent: "the other claim is the real cause",
        standing: "accepted",
        metadata: { contradictsBeliefIds: ["b_hub_explicit"] },
      });
      addDerivation(fixture, "b_reverse_referrer", "ev_reverse");

      // (c) Cross-scope row that references the same anchor evidence and claim
      // key, with a stale visible sibling: scope guards must drop it.
      addBelief(fixture, {
        id: "b_cross_anchor",
        claimKey: "hub.claim.shared",
        normalizedContent: "the shared claim is 300",
        standing: "contested",
        scopeId: OTHER_SCOPE_ID,
      });
      addBelief(fixture, {
        id: "b_cross_rival",
        claimKey: "hub.claim.shared",
        normalizedContent: "the shared claim is 400",
        standing: "proposed",
        scopeId: OTHER_SCOPE_ID,
      });
      addDerivation(fixture, "b_cross_anchor", "ev_hub", OTHER_SCOPE_ID);
      addDerivation(fixture, "b_cross_rival", "ev_cross_sibling", OTHER_SCOPE_ID);

      const visible = new Set(["ev_hub", "ev_explicit", "ev_reverse", "ev_cross_sibling"]);
      const { db: instrumented, stats } = instrument(fixture.db);
      const map = findContestedSiblingEvidence(instrumented, fixture.scopeId, ["ev_hub"], visible);

      // Both governed disputes survive the hub, and cross-scope evidence does not.
      expect(map.get("ev_hub")).toEqual(["ev_explicit", "ev_reverse"]);
      expect([...map.values()].flat()).not.toContain("ev_cross_sibling");
      expect(map.size).toBe(1);

      // Zero full-scope metadata scans; claim-key lookups bounded by the cap.
      expect(stats.metadataLike).toBe(0);
      // 4,000 distinct claim keys would be 4,000 queries before Wave 7A.
      expect(stats.claimKeyLookups).toBe(MAX_CONTESTED_CLAIM_KEYS);
      // Every IN (...) clause stayed inside the safe chunk size.
      expect(stats.maxInParams).toBeLessThanOrEqual(SQL_IN_CHUNK);
    } finally {
      fixture.db.close();
    }
  });

  test("the query-token gate filters anchor claim keys before any lookup", () => {
    const fixture = setup();
    try {
      addEvidence(fixture, "ev_query");
      addEvidence(fixture, "ev_query_sibling");

      for (let index = 0; index < 20; index += 1) {
        addBelief(fixture, {
          id: `b_query_filler_${index}`,
          claimKey: `filler.topic.${index}`,
          normalizedContent: `filler topic ${index} says nothing relevant`,
          standing: "proposed",
        });
        addDerivation(fixture, `b_query_filler_${index}`, "ev_query");
      }
      addBelief(fixture, {
        id: "b_query_match",
        claimKey: "acme#pricing",
        normalizedContent: "acme pricing is 10 per seat",
        standing: "proposed",
      });
      addBelief(fixture, {
        id: "b_query_rival",
        claimKey: "acme#pricing",
        normalizedContent: "acme pricing is 20 per seat",
        standing: "proposed",
      });
      addDerivation(fixture, "b_query_match", "ev_query");
      addDerivation(fixture, "b_query_rival", "ev_query_sibling");

      const visible = new Set(["ev_query", "ev_query_sibling"]);
      const { db: instrumented, stats } = instrument(fixture.db);
      const map = findContestedSiblingEvidence(
        instrumented,
        fixture.scopeId,
        ["ev_query"],
        visible,
        { queryTokens: ["pricing"] },
      );

      expect(map.get("ev_query")).toEqual(["ev_query_sibling"]);
      // 20 non-matching claim keys cost zero lookups; only the match queries.
      expect(stats.claimKeyLookups).toBe(1);
      expect(stats.metadataLike).toBe(0);
    } finally {
      fixture.db.close();
    }
  });

  test("large opponent sets are chunked below SQLite's variable limit", () => {
    const fixture = setup();
    try {
      addEvidence(fixture, "ev_chunk_anchor");
      addBelief(fixture, {
        id: "b_chunk_anchor",
        claimKey: "chunk.claim",
        normalizedContent: "the chunked claim is the root cause",
        standing: "accepted",
      });
      addDerivation(fixture, "b_chunk_anchor", "ev_chunk_anchor");

      const opponentCount = SQL_IN_CHUNK + 50;
      const contradicts: string[] = [];
      const expectedSiblings: string[] = [];
      for (let index = 0; index < opponentCount; index += 1) {
        const beliefId = `b_chunk_opponent_${index}`;
        const evidenceId = `ev_chunk_opponent_${index}`;
        contradicts.push(beliefId);
        expectedSiblings.push(evidenceId);
        addEvidence(fixture, evidenceId);
        addBelief(fixture, {
          id: beliefId,
          claimKey: `chunk.opponent.${index}`,
          normalizedContent: `opponent ${index} says something else`,
          standing: "accepted",
        });
        addDerivation(fixture, beliefId, evidenceId);
      }
      // The explicit references are what make the opponent set large; they are
      // written by updating the anchor's metadata, exactly as the if-match
      // path stores them.
      fixture.db
        .prepare("UPDATE beliefs SET metadata_json = ? WHERE id = ?")
        .run(JSON.stringify({ contradictsBeliefIds: contradicts }), "b_chunk_anchor");

      const visible = new Set(["ev_chunk_anchor", ...expectedSiblings]);
      const { db: instrumented, stats } = instrument(fixture.db);
      const map = findContestedSiblingEvidence(
        instrumented,
        fixture.scopeId,
        ["ev_chunk_anchor"],
        visible,
      );

      expect(map.get("ev_chunk_anchor")).toEqual([...expectedSiblings].sort());
      expect(stats.maxInParams).toBeLessThanOrEqual(SQL_IN_CHUNK);
      expect(stats.metadataLike).toBe(0);
    } finally {
      fixture.db.close();
    }
  });
});

describe("wave 8 — entity_links seek parity", () => {
  test("every emitted entity_links read seeks (scope_id, subject_id) with no DISTINCT or entity order", () => {
    const fixture = setup();
    try {
      addEvidence(fixture, "ev_anchor");
      addEvidence(fixture, "ev_sibling");
      // Distinct claim-key prefixes, so the cross-attribute family can only be
      // built from the shared belief-level entity link.
      addBelief(fixture, {
        id: "b_anchor",
        claimKey: "acme#revenue",
        normalizedContent: "acme revenue is 100",
        standing: "contested",
      });
      addBelief(fixture, {
        id: "b_sibling",
        claimKey: "globex#headcount",
        normalizedContent: "globex headcount is 200",
        standing: "contested",
      });
      addDerivation(fixture, "b_anchor", "ev_anchor");
      addDerivation(fixture, "b_sibling", "ev_sibling");
      addBeliefEntityLink(fixture, "b_anchor", "ent_shared");
      addBeliefEntityLink(fixture, "b_sibling", "ent_shared");

      const visible = new Set(["ev_anchor", "ev_sibling"]);
      const { db: instrumented, stats } = instrument(fixture.db);
      const map = findContestedSiblingEvidence(instrumented, fixture.scopeId, ["ev_anchor"], visible);

      expect(map.get("ev_anchor")).toEqual(["ev_sibling"]);
      expect(stats.entityLinkSql.length).toBeGreaterThan(0);
      for (const sql of stats.entityLinkSql) {
        // A `DISTINCT entity_id` (or an `ORDER BY entity_id`) makes SQLite
        // answer through the scope-wide `(scope_id, entity_id)` index.
        expect(sql).not.toMatch(/\bDISTINCT\b/i);
        expect(sql).not.toMatch(/ORDER\s+BY\s+entity_id/i);
        const params = Array.from(
          { length: (sql.match(/\?/g) ?? []).length },
          (): SqlValue => null,
        );
        const plan = queryPlan(fixture.db, sql, params).join("\n");
        expect(plan).toContain("idx_entity_links_scope_subject (scope_id=? AND subject_id=?)");
        expect(plan).not.toContain("idx_entity_links_scope_entity");
        expect(plan).not.toMatch(/SCAN entity_links/);
      }
    } finally {
      fixture.db.close();
    }
  });

  test("a hub entity carrying thousands of ordinary beliefs is never fanned out", () => {
    const fixture = setup();
    try {
      addEvidence(fixture, "ev_anchor");
      addEvidence(fixture, "ev_sibling");
      addBelief(fixture, {
        id: "b_anchor",
        claimKey: "acme#revenue",
        normalizedContent: "acme revenue is 100",
        standing: "contested",
      });
      addBelief(fixture, {
        id: "b_sibling",
        claimKey: "globex#headcount",
        normalizedContent: "globex headcount is 200",
        standing: "contested",
      });
      addDerivation(fixture, "b_anchor", "ev_anchor");
      addDerivation(fixture, "b_sibling", "ev_sibling");
      addBeliefEntityLink(fixture, "b_anchor", "ent_hub");
      addBeliefEntityLink(fixture, "b_sibling", "ent_hub");

      // The hub itself: thousands of undisputed beliefs pointing at the same
      // entity. Walking outward from `ent_hub` would read every one of them.
      const hubSize = 2_000;
      seedEntityHub(fixture, "ent_hub", hubSize);

      const visible = new Set(["ev_anchor", "ev_sibling"]);
      const { db: instrumented, stats } = instrument(fixture.db);
      const map = findContestedSiblingEvidence(instrumented, fixture.scopeId, ["ev_anchor"], visible);

      // The contested sibling is still found through the shared entity …
      expect(map.get("ev_anchor")).toEqual(["ev_sibling"]);
      expect(map.size).toBe(1);
      // … while only the inspected beliefs' own links are read, never the hub.
      expect(stats.entityLinkRowsRead).toBeLessThanOrEqual(4);
      expect(stats.entityLinkRowsRead).toBeLessThan(hubSize);
    } finally {
      fixture.db.close();
    }
  });

  test("the engine seed lookups seek (scope_id, subject_id) once DISTINCT and entity order are dropped", () => {
    const fixture = setup();
    try {
      const evidenceSeeds = [SCOPE_ID, "ev_a", "ev_b"];
      const distinctShape = `SELECT DISTINCT entity_id FROM entity_links
          WHERE scope_id = ? AND subject_type = 'evidence'
            AND subject_id IN (?, ?)
          ORDER BY entity_id ASC
          LIMIT 160`;
      const distinctPlan = queryPlan(fixture.db, distinctShape, evidenceSeeds).join("\n");
      // Red proof: the legacy shape walks the whole scope's links.
      expect(distinctPlan).toContain("idx_entity_links_scope_entity (scope_id=?)");
      expect(distinctPlan).not.toContain("idx_entity_links_scope_subject");

      const seekShape = `SELECT entity_id FROM entity_links
          WHERE scope_id = ? AND subject_type = 'evidence'
            AND subject_id IN (?, ?)`;
      const seekPlan = queryPlan(fixture.db, seekShape, evidenceSeeds).join("\n");
      expect(seekPlan).toContain("idx_entity_links_scope_subject (scope_id=? AND subject_id=?)");
      expect(seekPlan).not.toContain("idx_entity_links_scope_entity");
      expect(seekPlan).toContain("SEARCH");
      expect(seekPlan).not.toMatch(/SCAN entity_links/);

      // The typed-entity join shape answers the same way: the join back into
      // `entities` by primary key never turns the `entity_links` leg into a
      // scope walk.
      const joinedDistinctShape = `SELECT DISTINCT el.entity_id AS entity_id
          FROM entity_links el
          JOIN entities e ON e.id = el.entity_id AND e.scope_id = el.scope_id
         WHERE el.scope_id = ?
           AND el.subject_type = 'evidence'
           AND e.kind != 'auto'
           AND el.subject_id IN (?, ?)
         ORDER BY el.entity_id ASC
         LIMIT 160`;
      const joinedDistinctPlan = queryPlan(fixture.db, joinedDistinctShape, evidenceSeeds).join("\n");
      expect(joinedDistinctPlan).toContain("idx_entity_links_scope_entity (scope_id=?)");
      expect(joinedDistinctPlan).not.toContain("idx_entity_links_scope_subject");

      const joinedSeekShape = `SELECT el.entity_id AS entity_id
          FROM entity_links el
          JOIN entities e ON e.id = el.entity_id AND e.scope_id = el.scope_id
         WHERE el.scope_id = ?
           AND el.subject_type = 'evidence'
           AND e.kind != 'auto'
           AND el.subject_id IN (?, ?)`;
      const joinedSeekPlan = queryPlan(fixture.db, joinedSeekShape, evidenceSeeds).join("\n");
      expect(joinedSeekPlan).toContain("idx_entity_links_scope_subject (scope_id=? AND subject_id=?)");
      expect(joinedSeekPlan).not.toContain("idx_entity_links_scope_entity");
      expect(joinedSeekPlan).toContain("SEARCH");

      // Belief-subject twice: the survey's own link read and the old anchor
      // entity fanout, which is what the hub test above bounds in rows.
      const beliefSeekShape = `SELECT subject_id AS belief_id, entity_id FROM entity_links
          WHERE scope_id = ? AND subject_type = 'belief'
            AND subject_id IN (?, ?)`;
      const beliefSeekPlan = queryPlan(fixture.db, beliefSeekShape, evidenceSeeds).join("\n");
      expect(beliefSeekPlan).toContain("idx_entity_links_scope_subject (scope_id=? AND subject_id=?)");
      expect(beliefSeekPlan).not.toContain("idx_entity_links_scope_entity");

      // Source guard: no hot-path subject-keyed `entity_links` read in engine.ts
      // or contested-surface.ts may reintroduce `SELECT DISTINCT ... entity_id`.
      const coreSrcDir = new URL("../src/", import.meta.url);
      for (const file of ["engine.ts", "contested-surface.ts"]) {
        const src = require("node:fs").readFileSync(new URL(file, coreSrcDir), "utf8") as string;
        expect(src).not.toMatch(/SELECT\s+DISTINCT\s+(?:\w+\.)?entity_id\b[\s\S]{0,120}\bFROM\s+entity_links\b/i);
      }
    } finally {
      fixture.db.close();
    }
  });
});
