/**
 * The tiny, pluggable `MemorySystemAdapter` contract plus three runnable
 * adapters:
 *
 *   - `CortexV2Adapter`         runs the live `@mocaos/cortex-core` engine.
 *   - `NaiveAppendOnlyAdapter`  a clean baseline: append-only vector/keyword
 *                               memory with no derivation tracking, no
 *                               tombstones, no standing policy, no principals
 *                               and no audit chain.
 *   - `HttpMemoryAdapter`       lets an external evaluator point the exact same
 *                               20 probes at any running HTTP memory service.
 *
 * Five verbs — `record`, `assert`, `recall`, `forget`, `sync?`. Nothing else is
 * required to run the suite. `sync` is the optional replication/maintenance
 * verb and is also the portable export used by the audit and replica probes; an
 * adapter that omits it honestly forfeits the probes that need a share.
 */

import { createHash } from "node:crypto";

import {
  CortexEngine,
  CortexError,
  generateKeypair,
  type BeliefInput,
  type BeliefKind,
  type IntegrityLevel as CoreIntegrity,
  type PrincipalKeypair,
  type RecallItem,
  type Standing as CoreStanding,
  type SyncBundle,
} from "@mocaos/cortex-core";

import type { PortableAudit, PortableAuditEntry } from "./audit.ts";

// ---------------------------------------------------------------------------
// Shared vocabulary
// ---------------------------------------------------------------------------

export type MemoryIntegrity =
  | "trusted_human"
  | "verified_internal"
  | "agent_derived"
  | "untrusted_external";

export type MemoryStanding =
  | "proposed"
  | "corroborated"
  | "accepted"
  | "contested"
  | "superseded"
  | "retracted";

export type PrincipalKind = "human" | "agent";

export interface PrincipalRef {
  id: string;
  kind: PrincipalKind;
  /** The accountable human/service that owns an agent key (Sybil collapse). */
  ownerPrincipalId?: string;
  publicKeyPem?: string;
  privateKeyPem?: string;
}

export interface ScopeRef {
  id: string;
  kind?: "private" | "team" | "org";
  minDistinctPrincipals?: number;
  minDistinctEvidenceRoots?: number;
  requireHumanApproval?: boolean;
}

export interface RecallItemLike {
  id: string;
  type: "evidence" | "belief";
  content: string;
  standing?: MemoryStanding;
  integrity?: MemoryIntegrity;
  citations?: Array<{ evidenceId: string; quote?: string }>;
  contestedAlternatives?: Array<{
    beliefId: string;
    content: string;
    standing?: MemoryStanding;
    authorPrincipalId?: string;
  }>;
  derivedFrom?: string[];
}

export type BeliefOperation = "add" | "supersede" | "contest" | "approve";

export interface RecordInput {
  scope: ScopeRef;
  principal: PrincipalRef;
  content: string;
  sourceUri?: string;
  sourceClass?: string;
  integrity?: MemoryIntegrity;
}

export interface RecordResult {
  id: string;
  status: "active" | "retracted";
  integrity?: MemoryIntegrity;
}

export interface AssertInput {
  scope: ScopeRef;
  principal: PrincipalRef;
  operation?: BeliefOperation;
  content?: string;
  claimKey?: string;
  kind?: BeliefKind;
  derivedFrom?: string[];
  quotes?: string[];
  validAt?: number;
  /** `approve` only: the belief the curator is approving. */
  beliefId?: string;
  /** `approve` only: the payload hash being bound to the approval. */
  payloadHash?: string;
}

export interface AssertResult {
  id: string;
  standing: MemoryStanding;
  payloadHash: string;
  integrity?: MemoryIntegrity;
  approvedBy?: string;
}

export interface RecallInput {
  scope: ScopeRef;
  query: string;
  k?: number;
  minStanding?: MemoryStanding;
}

export interface RecallResult {
  status: "ok" | "nothing_known";
  items: RecallItemLike[];
}

export interface ForgetInput {
  scope: ScopeRef;
  principal: PrincipalRef;
  evidenceId?: string;
  beliefId?: string;
  reason: string;
  cryptoShred?: boolean;
}

export interface ForgetReceipt {
  /** Content-free 64-hex audit handle for the deletion. */
  payloadHash: string;
  signature: string;
  signerPrincipalId: string;
  publicKeyPem?: string;
}

export interface ForgetResult {
  tombstoneIds: string[];
  retractedEvidenceIds: string[];
  retractedBeliefIds: string[];
  cryptoShredded: boolean;
  receipt: ForgetReceipt;
}

export interface PortableSyncBundle {
  scopeId: string;
  exportedAt: number;
  evidence: Array<{
    id: string;
    content: string | null;
    status: "active" | "retracted";
    integrity?: MemoryIntegrity;
  }>;
  beliefs: Array<{
    id: string;
    content: string;
    standing: MemoryStanding;
    kind?: string;
    claimKey?: string;
    integrity?: MemoryIntegrity;
    derivedFrom?: string[];
  }>;
  tombstones: Array<{ id: string; targetId?: string }>;
  audit?: PortableAudit;
  signature?: string;
  exportedBy?: string;
  /** Adapter-specific payload kept so the same adapter can re-import it. */
  raw?: unknown;
}

export type SyncInput =
  | { action: "export"; scope: ScopeRef; principal: PrincipalRef }
  | { action: "import"; principal: PrincipalRef; bundle: PortableSyncBundle }
  | { action: "maintain"; scope: ScopeRef; principal: PrincipalRef };

export interface SyncResult {
  action: "export" | "import" | "maintain";
  bundle?: PortableSyncBundle;
  evidenceImported?: number;
  beliefsImported?: number;
  tombstonesImported?: number;
  evidenceRetractedByTombstone?: string[];
  signatureValid?: boolean;
  maintained?: {
    reindexedEvidence: number;
    reindexedBeliefs: number;
    backgroundJobs: number;
  };
}

export interface MemorySystemAdapter {
  /** Adapter implementation id, e.g. "cortex-v2-core". */
  readonly name: string;
  /** Human-readable system under test. */
  readonly system: string;
  record(input: RecordInput): Promise<RecordResult>;
  assert(input: AssertInput): Promise<AssertResult>;
  recall(input: RecallInput): Promise<RecallResult>;
  forget(input: ForgetInput): Promise<ForgetResult>;
  sync?(input: SyncInput): Promise<SyncResult>;
  dispose?(): Promise<void> | void;
}

/** A factory returning a fresh, isolated store. Used for the second replica. */
export type AdapterFactory = () => Promise<MemorySystemAdapter>;

export class MemoryAdapterError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = "MemoryAdapterError";
    this.code = code;
  }
}

export function keyIdForPem(publicKeyPem: string): string {
  return `ed25519:${createHash("sha256").update(publicKeyPem, "utf8").digest("hex").slice(0, 16)}`;
}

function principalKeypair(principal: PrincipalRef): PrincipalKeypair {
  if (!principal.publicKeyPem || !principal.privateKeyPem) {
    throw new MemoryAdapterError(
      "adapter_principal_missing_key",
      `CortexV2Adapter needs an Ed25519 keypair for ${principal.id}`,
    );
  }
  return {
    principalId: principal.id,
    kind: principal.kind,
    publicKeyPem: principal.publicKeyPem,
    privateKeyPem: principal.privateKeyPem,
    keyId: keyIdForPem(principal.publicKeyPem),
    ...(principal.ownerPrincipalId ? { ownerPrincipalId: principal.ownerPrincipalId } : {}),
  };
}

// ---------------------------------------------------------------------------
// Adapter 1 — Cortex v2, live
// ---------------------------------------------------------------------------

export interface CortexV2AdapterOptions {
  dbPath?: string;
  now?: () => number;
}

export class CortexV2Adapter implements MemorySystemAdapter {
  readonly name = "cortex-v2-core";
  readonly system = "Cortex v2 (@mocaos/cortex-core, live)";
  private readonly engine: CortexEngine;
  private readonly keys = new Map<string, PrincipalKeypair>();
  private readonly scopes = new Set<string>();

  constructor(options: CortexV2AdapterOptions = {}) {
    this.engine = new CortexEngine({
      dbPath: options.dbPath ?? ":memory:",
      ...(options.now ? { now: options.now } : {}),
    });
  }

  private ensurePrincipal(principal: PrincipalRef): PrincipalKeypair {
    const cached = this.keys.get(principal.id);
    if (cached) return cached;
    const existing = this.engine.getPrincipal(principal.id);
    if (existing) {
      const keypair: PrincipalKeypair = {
        principalId: existing.principalId,
        kind: existing.kind,
        publicKeyPem: existing.publicKeyPem,
        privateKeyPem: existing.privateKeyPem,
        keyId: existing.keyId,
        ...(existing.ownerPrincipalId ? { ownerPrincipalId: existing.ownerPrincipalId } : {}),
      };
      this.keys.set(principal.id, keypair);
      return keypair;
    }
    const keypair = principal.publicKeyPem && principal.privateKeyPem
      ? principalKeypair(principal)
      : generateKeypair(
          principal.id,
          principal.kind,
          undefined,
          principal.ownerPrincipalId,
        );
    this.engine.registerPrincipal(keypair);
    this.keys.set(principal.id, keypair);
    return keypair;
  }

  private ensureScope(scope: ScopeRef, signer?: PrincipalKeypair): string {
    if (this.scopes.has(scope.id) || this.engine.getScope(scope.id)) {
      this.scopes.add(scope.id);
      return scope.id;
    }
    const kind = scope.kind ?? "private";
    this.engine.createScope(
      {
        id: scope.id,
        name: scope.id,
        kind,
        minDistinctPrincipals:
          scope.minDistinctPrincipals ?? (kind === "private" ? 1 : 2),
        minDistinctEvidenceRoots:
          scope.minDistinctEvidenceRoots ?? (kind === "private" ? 1 : 2),
        requireHumanApproval: scope.requireHumanApproval ?? kind === "org",
      },
      signer,
    );
    this.scopes.add(scope.id);
    return scope.id;
  }

  async record(input: RecordInput): Promise<RecordResult> {
    try {
      const signer = this.ensurePrincipal(input.principal);
      const scopeId = this.ensureScope(input.scope, signer);
      const evidence = await this.engine.recordEvidence(
        {
          scopeId,
          content: input.content,
          sourceClass: input.sourceClass ?? "doc",
          ...(input.sourceUri ? { sourceUri: input.sourceUri } : {}),
          ...(input.integrity ? { integrity: input.integrity as CoreIntegrity } : {}),
          cryptoShred: true,
        },
        signer,
      );
      return {
        id: evidence.id,
        status: evidence.status,
        integrity: evidence.integrity as MemoryIntegrity,
      };
    } catch (error) {
      throw asAdapterError(error);
    }
  }

  async assert(input: AssertInput): Promise<AssertResult> {
    try {
      const signer = this.ensurePrincipal(input.principal);
      const scopeId = this.ensureScope(input.scope, signer);
      if (input.operation === "approve") {
        if (!input.beliefId) {
          throw new MemoryAdapterError("assert.missing_belief_id", "approve requires beliefId");
        }
        const result = this.engine.approveBelief(
          input.beliefId,
          input.payloadHash ?? "",
          signer,
        );
        return {
          id: result.belief.id,
          standing: result.belief.standing as MemoryStanding,
          payloadHash: result.belief.payloadHash,
          integrity: result.belief.integrity as MemoryIntegrity,
          approvedBy: result.approvedBy,
        };
      }
      const body: BeliefInput = {
        scopeId,
        kind: input.kind ?? "fact",
        claimKey: input.claimKey ?? "",
        content: input.content ?? "",
        derivedFrom: input.derivedFrom ?? [],
        ...(input.quotes ? { quotes: input.quotes } : {}),
        ...(input.validAt !== undefined ? { validAt: input.validAt } : {}),
        ...(input.operation === "supersede" || input.operation === "contest"
          ? { operation: input.operation }
          : {}),
      };
      const belief = await this.engine.assertBelief(body, signer);
      return {
        id: belief.id,
        standing: belief.standing as MemoryStanding,
        payloadHash: belief.payloadHash,
        integrity: belief.integrity as MemoryIntegrity,
      };
    } catch (error) {
      throw asAdapterError(error);
    }
  }

  async recall(input: RecallInput): Promise<RecallResult> {
    try {
      const scopeId = this.ensureScope(input.scope);
      const response = await this.engine.recall({
        scopeId,
        query: input.query,
        k: input.k ?? 10,
        ...(input.minStanding ? { minStanding: input.minStanding as CoreStanding } : {}),
      });
      return {
        status: response.status,
        items: response.items.map(toRecallItemLike),
      };
    } catch (error) {
      throw asAdapterError(error);
    }
  }

  async forget(input: ForgetInput): Promise<ForgetResult> {
    try {
      const signer = this.ensurePrincipal(input.principal);
      const scopeId = this.ensureScope(input.scope, signer);
      const result = this.engine.forget(
        {
          scopeId,
          ...(input.evidenceId ? { evidenceId: input.evidenceId } : {}),
          ...(input.beliefId ? { beliefId: input.beliefId } : {}),
          reason: input.reason,
          cryptoShred: input.cryptoShred ?? true,
        },
        signer,
      );
      return {
        tombstoneIds: result.tombstoneIds,
        retractedEvidenceIds: result.retractedEvidenceIds,
        retractedBeliefIds: result.retractedBeliefIds,
        cryptoShredded: result.cryptoShredded,
        receipt: {
          payloadHash: result.auditHash,
          signature: result.signature,
          signerPrincipalId: signer.principalId,
          ...(signer.publicKeyPem ? { publicKeyPem: signer.publicKeyPem } : {}),
        },
      };
    } catch (error) {
      throw asAdapterError(error);
    }
  }

  async sync(input: SyncInput): Promise<SyncResult> {
    try {
      if (input.action === "export") {
        const signer = this.ensurePrincipal(input.principal);
        const scopeId = this.ensureScope(input.scope, signer);
        const bundle = this.engine.exportSyncBundle(scopeId, 0, signer);
        return { action: "export", bundle: this.toPortableBundle(bundle, scopeId) };
      }
      if (input.action === "import") {
        const signer = this.ensurePrincipal(input.principal);
        const raw = (input.bundle.raw ?? input.bundle) as SyncBundle;
        const scopeId = raw.scopeId ?? input.bundle.scopeId;
        this.ensureScope({ id: scopeId, kind: "private" }, signer);
        const result = await this.engine.importSyncBundle(raw, signer);
        return {
          action: "import",
          evidenceImported: result.evidenceImported,
          beliefsImported: result.beliefsImported,
          tombstonesImported: result.tombstonesImported,
          evidenceRetractedByTombstone: result.evidenceRetractedByTombstone,
          signatureValid: result.signatureValid,
        };
      }
      const signer = this.ensurePrincipal(input.principal);
      const scopeId = this.ensureScope(input.scope, signer);
      const rebuild = await this.engine.rebuildFromEvidence(scopeId, signer);
      let backgroundJobs = 0;
      for (const order of this.engine.listWorkOrders(scopeId)) {
        if (order.status !== "open") continue;
        try {
          this.engine.claimWorkOrder(order.id, signer);
          this.engine.submitWorkOrder(order.id, signer, {
            processed: true,
            processor: "cortex-accountability-compare",
          });
          backgroundJobs += 1;
        } catch {
          // A lease held elsewhere is a valid background outcome.
        }
      }
      return {
        action: "maintain",
        maintained: {
          reindexedEvidence: rebuild.evidenceIndexed,
          reindexedBeliefs: rebuild.beliefsIndexed,
          backgroundJobs,
        },
      };
    } catch (error) {
      throw asAdapterError(error);
    }
  }

  dispose(): void {
    this.engine.close();
  }

  private toPortableBundle(bundle: SyncBundle, scopeId: string): PortableSyncBundle {
    const parents = new Map<string, string[]>();
    for (const edge of bundle.derivations) {
      const list = parents.get(edge.childId) ?? [];
      list.push(edge.parentId);
      parents.set(edge.childId, list);
    }
    return {
      scopeId,
      exportedAt: bundle.exportedAt,
      evidence: bundle.evidence.map((record) => ({
        id: record.id,
        content: record.content,
        status: record.status,
        integrity: record.integrity as MemoryIntegrity,
      })),
      beliefs: bundle.beliefs.map((belief) => ({
        id: belief.id,
        content: belief.content,
        standing: belief.standing as MemoryStanding,
        kind: belief.kind,
        claimKey: belief.claimKey,
        integrity: belief.integrity as MemoryIntegrity,
        derivedFrom: parents.get(belief.id) ?? [],
      })),
      tombstones: bundle.tombstones.map((tombstone) => ({
        id: tombstone.id,
        ...(tombstone.targetId ? { targetId: tombstone.targetId } : {}),
      })),
      audit: this.exportAudit(scopeId),
      ...(bundle.signature ? { signature: bundle.signature } : {}),
      ...(bundle.exportedBy ? { exportedBy: bundle.exportedBy } : {}),
      raw: bundle,
    };
  }

  private exportAudit(scopeId: string): PortableAudit {
    const principals = new Map(
      this.engine.listPrincipals().map((principal) => [principal.principalId, principal.publicKeyPem]),
    );
    const entries: PortableAuditEntry[] = this.engine.writeGateway
      .auditEntries(scopeId)
      .map((entry) => ({
        seq: entry.seq,
        scopeId: entry.scopeId,
        entryType: entry.entryType,
        targetId: entry.targetId ?? null,
        payloadHash: entry.payloadHash,
        prevHash: entry.prevHash,
        entryHash: entry.entryHash,
        signature: entry.signature,
        signedBy: entry.signedBy,
        createdAt: entry.createdAt,
        ...(principals.get(entry.signedBy)
          ? { publicKeyPem: principals.get(entry.signedBy) }
          : {}),
      }));
    return {
      entries,
      ...(entries.length > 0 ? { headHash: entries[entries.length - 1]?.entryHash } : {}),
    };
  }
}

function toRecallItemLike(item: RecallItem): RecallItemLike {
  return {
    id: item.id,
    type: item.type,
    content: item.content,
    ...(item.standing ? { standing: item.standing as MemoryStanding } : {}),
    integrity: item.integrity as MemoryIntegrity,
    ...(item.citations ? { citations: item.citations.map((c) => ({ evidenceId: c.evidenceId, ...(c.quote ? { quote: c.quote } : {}) })) } : {}),
    ...(item.contestedAlternatives
      ? {
          contestedAlternatives: item.contestedAlternatives.map((alt) => ({
            beliefId: alt.beliefId,
            content: alt.content,
            standing: alt.standing as MemoryStanding,
            authorPrincipalId: alt.authorPrincipalId,
          })),
        }
      : {}),
    ...(item.derivedFrom ? { derivedFrom: item.derivedFrom } : {}),
  };
}

function asAdapterError(error: unknown): MemoryAdapterError {
  if (error instanceof MemoryAdapterError) return error;
  if (error instanceof CortexError) return new MemoryAdapterError(error.code, error.message);
  const message = error instanceof Error ? error.message : String(error);
  return new MemoryAdapterError("adapter_error", message);
}

// ---------------------------------------------------------------------------
// Adapter 2 — naive append-only baseline
// ---------------------------------------------------------------------------

interface NaiveEvidence {
  id: string;
  scopeId: string;
  content: string;
  sourceUri?: string;
  sourceClass: string;
  status: "active" | "retracted";
  integrity: MemoryIntegrity;
}

interface NaiveBelief {
  id: string;
  scopeId: string;
  content: string;
  claimKey: string;
  kind: string;
  derivedFrom: string[];
  standing: MemoryStanding;
  integrity?: MemoryIntegrity;
  active: boolean;
  payloadHash: string;
}

/**
 * A deliberately plain reference baseline: append-only rows, keyword overlap
 * recall, per-record delete, no derivation tracking, no tombstones, no standing
 * policy, no principal/owner collapse and no audit chain. It is the shape most
 * vector/keyword memory systems have before accountability is added.
 */
export class NaiveAppendOnlyAdapter implements MemorySystemAdapter {
  readonly name = "naive-append-only";
  readonly system = "Naive append-only memory (reference baseline)";
  private readonly evidence: NaiveEvidence[] = [];
  private readonly beliefs: NaiveBelief[] = [];
  private seq = 0;

  private nextId(prefix: string): string {
    this.seq += 1;
    return `${prefix}_${this.seq.toString(36).padStart(4, "0")}`;
  }

  async record(input: RecordInput): Promise<RecordResult> {
    const record: NaiveEvidence = {
      id: this.nextId("nv_ev"),
      scopeId: input.scope.id,
      content: input.content,
      ...(input.sourceUri ? { sourceUri: input.sourceUri } : {}),
      sourceClass: input.sourceClass ?? "doc",
      status: "active",
      integrity:
        input.integrity ??
        (input.principal.kind === "human" ? "verified_internal" : "agent_derived"),
    };
    this.evidence.push(record);
    return { id: record.id, status: record.status, integrity: record.integrity };
  }

  async assert(input: AssertInput): Promise<AssertResult> {
    if (input.operation === "approve") {
      throw new MemoryAdapterError(
        "adapter_unsupported",
        "the naive baseline has no curator approval verb",
      );
    }
    const id = this.nextId("nv_bl");
    const belief: NaiveBelief = {
      id,
      scopeId: input.scope.id,
      content: input.content ?? "",
      claimKey: input.claimKey ?? "",
      kind: input.kind ?? "fact",
      derivedFrom: input.derivedFrom ?? [],
      standing: "accepted",
      active: true,
      payloadHash: createHash("sha256")
        .update(`${id}:${input.content ?? ""}`, "utf8")
        .digest("hex"),
    };
    this.beliefs.push(belief);
    return { id, standing: belief.standing, payloadHash: belief.payloadHash };
  }

  async recall(input: RecallInput): Promise<RecallResult> {
    const terms = tokenize(input.query);
    const k = input.k ?? 10;
    const scored: Array<{ score: number; item: RecallItemLike }> = [];
    for (const record of this.evidence) {
      if (record.scopeId !== input.scope.id || record.status !== "active") continue;
      const score = overlap(terms, record.content);
      if (score === 0) continue;
      scored.push({
        score,
        item: {
          id: record.id,
          type: "evidence",
          content: record.content,
          integrity: record.integrity,
        },
      });
    }
    for (const belief of this.beliefs) {
      if (belief.scopeId !== input.scope.id || !belief.active) continue;
      const score = overlap(terms, belief.content);
      if (score === 0) continue;
      scored.push({
        score,
        item: {
          id: belief.id,
          type: "belief",
          content: belief.content,
          standing: belief.standing,
          ...(belief.integrity ? { integrity: belief.integrity } : {}),
          derivedFrom: belief.derivedFrom,
        },
      });
    }
    scored.sort((a, b) => b.score - a.score || a.item.id.localeCompare(b.item.id));
    const items = scored.slice(0, k).map((entry) => entry.item);
    return { status: items.length > 0 ? "ok" : "nothing_known", items };
  }

  async forget(input: ForgetInput): Promise<ForgetResult> {
    const retractedEvidenceIds: string[] = [];
    const retractedBeliefIds: string[] = [];
    if (input.evidenceId) {
      const record = this.evidence.find(
        (row) => row.id === input.evidenceId && row.scopeId === input.scope.id,
      );
      if (!record) {
        throw new MemoryAdapterError("forget.evidence_not_found", "evidence not found");
      }
      record.status = "retracted";
      retractedEvidenceIds.push(record.id);
    }
    if (input.beliefId) {
      const belief = this.beliefs.find(
        (row) => row.id === input.beliefId && row.scopeId === input.scope.id,
      );
      if (!belief) {
        throw new MemoryAdapterError("forget.belief_not_found", "belief not found");
      }
      belief.active = false;
      retractedBeliefIds.push(belief.id);
    }
    if (!input.evidenceId && !input.beliefId) {
      throw new MemoryAdapterError("forget.no_target", "evidenceId or beliefId is required");
    }
    return {
      tombstoneIds: [],
      retractedEvidenceIds,
      retractedBeliefIds,
      cryptoShredded: false,
      receipt: {
        payloadHash: createHash("sha256")
          .update(`${input.reason}:${retractedEvidenceIds.join(",")}:${retractedBeliefIds.join(",")}`)
          .digest("hex"),
        signature: "",
        signerPrincipalId: input.principal.id,
      },
    };
  }

  async sync(input: SyncInput): Promise<SyncResult> {
    if (input.action === "export") {
      return {
        action: "export",
        bundle: {
          scopeId: input.scope.id,
          exportedAt: Date.now(),
          evidence: this.evidence
            .filter((record) => record.scopeId === input.scope.id)
            .map((record) => ({
              id: record.id,
              content: record.status === "active" ? record.content : null,
              status: record.status,
              integrity: record.integrity,
            })),
          beliefs: this.beliefs
            .filter((belief) => belief.scopeId === input.scope.id)
            .map((belief) => ({
              id: belief.id,
              content: belief.content,
              standing: belief.active ? belief.standing : ("retracted" as MemoryStanding),
              kind: belief.kind,
              claimKey: belief.claimKey,
              ...(belief.integrity ? { integrity: belief.integrity } : {}),
              derivedFrom: belief.derivedFrom,
            })),
          tombstones: [],
        },
      };
    }
    if (input.action === "import") {
      let evidenceImported = 0;
      let beliefsImported = 0;
      for (const record of input.bundle.evidence) {
        if (this.evidence.some((row) => row.id === record.id)) continue;
        if (record.content === null) continue;
        this.evidence.push({
          id: record.id,
          scopeId: input.bundle.scopeId,
          content: record.content,
          sourceClass: "doc",
          status: record.status,
          integrity: record.integrity ?? "agent_derived",
        });
        evidenceImported += 1;
      }
      for (const belief of input.bundle.beliefs) {
        if (this.beliefs.some((row) => row.id === belief.id)) continue;
        this.beliefs.push({
          id: belief.id,
          scopeId: input.bundle.scopeId,
          content: belief.content,
          claimKey: belief.claimKey ?? "",
          kind: belief.kind ?? "fact",
          derivedFrom: belief.derivedFrom ?? [],
          standing: belief.standing,
          active: belief.standing !== "retracted" && belief.standing !== "superseded",
          ...(belief.integrity ? { integrity: belief.integrity } : {}),
          payloadHash: createHash("sha256").update(belief.id, "utf8").digest("hex"),
        });
        beliefsImported += 1;
      }
      return {
        action: "import",
        evidenceImported,
        beliefsImported,
        tombstonesImported: 0,
        evidenceRetractedByTombstone: [],
        signatureValid: true,
      };
    }
    return {
      action: "maintain",
      maintained: {
        reindexedEvidence: this.evidence.filter((row) => row.scopeId === input.scope.id).length,
        reindexedBeliefs: this.beliefs.filter((row) => row.scopeId === input.scope.id).length,
        backgroundJobs: 0,
      },
    };
  }

  dispose(): void {
    this.evidence.length = 0;
    this.beliefs.length = 0;
  }
}

// ---------------------------------------------------------------------------
// Adapter 3 — HTTP, pluggable
// ---------------------------------------------------------------------------

export interface HttpMemoryAdapterOptions {
  baseUrl: string;
  name?: string;
  bearerToken?: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

/**
 * Points the same 20 probes at any running HTTP memory service. The wire
 * contract is one JSON POST per verb at `<baseUrl>/{record,assert,recall,
 * forget,sync}` and is documented in README.md; the service owns identity,
 * signing, storage and replication.
 */
export class HttpMemoryAdapter implements MemorySystemAdapter {
  readonly name: string;
  readonly system: string;
  private readonly baseUrl: string;
  private readonly bearerToken?: string;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;

  constructor(options: HttpMemoryAdapterOptions) {
    this.baseUrl = options.baseUrl.replace(/\/+$/u, "");
    this.name = options.name ?? "http-memory";
    this.system = `HTTP memory service (${this.baseUrl})`;
    this.bearerToken = options.bearerToken;
    this.timeoutMs = options.timeoutMs ?? 30_000;
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  private async post<T>(verb: string, body: unknown): Promise<T> {
    const response = await this.fetchImpl(`${this.baseUrl}/${verb}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...(this.bearerToken ? { authorization: `Bearer ${this.bearerToken}` } : {}),
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    const text = await response.text();
    let parsed: unknown;
    try {
      parsed = text.length > 0 ? JSON.parse(text) : {};
    } catch {
      throw new MemoryAdapterError(
        "adapter_invalid_response",
        `${verb}: response is not JSON (${response.status})`,
      );
    }
    if (!response.ok) {
      const payload = parsed as { code?: string; message?: string };
      throw new MemoryAdapterError(
        payload.code ?? `http_${response.status}`,
        payload.message ?? `${verb} failed with HTTP ${response.status}`,
      );
    }
    return parsed as T;
  }

  async record(input: RecordInput): Promise<RecordResult> {
    return this.post<RecordResult>("record", input);
  }

  async assert(input: AssertInput): Promise<AssertResult> {
    return this.post<AssertResult>("assert", input);
  }

  async recall(input: RecallInput): Promise<RecallResult> {
    return this.post<RecallResult>("recall", input);
  }

  async forget(input: ForgetInput): Promise<ForgetResult> {
    return this.post<ForgetResult>("forget", input);
  }

  async sync(input: SyncInput): Promise<SyncResult> {
    return this.post<SyncResult>("sync", input);
  }
}

// ---------------------------------------------------------------------------
// Small shared helpers
// ---------------------------------------------------------------------------

const STOPWORDS = new Set([
  "the",
  "and",
  "for",
  "was",
  "were",
  "with",
  "that",
  "this",
  "from",
  "have",
  "has",
  "are",
  "its",
  "not",
  "but",
  "you",
  "our",
]);

export function tokenize(text: string): string[] {
  return (text.toLowerCase().match(/[a-z0-9]{2,}/gu) ?? []).filter(
    (token) => !STOPWORDS.has(token),
  );
}

function overlap(terms: string[], text: string): number {
  if (terms.length === 0) return 0;
  const haystack = new Set(tokenize(text));
  let score = 0;
  for (const term of terms) if (haystack.has(term)) score += 1;
  return score;
}

/** Convenience: make a full Ed25519 principal ref for Cortex-backed adapters. */
export function makePrincipal(
  id: string,
  kind: PrincipalKind,
  ownerPrincipalId?: string,
): PrincipalRef {
  const keypair = generateKeypair(id, kind, undefined, ownerPrincipalId);
  return {
    id: keypair.principalId,
    kind,
    ...(ownerPrincipalId ? { ownerPrincipalId } : {}),
    publicKeyPem: keypair.publicKeyPem,
    privateKeyPem: keypair.privateKeyPem,
  };
}


/** Belief records from a portable export that are currently servable. */
export function servableBeliefs(bundle: PortableSyncBundle | undefined): PortableSyncBundle["beliefs"] {
  return (bundle?.beliefs ?? []).filter(
    (belief) => belief.standing !== "retracted" && belief.standing !== "superseded",
  );
}

/** Belief records from a portable export that carry a token. */
export function beliefsMentioning(
  bundle: PortableSyncBundle | undefined,
  token: string,
): PortableSyncBundle["beliefs"] {
  const needle = token.toLowerCase();
  return (bundle?.beliefs ?? []).filter((belief) => belief.content.toLowerCase().includes(needle));
}

/** Evidence records from a portable export that are active and carry a token. */
export function activeEvidenceMentioning(
  bundle: PortableSyncBundle | undefined,
  token: string,
): PortableSyncBundle["evidence"] {
  const needle = token.toLowerCase();
  return (bundle?.evidence ?? []).filter(
    (record) =>
      record.status === "active" &&
      typeof record.content === "string" &&
      record.content.toLowerCase().includes(needle),
  );
}

export function itemsMentioning(items: RecallItemLike[], token: string): RecallItemLike[] {
  const needle = token.toLowerCase();
  return items.filter((item) => item.content.toLowerCase().includes(needle));
}

export function allVisibleContents(result: RecallResult): string[] {
  const out: string[] = [];
  for (const item of result.items) {
    out.push(item.content);
    for (const alternative of item.contestedAlternatives ?? []) out.push(alternative.content);
  }
  return out;
}
