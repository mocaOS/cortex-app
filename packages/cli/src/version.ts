/** Single source of truth for the local daemon version and defaults. */

export const CORTEX_VERSION = "2.0.0-alpha.1";

export const DEFAULT_HOST = "127.0.0.1";
export const DEFAULT_PORT = 8787;
export const DEFAULT_DATA_DIR_NAME = ".cortex";
export const DEFAULT_DB_FILE = "cortex.db";
export const DEFAULT_IDENTITY_FILE = "identity.json";
/** Separate off-agent human/curator keypair, never the agent identity. */
export const DEFAULT_CURATOR_FILE = "curator.json";

/** Stateless Streamable HTTP MCP revision implemented by `POST /mcp`. */
export const MCP_PROTOCOL_VERSION = "2026-07-28";
