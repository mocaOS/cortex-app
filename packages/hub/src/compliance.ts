/**
 * Hub-only compliance state: the replica registry, per-scope erasure deadlines
 * and the verified-receipt ledger behind `hub.erasure_receipt` / `hub.residency`
 * (doc 11 §4.1, §4.3).
 *
 * Everything here lives in **hub-owned, additive** tables in the hub's own
 * SQLite file. Core tables, core semantics and `user_version` are untouched, so
 * an `embedded` engine opening the same file sees exactly what it wrote.
 *
 * The enforced rule from doc 11 §4.1 is simple and deliberately non-negotiable:
 * a replica that misses its receipt deadline is `non_compliant` and its reads of
 * that scope are refused until a verified receipt (positive *or* the explicit
 * negative `targets: []`, `reason: "never_held"` form) lands.
 */

import { randomBytes } from "node:crypto";

import {
  canonicalize,
  sha256Hex,
  signPayload,
  verifySignature,
  type DatabaseHandle,
  type PrincipalKeypair,
} from "@mocaos/cortex-core";

import { HubAuthError } from "./auth.ts";

const DEFAULT_RECEIPT_DEADLINE_HOURS = 72;
const HOUR_MS = 3_600_000;

const COMPLIANCE_SCHEMA = `
CREATE TABLE IF NOT EXISTS hub_replicas (
  replica_id TEXT PRIMARY KEY,
  principal_id TEXT NOT NULL,
  scope_ids_json TEXT NOT NULL,
  region TEXT NOT NULL,
  status TEXT NOT NULL,
  registered_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_hub_replicas_principal ON hub_replicas(principal_id);

CREATE TABLE IF NOT EXISTS hub_scope_residency (
  scope_id TEXT PRIMARY KEY,
  regions_json TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  updated_by TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS hub_erasure_requests (
  request_id TEXT PRIMARY KEY,
  scope_id TEXT NOT NULL,
  tombstone_id TEXT NOT NULL,
  subject TEXT NOT NULL,
  deadline_at INTEGER NOT NULL,
  receipt_deadline_hours INTEGER NOT NULL,
  created_at TEXT NOT NULL,
  created_by TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_hub_erasure_requests_scope ON hub_erasure_requests(scope_id, tombstone_id);

CREATE TABLE IF NOT EXISTS hub_erasure_replicas (
  request_id TEXT NOT NULL,
  replica_id TEXT NOT NULL,
  status TEXT NOT NULL,
  receipt_kind TEXT,
  receipt_id TEXT,
  satisfied_at INTEGER,
  PRIMARY KEY (request_id, replica_id)
);
CREATE INDEX IF NOT EXISTS idx_hub_erasure_replicas_replica ON hub_erasure_replicas(replica_id, status);
`;

export type ReplicaStatus = "compliant" | "non_compliant";
export type ErasureReplicaState = "pending" | "verified" | "non_compliant";
export type ErasureReceiptKind = "positive" | "negative";

export interface RegisteredReplica {
  replicaId: string;
  principalId: string;
  scopeIds: string[];
  region: string;
  status: ReplicaStatus;
  registeredAt: string;
}

export interface RegisterReplicaInput {
  replicaId: string;
  principalId: string;
  scopeIds: string[];
  region: string;
}

export interface ErasureRequestRecord {
  requestId: string;
  scopeId: string;
  tombstoneId: string;
  subject: string;
  deadlineAt: number;
  receiptDeadlineHours: number;
  createdAt: string;
  createdBy: string;
}

export interface ErasureReplicaStatus {
  replicaId: string;
  region: string;
  status: ErasureReplicaState;
  deadlineAt: number;
  receiptKind?: ErasureReceiptKind;
  receiptId?: string;
  satisfiedAt?: number;
}

export interface ErasureRequestManifest extends ErasureRequestRecord {
  replicas: ErasureReplicaStatus[];
  verified: string[];
  pending: string[];
  nonCompliant: string[];
  neverHeld: string[];
}

interface ReplicaRow {
  replica_id: string;
  principal_id: string;
  scope_ids_json: string;
  region: string;
  status: string;
  registered_at: string;
  updated_at: string;
}

interface RequestRow {
  request_id: string;
  scope_id: string;
  tombstone_id: string;
  subject: string;
  deadline_at: number;
  receipt_deadline_hours: number;
  created_at: string;
  created_by: string;
}

interface RequestReplicaRow {
  request_id: string;
  replica_id: string;
  status: string;
  receipt_kind: string | null;
  receipt_id: string | null;
  satisfied_at: number | null;
}

function parseList(json: string): string[] {
  try {
    const parsed = JSON.parse(json) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((entry): entry is string => typeof entry === "string" && entry.length > 0);
  } catch {
    return [];
  }
}

function replicaFromRow(row: ReplicaRow): RegisteredReplica {
  return {
    replicaId: row.replica_id,
    principalId: row.principal_id,
    scopeIds: parseList(row.scope_ids_json),
    region: row.region,
    status: row.status === "non_compliant" ? "non_compliant" : "compliant",
    registeredAt: row.registered_at,
  };
}

function requestFromRow(row: RequestRow): ErasureRequestRecord {
  return {
    requestId: row.request_id,
    scopeId: row.scope_id,
    tombstoneId: row.tombstone_id,
    subject: row.subject,
    deadlineAt: Number(row.deadline_at),
    receiptDeadlineHours: Number(row.receipt_deadline_hours),
    createdAt: row.created_at,
    createdBy: row.created_by,
  };
}

// ---------------------------------------------------------------------------
// negative erasure receipts (doc 11 §4.1: silence is never a receipt)
// ---------------------------------------------------------------------------

export interface NegativeErasureReceipt {
  version: "cortex/negative-erasure-receipt@1";
  receiptId: string;
  replicaId: string;
  scopeId: string;
  tombstoneId: string;
  reason: "never_held";
  targets: string[];
  signedBy: string;
  signedAt: number;
  signature: string;
}

export interface NewNegativeErasureReceipt {
  replicaId: string;
  scopeId: string;
  tombstoneId: string;
  signedAt?: number;
}

/** Content address of a negative receipt (tombstone + scope + replica). */
export function negativeErasureReceiptId(input: {
  replicaId: string;
  scopeId: string;
  tombstoneId: string;
}): string {
  return sha256Hex(
    canonicalize({
      replicaId: input.replicaId,
      scopeId: input.scopeId,
      tombstoneId: input.tombstoneId,
      reason: "never_held",
    }),
  );
}

/** Sign an explicit "I never held this subject's data" receipt. */
export function createNegativeErasureReceipt(
  input: NewNegativeErasureReceipt,
  signer: PrincipalKeypair,
): NegativeErasureReceipt {
  if (!signer.privateKeyPem) {
    throw new Error("createNegativeErasureReceipt: signer has no private key");
  }
  const body = {
    version: "cortex/negative-erasure-receipt@1" as const,
    receiptId: negativeErasureReceiptId(input),
    replicaId: input.replicaId,
    scopeId: input.scopeId,
    tombstoneId: input.tombstoneId,
    reason: "never_held" as const,
    targets: [] as string[],
    signedBy: signer.principalId,
    signedAt: input.signedAt ?? Date.now(),
  };
  return { ...body, signature: signPayload(canonicalize(body), signer.privateKeyPem) };
}

/** Verify a negative receipt's content address and Ed25519 signature. */
export function verifyNegativeErasureReceipt(
  receipt: NegativeErasureReceipt,
  publicKeyPem: string,
): boolean {
  if (!receipt || typeof receipt !== "object") return false;
  if (receipt.version !== "cortex/negative-erasure-receipt@1") return false;
  if (receipt.reason !== "never_held") return false;
  if (!Array.isArray(receipt.targets) || receipt.targets.length !== 0) return false;
  if (typeof receipt.receiptId !== "string" || receipt.receiptId.length === 0) return false;
  const expected = negativeErasureReceiptId(receipt);
  if (expected !== receipt.receiptId) return false;
  const { signature, ...body } = receipt;
  if (typeof signature !== "string" || signature.length === 0) return false;
  return verifySignature(canonicalize(body), signature, publicKeyPem);
}

// ---------------------------------------------------------------------------
// store
// ---------------------------------------------------------------------------

/**
 * Durable hub compliance store. All reads/writes go through the hub's own
 * `DatabaseHandle`; no core table is created, altered or read here.
 */
export class HubComplianceStore {
  private readonly db: DatabaseHandle;
  private readonly now: () => number;

  constructor(db: DatabaseHandle, now: () => number = Date.now) {
    this.db = db;
    this.now = now;
    this.db.exec(COMPLIANCE_SCHEMA);
  }

  // ---- replicas ---------------------------------------------------------

  registerReplica(input: RegisterReplicaInput): RegisteredReplica {
    const replicaId = input.replicaId.trim();
    if (replicaId.length === 0) {
      throw new HubAuthError(400, "invalid_replica", "replicaId is required");
    }
    const principalId = input.principalId.trim();
    if (principalId.length === 0) {
      throw new HubAuthError(400, "invalid_replica", "principalId is required");
    }
    const scopeIds = [...new Set(input.scopeIds.map((scope) => scope.trim()).filter(Boolean))];
    if (scopeIds.length === 0) {
      throw new HubAuthError(400, "invalid_replica", "scopeIds must name at least one scope");
    }
    const region = input.region.trim().toLowerCase();
    if (region.length === 0) {
      throw new HubAuthError(400, "invalid_replica", "region is required");
    }
    const timestamp = new Date(this.now()).toISOString();
    const existing = this.getReplica(replicaId);
    const status: ReplicaStatus =
      existing?.status === "non_compliant" ? "non_compliant" : "compliant";
    this.db
      .prepare(
        `INSERT INTO hub_replicas
         (replica_id, principal_id, scope_ids_json, region, status, registered_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(replica_id) DO UPDATE SET
           principal_id = excluded.principal_id,
           scope_ids_json = excluded.scope_ids_json,
           region = excluded.region,
           updated_at = excluded.updated_at`,
      )
      .run(
        replicaId,
        principalId,
        JSON.stringify(scopeIds),
        region,
        status,
        existing?.registeredAt ?? timestamp,
        timestamp,
      );
    this.refreshReplicaStatus(replicaId);
    return this.getReplica(replicaId) as RegisteredReplica;
  }

  getReplica(replicaId: string): RegisteredReplica | undefined {
    const row = this.db
      .prepare("SELECT * FROM hub_replicas WHERE replica_id = ?")
      .get<ReplicaRow>(replicaId);
    return row ? replicaFromRow(row) : undefined;
  }

  listReplicas(): RegisteredReplica[] {
    return this.db
      .prepare("SELECT * FROM hub_replicas ORDER BY registered_at ASC, replica_id ASC")
      .all<ReplicaRow>()
      .map(replicaFromRow);
  }

  /** Registered replicas that declare they hold `scopeId` (`*` = all scopes). */
  replicasForScope(scopeId: string): RegisteredReplica[] {
    return this.listReplicas().filter(
      (replica) => replica.scopeIds.includes("*") || replica.scopeIds.includes(scopeId),
    );
  }

  /** Recompute a replica's compliance flag from its outstanding deadlines. */
  refreshReplicaStatus(replicaId: string): ReplicaStatus {
    const overdue = this.db
      .prepare(
        `SELECT COUNT(*) AS n
           FROM hub_erasure_replicas er
           JOIN hub_erasure_requests r ON r.request_id = er.request_id
          WHERE er.replica_id = ?
            AND er.status != 'verified'
            AND r.deadline_at <= ?`,
      )
      .get<{ n: number }>(replicaId, this.now())?.n ?? 0;
    const status: ReplicaStatus = overdue > 0 ? "non_compliant" : "compliant";
    this.db
      .prepare("UPDATE hub_replicas SET status = ?, updated_at = ? WHERE replica_id = ?")
      .run(status, new Date(this.now()).toISOString(), replicaId);
    if (overdue > 0) {
      this.db
        .prepare(
          `UPDATE hub_erasure_replicas SET status = 'non_compliant'
            WHERE replica_id = ? AND status = 'pending'
              AND request_id IN (SELECT request_id FROM hub_erasure_requests WHERE deadline_at <= ?)`,
        )
        .run(replicaId, this.now());
    }
    return status;
  }

  // ---- residency --------------------------------------------------------

  declareResidency(scopeId: string, regions: string[], declaredBy: string): string[] {
    const normalized = [
      ...new Set(regions.map((region) => region.trim().toLowerCase()).filter(Boolean)),
    ];
    if (normalized.length === 0) {
      this.db.prepare("DELETE FROM hub_scope_residency WHERE scope_id = ?").run(scopeId);
      return [];
    }
    this.db
      .prepare(
        `INSERT INTO hub_scope_residency (scope_id, regions_json, updated_at, updated_by)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(scope_id) DO UPDATE SET
           regions_json = excluded.regions_json,
           updated_at = excluded.updated_at,
           updated_by = excluded.updated_by`,
      )
      .run(scopeId, JSON.stringify(normalized), new Date(this.now()).toISOString(), declaredBy);
    return normalized;
  }

  /** Declared allowed regions for a scope, or `undefined` when unrestricted. */
  residencyFor(scopeId: string): string[] | undefined {
    const row = this.db
      .prepare("SELECT regions_json FROM hub_scope_residency WHERE scope_id = ?")
      .get<{ regions_json: string }>(scopeId);
    if (!row) return undefined;
    const regions = parseList(row.regions_json);
    return regions.length > 0 ? regions : undefined;
  }

  listResidency(): Array<{ scopeId: string; regions: string[] }> {
    return this.db
      .prepare("SELECT scope_id, regions_json FROM hub_scope_residency ORDER BY scope_id ASC")
      .all<{ scope_id: string; regions_json: string }>()
      .map((row) => ({ scopeId: row.scope_id, regions: parseList(row.regions_json) }));
  }

  /**
   * A replica may only receive a scope that lands in its region. `"eu"`
   * matches `eu`, `eu-west-1`, … ; `"any"` disables the restriction.
   */
  residencyViolation(replica: RegisteredReplica, scopeId: string): boolean {
    const allowed = this.residencyFor(scopeId);
    if (!allowed || allowed.length === 0) return false;
    if (allowed.includes("any")) return false;
    const region = replica.region.toLowerCase();
    return !allowed.some(
      (candidate) =>
        candidate === "any" || region === candidate || region.startsWith(`${candidate}-`),
    );
  }

  // ---- erasure requests -------------------------------------------------

  createErasureRequest(input: {
    requestId?: string;
    scopeId: string;
    tombstoneId: string;
    subject: string;
    receiptDeadlineHours?: number;
    createdBy: string;
    replicaIds: string[];
  }): ErasureRequestRecord {
    const hours = Math.trunc(input.receiptDeadlineHours ?? DEFAULT_RECEIPT_DEADLINE_HOURS);
    if (!Number.isFinite(hours) || hours < 0 || hours > 24 * 365) {
      throw new HubAuthError(
        400,
        "erasure.invalid_deadline",
        "receiptDeadlineHours must be an integer between 0 and 8760",
      );
    }
    const requestId =
      input.requestId && input.requestId.length > 0
        ? input.requestId
        : `req_${sha256Hex(`${input.scopeId}\u0000${input.tombstoneId}\u0000${this.now()}\u0000${randomBytes(8).toString("hex")}`).slice(0, 20)}`;
    const deadlineAt = this.now() + hours * HOUR_MS;
    const createdAt = new Date(this.now()).toISOString();
    const existing = this.getErasureRequest(requestId);
    if (existing && existing.scopeId !== input.scopeId) {
      throw new HubAuthError(
        409,
        "erasure.request_id_conflict",
        "requestId already exists for another scope",
      );
    }
    this.db.transaction(() => {
      if (!existing) {
        this.db
          .prepare(
            `INSERT INTO hub_erasure_requests
             (request_id, scope_id, tombstone_id, subject, deadline_at, receipt_deadline_hours, created_at, created_by)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            requestId,
            input.scopeId,
            input.tombstoneId,
            input.subject,
            deadlineAt,
            hours,
            createdAt,
            input.createdBy,
          );
      }
      for (const replicaId of input.replicaIds) {
        this.db
          .prepare(
            `INSERT INTO hub_erasure_replicas (request_id, replica_id, status)
             VALUES (?, ?, 'pending')
             ON CONFLICT(request_id, replica_id) DO NOTHING`,
          )
          .run(requestId, replicaId);
      }
    });
    return this.getErasureRequest(requestId) as ErasureRequestRecord;
  }

  getErasureRequest(requestId: string): ErasureRequestRecord | undefined {
    const row = this.db
      .prepare("SELECT * FROM hub_erasure_requests WHERE request_id = ?")
      .get<RequestRow>(requestId);
    return row ? requestFromRow(row) : undefined;
  }

  /**
   * Record one verified receipt (positive tombstone receipt or explicit
   * negative `never_held` receipt) against every outstanding request for
   * `(scope, tombstone, replica)`. Returns the number of requests satisfied.
   */
  recordReceipt(input: {
    scopeId: string;
    tombstoneId: string;
    replicaId: string;
    receiptId: string;
    kind: ErasureReceiptKind;
  }): number {
    const result = this.db
      .prepare(
        `UPDATE hub_erasure_replicas
            SET status = 'verified', receipt_kind = ?, receipt_id = ?, satisfied_at = ?
          WHERE replica_id = ?
            AND status != 'verified'
            AND request_id IN (
              SELECT request_id FROM hub_erasure_requests
               WHERE scope_id = ? AND tombstone_id = ?
            )`,
      )
      .run(
        input.kind,
        input.receiptId,
        this.now(),
        input.replicaId,
        input.scopeId,
        input.tombstoneId,
      );
    if (this.getReplica(input.replicaId)) this.refreshReplicaStatus(input.replicaId);
    return Number(result.changes);
  }

  /** Every erasure request for one scope (or all), with computed statuses. */
  listErasureRequests(scopeId?: string): ErasureRequestManifest[] {
    const rows = scopeId
      ? this.db
          .prepare(
            "SELECT * FROM hub_erasure_requests WHERE scope_id = ? ORDER BY deadline_at ASC, request_id ASC",
          )
          .all<RequestRow>(scopeId)
      : this.db
          .prepare("SELECT * FROM hub_erasure_requests ORDER BY deadline_at ASC, request_id ASC")
          .all<RequestRow>();
    return rows.map((row) => this.manifestFor(requestFromRow(row)));
  }

  /** One request's manifest, evaluating overdue replicas against the deadline. */
  manifestFor(request: ErasureRequestRecord): ErasureRequestManifest {
    const rows = this.db
      .prepare(
        `SELECT er.replica_id, er.status, er.receipt_kind, er.receipt_id, er.satisfied_at,
                COALESCE(rep.region, '') AS region
           FROM hub_erasure_replicas er
           LEFT JOIN hub_replicas rep ON rep.replica_id = er.replica_id
          WHERE er.request_id = ?
          ORDER BY er.replica_id ASC`,
      )
      .all<
        RequestReplicaRow & { region: string }
      >(request.requestId);

    const replicas: ErasureReplicaStatus[] = rows.map((row) => {
      if (row.status === "verified") {
        return {
          replicaId: row.replica_id,
          region: row.region,
          status: "verified",
          deadlineAt: request.deadlineAt,
          ...(row.receipt_kind === "negative"
            ? { receiptKind: "negative" as const }
            : { receiptKind: "positive" as const }),
          ...(row.receipt_id ? { receiptId: row.receipt_id } : {}),
          ...(row.satisfied_at !== null ? { satisfiedAt: Number(row.satisfied_at) } : {}),
        };
      }
      const overdue = request.deadlineAt <= this.now();
      if (overdue) this.markReplicaNonCompliant(request.requestId, row.replica_id);
      return {
        replicaId: row.replica_id,
        region: row.region,
        status: overdue ? ("non_compliant" as const) : ("pending" as const),
        deadlineAt: request.deadlineAt,
      };
    });

    return {
      ...request,
      replicas,
      verified: replicas.filter((replica) => replica.status === "verified").map((replica) => replica.replicaId),
      pending: replicas.filter((replica) => replica.status === "pending").map((replica) => replica.replicaId),
      nonCompliant: replicas
        .filter((replica) => replica.status === "non_compliant")
        .map((replica) => replica.replicaId),
      neverHeld: replicas
        .filter((replica) => replica.receiptKind === "negative")
        .map((replica) => replica.replicaId),
    };
  }

  private markReplicaNonCompliant(requestId: string, replicaId: string): void {
    this.db
      .prepare(
        "UPDATE hub_erasure_replicas SET status = 'non_compliant' WHERE request_id = ? AND replica_id = ? AND status = 'pending'",
      )
      .run(requestId, replicaId);
    this.refreshReplicaStatus(replicaId);
  }

  /**
   * The enforcement check behind `403 replica_non_compliant`: does this
   * replica owe a verified receipt for an overdue request on this scope?
   */
  erasureViolation(
    replicaId: string,
    scopeId: string,
  ): { requestId: string; deadlineAt: number } | undefined {
    const nowMs = this.now();
    const row = this.db
      .prepare(
        `SELECT er.request_id, r.deadline_at
           FROM hub_erasure_replicas er
           JOIN hub_erasure_requests r ON r.request_id = er.request_id
          WHERE er.replica_id = ?
            AND r.scope_id = ?
            AND er.status != 'verified'
            AND r.deadline_at <= ?
          ORDER BY r.deadline_at ASC
          LIMIT 1`,
      )
      .get<{ request_id: string; deadline_at: number }>(replicaId, scopeId, nowMs);
    if (!row) return undefined;
    this.markReplicaNonCompliant(row.request_id, replicaId);
    return { requestId: row.request_id, deadlineAt: Number(row.deadline_at) };
  }
}

export const RECEIPT_DEADLINE_HOURS_DEFAULT = DEFAULT_RECEIPT_DEADLINE_HOURS;
