/**
 * `@mocaos/cortex-worker` — the agent-as-compiler swarm worker.
 *
 *   const worker = new SwarmCompilerWorker({
 *     engine,
 *     signer: agentKeypair,
 *     llm: new OpenAICompatibleCompilerClient({ baseUrl, model, apiKey }),
 *     scopeId,
 *     maxTokensPerRun: 50_000,
 *     concurrency: 3,
 *   });
 *   const run = await worker.runOnce();
 *
 * The worker only mutates through `engine.assertBelief()` and
 * `engine.submitWorkOrder()`; the WriteGateway remains the single writer.
 */

export {
  SwarmCompilerWorker,
  WorkerOutputError,
  type SwarmCompilerWorkerConfig,
} from "./worker.ts";

export {
  COMMUNITY_FINGERPRINT_PROMPT_HASH,
  COMMUNITY_FINGERPRINT_VERSION,
  COMMUNITY_SUMMARY_SYSTEM_PROMPT,
  FAST_GRAPH_EXTRACT_SYSTEM_PROMPT,
  GRAPH_EXTRACT_SYSTEM_PROMPT,
  GraphEnrichmentWorker,
  communityFingerprint,
  ensureGraphEnrichmentSchema,
  type GraphEnrichmentOptions,
  type GraphEnrichmentPhase,
  type GraphEnrichmentProgress,
  type GraphEnrichmentResult,
} from "./enricher.ts";

/**
 * Wave D2 — the zero-LLM dry-run estimator and the pure packing contract it
 * shares with a real run.
 */
export {
  baseDocumentKey,
  clusterCoherentChunks,
  documentKeyForEvidence,
  extractionOutputTokenBudget,
  isLowSignalContent,
  matchesSourcePrefix,
  planEnrichment,
  planEnrichmentBatches,
  resolveBatchBudgets,
  sourceFilterAllows,
  type BatchPlanOptions,
  type EnrichmentBatchPlan,
  type EnrichmentPlan,
  type EnrichmentPlanDocument,
  type EnrichmentPlanOptions,
  type PlanChunkInput,
  type PlannedBatch,
  type ResolvedBatchBudgets,
} from "./enrichment-plan.ts";

// ---- Wave 61 token-aware enrichment scheduler (Spec 24 §§2, 8) ----
//
// `p61-enrich-scheduler.ts` owns the coherence-packed incremental planner,
// bounded bisection executor and conservation accounting. Names that collide
// with the Wave D2 `enrichment-plan.ts` exports are explicitly aliased.
export {
  P61_ENRICH_SCHEDULER_VERSION,
  FROZEN_LOW_SIGNAL_RULE,
  HISTORICAL_ENRICHMENT_CALLS,
  ENRICHMENT_CALL_TARGET,
  ENRICHMENT_CALL_REDUCTION_TARGET,
  DEFAULT_MAX_CHUNKS_PER_CALL,
  DEFAULT_MAX_WINDOW_TOKENS,
  DEFAULT_PROMPT_OVERHEAD_TOKENS,
  DEFAULT_RETRY_CAP,
  MAX_CHUNKS_PER_CALL_CEILING,
  MAX_RETRY_CAP_CEILING,
  estimateTokens,
  estimateChunkTokens,
  estimatePromptTokens,
  baseDocumentKey as p61BaseDocumentKey,
  contentHashOf as p61ContentHashOf,
  classifyLowSignal,
  isFrozenLowSignalContent,
  auditLowSignalSkips,
  assertLowSignalSkipAudit,
  LowSignalAuditError,
  planEnrichmentBatches as p61PlanEnrichmentBatches,
  executeEnrichmentBatchWithBisection,
  reconcileEnrichmentAccounting,
  assertEnrichmentAccounting,
  EnrichmentAccountingError,
  type LowSignalClassification,
  type LowSignalAuditEntry,
  type LowSignalAuditIssue,
  type LowSignalAuditResult,
  type LowSignalAuditCandidate,
  type EnrichmentStateSnapshot,
  type EnrichmentChunkInput as P61EnrichmentChunkInput,
  type EnrichmentPlanOptions as P61EnrichmentPlanOptions,
  type PlannedEnrichmentChunk,
  type PlannedEnrichmentBatch,
  type SkippedChunkAudit,
  type EnrichmentPlanningResult as P61EnrichmentPlanningResult,
  type BatchUsage,
  type BatchExecutionAttemptContext,
  type EnrichmentBatchExecutor,
  type VerifiedQuoteRecord,
  type ChunkExecutionStatus,
  type ChunkExecutionOutcome,
  type EnrichmentBatchExecutionResult,
  type BatchLike,
  type ExecuteEnrichmentBatchOptions,
  type EnrichmentAccountingInput,
  type EnrichmentAccounting,
} from "./p61-enrich-scheduler.ts";

export {
  buildEntitySummaryText,
  buildTripleText,
  embedTextsInParallel,
  extractContextualHeaderFromPayload,
  splitEvidenceIntoWindows,
  type ExtractionWindow,
  type ParallelEmbedOptions,
  type WindowSplitOptions,
} from "./enricher-windows.ts";

export {
  CompilerLlmError,
  OpenAICompatibleCompilerClient,
  estimateTokenCount,
  extractJsonFromText,
  stripThinkingBlocks,
  type CompilerFetch,
  type CompilerLlmClient,
  type CompilerLlmCompletion,
  type CompilerLlmUsage,
  type OpenAICompatibleCompilerClientOptions,
} from "./llm.ts";

export {
  buildExtractGraphPrompt,
  buildPoisonAuditPrompt,
  buildRebuildSummaryPrompt,
  buildReconcileConflictPrompt,
  type ExtractGraphPromptInput,
  type PoisonAuditPromptInput,
  type PromptContestedBelief,
  type PromptEvidence,
  type PromptPair,
  type RebuildSummaryPromptInput,
  type ReconcileConflictPromptInput,
} from "./prompts.ts";

export {
  WORKER_ORDER_KINDS,
  type OperationRejection,
  type PoisonFinding,
  type PoisonRisk,
  type WorkerOrderKind,
  type WorkerReceiptStatus,
  type WorkerRunSummary,
  type WorkerStopReason,
  type WorkerTokenUsage,
  type WorkOrderReceipt,
} from "./types.ts";

/**
 * Wave V1c — multimodal vision captioning and the resumable, idempotent image
 * backfill. `OpenAICompatibleVisionClient` is the SSRF-safe transport;
 * `formatVisionEvidenceMarkdown` is the citable evidence contract;
 * `VisionBackfillWorker` drains pending images through the store/engine ports.
 */
export {
  MAX_VISION_RELATION_BELIEFS,
  OpenAICompatibleVisionClient,
  VISION_CAPTION_PROMPT_VERSION,
  VISION_CAPTION_SYSTEM_PROMPT,
  VISION_DEFAULT_CONCURRENCY,
  VISION_DEFAULT_LOW_SIGNAL_CONFIDENCE_THRESHOLD,
  VISION_DEFAULT_MAX_TOKENS,
  VISION_DEFAULT_TIMEOUT_MS,
  VISION_EVIDENCE_SOURCE_CLASS,
  VISION_MAX_CONCURRENCY,
  VISION_PROMPT_HASH,
  VISION_RASTER_MIME_TYPES,
  VISION_RESCUE_CODEC,
  VISION_RESCUE_PARTIAL_TRANSFORM,
  VISION_RESCUE_TRANSFORM,
  VisionBackfillWorker,
  assertLocalVisionImage,
  buildVisionCaptionUserPrompt,
  buildVisionImageDataUrl,
  formatVisionEvidenceMarkdown,
  formatVisionRelationLine,
  isAllowedVisionRasterMime,
  isLowSignalVisionPayload,
  parseCachedVisionCaptionJson,
  isVisionUnsupportedProviderError,
  normalizeVisionBase64,
  normalizeVisionMimeType,
  parseVisionCaptionPayload,
  rescuePromptHash,
  type OpenAICompatibleVisionClientOptions,
  type VisionBackfillError,
  type VisionBackfillOptions,
  type VisionBackfillProgress,
  type VisionBackfillReport,
  type VisionBackfillWorkerConfig,
  type VisionCaptionCacheRecord,
  type VisionCaptionCacheWrite,
  type VisionCaptionCompletion,
  type VisionCaptionEntity,
  type VisionCaptionPayload,
  type VisionCaptionPromptMeta,
  type VisionCaptionRelation,
  type VisionCaptionRequestOptions,
  type VisionDerivationMode,
  type VisionEnginePort,
  type VisionEvidenceMeta,
  type VisionFailureClass,
  type VisionImageBlob,
  type VisionImageInput,
  type VisionImageStatus,
  type VisionLlmClient,
  type VisionMarkFailedOptions,
  type VisionPendingImage,
  type VisionRasterMimeType,
  type VisionStorePort,
} from "./vision.ts";

/**
 * Wave V2 — pure-TypeScript baseline JPEG → PNG rescue codec (zero external
 * packages; `node:zlib` + `node:crypto` only).
 */
export {
  JPEG_RESCUE_CODEC,
  JPEG_RESCUE_DEFAULT_DEADLINE_MS,
  JPEG_RESCUE_DEFAULT_MAX_INPUT_BYTES,
  JPEG_RESCUE_DEFAULT_MAX_OUTPUT_BYTES,
  JPEG_RESCUE_DEFAULT_MAX_PIXELS,
  JPEG_RESCUE_MIN_PARTIAL_MCU_COVERAGE,
  JPEG_RESCUE_TRANSFORM,
  JPEG_RESCUE_YIELD_MCU_ROWS,
  JpegRescueError,
  rescueJpegToPng,
  type JpegRescueErrorCode,
  type JpegRescueOptions,
  type JpegRescueResult,
} from "./jpeg-rescue.ts";
