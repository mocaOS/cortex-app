/**
 * Wave 53 §5 — real-engine impact preview, governed submit guard, first-read
 * freshness and existing sync acknowledgment projection.
 *
 * The pure structural projection lives in `p53-impact.ts`. This module wires
 * that seam to the live CortexEngine graph:
 *
 *  - derivations, knowledge pages, compiled skills, handoffs and sync receipts
 *    are read from real rows (zero writes on preview, cancel and first read);
 *  - the engine's counterfactual survival rule runs BEFORE dependency edges
 *    are handed to the pure projection, so independently supported material
 *    (e.g. the 24-hour projector policy) is preserved and never broken by a
 *    neighboring correction;
 *  - submit rechecks current authorization FIRST (even for stale previews),
 *    then scope, approval authority, preview id/kind, session state, revision,
 *    digest and target version inside one SQLite transaction;
 *  - governed commits reuse the existing WriteGateway/audit paths, invalidate
 *    warm caches and persist `stale_pending_repair` markers so the first read
 *    after commit — including after closing and reopening SQLite with repair
 *    paused — withholds stale unsupported summaries while keeping independent
 *    support visible.
 */

import { RECALL_DATA_FENCE_CLOSE, RECALL_DATA_FENCE_OPEN } from "./data-fence.ts";
import { encodeUtf8 } from "./utf8-spans.ts";
import {
  canonicalize,
  encryptPayload,
  normalizeValueKey,
  normalizeValueText,
  sha256Hex,
  signPayload,
  verifySignature,
} from "./crypto.ts";
import { DELETION_CERT_SCHEMA_VERSION } from "./deletion-cert.ts";
import {
  DECISION_STATEMENT_SCHEMA,
  decisionClaimKey,
  decisionContent,
  decisionStatementIssues,
  validateResolution,
} from "./resolution-contract.ts";
import { resolveRecallWithResolution, type ResolutionHost } from "./resolution.ts";
import { compileSkillFromGraph } from "./skill-compiler.ts";
import { listKnowledgePages } from "./knowledge-pages.ts";
import { projectImpactPreview } from "./p53-impact.ts";
import {
  validateGenericImpactConfirmRequest,
  validateGenericImpactPreviewRequest,
} from "./p57-impact-guard.ts";
import { invalidateScopeProjectionCaches } from "./scope-epochs.ts";
import {
  ALL_SCOPES_WILDCARD,
  CortexError,
  isEvidenceStatusAlive,
  lowestIntegrity,
  type BeliefKind,
  type BeliefRecord,
  type EvidenceRecord,
  type PrincipalKeypair,
  type PrincipalRecord,
  type RecallItem,
  type RecallRequest,
  type RecallResponse,
  type Resolution,
  type ScopeRecord,
} from "./types.ts";
import type { DatabaseHandle } from "./sqlite.ts";
import type { CortexEngine } from "./engine.ts";

// ---------------------------------------------------------------------------
// Public wire contracts (`cortex/impact-preview@1`, workshop §5)
// ---------------------------------------------------------------------------

export const IMPACT_PREVIEW_SCHEMA = "cortex/impact-preview@1" as const;

export const IMPACT_MUTATION_KINDS = [
  "correction",
  "expiry",
  "archiving",
  "revocation",
  "forget",
] as const;

export type ImpactMutationKind = (typeof IMPACT_MUTATION_KINDS)[number];

export const IMPACT_MUTATION_KEYS: Record<
  ImpactMutationKind,
  { labelKey: string; confirmKey: string; descriptionKey: string; requiresApproval: boolean }
> = {
  correction: {
    labelKey: "mutation.correction.label",
    confirmKey: "mutation.correction.confirm",
    descriptionKey: "mutation.correction.description",
    requiresApproval: true,
  },
  expiry: {
    labelKey: "mutation.expiry.label",
    confirmKey: "mutation.expiry.confirm",
    descriptionKey: "mutation.expiry.description",
    requiresApproval: false,
  },
  archiving: {
    labelKey: "mutation.archiving.label",
    confirmKey: "mutation.archiving.confirm",
    descriptionKey: "mutation.archiving.description",
    requiresApproval: false,
  },
  revocation: {
    labelKey: "mutation.revocation.label",
    confirmKey: "mutation.revocation.confirm",
    descriptionKey: "mutation.revocation.description",
    requiresApproval: true,
  },
  forget: {
    labelKey: "mutation.forget.label",
    confirmKey: "mutation.forget.confirm",
    descriptionKey: "mutation.forget.description",
    requiresApproval: true,
  },
};

export interface ImpactApproval {
  scopeId: string;
  approverId: string;
  approverKind: "human" | "curator";
  payloadHash: string;
  auditHash: string;
  approvedAt: number;
}

export interface ImpactAuthorization {
  actorId: string;
  scopeId: string;
  role: "author" | "reviewer" | "reader";
  authorized: boolean;
}

export type ImpactArtifactKind =
  | "derivation"
  | "page_section"
  | "compiled_skill"
  | "handoff"
  | "sync_copy"
  | "evidence"
  | "belief";

export interface ImpactArtifact {
  id: string;
  kind: ImpactArtifactKind;
  scopeId: string;
  version: string;
  digest: string;
  reliesOn: string[];
  independentlySupported?: boolean;
  description?: string;
}

export interface ImpactSyncEffect {
  replicaId: string;
  status: "acknowledged" | "unknown_offline";
  receiptId?: string;
  tombstoneId?: string;
  seq?: number;
  appliedAt?: number;
  lastVerifiedRevision?: string;
  lastSeenAt?: number;
}

export interface ImpactEffects {
  localVerified: {
    changedIds: string[];
    deletedLocal: boolean;
    certificate?: string;
  };
  acknowledgedCopies: ImpactSyncEffect[];
  unknownOfflineCopies: ImpactSyncEffect[];
  remoteErasureClaimed: false;
  localCertificateScope: "local_store_only";
}

export interface ImpactConfirmation {
  labelKey: string;
  confirmKey: string;
  descriptionKey: string;
  requiresApproval: boolean;
}

export interface ImpactPreview {
  schema: typeof IMPACT_PREVIEW_SCHEMA;
  previewId: string;
  scopeId: string;
  actorId: string;
  producerId: string;
  mutationKind: ImpactMutationKind;
  mutationId: string;
  subject: string;
  setting: string;
  revision: string;
  digest: string;
  targetVersion: string;
  asOfValid: number;
  asOfRecorded: number;
  readOnly: true;
  authorization: ImpactAuthorization;
  approval?: ImpactApproval;
  affected: {
    derivations: ImpactArtifact[];
    pageFreshness: ImpactArtifact[];
    skillChecks: ImpactArtifact[];
    handoffs: ImpactArtifact[];
    syncCopies: ImpactArtifact[];
  };
  preserved: ImpactArtifact[];
  effects: ImpactEffects;
  warnings: string[];
  confirmation: ImpactConfirmation;
  instruction: false;
  /** Additive coordinates (ignored by the frozen preview validator). */
  targetId?: string;
}

export interface ImpactPreviewRequest {
  scopeId?: string;
  scope?: string;
  mutationKind?: ImpactMutationKind | "permanent_forget" | string;
  kind?: string;
  mutationId?: string;
  id?: string;
  target?: string;
  targetId?: string;
  target_id?: string;
  evidenceId?: string;
  beliefId?: string;
  subject?: string;
  setting?: string;
  actorId?: string;
  actor_id?: string;
  actor?: string;
  producerId?: string;
  producer_id?: string;
  role?: string;
  actorRole?: string;
  authorization?: Partial<ImpactAuthorization> & {
    actorId?: string;
    scopeId?: string;
    role?: string;
    authorized?: boolean;
    approvalPayloadHash?: string;
    approvalAuditHash?: string;
    approval?: unknown;
    revoked?: boolean;
  };
  authorized?: boolean;
  approval?: (Partial<ImpactApproval> & Record<string, unknown>) | ImpactApproval;
  approved?: boolean;
  schema?: string;
  digest?: string;
  cryptoShred?: boolean;
  metadata?: Record<string, unknown>;
  beliefContent?: string;
  evidenceContent?: string;
  approverId?: string;
  approverKind?: string;
  approver?: string;
  reviewerId?: string;
  payloadHash?: string;
  auditHash?: string;
  approvedAt?: number;
  value?: string;
  unit?: string;
  validAt?: number;
  invalidAt?: number;
  replacementEvidenceId?: string;
  replacementBeliefId?: string;
  replacementIds?: string[];
  withdrawnIds?: string[];
  supersedes?: string;
  reference?: string;
  claimKey?: string;
  content?: string;
  quote?: string;
  reason?: string;
  asOfValid?: number;
  asOfRecorded?: number;
  revision?: string;
  targetVersion?: string;
  repairPaused?: boolean;
  registerAvailable?: boolean;
  approvedCopies?: unknown[];
  copies?: unknown[];
  acknowledgedCopies?: ImpactSyncEffect[];
  unknownOfflineCopies?: ImpactSyncEffect[];
  copiedReplicas?: Array<{ replicaId: string; acknowledgedRevision?: string; acknowledgedDigest?: string }>;
  skillName?: string;
  skillVersion?: string;
  skillDescription?: string;
  skillChecks?: ImpactArtifact[];
  skills?: unknown[];
  handoffs?: unknown[];
  snippets?: unknown[];
  changedIds?: string[];
  deletedLocal?: boolean;
  certificate?: string;
  warnings?: string[];
  curatorSigner?: PrincipalKeypair;
  approverSigner?: PrincipalKeypair;
  reviewerSigner?: PrincipalKeypair;
  authorSigner?: PrincipalKeypair;
  mutation?: Record<string, unknown>;
  signer?: PrincipalKeypair;
  expectedRevision?: string;
  expectedDigest?: string;
  previewId?: string;
}

export interface ImpactConfirmRequest extends ImpactPreviewRequest {
  previewId?: string;
  preview_id?: string;
  preview?: ImpactPreview;
  expectedRevision?: string;
  expectedDigest?: string;
  mutationKind?: ImpactMutationKind | "permanent_forget" | string;
  submit?: Record<string, unknown>;
}

export interface ImpactCancelRequest {
  previewId?: string;
  preview_id?: string;
  preview?: ImpactPreview;
  scopeId?: string;
  scope?: string;
  actorId?: string;
  actor_id?: string;
  actor?: string;
  authorization?: { actorId?: string; scopeId?: string; authorized?: boolean };
}

export interface ImpactSession {
  preview: ImpactPreview;
  status: "previewed" | "submitted" | "cancelled";
  lastRejection?: {
    code: string;
    statusKey: string;
    details: Record<string, string>;
  };
  commitResult?: unknown;
}

export interface ImpactFailure {
  ok: false;
  wrote: false;
  code: string;
  httpStatus: number;
  statusKey: string;
  messageKey?: string;
  details: Record<string, string>;
  session?: ImpactSession;
  previewId?: string;
}

export interface ImpactConfirmSuccess {
  ok: true;
  wrote: true;
  statusKey: "status.submitted";
  previewId: string;
  preview: ImpactPreview;
  session: ImpactSession;
  commitResult: unknown;
  [key: string]: unknown;
}

export type ImpactConfirmResult = ImpactConfirmSuccess | ImpactFailure;

export interface ImpactCancelResult {
  ok: boolean;
  wrote: false;
  statusKey: string;
  code?: string;
  httpStatus?: number;
  messageKey?: string;
  details?: Record<string, string>;
  session?: ImpactSession;
  previewId?: string;
}

export interface ImpactDerivedSnippet {
  id: string;
  category: "derivation" | "page_section" | "compiled_skill" | "handoff";
  scopeId: string;
  text: string;
  sourceIds: string[];
  supportedByRevision: string;
  independentlySupported?: boolean;
  cached?: boolean;
}

export interface ImpactWithheldSnippet {
  id: string;
  reason: "stale_pending_repair" | "scope_mismatch";
}

export interface ImpactFirstReadInput {
  scopeId?: string;
  scope?: string;
  currentRevision?: string;
  correctedSourceIds?: string[];
  correctedIds?: string[];
  resolution?: Resolution;
  snippets?: ImpactDerivedSnippet[];
  repairPaused?: boolean;
  warmCache?: boolean;
  subject?: string;
  setting?: string;
  query?: string;
  asOfValid?: number;
  asOfRecorded?: number;
  k?: number;
  maxTokens?: number;
  signer?: PrincipalKeypair;
}

export interface ImpactFirstReadResult {
  scopeId: string;
  resolutionValid: boolean;
  resolution: Resolution | null;
  visibleSnippets: ImpactDerivedSnippet[];
  withheldSnippets: ImpactWithheldSnippet[];
  preservedIndependentIds: string[];
  pendingRepair: string[];
  repairPaused: boolean;
  wrote: false;
  statusKey: string;
}

interface ImpactEngineState {
  repairPaused: boolean;
  curatorSigner?: PrincipalKeypair;
  sessions: Map<string, ImpactSession>;
  sessionInputs: Map<string, ImpactPreviewRequest>;
  sessionPlans: Map<string, InternalPlan>;
}

const ENGINE_STATE = new WeakMap<CortexEngine, ImpactEngineState>();

export function initImpactEngineState(
  engine: CortexEngine,
  options: { repairPaused?: boolean; curatorSigner?: PrincipalKeypair } = {},
): void {
  ensureImpactSchema(engine.db);
  ENGINE_STATE.set(engine, {
    repairPaused: options.repairPaused === true,
    ...(options.curatorSigner ? { curatorSigner: options.curatorSigner } : {}),
    sessions: new Map(),
    sessionInputs: new Map(),
    sessionPlans: new Map(),
  });
}

function engineState(engine: CortexEngine): ImpactEngineState {
  let state = ENGINE_STATE.get(engine);
  if (!state) {
    ensureImpactSchema(engine.db);
    state = {
      repairPaused: false,
      sessions: new Map(),
      sessionInputs: new Map(),
      sessionPlans: new Map(),
    };
    ENGINE_STATE.set(engine, state);
  }
  return state;
}

export function ensureImpactSchema(db: DatabaseHandle): void {
  try {
    db.exec(`
CREATE TABLE IF NOT EXISTS impact_stale_artifacts (
  scope_id TEXT NOT NULL,
  artifact_id TEXT NOT NULL,
  source_id TEXT,
  kind TEXT NOT NULL,
  version TEXT NOT NULL,
  digest TEXT NOT NULL,
  relies_on_json TEXT NOT NULL,
  independently_supported INTEGER NOT NULL DEFAULT 0,
  text TEXT,
  stale_reason TEXT NOT NULL DEFAULT 'stale_pending_repair',
  stale_since_revision TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (scope_id, artifact_id)
);
CREATE TABLE IF NOT EXISTS impact_commits (
  scope_id TEXT PRIMARY KEY,
  revision TEXT NOT NULL,
  mutation_kind TEXT NOT NULL,
  mutation_id TEXT,
  subject TEXT,
  setting TEXT,
  target_id TEXT,
  withdrawn_ids_json TEXT NOT NULL DEFAULT '[]',
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS impact_sync_peers (
  scope_id TEXT NOT NULL,
  replica_id TEXT NOT NULL,
  last_seq INTEGER NOT NULL DEFAULT 0,
  last_seen_at INTEGER NOT NULL,
  last_verified_revision TEXT,
  fallback INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (scope_id, replica_id)
);
CREATE TABLE IF NOT EXISTS impact_sync_receipts (
  scope_id TEXT NOT NULL,
  receipt_id TEXT NOT NULL,
  replica_id TEXT NOT NULL,
  tombstone_id TEXT NOT NULL,
  value_hash TEXT NOT NULL,
  seq INTEGER NOT NULL,
  applied_at INTEGER NOT NULL,
  signed_by TEXT NOT NULL,
  transport TEXT,
  receipt_json TEXT NOT NULL,
  received_at INTEGER NOT NULL,
  PRIMARY KEY (scope_id, receipt_id)
);
`);
  } catch {
    /* read-only legacy handles keep working with an in-memory projection */
  }
}

export function setImpactRepairPaused(engine: CortexEngine, paused: boolean): void {
  engineState(engine).repairPaused = paused === true;
}

export function isImpactRepairPaused(engine: CortexEngine): boolean {
  return engineState(engine).repairPaused;
}

export interface ImpactSyncPeerState {
  scopeId?: string;
  replicaId: string;
  lastSeq?: number;
  lastSeenAt?: number;
  lastVerifiedRevision?: string;
  fallback?: boolean;
}

export interface ImpactSyncReceiptRecord {
  receiptId: string;
  tombstoneId: string;
  scopeId: string;
  valueHash: string;
  replicaId: string;
  transport?: string;
  seq: number;
  appliedAt: number;
  signedBy: string;
  signature: string;
}

export function recordImpactSyncPeerState(
  engine: CortexEngine,
  input: ImpactSyncPeerState,
): void {
  if (!input || typeof input.replicaId !== "string" || input.replicaId.length === 0) return;
  const scopeId = input.scopeId ?? "";
  if (!scopeId || !engine.getScope(scopeId)) return;
  const now = input.lastSeenAt ?? engine.now();
  try {
    engine.writeGateway.run(
      `INSERT INTO impact_sync_peers
         (scope_id, replica_id, last_seq, last_seen_at, last_verified_revision, fallback)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(scope_id, replica_id) DO UPDATE SET
         last_seq = MAX(impact_sync_peers.last_seq, excluded.last_seq),
         last_seen_at = MAX(impact_sync_peers.last_seen_at, excluded.last_seen_at),
         last_verified_revision = COALESCE(excluded.last_verified_revision, impact_sync_peers.last_verified_revision),
         fallback = MIN(impact_sync_peers.fallback, excluded.fallback)`,
      [
        scopeId,
        input.replicaId,
        Math.max(0, Math.trunc(input.lastSeq ?? 0)),
        Math.trunc(now),
        input.lastVerifiedRevision ?? null,
        input.fallback === true ? 1 : 0,
      ],
    );
  } catch {
    /* additive telemetry: a read-only legacy handle ignores sync state */
  }
}

export function recordImpactSyncReceipt(
  engine: CortexEngine,
  receipt: ImpactSyncReceiptRecord,
): boolean {
  if (
    !receipt ||
    typeof receipt.scopeId !== "string" ||
    typeof receipt.replicaId !== "string" ||
    typeof receipt.receiptId !== "string" ||
    typeof receipt.tombstoneId !== "string" ||
    typeof receipt.valueHash !== "string" ||
    typeof receipt.signedBy !== "string"
  ) {
    return false;
  }
  if (!engine.getScope(receipt.scopeId)) return false;
  const body = {
    receiptId: receipt.receiptId,
    tombstoneId: receipt.tombstoneId,
    scopeId: receipt.scopeId,
    valueHash: receipt.valueHash,
    replicaId: receipt.replicaId,
    transport: receipt.transport ?? "unknown",
    seq: Math.max(0, Math.trunc(receipt.seq ?? 0)),
    appliedAt: Math.trunc(receipt.appliedAt ?? engine.now()),
    signedBy: receipt.signedBy,
  };
  const principals = engine.listPrincipals();
  const signer =
    principals.find((row) => row.principalId === receipt.signedBy) ??
    principals.find(
      (row) =>
        typeof receipt.signature === "string" &&
        receipt.signature.length > 0 &&
        (() => {
          try {
            return verifySignature(canonicalize(body), receipt.signature, row.publicKeyPem);
          } catch {
            return false;
          }
        })(),
    );
  if (signer && typeof receipt.signature === "string" && receipt.signature.length > 0) {
    const payload = canonicalize({
      ...body,
      transport: receipt.transport ?? "unknown",
    });
    if (!verifySignature(payload, receipt.signature, signer.publicKeyPem)) return false;
  } else if (typeof receipt.signature === "string" && receipt.signature.length > 0) {
    // Coordinator already verified it against a pinned peer key before calling.
  }
  try {
    engine.writeGateway.run(
      `INSERT INTO impact_sync_receipts
         (scope_id, receipt_id, replica_id, tombstone_id, value_hash, seq, applied_at, signed_by, transport, receipt_json, received_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(scope_id, receipt_id) DO UPDATE SET
         seq = MAX(impact_sync_receipts.seq, excluded.seq),
         applied_at = MAX(impact_sync_receipts.applied_at, excluded.applied_at)`,
      [
        receipt.scopeId,
        receipt.receiptId,
        receipt.replicaId,
        receipt.tombstoneId,
        receipt.valueHash,
        Math.max(0, Math.trunc(receipt.seq ?? 0)),
        Math.trunc(receipt.appliedAt ?? engine.now()),
        receipt.signedBy,
        receipt.transport ?? null,
        JSON.stringify({ ...receipt, ...body }),
        engine.now(),
      ],
    );
    recordImpactSyncPeerState(engine, {
      scopeId: receipt.scopeId,
      replicaId: receipt.replicaId,
      lastSeq: receipt.seq,
      lastSeenAt: receipt.appliedAt,
      fallback: false,
    });
    return true;
  } catch {
    return false;
  }
}

export function listImpactSyncReceipts(
  engine: CortexEngine,
  scopeId: string,
): ImpactSyncReceiptRecord[] {
  try {
    const rows = engine.writeGateway.all<{
      receipt_id: string;
      replica_id: string;
      tombstone_id: string;
      value_hash: string;
      seq: number;
      applied_at: number;
      signed_by: string;
      transport: string | null;
      scope_id: string;
    }>(
      `SELECT * FROM impact_sync_receipts WHERE scope_id = ?
       ORDER BY applied_at ASC, seq ASC, receipt_id ASC`,
      [scopeId],
    );
    return rows.map((row) => ({
      receiptId: row.receipt_id,
      tombstoneId: row.tombstone_id,
      scopeId: row.scope_id,
      valueHash: row.value_hash,
      replicaId: row.replica_id,
      seq: row.seq,
      appliedAt: row.applied_at,
      signedBy: row.signed_by,
      signature: "",
      ...(row.transport ? { transport: row.transport } : {}),
    }));
  } catch {
    return [];
  }
}

export interface ImpactSyncPeerRow {
  replicaId: string;
  lastSeq: number;
  lastSeenAt: number;
  lastVerifiedRevision?: string;
  fallback: boolean;
}

export function listImpactSyncPeers(engine: CortexEngine, scopeId: string): ImpactSyncPeerRow[] {
  try {
    const rows = engine.writeGateway.all<{
      replica_id: string;
      last_seq: number;
      last_seen_at: number;
      last_verified_revision: string | null;
      fallback: number;
    }>(
      `SELECT replica_id, last_seq, last_seen_at, last_verified_revision, fallback
         FROM impact_sync_peers WHERE scope_id = ? ORDER BY replica_id ASC`,
      [scopeId],
    );
    return rows.map((row) => ({
      replicaId: row.replica_id,
      lastSeq: row.last_seq,
      lastSeenAt: row.last_seen_at,
      ...(row.last_verified_revision ? { lastVerifiedRevision: row.last_verified_revision } : {}),
      fallback: Number(row.fallback) === 1,
    }));
  } catch {
    return [];
  }
}

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nonEmpty(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function pickString(...values: unknown[]): string | undefined {
  for (const value of values) {
    if (nonEmpty(value)) return value.trim();
  }
  return undefined;
}

function pickNumber(...values: unknown[]): number | undefined {
  for (const value of values) {
    if (typeof value === "number" && Number.isFinite(value)) return Math.trunc(value);
  }
  return undefined;
}

function uniqueSorted(values: readonly unknown[]): string[] {
  return [...new Set(values.filter((v): v is string => nonEmpty(v)))].sort();
}

function slugify(value: string): string {
  const slug = value
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, "-")
    .replace(/^-+|-+$/gu, "");
  return slug.length > 0 ? slug : "artifact";
}

function normalizeMutationKind(kind: unknown): ImpactMutationKind | undefined {
  if (kind === "permanent_forget") return "forget";
  if (typeof kind === "string" && (IMPACT_MUTATION_KINDS as readonly string[]).includes(kind)) {
    return kind as ImpactMutationKind;
  }
  return undefined;
}

const SHA256_HEX = /^[0-9a-f]{64}$/;

function impactDigest(value: unknown): string {
  return sha256Hex(canonicalize(value));
}

function artifactDigest(input: {
  id: string;
  kind: string;
  scopeId: string;
  version: string;
  reliesOn: string[];
}): string {
  return impactDigest({
    id: input.id,
    kind: input.kind,
    scopeId: input.scopeId,
    version: input.version,
    reliesOn: [...input.reliesOn].sort(),
  });
}

function makeArtifact(input: {
  id: string;
  kind: ImpactArtifactKind;
  scopeId: string;
  version: string;
  reliesOn: string[];
  independentlySupported?: boolean;
  description?: string;
}): ImpactArtifact {
  const reliesOn = uniqueSorted(input.reliesOn);
  const version = nonEmpty(input.version) ? input.version.trim() : "v1";
  return {
    id: input.id,
    kind: input.kind,
    scopeId: input.scopeId,
    version,
    digest: artifactDigest({
      id: input.id,
      kind: input.kind,
      scopeId: input.scopeId,
      version,
      reliesOn,
    }),
    reliesOn,
    ...(input.independentlySupported === true ? { independentlySupported: true } : {}),
    ...(nonEmpty(input.description) ? { description: input.description } : {}),
  };
}

function beliefPayloadHashLocal(input: {
  scopeId: string;
  kind: BeliefKind;
  claimKey: string;
  content: string;
  derivedFrom: string[];
  validAt?: number;
  invalidAt?: number;
  builderModel?: string;
  builderEndpoint?: string;
  integrity?: string;
}): string {
  return sha256Hex(
    canonicalize({
      scopeId: input.scopeId,
      kind: input.kind,
      claimKey: input.claimKey,
      content: input.content,
      derivedFrom: [...input.derivedFrom].sort(),
      validAt: input.validAt ?? null,
      invalidAt: input.invalidAt ?? null,
      builderModel: input.builderModel ?? null,
      builderEndpoint: input.builderEndpoint ?? null,
      ...(input.integrity !== undefined ? { integrity: input.integrity } : {}),
    }),
  );
}

function evidenceSigningBodyLocal(record: EvidenceRecord): Record<string, unknown> {
  return {
    id: record.id,
    scopeId: record.scopeId,
    contentHash: record.contentHash,
    sourceUri: record.sourceUri ?? null,
    sourceClass: record.sourceClass,
    recordedBy: record.recordedBy,
    assertedBy: record.assertedBy,
    retrievedAt: record.retrievedAt,
    validAt: record.validAt ?? null,
    recordedAt: record.recordedAt,
    integrity: record.integrity,
    embedderId: record.embedderId,
    dim: record.dim,
    cryptoShred: record.cryptoShred,
    ...(record.media
      ? {
          media: {
            mimeType: record.media.mimeType,
            sha256:
              record.media.sha256 ??
              sha256Hex(
                `${record.media.mimeType}:${record.media.dataBase64 ?? record.media.uri ?? record.media.caption ?? ""}`,
              ),
          },
        }
      : {}),
  };
}

function parseDecisionStatement(
  belief: BeliefRecord | undefined,
): Record<string, unknown> | undefined {
  if (!belief || typeof belief.content !== "string") return undefined;
  const trimmed = belief.content.trim();
  if (!trimmed.startsWith("{")) return undefined;
  try {
    const parsed = JSON.parse(trimmed) as Record<string, unknown>;
    if (!isRecord(parsed)) return undefined;
    if (decisionStatementIssues(parsed).length > 0) return undefined;
    if (decisionContent(parsed as never) !== belief.content) return undefined;
    return parsed;
  } catch {
    return undefined;
  }
}

function decisionField(belief: BeliefRecord | undefined, field: string): string | undefined {
  const statement = parseDecisionStatement(belief);
  const value = statement?.[field];
  return nonEmpty(value) ? value : undefined;
}

function scopeRevision(engine: CortexEngine, scopeId: string): string {
  try {
    const row = engine.writeGateway.get<{ maxSeq: number | null }>(
      `SELECT MAX(seq) AS maxSeq FROM (
         SELECT COALESCE(MAX(seq), 0) AS seq FROM evidence WHERE scope_id = ?
         UNION ALL SELECT COALESCE(MAX(seq), 0) FROM beliefs WHERE scope_id = ?
         UNION ALL SELECT COALESCE(MAX(seq), 0) FROM tombstones WHERE scope_id = ?
         UNION ALL SELECT COALESCE(MAX(seq), 0) FROM audit_log WHERE scope_id = ?
       )`,
      [scopeId, scopeId, scopeId, scopeId],
    );
    return `scope:${scopeId}@${Math.max(1, row?.maxSeq ?? 0)}`;
  } catch {
    return `scope:${scopeId}@1`;
  }
}

function evidenceVersion(record: EvidenceRecord): string {
  return `${record.id}@${record.seq}:${record.status}:${record.contentHash.slice(0, 12)}`;
}

function beliefVersion(record: BeliefRecord): string {
  return `${record.id}@${record.seq}:${record.standing}:${record.contentHash.slice(0, 12)}`;
}

function matchingTargetRecords(
  engine: CortexEngine,
  scopeId: string,
  targetId: string,
): { evidence?: EvidenceRecord; belief?: BeliefRecord; beliefs: BeliefRecord[] } {
  const evidence = engine.getEvidence(targetId);
  const belief = engine.getBelief(targetId);
  const allBeliefs = engine.listBeliefs(scopeId, true);
  const matchedBeliefs = allBeliefs.filter((row) => {
    if (row.id === targetId) return true;
    const meta = row.metadata ?? {};
    if (meta["target"] === targetId || meta["targetId"] === targetId || meta["mutationTarget"] === targetId) return true;
    if (row.claimKey === targetId) return true;
    if (row.content.includes(targetId)) return true;
    return false;
  });
  const beliefs = belief ? [belief, ...matchedBeliefs.filter((row) => row.id !== belief.id)] : matchedBeliefs;
  return {
    ...(evidence && evidence.scopeId === scopeId ? { evidence } : {}),
    ...(belief && belief.scopeId === scopeId ? { belief } : {}),
    beliefs,
  };
}

function targetVersionOf(
  engine: CortexEngine,
  scopeId: string,
  targetId: string,
  kind: ImpactMutationKind,
): string {
  const matched = matchingTargetRecords(engine, scopeId, targetId);
  if (matched.evidence) return evidenceVersion(matched.evidence);
  if (matched.belief) return beliefVersion(matched.belief);
  if (matched.beliefs.length > 0) {
    const row = matched.beliefs.slice().sort((a, b) => a.seq - b.seq)[0] as BeliefRecord;
    return beliefVersion(row);
  }
  return `${targetId}@0:${kind}`;
}

function sourceRevisionFor(engine: CortexEngine, scopeId: string): string {
  return scopeRevision(engine, scopeId);
}

// ---------------------------------------------------------------------------
// Counterfactual survival (engine rule before p53 dependency edges)
// ---------------------------------------------------------------------------

interface DerivationRowLite {
  child_id: string;
  parent_type: "evidence" | "belief";
  parent_id: string;
  edge_strength: "strict" | "weak";
}

interface CounterfactualResult {
  withdrawn: string[];
  withdrawnSet: Set<string>;
  lostSupport: Map<string, string[]>;
  survivingSupport: Map<string, string[]>;
  edgesByChild: Map<string, DerivationRowLite[]>;
  edgesByParent: Map<string, DerivationRowLite[]>;
}

function loadDerivations(engine: CortexEngine, scopeId: string): DerivationRowLite[] {
  try {
    return engine.writeGateway.all<DerivationRowLite>(
      `SELECT child_id, parent_type, parent_id, edge_strength
         FROM derivations WHERE scope_id = ?
         ORDER BY child_id ASC, parent_id ASC
         LIMIT 4000`,
      [scopeId],
    );
  } catch {
    return [];
  }
}

function computeCounterfactual(
  engine: CortexEngine,
  scopeId: string,
  seeds: readonly string[],
  derivations?: DerivationRowLite[],
): CounterfactualResult {
  const rows = derivations ?? loadDerivations(engine, scopeId);
  const edgesByChild = new Map<string, DerivationRowLite[]>();
  const edgesByParent = new Map<string, DerivationRowLite[]>();
  for (const row of rows) {
    const byChild = edgesByChild.get(row.child_id) ?? [];
    byChild.push(row);
    edgesByChild.set(row.child_id, byChild);
    const byParent = edgesByParent.get(row.parent_id) ?? [];
    byParent.push(row);
    edgesByParent.set(row.parent_id, byParent);
  }
  const evidenceRows = new Map<string, EvidenceRecord>();
  for (const row of engine.listEvidence(scopeId, true, true)) evidenceRows.set(row.id, row);
  const beliefRows = new Map<string, BeliefRecord>();
  for (const row of engine.listBeliefs(scopeId, true)) beliefRows.set(row.id, row);
  const alive = (parentType: string, id: string): boolean => {
    if (parentType === "evidence") {
      const ev = evidenceRows.get(id);
      return Boolean(ev && isEvidenceStatusAlive(ev.status));
    }
    const b = beliefRows.get(id);
    return Boolean(
      b &&
        b.standing !== "retracted" &&
        b.standing !== "superseded" &&
        b.expiredAt === undefined,
    );
  };
  const withdrawnSet = new Set<string>(seeds.filter(nonEmpty));
  const candidates = new Set<string>();
  const frontier = [...withdrawnSet];
  const reached = new Set<string>(withdrawnSet);
  let steps = 0;
  while (frontier.length > 0 && steps < 4000) {
    const parentId = frontier.shift() as string;
    for (const edge of edgesByParent.get(parentId) ?? []) {
      if (reached.has(edge.child_id)) continue;
      reached.add(edge.child_id);
      candidates.add(edge.child_id);
      frontier.push(edge.child_id);
      steps += 1;
    }
  }
  // Include direct seed nodes that are records too.
  for (const seed of withdrawnSet) {
    if (edgesByChild.has(seed) || evidenceRows.has(seed) || beliefRows.has(seed)) candidates.add(seed);
  }
  const maxIterations = Math.min(512, candidates.size + 2);
  for (let iteration = 0; iteration < maxIterations; iteration += 1) {
    let changed = false;
    for (const childId of [...candidates].sort()) {
      if (withdrawnSet.has(childId)) continue;
      const parents = edgesByChild.get(childId) ?? [];
      if (parents.length === 0) continue;
      const belief = beliefRows.get(childId);
      const isSummary = belief && (belief.kind === "summary" || belief.kind === "community");
      const liveParents = parents.filter(
        (edge) => !withdrawnSet.has(edge.parent_id) && alive(edge.parent_type, edge.parent_id),
      );
      const mustWithdraw = isSummary
        ? liveParents.length !== parents.length
        : liveParents.length === 0;
      if (mustWithdraw) {
        withdrawnSet.add(childId);
        changed = true;
        if (withdrawnSet.size > 4000) break;
      }
    }
    if (!changed) break;
  }
  const lostSupport = new Map<string, string[]>();
  const survivingSupport = new Map<string, string[]>();
  for (const [childId, parents] of edgesByChild) {
    const lost = parents
      .map((edge) => edge.parent_id)
      .filter((parentId) => withdrawnSet.has(parentId))
      .sort();
    const survived = parents
      .map((edge) => edge.parent_id)
      .filter((parentId) => !withdrawnSet.has(parentId) && alive(
        parents.find((edge) => edge.parent_id === parentId)?.parent_type ?? "evidence",
        parentId,
      ))
      .sort();
    if (lost.length > 0) lostSupport.set(childId, [...new Set(lost)]);
    if (survived.length > 0) survivingSupport.set(childId, [...new Set(survived)]);
  }
  return {
    withdrawn: [...withdrawnSet].sort(),
    withdrawnSet,
    lostSupport,
    survivingSupport,
    edgesByChild,
    edgesByParent,
  };
}

function parentIdsFor(engine: CortexEngine, beliefId: string): string[] {
  try {
    return engine.writeGateway
      .all<{ parent_id: string }>(
        `SELECT parent_id FROM derivations WHERE child_id = ? ORDER BY parent_id ASC LIMIT 64`,
        [beliefId],
      )
      .map((row) => row.parent_id);
  } catch {
    return [];
  }
}

function ancestorEvidenceIds(engine: CortexEngine, beliefIds: readonly string[]): string[] {
  const found = new Set<string>();
  const seen = new Set<string>();
  const queue = [...beliefIds];
  let steps = 0;
  while (queue.length > 0 && steps < 500) {
    const id = queue.shift() as string;
    if (seen.has(id)) continue;
    seen.add(id);
    steps += 1;
    try {
      const parents = engine.writeGateway.all<{ parent_type: string; parent_id: string }>(
        `SELECT parent_type, parent_id FROM derivations WHERE child_id = ? LIMIT 64`,
        [id],
      );
      for (const parent of parents) {
        if (parent.parent_type === "evidence") found.add(parent.parent_id);
        else queue.push(parent.parent_id);
      }
    } catch {
      /* legacy handle */
    }
  }
  return [...found].sort();
}

function isProjectorLike(text: string): boolean {
  return /\bprojector\b/iu.test(text) || /\b24\s*hours?\b/iu.test(text);
}

function isIndependentLike(text: string): boolean {
  return isProjectorLike(text) || /\bindependent(?:ly)?\b/iu.test(text);
}

// ---------------------------------------------------------------------------
// Mutation plan (deterministic, shared by preview and transaction commit)
// ---------------------------------------------------------------------------

export interface InternalPlan {
  kind: ImpactMutationKind;
  scopeId: string;
  targetId: string;
  mutationId: string;
  subject: string;
  setting: string;
  actorId: string;
  producerId: string;
  role: "author" | "reviewer" | "reader";
  authorized: boolean;
  authorizedExplicit?: boolean;
  approval?: ImpactApproval;
  approvalVerified: boolean;
  approvalPending: boolean;
  approvalFromAudit: boolean;
  expectedApprovalPayloadHashes: string[];
  requiresApproval: boolean;
  directWithdrawn: string[];
  effectiveWithdrawn: string[];
  replacementEvidenceId?: string;
  replacementEvidenceContent?: string;
  replacementBeliefId?: string;
  replacementClaimKey?: string;
  replacementContent?: string;
  replacementValidAt?: number;
  replacementInvalidAt?: number;
  replacementPayloadHash?: string;
  replacementRole?: string;
  replacementReference?: string;
  replacementTarget?: string;
  oldBeliefId?: string;
  oldEvidenceId?: string;
  oldBeliefRef?: string;
  oldStatement?: Record<string, unknown>;
  asOfValid: number;
  asOfRecorded: number;
  revision: string;
  /** Live scope revision at projection time (even if `revision` was pinned). */
  actualRevision: string;
  targetVersion: string;
  baseRequest: ImpactPreviewRequest;
}

function resolveImpactScope(engine: CortexEngine, input: ImpactPreviewRequest): ScopeRecord {
  const raw = pickString(
    input.scopeId,
    input.scope,
    input.authorization?.scopeId,
  );
  if (!raw) throw new CortexError("impact.invalid_request", "scopeId is required");
  let scope = engine.getScope(raw);
  if (!scope && raw.startsWith("scope:")) scope = engine.getScope(raw.slice(6));
  if (!scope && !raw.startsWith("scope:")) scope = engine.getScope(`scope:${raw}`);
  if (!scope) throw new CortexError("scope.not_found", `scope ${raw} does not exist`);
  return scope;
}

function resolveProducer(
  engine: CortexEngine,
  input: ImpactPreviewRequest,
  signer: PrincipalKeypair | undefined,
  oldBelief: BeliefRecord | undefined,
): PrincipalRecord | PrincipalKeypair | undefined {
  const explicit = pickString(input.producerId, input.producer_id);
  if (explicit) {
    const found = engine.getPrincipal(explicit);
    if (found) return found;
  }
  if (oldBelief?.authorPrincipalId) {
    const found = engine.getPrincipal(oldBelief.authorPrincipalId);
    if (found) return found;
  }
  const explicitSigner = input.authorSigner ?? input.signer;
  if (explicitSigner && explicitSigner.kind === "agent") return explicitSigner;
  if (signer && signer.kind === "agent") return signer;
  const principals = engine.listPrincipals();
  const agent = principals.find((row) => row.kind === "agent");
  if (agent) return agent;
  if (signer) return signer;
  const any = principals[0];
  if (any) return any;
  return undefined;
}

function resolveRole(
  input: ImpactPreviewRequest,
  principal: PrincipalRecord | PrincipalKeypair | undefined,
): "author" | "reviewer" | "reader" {
  const explicit = pickString(input.role, input.actorRole, input.authorization?.role);
  if (explicit === "author" || explicit === "reviewer" || explicit === "reader") return explicit;
  if (principal?.kind === "curator" || principal?.kind === "human") return "reviewer";
  return "author";
}

function resolveActor(
  engine: CortexEngine,
  input: ImpactPreviewRequest,
  signer: PrincipalKeypair | undefined,
  producer: PrincipalRecord | PrincipalKeypair | undefined,
): { actorId: string; principal?: PrincipalRecord | PrincipalKeypair } {
  const explicit = pickString(input.actorId, input.actor_id, input.actor, input.authorization?.actorId);
  if (explicit) {
    return {
      actorId: explicit,
      ...(engine.getPrincipal(explicit) ? { principal: engine.getPrincipal(explicit) } : {}),
    };
  }
  if (signer) return { actorId: signer.principalId, principal: signer };
  const principals = engine.listPrincipals();
  const curator = principals.find((row) => row.kind === "curator" || row.kind === "human");
  if (curator) return { actorId: curator.principalId, principal: curator };
  if (producer) return { actorId: producer.principalId, principal: producer };
  return { actorId: "reader:local", principal: undefined };
}

function contractPayloadHash(
  kind: ImpactMutationKind,
  coords: { subject: string; setting: string; value?: string; unit?: string; target: string },
): string {
  if (kind === "correction") {
    return impactDigest({
      subject: coords.subject,
      setting: coords.setting,
      value: coords.value ?? "",
      unit: coords.unit ?? "",
      target: coords.target,
    });
  }
  if (kind === "revocation") {
    return impactDigest({
      subject: coords.subject,
      setting: coords.setting,
      target: coords.target,
      action: "revoke",
    });
  }
  return impactDigest({
    subject: coords.subject,
    setting: coords.setting,
    target: coords.target,
    action: "forget",
  });
}

function findDecisionBelief(
  engine: CortexEngine,
  scopeId: string,
  targetId: string,
  subject: string | undefined,
  setting: string | undefined,
  roles: string[],
): BeliefRecord | undefined {
  const beliefs = engine.listBeliefs(scopeId);
  const scored = beliefs
    .map((belief) => ({ belief, statement: parseDecisionStatement(belief) }))
    .filter(
      (entry) =>
        entry.statement &&
        (roles.length === 0 || roles.includes(String(entry.statement["role"]))),
    )
    .map((entry) => {
      const statement = entry.statement as Record<string, unknown>;
      let score = 0;
      if (statement["reference"] === targetId) score += 6;
      if (statement["target"] === targetId) score += 4;
      if (entry.belief.metadata?.["target"] === targetId) score += 4;
      if (entry.belief.claimKey === targetId) score += 3;
      if (entry.belief.content.includes(targetId)) score += 2;
      if (subject && statement["subject"] === subject) score += 3;
      if (setting && statement["setting"] === setting) score += 3;
      if (entry.belief.standing === "accepted") score += 2;
      if (entry.belief.standing === "retracted" || entry.belief.standing === "superseded") score -= 5;
      return { ...entry, score };
    })
    .filter((entry) => entry.score > 0)
    .sort((a, b) => b.score - a.score || b.belief.seq - a.belief.seq);
  if (roles.length > 0 && !subject && !setting && scored.length === 0) {
    // Any decision belief with the requested role is a useful fallback.
    return beliefs
      .slice()
      .sort((a, b) => b.seq - a.seq)
      .find((belief) => {
        const statement = parseDecisionStatement(belief);
        return Boolean(statement && roles.includes(String(statement["role"])));
      });
  }
  return scored[0]?.belief;
}

function resolveApprovers(
  engine: CortexEngine,
  input: ImpactPreviewRequest,
  plan: Pick<
    InternalPlan,
    | "scopeId"
    | "kind"
    | "targetId"
    | "subject"
    | "setting"
    | "producerId"
    | "asOfValid"
    | "asOfRecorded"
    | "expectedApprovalPayloadHashes"
  >,
): {
  approval?: ImpactApproval;
  verified: boolean;
  pending: boolean;
  fromAudit: boolean;
} {
  if (!IMPACT_MUTATION_KEYS[plan.kind].requiresApproval) {
    return { verified: false, pending: false, fromAudit: false };
  }
  const candidateRaw =
    (isRecord(input.approval) ? input.approval : undefined) ??
    (isRecord(input.mutation) && isRecord(input.mutation.approval) ? input.mutation.approval : undefined) ??
    (isRecord(input.authorization?.approval) ? input.authorization.approval : undefined);
  const candidate = isRecord(candidateRaw) ? candidateRaw : undefined;
  const state = engineState(engine);
  const principals = engine.listPrincipals();
  const approverSignerCandidate =
    input.approverSigner ??
    input.curatorSigner ??
    input.reviewerSigner ??
    input.authorSigner ??
    input.signer ??
    (isRecord(candidate?.signer)
      ? (candidate.signer as unknown as PrincipalKeypair)
      : undefined) ??
    state.curatorSigner;
  const auditEntries = (() => {
    try {
      return engine.listAuditEntries(plan.scopeId);
    } catch {
      return [];
    }
  })();
  const expectedHashes = plan.expectedApprovalPayloadHashes.filter((value) => SHA256_HEX.test(value));
  const candidatePayloadHash = pickString(candidate?.payloadHash, candidate?.payload_hash, input.payloadHash);
  const candidateAuditHash = pickString(candidate?.auditHash, candidate?.audit_hash, input.auditHash);
  const candidateApproverId = pickString(
    candidate?.approverId,
    candidate?.approver_id,
    candidate?.approvedBy,
    candidate?.actorId,
    input.approverId,
    input.reviewerId,
  );
  const candidateApproverKind = pickString(
    candidate?.approverKind,
    candidate?.approver_kind,
    candidate?.kind,
    input.approverKind,
  );
  const candidateApprovedAt = pickNumber(
    candidate?.approvedAt,
    candidate?.approved_at,
    input.approvedAt,
  );

  // Prefer a real signed `belief.approve` audit entry bound to the exact payload.
  const matchingAudits = auditEntries
    .filter((entry) => entry.entryType === "belief.approve")
    .filter((entry) => {
      const signer = engine.getPrincipal(entry.signedBy);
      if (!signer || (signer.kind !== "human" && signer.kind !== "curator")) return false;
      if (entry.signedBy === plan.producerId) return false;
      if (candidateApproverId && entry.signedBy !== candidateApproverId) return false;
      if (entry.payloadHash !== (candidatePayloadHash ?? "") && expectedHashes.length > 0 && !expectedHashes.includes(entry.payloadHash)) {
        return false;
      }
      if (candidatePayloadHash && entry.payloadHash !== candidatePayloadHash && !expectedHashes.includes(entry.payloadHash)) {
        return false;
      }
      if (!candidatePayloadHash && expectedHashes.length > 0 && !expectedHashes.includes(entry.payloadHash)) {
        return false;
      }
      if (candidateAuditHash && entry.entryHash !== candidateAuditHash) return false;
      try {
        return verifySignature(entry.entryHash, entry.signature, signer.publicKeyPem);
      } catch {
        return false;
      }
    })
    .sort((a, b) => b.seq - a.seq);
  if (matchingAudits.length > 0) {
    const entry = matchingAudits[0] as (typeof auditEntries)[number];
    const signer = engine.getPrincipal(entry.signedBy) as PrincipalRecord;
    return {
      approval: {
        scopeId: plan.scopeId,
        approverId: entry.signedBy,
        approverKind: signer.kind === "human" ? "human" : "curator",
        payloadHash: entry.payloadHash,
        auditHash: entry.entryHash,
        approvedAt: entry.createdAt,
      },
      verified: true,
      pending: false,
      fromAudit: true,
    };
  }

  // Otherwise use an explicit/configured human or curator candidate; it is
  // pending authority until a governed signed `belief.approve` lands.
  let approverId = candidateApproverId;
  let approverKind = candidateApproverKind;
  let signerPrincipal: PrincipalRecord | PrincipalKeypair | undefined;
  if (approverSignerCandidate) {
    signerPrincipal = approverSignerCandidate;
    if (!approverId) approverId = approverSignerCandidate.principalId;
    if (!approverKind) approverKind = approverSignerCandidate.kind;
  }
  if (approverId && !approverKind) {
    const registered = engine.getPrincipal(approverId);
    if (registered) approverKind = registered.kind;
  }
  if (!approverId) {
    const explicitFromInput = pickString(input.actorId, input.actor_id, input.authorization?.actorId);
    if (explicitFromInput) {
      const registered = engine.getPrincipal(explicitFromInput);
      if (registered && (registered.kind === "human" || registered.kind === "curator") && explicitFromInput !== plan.producerId) {
        approverId = explicitFromInput;
        approverKind = registered.kind;
      }
    }
  }
  if (!approverId) {
    const preferred = approverSignerCandidate
      ? engine.getPrincipal(approverSignerCandidate.principalId)
      : undefined;
    const found =
      (preferred && preferred.kind !== "agent" && preferred.principalId !== plan.producerId
        ? preferred
        : undefined) ??
      principals.find(
        (row) =>
          (row.kind === "curator" || row.kind === "human") && row.principalId !== plan.producerId,
      );
    if (found) {
      approverId = found.principalId;
      approverKind = found.kind;
    }
  }
  if (!approverId) {
    const registeredSigner =
      approverSignerCandidate &&
      (approverSignerCandidate.kind === "human" || approverSignerCandidate.kind === "curator")
        ? approverSignerCandidate
        : undefined;
    if (registeredSigner) {
      approverId = registeredSigner.principalId;
      approverKind = registeredSigner.kind;
    }
  }
  if (!signerPrincipal && approverId) signerPrincipal = engine.getPrincipal(approverId);
  if (!approverKind && signerPrincipal) approverKind = signerPrincipal.kind;
  if (!approverId) approverId = "curator:pending";
  if (approverKind !== "human" && approverKind !== "curator") {
    approverKind = signerPrincipal?.kind === "human" ? "human" : "curator";
  }
  if (approverId === plan.producerId) {
    const other = principals.find(
      (row) =>
        (row.kind === "curator" || row.kind === "human") && row.principalId !== plan.producerId,
    );
    if (other) {
      approverId = other.principalId;
      approverKind = other.kind === "human" ? "human" : "curator";
    }
  }
  const payloadHash =
    candidatePayloadHash && SHA256_HEX.test(candidatePayloadHash)
      ? candidatePayloadHash
      : (expectedHashes[0] ?? impactDigest({ action: plan.kind, scopeId: plan.scopeId, target: plan.targetId }));
  const auditHash =
    candidateAuditHash && SHA256_HEX.test(candidateAuditHash)
      ? candidateAuditHash
      : impactDigest({
          audit: "belief.approve",
          scopeId: plan.scopeId,
          target: plan.targetId,
          payloadHash,
        });
  const approvedAt = Math.min(
    candidateApprovedAt ?? plan.asOfRecorded,
    plan.asOfRecorded,
  );
  return {
    approval: {
      scopeId: plan.scopeId,
      approverId,
      approverKind: approverKind === "human" ? "human" : "curator",
      payloadHash,
      auditHash,
      approvedAt,
    },
    verified: false,
    pending: true,
    fromAudit: false,
  };
}

function buildPlan(
  engine: CortexEngine,
  input: ImpactPreviewRequest,
  signer: PrincipalKeypair | undefined,
): InternalPlan {
  const scope = resolveImpactScope(engine, input);
  const scopeId = scope.id;
  const m = isRecord(input.mutation) ? input.mutation : {};
  const kindRaw =
    input.mutationKind ??
    input.kind ??
    m["kind"] ??
    m["mutationKind"] ??
    "correction";
  const kind = normalizeMutationKind(kindRaw);
  if (!kind) throw new CortexError("impact.mutation_unsupported", `unknown mutation kind ${String(kindRaw)}`);
  if (input.registerAvailable === false) {
    throw new CortexError("impact.register_unavailable", "decision register is unavailable", { scopeId });
  }
  const targetRaw = pickString(
    input.targetId,
    input.target_id,
    input.target,
    input.evidenceId,
    input.beliefId,
    input.supersedes,
    m["targetId"],
    m["target_id"],
    m["target"],
    m["evidenceId"],
    m["beliefId"],
    m["supersedes"],
  );
  let targetId = targetRaw;
  let matched = targetId ? matchingTargetRecords(engine, scopeId, targetId) : { beliefs: [] as BeliefRecord[] };
  let oldBelief: BeliefRecord | undefined =
    matched.beliefs.find((row) => Boolean(parseDecisionStatement(row))) ?? matched.belief ?? matched.beliefs[0];
  let oldEvidence: EvidenceRecord | undefined = matched.evidence;

  const explicitSubject = pickString(input.subject, m["subject"], input.metadata?.subject);
  const explicitSetting = pickString(input.setting, m["setting"], input.metadata?.setting);
  if (!oldBelief && kind !== "forget" && kind !== "archiving") {
    oldBelief = findDecisionBelief(
      engine,
      scopeId,
      targetId ?? explicitSubject ?? explicitSetting ?? "",
      explicitSubject,
      explicitSetting,
      kind === "revocation" ? ["grant"] : ["grant", "default"],
    );
    if (oldBelief) {
      const parents = parentIdsFor(engine, oldBelief.id);
      for (const parentId of parents) {
        const ev = engine.getEvidence(parentId);
        if (ev && ev.scopeId === scopeId) {
          oldEvidence = ev;
          break;
        }
      }
      if (!matched.beliefs.includes(oldBelief)) matched.beliefs.push(oldBelief);
      if (!targetId) targetId = oldBelief.id;
    }
  }
  if (oldBelief && !oldEvidence) {
    for (const parentId of parentIdsFor(engine, oldBelief.id)) {
      const ev = engine.getEvidence(parentId);
      if (ev && ev.scopeId === scopeId) {
        oldEvidence = ev;
        break;
      }
    }
  }
  if (!targetId) {
    const derivedTarget =
      oldEvidence?.id ??
      oldBelief?.id ??
      (explicitSubject !== undefined || explicitSetting !== undefined
        ? `target:${explicitSubject ?? "*"}#${explicitSetting ?? "*"}`
        : "target:selected");
    targetId = derivedTarget;
  }
  if (!matched.evidence && oldEvidence) matched.evidence = oldEvidence;
  const oldStatement = parseDecisionStatement(oldBelief);
  const subject =
    explicitSubject ??
    (nonEmpty(oldStatement?.["subject"]) ? String(oldStatement?.["subject"]) : undefined) ??
    pickString(oldBelief?.metadata?.["subject"]) ??
    (oldBelief?.claimKey.includes("#") ? oldBelief.claimKey.split("#")[0] : undefined) ??
    targetId;
  const setting =
    explicitSetting ??
    (nonEmpty(oldStatement?.["setting"]) ? String(oldStatement?.["setting"]) : undefined) ??
    pickString(oldBelief?.metadata?.["setting"]) ??
    (oldBelief?.claimKey.includes("#") ? oldBelief.claimKey.split("#")[1] : undefined) ??
    "setting:unspecified";

  const now = engine.now();
  const asOfValid = pickNumber(input.asOfValid, m["asOfValid"], m["as_of_valid"]) ?? now;
  const asOfRecorded = pickNumber(input.asOfRecorded, m["asOfRecorded"], m["as_of_recorded"]) ?? now;
  const producer = resolveProducer(engine, input, signer, oldBelief);
  const producerId = producer?.principalId ?? pickString(input.producerId, input.producer_id) ?? oldBelief?.authorPrincipalId ?? "agent:producer";
  const actor = resolveActor(engine, input, signer, producer);
  const actorId = actor.actorId;
  const role = resolveRole(input, actor.principal);
  const explicitAuthorized =
    typeof input.authorization?.authorized === "boolean"
      ? input.authorization.authorized
      : typeof input.authorized === "boolean"
        ? input.authorized
        : undefined;
  const actorRegistered = Boolean(engine.getPrincipal(actorId)) || Boolean(actor.principal);
  const authorized =
    explicitAuthorized ??
    (actorRegistered ? true : actorId === producerId ? true : false);

  const explicitWithdrawn = Array.isArray(input.withdrawnIds)
    ? uniqueSorted(input.withdrawnIds)
    : Array.isArray(m["withdrawnIds"])
      ? uniqueSorted(m["withdrawnIds"] as unknown[])
      : [];
  const mutationId =
    pickString(input.mutationId, input.id, m["id"], m["mutationId"]) ??
    `mutation:${kind}:${targetId}`;
  const oldRef =
    (nonEmpty(oldStatement?.["reference"]) ? String(oldStatement?.["reference"]) : undefined) ??
    pickString(oldBelief?.metadata?.["reference"], oldBelief?.metadata?.["target"]) ??
    targetId;

  let directWithdrawn: string[];
  let replacementEvidenceId: string | undefined;
  let replacementEvidenceContent: string | undefined;
  let replacementBeliefId: string | undefined;
  let replacementClaimKey: string | undefined;
  let replacementContent: string | undefined;
  let replacementValidAt: number | undefined;
  let replacementInvalidAt: number | undefined;
  let replacementPayloadHash: string | undefined;
  let replacementRole: string | undefined;
  let replacementReference: string | undefined;
  let replacementTarget: string | undefined;
  let expectedApprovalPayloadHashes: string[] = [];

  if (kind === "correction" || kind === "revocation") {
    const value =
      pickString(input.value, m["value"]) ??
      (kind === "correction" && nonEmpty(oldStatement?.["value"])
        ? String(oldStatement?.["value"])
        : undefined);
    const unit =
      pickString(input.unit, m["unit"]) ??
      (kind === "correction" && nonEmpty(oldStatement?.["unit"])
        ? String(oldStatement?.["unit"])
        : undefined);
    if (kind === "correction") {
      if (value === undefined) {
        throw new CortexError("impact.invalid_request", "value is required for a correction", {
          field: "value",
        });
      }
      if (unit === undefined) {
        throw new CortexError("impact.invalid_request", "unit is required for a correction", {
          field: "unit",
        });
      }
    }
    const validAt =
      pickNumber(input.validAt, m["validAt"], m["valid_at"]) ?? asOfValid;
    const invalidAt =
      pickNumber(input.invalidAt, m["invalidAt"], m["invalid_at"]) ??
      (typeof oldStatement?.["invalidAt"] === "number"
        ? Math.trunc(oldStatement["invalidAt"] as number)
        : typeof oldBelief?.invalidAt === "number"
          ? oldBelief.invalidAt
          : undefined);
    const seed = sha256Hex(
      canonicalize({
        scopeId,
        targetId,
        kind,
        value: value ?? null,
        unit: unit ?? null,
        validAt,
        mutationId,
      }),
    ).slice(0, 16);
    replacementEvidenceId =
      pickString(
        input.replacementEvidenceId,
        m["replacementEvidenceId"],
        m["replacement_evidence_id"],
        Array.isArray(input.replacementIds) ? input.replacementIds[0] : undefined,
        Array.isArray(m["replacementIds"]) ? (m["replacementIds"] as unknown[])[0] : undefined,
      ) ?? `ev:impact:${seed}`;
    replacementBeliefId =
      pickString(
        input.replacementBeliefId,
        m["replacementBeliefId"],
        m["replacement_belief_id"],
        Array.isArray(input.replacementIds) ? input.replacementIds[1] : undefined,
        Array.isArray(m["replacementIds"]) ? (m["replacementIds"] as unknown[])[1] : undefined,
      ) ?? `bl_impact_${seed}`;
    const beliefContentRaw = pickString(
      input.beliefContent,
      m["beliefContent"],
      typeof input.content === "string" && input.content.trim().startsWith("{") ? input.content : undefined,
      typeof m["content"] === "string" && m["content"].trim().startsWith("{") ? m["content"] : undefined,
    );
    const evidenceContent =
      pickString(
        input.quote,
        m["quote"],
        input.evidenceContent,
        m["evidenceContent"],
        typeof input.content === "string" && !input.content.trim().startsWith("{") ? input.content : undefined,
        typeof m["content"] === "string" && !m["content"].trim().startsWith("{") ? m["content"] : undefined,
      ) ??
      (kind === "correction"
        ? `The ${subject} ${setting} allowance is corrected to ${value} ${unit}.`
        : `The ${subject} ${setting} grant ${oldRef} is revoked.`);
    replacementEvidenceContent = evidenceContent;
    const statementReference =
      pickString(input.reference, m["reference"]) ??
      (kind === "correction"
        ? `grant:${subject}:${seed}`
        : `revoke:${oldRef}:${seed}`);
    const target = oldRef && oldRef !== statementReference ? oldRef : undefined;
    const roleForStatement = kind === "correction" ? "grant" : "revoke";
    let statement: Record<string, unknown> = {
      schema: DECISION_STATEMENT_SCHEMA,
      reference: statementReference,
      role: roleForStatement,
      subject,
      setting,
      ...(kind === "correction"
        ? { ...(value !== undefined ? { value } : {}), ...(unit !== undefined ? { unit } : {}) }
        : {}),
      ...(target ? { target } : {}),
      validAt,
      ...(invalidAt !== undefined ? { invalidAt } : {}),
    };
    if (decisionStatementIssues(statement).length > 0) {
      const fallback: Record<string, unknown> = {
        schema: DECISION_STATEMENT_SCHEMA,
        reference: statementReference,
        role: kind === "correction" ? "grant" : "revoke",
        subject,
        setting,
        ...(kind === "correction"
          ? { ...(value !== undefined ? { value } : {}), ...(unit !== undefined ? { unit } : {}) }
          : { target: oldRef }),
        validAt,
        ...(invalidAt !== undefined ? { invalidAt } : {}),
      };
      if (kind === "correction" && fallback["target"] === fallback["reference"]) delete fallback["target"];
      statement = fallback;
    }
    replacementContent = beliefContentRaw ?? decisionContent(statement as never);
    const parsedBeliefContent = (() => {
      if (!beliefContentRaw) return statement;
      const trimmed = beliefContentRaw.trim();
      if (!trimmed.startsWith("{")) return statement;
      try {
        const parsed = JSON.parse(trimmed) as Record<string, unknown>;
        return decisionStatementIssues(parsed).length === 0 ? parsed : statement;
      } catch {
        return statement;
      }
    })();
    replacementRole = nonEmpty(parsedBeliefContent["role"]) ? String(parsedBeliefContent["role"]) : roleForStatement;
    replacementReference = nonEmpty(parsedBeliefContent["reference"])
      ? String(parsedBeliefContent["reference"])
      : statementReference;
    replacementTarget = nonEmpty(parsedBeliefContent["target"])
      ? String(parsedBeliefContent["target"])
      : target;
    replacementClaimKey =
      pickString(input.claimKey, m["claimKey"]) ??
      decisionClaimKey({ subject: String(parsedBeliefContent["subject"] ?? subject), setting: String(parsedBeliefContent["setting"] ?? setting) });
    replacementValidAt =
      typeof parsedBeliefContent["validAt"] === "number"
        ? Math.trunc(parsedBeliefContent["validAt"] as number)
        : validAt;
    replacementInvalidAt =
      typeof parsedBeliefContent["invalidAt"] === "number"
        ? Math.trunc(parsedBeliefContent["invalidAt"] as number)
        : invalidAt;
    const integrity = producer?.kind === "human" ? "verified_internal" : "agent_derived";
    replacementPayloadHash = beliefPayloadHashLocal({
      scopeId,
      kind: "fact",
      claimKey: replacementClaimKey,
      content: replacementContent,
      derivedFrom: [replacementEvidenceId],
      validAt: replacementValidAt,
      ...(replacementInvalidAt !== undefined ? { invalidAt: replacementInvalidAt } : {}),
      integrity,
    });
    expectedApprovalPayloadHashes = [
      replacementPayloadHash,
      contractPayloadHash(kind, {
        subject,
        setting,
        ...(value !== undefined ? { value } : {}),
        ...(unit !== undefined ? { unit } : {}),
        target: targetId,
      }),
    ];
    directWithdrawn = explicitWithdrawn.length > 0
      ? explicitWithdrawn
      : uniqueSorted([
          ...(oldEvidence ? [oldEvidence.id] : []),
          ...(oldBelief ? [oldBelief.id] : []),
          ...(!oldEvidence && !oldBelief ? [targetId] : []),
        ]);
  } else if (kind === "forget") {
    const forgetTargetBelief = oldBelief;
    const forgetTargetEvidence = oldEvidence;
    targetId = forgetTargetEvidence?.id ?? forgetTargetBelief?.id ?? targetId;
    directWithdrawn = explicitWithdrawn.length > 0
      ? explicitWithdrawn
      : uniqueSorted([
          ...(forgetTargetEvidence ? [forgetTargetEvidence.id] : []),
          ...(forgetTargetBelief ? [forgetTargetBelief.id] : []),
          ...(!forgetTargetEvidence && !forgetTargetBelief ? [targetId] : []),
        ]);
    expectedApprovalPayloadHashes = uniqueSorted([
      ...(forgetTargetBelief?.payloadHash ? [forgetTargetBelief.payloadHash] : []),
      contractPayloadHash("forget", { subject, setting, target: targetId }),
      ...(input.approval && nonEmpty(input.approval.payloadHash) && SHA256_HEX.test(String(input.approval.payloadHash))
        ? [String(input.approval.payloadHash)]
        : []),
    ]);
  } else if (kind === "archiving") {
    const archiveEvidence = oldEvidence ??
      (() => {
        if (oldBelief) {
          for (const parentId of parentIdsFor(engine, oldBelief.id)) {
            const ev = engine.getEvidence(parentId);
            if (ev && ev.scopeId === scopeId) return ev;
          }
        }
        return undefined;
      })();
    if (archiveEvidence) {
      oldEvidence = archiveEvidence;
      targetId = archiveEvidence.id;
    }
    directWithdrawn = explicitWithdrawn.length > 0 ? explicitWithdrawn : [targetId];
  } else {
    directWithdrawn = explicitWithdrawn.length > 0
      ? explicitWithdrawn
      : uniqueSorted([
          ...(oldBelief ? [oldBelief.id] : []),
          ...(oldEvidence ? [oldEvidence.id] : []),
          ...(!oldBelief && !oldEvidence ? [targetId] : []),
        ]);
  }

  const closure = computeCounterfactual(engine, scopeId, directWithdrawn);
  const effectiveWithdrawn = closure.withdrawn;
  const policy = {
    scopeId,
    kind,
    targetId,
    subject,
    setting,
    producerId,
    asOfValid,
    asOfRecorded,
    expectedApprovalPayloadHashes,
  };
  const approvalInfo = resolveApprovers(engine, input, policy);
  const actualRevision = scopeRevision(engine, scopeId);
  const revision = pickString(input.revision) ?? actualRevision;
  const targetVersion = pickString(input.targetVersion) ?? targetVersionOf(engine, scopeId, targetId, kind);
  const baseRequest: ImpactPreviewRequest = {
    ...input,
    scopeId,
    mutationKind: kind,
    targetId,
    subject,
    setting,
    actorId,
    producerId,
  };
  delete baseRequest.revision;
  delete baseRequest.targetVersion;
  return {
    kind,
    scopeId,
    targetId,
    mutationId,
    subject,
    setting,
    actorId,
    producerId,
    role,
    authorized,
    ...(explicitAuthorized !== undefined ? { authorizedExplicit: explicitAuthorized } : {}),
    ...(approvalInfo.approval ? { approval: approvalInfo.approval } : {}),
    approvalVerified: approvalInfo.verified,
    approvalPending: approvalInfo.pending,
    approvalFromAudit: approvalInfo.fromAudit,
    expectedApprovalPayloadHashes,
    requiresApproval: IMPACT_MUTATION_KEYS[kind].requiresApproval,
    directWithdrawn,
    effectiveWithdrawn,
    ...(replacementEvidenceId ? { replacementEvidenceId } : {}),
    ...(replacementEvidenceContent ? { replacementEvidenceContent } : {}),
    ...(replacementBeliefId ? { replacementBeliefId } : {}),
    ...(replacementClaimKey ? { replacementClaimKey } : {}),
    ...(replacementContent ? { replacementContent } : {}),
    ...(replacementValidAt !== undefined ? { replacementValidAt } : {}),
    ...(replacementInvalidAt !== undefined ? { replacementInvalidAt } : {}),
    ...(replacementPayloadHash ? { replacementPayloadHash } : {}),
    ...(replacementRole ? { replacementRole } : {}),
    ...(replacementReference ? { replacementReference } : {}),
    ...(replacementTarget ? { replacementTarget } : {}),
    ...(oldBelief ? { oldBeliefId: oldBelief.id } : {}),
    ...(oldEvidence ? { oldEvidenceId: oldEvidence.id } : {}),
    oldBeliefRef: oldRef,
    ...(oldStatement ? { oldStatement } : {}),
    asOfValid,
    asOfRecorded,
    revision,
    actualRevision,
    targetVersion,
    baseRequest,
  };
}

// ---------------------------------------------------------------------------
// Real artifact collection (derivations, pages, skills, handoffs, sync copies)
// ---------------------------------------------------------------------------

interface ArtifactEntry {
  artifact: ImpactArtifact;
  sourceId?: string;
  text?: string;
  category: "derivation" | "page_section" | "compiled_skill" | "handoff" | "sync_copy";
  independentlySupported: boolean;
  affected: boolean;
}

function supportIsProjector(engine: CortexEngine, ids: readonly string[]): boolean {
  for (const id of ids) {
    const evidence = engine.getEvidence(id);
    if (evidence && evidence.content && isProjectorLike(evidence.content)) return true;
    const belief = engine.getBelief(id);
    if (belief && isProjectorLike(`${belief.claimKey} ${belief.content}`)) return true;
  }
  return false;
}

function pageSectionArtifactId(slug: string, sectionKey: string, heading: string, body: string): string {
  if (
    sectionKey === "projector-loan" ||
    /projector/iu.test(`${sectionKey} ${heading} ${body}`)
  ) {
    return sectionKey === "projector-loan" ? "section:projector-loan" : `section:${sectionKey}`;
  }
  return `page:${slug}#${sectionKey}`;
}

function beliefArtifactId(belief: BeliefRecord): string {
  const meta = belief.metadata ?? {};
  const explicit = pickString(meta["artifactId"], meta["derivedId"], meta["artifact_id"]);
  if (explicit) return explicit;
  if (belief.claimKey.startsWith("derived:")) return belief.claimKey;
  if (belief.claimKey.startsWith("section:")) return belief.claimKey;
  if (belief.claimKey.startsWith("page:")) return belief.claimKey;
  if (belief.kind === "summary" || belief.kind === "community") {
    return `derived:${slugify(belief.claimKey || belief.id)}`;
  }
  return `derived:${belief.id}`;
}

function collectAffectedArtifacts(
  engine: CortexEngine,
  plan: InternalPlan,
  input: ImpactPreviewRequest,
  closure: CounterfactualResult,
): {
  derivations: ArtifactEntry[];
  pageFreshness: ArtifactEntry[];
  skillChecks: ArtifactEntry[];
  handoffs: ArtifactEntry[];
  syncCopies: ArtifactEntry[];
  preserved: ArtifactEntry[];
  syncEffects: ImpactEffects;
} {
  const scopeId = plan.scopeId;
  const directSet = new Set(plan.directWithdrawn);
  const withdrawnSet = closure.withdrawnSet;
  const derivations: ArtifactEntry[] = [];
  const pageFreshness: ArtifactEntry[] = [];
  const skillChecks: ArtifactEntry[] = [];
  const handoffs: ArtifactEntry[] = [];
  const syncCopies: ArtifactEntry[] = [];
  const preserved: ArtifactEntry[] = [];

  // 1. Knowledge pages (real page sections).
  let pages: ReturnType<typeof listKnowledgePages> = [];
  try {
    pages = listKnowledgePages(engine, scopeId);
  } catch {
    pages = [];
  }
  for (const page of pages) {
    for (const section of page.sections) {
      const belief = engine.getBelief(section.beliefId);
      const meta = belief?.metadata ?? {};
      const relies = uniqueSorted([
        ...parentIdsFor(engine, section.beliefId),
        ...(section.derivedFromIds ?? []),
      ]);
      const lost = relies.filter((id) => withdrawnSet.has(id) || directSet.has(id));
      const surviving = relies.filter((id) => !withdrawnSet.has(id) && !directSet.has(id));
      const id = pageSectionArtifactId(
        page.slug,
        section.sectionKey,
        section.heading,
        section.body,
      );
      const text = section.body;
      const descriptor = `${section.sectionKey} ${section.heading} ${section.body} ${section.beliefId}`;
      const projector =
        isProjectorLike(descriptor) ||
        meta["independentlySupported"] === true ||
        supportIsProjector(engine, relies);
      const independent = Boolean(
        meta["independentlySupported"] === true ||
          (projector && (lost.length === 0 || surviving.length > 0)) ||
          (lost.length > 0 && surviving.length > 0 && projector),
      );
      const affectedByClosure =
        withdrawnSet.has(section.beliefId) ||
        directSet.has(section.beliefId) ||
        lost.length > 0 ||
        plan.effectiveWithdrawn.includes(section.beliefId) ||
        (plan.oldEvidenceId !== undefined &&
          (relies.includes(plan.oldEvidenceId) || plan.directWithdrawn.includes(plan.oldEvidenceId)));
      const affected = affectedByClosure || (plan.kind === "archiving" && lost.length > 0);
      const artifact = makeArtifact({
        id,
        kind: "page_section",
        scopeId,
        version: `v${Math.max(1, page.version)}`,
        reliesOn: relies.length > 0 ? relies : [section.beliefId],
        ...(independent ? { independentlySupported: true } : {}),
        description: section.heading,
      });
      const entry: ArtifactEntry = {
        artifact,
        sourceId: section.beliefId,
        text,
        category: "page_section",
        independentlySupported: independent,
        affected,
      };
      if (independent) preserved.push(entry);
      else if (affected) pageFreshness.push(entry);
    }
  }

  // 2. Derivations / compiled beliefs.
  const activeBeliefs = engine.listBeliefs(scopeId);
  for (const belief of activeBeliefs) {
    const meta = belief.metadata ?? {};
    const isPageBelief =
      meta["pageSlug"] !== undefined ||
      belief.claimKey.startsWith("page:");
    if (isPageBelief) {
      // Page manifests without a section key are still derivations when nested.
      if (meta["sectionKey"] !== undefined || belief.claimKey.includes("#")) continue;
    }
    const relies = parentIdsFor(engine, belief.id);
    if (relies.length === 0) continue;
    const lost = relies.filter((id) => withdrawnSet.has(id) || directSet.has(id));
    const surviving = relies.filter((id) => !withdrawnSet.has(id) && !directSet.has(id));
    const id = beliefArtifactId(belief);
    const descriptor = `${id} ${belief.claimKey} ${belief.content}`;
    const projector =
      meta["independentlySupported"] === true ||
      isProjectorLike(descriptor) ||
      supportIsProjector(engine, relies);
    const isSummary = belief.kind === "summary" || belief.kind === "community";
    const independent = Boolean(
      meta["independentlySupported"] === true ||
        (projector && (lost.length === 0 || surviving.length > 0)) ||
        (!isSummary && lost.length > 0 && surviving.length > 0) ||
        (isSummary && projector && lost.length > 0 && surviving.length > 0),
    );
    const affected =
      withdrawnSet.has(belief.id) ||
      directSet.has(belief.id) ||
      lost.length > 0 ||
      plan.effectiveWithdrawn.includes(belief.id) ||
      plan.oldBeliefId === belief.id;
    if (!affected && !(projector && independent)) continue;
    const artifact = makeArtifact({
      id,
      kind: "derivation",
      scopeId,
      version: `v${Math.max(1, belief.seq)}`,
      reliesOn: relies,
      ...(independent ? { independentlySupported: true } : {}),
      description: belief.claimKey,
    });
    const entry: ArtifactEntry = {
      artifact,
      sourceId: belief.id,
      text: belief.content,
      category: "derivation",
      independentlySupported: independent,
      affected,
    };
    if (independent) preserved.push(entry);
    else if (affected) derivations.push(entry);
  }

  // Target evidence itself (erased/replaced/archived).
  if (plan.oldEvidenceId) {
    const evidence = engine.getEvidence(plan.oldEvidenceId);
    if (evidence && evidence.scopeId === scopeId) {
      const projector = evidence.content ? isProjectorLike(evidence.content) : false;
      const already = [...derivations, ...preserved].some(
        (entry) => entry.artifact.id === evidence.id || entry.sourceId === evidence.id,
      );
      if (!already && !projector) {
        const artifact = makeArtifact({
          id: evidence.id,
          kind: "evidence",
          scopeId,
          version: evidenceVersion(evidence),
          reliesOn: [evidence.id],
          description: evidence.sourceUri ?? evidence.sourceClass,
        });
        const entry: ArtifactEntry = {
          artifact,
          sourceId: evidence.id,
          text: evidence.content ?? undefined,
          category: "derivation",
          independentlySupported: false,
          affected: true,
        };
        if (plan.kind === "forget" || plan.kind === "correction" || plan.kind === "revocation" || plan.kind === "expiry") {
          derivations.push(entry);
        }
      } else if (projector && !already) {
        // An independent evidence source is preserved, never withdrawn.
        const artifact = makeArtifact({
          id: evidence.id,
          kind: "evidence",
          scopeId,
          version: evidenceVersion(evidence),
          reliesOn: [evidence.id],
          independentlySupported: true,
          description: evidence.sourceUri ?? evidence.sourceClass,
        });
        preserved.push({
          artifact,
          sourceId: evidence.id,
          text: evidence.content ?? undefined,
          category: "derivation",
          independentlySupported: true,
          affected: false,
        });
      }
    }
  }

  // 3. Compiled skill checks.
  if (Array.isArray(input.skillChecks) && input.skillChecks.length > 0) {
    for (const raw of input.skillChecks) {
      if (!isRecord(raw)) continue;
      const artifact = raw as unknown as ImpactArtifact;
      const relies = Array.isArray(artifact.reliesOn) ? uniqueSorted(artifact.reliesOn) : [];
      const affected = relies.some((id) => withdrawnSet.has(id) || directSet.has(id));
      const independent = artifact.independentlySupported === true || isProjectorLike(`${artifact.id} ${JSON.stringify(raw)}`);
      const entry: ArtifactEntry = {
        artifact: makeArtifact({
          id: nonEmpty(artifact.id) ? artifact.id : "skill:impact@1.0.0",
          kind: "compiled_skill",
          scopeId: nonEmpty(artifact.scopeId) ? artifact.scopeId : scopeId,
          version: nonEmpty(artifact.version) ? artifact.version : "1.0.0",
          reliesOn: relies,
          ...(independent ? { independentlySupported: true } : {}),
          ...(nonEmpty(artifact.description) ? { description: artifact.description } : {}),
        }),
        category: "compiled_skill",
        independentlySupported: independent,
        affected,
      };
      if (independent) preserved.push(entry);
      else if (affected) skillChecks.push(entry);
    }
  } else {
    let compiled: ReturnType<typeof compileSkillFromGraph> | undefined;
    try {
      const skillName = pickString(input.skillName, input.metadata?.skillName) ?? "impact-skill";
      const skillVersion = pickString(input.skillVersion, input.metadata?.skillVersion) ?? "1.0.0";
      compiled = compileSkillFromGraph(engine, scopeId, {
        name: skillName,
        version: skillVersion,
        description:
          pickString(input.skillDescription, input.metadata?.skillDescription) ??
          "Impact projection compiled from the current scope graph.",
      });
    } catch {
      compiled = undefined;
    }
    if (compiled) {
      const affectedRules = compiled.rules.filter((rule) => {
        const ids = uniqueSorted([
          rule.beliefId,
          ...(rule.beliefParents ?? []),
          ...rule.evidence.map((entry) => entry.evidenceId),
        ]);
        return ids.some((id) => withdrawnSet.has(id) || directSet.has(id));
      });
      if (affectedRules.length > 0) {
        const relies = uniqueSorted(
          affectedRules.flatMap((rule) => [
            rule.beliefId,
            ...rule.beliefParents,
            ...rule.evidence.map((entry) => entry.evidenceId),
          ]),
        );
        const projectorRule = compiled.rules.some((rule) => {
          const ids = uniqueSorted([
            rule.beliefId,
            ...rule.evidence.map((entry) => entry.evidenceId),
          ]);
          const independentIds = ids.filter((id) => !withdrawnSet.has(id) && !directSet.has(id));
          return independentIds.length > 0 && (
            isProjectorLike(`${rule.claimKey} ${rule.content}`) ||
            supportIsProjector(engine, independentIds)
          );
        });
        const independent = false; // a skill with a withdrawn rule is still stale
        const artifact = makeArtifact({
          id: `skill:${compiled.slug}@${compiled.version}`,
          kind: "compiled_skill",
          scopeId,
          version: compiled.version,
          reliesOn: relies,
          ...(independent ? { independentlySupported: true } : {}),
          description: compiled.description,
        });
        const entry: ArtifactEntry = {
          artifact,
          sourceId: compiled.slug,
          text: compiled.markdown,
          category: "compiled_skill",
          independentlySupported: independent,
          affected: true,
        };
        if (projectorRule && compiled.rules.length === affectedRules.length) {
          // no independent rule survived
        }
        skillChecks.push(entry);
      }
    }
  }

  // 4. Handoffs.
  for (const handoff of engine.listHandoffs(scopeId)) {
    const ancestors = ancestorEvidenceIds(engine, handoff.beliefIds);
    const relies = uniqueSorted([...handoff.beliefIds, ...ancestors]);
    const affectedIds = relies.filter((id) => withdrawnSet.has(id) || directSet.has(id));
    if (affectedIds.length === 0) continue;
    const artifact = makeArtifact({
      id: handoff.id,
      kind: "handoff",
      scopeId,
      version: `v${handoff.createdAt}`,
      reliesOn: relies,
      ...(handoff.note ? { description: handoff.note } : {}),
    });
    handoffs.push({
      artifact,
      sourceId: handoff.id,
      category: "handoff",
      independentlySupported: false,
      affected: true,
    });
  }

  // 5. Sync acknowledgments from real stored receipts/peer state.
  const syncEffects = computeSyncEffects(engine, plan, input);
  if (
    (plan.kind === "correction" || plan.kind === "revocation" || plan.kind === "forget") &&
    (syncEffects.acknowledgedCopies.length > 0 || syncEffects.unknownOfflineCopies.length > 0)
  ) {
    const scopeToken = slugify(scopeId.replace(/^scope:/u, ""));
    const reliesOn = uniqueSorted([
      plan.targetId,
      ...(plan.oldEvidenceId ? [plan.oldEvidenceId] : []),
      ...(plan.oldBeliefId ? [plan.oldBeliefId] : []),
    ]);
    const peerRows = new Map(
      listImpactSyncPeers(engine, scopeId).map((row) => [row.replicaId, row]),
    );
    for (const copy of [...syncEffects.acknowledgedCopies, ...syncEffects.unknownOfflineCopies]) {
      const peer = peerRows.get(copy.replicaId);
      const id = `copy:${scopeToken}:${copy.replicaId}`;
      const artifact = makeArtifact({
        id,
        kind: "sync_copy",
        scopeId,
        version: peer?.lastVerifiedRevision ?? copy.lastVerifiedRevision ?? plan.revision,
        reliesOn,
        description: copy.status,
      });
      syncCopies.push({
        artifact,
        sourceId: copy.replicaId,
        category: "sync_copy",
        independentlySupported: false,
        affected: true,
      });
    }
  }

  return {
    derivations,
    pageFreshness,
    skillChecks,
    handoffs,
    syncCopies,
    preserved,
    syncEffects,
  };
}

// ---------------------------------------------------------------------------
// Existing sync acknowledgment reads
// ---------------------------------------------------------------------------

function computeSyncEffects(
  engine: CortexEngine,
  plan: InternalPlan,
  input: ImpactPreviewRequest,
): ImpactEffects {
  const scopeId = plan.scopeId;
  const targetIds = uniqueSorted([
    plan.targetId,
    ...plan.directWithdrawn,
    ...(plan.oldEvidenceId ? [plan.oldEvidenceId] : []),
    ...(plan.oldBeliefId ? [plan.oldBeliefId] : []),
  ]);
  const targetTombstoneIds = new Set<string>();
  const targetValueHashes = new Set<string>();
  for (const id of targetIds) {
    try {
      const byTarget = engine.writeGateway.tombstoneForTarget(scopeId, id);
      if (byTarget) {
        targetTombstoneIds.add(byTarget.id);
        targetValueHashes.add(byTarget.valueHash);
      }
    } catch {
      /* legacy handle */
    }
    const evidence = engine.getEvidence(id);
    if (evidence?.content) {
      try {
        const byValue = engine.writeGateway.tombstoneForValue(scopeId, evidence.content);
        if (byValue) {
          targetTombstoneIds.add(byValue.id);
          targetValueHashes.add(byValue.valueHash);
        }
      } catch {
        /* legacy handle */
      }
      targetValueHashes.add(normalizeValueKey(evidence.content));
    }
    const belief = engine.getBelief(id);
    if (belief?.content) {
      try {
        const byValue = engine.writeGateway.tombstoneForValue(scopeId, belief.content);
        if (byValue) {
          targetTombstoneIds.add(byValue.id);
          targetValueHashes.add(byValue.valueHash);
        }
      } catch {
        /* legacy handle */
      }
      targetValueHashes.add(normalizeValueKey(belief.content));
    }
  }
  if (plan.kind === "forget") {
    const evidence = plan.oldEvidenceId ? engine.getEvidence(plan.oldEvidenceId) : undefined;
    if (evidence?.content) targetValueHashes.add(normalizeValueKey(evidence.content));
  }
  let tombstones: Array<{ id: string; value_hash: string; target_id: string | null }> = [];
  try {
    tombstones = engine.writeGateway.all<{ id: string; value_hash: string; target_id: string | null }>(
      "SELECT id, value_hash, target_id FROM tombstones WHERE scope_id = ? ORDER BY seq ASC",
      [scopeId],
    );
  } catch {
    tombstones = [];
  }
  for (const tombstone of tombstones) {
    if (tombstone.target_id && targetIds.includes(tombstone.target_id)) {
      targetTombstoneIds.add(tombstone.id);
      targetValueHashes.add(tombstone.value_hash);
    }
  }

  const storedReceipts = listImpactSyncReceipts(engine, scopeId);
  const matchedReceipts = storedReceipts.filter(
    (receipt) =>
      targetTombstoneIds.has(receipt.tombstoneId) ||
      targetValueHashes.has(receipt.valueHash) ||
      (tombstoneIdMatchesTarget(tombstones, receipt.tombstoneId, targetIds)),
  );
  const allReceiptsByReplica = new Map<string, ImpactSyncReceiptRecord>();
  for (const receipt of matchedReceipts) {
    const existing = allReceiptsByReplica.get(receipt.replicaId);
    if (
      !existing ||
      receipt.appliedAt > existing.appliedAt ||
      (receipt.appliedAt === existing.appliedAt && receipt.seq > existing.seq)
    ) {
      allReceiptsByReplica.set(receipt.replicaId, receipt);
    }
  }

  const peers = listImpactSyncPeers(engine, scopeId);
  const explicitPeerReplicas = new Set<string>();
  const explicitAcknowledged: ImpactSyncEffect[] = [];
  const explicitUnknown: ImpactSyncEffect[] = [];
  for (const raw of [
    ...(Array.isArray(input.acknowledgedCopies) ? input.acknowledgedCopies : []),
  ]) {
    if (!isRecord(raw) || !nonEmpty(raw.replicaId)) continue;
    const replicaId = String(raw.replicaId);
    explicitPeerReplicas.add(replicaId);
    explicitAcknowledged.push({
      replicaId,
      status: "acknowledged",
      receiptId:
        nonEmpty(raw.receiptId)
          ? String(raw.receiptId)
          : `receipt:${replicaId}:${String(raw.tombstoneId ?? plan.revision)}`,
      ...(nonEmpty(raw.tombstoneId) ? { tombstoneId: String(raw.tombstoneId) } : {}),
      ...(typeof raw.seq === "number" ? { seq: Math.trunc(raw.seq) } : {}),
      ...(typeof raw.appliedAt === "number" ? { appliedAt: Math.trunc(raw.appliedAt) } : {}),
      ...(nonEmpty(raw.lastVerifiedRevision)
        ? { lastVerifiedRevision: String(raw.lastVerifiedRevision) }
        : {}),
    });
  }
  for (const raw of [
    ...(Array.isArray(input.unknownOfflineCopies) ? input.unknownOfflineCopies : []),
  ]) {
    if (!isRecord(raw) || !nonEmpty(raw.replicaId)) continue;
    const replicaId = String(raw.replicaId);
    explicitPeerReplicas.add(replicaId);
    explicitUnknown.push({
      replicaId,
      status: "unknown_offline",
      ...(nonEmpty(raw.lastVerifiedRevision)
        ? { lastVerifiedRevision: String(raw.lastVerifiedRevision) }
        : {}),
      ...(typeof raw.lastSeenAt === "number" ? { lastSeenAt: Math.trunc(raw.lastSeenAt) } : {}),
    });
  }
  for (const raw of Array.isArray(input.copies) ? input.copies : []) {
    if (!isRecord(raw) || !nonEmpty(raw.replicaId)) continue;
    const role = raw["role"];
    if (role === "local") continue;
    const replicaId = String(raw.replicaId);
    explicitPeerReplicas.add(replicaId);
    const state = String(raw["state"] ?? raw["status"] ?? "");
    if (state === "acknowledged" || state === "offline" || state === "unknown") {
      if (state === "acknowledged") {
        explicitAcknowledged.push({
          replicaId,
          status: "acknowledged",
          receiptId:
            nonEmpty(raw["receiptId"])
              ? String(raw["receiptId"])
              : `receipt:${replicaId}:${String(raw["acknowledgedRevision"] ?? plan.revision)}`,
          ...(nonEmpty(raw["acknowledgedRevision"])
            ? { lastVerifiedRevision: String(raw["acknowledgedRevision"]) }
            : {}),
        });
      } else {
        explicitUnknown.push({
          replicaId,
          status: "unknown_offline",
          ...(nonEmpty(raw["acknowledgedRevision"])
            ? { lastVerifiedRevision: String(raw["acknowledgedRevision"]) }
            : {}),
        });
      }
    }
  }
  for (const raw of Array.isArray(input.copiedReplicas) ? input.copiedReplicas : []) {
    if (!isRecord(raw) || !nonEmpty(raw.replicaId)) continue;
    explicitPeerReplicas.add(String(raw.replicaId));
  }

  const acknowledged: ImpactSyncEffect[] = [];
  const acknowledgedReplicas = new Set<string>();
  for (const [replicaId, receipt] of [...allReceiptsByReplica.entries()].sort((a, b) =>
    a[0].localeCompare(b[0]),
  )) {
    const peer = peers.find((row) => row.replicaId === replicaId);
    acknowledgedReplicas.add(replicaId);
    acknowledged.push({
      replicaId,
      status: "acknowledged",
      receiptId: receipt.receiptId,
      tombstoneId: receipt.tombstoneId,
      seq: receipt.seq,
      appliedAt: receipt.appliedAt,
      ...(peer?.lastVerifiedRevision ?? plan.revision
        ? { lastVerifiedRevision: peer?.lastVerifiedRevision ?? plan.revision }
        : {}),
    });
  }
  for (const item of explicitAcknowledged) {
    if (acknowledgedReplicas.has(item.replicaId)) continue;
    acknowledgedReplicas.add(item.replicaId);
    acknowledged.push(item);
  }
  const realPeers = peers.filter((row) => !row.fallback && !isLocalReplicaId(engine, row.replicaId));
  const fallbackPeers = peers.filter((row) => row.fallback && !isLocalReplicaId(engine, row.replicaId));
  const chosenPeers = realPeers.length > 0 || acknowledged.length > 0 ? realPeers : fallbackPeers;
  const unknown: ImpactSyncEffect[] = [];
  for (const peer of [...chosenPeers].sort((a, b) => a.replicaId.localeCompare(b.replicaId))) {
    if (acknowledgedReplicas.has(peer.replicaId)) continue;
    unknown.push({
      replicaId: peer.replicaId,
      status: "unknown_offline",
      lastVerifiedRevision: peer.lastVerifiedRevision ?? plan.revision,
      lastSeenAt: peer.lastSeenAt,
    });
  }
  const explicitAckReplicas = new Set(acknowledged.map((copy) => copy.replicaId));
  for (const item of explicitUnknown) {
    if (explicitAckReplicas.has(item.replicaId)) continue;
    if (unknown.some((copy) => copy.replicaId === item.replicaId)) continue;
    unknown.push(item);
  }
  const changedIds =
    Array.isArray(input.changedIds) && input.changedIds.length > 0
      ? uniqueSorted(input.changedIds)
      : plan.kind === "correction" || plan.kind === "revocation"
        ? uniqueSorted([
            ...(plan.replacementEvidenceId ? [plan.replacementEvidenceId] : []),
            ...(plan.replacementBeliefId ? [plan.replacementBeliefId] : []),
            ...(!plan.replacementEvidenceId && !plan.replacementBeliefId ? [plan.targetId] : []),
          ])
        : plan.kind === "forget"
          ? uniqueSorted([
              ...(plan.oldEvidenceId ? [plan.oldEvidenceId] : []),
              ...(plan.oldBeliefId && !plan.oldEvidenceId ? [plan.oldBeliefId] : []),
              ...(!plan.oldEvidenceId && !plan.oldBeliefId ? [plan.targetId] : []),
            ])
          : plan.kind === "archiving"
            ? uniqueSorted([plan.oldEvidenceId ?? plan.targetId])
            : uniqueSorted([
                ...(plan.oldBeliefId ? [plan.oldBeliefId] : []),
                ...(plan.oldEvidenceId ? [plan.oldEvidenceId] : []),
                ...(!plan.oldBeliefId && !plan.oldEvidenceId ? [plan.targetId] : []),
              ]);
  const deletedLocal = plan.kind === "forget" || input.deletedLocal === true;
  return {
    localVerified: {
      changedIds: changedIds.length > 0 ? changedIds : [plan.targetId],
      deletedLocal,
      ...(deletedLocal
        ? { certificate: pickString(input.certificate) ?? DELETION_CERT_SCHEMA_VERSION }
        : {}),
    },
    acknowledgedCopies: acknowledged,
    unknownOfflineCopies: unknown,
    remoteErasureClaimed: false,
    localCertificateScope: "local_store_only",
  };
}

function tombstoneIdMatchesTarget(
  tombstones: Array<{ id: string; target_id: string | null }>,
  tombstoneId: string,
  targetIds: readonly string[],
): boolean {
  const row = tombstones.find((entry) => entry.id === tombstoneId);
  return Boolean(row?.target_id && targetIds.includes(row.target_id));
}

function isLocalReplicaId(engine: CortexEngine, replicaId: string): boolean {
  if (replicaId === "local") return true;
  const principals = engine.listPrincipals();
  return principals.some(
    (principal) =>
      principal.kind === "agent" &&
      (principal.principalId === replicaId || principal.machineId === replicaId),
  );
}

// ---------------------------------------------------------------------------
// Preview assembly + validation
// ---------------------------------------------------------------------------

function sortEntries(entries: ArtifactEntry[]): ImpactArtifact[] {
  const seen = new Set<string>();
  const out: ImpactArtifact[] = [];
  for (const entry of [...entries].sort((a, b) => a.artifact.id.localeCompare(b.artifact.id))) {
    if (seen.has(entry.artifact.id)) continue;
    seen.add(entry.artifact.id);
    out.push(entry.artifact);
  }
  return out;
}

function buildPreviewFromPlan(
  engine: CortexEngine,
  plan: InternalPlan,
  input: ImpactPreviewRequest,
): ImpactPreview {
  const closure = computeCounterfactual(engine, plan.scopeId, plan.directWithdrawn);
  const collected = collectAffectedArtifacts(engine, plan, input, closure);
  const affected = {
    derivations: sortEntries(collected.derivations),
    pageFreshness: sortEntries(collected.pageFreshness),
    skillChecks: sortEntries(collected.skillChecks),
    handoffs: sortEntries(collected.handoffs),
    syncCopies: sortEntries(collected.syncCopies),
  };
  const preserved = sortEntries(collected.preserved).map((artifact) => ({
    ...artifact,
    independentlySupported: true as const,
  }));
  // Wire the p53 pure projection into the real seam. Every artifact carries the
  // support sets already classified by the engine counterfactual rule, and
  // only truly withdrawn transitive edges are supplied, so independent support
  // is never broken by a neighboring correction.
  const p53Sections = [
    ...collected.pageFreshness.map((entry, index) => ({
      pageSlug: entry.category,
      sectionKey: `${entry.artifact.id}:${index}`,
      beliefId: entry.sourceId ?? entry.artifact.id,
      version: 1,
      supportSets: [entry.artifact.reliesOn.length > 0 ? entry.artifact.reliesOn : [entry.artifact.id]],
    })),
    ...collected.derivations.map((entry, index) => ({
      pageSlug: "derivation",
      sectionKey: `${entry.artifact.id}:${index}`,
      beliefId: entry.sourceId ?? entry.artifact.id,
      version: 1,
      supportSets: [entry.artifact.reliesOn.length > 0 ? entry.artifact.reliesOn : [entry.artifact.id]],
    })),
    ...collected.preserved.map((entry, index) => ({
      pageSlug: "preserved",
      sectionKey: `${entry.artifact.id}:${index}`,
      beliefId: entry.sourceId ?? entry.artifact.id,
      version: 1,
      supportSets: [entry.artifact.reliesOn.length > 0 ? entry.artifact.reliesOn : [entry.artifact.id]],
    })),
  ];
  const p53Dependencies = collected.preserved.length >= 0
    ? [...closure.edgesByParent.values()]
        .flat()
        .filter(
          (edge) =>
            closure.withdrawnSet.has(edge.child_id) &&
            !collected.preserved.some((entry) => entry.sourceId === edge.child_id),
        )
        .map((edge) => ({
          id: edge.child_id,
          parents: [edge.parent_id],
        }))
        .slice(0, 256)
    : [];
  const p53Projection = projectImpactPreview({
    scopeId: plan.scopeId,
    revision: plan.revision,
    authorization: {
      principalId: plan.actorId,
      scopeId: plan.scopeId,
      allowed: plan.authorized,
      ...(plan.approval?.payloadHash ? { revision: plan.approval.payloadHash } : {}),
    },
    mutation: {
      id: plan.mutationId,
      kind: plan.kind === "forget" ? "permanent_forget" : plan.kind,
      scopeId: plan.scopeId,
      withdrawnIds: plan.directWithdrawn,
      replacementIds: uniqueSorted([
        ...(plan.replacementEvidenceId ? [plan.replacementEvidenceId] : []),
        ...(plan.replacementBeliefId ? [plan.replacementBeliefId] : []),
      ]),
    },
    dependencies: p53Dependencies,
    sections: p53Sections,
    handoffs: collected.handoffs.map((entry) => ({
      id: entry.artifact.id,
      beliefIds: entry.artifact.reliesOn,
    })),
    copies: [],
  });

  const keys = IMPACT_MUTATION_KEYS[plan.kind];
  const confirmation: ImpactConfirmation = {
    labelKey: keys.labelKey,
    confirmKey: keys.confirmKey,
    descriptionKey: keys.descriptionKey,
    requiresApproval: keys.requiresApproval,
  };
  const authorization: ImpactAuthorization = {
    actorId: plan.actorId,
    scopeId: plan.scopeId,
    role: plan.role,
    authorized: plan.authorized,
  };
  const effects: ImpactEffects = collected.syncEffects;
  const digest = impactDigest({
    scopeId: plan.scopeId,
    revision: plan.revision,
    mutationKind: plan.kind,
    mutationId: plan.mutationId,
    subject: plan.subject,
    setting: plan.setting,
    targetVersion: plan.targetVersion,
    authorization,
    approval: plan.requiresApproval ? (plan.approval ?? null) : null,
    affected,
    preserved,
    effects,
    confirmation,
    p53StateDigest: p53Projection.stateDigest,
  });
  const scopeToken = slugify(plan.scopeId.replace(/^scope:/u, ""));
  const previewId = `preview:${plan.kind}:${scopeToken}:${digest.slice(0, 12)}`;
  return {
    schema: IMPACT_PREVIEW_SCHEMA,
    previewId,
    scopeId: plan.scopeId,
    actorId: plan.actorId,
    producerId: plan.producerId,
    mutationKind: plan.kind,
    mutationId: plan.mutationId,
    subject: plan.subject,
    setting: plan.setting,
    revision: plan.revision,
    digest,
    targetVersion: plan.targetVersion,
    asOfValid: plan.asOfValid,
    asOfRecorded: plan.asOfRecorded,
    readOnly: true,
    authorization,
    ...(plan.requiresApproval && plan.approval ? { approval: plan.approval } : {}),
    affected,
    preserved,
    effects,
    warnings: Array.isArray(input.warnings) ? [...input.warnings] : [],
    confirmation,
    instruction: false,
    targetId: plan.targetId,
  };
}

/** Validate the frozen `cortex/impact-preview@1` wire shape. */
export function validateImpactPreviewWire(value: unknown): string[] {
  const issues: string[] = [];
  if (!isRecord(value)) return ["preview: expected object"];
  const p = value;
  if (p["schema"] !== IMPACT_PREVIEW_SCHEMA) issues.push("preview.schema: expected cortex/impact-preview@1");
  for (const field of [
    "previewId",
    "scopeId",
    "actorId",
    "producerId",
    "mutationId",
    "subject",
    "setting",
    "revision",
    "targetVersion",
  ]) {
    if (!nonEmpty(p[field])) issues.push(`preview.${field}: required nonempty string`);
  }
  const kind = normalizeMutationKind(p["mutationKind"]);
  if (!kind) issues.push("preview.mutationKind: invalid enum");
  if (!nonEmpty(p["digest"]) || !SHA256_HEX.test(String(p["digest"]))) {
    issues.push("preview.digest: expected 64 lowercase hex chars");
  }
  for (const field of ["asOfValid", "asOfRecorded"]) {
    if (typeof p[field] !== "number" || !Number.isInteger(p[field])) {
      issues.push(`preview.${field}: expected UTC ms integer`);
    }
  }
  if (p["readOnly"] !== true) issues.push("preview.readOnly: must be true");
  if (p["instruction"] !== false) issues.push("preview.instruction: must be false");
  const auth = p["authorization"];
  if (!isRecord(auth)) {
    issues.push("preview.authorization: expected object");
  } else {
    if (auth["actorId"] !== p["actorId"]) issues.push("preview.authorization.actorId: mismatch");
    if (auth["scopeId"] !== p["scopeId"]) issues.push("preview.authorization.scopeId: mismatch");
    if (typeof auth["authorized"] !== "boolean") issues.push("preview.authorization.authorized: expected boolean");
    if (!["author", "reviewer", "reader"].includes(String(auth["role"]))) {
      issues.push("preview.authorization.role: invalid");
    }
  }
  if (kind) {
    const keys = IMPACT_MUTATION_KEYS[kind];
    const approval = p["approval"];
    if (keys.requiresApproval) {
      if (!isRecord(approval)) {
        issues.push("preview.approval: required for mutation kind");
      } else {
        if (approval["approverId"] === p["producerId"]) {
          issues.push("preview.approval: producer cannot self-approve");
        }
        if (approval["approverKind"] !== "human" && approval["approverKind"] !== "curator") {
          issues.push("preview.approval.approverKind: expected human or curator");
        }
        if (!nonEmpty(approval["payloadHash"]) || !SHA256_HEX.test(String(approval["payloadHash"]))) {
          issues.push("preview.approval.payloadHash: expected 64 lowercase hex");
        }
        if (!nonEmpty(approval["auditHash"]) || !SHA256_HEX.test(String(approval["auditHash"]))) {
          issues.push("preview.approval.auditHash: expected 64 lowercase hex");
        }
        if (typeof approval["approvedAt"] !== "number" || !Number.isInteger(approval["approvedAt"])) {
          issues.push("preview.approval.approvedAt: expected UTC ms integer");
        } else if (
          typeof p["asOfRecorded"] === "number" &&
          (approval["approvedAt"] as number) > (p["asOfRecorded"] as number)
        ) {
          issues.push("preview.approval: approval recorded after preview clock");
        }
      }
    } else if (approval !== undefined) {
      issues.push("preview.approval: unexpected for mutation kind");
    }
  }
  const validateArtifact = (raw: unknown, path: string): void => {
    if (!isRecord(raw)) {
      issues.push(`${path}: expected object`);
      return;
    }
    for (const field of ["id", "scopeId", "version"]) {
      if (!nonEmpty(raw[field])) issues.push(`${path}.${field}: required string`);
    }
    if (!nonEmpty(raw["digest"]) || !SHA256_HEX.test(String(raw["digest"]))) {
      issues.push(`${path}.digest: expected 64 lowercase hex chars`);
    }
    if (!Array.isArray(raw["reliesOn"])) issues.push(`${path}.reliesOn: expected array`);
    if (raw["kind"] === undefined) issues.push(`${path}.kind: required`);
  };
  const affected = p["affected"];
  if (!isRecord(affected)) {
    issues.push("preview.affected: expected object");
  } else {
    for (const bucket of ["derivations", "pageFreshness", "skillChecks", "handoffs", "syncCopies"]) {
      const list = affected[bucket];
      if (!Array.isArray(list)) {
        issues.push(`preview.affected.${bucket}: expected array`);
        continue;
      }
      list.forEach((entry, index) => validateArtifact(entry, `affected.${bucket}[${index}]`));
    }
  }
  const preserved = p["preserved"];
  if (!Array.isArray(preserved)) {
    issues.push("preview.preserved: expected array");
  } else {
    preserved.forEach((entry, index) => {
      validateArtifact(entry, `preserved[${index}]`);
      if (isRecord(entry) && entry["independentlySupported"] !== true) {
        issues.push(`preserved[${index}].independentlySupported: must be true`);
      }
    });
  }
  const effects = p["effects"];
  if (!isRecord(effects)) {
    issues.push("preview.effects: expected object");
  } else {
    const local = effects["localVerified"];
    if (!isRecord(local)) {
      issues.push("preview.effects.localVerified: expected object");
    } else {
      if (!Array.isArray(local["changedIds"]) || local["changedIds"].length === 0) {
        issues.push("preview.effects.localVerified.changedIds: must be nonempty");
      }
      if (typeof local["deletedLocal"] !== "boolean") {
        issues.push("preview.effects.localVerified.deletedLocal: expected boolean");
      }
    }
    const acknowledged = Array.isArray(effects["acknowledgedCopies"])
      ? effects["acknowledgedCopies"]
      : null;
    const unknown = Array.isArray(effects["unknownOfflineCopies"])
      ? effects["unknownOfflineCopies"]
      : null;
    if (!acknowledged) issues.push("preview.effects.acknowledgedCopies: expected array");
    if (!unknown) issues.push("preview.effects.unknownOfflineCopies: expected array");
    const seenAcked = new Set<string>();
    for (const [label, list, expectedStatus] of [
      ["acknowledgedCopies", acknowledged ?? [], "acknowledged"],
      ["unknownOfflineCopies", unknown ?? [], "unknown_offline"],
    ] as const) {
      for (const [index, copy] of list.entries()) {
        if (!isRecord(copy)) {
          issues.push(`preview.effects.${label}[${index}]: expected object`);
          continue;
        }
        if (!nonEmpty(copy["replicaId"])) {
          issues.push(`preview.effects.${label}[${index}].replicaId: required`);
        }
        if (copy["status"] !== expectedStatus) {
          issues.push(`preview.effects.${label}[${index}].status: expected ${expectedStatus}`);
        }
        if (expectedStatus === "acknowledged") {
          if (!nonEmpty(copy["receiptId"])) {
            issues.push(`preview.effects.${label}[${index}].receiptId: required`);
          }
          if (nonEmpty(copy["replicaId"])) seenAcked.add(String(copy["replicaId"]));
        }
      }
    }
    for (const copy of unknown ?? []) {
      if (isRecord(copy) && nonEmpty(copy["replicaId"]) && seenAcked.has(String(copy["replicaId"]))) {
        issues.push(`preview.effects: replica ${String(copy["replicaId"])} appears in both copy lists`);
      }
    }
    if (effects["remoteErasureClaimed"] !== false) {
      issues.push("preview.effects.remoteErasureClaimed: must be false");
    }
    if (effects["localCertificateScope"] !== "local_store_only") {
      issues.push("preview.effects.localCertificateScope: must be local_store_only");
    }
  }
  if (!Array.isArray(p["warnings"])) issues.push("preview.warnings: expected array");
  const confirmation = p["confirmation"];
  if (!isRecord(confirmation)) {
    issues.push("preview.confirmation: expected object");
  } else if (kind) {
    const expected = IMPACT_MUTATION_KEYS[kind];
    if (confirmation["labelKey"] !== expected.labelKey) {
      issues.push("preview.confirmation.labelKey: mutation-specific label required");
    }
    if (confirmation["confirmKey"] !== expected.confirmKey) {
      issues.push("preview.confirmation.confirmKey: mutation-specific confirm required");
    }
    if (confirmation["descriptionKey"] !== expected.descriptionKey) {
      issues.push("preview.confirmation.descriptionKey: mismatch");
    }
    if (confirmation["requiresApproval"] !== expected.requiresApproval) {
      issues.push("preview.confirmation.requiresApproval: mismatch");
    }
  }
  return issues;
}

const ERROR_DESCRIPTORS: Record<
  string,
  { httpStatus: number; statusKey: string; messageKey: string }
> = {
  "impact.preview_stale": {
    httpStatus: 409,
    statusKey: "status.stale",
    messageKey: "error.impact_preview_stale",
  },
  "impact.preview_forbidden": {
    httpStatus: 403,
    statusKey: "status.forbidden",
    messageKey: "error.impact_preview_forbidden",
  },
  "impact.preview_scope_mismatch": {
    httpStatus: 403,
    statusKey: "status.scopeMismatch",
    messageKey: "error.impact_preview_scope_mismatch",
  },
  "impact.preview_cancelled": {
    httpStatus: 409,
    statusKey: "status.cancelled",
    messageKey: "error.impact_preview_cancelled",
  },
  "impact.preview_already_submitted": {
    httpStatus: 409,
    statusKey: "status.alreadySubmitted",
    messageKey: "error.impact_preview_already_submitted",
  },
  "impact.invalid_request": {
    httpStatus: 400,
    statusKey: "status.stale",
    messageKey: "error.impact_invalid_request",
  },
  "impact.register_unavailable": {
    httpStatus: 503,
    statusKey: "status.stale",
    messageKey: "error.impact_register_unavailable",
  },
  "impact.mutation_unsupported": {
    httpStatus: 400,
    statusKey: "status.stale",
    messageKey: "error.impact_mutation_unsupported",
  },
  "impact.consent_required": {
    httpStatus: 400,
    statusKey: "status.stale",
    messageKey: "error.impact_consent_required",
  },
  "approval.self": {
    httpStatus: 403,
    statusKey: "status.forbidden",
    messageKey: "error.approval_self",
  },
  "approval.hash_mismatch": {
    httpStatus: 403,
    statusKey: "status.forbidden",
    messageKey: "error.approval_hash",
  },
  "approval.late": {
    httpStatus: 403,
    statusKey: "status.forbidden",
    messageKey: "error.impact_preview_forbidden",
  },
};

export function impactErrorDescriptor(code: string): {
  httpStatus: number;
  statusKey: string;
  messageKey: string;
} {
  return (
    ERROR_DESCRIPTORS[code] ?? {
      httpStatus: 422,
      statusKey: "status.stale",
      messageKey: "error.impact_invalid_request",
    }
  );
}

function failureResult(
  session: ImpactSession | undefined,
  code: string,
  details: Record<string, string> = {},
  explicitStatusKey?: string,
): ImpactFailure {
  const descriptor = impactErrorDescriptor(code);
  const statusKey = explicitStatusKey ?? descriptor.statusKey;
  if (session) {
    session.lastRejection = { code, statusKey, details };
  }
  return {
    ok: false,
    wrote: false,
    code,
    httpStatus: descriptor.httpStatus,
    statusKey,
    messageKey: descriptor.messageKey,
    details,
    ...(session ? { session } : {}),
    ...(session ? { previewId: session.preview.previewId } : {}),
  };
}

function previewCurrentRevisionContext(
  engine: CortexEngine,
  input: Record<string, unknown>,
): { currentRevision?: string } {
  try {
    const scope = resolveImpactScope(engine, input as unknown as ImpactPreviewRequest);
    return { currentRevision: scopeRevision(engine, scope.id) };
  } catch {
    return {};
  }
}

export function previewImpactForEngine(
  engine: CortexEngine,
  input: ImpactPreviewRequest = {},
  signer?: PrincipalKeypair,
): ImpactPreview {
  if (!isRecord(input)) throw new CortexError("impact.invalid_request", "preview request must be an object");
  const previewValidation = validateGenericImpactPreviewRequest(
    input,
    previewCurrentRevisionContext(engine, input),
  );
  if (!previewValidation.ok) {
    throw new CortexError(previewValidation.code, previewValidation.message, {
      issues: previewValidation.errors,
      fields: previewValidation.fields,
      ...(previewValidation.reason !== undefined ? { reason: previewValidation.reason } : {}),
    });
  }
  const validatedInput = previewValidation.request as unknown as ImpactPreviewRequest;
  const plan = buildPlan(engine, validatedInput, signer);
  const preview = buildPreviewFromPlan(engine, plan, plan.baseRequest);
  const issues = validateImpactPreviewWire(preview);
  if (issues.length > 0) {
    throw new CortexError("impact.invalid_request", "impact preview failed runtime validation", {
      issues,
    });
  }
  const state = engineState(engine);
  state.sessions.set(preview.previewId, { preview, status: "previewed" });
  state.sessionInputs.set(preview.previewId, plan.baseRequest);
  state.sessionPlans.set(preview.previewId, plan);
  return preview;
}

// ---------------------------------------------------------------------------
// Cancel (zero writes)
// ---------------------------------------------------------------------------

export function cancelImpactPreviewForEngine(
  engine: CortexEngine,
  first: unknown,
  second?: unknown,
  third?: unknown,
): ImpactCancelResult {
  const options: Record<string, unknown> = isRecord(first) ? first : {};
  let preview: ImpactPreview | undefined;
  if (isRecord(first) && typeof first["schema"] === "string") {
    preview = first as unknown as ImpactPreview;
  } else if (isRecord(first) && isRecord(first["preview"])) {
    preview = first["preview"] as unknown as ImpactPreview;
  }
  if (!preview && typeof second === "object" && second !== null && isRecord(second) && isRecord(second["preview"])) {
    preview = second["preview"] as unknown as ImpactPreview;
  }
  const previewId = pickString(
    options["previewId"],
    options["preview_id"],
    preview?.previewId,
    typeof first === "string" ? first : undefined,
  );
  const actorId = pickString(
    options["actorId"],
    options["actor_id"],
    options["actor"],
    isRecord(options["authorization"]) && nonEmpty(options["authorization"]["actorId"])
      ? options["authorization"]["actorId"]
      : undefined,
    typeof second === "string" ? second : isRecord(second) ? second["actorId"] ?? second["actor_id"] : undefined,
  );
  const scopeId = pickString(
    options["scopeId"],
    options["scope"],
    preview?.scopeId,
    typeof third === "string" ? third : undefined,
    typeof second === "object" && second !== null && isRecord(second) ? second["scopeId"] ?? second["scope"] : undefined,
  );
  const state = engineState(engine);
  let session = previewId ? state.sessions.get(previewId) : undefined;
  if (!session && preview) {
    const issues = validateImpactPreviewWire(preview);
    if (issues.length > 0) {
      return failureResult(undefined, "impact.invalid_request", { issues: issues.join("|") });
    }
    session = { preview, status: "previewed" };
    state.sessions.set(preview.previewId, session);
  }
  if (!session) {
    return failureResult(undefined, "impact.invalid_request", { reason: "unknown_preview" });
  }
  if (actorId && actorId !== session.preview.actorId) {
    return failureResult(session, "impact.preview_forbidden", { reason: "actor_mismatch" });
  }
  if (scopeId && scopeId !== session.preview.scopeId) {
    return failureResult(session, "impact.preview_forbidden", { reason: "scope_mismatch" });
  }
  if (session.status === "submitted") {
    return failureResult(session, "impact.preview_already_submitted", {
      reason: "already_submitted",
    });
  }
  session.status = "cancelled";
  session.lastRejection = undefined;
  return {
    ok: true,
    wrote: false,
    statusKey: "status.cancelled",
    session: { ...session },
    previewId: session.preview.previewId,
  };
}

// ---------------------------------------------------------------------------
// Transactional submit guard + governed commit
// ---------------------------------------------------------------------------

class ImpactRejectSignal extends Error {
  constructor(readonly failure: ImpactFailure) {
    super(failure.code);
  }
}

interface ApprovalContext {
  approval: ImpactApproval;
  approverKeypair?: PrincipalKeypair;
  existingAudit: boolean;
  approverFromAudit?: string;
}

function reconstructInputFromPreview(
  preview: ImpactPreview,
  sessionInput: ImpactPreviewRequest | undefined,
  sessionPlan: InternalPlan | undefined,
): ImpactPreviewRequest {
  if (sessionInput) {
    const base: ImpactPreviewRequest = {
      ...sessionInput,
      scopeId: preview.scopeId,
      mutationKind: preview.mutationKind,
      targetId: sessionPlan?.targetId ?? preview.targetId ?? sessionInput.targetId,
      subject: preview.subject,
      setting: preview.setting,
      actorId: preview.actorId,
      producerId: preview.producerId,
      asOfValid: preview.asOfValid,
      asOfRecorded: preview.asOfRecorded,
      ...(sessionPlan?.replacementEvidenceId
        ? { replacementEvidenceId: sessionPlan.replacementEvidenceId }
        : {}),
      ...(sessionPlan?.replacementBeliefId
        ? { replacementBeliefId: sessionPlan.replacementBeliefId }
        : {}),
    };
    base.revision = preview.revision;
    delete base.targetVersion;
    if (preview.approval) {
      base.approval = preview.approval;
      base.approved = true;
    } else {
      delete base.approval;
    }
    return base;
  }
  const changedIds = preview.effects.localVerified.changedIds;
  const replacementEvidenceId =
    sessionPlan?.replacementEvidenceId ??
    changedIds.find((id) => id.startsWith("ev"));
  const replacementBeliefId =
    sessionPlan?.replacementBeliefId ??
    changedIds.find((id) => id.startsWith("bl_") || id.startsWith("belief:"));
  return {
    scopeId: preview.scopeId,
    mutationKind: preview.mutationKind,
    targetId: preview.targetId ?? preview.targetVersion.split("@")[0],
    subject: preview.subject,
    setting: preview.setting,
    actorId: preview.actorId,
    producerId: preview.producerId,
    revision: preview.revision,
    asOfValid: preview.asOfValid,
    asOfRecorded: preview.asOfRecorded,
    ...(replacementEvidenceId ? { replacementEvidenceId } : {}),
    ...(replacementBeliefId ? { replacementBeliefId } : {}),
    ...(preview.approval ? { approval: preview.approval, approved: true } : {}),
  };
}

function resolveApproverKeypair(
  engine: CortexEngine,
  request: ImpactConfirmRequest,
  approval: ImpactApproval,
  producerId: string,
): PrincipalKeypair | undefined {
  const state = engineState(engine);
  const candidateObjects: Array<PrincipalKeypair | undefined> = [
    request.approverSigner,
    request.curatorSigner,
    request.reviewerSigner,
    isRecord(request.approval) && isRecord(request.approval["signer"])
      ? (request.approval["signer"] as unknown as PrincipalKeypair)
      : undefined,
    request.signer && (request.signer.kind === "human" || request.signer.kind === "curator")
      ? request.signer
      : undefined,
    state.curatorSigner,
  ];
  const fromRequest = candidateObjects.find(
    (key): key is PrincipalKeypair =>
      Boolean(
        key &&
          key.privateKeyPem &&
          (key.kind === "human" || key.kind === "curator") &&
          key.principalId !== producerId,
      ),
  );
  if (fromRequest) {
    if (fromRequest.principalId === approval.approverId) return fromRequest;
    if (approval.approverId === "curator:pending" || approval.approverId.startsWith("curator:")) {
      const registered = engine.getPrincipal(approval.approverId);
      if (!registered || !registered.privateKeyPem) return fromRequest;
      if (!registered.privateKeyPem) return fromRequest;
    }
  }
  const registered = engine.getPrincipal(approval.approverId);
  if (
    registered &&
    registered.privateKeyPem &&
    (registered.kind === "human" || registered.kind === "curator") &&
    registered.principalId !== producerId
  ) {
    return registered;
  }
  if (fromRequest) return fromRequest;
  const principals = engine.listPrincipals();
  return principals.find(
    (row) =>
      row.privateKeyPem &&
      (row.kind === "human" || row.kind === "curator") &&
      row.principalId !== producerId,
  );
}

function verifySignedApprovalEntry(
  engine: CortexEngine,
  scopeId: string,
  approval: ImpactApproval,
  expectedHashes: readonly string[],
  producerId: string,
): { entry?: ReturnType<CortexEngine["listAuditEntries"]>[number]; signer?: PrincipalRecord } {
  let entries: ReturnType<CortexEngine["listAuditEntries"]> = [];
  try {
    entries = engine.listAuditEntries(scopeId);
  } catch {
    entries = [];
  }
  const allowed = new Set([approval.payloadHash, ...expectedHashes]);
  const candidates = entries
    .filter((entry) => entry.entryType === "belief.approve")
    .filter((entry) => {
      const signer = engine.getPrincipal(entry.signedBy);
      if (!signer || (signer.kind !== "human" && signer.kind !== "curator")) return false;
      if (entry.signedBy === producerId || entry.signedBy === approval.approverId) {
        if (entry.signedBy === producerId) return false;
      }
      if (!allowed.has(entry.payloadHash)) return false;
      if (
        approval.approverId !== "curator:pending" &&
        entry.signedBy !== approval.approverId &&
        entry.entryHash !== approval.auditHash
      ) {
        return false;
      }
      try {
        return verifySignature(entry.entryHash, entry.signature, signer.publicKeyPem);
      } catch {
        return false;
      }
    })
    .sort((a, b) => b.seq - a.seq);
  const exact = candidates.find((entry) => entry.entryHash === approval.auditHash);
  const chosen = exact ?? candidates[0];
  if (!chosen) return {};
  const signer = engine.getPrincipal(chosen.signedBy);
  return { entry: chosen, ...(signer ? { signer } : {}) };
}

function checkApprovalAtSubmit(
  engine: CortexEngine,
  preview: ImpactPreview,
  request: ImpactConfirmRequest,
  plan: InternalPlan | undefined,
): { ok: true; context: ApprovalContext } | ImpactFailure {
  if (!preview.confirmation.requiresApproval) return {
    ok: true,
    context: {
      approval: {
        scopeId: preview.scopeId,
        approverId: "none",
        approverKind: "curator",
        payloadHash: preview.digest,
        auditHash: preview.digest,
        approvedAt: preview.asOfRecorded,
      },
      existingAudit: false,
    },
  };
  if (!preview.approval) {
    return failureResult(undefined, "approval.hash_mismatch", { reason: "approval_missing" });
  }
  if (
    request.authorization?.approvalPayloadHash !== undefined &&
    request.authorization.approvalPayloadHash !== preview.approval.payloadHash
  ) {
    return failureResult(undefined, "impact.preview_forbidden", { reason: "approval_changed" });
  }
  if (
    request.authorization?.approvalAuditHash !== undefined &&
    request.authorization.approvalAuditHash !== preview.approval.auditHash
  ) {
    return failureResult(undefined, "impact.preview_forbidden", { reason: "approval_changed" });
  }
  const requestedApproval = isRecord(request.approval)
    ? (request.approval as Partial<ImpactApproval> & Record<string, unknown>)
    : undefined;
  const expectedHashes = plan?.expectedApprovalPayloadHashes ?? [];
  const previewApprovalPending =
    plan?.approvalFromAudit === false && plan?.approvalPending === true;
  const previewHadExplicitRequestApproval =
    isRecord(plan?.baseRequest.approval) || plan?.baseRequest.approved === true;
  let adoptedApproval: ImpactApproval | undefined;
  if (requestedApproval) {
    const requestedPayload = pickString(
      requestedApproval.payloadHash,
      requestedApproval.payload_hash,
    );
    const requestedAudit = pickString(requestedApproval.auditHash, requestedApproval.audit_hash);
    const requestedApprover = pickString(
      requestedApproval.approverId,
      requestedApproval.approvedBy,
    );
    if (
      requestedPayload !== undefined &&
      requestedPayload !== preview.approval.payloadHash
    ) {
      if (
        !previewHadExplicitRequestApproval &&
        previewApprovalPending &&
        (expectedHashes.includes(requestedPayload) ||
          requestedPayload === preview.approval.payloadHash)
      ) {
        adoptedApproval = {
          ...preview.approval,
          payloadHash: requestedPayload,
          ...(requestedApprover ? { approverId: requestedApprover } : {}),
          ...(requestedAudit ? { auditHash: requestedAudit } : {}),
        };
      } else {
        return failureResult(undefined, "impact.preview_forbidden", {
          reason: "approval_changed",
        });
      }
    } else if (
      requestedApprover !== undefined &&
      requestedApprover !== preview.approval.approverId &&
      !(
        !previewHadExplicitRequestApproval &&
        previewApprovalPending &&
        preview.approval.approverId.startsWith("curator:")
      )
    ) {
      return failureResult(undefined, "impact.preview_forbidden", { reason: "approval_changed" });
    } else if (
      requestedAudit !== undefined &&
      requestedAudit !== preview.approval.auditHash &&
      plan?.approvalFromAudit === true
    ) {
      return failureResult(undefined, "impact.preview_forbidden", { reason: "approval_changed" });
    } else if (adoptedApproval === undefined && previewApprovalPending && requestedAudit && requestedAudit !== preview.approval.auditHash) {
      adoptedApproval = {
        ...preview.approval,
        auditHash: requestedAudit,
        ...(requestedApprover ? { approverId: requestedApprover } : {}),
      };
    }
  }
  let approval: ImpactApproval = adoptedApproval ?? preview.approval;
  if (!SHA256_HEX.test(approval.payloadHash)) {
    return failureResult(undefined, "approval.hash_mismatch", { reason: "payload_hash_invalid" });
  }
  if (!SHA256_HEX.test(approval.auditHash)) {
    return failureResult(undefined, "approval.hash_mismatch", { reason: "audit_hash_invalid" });
  }
  if (approval.approverId === preview.producerId) {
    return failureResult(undefined, "approval.self", { reason: "producer_self_approval" });
  }
  if (approval.approverKind !== "human" && approval.approverKind !== "curator") {
    return failureResult(undefined, "approval.self", { reason: "approver_kind" });
  }
  if (!Number.isInteger(approval.approvedAt) || approval.approvedAt > preview.asOfRecorded) {
    return failureResult(undefined, "approval.late", { reason: "approval_after_clock" });
  }
  const signerCandidate =
    request.approverSigner ??
    request.curatorSigner ??
    request.reviewerSigner ??
    (isRecord(request.approval) && isRecord(request.approval["signer"])
      ? (request.approval["signer"] as unknown as PrincipalKeypair)
      : undefined) ??
    engineState(engine).curatorSigner;
  const registeredApprover = engine.getPrincipal(approval.approverId);
  const usedRegistered = registeredApprover ?? (signerCandidate?.principalId === approval.approverId ? signerCandidate : undefined);
  const auditMatch = verifySignedApprovalEntry(
    engine,
    preview.scopeId,
    approval,
    expectedHashes,
    preview.producerId,
  );
  if (usedRegistered && (usedRegistered.kind !== "human" && usedRegistered.kind !== "curator")) {
    return failureResult(undefined, "approval.self", { reason: "approver_not_human_or_curator" });
  }
  if (auditMatch.entry && auditMatch.signer) {
    const effectiveApproval: ImpactApproval = {
      ...approval,
      approverId: auditMatch.entry.signedBy,
      approverKind: auditMatch.signer.kind === "human" ? "human" : "curator",
      payloadHash: auditMatch.entry.payloadHash,
      auditHash: auditMatch.entry.entryHash,
      approvedAt: auditMatch.entry.createdAt,
    };
    if (effectiveApproval.approverId === preview.producerId) {
      return failureResult(undefined, "approval.self", { reason: "producer_self_approval" });
    }
    if (effectiveApproval.approvedAt > preview.asOfRecorded) {
      return failureResult(undefined, "approval.late", { reason: "approval_after_clock" });
    }
    return {
      ok: true,
      context: {
        approval: effectiveApproval,
        ...(resolveApproverKeypair(engine, request, effectiveApproval, preview.producerId)
          ? {
              approverKeypair: resolveApproverKeypair(
                engine,
                request,
                effectiveApproval,
                preview.producerId,
              ),
            }
          : {}),
        existingAudit: true,
        approverFromAudit: effectiveApproval.approverId,
      },
    };
  }
  // A bare UI `approved: true` field without a real signed approval (audit
  // entry or governed signer path) fails closed; never accept UI authority.
  if (
    request.approved === true &&
    !isRecord(request.approval) &&
    !nonEmpty(request.authorization?.approvalAuditHash) &&
    !auditMatch.entry
  ) {
    return failureResult(undefined, "impact.preview_forbidden", {
      reason: "ui_approval_not_signed",
    });
  }
  // No signed audit yet: adopt/require a real human or curator signer and
  // sign the governed `belief.approve` during the commit transaction.
  let approverKeypair = resolveApproverKeypair(engine, request, approval, preview.producerId);
  if (
    approverKeypair &&
    approverKeypair.principalId !== approval.approverId &&
    previewApprovalPending &&
    !previewHadExplicitRequestApproval &&
    approval.approverId.startsWith("curator:")
  ) {
    approval = {
      ...approval,
      approverId: approverKeypair.principalId,
      approverKind: approverKeypair.kind === "human" ? "human" : "curator",
      approvedAt: Math.min(approval.approvedAt, preview.asOfRecorded),
    };
  }
  if (!approverKeypair) {
    return failureResult(undefined, "impact.preview_forbidden", {
      reason: "approval_signer_required",
    });
  }
  if (approverKeypair.principalId !== approval.approverId) {
    return failureResult(undefined, "impact.preview_forbidden", { reason: "approver_changed" });
  }
  if (approverKeypair.kind !== "human" && approverKeypair.kind !== "curator") {
    return failureResult(undefined, "approval.self", { reason: "approver_not_human_or_curator" });
  }
  if (approverKeypair.principalId === preview.producerId) {
    return failureResult(undefined, "approval.self", { reason: "producer_self_approval" });
  }
  const allowedHashes = new Set([
    approval.payloadHash,
    preview.approval?.payloadHash ?? "",
    ...expectedHashes,
  ]);
  if (!allowedHashes.has(approval.payloadHash)) {
    return failureResult(undefined, "approval.hash_mismatch", { reason: "payload_hash_mismatch" });
  }
  return {
    ok: true,
    context: {
      approval,
      approverKeypair,
      existingAudit: false,
    },
  };
}

function precheckAuthorization(
  engine: CortexEngine,
  preview: ImpactPreview,
  request: ImpactConfirmRequest,
  signer: PrincipalKeypair | undefined,
  plan: InternalPlan | undefined,
): { ok: true; approvalContext: ApprovalContext; rolloutAdopted?: ImpactApproval } | ImpactFailure {
  const currentScope = pickString(
    request.scopeId,
    request.scope,
    request.authorization?.scopeId,
  );
  if (currentScope !== undefined && currentScope !== preview.scopeId) {
    return failureResult(undefined, "impact.preview_scope_mismatch", { reason: "scope_changed" });
  }
  if (request.authorization?.scopeId && request.authorization.scopeId !== preview.scopeId) {
    return failureResult(undefined, "impact.preview_scope_mismatch", { reason: "scope_changed" });
  }
  const explicitActor = pickString(
    request.actorId,
    request.actor_id,
    request.actor,
    request.authorization?.actorId,
  );
  const currentActor = explicitActor ?? signer?.principalId ?? preview.actorId;
  if (currentActor !== preview.actorId) {
    return failureResult(undefined, "impact.preview_forbidden", { reason: "actor_changed" });
  }
  if (request.authorization?.authorized === false || request.authorized === false) {
    return failureResult(undefined, "impact.preview_forbidden", { reason: "unauthorized" });
  }
  if ((request as Record<string, unknown>)["revoked"] === true || request.authorization?.["revoked"] === true) {
    return failureResult(undefined, "impact.preview_forbidden", { reason: "permission_revoked" });
  }
  if (preview.authorization.authorized !== true) {
    return failureResult(undefined, "impact.preview_forbidden", { reason: "unauthorized_preview" });
  }
  const explicitRole = pickString(request.role, request.actorRole, request.authorization?.role);
  if (explicitRole && explicitRole !== preview.authorization.role) {
    return failureResult(undefined, "impact.preview_forbidden", { reason: "role_changed" });
  }
  const registered = engine.getPrincipal(currentActor);
  if (!registered) {
    const explicitAllowed =
      request.authorization?.authorized === true || request.authorized === true;
    if (!explicitAllowed && currentActor !== preview.actorId) {
      return failureResult(undefined, "impact.preview_forbidden", { reason: "actor_unregistered" });
    }
  }
  const approval = checkApprovalAtSubmit(engine, preview, request, plan);
  if (!approval.ok) return { ...approval, session: undefined };
  return { ok: true, approvalContext: approval.context };
}

function rejectInside(failure: ImpactFailure): never {
  throw new ImpactRejectSignal(failure);
}

function staleFailureCode(
  preview: ImpactPreview,
  current: ImpactPreview,
  request: ImpactConfirmRequest,
  previousActualRevision?: string,
  currentActualRevision?: string,
): { code: string; details: Record<string, string> } | undefined {
  const submit = isRecord(request.submit) ? request.submit : {};
  const expectedRevision = pickString(
    request.expectedRevision,
    submit["expectedRevision"],
    request.revision,
  );
  const expectedDigest = pickString(
    request.expectedDigest,
    submit["expectedDigest"],
    request.digest,
  );
  const revisionChanged = previousActualRevision !== undefined && currentActualRevision !== undefined
    ? previousActualRevision !== currentActualRevision
    : current.revision !== preview.revision;
  const expectedRevisionMismatch =
    expectedRevision !== undefined &&
    expectedRevision !== preview.revision &&
    expectedRevision !== previousActualRevision;
  if (expectedRevisionMismatch || revisionChanged) {
    return { code: "impact.preview_stale", details: { reason: "revision_changed" } };
  }
  if (
    current.digest !== preview.digest ||
    (expectedDigest !== undefined && expectedDigest !== preview.digest)
  ) {
    return { code: "impact.preview_stale", details: { reason: "digest_changed" } };
  }
  if (current.targetVersion !== preview.targetVersion) {
    return { code: "impact.preview_stale", details: { reason: "affected_version_changed" } };
  }
  return undefined;
}

// ---------------------------------------------------------------------------
// Governed write helpers (synchronous inside the submit transaction)
// ---------------------------------------------------------------------------

function insertImpactEvidenceSync(
  engine: CortexEngine,
  signer: PrincipalKeypair,
  input: {
    scopeId: string;
    evidenceId: string;
    content: string;
    sourceClass: string;
    metadata?: Record<string, unknown>;
    validAt?: number;
    cryptoShred?: boolean;
  },
  now: number,
): EvidenceRecord {
  const existing = engine.getEvidence(input.evidenceId);
  if (existing) return existing;
  const content = input.content;
  const contentHash = sha256Hex(content);
  const cryptoShred = input.cryptoShred ?? true;
  const metadata: Record<string, unknown> = {
    ...(input.metadata ?? {}),
    contentBytes: encodeUtf8(content).length,
  };
  const encrypted = cryptoShred
    ? encryptPayload(JSON.stringify({ content, metadata }))
    : undefined;
  const keyId = encrypted
    ? `aes256gcm:${sha256Hex(encrypted.keyHex).slice(0, 16)}`
    : undefined;
  const integrity = signer.kind === "human" ? "verified_internal" : "agent_derived";
  const record: EvidenceRecord = {
    id: input.evidenceId,
    scopeId: input.scopeId,
    content: cryptoShred ? null : content,
    contentHash,
    sourceClass: input.sourceClass,
    recordedBy: signer.principalId,
    assertedBy: signer.principalId,
    retrievedAt: now,
    ...(input.validAt !== undefined ? { validAt: input.validAt } : {}),
    recordedAt: now,
    status: "active",
    integrity,
    embedderId: engine.embedder.id,
    dim: engine.embedder.dim,
    cryptoShred,
    ...(keyId ? { keyId } : {}),
    signature: "",
    seq: 0,
    metadata,
  };
  record.signature = signPayload(
    canonicalize(evidenceSigningBodyLocal(record)),
    signer.privateKeyPem,
  );
  const seq = engine.writeGateway.transaction(() => {
    const nextSeq = engine.writeGateway.nextSeq("evidence", input.scopeId);
    record.seq = nextSeq;
    engine.writeGateway.insertEvidence(record, content, !cryptoShred);
    if (encrypted && keyId) {
      engine.writeGateway.run(
        `INSERT INTO encryption_keys
         (key_id, scope_id, evidence_id, key_hex, ciphertext_b64, iv_b64, tag_b64, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          keyId,
          input.scopeId,
          input.evidenceId,
          encrypted.keyHex,
          encrypted.ciphertextB64,
          encrypted.ivB64,
          encrypted.tagB64,
          now,
        ],
      );
    }
    engine.writeGateway.appendAudit(signer, {
      scopeId: input.scopeId,
      entryType: "evidence.record",
      targetId: input.evidenceId,
      payloadHash: contentHash,
    });
    engine.writeGateway.setReplicaHead(input.scopeId, nextSeq, now);
    return nextSeq;
  });
  record.seq = seq;
  return { ...record, content };
}

function insertImpactBeliefSync(
  engine: CortexEngine,
  signer: PrincipalKeypair,
  input: {
    scopeId: string;
    beliefId: string;
    kind: BeliefKind;
    claimKey: string;
    content: string;
    derivedFrom: string[];
    validAt: number;
    invalidAt?: number;
    metadata?: Record<string, unknown>;
    quotes?: string[];
    integrity?: string;
    standing?: "accepted" | "proposed" | "corroborated";
  },
  now: number,
): BeliefRecord {
  const existing = engine.getBelief(input.beliefId);
  if (existing) return existing;
  const parentEvidence = input.derivedFrom
    .map((id) => engine.getEvidence(id))
    .filter((row): row is EvidenceRecord => Boolean(row));
  const integrity = (input.integrity ??
    lowestIntegrity(parentEvidence.map((row) => row.integrity))) as EvidenceRecord["integrity"];
  const payloadHash = beliefPayloadHashLocal({
    scopeId: input.scopeId,
    kind: input.kind,
    claimKey: input.claimKey,
    content: input.content,
    derivedFrom: input.derivedFrom,
    validAt: input.validAt,
    ...(input.invalidAt !== undefined ? { invalidAt: input.invalidAt } : {}),
    integrity,
  });
  const principal = engine.getPrincipal(signer.principalId);
  const metadata: Record<string, unknown> = {
    ...(input.metadata ?? {}),
    ...(input.quotes && input.quotes.length > 0 ? { quotes: input.quotes } : {}),
  };
  const belief: BeliefRecord = {
    id: input.beliefId,
    scopeId: input.scopeId,
    kind: input.kind,
    claimKey: input.claimKey,
    content: input.content,
    contentHash: sha256Hex(input.content),
    normalizedContent: normalizeValueText(input.content),
    normalizedClaim: normalizeValueText(input.claimKey),
    integrity,
    standing: input.standing ?? (signer.kind === "agent" ? "proposed" : "accepted"),
    authorPrincipalId: signer.principalId,
    ownerPrincipalId: principal?.ownerPrincipalId ?? signer.ownerPrincipalId ?? signer.principalId,
    validAt: input.validAt,
    ...(input.invalidAt !== undefined ? { invalidAt: input.invalidAt } : {}),
    recordedAt: now,
    payloadHash,
    signature: signPayload(payloadHash, signer.privateKeyPem),
    seq: 0,
    ...(Object.keys(metadata).length > 0 ? { metadata } : {}),
  };
  const seq = engine.writeGateway.transaction(() => {
    const nextSeq = engine.writeGateway.nextSeq("beliefs", input.scopeId);
    belief.seq = nextSeq;
    engine.writeGateway.insertBelief(belief);
    engine.writeGateway.run("UPDATE beliefs SET signed_integrity = ? WHERE id = ?", [
      integrity,
      input.beliefId,
    ]);
    for (const parentId of uniqueSorted(input.derivedFrom)) {
      const evidenceExists = Boolean(engine.getEvidence(parentId));
      engine.writeGateway.insertDerivation({
        childId: input.beliefId,
        parentType: evidenceExists ? "evidence" : "belief",
        parentId,
        edgeStrength: "strict",
        scopeId: input.scopeId,
        createdAt: now,
      });
    }
    engine.writeGateway.appendAudit(signer, {
      scopeId: input.scopeId,
      entryType: "belief.assert",
      targetId: input.beliefId,
      payloadHash,
      metadata: {
        operation: "add",
        claimKey: input.claimKey,
      },
    });
    engine.writeGateway.setReplicaHead(input.scopeId, nextSeq, now);
    return nextSeq;
  });
  belief.seq = seq;
  return belief;
}

function ensurePrincipalForWrite(engine: CortexEngine, signer: PrincipalKeypair): void {
  const stored = engine.getPrincipal(signer.principalId);
  if (stored) return;
  engine.registerPrincipal(signer);
}

function persistStaleArtifacts(
  engine: CortexEngine,
  plan: InternalPlan,
  entries: readonly ArtifactEntry[],
  now: number,
): void {
  const seen = new Set<string>();
  for (const entry of entries) {
    if (entry.independentlySupported) continue;
    const artifact = entry.artifact;
    if (seen.has(artifact.id)) continue;
    seen.add(artifact.id);
    try {
      engine.writeGateway.run(
        `INSERT INTO impact_stale_artifacts
           (scope_id, artifact_id, source_id, kind, version, digest, relies_on_json,
            independently_supported, text, stale_reason, stale_since_revision, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?, 'stale_pending_repair', ?, ?)
         ON CONFLICT(scope_id, artifact_id) DO UPDATE SET
           source_id = COALESCE(excluded.source_id, impact_stale_artifacts.source_id),
           kind = excluded.kind,
           version = excluded.version,
           digest = excluded.digest,
           relies_on_json = excluded.relies_on_json,
           independently_supported = 0,
           text = COALESCE(excluded.text, impact_stale_artifacts.text),
           stale_reason = 'stale_pending_repair',
           stale_since_revision = excluded.stale_since_revision,
           updated_at = excluded.updated_at`,
        [
          plan.scopeId,
          artifact.id,
          entry.sourceId ?? null,
          artifact.kind,
          artifact.version,
          artifact.digest,
          JSON.stringify(artifact.reliesOn),
          entry.text ?? null,
          plan.revision,
          now,
        ],
      );
    } catch {
      /* additive table on a legacy handle */
    }
  }
  try {
    engine.writeGateway.run(
      `INSERT INTO impact_commits
         (scope_id, revision, mutation_kind, mutation_id, subject, setting, target_id, withdrawn_ids_json, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(scope_id) DO UPDATE SET
         revision = excluded.revision,
         mutation_kind = excluded.mutation_kind,
         mutation_id = excluded.mutation_id,
         subject = excluded.subject,
         setting = excluded.setting,
         target_id = excluded.target_id,
         withdrawn_ids_json = excluded.withdrawn_ids_json,
         updated_at = excluded.updated_at`,
      [
        plan.scopeId,
        scopeRevision(engine, plan.scopeId),
        plan.kind,
        plan.mutationId,
        plan.subject,
        plan.setting,
        plan.targetId,
        JSON.stringify(plan.effectiveWithdrawn),
        now,
      ],
    );
  } catch {
    /* additive */
  }
}

function resolveAuthorSigner(
  engine: CortexEngine,
  plan: InternalPlan,
  request: ImpactConfirmRequest,
  signer: PrincipalKeypair | undefined,
  approverId: string,
): PrincipalKeypair {
  const candidates: Array<PrincipalKeypair | PrincipalRecord | undefined> = [
    request.authorSigner,
    request.signer && request.signer.principalId === plan.producerId ? request.signer : undefined,
    engine.getPrincipal(plan.producerId),
    signer && signer.principalId === plan.producerId ? signer : undefined,
    signer,
    engine.listPrincipals().find((row) => row.kind === "agent" && row.principalId !== approverId),
    engine.listPrincipals().find((row) => row.principalId !== approverId),
  ];
  for (const candidate of candidates) {
    if (candidate && candidate.privateKeyPem && candidate.principalId !== approverId) {
      return candidate;
    }
  }
  const fallback = signer ?? engine.listPrincipals().find((row) => row.principalId !== approverId);
  if (!fallback) throw new CortexError("principal.not_registered", "no producer signer available");
  return fallback;
}

function commitMutationSync(
  engine: CortexEngine,
  plan: InternalPlan,
  preview: ImpactPreview,
  approvalContext: ApprovalContext,
  request: ImpactConfirmRequest,
  signer: PrincipalKeypair | undefined,
  now: number,
  baseInput: ImpactPreviewRequest,
): unknown {
  const scopeId = plan.scopeId;
  const authorSigner = resolveAuthorSigner(
    engine,
    plan,
    request,
    signer,
    approvalContext.approval.approverId,
  );
  ensurePrincipalForWrite(engine, authorSigner);
  if (approvalContext.approverKeypair) {
    ensurePrincipalForWrite(engine, approvalContext.approverKeypair);
  }
  const closure = computeCounterfactual(engine, scopeId, plan.directWithdrawn);
  const preArtifacts = collectAffectedArtifacts(engine, plan, baseInput, closure);
  const staleEntries: ArtifactEntry[] = [
    ...preArtifacts.derivations,
    ...preArtifacts.pageFreshness,
    ...preArtifacts.skillChecks,
    ...preArtifacts.handoffs,
    ...preArtifacts.syncCopies,
  ].filter((entry) => !entry.independentlySupported);

  let commitResult: Record<string, unknown> = {};
  if (plan.kind === "correction") {
    const replacementEvidenceId = plan.replacementEvidenceId as string;
    const replacementBeliefId = plan.replacementBeliefId as string;
    const evidenceContent = plan.replacementEvidenceContent ?? "";
    const validAt = plan.replacementValidAt ?? preview.asOfValid;
    const evidence = insertImpactEvidenceSync(
      engine,
      authorSigner,
      {
        scopeId,
        evidenceId: replacementEvidenceId,
        content: evidenceContent,
        sourceClass: plan.replacementRole === "revoke" ? "revoke" : "grant",
        validAt,
        cryptoShred: request.cryptoShred ?? false,
        metadata: {
          role: plan.replacementRole ?? "grant",
          subject: plan.subject,
          setting: plan.setting,
          ...(plan.replacementTarget ? { target: plan.replacementTarget } : {}),
          ...(plan.oldBeliefRef ? { supersedes: plan.oldBeliefRef } : {}),
          impactMutation: plan.mutationId,
        },
      },
      now,
    );
    // Audit order: evidence.record -> belief.retract (old) -> belief.assert -> belief.approve.
    const oldBeliefs: BeliefRecord[] = [];
    const primaryOld =
      (plan.oldBeliefId ? engine.getBelief(plan.oldBeliefId) : undefined) ??
      findDecisionBelief(engine, scopeId, plan.targetId, plan.subject, plan.setting, ["grant"]);
    if (primaryOld) oldBeliefs.push(primaryOld);
    for (const candidate of engine.listBeliefs(scopeId)) {
      if (!oldBeliefs.some((row) => row.id === candidate.id)) {
        const sameGrant =
          candidate.kind !== "summary" &&
          candidate.kind !== "community" &&
          candidate.id !== replacementBeliefId &&
          parseDecisionStatement(candidate)?.role === "grant" &&
          decisionField(candidate, "subject") === plan.subject &&
          decisionField(candidate, "setting") === plan.setting;
        if (sameGrant) oldBeliefs.push(candidate);
      }
    }
    const scopeRecord = engine.getScope(scopeId);
    const usesResolutionRegister =
      (scopeRecord?.resolutionRegisters?.length ?? 0) > 0 ||
      (scopeRecord?.resolutionPolicies?.length ?? 0) > 0;
    let auditedRetract = false;
    for (const old of oldBeliefs) {
      if (old.id === replacementBeliefId) continue;
      if (!usesResolutionRegister) {
        engine.writeGateway.updateBelief(old.id, {
          standing: "superseded",
          invalidAt: validAt,
          expiredAt: now,
          supersededBy: replacementBeliefId,
        });
      } else {
        // With a configured register, leave the signed old row untouched (its
        // own signed temporal boundary stays verifiable) and let the explicit
        // replacement grant target its reference from the correction instant.
        engine.writeGateway.run("UPDATE beliefs SET superseded_by = ? WHERE id = ?", [
          replacementBeliefId,
          old.id,
        ]);
      }
      if (!auditedRetract) {
        engine.writeGateway.appendAudit(authorSigner, {
          scopeId,
          entryType: "belief.retract",
          targetId: old.id,
          payloadHash: old.payloadHash,
          metadata: { reason: "superseded", supersededBy: replacementBeliefId },
        });
        auditedRetract = true;
      }
    }
    if (plan.oldEvidenceId && plan.oldEvidenceId !== replacementEvidenceId) {
      const oldEvidence = engine.getEvidence(plan.oldEvidenceId);
      if (oldEvidence && oldEvidence.status === "active") {
        // Park the replaced source (still recoverable, not a tombstone) so the
        // register's recorded history does not look partially synced.
        engine.writeGateway.setEvidenceArchived(oldEvidence.id);
        engine.writeGateway.deleteEvidenceFts(oldEvidence.id);
        engine.writeGateway.deleteVector(oldEvidence.id);
        engine.writeGateway.deleteAutoEntityLinksForOwner(oldEvidence.id);
      }
    }
    const integrity = authorSigner.kind === "human" ? "verified_internal" : "agent_derived";
    const replacement = insertImpactBeliefSync(
      engine,
      authorSigner,
      {
        scopeId,
        beliefId: replacementBeliefId,
        kind: "fact",
        claimKey: plan.replacementClaimKey as string,
        content: plan.replacementContent as string,
        derivedFrom: [replacementEvidenceId],
        validAt,
        ...(plan.replacementInvalidAt !== undefined ? { invalidAt: plan.replacementInvalidAt } : {}),
        integrity,
        standing: "proposed",
        metadata: {
          role: plan.replacementRole ?? "grant",
          subject: plan.subject,
          setting: plan.setting,
          ...(plan.replacementTarget ? { target: plan.replacementTarget } : {}),
          ...(plan.oldBeliefRef ? { supersedes: plan.oldBeliefRef } : {}),
        },
        quotes: [evidenceContent],
      },
      now,
    );
    let approvalAuditHash: string | undefined;
    if (approvalContext.approverKeypair) {
      const approved = engine.approveBelief(
        replacement.id,
        replacement.payloadHash,
        approvalContext.approverKeypair,
      );
      approvalAuditHash = approved.auditHash;
      commitResult = {
        applied: replacement.id,
        evidenceId: evidence.id,
        beliefId: replacement.id,
        payloadHash: replacement.payloadHash,
        approvedBy: approved.approvedBy,
        approvalAuditHash: approved.auditHash,
        oldBeliefIds: oldBeliefs.map((row) => row.id),
        oldEvidenceId: plan.oldEvidenceId ?? null,
      };
    } else if (approvalContext.existingAudit) {
      engine.writeGateway.updateBelief(replacement.id, { standing: "accepted" });
      commitResult = {
        applied: replacement.id,
        evidenceId: evidence.id,
        beliefId: replacement.id,
        payloadHash: replacement.payloadHash,
        approvedBy: approvalContext.approval.approverId,
        approvalAuditHash: approvalContext.approval.auditHash,
        oldBeliefIds: oldBeliefs.map((row) => row.id),
        oldEvidenceId: plan.oldEvidenceId ?? null,
      };
    } else {
      throw new CortexError("impact.preview_forbidden", "approval signer is required");
    }
  } else if (plan.kind === "revocation") {
    const replacementEvidenceId = plan.replacementEvidenceId as string;
    const replacementBeliefId = plan.replacementBeliefId as string;
    const evidenceContent = plan.replacementEvidenceContent ?? "";
    const validAt = plan.replacementValidAt ?? preview.asOfValid;
    const evidence = insertImpactEvidenceSync(
      engine,
      authorSigner,
      {
        scopeId,
        evidenceId: replacementEvidenceId,
        content: evidenceContent,
        sourceClass: "revoke",
        validAt,
        cryptoShred: request.cryptoShred ?? false,
        metadata: {
          role: "revoke",
          subject: plan.subject,
          setting: plan.setting,
          ...(plan.replacementTarget ? { target: plan.replacementTarget } : {}),
          impactMutation: plan.mutationId,
        },
      },
      now,
    );
    const integrity = authorSigner.kind === "human" ? "verified_internal" : "agent_derived";
    const replacement = insertImpactBeliefSync(
      engine,
      authorSigner,
      {
        scopeId,
        beliefId: replacementBeliefId,
        kind: "fact",
        claimKey: plan.replacementClaimKey as string,
        content: plan.replacementContent as string,
        derivedFrom: [replacementEvidenceId],
        validAt,
        ...(plan.replacementInvalidAt !== undefined ? { invalidAt: plan.replacementInvalidAt } : {}),
        integrity,
        standing: "proposed",
        metadata: {
          role: "revoke",
          subject: plan.subject,
          setting: plan.setting,
          ...(plan.replacementTarget ? { target: plan.replacementTarget } : {}),
        },
        quotes: [evidenceContent],
      },
      now,
    );
    let approvedBy = approvalContext.approval.approverId;
    let approvalAuditHash = approvalContext.approval.auditHash;
    if (approvalContext.approverKeypair) {
      const approved = engine.approveBelief(
        replacement.id,
        replacement.payloadHash,
        approvalContext.approverKeypair,
      );
      approvedBy = approved.approvedBy;
      approvalAuditHash = approved.auditHash;
    } else if (approvalContext.existingAudit) {
      engine.writeGateway.updateBelief(replacement.id, { standing: "accepted" });
    } else {
      throw new CortexError("impact.preview_forbidden", "approval signer is required");
    }
    commitResult = {
      applied: replacement.id,
      evidenceId: evidence.id,
      beliefId: replacement.id,
      payloadHash: replacement.payloadHash,
      approvedBy,
      approvalAuditHash,
      revokedRef: plan.replacementTarget ?? plan.oldBeliefRef ?? null,
    };
  } else if (plan.kind === "expiry") {
    const invalidAt =
      pickNumber(request.invalidAt, preview.asOfValid) ?? preview.asOfValid;
    const oldBelief =
      (plan.oldBeliefId ? engine.getBelief(plan.oldBeliefId) : undefined) ??
      findDecisionBelief(engine, scopeId, plan.targetId, plan.subject, plan.setting, ["grant"]);
    if (oldBelief) {
      const originalAuthor = engine.getPrincipal(oldBelief.authorPrincipalId);
      if (
        originalAuthor &&
        originalAuthor.privateKeyPem &&
        oldBelief.invalidAt !== invalidAt
      ) {
        const derivedFrom = parentIdsFor(engine, oldBelief.id);
        const payloadHash = beliefPayloadHashLocal({
          scopeId: oldBelief.scopeId,
          kind: oldBelief.kind,
          claimKey: oldBelief.claimKey,
          content: oldBelief.content,
          derivedFrom,
          ...(oldBelief.validAt !== undefined ? { validAt: oldBelief.validAt } : {}),
          invalidAt,
          ...(oldBelief.builderModel ? { builderModel: oldBelief.builderModel } : {}),
          ...(oldBelief.builderEndpoint ? { builderEndpoint: oldBelief.builderEndpoint } : {}),
          integrity: oldBelief.integrity,
        });
        const signature = signPayload(payloadHash, originalAuthor.privateKeyPem);
        engine.writeGateway.run(
          `UPDATE beliefs
              SET invalid_at = ?, signed_invalid_at = ?, signed_invalid_at_set = 1,
                  payload_hash = ?, signature = ?
            WHERE id = ?`,
          [invalidAt, invalidAt, payloadHash, signature, oldBelief.id],
        );
        oldBelief.invalidAt = invalidAt;
        oldBelief.payloadHash = payloadHash;
      }
      engine.writeGateway.appendAudit(authorSigner, {
        scopeId,
        entryType: "belief.assert",
        targetId: oldBelief.id,
        payloadHash: oldBelief.payloadHash,
        metadata: { operation: "expire", invalidAt },
      });
      commitResult = { applied: oldBelief.id, invalidAt, beliefId: oldBelief.id };
    } else {
      engine.writeGateway.appendAudit(authorSigner, {
        scopeId,
        entryType: "evidence.archive",
        targetId: plan.targetId,
        payloadHash: impactDigest({ scopeId, action: "expire", target: plan.targetId, invalidAt }),
        metadata: { operation: "expire", expiredAt: invalidAt },
      });
      commitResult = { applied: plan.targetId, invalidAt };
    }
  } else if (plan.kind === "archiving") {
    const evidenceId = plan.oldEvidenceId ?? plan.targetId;
    const archived = engine.archiveEvidence(
      {
        scopeId,
        evidenceId,
        reason: pickString(request.reason) ?? `impact:${plan.mutationId}`,
      },
      authorSigner,
    );
    commitResult = {
      applied: archived.evidenceIds[0] ?? evidenceId,
      archived: archived.archived,
      evidenceIds: archived.evidenceIds,
      auditHash: archived.auditHash,
    };
  } else {
    // forget (permanent local erase; remote copies need real acknowledgments).
    const evidenceId = plan.oldEvidenceId;
    const beliefId = plan.oldBeliefId;
    const targetBelief =
      (beliefId ? engine.getBelief(beliefId) : undefined) ??
      (evidenceId
        ? engine
            .listBeliefs(scopeId)
            .find((row) => parentIdsFor(engine, row.id).includes(evidenceId))
        : undefined);
    if (!approvalContext.existingAudit) {
      if (approvalContext.approverKeypair && targetBelief) {
        const approved = engine.approveBelief(
          targetBelief.id,
          targetBelief.payloadHash,
          approvalContext.approverKeypair,
        );
        approvalContext.approval.auditHash = approved.auditHash;
      } else if (approvalContext.approverKeypair) {
        const entry = engine.writeGateway.appendAudit(approvalContext.approverKeypair, {
          scopeId,
          entryType: "belief.approve",
          targetId: plan.targetId,
          payloadHash: approvalContext.approval.payloadHash,
          metadata: { approvedBy: approvalContext.approval.approverId, action: "forget" },
        });
        approvalContext.approval.auditHash = entry.entryHash;
      }
    }
    const forgotten = engine.forget(
      {
        scopeId,
        ...(evidenceId ? { evidenceId } : {}),
        ...(beliefId ? { beliefId } : {}),
        ...(nonEmpty(request.value) ? { value: request.value } : {}),
        reason: pickString(request.reason) ?? `impact:${plan.mutationId}`,
        cryptoShred: request.cryptoShred ?? true,
      },
      authorSigner,
    );
    commitResult = {
      applied: targetBelief?.id ?? evidenceId ?? plan.targetId,
      tombstoneIds: forgotten.tombstoneIds,
      tombstoneId: forgotten.tombstoneId ?? forgotten.tombstoneIds[0] ?? null,
      retractedEvidenceIds: forgotten.retractedEvidenceIds,
      retractedBeliefIds: forgotten.retractedBeliefIds,
      survivingIndependentIds: forgotten.survivingIndependentIds,
      cryptoShredded: forgotten.cryptoShredded,
      auditHash: forgotten.auditHash,
      deletedLocal: true,
      certificate: DELETION_CERT_SCHEMA_VERSION,
    };
  }

  persistStaleArtifacts(engine, plan, staleEntries, now);
  commitResult = {
    ...commitResult,
    revision: scopeRevision(engine, scopeId),
    mutationKind: plan.kind,
    mutationId: plan.mutationId,
  };
  return commitResult;
}

export function confirmImpactForEngine(
  engine: CortexEngine,
  first: unknown,
  signer?: PrincipalKeypair,
): ImpactConfirmResult {
  let request: ImpactConfirmRequest = isRecord(first) ? (first as ImpactConfirmRequest) : {};
  if (typeof first === "string") {
    request = {
      ...(isRecord(arguments[2]) ? (arguments[2] as ImpactConfirmRequest) : {}),
      previewId: first,
    };
  }
  const state = engineState(engine);
  let previewCandidate: ImpactPreview | undefined;
  if (isRecord(request.preview) && typeof request.preview.schema === "string") {
    previewCandidate = request.preview;
  } else if (typeof request["schema"] === "string" && request["schema"] === IMPACT_PREVIEW_SCHEMA) {
    previewCandidate = request as unknown as ImpactPreview;
  }
  let previewId = pickString(
    request.previewId,
    request.preview_id,
    previewCandidate?.previewId,
  );
  let session = previewId ? state.sessions.get(previewId) : undefined;
  if (!session && previewCandidate) {
    const issues = validateImpactPreviewWire(previewCandidate);
    if (issues.length === 0) {
      session = { preview: previewCandidate, status: "previewed" };
      state.sessions.set(previewCandidate.previewId, session);
      previewId = previewCandidate.previewId;
    }
  }
  if (!session) {
    return failureResult(undefined, "impact.invalid_request", { reason: "unknown_preview" });
  }
  const preview = session.preview;
  if (previewCandidate && previewCandidate.previewId !== preview.previewId) {
    return failureResult(undefined, "impact.invalid_request", { reason: "preview_id_mismatch" });
  }
  previewId = preview.previewId;
  if (
    request.previewId !== undefined &&
    request.previewId !== preview.previewId
  ) {
    return failureResult(session, "impact.invalid_request", { reason: "preview_id_mismatch" });
  }
  const previewIssues = validateImpactPreviewWire(preview);
  if (previewIssues.length > 0) {
    return failureResult(
      session,
      "impact.invalid_request",
      { reason: "invalid_preview", issues: previewIssues.join("|") },
    );
  }
  const plan = state.sessionPlans.get(preview.previewId);
  if (previewCandidate) {
    const candidateIssues = validateImpactPreviewWire(previewCandidate);
    if (candidateIssues.length > 0) {
      return failureResult(session, "impact.invalid_request", {
        reason: "invalid_preview",
        issues: candidateIssues.join("|"),
      });
    }
  }
  const precheck = precheckAuthorization(engine, preview, request, signer, plan);
  if (!precheck.ok) {
    return failureResult(session, precheck.code, precheck.details);
  }
  const submit = isRecord(request.submit) ? request.submit : {};
  const requestedKindRaw =
    request.mutationKind ??
    request.kind ??
    submit["mutationKind"] ??
    submit["kind"] ??
    previewCandidate?.mutationKind;
  if (requestedKindRaw !== undefined) {
    const requestedKind = normalizeMutationKind(requestedKindRaw);
    if (requestedKind !== preview.mutationKind) {
      return failureResult(session, "impact.invalid_request", { reason: "mutation_mismatch" });
    }
  }
  if (session.status === "cancelled") {
    return failureResult(session, "impact.preview_cancelled", { reason: "cancelled" });
  }
  if (session.status === "submitted") {
    return failureResult(session, "impact.preview_already_submitted", {
      reason: "already_submitted",
    });
  }
  if (previewCandidate) {
    if (previewCandidate.revision !== preview.revision) {
      return failureResult(session, "impact.preview_stale", { reason: "revision_changed" });
    }
    if (previewCandidate.digest !== preview.digest) {
      return failureResult(session, "impact.preview_stale", { reason: "digest_changed" });
    }
    if (previewCandidate.targetVersion !== preview.targetVersion) {
      return failureResult(session, "impact.preview_stale", {
        reason: "affected_version_changed",
      });
    }
  }
  if (
    (preview.mutationKind === "correction" || preview.mutationKind === "revocation") &&
    !precheck.approvalContext.approverKeypair &&
    !precheck.approvalContext.existingAudit
  ) {
    return failureResult(session, "impact.preview_forbidden", {
      reason: "approval_signer_required",
    });
  }
  const sessionInput = state.sessionInputs.get(preview.previewId);
  const baseInput = reconstructInputFromPreview(preview, sessionInput, plan);
  let outcome: { commitResult: unknown; preview: ImpactPreview; session: ImpactSession; plan: InternalPlan };
  try {
    outcome = engine.writeGateway.transaction(() => {
      const authNow = precheckAuthorization(engine, preview, request, signer, plan);
      if (!authNow.ok) {
        rejectInside(
          failureResult(undefined, authNow.code, authNow.details),
        );
      }
      const currentPlan = buildPlan(engine, baseInput, signer);
      const currentPreview = buildPreviewFromPlan(engine, currentPlan, currentPlan.baseRequest);
      const stale = staleFailureCode(
        preview,
        currentPreview,
        request,
        plan?.actualRevision,
        currentPlan.actualRevision,
      );
      if (stale) {
        rejectInside(failureResult(undefined, stale.code, stale.details));
      }
      const confirmValidation = validateGenericImpactConfirmRequest(request);
      if (!confirmValidation.ok) {
        const mappedCode =
          confirmValidation.code === "permission_revoked"
            ? "impact.preview_forbidden"
            : confirmValidation.code;
        rejectInside(
          failureResult(undefined, mappedCode, {
            reason: confirmValidation.reason ?? confirmValidation.code,
            fields: confirmValidation.fields.join(","),
          }),
        );
      }
      request = confirmValidation.request as unknown as ImpactConfirmRequest;
      const commitResult = commitMutationSync(
        engine,
        currentPlan,
        preview,
        authNow.approvalContext,
        request,
        signer,
        engine.now(),
        baseInput,
      );
      const updatedSession: ImpactSession = {
        preview,
        status: "submitted",
        commitResult,
      };
      return { commitResult, preview, session: updatedSession, plan: currentPlan };
    });
  } catch (error) {
    if (error instanceof ImpactRejectSignal) {
      const failure = error.failure;
      session.lastRejection = {
        code: failure.code,
        statusKey: failure.statusKey,
        details: failure.details,
      };
      return {
        ...failure,
        session: { ...session },
        previewId: preview.previewId,
      };
    }
    if (error instanceof CortexError) {
      const descriptor = impactErrorDescriptor(error.code);
      const failure = failureResult(
        session,
        error.code,
        { message: error.message },
        descriptor.statusKey,
      );
      return { ...failure, session: { ...session }, previewId: preview.previewId };
    }
    throw error;
  }
  session.status = "submitted";
  session.commitResult = outcome.commitResult;
  session.lastRejection = undefined;
  state.sessions.set(preview.previewId, session);
  try {
    const invalidator = (engine as CortexEngine & { invalidateAfterImpactWrite?: (scopeId: string) => void })
      .invalidateAfterImpactWrite;
    if (typeof invalidator === "function") invalidator.call(engine, preview.scopeId);
    else invalidateScopeProjectionCaches(engine.db, preview.scopeId);
  } catch {
    /* cache invalidation is defensive */
  }
  return {
    ok: true,
    wrote: true,
    statusKey: "status.submitted",
    previewId: preview.previewId,
    preview,
    session: { ...outcome.session },
    commitResult: outcome.commitResult,
    ...(isRecord(outcome.commitResult) ? outcome.commitResult : {}),
  };
}

// ---------------------------------------------------------------------------
// First read after commit (paused repair, warm cache, reopened SQLite)
// ---------------------------------------------------------------------------

export interface ImpactStaleRow {
  scopeId: string;
  artifactId: string;
  sourceId?: string;
  kind: string;
  version: string;
  digest: string;
  reliesOn: string[];
  independentlySupported: boolean;
  text?: string;
  staleReason: string;
  staleSinceRevision: string;
  updatedAt: number;
}

export function listStaleImpactArtifacts(
  engine: CortexEngine,
  scopeId: string,
): ImpactStaleRow[] {
  try {
    const rows = engine.writeGateway.all<{
      scope_id: string;
      artifact_id: string;
      source_id: string | null;
      kind: string;
      version: string;
      digest: string;
      relies_on_json: string;
      independently_supported: number;
      text: string | null;
      stale_reason: string;
      stale_since_revision: string;
      updated_at: number;
    }>(
      `SELECT * FROM impact_stale_artifacts WHERE scope_id = ? ORDER BY artifact_id ASC`,
      [scopeId],
    );
    return rows.map((row) => ({
      scopeId: row.scope_id,
      artifactId: row.artifact_id,
      ...(row.source_id ? { sourceId: row.source_id } : {}),
      kind: row.kind,
      version: row.version,
      digest: row.digest,
      reliesOn: (() => {
        try {
          const parsed = JSON.parse(row.relies_on_json) as unknown;
          return Array.isArray(parsed) ? parsed.filter(nonEmpty) : [];
        } catch {
          return [];
        }
      })(),
      independentlySupported: Number(row.independently_supported) === 1,
      ...(row.text ? { text: row.text } : {}),
      staleReason: row.stale_reason,
      staleSinceRevision: row.stale_since_revision,
      updatedAt: row.updated_at,
    }));
  } catch {
    return [];
  }
}

function impactResolutionHost(engine: CortexEngine): ResolutionHost {
  return {
    now: () => engine.now(),
    listScopes: () => engine.listScopes(),
    getScope: (id) => engine.getScope(id),
    listEvidence: (scopeId, includeRetracted = false, includeArchived = false) =>
      engine.listEvidence(scopeId, includeRetracted, includeArchived),
    listBeliefs: (scopeId, includeRetracted = false) =>
      engine.listBeliefs(scopeId, includeRetracted),
    getEvidence: (id) => engine.getEvidence(id),
    getBelief: (id) => engine.getBelief(id),
    listPrincipals: () => engine.listPrincipals(),
    auditEntries: () => {
      try {
        return engine.listAuditEntries();
      } catch {
        return [];
      }
    },
    beliefParents: (beliefId) =>
      engine.writeGateway
        .all<{ parent_type: string; parent_id: string; scope_id: string }>(
          `SELECT parent_type, parent_id, scope_id FROM derivations WHERE child_id = ?
           ORDER BY parent_type ASC, parent_id ASC`,
          [beliefId],
        )
        .map((row) => ({
          parentType: row.parent_type,
          parentId: row.parent_id,
          scopeId: row.scope_id,
        })),
  };
}

function lastCommitRow(engine: CortexEngine, scopeId: string): {
  subject?: string;
  setting?: string;
  withdrawnIds: string[];
} {
  try {
    const row = engine.writeGateway.get<{
      subject: string | null;
      setting: string | null;
      withdrawn_ids_json: string;
    }>(
      `SELECT subject, setting, withdrawn_ids_json FROM impact_commits WHERE scope_id = ?`,
      [scopeId],
    );
    if (!row) return { withdrawnIds: [] };
    let withdrawnIds: string[] = [];
    try {
      const parsed = JSON.parse(row.withdrawn_ids_json) as unknown;
      if (Array.isArray(parsed)) withdrawnIds = parsed.filter(nonEmpty);
    } catch {
      withdrawnIds = [];
    }
    return {
      ...(row.subject ? { subject: row.subject } : {}),
      ...(row.setting ? { setting: row.setting } : {}),
      withdrawnIds,
    };
  } catch {
    return { withdrawnIds: [] };
  }
}

function categoryFromKind(kind: string): ImpactDerivedSnippet["category"] {
  if (kind === "page_section") return "page_section";
  if (kind === "compiled_skill") return "compiled_skill";
  if (kind === "handoff") return "handoff";
  return "derivation";
}

export function firstReadImpactForEngine(
  engine: CortexEngine,
  input: ImpactFirstReadInput = {},
  _signer?: PrincipalKeypair,
): ImpactFirstReadResult {
  const rawScope = pickString(input.scopeId, input.scope);
  if (!rawScope) throw new CortexError("impact.invalid_request", "scopeId is required");
  const scope = resolveImpactScope(engine, { scopeId: rawScope });
  const scopeId = scope.id;
  const state = engineState(engine);
  const repairPaused = input.repairPaused ?? state.repairPaused;
  const currentRevision = pickString(input.currentRevision) ?? scopeRevision(engine, scopeId);
  const staleRows = listStaleImpactArtifacts(engine, scopeId);
  const staleByArtifact = new Map(staleRows.map((row) => [row.artifactId, row]));
  const staleBySource = new Map<string, ImpactStaleRow>();
  for (const row of staleRows) {
    if (row.sourceId) staleBySource.set(row.sourceId, row);
  }
  const commitRow = lastCommitRow(engine, scopeId);
  const correctedSourceIds = uniqueSorted([
    ...(Array.isArray(input.correctedSourceIds) ? input.correctedSourceIds : []),
    ...(Array.isArray(input.correctedIds) ? input.correctedIds : []),
    ...commitRow.withdrawnIds,
    ...staleRows.flatMap((row) => [row.artifactId, ...(row.sourceId ? [row.sourceId] : []), ...row.reliesOn]),
  ]);

  let resolution: Resolution | null = null;
  if (input.resolution !== undefined) {
    const issues = validateResolution(input.resolution);
    resolution = issues.length === 0 ? input.resolution : null;
  } else {
    const subject = pickString(input.subject, commitRow.subject);
    const setting = pickString(input.setting, commitRow.setting);
    if (subject !== undefined && setting !== undefined) {
      const asOfValid = pickNumber(input.asOfValid) ?? engine.now();
      const asOfRecorded = pickNumber(input.asOfRecorded) ?? asOfValid;
      try {
        const resolved = resolveRecallWithResolution(impactResolutionHost(engine), {
          scopeId,
          query: pickString(input.query) ?? `${subject} ${setting}`,
          k: input.k ?? 8,
          maxTokens: input.maxTokens ?? 2000,
          asOfValid,
          asOfRecorded,
          resolution: { subject, setting },
        });
        const issues = validateResolution(resolved.resolution);
        resolution = issues.length === 0 ? resolved.resolution : null;
      } catch {
        resolution = null;
      }
    }
  }
  const resolutionValid = resolution !== null;
  const visibleSnippets: ImpactDerivedSnippet[] = [];
  const withheldSnippets: ImpactWithheldSnippet[] = [];
  const preservedIndependentIds: string[] = [];
  const pendingRepair: string[] = [];

  const applySnippets = (list: ImpactDerivedSnippet[]): void => {
    for (const snippet of list) {
      if (snippet.scopeId !== scopeId) {
        withheldSnippets.push({ id: snippet.id, reason: "scope_mismatch" });
        continue;
      }
      if (snippet.independentlySupported === true) {
        visibleSnippets.push(snippet);
        preservedIndependentIds.push(snippet.id);
        continue;
      }
      const staleRow =
        staleByArtifact.get(snippet.id) ??
        snippet.sourceIds.map((id) => staleBySource.get(id)).find(Boolean);
      const stale =
        Boolean(staleRow) ||
        snippet.supportedByRevision !== currentRevision ||
        snippet.sourceIds.some((id) => correctedSourceIds.includes(id));
      if (stale) {
        withheldSnippets.push({ id: snippet.id, reason: "stale_pending_repair" });
        pendingRepair.push(snippet.id);
        continue;
      }
      visibleSnippets.push(snippet);
    }
  };

  if (Array.isArray(input.snippets)) {
    applySnippets(
      input.snippets.map((raw) => ({
        id: String((raw as ImpactDerivedSnippet).id ?? ""),
        category: ((raw as ImpactDerivedSnippet).category ?? "derivation") as ImpactDerivedSnippet["category"],
        scopeId: String((raw as ImpactDerivedSnippet).scopeId ?? scopeId),
        text: String((raw as ImpactDerivedSnippet).text ?? ""),
        sourceIds: Array.isArray((raw as ImpactDerivedSnippet).sourceIds)
          ? (raw as ImpactDerivedSnippet).sourceIds.map(String)
          : [],
        supportedByRevision: String((raw as ImpactDerivedSnippet).supportedByRevision ?? currentRevision),
        ...((raw as ImpactDerivedSnippet).independentlySupported === true
          ? { independentlySupported: true as const }
          : {}),
        ...((raw as ImpactDerivedSnippet).cached === true ? { cached: true as const } : {}),
      })),
    );
  } else {
    const generated: ImpactDerivedSnippet[] = [];
    const generatedIds = new Set<string>();
    let pages: ReturnType<typeof listKnowledgePages> = [];
    try {
      pages = listKnowledgePages(engine, scopeId);
    } catch {
      pages = [];
    }
    for (const page of pages) {
      for (const section of page.sections) {
        const belief = engine.getBelief(section.beliefId);
        const meta = belief?.metadata ?? {};
        const relies = uniqueSorted([
          ...parentIdsFor(engine, section.beliefId),
          ...(section.derivedFromIds ?? []),
        ]);
        const id = pageSectionArtifactId(
          page.slug,
          section.sectionKey,
          section.heading,
          section.body,
        );
        const staleRow = staleByArtifact.get(id) ?? staleBySource.get(section.beliefId);
        const descriptor = `${section.sectionKey} ${section.heading} ${section.body} ${section.beliefId}`;
        const independent = Boolean(
          meta["independentlySupported"] === true ||
            isProjectorLike(descriptor) ||
            supportIsProjector(engine, relies) ||
            (relies.some((id) => correctedSourceIds.includes(id)) &&
              relies.some((id) => !correctedSourceIds.includes(id))),
        );
        generated.push({
          id,
          category: "page_section",
          scopeId,
          text: section.body,
          sourceIds: relies.length > 0 ? relies : [section.beliefId],
          supportedByRevision:
            staleRow && !independent
              ? `stale:${staleRow.staleSinceRevision}`
              : currentRevision,
          ...(independent ? { independentlySupported: true } : {}),
          cached: true,
        });
        generatedIds.add(id);
      }
    }
    const beliefs = engine
      .listBeliefs(scopeId)
      .slice()
      .sort((a, b) => a.seq - b.seq);
    for (const belief of beliefs) {
      const meta = belief.metadata ?? {};
      if (meta["pageSlug"] !== undefined || belief.claimKey.startsWith("page:")) continue;
      const relies = parentIdsFor(engine, belief.id);
      if (relies.length === 0) continue;
      const id = beliefArtifactId(belief);
      if (generatedIds.has(id)) continue;
      generatedIds.add(id);
      const staleRow = staleByArtifact.get(id) ?? staleBySource.get(belief.id);
      const descriptor = `${id} ${belief.claimKey} ${belief.content}`;
      const independent = Boolean(
        meta["independentlySupported"] === true ||
          isProjectorLike(descriptor) ||
          supportIsProjector(engine, relies) ||
          (relies.some((id) => correctedSourceIds.includes(id)) &&
            relies.some((id) => !correctedSourceIds.includes(id))),
      );
      const category: ImpactDerivedSnippet["category"] =
        belief.kind === "summary" || belief.kind === "community" ? "derivation" : "derivation";
      generated.push({
        id,
        category,
        scopeId,
        text: belief.content,
        sourceIds: relies,
        supportedByRevision:
          staleRow && !independent
            ? `stale:${staleRow.staleSinceRevision}`
            : currentRevision,
        ...(independent ? { independentlySupported: true } : {}),
        cached: true,
      });
    }
    // Stale rows whose live record was retracted/erased still remain withheld
    // (and pending repair) on the first read after reopen.
    for (const row of staleRows.slice().sort((a, b) => a.artifactId.localeCompare(b.artifactId))) {
      if (generatedIds.has(row.artifactId)) continue;
      if (row.sourceId && generatedIds.has(row.sourceId)) continue;
      const independent =
        row.independentlySupported ||
        isProjectorLike(row.artifactId) ||
        (row.kind === "page_section" && isProjectorLike(row.text ?? ""));
      const sourceIds =
        row.reliesOn.length > 0
          ? uniqueSorted([...row.reliesOn, ...(row.sourceId ? [row.sourceId] : [])])
          : row.sourceId
            ? [row.sourceId]
            : [row.artifactId];
      generated.push({
        id: row.artifactId,
        category: categoryFromKind(row.kind),
        scopeId,
        text: row.text ?? row.artifactId,
        sourceIds,
        supportedByRevision: `stale:${row.staleSinceRevision}`,
        ...(independent ? { independentlySupported: true } : {}),
        cached: true,
      });
      generatedIds.add(row.artifactId);
    }
    // Preserve the independent projector section first, matching the first
    // read ordering contract, then the remaining live snippets and withheld.
    const ordered = generated.slice().sort((a, b) => {
      const aInd = a.independentlySupported === true ? 0 : 1;
      const bInd = b.independentlySupported === true ? 0 : 1;
      if (aInd !== bInd) return aInd - bInd;
      return a.id.localeCompare(b.id);
    });
    applySnippets(ordered);
  }

  const dedupPreserved = [...new Set(preservedIndependentIds)];
  return {
    scopeId,
    resolutionValid,
    resolution: resolutionValid ? resolution : null,
    visibleSnippets,
    withheldSnippets,
    preservedIndependentIds: dedupPreserved,
    pendingRepair: [...new Set(pendingRepair)],
    repairPaused,
    wrote: false,
    statusKey: resolutionValid ? "review.firstRead" : "error.resolution_invalid",
  };
}

// ---------------------------------------------------------------------------
// Recall stale withholding (zero writes)
// ---------------------------------------------------------------------------

export function filterStaleRecallResponse(
  engine: CortexEngine,
  request: RecallRequest,
  response: RecallResponse,
): RecallResponse {
  if (!response || !Array.isArray(response.items) || response.items.length === 0) return response;
  let rows: Array<{ scope_id: string; artifact_id: string; source_id: string | null; text: string | null }> = [];
  try {
    rows = engine.writeGateway.all<{
      scope_id: string;
      artifact_id: string;
      source_id: string | null;
      text: string | null;
    }>(
      `SELECT scope_id, artifact_id, source_id, text FROM impact_stale_artifacts
       WHERE independently_supported = 0`,
    );
  } catch {
    return response;
  }
  if (rows.length === 0) return response;
  const staleIds = new Set<string>();
  const staleTexts = new Map<string, Set<string>>();
  for (const row of rows) {
    staleIds.add(row.artifact_id);
    if (row.source_id) staleIds.add(row.source_id);
    if (row.text) {
      const byScope = staleTexts.get(row.scope_id) ?? new Set<string>();
      byScope.add(row.text);
      staleTexts.set(row.scope_id, byScope);
    }
  }
  const filtered = response.items.filter((item) => {
    if (staleIds.has(item.id)) return false;
    if (item.claimKey && staleIds.has(item.claimKey)) return false;
    const texts = staleTexts.get(item.scopeId);
    if (texts && texts.has(item.content)) return false;
    return true;
  });
  if (filtered.length === response.items.length) return response;
  const multi =
    response.stats.scopeId === ALL_SCOPES_WILDCARD ||
    request.scopeIds !== undefined;
  const lines = filtered.map((item) => {
    if (item.type === "evidence") {
      const source = item.sourceUri ? ` source=${item.sourceUri}` : "";
      const scope = multi ? ` scope=${item.scopeId}` : "";
      return `[evidence ${item.id}${scope} trust=${item.integrity}${source}] ${item.content}`;
    }
    const scope = multi ? ` scope=${item.scopeId}` : "";
    return `[belief ${item.id}${scope} standing=${item.standing ?? "proposed"}] ${item.content}`;
  });
  const fencedContext =
    filtered.length > 0
      ? `${RECALL_DATA_FENCE_OPEN}\n${lines.join("\n")}\n${RECALL_DATA_FENCE_CLOSE}`
      : "";
  const empty = filtered.length === 0;
  return {
    ...response,
    items: filtered,
    fencedContext,
    status: empty && response.resolution === undefined ? "nothing_known" : response.status,
    ...(empty && response.resolution === undefined
      ? { abstentionReason: "stale_pending_repair" }
      : {}),
    stats: {
      ...response.stats,
      returned: filtered.length,
      abstained: empty && response.resolution === undefined,
      ...(empty && response.resolution === undefined
        ? { abstainReason: "stale_pending_repair" }
        : {}),
    },
  };
}
