/**
 * Remote Cortex client over plain `fetch`.
 *
 * Zero dependencies beyond the platform. Works against a local daemon or a
 * shared team hub and speaks the same `/v1/*` JSON surface the MCP server and
 * the Python adapter expose, so a route implemented once is callable everywhere.
 */

import {
  ALL_SCOPES_WILDCARD,
  CortexError,
  DEFAULT_PRIVATE_SCOPE_ID,
  resolutionUnsupported,
} from "@mocaos/cortex-core";
import {
  continuityRejectedOutcome,
  continuityUnsupportedOutcome,
  normalizeContinuityOutcome,
  parseContinuityCapabilitiesResponse,
} from "./continuity.ts";
import { resolveResolutionOutcome } from "./resolution.ts";
import {
  parseQuestionDefinePayload,
  parseQuestionPreviewPayload,
  parseQuestionViewPayload,
  questionUnsupported,
} from "./question.ts";
import type {
  ApiKeyRecord,
  ApprovalResult,
  ArchiveEvidenceResult,
  BeliefRecord,
  CommunitySearchResult,
  CompiledSkillArtifact,
  ContinuityAcknowledgeRequest,
  ContinuityAcknowledgeResult,
  ContinuityAppendRequest,
  ContinuityAppendResult,
  ContinuityCapabilitiesOutcome,
  ContinuityDeleteCaptureRequest,
  ContinuityDeleteCaptureResult,
  ContinuityFeedbackRequest,
  ContinuityFeedbackResult,
  ContinuityOutcome,
  ContinuityResumeRequest,
  ContinuityResumeResult,
  ContinuityTransport,
  CreateApiKeyInput,
  CreateApiKeyResult,
  CreateScopeInput,
  EntityLookupResult,
  EntityTimelineResult,
  EvidenceRecord,
  ForgetBySourceResult,
  ForgetResult,
  GraphCoreResult,
  GraphInspectQuery,
  GraphInspectResult,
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
  LearningAppendResult,
  LearningBatch,
  LearningProfile,
  LearningPromotionInput,
  LearningPromotionResult,
  PrincipalKeypair,
  PruneExpiredOptions,
  PruneExpiredReport,
  QuestionDefinition,
  QuestionPreview,
  QuestionView,
  ResolveConflictInput,
  ResolveConflictResult,
  ScopeConflictGroup,
  ScopeDocumentsResult,
  ScopeRecord,
  SignedDeletionCertificate,
  UnarchiveEvidenceResult,
  UpdateApiKeyInput,
  UpdateScopeInput,
  VerifyAuditResult,
  WatchRecord,
  WhyNode,
  WorkOrder,
  WorkOrderListFilter,
} from "@mocaos/cortex-core";

import {
  SDK_VERSION,
  type AbortIngestOptions,
  type AbortIngestResponse,
  type AbortJobResponse,
  type AbortVisionOptions,
  type AbortVisionResponse,
  type ArchiveBySourceInput,
  type ArchiveEvidenceOptions,
  type AssertInput,
  type AuthorDecisionInput,
  type AuthorDecisionResult,
  type RevokeDecisionInput,
  type RevokeDecisionResult,
  type CommunitySearchOptions,
  type CompileSkillRequest,
  type ConfigureLearningOptions,
  type ConfigureLearningResult,
  type ConnectGitSourceInput,
  type ConnectGithubSourceInput,
  type ConnectorPluginDescriptor,
  type ConnectorSourceAbortResponse,
  type ConnectorSourceRecord,
  type ConnectorSourceSyncResponse,
  type ConnectorVerifyInput,
  type ConnectorVerifyResult,
  type CortexClientInterface,
  type CortexHealth,
  type ContinuityGrantsListResponse,
  type CortexHttpOptions,
  type CortexProfile,
  type GrantContinuityInput,
  type GrantContinuityResponse,
  type CreateConnectorSourceInput,
  type CreatePageInput,
  type CreateWebhookInput,
  type CuratorCredential,
  type DeleteDocumentOptions,
  type DaemonJobKind,
  type DaemonJobView,
  type DeleteSourceResponse,
  type EnrichJobResponse,
  type EnrichInput,
  type EnrichScopeOptions,
  type EnrichStatusOptions,
  type EnrichStatusResponse,
  type ForgetBySourceInput,
  type ForgetBySourceResponse,
  type ForgetJobOptions,
  type ForgetRequest,
  type ForgetStatusResponse,
  type GetJobResponse,
  type GitBrowseInput,
  type GitBrowseResult,
  type GitForgeVendor,
  type GitRepoRef,
  type GitSourceAbortResponse,
  type GitSourceRecord,
  type GitSourceStatus,
  type GitSourceSyncResponse,
  type GitVerifyInput,
  type GitVerifyResult,
  type GithubSourceRecord,
  type GraphCoreInput,
  type GraphNeighborhoodInput,
  type HttpFetch,
  type IngestBatchAccepted,
  type IngestBatchFileInput,
  type IngestBatchOptions,
  type IngestDirInput,
  type IngestItemReceipt,
  type IngestJob,
  type IngestJobError,
  type IngestJobStatus,
  type IngestJobsOptions,
  type IngestJobsResponse,
  type IngestStatusOptions,
  type IngestWaitOptions,
  type ListApiKeysOptions,
  type ListDocumentsOptions,
  type ListJobsOptions,
  type ListJobsResponse,
  type LookupEntityOptions,
  type PagePatchInput,
  type ProfileOptions,
  type RecallInput,
  type RecallResolutionOutcome,
  type RecallResponse,
  type RecordInput,
  type ResolutionRecallInput,
  type ReembedJobResponse,
  type ReembedScopeOptions,
  type ReembedStatusOptions,
  type ReembedStatusResponse,
  resolveReadScopes,
  type StatsOptions,
  type StatsResult,
  type UnarchiveOptions,
  type UpdateConnectorSourceInput,
  type UpdateGitSourceInput,
  type UpdateWebhookInput,
  type VisionJobOptions,
  type VisionCapability,
  type VisionCoverageSummary,
  type VisionFailedImageDiagnostic,
  type VisionJobError,
  type VisionStartResponse,
  type VisionStatusOptions,
  type VisionStatusResponse,
  type WatchInput,
  type WebhookRecord,
  type WorkOrderInput,
} from "./types.ts";
import { CortexProfileFacade } from "./facade.ts";
import {
  RECALL_RESTRICTION_ALIAS_KEYS,
  missingRecallRestrictionFields,
  normalizeRecallRestrictionFields,
  recallClockProofMissing,
  recallUnsupportedError,
} from "./recall-restrictions.ts";
import {
  learningPromoteBody,
  learningRequestBody,
  learningUnsupported,
  normalizeConfigureLearningOptions,
  normalizeLearningBatch,
  normalizeLearningProfile,
  normalizeLearningPromotion,
  parseAppendLearningPayload,
  parseConfigureLearningPayload,
  parsePromoteLearningPayload,
} from "./learning.ts";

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

function assertNoFunctionRemoteOptions(
  value: unknown,
  skipTopKeys: readonly string[] = [],
): void {
  const seen = new WeakSet<object>();
  const visit = (entry: unknown, path: string, depth: number): void => {
    if (typeof entry === "function") {
      throw new CortexError(
        "unsupported_capability",
        `option '${path}' is a local callback and cannot cross HTTP`,
        { option: path, capability: "local_callback", transport: "http" },
      );
    }
    if (entry === null || typeof entry !== "object") return;
    if (seen.has(entry)) return;
    seen.add(entry);
    if (depth > 12) return;
    if (Array.isArray(entry)) {
      entry.forEach((item, index) => visit(item, `${path}[${index}]`, depth + 1));
      return;
    }
    if (entry instanceof AbortSignal) return;
    for (const [key, nested] of Object.entries(entry as Record<string, unknown>)) {
      if (depth === 0 && skipTopKeys.includes(key)) continue;
      visit(nested, path.length > 0 ? `${path}.${key}` : key, depth + 1);
    }
  };
  visit(value, "", 0);
}

const DEFAULT_TIMEOUT_MS = 15_000;
const DEFAULT_MAX_RETRIES = 2;
const DEFAULT_RETRY_BASE_DELAY_MS = 100;
const MAX_DETAIL_CHARS = 400;
/** Default `waitForIngestJob()` poll cadence. */
const DEFAULT_INGEST_POLL_INTERVAL_MS = 250;
/** Default ceiling for one `waitForIngestJob()` call: a bounded wait, never a hang. */
const DEFAULT_INGEST_WAIT_TIMEOUT_MS = 5 * 60_000;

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

function answerStringToken(value: unknown): boolean {
  if (typeof value !== "string") return false;
  const token = value.trim().toLowerCase();
  return [
    "answer", "answer@1", "cortex/answer@1", "sufficiency",
    "remote_sufficiency", "remote-sufficiency",
    "sufficiency_verifier", "remote_sufficiency_verifier",
  ].includes(token);
}

function remoteSufficiencyAdvertised(record: Record<string, unknown>, depth = 0): boolean {
  if (depth > 3) return false;
  const direct = explicitBooleanField(record, ["remoteSufficiency", "remote_sufficiency"]);
  if (direct !== undefined) return direct;
  if (answerStringToken(record["schema"]) || answerStringToken(record["supportedSchema"])) {
    return true;
  }
  for (const key of ["answer", "answers", "sufficiency"]) {
    const value = record[key];
    if (typeof value === "boolean") return value;
    if (answerStringToken(value)) return true;
    const nested = asObject(value);
    if (nested === undefined) continue;
    if (
      answerStringToken(nested["schema"]) ||
      answerStringToken(nested["supportedSchema"])
    ) {
      return true;
    }
    const supported = explicitBooleanField(nested, ["supported", "remote", "enabled", "active"]);
    if (supported !== undefined) return supported;
  }
  for (const key of [
    "supportedSchemas", "supported_schemas", "schemas",
    "operations", "features", "capabilities",
  ]) {
    const value = record[key];
    if (answerStringToken(value) || (Array.isArray(value) && value.some(answerStringToken))) {
      return true;
    }
    const nested = asObject(value);
    if (nested === undefined) continue;
    for (const [operation, flag] of Object.entries(nested)) {
      const name = operation.toLowerCase();
      if (
        name !== "answer" && name !== "answers" && name !== "answersession" &&
        name !== "sufficiency" && name !== "remotesufficiency" && name !== "remote_sufficiency"
      ) {
        continue;
      }
      if (typeof flag === "boolean") return flag;
      if (answerStringToken(flag)) return true;
      const flagObject = asObject(flag);
      if (flagObject === undefined) continue;
      const supported = explicitBooleanField(flagObject, ["supported", "remote", "enabled", "active"]);
      if (supported !== undefined) return supported;
    }
  }
  for (const key of ["answer", "answers", "sufficiency", "learning", "capabilities"]) {
    const nested = asObject(record[key]);
    if (nested !== undefined && remoteSufficiencyAdvertised(nested, depth + 1)) return true;
  }
  return false;
}

function normalizeAnswerTransportMode(value: unknown): "local" | "remote" | undefined {
  if (typeof value !== "string") return undefined;
  const mode = value.trim().toLowerCase();
  if (
    mode === "local" ||
    mode === "embedded" ||
    mode === "in-process" ||
    mode === "in_process" ||
    mode === "offline"
  ) {
    return "local";
  }
  if (mode === "http" || mode === "remote" || mode === "daemon" || mode === "network") {
    return "remote";
  }
  return undefined;
}

function localAnswerTransport(
  record: Record<string, unknown>,
  depth = 0,
): boolean | undefined {
  if (depth > 3) return undefined;
  for (const key of ["mode", "transport", "clientMode", "effectiveMode"]) {
    const mode = normalizeAnswerTransportMode(record[key]);
    if (mode === "local") return true;
    if (mode === "remote") return false;
  }
  for (const key of ["local", "embedded", "inProcess", "in_process"]) {
    const value = record[key];
    if (typeof value === "boolean") return value;
  }
  for (const key of ["capabilities", "client", "transport", "modes", "answerModes"]) {
    const nested = asObject(record[key]);
    if (nested === undefined) continue;
    const declared = localAnswerTransport(nested, depth + 1);
    if (declared !== undefined) return declared;
  }
  return undefined;
}

function explicitBooleanField(
  record: Record<string, unknown>,
  keys: readonly string[],
  depth = 0,
): boolean | undefined {
  if (depth > 3) return undefined;
  for (const key of keys) {
    const value = record[key];
    if (typeof value === "boolean") return value;
  }
  for (const container of [
    "capabilities", "answer", "answers", "client", "sufficiency", "modes", "answerModes",
  ]) {
    const nested = asObject(record[container]);
    if (nested === undefined) continue;
    const found = explicitBooleanField(nested, keys, depth + 1);
    if (found !== undefined) return found;
  }
  return undefined;
}

/**
 * Negotiate effective answer capabilities: local extractive always works,
 * remote sufficiency requires explicit advertisement, and local verifier
 * callbacks are allowed only on a local/embedded (never HTTP) transport.
 */
export function resolveAnswerCapabilities(capabilities: unknown): {
  localExtractive: true;
  remoteSufficiency: boolean;
  localVerifierAllowed: boolean;
} {
  const record = asObject(capabilities);
  if (record === undefined) {
    return {
      localExtractive: true,
      remoteSufficiency: false,
      localVerifierAllowed: false,
    };
  }
  const remoteSufficiency = remoteSufficiencyAdvertised(record);
  const localTransport = localAnswerTransport(record);
  const declaredAllowed = explicitBooleanField(record, [
    "localVerifierAllowed",
    "local_verifier_allowed",
    "localVerifier",
    "local_verifier",
    "sufficiencyVerifier",
    "sufficiency_verifier",
  ]);
  const localVerifierAllowed =
    localTransport === false ? false : (declaredAllowed ?? localTransport === true);
  return { localExtractive: true, remoteSufficiency, localVerifierAllowed };
}

function parseJsonObjectText(text: string | undefined): Record<string, unknown> | undefined {
  if (typeof text !== "string" || text.trim().length === 0) return undefined;
  try {
    return asObject(JSON.parse(text) as unknown);
  } catch {
    return undefined;
  }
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
  let skippedLowSignalDocuments = 0;
  let unenrichedDocuments = 0;
  let totalChunks = 0;
  let embeddedChunks = 0;
  let enrichedChunks = 0;
  let skippedLowSignalChunks = 0;
  for (const document of documents) {
    totalChunks += document.chunkCount;
    embeddedChunks += document.embeddedChunks ?? 0;
    enrichedChunks += document.enrichedChunks ?? 0;
    skippedLowSignalChunks += document.skippedLowSignalChunks ?? 0;
    // Terminal = really enriched + honestly skipped; a skipped stub is never
    // reported as enriched, but it does close a document's gap.
    if ((document.enrichedChunks ?? 0) + (document.skippedLowSignalChunks ?? 0) < document.chunkCount) {
      unenrichedDocuments += 1;
    }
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
      case "skipped_low_signal":
        skippedLowSignalDocuments += 1;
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
    skippedLowSignalDocuments,
    unenrichedDocuments,
    totalChunks,
    embeddedChunks,
    enrichedChunks,
    skippedLowSignalChunks,
    unenrichedChunks: Math.max(0, totalChunks - enrichedChunks - skippedLowSignalChunks),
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
 * Unwrap a `{ page, markdown }` envelope.
 *
 * The daemon returns the live page plus its rendered Markdown; an older
 * response that nests under `result` still resolves, and a bare page payload
 * degrades to an empty Markdown string rather than inventing content.
 */
function pageEnvelope(payload: unknown): { page: KnowledgePage; markdown: string } {
  const obj = asObject(payload);
  if (obj === undefined) return { page: payload as KnowledgePage, markdown: "" };
  const candidate = obj.page ?? obj.result ?? payload;
  return {
    page: candidate as KnowledgePage,
    markdown: typeof obj.markdown === "string" ? obj.markdown : "",
  };
}

/**
 * Unwrap a deletion response.
 *
 * The daemon reports the real purge count as `purgedEvidenceCount`; the
 * `purgedDocuments` alias is populated from the same value (or an explicit
 * legacy field) so a caller reading either name gets the exact real count.
 */
function deleteResponse(payload: unknown): DeleteSourceResponse {
  const obj = asObject(payload);
  if (obj === undefined) return { deleted: payload !== false };
  const result: DeleteSourceResponse = {
    deleted: obj.deleted !== false && obj.success !== false,
  };
  const purgedEvidenceCount =
    typeof obj.purgedEvidenceCount === "number"
      ? obj.purgedEvidenceCount
      : typeof obj.purged_evidence_count === "number"
        ? obj.purged_evidence_count
        : undefined;
  if (purgedEvidenceCount !== undefined) {
    result.purgedEvidenceCount = purgedEvidenceCount;
  }
  const purgedDocuments =
    typeof obj.purgedDocuments === "number"
      ? obj.purgedDocuments
      : typeof obj.purged === "number"
        ? obj.purged
        : purgedEvidenceCount;
  if (purgedDocuments !== undefined) result.purgedDocuments = purgedDocuments;
  return result;
}

interface AbortFields {
  aborted: boolean;
  status?: string;
  message?: string;
  /** The id of the nested `connection`/`source` record the daemon returned. */
  recordId?: string;
  [key: string]: unknown;
}

/**
 * Normalise an abort response: `aborted` is true unless the daemon explicitly
 * reported `aborted: false`, `success: false` or an error.
 *
 * The daemon returns `{ success, aborted, connection }` (or `source`), with the
 * post-abort lifecycle state nested as `lastStatus` / `lastError`; top-level
 * fields win when present.
 */
function abortFields(payload: unknown): AbortFields {
  const obj = asObject(payload);
  if (obj === undefined) return { aborted: payload !== false };
  const nested = asObject(obj.connection) ?? asObject(obj.source);
  const fields: AbortFields = {
    aborted: obj.aborted !== false && obj.success !== false && obj.error === undefined,
  };
  const status =
    typeof obj.status === "string"
      ? obj.status
      : nested !== undefined && typeof nested.lastStatus === "string"
        ? nested.lastStatus
        : undefined;
  if (status !== undefined) fields.status = status;
  const message =
    typeof obj.message === "string"
      ? obj.message
      : typeof obj.lastError === "string"
        ? obj.lastError
        : nested !== undefined && typeof nested.lastError === "string"
          ? nested.lastError
          : undefined;
  if (message !== undefined) fields.message = message;
  if (typeof obj.connectionId === "string") fields.recordId = obj.connectionId;
  else if (typeof obj.sourceId === "string") fields.recordId = obj.sourceId;
  else if (nested !== undefined && typeof nested.id === "string") fields.recordId = nested.id;
  return fields;
}

/** First non-empty string among the candidates; never invents a value. */
function firstString(...values: unknown[]): string | undefined {
  for (const value of values) {
    if (typeof value === "string" && value.length > 0) return value;
  }
  return undefined;
}

/** Trim one optional id, or `""` when absent. */
function cleanId(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

/**
 * One optional `sourceUri` prefix: omitted stays `undefined`, a non-string
 * (an array, a number) is a caller error, and a blank value is omitted so the
 * request body stays identical to an older client's.
 */
function optionalSourcePrefix(value: unknown, field = "sourcePrefix"): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string") {
    throw new CortexError("invalid_request", `${field} must be a single string`);
  }
  const text = value.trim();
  return text.length === 0 ? undefined : text;
}

/**
 * The concrete prefix a mutation targets, or a local rejection.
 *
 * An empty prefix is a missing target and a bare `"*"` would match every
 * document: both fail before a request is sent, so a write never fans out
 * beyond the prefix the caller actually named. A scope array in the same
 * position is rejected for the same reason.
 */
function writeSourcePrefix(value: unknown, field = "sourcePrefix"): string {
  const text = optionalSourcePrefix(value, field);
  if (text === undefined) {
    throw new CortexError("invalid_request", `${field} is required`);
  }
  if (text === ALL_SCOPES_WILDCARD) {
    throw new CortexError(
      "invalid_request",
      `${field} "*" is a wildcard; pass a concrete prefix for a write`,
      { sourcePrefix: text },
    );
  }
  return text;
}

/** Trim one optional reason; a blank reason is omitted, never invented. */
function optionalReason(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const text = value.trim();
  return text.length === 0 ? undefined : text;
}

/** One request body field for an include/exclude prefix list. */
function sourcePrefixList(value: readonly string[] | undefined): string[] | undefined {
  return value === undefined || value.length === 0 ? undefined : [...value];
}

/**
 * Normalise a job-abort response from either a flat or a nested envelope.
 *
 * `aborted` is true unless the daemon explicitly said `aborted: false`,
 * `success: false` or returned an error; job/scope/status/message are read from
 * the top level first, then from a nested `job` block, then from the caller.
 */
function abortJobResponse(
  payload: unknown,
  fallback: { jobId?: string; scopeId?: string } = {},
): AbortJobResponse {
  const obj = asObject(payload);
  if (obj === undefined) return { aborted: payload !== false };
  const nested = asObject(obj.job);
  const result: AbortJobResponse = {
    aborted: obj.aborted !== false && obj.success !== false && obj.error === undefined,
  };
  const jobId = firstString(obj.jobId, nested?.jobId) ?? fallback.jobId;
  if (jobId !== undefined) result.jobId = jobId;
  const scopeId = firstString(obj.scopeId, nested?.scopeId) ?? fallback.scopeId;
  if (scopeId !== undefined) result.scopeId = scopeId;
  const status = firstString(obj.status, nested?.status);
  if (status !== undefined) result.status = status as AbortJobResponse["status"];
  const message = firstString(obj.message, obj.error, nested?.error);
  if (message !== undefined) result.message = message;
  return result;
}

// ---------------------------------------------------------------------------
// Bulk ingest (`/v1/ingest/*`) normalisation and payload helpers
// ---------------------------------------------------------------------------

/** Narrow a request body to a multipart payload (`FormData` is optional at runtime). */
function isFormData(value: unknown): value is FormData {
  return typeof FormData !== "undefined" && value instanceof FormData;
}

/** Narrow one file payload to a `Blob` without assuming the global is present. */
function isBlob(value: unknown): value is Blob {
  return typeof Blob !== "undefined" && value instanceof Blob;
}

/** One optional finite number from a daemon payload. */
function numberField(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

/** One optional string array from a daemon payload, dropping non-strings. */
function stringListField(value: unknown): string[] | undefined {
  return Array.isArray(value)
    ? value.filter((entry): entry is string => typeof entry === "string")
    : undefined;
}

/**
 * The daemon's lifecycle spelling, normalised.
 *
 * The ingest routes emit `queued`/`running`/`completed`/`failed`; the abort and
 * ledger paths add `aborted`/`interrupted`, which are terminal and therefore
 * reported as `cancelled` so no caller polls a job that already stopped.
 */
function ingestStatusField(value: unknown): IngestJobStatus | undefined {
  switch (value) {
    case "queued":
    case "pending":
      return "queued";
    case "running":
    case "active":
      return "running";
    case "completed":
    case "complete":
    case "done":
      return "completed";
    case "failed":
    case "error":
      return "failed";
    case "cancelled":
    case "canceled":
    case "aborted":
    case "interrupted":
      return "cancelled";
    default:
      return undefined;
  }
}

/** Terminal states stop every client-side poll. */
function isTerminalIngestStatus(status: IngestJobStatus): boolean {
  return status === "completed" || status === "failed" || status === "cancelled";
}

/** A malformed ingest answer is reported honestly, never guessed at. */
function ingestPayloadError(method: string, path: string): CortexHttpError {
  return new CortexHttpError(`Cortex ${method} ${path} returned an unexpected ingest payload`, {
    code: "invalid_response",
    method,
    path,
  });
}

/** Base64 of raw bytes, without assuming a Node `Buffer` or a browser `btoa`. */
function base64FromBytes(bytes: Uint8Array): string {
  if (typeof Buffer !== "undefined") return Buffer.from(bytes).toString("base64");
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

/** Decode base64 (a `data:` URI prefix is tolerated) back to raw bytes. */
function bytesFromBase64(value: string): Uint8Array {
  const stripped = value.replace(/^data:[^,]*;base64,/u, "").replace(/\s+/gu, "");
  if (typeof Buffer !== "undefined") return new Uint8Array(Buffer.from(stripped, "base64"));
  const binary = atob(stripped);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index);
  }
  return bytes;
}

/** One file needs a name, because the daemon parses documents by extension. */
function ingestFileName(file: IngestBatchFileInput): string {
  const name = typeof file.name === "string" ? file.name.trim() : "";
  if (name.length === 0) {
    throw new CortexError("invalid_request", "each ingest file needs a name");
  }
  return name;
}

/** The raw bytes of one ingest file, whichever way the caller carried them. */
async function ingestFileBytes(file: IngestBatchFileInput): Promise<Uint8Array> {
  if (file.content !== undefined) {
    if (isBlob(file.content)) return new Uint8Array(await file.content.arrayBuffer());
    if (file.content instanceof Uint8Array) return file.content;
    return new Uint8Array(file.content);
  }
  if (file.contentBase64 !== undefined) return bytesFromBase64(file.contentBase64);
  return new TextEncoder().encode(file.text ?? "");
}

/** One file as a multipart part, preserving its filename and declared type. */
async function ingestFileBlob(file: IngestBatchFileInput): Promise<Blob> {
  const type = file.mimeType ?? "";
  if (isBlob(file.content) && (file.mimeType === undefined || file.content.type === file.mimeType)) {
    return file.content;
  }
  return new Blob([await ingestFileBytes(file)], type.length > 0 ? { type } : {});
}

/** One file as a JSON body entry: base64 when the caller carried bytes. */
async function ingestJsonFile(file: IngestBatchFileInput): Promise<Record<string, unknown>> {
  const contentBase64 =
    file.contentBase64 ??
    (file.content !== undefined ? base64FromBytes(await ingestFileBytes(file)) : undefined);
  return withoutUndefined({
    name: ingestFileName(file),
    text: contentBase64 === undefined ? file.text : undefined,
    contentBase64,
    mimeType: file.mimeType,
  });
}

/** One receipt, dropping entries that name no file. */
function ingestReceipt(value: unknown): IngestItemReceipt | undefined {
  const obj = asObject(value);
  if (obj === undefined) return undefined;
  const filename = firstString(obj.filename, obj.name);
  if (filename === undefined) return undefined;
  const evidenceIds = Array.isArray(obj.evidenceIds)
    ? obj.evidenceIds.filter((id): id is string => typeof id === "string")
    : [];
  const mediaType = firstString(obj.mediaType);
  const receipt: IngestItemReceipt = {
    filename,
    evidenceIds,
    evidenceCount: numberField(obj.evidenceCount) ?? evidenceIds.length,
    hasMedia: typeof obj.hasMedia === "boolean" ? obj.hasMedia : mediaType !== undefined,
  };
  const sourceUri = firstString(obj.sourceUri);
  if (sourceUri !== undefined) receipt.sourceUri = sourceUri;
  if (mediaType !== undefined) receipt.mediaType = mediaType;
  const mediaSha256 = firstString(obj.mediaSha256);
  if (mediaSha256 !== undefined) receipt.mediaSha256 = mediaSha256;
  const width = numberField(obj.width);
  if (width !== undefined) receipt.width = width;
  const height = numberField(obj.height);
  if (height !== undefined) receipt.height = height;
  const caption = firstString(obj.caption);
  if (caption !== undefined) receipt.caption = caption;
  const strippedSegments = stringListField(obj.strippedSegments);
  if (strippedSegments !== undefined) receipt.strippedSegments = strippedSegments;
  const warnings = stringListField(obj.warnings);
  if (warnings !== undefined) receipt.warnings = warnings;
  const duplicateOf = firstString(obj.duplicateOf);
  if (duplicateOf !== undefined) receipt.duplicateOf = duplicateOf;
  if (typeof obj.updated === "boolean") receipt.updated = obj.updated;
  const replacedSourceUri = firstString(obj.replacedSourceUri);
  if (replacedSourceUri !== undefined) receipt.replacedSourceUri = replacedSourceUri;
  const mediaAttached = numberField(obj.mediaAttached);
  if (mediaAttached !== undefined) receipt.mediaAttached = mediaAttached;
  return receipt;
}

function ingestReceipts(value: unknown): IngestItemReceipt[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const receipts: IngestItemReceipt[] = [];
  for (const entry of value) {
    const receipt = ingestReceipt(entry);
    if (receipt !== undefined) receipts.push(receipt);
  }
  return receipts;
}

function ingestErrors(value: unknown): IngestJobError[] {
  if (!Array.isArray(value)) return [];
  const errors: IngestJobError[] = [];
  for (const entry of value) {
    const obj = asObject(entry);
    if (obj === undefined) continue;
    const filename = firstString(obj.filename, obj.name);
    const message = firstString(obj.message, obj.error);
    if (filename === undefined || message === undefined) continue;
    const error: IngestJobError = { filename, message };
    const code = firstString(obj.code);
    if (code !== undefined) error.code = code;
    errors.push(error);
  }
  return errors;
}

/**
 * Normalise one ingest job.
 *
 * A live `GET /v1/ingest/status` answer is flat; the durable ledger twin nests
 * the counters under `progress` and adds `durable: true`. Both land on the same
 * `IngestJob`, and a payload that names no job fails instead of inventing one.
 */
function ingestJobFrom(
  payload: unknown,
  method = "GET",
  path = "/v1/ingest/status",
): IngestJob {
  const obj = asObject(unwrapOne<unknown>(payload, ["job", "ingest", "result"]));
  if (obj === undefined) throw ingestPayloadError(method, path);
  const progress = asObject(obj.progress) ?? {};
  const count = (key: string): number | undefined =>
    numberField(obj[key]) ?? numberField(progress[key]);
  const id = firstString(obj.id, obj.jobId, obj.job_id);
  if (id === undefined) throw ingestPayloadError(method, path);
  // The durable twin reports a terminal failure as a single top-level `error`
  // instead of an `errors` array, so a failed ledger job never reads as clean.
  const errors = ingestErrors(obj.errors);
  if (errors.length === 0) {
    const rawError = firstString(obj.error, obj.lastError);
    if (rawError !== undefined) errors.push({ filename: "", message: rawError });
  }
  const job: IngestJob = {
    id,
    kind: obj.kind === "directory" || obj.phase === "directory" ? "directory" : "upload",
    status: ingestStatusField(obj.status) ?? "queued",
    scopeId: firstString(obj.scopeId, obj.scope) ?? "",
    totalFiles: count("totalFiles") ?? 0,
    processedFiles: count("processedFiles") ?? 0,
    evidenceCount: count("evidenceCount") ?? 0,
    failedFiles: count("failedFiles") ?? 0,
    duplicateFiles: count("duplicateFiles") ?? 0,
    blockedFiles: count("blockedFiles") ?? 0,
    bytes: count("bytes") ?? 0,
    createdAt: numberField(obj.createdAt) ?? 0,
    errors,
  };
  const jobId = firstString(obj.jobId, obj.job_id);
  if (jobId !== undefined) job.jobId = jobId;
  const accepted = count("accepted");
  if (accepted !== undefined) job.accepted = accepted;
  const warningFiles = count("warningFiles");
  if (warningFiles !== undefined) job.warningFiles = warningFiles;
  const skippedFiles = count("skippedFiles");
  if (skippedFiles !== undefined) job.skippedFiles = skippedFiles;
  const processedBytes = count("processedBytes");
  if (processedBytes !== undefined) job.processedBytes = processedBytes;
  const currentFile = firstString(obj.currentFile, progress.currentFile);
  if (currentFile !== undefined) job.currentFile = currentFile;
  const elapsedMs = count("elapsedMs");
  if (elapsedMs !== undefined) job.elapsedMs = elapsedMs;
  const etaMs = count("etaMs");
  if (etaMs !== undefined) job.etaMs = etaMs;
  const startedAt = numberField(obj.startedAt);
  if (startedAt !== undefined) job.startedAt = startedAt;
  const finishedAt = numberField(obj.finishedAt);
  if (finishedAt !== undefined) job.finishedAt = finishedAt;
  const sourcePath = firstString(obj.sourcePath);
  if (sourcePath !== undefined) job.sourcePath = sourcePath;
  const items = ingestReceipts(obj.items) ?? ingestReceipts(progress.items);
  if (items !== undefined) job.items = items;
  const updatedFiles = count("updatedFiles");
  if (updatedFiles !== undefined) job.updatedFiles = updatedFiles;
  const mediaAttached = count("mediaAttached");
  if (mediaAttached !== undefined) job.mediaAttached = mediaAttached;
  const graphEntities = numberField(obj.graphEntities);
  if (graphEntities !== undefined) job.graphEntities = graphEntities;
  const graphRelations = numberField(obj.graphRelations);
  if (graphRelations !== undefined) job.graphRelations = graphRelations;
  const graphBuildElapsedMs = numberField(obj.graphBuildElapsedMs);
  if (graphBuildElapsedMs !== undefined) job.graphBuildElapsedMs = graphBuildElapsedMs;
  const graphBuildError = firstString(obj.graphBuildError);
  if (graphBuildError !== undefined) job.graphBuildError = graphBuildError;
  if (typeof obj.durable === "boolean") job.durable = obj.durable;
  return job;
}

/** The `202` acceptance of `POST /v1/ingest/batch` (and `/v1/ingest/dir`). */
function ingestAcceptedFrom(
  payload: unknown,
  method: string,
  path: string,
): IngestBatchAccepted {
  const obj = asObject(unwrapOne<unknown>(payload, ["batch", "ingest", "result"]));
  if (obj === undefined) throw ingestPayloadError(method, path);
  const jobId = firstString(obj.jobId, obj.job_id, obj.id);
  if (jobId === undefined) throw ingestPayloadError(method, path);
  const accepted: IngestBatchAccepted = {
    success: obj.success !== false,
    jobId,
    accepted: numberField(obj.accepted) ?? numberField(obj.totalFiles) ?? 0,
    bytes: numberField(obj.bytes) ?? 0,
    status: ingestStatusField(obj.status) ?? "queued",
  };
  if (typeof obj.hasMedia === "boolean") accepted.hasMedia = obj.hasMedia;
  const items = ingestReceipts(obj.items);
  if (items !== undefined) accepted.items = items;
  return accepted;
}

/** One vision capability block, never inventing a verdict the daemon omitted. */
function visionCapabilityFrom(value: unknown): VisionCapability | undefined {
  const obj = asObject(value);
  if (obj === undefined) return undefined;
  const mode = firstString(obj.mode);
  if (mode !== "dedicated" && mode !== "fallback" && mode !== "off") return undefined;
  const reason = firstString(obj.reason);
  return {
    active: obj.active === true,
    mode,
    model: typeof obj.model === "string" ? obj.model : null,
    concurrency: numberField(obj.concurrency) ?? 0,
    reason:
      reason === "vision_unconfigured" ||
      reason === "vision_unavailable" ||
      reason === "vision_probe_failed"
        ? reason
        : null,
  };
}

/** The `200` plan / `202` start of `POST /v1/vision`. */
function visionStartFrom(payload: unknown, scopeId: string): VisionStartResponse {
  const obj = asObject(payload);
  if (obj === undefined) {
    throw new CortexError("invalid_response", "POST /v1/vision returned no object");
  }
  const response: VisionStartResponse = {
    success: obj.success !== false,
    scopeId: firstString(obj.scopeId, obj.scope) ?? scopeId,
  };
  const model = firstString(obj.model);
  if (model !== undefined) response.model = model;
  const jobId = firstString(obj.jobId, obj.job_id);
  if (jobId !== undefined) response.jobId = jobId;
  const status = firstString(obj.status);
  if (status !== undefined) response.status = status;
  if (typeof obj.dryRun === "boolean") response.dryRun = obj.dryRun;
  if (typeof obj.alreadyRunning === "boolean") response.alreadyRunning = obj.alreadyRunning;
  const retryImageId = firstString(obj.retryImageId, obj.retry_image_id);
  if (retryImageId !== undefined) response.retryImageId = retryImageId;
  for (const key of [
    "imagesTotal",
    "imagesRemaining",
    "imagesCaptioned",
    "imagesSkippedLowSignal",
    "imagesFailed",
    "formatRetries",
    "salvagedFromProse",
    "cacheHits",
    "modelCalls",
    "inputTokens",
    "outputTokens",
    "elapsedMs",
    "concurrency",
  ] as const) {
    const value = numberField(obj[key]);
    if (value !== undefined) response[key] = value;
  }
  if (typeof obj.storeMedia === "boolean") response.storeMedia = obj.storeMedia;
  return response;
}

/** `GET /v1/vision/status` — job progress plus the scope's vision coverage. */
function visionStatusFrom(payload: unknown): VisionStatusResponse {
  const envelope = asObject(payload);
  const unwrapped = asObject(unwrapOne<unknown>(payload, ["vision", "job", "result"]));
  // A durable answer carries both top-level status/durable/coverage and a
  // nested `job` view; merge so a minimal nested job cannot shadow the rest.
  const obj =
    unwrapped === undefined
      ? envelope
      : envelope === undefined || unwrapped === envelope
        ? unwrapped
        : { ...envelope, ...unwrapped };
  if (obj === undefined) {
    throw new CortexError("invalid_response", "GET /v1/vision/status returned no object");
  }
  const errors: VisionJobError[] = [];
  if (Array.isArray(obj.errors)) {
    for (const entry of obj.errors) {
      if (typeof entry === "string") {
        errors.push({ imageId: "", message: entry });
        continue;
      }
      const record = asObject(entry);
      if (record === undefined) continue;
      const message = firstString(record.message);
      if (message === undefined) continue;
      const code = firstString(record.code);
      errors.push({
        imageId: firstString(record.imageId, record.image_id) ?? "",
        message,
        ...(code !== undefined ? { code } : {}),
      });
    }
  }
  const status: VisionStatusResponse = {
    success: obj.success !== false,
    jobId: firstString(obj.jobId, obj.job_id) ?? null,
    scopeId: firstString(obj.scopeId, obj.scope) ?? "",
    status: firstString(obj.status) ?? "idle",
    imagesTotal: numberField(obj.imagesTotal) ?? 0,
    imagesCaptioned: numberField(obj.imagesCaptioned) ?? 0,
    imagesSkippedLowSignal: numberField(obj.imagesSkippedLowSignal) ?? 0,
    imagesFailed: numberField(obj.imagesFailed) ?? 0,
    cacheHits: numberField(obj.cacheHits) ?? 0,
    modelCalls: numberField(obj.modelCalls) ?? 0,
    inputTokens: numberField(obj.inputTokens) ?? 0,
    outputTokens: numberField(obj.outputTokens) ?? 0,
    elapsedMs: numberField(obj.elapsedMs) ?? 0,
    errors,
  };
  if (typeof obj.model === "string") status.model = obj.model;
  else if (obj.model === null) status.model = null;
  const lastStatus = firstString(obj.lastStatus);
  if (lastStatus !== undefined) status.lastStatus = lastStatus;
  const sourceUri = firstString(obj.sourceUri);
  if (sourceUri !== undefined) status.sourceUri = sourceUri;
  const processed = numberField(obj.processed);
  if (processed !== undefined) status.processed = processed;
  const imagesRemaining = numberField(obj.imagesRemaining);
  if (imagesRemaining !== undefined) status.imagesRemaining = imagesRemaining;
  const formatRetries = numberField(obj.formatRetries);
  if (formatRetries !== undefined) status.formatRetries = formatRetries;
  const salvagedFromProse = numberField(obj.salvagedFromProse);
  if (salvagedFromProse !== undefined) status.salvagedFromProse = salvagedFromProse;
  const startedAt = numberField(obj.startedAt);
  if (startedAt !== undefined) status.startedAt = startedAt;
  const finishedAt = numberField(obj.finishedAt);
  if (finishedAt !== undefined) status.finishedAt = finishedAt;
  const error = firstString(obj.error);
  if (error !== undefined) status.error = error;
  const coverage = asObject(obj.visionCoverage ?? obj.coverage);
  if (coverage !== undefined) {
    const parsedCoverage: VisionCoverageSummary = {
      documentsWithImages: numberField(coverage.documentsWithImages) ?? 0,
      imagesTotal: numberField(coverage.imagesTotal) ?? 0,
      imagesCaptioned: numberField(coverage.imagesCaptioned) ?? 0,
      imagesSkippedLowSignal: numberField(coverage.imagesSkippedLowSignal) ?? 0,
      imagesFailed: numberField(coverage.imagesFailed) ?? 0,
      imagesPending: numberField(coverage.imagesPending) ?? 0,
      visionComplete: coverage.visionComplete === true,
    };
    // Wave V3 additive fields: preserved only when the daemon sent them, so an
    // older response stays byte-shaped exactly as before.
    const failedRetryable = numberField(coverage.imagesFailedRetryable);
    if (failedRetryable !== undefined) parsedCoverage.imagesFailedRetryable = failedRetryable;
    const failedPermanent = numberField(coverage.imagesFailedPermanent);
    if (failedPermanent !== undefined) parsedCoverage.imagesFailedPermanent = failedPermanent;
    if (typeof coverage.visionSettled === "boolean") {
      parsedCoverage.visionSettled = coverage.visionSettled;
    }
    status.visionCoverage = parsedCoverage;
  }
  if (Array.isArray(obj.failedImages)) {
    const failedImages: VisionFailedImageDiagnostic[] = [];
    for (const entry of obj.failedImages) {
      if (failedImages.length >= 100) break;
      const record = asObject(entry);
      if (record === undefined) continue;
      const imageId = firstString(record.imageId, record.image_id, record.id);
      if (imageId === undefined) continue;
      const failureCode = firstString(record.failureCode, record.failure_code);
      const rawFailureClass = firstString(record.failureClass, record.failure_class);
      const failureClass =
        rawFailureClass === "permanent" || rawFailureClass === "transient"
          ? rawFailureClass
          : null;
      const error = firstString(record.error, record.message, record.failureMessage);
      const parentSourceUri = firstString(
        record.parentSourceUri,
        record.parent_source_uri,
        record.sourceUri,
        record.source_uri,
      );
      const mimeType = firstString(record.mimeType, record.mime_type);
      failedImages.push({
        imageId,
        parentSourceUri: parentSourceUri ?? "",
        mimeType: mimeType ?? "",
        status: "failed",
        failureCode: failureCode ?? null,
        failureClass,
        error: error ?? null,
        updatedAt: numberField(record.updatedAt ?? record.updated_at) ?? 0,
      });
    }
    status.failedImages = failedImages;
  }
  const capability = visionCapabilityFrom(obj.capability);
  if (capability !== undefined) status.capability = capability;
  if (typeof obj.durable === "boolean") status.durable = obj.durable;
  if (asObject(obj.job) !== undefined) status.job = obj.job as Record<string, unknown>;
  return status;
}

/**
 * Sleep that honours an `AbortSignal`, so `waitForIngestJob()` never holds a
 * caller past an abort and never leaves an abandoned timer behind.
 */
function abortableDelay(ms: number, signal: AbortSignal | undefined, label: string): Promise<void> {
  if (signal === undefined) return delay(ms);
  if (signal.aborted) return Promise.reject(new CortexError("aborted", `${label} was aborted`));
  return new Promise<void>((resolve, reject) => {
    const onAbort = (): void => {
      clearTimeout(handle);
      reject(new CortexError("aborted", `${label} was aborted`));
    };
    const handle = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * One optional millisecond budget, or the fallback.
 *
 * `NaN`/`Infinity` and negative values are caller mistakes, not budgets: they
 * fall back to the default so `NaN` can never defeat a timeout comparison and a
 * negative delay can never spin the poll loop.
 */
function boundedMs(value: number | undefined, fallback: number): number {
  return value !== undefined && Number.isFinite(value) ? Math.max(0, value) : fallback;
}

/**
 * Unwrap a `{ certificate, markdown }` envelope.
 *
 * An older response nesting the certificate under `cert`/`result` still
 * resolves; a bare certificate payload degrades to an empty Markdown string
 * rather than inventing a receipt.
 */
function deletionCertificateEnvelope(payload: unknown): {
  certificate: SignedDeletionCertificate;
  markdown: string;
} {
  const obj = asObject(payload);
  if (obj === undefined) {
    return { certificate: payload as SignedDeletionCertificate, markdown: "" };
  }
  const candidate = obj.certificate ?? obj.cert ?? obj.result ?? payload;
  return {
    certificate: candidate as SignedDeletionCertificate,
    markdown: typeof obj.markdown === "string" ? obj.markdown : "",
  };
}

/**
 * Normalise a certificate-verification response.
 *
 * The issues list is the source of truth: a payload that omits `valid` is only
 * valid when it reported no issues at all.
 */
function certificateVerification(payload: unknown): { valid: boolean; issues: string[] } {
  const obj = asObject(unwrapOne<unknown>(payload, ["verify", "result"]));
  if (obj === undefined) return { valid: payload !== false, issues: [] };
  const issues = Array.isArray(obj.issues)
    ? obj.issues.filter((issue): issue is string => typeof issue === "string")
    : [];
  const valid =
    typeof obj.valid === "boolean" ? obj.valid : obj.valid !== false && issues.length === 0;
  return { valid, issues };
}

/** Normalise one unified job row (`GET /v1/jobs` / `GET /v1/jobs/:id`). */
function daemonJobViewFrom(value: unknown): DaemonJobView | undefined {
  const obj = asObject(value);
  if (obj === undefined) return undefined;
  const jobId = firstString(obj.jobId, obj.job_id, obj.id);
  const kind = firstString(obj.kind);
  const status = firstString(obj.status);
  if (jobId === undefined || kind === undefined || status === undefined) return undefined;
  const scopeId = firstString(obj.scopeId, obj.scope_id, obj.scope) ?? "";
  const view: DaemonJobView = {
    jobId,
    scopeId,
    kind: kind as DaemonJobKind,
    status,
    createdAt: numberField(obj.createdAt) ?? 0,
  };
  const lastStatus = firstString(obj.lastStatus);
  if (lastStatus !== undefined) view.lastStatus = lastStatus;
  const phase = firstString(obj.phase);
  if (phase !== undefined) view.phase = phase;
  if (obj.progress !== undefined) view.progress = obj.progress;
  if (obj.result !== undefined) view.result = obj.result;
  if (typeof obj.error === "string") view.error = obj.error;
  else if (obj.error === null) view.error = null;
  const startedAt = numberField(obj.startedAt);
  if (startedAt !== undefined) view.startedAt = startedAt;
  const heartbeatAt = numberField(obj.heartbeatAt);
  if (heartbeatAt !== undefined) view.heartbeatAt = heartbeatAt;
  const finishedAt = numberField(obj.finishedAt);
  if (finishedAt !== undefined) view.finishedAt = finishedAt;
  if (typeof obj.durable === "boolean") view.durable = obj.durable;
  if (typeof obj.live === "boolean") view.live = obj.live;
  const updatedAt = numberField(obj.updatedAt);
  if (updatedAt !== undefined) view.updatedAt = updatedAt;
  const leaseExpiresAt = numberField(obj.leaseExpiresAt);
  if (leaseExpiresAt !== undefined) view.leaseExpiresAt = leaseExpiresAt;
  const generation = numberField(obj.generation);
  if (generation !== undefined) view.generation = generation;
  const attempt = numberField(obj.attempt);
  if (attempt !== undefined) view.attempt = attempt;
  const nextEligibleAt = numberField(obj.nextEligibleAt);
  if (nextEligibleAt !== undefined) view.nextEligibleAt = nextEligibleAt;
  const failureCode = firstString(obj.failureCode);
  if (failureCode !== undefined) view.failureCode = failureCode;
  return view;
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
  private readonly strictResolutionQuoteMinimization: boolean;
  /** Single-scope default (pinned scope, else `scope:private`). */
  private readonly defaultScopeId: string;
  private readonly pinnedScopeId?: string;
  private readonly defaultWriteScopeId: string;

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
    this.strictResolutionQuoteMinimization = options.strictResolutionQuoteMinimization === true;
    // A pin is an explicitly requested concrete scope. `"*"` is a read target,
    // never a client default, so it does not pin the client.
    const requestedScope = options.scopeId?.trim();
    this.pinnedScopeId =
      requestedScope !== undefined &&
      requestedScope.length > 0 &&
      requestedScope !== ALL_SCOPES_WILDCARD
        ? requestedScope
        : undefined;
    this.defaultScopeId = this.pinnedScopeId ?? DEFAULT_PRIVATE_SCOPE_ID;
    this.defaultWriteScopeId = this.defaultScopeId;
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

  // ---- continuity lifecycle (`cortex/continuity@1`) ----

  /**
   * `GET /v1/continuity/capabilities`. A legacy daemon (404/405/501, or a
   * payload with no continuity schema) yields typed `unsupported`, never `ok`.
   */
  async capabilities(): Promise<ContinuityCapabilitiesOutcome> {
    try {
      const payload = await this.request<unknown>("GET", "/v1/continuity/capabilities");
      return parseContinuityCapabilitiesResponse(payload);
    } catch (error) {
      const parsed =
        error instanceof CortexHttpError ? parseJsonObjectText(error.detail) : undefined;
      if (parsed !== undefined) {
        const outcome = parseContinuityCapabilitiesResponse(parsed);
        if (outcome.status === "unsupported") return outcome;
      }
      return parseContinuityCapabilitiesResponse(undefined);
    }
  }

  async append(
    request: ContinuityAppendRequest,
  ): Promise<ContinuityOutcome<ContinuityAppendResult>> {
    return this.continuityPost<ContinuityAppendResult>(
      "/v1/continuity/append",
      request,
      ["ack", "duplicate"],
    );
  }

  async resume(
    request: ContinuityResumeRequest,
  ): Promise<ContinuityOutcome<ContinuityResumeResult>> {
    return this.continuityPost<ContinuityResumeResult>(
      "/v1/continuity/resume",
      request,
      ["checkpoints", "headRevision"],
    );
  }

  async acknowledge(
    request: ContinuityAcknowledgeRequest,
  ): Promise<ContinuityOutcome<ContinuityAcknowledgeResult>> {
    return this.continuityPost<ContinuityAcknowledgeResult>(
      "/v1/continuity/acknowledge",
      request,
      ["advanced", "cursor"],
    );
  }

  async feedback(
    request: ContinuityFeedbackRequest,
  ): Promise<ContinuityOutcome<ContinuityFeedbackResult>> {
    return this.continuityPost<ContinuityFeedbackResult>(
      "/v1/continuity/feedback",
      request,
      ["reviewOpened", "standingChanged"],
    );
  }

  async deleteCapture(
    request: ContinuityDeleteCaptureRequest,
  ): Promise<ContinuityOutcome<ContinuityDeleteCaptureResult>> {
    return this.continuityPost<ContinuityDeleteCaptureResult>(
      "/v1/continuity/delete-capture",
      request,
      ["deleted"],
    );
  }

  async continuityCapabilities(): Promise<ContinuityCapabilitiesOutcome> {
    return this.capabilities();
  }

  async continuityAppend(
    request: ContinuityAppendRequest,
  ): Promise<ContinuityOutcome<ContinuityAppendResult>> {
    return this.append(request);
  }

  async continuityResume(
    request: ContinuityResumeRequest,
  ): Promise<ContinuityOutcome<ContinuityResumeResult>> {
    return this.resume(request);
  }

  async continuityAcknowledge(
    request: ContinuityAcknowledgeRequest,
  ): Promise<ContinuityOutcome<ContinuityAcknowledgeResult>> {
    return this.acknowledge(request);
  }

  async continuityFeedback(
    request: ContinuityFeedbackRequest,
  ): Promise<ContinuityOutcome<ContinuityFeedbackResult>> {
    return this.feedback(request);
  }

  async continuityDeleteCapture(
    request: ContinuityDeleteCaptureRequest,
  ): Promise<ContinuityOutcome<ContinuityDeleteCaptureResult>> {
    return this.deleteCapture(request);
  }

  /**
   * `POST /v1/continuity/grants` — create/validate one explicit scoped
   * recipient grant and grant continuity access to sender + recipient.
   *
   * Accepts either a grant request object, an exact `cortex/recipient-grant@1`
   * payload, or the positional `(scopeId, recipientPrincipalId, options)`
   * form. When no sender is supplied the daemon binds the authenticated key's
   * principal as sender. Bounded TTL and `approvalAuthorityTransferred: false`
   * are enforced server-side via `validateRecipientGrant`.
   */
  async grantContinuity(
    input: GrantContinuityInput | string | Record<string, unknown>,
    recipientPrincipalId?: string,
    options: GrantContinuityInput = {},
  ): Promise<GrantContinuityResponse> {
    const body: Record<string, unknown> = {};
    if (typeof input === "string") {
      body.scopeId = input;
      if (recipientPrincipalId !== undefined) {
        body.recipientPrincipalId = recipientPrincipalId;
      }
      Object.assign(body, options);
    } else if (input !== null && typeof input === "object" && !Array.isArray(input)) {
      const record = input as Record<string, unknown>;
      Object.assign(body, record);
      if (
        typeof record["schema"] === "string" &&
        record["schema"] === "cortex/recipient-grant@1" &&
        record["grantId"] !== undefined &&
        record["grant"] === undefined
      ) {
        body.grant = record;
      }
      if (recipientPrincipalId !== undefined) {
        body.recipientPrincipalId = recipientPrincipalId;
      }
      Object.assign(body, options);
    }
    const payload = await this.request<Record<string, unknown>>(
      "POST",
      "/v1/continuity/grants",
      body,
    );
    const nested = asObject(payload["grant"]);
    const grant = nested ?? payload;
    return {
      ...(grant as unknown as GrantContinuityResponse),
      ...payload,
      grant: grant as unknown as GrantContinuityResponse["grant"],
    };
  }

  /** `GET /v1/continuity/grants` — list active/revoked grants in scope. */
  async listContinuityGrants(options: {
    scopeId?: string;
    principal?: string;
    recipientPrincipalId?: string;
  } = {}): Promise<ContinuityGrantsListResponse> {
    const params = new URLSearchParams();
    if (options.scopeId !== undefined) params.set("scope", options.scopeId);
    if (options.recipientPrincipalId !== undefined) {
      params.set("recipientPrincipalId", options.recipientPrincipalId);
    }
    if (options.principal !== undefined) params.set("principal", options.principal);
    const query = params.toString();
    return this.request<ContinuityGrantsListResponse>(
      "GET",
      `/v1/continuity/grants${query.length > 0 ? `?${query}` : ""}`,
    );
  }

  continuityTransport(): ContinuityTransport {
    return this;
  }

  private async continuityPost<T>(
    path: string,
    request: unknown,
    expectedResultKeys: readonly string[],
  ): Promise<ContinuityOutcome<T>> {
    try {
      const payload = await this.request<unknown>(
        "POST",
        path,
        request as Record<string, unknown>,
      );
      const object = asObject(payload);
      if (
        object !== undefined &&
        object["status"] === undefined &&
        object["result"] === undefined &&
        expectedResultKeys.some(
          (key) => !Object.prototype.hasOwnProperty.call(object, key),
        )
      ) {
        return continuityUnsupportedOutcome<T>("older_daemon");
      }
      return normalizeContinuityOutcome<T>(payload);
    } catch (error) {
      return this.continuityErrorOutcome<T>(error);
    }
  }

  private continuityErrorOutcome<T>(error: unknown): ContinuityOutcome<T> {
    const httpError = error instanceof CortexHttpError ? error : undefined;
    if (
      httpError?.status === 404 ||
      httpError?.status === 405 ||
      httpError?.status === 501
    ) {
      return continuityUnsupportedOutcome<T>("older_daemon");
    }
    const parsed = httpError ? parseJsonObjectText(httpError.detail) : undefined;
    if (parsed !== undefined) {
      if (parsed["status"] === "unsupported") {
        const capabilities = parseContinuityCapabilitiesResponse(parsed);
        if (capabilities.status === "unsupported") return capabilities;
      }
      if (parsed["status"] === "rejected") {
        return normalizeContinuityOutcome<T>(parsed);
      }
      const code = parsed["code"];
      if (typeof code === "string" && code.startsWith("continuity.")) {
        const message =
          typeof parsed["message"] === "string" && parsed["message"].length > 0
            ? parsed["message"]
            : typeof parsed["error"] === "string" && parsed["error"].length > 0
              ? parsed["error"]
              : code;
        const retryable =
          typeof parsed["retryable"] === "boolean"
            ? parsed["retryable"]
            : code === "continuity.interrupted" || code === "continuity.not_delivered";
        const details = asObject(parsed["details"]);
        return normalizeContinuityOutcome<T>({
          status: "rejected",
          code,
          message,
          retryable,
          ...(details !== undefined ? { details } : {}),
        });
      }
    }
    const status = httpError?.status;
    if (status === 401 || status === 403) {
      return continuityRejectedOutcome<T>(
        "continuity.unauthorized",
        httpError?.message ?? "continuity request is not authorized",
        false,
        { httpStatus: status },
      );
    }
    if (status === 409) {
      return continuityRejectedOutcome<T>(
        "continuity.payload_conflict",
        httpError?.message ?? "continuity conflict",
        false,
        { httpStatus: status },
      );
    }
    if (status === 400) {
      return continuityRejectedOutcome<T>(
        "continuity.invalid_request",
        httpError?.message ?? "continuity request is invalid",
        false,
        { httpStatus: status },
      );
    }
    if (httpError?.code === "invalid_json") {
      return continuityRejectedOutcome<T>(
        "continuity.invalid_request",
        httpError.message,
      );
    }
    if (
      httpError === undefined ||
      status === undefined ||
      status >= 500 ||
      httpError.retryable
    ) {
      return continuityRejectedOutcome<T>(
        "continuity.interrupted",
        httpError?.message ?? "continuity transport interrupted",
        true,
      );
    }
    return continuityRejectedOutcome<T>(
      "continuity.not_delivered",
      httpError.message,
      true,
    );
  }

  // ---- evidence & beliefs ----

  async record(input: RecordInput, _signer?: PrincipalKeypair): Promise<EvidenceRecord> {
    const body = withoutUndefined({
      scope: this.writeScope(input.scopeId, "record"),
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

  async recall(request: ResolutionRecallInput): Promise<RecallResolutionOutcome>;
  async recall(request: RecallInput): Promise<RecallResponse>;
  async recall(request: RecallInput): Promise<RecallResolutionOutcome> {
    const allowedRecallKeys = new Set([
      "scopeId", "scopeIds", "query", "k", "maxTokens", "minStanding",
      "includeHistory", "asOfValid", "asOfRecorded", "embedderId", "minRelevance",
      "rerank", "recognitionMemory", "useDecomposer", "fullContent",
      "useRecognitionFilter", "ablation", "routerTau", "evidenceBudget",
      "conformalAlpha", "conformalCalibration", "recordTrace", "evidenceOnly",
      "includeNeighbors", "explain", "dedupCosineThreshold", "sourceFilter",
      "labels", "referenceTime", "timeZone", "eventInterval", "pageSlug",
      "sourceContextTokens", "resolution", "budget", "deadlineMs", "signal",
      "sourcePrefix", "includeSourcePrefixes", "excludeSourcePrefixes",
      "include_source_prefixes", "exclude_source_prefixes",
      ...RECALL_RESTRICTION_ALIAS_KEYS,
    ]);
    const requestRecord = request as unknown as Record<string, unknown>;
    if (
      Object.prototype.hasOwnProperty.call(requestRecord, "sufficiencyVerifier") ||
      Object.prototype.hasOwnProperty.call(requestRecord, "sufficiency_verifier") ||
      requestRecord["sufficiencyVerifier"] !== undefined ||
      requestRecord["sufficiency_verifier"] !== undefined
    ) {
      const option = Object.prototype.hasOwnProperty.call(requestRecord, "sufficiencyVerifier")
        ? "sufficiencyVerifier"
        : requestRecord["sufficiencyVerifier"] !== undefined
          ? "sufficiencyVerifier"
          : "sufficiency_verifier";
      throw new CortexError(
        "unsupported_capability",
        "sufficiencyVerifier is a local-only callback and cannot cross HTTP",
        { option, capability: "local_sufficiency_verifier", transport: "http" },
      );
    }
    assertNoFunctionRemoteOptions(requestRecord, ["signal"]);
    for (const key of Object.keys(requestRecord)) {
      if (!allowedRecallKeys.has(key)) {
        throw new CortexError("invalid_request", `unsupported recall option '${key}'`, {
          option: key,
        });
      }
    }
    const normalizedRestrictions = normalizeRecallRestrictionFields(requestRecord);
    const restrictionValues = normalizedRestrictions.fields;
    const sourceFilter = request.sourceFilter;
    const sourceAliases = request as RecallInput & {
      include_source_prefixes?: readonly string[];
      exclude_source_prefixes?: readonly string[];
    };
    const includeSourcePrefixes = sourcePrefixList([
      ...(request.includeSourcePrefixes ?? []),
      ...(sourceAliases.include_source_prefixes ?? []),
      ...(sourceFilter?.include ?? []),
    ]);
    const excludeSourcePrefixes = sourcePrefixList([
      ...(request.excludeSourcePrefixes ?? []),
      ...(sourceAliases.exclude_source_prefixes ?? []),
      ...(sourceFilter?.exclude ?? []),
    ]);
    const body = withoutUndefined({
      ...this.recallScopeFields(request),
      query: request.query,
      k: request.k,
      max_tokens: request.maxTokens,
      min_standing: request.minStanding,
      include_history: request.includeHistory,
      as_of_valid: request.asOfValid,
      as_of_recorded: restrictionValues.asOfRecorded,
      page_slug: restrictionValues.pageSlug,
      reference_time: restrictionValues.referenceTime,
      time_zone: restrictionValues.timeZone,
      event_interval: restrictionValues.eventInterval,
      labels: restrictionValues.labels,
      source_context_tokens: restrictionValues.sourceContextTokens,
      embedder_id: request.embedderId,
      min_relevance: request.minRelevance,
      rerank: request.rerank,
      evidence_only: request.evidenceOnly,
      include_neighbors: request.includeNeighbors,
      explain: request.explain,
      ablation: request.ablation,
      sourcePrefix: request.sourcePrefix,
      includeSourcePrefixes,
      excludeSourcePrefixes,
      resolution: request.resolution,
      budget: request.budget,
      deadline_ms: request.deadlineMs,
    });
    const payload = await this.request<unknown>(
      "POST",
      "/v1/recall",
      body,
      undefined,
      request.signal,
    );
    const response = unwrapOne<RecallResponse>(payload, ["recall", "result"]);
    const restrictionFields = normalizedRestrictions.requested;
    const missingFields = missingRecallRestrictionFields(restrictionFields, response);
    if (missingFields.length > 0) {
      const resolutionProvesClock =
        request.resolution !== undefined &&
        missingFields.every((field) => field === "asOfRecorded");
      if (!resolutionProvesClock) {
        throw recallUnsupportedError(restrictionFields, missingFields);
      }
    }
    if (request.resolution === undefined) {
      if (
        restrictionFields.length > 0 &&
        recallClockProofMissing(
          {
            ...(request.asOfValid !== undefined ? { asOfValid: request.asOfValid } : {}),
            ...(restrictionValues.asOfRecorded !== undefined
              ? { asOfRecorded: restrictionValues.asOfRecorded }
              : {}),
            ...(restrictionValues.referenceTime !== undefined
              ? { referenceTime: restrictionValues.referenceTime }
              : {}),
            ...(restrictionValues.timeZone !== undefined
              ? { timeZone: restrictionValues.timeZone }
              : {}),
            ...(restrictionValues.eventInterval !== undefined
              ? { eventInterval: restrictionValues.eventInterval }
              : {}),
          },
          response,
        )
      ) {
        throw new CortexError(
          "recall.unsupported",
          "recall endpoint did not acknowledge the requested clock interpretation",
          { clockProof: true, fields: restrictionFields },
        );
      }
      return response;
    }
    // A legacy daemon ignores the extension and returns ordinary recall (even
    // with `status: "ok"`). Never mistake that payload for a verified answer;
    // the validated resolution envelope must also pin the requested clock.
    const outcome = resolveResolutionOutcome(response, {
      resolution: request.resolution,
      ...(request.asOfValid !== undefined ? { asOfValid: request.asOfValid } : {}),
      ...(restrictionValues.asOfRecorded !== undefined
        ? { asOfRecorded: restrictionValues.asOfRecorded }
        : {}),
      ...(request.scopeId !== undefined ? { scopeId: request.scopeId } : {}),
      ...(request.scopeIds !== undefined ? { scopeIds: request.scopeIds } : {}),
      ...(this.strictResolutionQuoteMinimization ? { strictMinimization: true } : {}),
    });
    if (outcome.kind === "unsupported") return resolutionUnsupported();
    return response;
  }

  async assert(input: AssertInput, _signer?: PrincipalKeypair): Promise<BeliefRecord> {
    const body = withoutUndefined({
      scope: this.writeScope(input.scopeId, "assert"),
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
      scope: this.writeScope(input.scopeId, "forget"),
      evidence_id: input.evidenceId,
      belief_id: input.beliefId,
      value: input.value,
      reason: input.reason,
      crypto_shred: input.cryptoShred,
    });
    const payload = await this.request<unknown>("POST", "/v1/forget", body);
    return unwrapOne<ForgetResult>(payload, ["forget", "result"]);
  }

  /**
   * `POST /v1/forget/by-source` — retract every active row under one concrete
   * `sourceUri` prefix.
   *
   * The scope is strictly single (`"*"` and scope arrays are rejected before
   * the request) and the prefix may not be `"*"`, so one call can never retract
   * a scope it did not name. `async: true` asks for the durable background
   * path: the daemon answers `202` with a job id, and `forgetStatus()` /
   * `forgetAbort()` supervise it. The decoded payload is returned unchanged
   * either way, so a caller branches on `jobId`, not on a status code.
   */
  async forgetBySource(input: ForgetBySourceInput): Promise<ForgetBySourceResponse> {
    const body = withoutUndefined({
      scope: this.writeScope(input.scopeId, "forgetBySource"),
      sourcePrefix: writeSourcePrefix(input.sourcePrefix),
      reason: optionalReason(input.reason),
      limit: input.limit,
      cryptoShred: input.cryptoShred,
      async: input.async === true ? true : undefined,
    });
    const payload = await this.request<unknown>("POST", "/v1/forget/by-source", body);
    return unwrapOne<ForgetBySourceResponse>(payload, ["forget", "result"]);
  }

  /**
   * `GET /v1/forget/status?jobId=&scope=` — the named job, or the newest
   * source-prefix forget job of the (single) write scope, as the daemon's FLAT
   * view (`success`, `status`, `jobId`, counters, timestamps). An idle scope
   * answers `status: "idle"`; `aborted` and `interrupted` are terminal.
   */
  async forgetStatus(options: ForgetJobOptions = {}): Promise<ForgetStatusResponse> {
    const jobId = cleanId(options.jobId);
    const params: Record<string, string | undefined> = {
      jobId: jobId.length > 0 ? jobId : undefined,
      scope:
        options.scopeId !== undefined || jobId.length === 0
          ? this.writeScope(options.scopeId, "forgetStatus")
          : undefined,
    };
    return this.request<ForgetStatusResponse>("GET", `/v1/forget/status${queryString(params)}`);
  }

  /**
   * `POST /v1/forget/abort` — stop the named job, or whatever source-prefix
   * forget is running in the write scope. Idempotent on an idle daemon:
   * `aborted: false` means nothing was in flight.
   */
  async forgetAbort(options: ForgetJobOptions = {}): Promise<AbortJobResponse> {
    const jobId = cleanId(options.jobId);
    const body = withoutUndefined({
      jobId: jobId.length > 0 ? jobId : undefined,
      scope:
        options.scopeId !== undefined || jobId.length === 0
          ? this.writeScope(options.scopeId, "forgetAbort")
          : undefined,
    });
    const payload = await this.request<unknown>("POST", "/v1/forget/abort", body);
    return abortJobResponse(payload, {
      ...(jobId.length > 0 ? { jobId } : {}),
      ...(options.scopeId !== undefined
        ? { scopeId: this.writeScope(options.scopeId, "forgetAbort") }
        : {}),
    });
  }

  // ---- unified background jobs ----

  /**
   * `GET /v1/jobs` — newest-first page of durable + live background jobs.
   *
   * Filters and pagination are forwarded verbatim; the daemon validates
   * `kind`/`status`, clamps `limit` to `1..200`, and clips rows to the API
   * key's authorized scopes.
   */
  async listJobs(options: ListJobsOptions = {}): Promise<ListJobsResponse> {
    const query = queryString({
      kind: options.kind,
      status: options.status,
      scopeId: options.scopeId,
      limit:
        options.limit !== undefined && Number.isFinite(options.limit)
          ? options.limit
          : undefined,
      offset:
        options.offset !== undefined && Number.isFinite(options.offset)
          ? options.offset
          : undefined,
    });
    const payload = await this.request<unknown>("GET", `/v1/jobs${query}`);
    const obj = asObject(payload);
    if (obj === undefined) {
      throw new CortexError("invalid_response", "GET /v1/jobs returned no object");
    }
    const jobs: DaemonJobView[] = [];
    if (Array.isArray(obj.jobs)) {
      for (const entry of obj.jobs) {
        const job = daemonJobViewFrom(entry);
        if (job !== undefined) jobs.push(job);
      }
    }
    return {
      success: obj.success !== false,
      jobs,
      total: numberField(obj.total) ?? jobs.length,
      limit: numberField(obj.limit) ?? (options.limit !== undefined ? options.limit : 20),
      offset: numberField(obj.offset) ?? (options.offset !== undefined ? options.offset : 0),
      hasMore: obj.hasMore === true,
    };
  }

  /** `GET /v1/jobs/:id` — one live or durable job; 404 outside the caller's scope. */
  async getJob(jobId: string): Promise<GetJobResponse> {
    const id = cleanId(jobId);
    if (id.length === 0) {
      throw new CortexError("invalid_request", "jobId is required");
    }
    const payload = await this.request<unknown>(
      "GET",
      `/v1/jobs/${encodeURIComponent(id)}`,
    );
    const obj = asObject(payload);
    if (obj === undefined) {
      throw new CortexError("invalid_response", "GET /v1/jobs/:id returned no object");
    }
    const job = daemonJobViewFrom(obj.job !== undefined ? obj.job : obj);
    if (job === undefined) {
      throw new CortexError("invalid_response", "GET /v1/jobs/:id returned no job");
    }
    return { success: obj.success !== false, job };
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
      ...this.readScopeQuery(options.scope, options.scopeIds),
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
      ...this.readScopeQuery(options.scope, options.scopeIds),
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
      ...this.readScopeQuery(options.scope, options.scopeIds),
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
      ...this.readScopeQuery(options.scope, options.scopeIds),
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
        scopeId: typeof obj.scopeId === "string"
          ? obj.scopeId
          : this.readScopeLabel(options.scope, options.scopeIds),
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
      scopeId: this.writeScope(options.scope, "deleteDocument"),
      sourceUri,
      reason: options.reason,
    });
    const payload = await this.request<unknown>("DELETE", "/v1/documents", body);
    return unwrapOne<ForgetBySourceResult>(payload, ["forget", "result"]);
  }

  // ---- bulk ingest (browser upload + server-side directory) ----

  /**
   * `POST /v1/ingest/batch` — hand the daemon a batch of documents/images as
   * one asynchronous job.
   *
   * JSON is the default when every file already carries `text` or
   * `contentBase64`; one binary `content` (or an explicit `mode: "multipart"`)
   * selects multipart, where each file rides as a Blob part with the caller's
   * filename and MIME type and `fetch` owns the boundary. Binary content in
   * JSON mode is base64-encoded here, so neither mode loses a byte.
   *
   * The `202` body is returned as `IngestBatchAccepted`: acceptance is not
   * completion, so poll `ingestStatus()` (or call `waitForIngestJob()`).
   */
  async ingestBatch(
    files: readonly IngestBatchFileInput[],
    options: IngestBatchOptions = {},
  ): Promise<IngestBatchAccepted> {
    if (!Array.isArray(files) || files.length === 0) {
      throw new CortexError("invalid_request", "ingestBatch requires at least one file");
    }
    const scopeId = this.writeScope(options.scopeId, "ingestBatch");
    const json =
      options.mode === "multipart"
        ? false
        : options.mode === "json"
          ? true
          : files.every((file) => file.text !== undefined || file.contentBase64 !== undefined);
    let payload: unknown;
    if (json) {
      const entries: Array<Record<string, unknown>> = [];
      for (const file of files) entries.push(await ingestJsonFile(file));
      payload = await this.request<unknown>(
        "POST",
        "/v1/ingest/batch",
        withoutUndefined({
          files: entries,
          scopeId,
          chunk: options.chunk,
          dedupeByContent: options.dedupeByContent,
          reconcile: options.reconcile,
          ocr: options.ocr,
        }),
      );
    } else {
      const form = new FormData();
      for (const file of files) {
        const name = ingestFileName(file);
        form.append("files", await ingestFileBlob(file), name);
      }
      form.append("scopeId", scopeId);
      form.append("chunk", options.chunk === true ? "true" : "false");
      if (options.dedupeByContent !== undefined) {
        form.append("dedupeByContent", options.dedupeByContent ? "true" : "false");
      }
      if (options.reconcile !== undefined) form.append("reconcile", options.reconcile);
      if (options.ocr !== undefined) form.append("ocr", String(options.ocr));
      payload = await this.request<unknown>("POST", "/v1/ingest/batch", form);
    }
    return ingestAcceptedFrom(payload, "POST", "/v1/ingest/batch");
  }

  /**
   * `POST /v1/ingest/dir` — ingest one allowlisted server-side directory.
   *
   * The daemon walks the tree itself (newest-first, bounded by its own caps) and
   * echoes the canonical `path` it actually read, so the acceptance names the
   * directory the job targets rather than the caller's raw input.
   */
  async ingestDir(input: IngestDirInput): Promise<IngestBatchAccepted & { path?: string }> {
    const path = typeof input.path === "string" ? input.path.trim() : "";
    if (path.length === 0) {
      throw new CortexError("invalid_request", "ingestDir requires a path");
    }
    const body = withoutUndefined({
      path,
      scopeId: this.writeScope(input.scopeId, "ingestDir"),
      chunk: input.chunk,
      dedupeByContent: input.dedupeByContent,
      reconcile: input.reconcile,
      ocr: input.ocr,
    });
    const payload = await this.request<unknown>("POST", "/v1/ingest/dir", body);
    const accepted = ingestAcceptedFrom(payload, "POST", "/v1/ingest/dir");
    const envelope = asObject(unwrapOne<unknown>(payload, ["batch", "ingest", "result"]));
    const sourcePath = envelope !== undefined
      ? firstString(envelope.path, envelope.sourcePath)
      : undefined;
    return sourcePath !== undefined ? { ...accepted, path: sourcePath } : accepted;
  }

  /**
   * `GET /v1/ingest/status?jobId=` (or `?scope=`) — one job as the daemon sees
   * it, live or from the durable ledger after a restart.
   */
  async ingestStatus(options: IngestStatusOptions = {}): Promise<IngestJob> {
    const jobId = cleanId(options.jobId);
    const params: Record<string, string | undefined> = {
      jobId: jobId.length > 0 ? jobId : undefined,
      scope:
        options.scopeId !== undefined || jobId.length === 0
          ? this.writeScope(options.scopeId, "ingestStatus")
          : undefined,
    };
    const payload = await this.request<unknown>("GET", `/v1/ingest/status${queryString(params)}`);
    return ingestJobFrom(payload, "GET", "/v1/ingest/status");
  }

  /** `GET /v1/ingest/jobs?limit=` — this daemon's recent jobs, newest first. */
  async ingestJobs(options: IngestJobsOptions = {}): Promise<IngestJobsResponse> {
    const params: Record<string, number | undefined> = {
      limit:
        options.limit !== undefined && Number.isFinite(options.limit) ? options.limit : undefined,
    };
    const payload = await this.request<unknown>("GET", `/v1/ingest/jobs${queryString(params)}`);
    const jobs: IngestJob[] = [];
    for (const entry of unwrapList<unknown>(payload, ["jobs", "items", "result"])) {
      jobs.push(ingestJobFrom(entry, "GET", "/v1/ingest/jobs"));
    }
    const envelope = asObject(payload);
    return { success: envelope === undefined || envelope.success !== false, jobs };
  }

  /**
   * `POST /v1/ingest/abort` — stop the named job, or whatever ingest is running
   * in the write scope. Idempotent on an idle daemon: `aborted: false` means
   * nothing was in flight.
   */
  async abortIngest(options: AbortIngestOptions = {}): Promise<AbortIngestResponse> {
    const jobId = cleanId(options.jobId);
    const scopeId =
      options.scopeId !== undefined || jobId.length === 0
        ? this.writeScope(options.scopeId, "abortIngest")
        : undefined;
    const body = withoutUndefined({
      jobId: jobId.length > 0 ? jobId : undefined,
      scopeId,
    });
    const payload = await this.request<unknown>("POST", "/v1/ingest/abort", body);
    const fields = abortJobResponse(payload, {
      ...(jobId.length > 0 ? { jobId } : {}),
      ...(scopeId !== undefined ? { scopeId } : {}),
    });
    const result: AbortIngestResponse = {
      success: asObject(payload)?.success !== false,
      aborted: fields.aborted,
    };
    if (fields.jobId !== undefined) result.jobId = fields.jobId;
    const status = ingestStatusField(fields.status);
    if (status !== undefined) result.status = status;
    return result;
  }

  /**
   * Poll one ingest job until it is terminal, bounded in both cadence and
   * duration.
   *
   * Resolves on `"completed" | "failed" | "cancelled"` (never on `queued` or
   * `running`), fires `onProgress` with every snapshot including the terminal
   * one, rejects with `CortexError("aborted")` when `signal` aborts, and rejects
   * with `CortexError("timeout")` once `timeoutMs` elapses — a wait that cannot
   * hang.
   *
   * Non-finite or negative budgets fall back to the defaults, and every sleep
   * is clamped to the remaining budget, so a large `pollIntervalMs` can never
   * overshoot `timeoutMs` by a full poll interval.
   */
  async waitForIngestJob(jobId: string, options: IngestWaitOptions = {}): Promise<IngestJob> {
    const id = cleanId(jobId);
    if (id.length === 0) {
      throw new CortexError("invalid_request", "waitForIngestJob requires a jobId");
    }
    const label = `waitForIngestJob(${id})`;
    const pollIntervalMs = boundedMs(options.pollIntervalMs, DEFAULT_INGEST_POLL_INTERVAL_MS);
    const timeoutMs = boundedMs(options.timeoutMs, DEFAULT_INGEST_WAIT_TIMEOUT_MS);
    const startedAt = Date.now();
    const signal = options.signal;
    if (signal?.aborted) throw new CortexError("aborted", `${label} was aborted`);
    for (;;) {
      const job = await this.ingestStatus({ jobId: id });
      options.onProgress?.(job);
      if (isTerminalIngestStatus(job.status)) return job;
      if (signal?.aborted) throw new CortexError("aborted", `${label} was aborted`);
      const remainingMs = timeoutMs - (Date.now() - startedAt);
      if (remainingMs <= 0) {
        throw new CortexError("timeout", `${label} timed out after ${timeoutMs}ms`, {
          jobId: id,
          status: job.status,
        });
      }
      await abortableDelay(Math.min(pollIntervalMs, remainingMs), signal, label);
    }
  }

  // ---- vision backfill (image captioning over the vision store) ----

  /**
   * `POST /v1/vision` — caption the images already registered by ingest.
   *
   * `dryRun: true` is a **plan**: it counts pending images and cache hits with
   * zero provider calls and zero writes, and resolves with the plan. A real run
   * answers `202` with a `jobId`; follow it with `visionStatus()` (or
   * `POST /v1/vision/abort` to stop it). A daemon whose role is missing answers
   * `503 vision_unconfigured`, and one whose model rejects images answers
   * `503 vision_unavailable` — both surface as `CortexHttpError`.
   */
  async startVision(options: VisionJobOptions = {}): Promise<VisionStartResponse> {
    const scopeId = this.writeScope(options.scopeId, "startVision");
    const payload = await this.request<unknown>(
      "POST",
      "/v1/vision",
      withoutUndefined({
        scopeId,
        sourceUri: options.sourceUri,
        dryRun: options.dryRun,
        concurrency: options.concurrency,
        maxImages: options.maxImages,
        storeMedia: options.storeMedia,
        retryFailed: options.retryFailed,
        retryImageId: options.retryImageId,
      }),
    );
    return visionStartFrom(payload, scopeId);
  }

  /**
   * `GET /v1/vision/status?jobId=` (or `?scope=`) — live caption progress plus
   * the scope's `visionCoverage` (`imagesPending`, `visionComplete`) and the
   * daemon's `capability` verdict in one answer.
   */
  async visionStatus(options: VisionStatusOptions = {}): Promise<VisionStatusResponse> {
    const jobId = cleanId(options.jobId);
    const params: Record<string, string | undefined> = {
      jobId: jobId.length > 0 ? jobId : undefined,
      scope:
        options.scopeId !== undefined || jobId.length === 0
          ? this.writeScope(options.scopeId, "visionStatus")
          : undefined,
    };
    const payload = await this.request<unknown>(
      "GET",
      `/v1/vision/status${queryString(params)}`,
    );
    return visionStatusFrom(payload);
  }

  /**
   * `POST /v1/vision/abort` — stop the named run, or whatever this scope is
   * captioning. Idempotent: `aborted: false` means nothing was in flight.
   */
  async abortVision(options: AbortVisionOptions = {}): Promise<AbortVisionResponse> {
    const jobId = cleanId(options.jobId);
    const scopeId =
      options.scopeId !== undefined || jobId.length === 0
        ? this.writeScope(options.scopeId, "abortVision")
        : undefined;
    const body = withoutUndefined({
      jobId: jobId.length > 0 ? jobId : undefined,
      scopeId,
    });
    const payload = await this.request<unknown>("POST", "/v1/vision/abort", body);
    const obj = asObject(payload) ?? {};
    const response: AbortVisionResponse = {
      success: obj.success !== false,
      aborted: obj.aborted === true,
    };
    const resolvedJobId = firstString(obj.jobId, obj.job_id) ?? (jobId.length > 0 ? jobId : undefined);
    if (resolvedJobId !== undefined) response.jobId = resolvedJobId;
    const resolvedScope = firstString(obj.scopeId, obj.scope) ?? scopeId;
    if (resolvedScope !== undefined) response.scopeId = resolvedScope;
    const status = firstString(obj.status);
    if (status !== undefined) response.status = status;
    return response;
  }

  // ---- archive / unarchive ----

  /**
   * Park evidence without forgetting it: hidden from recall, FTS, vectors and
   * document listings, but still a valid citation anchor and an independent
   * support root for the beliefs derived from it.
   *
   * Exactly one target is required: `evidenceId` posts `POST /v1/archive`,
   * `sourcePrefix` posts `POST /v1/archive/by-source`. Both, or neither, fail
   * locally before a request is sent.
   */
  async archive(input: ArchiveEvidenceOptions = {}): Promise<ArchiveEvidenceResult> {
    const evidenceId = cleanId(input.evidenceId);
    const sourcePrefix = optionalSourcePrefix(input.sourcePrefix);
    if (evidenceId.length > 0 && sourcePrefix !== undefined) {
      throw new CortexError("invalid_request", "pass evidenceId or sourcePrefix, not both");
    }
    if (evidenceId.length === 0 && sourcePrefix === undefined) {
      throw new CortexError("archive.no_target", "archive requires evidenceId or sourcePrefix");
    }
    if (evidenceId.length > 0) {
      const body = withoutUndefined({
        scope: this.writeScope(input.scopeId, "archive"),
        evidenceId,
        reason: optionalReason(input.reason),
        limit: input.limit,
      });
      const payload = await this.request<unknown>("POST", "/v1/archive", body);
      return unwrapOne<ArchiveEvidenceResult>(payload, ["archive", "result"]);
    }
    return this.archiveBySource({
      ...(input.scopeId !== undefined ? { scopeId: input.scopeId } : {}),
      sourcePrefix: sourcePrefix as string,
      ...(input.reason !== undefined ? { reason: input.reason } : {}),
      ...(input.limit !== undefined ? { limit: input.limit } : {}),
    });
  }

  /** `POST /v1/archive/by-source` — archive every active row under one prefix. */
  async archiveBySource(input: ArchiveBySourceInput): Promise<ArchiveEvidenceResult> {
    const body = withoutUndefined({
      scope: this.writeScope(input.scopeId, "archiveBySource"),
      sourcePrefix: writeSourcePrefix(input.sourcePrefix),
      reason: optionalReason(input.reason),
      limit: input.limit,
    });
    const payload = await this.request<unknown>("POST", "/v1/archive/by-source", body);
    return unwrapOne<ArchiveEvidenceResult>(payload, ["archive", "result"]);
  }

  /**
   * `POST /v1/unarchive` — return archived evidence to the active set.
   *
   * Exactly one target is required, exactly like `archive()`. A retracted row
   * is never resurrected, and a value-tombstoned row fails closed.
   */
  async unarchive(input: UnarchiveOptions = {}): Promise<UnarchiveEvidenceResult> {
    const evidenceId = cleanId(input.evidenceId);
    const sourcePrefix = optionalSourcePrefix(input.sourcePrefix);
    if (evidenceId.length > 0 && sourcePrefix !== undefined) {
      throw new CortexError("invalid_request", "pass evidenceId or sourcePrefix, not both");
    }
    if (evidenceId.length === 0 && sourcePrefix === undefined) {
      throw new CortexError("archive.no_target", "unarchive requires evidenceId or sourcePrefix");
    }
    const body = withoutUndefined({
      scope: this.writeScope(input.scopeId, "unarchive"),
      evidenceId: evidenceId.length > 0 ? evidenceId : undefined,
      sourcePrefix: evidenceId.length > 0 ? undefined : writeSourcePrefix(sourcePrefix),
      limit: input.limit,
    });
    const payload = await this.request<unknown>("POST", "/v1/unarchive", body);
    return unwrapOne<UnarchiveEvidenceResult>(payload, ["archive", "unarchive", "result"]);
  }

  /**
   * `GET /v1/stats?scope=&scopes=` — the daemon's read-only operational
   * counters: a whole-read `store` block, one `byScope` row per resolved
   * scope, the bounded `bySourcePrefix` breakdown and `scopesQueried`.
   *
   * The scope projection is the one every other read uses: one concrete
   * scope, an explicit `scopeIds` subset, or — on an unpinned client with
   * neither — every scope the caller may read. `evidence` is every row, so
   * `evidence === evidenceActive + evidenceArchived + evidenceRetracted`.
   */
  async stats(options: StatsOptions = {}): Promise<StatsResult> {
    const params: Record<string, string | undefined> = {
      ...this.readScopeQuery(options.scopeId, options.scopeIds),
    };
    const payload = await this.request<unknown>("GET", `/v1/stats${queryString(params)}`);
    return unwrapOne<StatsResult>(payload, ["stats", "result"]);
  }

  // ---- tiers & backfills ----

  /**
   * `POST /v1/enrich` — start (or re-attach to) background LLM graph
   * enrichment for one scope. Returns the job id immediately; poll
   * `enrichStatus()` for progress.
   *
   * `dryRun: true` asks for the decision set and cost estimate without
   * mutating anything; `enrichPlan()` is the typed shorthand for that call.
   * The batching knobs (`chunksPerCall`, `maxBatchChars`,
   * `maxCrossDocPackChars`, `longDocumentTriggerChars`,
   * `packWindowedDocs`) tune one large-document pass, and
   * `includeSourcePrefixes` / `excludeSourcePrefixes` bound the run to a slice
   * of the scope. Every knob is optional, so omitting them all sends exactly
   * the body an older client sent.
   */
  async enrich(options: EnrichInput = {}): Promise<EnrichJobResponse> {
    const body = withoutUndefined({
      scopeId: this.writeScope(options.scopeId, "enrich"),
      concurrency: options.concurrency,
      chunksPerCall: options.chunksPerCall,
      mode: options.mode,
      maxChunks: options.maxChunks,
      extractBeliefs: options.extractBeliefs,
      sourceUri: options.sourceUri,
      sourceUris: options.sourceUris ? [...options.sourceUris] : undefined,
      profile: options.profile,
      retireAutoScaffolding: options.retireAutoScaffolding,
      detailPass: options.detailPass,
      dryRun: options.dryRun === true ? true : undefined,
      maxBatchChars: options.maxBatchChars,
      maxCrossDocPackChars: options.maxCrossDocPackChars,
      longDocumentTriggerChars: options.longDocumentTriggerChars,
      packWindowedDocs: options.packWindowedDocs,
      includeSourcePrefixes: sourcePrefixList(options.includeSourcePrefixes),
      excludeSourcePrefixes: sourcePrefixList(options.excludeSourcePrefixes),
      force: options.force,
    });
    const payload = await this.request<unknown>("POST", "/v1/enrich", body);
    return unwrapOne<EnrichJobResponse>(payload, ["enrich", "result"]);
  }

  /** `POST /v1/enrich { dryRun: true }` — the plan, never a mutation. */
  async enrichPlan(options: EnrichInput = {}): Promise<EnrichJobResponse> {
    return this.enrich({ ...options, dryRun: true });
  }

  /** `POST /v1/enrich` — the historical name of `enrich()`; same wire body. */
  async enrichScope(options: EnrichScopeOptions = {}): Promise<EnrichJobResponse> {
    // Keep the historical operation name in the local rejection message.
    this.writeScope(options.scopeId, "enrichScope");
    return this.enrich(options);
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
      scopeId: this.writeScope(options.scopeId, "reembedScope"),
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

  /**
   * `POST /v1/enrich/abort` — terminate the in-flight enrichment job of a
   * scope (or one explicitly named job). Idempotent on an idle daemon.
   */
  async abortEnrich(options: { scopeId?: string; jobId?: string } = {}): Promise<AbortJobResponse> {
    const body = withoutUndefined({
      scopeId: this.writeScope(options.scopeId, "abortEnrich"),
      jobId: options.jobId,
    });
    const payload = await this.request<unknown>("POST", "/v1/enrich/abort", body);
    return abortJobResponse(payload, {
      scopeId: this.writeScope(options.scopeId, "abortEnrich"),
      ...(options.jobId !== undefined ? { jobId: options.jobId } : {}),
    });
  }

  /**
   * `POST /v1/reembed/abort` — terminate the in-flight vector backfill of a
   * scope (or one explicitly named job). Idempotent on an idle daemon.
   */
  async abortReembed(
    options: { scopeId?: string; jobId?: string } = {},
  ): Promise<AbortJobResponse> {
    const body = withoutUndefined({
      scopeId: this.writeScope(options.scopeId, "abortReembed"),
      jobId: options.jobId,
    });
    const payload = await this.request<unknown>("POST", "/v1/reembed/abort", body);
    return abortJobResponse(payload, {
      scopeId: this.writeScope(options.scopeId, "abortReembed"),
      ...(options.jobId !== undefined ? { jobId: options.jobId } : {}),
    });
  }

  // ---- conflicts, entity timeline & TTL pruning ----

  /** `GET /v1/conflicts?scope=` — every open contradiction with both sides. */
  async listConflicts(scopeId?: string): Promise<ScopeConflictGroup[]> {
    const query = queryString({ scope: scopeId ?? this.defaultScopeId });
    const payload = await this.request<unknown>("GET", `/v1/conflicts${query}`);
    return unwrapList<ScopeConflictGroup>(payload, ["conflicts", "groups", "items", "result"]);
  }

  /**
   * `POST /v1/conflicts/resolve` — a signed curator act: `accept_winner`
   * retracts the loser and promotes the winner, `retract_both` withdraws both.
   *
   * `curatorToken` rides in `X-Curator-Token`: a daemon configured with a
   * curator token rejects a mismatch, and one that owns a curator keypair signs
   * the resolution with it. Either way the act never rides on the agent key.
   */
  async resolveConflict(
    input: Omit<ResolveConflictInput, "scopeId"> & { scopeId?: string },
    curatorToken?: string,
  ): Promise<ResolveConflictResult> {
    const body = withoutUndefined({
      scopeId: this.writeScope(input.scopeId, "resolveConflict"),
      claimKey: input.claimKey,
      action: input.action,
      winnerBeliefId: input.winnerBeliefId,
      reason: input.reason,
    });
    const headers =
      curatorToken !== undefined && curatorToken.length > 0
        ? { "X-Curator-Token": curatorToken }
        : undefined;
    const payload = await this.request<unknown>("POST", "/v1/conflicts/resolve", body, headers);
    return unwrapOne<ResolveConflictResult>(payload, ["conflict", "resolution", "result"]);
  }

  /**
   * `GET /v1/graph/entity/:id/timeline?scope=` — chronological, bi-temporal
   * events for one entity, resolved by id, canonical name or alias.
   */
  async entityTimeline(
    entityIdOrName: string,
    options: { scopeId?: string; includeRetracted?: boolean; limit?: number } = {},
  ): Promise<EntityTimelineResult> {
    const params: Record<string, string | number | boolean | undefined> = {
      scope: options.scopeId ?? this.defaultScopeId,
      includeRetracted: options.includeRetracted,
      limit: options.limit,
    };
    const payload = await this.request<unknown>(
      "GET",
      `/v1/graph/entity/${encodeURIComponent(entityIdOrName)}/timeline${queryString(params)}`,
    );
    return unwrapOne<EntityTimelineResult>(payload, ["timeline", "result"]);
  }

  /**
   * `POST /v1/prune` — expire records whose declared lifetime has elapsed.
   *
   * `dryRun` computes the report without mutating; `hardForget` retracts expired
   * evidence through `forget()` (a permanent tombstone) instead of the audited
   * `supersedeEvidence()` expiry.
   */
  async pruneExpired(
    options: Omit<PruneExpiredOptions, "scopeId"> & { scopeId?: string } = {},
  ): Promise<PruneExpiredReport> {
    const body = withoutUndefined({
      scopeId: this.writeScope(options.scopeId, "pruneExpired"),
      now: options.now,
      dryRun: options.dryRun,
      taskTtlMs: options.taskTtlMs,
      hardForget: options.hardForget,
      limit: options.limit,
    });
    const payload = await this.request<unknown>("POST", "/v1/prune", body);
    return unwrapOne<PruneExpiredReport>(payload, ["prune", "report", "result"]);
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
      ontology: input.ontology,
      resolution_policies: input.resolutionPolicies,
      resolution_registers: input.resolutionRegisters,
    });
    const payload = await this.request<unknown>("POST", "/v1/scopes", body);
    return unwrapOne<ScopeRecord>(payload, ["scope", "result"]);
  }

  /**
   * `PATCH /v1/scopes/:id` — patch one scope.
   *
   * `ontology: null` is forwarded verbatim so it removes the schema, while an
   * absent field keeps the current one.
   */
  async updateScope(
    scopeId: string,
    patch: UpdateScopeInput,
    _signer?: PrincipalKeypair,
  ): Promise<ScopeRecord> {
    const body = withoutUndefined({
      name: patch.name,
      min_distinct_principals: patch.minDistinctPrincipals,
      min_distinct_evidence_roots: patch.minDistinctEvidenceRoots,
      require_human_approval: patch.requireHumanApproval,
      allowed_models: patch.allowedModels,
      allowed_endpoints: patch.allowedEndpoints,
      ontology: patch.ontology,
      resolution_policies: patch.resolutionPolicies,
      resolution_registers: patch.resolutionRegisters,
    });
    const payload = await this.request<unknown>(
      "PATCH",
      `/v1/scopes/${encodeURIComponent(scopeId)}`,
      body,
    );
    return unwrapOne<ScopeRecord>(payload, ["scope", "result"]);
  }

  // ---- watches ----

  async createWatch(input: WatchInput, _signer?: PrincipalKeypair): Promise<WatchRecord> {
    const body = withoutUndefined({
      scope: this.writeScope(input.scopeId, "createWatch"),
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
      scope: this.writeScope(input.scopeId, "createWorkOrder"),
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

  private workOrderGenerationArg(
    signerOrGeneration?: PrincipalKeypair | number,
    generation?: number,
  ): number | undefined {
    return typeof signerOrGeneration === "number"
      ? generation ?? signerOrGeneration
      : generation;
  }

  async releaseWorkOrder(
    workOrderId: string,
    signerOrGeneration?: PrincipalKeypair | number,
    generation?: number,
  ): Promise<WorkOrder> {
    const body = withoutUndefined({
      action: "release",
      scope: this.defaultScopeId,
      work_order_id: workOrderId,
      generation: this.workOrderGenerationArg(signerOrGeneration, generation),
    });
    const payload = await this.request<unknown>("POST", "/v1/work", body);
    return unwrapOne<WorkOrder>(payload, ["workOrder", "work_order", "result"]);
  }

  async cancelWorkOrder(
    workOrderId: string,
    signerOrGeneration?: PrincipalKeypair | number,
    generation?: number,
  ): Promise<WorkOrder> {
    const body = withoutUndefined({
      action: "cancel",
      scope: this.defaultScopeId,
      work_order_id: workOrderId,
      generation: this.workOrderGenerationArg(signerOrGeneration, generation),
    });
    const payload = await this.request<unknown>("POST", "/v1/work", body);
    return unwrapOne<WorkOrder>(payload, ["workOrder", "work_order", "result"]);
  }

  async failWorkOrder(
    workOrderId: string,
    code: string,
    retryable: boolean,
    signerOrGeneration?: PrincipalKeypair | number,
    generation?: number,
  ): Promise<WorkOrder> {
    const body = withoutUndefined({
      action: "fail",
      scope: this.defaultScopeId,
      work_order_id: workOrderId,
      code,
      retryable,
      generation: this.workOrderGenerationArg(signerOrGeneration, generation),
    });
    const payload = await this.request<unknown>("POST", "/v1/work", body);
    return unwrapOne<WorkOrder>(payload, ["workOrder", "work_order", "result"]);
  }

  async submitWorkOrder(
    workOrderId: string,
    result: Record<string, unknown> = {},
    signerOrGeneration?: PrincipalKeypair | number,
    generation?: number,
  ): Promise<WorkOrder> {
    const body = withoutUndefined({
      action: "submit",
      scope: this.defaultScopeId,
      work_order_id: workOrderId,
      result,
      generation: this.workOrderGenerationArg(signerOrGeneration, generation),
    });
    const payload = await this.request<unknown>("POST", "/v1/work", body);
    return unwrapOne<WorkOrder>(payload, ["workOrder", "work_order", "result"]);
  }

  // ---- webhooks (admin surface) ----

  /** `GET /v1/webhooks?scope=` — configured webhook subscriptions. */
  async listWebhooks(scopeId?: string): Promise<WebhookRecord[]> {
    const query = queryString({ scope: scopeId ?? this.defaultScopeId });
    const payload = await this.request<unknown>("GET", `/v1/webhooks${query}`);
    return unwrapList<WebhookRecord>(payload, ["webhooks", "items", "result"]);
  }

  /** `POST /v1/webhooks` — subscribe an endpoint to watch/conflict/sync events. */
  async createWebhook(input: CreateWebhookInput): Promise<WebhookRecord> {
    const body = withoutUndefined({
      scopeId: this.writeScope(input.scopeId, "createWebhook"),
      url: input.url,
      name: input.name,
      events: input.events ? [...input.events] : undefined,
      secret: input.secret,
      enabled: input.enabled,
    });
    const payload = await this.request<unknown>("POST", "/v1/webhooks", body);
    return unwrapOne<WebhookRecord>(payload, ["webhook", "result"]);
  }

  /** `PATCH /v1/webhooks/:id` — change the endpoint, events, secret or state. */
  async updateWebhook(id: string, patch: UpdateWebhookInput): Promise<WebhookRecord> {
    // `secret: null` is forwarded verbatim so it clears the stored secret,
    // while an absent field leaves it untouched.
    const body = withoutUndefined({
      name: patch.name,
      url: patch.url,
      events: patch.events ? [...patch.events] : undefined,
      secret: patch.secret,
      enabled: patch.enabled,
    });
    const payload = await this.request<unknown>(
      "PATCH",
      `/v1/webhooks/${encodeURIComponent(id)}`,
      body,
    );
    return unwrapOne<WebhookRecord>(payload, ["webhook", "result"]);
  }

  /** `DELETE /v1/webhooks/:id` — remove one subscription. */
  async deleteWebhook(id: string): Promise<{ deleted: boolean; id: string }> {
    const payload = await this.request<unknown>(
      "DELETE",
      `/v1/webhooks/${encodeURIComponent(id)}`,
    );
    const obj = asObject(payload);
    return { deleted: obj !== undefined && obj.deleted !== false, id };
  }

  /** `POST /v1/webhooks/:id/test` — one live delivery attempt. */
  async testWebhook(id: string): Promise<Record<string, unknown>> {
    const payload = await this.request<unknown>(
      "POST",
      `/v1/webhooks/${encodeURIComponent(id)}/test`,
      {},
    );
    return unwrapOne<Record<string, unknown>>(payload, ["test", "result"]);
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
      scopeId: this.writeScope(input.scopeId, "connectGithubSource"),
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

  // ---- multi-forge git sources (admin surface) ----

  /** `POST /v1/sources/git/verify` — test vendor + optional `baseUrl` + `token`. */
  async verifyGitSource(input: GitVerifyInput): Promise<GitVerifyResult> {
    const body = withoutUndefined({
      vendor: input.vendor,
      token: input.token,
      baseUrl: input.baseUrl,
    });
    const payload = await this.request<unknown>("POST", "/v1/sources/git/verify", body);
    return unwrapOne<GitVerifyResult>(payload, ["verify", "result"]);
  }

  /** `POST /v1/sources/git/browse` — repositories the token can reach. */
  async browseGitRepos(input: GitBrowseInput): Promise<GitBrowseResult> {
    const body = withoutUndefined({
      vendor: input.vendor,
      token: input.token,
      baseUrl: input.baseUrl,
      page: input.page,
    });
    const payload = await this.request<unknown>("POST", "/v1/sources/git/browse", body);
    const result: GitBrowseResult = {
      vendor: input.vendor,
      repos: unwrapList<GitRepoRef>(payload, ["repos", "repositories", "items", "result"]),
    };
    const meta = asObject(payload);
    if (meta !== undefined) {
      if (typeof meta.page === "number") result.page = meta.page;
      if (typeof meta.hasMore === "boolean") result.hasMore = meta.hasMore;
    }
    return result;
  }

  /** `GET /v1/sources/git?scope=&vendor=` — configured repository connections. */
  async listGitSources(
    options: { scopeId?: string; vendor?: GitForgeVendor } = {},
  ): Promise<GitSourceRecord[]> {
    const params: Record<string, string | undefined> = {
      scope: options.scopeId ?? this.defaultScopeId,
      vendor: options.vendor,
    };
    const payload = await this.request<unknown>("GET", `/v1/sources/git${queryString(params)}`);
    return unwrapList<GitSourceRecord>(payload, ["connections", "sources", "items", "result"]);
  }

  /** `POST /v1/sources/git` — connect a repository for auto-ingest. */
  async connectGitSource(input: ConnectGitSourceInput): Promise<GitSourceRecord> {
    const body = withoutUndefined({
      scopeId: this.writeScope(input.scopeId, "connectGitSource"),
      name: input.name,
      repoUrl: input.repoUrl,
      vendor: input.vendor,
      baseUrl: input.baseUrl,
      branch: input.branch,
      globs: input.globs,
      token: input.token,
      autoSyncMinutes: input.autoSyncMinutes,
      wikiEnabled: input.wikiEnabled,
      allowLocalRepo: input.allowLocalRepo,
    });
    const payload = await this.request<unknown>("POST", "/v1/sources/git", body);
    return unwrapOne<GitSourceRecord>(payload, ["connection", "source", "result"]);
  }

  /** `PATCH /v1/sources/git/:id` — update branch/globs/token/interval/wiki. */
  async updateGitSource(id: string, patch: UpdateGitSourceInput): Promise<GitSourceRecord> {
    const body = withoutUndefined({
      name: patch.name,
      branch: patch.branch,
      globs: patch.globs,
      token: patch.token,
      autoSyncMinutes: patch.autoSyncMinutes,
      baseUrl: patch.baseUrl,
      wikiEnabled: patch.wikiEnabled,
    });
    const payload = await this.request<unknown>(
      "PATCH",
      `/v1/sources/git/${encodeURIComponent(id)}`,
      body,
    );
    return unwrapOne<GitSourceRecord>(payload, ["connection", "source", "result"]);
  }

  /** `POST /v1/sources/git/:id/sync` — run one incremental sync now. */
  async syncGitSource(id: string): Promise<GitSourceSyncResponse> {
    const payload = await this.request<unknown>(
      "POST",
      `/v1/sources/git/${encodeURIComponent(id)}/sync`,
      {},
    );
    return unwrapOne<GitSourceSyncResponse>(payload, ["result", "sync", "connection"]);
  }

  /** `POST /v1/sources/git/:id/abort` — abort an in-flight sync and unlock. */
  async abortGitSource(id: string): Promise<GitSourceAbortResponse> {
    const payload = await this.request<unknown>(
      "POST",
      `/v1/sources/git/${encodeURIComponent(id)}/abort`,
      {},
    );
    const fields = abortFields(payload);
    return {
      aborted: fields.aborted,
      connectionId: typeof fields.recordId === "string" ? fields.recordId : id,
      ...(typeof fields.status === "string" ? { status: fields.status as GitSourceStatus } : {}),
      ...(typeof fields.message === "string" ? { message: fields.message } : {}),
    };
  }

  /** `DELETE /v1/sources/git/:id?purgeDocuments=true` — remove a connection. */
  async deleteGitSource(
    id: string,
    options: { purgeDocuments?: boolean } = {},
  ): Promise<DeleteSourceResponse> {
    const query = options.purgeDocuments ? queryString({ purgeDocuments: true }) : "";
    const payload = await this.request<unknown>(
      "DELETE",
      `/v1/sources/git/${encodeURIComponent(id)}${query}`,
    );
    return deleteResponse(payload);
  }

  // ---- connector plugins (admin surface) ----

  /** `GET /v1/connectors` — available plugins and their config schemas. */
  async listConnectors(): Promise<ConnectorPluginDescriptor[]> {
    const payload = await this.request<unknown>("GET", "/v1/connectors");
    return unwrapList<ConnectorPluginDescriptor>(payload, [
      "connectors",
      "plugins",
      "items",
      "result",
    ]);
  }

  /** `POST /v1/connectors/:pluginId/verify` — one cheap authenticated read. */
  async verifyConnector(
    pluginId: string,
    input: ConnectorVerifyInput,
  ): Promise<ConnectorVerifyResult> {
    const body = withoutUndefined({ config: input.config, secrets: input.secrets });
    const payload = await this.request<unknown>(
      "POST",
      `/v1/connectors/${encodeURIComponent(pluginId)}/verify`,
      body,
    );
    return unwrapOne<ConnectorVerifyResult>(payload, ["verify", "result"]);
  }

  /** `GET /v1/sources/connectors?scope=&pluginId=` — configured connector sources. */
  async listConnectorSources(
    options: { scopeId?: string; pluginId?: string } = {},
  ): Promise<ConnectorSourceRecord[]> {
    const params: Record<string, string | undefined> = {
      scope: options.scopeId ?? this.defaultScopeId,
      pluginId: options.pluginId,
    };
    const payload = await this.request<unknown>(
      "GET",
      `/v1/sources/connectors${queryString(params)}`,
    );
    return unwrapList<ConnectorSourceRecord>(payload, ["sources", "connections", "items", "result"]);
  }

  /** `POST /v1/sources/connectors` — create a configured connector source. */
  async connectConnectorSource(input: CreateConnectorSourceInput): Promise<ConnectorSourceRecord> {
    const body = withoutUndefined({
      scopeId: this.writeScope(input.scopeId, "connectConnectorSource"),
      pluginId: input.pluginId,
      name: input.name,
      config: input.config,
      secrets: input.secrets,
      autoSyncMinutes: input.autoSyncMinutes,
    });
    const payload = await this.request<unknown>("POST", "/v1/sources/connectors", body);
    return unwrapOne<ConnectorSourceRecord>(payload, ["source", "connection", "result"]);
  }

  /** `PATCH /v1/sources/connectors/:id` — update name/config/secrets/interval. */
  async updateConnectorSource(
    id: string,
    patch: UpdateConnectorSourceInput,
  ): Promise<ConnectorSourceRecord> {
    const body = withoutUndefined({
      name: patch.name,
      config: patch.config,
      secrets: patch.secrets,
      autoSyncMinutes: patch.autoSyncMinutes,
    });
    const payload = await this.request<unknown>(
      "PATCH",
      `/v1/sources/connectors/${encodeURIComponent(id)}`,
      body,
    );
    return unwrapOne<ConnectorSourceRecord>(payload, ["source", "connection", "result"]);
  }

  /** `POST /v1/sources/connectors/:id/sync` — run one delta sync now. */
  async syncConnectorSource(id: string): Promise<ConnectorSourceSyncResponse> {
    const payload = await this.request<unknown>(
      "POST",
      `/v1/sources/connectors/${encodeURIComponent(id)}/sync`,
      {},
    );
    return unwrapOne<ConnectorSourceSyncResponse>(payload, ["result", "sync"]);
  }

  /** `POST /v1/sources/connectors/:id/abort` — abort an in-flight sync and unlock. */
  async abortConnectorSource(id: string): Promise<ConnectorSourceAbortResponse> {
    const payload = await this.request<unknown>(
      "POST",
      `/v1/sources/connectors/${encodeURIComponent(id)}/abort`,
      {},
    );
    const fields = abortFields(payload);
    return {
      aborted: fields.aborted,
      sourceId: typeof fields.recordId === "string" ? fields.recordId : id,
      ...(typeof fields.status === "string"
        ? { status: fields.status as ConnectorSourceAbortResponse["status"] }
        : {}),
      ...(typeof fields.message === "string" ? { message: fields.message } : {}),
    };
  }

  /** `DELETE /v1/sources/connectors/:id?purgeDocuments=true` — remove a source. */
  async deleteConnectorSource(
    id: string,
    options: { purgeDocuments?: boolean } = {},
  ): Promise<DeleteSourceResponse> {
    const query = options.purgeDocuments ? queryString({ purgeDocuments: true }) : "";
    const payload = await this.request<unknown>(
      "DELETE",
      `/v1/sources/connectors/${encodeURIComponent(id)}${query}`,
    );
    return deleteResponse(payload);
  }

  // ---- knowledge pages & skill compiler ----

  /** `GET /v1/pages?scope=` — every live knowledge page in a scope. */
  async listPages(scopeId?: string): Promise<KnowledgePage[]> {
    const query = queryString({ scope: scopeId ?? this.defaultScopeId });
    const payload = await this.request<unknown>("GET", `/v1/pages${query}`);
    return unwrapList<KnowledgePage>(payload, ["pages", "items", "result"]);
  }

  /** `POST /v1/pages` — create one page and return its rendered Markdown. */
  async createPage(input: CreatePageInput): Promise<{ page: KnowledgePage; markdown: string }> {
    const body = withoutUndefined({
      scopeId: this.writeScope(input.scopeId, "createPage"),
      slug: input.slug,
      title: input.title,
      sections: input.sections,
    });
    const payload = await this.request<unknown>("POST", "/v1/pages", body);
    return pageEnvelope(payload);
  }

  /** `GET /v1/pages/:slug?scope=` — load one page and its rendered Markdown. */
  async getPage(
    slug: string,
    scopeId?: string,
  ): Promise<{ page: KnowledgePage; markdown: string }> {
    const query = queryString({ scope: scopeId ?? this.defaultScopeId });
    const payload = await this.request<unknown>(
      "GET",
      `/v1/pages/${encodeURIComponent(slug)}${query}`,
    );
    return pageEnvelope(payload);
  }

  /** `PATCH /v1/pages/:slug` — apply structured delta ops and return the new page. */
  async patchPage(
    slug: string,
    input: PagePatchInput,
  ): Promise<{ page: KnowledgePage; markdown: string }> {
    const body = withoutUndefined({
      scopeId: this.writeScope(input.scopeId, "patchPage"),
      ops: input.ops,
      reason: input.reason,
    });
    const payload = await this.request<unknown>(
      "PATCH",
      `/v1/pages/${encodeURIComponent(slug)}`,
      body,
    );
    return pageEnvelope(payload);
  }

  /** `GET /v1/pages/:slug/freshness?scope=` — stale sections, never a page read. */
  async pageFreshness(slug: string, scopeId?: string): Promise<KnowledgePageFreshness> {
    const query = queryString({ scope: scopeId ?? this.defaultScopeId });
    const payload = await this.request<unknown>(
      "GET",
      `/v1/pages/${encodeURIComponent(slug)}/freshness${query}`,
    );
    return unwrapOne<KnowledgePageFreshness>(payload, ["freshness", "result"]);
  }

  // ---- maintained questions (Spec 27 §92) ----

  /** `POST /v1/pages` with a question definition — resolves `{ revision }`. */
  async defineQuestion(
    def: QuestionDefinition,
    _signer?: PrincipalKeypair,
  ): Promise<{ revision: string }> {
    const scopeId = this.writeScope(def.scopeId, "defineQuestion");
    const body = {
      scopeId,
      question: { ...def, scopeId },
    };
    const payload = await this.questionRequest("defineQuestion", () =>
      this.request<unknown>("POST", "/v1/pages", body),
    );
    return parseQuestionDefinePayload(payload, "defineQuestion");
  }

  /** `GET /v1/pages/:slug?scope=` — read the current revisioned question view. */
  async readQuestion(scopeId: string, slug: string): Promise<QuestionView> {
    const query = queryString({ scope: scopeId ?? this.defaultScopeId });
    const payload = await this.questionRequest("readQuestion", () =>
      this.request<unknown>(
        "GET",
        `/v1/pages/${encodeURIComponent(slug)}${query}`,
      ),
    );
    return parseQuestionViewPayload(payload, "readQuestion");
  }

  /** `GET /v1/pages/:slug/preview?scope=` — preview changed keys with zero writes. */
  async previewQuestion(scopeId: string, slug: string): Promise<QuestionPreview> {
    const query = queryString({ scope: scopeId ?? this.defaultScopeId });
    const payload = await this.questionRequest("previewQuestion", () =>
      this.request<unknown>(
        "GET",
        `/v1/pages/${encodeURIComponent(slug)}/preview${query}`,
      ),
    );
    return parseQuestionPreviewPayload(payload, "previewQuestion");
  }

  /** `POST /v1/pages/:slug/refresh` — guarded refresh against `expectedRevision`. */
  async refreshQuestion(
    scopeId: string,
    slug: string,
    expectedRevision: string,
    _signer?: PrincipalKeypair,
  ): Promise<QuestionView> {
    const body = {
      scopeId: this.writeScope(scopeId, "refreshQuestion"),
      expectedRevision,
    };
    const payload = await this.questionRequest("refreshQuestion", () =>
      this.request<unknown>(
        "POST",
        `/v1/pages/${encodeURIComponent(slug)}/refresh`,
        body,
      ),
    );
    return parseQuestionViewPayload(payload, "refreshQuestion");
  }

  // ---- continuous-learning profile, events and promotion (Spec 28 §3A) ----

  /** Preview (`dryRun`) or apply one scope learning profile through Core compare-and-set. */
  async configureLearning(
    scopeId: string,
    profile: LearningProfile,
    options: ConfigureLearningOptions = {},
  ): Promise<ConfigureLearningResult> {
    const scope = this.writeScope(scopeId, "configureLearning");
    const opts = normalizeConfigureLearningOptions(options);
    const normalizedProfile = normalizeLearningProfile(profile);
    const body = withoutUndefined({
      learning_profile: normalizedProfile,
      ...(opts.dryRun === true ? { dry_run: true } : {}),
      ...(opts.expectedRevision !== undefined
        ? { expected_revision: opts.expectedRevision }
        : {}),
    });
    let payload: unknown;
    try {
      payload = await this.request<unknown>(
        "PATCH",
        `/v1/scopes/${encodeURIComponent(scope)}`,
        body,
      );
    } catch (error) {
      if (
        error instanceof CortexHttpError &&
        (error.status === 404 ||
          error.status === 405 ||
          error.status === 501 ||
          (error.status === 400 && (error.detail ?? "").includes("learning_profile")))
      ) {
        throw learningUnsupported("configureLearning", {
          status: error.status,
          code: error.code,
          path: error.path,
        });
      }
      throw error;
    }
    return parseConfigureLearningPayload(payload, "configureLearning", opts.dryRun === true);
  }

  /** Append one bounded final-turn batch to the staged learning event stream. */
  async appendLearningEvents(input: LearningBatch): Promise<LearningAppendResult> {
    const normalized = normalizeLearningBatch(input);
    const scope = this.writeScope(normalized.scopeId, "appendLearningEvents");
    const body = learningRequestBody({ ...normalized, scopeId: scope });
    let payload: unknown;
    try {
      payload = await this.request<unknown>("POST", "/v1/continuity/events", body);
    } catch (error) {
      if (
        error instanceof CortexHttpError &&
        (error.status === 404 || error.status === 405 || error.status === 501)
      ) {
        throw learningUnsupported("appendLearningEvents", {
          status: error.status,
          code: error.code,
          path: error.path,
        });
      }
      throw error;
    }
    return parseAppendLearningPayload(payload);
  }

  /** Explicitly promote one staged learning event to evidence and work intent. */
  async promoteLearningEvent(input: LearningPromotionInput): Promise<LearningPromotionResult> {
    const normalized = normalizeLearningPromotion(input);
    const scope = this.writeScope(normalized.scopeId, "promoteLearningEvent");
    const body = learningPromoteBody({ ...normalized, scopeId: scope });
    let payload: unknown;
    try {
      payload = await this.request<unknown>("POST", "/v1/continuity/promote", body);
    } catch (error) {
      if (
        error instanceof CortexHttpError &&
        (error.status === 404 || error.status === 405 || error.status === 501)
      ) {
        throw learningUnsupported("promoteLearningEvent", {
          status: error.status,
          code: error.code,
          path: error.path,
        });
      }
      throw error;
    }
    return parsePromoteLearningPayload(payload);
  }

  /** `GET /v1/skills/compile?...` — compile the scope graph into a `SKILL.md` artifact. */
  async compileSkill(options: CompileSkillRequest): Promise<CompiledSkillArtifact> {
    // `claimKeys` is emitted as repeated `claimKey=<k>` entries, matching the
    // daemon's `getAll("claimKey")` parser; `standings` stays comma-separated
    // and `compiledAt` is explicit for deterministic compiles.
    const search = new URLSearchParams();
    search.set("scope", options.scopeId ?? this.defaultScopeId);
    if (options.name !== undefined) search.set("name", options.name);
    if (options.description !== undefined) search.set("description", options.description);
    if (options.version !== undefined) search.set("version", options.version);
    if (options.category !== undefined) search.set("category", options.category);
    for (const claimKey of options.claimKeys ?? []) {
      if (claimKey.length > 0) search.append("claimKey", claimKey);
    }
    if (options.standings !== undefined && options.standings.length > 0) {
      search.set("standings", options.standings.join(","));
    }
    if (options.maxBeliefs !== undefined) search.set("maxBeliefs", String(options.maxBeliefs));
    if (options.includeContested !== undefined) {
      search.set("includeContested", String(options.includeContested));
    }
    const compiledAt = options.compiledAt ?? options.now;
    if (compiledAt !== undefined) search.set("compiledAt", String(compiledAt));
    const encoded = search.toString();
    const payload = await this.request<unknown>(
      "GET",
      `/v1/skills/compile${encoded ? `?${encoded}` : ""}`,
    );
    return unwrapOne<CompiledSkillArtifact>(payload, ["artifact", "skill", "result"]);
  }

  // ---- impact preview, governed submit and first-read freshness ----

  async previewImpact(input: ImpactPreviewRequest): Promise<ImpactPreview> {
    const scope = input.scopeId ?? input.scope ?? this.defaultScopeId;
    const query = queryString({ scope });
    const body = withoutUndefined({ ...input, scope });
    const payload = await this.request<unknown>("POST", `/v1/impact/preview${query}`, body);
    return unwrapOne<ImpactPreview>(payload, ["preview"]);
  }

  async confirmImpact(input: ImpactConfirmRequest): Promise<ImpactConfirmResult> {
    const scope = input.scopeId ?? input.scope ?? input.preview?.scopeId ?? this.defaultScopeId;
    const query = queryString({ scope });
    const body = withoutUndefined({ ...input, scope });
    const payload = await this.request<Record<string, unknown>>(
      "POST",
      `/v1/impact/confirm${query}`,
      body,
    );
    return {
      ...payload,
      ok: true,
      wrote: true,
      statusKey: "status.submitted",
      previewId:
        typeof payload["previewId"] === "string"
          ? payload["previewId"]
          : (input.previewId ?? input.preview?.previewId ?? ""),
      preview: (payload["preview"] ?? input.preview ?? payload) as ImpactPreview,
      session: payload["session"],
      commitResult: payload["commitResult"] ?? payload,
    } as unknown as ImpactConfirmResult;
  }

  async cancelImpactPreview(
    input: ImpactCancelRequest | string,
    actorId?: string,
  ): Promise<ImpactCancelResult> {
    const requestBody: Record<string, unknown> =
      typeof input === "string" ? { previewId: input } : { ...input };
    if (actorId !== undefined) requestBody["actorId"] = actorId;
    const scope =
      typeof input === "string"
        ? undefined
        : (input.scopeId ?? input.scope ?? input.preview?.scopeId);
    const query = queryString({ scope });
    const payload = await this.request<Record<string, unknown>>(
      "POST",
      `/v1/impact/cancel${query}`,
      withoutUndefined(requestBody),
    );
    return {
      ...payload,
      ok: payload["ok"] !== false,
      wrote: false,
      statusKey:
        typeof payload["statusKey"] === "string" ? payload["statusKey"] : "status.cancelled",
    } as unknown as ImpactCancelResult;
  }

  async firstReadImpact(input: ImpactFirstReadInput): Promise<ImpactFirstReadResult> {
    const scope = input.scopeId ?? input.scope ?? this.defaultScopeId;
    const query = queryString({ scope });
    const body = withoutUndefined({ ...input, scope });
    const payload = await this.request<unknown>("POST", `/v1/impact/first-read${query}`, body);
    return unwrapOne<ImpactFirstReadResult>(payload, ["firstRead"]);
  }

  // ---- quote-based decision authoring ----

  async authorDecision(
    input: AuthorDecisionInput,
    _signer?: PrincipalKeypair,
    _approver?: PrincipalKeypair,
  ): Promise<AuthorDecisionResult> {
    const scope = this.writeScope(input.scopeId, "authorDecision");
    const body = withoutUndefined({
      scope,
      scope_id: scope,
      role: input.role,
      subject: input.subject,
      setting: input.setting,
      value: input.value,
      unit: input.unit,
      target_reference: input.targetReference,
      evidence_id: input.evidenceId ?? input.evidence,
      quote: input.quote,
      valid_from: input.validFrom,
      valid_until: input.validUntil,
      reference: input.reference,
      belief_id: input.beliefId,
      kind: input.kind,
      metadata: input.metadata,
      builder_model: input.builderModel,
      builder_endpoint: input.builderEndpoint,
      approve: input.approve,
      approver_id: input.approverId,
    });
    const payload = await this.request<unknown>("POST", "/v1/decisions/author", body);
    return payload as AuthorDecisionResult;
  }

  async revokeDecision(
    input: RevokeDecisionInput,
    _signer?: PrincipalKeypair,
    _approver?: PrincipalKeypair,
  ): Promise<RevokeDecisionResult> {
    const scope = this.writeScope(input.scopeId, "revokeDecision");
    const body = withoutUndefined({
      scope,
      scope_id: scope,
      grant_belief_id: input.grantBeliefId ?? input.targetGrantId,
      target_grant_id: input.targetGrantId,
      target_reference: input.targetReference ?? input.grantReference,
      subject: input.subject,
      setting: input.setting,
      evidence_id: input.evidenceId ?? input.evidence,
      quote: input.quote,
      valid_from: input.validFrom,
      valid_until: input.validUntil,
      reference: input.reference,
      belief_id: input.beliefId,
      metadata: input.metadata,
      kind: input.kind,
      approve: input.approve,
      approver_id: input.approverId,
    });
    const payload = await this.request<unknown>("POST", "/v1/decisions/revoke", body);
    return payload as RevokeDecisionResult;
  }

  // ---- integrity ----

  /**
   * `GET /v1/audit/deletion-certificate/:tombstoneId` — a signed, content-free
   * receipt for one deletion, plus its auditor-ready Markdown rendering.
   */
  async issueDeletionCertificate(
    tombstoneId: string,
  ): Promise<{ certificate: SignedDeletionCertificate; markdown: string }> {
    const payload = await this.request<unknown>(
      "GET",
      `/v1/audit/deletion-certificate/${encodeURIComponent(tombstoneId)}`,
    );
    return deletionCertificateEnvelope(payload);
  }

  /**
   * `POST /v1/audit/deletion-certificate/verify` — pure offline verification.
   *
   * `expectedPublicKeyPem` pins the issuer key out of band; a certificate signed
   * by any other key is rejected.
   */
  async verifyDeletionCertificate(
    certificate: SignedDeletionCertificate,
    expectedPublicKeyPem?: string,
  ): Promise<{ valid: boolean; issues: string[] }> {
    const body = withoutUndefined({ certificate, expectedPublicKeyPem });
    const payload = await this.request<unknown>(
      "POST",
      "/v1/audit/deletion-certificate/verify",
      body,
    );
    return certificateVerification(payload);
  }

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

  // ---- scope resolution ----

  /**
   * Resolve a write target: strictly one concrete scope, defaulting to the
   * pinned scope (or `scope:private`). `"*"` is a read wildcard, never a write
   * target, and is rejected locally before any request is sent.
   */
  private writeScope(scopeId: string | undefined, operation: string): string {
    const resolved = scopeId ?? this.defaultWriteScopeId;
    if (typeof resolved !== "string") {
      throw new CortexError(
        "invalid_request",
        `${operation}() targets exactly one concrete scope; pass a single scope id`,
      );
    }
    if (resolved.trim() === ALL_SCOPES_WILDCARD) {
      throw new CortexError(
        "invalid_request",
        `${operation}() is a write and cannot target scope "*"`,
        { scopeId: resolved },
      );
    }
    return resolved;
  }

  /**
   * Encode a multi-scope read target as a query string (`cortex/multi-scope@1`
   * R1): `?scope=*` for a wildcard, `?scopes=a,b` for an explicit list,
   * `?scope=<id>` for an explicit or pinned concrete scope, and no scope
   * parameter at all for an unpinned default so the daemon clips the request to
   * every authorized scope.
   */
  private readScopeQuery(
    scope: string | undefined,
    scopeIds: readonly string[] | "*" | undefined,
  ): { scope?: string; scopes?: string } {
    const resolved = resolveReadScopes(scope, scopeIds, this.pinnedScopeId);
    if (scopeIds !== undefined) {
      if (resolved.kind === "wildcard") return { scope: ALL_SCOPES_WILDCARD };
      if (resolved.kind === "multi") return { scopes: resolved.scopeIds.join(",") };
      return { scope: resolved.scopeId };
    }
    if (scope !== undefined) {
      return { scope: scope === ALL_SCOPES_WILDCARD ? ALL_SCOPES_WILDCARD : scope };
    }
    if (this.pinnedScopeId !== undefined) return { scope: this.pinnedScopeId };
    return {};
  }

  /**
   * Encode a recall target in the JSON body: an explicit `scopeIds` is sent as
   * `scopeIds` (never alongside `scope`), an explicit or pinned concrete scope
   * as `scope`, and an unpinned default omits both so the daemon runs the full
   * authorized-scope recall.
   */
  private recallScopeFields(
    request: RecallInput,
  ): { scope?: string; scopeIds?: readonly string[] | "*" } {
    const resolved = resolveReadScopes(request.scopeId, request.scopeIds, this.pinnedScopeId);
    if (request.scopeIds !== undefined) {
      return {
        scopeIds: resolved.kind === "multi" ? resolved.scopeIds : ALL_SCOPES_WILDCARD,
      };
    }
    if (request.scopeId !== undefined) return { scope: request.scopeId };
    if (this.pinnedScopeId !== undefined) return { scope: this.pinnedScopeId };
    return {};
  }

  /**
   * The `scopeId` label for a response that omits it: the concrete scope for an
   * explicit/pinned single-scope read, and `"*"` for a wildcard, explicit list
   * or unpinned default (which the daemon serves as a multi-scope projection).
   */
  private readScopeLabel(
    scope: string | undefined,
    scopeIds: readonly string[] | "*" | undefined,
  ): string {
    const resolved = resolveReadScopes(scope, scopeIds, this.pinnedScopeId);
    return resolved.kind === "single" ? resolved.scopeId : ALL_SCOPES_WILDCARD;
  }

  /**
   * Run one maintained-question request. A responder without the extension
   * (missing route or a legacy page-shaped answer) becomes explicit typed
   * `question.unsupported`; genuine question errors keep their server code.
   */
  private async questionRequest<T>(operation: string, run: () => Promise<T>): Promise<T> {
    try {
      return await run();
    } catch (error) {
      if (error instanceof CortexHttpError) {
        let detailCode: string | undefined;
        if (typeof error.detail === "string" && error.detail.length > 0) {
          try {
            const parsed = JSON.parse(error.detail) as { code?: unknown };
            if (typeof parsed.code === "string" && parsed.code.length > 0) {
              detailCode = parsed.code;
            }
          } catch {
            /* keep the generic transport code */
          }
        }
        const code = error.code.startsWith("question.")
          ? error.code
          : detailCode ?? error.code;
        if (
          operation === "readQuestion" &&
          error.status === 404 &&
          (code === "page.not_found" || code === "question.not_found")
        ) {
          throw new CortexError("question.not_found", "learning question was not found", {
            operation,
            status: error.status,
          });
        }
        if (
          (error.status === 404 || error.status === 405 || error.status === 501) &&
          !code.startsWith("question.")
        ) {
          throw questionUnsupported(operation, {
            status: error.status,
            code,
            path: error.path,
          });
        }
        if (operation === "defineQuestion" && error.status === 400 && code.startsWith("page.")) {
          throw questionUnsupported(operation, {
            status: error.status,
            code,
            path: error.path,
          });
        }
        if (code.startsWith("question.") && code !== error.code) {
          throw new CortexHttpError(error.message, {
            code,
            method: error.method,
            path: error.path,
            status: error.status,
            detail: error.detail,
            retryable: error.retryable,
          });
        }
      }
      throw error;
    }
  }

  // ---- transport ----

  private async request<T>(
    method: string,
    path: string,
    body?: Record<string, unknown> | FormData,
    extraHeaders?: Record<string, string>,
    signal?: AbortSignal,
  ): Promise<T> {
    if (body !== undefined && !isFormData(body)) {
      assertNoFunctionRemoteOptions(body as Record<string, unknown>);
    }
    const abortedError = (): CortexHttpError =>
      new CortexHttpError(`Cortex ${method} ${path} was aborted`, {
        code: "aborted",
        method,
        path,
        retryable: false,
      });
    const timeoutError = (): CortexHttpError =>
      new CortexHttpError(`Cortex ${method} ${path} timed out after ${this.timeoutMs}ms`, {
        code: "timeout",
        method,
        path,
        retryable: false,
      });
    const deadlineAt = Date.now() + this.timeoutMs;
    let lastError: CortexHttpError | undefined;
    for (let attempt = 0; attempt <= this.maxRetries; attempt += 1) {
      if (signal?.aborted) throw abortedError();
      if (attempt > 0) {
        const backoff = this.retryBaseDelayMs * 2 ** (attempt - 1);
        const remaining = deadlineAt - Date.now();
        if (remaining <= 0) throw timeoutError();
        if (backoff >= remaining) {
          try {
            await abortableDelay(remaining, signal, `Cortex ${method} ${path}`);
          } catch (error) {
            if (error instanceof CortexError && error.code === "aborted") throw abortedError();
            throw error;
          }
          throw timeoutError();
        }
        try {
          await abortableDelay(backoff, signal, `Cortex ${method} ${path}`);
        } catch (error) {
          if (error instanceof CortexError && error.code === "aborted") throw abortedError();
          throw error;
        }
      }
      const remaining = deadlineAt - Date.now();
      if (remaining <= 0) throw timeoutError();
      try {
        return await this.attempt<T>(method, path, body, extraHeaders, signal, remaining);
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
        if (httpError.code === "aborted" || httpError.code === "timeout") throw httpError;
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
    body?: Record<string, unknown> | FormData,
    extraHeaders?: Record<string, string>,
    callerSignal?: AbortSignal,
    timeoutMs: number = this.timeoutMs,
  ): Promise<T> {
    const url = `${this.baseUrl}${path}`;
    const controller = new AbortController();
    let timedOut = false;
    let abortedByCaller = false;
    const abortedError = (): CortexHttpError =>
      new CortexHttpError(`Cortex ${method} ${path} was aborted`, {
        code: "aborted",
        method,
        path,
        retryable: false,
      });
    const timeoutError = (): CortexHttpError =>
      new CortexHttpError(`Cortex ${method} ${path} timed out after ${this.timeoutMs}ms`, {
        code: "timeout",
        method,
        path,
        retryable: false,
      });

    let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_resolve, reject) => {
      timeoutHandle = setTimeout(() => {
        timedOut = true;
        controller.abort();
        reject(timeoutError());
      }, Math.max(0, timeoutMs));
    });
    let rejectAbortPromise: ((reason: unknown) => void) | undefined;
    const abortPromise = new Promise<never>((_resolve, reject) => {
      rejectAbortPromise = reject;
    });
    let callerListenerAdded = false;
    const onCallerAbort = (): void => {
      abortedByCaller = true;
      controller.abort();
      rejectAbortPromise?.(abortedError());
    };
    if (callerSignal !== undefined) {
      if (callerSignal.aborted) onCallerAbort();
      else {
        callerSignal.addEventListener("abort", onCallerAbort, { once: true });
        callerListenerAdded = true;
      }
    }

    let response: Response;
    let text: string;
    try {
      // A multipart body keeps `fetch` in charge of the Content-Type header, so
      // the boundary matches the bytes it actually encoded.
      const form = isFormData(body);
      const init: RequestInit = {
        method,
        headers: form
          ? this.formHeaders(extraHeaders)
          : this.headers(body !== undefined, extraHeaders),
        signal: controller.signal,
      };
      if (body !== undefined) init.body = form ? body : JSON.stringify(body);
      response = await Promise.race([
        this.fetchImpl(url, init),
        timeout,
        abortPromise,
      ]);
      // The deadline and caller cancellation stay active until the whole body
      // has been consumed, not only until response headers arrive.
      text = await Promise.race([response.text(), timeout, abortPromise]);
    } catch (error) {
      if (error instanceof CortexHttpError) throw error;
      if (abortedByCaller || callerSignal?.aborted) throw abortedError();
      if (timedOut) throw timeoutError();
      throw new CortexHttpError(`Cortex ${method} ${path} unreachable`, {
        code: "network_error",
        method,
        path,
        retryable: true,
        cause: error,
      });
    } finally {
      if (timeoutHandle !== undefined) clearTimeout(timeoutHandle);
      if (callerListenerAdded) callerSignal?.removeEventListener("abort", onCallerAbort);
    }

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
      let code = "http_error";
      if (
        path.startsWith("/v1/impact/") ||
        path.startsWith("/v1/continuity/") ||
        path.startsWith("/v1/pages") ||
        path.startsWith("/v1/scopes/")
      ) {
        try {
          const parsed = JSON.parse(text) as { code?: unknown; statusKey?: unknown };
          if (typeof parsed.code === "string" && parsed.code.length > 0) {
            const serverCode = parsed.code;
            if (
              path.startsWith("/v1/impact/") ||
              path.startsWith("/v1/continuity/") ||
              serverCode.startsWith("question.") ||
              (path.startsWith("/v1/scopes/") &&
                (serverCode === "scope.revision_conflict" ||
                  serverCode.startsWith("learning.")))
            ) {
              code = serverCode;
            }
          }
        } catch {
          /* keep the generic HTTP error code */
        }
      }
      throw new CortexHttpError(
        `Cortex ${method} ${path} failed with HTTP ${response.status}`,
        {
          code,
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

  /**
   * Headers for a multipart request: everything `headers()` sends except
   * `Content-Type`, which `fetch` must generate from the `FormData` body so the
   * boundary it writes matches the bytes it encoded.
   */
  private formHeaders(extraHeaders?: Record<string, string>): Record<string, string> {
    const headers = this.headers(false, extraHeaders);
    for (const key of Object.keys(headers)) {
      if (key.toLowerCase() === "content-type") delete headers[key];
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
