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
  ArchiveEvidenceInput,
  AuthorDecisionBeliefInput,
  AuthoredDecisionBelief,
  RevokeDecisionGrantInput,
  RevokeDecisionGrantResult,
  ArchiveEvidenceResult,
  AuditEntry,
  AuditEntryType,
  BeliefInput,
  BeliefKind,
  BeliefOperation,
  BeliefRecord,
  CommunitySearchHit,
  CommunitySearchResult,
  CompileSkillOptions,
  CompiledSkillArtifact,
  CompiledSkillFreshness,
  ConflictCandidate,
  ConflictResolutionAction,
  ContestedAlternative,
  ContinuityAcknowledgeRequest,
  ContinuityAcknowledgeResult,
  ContinuityAppendAck,
  ContinuityAppendRequest,
  ContinuityAppendResult,
  ContinuityCapabilities,
  ContinuityCapabilitiesOutcome,
  ContinuityCapture,
  ContinuityCheckpoint,
  ContinuityCursor,
  ContinuityDeleteCaptureRequest,
  ContinuityDeleteCaptureResult,
  ContinuityErrorCode,
  ContinuityEventType,
  ContinuityFeedbackEvent,
  ContinuityFeedbackKind,
  ContinuityFeedbackRequest,
  ContinuityFeedbackResult,
  ContinuityHandoffBinding,
  ContinuityOutcome,
  ContinuityRevalidation,
  ContinuityRevalidationReason,
  ContinuityResumeRequest,
  ContinuityResumeResult,
  ContinuitySourceRef,
  ContinuityTransport,
  ContinuityUnsupportedReason,
  CrashRedeliveryPlan,
  CrashRedeliverySelector,
  HandoffAcknowledgeEvent,
  HandoffAcknowledgment,
  HandoffCapabilityNegotiation,
  HandoffCursorEntry,
  HandoffCursorSelector,
  HandoffCursorView,
  HandoffDeliverEvent,
  HandoffDeliveryEvent,
  HandoffDeliveryOutcome,
  HandoffDeliveryRecord,
  HandoffDeliveryRejection,
  HandoffDeliveryState,
  HandoffDeliveryTransitionResult,
  HandoffDismissWarningEvent,
  HandoffSourceRef,
  HandoffWarningQuery,
  NormalizedPortableTaskKeyParts,
  PortableTaskKeyInput,
  RecipientGrant,
  RecipientGrantApprovalAuthority,
  RecipientGrantRejectionReason,
  RecipientGrantRequestInput,
  RecipientGrantValidationResult,
  RecipientGrantVerificationContext,
  CortexEngineOptions,
  CreateApiKeyInput,
  CreateApiKeyResult,
  CreateHandoffInput,
  CreateIntentInput,
  CreateKnowledgePageInput,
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
  EntityTimelineEvent,
  EntityTimelineResult,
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
  ImpactApproval,
  ImpactArtifact,
  ImpactArtifactKind,
  ImpactAuthorization,
  ImpactCancelRequest,
  ImpactCancelResult,
  ImpactConfirmation,
  ImpactConfirmRequest,
  ImpactConfirmResult,
  ImpactDerivedSnippet,
  ImpactEffects,
  ImpactFirstReadInput,
  ImpactFirstReadResult,
  ImpactMutationKind,
  ImpactPreview,
  ImpactPreviewRequest,
  ImpactSyncEffect,
  ImpactWithheldSnippet,
  EvidenceWindow,
  HybridRrfMode,
  HybridRrfRerankerOptions,
  HybridRrfTelemetry,
  OfflineHybridRrfOptions,
  OptionalSufficiencyDiagnostic,
  OptionalSufficiencyVerifier,
  SufficiencyJudgeVerdict,
  SufficiencyQueryIntent,
  SufficiencyVerificationResult,
  IntegrityLevel,
  IntentRecord,
  KnowledgePage,
  KnowledgePageFreshness,
  KnowledgePageQuote,
  KnowledgePageSection,
  KnowledgePageSectionInput,
  MarkdownExportResult,
  PageDeltaOp,
  PageDeltaOptions,
  PageSectionFreshnessReport,
  PrincipalKeypair,
  PrincipalKind,
  PrincipalRecord,
  PruneExpiredOptions,
  PruneExpiredReport,
  QuestionDefinition,
  QuestionPreview,
  QuestionView,
  RebuildResult,
  LearningAppendResult,
  LearningBatch,
  LearningEventRow,
  LearningProfile,
  LearningPromotionInput,
  LearningPromotionResult,
  LearningPurpose,
  LearningReceipt,
  LearningTurn,
  LearningTurnRole,
  RecallCitation,
  RecallItem,
  RecallLegStats,
  RecallRequest,
  RecallRestrictionField,
  RecallRestrictionReceipt,
  RecallStats,
  RecallTimeInterpretation,
  ReembedOptions,
  Reranker,
  Resolution,
  ResolutionCapability,
  ResolutionConclusion,
  ResolutionCoverage,
  ResolutionRecallAblation,
  ResolutionRecallOptions,
  ResolutionRequest,
  ResolutionUnsupported,
  SourceRef,
  ReembedProgress,
  RelationEdge,
  RelationInput,
  ResolveConflictInput,
  ResolveConflictResult,
  ScopeConflictGroup,
  ScopeDocumentSourceType,
  ScopeDocumentSummary,
  ScopeDocumentsOptions,
  ScopeDocumentsResult,
  ScopeDocumentsCoverage,
  ScopeFacet,
  ScopeKind,
  ScopeOntology,
  ScopePolicy,
  ScopeRecord,
  SignedDeletionCertificate,
  Standing,
  SyncBundle,
  SyncImportResult,
  TombstoneRecord,
  UnarchiveEvidenceInput,
  UnarchiveEvidenceResult,
  UpdateApiKeyInput,
  UpdateScopeInput,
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
  ALL_SCOPES_WILDCARD,
  CONTINUITY_CURSOR_MAX_AGE_MS,
  CONTINUITY_DEFAULT_MAX_REVALIDATION_CHECKPOINTS,
  CONTINUITY_EVENT_TYPES,
  CONTINUITY_FEEDBACK_KINDS,
  CONTINUITY_MAX_CAPTURE_BYTES,
  CONTINUITY_MAX_CAPTURE_TTL_MS,
  CONTINUITY_MAX_REVALIDATION_CHECKPOINTS,
  CONTINUITY_SCHEMA,
  CortexError,
  DEFAULT_PRIVATE_SCOPE_ID,
  DeterministicMultilingualEmbedder,
  HybridRrfReranker,
  P84_SUFFICIENCY_VERIFIER_SCHEMA,
  P86_HYBRID_RERANK_SCHEMA,
  RECALL_RESTRICTION_FIELDS,
  RECALL_RESTRICTION_RECEIPT_SCHEMA,
  RESOLUTION_CAPABILITY,
  RESOLUTION_SCHEMA,
  applyOptionalSufficiencyVerification,
  buildLosslessEvidenceWindows,
  classifySufficiencyQueryIntent,
  continuityCapabilitiesV1,
  continuityCaptureCommitment,
  continuityCheckpointContentHash,
  continuityCheckpointSigningPayload,
  continuityCheckpointToHandoff,
  continuityDedupeKey,
  continuityFeedbackContentHash,
  continuityFeedbackKey,
  createOfflineHybridRrfReranker,
  fuseHybridRrfScores,
  generateKeypair,
  negotiateContinuityCapabilities,
  normalizeValueKey,
  resolutionCapability,
  resolutionUnsupported,
  sha256Hex,
  signPayload,
  validateContinuityAcknowledgeRequest,
  validateContinuityAppendRequest,
  validateContinuityCheckpoint,
  validateContinuityDeleteCaptureRequest,
  validateContinuityFeedbackRequest,
  validateContinuityResumeRequest,
  validateResolution,
  verifyContinuityCheckpointSignature,
  verifyPackedRecallSufficiency,
  verifySignature,
} from "@mocaos/cortex-core";

export type { DatabaseHandle } from "@mocaos/cortex-core";
export type { Embedder } from "@mocaos/cortex-core";
/** Scope-wide image coverage (`coverage.vision`) — the same shape core emits. */
export type { VisionCoverageSummary } from "@mocaos/cortex-core";
/** Failure classification for one failed image (`permanent` / `transient`). */
export type { VisionFailureClass } from "@mocaos/cortex-core";
/** One bounded, sanitized diagnostic for a failed image (`failedImages`). */
export type { VisionFailedImageDiagnostic } from "@mocaos/cortex-core";
import type {
  RecipientGrant,
  VisionCoverageSummary,
  VisionFailedImageDiagnostic,
} from "@mocaos/cortex-core";

import type {
  ApprovalResult,
  ArchiveEvidenceResult,
  AuthorDecisionBeliefInput,
  AuthoredDecisionBelief,
  BeliefInput,
  BeliefRecord,
  CommunitySearchResult,
  CompileSkillOptions,
  CompiledSkillArtifact,
  ContinuityAcknowledgeRequest,
  ContinuityAcknowledgeResult,
  ContinuityAppendRequest,
  ContinuityAppendResult,
  ContinuityCapabilities,
  ContinuityCapabilitiesOutcome,
  ContinuityDeleteCaptureRequest,
  ContinuityDeleteCaptureResult,
  ContinuityFeedbackRequest,
  ContinuityFeedbackResult,
  ContinuityOutcome,
  ContinuityResumeRequest,
  ContinuityResumeResult,
  ContinuityTransport,
  CreateKnowledgePageInput,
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
  ImpactCancelRequest,
  ImpactCancelResult,
  ImpactConfirmRequest,
  ImpactConfirmResult,
  ImpactFirstReadInput,
  ImpactFirstReadResult,
  ImpactPreview,
  ImpactPreviewRequest,
  KnowledgePage,
  KnowledgePageFreshness,
  PageDeltaOp,
  PrincipalKeypair,
  PrincipalKind,
  QuestionDefinition,
  QuestionPreview,
  QuestionView,
  LearningAppendResult,
  LearningBatch,
  LearningProfile,
  LearningPromotionInput,
  LearningPromotionResult,
  RecallItem,
  RecallRequest,
  RecallResponse as CoreRecallResponse,
  RecallRestrictionField,
  RecallRestrictionReceipt,
  RecallStats,
  RecallTimeInterpretation,
  Reranker,
  Resolution,
  RevokeDecisionGrantInput,
  RevokeDecisionGrantResult,
  ResolutionCapability,
  ResolutionRequest,
  ResolutionUnsupported,
  ReembedProgress,
  ScopeDocumentsOptions,
  ScopeDocumentsResult,
  ScopeRecord,
  UnarchiveEvidenceResult,
  UpdateScopeInput,
  VerifyAuditResult,
  WatchRecord,
  WhyNode,
  WorkOrder,
  WorkOrderListFilter,
} from "@mocaos/cortex-core";
import type { DatabaseHandle } from "@mocaos/cortex-core";
import { ALL_SCOPES_WILDCARD, CortexError } from "@mocaos/cortex-core";

/** SDK recall response: the core payload plus the applied-restriction receipt. */
export type RecallResponse = CoreRecallResponse & {
  recallRestrictions?: RecallRestrictionReceipt;
};

/** Version reported by `health()` on both clients. */
export const SDK_VERSION = "2.3.7";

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
  /** Optional off-agent human/curator signer used by governed impact commits. */
  curatorSigner?: PrincipalKeypair;
  /** Pause the impact repair worker while preserving persisted stale markers. */
  repairPaused?: boolean;
  /** Alias for `repairPaused`. */
  pauseRepair?: boolean;
  /** Optional cross-encoder reranker for opt-in `recall({ rerank: true })`. */
  reranker?: Reranker;
  /** Clock injection. Defaults to `Date.now`. */
  now?: () => number;
  /**
   * Pins the client to one concrete scope: reads default to it and writes
   * target it. `"*"` is a read wildcard, not a pin. Leave it unset to default
   * writes to `"scope:private"` while reads span every authorized scope.
   */
  scopeId?: string;
  /** Default output directory for `exportMarkdown()`. Defaults to `~/.cortex/export`. */
  markdownDir?: string;
  /** Principals to trust up front, e.g. the peers a sync bundle comes from. */
  trustedPrincipals?: PrincipalKeypair[];
}

/** Options for the remote client speaking to a local daemon or a team hub. */
export interface CortexHttpOptions {
  /**
   * When true, a resolution citation whose quote equals the whole returned
   * excerpt is rejected as `citation_not_minimized` (fixture-strict mode).
   */
  strictResolutionQuoteMinimization?: boolean;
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
  /**
   * Pins the client to one concrete scope: reads default to it and writes
   * target it. `"*"` is a read wildcard, not a pin. Leave it unset to default
   * writes to `"scope:private"` while reads span every authorized scope.
   */
  scopeId?: string;
}

/** Minimal fetch shape the remote client depends on. */
export type HttpFetch = (input: string, init?: RequestInit) => Promise<Response>;

/**
 * Options for a profile — the durable-by-default facade over one
 * `scope:profile:<name>` scope.
 *
 * `openCortexProfile()` reads `dbPath`/`baseDir` and always opens a durable
 * SQLite file unless a pre-opened `db` is supplied. `client.profile()` reuses
 * the client's existing storage, so only `scopeId` applies there.
 */
export interface ProfileOptions extends Omit<LocalCortexOptions, "dbPath" | "scopeId"> {
  /** Explicit SQLite path. Takes precedence over `baseDir`. */
  dbPath?: string;
  /** Directory holding profile databases. Defaults to `~/.cortex/profiles`. */
  baseDir?: string;
  /** Explicit scope id. Defaults to `scope:profile:<sanitized-name>`. */
  scopeId?: string;
}

/** Alias used by the one-line `openCortexProfile()` entry point. */
export type OpenProfileOptions = ProfileOptions;

/** Options for `CortexProfile.remember()`. */
export interface ProfileRememberOptions {
  /** Document title stamped into evidence metadata. */
  title?: string;
  /** Source URI for the evidence row, when the caller wants document grouping. */
  sourceUri?: string;
  /** When set, also asserts a quote-verified belief under this claim key. */
  claimKey?: string;
  /** Validity timestamp for the evidence (and the derived belief). */
  validAt?: number;
  /** Extra evidence metadata. */
  metadata?: Record<string, unknown>;
}

/** Result of `CortexProfile.remember()`. */
export interface ProfileRememberResult {
  evidenceId: string;
  evidence: EvidenceRecord;
  /** Present only when `claimKey` was supplied and the belief was asserted. */
  beliefId?: string;
  belief?: BeliefRecord;
}

/** One conversation message accepted by `CortexProfile.ingest()`. */
export interface ProfileIngestMessage {
  role: "user" | "assistant" | "system";
  content: string;
  timestamp?: number;
}

/** Options for `CortexProfile.ingest()`. */
export interface ProfileIngestOptions {
  /**
   * Session id used for the `session://<sessionId>` source URI. Defaults to a
   * content-addressed id derived from the transcript, so replays dedupe too.
   */
  sessionId?: string;
}

/** Result of `CortexProfile.ingest()`. */
export interface ProfileIngestResult {
  evidenceId: string;
  messageCount: number;
  /** True when the transcript already existed under that session URI. */
  deduplicated: boolean;
}

/** Ergonomic recall budget presets for `CortexProfile.recall()`. */
export type ProfileRecallBudget = "low" | "mid" | "high";

/** Options for `CortexProfile.recall()`. */
export interface ProfileRecallOptions {
  /** Ergonomic preset mapped onto `k` / `maxTokens` / `rerank`; explicit fields win. */
  budget?: ProfileRecallBudget;
  k?: number;
  maxTokens?: number;
  rerank?: boolean;
  asOfValid?: number;
  /** Wave 93 — recorded-time cutoff forwarded verbatim (no client-side drop). */
  asOfRecorded?: number;
  /** Wave 93 — evidence-only proof projection. */
  evidenceOnly?: boolean;
  /** Wave 93 — explicit living-page slug side-field selector. */
  pageSlug?: string;
  /** Wave 93 — explicit relative-time request anchor (epoch ms). */
  referenceTime?: number;
  /** Wave 93 — IANA time zone echoed/validated by the request clock. */
  timeZone?: string;
  /** Wave 93 — half-open event occurrence interval `[start, end)`. */
  eventInterval?: { start: number; end: number };
  /** Wave 93 — bounded exact metadata-label selector over `metadata.labels`. */
  labels?: RecallRequest["labels"];
  /** Wave 93 — token sublimit for recall side fields inside `maxTokens`. */
  sourceContextTokens?: number;
  includeHistory?: boolean;
  /** Opt-in `cortex/resolution@1` applicability read through the same recall. */
  resolution?: ResolutionRequest;
  /** Equivalent snake_case wire spellings of the seven restrictions. */
  as_of_recorded?: number;
  page_slug?: string;
  reference_time?: number;
  time_zone?: string;
  event_interval?: { start: number; end: number };
  source_context_tokens?: number;
}

/** Options for `configureLearning()` preview and guarded apply. */
export interface ConfigureLearningOptions {
  /** Preview against Core policy with zero writes. */
  dryRun?: boolean;
  /** Convenience alias for `dryRun`; conflicting values reject. */
  preview?: boolean;
  /** Compare-and-set guard on the current canonical profile revision. */
  expectedRevision?: string;
}

/** Normalized result of `configureLearning()`. */
export interface ConfigureLearningResult {
  profile: LearningProfile;
  revision: string;
  changed: boolean;
  dryRun: boolean;
  scope?: ScopeRecord;
}

/** Flexible input accepted by `CortexHttpClient.grantContinuity()`. */
export interface GrantContinuityInput {
  scopeId?: string;
  scope?: string;
  scope_id?: string;
  senderPrincipalId?: string;
  sender_principal_id?: string;
  sender?: string;
  recipientPrincipalId?: string;
  recipient_principal_id?: string;
  recipient?: string;
  targetPrincipalId?: string;
  target_principal_id?: string;
  taskKey?: string;
  task_key?: string;
  now?: number;
  issuedAt?: number;
  issued_at?: number;
  ttlMs?: number;
  ttl_ms?: number;
  expiresAt?: number;
  expires_at?: number;
  grant?: RecipientGrant;
  [key: string]: unknown;
}

/** Response of `grantContinuity()`: the exact grant at top level and nested. */
export interface GrantContinuityResponse extends RecipientGrant {
  success?: boolean;
  status?: "ok";
  grant: RecipientGrant;
  granted?: {
    scopeId: string;
    senderPrincipalId: string;
    recipientPrincipalId: string;
  };
  [key: string]: unknown;
}

/** Response of `listContinuityGrants()` / `GET /v1/continuity/grants`. */
export interface ContinuityGrantsListResponse {
  success?: boolean;
  status?: "ok";
  schema?: string;
  scopeId?: string;
  grants: Array<{
    scopeId: string;
    principal: string;
    recipientPrincipalId: string;
    active: boolean;
    grantedAt: number;
    revokedAt?: number;
  }>;
  count: number;
  approvalAuthorityTransferred?: false;
  [key: string]: unknown;
}

/** Result of `CortexProfile.recall()`; `status` is preserved verbatim. */
export interface ProfileRecallResult {
  status: "ok" | "nothing_known";
  items: RecallItem[];
  /** Convenience projection of `items[].content`. */
  texts: string[];
  fencedContext: string;
  abstentionReason?: string;
  clarificationNeeded?:
    | RecallResponse["clarificationNeeded"]
    | Record<string, unknown>
    | null;
  livingBlocks?: RecallResponse["livingBlocks"] | Record<string, unknown> | null;
  /** Wave 93 bound request-clock interpretation echoed by the responder. */
  timeInterpretation?: RecallTimeInterpretation;
  /** Applied restriction receipt preserved through profile compaction. */
  recallRestrictions?: RecallRestrictionReceipt;
  /** Resolution envelope when `resolution` was requested and validated. */
  resolution?: RecallResponse["resolution"];
  resolutionSubject?: string;
  /** True when an older server omitted all proof extension fields. */
  legacyServerMode?: boolean;
  stats: RecallStats;
}

/** Target for `CortexProfile.forget()`. `reason` is mandatory. */
export interface ProfileForgetTarget {
  value?: string;
  evidenceId?: string;
  beliefId?: string;
  reason: string;
}

/** Options for `CortexProfile.list()`. */
export interface ProfileListOptions {
  q?: string;
  limit?: number;
  offset?: number;
}

/**
 * The ultra-clean four-verb memory surface over one profile scope.
 *
 * Every write still flows through `WriteGateway` via `record()`/`assert()`,
 * every read preserves an honest `status: "nothing_known"`, and `remember()`
 * deliberately exposes no `assertedBy` or `integrity` parameter, so a caller
 * cannot forge a principal or a trust level.
 */
export interface CortexProfile {
  readonly name: string;
  readonly scopeId: string;
  readonly client: CortexClientInterface;

  remember(content: string, options?: ProfileRememberOptions): Promise<ProfileRememberResult>;
  ingest(messages: ProfileIngestMessage[], options?: ProfileIngestOptions): Promise<ProfileIngestResult>;
  recall(query: string, options?: ProfileRecallOptions): Promise<ProfileRecallResult>;
  forget(target: ProfileForgetTarget): Promise<ForgetResult>;
  list(options?: ProfileListOptions): Promise<ScopeDocumentsResult>;

  /** Closes the owned client for an `openCortexProfile()` profile; a view never closes its parent. */
  close(): void;
}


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
  /** Present on a daemon that can route documents through a Docling parser. */
  docling?: {
    configured: boolean;
  };
  /**
   * Additive `cortex/resolution@1` capability discovery. A missing block on an
   * old daemon is `capability_missing`, never a verified resolution answer.
   */
  resolution?: ResolutionCapability;
  /**
   * Additive `cortex/continuity@1` capability discovery. A missing block on an
   * old daemon degrades to typed `unsupported`, never `ok`.
   */
  continuity?: ContinuityCapabilities;
  /**
   * Present on a daemon that knows its vision (image captioning) role: the
   * resolved mode (`dedicated` / `fallback` / `off`), the model it would call,
   * and — once a real call or probe decided — the verdict. O(1) and syscall-free
   * on the daemon side, so it never slows a liveness probe.
   */
  vision?: VisionCapability;
}

/** How a daemon's vision role is wired. */
export type VisionMode = "dedicated" | "fallback" | "off";

/** Why vision is not active; `null` when it is. */
export type VisionUnavailableReason =
  | "vision_unconfigured"
  | "vision_unavailable"
  | "vision_probe_failed";

/** Health-safe vision capability view (never a URL, key or key path). */
export interface VisionCapability {
  active: boolean;
  mode: VisionMode;
  model: string | null;
  concurrency: number;
  reason: VisionUnavailableReason | null;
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
  /**
   * Bulk-ingest caps, so a caller can reject an oversized batch before it
   * uploads a single byte. Absent on a daemon that predates `/v1/ingest/*`.
   */
  ingest?: {
    /** Per-file document cap in bytes. */
    maxFileBytes: number;
    /** Per-image cap in bytes (deliberately tighter than documents). */
    maxImageBytes: number;
    /** Whole-batch payload cap in bytes. */
    maxBatchBytes: number;
    /** Files accepted per job. */
    maxFiles: number;
  };
  [key: string]: unknown;
}

// ---------------------------------------------------------------------------
// Bulk ingest (`/v1/ingest/*`): uploads, server-side directories and jobs
// ---------------------------------------------------------------------------

/** Lifecycle state of one bulk ingest job. */
export type IngestJobStatus = "queued" | "running" | "completed" | "failed" | "cancelled";

/**
 * How the daemon reconciles a re-ingested file whose content already exists.
 *
 * - `auto` — the daemon's own policy (supersede when the source uri matches,
 *   otherwise attach media to the existing document);
 * - `attach_media` — never supersede, only attach new media to the existing row;
 * - `supersede` — replace the previous document revision under the same uri;
 * - `none` — plain `dedupeByContent` behaviour, no reconciliation at all.
 */
export type IngestReconcileMode = "auto" | "attach_media" | "supersede" | "none";

/** One file-level failure inside an ingest job (the daemon keeps the first 50). */
export interface IngestJobError {
  filename: string;
  message: string;
  code?: string;
}

/**
 * Per-file receipt for one accepted upload or directory entry.
 *
 * `evidenceIds` are the records the gateway actually wrote (a chunked document
 * has several), while `hasMedia`/`mediaType` make a raster upload visible in a
 * batch response without leaking the stripped bytes into the job status.
 */
export interface IngestItemReceipt {
  filename: string;
  /** Canonical source uri the record was written under (e.g. `upload://a.png`). */
  sourceUri?: string;
  evidenceIds: string[];
  evidenceCount: number;
  hasMedia: boolean;
  mediaType?: string;
  mediaSha256?: string;
  width?: number;
  height?: number;
  caption?: string;
  strippedSegments?: string[];
  warnings?: string[];
  /** Set when the same content was already present under another source uri. */
  duplicateOf?: string;
  /** True when reconciliation replaced or extended an already-ingested file. */
  updated?: boolean;
  /** The source uri the superseded revision lived under, when it moved. */
  replacedSourceUri?: string;
  /** Number of media artifacts attached to an existing document by this file. */
  mediaAttached?: number;
}

/**
 * One bulk ingest job, live or read back from the durable job ledger.
 *
 * Counters are the daemon's own; `accepted` is the number of files the
 * acceptance step took, `processedFiles` how many the worker finished, and
 * `items` one receipt per accepted file (bounded memory: first 2,000 files).
 */
export interface IngestJob {
  id: string;
  /** The daemon's ledger spelling of `id`, when it reports both. */
  jobId?: string;
  kind: "upload" | "directory";
  status: IngestJobStatus;
  scopeId: string;
  totalFiles: number;
  accepted?: number;
  processedFiles: number;
  evidenceCount: number;
  failedFiles: number;
  duplicateFiles: number;
  blockedFiles: number;
  /** Files reconciled onto an existing document (superseded or media-attached). */
  updatedFiles?: number;
  /** Media artifacts attached to existing documents by this job. */
  mediaAttached?: number;
  warningFiles?: number;
  skippedFiles?: number;
  bytes: number;
  processedBytes?: number;
  /** File the worker is currently parsing. */
  currentFile?: string;
  elapsedMs?: number;
  /** Remaining wall-clock estimate, when the daemon can compute one. */
  etaMs?: number;
  createdAt: number;
  startedAt?: number;
  finishedAt?: number;
  sourcePath?: string;
  errors: IngestJobError[];
  items?: IngestItemReceipt[];
  /** Auto-KG entities newly promoted into the visible graph by this job. */
  graphEntities?: number;
  /** Auto-KG co-occurrence relations newly promoted by this job. */
  graphRelations?: number;
  /** Wall-clock time of the post-ingest graph promotion. */
  graphBuildElapsedMs?: number;
  /** Set when graph promotion failed; the evidence itself is still committed. */
  graphBuildError?: string;
  /** True when the answer came from the durable ledger after a restart. */
  durable?: boolean;
}

/**
 * One file handed to `ingestBatch()`.
 *
 * Either `text`, `contentBase64` or `content` carries the payload; the binary
 * form is base64-encoded in JSON mode and sent as a Blob part in multipart
 * mode. `name` keeps its extension, because that is what the daemon parses.
 */
export interface IngestBatchFileInput {
  name: string;
  /** Plain-text payload (JSON mode). */
  text?: string;
  /** Raw bytes; JSON mode base64-encodes them, multipart sends a Blob part. */
  content?: Uint8Array | ArrayBuffer | Blob;
  /** Pre-encoded payload (JSON mode); a `data:` URI prefix is tolerated. */
  contentBase64?: string;
  /** Declared MIME type, preserved on the multipart part. */
  mimeType?: string;
}

/** Options for `ingestBatch()`. */
export interface IngestBatchOptions {
  scopeId?: string;
  chunk?: boolean;
  dedupeByContent?: boolean;
  /**
   * Idempotent re-ingest policy for files whose content is already present.
   * Omitted means the daemon's default (no reconciliation).
   */
  reconcile?: IngestReconcileMode;
  /** Run the daemon's bounded text-extraction (OCR) pass on accepted files. */
  ocr?: boolean;
  /**
   * Force the wire format. Omitted means JSON when every file already carries
   * `text`/`contentBase64`, and multipart as soon as one file carries bytes.
   */
  mode?: "multipart" | "json";
}

/** `202` answer of `POST /v1/ingest/batch` (and, plus `path`, of `/v1/ingest/dir`). */
export interface IngestBatchAccepted {
  success: boolean;
  jobId: string;
  accepted: number;
  bytes: number;
  status: IngestJobStatus;
  /** True when at least one accepted file carries a raster payload. */
  hasMedia?: boolean;
  /** Acceptance-time receipts, one per file, already naming each image. */
  items?: IngestItemReceipt[];
}

/** Body for `ingestDir()`: one allowlisted server-side directory. */
export interface IngestDirInput {
  path: string;
  scopeId?: string;
  chunk?: boolean;
  dedupeByContent?: boolean;
  /** Idempotent re-ingest policy for files whose content is already present. */
  reconcile?: IngestReconcileMode;
  /** Run the daemon's bounded text-extraction (OCR) pass on accepted files. */
  ocr?: boolean;
}

/** Options for `ingestStatus()`: a named job, or the newest job of one scope. */
export interface IngestStatusOptions {
  jobId?: string;
  scopeId?: string;
}

/** Options for `ingestJobs()`. */
export interface IngestJobsOptions {
  /** Newest-first page size; the daemon caps it at its 100-job history. */
  limit?: number;
}

/** `GET /v1/ingest/jobs` — this daemon's recent ingest jobs, newest first. */
export interface IngestJobsResponse {
  success: boolean;
  jobs: IngestJob[];
}

/** Options for `abortIngest()`. */
export interface AbortIngestOptions {
  jobId?: string;
  scopeId?: string;
}

/** `POST /v1/ingest/abort` — the in-flight ingest job was terminated. */
export interface AbortIngestResponse {
  success: boolean;
  /** The job that was terminated, when the daemon names it. */
  jobId?: string;
  aborted: boolean;
  /** Lifecycle state after the abort; absent when nothing was in flight. */
  status?: IngestJobStatus;
}

/** Options for `waitForIngestJob()`. */
export interface IngestWaitOptions {
  /** Delay between status polls in milliseconds. Defaults to `250`. */
  pollIntervalMs?: number;
  /** Hard ceiling for the whole wait in milliseconds. Defaults to five minutes. */
  timeoutMs?: number;
  /** Called with every polled snapshot, including the terminal one. */
  onProgress?: (job: IngestJob) => void;
  /** Aborting rejects with `CortexError("aborted")`. */
  signal?: AbortSignal;
}

// ---------------------------------------------------------------------------
// Vision (`/v1/vision*`): image captioning over registered document images
// ---------------------------------------------------------------------------

/** Body for `startVision()`: one scope (optionally one document) of images. */
export interface VisionJobOptions {
  /** Target scope; falls back to the client's write scope. */
  scopeId?: string;
  /** Restrict the run to one parent document URI (exact match). */
  sourceUri?: string;
  /**
   * Plan only: counts pending images and cache hits with **0 provider calls and
   * 0 writes**, and resolves with the plan instead of starting a job.
   */
  dryRun?: boolean;
  /** Parallel caption calls, clamped to 1…32 by the daemon. */
  concurrency?: number;
  /** Upper bound on images selected for this run. */
  maxImages?: number;
  /** Attach the image bytes as `evidence.media` (default `true`). */
  storeMedia?: boolean;
  /**
   * Retry images previously marked `failed` alongside any pending images,
   * skipping already-captioned ones.
   */
  retryFailed?: boolean;
  /**
   * Retry exactly one failed image by id — even a permanent failure. Never
   * widens to the rest of the queue when the id is unknown or out of scope.
   */
  retryImageId?: string;
}

/** Alias for {@link VisionJobOptions} (the `startVision()` request body). */
export type VisionStartOptions = VisionJobOptions;

/** `POST /v1/vision` — a dry-run plan (`200`) or a started job (`202`). */
export interface VisionStartResponse {
  success: boolean;
  scopeId: string;
  model?: string;
  /** Present when a job was started (or one was already running). */
  jobId?: string;
  /** `"running"` for a started job; `"dryRun"`-only answers omit it. */
  status?: string;
  dryRun?: boolean;
  alreadyRunning?: boolean;
  /** Echo of the explicit single-image repair target, when one was named. */
  retryImageId?: string;
  /** Plan counters (dry run) — also present on the first status poll. */
  imagesTotal?: number;
  /** Pending images still left after this plan/run. */
  imagesRemaining?: number;
  imagesCaptioned?: number;
  imagesSkippedLowSignal?: number;
  imagesFailed?: number;
  /** Bounded strict-JSON retries used so far. */
  formatRetries?: number;
  /** Captions salvaged from descriptive prose after JSON attempts failed. */
  salvagedFromProse?: number;
  cacheHits?: number;
  modelCalls?: number;
  inputTokens?: number;
  outputTokens?: number;
  elapsedMs?: number;
  storeMedia?: boolean;
  concurrency?: number;
  [key: string]: unknown;
}

/** One per-image failure inside a vision run (bounded by the worker). */
export interface VisionJobError {
  imageId: string;
  message: string;
  code?: string;
}

/** Options for `visionStatus()`: one named job, or one scope's newest job. */
export interface VisionStatusOptions {
  jobId?: string;
  scopeId?: string;
}

/** `GET /v1/vision/status` — live job progress, scope coverage and capability. */
export interface VisionStatusResponse {
  success: boolean;
  jobId: string | null;
  scopeId: string;
  /** `idle` when this scope has never run a vision job. */
  status: string;
  model?: string | null;
  lastStatus?: string;
  sourceUri?: string;
  processed?: number;
  imagesTotal: number;
  /** Pending images still left in the scope after this run. */
  imagesRemaining?: number;
  imagesCaptioned: number;
  imagesSkippedLowSignal: number;
  imagesFailed: number;
  /** Bounded strict-JSON retries used so far. */
  formatRetries?: number;
  /** Captions salvaged from descriptive prose after JSON attempts failed. */
  salvagedFromProse?: number;
  cacheHits: number;
  modelCalls: number;
  inputTokens: number;
  outputTokens: number;
  elapsedMs: number;
  errors: VisionJobError[];
  startedAt?: number;
  finishedAt?: number;
  error?: string;
  /** Scope-wide image coverage: the honest answer to "is vision complete?". */
  visionCoverage?: VisionCoverageSummary;
  /** Bounded, sanitized sample of failed images (newest first). */
  failedImages?: VisionFailedImageDiagnostic[];
  /** The daemon's vision verdict (`dedicated` / `fallback` / `off`). */
  capability?: VisionCapability;
  /** True when the answer came from the durable job ledger after a restart. */
  durable?: boolean;
  /** The nested durable-unified job view, when the answer is post-restart. */
  job?: Record<string, unknown>;
}

/** Options for `abortVision()`. */
export interface AbortVisionOptions {
  jobId?: string;
  scopeId?: string;
}

/** `POST /v1/vision/abort` — the in-flight vision job was terminated. */
export interface AbortVisionResponse {
  success: boolean;
  jobId?: string;
  scopeId?: string;
  aborted: boolean;
  /** Lifecycle state after the abort (`cancelled`), or `idle` when nothing ran. */
  status?: string;
}

/** Evidence input with an optional scope that falls back to the client default. */
export type RecordInput = Omit<EvidenceInput, "scopeId"> & { scopeId?: string };
/**
 * Recall request. `scopeId`/`scopeIds` follow the multi-scope read rules: an
 * explicit concrete `scopeId` (or a pinned client) stays strictly single-scope,
 * `"*"` / an explicit list searches that set, and an unpinned client with
 * neither searches every authorized scope.
 *
 * Source narrowing is a second, independent axis: `sourcePrefix` restricts the
 * answer to one `sourceUri` prefix, while `includeSourcePrefixes` /
 * `excludeSourcePrefixes` accept a bounded list. Exclude always wins, and the
 * same prefix on both sides is rejected (`source_filter.conflict`) before a
 * request is sent.
 */
export type RecallInput = Omit<RecallRequest, "scopeId"> & {
  scopeId?: string;
  /** One `sourceUri` prefix, e.g. `"gitlab://org/repo-a/"`. */
  sourcePrefix?: string;
  /** Include only `sourceUri` values under one of these prefixes. */
  includeSourcePrefixes?: readonly string[];
  /** Exclude every `sourceUri` value under one of these prefixes (wins over include). */
  excludeSourcePrefixes?: readonly string[];
  /** Equivalent snake_case spellings accepted by the shared restriction normalizer. */
  as_of_recorded?: number;
  page_slug?: string;
  reference_time?: number;
  time_zone?: string;
  event_interval?: { start: number; end: number };
  source_context_tokens?: number;
};

/** Recall input that explicitly opts into `cortex/resolution@1`. */
export type ResolutionRecallInput = RecallInput & { resolution: ResolutionRequest };

/**
 * Result of an opt-in resolution recall. A legacy responder that omits the
 * extension (even on an ordinary `status: "ok"` payload) yields a typed
 * `ResolutionUnsupported`, never a silently promoted answer.
 */
export type RecallResolutionOutcome =
  | RecallResponse
  | (ResolutionUnsupported & { resolution?: undefined });
/** Belief input with an optional scope that falls back to the client default. */
export type AssertInput = Omit<BeliefInput, "scopeId"> & { scopeId?: string };
/** Forget request with an optional scope that falls back to the client default. */
export type ForgetRequest = Omit<ForgetInput, "scopeId"> & { scopeId?: string };
/** Watch input with an optional scope that falls back to the client default. */
export type WatchInput = Omit<CreateWatchInput, "scopeId"> & { scopeId?: string };
/** Work-order input with an optional scope that falls back to the client default. */
export type WorkOrderInput = Omit<CreateWorkOrderInput, "scopeId"> & { scopeId?: string };

/** Scope-aware options for `graphCore()`. */
export type GraphCoreInput = GraphCoreOptions & {
  scope?: string;
  /** Explicit multi-scope list or `"*"`; cannot be combined with `scope`. */
  scopeIds?: readonly string[] | "*";
};
/** Scope-aware options for `graphNeighborhood()`. */
export type GraphNeighborhoodInput = GraphNeighborhoodOptions & { scope?: string };
/** Scope-aware options for `lookupEntity()`. */
export interface LookupEntityOptions {
  scope?: string;
  /** Explicit multi-scope list or `"*"`; cannot be combined with `scope`. */
  scopeIds?: readonly string[] | "*";
  limit?: number;
  neighborLimit?: number;
  evidenceLimit?: number;
}
/** Scope-aware options for `searchCommunities()`. */
export interface CommunitySearchOptions {
  scope?: string;
  /** Explicit multi-scope list or `"*"`; cannot be combined with `scope`. */
  scopeIds?: readonly string[] | "*";
  limit?: number;
}
/** Scope-aware options for `listDocuments()`. */
export type ListDocumentsOptions = ScopeDocumentsOptions & {
  scope?: string;
  /** Explicit multi-scope list or `"*"`; cannot be combined with `scope`. */
  scopeIds?: readonly string[] | "*";
};
/** Scope-aware options for `deleteDocument()`. */
export interface DeleteDocumentOptions {
  scope?: string;
  reason?: string;
}

// ---------------------------------------------------------------------------
// Source lifecycle: archive / unarchive, source-prefix forget, stats
// ---------------------------------------------------------------------------

/**
 * Target for `archive()`: exactly one of `evidenceId` (one row) or
 * `sourcePrefix` (every active row under that prefix).
 *
 * Archive is the reversible middle state between active and retracted: the row
 * stays a valid citation anchor and an independent support root, but recall,
 * FTS, vectors and document listings stop returning it. `"*"` and scope arrays
 * are rejected locally, because a write never fans out past the caller.
 */
export interface ArchiveEvidenceOptions {
  scopeId?: string;
  evidenceId?: string;
  sourcePrefix?: string;
  reason?: string;
  limit?: number;
}

/** Target for `archiveBySource()`: every active row under one concrete prefix. */
export interface ArchiveBySourceInput {
  scopeId?: string;
  sourcePrefix: string;
  reason?: string;
  limit?: number;
}

/** Target for `unarchive()`: exactly one of `evidenceId` or `sourcePrefix`. */
export interface UnarchiveOptions {
  scopeId?: string;
  evidenceId?: string;
  sourcePrefix?: string;
  limit?: number;
}

/**
 * Body for `forgetBySource()`.
 *
 * `sourcePrefix` is mandatory and concrete (`"*"` is rejected locally).
 * `async: true` asks the daemon for the durable background path: it answers
 * `202` with a job id instead of running the sweep inside the request.
 */
export interface ForgetBySourceInput {
  scopeId?: string;
  sourcePrefix: string;
  reason?: string;
  limit?: number;
  cryptoShred?: boolean;
  async?: boolean;
}

/**
 * `202` answer of an async `POST /v1/forget/by-source`: a durable job id plus
 * the live counters, supervised through `forgetStatus()` / `forgetAbort()`.
 */
export interface ForgetBySourceJobResult {
  success: boolean;
  jobId: string;
  scopeId: string;
  sourcePrefix: string;
  /** `running` | `queued` | `completed` | `failed` | `aborted` | `interrupted`. */
  status: "queued" | "running" | "completed" | "failed" | "aborted" | "interrupted" | (string & {});
  matched: number;
  processed: number;
  retracted: number;
  failed: number;
  evidenceIds: string[];
  /** The daemon's ledger spelling of `evidenceIds`. */
  retractedEvidenceIds?: string[];
  phase?: string;
  createdAt?: number;
  startedAt?: number;
  finishedAt?: number;
  code?: string;
  error?: string;
}

/**
 * Answer of `POST /v1/forget/by-source`: the sync `ForgetBySourceResult` or,
 * with `async: true`, a `ForgetBySourceJobResult`. Branch on `jobId`, not on
 * the HTTP status the client never exposes.
 */
export type ForgetBySourceResponse = ForgetBySourceResult | ForgetBySourceJobResult;

/** Options for `forgetStatus()` / `forgetAbort()`. */
export interface ForgetJobOptions {
  jobId?: string;
  scopeId?: string;
}

/**
 * Lifecycle status of a source-prefix forget job.
 *
 * `idle` is the honest answer when no job has ever run in the scope; `aborted`
 * and `interrupted` are terminal and must stop any client-side polling.
 */
export type ForgetJobStatus =
  | "idle"
  | "queued"
  | "running"
  | "completed"
  | "failed"
  | "aborted"
  | "interrupted"
  | (string & {});

/**
 * `GET /v1/forget/status` — the named job, or the newest source-prefix forget
 * job of one scope, as a FLAT view (the daemon does not nest a `job` object).
 *
 * An idle scope answers `{ success: true, jobId: null, status: "idle", matched:
 * 0, processed: 0, retracted: 0, failed: 0, evidenceIds: [] }`.
 */
export interface ForgetStatusResponse {
  success: boolean;
  status: ForgetJobStatus;
  jobId?: string | null;
  scopeId?: string;
  sourcePrefix?: string;
  phase?: string;
  /** Terminal reason reported alongside `status`, when the daemon has one. */
  lastStatus?: string;
  matched?: number;
  processed?: number;
  retracted?: number;
  failed?: number;
  evidenceIds?: string[];
  /** The daemon's ledger spelling of `evidenceIds`. */
  retractedEvidenceIds?: string[];
  createdAt?: number;
  startedAt?: number;
  heartbeatAt?: number;
  finishedAt?: number;
  abortRequested?: boolean;
  /** True when the answer came from the durable ledger after a restart. */
  durable?: boolean;
  error?: string;
  /** Compatibility shape for a daemon that nests the job under `job`. */
  job?: ForgetJobSnapshot;
  jobs?: ForgetJobSnapshot[];
  code?: string;
}

/** Legacy nested job view, kept for older daemons that wrapped the status. */
export interface ForgetJobSnapshot {
  jobId: string;
  scopeId: string;
  sourcePrefix?: string;
  status: string;
  matched?: number;
  processed?: number;
  retracted?: number;
  failed?: number;
  evidenceIds?: string[];
  startedAt?: number;
  finishedAt?: number;
  error?: string;
}

/**
 * Unified daemon job vocabulary (`GET /v1/jobs`, `GET /v1/jobs/:id`).
 *
 * `DaemonJobKind` names the durable job families; a vision backfill is an
 * `enrich` job with `phase: "vision"`.
 */
export type DaemonJobKind = "ingest" | "enrich" | "reembed" | "forget" | "work";

export type DaemonJobStatus =
  | "queued"
  | "running"
  | "completed"
  | "failed"
  | "aborted"
  | "interrupted";

/**
 * One job as the unified API returns it: durable rows, live in-memory rows and
 * the merged view share this shape. Raw requests (and any headers/secrets) are
 * never included; `live` is true when fresh in-memory progress was merged.
 */
export interface DaemonJobView {
  jobId: string;
  scopeId: string;
  kind: DaemonJobKind;
  status: DaemonJobStatus | (string & {});
  lastStatus?: string;
  phase?: string;
  progress?: unknown;
  result?: unknown;
  error?: string | null;
  createdAt: number;
  startedAt?: number;
  heartbeatAt?: number;
  finishedAt?: number;
  /** True when the answer has a durable `daemon_jobs` row. */
  durable?: boolean;
  /** True when live in-memory progress was merged onto the row. */
  live?: boolean;
  /** Content-free work-order recovery metadata when kind is "work". */
  updatedAt?: number;
  leaseExpiresAt?: number;
  generation?: number;
  attempt?: number;
  nextEligibleAt?: number;
  failureCode?: string;
}

/** Filters and pagination for `listJobs()`. */
export interface ListJobsOptions {
  kind?: DaemonJobKind;
  status?: DaemonJobStatus;
  scopeId?: string;
  /** Page size, clamped server-side to `1..200` (default 20). */
  limit?: number;
  /** Rows to skip, clamped to `>= 0` (default 0). */
  offset?: number;
}

/** `GET /v1/jobs` — newest-first page plus exact pagination metadata. */
export interface ListJobsResponse {
  success: boolean;
  jobs: DaemonJobView[];
  total: number;
  limit: number;
  offset: number;
  hasMore: boolean;
}

/** `GET /v1/jobs/:id` — one live or durable job. */
export interface GetJobResponse {
  success: boolean;
  job: DaemonJobView;
}

/** Options for `stats()`: one concrete scope, an explicit subset, or `"*"`. */
export interface StatsOptions {
  scopeId?: string;
  scopeIds?: readonly string[] | "*";
}

/** Size bucket for the "facts" counter (evidence + beliefs + tombstones). */
export type FactsPerScopeBucket = "<1k" | "1k-10k" | "10k-100k" | "100k-1M" | ">=1M";

/**
 * Whole-read counters for `GET /v1/stats`.
 *
 * `evidence` is every row in the resolved scopes, so
 * `evidence === evidenceActive + evidenceArchived + evidenceRetracted`.
 * `archivedEvidence` is never folded into loss.
 */
export interface StatsStoreCounts {
  scopes: number;
  evidence: number;
  evidenceActive: number;
  evidenceArchived: number;
  evidenceRetracted: number;
  beliefs: number;
  contested: number;
  tombstones: number;
  entities: number;
  relations: number;
  communitySummaries: number;
  factsCount: number;
  factsBucket: FactsPerScopeBucket;
}

/** One scope's row of the `/v1/stats` `byScope` array. */
export interface StatsScopeCounts {
  scopeId: string;
  name: string;
  kind: string;
  evidence: number;
  evidenceActive: number;
  evidenceArchived: number;
  evidenceRetracted: number;
  beliefs: number;
  contested: number;
  entities: number;
  relations: number;
  tombstones: number;
  factsCount: number;
  factsBucket: FactsPerScopeBucket;
}

/** One bounded source-prefix row of the `/v1/stats` `bySourcePrefix` array. */
export interface StatsSourcePrefixCount {
  scopeId: string;
  sourcePrefix: string;
  evidence: number;
}

/** `/health`-shaped job summary echoed by `GET /v1/stats`. */
export interface StatsJobsSummary {
  /** Boolean by contract: true when anything is running or queued. */
  busy: boolean;
  /** One summary per active job (an array, never a count). */
  running: Array<Record<string, unknown>>;
  queued: number;
  interrupted: number;
  recent?: Array<Record<string, unknown>>;
}

/**
 * `GET /v1/stats` — the daemon's read-only operational counters.
 *
 * The remote client returns the payload unchanged; the embedded client emits
 * the same `store`, `byScope`, `bySourcePrefix` and `scopesQueried` structure
 * from its real engine, so the two clients stay shape-identical.
 */
export interface StatsResult {
  success: boolean;
  version?: string;
  uptimeMs?: number;
  /** Ordered scopes the read actually covered. */
  scopesQueried: string[];
  store: StatsStoreCounts;
  operational?: Record<string, unknown>;
  jobs?: StatsJobsSummary;
  byScope: StatsScopeCounts[];
  bySourcePrefix?: StatsSourcePrefixCount[];
}

/** Compact zero-SQL memory block returned by `GET /health`. */
export interface HealthMemorySummary {
  rssBytes: number;
  heapUsedBytes: number;
  cgroupLimitBytes: number | null;
  cgroupCurrentBytes: number | null;
  effectiveBudgetBytes: number;
  slabCapBytes: number | null;
  slabReservedBytes: number;
  slabPeakBytes: number;
  slabRefusals: number;
  replayFallbacks: number;
  replayFullReloads: number;
  shedCount: number;
  inFlight: {
    embed: number;
    ingest: number;
    enrich: number;
    vision: number;
    ocr: number;
  };
}

/** Detailed zero-SQL memory & concurrency breakdown returned by `GET /v1/memory`. */
export interface MemoryTelemetryResult {
  success: boolean;
  process: {
    rssBytes: number;
    heapTotalBytes: number;
    heapUsedBytes: number;
    externalBytes: number;
    arrayBuffersBytes: number;
    cgroupCurrentBytes: number | null;
  };
  budget: {
    cgroupLimitBytes: number | null;
    cgroupSource: "cgroup-v2" | "cgroup-v1" | "none";
    hostMemoryBytes: number;
    effectiveLimitBytes: number;
    maxVectorSlabBytes: number;
    slabCapSource: "cli" | "env" | "cgroup" | "host";
    softRssThresholdBytes: number;
  };
  vectorSlab: Record<string, unknown>;
  vectorReplay: Record<string, unknown>;
  pressure: {
    shedCount: number;
    lastShedAt: number | null;
    lastShedRssBeforeBytes: number | null;
    lastShedRssAfterBytes: number | null;
    lastShedSlabBytesFreed: number;
  };
  coldReader: Record<string, unknown>;
  concurrency: {
    embed: number;
    ingest: number;
    vision: number;
    ocr: number;
    autoEnrich: boolean;
  };
  inFlight: {
    embed: number;
    ingest: number;
    enrich: number;
    vision: number;
    ocr: number;
  };
}

/**
 * The resolved read target of an SDK read call (`cortex/multi-scope@1` R1–R3).
 *
 * - `wildcard` — every scope the caller is authorized to read (`"*"`);
 * - `single` — one concrete scope, the byte-identical single-scope pipeline;
 * - `multi` — an explicit, deduplicated, caller-ordered scope list.
 */
export type ReadScopeResolution =
  | { kind: "wildcard" }
  | { kind: "single"; scopeId: string }
  | { kind: "multi"; scopeIds: string[] };

/**
 * Validate and resolve a multi-scope read request (R1) for both SDK clients.
 *
 * Precedence: an explicit `scopeIds` wins, then an explicit `scopeId`, then the
 * client's pinned scope, then the unpinned default (every authorized scope).
 * A singular and a plural parameter can never be combined, an explicit empty
 * list is rejected, concrete list entries are trimmed, and the only valid
 * wildcard array form is `["*"]` — a mixed array such as
 * `["scope:a", "*"]` is rejected as `invalid_request`.
 */
export function resolveReadScopes(
  scopeId: string | undefined,
  scopeIds: readonly string[] | "*" | undefined,
  pinnedScopeId: string | undefined,
): ReadScopeResolution {
  const rawScopeId: unknown = scopeId;
  const rawScopeIds: unknown = scopeIds;

  if (rawScopeId !== undefined && typeof rawScopeId !== "string") {
    throw new CortexError("invalid_request", "scopeId must be a string");
  }
  if (typeof rawScopeId === "string" && rawScopeId.trim().length === 0) {
    throw new CortexError("invalid_request", "scopeId must be a non-empty string");
  }
  if (rawScopeIds !== undefined) {
    if (typeof rawScopeIds === "string" && rawScopeIds !== ALL_SCOPES_WILDCARD) {
      throw new CortexError("invalid_request", 'scopeIds must be an array or "*"');
    }
    if (!Array.isArray(rawScopeIds) && rawScopeIds !== ALL_SCOPES_WILDCARD) {
      throw new CortexError("invalid_request", 'scopeIds must be an array or "*"');
    }
    if (Array.isArray(rawScopeIds) && rawScopeIds.length === 0) {
      throw new CortexError("invalid_request", "scopeIds must not be an empty array");
    }
  }
  if (rawScopeId !== undefined && rawScopeIds !== undefined) {
    throw new CortexError(
      "invalid_request",
      "scopeId cannot be combined with scopeIds on a read request",
      { scopeId: rawScopeId },
    );
  }

  if (rawScopeIds === ALL_SCOPES_WILDCARD) return { kind: "wildcard" };
  if (Array.isArray(rawScopeIds)) {
    const wildcardEntries = rawScopeIds.filter((entry) => entry === ALL_SCOPES_WILDCARD);
    if (wildcardEntries.length > 0) {
      if (rawScopeIds.length > 1) {
        throw new CortexError("invalid_request", 'a wildcard scopeIds array must be exactly ["*"]');
      }
      return { kind: "wildcard" };
    }
    const deduped: string[] = [];
    const seen = new Set<string>();
    for (const entry of rawScopeIds) {
      const trimmed = typeof entry === "string" ? entry.trim() : "";
      if (trimmed.length === 0) {
        throw new CortexError("invalid_request", "scopeIds entries must be non-empty strings");
      }
      if (seen.has(trimmed)) continue;
      seen.add(trimmed);
      deduped.push(trimmed);
    }
    return { kind: "multi", scopeIds: deduped };
  }
  if (typeof rawScopeId === "string") {
    return rawScopeId === ALL_SCOPES_WILDCARD
      ? { kind: "wildcard" }
      : { kind: "single", scopeId: rawScopeId };
  }
  if (pinnedScopeId !== undefined) return { kind: "single", scopeId: pinnedScopeId };
  return { kind: "wildcard" };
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

// ---------------------------------------------------------------------------
// Multi-forge git sources (Wave 31)
// ---------------------------------------------------------------------------

/** Git forge vendor Cortex can connect: GitHub, GitLab or Gitea. */
export type GitForgeVendor = "github" | "gitlab" | "gitea";

/** Lifecycle state of one configured repository connection. */
export type GitSourceStatus = "idle" | "syncing" | "ok" | "error";

/** A repository the token can reach, normalised across the three forges. */
export interface GitRepoRef {
  owner: string;
  name: string;
  fullName: string;
  defaultBranch?: string | null;
  isPrivate: boolean;
  webUrl?: string | null;
  cloneUrl: string;
}

/** Body for `CortexHttpClient.verifyGitSource()`. */
export interface GitVerifyInput {
  vendor: GitForgeVendor;
  /** PAT sent only to the forge, never persisted by the SDK. */
  token?: string;
  /** Self-hosted forge origin, e.g. `https://git.example.org`. */
  baseUrl?: string;
}

/** `POST /v1/sources/git/verify` — credential check (403 least-privilege is valid). */
export interface GitVerifyResult {
  valid: boolean;
  login?: string | null;
  message?: string;
}

/** Body for `CortexHttpClient.browseGitRepos()`. */
export interface GitBrowseInput {
  vendor: GitForgeVendor;
  token?: string;
  baseUrl?: string;
  /** 1-based page, forges that paginate. */
  page?: number;
}

/** `POST /v1/sources/git/browse` — repositories the token can reach. */
export interface GitBrowseResult {
  vendor: GitForgeVendor;
  repos: GitRepoRef[];
  page?: number;
  hasMore?: boolean;
}

/**
 * A configured repository connection as seen by callers.
 *
 * The decrypted token and its ciphertext columns are deliberately absent: only
 * `hasToken` and the optional `tokenLast4` hint leak that a credential exists.
 */
export interface GitSourceRecord {
  id: string;
  scopeId: string;
  name: string;
  vendor: GitForgeVendor;
  repoUrl: string;
  baseUrl?: string;
  branch: string;
  globs: string[];
  hasToken: boolean;
  tokenLast4?: string;
  wikiEnabled: boolean;
  autoSyncMinutes: number;
  consecutiveFailures: number;
  nextSyncDue?: number;
  lastCommitSha?: string;
  lastSyncedAt?: number;
  lastStatus: GitSourceStatus;
  lastError?: string;
  documentCount: number;
  createdAt: number;
}

/** Body for `CortexHttpClient.connectGitSource()`. */
export interface ConnectGitSourceInput {
  scopeId?: string;
  name?: string;
  repoUrl: string;
  /** Omitted → the daemon auto-detects the vendor from `repoUrl`/`baseUrl`. */
  vendor?: GitForgeVendor;
  baseUrl?: string;
  branch?: string;
  globs?: string[];
  token?: string;
  autoSyncMinutes?: number;
  wikiEnabled?: boolean;
  allowLocalRepo?: boolean;
}

/** PATCH body for `CortexHttpClient.updateGitSource()`. */
export interface UpdateGitSourceInput {
  name?: string;
  branch?: string;
  globs?: string[];
  /** `null` clears the stored token; `undefined` leaves it untouched. */
  token?: string | null;
  autoSyncMinutes?: number;
  /** `null` clears the forge origin. */
  baseUrl?: string | null;
  wikiEnabled?: boolean;
}

/** `POST /v1/sources/git/:id/sync` — one incremental sync result. */
export interface GitSourceSyncResponse {
  success?: boolean;
  connectionId: string;
  scopeId: string;
  commitSha?: string;
  filesScanned: number;
  filesIngested: number;
  filesSkipped: number;
  filesForgotten: number;
  evidenceCount: number;
  wikiPagesIngested?: number;
  elapsedMs: number;
}

/** `POST /v1/sources/git/:id/abort` — the in-flight sync was terminated. */
export interface GitSourceAbortResponse {
  aborted: boolean;
  connectionId?: string;
  status?: GitSourceStatus;
  message?: string;
}

/** `DELETE /v1/sources/{git,connectors}/:id` — deletion (and optional purge) result. */
export interface DeleteSourceResponse {
  deleted: boolean;
  /** Evidence chunks purged alongside the connection (`purgeDocuments=true`). */
  purgedEvidenceCount?: number;
  /** Compatibility alias for `purgedEvidenceCount`; both carry the real count. */
  purgedDocuments?: number;
}

// ---------------------------------------------------------------------------
// Connector plugins (Wave 31)
// ---------------------------------------------------------------------------

/** One field of a connector plugin's configuration form. */
export interface ConnectorFieldSpec {
  key: string;
  label: string;
  type: "text" | "url" | "secret" | "number" | "boolean" | "csv";
  required?: boolean;
  placeholder?: string;
  description?: string;
  defaultValue?: string | number | boolean;
}

/** Plugin metadata returned by `GET /v1/connectors`. */
export interface ConnectorPluginDescriptor {
  id: string;
  label: string;
  description: string;
  configSchema: readonly ConnectorFieldSpec[];
}

/** Lifecycle state of one configured connector source. */
export type ConnectorStatus = "idle" | "syncing" | "ok" | "error";

/**
 * A configured connector source as seen by callers.
 *
 * Plaintext secrets are absent: only `hasSecrets` and the secret *key names*
 * leak that a credential exists.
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

/** Body for `CortexHttpClient.connectConnectorSource()`. */
export interface CreateConnectorSourceInput {
  scopeId?: string;
  pluginId: string;
  name: string;
  config: Record<string, unknown>;
  secrets?: Record<string, string>;
  autoSyncMinutes?: number;
}

/** PATCH body for `CortexHttpClient.updateConnectorSource()`. */
export interface UpdateConnectorSourceInput {
  name?: string;
  config?: Record<string, unknown>;
  /** `null` clears the stored secrets; `undefined` leaves them untouched. */
  secrets?: Record<string, string> | null;
  autoSyncMinutes?: number;
}

/** Body for `CortexHttpClient.verifyConnector()`. */
export interface ConnectorVerifyInput {
  config: Record<string, unknown>;
  secrets?: Record<string, string>;
}

/** `POST /v1/connectors/:pluginId/verify` — one cheap authenticated read. */
export interface ConnectorVerifyResult {
  ok: boolean;
  message: string;
  statusCode?: number;
}

/** `POST /v1/sources/connectors/:id/sync` — one connector delta sync result. */
export interface ConnectorSourceSyncResponse {
  success?: boolean;
  sourceId: string;
  pluginId: string;
  scopeId: string;
  itemsUpserted: number;
  itemsSkipped: number;
  itemsDeleted: number;
  evidenceCount: number;
  elapsedMs: number;
}

/** `POST /v1/sources/connectors/:id/abort` — the in-flight sync was terminated. */
export interface ConnectorSourceAbortResponse {
  aborted: boolean;
  sourceId?: string;
  status?: ConnectorStatus;
  message?: string;
}

// ---------------------------------------------------------------------------
// Knowledge pages & skill compiler requests (Wave 31 live wiring)
// ---------------------------------------------------------------------------

/** `createPage()` input: the caller's scope falls back to the client default. */
export type CreatePageInput = Omit<CreateKnowledgePageInput, "scopeId"> & { scopeId?: string };

/** `patchPage()` input: structured delta ops applied to the page manifest. */
export interface PagePatchInput {
  scopeId?: string;
  ops: PageDeltaOp[];
  reason?: string;
}

/** `compileSkill()` input: `CompileSkillOptions` plus the client's scope. */
export type CompileSkillRequest = CompileSkillOptions & { scopeId?: string };


/** Lifecycle state of a background daemon job. */
export type BackgroundJobStatus = "running" | "completed" | "failed" | "cancelled";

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
  /** Target exactly one source document (filename/origin URI), not a comma list. */
  sourceUri?: string;
  /** Target a bounded set of source documents; the daemon caps this at 200. */
  sourceUris?: readonly string[];
  /** Enrichment depth: the cheap fast pass or the full extraction pass. */
  profile?: "fast" | "full";
  /**
   * Retire graph artifacts the scaffolding produced for chunks that are no
   * longer active, so the scope converges on the live corpus.
   */
  retireAutoScaffolding?: boolean;
  /** Emit the detail pass (per-entity/relationship detail) after extraction. */
  detailPass?: boolean;
  /**
   * Ask for the decision set and the cost estimate without mutating anything:
   * the daemon answers `200` with `{ success, scopeId, dryRun: true, plan }`.
   * `enrichPlan()` is the typed shorthand for exactly this call.
   */
  dryRun?: boolean;
  /** Chunks packed into one LLM request (per-document batching window). */
  maxBatchChars?: number;
  /** Character budget of one cross-document pack. */
  maxCrossDocPackChars?: number;
  /** Documents above this many characters are windowed instead of batched whole. */
  longDocumentTriggerChars?: number;
  /** Pack long documents into consecutive windows instead of one giant request. */
  packWindowedDocs?: boolean;
  /** Bound the run to `sourceUri` values under one of these prefixes. */
  includeSourcePrefixes?: readonly string[];
  /** Exclude every `sourceUri` under one of these prefixes (wins over include). */
  excludeSourcePrefixes?: readonly string[];
  /** Re-run a scope the daemon would otherwise consider already enriched. */
  force?: boolean;
}

/** Alias for the `POST /v1/enrich` input (`enrich()` / `enrichPlan()`). */
export type EnrichInput = EnrichScopeOptions;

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
  /** Community summaries reused from the previous run (delta enrichment). */
  communitySummariesReused?: number;
  /** Community summaries newly generated during this run (delta enrichment). */
  communitySummariesGenerated?: number;
  /** Citations the extractor verified against their evidence quotes. */
  verifyOk?: number;
  /** Citations the extractor could not verify (quote mismatch / missing evidence). */
  verifyFailures?: number;
  inputTokens: number;
  outputTokens: number;
  elapsedMs: number;
  /** Per-phase wall milliseconds (extract / consolidate / communities). */
  phaseWallMs?: Record<string, number>;
  /** Per-phase provider call counts, preserved across restarts. */
  phaseCalls?: Record<string, number>;
  /** Chunks skipped as low-signal and terminally stamped. */
  skippedLowSignal?: number;
  /** Chunks skipped because the current content hash was already enriched. */
  skippedAlreadyEnriched?: number;
  batchIndexReached?: number;
  batchesCompleted?: number;
}

/** `POST /v1/enrich` — the job started (or already running) for a scope. */
export interface EnrichJobResponse {
  success: boolean;
  /** Present on a started (or re-attached) job; absent on a dry-run plan. */
  jobId?: string;
  scopeId: string;
  /** Absent on a dry-run plan. */
  status?: BackgroundJobStatus;
  concurrency?: number;
  mode?: EnrichMode;
  /** Present when the job (or the still-running job it re-attached to) is targeted. */
  sourceUris?: string[];
  alreadyRunning?: boolean;
  startedAt?: number;
  /** True when the response is the dry-run decision set (`dryRun: true`). */
  dryRun?: boolean;
  /** Dry-run plan: the chunks/documents the real run would process. */
  plan?: Record<string, unknown> | null;
  code?: string;
  error?: string;
}

/** One background enrichment job as reported by the status route. */
export interface EnrichJobSnapshot {
  jobId: string;
  scopeId: string;
  status: BackgroundJobStatus;
  lastStatus?: string;
  mode?: EnrichMode;
  /** Absent for a scope-wide run; present for a targeted gap-closing run. */
  sourceUris?: string[];
  progress?: EnrichProgress;
  error?: string;
  startedAt?: number;
  finishedAt?: number;
  abortRequested?: boolean;
  batchIndexReached?: number;
  batchesCompleted?: number;
  lazy?: boolean;
  /** The bounded automatic follow-up job scheduled from this run, if any. */
  followUpJobId?: string;
  autoFollowUpHaltedReason?: string;
}

/** Current enrichment artifacts in a scope (typed entities, relations, summaries). */
export interface EnrichScopeCounts {
  entities: number;
  /** Typed/non-`co_occurs` relations (the historic `counts.relations` key). */
  relations: number;
  /** All relations in the scope, including `co_occurs` (Wave P3 additive). */
  totalRelations?: number;
  /** Relations whose id carries the internal `rel_llm_%` prefix (additive). */
  typedRelations?: number;
  communitySummaries: number;
  /** Optional contextual headers written during extraction; 0 when none. */
  evidenceContexts?: number;
  tripleVectors?: number;
  synonymEdges?: number;
  /** Active, non-expired evidence chunks in the scope (the Tier D denominator). */
  activeEvidence?: number;
  /** Active chunks already enriched at the current content hash. */
  enrichedEvidence?: number;
  /** Active chunks terminally skipped as low-signal. */
  skippedLowSignalEvidence?: number;
  /** Active chunks still awaiting Tier D enrichment. */
  unenrichedEvidence?: number;
  /** True when every active chunk of the scope is enriched. */
  graphComplete?: boolean;
}

/** `GET /v1/enrich/status` — job state plus live artifact counts. */
export interface EnrichStatusResponse {
  success: boolean;
  jobId?: string | null;
  scopeId?: string;
  status?: BackgroundJobStatus | "idle" | "interrupted" | (string & {});
  lastStatus?: string;
  progress?: EnrichProgress | null;
  job?: EnrichJobSnapshot | null;
  counts?: EnrichScopeCounts;
  /** True when the answer came from the durable job ledger after a restart. */
  durable?: boolean;
  /** Remaining unenriched evidence after a terminal run with auto-enrich off. */
  postJobUnenrichedEvidence?: number;
  /** The bounded automatic follow-up job scheduled from this run, if any. */
  followUpJobId?: string;
  autoFollowUpHaltedReason?: string;
  /** Per-phase wall milliseconds (extract / consolidate / communities). */
  phaseWallMs?: Record<string, number>;
  /** Per-phase provider call counts. */
  phaseCalls?: Record<string, number>;
  error?: string | null;
  code?: string;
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

// ---------------------------------------------------------------------------
// Wave 32 — job control, signed deletion certificates, conflicts, timeline,
// TTL pruning and webhooks
// ---------------------------------------------------------------------------

/**
 * `POST /v1/enrich/abort` and `POST /v1/reembed/abort` — the in-flight
 * background job was terminated.
 *
 * `aborted` is `true` unless the daemon explicitly reported `aborted: false`,
 * `success: false` or an error, so a bare `{ ok: true }` cannot read as "still
 * running".
 */
export interface AbortJobResponse {
  aborted: boolean;
  /** The job that was terminated, when the daemon names it. */
  jobId?: string;
  /** The scope the job was sweeping. */
  scopeId?: string;
  /**
   * Lifecycle state after the abort: `aborted` on a real stop, `idle` when
   * nothing was in flight, `cancelled` on the legacy enrichment/backfill paths.
   */
  status?: BackgroundJobStatus | "idle" | "aborted" | "interrupted" | (string & {});
  /** Human-readable outcome, e.g. why there was nothing to abort. */
  message?: string;
}

/**
 * A lifecycle event a webhook can subscribe to.
 *
 * Mirrors the daemon's four delivery families; the widened union keeps any
 * future event name usable without an SDK release.
 */
export type WebhookEventType =
  | "watch.delta"
  | "conflict.detected"
  | "sync.completed"
  | "sync.failed"
  | (string & {});

/**
 * One configured webhook subscription as seen by callers.
 *
 * The signing secret and its ciphertext columns are deliberately absent: only
 * `hasSecret` leaks that a credential exists.
 */
export interface WebhookRecord {
  id: string;
  scopeId: string;
  name: string;
  /** Delivery endpoint. */
  url: string;
  /** Subscribed events; the daemon defaults to every family. */
  events: WebhookEventType[];
  /** A disabled endpoint never receives a delivery, including `/test`. */
  enabled: boolean;
  hasSecret: boolean;
  lastDeliveredAt?: number;
  lastStatus?: "ok" | "error";
  lastError?: string;
  consecutiveFailures: number;
  createdAt: number;
}

/** Body for `CortexHttpClient.createWebhook()`. */
export interface CreateWebhookInput {
  scopeId?: string;
  url: string;
  name?: string;
  /** Omitted means every supported event family. */
  events?: readonly WebhookEventType[];
  /** Signing secret; stored encrypted and never returned. */
  secret?: string;
  /** Defaults to `true` on the daemon. */
  enabled?: boolean;
}

/**
 * PATCH body for `CortexHttpClient.updateWebhook()`.
 *
 * `secret: null` clears the stored secret; an absent field leaves it untouched.
 */
export interface UpdateWebhookInput {
  name?: string;
  url?: string;
  events?: readonly WebhookEventType[];
  secret?: string | null;
  enabled?: boolean;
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

/** Typed quote-based decision authoring input (grant/deny/rule/request/default). */
export type AuthorDecisionInput = AuthorDecisionBeliefInput & {
  /** Approve with a distinct human/curator principal after authoring. */
  approve?: boolean;
  /** Optional explicit approver principal id (defaults to configured curator). */
  approverId?: string;
};

export interface AuthorDecisionApprovalSummary {
  approvedBy: string;
  auditHash: string;
  payloadHash: string;
}

export interface AuthorDecisionResult {
  success?: boolean;
  scopeId: string;
  beliefId: string;
  belief: BeliefRecord;
  statement: unknown;
  role: string;
  reference: string;
  subject: string;
  setting: string;
  claimKey: string;
  content: string;
  payloadHash: string;
  evidenceId: string;
  quote: string;
  requiresApproval: boolean;
  approved: boolean;
  approvalPending: boolean;
  standing?: string;
  approval?: AuthorDecisionApprovalSummary;
  targetReference?: string;
  targetGrantId?: string;
  targetGrant?: BeliefRecord;
  [key: string]: unknown;
}

/** Typed quote-based grant revocation input. */
export type RevokeDecisionInput = RevokeDecisionGrantInput & {
  approve?: boolean;
  approverId?: string;
};

export type RevokeDecisionResult = AuthorDecisionResult & {
  targetReference: string;
  targetGrantId: string;
  targetGrant: BeliefRecord;
  targetStatement: unknown;
};

/**
 * The shared surface of both clients, so application code can accept
 * `CortexClientInterface` and run embedded locally or remotely unchanged.
 */
export interface CortexClientInterface {
  readonly mode: "local" | "http";

  health(): Promise<CortexHealth>;
  record(input: RecordInput, signer?: PrincipalKeypair): Promise<EvidenceRecord>;
  recall(request: ResolutionRecallInput): Promise<RecallResolutionOutcome>;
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

  // ---- source lifecycle (optional on the shared surface) ----

  /** Park evidence without deleting it: hidden from reads, still a citation anchor. */
  archive?(input: ArchiveEvidenceOptions): Promise<ArchiveEvidenceResult>;
  /** Archive every active row under one concrete `sourceUri` prefix. */
  archiveBySource?(input: ArchiveBySourceInput): Promise<ArchiveEvidenceResult>;
  /** Restore archived evidence to the active set (never resurrects retracted rows). */
  unarchive?(input: UnarchiveOptions): Promise<UnarchiveEvidenceResult>;
  /** Retract every active row under one prefix — sync, or async with `async: true`. */
  forgetBySource?(input: ForgetBySourceInput): Promise<ForgetBySourceResponse>;
  /** Supervise a durable source-prefix forget job. */
  forgetStatus?(options?: ForgetJobOptions): Promise<ForgetStatusResponse>;
  /** Stop an in-flight source-prefix forget job (idempotent when idle). */
  forgetAbort?(options?: ForgetJobOptions): Promise<AbortJobResponse>;
  /** Evidence/belief/entity counters for one scope, a subset, or every authorized scope. */
  stats?(options?: StatsOptions): Promise<StatsResult>;

  // ---- unified background jobs (optional on the shared surface) ----

  /** `GET /v1/jobs` — durable + live job history, strictly scope-clipped. */
  listJobs?(options?: ListJobsOptions): Promise<ListJobsResponse>;
  /** `GET /v1/jobs/:id` — one job; 404 outside the caller's scope. */
  getJob?(jobId: string): Promise<GetJobResponse>;

  listScopes(): Promise<ScopeRecord[]>;
  createScope(input: CreateScopeInput, signer?: PrincipalKeypair): Promise<ScopeRecord>;
  /**
   * Patch one scope (name, thresholds, approvals, allowed models/endpoints and
   * the optional declarative `ontology`). Optional on the shared surface so a
   * third-party mock keeps compiling.
   */
  updateScope?(scopeId: string, patch: UpdateScopeInput, signer?: PrincipalKeypair): Promise<ScopeRecord>;

  // ---- bulk ingest (optional on the shared surface) ----

  /** `POST /v1/ingest/batch` — upload a batch of documents/images as one job. */
  ingestBatch?(
    files: readonly IngestBatchFileInput[],
    options?: IngestBatchOptions,
  ): Promise<IngestBatchAccepted>;
  /** `POST /v1/ingest/dir` — ingest one allowlisted server-side directory. */
  ingestDir?(input: IngestDirInput): Promise<IngestBatchAccepted & { path?: string }>;
  /** `GET /v1/ingest/status` — the named job, or the newest job of one scope. */
  ingestStatus?(options?: IngestStatusOptions): Promise<IngestJob>;
  /** `GET /v1/ingest/jobs` — this daemon's recent ingest jobs, newest first. */
  ingestJobs?(options?: IngestJobsOptions): Promise<IngestJobsResponse>;
  /** `POST /v1/ingest/abort` — stop an in-flight ingest job (idempotent when idle). */
  abortIngest?(options?: AbortIngestOptions): Promise<AbortIngestResponse>;
  /** Bounded polling helper that resolves on a terminal ingest status. */
  waitForIngestJob?(jobId: string, options?: IngestWaitOptions): Promise<IngestJob>;

  // ---- vision backfill (optional on the shared surface) ----

  /** `POST /v1/vision` — plan (dry run) or start the image captioning backfill. */
  startVision?(options?: VisionJobOptions): Promise<VisionStartResponse>;
  /** `GET /v1/vision/status` — live progress, scope coverage and capability. */
  visionStatus?(options?: VisionStatusOptions): Promise<VisionStatusResponse>;
  /** `POST /v1/vision/abort` — stop an in-flight vision job (idempotent when idle). */
  abortVision?(options?: AbortVisionOptions): Promise<AbortVisionResponse>;

  // ---- knowledge pages & skill compiler (optional on the shared surface) ----

  /** Every live knowledge page in a scope. */
  listPages?(scopeId?: string): Promise<KnowledgePage[]>;
  /** Create one page plus its rendered Markdown. */
  createPage?(input: CreatePageInput): Promise<{ page: KnowledgePage; markdown: string }>;
  /** Load one page (reconstructed from live beliefs) plus its Markdown. */
  getPage?(slug: string, scopeId?: string): Promise<{ page: KnowledgePage; markdown: string }>;
  /** Apply structured delta ops to one page plus its rendered Markdown. */
  patchPage?(slug: string, input: PagePatchInput): Promise<{ page: KnowledgePage; markdown: string }>;
  /** Freshness report for one page, never a page read. */
  pageFreshness?(slug: string, scopeId?: string): Promise<KnowledgePageFreshness>;
  /** Compile the scope's belief graph into a ready-to-write `SKILL.md` artifact. */
  compileSkill?(options: CompileSkillRequest): Promise<CompiledSkillArtifact>;

  // ---- maintained questions (Spec 27 §92; optional on the shared surface) ----
  /** Define one maintained question; resolves with its preview revision. */
  defineQuestion?(
    def: QuestionDefinition,
    signer?: PrincipalKeypair,
  ): Promise<{ revision: string }>;
  /** Read the current revisioned question view (no writes). */
  readQuestion?(scopeId: string, slug: string): Promise<QuestionView>;
  /** Preview changed section keys for the next refresh (no writes). */
  previewQuestion?(scopeId: string, slug: string): Promise<QuestionPreview>;
  /** Apply a guarded refresh against `expectedRevision` and return the new view. */
  refreshQuestion?(
    scopeId: string,
    slug: string,
    expectedRevision: string,
    signer?: PrincipalKeypair,
  ): Promise<QuestionView>;

  // ---- continuous-learning profile, events and promotion (Spec 28 §3A) ----
  /** Preview or apply one scope learning profile with typed legacy refusal. */
  configureLearning(
    scopeId: string,
    profile: LearningProfile,
    options?: ConfigureLearningOptions,
  ): Promise<ConfigureLearningResult>;
  /** Append one bounded final-turn batch through Core admission. */
  appendLearningEvents(input: LearningBatch): Promise<LearningAppendResult>;
  /** Explicitly promote one staged event to evidence and a work intent. */
  promoteLearningEvent(input: LearningPromotionInput): Promise<LearningPromotionResult>;

  // ---- continuity lifecycle (`cortex/continuity@1`, optional on the surface) ----
  /** Shared `ContinuityTransport` view over this client (embedded or HTTP). */
  continuityTransport?(): ContinuityTransport;
  continuityCapabilities?(): Promise<ContinuityCapabilitiesOutcome>;
  continuityAppend?(
    request: ContinuityAppendRequest,
  ): Promise<ContinuityOutcome<ContinuityAppendResult>>;
  continuityResume?(
    request: ContinuityResumeRequest,
  ): Promise<ContinuityOutcome<ContinuityResumeResult>>;
  continuityAcknowledge?(
    request: ContinuityAcknowledgeRequest,
  ): Promise<ContinuityOutcome<ContinuityAcknowledgeResult>>;
  continuityFeedback?(
    request: ContinuityFeedbackRequest,
  ): Promise<ContinuityOutcome<ContinuityFeedbackResult>>;
  continuityDeleteCapture?(
    request: ContinuityDeleteCaptureRequest,
  ): Promise<ContinuityOutcome<ContinuityDeleteCaptureResult>>;

  // ---- impact preview, governed submit and first-read freshness (optional) ----
  /** Read-only impact preview for a correction/expiry/archiving/revocation/forget. */
  previewImpact?(input: ImpactPreviewRequest, signer?: PrincipalKeypair): Promise<ImpactPreview>;
  /** Recheck authorization/revision/digest inside the mutation transaction and commit. */
  confirmImpact?(input: ImpactConfirmRequest, signer?: PrincipalKeypair): Promise<ImpactConfirmResult>;
  /** Cancel a preview with zero writes; a later submit is rejected. */
  cancelImpactPreview?(
    input: ImpactCancelRequest | string,
    actorId?: string,
  ): Promise<ImpactCancelResult>;
  /** Zero-write first read after commit (with repair paused warm/reopened state). */
  firstReadImpact?(input: ImpactFirstReadInput, signer?: PrincipalKeypair): Promise<ImpactFirstReadResult>;

  // ---- quote-based decision authoring (optional on the shared surface) ----
  /** Author a canonical decision belief from a verbatim live-parent quote. */
  authorDecision?(
    input: AuthorDecisionInput,
    signer?: PrincipalKeypair,
    approver?: PrincipalKeypair,
  ): Promise<AuthorDecisionResult>;
  /** Author a canonical revocation targeting an existing grant reference. */
  revokeDecision?(
    input: RevokeDecisionInput,
    signer?: PrincipalKeypair,
    approver?: PrincipalKeypair,
  ): Promise<RevokeDecisionResult>;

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
  releaseWorkOrder(
    workOrderId: string,
    signerOrGeneration?: PrincipalKeypair | number,
    generation?: number,
  ): Promise<WorkOrder>;
  cancelWorkOrder(
    workOrderId: string,
    signerOrGeneration?: PrincipalKeypair | number,
    generation?: number,
  ): Promise<WorkOrder>;
  failWorkOrder(
    workOrderId: string,
    code: string,
    retryable: boolean,
    signerOrGeneration?: PrincipalKeypair | number,
    generation?: number,
  ): Promise<WorkOrder>;
  submitWorkOrder(
    workOrderId: string,
    result?: Record<string, unknown>,
    signerOrGeneration?: PrincipalKeypair | number,
    generation?: number,
  ): Promise<WorkOrder>;

  /** Durable-by-default facade over one `scope:profile:<name>` scope. */
  profile(name: string, options?: ProfileOptions): CortexProfile;

  verifyAudit(): Promise<VerifyAuditResult>;

  close(): void;
}
