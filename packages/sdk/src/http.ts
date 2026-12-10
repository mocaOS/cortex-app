/**
 * Remote Cortex client over plain `fetch`.
 *
 * Zero dependencies beyond the platform. Works against a local daemon or a
 * shared team hub and speaks the same `/v1/*` JSON surface the MCP server and
 * the Python adapter expose, so a route implemented once is callable everywhere.
 */

import {
  DEFAULT_PRIVATE_SCOPE_ID,
} from "@mocaos/cortex-core";
import type {
  ApiKeyRecord,
  ApprovalResult,
  BeliefRecord,
  CommunitySearchResult,
  CreateApiKeyInput,
  CreateApiKeyResult,
  CreateScopeInput,
  EntityLookupResult,
  EvidenceRecord,
  ForgetBySourceResult,
  ForgetResult,
  GraphCoreResult,
  GraphInspectQuery,
  GraphInspectResult,
  GraphNeighborhoodResult,
  PrincipalKeypair,
  RecallResponse,
  ScopeDocumentsResult,
  ScopeRecord,
  UpdateApiKeyInput,
  VerifyAuditResult,
  WatchRecord,
  WhyNode,
  WorkOrder,
  WorkOrderListFilter,
} from "@mocaos/cortex-core";

import {
  SDK_VERSION,
  type AssertInput,
  type CommunitySearchOptions,
  type ConnectGithubSourceInput,
  type CortexClientInterface,
  type CortexHealth,
  type CortexHttpOptions,
  type CortexProfile,
  type CuratorCredential,
  type DeleteDocumentOptions,
  type EnrichJobResponse,
  type EnrichScopeOptions,
  type EnrichStatusOptions,
  type EnrichStatusResponse,
  type ForgetRequest,
  type GithubSourceRecord,
  type GraphCoreInput,
  type GraphNeighborhoodInput,
  type HttpFetch,
  type ListApiKeysOptions,
  type ListDocumentsOptions,
  type LookupEntityOptions,
  type ProfileOptions,
  type RecallInput,
  type RecordInput,
  type ReembedJobResponse,
  type ReembedScopeOptions,
  type ReembedStatusOptions,
  type ReembedStatusResponse,
  type WatchInput,
  type WorkOrderInput,
} from "./types.ts";
import { CortexProfileFacade } from "./facade.ts";

/** Typed failure raised by the remote client. */
export class CortexHttpError extends Error {
  readonly code: string;
  readonly status?: number;
  readonly method: string;
  readonly path: string;
  readonly detail?: string;
  readonly retryable: boolean;

  constructor(
    message: string,
    init: {
      code: string;
      method: string;
      path: string;
      status?: number;
      detail?: string;
      retryable?: boolean;
      cause?: unknown;
    },
  ) {
    super(message, init.cause !== undefined ? { cause: init.cause } : undefined);
    this.name = "CortexHttpError";
    this.code = init.code;
    this.method = init.method;
    this.path = init.path;
    this.retryable = init.retryable ?? false;
    if (init.status !== undefined) this.status = init.status;
    if (init.detail !== undefined) this.detail = init.detail;
  }
}

const DEFAULT_TIMEOUT_MS = 15_000;
const DEFAULT_MAX_RETRIES = 2;
const DEFAULT_RETRY_BASE_DELAY_MS = 100;
const MAX_DETAIL_CHARS = 400;

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function asObject(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

/**
 * Page-level coverage for a daemon that predates the scope-wide `coverage`
 * block. It describes exactly the returned page, never a scope-wide claim —
 * `graphComplete` is therefore always `false`, because one page of documents
 * cannot prove the whole scope is enriched.
 */
function documentsCoverageFallback(
  documents: ScopeDocumentsResult["documents"],
): ScopeDocumentsResult["coverage"] {
  let tierD = 0;
  let partial = 0;
  let embedded = 0;
  let basic = 0;
  let totalChunks = 0;
  let embeddedChunks = 0;
  let enrichedChunks = 0;
  for (const document of documents) {
    totalChunks += document.chunkCount;
    embeddedChunks += document.embeddedChunks ?? 0;
    enrichedChunks += document.enrichedChunks ?? 0;
    switch (document.enrichmentStatus) {
      case "tier_d":
        tierD += 1;
        break;
      case "partial":
        partial += 1;
        break;
      case "embedded":
        embedded += 1;
        break;
      default:
        basic += 1;
        break;
    }
  }
  return {
    totalDocuments: documents.length,
    tierDDocuments: tierD,
    partialDocuments: partial,
    embeddedDocuments: embedded,
    basicDocuments: basic,
    unenrichedDocuments: Math.max(0, documents.length - tierD),
    totalChunks,
    embeddedChunks,
    enrichedChunks,
    unenrichedChunks: Math.max(0, totalChunks - enrichedChunks),
    // A page against an older daemon says nothing about the scope, so it can
    // never claim the graph is complete.
    graphComplete: false,
  };
}

function unwrapList<T>(payload: unknown, keys: string[]): T[] {
  if (Array.isArray(payload)) return payload as T[];
  const obj = asObject(payload);
  if (obj) {
    for (const key of keys) {
      const value = obj[key];
      if (Array.isArray(value)) return value as T[];
    }
  }
  return [];
}

function unwrapOne<T>(payload: unknown, keys: string[]): T {
  const obj = asObject(payload);
  if (obj) {
    for (const key of keys) {
      const value = obj[key];
      if (value !== undefined) return value as T;
    }
  }
  return payload as T;
}

function withoutUndefined(record: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(record)) {
    if (value !== undefined) out[key] = value;
  }
  return out;
}

/**
 * Remote Cortex client. Create with `new CortexHttpClient({ baseUrl })`.
 */
export class CortexHttpClient implements CortexClientInterface {
  readonly mode = "http" as const;
  readonly baseUrl: string;

  private readonly apiKey?: string;
  private readonly fetchImpl: HttpFetch;
  private readonly timeoutMs: number;
  private readonly maxRetries: number;
  private readonly retryBaseDelayMs: number;
  private readonly extraHeaders: Record<string, string>;
  private readonly defaultScopeId: string;

  constructor(options: CortexHttpOptions) {
    if (!options || !options.baseUrl) {
      throw new CortexHttpError("CortexHttpClient requires a baseUrl", {
        code: "invalid_options",
        method: "CONSTRUCTOR",
        path: "",
      });
    }
    this.baseUrl = options.baseUrl.replace(/\/+$/, "");
    this.apiKey = options.apiKey;
    const globalFetch = (globalThis as { fetch?: HttpFetch }).fetch;
    const impl = options.fetch ?? globalFetch;
    if (!impl) {
      throw new CortexHttpError("no fetch implementation available", {
        code: "invalid_options",
        method: "CONSTRUCTOR",
        path: "",
      });
    }
    this.fetchImpl = impl;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.maxRetries = Math.max(0, options.maxRetries ?? DEFAULT_MAX_RETRIES);
    this.retryBaseDelayMs = options.retryBaseDelayMs ?? DEFAULT_RETRY_BASE_DELAY_MS;
    this.extraHeaders = options.headers ?? {};
    this.defaultScopeId = options.scopeId ?? DEFAULT_PRIVATE_SCOPE_ID;
  }

  // ---- introspection ----

  async health(): Promise<CortexHealth> {
    const payload = await this.request<Record<string, unknown>>("GET", "/health");
    return {
      ...payload,
      ok: payload.ok !== false,
      mode: "http",
      version: typeof payload.version === "string" ? payload.version : SDK_VERSION,
    } as CortexHealth;
  }

  // ---- evidence & beliefs ----

  async record(input: RecordInput, _signer?: PrincipalKeypair): Promise<EvidenceRecord> {
    const body = withoutUndefined({
      scope: input.scopeId ?? this.defaultScopeId,
      content: input.content,
      source_uri: input.sourceUri,
      source_class: input.sourceClass,
      asserted_by: input.assertedBy,
      valid_at: input.validAt,
      retrieved_at: input.retrievedAt,
      recorded_at: input.recordedAt,
      metadata: input.metadata,
      crypto_shred: input.cryptoShred,
      integrity: input.integrity,
      evidence_id: input.evidenceId,
      media: input.media,
    });
    const payload = await this.request<unknown>("POST", "/v1/record", body);
    return unwrapOne<EvidenceRecord>(payload, ["evidence", "record", "result"]);
  }

  async recall(request: RecallInput): Promise<RecallResponse> {
    const body = withoutUndefined({
      scope: request.scopeId ?? this.defaultScopeId,
      query: request.query,
      k: request.k,
      max_tokens: request.maxTokens,
      min_standing: request.minStanding,
      include_history: request.includeHistory,
      as_of_valid: request.asOfValid,
      as_of_recorded: request.asOfRecorded,
      embedder_id: request.embedderId,
      min_relevance: request.minRelevance,
      rerank: request.rerank,
    });
    const payload = await this.request<unknown>("POST", "/v1/recall", body);
    return unwrapOne<RecallResponse>(payload, ["recall", "result"]);
  }

  async assert(input: AssertInput, _signer?: PrincipalKeypair): Promise<BeliefRecord> {
    const body = withoutUndefined({
      scope: input.scopeId ?? this.defaultScopeId,
      content: input.content,
      kind: input.kind,
      operation: input.operation,
      claim_key: input.claimKey,
      derived_from: input.derivedFrom,
      quotes: input.quotes,
      entities: input.entities,
      relations: input.relations,
      valid_at: input.validAt,
      invalid_at: input.invalidAt,
      builder_model: input.builderModel,
      builder_endpoint: input.builderEndpoint,
      approved_by_human: input.approvedByHuman,
      metadata: input.metadata,
      belief_id: input.beliefId,
    });
    const payload = await this.request<unknown>("POST", "/v1/assert", body);
    return unwrapOne<BeliefRecord>(payload, ["belief", "result"]);
  }

  async forget(input: ForgetRequest, _signer?: PrincipalKeypair): Promise<ForgetResult> {
    const body = withoutUndefined({
      scope: input.scopeId ?? this.defaultScopeId,
      evidence_id: input.evidenceId,
      belief_id: input.beliefId,
      value: input.value,
      reason: input.reason,
      crypto_shred: input.cryptoShred,
    });
    const payload = await this.request<unknown>("POST", "/v1/forget", body);
    return unwrapOne<ForgetResult>(payload, ["forget", "result"]);
  }

  // ---- graph ----

  async graph(scopeId?: string, query?: GraphInspectQuery): Promise<GraphInspectResult> {
    const params: Record<string, string | number | undefined> = {
      scope: scopeId ?? this.defaultScopeId,
      entity: query?.entity,
      belief_id: query?.beliefId,
      depth: query?.depth,
    };
    const payload = await this.request<unknown>("GET", `/v1/graph${queryString(params)}`);
    return unwrapOne<GraphInspectResult>(payload, ["graph", "result"]);
  }

  /** Same inspection over `POST /v1/graph`, for servers that prefer bodies. */
  async graphPost(scopeId?: string, query?: GraphInspectQuery): Promise<GraphInspectResult> {
    const body = withoutUndefined({
      scope: scopeId ?? this.defaultScopeId,
      entity: query?.entity,
      belief_id: query?.beliefId,
      depth: query?.depth,
    });
    const payload = await this.request<unknown>("POST", "/v1/graph", body);
    return unwrapOne<GraphInspectResult>(payload, ["graph", "result"]);
  }

  async why(beliefId: string, scopeId?: string): Promise<WhyNode | undefined> {
    const result = await this.graph(scopeId, { beliefId });
    return result.why;
  }

  /** `GET /v1/graph/core` — highest-degree connected entities plus real edges. */
  async graphCore(options: GraphCoreInput = {}): Promise<GraphCoreResult> {
    const params: Record<string, string | number | boolean | undefined> = {
      scope: options.scope ?? this.defaultScopeId,
      limit: options.limit,
      connectedOnly: options.connectedOnly,
    };
    const payload = await this.request<unknown>("GET", `/v1/graph/core${queryString(params)}`);
    return unwrapOne<GraphCoreResult>(payload, ["core", "result"]);
  }

  /** `GET /v1/graph/neighborhood` — lazy one-hop expansion around one entity. */
  async graphNeighborhood(options: GraphNeighborhoodInput = {}): Promise<GraphNeighborhoodResult> {
    const params: Record<string, string | number | boolean | undefined> = {
      scope: options.scope ?? this.defaultScopeId,
      entityId: options.entityId,
      entity: options.entity,
      limit: options.limit,
      existingIds:
        options.existingIds && options.existingIds.length > 0
          ? options.existingIds.join(",")
          : undefined,
    };
    const payload = await this.request<unknown>(
      "GET",
      `/v1/graph/neighborhood${queryString(params)}`,
    );
    return unwrapOne<GraphNeighborhoodResult>(payload, ["neighborhood", "result"]);
  }

  /** `GET /v1/graph/entity?q=` — indexed entity lookup with evidence passages. */
  async lookupEntity(query: string, options: LookupEntityOptions = {}): Promise<EntityLookupResult> {
    const params: Record<string, string | number | boolean | undefined> = {
      scope: options.scope ?? this.defaultScopeId,
      q: query,
      limit: options.limit,
      neighborLimit: options.neighborLimit,
      evidenceLimit: options.evidenceLimit,
    };
    const payload = await this.request<unknown>("GET", `/v1/graph/entity${queryString(params)}`);
    return unwrapOne<EntityLookupResult>(payload, ["entity", "result"]);
  }

  /** `GET /v1/graph/communities/search?q=` — thematic community search. */
  async searchCommunities(
    query: string,
    options: CommunitySearchOptions = {},
  ): Promise<CommunitySearchResult> {
    const params: Record<string, string | number | boolean | undefined> = {
      scope: options.scope ?? this.defaultScopeId,
      q: query,
      limit: options.limit,
    };
    const payload = await this.request<unknown>(
      "GET",
      `/v1/graph/communities/search${queryString(params)}`,
    );
    return unwrapOne<CommunitySearchResult>(payload, ["communities", "result"]);
  }

  // ---- documents ----

  /** `GET /v1/documents` — one row per distinct active source document. */
  async listDocuments(options: ListDocumentsOptions = {}): Promise<ScopeDocumentsResult> {
    const params: Record<string, string | number | boolean | undefined> = {
      scope: options.scope ?? this.defaultScopeId,
      q: options.query,
      sourceType: options.sourceType,
      enrichment: options.enrichment,
      limit: options.limit,
      offset: options.offset,
    };
    const payload = await this.request<unknown>("GET", `/v1/documents${queryString(params)}`);
    const obj = asObject(payload);
    if (obj && Array.isArray(obj.documents)) {
      const documents = obj.documents as ScopeDocumentsResult["documents"];
      return {
        scopeId: typeof obj.scopeId === "string" ? obj.scopeId : (options.scope ?? this.defaultScopeId),
        total: typeof obj.total === "number" ? obj.total : documents.length,
        offset: typeof obj.offset === "number" ? obj.offset : (options.offset ?? 0),
        limit: typeof obj.limit === "number" ? obj.limit : (options.limit ?? documents.length),
        documents,
        // An older daemon has no `coverage` block: derive an honest page-level
        // fallback instead of inventing a scope-wide claim.
        coverage: asObject(obj.coverage)
          ? (obj.coverage as ScopeDocumentsResult["coverage"])
          : documentsCoverageFallback(documents),
      };
    }
    return unwrapOne<ScopeDocumentsResult>(payload, ["result"]);
  }

  /** `DELETE /v1/documents` — retracts every chunk of one document. */
  async deleteDocument(
    sourceUri: string,
    options: DeleteDocumentOptions = {},
  ): Promise<ForgetBySourceResult> {
    const body = withoutUndefined({
      scopeId: options.scope ?? this.defaultScopeId,
      sourceUri,
      reason: options.reason,
    });
    const payload = await this.request<unknown>("DELETE", "/v1/documents", body);
    return unwrapOne<ForgetBySourceResult>(payload, ["forget", "result"]);
  }

  // ---- tiers & backfills ----

  /**
   * `POST /v1/enrich` — start (or re-attach to) background LLM graph
   * enrichment for one scope. Returns the job id immediately; poll
   * `enrichStatus()` for progress.
   */
  async enrichScope(options: EnrichScopeOptions = {}): Promise<EnrichJobResponse> {
    const body = withoutUndefined({
      scopeId: options.scopeId ?? this.defaultScopeId,
      concurrency: options.concurrency,
      chunksPerCall: options.chunksPerCall,
      mode: options.mode,
      maxChunks: options.maxChunks,
      extractBeliefs: options.extractBeliefs,
      sourceUri: options.sourceUri,
      sourceUris: options.sourceUris ? [...options.sourceUris] : undefined,
    });
    const payload = await this.request<unknown>("POST", "/v1/enrich", body);
    return unwrapOne<EnrichJobResponse>(payload, ["enrich", "result"]);
  }

  /** `GET /v1/enrich/status?jobId=&scope=` — job state plus artifact counts. */
  async enrichStatus(options: EnrichStatusOptions = {}): Promise<EnrichStatusResponse> {
    const params: Record<string, string | undefined> = {
      jobId: options.jobId,
      scope: options.scope ?? (options.jobId === undefined ? this.defaultScopeId : undefined),
    };
    return this.request<EnrichStatusResponse>("GET", `/v1/enrich/status${queryString(params)}`);
  }

  /**
   * `POST /v1/reembed` — start (or re-attach to) a background vector backfill
   * over one scope. Returns the job id immediately; poll `reembedStatus()`.
   */
  async reembedScope(options: ReembedScopeOptions = {}): Promise<ReembedJobResponse> {
    const body = withoutUndefined({
      scopeId: options.scopeId ?? this.defaultScopeId,
      concurrency: options.concurrency,
      batchSize: options.batchSize,
      force: options.force,
    });
    const payload = await this.request<unknown>("POST", "/v1/reembed", body);
    return unwrapOne<ReembedJobResponse>(payload, ["reembed", "result"]);
  }

  /** `GET /v1/reembed/status?jobId=&scope=` — job state plus live progress. */
  async reembedStatus(options: ReembedStatusOptions = {}): Promise<ReembedStatusResponse> {
    const params: Record<string, string | undefined> = {
      jobId: options.jobId,
      scope: options.scope ?? (options.jobId === undefined ? this.defaultScopeId : undefined),
    };
    return this.request<ReembedStatusResponse>("GET", `/v1/reembed/status${queryString(params)}`);
  }

  // ---- scopes ----

  async listScopes(): Promise<ScopeRecord[]> {
    const payload = await this.request<unknown>("GET", "/v1/scopes");
    return unwrapList<ScopeRecord>(payload, ["scopes", "items", "result"]);
  }

  async createScope(input: CreateScopeInput, _signer?: PrincipalKeypair): Promise<ScopeRecord> {
    const body = withoutUndefined({
      id: input.id,
      name: input.name,
      kind: input.kind,
      min_distinct_principals: input.minDistinctPrincipals,
      min_distinct_evidence_roots: input.minDistinctEvidenceRoots,
      require_human_approval: input.requireHumanApproval,
      allowed_models: input.allowedModels,
      allowed_endpoints: input.allowedEndpoints,
    });
    const payload = await this.request<unknown>("POST", "/v1/scopes", body);
    return unwrapOne<ScopeRecord>(payload, ["scope", "result"]);
  }

  // ---- watches ----

  async createWatch(input: WatchInput, _signer?: PrincipalKeypair): Promise<WatchRecord> {
    const body = withoutUndefined({
      scope: input.scopeId ?? this.defaultScopeId,
      query: input.query,
      active: input.active,
      watch_id: input.watchId,
    });
    const payload = await this.request<unknown>("POST", "/v1/watch", body);
    return unwrapOne<WatchRecord>(payload, ["watch", "result"]);
  }

  async listWatches(scopeId?: string): Promise<WatchRecord[]> {
    const payload = await this.request<unknown>(
      "GET",
      `/v1/watch${queryString({ scope: scopeId ?? this.defaultScopeId })}`,
    );
    return unwrapList<WatchRecord>(payload, ["watches", "items", "result"]);
  }

  // ---- curator approval (off the agent surface) ----

  /** `GET /v1/curator/pending` — the human review queue, optionally per scope. */
  async listPendingApprovals(scopeId?: string): Promise<BeliefRecord[]> {
    const query = scopeId ? queryString({ scope: scopeId }) : "";
    const payload = await this.request<unknown>("GET", `/v1/curator/pending${query}`);
    return unwrapList<BeliefRecord>(payload, ["pending", "beliefs", "items", "result"]);
  }

  /**
   * `POST /v1/approve` with `X-Curator-Token` — a credential separate from the
   * agent API key. The payload hash binds the approval to the exact claim.
   */
  async approveBelief(
    beliefId: string,
    payloadHash: string,
    curator: CuratorCredential,
  ): Promise<ApprovalResult> {
    if (typeof curator !== "string" || curator.length === 0) {
      throw new CortexHttpError(
        "remote approval requires a curator token, not an agent keypair",
        { code: "invalid_options", method: "POST", path: "/v1/approve" },
      );
    }
    const body = withoutUndefined({
      scope: this.defaultScopeId,
      belief_id: beliefId,
      payload_hash: payloadHash,
    });
    const payload = await this.request<unknown>("POST", "/v1/approve", body, {
      "X-Curator-Token": curator,
    });
    return unwrapOne<ApprovalResult>(payload, ["approval", "result"]);
  }

  // ---- work orders ----

  async listWorkOrders(scopeId?: string, filter?: WorkOrderListFilter): Promise<WorkOrder[]> {
    const payload = await this.request<unknown>(
      "GET",
      `/v1/work${queryString({
        scope: scopeId ?? this.defaultScopeId,
        status: filter?.status,
        kind: filter?.kind,
        lease_owner: filter?.leaseOwner,
      })}`,
    );
    return unwrapList<WorkOrder>(payload, ["workOrders", "work_orders", "items", "result"]);
  }

  async createWorkOrder(input: WorkOrderInput, _signer?: PrincipalKeypair): Promise<WorkOrder> {
    const body = withoutUndefined({
      action: "create",
      scope: input.scopeId ?? this.defaultScopeId,
      kind: input.kind,
      operation: input.operation,
      work_order_id: input.workOrderId,
    });
    const payload = await this.request<unknown>("POST", "/v1/work", body);
    return unwrapOne<WorkOrder>(payload, ["workOrder", "work_order", "result"]);
  }

  async claimWorkOrder(
    workOrderId: string,
    ttlMs?: number,
    _signer?: PrincipalKeypair,
  ): Promise<WorkOrder> {
    const body = withoutUndefined({
      action: "claim",
      scope: this.defaultScopeId,
      work_order_id: workOrderId,
      ttl_ms: ttlMs,
    });
    const payload = await this.request<unknown>("POST", "/v1/work", body);
    return unwrapOne<WorkOrder>(payload, ["workOrder", "work_order", "result"]);
  }

  async submitWorkOrder(
    workOrderId: string,
    result: Record<string, unknown> = {},
    _signer?: PrincipalKeypair,
  ): Promise<WorkOrder> {
    const body = {
      action: "submit",
      scope: this.defaultScopeId,
      work_order_id: workOrderId,
      result,
    };
    const payload = await this.request<unknown>("POST", "/v1/work", body);
    return unwrapOne<WorkOrder>(payload, ["workOrder", "work_order", "result"]);
  }

  // ---- scoped API keys (admin surface) ----

  /** `GET /v1/keys` — key metadata only; raw secrets are never returned. */
  async listApiKeys(options: ListApiKeysOptions = {}): Promise<ApiKeyRecord[]> {
    const query = options.includeRevoked
      ? queryString({ includeRevoked: true })
      : "";
    const payload = await this.request<unknown>("GET", `/v1/keys${query}`);
    return unwrapList<ApiKeyRecord>(payload, ["keys", "items", "result"]);
  }

  /** `POST /v1/keys` — returns the raw key exactly once. */
  async createApiKey(input: CreateApiKeyInput): Promise<CreateApiKeyResult> {
    const body = withoutUndefined({
      name: input.name,
      role: input.role,
      scopes: input.scopes,
      principalId: input.principalId,
    });
    const payload = await this.request<unknown>("POST", "/v1/keys", body);
    const obj = asObject(payload);
    if (obj && typeof obj.key === "string" && obj.record !== undefined) {
      return {
        key: obj.key,
        record: obj.record as CreateApiKeyResult["record"],
      };
    }
    return unwrapOne<CreateApiKeyResult>(payload, ["result"]);
  }

  /** `PATCH /v1/keys/:id` — rename, re-role, re-scope or enable/disable. */
  async updateApiKey(id: string, patch: UpdateApiKeyInput): Promise<ApiKeyRecord> {
    const body = withoutUndefined({
      name: patch.name,
      role: patch.role,
      scopes: patch.scopes,
      isActive: patch.isActive,
    });
    const payload = await this.request<unknown>(
      "PATCH",
      `/v1/keys/${encodeURIComponent(id)}`,
      body,
    );
    return unwrapOne<ApiKeyRecord>(payload, ["record", "key", "result"]);
  }

  /** `DELETE /v1/keys/:id` — revoke (and remove) one key. */
  async deleteApiKey(id: string): Promise<{ deleted: boolean }> {
    const payload = await this.request<unknown>(
      "DELETE",
      `/v1/keys/${encodeURIComponent(id)}`,
    );
    const obj = asObject(payload);
    return { deleted: obj !== undefined && obj.deleted !== false };
  }

  // ---- GitHub / git sources (admin surface) ----

  /** `GET /v1/sources/github?scope=` — configured repository connections. */
  async listGithubSources(scope?: string): Promise<GithubSourceRecord[]> {
    const query = queryString({ scope: scope ?? this.defaultScopeId });
    const payload = await this.request<unknown>("GET", `/v1/sources/github${query}`);
    return unwrapList<GithubSourceRecord>(payload, ["connections", "sources", "items", "result"]);
  }

  /** `POST /v1/sources/github` — connect a repository for auto-ingest. */
  async connectGithubSource(input: ConnectGithubSourceInput): Promise<GithubSourceRecord> {
    const body = withoutUndefined({
      scopeId: input.scopeId ?? this.defaultScopeId,
      name: input.name,
      repoUrl: input.repoUrl,
      branch: input.branch,
      globs: input.globs,
      token: input.token,
      autoSyncMinutes: input.autoSyncMinutes,
    });
    const payload = await this.request<unknown>("POST", "/v1/sources/github", body);
    return unwrapOne<GithubSourceRecord>(payload, ["connection", "source", "result"]);
  }

  /** `POST /v1/sources/github/:id/sync` — run one incremental sync now. */
  async syncGithubSource(id: string): Promise<GithubSourceRecord> {
    const payload = await this.request<unknown>(
      "POST",
      `/v1/sources/github/${encodeURIComponent(id)}/sync`,
      {},
    );
    return unwrapOne<GithubSourceRecord>(payload, ["result", "connection", "sync"]);
  }

  /** `DELETE /v1/sources/github/:id` — remove a connection and its clone. */
  async deleteGithubSource(id: string): Promise<{ deleted: boolean }> {
    const payload = await this.request<unknown>(
      "DELETE",
      `/v1/sources/github/${encodeURIComponent(id)}`,
    );
    const obj = asObject(payload);
    return { deleted: obj !== undefined && obj.deleted !== false };
  }

  // ---- integrity ----

  async verifyAudit(): Promise<VerifyAuditResult> {
    const payload = await this.request<unknown>("POST", "/v1/verify", {});
    return unwrapOne<VerifyAuditResult>(payload, ["verify", "result"]);
  }

  /**
   * A profile view over the daemon at `scope:profile:<name>`.
   *
   * The view lists the scope once (idempotent `POST /v1/scopes`) before the
   * first call, then runs the same four verbs against the remote client.
   */
  profile(name: string, options: ProfileOptions = {}): CortexProfile {
    return new CortexProfileFacade({
      client: this,
      name,
      ...(options.scopeId !== undefined ? { scopeId: options.scopeId } : {}),
    });
  }

  close(): void {
    // Stateless HTTP client: nothing to release.
  }

  // ---- transport ----

  private async request<T>(
    method: string,
    path: string,
    body?: Record<string, unknown>,
    extraHeaders?: Record<string, string>,
  ): Promise<T> {
    let lastError: CortexHttpError | undefined;
    for (let attempt = 0; attempt <= this.maxRetries; attempt += 1) {
      if (attempt > 0) await delay(this.retryBaseDelayMs * 2 ** (attempt - 1));
      try {
        return await this.attempt<T>(method, path, body, extraHeaders);
      } catch (error) {
        const httpError =
          error instanceof CortexHttpError
            ? error
            : new CortexHttpError(`Cortex request failed: ${String(error)}`, {
                code: "request_failed",
                method,
                path,
                cause: error,
              });
        if (!httpError.retryable || attempt === this.maxRetries) throw httpError;
        lastError = httpError;
      }
    }
    throw (
      lastError ??
      new CortexHttpError("Cortex request failed", { code: "request_failed", method, path })
    );
  }

  private async attempt<T>(
    method: string,
    path: string,
    body?: Record<string, unknown>,
    extraHeaders?: Record<string, string>,
  ): Promise<T> {
    const url = `${this.baseUrl}${path}`;
    const controller = new AbortController();
    let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_resolve, reject) => {
      timeoutHandle = setTimeout(() => {
        controller.abort();
        reject(
          new CortexHttpError(`Cortex ${method} ${path} timed out after ${this.timeoutMs}ms`, {
            code: "timeout",
            method,
            path,
          }),
        );
      }, this.timeoutMs);
    });

    let response: Response;
    try {
      const init: RequestInit = {
        method,
        headers: this.headers(body !== undefined, extraHeaders),
        signal: controller.signal,
      };
      if (body !== undefined) init.body = JSON.stringify(body);
      response = await Promise.race([this.fetchImpl(url, init), timeout]);
    } catch (error) {
      if (error instanceof CortexHttpError) throw error;
      throw new CortexHttpError(`Cortex ${method} ${path} unreachable`, {
        code: controller.signal.aborted ? "timeout" : "network_error",
        method,
        path,
        retryable: !controller.signal.aborted,
        cause: error,
      });
    } finally {
      if (timeoutHandle !== undefined) clearTimeout(timeoutHandle);
    }

    const text = await response.text();
    if (response.status >= 500) {
      throw new CortexHttpError(`Cortex ${method} ${path} returned HTTP ${response.status}`, {
        code: "server_error",
        method,
        path,
        status: response.status,
        detail: text.slice(0, MAX_DETAIL_CHARS),
        retryable: true,
      });
    }
    if (!response.ok) {
      throw new CortexHttpError(
        `Cortex ${method} ${path} failed with HTTP ${response.status}`,
        {
          code: "http_error",
          method,
          path,
          status: response.status,
          detail: text.slice(0, MAX_DETAIL_CHARS),
          retryable: false,
        },
      );
    }
    if (text.trim().length === 0) return {} as T;
    try {
      return JSON.parse(text) as T;
    } catch (error) {
      throw new CortexHttpError(`Cortex ${method} ${path} returned non-JSON`, {
        code: "invalid_json",
        method,
        path,
        detail: text.slice(0, MAX_DETAIL_CHARS),
        cause: error,
      });
    }
  }

  private headers(hasBody: boolean, extraHeaders?: Record<string, string>): Record<string, string> {
    const headers: Record<string, string> = {
      Accept: "application/json",
      "User-Agent": `cortex-sdk/${SDK_VERSION}`,
    };
    if (hasBody) headers["Content-Type"] = "application/json";
    if (this.apiKey) headers["X-API-Key"] = this.apiKey;
    for (const [key, value] of Object.entries(this.extraHeaders)) {
      headers[key] = value;
    }
    for (const [key, value] of Object.entries(extraHeaders ?? {})) {
      headers[key] = value;
    }
    return headers;
  }
}

function queryString(params: Record<string, string | number | boolean | undefined>): string {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined) search.set(key, String(value));
  }
  const encoded = search.toString();
  return encoded ? `?${encoded}` : "";
}
