/**
 * Connector plugin contract.
 *
 * A connector turns an external document system (Paperless-ngx, a wiki, a
 * mailbox, …) into a delta stream of documents. Everything else — persistence,
 * encryption, chunking, signed evidence, retraction and scheduling — is shared
 * engine machinery: a new connector is one dependency-free module and zero new
 * SQLite tables.
 *
 * The contract is deliberately small and `AsyncIterable`-based so a plugin
 * never has to buffer an entire upstream corpus in memory, and so the engine
 * can stop consuming (abort) between two items.
 */

// ---------------------------------------------------------------------------
// Plugin contract
// ---------------------------------------------------------------------------

/** One field of a plugin's configuration form (drives generic `/ui` form). */
export interface ConnectorFieldSpec {
  key: string;
  label: string;
  type: "text" | "url" | "secret" | "number" | "boolean" | "csv";
  required?: boolean;
  placeholder?: string;
  description?: string;
  defaultValue?: string | number | boolean;
}

/**
 * One upstream document as the plugin sees it.
 *
 * `externalId` is the stable upstream id (Paperless `42`), `sourceUri` is the
 * provenance URI recorded on every evidence chunk, and `contentHash` lets the
 * engine skip an unchanged document before any chunking or embedding happens.
 * `validAt` carries the upstream document/creation time for bi-temporal recall.
 */
export interface ConnectorDocument {
  externalId: string;
  sourceUri: string;
  title: string;
  content: string;
  contentHash: string;
  validAt?: number;
  metadata: Record<string, unknown>;
}

/**
 * The persisted sync watermark.
 *
 * `cursor` is an opaque high-water mark owned by the plugin (`modified__gt`
 * timestamp, page token, …). `itemHashes` maps `externalId → contentHash` so
 * the engine can skip unchanged items and detect deletions without re-reading
 * upstream content.
 */
export interface ConnectorSyncCursor {
  cursor?: string;
  itemHashes: Record<string, string>;
  /** Optional `externalId → sourceUri` memory for move/rename reconciliation. */
  itemSourceUris?: Record<string, string>;
}

/**
 * Optional conservative sweep completion/truncation metadata carried by a
 * delta event.
 *
 * An event without `sweep_status`/`truncated` is an ordinary incremental
 * delta: unmentioned prior documents remain live and only explicit delete
 * events apply. `sweepStatus: "complete"` (or `sweep_status`) explicitly
 * declares a complete full-inventory sweep; any non-complete status or
 * `truncated: true` defers all inferred withdrawals.
 */
export type ConnectorSweepStatus =
  | "complete"
  | "partial"
  | "aborted"
  | "auth_revoked"
  | "error";

export type ConnectorUncertaintyReason =
  | "truncated_walk"
  | "max_files"
  | "max_folders"
  | "max_depth"
  | "max_pages"
  | "max_messages"
  | "max_issues"
  | "max_traversal_directories"
  | "incomplete_crawl"
  | "channel_discovery_incomplete"
  | "folder_failure"
  | "request_timeout"
  | "listing_failure"
  | "sweep_failed"
  | "page_limit"
  | "unknown";

export interface ConnectorSweepEventMetadata {
  sweep_status?: ConnectorSweepStatus;
  sweepStatus?: ConnectorSweepStatus;
  truncated?: boolean;
  /** Explicit enumeration result; false means unseen prior items are preserved. */
  enumerationComplete?: boolean;
  enumeration_complete?: boolean;
  partialSweep?: boolean;
  partial_sweep?: boolean;
  uncertaintyReason?: ConnectorUncertaintyReason | string;
  uncertainty_reason?: ConnectorUncertaintyReason | string;
  /** Items confirmed present during a sweep (e.g. skipped unchanged files). */
  observedItems?: ReadonlyArray<{
    externalId: string;
    sourceUri: string;
    contentHash: string;
    revision?: string;
  }>;
  metadata?: Record<string, unknown>;
}

/** One delta event emitted by a plugin. */
export type ConnectorDeltaEvent =
  | ({ kind: "upsert"; doc: ConnectorDocument } & ConnectorSweepEventMetadata)
  | ({
      kind: "delete";
      externalId: string;
      sourceUri: string;
      contentHash?: string;
    } & ConnectorSweepEventMetadata)
  | ({
      kind: "sweep";
      sweepStatus?: ConnectorSweepStatus;
      truncated?: boolean;
      enumerationComplete?: boolean;
      partialSweep?: boolean;
      uncertaintyReason?: ConnectorUncertaintyReason | string;
    } & ConnectorSweepEventMetadata);

/** Result of a "Test connection" call from the operator UI. */
export interface ConnectorVerifyResult {
  ok: boolean;
  message: string;
  statusCode?: number;
}

/**
 * The whole plugin surface.
 *
 * `validateConfig` runs before persistence (forms and API share it),
 * `verify` performs one cheap authenticated read, and `fetchDelta` yields the
 * diff since `cursor` while respecting `signal`.
 */
export interface ConnectorPlugin<TConfig = Record<string, unknown>> {
  readonly id: string;
  readonly label: string;
  readonly description: string;
  readonly configSchema: readonly ConnectorFieldSpec[];
  validateConfig(config: TConfig): void;
  verify(config: TConfig, secrets: Record<string, string>): Promise<ConnectorVerifyResult>;
  fetchDelta(
    config: TConfig,
    secrets: Record<string, string>,
    cursor: ConnectorSyncCursor,
    signal: AbortSignal,
  ): AsyncIterable<ConnectorDeltaEvent>;
}

/** Plugin metadata used by `GET /v1/connectors` and the generic config form. */
export interface ConnectorPluginDescriptor {
  id: string;
  label: string;
  description: string;
  configSchema: readonly ConnectorFieldSpec[];
}

// ---------------------------------------------------------------------------
// Persistence shapes
// ---------------------------------------------------------------------------

export type ConnectorStatus = "idle" | "syncing" | "ok" | "error";

/**
 * A configured connector source as seen by callers.
 *
 * Plaintext secrets and their ciphertext columns are deliberately absent: only
 * `hasSecrets` and the secret *key names* leak the fact that a credential
 * exists. `decryptSecretsFor()` is the single, explicit escape hatch.
 */
export interface ConnectorSourceRecord {
  id: string;
  pluginId: string;
  scopeId: string;
  name: string;
  config: Record<string, unknown>;
  hasSecrets: boolean;
  secretKeys: string[];
  autoSyncMinutes: number;
  lastSyncedAt?: number;
  lastStatus: ConnectorStatus;
  lastError?: string;
  consecutiveFailures: number;
  nextSyncDue?: number;
  documentCount: number;
  createdAt: number;
}

export interface CreateConnectorSourceInput {
  pluginId: string;
  scopeId: string;
  name: string;
  config: Record<string, unknown>;
  secrets?: Record<string, string>;
  autoSyncMinutes?: number;
}

export interface UpdateConnectorSourceInput {
  name?: string;
  config?: Record<string, unknown>;
  /** `null` clears the stored secrets; `undefined` leaves them untouched. */
  secrets?: Record<string, string> | null;
  autoSyncMinutes?: number;
}

/** Outcome of one connector sync, shaped for logs and HTTP responses. */
export interface ConnectorSyncResult {
  sourceId: string;
  pluginId: string;
  scopeId: string;
  itemsUpserted: number;
  itemsSkipped: number;
  itemsDeleted: number;
  /**
   * Chunks the engine refused because a value-keyed tombstone (`OB-09`) still
   * covers that exact text. Surfaced instead of silently dropping writes.
   */
  itemsBlocked: number;
  evidenceCount: number;
  elapsedMs: number;
  /** Explicit sweep/enumeration outcome of this sync (additive, optional). */
  sweepStatus?: ConnectorSweepStatus;
  enumerationComplete?: boolean;
  partialSweep?: boolean;
  truncated?: boolean;
  uncertaintyReason?: ConnectorUncertaintyReason | string;
}
