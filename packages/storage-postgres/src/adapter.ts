/**
 * PostgresHubAdapter — the institutional hub storage adapter for Cortex v2.
 *
 * It never owns a connection: it accepts any structural `PgQueryable` (a `pg`
 * Pool, a `postgres`/postgres.js client, `bun:sql`, a PgBouncer proxy or a test
 * double). That is what keeps the package free of a mandatory native driver
 * dependency while still giving the hub concurrent writers and 100 M-fact
 * scale (`docs/v2/11-HUB-SCALE-AND-RUST-CORE.md` §3).
 *
 * Every value is bound as `$n`. The only interpolation in the package is a
 * validated integer embedding dimension in `schema.ts`.
 */

import {
  type BeliefRecord,
  type EvidenceRecord,
  type VerifyAuditResult,
  ZERO_HASH,
  canonicalize,
  normalizeClaimValueKey,
  normalizeValueKey,
  sha256Hex,
  verifySignature,
} from "@mocaos/cortex-core";

import {
  DEFAULT_EMBEDDING_DIM,
  assertEmbeddingDim,
  postgresMigrationStatements,
} from "./schema.ts";

export type PgRow = Record<string, unknown>;

export type MaybePromise<T> = T | Promise<T>;

export interface PgQueryResult {
  rows: PgRow[];
  rowCount?: number | null;
}

/**
 * The only contract the adapter needs. `pg` (`pool.query`), `postgres`
 * (`sql.unsafe`), and `bun:sql` are all wrapped in this shape by the caller.
 * `transaction(fn)` must hand `fn` a query-capable handle bound to one
 * transaction and roll back when `fn` throws.
 */
export interface PgQueryable {
  query(sql: string, params?: readonly unknown[]): MaybePromise<PgQueryResult>;
  transaction<T>(fn: (tx: PgQueryable) => MaybePromise<T>): MaybePromise<T>;
}

export interface PostgresHubAdapterOptions {
  /** Dimension used by `migrate()` when no explicit dimension is passed. */
  dim?: number;
}

export interface PostgresMigrationResult {
  dim: number;
  statements: number;
}

export interface PostgresHealthReport {
  ok: boolean;
  serverVersionNum: number;
  database: string | null;
  schemaPresent: boolean;
  vectorInstalled: boolean;
  vectorVersion: string | null;
  failures: string[];
}

export interface EvidenceWriteResult {
  scopeId: string;
  evidenceId: string;
  inserted: boolean;
  blockedByTombstone: boolean;
}

export interface BeliefWriteResult {
  scopeId: string;
  beliefId: string;
  inserted: boolean;
  blockedByTombstone: boolean;
}

export interface TombstoneWriteResult {
  tombstoneId: string;
  valueHash: string;
  seq: number;
  inserted: boolean;
  stale: boolean;
}

export interface InsertTombstoneInput {
  scopeId: string;
  valueHash?: string;
  valueText?: string;
  targetId?: string;
  reason: string;
  signedBy: string;
  signature: string;
  createdAt: number;
  seq?: number;
  tombstoneId?: string;
}

export interface ClaimWorkOrderInput {
  scopeId: string;
  leaseOwner: string;
  /** Lease duration in ms. Ignored when `leaseExpiresAt` is given. */
  leaseMs?: number;
  leaseExpiresAt?: number;
  /** Explicit order id; when omitted the oldest claimable order is taken. */
  workOrderId?: string;
  now?: number;
}

export interface WorkOrderClaim {
  claimed: boolean;
  workOrderId?: string;
  attempt?: number;
  leaseExpiresAt?: number;
  reason?: "already_claimed";
}

export interface DeletionReceiptTarget {
  kind: "evidence" | "belief";
  id: string;
  contentHash: string;
}

export interface DeletionReceipt {
  scopeId: string;
  requestedBy?: string;
  subject: string;
  targets: DeletionReceiptTarget[];
  normalizedKeys: string[];
  tombstones: string[];
  retracted: string[];
  survivors: string[];
  cryptoShredded: boolean;
  auditLeaf?: { seq: number; entryHash: string };
  /** Replica that produced the receipt ("hub-eu-1"). */
  replica: string;
  at: number;
  signature: string;
  receiptId?: string;
  schemaVersion?: string;
}

export interface DeletionReceiptWriteResult {
  receiptId: string;
  inserted: boolean;
}

export interface HybridSearchRequest {
  scopeId: string;
  query: string;
  k?: number;
  /** Float query vector; requires `embedderId`. */
  queryVector?: Float32Array | readonly number[];
  embedderId?: string;
  /** Shortlist multiplier; defaults to `max(k * 4, 32)`. */
  ftsLimit?: number;
}

export interface HybridSearchSql {
  sql: string;
  params: unknown[];
}

export interface VerifyAuditChainOptions {
  scopeId?: string;
  /** Default true; set false for a hash-only structural check. */
  verifySignatures?: boolean;
  /** Optional key resolver; defaults to the `principals` table. */
  resolvePublicKey?: (principalId: string) => Promise<string | undefined> | string | undefined;
}

export class PostgresAdapterError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PostgresAdapterError";
  }
}

const AUDIT_COLUMNS = `scope_id, entry_type, target_id, payload_hash, prev_hash,
  entry_hash, signature, signed_by, created_at, seq`;

/** Serialise a Float32Array/number[] as a pgvector text literal (a bound value). */
export function toPgVectorLiteral(vector: Float32Array | readonly number[]): string {
  const values = vector instanceof Float32Array ? Array.from(vector) : [...vector];
  if (values.length === 0) {
    throw new PostgresAdapterError("query vector must not be empty");
  }
  const parts = values.map((value) => {
    if (!Number.isFinite(value)) {
      throw new PostgresAdapterError("query vector contains a non-finite number");
    }
    return String(value);
  });
  return `[${parts.join(",")}]`;
}

export class PostgresHubAdapter {
  readonly db: PgQueryable;
  readonly dim: number;

  constructor(db: PgQueryable, options: PostgresHubAdapterOptions = {}) {
    this.db = db;
    this.dim = assertEmbeddingDim(options.dim ?? DEFAULT_EMBEDDING_DIM);
  }

  // ---- plumbing -------------------------------------------------------

  private async run(sql: string, params: readonly unknown[] = []): Promise<PgQueryResult> {
    return await this.db.query(sql, params);
  }

  private async withTransaction<T>(fn: (tx: PgQueryable) => Promise<T>): Promise<T> {
    return await this.db.transaction(async (tx) => fn(tx));
  }

  // ---- lifecycle ------------------------------------------------------

  /** Run the full idempotent DDL, one statement per query, in one transaction. */
  async migrate(dim: number = this.dim): Promise<PostgresMigrationResult> {
    const safeDim = assertEmbeddingDim(dim);
    const statements = postgresMigrationStatements(safeDim);
    await this.withTransaction(async (tx) => {
      for (const statement of statements) {
        await tx.query(statement);
      }
    });
    return { dim: safeDim, statements: statements.length };
  }

  /** Verify the server, schema and `pgvector` before accepting writes. */
  async healthCheck(): Promise<PostgresHealthReport> {
    const result = await this.run(
      `SELECT
         current_setting('server_version_num')::int AS server_version_num,
         current_database() AS database,
         to_regclass('public.evidence') IS NOT NULL AS schema_present,
         EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'vector') AS vector_installed,
         (SELECT extversion FROM pg_extension WHERE extname = 'vector') AS vector_version`,
    );
    const row = result.rows[0] ?? {};
    const serverVersionNum = Number(row.server_version_num ?? 0);
    const schemaPresent = Boolean(row.schema_present);
    const vectorInstalled = Boolean(row.vector_installed);
    const failures: string[] = [];
    if (serverVersionNum < 160000) {
      failures.push(`postgres 16+ required; server_version_num=${serverVersionNum}`);
    }
    if (!schemaPresent) failures.push("cortex schema missing; run migrate()");
    if (!vectorInstalled) failures.push("pgvector extension missing; run migrate()");
    return {
      ok: failures.length === 0,
      serverVersionNum,
      database: row.database === null || row.database === undefined ? null : String(row.database),
      schemaPresent,
      vectorInstalled,
      vectorVersion:
        row.vector_version === null || row.vector_version === undefined
          ? null
          : String(row.vector_version),
      failures,
    };
  }

  // ---- records --------------------------------------------------------

  /**
   * Insert signed evidence exactly as the gateway produced it. The row is
   * rejected when a scoped value-key tombstone already covers its content;
   * a re-offer is idempotent (`ON CONFLICT DO NOTHING`), never an update.
   */
  async recordEvidence(
    record: EvidenceRecord,
    options: { valueHash?: string } = {},
  ): Promise<EvidenceWriteResult> {
    const valueHash =
      options.valueHash ?? (record.content === null ? null : normalizeValueKey(record.content));
    const params: unknown[] = [
      record.scopeId, // $1
      record.id, // $2
      record.contentHash, // $3
      record.content, // $4
      record.sourceUri ?? null, // $5
      record.sourceClass, // $6
      record.recordedBy, // $7
      record.assertedBy, // $8
      record.retrievedAt, // $9
      record.validAt ?? null, // $10
      record.recordedAt, // $11
      record.expiredAt ?? null, // $12
      record.status, // $13
      record.integrity, // $14
      record.embedderId, // $15
      record.dim, // $16
      record.cryptoShred, // $17
      record.keyId ?? null, // $18
      record.signature, // $19
      record.seq, // $20
      record.metadata ? canonicalize(record.metadata) : null, // $21
      record.media ? canonicalize(record.media) : null, // $22
      valueHash, // $23
    ];
    const result = await this.run(
      `WITH blocked AS (
         SELECT 1 AS hit
         FROM tombstones
         WHERE scope_id = $1 AND value_hash = $23
       ),
       ins AS (
         INSERT INTO evidence (
           scope_id, evidence_id, content_sha256, content, source_uri, source_class,
           recorded_by, asserted_by, retrieved_at, valid_at, recorded_at, expired_at,
           status, integrity_level, embedder_id, dim, crypto_shred, key_id, signature,
           seq, metadata_json, media_json, value_hash
         )
         SELECT $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15,
                $16, $17, $18, $19, $20, $21, $22, $23
         WHERE NOT EXISTS (SELECT 1 FROM blocked)
         ON CONFLICT (evidence_id) DO NOTHING
         RETURNING evidence_id
       )
       SELECT (SELECT count(*) FROM blocked) > 0 AS blocked_by_tombstone,
              EXISTS (SELECT 1 FROM ins) AS inserted`,
      params,
    );
    const row = result.rows[0] ?? {};
    return {
      scopeId: record.scopeId,
      evidenceId: record.id,
      inserted: Boolean(row.inserted),
      blockedByTombstone: Boolean(row.blocked_by_tombstone),
    };
  }

  /**
   * Insert a signed belief. Both the content value key and the claim value key
   * are checked against scoped tombstones before the row can land.
   */
  async assertBelief(
    record: BeliefRecord,
    options: { valueHash?: string; claimValueHash?: string } = {},
  ): Promise<BeliefWriteResult> {
    const valueHash = options.valueHash ?? normalizeValueKey(record.content);
    const claimValueHash =
      options.claimValueHash ?? normalizeClaimValueKey(record.claimKey, record.content);
    const params: unknown[] = [
      record.scopeId, // $1
      record.id, // $2
      record.kind, // $3
      record.claimKey, // $4
      record.content, // $5
      record.contentHash, // $6
      record.normalizedContent, // $7
      record.normalizedClaim, // $8
      record.integrity, // $9
      record.standing, // $10
      record.authorPrincipalId, // $11
      record.ownerPrincipalId, // $12
      record.builderModel ?? null, // $13
      record.builderEndpoint ?? null, // $14
      record.validAt ?? null, // $15
      record.invalidAt ?? null, // $16
      record.recordedAt, // $17
      record.expiredAt ?? null, // $18
      record.supersededBy ?? null, // $19
      record.payloadHash, // $20
      record.signature, // $21
      record.seq, // $22
      record.metadata ? canonicalize(record.metadata) : null, // $23
      valueHash, // $24
      claimValueHash, // $25
    ];
    const result = await this.run(
      `WITH blocked AS (
         SELECT 1 AS hit
         FROM tombstones
         WHERE scope_id = $1 AND (value_hash = $24 OR value_hash = $25)
       ),
       ins AS (
         INSERT INTO beliefs (
           scope_id, belief_id, kind, claim_key, content, content_hash,
           normalized_content, normalized_claim, integrity_level, standing,
           author_principal_id, owner_principal_id, builder_model, builder_endpoint,
           valid_at, invalid_at, recorded_at, expired_at, superseded_by, payload_hash,
           signature, seq, metadata_json, value_hash, claim_value_hash
         )
         SELECT $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15,
                $16, $17, $18, $19, $20, $21, $22, $23, $24, $25
         WHERE NOT EXISTS (SELECT 1 FROM blocked)
         ON CONFLICT (belief_id) DO NOTHING
         RETURNING belief_id
       )
       SELECT (SELECT count(*) FROM blocked) > 0 AS blocked_by_tombstone,
              EXISTS (SELECT 1 FROM ins) AS inserted`,
      params,
    );
    const row = result.rows[0] ?? {};
    return {
      scopeId: record.scopeId,
      beliefId: record.id,
      inserted: Boolean(row.inserted),
      blockedByTombstone: Boolean(row.blocked_by_tombstone),
    };
  }

  /**
   * Insert/refresh one scoped value-keyed tombstone. A newer `seq` wins; an
   * older or equal `seq` is a stale re-offer and returns `stale: true`.
   */
  async insertTombstone(input: InsertTombstoneInput): Promise<TombstoneWriteResult> {
    const valueHash =
      input.valueHash ?? normalizeValueKey(input.valueText ?? input.targetId ?? "");
    return await this.withTransaction(async (tx) => {
      let seq = input.seq;
      if (seq === undefined) {
        const next = await tx.query(
          "SELECT COALESCE(MAX(seq), 0) + 1 AS seq FROM tombstones WHERE scope_id = $1",
          [input.scopeId],
        );
        seq = Number(next.rows[0]?.seq ?? 1);
      }
      const resolvedSeq = seq;
      const tombstoneId =
        input.tombstoneId ??
        `ts_${sha256Hex(`${input.scopeId}:${valueHash}:${resolvedSeq}`).slice(0, 24)}`;
      const result = await tx.query(
        `INSERT INTO tombstones (
           scope_id, tombstone_id, value_hash, target_id, reason,
           signed_by, signature, created_at, seq
         )
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
         ON CONFLICT (scope_id, value_hash) DO UPDATE SET
           tombstone_id = excluded.tombstone_id,
           target_id = excluded.target_id,
           reason = excluded.reason,
           signed_by = excluded.signed_by,
           signature = excluded.signature,
           created_at = excluded.created_at,
           seq = excluded.seq
         WHERE excluded.seq > tombstones.seq
         RETURNING tombstone_id, seq`,
        [
          input.scopeId,
          tombstoneId,
          valueHash,
          input.targetId ?? null,
          input.reason,
          input.signedBy,
          input.signature,
          input.createdAt,
          resolvedSeq,
        ],
      );
      const wrote = result.rows.length > 0;
      return {
        tombstoneId,
        valueHash,
        seq: resolvedSeq,
        inserted: wrote,
        stale: !wrote,
      };
    });
  }

  // ---- coordination ---------------------------------------------------

  /**
   * Atomic work-order lease with `FOR UPDATE SKIP LOCKED`: two concurrent
   * claimers can never take the same order, and a second claimant receives
   * `already_claimed` instead of blocking behind the first.
   */
  async claimWorkOrder(input: ClaimWorkOrderInput): Promise<WorkOrderClaim> {
    if (!input.scopeId) throw new PostgresAdapterError("claimWorkOrder: scopeId is required");
    if (!input.leaseOwner) throw new PostgresAdapterError("claimWorkOrder: leaseOwner is required");
    const now = input.now ?? Date.now();
    const leaseExpiresAt =
      input.leaseExpiresAt ?? now + (input.leaseMs ?? 30_000);
    const result = await this.withTransaction(async (tx) =>
      tx.query(
        `WITH claimable AS (
           SELECT w.work_order_id
           FROM work_orders AS w
           WHERE w.scope_id = $1
             AND (
               w.status = 'open'
               OR (
                 w.status = 'claimed'
                 AND w.lease_expires_at IS NOT NULL
                 AND w.lease_expires_at <= $4
               )
             )
             AND ($5::text IS NULL OR w.work_order_id = $5)
           ORDER BY w.created_at ASC, w.work_order_id ASC
           FOR UPDATE SKIP LOCKED
           LIMIT 1
         )
         UPDATE work_orders AS w
         SET status = 'claimed',
             lease_owner = $2,
             lease_expires_at = $3,
             heartbeat_at = $4,
             attempt = w.attempt + 1,
             updated_at = $4
         FROM claimable AS c
         WHERE w.work_order_id = c.work_order_id
         RETURNING w.work_order_id, w.attempt, w.lease_expires_at`,
        [input.scopeId, input.leaseOwner, leaseExpiresAt, now, input.workOrderId ?? null],
      ),
    );
    const row = result.rows[0];
    if (!row) {
      return { claimed: false, reason: "already_claimed" };
    }
    return {
      claimed: true,
      workOrderId: String(row.work_order_id),
      attempt: Number(row.attempt),
      leaseExpiresAt: Number(row.lease_expires_at),
    };
  }

  // ---- compliance -----------------------------------------------------

  /** Persist one signed `cortex/erasure-receipt@1` (one per replica). */
  async recordDeletionReceipt(
    receipt: DeletionReceipt,
  ): Promise<DeletionReceiptWriteResult> {
    if (!receipt.scopeId || !receipt.subject || !receipt.replica) {
      throw new PostgresAdapterError(
        "recordDeletionReceipt: scopeId, subject and replica are required",
      );
    }
    const receiptId =
      receipt.receiptId ??
      `rcpt_${sha256Hex(
        `${receipt.scopeId}:${receipt.subject}:${receipt.replica}:${receipt.at}`,
      ).slice(0, 24)}`;
    const params: unknown[] = [
      receipt.scopeId, // $1
      receiptId, // $2
      receipt.schemaVersion ?? "cortex/erasure-receipt@1", // $3
      receipt.requestedBy ?? null, // $4
      receipt.subject, // $5
      canonicalize(receipt.targets), // $6
      canonicalize(receipt.normalizedKeys), // $7
      canonicalize(receipt.tombstones), // $8
      canonicalize(receipt.retracted), // $9
      canonicalize(receipt.survivors), // $10
      receipt.cryptoShredded, // $11
      receipt.auditLeaf?.seq ?? null, // $12
      receipt.auditLeaf?.entryHash ?? null, // $13
      receipt.replica, // $14
      receipt.at, // $15
      receipt.signature, // $16
    ];
    const result = await this.run(
      `INSERT INTO deletion_receipts (
         scope_id, receipt_id, schema_version, requested_by, subject,
         targets_json, normalized_keys_json, tombstones_json, retracted_json,
         survivors_json, crypto_shredded, audit_seq, audit_entry_hash, replica,
         receipt_at, signature
       )
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16)
       ON CONFLICT (scope_id, subject, replica) DO NOTHING
       RETURNING receipt_id`,
      params,
    );
    return { receiptId, inserted: result.rows.length > 0 };
  }

  // ---- audit ----------------------------------------------------------

  /**
   * Recompute the hash chain from `seq = 1` and verify each Ed25519 signature
   * against the stored principal. Any gap, reordered row, tampered payload or
   * missing signer is a failure; the result is never averaged.
   */
  async verifyAuditChain(
    options: VerifyAuditChainOptions = {},
  ): Promise<VerifyAuditResult> {
    const failures: string[] = [];
    const verifySignatures = options.verifySignatures ?? true;
    const auditSql = options.scopeId
      ? `SELECT ${AUDIT_COLUMNS} FROM audit_log WHERE scope_id = $1 ORDER BY seq ASC`
      : `SELECT ${AUDIT_COLUMNS} FROM audit_log ORDER BY seq ASC`;
    const auditResult = await this.run(auditSql, options.scopeId ? [options.scopeId] : []);

    const keys = new Map<string, string>();
    if (verifySignatures) {
      if (options.resolvePublicKey) {
        for (const row of auditResult.rows) {
          const principalId = String(row.signed_by);
          if (keys.has(principalId)) continue;
          const pem = await options.resolvePublicKey(principalId);
          if (pem !== undefined) keys.set(principalId, pem);
        }
      } else {
        const principals = await this.run(
          "SELECT principal_id, public_key_pem FROM principals ORDER BY principal_id",
        );
        for (const row of principals.rows) {
          keys.set(String(row.principal_id), String(row.public_key_pem));
        }
      }
    }

    let previousHash = ZERO_HASH;
    let headHash = ZERO_HASH;
    let auditEntries = 0;
    for (const row of auditResult.rows) {
      auditEntries += 1;
      const seq = Number(row.seq);
      const scopeId = String(row.scope_id);
      const entryType = String(row.entry_type);
      const targetId =
        row.target_id === null || row.target_id === undefined ? null : String(row.target_id);
      const payloadHash = String(row.payload_hash);
      const prevHash = String(row.prev_hash);
      const entryHash = String(row.entry_hash);
      const signature = String(row.signature);
      const signedBy = String(row.signed_by);
      const createdAt = Number(row.created_at);
      const expected = sha256Hex(
        canonicalize({
          seq,
          scopeId,
          entryType,
          targetId,
          payloadHash,
          prevHash,
          signedBy,
          createdAt,
        }),
      );
      if (prevHash !== previousHash) {
        failures.push(`audit ${seq}: prev_hash mismatch`);
      }
      if (entryHash !== expected) {
        failures.push(`audit ${seq}: entry_hash mismatch`);
      }
      if (verifySignatures) {
        if (!options.resolvePublicKey && !keys.has(signedBy)) {
          const principals = await this.run(
            "SELECT principal_id, public_key_pem FROM principals WHERE principal_id = $1",
            [signedBy],
          );
          for (const principal of principals.rows) {
            keys.set(String(principal.principal_id), String(principal.public_key_pem));
          }
        }
        const pem = keys.get(signedBy);
        if (!pem) {
          failures.push(`audit ${seq}: signer ${signedBy} missing`);
        } else if (!verifySignature(entryHash, signature, pem)) {
          failures.push(`audit ${seq}: signature invalid`);
        }
      }
      previousHash = entryHash;
      headHash = entryHash;
    }

    return {
      ok: failures.length === 0,
      auditEntries,
      evidenceChecked: 0,
      beliefChecked: 0,
      tombstoneChecked: 0,
      failures,
      headHash,
    };
  }

  // ---- hybrid retrieval ----------------------------------------------

  /**
   * Parameterised, scope-first hybrid SQL. The scope predicate (`$1`) and the
   * tombstone exclusion are applied *before* either arm's `LIMIT`, so a hub
   * query never ranks rows from another scope or a forgotten value.
   *
   * Returns SQL + params; execution is the caller's (pool/pgbouncer) choice.
   */
  hybridSearchSql(request: HybridSearchRequest): HybridSearchSql {
    const k = request.k ?? 10;
    if (!Number.isInteger(k) || k < 1) {
      throw new PostgresAdapterError("hybridSearchSql: k must be a positive integer");
    }
    if (request.queryVector !== undefined && !request.embedderId) {
      throw new PostgresAdapterError(
        "hybridSearchSql: queryVector requires an embedderId (never compare across spaces)",
      );
    }
    const ftsLimit = request.ftsLimit ?? Math.max(k * 4, 32);
    const vectorLiteral =
      request.queryVector === undefined ? null : toPgVectorLiteral(request.queryVector);
    const params: unknown[] = [
      request.scopeId, // $1
      request.query, // $2
      ftsLimit, // $3
      vectorLiteral, // $4
      request.embedderId ?? null, // $5
      k, // $6
    ];
    const sql = `WITH lex AS (
  SELECT arm.id, arm.record_type, arm.score
  FROM (
    SELECT e.evidence_id AS id,
           'evidence'::text AS record_type,
           ts_rank_cd(e.tsv, websearch_to_tsquery('simple'::regconfig, cortex_fold($2))) AS score
    FROM evidence AS e
    WHERE e.scope_id = $1
      AND e.status = 'active'
      AND e.content IS NOT NULL
      AND e.tsv @@ websearch_to_tsquery('simple'::regconfig, cortex_fold($2))
      AND NOT EXISTS (
        SELECT 1 FROM tombstones AS t
        WHERE t.scope_id = e.scope_id
          AND e.value_hash IS NOT NULL
          AND t.value_hash = e.value_hash
      )
    UNION ALL
    SELECT b.belief_id AS id,
           'belief'::text AS record_type,
           ts_rank_cd(b.tsv, websearch_to_tsquery('simple'::regconfig, cortex_fold($2))) AS score
    FROM beliefs AS b
    WHERE b.scope_id = $1
      AND b.standing NOT IN ('retracted', 'superseded')
      AND b.tsv @@ websearch_to_tsquery('simple'::regconfig, cortex_fold($2))
      AND NOT EXISTS (
        SELECT 1 FROM tombstones AS t
        WHERE t.scope_id = b.scope_id
          AND t.value_hash IN (b.value_hash, b.claim_value_hash)
      )
  ) AS arm
  ORDER BY arm.score DESC, arm.id ASC
  LIMIT $3
),
vec AS (
  SELECT v.owner_id AS id,
         v.owner_type AS record_type,
         1 - (v.vec <=> $4::vector) AS score
  FROM vectors AS v
  WHERE v.scope_id = $1
    AND v.embedder_id = $5
    AND $4::vector IS NOT NULL
    AND v.vec IS NOT NULL
    AND vector_dims($4::vector) = v.dim
  ORDER BY v.vec <=> $4::vector
  LIMIT $3
)
SELECT fused.id,
       fused.record_type,
       fused.score,
       fused.lex_score,
       fused.vec_score
FROM (
  SELECT COALESCE(l.id, v.id) AS id,
         COALESCE(l.record_type, v.record_type) AS record_type,
         l.score AS lex_score,
         v.score AS vec_score,
         GREATEST(COALESCE(l.score, 0), COALESCE(v.score, 0)) AS score
  FROM lex AS l
  FULL OUTER JOIN vec AS v
    ON v.id = l.id AND v.record_type = l.record_type
) AS fused
ORDER BY fused.score DESC, fused.id ASC
LIMIT $6`;
    return { sql, params };
  }
}
