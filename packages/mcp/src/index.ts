/**
 * @mocaos/cortex-mcp — public surface.
 *
 * The tool registry is the single source of truth; the protocol module serves it
 * over stateless Streamable HTTP and stdio with no additional state.
 */

export * from "./tools.ts";
export * from "./handlers.ts";
export * from "./errors.ts";
export * from "./protocol.ts";
export * from "./wire.ts";
export * from "./p64-schema-compact.ts";
export * from "./p75-proof-projection.ts";
export * from "./p75-compact-proof.ts";
export { renderToolsMarkdown, ERROR_CODES } from "./generate-tools-doc.ts";
