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
  type DatabaseHandle,
  type EvidenceRecord,
  type VerifyAuditResult,
  CortexError,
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
  /** Exactly one concrete scope id (byte-compatible single-scope pipeline). */
  scopeId?: string;
  /**
   * Explicit multi-scope list (`cortex/multi-scope@1` R1). Mutually exclusive
   * with `scopeId`; an empty array fails closed with `invalid_request`.
   */
  scopeIds?: readonly string[];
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

/**
 * Canonical scope guard for a read query (`docs/v2/20` R1).
 *
 * A concrete `scopeId` keeps the pre-multi-scope `scope_id = $1` predicate
 * byte-for-byte; `scopeIds` switches every arm to `scope_id = ANY($1::text[])`.
 * Both forms are parameterised, so the guard is applied before `LIMIT` and no
 * caller-supplied scope id ever reaches the SQL text.
 *
 * The tombstone exclusion is always **row-correlated** (`t.scope_id = e.scope_id`)
 * even in multi-scope mode: a tombstone in scope B must never suppress a live
 * record in scope A that happens to share a `value_hash` (tombstones are
 * scope-local policy, not a global value blacklist).
 */
interface ScopeFilter {
  readonly value: string | string[];
  predicate(alias: string): string;
  /** Tombstone exclusion: the tombstone must live in the same scope as the row. */
  tombstonePredicate(ownerAlias: string, tombstoneAlias: string): string;
}

function compareStrings(left: string, right: string): number {
  if (left < right) return -1;
  if (left > right) return 1;
  return 0;
}

function invalidRequest(message: string): CortexError {
  return new CortexError("invalid_request", message);
}

function tombstonePredicate(ownerAlias: string, tombstoneAlias: string): string {
  return `${tombstoneAlias}.scope_id = ${ownerAlias}.scope_id`;
}

function assertConcreteScope(candidate: string): string {
  if (candidate === "*") {
    // SQL callers expand the authorized wildcard before invoking the adapter,
    // so a literal "*" here would silently match zero scopes.
    throw invalidRequest(
      'scope "*" must be expanded to concrete scope ids before calling the adapter',
    );
  }
  return candidate;
}

function resolveScopeFilter(request: {
  scopeId?: string;
  scopeIds?: readonly string[];
}): ScopeFilter {
  const hasSingle = request.scopeId !== undefined;
  const hasPlural = request.scopeIds !== undefined;
  if (hasSingle && hasPlural) {
    throw invalidRequest("scopeId and scopeIds are mutually exclusive");
  }
  if (hasPlural) {
    const raw = request.scopeIds;
    if (!Array.isArray(raw)) {
      throw invalidRequest("scopeIds must be an array of scope ids");
    }
    if (raw.length === 0) {
      throw invalidRequest("scopeIds must not be empty");
    }
    const deduped: string[] = [];
    for (const candidate of raw) {
      if (typeof candidate !== "string" || candidate.length === 0) {
        throw invalidRequest("scopeIds must contain non-empty strings");
      }
      assertConcreteScope(candidate);
      if (!deduped.includes(candidate)) deduped.push(candidate);
    }
    return {
      value: deduped,
      predicate: (alias) => `${alias}.scope_id = ANY($1::text[])`,
      tombstonePredicate,
    };
  }
  if (hasSingle) {
    const scopeId = request.scopeId as string;
    if (typeof scopeId !== "string" || scopeId.length === 0) {
      throw invalidRequest("scopeId must be a non-empty string");
    }
    assertConcreteScope(scopeId);
    return {
      value: scopeId,
      predicate: (alias) => `${alias}.scope_id = $1`,
      tombstonePredicate,
    };
  }
  throw invalidRequest("one of scopeId or scopeIds is required");
}

/** Exact-string dedupe that preserves caller order. */
function uniqueExact(values: readonly string[]): string[] {
  const seen = new Set<string>();
  const ordered: string[] = [];
  for (const value of values) {
    if (seen.has(value)) continue;
    seen.add(value);
    ordered.push(value);
  }
  return ordered;
}

export interface VerifyAuditChainOptions {
  scopeId?: string;
  /** Default true; set false for a hash-only structural check. */
  verifySignatures?: boolean;
  /** Optional key resolver; defaults to the `principals` table. */
  resolvePublicKey?: (principalId: string) => Promise<string | undefined> | string | undefined;
}

/**
 * Stage-1 bit-vector shortlist + stage-2 exact cosine rescore
 * (`docs/v2/11` §3.4, gate `adapter.vector_shortlist_parity`).
 */
export interface BinaryShortlistRequest {
  /** One concrete scope id, or an explicit multi-scope list (never both). */
  scopeId?: string;
  scopeIds?: readonly string[];
  embedderId: string;
  /** Canonical one-bit-per-dimension shortlist key (`qbinary`). */
  queryBits: Uint8Array;
  /**
   * Float query vector. When present the shortlist is rescored with exact
   * cosine; when absent the exact Hamming distance is returned as-is.
   */
  queryVector?: Float32Array | readonly number[];
  k?: number;
  /** Stage-1 window; defaults to `max(64, 8 * k)` per doc 11 §3.4. */
  shortlist?: number;
  /** Vector dimension; defaults to the adapter dimension. */
  dim?: number;
}

export interface ForgetInput {
  scopeId: string;
  /** Evidence ids whose derived rows must be scrubbed in one transaction. */
  evidenceIds: readonly string[];
  /**
   * `statement_timeout` for the cascade transaction, in ms (doc 11 §3.2).
   * Defaults to 60 s; a larger scope may raise it explicitly.
   */
  statementTimeoutMs?: number;
}

export interface DerivedScrubResult {
  scopeId: string;
  evidenceIds: string[];
  /** Deleted row count per derived table (0 when the driver reports none). */
  deleted: Record<string, number>;
}

export interface ForgetResult extends DerivedScrubResult {
  /** True when the transaction held `pg_advisory_xact_lock(hashtext(scope_id))`. */
  advisoryLocked: boolean;
}

// ---- hub -> embedded logical export (`hub.export_roundtrip`) ---------------

export const LOGICAL_EXPORT_SCHEMA_VERSION = "cortex/hub-export@1" as const;

/** Default `statement_timeout` guard for one `forget` cascade transaction. */
export const DEFAULT_FORGET_STATEMENT_TIMEOUT_MS = 60_000;

export type LogicalTable =
  | "scopes"
  | "principals"
  | "evidence"
  | "beliefs"
  | "derivations"
  | "tombstones"
  | "audit_log";

/** One canonical logical record: the digest is computed over exactly these. */
export interface ScopeLogicalRecord {
  table: LogicalTable;
  id: string;
  /** Logical fields only (never a derived `tsv`/vector column), canonical JSON. */
  data: Record<string, unknown>;
}

export interface LogicalScopeRow {
  scopeId: string;
  name: string;
  kind: string;
  parentScopeId: string | null;
  policyJson: string;
  createdAt: number;
  createdBy: string;
}

export interface LogicalPrincipalRow {
  principalId: string;
  kind: string;
  publicKeyPem: string;
  keyId: string;
  machineId: string | null;
  ownerPrincipalId: string | null;
  revokedAt: number | null;
  createdAt: number;
}

export interface LogicalEvidenceRow {
  evidenceId: string;
  scopeId: string;
  contentSha256: string;
  content: string | null;
  sourceUri: string | null;
  sourceClass: string;
  recordedBy: string;
  assertedBy: string;
  retrievedAt: number;
  validAt: number | null;
  recordedAt: number;
  expiredAt: number | null;
  status: string;
  integrityLevel: string;
  embedderId: string;
  dim: number;
  cryptoShred: boolean;
  keyId: string | null;
  signature: string;
  seq: number;
  valueHash: string | null;
  metadataJson: string | null;
  mediaJson: string | null;
}

export interface LogicalBeliefRow {
  beliefId: string;
  scopeId: string;
  kind: string;
  claimKey: string;
  content: string;
  contentHash: string;
  normalizedContent: string;
  normalizedClaim: string;
  integrityLevel: string;
  standing: string;
  authorPrincipalId: string;
  ownerPrincipalId: string;
  builderModel: string | null;
  builderEndpoint: string | null;
  validAt: number | null;
  invalidAt: number | null;
  recordedAt: number;
  expiredAt: number | null;
  supersededBy: string | null;
  payloadHash: string;
  signature: string;
  seq: number;
  valueHash: string | null;
  claimValueHash: string | null;
  metadataJson: string | null;
}

export interface LogicalDerivationRow {
  childId: string;
  parentType: string;
  parentId: string;
  edgeStrength: string;
  scopeId: string;
  createdAt: number;
}

export interface LogicalTombstoneRow {
  tombstoneId: string;
  scopeId: string;
  valueHash: string;
  targetId: string | null;
  reason: string;
  signedBy: string;
  signature: string;
  createdAt: number;
  seq: number;
}

export interface LogicalAuditRow {
  seq: number;
  scopeId: string;
  entryType: string;
  targetId: string | null;
  payloadHash: string;
  prevHash: string;
  entryHash: string;
  signature: string;
  signedBy: string;
  createdAt: number;
  metadataJson: string | null;
}

/**
 * Canonical, ordered export of one scope's logical content. Derived rows
 * (`tsv`, vectors, derived tables) are excluded by construction: they are
 * rebuildable, and the export must be comparable to an embedded file's.
 */
export interface ScopeLogicalSnapshot {
  schemaVersion: typeof LOGICAL_EXPORT_SCHEMA_VERSION;
  scopeId: string;
  exportedAt: number;
  scope: LogicalScopeRow | null;
  principals: LogicalPrincipalRow[];
  evidence: LogicalEvidenceRow[];
  beliefs: LogicalBeliefRow[];
  derivations: LogicalDerivationRow[];
  tombstones: LogicalTombstoneRow[];
  auditLog: LogicalAuditRow[];
  /**
   * Evidence/belief ids dropped because a scoped tombstone already covered
   * their value key — the export can therefore never leak a forgotten value.
   */
  tombstoneFiltered: string[];
  /** SHA-256 over the canonical sorted logical records. */
  logicalDigest: string;
}

export interface LogicalDigestVerification {
  ok: boolean;
  expected: string;
  actual: string;
  recordCount: number;
  failures: string[];
  /** Ids present in the snapshot whose value key a tombstone already covers. */
  tombstoneLeaks: string[];
}

/**
 * Minimal SQLite-shaped sink for `importScopeIntoSqlite`.
 *
 * The target is per-scope: one SQLite database may hold the exports of several
 * hub scopes side by side, so every write and read is keyed by `scopeId` and
 * the logical digest stays comparable per scope.
 */
export interface SqliteLogicalTarget {
  /** Persist one record for `scopeId` (idempotent on `(scope, table, id)`). */
  write(scopeId: string, record: ScopeLogicalRecord): void;
  /** Read back `scopeId`'s logical records, in any order. */
  readAll(scopeId: string): ScopeLogicalRecord[];
}

export interface ScopeImportResult {
  ok: boolean;
  imported: number;
  expectedDigest: string;
  readBackDigest: string;
  tombstoneLeaks: string[];
  failures: string[];
}

const LOGICAL_TABLE_ORDER: readonly LogicalTable[] = [
  "scopes",
  "principals",
  "evidence",
  "beliefs",
  "derivations",
  "tombstones",
  "audit_log",
];

function logicalTableRank(table: LogicalTable): number {
  const rank = LOGICAL_TABLE_ORDER.indexOf(table);
  return rank === -1 ? LOGICAL_TABLE_ORDER.length : rank;
}

/**
 * Build the canonical record set for a snapshot. Records are sorted by
 * `(table order, id)` only for the digest, so the digest is independent of
 * physical row order, driver column order and array ordering.
 */
export function logicalSnapshotRecords(
  snapshot: Pick<
    ScopeLogicalSnapshot,
    | "scopeId"
    | "scope"
    | "principals"
    | "evidence"
    | "beliefs"
    | "derivations"
    | "tombstones"
    | "auditLog"
  >,
): ScopeLogicalRecord[] {
  const records: ScopeLogicalRecord[] = [];
  // The top-level scope label is part of the logical identity: relabelling an
  // export must change the digest even when the scope row is absent.
  records.push({
    table: "scopes",
    id: snapshot.scopeId,
    data: snapshot.scope ? { ...snapshot.scope } : { scopeId: snapshot.scopeId },
  });
  if (snapshot.scope && snapshot.scope.scopeId !== snapshot.scopeId) {
    records.push({
      table: "scopes",
      id: snapshot.scope.scopeId,
      data: { ...snapshot.scope },
    });
  }
  for (const row of snapshot.principals) {
    records.push({ table: "principals", id: row.principalId, data: { ...row } });
  }
  for (const row of snapshot.evidence) {
    records.push({ table: "evidence", id: row.evidenceId, data: { ...row } });
  }
  for (const row of snapshot.beliefs) {
    records.push({ table: "beliefs", id: row.beliefId, data: { ...row } });
  }
  for (const row of snapshot.derivations) {
    records.push({
      table: "derivations",
      id: `${row.parentType}:${row.parentId}->${row.childId}`,
      data: { ...row },
    });
  }
  for (const row of snapshot.tombstones) {
    records.push({ table: "tombstones", id: row.tombstoneId, data: { ...row } });
  }
  for (const row of snapshot.auditLog) {
    records.push({ table: "audit_log", id: String(row.seq), data: { ...row } });
  }
  return records;
}

/** SHA-256 over canonical, sorted logical records (`hub.export_roundtrip`). */
export function logicalRecordsDigest(records: readonly ScopeLogicalRecord[]): string {
  const canonical = records
    .map((record) => ({ table: record.table, id: record.id, data: record.data }))
    .sort(
      (left, right) =>
        logicalTableRank(left.table) - logicalTableRank(right.table) ||
        compareStrings(left.id, right.id),
    );
  return sha256Hex(canonicalize(canonical));
}

function tombstoneValueHashes(tombstones: readonly LogicalTombstoneRow[]): Set<string> {
  return new Set(tombstones.map((row) => row.valueHash));
}

function findTombstoneLeaks(
  evidence: readonly LogicalEvidenceRow[],
  beliefs: readonly LogicalBeliefRow[],
  tombstones: readonly LogicalTombstoneRow[],
): string[] {
  const hashes = tombstoneValueHashes(tombstones);
  const leaks: string[] = [];
  for (const row of evidence) {
    if (row.valueHash !== null && hashes.has(row.valueHash)) leaks.push(row.evidenceId);
  }
  for (const row of beliefs) {
    if (row.valueHash !== null && hashes.has(row.valueHash)) leaks.push(row.beliefId);
    if (row.claimValueHash !== null && hashes.has(row.claimValueHash)) leaks.push(row.beliefId);
  }
  return [...new Set(leaks)].sort(compareStrings);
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
   * `scopeIds` (`cortex/multi-scope@1`) switches every arm — lexical evidence,
   * lexical belief, vector and both tombstone exclusions — to
   * `scope_id = ANY($1::text[])`; a single concrete `scopeId` keeps the
   * pre-multi-scope `scope_id = $1` predicate byte-for-byte. Every row carries
   * `scope_id`, so a cross-scope hit stays attributable.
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
    const scope = resolveScopeFilter(request);
    const ftsLimit = request.ftsLimit ?? Math.max(k * 4, 32);
    const vectorLiteral =
      request.queryVector === undefined ? null : toPgVectorLiteral(request.queryVector);
    const params: unknown[] = [
      scope.value, // $1 (string, or string[] for multi-scope)
      request.query, // $2
      ftsLimit, // $3
      vectorLiteral, // $4
      request.embedderId ?? null, // $5
      k, // $6
    ];
    const lexEvidenceScope = scope.predicate("e");
    const lexBeliefScope = scope.predicate("b");
    const vectorScope = scope.predicate("v");
    const evidenceTombstoneScope = scope.tombstonePredicate("e", "t");
    const beliefTombstoneScope = scope.tombstonePredicate("b", "t");
    const sql = `WITH lex AS (
  SELECT arm.id, arm.record_type, arm.scope_id, arm.score
  FROM (
    SELECT e.evidence_id AS id,
           'evidence'::text AS record_type,
           e.scope_id AS scope_id,
           ts_rank_cd(e.tsv, websearch_to_tsquery('simple'::regconfig, cortex_fold($2))) AS score
    FROM evidence AS e
    WHERE ${lexEvidenceScope}
      AND e.status = 'active'
      AND e.content IS NOT NULL
      AND e.tsv @@ websearch_to_tsquery('simple'::regconfig, cortex_fold($2))
      AND NOT EXISTS (
        SELECT 1 FROM tombstones AS t
        WHERE ${evidenceTombstoneScope}
          AND e.value_hash IS NOT NULL
          AND t.value_hash = e.value_hash
      )
    UNION ALL
    SELECT b.belief_id AS id,
           'belief'::text AS record_type,
           b.scope_id AS scope_id,
           ts_rank_cd(b.tsv, websearch_to_tsquery('simple'::regconfig, cortex_fold($2))) AS score
    FROM beliefs AS b
    WHERE ${lexBeliefScope}
      AND b.standing NOT IN ('retracted', 'superseded')
      AND b.tsv @@ websearch_to_tsquery('simple'::regconfig, cortex_fold($2))
      AND NOT EXISTS (
        SELECT 1 FROM tombstones AS t
        WHERE ${beliefTombstoneScope}
          AND t.value_hash IN (b.value_hash, b.claim_value_hash)
      )
  ) AS arm
  ORDER BY arm.score DESC, arm.id ASC
  LIMIT $3
),
vec AS (
  SELECT v.owner_id AS id,
         v.owner_type AS record_type,
         v.scope_id AS scope_id,
         1 - (v.vec <=> $4::vector) AS score
  FROM vectors AS v
  WHERE ${vectorScope}
    AND v.embedder_id = $5
    AND $4::vector IS NOT NULL
    AND v.vec IS NOT NULL
    AND vector_dims($4::vector) = v.dim
  ORDER BY v.vec <=> $4::vector
  LIMIT $3
)
SELECT fused.id,
       fused.record_type,
       fused.scope_id,
       fused.score,
       fused.lex_score,
       fused.vec_score
FROM (
  SELECT COALESCE(l.id, v.id) AS id,
         COALESCE(l.record_type, v.record_type) AS record_type,
         COALESCE(l.scope_id, v.scope_id) AS scope_id,
         l.score AS lex_score,
         v.score AS vec_score,
         GREATEST(COALESCE(l.score, 0), COALESCE(v.score, 0)) AS score
  FROM lex AS l
  FULL OUTER JOIN vec AS v
    ON v.id = l.id AND v.record_type = l.record_type
) AS fused
ORDER BY fused.score DESC, fused.id ASC, fused.scope_id ASC
LIMIT $6`;
    return { sql, params };
  }

  /**
   * Exact bit-vector shortlist (`bit_count(qbinary # binary_bits)`) followed by
   * an exact cosine rescore over that shortlist — the two-stage dense arm of
   * `docs/v2/11` §3.4 and the shape `adapter.vector_shortlist_parity` freezes.
   *
   * Stage 1 is an exact integer ordering, so the id sequence is reproducible
   * and identical to the JS engine's at `shortlist = max(64, 8 * k)`. Postgres
   * 16 has no `bytea -> bit` cast, so the XOR is taken byte-by-byte
   * (`get_byte(a, i) # get_byte(b, i)`) and each byte's `bit_count(bit(8))` is
   * summed: still an exact popcount of the XOR, never a float. Scope, embedder,
   * dimension, key bytes, limits and vector are all bound as `$n`; the explicit
   * `v.dim = $4` is what stops a 380-d row (also 48 bytes) from entering a
   * 384-d shortlist.
   */
  binaryShortlistSql(request: BinaryShortlistRequest): HybridSearchSql {
    if (!request.embedderId) {
      throw new PostgresAdapterError("binaryShortlistSql: embedderId is required");
    }
    if (!(request.queryBits instanceof Uint8Array) || request.queryBits.length === 0) {
      throw new PostgresAdapterError(
        "binaryShortlistSql: queryBits must be a non-empty Uint8Array",
      );
    }
    const k = request.k ?? 10;
    if (!Number.isInteger(k) || k < 1) {
      throw new PostgresAdapterError("binaryShortlistSql: k must be a positive integer");
    }
    const shortlist = request.shortlist ?? Math.max(64, 8 * k);
    if (!Number.isInteger(shortlist) || shortlist < 1) {
      throw new PostgresAdapterError("binaryShortlistSql: shortlist must be a positive integer");
    }
    const dim = assertEmbeddingDim(request.dim ?? this.dim);
    const bytes = Math.ceil(dim / 8);
    if (request.queryBits.length !== bytes) {
      throw new PostgresAdapterError(
        `binaryShortlistSql: queryBits must be ${bytes} bytes for dim ${dim}`,
      );
    }
    const scope = resolveScopeFilter(request);
    const vectorLiteral =
      request.queryVector === undefined ? null : toPgVectorLiteral(request.queryVector);
    const params: unknown[] = [
      scope.value, // $1
      request.embedderId, // $2
      bytes, // $3
      dim, // $4
      request.queryBits, // $5
      shortlist, // $6
    ];
    if (vectorLiteral !== null) params.push(vectorLiteral); // $7 (stage-2 only)
    params.push(k); // $7 (shortlist-only) or $8 (rescored)
    const shortlistSql = `shortlist AS (
  SELECT v.owner_id AS id,
         v.owner_type AS record_type,
         v.scope_id AS scope_id,
         (SELECT COALESCE(sum(bit_count((get_byte(v.binary_bits, gs.pos) # get_byte($5::bytea, gs.pos))::bit(8))), 0)
          FROM generate_series(0, octet_length(v.binary_bits) - 1) AS gs(pos)) AS distance
  FROM vectors AS v
  WHERE ${scope.predicate("v")}
    AND v.embedder_id = $2
    AND v.dim = $4
    AND v.binary_bits IS NOT NULL
    AND octet_length(v.binary_bits) = $3
  ORDER BY distance ASC, v.owner_type ASC, v.owner_id ASC
  LIMIT $6
)`;
    const rescoreSql = `WITH ${shortlistSql}
SELECT s.id,
       s.record_type,
       s.scope_id,
       s.distance,
       1 - (v.vec <=> $7::vector) AS cosine
FROM shortlist AS s
JOIN vectors AS v ON v.owner_id = s.id
WHERE v.vec IS NOT NULL
  AND vector_dims($7::vector) = v.dim
ORDER BY cosine DESC, s.id ASC
LIMIT $8`;
    const shortlistOnlySql = `WITH ${shortlistSql}
SELECT s.id,
       s.record_type,
       s.scope_id,
       s.distance,
       NULL::double precision AS cosine
FROM shortlist AS s
ORDER BY s.distance ASC, s.id ASC
LIMIT $7`;
    return { sql: vectorLiteral === null ? shortlistOnlySql : rescoreSql, params };
  }

  // ---- cascade: forget / derived scrub --------------------------------

  /**
   * Atomic `forget` cascade for one scope (`docs/v2/11` §3.2).
   *
   * One transaction, one `pg_advisory_xact_lock(hashtext(scope_id))` (the
   * withdraw → compute → rebuild order is not composable across concurrent
   * deletes), then `SET LOCAL statement_timeout` (via the transaction-local
   * `set_config`, so the value is bound, never spliced), then a parameterised
   * `DELETE` from every derived table that carries an evidence id. Nothing is
   * interpolated: the scope is `$1` and the id list is `$2::text[]`.
   */
  async forget(input: ForgetInput): Promise<ForgetResult> {
    const scopeId = input.scopeId;
    if (!scopeId || typeof scopeId !== "string") {
      throw invalidRequest("forget: scopeId is required");
    }
    if (scopeId === "*" || Array.isArray(scopeId)) {
      throw invalidRequest("forget: wildcards and scope arrays are not allowed on a write");
    }
    const statementTimeoutMs = input.statementTimeoutMs ?? DEFAULT_FORGET_STATEMENT_TIMEOUT_MS;
    if (!Number.isInteger(statementTimeoutMs) || statementTimeoutMs < 1) {
      throw invalidRequest("forget: statementTimeoutMs must be a positive integer");
    }
    const evidenceIds = uniqueExact(input.evidenceIds ?? []);
    return await this.withTransaction(async (tx) => {
      await tx.query("SELECT pg_advisory_xact_lock(hashtext($1))", [scopeId]);
      // `SET LOCAL statement_timeout` cannot take a bind parameter; the
      // transaction-local `set_config` can, and it is the same guard.
      await tx.query("SELECT set_config('statement_timeout', $1, true)", [
        String(statementTimeoutMs),
      ]);
      const scrubbed = await this.scrubDerivedForEvidence(tx, scopeId, evidenceIds);
      return { ...scrubbed, advisoryLocked: true };
    });
  }

  /**
   * Scrub every derived row that belongs to `evidenceIds` inside one scope,
   * using the caller's transaction. Both the scope and the id list are bound,
   * and every table is reachable from `scope_id` first.
   */
  async scrubDerivedForEvidence(
    tx: PgQueryable,
    scopeId: string,
    evidenceIds: readonly string[],
  ): Promise<DerivedScrubResult> {
    if (!scopeId || typeof scopeId !== "string") {
      throw invalidRequest("scrubDerivedForEvidence: scopeId is required");
    }
    const ids = uniqueExact(evidenceIds);
    const deleted: Record<string, number> = {};
    if (ids.length === 0) return { scopeId, evidenceIds: ids, deleted };
    // `entity_vectors`, `synonym_edges` and `entity_degrees` are keyed by
    // entity, not evidence, so they follow the entity cascade (the embedded
    // `scrubEvidenceProvenance` deletes them only when the entity itself is
    // removed). Every table below is evidence-keyed, evidence-provenance-keyed,
    // or derived from the entity links of the retracted evidence. Order matters
    // in three places: community vectors before the summaries they reference,
    // entity aliases before the links they count, and links last among the
    // entity-keyed arms.
    const statements: ReadonlyArray<readonly [string, string]> = [
      [
        "enrichment_state",
        "DELETE FROM enrichment_state WHERE scope_id = $1 AND evidence_id = ANY($2::text[])",
      ],
      [
        "evidence_context",
        "DELETE FROM evidence_context WHERE scope_id = $1 AND evidence_id = ANY($2::text[])",
      ],
      [
        "subject_mentions",
        "DELETE FROM subject_mentions WHERE scope_id = $1 AND evidence_id = ANY($2::text[])",
      ],
      [
        "join_key_mentions",
        "DELETE FROM join_key_mentions WHERE scope_id = $1 AND evidence_id = ANY($2::text[])",
      ],
      [
        "claim_facets",
        "DELETE FROM claim_facets WHERE scope_id = $1 AND evidence_id = ANY($2::text[])",
      ],
      [
        "semantic_gain_edges",
        `DELETE FROM semantic_gain_edges
         WHERE scope_id = $1
           AND (src_evidence_id = ANY($2::text[]) OR dst_evidence_id = ANY($2::text[]))`,
      ],
      [
        "evidence_links",
        `DELETE FROM evidence_links
         WHERE scope_id = $1
           AND (src_evidence_id = ANY($2::text[]) OR dst_evidence_id = ANY($2::text[]))`,
      ],
      [
        "traversal_traces",
        `DELETE FROM traversal_traces AS tt
         WHERE tt.scope_id = $1
           AND CASE WHEN jsonb_typeof(tt.evidence_ids_json::jsonb) = 'array'
                    THEN EXISTS (
                      SELECT 1
                      FROM jsonb_array_elements_text(tt.evidence_ids_json::jsonb) AS touched(id)
                      WHERE touched.id = ANY($2::text[])
                    )
                    ELSE false END`,
      ],
      [
        "triple_vectors",
        `DELETE FROM triple_vectors AS tv
         WHERE tv.scope_id = $1
           AND CASE WHEN jsonb_typeof(tv.source_evidence_ids_json::jsonb) = 'array'
                    THEN EXISTS (
                      SELECT 1
                      FROM jsonb_array_elements_text(tv.source_evidence_ids_json::jsonb) AS source(id)
                      WHERE source.id = ANY($2::text[])
                    )
                    ELSE false END`,
      ],
      [
        "vectors",
        `DELETE FROM vectors
         WHERE scope_id = $1 AND owner_type = 'evidence' AND owner_id = ANY($2::text[])`,
      ],
      [
        "community_summary_vectors",
        `DELETE FROM community_summary_vectors AS cv
         WHERE cv.scope_id = $1
           AND EXISTS (
             SELECT 1
             FROM community_summaries AS cs
             WHERE cs.scope_id = cv.scope_id
               AND cs.community_id = cv.community_id
               AND CASE WHEN jsonb_typeof(cs.evidence_ids_json::jsonb) = 'array'
                        THEN EXISTS (
                          SELECT 1
                          FROM jsonb_array_elements_text(cs.evidence_ids_json::jsonb) AS evidence(id)
                          WHERE evidence.id = ANY($2::text[])
                        )
                        ELSE false END
           )`,
      ],
      [
        "community_summaries",
        `DELETE FROM community_summaries AS cs
         WHERE cs.scope_id = $1
           AND CASE WHEN jsonb_typeof(cs.evidence_ids_json::jsonb) = 'array'
                    THEN EXISTS (
                      SELECT 1
                      FROM jsonb_array_elements_text(cs.evidence_ids_json::jsonb) AS evidence(id)
                      WHERE evidence.id = ANY($2::text[])
                    )
                    ELSE false END`,
      ],
      [
        "entity_aliases",
        `DELETE FROM entity_aliases AS ea
         WHERE ea.scope_id = $1
           AND EXISTS (
             SELECT 1 FROM entity_links AS el
             WHERE el.scope_id = ea.scope_id
               AND el.entity_id = ea.entity_id
               AND el.subject_type = 'evidence'
               AND el.subject_id = ANY($2::text[])
           )
           AND NOT EXISTS (
             SELECT 1 FROM entity_links AS survivor
             WHERE survivor.scope_id = ea.scope_id
               AND survivor.entity_id = ea.entity_id
               AND NOT (
                 survivor.subject_type = 'evidence'
                 AND survivor.subject_id = ANY($2::text[])
               )
           )`,
      ],
      [
        "entity_links",
        `DELETE FROM entity_links
         WHERE scope_id = $1 AND subject_type = 'evidence' AND subject_id = ANY($2::text[])`,
      ],
      [
        "derivations",
        `DELETE FROM derivations
         WHERE scope_id = $1 AND parent_type = 'evidence' AND parent_id = ANY($2::text[])`,
      ],
    ];
    for (const [table, sql] of statements) {
      const result = await tx.query(sql, [scopeId, ids]);
      deleted[table] = Number(result.rowCount ?? result.rows.length ?? 0);
    }
    return { scopeId, evidenceIds: ids, deleted };
  }

  // ---- hub -> embedded logical export ---------------------------------

  /**
   * Export one scope's logical content in canonical order and digest it
   * (`hub.export_roundtrip`, `docs/v2/11` §1.1 B-2 / §9).
   *
   * Only logical columns are read: derived `tsv`/vector/degree rows are
   * rebuildable, so they must not make a hub export differ from an embedded
   * file. Evidence and beliefs already covered by a scoped tombstone are
   * dropped and reported in `tombstoneFiltered`, which is what makes
   * "zero tombstoned leaks" provable rather than asserted.
   */
  async exportScopeLogicalSnapshot(
    scopeId: string,
    options: { exportedAt?: number } = {},
  ): Promise<ScopeLogicalSnapshot> {
    if (!scopeId || typeof scopeId !== "string" || scopeId === "*") {
      throw invalidRequest("exportScopeLogicalSnapshot: one concrete scopeId is required");
    }
    const scopeResult = await this.run(
      `SELECT scope_id, name, kind, parent_scope_id, policy_json, created_at, created_by
       FROM scopes WHERE scope_id = $1`,
      [scopeId],
    );
    const evidenceResult = await this.run(
      `SELECT evidence_id, scope_id, content_sha256, content, source_uri, source_class,
              recorded_by, asserted_by, retrieved_at, valid_at, recorded_at, expired_at,
              status, integrity_level, embedder_id, dim, crypto_shred, key_id, signature,
              seq, value_hash, metadata_json, media_json
       FROM evidence
       WHERE scope_id = $1
       ORDER BY seq ASC, evidence_id ASC`,
      [scopeId],
    );
    const beliefResult = await this.run(
      `SELECT belief_id, scope_id, kind, claim_key, content, content_hash,
              normalized_content, normalized_claim, integrity_level, standing,
              author_principal_id, owner_principal_id, builder_model, builder_endpoint,
              valid_at, invalid_at, recorded_at, expired_at, superseded_by, payload_hash,
              signature, seq, value_hash, claim_value_hash, metadata_json
       FROM beliefs
       WHERE scope_id = $1
       ORDER BY seq ASC, belief_id ASC`,
      [scopeId],
    );
    const derivationResult = await this.run(
      `SELECT child_id, parent_type, parent_id, edge_strength, scope_id, created_at
       FROM derivations
       WHERE scope_id = $1
       ORDER BY parent_type ASC, parent_id ASC, child_id ASC`,
      [scopeId],
    );
    const tombstoneResult = await this.run(
      `SELECT tombstone_id, scope_id, value_hash, target_id, reason, signed_by,
              signature, created_at, seq
       FROM tombstones
       WHERE scope_id = $1
       ORDER BY seq ASC, tombstone_id ASC`,
      [scopeId],
    );
    const auditResult = await this.run(
      `SELECT seq, scope_id, entry_type, target_id, payload_hash, prev_hash, entry_hash,
              signature, signed_by, created_at, metadata_json
       FROM audit_log
       WHERE scope_id = $1
       ORDER BY seq ASC`,
      [scopeId],
    );

    const tombstones = tombstoneResult.rows
      .map(mapLogicalTombstone)
      .sort(
        (left, right) =>
          left.seq - right.seq || compareStrings(left.tombstoneId, right.tombstoneId),
      );
    const tombstoneHashes = tombstoneValueHashes(tombstones);
    const tombstoneFiltered: string[] = [];
    const evidence: LogicalEvidenceRow[] = [];
    for (const row of evidenceResult.rows
      .map(mapLogicalEvidence)
      .sort(
        (left, right) => left.seq - right.seq || compareStrings(left.evidenceId, right.evidenceId),
      )) {
      if (row.valueHash !== null && tombstoneHashes.has(row.valueHash)) {
        tombstoneFiltered.push(row.evidenceId);
        continue;
      }
      evidence.push(row);
    }
    const beliefs: LogicalBeliefRow[] = [];
    for (const row of beliefResult.rows
      .map(mapLogicalBelief)
      .sort(
        (left, right) => left.seq - right.seq || compareStrings(left.beliefId, right.beliefId),
      )) {
      if (
        (row.valueHash !== null && tombstoneHashes.has(row.valueHash)) ||
        (row.claimValueHash !== null && tombstoneHashes.has(row.claimValueHash))
      ) {
        tombstoneFiltered.push(row.beliefId);
        continue;
      }
      beliefs.push(row);
    }
    const derivations = derivationResult.rows
      .map(mapLogicalDerivation)
      .sort((left, right) =>
        compareStrings(
          `${left.parentType}:${left.parentId}->${left.childId}`,
          `${right.parentType}:${right.parentId}->${right.childId}`,
        ),
      );
    const auditLog = auditResult.rows
      .map(mapLogicalAudit)
      .sort((left, right) => left.seq - right.seq);

    const referenced = new Set<string>();
    // The scope's creator is a logical participant even when no record's
    // signed_by/owner column names it (a freshly created, still-empty scope).
    if (scopeResult.rows[0]) referenced.add(asString(scopeResult.rows[0].created_by));
    for (const row of evidence) {
      referenced.add(row.recordedBy);
      referenced.add(row.assertedBy);
    }
    for (const row of beliefs) {
      referenced.add(row.authorPrincipalId);
      referenced.add(row.ownerPrincipalId);
    }
    for (const row of tombstones) referenced.add(row.signedBy);
    for (const row of auditLog) referenced.add(row.signedBy);
    const principalIds = [...referenced].filter((id) => id.length > 0).sort(compareStrings);
    let principals: LogicalPrincipalRow[] = [];
    if (principalIds.length > 0) {
      const principalResult = await this.run(
        `SELECT principal_id, kind, public_key_pem, key_id, machine_id,
                owner_principal_id, revoked_at, created_at
         FROM principals
         WHERE principal_id = ANY($1::text[])
         ORDER BY principal_id ASC`,
        [principalIds],
      );
      principals = principalResult.rows.map(mapLogicalPrincipal);
    }

    const scopeRow = scopeResult.rows[0];
    const snapshot: Omit<ScopeLogicalSnapshot, "logicalDigest"> = {
      schemaVersion: LOGICAL_EXPORT_SCHEMA_VERSION,
      scopeId,
      exportedAt: options.exportedAt ?? Date.now(),
      scope: scopeRow ? mapLogicalScope(scopeRow) : null,
      principals,
      evidence,
      beliefs,
      derivations,
      tombstones,
      auditLog,
      tombstoneFiltered: tombstoneFiltered.sort(compareStrings),
    };
    return { ...snapshot, logicalDigest: logicalRecordsDigest(logicalSnapshotRecords(snapshot)) };
  }
}

// ---- logical row mapping (physical column -> logical field) ---------------

function asString(value: unknown): string {
  if (value === null || value === undefined) return "";
  return String(value);
}

function asNullableString(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  return String(value);
}

function asNumber(value: unknown): number {
  const numeric = Number(value ?? 0);
  return Number.isFinite(numeric) ? numeric : 0;
}

function asNullableNumber(value: unknown): number | null {
  if (value === null || value === undefined) return null;
  const numeric = Number(value);
  return Number.isFinite(numeric) ? numeric : null;
}

function asBoolean(value: unknown): boolean {
  return (
    value === true ||
    value === 1 ||
    value === "1" ||
    value === "t" ||
    value === "true"
  );
}

function mapLogicalScope(row: PgRow): LogicalScopeRow {
  return {
    scopeId: asString(row.scope_id),
    name: asString(row.name),
    kind: asString(row.kind),
    parentScopeId: asNullableString(row.parent_scope_id),
    policyJson: asString(row.policy_json),
    createdAt: asNumber(row.created_at),
    createdBy: asString(row.created_by),
  };
}

function mapLogicalPrincipal(row: PgRow): LogicalPrincipalRow {
  return {
    principalId: asString(row.principal_id),
    kind: asString(row.kind),
    publicKeyPem: asString(row.public_key_pem),
    keyId: asString(row.key_id),
    machineId: asNullableString(row.machine_id),
    ownerPrincipalId: asNullableString(row.owner_principal_id),
    revokedAt: asNullableNumber(row.revoked_at),
    createdAt: asNumber(row.created_at),
  };
}

function mapLogicalEvidence(row: PgRow): LogicalEvidenceRow {
  return {
    evidenceId: asString(row.evidence_id),
    scopeId: asString(row.scope_id),
    contentSha256: asString(row.content_sha256),
    content: asNullableString(row.content),
    sourceUri: asNullableString(row.source_uri),
    sourceClass: asString(row.source_class),
    recordedBy: asString(row.recorded_by),
    assertedBy: asString(row.asserted_by),
    retrievedAt: asNumber(row.retrieved_at),
    validAt: asNullableNumber(row.valid_at),
    recordedAt: asNumber(row.recorded_at),
    expiredAt: asNullableNumber(row.expired_at),
    status: asString(row.status),
    integrityLevel: asString(row.integrity_level),
    embedderId: asString(row.embedder_id),
    dim: asNumber(row.dim),
    cryptoShred: asBoolean(row.crypto_shred),
    keyId: asNullableString(row.key_id),
    signature: asString(row.signature),
    seq: asNumber(row.seq),
    valueHash: asNullableString(row.value_hash),
    metadataJson: asNullableString(row.metadata_json),
    mediaJson: asNullableString(row.media_json),
  };
}

function mapLogicalBelief(row: PgRow): LogicalBeliefRow {
  return {
    beliefId: asString(row.belief_id),
    scopeId: asString(row.scope_id),
    kind: asString(row.kind),
    claimKey: asString(row.claim_key),
    content: asString(row.content),
    contentHash: asString(row.content_hash),
    normalizedContent: asString(row.normalized_content),
    normalizedClaim: asString(row.normalized_claim),
    integrityLevel: asString(row.integrity_level),
    standing: asString(row.standing),
    authorPrincipalId: asString(row.author_principal_id),
    ownerPrincipalId: asString(row.owner_principal_id),
    builderModel: asNullableString(row.builder_model),
    builderEndpoint: asNullableString(row.builder_endpoint),
    validAt: asNullableNumber(row.valid_at),
    invalidAt: asNullableNumber(row.invalid_at),
    recordedAt: asNumber(row.recorded_at),
    expiredAt: asNullableNumber(row.expired_at),
    supersededBy: asNullableString(row.superseded_by),
    payloadHash: asString(row.payload_hash),
    signature: asString(row.signature),
    seq: asNumber(row.seq),
    valueHash: asNullableString(row.value_hash),
    claimValueHash: asNullableString(row.claim_value_hash),
    metadataJson: asNullableString(row.metadata_json),
  };
}

function mapLogicalDerivation(row: PgRow): LogicalDerivationRow {
  return {
    childId: asString(row.child_id),
    parentType: asString(row.parent_type),
    parentId: asString(row.parent_id),
    edgeStrength: asString(row.edge_strength),
    scopeId: asString(row.scope_id),
    createdAt: asNumber(row.created_at),
  };
}

function mapLogicalTombstone(row: PgRow): LogicalTombstoneRow {
  return {
    tombstoneId: asString(row.tombstone_id),
    scopeId: asString(row.scope_id),
    valueHash: asString(row.value_hash),
    targetId: asNullableString(row.target_id),
    reason: asString(row.reason),
    signedBy: asString(row.signed_by),
    signature: asString(row.signature),
    createdAt: asNumber(row.created_at),
    seq: asNumber(row.seq),
  };
}

function mapLogicalAudit(row: PgRow): LogicalAuditRow {
  return {
    seq: asNumber(row.seq),
    scopeId: asString(row.scope_id),
    entryType: asString(row.entry_type),
    targetId: asNullableString(row.target_id),
    payloadHash: asString(row.payload_hash),
    prevHash: asString(row.prev_hash),
    entryHash: asString(row.entry_hash),
    signature: asString(row.signature),
    signedBy: asString(row.signed_by),
    createdAt: asNumber(row.created_at),
    metadataJson: asNullableString(row.metadata_json),
  };
}

/** Recompute a snapshot's digest from its own records and check for leaks. */
export function verifyLogicalDigest(
  snapshot: ScopeLogicalSnapshot,
): LogicalDigestVerification {
  const actual = logicalRecordsDigest(logicalSnapshotRecords(snapshot));
  const failures: string[] = [];
  if (snapshot.schemaVersion !== LOGICAL_EXPORT_SCHEMA_VERSION) {
    failures.push(
      `schemaVersion mismatch: expected ${LOGICAL_EXPORT_SCHEMA_VERSION}, got ${String(snapshot.schemaVersion)}`,
    );
  }
  if (actual !== snapshot.logicalDigest) {
    failures.push(`logical digest mismatch: expected ${snapshot.logicalDigest}, computed ${actual}`);
  }
  const tombstoneLeaks = findTombstoneLeaks(
    snapshot.evidence,
    snapshot.beliefs,
    snapshot.tombstones,
  );
  for (const id of tombstoneLeaks) {
    failures.push(`tombstoned value leaked into export: ${id}`);
  }
  const unsorted = canonicalOrderFailures(snapshot);
  failures.push(...unsorted);
  return {
    ok: failures.length === 0,
    expected: snapshot.logicalDigest,
    actual,
    recordCount: logicalSnapshotRecords(snapshot).length,
    failures,
    tombstoneLeaks,
  };
}

function isCanonicalOrder<T>(
  rows: readonly T[],
  compare: (left: T, right: T) => number,
): boolean {
  for (let index = 1; index < rows.length; index += 1) {
    const previous = rows[index - 1] as T;
    const current = rows[index] as T;
    if (compare(previous, current) > 0) return false;
  }
  return true;
}

function seqThenId<T>(
  seq: (row: T) => number,
  id: (row: T) => string,
): (left: T, right: T) => number {
  return (left, right) => seq(left) - seq(right) || compareStrings(id(left), id(right));
}

function canonicalOrderFailures(snapshot: ScopeLogicalSnapshot): string[] {
  const failures: string[] = [];
  if (
    !isCanonicalOrder(
      snapshot.evidence,
      seqThenId<LogicalEvidenceRow>((row) => row.seq, (row) => row.evidenceId),
    )
  ) {
    failures.push("evidence is not in canonical (seq, id) order");
  }
  if (
    !isCanonicalOrder(
      snapshot.beliefs,
      seqThenId<LogicalBeliefRow>((row) => row.seq, (row) => row.beliefId),
    )
  ) {
    failures.push("beliefs is not in canonical (seq, id) order");
  }
  if (
    !isCanonicalOrder(
      snapshot.tombstones,
      seqThenId<LogicalTombstoneRow>((row) => row.seq, (row) => row.tombstoneId),
    )
  ) {
    failures.push("tombstones is not in canonical (seq, id) order");
  }
  if (
    !isCanonicalOrder(
      snapshot.auditLog,
      seqThenId<LogicalAuditRow>((row) => row.seq, (row) => String(row.seq)),
    )
  ) {
    failures.push("auditLog is not in canonical seq order");
  }
  if (
    !isCanonicalOrder(snapshot.principals, (left, right) =>
      compareStrings(left.principalId, right.principalId),
    )
  ) {
    failures.push("principals is not in canonical id order");
  }
  if (
    !isCanonicalOrder(snapshot.derivations, (left, right) =>
      compareStrings(
        `${left.parentType}:${left.parentId}->${left.childId}`,
        `${right.parentType}:${right.parentId}->${right.childId}`,
      ),
    )
  ) {
    failures.push("derivations is not in canonical (parent, child) order");
  }
  return failures;
}

/**
 * Import a logical snapshot into a SQLite-shaped target, tombstones first, and
 * prove the round trip: the target's logical digest must equal the hub's and
 * no tombstoned value may survive the import.
 *
 * The import fails closed: a snapshot whose own digest does not verify writes
 * nothing.
 */
export function importScopeIntoSqlite(
  snapshot: ScopeLogicalSnapshot,
  target: SqliteLogicalTarget,
): ScopeImportResult {
  const verification = verifyLogicalDigest(snapshot);
  if (!verification.ok) {
    return {
      ok: false,
      imported: 0,
      expectedDigest: snapshot.logicalDigest,
      readBackDigest: "",
      tombstoneLeaks: verification.tombstoneLeaks,
      failures: verification.failures,
    };
  }
  const hashes = tombstoneValueHashes(snapshot.tombstones);
  const records = logicalSnapshotRecords(snapshot)
    .filter((record) => {
      // The tombstone rows themselves carry a value hash; only the rows a
      // tombstone is meant to suppress are filtered.
      if (record.table !== "evidence" && record.table !== "beliefs") return true;
      const data = record.data;
      const valueHash = asNullableString(data.valueHash);
      const claimValueHash = asNullableString(data.claimValueHash);
      if (valueHash !== null && hashes.has(valueHash)) return false;
      if (claimValueHash !== null && hashes.has(claimValueHash)) return false;
      return true;
    })
    .sort((left, right) => {
      const leftRank = left.table === "tombstones" ? -1 : logicalTableRank(left.table);
      const rightRank = right.table === "tombstones" ? -1 : logicalTableRank(right.table);
      return leftRank - rightRank || compareStrings(left.id, right.id);
    });
  for (const record of records) target.write(snapshot.scopeId, record);

  const readBack = target.readAll(snapshot.scopeId);
  const readBackDigest = logicalRecordsDigest(readBack);
  const readBackLeaks = findTombstoneLeaks(
    readBack.filter((r) => r.table === "evidence").map((r) => r.data as unknown as LogicalEvidenceRow),
    readBack.filter((r) => r.table === "beliefs").map((r) => r.data as unknown as LogicalBeliefRow),
    readBack.filter((r) => r.table === "tombstones").map((r) => r.data as unknown as LogicalTombstoneRow),
  );
  const failures: string[] = [];
  if (readBackDigest !== snapshot.logicalDigest) {
    failures.push(
      `round-trip digest mismatch: hub ${snapshot.logicalDigest}, sqlite ${readBackDigest}`,
    );
  }
  for (const id of readBackLeaks) {
    failures.push(`tombstoned value survived import: ${id}`);
  }
  return {
    ok: failures.length === 0,
    imported: records.length,
    expectedDigest: snapshot.logicalDigest,
    readBackDigest,
    tombstoneLeaks: readBackLeaks,
    failures,
  };
}

/**
 * Concrete SQLite sink for `importScopeIntoSqlite`.
 *
 * It stages the canonical logical records in `hub_export_records` — the export
 * is a *logical* transport, so the embedded domain tables are written by the
 * embedded gateway from these records, not guessed here. The table is
 * idempotent on `(table_name, record_id)`, so a repeated import converges.
 */
export function createSqliteLogicalTarget(db: DatabaseHandle): SqliteLogicalTarget {
  // The staging table is per scope: importing scope A then scope B into the
  // same embedded database must not collide on `(table, id)` (ids are only
  // unique inside a scope), and `readAll(scope)` must never return a foreign
  // scope's rows.
  db.exec(
    `CREATE TABLE IF NOT EXISTS hub_export_records (
       scope_id text NOT NULL,
       table_name text NOT NULL,
       record_id text NOT NULL,
       canonical_json text NOT NULL,
       PRIMARY KEY (scope_id, table_name, record_id)
     )`,
  );
  db.exec(
    `CREATE INDEX IF NOT EXISTS hub_export_records_scope_idx
       ON hub_export_records(scope_id)`,
  );
  const insert = db.prepare(
    `INSERT INTO hub_export_records (scope_id, table_name, record_id, canonical_json)
     VALUES (?, ?, ?, ?)
     ON CONFLICT (scope_id, table_name, record_id) DO NOTHING`,
  );
  const selectAll = db.prepare(
    `SELECT table_name, record_id, canonical_json
     FROM hub_export_records
     WHERE scope_id = ?`,
  );
  return {
    write(scopeId: string, record: ScopeLogicalRecord): void {
      insert.run(scopeId, record.table, record.id, canonicalize(record.data));
    },
    readAll(scopeId: string): ScopeLogicalRecord[] {
      const rows = selectAll.all<{
        table_name: string;
        record_id: string;
        canonical_json: string;
      }>(scopeId);
      return rows.map((row) => ({
        table: row.table_name as LogicalTable,
        id: String(row.record_id),
        data: JSON.parse(String(row.canonical_json)) as Record<string, unknown>,
      }));
    },
  };
}
