/**
 * Parity, multi-scope and hub-export conformance for the Postgres hub adapter.
 *
 * Hermetic: every test drives a strict recording `PgQueryable` (plus a real
 * in-memory SQLite target for the export round trip), so no Postgres server is
 * required. Each assertion is paired with a negative control where the gate
 * demands one (`hub.export_roundtrip`, `hub.scope_predicate`,
 * `adapter.vector_shortlist_parity`, `adapter.deletion_13` step 9).
 */

import { describe, expect, test } from "bun:test";

import { CortexError, canonicalize, openDatabase, sha256Hex } from "@mocaos/cortex-core";

import {
  ADDITIVE_DERIVED_TABLES,
  DEFAULT_EMBEDDING_DIM,
  DEFAULT_FORGET_STATEMENT_TIMEOUT_MS,
  LOGICAL_EXPORT_SCHEMA_VERSION,
  POSTGRES_SCHEMA_SQL,
  PostgresHubAdapter,
  createSqliteLogicalTarget,
  importScopeIntoSqlite,
  logicalRecordsDigest,
  logicalSnapshotRecords,
  postgresMigrationStatements,
  toPgTextArrayLiteral,
  verifyLogicalDigest,
  type PgQueryable,
  type PgQueryResult,
  type PgRow,
  type ScopeLogicalSnapshot,
} from "../src/index.ts";

const SCOPE = "org:parity-marker-a8";
const SCOPE_B = "org:parity-marker-b8";
const EMBEDDER = "embedder-marker-a8";
const QUERY = "Reisekostenrichtlinie-marker-a8";
const EV1 = "ev_marker_a8_1";
const EV2 = "ev_marker_a8_2";

interface RecordedCall {
  sql: string;
  params: readonly unknown[];
}

interface Handler {
  matches: (sql: string) => boolean;
  rows: PgRow[];
  rowCount?: number;
}

class RecordingPg implements PgQueryable {
  calls: RecordedCall[] = [];
  transactions = 0;
  private handlers: Handler[] = [];

  query(sql: string, params: readonly unknown[] = []): PgQueryResult {
    this.calls.push({ sql, params });
    const handler = this.handlers.find((candidate) => candidate.matches(sql));
    const rows = handler ? handler.rows : [];
    return { rows, rowCount: handler?.rowCount ?? rows.length };
  }

  transaction<T>(fn: (tx: PgQueryable) => T | Promise<T>): T | Promise<T> {
    this.transactions += 1;
    return fn(this);
  }

  on(fragment: string, rows: PgRow[], rowCount?: number): this {
    this.handlers.push({ matches: (sql) => sql.includes(fragment), rows, rowCount });
    return this;
  }
}

function assertParameterized(call: RecordedCall): void {
  expect(call.sql).not.toContain("?");
  const placeholders = [...call.sql.matchAll(/\$(\d+)/g)].map((match) => Number(match[1]));
  const max = placeholders.length === 0 ? 0 : Math.max(...placeholders);
  expect(max).toBe(call.params.length);
}

function assertNoInterpolation(call: RecordedCall, markers: readonly string[]): void {
  for (const marker of markers) {
    expect(call.sql).not.toContain(marker);
  }
}

async function expectInvalidRequest(fn: () => unknown): Promise<CortexError> {
  let caught: unknown;
  try {
    await fn();
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(CortexError);
  const error = caught as CortexError;
  expect(error.code).toBe("invalid_request");
  return error;
}

// ---------------------------------------------------------------------------
// Schema parity: every additive Wave 27-38 table and every required index
// ---------------------------------------------------------------------------

const REQUIRED_ADDITIVE_INDEXES = [
  "idx_enrichment_state_scope",
  "idx_enrichment_state_status",
  "idx_evidence_context_scope",
  "idx_evidence_context_scan",
  "idx_entity_vectors_scope",
  "idx_entity_vectors_scan",
  "idx_triple_vectors_scope",
  "idx_synonym_edges_a",
  "idx_synonym_edges_b",
  "idx_synonym_edges_a_cos",
  "idx_synonym_edges_b_cos",
  "idx_community_summaries_scope",
  "idx_community_summary_vectors_scope",
  "idx_join_key_mentions_scope_key",
  "idx_join_key_mentions_scope_evidence",
  "idx_entity_aliases_scope_entity",
  "idx_subject_mentions_scope_entity",
  "idx_subject_mentions_scope_evidence",
  "idx_subject_mentions_entity_order_v2",
  "idx_semantic_gain_src",
  "idx_semantic_gain_dst",
  "idx_semantic_gain_src_gain",
  "idx_semantic_gain_dst_gain",
  "idx_evidence_links_src",
  "idx_evidence_links_dst",
  "idx_evidence_links_entity",
  "idx_claim_facets_scope_subject",
  "idx_claim_facets_scope_evidence",
  "idx_traversal_traces_scope_created",
  "idx_traversal_traces_beyond",
  "idx_entity_degrees_rank",
  "import_checkpoints_scope_idx",
] as const;

describe("schema: full v2 additive parity", () => {
  test("all 16 additive tables are created exactly once, idempotently", () => {
    expect(ADDITIVE_DERIVED_TABLES).toHaveLength(16);
    const statements = postgresMigrationStatements();
    for (const table of ADDITIVE_DERIVED_TABLES) {
      const creates = statements.filter((statement) =>
        statement.includes(`CREATE TABLE IF NOT EXISTS ${table} (`),
      );
      expect(creates).toHaveLength(1);
    }
    // Nothing in the DDL may be non-idempotent.
    expect(POSTGRES_SCHEMA_SQL).not.toMatch(/CREATE TABLE (?!IF NOT EXISTS)/);
    expect(POSTGRES_SCHEMA_SQL).not.toMatch(/CREATE INDEX (?!IF NOT EXISTS)/);
    expect(POSTGRES_SCHEMA_SQL).not.toContain("DO UPDATE");
    expect(POSTGRES_SCHEMA_SQL).not.toContain("gen_random_uuid");
  });

  test("every required additive index exists and leads with scope_id", () => {
    const statements = postgresMigrationStatements();
    for (const index of REQUIRED_ADDITIVE_INDEXES) {
      const created = statements.find((statement) =>
        statement.includes(`CREATE INDEX IF NOT EXISTS ${index}`),
      );
      expect(created).toBeDefined();
      if (index === "idx_traversal_traces_beyond") {
        // The /health reason-code count is deliberately a global indexed flag
        // (one scope's beyond-reachability is not a scope predicate).
        expect(created).toContain("ON traversal_traces(beyond_reachability)");
        continue;
      }
      // Scope is the leading column (a single-column scope index has no
      // trailing comma, so assert the prefix rather than a composite tuple).
      expect(created).toContain("(scope_id");
    }
  });

  test("entity aliases keep the global entity index and a scope-first seek", () => {
    expect(POSTGRES_SCHEMA_SQL).toContain(
      "CREATE INDEX IF NOT EXISTS idx_entity_aliases_entity ON entity_aliases(entity_id)",
    );
    expect(POSTGRES_SCHEMA_SQL).toContain(
      "CREATE INDEX IF NOT EXISTS idx_entity_aliases_scope_entity\n  ON entity_aliases(scope_id, entity_id)",
    );
  });

  test("traversal traces carry the indexed beyond_reachability flag", () => {
    expect(POSTGRES_SCHEMA_SQL).toContain("beyond_reachability integer NOT NULL DEFAULT 0");
    expect(POSTGRES_SCHEMA_SQL).toContain(
      "CREATE INDEX IF NOT EXISTS idx_traversal_traces_beyond",
    );
    expect(POSTGRES_SCHEMA_SQL).toContain("evidence_ids_json text NOT NULL");
  });

  test("enrichment state carries status and its scope-first status index", () => {
    expect(POSTGRES_SCHEMA_SQL).toContain("status text NOT NULL DEFAULT 'enriched'");
    expect(POSTGRES_SCHEMA_SQL).toContain(
      "CREATE INDEX IF NOT EXISTS idx_enrichment_state_status\n  ON enrichment_state(scope_id, status)",
    );
  });

  test("Wave 7 partial dispute indexes mirror the SQLite predicates", () => {
    const contested = postgresMigrationStatements().find((statement) =>
      statement.includes("idx_beliefs_scope_contested"),
    );
    expect(contested).toContain("ON beliefs(scope_id, belief_id)");
    expect(contested).toContain("WHERE standing = 'contested' AND expired_at IS NULL");

    const contradicts = postgresMigrationStatements().find((statement) =>
      statement.includes("idx_beliefs_scope_contradicts"),
    );
    expect(contradicts).toContain("metadata_json IS NOT NULL");
    expect(contradicts).toContain("strpos(metadata_json, 'contradictsBeliefIds') > 0");
    expect(contradicts).toContain("standing NOT IN ('retracted', 'superseded')");
    expect(contradicts).toContain("expired_at IS NULL");
  });

  test("Wave 4 covering belief indexes carry seq after the lookups", () => {
    expect(POSTGRES_SCHEMA_SQL).toContain(
      "CREATE INDEX IF NOT EXISTS idx_beliefs_scope_claim_seq ON beliefs(scope_id, claim_key, seq)",
    );
    expect(POSTGRES_SCHEMA_SQL).toContain(
      "CREATE INDEX IF NOT EXISTS idx_beliefs_scope_normclaim_seq\n  ON beliefs(scope_id, normalized_claim, seq)",
    );
  });
});

// ---------------------------------------------------------------------------
// forget(): one scope-locked transaction, parameterised DELETEs everywhere
// ---------------------------------------------------------------------------

const EXPECTED_SCRUB_TABLES = [
  "enrichment_state",
  "evidence_context",
  "subject_mentions",
  "join_key_mentions",
  "claim_facets",
  "semantic_gain_edges",
  "evidence_links",
  "traversal_traces",
  "triple_vectors",
  "vectors",
  "community_summary_vectors",
  "community_summaries",
  "entity_aliases",
  "entity_links",
  "derivations",
] as const;

function deletedTable(sql: string): string | undefined {
  return /DELETE FROM ([a-z_]+)/.exec(sql)?.[1];
}

describe("forget(): atomic derived scrub", () => {
  test("takes the advisory lock then scrubs every derived table once", async () => {
    const db = new RecordingPg();
    const adapter = new PostgresHubAdapter(db);
    const result = await adapter.forget({ scopeId: SCOPE, evidenceIds: [EV1, EV2, EV1] });

    expect(db.transactions).toBe(1);
    expect(db.calls).toHaveLength(2 + EXPECTED_SCRUB_TABLES.length);
    const [lock, timeout, ...deletes] = db.calls;

    expect(lock?.sql).toContain("pg_advisory_xact_lock(hashtext($1))");
    expect(lock?.params).toEqual([SCOPE]);
    expect(timeout?.sql).toContain("set_config('statement_timeout', $1, true)");
    expect(timeout?.params).toEqual([String(DEFAULT_FORGET_STATEMENT_TIMEOUT_MS)]);

    expect(result.advisoryLocked).toBe(true);
    expect(result.scopeId).toBe(SCOPE);
    expect(result.evidenceIds).toEqual([EV1, EV2]);
    expect(deletes.map((call) => deletedTable(call.sql))).toEqual([
      ...EXPECTED_SCRUB_TABLES,
    ]);

    for (const call of deletes) {
      assertParameterized(call);
      assertNoInterpolation(call, [SCOPE, EV1, EV2]);
      expect(call.params[0]).toBe(SCOPE);
      expect(call.params[1]).toEqual([EV1, EV2]);
      expect(call.sql).toContain("scope_id = $1");
      expect(call.sql).toContain("ANY($2::text[])");
    }

    // The evidence-only arms must be provably bound to evidence rows.
    const byTable = new Map(deletes.map((call) => [deletedTable(call.sql), call.sql]));
    expect(byTable.get("vectors")).toContain("owner_type = 'evidence' AND owner_id = ANY");
    expect(byTable.get("entity_links")).toContain("subject_type = 'evidence' AND subject_id = ANY");
    expect(byTable.get("derivations")).toContain("parent_type = 'evidence' AND parent_id = ANY");
    expect(byTable.get("semantic_gain_edges")).toContain("src_evidence_id = ANY");
    expect(byTable.get("semantic_gain_edges")).toContain("dst_evidence_id = ANY");
    expect(byTable.get("traversal_traces")).toContain("jsonb_array_elements_text");
    expect(byTable.get("triple_vectors")).toContain("jsonb_array_elements_text");
    expect(byTable.get("join_key_mentions")).toContain("evidence_id = ANY");
    expect(byTable.get("community_summaries")).toContain("jsonb_array_elements_text");
    expect(byTable.get("community_summary_vectors")).toContain("community_summaries");
    expect(byTable.get("entity_aliases")).toContain("NOT EXISTS");
    expect(byTable.get("entity_aliases")).toContain("subject_id = ANY");
  });

  test("honours an explicit statement_timeout and rejects junk", async () => {
    const db = new RecordingPg();
    const adapter = new PostgresHubAdapter(db);
    await adapter.forget({ scopeId: SCOPE, evidenceIds: [EV1], statementTimeoutMs: 5_000 });
    expect(db.calls[1]?.params).toEqual(["5000"]);
    await expect(
      adapter.forget({ scopeId: SCOPE, evidenceIds: [EV1], statementTimeoutMs: 0 }),
    ).rejects.toBeInstanceOf(CortexError);
  });

  test("reports per-table deletion counts from the driver", async () => {
    const db = new RecordingPg().on("DELETE FROM subject_mentions", [], 2);
    const adapter = new PostgresHubAdapter(db);
    const result = await adapter.forget({ scopeId: SCOPE, evidenceIds: [EV1] });
    expect(result.deleted.subject_mentions).toBe(2);
    expect(result.deleted.enrichment_state).toBe(0);
  });

  test("scrubDerivedForEvidence joins the caller's transaction", async () => {
    const db = new RecordingPg();
    const adapter = new PostgresHubAdapter(db);
    const result = await adapter.scrubDerivedForEvidence(db, SCOPE, [EV1]);
    expect(db.transactions).toBe(0);
    expect(db.calls).toHaveLength(EXPECTED_SCRUB_TABLES.length);
    expect(result.deleted).toBeDefined();
  });

  test("no evidence ids means no DELETE at all", async () => {
    const db = new RecordingPg();
    const adapter = new PostgresHubAdapter(db);
    const result = await adapter.forget({ scopeId: SCOPE, evidenceIds: [] });
    expect(db.calls).toHaveLength(2); // advisory lock + statement_timeout guard
    expect(result.deleted).toEqual({});
  });

  test("writes stay strictly single-scope", async () => {
    const adapter = new PostgresHubAdapter(new RecordingPg());
    await expectInvalidRequest(() =>
      adapter.forget({ scopeId: "*", evidenceIds: [EV1] }),
    );
    await expect(
      adapter.forget({ scopeId: "", evidenceIds: [EV1] }),
    ).rejects.toBeInstanceOf(CortexError);
  });
});

// ---------------------------------------------------------------------------
// Multi-scope hybrid search (`cortex/multi-scope@1` R1, filter-before-k)
// ---------------------------------------------------------------------------

describe("hybridSearchSql: multi-scope", () => {
  test("binds scopeIds and filters EVERY arm before k", () => {
    const adapter = new PostgresHubAdapter(new RecordingPg());
    const { sql, params } = adapter.hybridSearchSql({
      scopeIds: [SCOPE, SCOPE_B, SCOPE],
      query: QUERY,
      queryVector: new Float32Array([0.25, -0.5]),
      embedderId: EMBEDDER,
      k: 5,
    });

    // Deduplicated, caller order preserved, bound as one text[] parameter.
    expect(params[0]).toEqual([SCOPE, SCOPE_B]);
    const anyPredicates = sql.match(/scope_id = ANY\(\$1::text\[\]\)/g) ?? [];
    expect(anyPredicates).toHaveLength(3); // evidence, belief, vector arms only
    expect(sql).not.toContain("scope_id = $1");
    // Tombstones are scope-local policy: correlated to the row, never to the
    // queried set, or a tombstone in B would suppress a live row in A.
    expect(sql).not.toContain("t.scope_id = ANY");
    expect(sql.match(/t\.scope_id = e\.scope_id/g)).toHaveLength(1);
    expect(sql.match(/t\.scope_id = b\.scope_id/g)).toHaveLength(1);

    const lexLimit = sql.indexOf("LIMIT $3");
    expect(sql.indexOf("e.scope_id = ANY($1::text[])")).toBeLessThan(lexLimit);
    expect(sql.indexOf("b.scope_id = ANY($1::text[])")).toBeLessThan(lexLimit);
    expect(sql.indexOf("t.scope_id = e.scope_id")).toBeLessThan(lexLimit);
    expect(sql.indexOf("t.scope_id = b.scope_id")).toBeLessThan(lexLimit);
    const vectorArm = sql.indexOf("vec AS (");
    expect(sql.indexOf("v.scope_id = ANY($1::text[])", vectorArm)).toBeLessThan(
      sql.indexOf("LIMIT $3", vectorArm),
    );

    // Cross-scope hits stay attributable.
    expect(sql).toContain("e.scope_id AS scope_id");
    expect(sql).toContain("b.scope_id AS scope_id");
    expect(sql).toContain("v.scope_id AS scope_id");
    expect(sql).toContain("fused.scope_id");
    expect(sql).toContain("COALESCE(l.scope_id, v.scope_id) AS scope_id");
  });

  test("a tombstone in one scope never suppresses the same value in another", () => {
    // Fixture: identical value_hash in scope A and scope B, tombstone only in B.
    const rowA = { id: "ev_a", scopeId: SCOPE, valueHash: "vh-shared" };
    const rowB = { id: "ev_b", scopeId: SCOPE_B, valueHash: "vh-shared" };
    const tombstones = [{ scopeId: SCOPE_B, valueHash: "vh-shared" }];
    const tombstoneSuppresses = (row: typeof rowA, correlated: boolean): boolean =>
      tombstones.some((tombstone) =>
        correlated
          ? tombstone.scopeId === row.scopeId && tombstone.valueHash === row.valueHash
          : [SCOPE, SCOPE_B].includes(tombstone.scopeId) &&
            tombstone.valueHash === row.valueHash,
      );

    // The rejected `ANY($1)` shape would hide A's live record...
    expect(tombstoneSuppresses(rowA, false)).toBe(true);
    // ...the shipped row-correlated predicate only hides B's tombstoned one.
    expect(tombstoneSuppresses(rowA, true)).toBe(false);
    expect(tombstoneSuppresses(rowB, true)).toBe(true);

    // And the emitted SQL is exactly the correlated predicate.
    const { sql } = new PostgresHubAdapter(new RecordingPg()).hybridSearchSql({
      scopeIds: [SCOPE, SCOPE_B],
      query: QUERY,
      k: 5,
    });
    expect(sql).toContain("t.scope_id = e.scope_id");
    expect(sql).toContain("t.scope_id = b.scope_id");
  });

  test("rejects the unexpanded wildcard instead of returning zero rows", async () => {
    const adapter = new PostgresHubAdapter(new RecordingPg());
    await expectInvalidRequest(() => adapter.hybridSearchSql({ scopeId: "*", query: QUERY }));
    await expectInvalidRequest(() =>
      adapter.hybridSearchSql({ scopeIds: [SCOPE, "*"], query: QUERY }),
    );
    const binary = () =>
      adapter.binaryShortlistSql({
        scopeId: "*",
        embedderId: EMBEDDER,
        queryBits: new Uint8Array(DEFAULT_EMBEDDING_DIM / 8),
      });
    await expectInvalidRequest(binary);
  });

  test("rejects conflicting, empty and junk scope inputs fail-closed", async () => {
    const adapter = new PostgresHubAdapter(new RecordingPg());
    await expectInvalidRequest(() =>
      adapter.hybridSearchSql({ scopeId: SCOPE, scopeIds: [SCOPE_B], query: QUERY }),
    );
    await expectInvalidRequest(() => adapter.hybridSearchSql({ scopeIds: [], query: QUERY }));
    await expectInvalidRequest(() =>
      adapter.hybridSearchSql({ scopeIds: [SCOPE, ""], query: QUERY }),
    );
    await expectInvalidRequest(() => adapter.hybridSearchSql({ query: QUERY }));
  });

  test("never interpolates a scope id or query (SQL-injection proof)", () => {
    const adapter = new PostgresHubAdapter(new RecordingPg());
    const evilScope = "scope:a') OR 1=1 --";
    const evilQuery = "x%' OR '1'='1";
    const { sql, params } = adapter.hybridSearchSql({
      scopeIds: [evilScope],
      query: evilQuery,
      k: 3,
    });
    expect(sql).not.toContain(evilScope);
    expect(sql).not.toContain("OR 1=1");
    expect(sql).not.toContain(evilQuery);
    expect(params[0]).toEqual([evilScope]);
    expect(params[1]).toBe(evilQuery);
    assertParameterized({ sql, params });
    // The Bun transport must hand a real text[] literal to the server, not the
    // comma-joined string Bun's `unsafe` would produce for a JS array.
    expect(toPgTextArrayLiteral([evilScope, SCOPE])).toBe(
      `{"scope:a') OR 1=1 --","${SCOPE}"}`,
    );
    expect(toPgTextArrayLiteral([`a"b`, "c\\d", 7, null])).toBe('{"a\\"b","c\\\\d","7",NULL}');
  });

  test("a single concrete scopeId keeps the byte-compatible single-scope predicate", () => {
    const adapter = new PostgresHubAdapter(new RecordingPg());
    const { sql, params } = adapter.hybridSearchSql({ scopeId: SCOPE, query: QUERY });
    expect(params).toEqual([SCOPE, QUERY, 40, null, null, 10]);
    expect(sql).toContain("e.scope_id = $1");
    expect(sql).toContain("b.scope_id = $1");
    expect(sql).toContain("v.scope_id = $1");
    expect(sql).toContain("t.scope_id = e.scope_id");
    expect(sql).toContain("t.scope_id = b.scope_id");
    expect(sql).not.toContain("ANY($1");
    expect(sql).toContain("fused.scope_id");
  });
});

// ---------------------------------------------------------------------------
// Stage-1 bit shortlist + stage-2 exact rescore
// ---------------------------------------------------------------------------

describe("binaryShortlistSql", () => {
  const bits = new Uint8Array(DEFAULT_EMBEDDING_DIM / 8);

  test("emits the exact bit_count XOR shortlist and stage-2 rescore", () => {
    const adapter = new PostgresHubAdapter(new RecordingPg(), { dim: 384 });
    const { sql, params } = adapter.binaryShortlistSql({
      scopeIds: [SCOPE, SCOPE_B],
      embedderId: EMBEDDER,
      queryBits: bits,
      queryVector: new Float32Array(384).fill(0.01),
      k: 10,
    });

    expect(sql).toContain("bit_count(");
    expect(sql).toContain("get_byte(v.binary_bits, gs.pos) # get_byte($5::bytea, gs.pos)");
    expect(sql).toContain("::bit(8)");
    expect(sql).toContain("ORDER BY distance ASC");
    expect(sql).toContain("LIMIT $6");
    expect(sql).toContain("v.embedder_id = $2");
    expect(sql).toContain("v.dim = $4");
    expect(sql).toContain("v.scope_id = ANY($1::text[])");
    expect(sql).toContain("octet_length(v.binary_bits) = $3");
    // Stage 2: exact cosine over the shortlist only.
    expect(sql).toContain("1 - (v.vec <=> $7::vector) AS cosine");
    expect(sql).toContain("ORDER BY cosine DESC, s.id ASC");
    expect(sql).toContain("LIMIT $8");
    expect(sql.indexOf("shortlist AS (")).toBeLessThan(sql.indexOf("<=>"));

    expect(params[0]).toEqual([SCOPE, SCOPE_B]);
    expect(params[1]).toBe(EMBEDDER);
    expect(params[2]).toBe(DEFAULT_EMBEDDING_DIM / 8);
    expect(params[3]).toBe(DEFAULT_EMBEDDING_DIM);
    expect(params[4]).toBe(bits);
    expect(params[5]).toBe(80); // max(64, 8 * k)
    expect(params[7]).toBe(10);
    assertParameterized({ sql, params });
    assertNoInterpolation({ sql, params }, [SCOPE, SCOPE_B, EMBEDDER, "0.01"]);
  });

  test("shortlist-only mode returns the exact Hamming distance", () => {
    const adapter = new PostgresHubAdapter(new RecordingPg(), { dim: 384 });
    const { sql } = adapter.binaryShortlistSql({
      scopeId: SCOPE,
      embedderId: EMBEDDER,
      queryBits: bits,
      k: 4,
    });
    expect(sql).toContain("NULL::double precision AS cosine");
    expect(sql).not.toContain("<=>");
    expect(sql).toContain("v.scope_id = $1");
    expect(sql).toContain("v.dim = $4");
    expect(sql).toContain("LIMIT $7");
    expect(sql).toContain("ORDER BY s.distance ASC, s.id ASC");
  });

  test("same-byte-bucket dimensions are never mixed", () => {
    // 380-d and 384-d both occupy 48 bytes, so only v.dim separates them.
    const adapter = new PostgresHubAdapter(new RecordingPg(), { dim: 384 });
    const wide = adapter.binaryShortlistSql({
      scopeId: SCOPE,
      embedderId: EMBEDDER,
      queryBits: new Uint8Array(48),
      dim: 384,
    });
    expect(wide.params[3]).toBe(384);
    expect(wide.sql).toContain("v.dim = $4");
    const narrow = adapter.binaryShortlistSql({
      scopeId: SCOPE,
      embedderId: EMBEDDER,
      queryBits: new Uint8Array(48),
      dim: 380,
    });
    expect(narrow.params[3]).toBe(380);
    expect(narrow.sql).toContain("v.dim = $4");
  });

  test("honours an explicit shortlist window and rejects junk", () => {
    const adapter = new PostgresHubAdapter(new RecordingPg(), { dim: 256 });
    const { params } = adapter.binaryShortlistSql({
      scopeId: SCOPE,
      embedderId: EMBEDDER,
      queryBits: new Uint8Array(32),
      shortlist: 64,
      k: 2,
    });
    expect(params[5]).toBe(64);

    expect(() =>
      adapter.binaryShortlistSql({ scopeId: SCOPE, embedderId: "", queryBits: new Uint8Array(32) }),
    ).toThrow(/embedderId is required/);
    expect(() =>
      adapter.binaryShortlistSql({ scopeId: SCOPE, embedderId: EMBEDDER, queryBits: new Uint8Array(0) }),
    ).toThrow(/queryBits/);
    expect(() =>
      adapter.binaryShortlistSql({
        scopeId: SCOPE,
        embedderId: EMBEDDER,
        queryBits: new Uint8Array(31),
      }),
    ).toThrow(/32 bytes/);
  });
});

// ---------------------------------------------------------------------------
// hub.export_roundtrip: canonical export, digest, tamper and SQLite import
// ---------------------------------------------------------------------------

const PRINCIPAL = "pr_parity_alice";
const SCOPE_CREATOR = "pr_parity_curator";
const TOMBSTONED_HASH = sha256Hex("tombstoned-value");
const SURVIVOR_HASH = sha256Hex("survivor-value");

const SCOPE_ROW: PgRow = {
  scope_id: SCOPE,
  name: "Parity Marker",
  kind: "team",
  parent_scope_id: null,
  policy_json: canonicalize({ visibility: "private" }),
  created_at: 1_700_000_000_000,
  // Deliberately not referenced by any signed record: the export must still
  // carry the scope creator as a logical principal.
  created_by: SCOPE_CREATOR,
};

const EVIDENCE_ROWS: PgRow[] = [
  {
    evidence_id: EV1,
    scope_id: SCOPE,
    content_sha256: sha256Hex("evidence-one"),
    content: "Reisekostenrichtlinie Marker eins",
    source_uri: "https://example.test/one",
    source_class: "primary_document",
    recorded_by: PRINCIPAL,
    asserted_by: PRINCIPAL,
    retrieved_at: 1_700_000_000_100,
    valid_at: null,
    recorded_at: 1_700_000_000_100,
    expired_at: null,
    status: "active",
    integrity_level: "trusted_human",
    embedder_id: EMBEDDER,
    dim: 384,
    crypto_shred: true,
    key_id: "key_marker",
    signature: "sig_ev_one",
    seq: 1,
    value_hash: SURVIVOR_HASH,
    metadata_json: canonicalize({ title: "Marker eins" }),
    media_json: null,
  },
  {
    evidence_id: EV2,
    scope_id: SCOPE,
    content_sha256: sha256Hex("evidence-two"),
    content: "Reisekostenrichtlinie Marker zwei",
    source_uri: null,
    source_class: "secondary_document",
    recorded_by: PRINCIPAL,
    asserted_by: PRINCIPAL,
    retrieved_at: 1_700_000_000_200,
    valid_at: null,
    recorded_at: 1_700_000_000_200,
    expired_at: null,
    status: "active",
    integrity_level: "agent_derived",
    embedder_id: EMBEDDER,
    dim: 384,
    crypto_shred: false,
    key_id: null,
    signature: "sig_ev_two",
    seq: 2,
    value_hash: TOMBSTONED_HASH,
    metadata_json: null,
    media_json: null,
  },
];

const BELIEF_ROWS: PgRow[] = [
  {
    belief_id: "bl_parity_a8",
    scope_id: SCOPE,
    kind: "fact",
    claim_key: "travel.cost.policy.a8",
    content: "Reisekosten werden ab 50 EUR belegt.",
    content_hash: sha256Hex("belief-a8"),
    normalized_content: "reisekosten werden ab 50 eur belegt",
    normalized_claim: "travel cost policy a8",
    integrity_level: "agent_derived",
    standing: "proposed",
    author_principal_id: PRINCIPAL,
    owner_principal_id: PRINCIPAL,
    builder_model: null,
    builder_endpoint: null,
    valid_at: null,
    invalid_at: null,
    recorded_at: 1_700_000_000_300,
    expired_at: null,
    superseded_by: null,
    payload_hash: "payload_a8",
    signature: "sig_bl_a8",
    seq: 1,
    value_hash: sha256Hex("belief-value-a8"),
    claim_value_hash: sha256Hex("belief-claim-a8"),
    metadata_json: canonicalize({ support: 2 }),
  },
];

const DERIVATION_ROWS: PgRow[] = [
  {
    child_id: "bl_parity_a8",
    parent_type: "evidence",
    parent_id: EV1,
    edge_strength: "strict",
    scope_id: SCOPE,
    created_at: 1_700_000_000_400,
  },
];

const TOMBSTONE_ROWS: PgRow[] = [
  {
    tombstone_id: "ts_parity_a8",
    scope_id: SCOPE,
    value_hash: TOMBSTONED_HASH,
    target_id: EV2,
    reason: "gdpr_erasure",
    signed_by: PRINCIPAL,
    signature: "sig_ts_a8",
    created_at: 1_700_000_000_500,
    seq: 1,
  },
];

const AUDIT_ROWS: PgRow[] = [
  {
    seq: 1,
    scope_id: SCOPE,
    entry_type: "evidence.record",
    target_id: EV1,
    payload_hash: "payload_hash_a8_1",
    prev_hash: "0".repeat(64),
    entry_hash: "ab".repeat(32),
    signature: "sig_audit_a8",
    signed_by: PRINCIPAL,
    created_at: 1_700_000_000_600,
    metadata_json: canonicalize({ run: "a8" }),
  },
];

const PRINCIPAL_ROWS: PgRow[] = [
  {
    principal_id: PRINCIPAL,
    kind: "curator",
    public_key_pem: "-----BEGIN PUBLIC KEY-----marker-----END PUBLIC KEY-----",
    key_id: "ed25519:marker",
    machine_id: null,
    owner_principal_id: null,
    revoked_at: null,
    created_at: 1_699_000_000_000,
  },
  {
    principal_id: SCOPE_CREATOR,
    kind: "human",
    public_key_pem: "-----BEGIN PUBLIC KEY-----creator-----END PUBLIC KEY-----",
    key_id: "ed25519:creator",
    machine_id: null,
    owner_principal_id: null,
    revoked_at: null,
    created_at: 1_699_000_000_001,
  },
];

function exportMock(rows: {
  evidence?: PgRow[];
  beliefs?: PgRow[];
  derivations?: PgRow[];
  tombstones?: PgRow[];
  auditLog?: PgRow[];
} = {}): RecordingPg {
  return new RecordingPg()
    .on("FROM scopes", [SCOPE_ROW])
    .on("FROM evidence", rows.evidence ?? EVIDENCE_ROWS)
    .on("FROM beliefs", rows.beliefs ?? BELIEF_ROWS)
    .on("FROM derivations", rows.derivations ?? DERIVATION_ROWS)
    .on("FROM tombstones", rows.tombstones ?? TOMBSTONE_ROWS)
    .on("FROM audit_log", rows.auditLog ?? AUDIT_ROWS)
    .on("FROM principals", PRINCIPAL_ROWS);
}

function buildSnapshot(overrides: Partial<ScopeLogicalSnapshot> = {}): ScopeLogicalSnapshot {
  const base: Omit<ScopeLogicalSnapshot, "logicalDigest"> = {
    schemaVersion: LOGICAL_EXPORT_SCHEMA_VERSION,
    scopeId: SCOPE,
    exportedAt: 1_700_000_001_000,
    scope: null,
    principals: [],
    evidence: [],
    beliefs: [],
    derivations: [],
    tombstones: [],
    auditLog: [],
    tombstoneFiltered: [],
  };
  const merged = { ...base, ...overrides };
  return { ...merged, logicalDigest: logicalRecordsDigest(logicalSnapshotRecords(merged)) };
}

describe("exportScopeLogicalSnapshot / hub.export_roundtrip", () => {
  test("exports canonical ordered logical records and a stable digest", async () => {
    const adapter = new PostgresHubAdapter(exportMock());
    const snapshot = await adapter.exportScopeLogicalSnapshot(SCOPE, { exportedAt: 123 });

    expect(snapshot.schemaVersion).toBe(LOGICAL_EXPORT_SCHEMA_VERSION);
    expect(snapshot.scopeId).toBe(SCOPE);
    expect(snapshot.scope?.name).toBe("Parity Marker");
    // The tombstoned evidence row never enters the export.
    expect(snapshot.evidence.map((row) => row.evidenceId)).toEqual([EV1]);
    expect(snapshot.tombstoneFiltered).toEqual([EV2]);
    expect(snapshot.tombstones.map((row) => row.tombstoneId)).toEqual(["ts_parity_a8"]);
    expect(snapshot.principals.map((row) => row.principalId)).toEqual([
      PRINCIPAL,
      SCOPE_CREATOR,
    ]);
    expect(snapshot.derivations).toHaveLength(1);
    expect(snapshot.auditLog).toHaveLength(1);
    // Signed record content (metadata/media) is logical and must round-trip.
    expect(snapshot.evidence[0]?.metadataJson).toBe(canonicalize({ title: "Marker eins" }));
    expect(snapshot.evidence[0]?.mediaJson).toBeNull();
    expect(snapshot.beliefs[0]?.metadataJson).toBe(canonicalize({ support: 2 }));
    expect(snapshot.auditLog[0]?.metadataJson).toBe(canonicalize({ run: "a8" }));
    expect(snapshot.logicalDigest).toMatch(/^[0-9a-f]{64}$/);

    const verification = verifyLogicalDigest(snapshot);
    expect(verification.failures).toEqual([]);
    expect(verification.ok).toBe(true);
    expect(verification.actual).toBe(snapshot.logicalDigest);
    expect(verification.tombstoneLeaks).toEqual([]);
  });

  test("the digest is independent of physical row order (two exports agree)", async () => {
    const forward = await new PostgresHubAdapter(exportMock()).exportScopeLogicalSnapshot(SCOPE, {
      exportedAt: 1,
    });
    const reversed = await new PostgresHubAdapter(
      exportMock({ evidence: [...EVIDENCE_ROWS].reverse() }),
    ).exportScopeLogicalSnapshot(SCOPE, { exportedAt: 999_999 });
    expect(reversed.exportedAt).not.toBe(forward.exportedAt);
    expect(reversed.logicalDigest).toBe(forward.logicalDigest);
    expect(reversed.evidence).toEqual(forward.evidence);
  });

  test("detects a one-byte tamper in the export", async () => {
    const snapshot = await new PostgresHubAdapter(exportMock()).exportScopeLogicalSnapshot(SCOPE);
    const original = snapshot.evidence[0];
    expect(original).toBeDefined();
    const tampered: ScopeLogicalSnapshot = {
      ...snapshot,
      evidence: [
        {
          ...(original as NonNullable<typeof original>),
          content: `${(original as NonNullable<typeof original>).content}X`,
        },
      ],
    };
    const verification = verifyLogicalDigest(tampered);
    expect(verification.ok).toBe(false);
    expect(verification.actual).not.toBe(snapshot.logicalDigest);
    expect(verification.failures.some((failure) => failure.includes("logical digest mismatch"))).toBe(
      true,
    );
  });

  test("a tombstoned value in a hand-built snapshot is a hard leak", () => {
    const leaked = buildSnapshot({
      tombstones: [
        {
          tombstoneId: "ts_leak",
          scopeId: SCOPE,
          valueHash: TOMBSTONED_HASH,
          targetId: EV2,
          reason: "gdpr_erasure",
          signedBy: PRINCIPAL,
          signature: "sig",
          createdAt: 1,
          seq: 1,
        },
      ],
      evidence: [
        {
          evidenceId: EV2,
          scopeId: SCOPE,
          contentSha256: sha256Hex("evidence-two"),
          content: "leaked",
          sourceUri: null,
          sourceClass: "secondary_document",
          recordedBy: PRINCIPAL,
          assertedBy: PRINCIPAL,
          retrievedAt: 2,
          validAt: null,
          recordedAt: 2,
          expiredAt: null,
          status: "active",
          integrityLevel: "agent_derived",
          embedderId: EMBEDDER,
          dim: 384,
          cryptoShred: false,
          keyId: null,
          signature: "sig",
          seq: 2,
          valueHash: TOMBSTONED_HASH,
          metadataJson: null,
          mediaJson: null,
        },
      ],
    });
    const verification = verifyLogicalDigest(leaked);
    expect(verification.ok).toBe(false);
    expect(verification.tombstoneLeaks).toEqual([EV2]);
  });

  test("importScopeIntoSqlite round-trips the digest into SQLite with no leaks", async () => {
    const snapshot = await new PostgresHubAdapter(exportMock()).exportScopeLogicalSnapshot(SCOPE);
    const sqlite = openDatabase(":memory:");
    try {
      const target = createSqliteLogicalTarget(sqlite);
      const result = importScopeIntoSqlite(snapshot, target);
      expect(result.failures).toEqual([]);
      expect(result.ok).toBe(true);
      expect(result.readBackDigest).toBe(snapshot.logicalDigest);
      expect(result.tombstoneLeaks).toEqual([]);
      expect(result.imported).toBe(logicalSnapshotRecords(snapshot).length);

      // A second import converges instead of duplicating.
      const again = importScopeIntoSqlite(snapshot, target);
      expect(again.ok).toBe(true);
      expect(again.imported).toBe(result.imported);
      expect(target.readAll(SCOPE)).toHaveLength(result.imported);
    } finally {
      sqlite.close();
    }
  });

  test("relabelling the top-level scope changes the digest", async () => {
    const snapshot = await new PostgresHubAdapter(exportMock()).exportScopeLogicalSnapshot(SCOPE);
    const relabelled: ScopeLogicalSnapshot = { ...snapshot, scopeId: "scope:other-tenant" };
    const verification = verifyLogicalDigest(relabelled);
    expect(verification.ok).toBe(false);
    expect(verification.failures.some((failure) => failure.includes("logical digest mismatch"))).toBe(
      true,
    );
  });

  test("two scopes import into one SQLite database with per-scope digests", async () => {
    const snapshotA = await new PostgresHubAdapter(exportMock()).exportScopeLogicalSnapshot(SCOPE);
    const snapshotB = buildSnapshot({
      scopeId: SCOPE_B,
      scope: { ...(snapshotA.scope as NonNullable<typeof snapshotA.scope>), scopeId: SCOPE_B },
      evidence: [
        {
          ...(snapshotA.evidence[0] as NonNullable<(typeof snapshotA.evidence)[0]>),
          evidenceId: "ev_scope_b_1",
          scopeId: SCOPE_B,
          valueHash: sha256Hex("scope-b-value"),
          metadataJson: null,
        },
      ],
    });
    expect(snapshotB.logicalDigest).not.toBe(snapshotA.logicalDigest);

    const sqlite = openDatabase(":memory:");
    try {
      const target = createSqliteLogicalTarget(sqlite);
      const importedA = importScopeIntoSqlite(snapshotA, target);
      const importedB = importScopeIntoSqlite(snapshotB, target);
      expect(importedA.failures).toEqual([]);
      expect(importedB.failures).toEqual([]);
      expect(importedA.ok).toBe(true);
      expect(importedB.ok).toBe(true);
      expect(importedA.readBackDigest).toBe(snapshotA.logicalDigest);
      expect(importedB.readBackDigest).toBe(snapshotB.logicalDigest);

      const rowsA = target.readAll(SCOPE);
      const rowsB = target.readAll(SCOPE_B);
      expect(rowsA.every((row) => row.id !== "ev_scope_b_1")).toBe(true);
      expect(rowsB.some((row) => row.id === "ev_scope_b_1")).toBe(true);
      expect(logicalRecordsDigest(rowsA)).toBe(snapshotA.logicalDigest);
      expect(logicalRecordsDigest(rowsB)).toBe(snapshotB.logicalDigest);
    } finally {
      sqlite.close();
    }
  });

  test("a tampered snapshot fails the import closed and writes nothing", async () => {
    const snapshot = await new PostgresHubAdapter(exportMock()).exportScopeLogicalSnapshot(SCOPE);
    const tampered: ScopeLogicalSnapshot = { ...snapshot, logicalDigest: "0".repeat(64) };
    const sqlite = openDatabase(":memory:");
    try {
      const target = createSqliteLogicalTarget(sqlite);
      const result = importScopeIntoSqlite(tampered, target);
      expect(result.ok).toBe(false);
      expect(result.imported).toBe(0);
      expect(target.readAll(SCOPE)).toEqual([]);
      expect(result.failures.some((failure) => failure.includes("digest mismatch"))).toBe(true);
    } finally {
      sqlite.close();
    }
  });

  test("export rejects a wildcard or empty scope and binds only the scope", async () => {
    const db = exportMock();
    const adapter = new PostgresHubAdapter(db);
    await expect(adapter.exportScopeLogicalSnapshot("*")).rejects.toBeInstanceOf(CortexError);
    await expect(adapter.exportScopeLogicalSnapshot("")).rejects.toBeInstanceOf(CortexError);
    expect(db.calls).toHaveLength(0);
    await adapter.exportScopeLogicalSnapshot(SCOPE);
    const call = db.calls[0];
    expect(call?.params).toEqual([SCOPE]);
    assertNoInterpolation(call as RecordedCall, [SCOPE, EV1]);
  });
});
