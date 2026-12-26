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
export { CortexHttpClient, CortexHttpError } from "./http.ts";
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
