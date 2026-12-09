/**
 * Live Postgres 16 + pgvector conformance for the hub adapter.
 *
 * Hermetic by default: with no `CORTEX_PG_URL` the whole suite skips, so
 * offline CI never needs a database. Set `CORTEX_PG_URL` to a real Postgres 16
 * server with `pgvector` (e.g. `docker.io/pgvector/pgvector:pg16`) to run:
 *
 *   CORTEX_PG_URL=postgres://postgres:cortex_test@127.0.0.1:15432/cortex \
 *     bun test packages/storage-postgres/test
 *
 * Every id is suffixed with a per-run nonce so the suite is repeatable against
 * a long-lived database, and every fixture lives in two disjoint tenant scopes
 * (`scope:alpha:*`, `scope:beta:*`) so cross-tenant leaks are observable.
 */

import { afterAll, beforeAll, describe, expect, test } from "bun:test";

import {
  type BeliefRecord,
  type EvidenceRecord,
  type PrincipalKeypair,
  ZERO_HASH,
  canonicalize,
  generateKeypair,
  normalizeValueKey,
  sha256Hex,
  signPayload,
  verifySignature,
} from "@mocaos/cortex-core";

import {
  BunSqlPgClient,
  PostgresHubAdapter,
  toPgVectorLiteral,
  type PgRow,
} from "../src/index.ts";

const PG_URL = process.env.CORTEX_PG_URL;
const DIM = 256;
const EMBEDDER = "embedder-live-256";
const RUN = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
const SCOPE_ALPHA = `scope:alpha:${RUN}`;
const SCOPE_BETA = `scope:beta:${RUN}`;
const TERM = "reisekostenrichtlinie";

function makeEvidence(overrides: Partial<EvidenceRecord> = {}): EvidenceRecord {
  return {
    id: `ev_${RUN}`,
    scopeId: SCOPE_ALPHA,
    content: `Reisekostenrichtlinie ${RUN}`,
    contentHash: sha256Hex(`evidence-${RUN}`),
    sourceUri: `https://example.test/${RUN}`,
    sourceClass: "primary_document",
    recordedBy: `pr_live_${RUN}`,
    assertedBy: `pr_live_${RUN}`,
    retrievedAt: 1_700_000_000_000,
    validAt: 1_700_000_000_000,
    recordedAt: 1_700_000_000_100,
    status: "active",
    integrity: "trusted_human",
    embedderId: EMBEDDER,
    dim: DIM,
    cryptoShred: true,
    signature: `sig_ev_${RUN}`,
    seq: 1,
    metadata: { run: RUN },
    ...overrides,
  };
}

function makeBelief(overrides: Partial<BeliefRecord> = {}): BeliefRecord {
  return {
    id: `bl_${RUN}`,
    scopeId: SCOPE_ALPHA,
    kind: "fact",
    claimKey: `travel.cost.policy.${RUN}`,
    content: `Reisekostenrichtlinie ${RUN}`,
    contentHash: sha256Hex(`belief-${RUN}`),
    normalizedContent: `reisekostenrichtlinie ${RUN}`,
    normalizedClaim: `travel cost policy ${RUN}`,
    integrity: "agent_derived",
    standing: "proposed",
    authorPrincipalId: `pr_live_${RUN}`,
    ownerPrincipalId: `pr_live_${RUN}`,
    recordedAt: 1_700_000_000_200,
    payloadHash: `payload_${RUN}`,
    signature: `sig_bl_${RUN}`,
    seq: 1,
    ...overrides,
  };
}

/** One-hot unit vector: distinct directions, legal for cosine distance. */
function unitVector(index: number): Float32Array {
  const vector = new Float32Array(DIM);
  vector[index] = 1;
  return vector;
}

describe.skipIf(!PG_URL)("live postgres 16 + pgvector", () => {
  let client!: BunSqlPgClient;
  let adapter!: PostgresHubAdapter;
  let firstMigration!: { dim: number; statements: number };
  let secondMigration!: { dim: number; statements: number };
  let alphaEvidence!: EvidenceRecord;
  let betaEvidence!: EvidenceRecord;
  let alphaBelief!: BeliefRecord;
  let betaBelief!: BeliefRecord;
  let signer!: PrincipalKeypair;

  const alphaIds = new Set<string>();
  const betaIds = new Set<string>();

  async function insertScope(scopeId: string, name: string): Promise<void> {
    await client.query(
      `INSERT INTO scopes (scope_id, name, kind, parent_scope_id, policy_json, created_at, created_by)
       VALUES ($1, $2, 'team', NULL, $3, $4, $5)
       ON CONFLICT (scope_id) DO NOTHING`,
      [scopeId, name, canonicalize({ visibility: "private" }), Date.now(), `pr_live_${RUN}`],
    );
  }

  async function insertPrincipal(keypair: PrincipalKeypair): Promise<void> {
    await client.query(
      `INSERT INTO principals (
         principal_id, kind, public_key_pem, private_key_pem, key_id,
         machine_id, owner_principal_id, revoked_at, created_at
       ) VALUES ($1, $2, $3, $4, $5, NULL, NULL, NULL, $6)
       ON CONFLICT (principal_id) DO NOTHING`,
      [
        keypair.principalId,
        keypair.kind,
        keypair.publicKeyPem,
        keypair.privateKeyPem,
        keypair.keyId,
        Date.now(),
      ],
    );
  }

  async function insertVector(ownerId: string, ownerType: "evidence" | "belief", scopeId: string, vec: Float32Array): Promise<void> {
    await client.query(
      `INSERT INTO vectors (
         owner_id, owner_type, scope_id, embedder_id, dim, vec,
         binary_bits, int8_bits, float_bits
       ) VALUES ($1, $2, $3, $4, $5, $6::vector, $7, NULL, NULL)
       ON CONFLICT (owner_id) DO NOTHING`,
      [ownerId, ownerType, scopeId, EMBEDDER, DIM, toPgVectorLiteral(vec), new Uint8Array(32)],
    );
  }

  function ids(rows: PgRow[]): string[] {
    return rows.map((row) => String(row.id));
  }

  beforeAll(async () => {
    client = new BunSqlPgClient({ url: PG_URL as string, max: 4 });
    adapter = new PostgresHubAdapter(client, { dim: DIM });

    // Requirement: migrate once, then prove idempotency by migrating again.
    firstMigration = await adapter.migrate(DIM);
    secondMigration = await adapter.migrate(DIM);

    await insertScope(SCOPE_ALPHA, `Alpha ${RUN}`);
    await insertScope(SCOPE_BETA, `Beta ${RUN}`);
    signer = generateKeypair(`pr_audit_live_${RUN}`, "curator");
    await insertPrincipal(signer);

    alphaEvidence = makeEvidence({
      id: `ev_alpha_${RUN}`,
      scopeId: SCOPE_ALPHA,
      content: `Reisekostenrichtlinie Alpha geheim ${RUN}`,
      seq: 1,
    });
    betaEvidence = makeEvidence({
      id: `ev_beta_${RUN}`,
      scopeId: SCOPE_BETA,
      content: `Reisekostenrichtlinie Beta geheim ${RUN}`,
      contentHash: sha256Hex(`evidence-beta-${RUN}`),
      seq: 1,
    });
    alphaBelief = makeBelief({
      id: `bl_alpha_${RUN}`,
      scopeId: SCOPE_ALPHA,
      content: `Reisekostenrichtlinie Alpha belief ${RUN}`,
      seq: 1,
    });
    betaBelief = makeBelief({
      id: `bl_beta_${RUN}`,
      scopeId: SCOPE_BETA,
      content: `Reisekostenrichtlinie Beta belief ${RUN}`,
      contentHash: sha256Hex(`belief-beta-${RUN}`),
      seq: 1,
    });

    expect((await adapter.recordEvidence(alphaEvidence)).inserted).toBe(true);
    expect((await adapter.recordEvidence(betaEvidence)).inserted).toBe(true);
    expect((await adapter.assertBelief(alphaBelief)).inserted).toBe(true);
    expect((await adapter.assertBelief(betaBelief)).inserted).toBe(true);

    await insertVector(alphaEvidence.id, "evidence", SCOPE_ALPHA, unitVector(0));
    await insertVector(alphaBelief.id, "belief", SCOPE_ALPHA, unitVector(1));
    // Same directions as alpha on purpose: only the scope predicate can stop
    // these from leaking into alpha's vector arm.
    await insertVector(betaEvidence.id, "evidence", SCOPE_BETA, unitVector(0));
    await insertVector(betaBelief.id, "belief", SCOPE_BETA, unitVector(1));

    for (const id of [alphaEvidence.id, alphaBelief.id]) alphaIds.add(id);
    for (const id of [betaEvidence.id, betaBelief.id]) betaIds.add(id);
  });

  afterAll(async () => {
    await client?.close();
  });

  test("migrate(256) runs cleanly and is idempotent", async () => {
    expect(firstMigration.dim).toBe(DIM);
    expect(firstMigration.statements).toBeGreaterThan(20);
    expect(secondMigration).toEqual(firstMigration);

    const health = await adapter.healthCheck();
    expect(health.ok).toBe(true);
    expect(health.failures).toEqual([]);
    expect(health.serverVersionNum).toBeGreaterThanOrEqual(160_000);
    expect(health.vectorInstalled).toBe(true);
    expect(health.vectorVersion).not.toBeNull();
  });

  test("real tsvector GIN and pgvector HNSW indexes exist after migrate", async () => {
    const result = await client.query(
      `SELECT indexname FROM pg_indexes
       WHERE schemaname = 'public'
         AND tablename IN ('evidence', 'beliefs', 'vectors')
       ORDER BY indexname`,
    );
    const names = result.rows.map((row) => String(row.indexname));
    expect(names).toContain("evidence_tsv_gin");
    expect(names).toContain("evidence_tsv_active_gin");
    expect(names).toContain("beliefs_tsv_gin");
    expect(names).toContain("beliefs_tsv_live_gin");
    expect(names).toContain("vectors_vec_hnsw_idx");
  });

  test("lexical FTS is scope-first with zero cross-tenant leaks", async () => {
    const alpha = adapter.hybridSearchSql({ scopeId: SCOPE_ALPHA, query: TERM, k: 10 });
    const alphaRows = (await client.query(alpha.sql, alpha.params)).rows;
    expect(ids(alphaRows)).toContain(alphaEvidence.id);
    expect(ids(alphaRows)).toContain(alphaBelief.id);
    for (const id of ids(alphaRows)) {
      expect(alphaIds.has(id)).toBe(true);
      expect(betaIds.has(id)).toBe(false);
    }

    const beta = adapter.hybridSearchSql({ scopeId: SCOPE_BETA, query: TERM, k: 10 });
    const betaRows = (await client.query(beta.sql, beta.params)).rows;
    expect(ids(betaRows)).toContain(betaEvidence.id);
    for (const id of ids(betaRows)) {
      expect(betaIds.has(id)).toBe(true);
      expect(alphaIds.has(id)).toBe(false);
    }
  });

  test("pgvector <=> hybrid arm is scope-first with zero cross-tenant leaks", async () => {
    const alpha = adapter.hybridSearchSql({
      scopeId: SCOPE_ALPHA,
      query: TERM,
      queryVector: unitVector(0),
      embedderId: EMBEDDER,
      k: 10,
    });
    const alphaRows = (await client.query(alpha.sql, alpha.params)).rows;
    expect(ids(alphaRows)).toContain(alphaEvidence.id);
    for (const id of ids(alphaRows)) {
      expect(alphaIds.has(id)).toBe(true);
      expect(betaIds.has(id)).toBe(false);
    }
    // The beta evidence sits at cosine distance ~0 from the query vector, so it
    // would rank first if the scope predicate were missing.
    const nearest = alphaRows.find((row) => String(row.id) === alphaEvidence.id);
    expect(nearest).toBeDefined();
    expect(Number(nearest?.vec_score)).toBeGreaterThan(0.99);

    const beta = adapter.hybridSearchSql({
      scopeId: SCOPE_BETA,
      query: TERM,
      queryVector: unitVector(0),
      embedderId: EMBEDDER,
      k: 10,
    });
    const betaRows = (await client.query(beta.sql, beta.params)).rows;
    expect(ids(betaRows)).toContain(betaEvidence.id);
    for (const id of ids(betaRows)) {
      expect(betaIds.has(id)).toBe(true);
      expect(alphaIds.has(id)).toBe(false);
    }
  });

  test("value-keyed tombstone rejects re-ingestion at the DB boundary, per scope", async () => {
    const valueText = `Reisekosten Tombstone ${RUN}`;
    const tombstone = await adapter.insertTombstone({
      scopeId: SCOPE_ALPHA,
      valueText,
      targetId: alphaEvidence.id,
      reason: "gdpr_erasure",
      signedBy: signer.principalId,
      signature: signPayload(valueText, signer.privateKeyPem),
      createdAt: 1_700_000_001_000,
    });
    expect(tombstone.inserted).toBe(true);
    expect(tombstone.stale).toBe(false);
    expect(tombstone.valueHash).toBe(normalizeValueKey(valueText));

    const blocked = await adapter.recordEvidence(
      makeEvidence({
        id: `ev_reingest_${RUN}`,
        scopeId: SCOPE_ALPHA,
        content: valueText,
        seq: 50,
      }),
    );
    expect(blocked.blockedByTombstone).toBe(true);
    expect(blocked.inserted).toBe(false);

    const stored = await client.query(
      "SELECT count(*)::int AS n FROM evidence WHERE evidence_id = $1",
      [`ev_reingest_${RUN}`],
    );
    expect(Number(stored.rows[0]?.n)).toBe(0);

    // The same content in another scope is unaffected: tombstones are scoped.
    const otherScope = await adapter.recordEvidence(
      makeEvidence({
        id: `ev_beta_tombstone_${RUN}`,
        scopeId: SCOPE_BETA,
        content: valueText,
        seq: 50,
      }),
    );
    expect(otherScope.blockedByTombstone).toBe(false);
    expect(otherScope.inserted).toBe(true);

    // A stale re-offer of an older tombstone sequence writes nothing.
    const stale = await adapter.insertTombstone({
      scopeId: SCOPE_ALPHA,
      valueHash: tombstone.valueHash,
      reason: "older",
      signedBy: signer.principalId,
      signature: "sig_stale",
      createdAt: 1,
      seq: 1,
    });
    expect(stale.stale).toBe(true);
  });

  test("concurrent claimWorkOrder: FOR UPDATE SKIP LOCKED lets exactly one win", async () => {
    const workOrderId = `wo_live_${RUN}`;
    await client.query(
      `INSERT INTO work_orders (
         work_order_id, scope_id, kind, operation_json, status, created_by,
         created_at, lease_owner, lease_expires_at, heartbeat_at, attempt,
         result_json, updated_at
       ) VALUES ($1, $2, $3, $4, 'open', $5, $6, NULL, NULL, NULL, 0, NULL, $6)
       ON CONFLICT (work_order_id) DO NOTHING`,
      [
        workOrderId,
        SCOPE_ALPHA,
        "embed.evidence",
        canonicalize({ evidenceId: alphaEvidence.id }),
        signer.principalId,
        1_700_000_002_000,
      ],
    );

    const second = new BunSqlPgClient({ url: PG_URL as string, max: 1 });
    try {
      const secondAdapter = new PostgresHubAdapter(second, { dim: DIM });
      const [left, right] = await Promise.all([
        adapter.claimWorkOrder({
          scopeId: SCOPE_ALPHA,
          leaseOwner: `worker-a-${RUN}`,
          workOrderId,
          leaseMs: 30_000,
          now: 1_700_000_003_000,
        }),
        secondAdapter.claimWorkOrder({
          scopeId: SCOPE_ALPHA,
          leaseOwner: `worker-b-${RUN}`,
          workOrderId,
          leaseMs: 30_000,
          now: 1_700_000_003_000,
        }),
      ]);

      const winners = [left, right].filter((claim) => claim.claimed);
      expect(winners).toHaveLength(1);
      const loser = [left, right].find((claim) => !claim.claimed);
      expect(loser?.reason).toBe("already_claimed");

      const row = await client.query(
        "SELECT status, attempt FROM work_orders WHERE work_order_id = $1",
        [workOrderId],
      );
      expect(row.rows[0]?.status).toBe("claimed");
      expect(Number(row.rows[0]?.attempt)).toBe(1);

      // A third claim for the same still-leased order loses too.
      const third = await adapter.claimWorkOrder({
        scopeId: SCOPE_ALPHA,
        leaseOwner: `worker-c-${RUN}`,
        workOrderId,
        now: 1_700_000_004_000,
      });
      expect(third.claimed).toBe(false);
    } finally {
      await second.close();
    }
  });

  test("signed deletion receipt persists, verifies and is append-only", async () => {
    const receiptBody = {
      scopeId: SCOPE_ALPHA,
      requestedBy: `pr_dpo_${RUN}`,
      subject: `data-subject:${RUN}`,
      targets: [{ kind: "evidence" as const, id: alphaEvidence.id, contentHash: alphaEvidence.contentHash }],
      normalizedKeys: [normalizeValueKey(alphaEvidence.content as string)],
      tombstones: [`ts_${RUN}`],
      retracted: [],
      survivors: [],
      cryptoShredded: true,
      replica: `hub-eu-${RUN}`,
      at: 1_700_000_005_000,
    };
    const signature = signPayload(canonicalize(receiptBody), signer.privateKeyPem);

    const written = await adapter.recordDeletionReceipt({ ...receiptBody, signature });
    expect(written.inserted).toBe(true);

    const duplicate = await adapter.recordDeletionReceipt({ ...receiptBody, signature });
    expect(duplicate.inserted).toBe(false);
    expect(duplicate.receiptId).toBe(written.receiptId);

    const stored = await client.query(
      `SELECT receipt_id, subject, replica, signature, crypto_shredded,
              targets_json, normalized_keys_json
       FROM deletion_receipts WHERE receipt_id = $1`,
      [written.receiptId],
    );
    expect(stored.rows).toHaveLength(1);
    const row = stored.rows[0] as PgRow;
    expect(row.subject).toBe(receiptBody.subject);
    expect(row.crypto_shredded).toBe(true);
    expect(verifySignature(canonicalize(receiptBody), String(row.signature), signer.publicKeyPem)).toBe(true);

    let appendOnly = false;
    try {
      await client.query("UPDATE deletion_receipts SET subject = 'tampered' WHERE receipt_id = $1", [
        written.receiptId,
      ]);
    } catch (error) {
      appendOnly = String(error).includes("append-only");
    }
    expect(appendOnly).toBe(true);
  });

  test("hash-chained audit log verifies against stored principals", async () => {
    // audit_log.seq is a global primary key, so a repeatable run appends after
    // the existing head instead of colliding with seq 1.
    const head = await client.query("SELECT COALESCE(MAX(seq), 0) AS max_seq FROM audit_log");
    const startSeq = Number(head.rows[0]?.max_seq ?? 0) + 1;
    const entries: Array<{ seq: number; payloadHash: string; createdAt: number }> = [
      { seq: startSeq, payloadHash: sha256Hex(`payload-1-${RUN}`), createdAt: 1_700_000_006_000 },
      { seq: startSeq + 1, payloadHash: sha256Hex(`payload-2-${RUN}`), createdAt: 1_700_000_006_001 },
    ];
    let prevHash = ZERO_HASH;
    for (const entry of entries) {
      const body = {
        seq: entry.seq,
        scopeId: SCOPE_ALPHA,
        entryType: "evidence.record",
        targetId: alphaEvidence.id,
        payloadHash: entry.payloadHash,
        prevHash,
        signedBy: signer.principalId,
        createdAt: entry.createdAt,
      };
      const entryHash = sha256Hex(canonicalize(body));
      const signature = signPayload(entryHash, signer.privateKeyPem);
      await client.query(
        `INSERT INTO audit_log (
           seq, scope_id, entry_type, target_id, payload_hash, prev_hash,
           entry_hash, signature, signed_by, created_at, metadata_json
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, NULL)`,
        [
          entry.seq,
          SCOPE_ALPHA,
          body.entryType,
          body.targetId,
          entry.payloadHash,
          prevHash,
          entryHash,
          signature,
          signer.principalId,
          entry.createdAt,
        ],
      );
      prevHash = entryHash;
    }

    const result = await adapter.verifyAuditChain({ scopeId: SCOPE_ALPHA });
    expect(result.failures).toEqual([]);
    expect(result.ok).toBe(true);
    expect(result.auditEntries).toBe(entries.length);
    expect(result.headHash).toBe(prevHash);

    let appendOnly = false;
    try {
      await client.query("UPDATE audit_log SET payload_hash = 'tampered' WHERE seq = $1", [
        startSeq,
      ]);
    } catch (error) {
      appendOnly = String(error).includes("append-only");
    }
    expect(appendOnly).toBe(true);
  });
});

describe.skipIf(Boolean(PG_URL))("live postgres autoskip marker", () => {
  test("CORTEX_PG_URL is unset, so the live suite stays hermetic", () => {
    expect(process.env.CORTEX_PG_URL).toBeUndefined();
  });
});
