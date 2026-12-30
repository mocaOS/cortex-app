/**
 * `@mocaos/cortex-pi` public surface.
 *
 * The default export is a ready Pi extension factory, so
 * `pi install npm:@mocaos/cortex-pi` auto-loads it from `pi.extensions`.
 * Programmatic consumers import the named factory and pass it to
 * `DefaultResourceLoader({ extensionFactories: [...] })`.
 */

import { createCortexExtension } from "./extension.ts";

export { createCortexExtension } from "./extension.ts";
export type {
  CortexPiExtensionOptions,
  CortexPiLogger,
} from "./extension.ts";

/** Opt-in \`requireGrant\` mutation validation surface (default false). */
export {
  extractMutationGrantRequest,
  validateMutationGrant,
  type MutationGrantContext,
  type MutationGrantDecision,
  type MutationGrantRequest,
} from "./require-grant.ts";

export * from "./continuity.ts";
export * from "./p58-installed-continuity.ts";
export * from "./p75-pi-proof.ts";
export * from "./p96-handoff-bridge.ts";

export {
  CORTEX_MCP_DEFAULT_ARGS,
  CORTEX_MCP_DEFAULT_BASE_URL,
  CORTEX_MCP_DEFAULT_COMMAND,
  CORTEX_MCP_DEFAULT_DESCRIPTION,
  CORTEX_MCP_DEFAULT_TIMEOUT_SECONDS,
  createCortexPiMcpConfig,
  createCortexPiMcpExtension,
  serializeCortexPiMcpConfig,
} from "./mcp-helper.ts";
export type {
  CortexPiMcpOptions,
  CortexPiMcpTransport,
} from "./mcp-helper.ts";

export * from "./pi-types.ts";

/** Auto-loaded by `pi install`. */
export default createCortexExtension();
