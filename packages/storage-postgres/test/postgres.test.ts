import { describe, expect, test } from "bun:test";

import {
  type BeliefRecord,
  type EvidenceRecord,
  ZERO_HASH,
  canonicalize,
  generateKeypair,
  normalizeClaimValueKey,
  normalizeValueKey,
  sha256Hex,
  signPayload,
} from "@mocaos/cortex-core";

import {
  DEFAULT_EMBEDDING_DIM,
  PostgresAdapterError,
  PostgresHubAdapter,
  PostgresSchemaError,
  POSTGRES_SCHEMA_SQL,
  postgresMigrationStatements,
  renderPostgresMigration,
  splitPostgresStatements,
  toPgVectorLiteral,
  type PgQueryable,
  type PgQueryResult,
  type PgRow,
} from "../src/index.ts";

const SCOPE = "org:finance-marker-9f3";
const EMBEDDER = "embedder-marker-7x";
const QUERY = "Reisekostenrichtlinie-marker-zz";

interface RecordedCall {
  sql: string;
  params: readonly unknown[];
}

interface Handler {
  matches: (sql: string) => boolean;
  rows: PgRow[];
}

/**
 * Strict recording PgQueryable. It never rewrites SQL, never invents params
 * and returns only what a test explicitly registered. Every call is captured
 * so the assertions can prove the adapter bound values instead of splicing
 * them into SQL.
 */
class RecordingPg implements PgQueryable {
  calls: RecordedCall[] = [];
  transactions = 0;
  private handlers: Handler[] = [];

  query(sql: string, params: readonly unknown[] = []): PgQueryResult {
    this.calls.push({ sql, params });
    const handler = this.handlers.find((candidate) => candidate.matches(sql));
    return { rows: handler ? handler.rows : [], rowCount: handler ? handler.rows.length : 0 };
  }

  transaction<T>(fn: (tx: PgQueryable) => T | Promise<T>): T | Promise<T> {
    this.transactions += 1;
    return fn(this);
  }

  on(matches: (sql: string) => boolean, rows: PgRow[]): this {
    this.handlers.push({ matches, rows });
    return this;
  }

  onSql(fragment: string, rows: PgRow[]): this {
    return this.on((sql) => sql.includes(fragment), rows);
  }

  last(): RecordedCall {
    const call = this.calls.at(-1);
    if (!call) throw new Error("recording mock has no calls");
    return call;
  }
}

function newMock(): RecordingPg {
  return new RecordingPg();
}

/** Assert `$n` binding discipline: highest placeholder === params.length. */
function assertParameterized(call: RecordedCall): void {
  expect(call.sql).not.toContain("?");
  const placeholders = [...call.sql.matchAll(/\$(\d+)/g)].map((match) => Number(match[1]));
  const max = placeholders.length === 0 ? 0 : Math.max(...placeholders);
  expect(max).toBe(call.params.length);
}

/** Assert no user-supplied marker leaked into SQL text. */
function assertNoInterpolation(call: RecordedCall, markers: readonly string[]): void {
  for (const marker of markers) {
    expect(call.sql).not.toContain(marker);
  }
}

function makeEvidence(overrides: Partial<EvidenceRecord> = {}): EvidenceRecord {
  return {
    id: "ev_marker_record_1",
    scopeId: SCOPE,
    content: "Reisekostenrichtlinie marker-zz secret",
    contentHash: sha256Hex("content-bytes"),
    sourceUri: "https://example.test/policy",
    sourceClass: "primary_document",
    recordedBy: "pr_alice",
    assertedBy: "pr_alice",
    retrievedAt: 1_700_000_000_000,
    validAt: 1_700_000_000_000,
    recordedAt: 1_700_000_000_100,
    expiredAt: undefined,
    status: "active",
    integrity: "trusted_human",
    embedderId: EMBEDDER,
    dim: 256,
    cryptoShred: true,
    keyId: "key_1",
    signature: "sig_ev_1",
    seq: 7,
    metadata: { title: "Richtlinie" },
    ...overrides,
  };
}

function makeBelief(overrides: Partial<BeliefRecord> = {}): BeliefRecord {
  return {
    id: "bl_marker_record_1",
    scopeId: SCOPE,
    kind: "fact",
    claimKey: "travel.cost.policy",
    content: "Reisekosten werden ab 50 EUR belegt.",
    contentHash: sha256Hex("belief-bytes"),
    normalizedContent: "reisekosten werden ab 50 eur belegt",
    normalizedClaim: "travel cost policy",
    integrity: "agent_derived",
    standing: "proposed",
    authorPrincipalId: "pr_bob",
    ownerPrincipalId: "pr_alice",
    recordedAt: 1_700_000_000_200,
    payloadHash: "payload_hash_1",
    signature: "sig_bl_1",
    seq: 3,
    ...overrides,
  };
}

const EXPECTED_TABLES = [
  "scopes",
  "principals",
  "evidence",
  "encryption_keys",
  "vectors",
  "beliefs",
  "derivations",
  "entities",
  "entity_links",
  "auto_entity_links",
  "auto_entity_stats",
  "relations",
  "tombstones",
  "audit_log",
  "audit_checkpoints",
  "work_orders",
  "watches",
  "watch_events",
  "intents",
  "handoffs",
  "replica_heads",
  "deletion_receipts",
  // Wave 27-38 additive derived surfaces (full v2 parity, not a subset).
  "enrichment_state",
  "evidence_context",
  "entity_vectors",
  "triple_vectors",
  "synonym_edges",
  "subject_mentions",
  "semantic_gain_edges",
  "evidence_links",
  "claim_facets",
  "traversal_traces",
  "entity_degrees",
  "community_summaries",
  "community_summary_vectors",
  "join_key_mentions",
  "entity_aliases",
  "import_checkpoints",
] as const;

describe("schema DDL", () => {
  test("installs pgvector, both tsvector columns and every parity table", () => {
    expect(POSTGRES_SCHEMA_SQL).toContain("CREATE EXTENSION IF NOT EXISTS vector");
    for (const table of EXPECTED_TABLES) {
      expect(POSTGRES_SCHEMA_SQL).toContain(`CREATE TABLE IF NOT EXISTS ${table} (`);
    }
    expect(POSTGRES_SCHEMA_SQL).toContain("tsv tsvector GENERATED ALWAYS AS");
    expect(POSTGRES_SCHEMA_SQL).toContain("STORED");
    expect(POSTGRES_SCHEMA_SQL).toContain("USING gin (tsv)");
    expect(POSTGRES_SCHEMA_SQL).toContain("USING hnsw (vec vector_cosine_ops)");
    expect(POSTGRES_SCHEMA_SQL).toContain("m = 16, ef_construction = 200");
    expect(POSTGRES_SCHEMA_SQL).toContain("binary_bits bytea NOT NULL");
    expect(POSTGRES_SCHEMA_SQL).toContain("cortex_reject_mutation");
    expect(POSTGRES_SCHEMA_SQL).toContain("deletion_receipts");
    expect(POSTGRES_SCHEMA_SQL).not.toContain("DO UPDATE");
    expect(POSTGRES_SCHEMA_SQL).not.toContain("gen_random_uuid");
  });

  test("renders a validated dimension and rejects junk dimensions", () => {
    expect(POSTGRES_SCHEMA_SQL).toContain(`vector(${DEFAULT_EMBEDDING_DIM})`);
    expect(renderPostgresMigration(256)).toContain("vector(256)");
    expect(renderPostgresMigration(1536)).toContain("vector(1536)");
    for (const bad of [0, -1, 12.5, Number.NaN, 16001, Number.POSITIVE_INFINITY]) {
      expect(() => renderPostgresMigration(bad)).toThrow(PostgresSchemaError);
    }
  });

  test("splits dollar-quoted function bodies without breaking statements", () => {
    const statements = splitPostgresStatements(renderPostgresMigration());
    expect(statements.length).toBeGreaterThan(20);
    const guard = statements.find((statement) =>
      statement.includes("FUNCTION cortex_reject_mutation"),
    );
    expect(guard).toBeDefined();
    expect(guard).toContain("RAISE EXCEPTION");
    expect(guard?.endsWith(";")).toBe(false);
    const tableStatements = statements.filter((statement) =>
      statement.includes("CREATE TABLE IF NOT EXISTS"),
    );
    expect(tableStatements).toHaveLength(EXPECTED_TABLES.length);
    expect(statements.some((statement) => statement.includes("__CORTEX_DIM__"))).toBe(false);
  });
});

describe("migrate + healthCheck", () => {
  test("migrate runs every statement once inside a transaction", async () => {
    const db = newMock();
    const adapter = new PostgresHubAdapter(db, { dim: 256 });
    const result = await adapter.migrate();
    expect(result.dim).toBe(256);
    expect(result.statements).toBe(postgresMigrationStatements(256).length);
    expect(db.transactions).toBe(1);
    expect(db.calls).toHaveLength(result.statements);
    for (const call of db.calls) {
      expect(call.params).toEqual([]);
      expect(call.sql.length).toBeGreaterThan(0);
    }
    const createVector = db.calls.find((call) => call.sql.includes("CREATE TABLE IF NOT EXISTS vectors"));
    expect(createVector?.sql).toContain("vector(256)");
  });

  test("healthCheck reports a healthy 16+ server with pgvector", async () => {
    const db = newMock().onSql("server_version_num", [
      {
        server_version_num: 160_004,
        database: "cortex",
        schema_present: true,
        vector_installed: true,
        vector_version: "0.8.0",
      },
    ]);
    const report = await new PostgresHubAdapter(db).healthCheck();
    expect(report.ok).toBe(true);
    expect(report.failures).toEqual([]);
    expect(report.vectorVersion).toBe("0.8.0");
    expect(db.last().params).toEqual([]);
  });

  test("healthCheck fails closed on old servers and missing pieces", async () => {
    const db = newMock().onSql("server_version_num", [
      {
        server_version_num: 150_000,
        database: "cortex",
        schema_present: false,
        vector_installed: false,
        vector_version: null,
      },
    ]);
    const report = await new PostgresHubAdapter(db).healthCheck();
    expect(report.ok).toBe(false);
    expect(report.failures).toHaveLength(3);
  });
});

describe("recordEvidence / assertBelief", () => {
  test("binds evidence fields scope-first and blocks tombstoned content", async () => {
    const db = newMock().onSql("INSERT INTO evidence", [
      { blocked_by_tombstone: true, inserted: false },
    ]);
    const record = makeEvidence();
    const result = await new PostgresHubAdapter(db).recordEvidence(record);
    expect(result).toEqual({
      scopeId: SCOPE,
      evidenceId: record.id,
      inserted: false,
      blockedByTombstone: true,
    });
    const call = db.last();
    assertParameterized(call);
    assertNoInterpolation(call, [SCOPE, EMBEDDER, record.content as string, record.id]);
    expect(call.params[0]).toBe(SCOPE);
    expect(call.params[1]).toBe(record.id);
    expect(call.params[22]).toBe(normalizeValueKey(record.content as string));
    expect(call.sql).toContain("WHERE scope_id = $1 AND value_hash = $23");
    expect(call.sql).toContain("WHERE NOT EXISTS (SELECT 1 FROM blocked)");
    expect(call.sql).toContain("ON CONFLICT (evidence_id) DO NOTHING");
    expect(call.sql).not.toContain("DO UPDATE");
  });

  test("idempotent evidence re-offer reports inserted:false without a tombstone", async () => {
    const db = newMock().onSql("INSERT INTO evidence", [
      { blocked_by_tombstone: false, inserted: false },
    ]);
    const result = await new PostgresHubAdapter(db).recordEvidence(makeEvidence());
    expect(result.inserted).toBe(false);
    expect(result.blockedByTombstone).toBe(false);
  });

  test("assertBelief checks both content and claim value keys", async () => {
    const db = newMock().onSql("INSERT INTO beliefs", [
      { blocked_by_tombstone: true, inserted: false },
    ]);
    const record = makeBelief();
    const result = await new PostgresHubAdapter(db).assertBelief(record);
    expect(result.blockedByTombstone).toBe(true);
    const call = db.last();
    assertParameterized(call);
    assertNoInterpolation(call, [SCOPE, record.content, record.claimKey, record.id]);
    expect(call.params[0]).toBe(SCOPE);
    expect(call.params[23]).toBe(normalizeValueKey(record.content));
    expect(call.params[24]).toBe(normalizeClaimValueKey(record.claimKey, record.content));
    expect(call.sql).toContain("value_hash = $24 OR value_hash = $25");
    expect(call.sql).toContain("ON CONFLICT (belief_id) DO NOTHING");
  });
});

describe("tombstones", () => {
  test("derives the value key and sequence, then upserts scope-first", async () => {
    const db = newMock()
      .onSql("SELECT COALESCE(MAX(seq)", [{ seq: 4 }])
      .onSql("INSERT INTO tombstones", [{ tombstone_id: "ts_marker", seq: 4 }]);
    const adapter = new PostgresHubAdapter(db);
    const result = await adapter.insertTombstone({
      scopeId: SCOPE,
      valueText: "Reisekosten Richtlinie",
      targetId: "ev_marker_record_1",
      reason: "gdpr_erasure",
      signedBy: "pr_alice",
      signature: "sig_ts",
      createdAt: 1_700_000_000_300,
    });
    expect(db.transactions).toBe(1);
    expect(db.calls).toHaveLength(2);
    const expectedHash = normalizeValueKey("Reisekosten Richtlinie");
    const expectedId = `ts_${sha256Hex(`${SCOPE}:${expectedHash}:4`).slice(0, 24)}`;
    expect(result).toEqual({
      tombstoneId: expectedId,
      valueHash: expectedHash,
      seq: 4,
      inserted: true,
      stale: false,
    });
    const selectCall = db.calls[0] as RecordedCall;
    assertParameterized(selectCall);
    expect(selectCall.params).toEqual([SCOPE]);
    const insertCall = db.last();
    assertParameterized(insertCall);
    assertNoInterpolation(insertCall, [SCOPE, expectedHash, expectedId]);
    expect(insertCall.params[0]).toBe(SCOPE);
    expect(insertCall.params[2]).toBe(expectedHash);
    expect(insertCall.sql).toContain("ON CONFLICT (scope_id, value_hash) DO UPDATE");
    expect(insertCall.sql).toContain("WHERE excluded.seq > tombstones.seq");
  });

  test("an older re-offer is stale and writes nothing", async () => {
    const db = newMock().onSql("INSERT INTO tombstones", []);
    const result = await new PostgresHubAdapter(db).insertTombstone({
      scopeId: SCOPE,
      valueHash: "a".repeat(64),
      reason: "superseded",
      signedBy: "pr_alice",
      signature: "sig_ts",
      createdAt: 1_700_000_000_400,
      seq: 1,
    });
    expect(result.inserted).toBe(false);
    expect(result.stale).toBe(true);
    expect(db.calls).toHaveLength(1);
  });
});

describe("work-order lease", () => {
  test("uses FOR UPDATE SKIP LOCKED and returns the claimed attempt", async () => {
    const db = newMock().onSql("FOR UPDATE SKIP LOCKED", [
      { work_order_id: "wo_marker_1", attempt: 2, lease_expires_at: 1_700_000_030_000 },
    ]);
    const adapter = new PostgresHubAdapter(db);
    const claim = await adapter.claimWorkOrder({
      scopeId: SCOPE,
      leaseOwner: "worker-marker-1",
      leaseMs: 30_000,
      now: 1_700_000_000_000,
    });
    expect(claim).toEqual({
      claimed: true,
      workOrderId: "wo_marker_1",
      attempt: 2,
      leaseExpiresAt: 1_700_000_030_000,
    });
    expect(db.transactions).toBe(1);
    const call = db.last();
    expect(call.sql).toContain("FOR UPDATE SKIP LOCKED");
    expect(call.sql).toContain("ORDER BY w.created_at ASC");
    assertParameterized(call);
    assertNoInterpolation(call, [SCOPE, "worker-marker-1", "wo_marker_1"]);
    expect(call.params[0]).toBe(SCOPE);
    expect(call.params[1]).toBe("worker-marker-1");
    expect(call.params[2]).toBe(1_700_000_030_000);
    expect(call.params[3]).toBe(1_700_000_000_000);
    expect(call.params[4]).toBeNull();
  });

  test("second claimant gets already_claimed and can target an explicit order", async () => {
    const db = newMock().onSql("FOR UPDATE SKIP LOCKED", []);
    const claim = await new PostgresHubAdapter(db).claimWorkOrder({
      scopeId: SCOPE,
      leaseOwner: "worker-marker-2",
      workOrderId: "wo_marker_2",
      now: 1,
    });
    expect(claim).toEqual({ claimed: false, reason: "already_claimed" });
    const call = db.last();
    assertNoInterpolation(call, ["wo_marker_2"]);
    expect(call.params[4]).toBe("wo_marker_2");
    expect(call.sql).toContain("$5::text IS NULL OR w.work_order_id = $5");
  });
});

describe("hybridSearchSql", () => {
  test("filters by scope before k and binds every value", () => {
    const adapter = new PostgresHubAdapter(newMock());
    const { sql, params } = adapter.hybridSearchSql({
      scopeId: SCOPE,
      query: QUERY,
      queryVector: new Float32Array([0.125, -0.5, 0.75]),
      embedderId: EMBEDDER,
      k: 5,
    });
    const call: RecordedCall = { sql, params };
    assertParameterized(call);
    assertNoInterpolation(call, [SCOPE, QUERY, EMBEDDER, "0.125"]);
    expect(params[0]).toBe(SCOPE);
    expect(params[5]).toBe(5);
    expect(params[2]).toBe(32);
    expect(params[3]).toBe("[0.125,-0.5,0.75]");
    expect(params[4]).toBe(EMBEDDER);
    expect(sql).toContain("ts_rank_cd");
    expect(sql).toContain("websearch_to_tsquery");
    expect(sql).toContain("v.vec <=> $4::vector");
    expect(sql).toContain("NOT EXISTS");
    expect(sql).toContain("vector_dims($4::vector) = v.dim");
    expect(sql.indexOf("e.scope_id = $1")).toBeLessThan(sql.indexOf("LIMIT $3"));
    const vectorArm = sql.indexOf("vec AS (");
    expect(vectorArm).toBeGreaterThan(sql.indexOf("e.scope_id = $1"));
    expect(sql.indexOf("v.scope_id = $1", vectorArm)).toBeLessThan(sql.indexOf("LIMIT $3", vectorArm));
    expect(sql.trimEnd().endsWith("LIMIT $6")).toBe(true);
  });

  test("lexical-only search binds null vector and embedder", () => {
    const adapter = new PostgresHubAdapter(newMock());
    const { sql, params } = adapter.hybridSearchSql({ scopeId: SCOPE, query: QUERY });
    expect(params).toEqual([SCOPE, QUERY, 40, null, null, 10]);
    expect(sql).not.toContain(SCOPE);
    expect(sql).not.toContain(QUERY);
  });

  test("a query vector without an embedder is refused", () => {
    const adapter = new PostgresHubAdapter(newMock());
    expect(() =>
      adapter.hybridSearchSql({ scopeId: SCOPE, query: QUERY, queryVector: [0.1, 0.2] }),
    ).toThrow(PostgresAdapterError);
  });

  test("toPgVectorLiteral rejects empty and non-finite vectors", () => {
    expect(toPgVectorLiteral([1, 2, 3])).toBe("[1,2,3]");
    expect(() => toPgVectorLiteral([])).toThrow(PostgresAdapterError);
    expect(() => toPgVectorLiteral([Number.NaN])).toThrow(PostgresAdapterError);
  });
});

describe("deletion receipts", () => {
  test("stores one signed receipt per replica, idempotently", async () => {
    const db = newMock().onSql("INSERT INTO deletion_receipts", [{ receipt_id: "rcpt_marker" }]);
    const adapter = new PostgresHubAdapter(db);
    const result = await adapter.recordDeletionReceipt({
      scopeId: SCOPE,
      requestedBy: "pr_dpo",
      subject: "data-subject:42",
      targets: [{ kind: "evidence", id: "ev_marker_record_1", contentHash: "9f2" }],
      normalizedKeys: ["sha256:marker"],
      tombstones: ["ts_marker"],
      retracted: ["bl_marker"],
      survivors: [],
      cryptoShredded: true,
      auditLeaf: { seq: 91_822, entryHash: "ab".repeat(32) },
      replica: "hub-marker-eu-1",
      at: 1_700_000_000_500,
      signature: "sig_receipt",
    });
    expect(result.inserted).toBe(true);
    const call = db.last();
    assertParameterized(call);
    assertNoInterpolation(call, [SCOPE, "data-subject:42", "hub-marker-eu-1", "sig_receipt"]);
    expect(call.params[0]).toBe(SCOPE);
    expect(call.params[10]).toBe(true);
    expect(call.params[11]).toBe(91_822);
    expect(call.params[13]).toBe("hub-marker-eu-1");
    expect(call.params[14]).toBe(1_700_000_000_500);
    expect(call.sql).toContain("ON CONFLICT (scope_id, subject, replica) DO NOTHING");
  });

  test("a duplicate receipt does not overwrite the signed original", async () => {
    const db = newMock().onSql("INSERT INTO deletion_receipts", []);
    const result = await new PostgresHubAdapter(db).recordDeletionReceipt({
      scopeId: SCOPE,
      subject: "data-subject:42",
      targets: [],
      normalizedKeys: [],
      tombstones: [],
      retracted: [],
      survivors: [],
      cryptoShredded: false,
      replica: "hub-marker-eu-1",
      at: 1,
      signature: "sig_receipt",
    });
    expect(result.inserted).toBe(false);
    expect(db.last().sql).not.toContain("DO UPDATE");
  });
});

function makeAuditEntry(
  seq: number,
  prevHash: string,
  payloadHash: string,
  signer: ReturnType<typeof generateKeypair>,
  createdAt: number,
): PgRow {
  const body = {
    seq,
    scopeId: SCOPE,
    entryType: "evidence.record",
    targetId: null,
    payloadHash,
    prevHash,
    signedBy: signer.principalId,
    createdAt,
  };
  const entryHash = sha256Hex(canonicalize(body));
  const signature = signPayload(entryHash, signer.privateKeyPem);
  return {
    scope_id: SCOPE,
    entry_type: "evidence.record",
    target_id: null,
    payload_hash: payloadHash,
    prev_hash: prevHash,
    entry_hash: entryHash,
    signature,
    signed_by: signer.principalId,
    created_at: createdAt,
    seq,
  };
}

describe("verifyAuditChain", () => {
  const alice = generateKeypair("pr_audit_alice", "curator");
  const bob = generateKeypair("pr_audit_bob", "agent");
  const first = makeAuditEntry(1, ZERO_HASH, "payload_1", alice, 1_700_000_000_000);
  const second = makeAuditEntry(2, String(first.entry_hash), "payload_2", bob, 1_700_000_000_001);
  const principals: PgRow[] = [
    { principal_id: alice.principalId, public_key_pem: alice.publicKeyPem },
    { principal_id: bob.principalId, public_key_pem: bob.publicKeyPem },
  ];

  test("accepts a valid chain and returns its head hash", async () => {
    const db = newMock()
      .onSql("FROM audit_log", [first, second])
      .onSql("FROM principals", principals);
    const result = await new PostgresHubAdapter(db).verifyAuditChain();
    expect(result.ok).toBe(true);
    expect(result.failures).toEqual([]);
    expect(result.auditEntries).toBe(2);
    expect(result.headHash).toBe(String(second.entry_hash));
  });

  test("detects a tampered payload and a broken prev-hash link", async () => {
    const tampered = { ...second, payload_hash: "payload_tampered" };
    const db = newMock()
      .onSql("FROM audit_log", [first, tampered])
      .onSql("FROM principals", principals);
    const result = await new PostgresHubAdapter(db).verifyAuditChain();
    expect(result.ok).toBe(false);
    expect(result.failures).toContain("audit 2: entry_hash mismatch");
  });

  test("detects a reordered chain", async () => {
    const db = newMock()
      .onSql("FROM audit_log", [second, first])
      .onSql("FROM principals", principals);
    const result = await new PostgresHubAdapter(db).verifyAuditChain();
    expect(result.ok).toBe(false);
    expect(result.failures.length).toBeGreaterThan(0);
  });

  test("scope filtering is parameterised and a missing signer fails", async () => {
    const db = newMock()
      .onSql("FROM audit_log", [first, second])
      .onSql("FROM principals WHERE principal_id", [])
      .onSql("FROM principals ORDER BY principal_id", [
        { principal_id: alice.principalId, public_key_pem: alice.publicKeyPem },
      ]);
    const result = await new PostgresHubAdapter(db).verifyAuditChain({ scopeId: SCOPE });
    expect(result.ok).toBe(false);
    expect(result.failures).toContain("audit 2: signer pr_audit_bob missing");
    const auditCall = db.calls[0] as RecordedCall;
    expect(auditCall.sql).toContain("WHERE scope_id = $1");
    expect(auditCall.params).toEqual([SCOPE]);
    assertNoInterpolation(auditCall, [SCOPE]);
  });

  test("verifySignatures:false performs a hash-only check with no key lookup", async () => {
    const db = newMock().onSql("FROM audit_log", [first, second]);
    const result = await new PostgresHubAdapter(db).verifyAuditChain({
      verifySignatures: false,
    });
    expect(result.ok).toBe(true);
    expect(db.calls).toHaveLength(1);
  });
});
