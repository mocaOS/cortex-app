/**
 * @mocaos/cortex-core — public surface.
 *
 * One governed write gateway, embedded SQLite, signed evidence, cascading
 * correction, scope-filtered hybrid recall, replica sync and OKF projection.
 */

export * from "./version.ts";
export * from "./types.ts";
export * from "./sqlite.ts";
export * from "./crypto.ts";
export * from "./embedder.ts";
export * from "./vector-index.ts";
export * from "./decision.ts";
// `export *` above already carries these; the explicit list documents the
// Wave 30 System One surface (protocol detection + typed classifier client) as
// a public entry point rather than an incidental side effect of the star.
export {
  DECISION_TOKEN_EMISSION_ERROR,
  SystemOneDecisionsClient,
  detectDecisionProtocol,
  systemOneEndpoint,
  type DecisionCalibrationStamp,
  type DecisionProtocol,
} from "./decision.ts";
export * from "./reranker.ts";
export * from "./cpu-reranker.ts";
export * from "./onnx-embedder.ts";
export * from "./reembed.ts";
export * from "./enrichment-store.ts";
export * from "./vision-store.ts";
export * from "./scope-epochs.ts";
export * from "./cold-reader.ts";
export * from "./ppr.ts";
export * from "./gateway.ts";
export * from "./auto-graph.ts";
export * from "./decompose.ts";
export * from "./communities.ts";
export * from "./temporal.ts";
export * from "./utf8-spans.ts";
export {
  DATA_FENCE_CLOSE,
  DATA_FENCE_OPEN,
  OMISSION_RECEIPT_SCHEMA,
  compareCodePoints,
  countRecallFenceDelimiters,
  createOmissionReceiptFromLegacy,
  deriveOmissionReceipt,
  escapeRecallFenceDelimiters,
  isSingleCanonicalRecallFence,
  mergeOmissionReceipts,
  normalizeOmissionReceipt,
  renderOmissionReceiptLine,
  renderRecallFenceLines,
  sanitizeFencedRecallContext,
  sanitizeRecallFenceAttribute,
  sanitizeRecallLocatorLabel,
  stripOuterRecallFence,
  verifyCanonicalRecallFence,
  type RecallFenceVerification,
  type RecallOmissionEntry,
  type RecallOmissionKind,
  type RecallOmissionReceipt,
} from "./data-fence.ts";
export {
  checkExcerptCoverage,
  findQuoteSpans,
  quoteEntailsValueUnit,
  type ExcerptCoverageInput,
  type ExcerptCoverageReason,
  type ExcerptCoverageResult,
  type QuoteMatch,
  type QuoteSpan as RecallQuoteSpan,
  type RequiredQuote,
  type RequirementCoverage,
  type ReturnedExcerpt,
} from "./p52-spans.ts";
export * from "./conversation.ts";
export * from "./engine.ts";
export { enqueueWorkIntent } from "./p90-work-intent.ts";
export {
  listEligibleWorkOrders,
  listLearningWorkOrders,
  listLearningWorkOrderScopeIds,
  type LearningWorkOrderScopePage,
} from "./p90-work-queue.ts";
export { replaySubmission, requireCurrentLease } from "./p90-work-lease.ts";
export * from "./learning-profile.ts";
export * from "./learning-admission.ts";
export * from "./learning-events.ts";
export * from "./learning-input.ts";
export * from "./learning-turn.ts";
export * from "./learning-privacy.ts";
export * from "./learning-promotion.ts";
export * from "./learning-group.ts";
export * from "./question-definition.ts";
export * from "./question-members.ts";
export * from "./question-support.ts";
export * from "./question-preview.ts";
export * from "./question-publish.ts";
export * from "./question-read.ts";
export * from "./question-deadlines.ts";
export * from "./learning-drain.ts";
export {
  queryGraphCore,
  queryGraphNeighborhood,
  listScopeDocuments,
  readScopeDocumentsCoverage,
  documentKeySql,
  countCanonicalScopeDocuments,
  promoteAutoGraphUncapped,
  type GraphCoreNode,
  type GraphCoreEdge,
  type GraphCoreStats,
  type GraphCoreResult,
  type GraphCoreOptions,
  type GraphNeighborhoodDoc,
  type GraphNeighborhoodResult,
  type GraphNeighborhoodOptions,
  type ScopeDocumentSourceType,
  type ScopeDocumentSummary,
  type DocumentEnrichmentStatus,
  type ScopeDocumentsCoverage,
  type ScopeDocumentsResult,
  type ScopeDocumentsOptions,
} from "./graph-queries.ts";
export * from "./api-keys.ts";
export * from "./okf.ts";
export * from "./v1.ts";
export {
  runStreamingV1Import,
  STREAMING_IMPORT_PHASES,
  type StreamingImportPhase,
  type StreamingV1ImportOptions,
  type StreamingV1ImportProgressEvent,
} from "./v1-importer.ts";

// ---- Multi-scope reads (`cortex/multi-scope@1` §3) ----
//
// `export *` from `types.ts` already carries `ALL_SCOPES_WILDCARD` and
// `ScopeFacet`; this block documents the federated recall surface as a public
// entry point rather than an incidental side effect of the star re-exports.
export { ALL_SCOPES_WILDCARD, type ScopeFacet } from "./types.ts";
export {
  computeScopeFacets,
  fenceMultiScopeItems,
  MULTI_SCOPE_MAX_ACTIVE,
  MULTI_SCOPE_PRESCREEN_THRESHOLD,
  rankPrescreenedScopes,
  recallAcrossScopes,
  resolveCoreRecallScopes,
  type MultiScopeRecallAdapter,
  type MultiScopeRecallOptions,
  type MultiScopeScopeSignal,
  type ResolvedCoreRecallScopes,
} from "./multi-scope.ts";
export {
  listScopeDocumentsAcrossScopes,
  mergeCommunitySearchesAcrossScopes,
  mergeEntityLookupsAcrossScopes,
  MULTI_SCOPE_WILDCARD,
  queryGraphCoreAcrossScopes,
  type PerScopeCommunitySearch,
  type PerScopeEntityLookup,
  type ScopedCommunitySearchHit,
  type ScopedEntityLookupMatch,
  type ScopedScopeDocumentSummary,
} from "./multi-scope-queries.ts";

// ---- Wave 27 high-signal retrieval modules ----
export * from "./query-prefix.ts";
export * from "./fusion.ts";
export * from "./proposition-index.ts";
export * from "./triple-index.ts";
export * from "./context-index.ts";
export * from "./recognition-filter.ts";
export * from "./excerpt.ts";
export * from "./ppr-weights.ts";
export * from "./contested-surface.ts";
// `community-index.ts` also declares a `CommunitySearchHit`, and the older
// graph-inspect contract in `types.ts` already owns that public name. The
// Wave 27 summary hit is therefore re-exported under an explicit alias so the
// two shapes stay distinguishable (and `export *` stays unambiguous).
export {
  searchCommunityIndex,
  liftCommunityEvidenceRoundRobin,
  type SearchCommunityIndexOptions,
  type CommunityEvidenceLift,
  type CommunitySearchHit as CommunityIndexHit,
} from "./community-index.ts";

// ---- Wave 28 evidence-engineering leaf modules ----
export * from "./subject-mentions.ts";
export * from "./residual-gate.ts";
export * from "./hop-chain.ts";
export * from "./write-invariant.ts";
export * from "./confidence-router.ts";
export * from "./traversal-policy.ts";
export * from "./coref.ts";
export * from "./facet-coverage.ts";
export * from "./evidence-set.ts";
// `semantic-gain.ts` re-declares `SemanticGainLabel`, which
// `enrichment-store.ts` already exports above as the same four-value union.
// The explicit list keeps `export *` unambiguous (no TS2308) and the store's
// declaration — which the persisted gain-edge rows are typed against — is the
// public one.
export {
  aggregateGainScore,
  buildHybridSemanticGain,
  buildSemanticGain,
  buildSemanticGainBatch,
  buildSemanticGainDigestPrompt,
  buildSemanticGainPrompt,
  classifyDeterministicSemanticGain,
  DETERMINISTIC_SEMANTIC_GAIN_MODEL_ID,
  effectiveBridgeWeight,
  isEligibleForCommunitySummary,
  isSameDocumentSource,
  normalizeGainLabel,
  parseGainLabel,
  parseSemanticGainResponse,
  selectGainNeighbors,
  semanticGainCacheKey,
  SEMANTIC_GAIN_AMBIGUOUS_MAX_LLM_CALLS,
  SEMANTIC_GAIN_AMBIGUOUS_MAX_PAIRS_PER_CALL,
  SEMANTIC_GAIN_CHUNKS_PER_CALL,
  SEMANTIC_GAIN_DEFAULT_NEIGHBORS,
  SEMANTIC_GAIN_HARD_MAX_NEIGHBORS,
  SEMANTIC_GAIN_MAX_COSINE,
  SEMANTIC_GAIN_MIN_COSINE,
  SEMANTIC_GAIN_WEIGHTS,
  UNTRUSTED_BRIDGE_WEIGHT_CAP,
  baseDocumentUri,
  type BuildSemanticGainInput,
  type DeterministicGainBand,
  type DeterministicGainClassification,
  type DeterministicGainInput,
  type GainChunkDescriptor,
  type GainLlmRunner,
  type GainNeighborCandidate,
  type HybridSemanticGainInput,
  type HybridSemanticGainItem,
  type HybridSemanticGainResult,
  type SemanticGainAssessment,
  type SemanticGainDigest,
  type SemanticGainEdgeDraft,
} from "./semantic-gain.ts";

export * from "./importers.ts";
export * from "./skill-compiler.ts";
export * from "./knowledge-pages.ts";
export * from "./temporal-resolve.ts";
export * from "./ontology.ts";
export * from "./entity-resolution.ts";

// ---- Wave 32 lifecycle, conflict and ecosystem modules ----
export * from "./deletion-cert.ts";
export * from "./conflicts-timeline.ts";
export * from "./conflict-paraphrase.ts";
export * from "./quantity-conflict.ts";
export * from "./ttl-prune.ts";
export * from "./importers-ecosystem.ts";

// ---- Wave 34 pure retrieval helpers ----
//
// `export *` above already carries these; the explicit list documents the
// Wave 34-1/34-2 engine-wiring surface (interior fusion calibration, dedup with
// tail backfill, multilingual lexical expansion, CPU anchor features,
// comparative routing, R_G fragmentation and ROPE hop-layer slots) as a public
// entry point rather than an incidental side effect of the star.
export {
  adaptiveRerankWeight,
  blendUncalibratedRerank,
  pearsonCorrelation,
  selectWithCosineDedupAndBackfill,
  zScoreNormalize,
} from "./fusion.ts";
export { expandMultilingualLexicalTerms } from "./embedder.ts";
export { anchorMatchRatio, extractQueryAnchors } from "./cpu-reranker.ts";
export { hasNamedComparisonTargets, isComparativeQuery } from "./confidence-router.ts";
export { computeSetFragmentation, reserveHopLayerSlots } from "./hop-chain.ts";

// ---- Wave 35-1 / 35-2 pure retrieval helpers ----
//
// The 35-1 Tier A/B/C leaves (selective BM25 + gated RM3, eight-bucket temporal
// window coverage / aspect-covered dedup, zero-call dense PRF, context headers,
// LinearRAG mention activation) and the 35-2 Tier D leaves (PathRAG flow paths,
// common-neighbor gap closure, GBR bridge grounding, aspect×entity matrix and
// change-point timeline). `export *` above already carries them; the explicit
// list documents the engine-wiring surface as a public entry point.
export {
  buildRm3Expansion,
  selectSelectiveBm25Tokens,
  type DroppedHighDfToken,
  type Rm3ExpansionInput,
  type Rm3ExpansionOptions,
  type Rm3ExpansionResult,
  type Rm3HeadDocument,
  type SelectiveBm25Input,
  type SelectiveBm25Result,
} from "./query-prf.ts";
export {
  DAY_MS,
  DEFAULT_TEMPORAL_BUCKETS,
  hasTemporalCue,
  selectAspectCoveredWithDedup,
  selectCoverageShaped,
  selectWithTemporalCoverage,
  type AspectCoveredInput,
  type AspectCoveredResult,
  type CoveringFacet,
  type CoverageShapedCandidate,
  type CoverageShapedInput,
  type CoverageShapedResult,
  type TemporalCoverageOptions,
  type TemporalCoverageResult,
  type TemporalCueInput,
  type TimeWindowCandidate,
} from "./window-coverage.ts";
export {
  blendQueryCentroid,
  DEFAULT_CENTROID_BETA,
  type QueryCentroidBlendInput,
  type QueryCentroidBlendResult,
} from "./dense-prf.ts";
export * from "./context-header.ts";
export {
  activateMentionBridges,
  CONVERGENCE_EPSILON,
  DEFAULT_MAX_ACTIVATED_ENTITIES,
  DEFAULT_MENTION_DAMPING,
  DEFAULT_MENTION_ITERATIONS,
  DEFAULT_MIN_ACTIVATION,
  MENTION_CLASS_WEIGHTS,
  type EntityActivation,
  type MentionActivationInput,
  type MentionBridgeSeed,
  type MentionClass,
  type SentenceMention,
} from "./mention-activation.ts";
export {
  COHERENT_BRIDGE_MIN_TOTAL_WEIGHT,
  completeCoherentSubgraphWindow,
  DEFAULT_COHERENT_MAX_SWAPS,
  DEFAULT_COHERENT_MIN_FRAGMENTATION,
  DEFAULT_COHERENT_MIN_TAIL_SCORE_RATIO,
  DEFAULT_COHERENT_MIN_TAIL_WEIGHT,
  DEFAULT_FLOW_ALPHA,
  DEFAULT_FLOW_THETA,
  DEFAULT_MAX_BRIDGES,
  DEFAULT_MAX_FLOW_PATHS,
  DEFAULT_MIN_FRAGMENTATION,
  enumerateFlowPaths,
  findCommonNeighborBridges,
  MAX_ENUMERATED_PATHS,
  MAX_FLOW_PATH_DEPTH,
  partitionSlotsByPathEndpoint,
  proposeFragmentationRepair,
  type AdjacencyNeighbor,
  type CoherentSubgraphTailCandidate,
  type CoherentSubgraphWindowOptions,
  type CoherentSubgraphWindowResult,
  type CommonNeighborBridge,
  type CommonNeighborBridgeOptions,
  type FlowEdge,
  type FlowPath,
  type FlowPathOptions,
  type FlowPathResult,
  type FragmentationRepair,
  type FragmentationRepairOptions,
} from "./path-flow.ts";
export {
  DEFAULT_MAX_BRIDGE_HITS,
  DEFAULT_MAX_DOC_FREQ,
  DEFAULT_MIN_DOC_FREQ,
  groundBridgeNames,
  orderByChainCitation,
  type BridgeNameIndexEntry,
  type GroundBridgeNamesOptions,
  type GroundedBridgeName,
} from "./bridge-grounding.ts";
export {
  assembleAspectEntityMatrix,
  assembleChangePointTimeline,
  type AspectCandidate,
  type AspectCell,
  type AspectMatrixOptions,
  type AspectMatrixResult,
  type ChangePointTimelineOptions,
  type ChangePointTimelineResult,
  type SupersessionPair,
  type TimedCandidate,
} from "./aspect-matrix.ts";

// ---- Wave 35 zero-token cross-document bridges ----
//
// `claim-algebra.ts` plans the SUPERSEDES/CORROBORATES/CONTRADICTS/COMPARES
// bridges of one scope from the beliefs it already holds, and `join-keys.ts`
// extracts and plans the rare cross-document keys (dates, codes, quantities,
// identifiers). Both are pure planners; the worker writes their links.
export * from "./claim-algebra.ts";
export * from "./join-keys.ts";

// ---- Wave 36 zero-token deterministic value claims ----
//
// `value-claims.ts` is the pure L3 pre-pass: it emits verbatim, entity-scoped
// claims for high-precision structured values (dates, percentages, quantities
// with a unit, technical codes) with zero model calls. The worker persists them
// through the existing `assertClaims` / `WriteGateway` path.
export * from "./value-claims.ts";

// ---- Wave 36 pure retrieval helpers ----
//
// The 36-1 / 36-2 leaves: the zero-model Tier A/B bilingual anchor leg
// (`bilingual-anchor.ts`), the EviReform residual-hop planner and one-step
// shared-entity propagation (`residual-hop.ts`), GroundRAG typed anchor binding
// (`anchor-binding.ts`), per-arm max-min comparative fairness
// (`comparative-fairness.ts`) and GlobalRAG on-topic predicate/theme cluster
// coverage (`predicate-scan.ts`). `export *` above already carries
// `selectCoverageAwareHopWindow` from `hop-chain.ts`.
export * from "./bilingual-anchor.ts";
export * from "./stopwords.ts";
export * from "./p66-adaptive-router.ts";
export * from "./p66-multilingual-tokenizer.ts";
export * from "./p66-structure-maxp.ts";
export {
  classifyConversationalCoverageNeed,
  selectComplementarySessions,
  extractEventTimelineAnchors,
  eventDateBucketFromTimestamp,
  DEFAULT_COMPLEMENTARY_TOP_K,
  DEFAULT_MAX_PER_SESSION,
  DEFAULT_DIVERSITY_LAMBDA,
  type ConversationalCoverageNeed,
  type EventTimelineGranularity,
  type EventTimelineAnchorSource,
  type EventTimelineAnchor,
  type ComplementarySessionOptions,
} from "./p66-multisession-coverage.ts";
export * from "./residual-hop.ts";
export * from "./anchor-binding.ts";
export * from "./comparative-fairness.ts";
export * from "./predicate-scan.ts";

// ---- Shared source-prefix filter ----
//
// Include/exclude source filtering is one contract across CLI, MCP and SDK;
// the matchers live here so no surface can drift from the path-boundary rule
// or from how a belief is attributed through its citations.
export {
  MAX_SOURCE_FILTER_ENTRIES,
  MAX_LABEL_PREDICATES,
  RECALL_RESTRICTION_FIELDS,
  RECALL_RESTRICTION_RECEIPT_SCHEMA,
  matchesLabels,
  matchesSourceFilter,
  matchesSourcePrefix,
  normalizeRecallLabels,
  normalizeRecallRestrictions,
  parseSourceFilter,
  recallItemMatchesSourceFilter,
  recallRestrictionReceipt,
  recallRestrictionReceiptMatches,
  requestedRecallRestrictionFields,
  validateLabels,
  type LabelFilter,
  type RecallRestrictionField,
  type RecallRestrictionReceipt,
  type SourceFilter,
  type SourceFilterInput,
} from "./source-filter.ts";

// ---- Wave 93 proof packing, request clocks and bounded side fields ----
export { quoteWindows, type QuoteSpanInput, type QuoteWindow } from "./quote-windows.ts";
export {
  occursInInterval,
  resolveRequestTime,
  type EventInterval,
  type ResolvedRequestTime,
} from "./request-time.ts";
export { scopeRecallSideFields } from "./recall-side-fields.ts";

// ---- Wave 41 structured evidence locators ----
export * from "./evidence-locator.ts";

// ---- Wave 42 abstention gate & FTS5 fast-path helpers ----
export * from "./abstention-gate.ts";
export * from "./sufficiency.ts";
export * from "./fts-fast.ts";

// ---- Wave 43 retrieval bridge & coverage synthesis adapters ----
export * from "./w43-retrieval-bridge.ts";

// ---- Wave 52 applicability resolution (`cortex/resolution@1`) ----
//
// Public contract helpers, runtime validation, authority/coverage evaluation,
// the pure decision resolver and the engine-owned bounded orchestrator.
// Internal fetch helpers (`p52-candidates`, `p52-excerpts`, `p52-refs`,
// `p52-spans`, `p52-authority`, `p52-clocks`, `q52-coverage`) stay off the
// package root unless a consumer needs them explicitly.
export * from "./resolution-contract.ts";
export {
  RESOLUTION_CAPABILITY,
  resolutionCapability,
  resolutionUnsupported,
  resolveRecallWithResolution,
  type ResolutionHost,
  type ResolutionRecallResult,
} from "./resolution.ts";
export {
  resolveDecisionRules,
  type DecisionBeliefInput,
  type DecisionCoverage,
  type DecisionCoverageWitness,
  type DecisionEvidenceInput,
  type DecisionParentInput,
  type DecisionRulesInput,
  type DecisionVisibility,
  type SignedApprovalSeam,
} from "./p52-rules.ts";

// ---- Wave 54 continuity contract, per-recipient delivery cursor and governed store ----
export * from "./continuity-contract.ts";
export * from "./p54-ack.ts";
export * from "./continuity.ts";

// ---- Wave 54 shared archive preview, warnings and review-only feedback ----
export * from "./p54-archive.ts";
export * from "./q54-feedback.ts";
export * from "./q54-warnings.ts";
export * from "./q54-feedback-disposition.ts";

// ---- Wave 53 impact preview, governed submit guard and first-read freshness ----
export * from "./impact.ts";
export {
  projectImpactPreview,
  recheckImpactPreview,
  impactStateDigest,
  impactAuthorizationFingerprint,
  IMPACT_MUTATION_METADATA,
  IMPACT_MUTATION_METADATA as P53_IMPACT_MUTATION_METADATA,
  IMPACT_MUTATION_KINDS as P53_IMPACT_MUTATION_KINDS,
  type ImpactPreviewInput,
  type ImpactSectionInput,
  type ImpactSkillInput,
  type ImpactHandoffInput,
  type ImpactCopyInput,
  type ImpactDependencyEdge,
  type ImpactMutationKind as P53ImpactMutationKind,
  type ImpactAuthorization as P53ImpactAuthorization,
  type ImpactPreview as P53ImpactPreview,
  type ImpactRecheckResult,
} from "./p53-impact.ts";

// ---- Wave 57 shared target, decisions and evidence paths ----
export {
  resolveModelStackFromEnv,
  type ModelStackEnv,
  type ModelStackEnvOptions,
  type EmbedderMode,
  type RerankerMode as ModelStackRerankerMode,
  type RoleResolutionDiagnostics,
  type EmbedderDiagnostics,
  type RerankerDiagnostics,
  type ModelStackDiagnostics,
  type ResolvedModelStack,
} from "./model-stack-env.ts";
export * from "./p57-coverage.ts";
export * from "./decision-author.ts";
export * from "./p57-impact-guard.ts";

// ---- Wave 58 cross-harness handoff protocol (spec 24 §5) ----
//
// Portable task keys, scoped recipient grants, resumable delivery cursors and
// old-daemon capability negotiation. `p58-handoff-protocol.ts` declares its
// own `negotiateContinuityCapabilities` with a handoff-specific return shape
// (`{supported, capabilities}`); the contract-level capability negotiator
// (`ContinuityCapabilitiesOutcome`) keeps the public `negotiateContinuityCapabilities`
// name, so the handoff variant is exported under explicit aliases.
export {
  PORTABLE_TASK_KEY_SCHEMA,
  PORTABLE_TASK_KEY_PREFIX,
  normalizePortableTaskKeyParts,
  derivePortableTaskKey,
  RECIPIENT_GRANT_SCHEMA,
  RECIPIENT_GRANT_MAX_ID_LENGTH,
  RECIPIENT_GRANT_DEFAULT_TTL_MS,
  RECIPIENT_GRANT_MAX_TTL_MS,
  createRecipientGrantRequest,
  validateRecipientGrant,
  HANDOFF_DELIVERY_SCHEMA,
  HANDOFF_DELIVERY_STATE_VERSION,
  HANDOFF_MAX_SOURCE_REFS,
  handoffWarningDedupKey,
  createHandoffDeliveryState,
  shouldEmitChangeWarning,
  handoffDeliveryDigest,
  readHandoffCursor,
  advanceDeliveryCursor,
  planRedeliveryOnCrash,
  LEGACY_DAEMON_UNSUPPORTED_REASON,
  negotiateContinuityCapabilities as negotiateContinuityHandoffCapabilities,
  negotiateContinuityCapabilities as negotiateHandoffCapabilities,
  type PortableTaskKeyInput,
  type NormalizedPortableTaskKeyParts,
  type RecipientGrantApprovalAuthority,
  type RecipientGrant,
  type RecipientGrantRequestInput,
  type RecipientGrantRejectionReason,
  type RecipientGrantValidationResult,
  type RecipientGrantVerificationContext,
  type HandoffSourceRef,
  type HandoffWarningQuery,
  type HandoffDeliveryRecord,
  type HandoffCursorEntry,
  type HandoffDeliveryState,
  type HandoffDeliverEvent,
  type HandoffAcknowledgeEvent,
  type HandoffDismissWarningEvent,
  type HandoffDeliveryEvent,
  type HandoffDeliveryOutcome,
  type HandoffDeliveryRejection,
  type HandoffAcknowledgment,
  type HandoffDeliveryTransitionResult,
  type HandoffCursorView,
  type HandoffCursorSelector,
  type CrashRedeliverySelector,
  type CrashRedeliveryEntryPlan,
  type CrashRedeliveryPlan,
  type HandoffCapabilityNegotiation,
  type ContinuityCapabilityResponseMeta,
} from "./p58-handoff-protocol.ts";

// ---- Wave 59 retrieval quality levers (Spec 24 §6) ----
export * from "./p59-lexical.ts";
export * from "./p59-dense-fusion.ts";
export * from "./p59-chain-rerank.ts";
export * from "./p59-evidence-bundle.ts";
export * from "./neighbor-passages.ts";
export * from "./p59-default-sufficiency.ts";
// `p59-stage-trace.ts` declares `EmbedderMode` / `RerankerMode`, which already
// exist on the public surface (model stack env and fusion). Export the trace
// enums under explicit aliases so the two shapes stay distinguishable and
// `export *` stays unambiguous.
export {
  STAGE_TRACE_SCHEMA,
  RETRIEVAL_STAGE_TRACE_SCHEMA,
  TRACE_STAGES,
  STAGE_REASON_CODES,
  EMBEDDER_MODES,
  RERANKER_MODES,
  LOSS_STAGES,
  normalizeEmbedderMode,
  normalizeRerankerMode,
  pseudonymizeEvidenceId,
  pseudonymizeScopeId,
  StageTraceRecorder,
  sanitizeStageTrace,
  classifyFirstLossStage,
  classifyStageLosses,
  type TraceStage,
  type StageReasonCode,
  type EmbedderMode as StageTraceEmbedderMode,
  type RerankerMode as StageTraceRerankerMode,
  type LossStage,
  type StageScoreRange,
  type StageScopeCount,
  type StageSnapshot,
  type RetrievalStageTrace,
  type StageItemInput,
  type StageDropInput,
  type StageRecordInput,
  type StageTraceRecorderOptions,
  type SanitizeStageTraceOptions,
  type RequiredLossDetail,
  type FirstLossClassification,
} from "./p59-stage-trace.ts";

// ---- Wave 60 persistent typed code graph, conservative alias resolution, evidence paths & living briefs ----
export * from "./p60-edge-projection.ts";
export * from "./p60-alias-resolution.ts";
export * from "./p60-evidence-paths.ts";
export * from "./p60-brief-refresh.ts";

// ---- Wave 61 performance, revision-safe caching, deadlines/adaptive escalation & bounded shortlist/rerank ----
export * from "./p61-deadline-router.ts";
export * from "./p61-shortlist-batch.ts";
export * from "./p61-revision-cache.ts";

// ---- Wave 63 single-authority recall response finalizer ----
export { DEFAULT_UNTOUCHED_MIN_RELEVANCE_CEILING } from "./p59-default-sufficiency.ts";
export * from "./p63-recall-finalizer.ts";

// ---- Wave 64 single canonical target resolver ----
export * from "./p64-target-resolver.ts";

// ---- Wave 65 persistent L0–L6 learning lifecycle ----
export * from "./p65-session-capture.ts";
export * from "./p65-consolidation.ts";
export * from "./p65-living-pages.ts";
export * from "./p65-curation-overlay.ts";
export * from "./p65-portable-archive.ts";

// ---- Wave 67 knowledge-graph reasoning: closure, meet & candidate forest ----
export * from "./p67-closure-meet.ts";
export * from "./p67-candidate-forest.ts";
export * from "./p67-window-ranker.ts";

// ---- Wave 68 grounded evidence packets, ambiguity clarification & synthesis verification ----
export * from "./p68-grounded-packet.ts";

// ---- Wave 70 scale fast-path: additive indexes, bounded shortlists, epoch hydration, admission & chunked restore ----
export * from "./p70-scale-fastpath.ts";
export * from "./p70-memory-fts.ts";

// ---- Wave 76 evidence sufficiency & question-conditioned facet routing ----
export * from "./p76-subject-binding.ts";
export * from "./p76-requested-fact.ts";
export * from "./p76-count-completeness.ts";
export * from "./p76-bitemporal-sufficiency.ts";
export * from "./p76-authority-sufficiency.ts";
export * from "./p76-clarification-policy.ts";
export * from "./p76-qfsr-router.ts";

// ---- Wave 74 evidence, correction & learning ----
export * from "./p74-atomic-proof-packer.ts";
export * from "./p74-consented-capture.ts";
export * from "./p74-governed-consolidation.ts";
export * from "./p74-legacy-quotes.ts";
export * from "./p74-living-recall.ts";
export * from "./p74-preaction-revalidate.ts";
export * from "./p74-quote-binding.ts";
export * from "./p74-unified-finalizer.ts";

// ---- Wave 77 versioned documents, revision-aware citations & withdrawal cascade ----
export * from "./p77-withdrawal-cascade.ts";
export * from "./p77-revision-citations.ts";

// ---- Wave 78 production graph utility: PACT planning, support units, bounded traversal, provenance & proof packing ----
export * from "./p78-pact-planner.ts";
export * from "./p78-support-units.ts";
export * from "./p78-bounded-traversal.ts";
export * from "./p78-binding-uncertainty.ts";
export * from "./p78-proof-packing.ts";
export * from "./p78-ranker-governance.ts";
export {
  P67_CANDIDATE_FOREST_FEATURE_NAMES,
  P67_CANDIDATE_FOREST_PROVENANCE,
} from "./p67-candidate-forest.ts";

// ---- Wave 79 fixed-pool ranking, truthful rerank routing & real-engine multilingual evaluation ----
export * from "./p79-long-query-pooling.ts";
export * from "./p79-passage-aggregation.ts";
export * from "./p79-late-interaction.ts";
export * from "./p79-vector-compression.ts";
export * from "./p79-rerank-routing.ts";
export * from "./p79-code-identifier-ranking.ts";
export * from "./p80-scoped-shortlist.ts";
export * from "./p80-global-comparable-ranking.ts";
export * from "./p80-scope-epoch-lru.ts";

// ---- Wave 81 procedure efficacy and retirement ----
export * from "./p81-procedure-eligibility.ts";
export * from "./p81-procedure-versioning.ts";
export * from "./p81-outcome-consent.ts";
export * from "./p81-outcome-independence.ts";
export * from "./p81-counterfactual-eval.ts";
export * from "./p81-harm-estimation.ts";
export * from "./p81-procedure-promotion.ts";
export * from "./p81-procedure-retirement.ts";

// ---- Wave 95 shadow-first interventions, feedback review & reversible practices ----
export * from "./p95-shadow-notice.ts";
export * from "./p95-attention-budget.ts";
export * from "./p95-preaction-guard.ts";
export * from "./p95-feedback-review.ts";
export * from "./p95-outcome-ledger.ts";
export * from "./p95-procedure-serving.ts";
export * from "./p95-retirement-hook.ts";

// ---- Wave 84 opt-in lossless sufficiency verification & preference routing ----
export * from "./p84-sufficiency-verifier.ts";

// ---- Wave 86 opt-in hybrid lexical + offline local ONNX RRF reranker ----
export * from "./p86-hybrid-rerank.ts";

// ---- Wave 97 operational readiness, churn telemetry, sync invalidation & erasure ----
export * from "./p97-vector-delta.ts";
export * from "./p97-sync-invalidation.ts";
export * from "./p97-derived-erasure.ts";
export * from "./p97-rollback-guard.ts";
