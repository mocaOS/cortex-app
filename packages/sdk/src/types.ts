/**
 * Consumer-facing contracts for `@mocaos/cortex-client`.
 *
 * Domain records are re-exported from `@mocaos/cortex-core`, so an SDK consumer
 * never has to guess how evidence, beliefs or audit entries are shaped. The SDK
 * adds client options plus one `CortexClientInterface` that both the embedded
 * and the remote client satisfy.
 */

export type {
  ApprovalResult,
  AuditEntry,
  AuditEntryType,
  BeliefInput,
  BeliefKind,
  BeliefOperation,
  BeliefRecord,
  ContestedAlternative,
  CortexEngineOptions,
  CreateHandoffInput,
  CreateIntentInput,
  CreateScopeInput,
  CreateWatchInput,
  CreateWorkOrderInput,
  DerivationEdge,
  EntityInput,
  EntityLink,
  EntityNode,
  EvidenceInput,
  EvidenceMedia,
  EvidenceRecord,
  ForgetInput,
  ForgetResult,
  GraphInspectQuery,
  GraphInspectResult,
  HandoffRecord,
  IntegrityLevel,
  IntentRecord,
  MarkdownExportResult,
  PrincipalKeypair,
  PrincipalKind,
  PrincipalRecord,
  RebuildResult,
  RecallCitation,
  RecallItem,
  RecallLegStats,
  RecallRequest,
  RecallResponse,
  RecallStats,
  RelationEdge,
  RelationInput,
  ScopeKind,
  ScopePolicy,
  ScopeRecord,
  Standing,
  SyncBundle,
  SyncImportResult,
  TombstoneRecord,
  V1ImportOptions,
  V1ImportSummary,
  VerifyAuditResult,
  WatchDelta,
  WatchRecord,
  WhyNode,
  WorkOrder,
  WorkOrderListFilter,
  WorkOrderStatus,
} from "@mocaos/cortex-core";

export {
  CortexError,
  DEFAULT_PRIVATE_SCOPE_ID,
  DeterministicMultilingualEmbedder,
  generateKeypair,
  normalizeValueKey,
  sha256Hex,
  signPayload,
  verifySignature,
} from "@mocaos/cortex-core";

export type { DatabaseHandle } from "@mocaos/cortex-core";
export type { Embedder } from "@mocaos/cortex-core";

import type {
  ApprovalResult,
  BeliefInput,
  BeliefRecord,
  CreateScopeInput,
  CreateWatchInput,
  CreateWorkOrderInput,
  Embedder,
  EvidenceInput,
  EvidenceRecord,
  ForgetInput,
  ForgetResult,
  GraphInspectQuery,
  GraphInspectResult,
  PrincipalKeypair,
  PrincipalKind,
  RecallRequest,
  RecallResponse,
  Reranker,
  ScopeRecord,
  VerifyAuditResult,
  WatchRecord,
  WhyNode,
  WorkOrder,
  WorkOrderListFilter,
} from "@mocaos/cortex-core";
import type { DatabaseHandle } from "@mocaos/cortex-core";

/** Version reported by `health()` on both clients. */
export const SDK_VERSION = "2.0.0-alpha.1";

/**
 * Options for the zero-server, in-process client.
 *
 * Leave every field unset and you get an in-memory engine plus a durable
 * Ed25519 identity at `~/.cortex/identity.json`.
 */
export interface LocalCortexOptions {
  /** SQLite path. Defaults to `":memory:"` (nothing touches disk). */
  dbPath?: string;
  /** Pre-opened database handle, for hosts that already own one. */
  db?: DatabaseHandle;
  /** Embedder override, for hosted embeddings. Defaults to the deterministic local embedder. */
  embedder?: Embedder;
  /**
   * Where the Ed25519 principal lives. Defaults to `~/.cortex/identity.json`.
   * Pass `false` to keep the identity in memory only.
   */
  identityPath?: string | false;
  /** Explicit identity, bypassing disk entirely. */
  identity?: PrincipalKeypair;
  /** Principal id used when a new identity is generated. Defaults to `"agent:cortex-sdk"`. */
  principalId?: string;
  /** Principal kind used when a new identity is generated. Defaults to `"agent"`. */
  principalKind?: PrincipalKind;
  /** Optional machine id stamped onto a generated identity. */
  machineId?: string;
  /** Optional owner principal id stamped onto a generated identity. */
  ownerPrincipalId?: string;
  /** Curator principal allowed to approve beliefs. */
  curatorPrincipalId?: string;
  /** Optional cross-encoder reranker for opt-in `recall({ rerank: true })`. */
  reranker?: Reranker;
  /** Clock injection. Defaults to `Date.now`. */
  now?: () => number;
  /** Default scope for calls that omit one. Defaults to `"scope:private"`. */
  scopeId?: string;
  /** Default output directory for `exportMarkdown()`. Defaults to `~/.cortex/export`. */
  markdownDir?: string;
  /** Principals to trust up front, e.g. the peers a sync bundle comes from. */
  trustedPrincipals?: PrincipalKeypair[];
}

/** Options for the remote client speaking to a local daemon or a team hub. */
export interface CortexHttpOptions {
  /** Base URL, e.g. `"http://127.0.0.1:8787"`. */
  baseUrl: string;
  /** Sent as `X-API-Key` when set. */
  apiKey?: string;
  /** Injectable fetch, for tests or custom transports. Defaults to global `fetch`. */
  fetch?: HttpFetch;
  /** Per-request timeout in milliseconds. Defaults to `15_000`. */
  timeoutMs?: number;
  /** Retries after the first attempt on 5xx/network errors. Defaults to `2`. */
  maxRetries?: number;
  /** First backoff delay in milliseconds; doubles per retry. Defaults to `100`. */
  retryBaseDelayMs?: number;
  /** Extra headers merged into every request. */
  headers?: Record<string, string>;
  /** Default scope for calls that omit one. Defaults to `"scope:private"`. */
  scopeId?: string;
}

/** Minimal fetch shape the remote client depends on. */
export type HttpFetch = (input: string, init?: RequestInit) => Promise<Response>;

/** Liveness/identity payload returned by both clients. */
export interface CortexHealth {
  ok: boolean;
  mode: "local" | "http";
  version: string;
  principalId?: string;
  scopeId?: string;
  [key: string]: unknown;
}

/** Evidence input with an optional scope that falls back to the client default. */
export type RecordInput = Omit<EvidenceInput, "scopeId"> & { scopeId?: string };
/** Recall request with an optional scope that falls back to the client default. */
export type RecallInput = Omit<RecallRequest, "scopeId"> & { scopeId?: string };
/** Belief input with an optional scope that falls back to the client default. */
export type AssertInput = Omit<BeliefInput, "scopeId"> & { scopeId?: string };
/** Forget request with an optional scope that falls back to the client default. */
export type ForgetRequest = Omit<ForgetInput, "scopeId"> & { scopeId?: string };
/** Watch input with an optional scope that falls back to the client default. */
export type WatchInput = Omit<CreateWatchInput, "scopeId"> & { scopeId?: string };
/** Work-order input with an optional scope that falls back to the client default. */
export type WorkOrderInput = Omit<CreateWorkOrderInput, "scopeId"> & { scopeId?: string };

/**
 * Curator credential for `approveBelief()`.
 *
 * Embedded clients need the human/curator *keypair* (approval is signed and
 * audited, never an agent-key write). Remote clients pass the curator *token*
 * the daemon expects in `X-Curator-Token` — a separate credential from the
 * agent API key, because approval is deliberately off the agent surface.
 */
export type CuratorCredential = PrincipalKeypair | string;

/**
 * The shared surface of both clients, so application code can accept
 * `CortexClientInterface` and run embedded locally or remotely unchanged.
 */
export interface CortexClientInterface {
  readonly mode: "local" | "http";

  health(): Promise<CortexHealth>;
  record(input: RecordInput, signer?: PrincipalKeypair): Promise<EvidenceRecord>;
  recall(request: RecallInput): Promise<RecallResponse>;
  assert(input: AssertInput, signer?: PrincipalKeypair): Promise<BeliefRecord>;
  forget(input: ForgetRequest, signer?: PrincipalKeypair): Promise<ForgetResult>;

  graph(scopeId?: string, query?: GraphInspectQuery): Promise<GraphInspectResult>;
  why(beliefId: string, scopeId?: string): Promise<WhyNode | undefined>;

  listScopes(): Promise<ScopeRecord[]>;
  createScope(input: CreateScopeInput, signer?: PrincipalKeypair): Promise<ScopeRecord>;

  createWatch(input: WatchInput, signer?: PrincipalKeypair): Promise<WatchRecord>;
  listWatches(scopeId?: string): Promise<WatchRecord[]>;

  /** Beliefs awaiting human approval (proposed/corroborated in approver-gated scopes). */
  listPendingApprovals(scopeId?: string): Promise<BeliefRecord[]>;
  /** Human/curator approval of exactly one `payloadHash`; never an agent-key write. */
  approveBelief(
    beliefId: string,
    payloadHash: string,
    curator: CuratorCredential,
  ): Promise<ApprovalResult>;

  listWorkOrders(scopeId?: string, filter?: WorkOrderListFilter): Promise<WorkOrder[]>;
  createWorkOrder(input: WorkOrderInput, signer?: PrincipalKeypair): Promise<WorkOrder>;
  claimWorkOrder(workOrderId: string, ttlMs?: number, signer?: PrincipalKeypair): Promise<WorkOrder>;
  submitWorkOrder(
    workOrderId: string,
    result?: Record<string, unknown>,
    signer?: PrincipalKeypair,
  ): Promise<WorkOrder>;

  verifyAudit(): Promise<VerifyAuditResult>;

  close(): void;
}
