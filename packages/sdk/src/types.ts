/**
 * Consumer-facing contracts for `@mocaos/cortex-client`.
 *
 * Domain records are re-exported from `@mocaos/cortex-core`, so an SDK consumer
 * never has to guess how evidence, beliefs or audit entries are shaped. The SDK
 * adds client options plus one `CortexClientInterface` that both the embedded
 * and the remote client satisfy.
 */

export type {
  ApiKeyRecord,
  ApiKeyRole,
  ApprovalResult,
  AuditEntry,
  AuditEntryType,
  BeliefInput,
  BeliefKind,
  BeliefOperation,
  BeliefRecord,
  CommunitySearchHit,
  CommunitySearchResult,
  ContestedAlternative,
  CortexEngineOptions,
  CreateApiKeyInput,
  CreateApiKeyResult,
  CreateHandoffInput,
  CreateIntentInput,
  CreateScopeInput,
  CreateWatchInput,
  CreateWorkOrderInput,
  DerivationEdge,
  EntityInput,
  EntityLink,
  EntityLookupEvidence,
  EntityLookupMatch,
  EntityLookupNeighbor,
  EntityLookupResult,
  EntityNode,
  EvidenceInput,
  EvidenceMedia,
  EvidenceRecord,
  ForgetBySourceResult,
  ForgetInput,
  ForgetResult,
  GraphCoreEdge,
  GraphCoreNode,
  GraphCoreOptions,
  GraphCoreResult,
  GraphCoreStats,
  GraphInspectQuery,
  GraphInspectResult,
  GraphNeighborhoodDoc,
  GraphNeighborhoodOptions,
  GraphNeighborhoodResult,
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
  ReembedOptions,
  ReembedProgress,
  RelationEdge,
  RelationInput,
  ScopeDocumentSourceType,
  ScopeDocumentSummary,
  ScopeDocumentsOptions,
  ScopeDocumentsResult,
  ScopeKind,
  ScopePolicy,
  ScopeRecord,
  Standing,
  SyncBundle,
  SyncImportResult,
  TombstoneRecord,
  UpdateApiKeyInput,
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
  CommunitySearchResult,
  CreateScopeInput,
  CreateWatchInput,
  CreateWorkOrderInput,
  Embedder,
  EntityLookupResult,
  EvidenceInput,
  EvidenceRecord,
  ForgetBySourceResult,
  ForgetInput,
  ForgetResult,
  GraphCoreOptions,
  GraphCoreResult,
  GraphInspectQuery,
  GraphInspectResult,
  GraphNeighborhoodOptions,
  GraphNeighborhoodResult,
  PrincipalKeypair,
  PrincipalKind,
  RecallRequest,
  RecallResponse,
  Reranker,
  ReembedProgress,
  ScopeDocumentsOptions,
  ScopeDocumentsResult,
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

/** A daemon's capability tier: Basic, Improved, Embeddings or Full Stack. */
export type CortexTier = "basic" | "improved" | "embeddings" | "full";

/**
 * Three-light capability view reported under `/health`.
 *
 * Each light reflects a successful probe or a completed artifact, never the
 * mere existence of a route, so a down endpoint reads as `active: false`.
 */
export interface HealthCapabilities {
  tier: CortexTier;
  tierLabel: string;
  reranker: {
    active: boolean;
    mode: "cpu" | "gpu" | "off";
    model: string | null;
  };
  embeddings: {
    active: boolean;
    mode: string;
    model: string | null;
    concurrency: number;
  };
  llmIngestion: {
    active: boolean;
    model: string | null;
    concurrency: number;
    autoEnrich: boolean;
  };
}

/** Liveness/identity payload returned by both clients. */
export interface CortexHealth {
  ok: boolean;
  mode: "local" | "http";
  version: string;
  principalId?: string;
  scopeId?: string;
  /** Present on daemons that expose the 3-light capability contract. */
  capabilities?: HealthCapabilities;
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

/** Scope-aware options for `graphCore()`. */
export type GraphCoreInput = GraphCoreOptions & { scope?: string };
/** Scope-aware options for `graphNeighborhood()`. */
export type GraphNeighborhoodInput = GraphNeighborhoodOptions & { scope?: string };
/** Scope-aware options for `lookupEntity()`. */
export interface LookupEntityOptions {
  scope?: string;
  limit?: number;
  neighborLimit?: number;
  evidenceLimit?: number;
}
/** Scope-aware options for `searchCommunities()`. */
export interface CommunitySearchOptions {
  scope?: string;
  limit?: number;
}
/** Scope-aware options for `listDocuments()`. */
export type ListDocumentsOptions = ScopeDocumentsOptions & { scope?: string };
/** Scope-aware options for `deleteDocument()`. */
export interface DeleteDocumentOptions {
  scope?: string;
  reason?: string;
}

/** Options for `CortexHttpClient.listApiKeys()`. */
export interface ListApiKeysOptions {
  includeRevoked?: boolean;
}

/** Body for `CortexHttpClient.connectGithubSource()`. */
export interface ConnectGithubSourceInput {
  scopeId?: string;
  name?: string;
  repoUrl: string;
  branch?: string;
  globs?: string[];
  token?: string;
  autoSyncMinutes?: number;
}

/** Loose record for GitHub source responses (connections are daemon-shaped). */
export type GithubSourceRecord = Record<string, unknown>;

/** Lifecycle state of a background daemon job. */
export type BackgroundJobStatus = "running" | "completed" | "failed";

/** Enrichment mode: full extraction, or community summaries only. */
export type EnrichMode = "full" | "communities";

/** Options for `CortexHttpClient.enrichScope()`. */
export interface EnrichScopeOptions {
  scopeId?: string;
  concurrency?: number;
  chunksPerCall?: number;
  mode?: EnrichMode;
  maxChunks?: number;
  extractBeliefs?: boolean;
}

/** Options for `CortexHttpClient.enrichStatus()`. */
export interface EnrichStatusOptions {
  jobId?: string;
  scope?: string;
}

/** Options for `CortexHttpClient.reembedScope()`. */
export interface ReembedScopeOptions {
  scopeId?: string;
  concurrency?: number;
  batchSize?: number;
  force?: boolean;
}

/** Options for `CortexHttpClient.reembedStatus()`. */
export interface ReembedStatusOptions {
  jobId?: string;
  scope?: string;
}

/**
 * Progress snapshot of a background LLM enrichment job. Field names mirror the
 * daemon's worker progress so no translation layer is required.
 */
export interface EnrichProgress {
  phase: string;
  concurrency: number;
  totalChunks: number;
  processedChunks: number;
  skippedChunks: number;
  failedChunks: number;
  entitiesUpserted: number;
  relationsUpserted: number;
  beliefsAsserted: number;
  aliasesMerged: number;
  communitiesSummarized: number;
  inputTokens: number;
  outputTokens: number;
  elapsedMs: number;
}

/** `POST /v1/enrich` — the job started (or already running) for a scope. */
export interface EnrichJobResponse {
  success: boolean;
  jobId: string;
  scopeId: string;
  status: BackgroundJobStatus;
  concurrency?: number;
  mode?: EnrichMode;
  alreadyRunning?: boolean;
  startedAt?: number;
  code?: string;
  error?: string;
}

/** One background enrichment job as reported by the status route. */
export interface EnrichJobSnapshot {
  jobId: string;
  scopeId: string;
  status: BackgroundJobStatus;
  mode?: EnrichMode;
  progress?: EnrichProgress;
  error?: string;
  startedAt?: number;
  finishedAt?: number;
}

/** Current enrichment artifacts in a scope (typed entities, relations, summaries). */
export interface EnrichScopeCounts {
  entities: number;
  relations: number;
  communitySummaries: number;
}

/** `GET /v1/enrich/status` — job state plus live artifact counts. */
export interface EnrichStatusResponse {
  success: boolean;
  scopeId?: string;
  job?: EnrichJobSnapshot;
  counts?: EnrichScopeCounts;
  code?: string;
  error?: string;
}

/** `POST /v1/reembed` — the vector backfill job started (or already running). */
export interface ReembedJobResponse {
  success: boolean;
  jobId: string;
  scopeId: string;
  status: BackgroundJobStatus;
  concurrency?: number;
  batchSize?: number;
  force?: boolean;
  alreadyRunning?: boolean;
  startedAt?: number;
  code?: string;
  error?: string;
}

/** One background re-embed job as reported by the status route. */
export interface ReembedJobSnapshot {
  jobId: string;
  scopeId: string;
  status: BackgroundJobStatus;
  progress?: ReembedProgress;
  error?: string;
  startedAt?: number;
  finishedAt?: number;
}

/** `GET /v1/reembed/status` — job state plus the live `ReembedProgress`. */
export interface ReembedStatusResponse {
  success: boolean;
  scopeId?: string;
  job?: ReembedJobSnapshot;
  code?: string;
  error?: string;
}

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

  /** Fast SQL-driven core subgraph: highest-degree nodes and the real edges between them. */
  graphCore(options?: GraphCoreInput): Promise<GraphCoreResult>;
  /** One-hop neighborhood around `entityId` or `entity`, plus cross-edges and source docs. */
  graphNeighborhood(options?: GraphNeighborhoodInput): Promise<GraphNeighborhoodResult>;
  /** Indexed entity lookup with neighbour and evidence passage previews. */
  lookupEntity(query: string, options?: LookupEntityOptions): Promise<EntityLookupResult>;
  /** Search detected thematic communities by label/member query. */
  searchCommunities(query: string, options?: CommunitySearchOptions): Promise<CommunitySearchResult>;

  /** Paginated, searchable list of distinct active source documents in a scope. */
  listDocuments(options?: ListDocumentsOptions): Promise<ScopeDocumentsResult>;
  /** Retract every active chunk of one source document through the `forget` cascade. */
  deleteDocument(sourceUri: string, options?: DeleteDocumentOptions): Promise<ForgetBySourceResult>;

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
