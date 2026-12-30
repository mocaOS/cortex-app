/**
 * `@mocaos/cortex-client` — one small client for accountable agent memory.
 *
 * Embedded (zero server):
 *   const cortex = createLocalCortex();
 *   await cortex.record({ content: "Deploys happen on Fridays." });
 *
 * Remote (local daemon or team hub):
 *   const cortex = new CortexHttpClient({ baseUrl, apiKey });
 */

export {
  createLocalCortex,
  LocalCortexClient,
} from "./local.ts";
export {
  CortexHttpClient,
  CortexHttpError,
  resolveAnswerCapabilities,
} from "./http.ts";
export {
  ANSWER_SCHEMA,
  type AnswerClaim,
  type AnswerOutcome,
  type AnswerSourceRef,
  type AnswerStopReason,
  type CortexAnswer,
  validateCortexAnswer,
} from "./answer-contract.ts";
export {
  canonicalFacetLabel,
  decomposeQuestion,
  evaluateFacetObligations,
  nextFollowUpStep,
  normalizeFollowUpQuery,
  planFacetFollowUp,
  slotEvidenceMatches,
  type AnswerFacet,
  type AnswerFacetSlot,
  type AnswerPlanDecision,
  type AnswerPlanStep,
  type AnswerPlannerState,
  type FacetObligation,
  type FacetObligationStatus,
  type FacetSignalInput,
  type FacetSlotKind,
} from "./answer-planner.ts";
export {
  verifyAnswerGrounding,
  verifyCompositionGrounding,
  type CompositionGroundingOptions,
  type GroundingAnswer,
  type GroundingClaim,
  type ParentContent,
} from "./answer-grounding.ts";
export {
  runAnswerSession,
  type AnswerReader,
  type FollowUpStep,
} from "./answer-session.ts";
export { hasExactTotalClaim } from "./answer-contract.ts";
export {
  asCortexProfile,
  CortexProfileFacade,
  DEFAULT_PROFILE_BASE_DIR,
  openCortexProfile,
  PROFILE_RECALL_BUDGETS,
  PROFILE_SCOPE_PREFIX,
  profileScopeId,
  sanitizeProfileName,
} from "./facade.ts";
export {
  buildCortexContextBlock,
  CORTEX_MEMORY_POLICY,
  CORTEX_MEMORY_POLICY_COMPACT,
  createCortexTools,
} from "./ai-sdk.ts";
export type {
  CortexContextSource,
  CortexForgetToolArgs,
  CortexForgetToolResult,
  CortexJsonSchemaProperty,
  CortexRecallToolArgs,
  CortexRecallToolResult,
  CortexRememberToolArgs,
  CortexRememberToolResult,
  CortexToolDefinition,
  CortexToolkit,
  CortexToolSchema,
  CreateCortexToolsOptions,
} from "./ai-sdk.ts";
export * from "./types.ts";
export {
  hasResolutionExtension,
  hasValidResolutionExtension,
  normalizeResolutionForValidation,
  resolutionCapabilityFromHealth,
  resolveResolutionOutcome,
  validateResolutionTransport,
  type ResolutionTransportContext,
} from "./resolution.ts";
export {
  parseContinuityCapabilitiesResponse,
  normalizeContinuityOutcome,
} from "./continuity.ts";
export * from "./p75-sdk-proof.ts";
export * from "./p96-session.ts";
