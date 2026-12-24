/**
 * @mocaos/cortex-core — public surface.
 *
 * One governed write gateway, embedded SQLite, signed evidence, cascading
 * correction, scope-filtered hybrid recall, replica sync and OKF projection.
 */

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
export * from "./engine.ts";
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
  matchesSourceFilter,
  matchesSourcePrefix,
  parseSourceFilter,
  recallItemMatchesSourceFilter,
  type SourceFilter,
  type SourceFilterInput,
} from "./source-filter.ts";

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
