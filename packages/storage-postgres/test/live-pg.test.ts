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
  openDatabase,
  sha256Hex,
  signPayload,
  verifySignature,
} from "@mocaos/cortex-core";

import {
  ADDITIVE_DERIVED_TABLES,
  BunSqlPgClient,
  PostgresHubAdapter,
  createSqliteLogicalTarget,
  importScopeIntoSqlite,
  toPgVectorLiteral,
  verifyLogicalDigest,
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

  /** Seed one evidence-keyed derived cluster so forget() has something to scrub. */
  async function seedDerived(scopeId: string, evidenceId: string, suffix: string): Promise<void> {
    await client.query(
      `INSERT INTO enrichment_state (
         evidence_id, scope_id, content_hash, model_id, status,
         entities_extracted, relations_extracted, beliefs_extracted, enriched_at
       ) VALUES ($1, $2, $3, $4, 'enriched', 1, 1, 1, 1)`,
      [evidenceId, scopeId, `hash-${suffix}`, `model-${RUN}`],
    );
    await client.query(
      `INSERT INTO evidence_context (
         evidence_id, scope_id, context_text, model_id, embedder_id, dim,
         binary_bits, float_bits, updated_at
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 1)`,
      [
        evidenceId,
        scopeId,
        `ctx-${suffix}`,
        `model-${RUN}`,
        EMBEDDER,
        DIM,
        new Uint8Array(DIM / 8),
        new Uint8Array(DIM * 4),
      ],
    );
    await client.query(
      `INSERT INTO join_key_mentions (
         id, scope_id, evidence_id, family, normalized_key, surface,
         start_offset, content_hash, created_at
       ) VALUES ($1, $2, $3, 'invoice', $4, 'INV-42', 0, $5, 1)`,
      [`jkm_${suffix}`, scopeId, evidenceId, `key-${suffix}`, `hash-${suffix}`],
    );
    await client.query(
      `INSERT INTO community_summaries (
         scope_id, community_id, title, summary, entity_names_json,
         evidence_ids_json, size, cohesion, belief_id, model_id, updated_at
       ) VALUES ($1, $2, $3, $4, '[]', $5, 1, 0.5, NULL, $6, 1)`,
      [
        scopeId,
        `comm_${suffix}`,
        `Community ${suffix}`,
        `Summary ${suffix}`,
        JSON.stringify([evidenceId]),
        `model-${RUN}`,
      ],
    );
    await client.query(
      `INSERT INTO community_summary_vectors (
         scope_id, community_id, embedder_id, dim, binary_bits, float_bits, updated_at
       ) VALUES ($1, $2, $3, $4, $5, $6, 1)`,
      [
        scopeId,
        `comm_${suffix}`,
        EMBEDDER,
        DIM,
        new Uint8Array(DIM / 8),
        new Uint8Array(DIM * 4),
      ],
    );
    await client.query(
      `INSERT INTO entity_aliases (scope_id, normalized_alias, entity_id, alias_display)
       VALUES ($1, $2, $3, $4)`,
      [scopeId, `alias_${suffix}`, `ent_${suffix}`, `Alias ${suffix}`],
    );
    await client.query(
      `INSERT INTO subject_mentions (
         id, scope_id, evidence_id, sentence_index, start_offset, end_offset,
         entity_id, surface, normalized_surface, mention_class, sentence_text, created_at
       ) VALUES ($1, $2, $3, 0, 0, 1, $4, $5, $6, 'subject', 'sentence', 1)`,
      [`sm_${suffix}`, scopeId, evidenceId, `ent_${suffix}`, "Surface", "surface"],
    );
    await client.query(
      `INSERT INTO claim_facets (
         id, scope_id, evidence_id, subject_entity_id, claim_key, attribute,
         content_hash, created_at
       ) VALUES ($1, $2, $3, $4, 'claim.key', 'attr', $5, 1)`,
      [`cf_${suffix}`, scopeId, evidenceId, `ent_${suffix}`, `hash-${suffix}`],
    );
    await client.query(
      `INSERT INTO semantic_gain_edges (
         scope_id, src_evidence_id, dst_evidence_id, gain, label_forward,
         label_backward, model_id, src_content_hash, dst_content_hash,
         integrity, created_at
       ) VALUES ($1, $2, $3, 0.5, 'f', 'b', $4, $5, $6, 'verified_internal', 1)`,
      [scopeId, evidenceId, `ev_dst_${suffix}`, `model-${RUN}`, `hash-${suffix}`, `hash2-${suffix}`],
    );
    await client.query(
      `INSERT INTO evidence_links (
         id, scope_id, src_evidence_id, dst_evidence_id, kind, confidence,
         integrity, created_at
       ) VALUES ($1, $2, $3, $4, 'relation_grounded', 0.5, 'verified_internal', 1)`,
      [`el_${suffix}`, scopeId, evidenceId, `ev_dst_${suffix}`],
    );
    await client.query(
      `INSERT INTO traversal_traces (
         id, scope_id, query_hash, confidence, tau, policy_json, reason_codes_json,
         rounds, llm_calls, evidence_ids_json, beyond_reachability, created_at
       ) VALUES ($1, $2, $3, 0.5, 0.5, '{}', '["beyond_reachability"]', 1, 0, $4, 1, 1)`,
      [`tt_${suffix}`, scopeId, `qh-${suffix}`, JSON.stringify([evidenceId])],
    );
    await client.query(
      `INSERT INTO triple_vectors (
         relation_id, scope_id, from_entity_id, to_entity_id, predicate, triple_text,
         source_evidence_ids_json, embedder_id, dim, binary_bits, float_bits, updated_at
       ) VALUES ($1, $2, $3, $4, 'rel', 'triple', $5, $6, $7, $8, $9, 1)`,
      [
        `tv_${suffix}`,
        scopeId,
        `ent_${suffix}`,
        `ent2_${suffix}`,
        JSON.stringify([evidenceId]),
        EMBEDDER,
        DIM,
        new Uint8Array(DIM / 8),
        new Uint8Array(DIM * 4),
      ],
    );
    await client.query(
      `INSERT INTO entity_links (
         link_id, scope_id, subject_type, subject_id, entity_id, relation, created_at
       ) VALUES ($1, $2, 'evidence', $3, $4, 'about', 1)`,
      [`elnk_${suffix}`, scopeId, evidenceId, `ent_${suffix}`],
    );
    await client.query(
      `INSERT INTO derivations (
         child_id, parent_type, parent_id, edge_strength, scope_id, created_at
       ) VALUES ($1, 'evidence', $2, 'strict', $3, 1)`,
      [`bl_derived_${suffix}`, evidenceId, scopeId],
    );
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

  test("all 12 additive Wave 27-38 tables and their indexes exist after migrate", async () => {
    const tables = await client.query(
      `SELECT tablename FROM pg_tables
       WHERE schemaname = 'public' AND tablename = ANY($1::text[])`,
      [[...ADDITIVE_DERIVED_TABLES]],
    );
    expect(tables.rows.map((row) => String(row.tablename)).sort()).toEqual(
      [...ADDITIVE_DERIVED_TABLES].sort(),
    );

    const indexes = await client.query(
      `SELECT indexname FROM pg_indexes
       WHERE schemaname = 'public' AND tablename = ANY($1::text[])`,
      [[...ADDITIVE_DERIVED_TABLES]],
    );
    const names = indexes.rows.map((row) => String(row.indexname));
    for (const required of [
      "idx_enrichment_state_status",
      "idx_evidence_context_scan",
      "idx_entity_vectors_scan",
      "idx_triple_vectors_scope",
      "idx_synonym_edges_a_cos",
      "idx_subject_mentions_entity_order_v2",
      "idx_semantic_gain_src_gain",
      "idx_evidence_links_src",
      "idx_claim_facets_scope_subject",
      "idx_traversal_traces_beyond",
      "idx_entity_degrees_rank",
      "idx_community_summaries_scope",
      "idx_community_summary_vectors_scope",
      "idx_join_key_mentions_scope_key",
      "idx_entity_aliases_entity",
      "import_checkpoints_scope_idx",
    ]) {
      expect(names).toContain(required);
    }

    const beliefIndexes = await client.query(
      `SELECT indexname FROM pg_indexes WHERE schemaname = 'public' AND tablename = 'beliefs'`,
    );
    const beliefNames = beliefIndexes.rows.map((row) => String(row.indexname));
    for (const required of [
      "idx_beliefs_scope_contested",
      "idx_beliefs_scope_contradicts",
      "idx_beliefs_scope_claim_seq",
      "idx_beliefs_scope_normclaim_seq",
    ]) {
      expect(beliefNames).toContain(required);
    }
  });

  test("multi-scope hybrid returns both tenants with attributable scope_id", async () => {
    const multi = adapter.hybridSearchSql({
      scopeIds: [SCOPE_ALPHA, SCOPE_BETA],
      query: TERM,
      k: 10,
    });
    const rows = (await client.query(multi.sql, multi.params)).rows;
    const returnedScopes = new Set(rows.map((row) => String(row.scope_id)));
    expect(returnedScopes).toEqual(new Set([SCOPE_ALPHA, SCOPE_BETA]));
    for (const id of ids(rows)) {
      expect(alphaIds.has(id) || betaIds.has(id)).toBe(true);
    }

    const alphaOnly = adapter.hybridSearchSql({
      scopeIds: [SCOPE_ALPHA],
      query: TERM,
      k: 10,
    });
    const alphaRows = (await client.query(alphaOnly.sql, alphaOnly.params)).rows;
    expect(alphaRows.length).toBeGreaterThan(0);
    for (const row of alphaRows) expect(String(row.scope_id)).toBe(SCOPE_ALPHA);
    for (const id of ids(alphaRows)) expect(betaIds.has(id)).toBe(false);
  });

  test("a tombstone in one scope never suppresses the same value in another", async () => {
    const sharedContent = `Reisekostenrichtlinie shared ${RUN}`;
    const alphaShared = makeEvidence({
      id: `ev_shared_alpha_${RUN}`,
      scopeId: SCOPE_ALPHA,
      content: sharedContent,
      seq: 60,
    });
    const betaShared = makeEvidence({
      id: `ev_shared_beta_${RUN}`,
      scopeId: SCOPE_BETA,
      content: sharedContent,
      contentHash: sha256Hex(`shared-beta-${RUN}`),
      seq: 60,
    });
    expect((await adapter.recordEvidence(alphaShared)).inserted).toBe(true);
    expect((await adapter.recordEvidence(betaShared)).inserted).toBe(true);

    const valueHash = normalizeValueKey(sharedContent);
    const tombstone = await adapter.insertTombstone({
      scopeId: SCOPE_BETA,
      valueHash,
      targetId: betaShared.id,
      reason: "gdpr_erasure",
      signedBy: signer.principalId,
      signature: "sig_shared",
      createdAt: 1_700_000_007_000,
    });
    expect(tombstone.inserted).toBe(true);
    expect(tombstone.valueHash).toBe(valueHash);

    // Multi-scope [A, B]: A's live row survives, B's tombstoned row is gone.
    const multi = adapter.hybridSearchSql({
      scopeIds: [SCOPE_ALPHA, SCOPE_BETA],
      query: sharedContent,
      k: 10,
    });
    const multiIds = ids((await client.query(multi.sql, multi.params)).rows);
    expect(multiIds).toContain(alphaShared.id);
    expect(multiIds).not.toContain(betaShared.id);

    const alphaOnly = adapter.hybridSearchSql({
      scopeId: SCOPE_ALPHA,
      query: sharedContent,
      k: 10,
    });
    expect(ids((await client.query(alphaOnly.sql, alphaOnly.params)).rows)).toContain(
      alphaShared.id,
    );
    const betaOnly = adapter.hybridSearchSql({
      scopeId: SCOPE_BETA,
      query: sharedContent,
      k: 10,
    });
    expect(ids((await client.query(betaOnly.sql, betaOnly.params)).rows)).not.toContain(
      betaShared.id,
    );

    // The alpha export still carries its live row: the beta tombstone is
    // scope-local policy, so it is not a leak in A.
    const alphaExport = await adapter.exportScopeLogicalSnapshot(SCOPE_ALPHA);
    expect(alphaExport.evidence.map((row) => row.evidenceId)).toContain(alphaShared.id);
    expect(alphaExport.tombstoneFiltered).toEqual([]);
  });

  test("binary shortlist is exact, embedder-keyed and scope-first", async () => {
    const zeroBits = new Uint8Array(DIM / 8);
    const multi = adapter.binaryShortlistSql({
      scopeIds: [SCOPE_ALPHA, SCOPE_BETA],
      embedderId: EMBEDDER,
      queryBits: zeroBits,
      queryVector: unitVector(0),
      k: 5,
    });
    const rows = (await client.query(multi.sql, multi.params)).rows;
    expect(rows).toHaveLength(4);
    for (const id of [...alphaIds, ...betaIds]) expect(ids(rows)).toContain(id);
    for (const row of rows) {
      expect(Number(row.distance)).toBe(0); // identical shortlist keys
      expect([SCOPE_ALPHA, SCOPE_BETA]).toContain(String(row.scope_id));
    }
    // Stage 2 rescoring orders by the exact cosine (evidence direction first).
    expect(String(rows[0]?.id)).toBe(alphaEvidence.id);
    expect(Number(rows[0]?.cosine)).toBeGreaterThan(0.99);

    const alphaOnly = adapter.binaryShortlistSql({
      scopeId: SCOPE_ALPHA,
      embedderId: EMBEDDER,
      queryBits: zeroBits,
      k: 5,
    });
    const alphaRows = (await client.query(alphaOnly.sql, alphaOnly.params)).rows;
    expect(alphaRows).toHaveLength(2);
    for (const id of ids(alphaRows)) expect(betaIds.has(id)).toBe(false);

    // 380-d and 384-d both occupy 48 bytes: only v.dim keeps them apart.
    const narrowOwner = `ev_narrow_${RUN}`;
    await client.query(
      `INSERT INTO vectors (
         owner_id, owner_type, scope_id, embedder_id, dim, vec,
         binary_bits, int8_bits, float_bits
       ) VALUES ($1, 'evidence', $2, $3, 380, NULL, $4, NULL, NULL)
       ON CONFLICT (owner_id) DO NOTHING`,
      [narrowOwner, SCOPE_ALPHA, EMBEDDER, new Uint8Array(48)],
    );
    const wide = adapter.binaryShortlistSql({
      scopeId: SCOPE_ALPHA,
      embedderId: EMBEDDER,
      queryBits: new Uint8Array(48),
      dim: 384,
      k: 10,
    });
    expect(ids((await client.query(wide.sql, wide.params)).rows)).not.toContain(narrowOwner);
    const narrow = adapter.binaryShortlistSql({
      scopeId: SCOPE_ALPHA,
      embedderId: EMBEDDER,
      queryBits: new Uint8Array(48),
      dim: 380,
      k: 10,
    });
    const narrowRows = await client.query(narrow.sql, narrow.params);
    expect(ids(narrowRows.rows)).toContain(narrowOwner);
    expect(ids(narrowRows.rows)).not.toContain(alphaEvidence.id);
  });

  test("hub export round-trips into SQLite with an equal logical digest", async () => {
    const first = await adapter.exportScopeLogicalSnapshot(SCOPE_ALPHA, { exportedAt: 1 });
    const second = await adapter.exportScopeLogicalSnapshot(SCOPE_ALPHA, { exportedAt: 2 });
    expect(first.logicalDigest).toBe(second.logicalDigest);
    expect(first.evidence.map((row) => row.evidenceId)).toContain(alphaEvidence.id);
    expect(first.beliefs.map((row) => row.beliefId)).toContain(alphaBelief.id);
    expect(first.tombstoneFiltered).toEqual([]);
    expect(verifyLogicalDigest(first).failures).toEqual([]);

    const beta = await adapter.exportScopeLogicalSnapshot(SCOPE_BETA);
    expect(beta.logicalDigest).not.toBe(first.logicalDigest);
    expect(beta.evidence.map((row) => row.evidenceId)).not.toContain(alphaEvidence.id);

    // Both scopes land in ONE embedded database and keep their own digests.
    const sqlite = openDatabase(":memory:");
    try {
      const target = createSqliteLogicalTarget(sqlite);
      const importedAlpha = importScopeIntoSqlite(first, target);
      const importedBeta = importScopeIntoSqlite(beta, target);
      expect(importedAlpha.failures).toEqual([]);
      expect(importedBeta.failures).toEqual([]);
      expect(importedAlpha.readBackDigest).toBe(first.logicalDigest);
      expect(importedBeta.readBackDigest).toBe(beta.logicalDigest);
      expect(importedAlpha.tombstoneLeaks).toEqual([]);
      expect(importedBeta.tombstoneLeaks).toEqual([]);
      expect(target.readAll(SCOPE_ALPHA).some((row) => row.id === alphaEvidence.id)).toBe(true);
      expect(target.readAll(SCOPE_BETA).some((row) => row.id === alphaEvidence.id)).toBe(false);
    } finally {
      sqlite.close();
    }
  });

  test("forget scrubs every derived row for one scope and leaves the other tenant", async () => {
    await seedDerived(SCOPE_ALPHA, alphaEvidence.id, `alpha_${RUN}`);
    await seedDerived(SCOPE_BETA, betaEvidence.id, `beta_${RUN}`);

    const result = await adapter.forget({
      scopeId: SCOPE_ALPHA,
      evidenceIds: [alphaEvidence.id],
    });
    expect(result.advisoryLocked).toBe(true);
    for (const table of [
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
    ]) {
      expect(Number(result.deleted[table] ?? 0)).toBeGreaterThanOrEqual(1);
    }

    const alphaCounts = await client.query(
      `SELECT
         (SELECT count(*)::int FROM enrichment_state
           WHERE scope_id = $1 AND evidence_id = $2) AS enrichment_state,
         (SELECT count(*)::int FROM evidence_context
           WHERE scope_id = $1 AND evidence_id = $2) AS evidence_context,
         (SELECT count(*)::int FROM subject_mentions
           WHERE scope_id = $1 AND evidence_id = $2) AS subject_mentions,
         (SELECT count(*)::int FROM join_key_mentions
           WHERE scope_id = $1 AND evidence_id = $2) AS join_key_mentions,
         (SELECT count(*)::int FROM claim_facets
           WHERE scope_id = $1 AND evidence_id = $2) AS claim_facets,
         (SELECT count(*)::int FROM community_summaries
           WHERE scope_id = $1 AND community_id = $3) AS community_summaries,
         (SELECT count(*)::int FROM community_summary_vectors
           WHERE scope_id = $1 AND community_id = $3) AS community_summary_vectors,
         (SELECT count(*)::int FROM entity_aliases
           WHERE scope_id = $1 AND normalized_alias = $4) AS entity_aliases,
         (SELECT count(*)::int FROM semantic_gain_edges
           WHERE scope_id = $1
             AND (src_evidence_id = $2 OR dst_evidence_id = $2)) AS semantic_gain_edges,
         (SELECT count(*)::int FROM evidence_links
           WHERE scope_id = $1
             AND (src_evidence_id = $2 OR dst_evidence_id = $2)) AS evidence_links,
         (SELECT count(*)::int FROM traversal_traces
           WHERE scope_id = $1 AND evidence_ids_json LIKE '%' || $2 || '%') AS traversal_traces,
         (SELECT count(*)::int FROM triple_vectors
           WHERE scope_id = $1 AND source_evidence_ids_json LIKE '%' || $2 || '%') AS triple_vectors,
         (SELECT count(*)::int FROM vectors
           WHERE scope_id = $1 AND owner_id = $2) AS vectors,
         (SELECT count(*)::int FROM entity_links
           WHERE scope_id = $1 AND subject_id = $2) AS entity_links,
         (SELECT count(*)::int FROM derivations
           WHERE scope_id = $1 AND parent_id = $2) AS derivations`,
      [
        SCOPE_ALPHA,
        alphaEvidence.id,
        `comm_alpha_${RUN}`,
        `alias_alpha_${RUN}`,
      ],
    );
    expect(alphaCounts.rows[0]).toMatchObject({
      enrichment_state: 0,
      evidence_context: 0,
      subject_mentions: 0,
      join_key_mentions: 0,
      claim_facets: 0,
      community_summaries: 0,
      community_summary_vectors: 0,
      entity_aliases: 0,
      semantic_gain_edges: 0,
      evidence_links: 0,
      traversal_traces: 0,
      triple_vectors: 0,
      vectors: 0,
      entity_links: 0,
      derivations: 0,
    });

    const betaCounts = await client.query(
      `SELECT
         (SELECT count(*)::int FROM enrichment_state
           WHERE scope_id = $1 AND evidence_id = $2) AS enrichment_state,
         (SELECT count(*)::int FROM evidence_context
           WHERE scope_id = $1 AND evidence_id = $2) AS evidence_context,
         (SELECT count(*)::int FROM subject_mentions
           WHERE scope_id = $1 AND evidence_id = $2) AS subject_mentions,
         (SELECT count(*)::int FROM join_key_mentions
           WHERE scope_id = $1 AND evidence_id = $2) AS join_key_mentions,
         (SELECT count(*)::int FROM claim_facets
           WHERE scope_id = $1 AND evidence_id = $2) AS claim_facets,
         (SELECT count(*)::int FROM community_summaries
           WHERE scope_id = $1 AND community_id = $5) AS community_summaries,
         (SELECT count(*)::int FROM community_summary_vectors
           WHERE scope_id = $1 AND community_id = $5) AS community_summary_vectors,
         (SELECT count(*)::int FROM entity_aliases
           WHERE scope_id = $1 AND normalized_alias = $6) AS entity_aliases,
         (SELECT count(*)::int FROM semantic_gain_edges
           WHERE scope_id = $1 AND src_evidence_id = $2) AS semantic_gain_edges,
         (SELECT count(*)::int FROM evidence_links
           WHERE scope_id = $1 AND src_evidence_id = $2) AS evidence_links,
         (SELECT count(*)::int FROM traversal_traces
           WHERE scope_id = $1 AND id = $3) AS traversal_traces,
         (SELECT count(*)::int FROM triple_vectors
           WHERE scope_id = $1 AND relation_id = $4) AS triple_vectors,
         (SELECT count(*)::int FROM vectors
           WHERE scope_id = $1 AND owner_id = $2) AS vectors,
         (SELECT count(*)::int FROM entity_links
           WHERE scope_id = $1 AND subject_id = $2) AS entity_links,
         (SELECT count(*)::int FROM derivations
           WHERE scope_id = $1 AND parent_id = $2) AS derivations`,
      [
        SCOPE_BETA,
        betaEvidence.id,
        `tt_beta_${RUN}`,
        `tv_beta_${RUN}`,
        `comm_beta_${RUN}`,
        `alias_beta_${RUN}`,
      ],
    );
    expect(betaCounts.rows[0]).toMatchObject({
      enrichment_state: 1,
      evidence_context: 1,
      subject_mentions: 1,
      join_key_mentions: 1,
      claim_facets: 1,
      community_summaries: 1,
      community_summary_vectors: 1,
      entity_aliases: 1,
      semantic_gain_edges: 1,
      evidence_links: 1,
      traversal_traces: 1,
      triple_vectors: 1,
      vectors: 1,
      entity_links: 1,
      derivations: 1,
    });
  });
});

describe.skipIf(Boolean(PG_URL))("live postgres autoskip marker", () => {
  test("CORTEX_PG_URL is unset, so the live suite stays hermetic", () => {
    expect(process.env.CORTEX_PG_URL).toBeUndefined();
  });
});
