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
