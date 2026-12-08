/**
 * Ready-to-use Pi MCP configuration for Cortex.
 *
 * Cortex ships two equivalent transports:
 * - local stdio: `npx -y @mocaos/cortex-mcp`
 * - remote Streamable HTTP: `{baseUrl}/mcp`
 *
 * Both must use `exposure: "direct"`. Pi's default `codemode` exposure hides
 * the tools behind an activation step, and an agent that cannot see
 * `cortex_recall` will not use it.
 */

import type {
  CortexPiMcpConfig,
  ExtensionAPI,
  ExtensionFactory,
  McpServerEntry,
} from "./pi-types.ts";

export type CortexPiMcpTransport = "stdio" | "http" | "both";

export interface CortexPiMcpOptions {
  /** Base URL of the Cortex server, without the `/mcp` suffix. */
  baseUrl?: string;
  /** API key. When omitted, the config uses `${CORTEX_API_KEY}` expansion. */
  apiKey?: string;
  /** Default scope written into the stdio server environment. */
  scopeId?: string;
  /** Which transports to emit. Defaults to `"both"`. */
  transport?: CortexPiMcpTransport;
  /** Remote server name. Defaults to `"cortex"`; the stdio server is `<name>-local`. */
  serverName?: string;
  /** stdio executable. Defaults to `"npx"`. */
  command?: string;
  /** stdio arguments. Defaults to `["-y", "@mocaos/cortex-mcp"]`. */
  args?: string[];
  /** Per-request timeout in seconds. */
  timeoutSeconds?: number;
  /** Description shown in Pi's system prompt. */
  description?: string;
}

export const CORTEX_MCP_DEFAULT_BASE_URL = "http://127.0.0.1:8787";
export const CORTEX_MCP_DEFAULT_COMMAND = "npx";
export const CORTEX_MCP_DEFAULT_ARGS = ["-y", "@mocaos/cortex-mcp"] as const;
export const CORTEX_MCP_DEFAULT_DESCRIPTION = "Cortex v2 institutional memory";
export const CORTEX_MCP_DEFAULT_TIMEOUT_SECONDS = 60;

const SERVER_NAME_PATTERN = /^[A-Za-z0-9_-]+$/;

export function createCortexPiMcpConfig(options: CortexPiMcpOptions = {}): CortexPiMcpConfig {
  const transport = options.transport ?? "both";
  if (transport !== "stdio" && transport !== "http" && transport !== "both") {
    throw new Error(`createCortexPiMcpConfig: unknown transport "${String(transport)}"`);
  }

  const baseUrl = normalizeBaseUrl(options.baseUrl ?? CORTEX_MCP_DEFAULT_BASE_URL);
  const serverName = validateServerName(options.serverName ?? "cortex");
  const timeout = normalizeTimeout(options.timeoutSeconds);
  const description = options.description ?? CORTEX_MCP_DEFAULT_DESCRIPTION;
  const mcpServers: Record<string, McpServerEntry> = {};

  if (transport === "http" || transport === "both") {
    mcpServers[serverName] = httpEntry(baseUrl, options.apiKey, timeout, description);
  }

  if (transport === "stdio" || transport === "both") {
    const stdioName = validateServerName(`${serverName}-local`);
    mcpServers[stdioName] = stdioEntry(options, baseUrl, timeout, description);
  }

  return { mcpServers };
}

/**
 * Serialize the config for a `.pi/mcp.json` (project) or
 * `~/.pi/agent/mcp.json` (user) file.
 */
export function serializeCortexPiMcpConfig(
  options: CortexPiMcpOptions = {},
  space = 2,
): string {
  return JSON.stringify(createCortexPiMcpConfig(options), null, space);
}

/**
 * Register the same servers in-process, without writing `mcp.json`.
 *
 * Pi connects servers registered during extension load when the session
 * starts, together with the configured ones.
 */
export function createCortexPiMcpExtension(options: CortexPiMcpOptions = {}): ExtensionFactory {
  const config = createCortexPiMcpConfig(options);
  return (pi: ExtensionAPI): void => {
    if (typeof pi.registerMcpServer !== "function") {
      throw new Error(
        "@mocaos/cortex-pi: this Pi host does not expose registerMcpServer(); write .pi/mcp.json instead",
      );
    }
    for (const [name, entry] of Object.entries(config.mcpServers)) {
      pi.registerMcpServer(name, entry);
    }
  };
}

function httpEntry(
  baseUrl: string,
  apiKey: string | undefined,
  timeout: number,
  description: string,
): McpServerEntry {
  return {
    url: toMcpUrl(baseUrl),
    headers: {
      "X-API-Key": apiKey?.trim() ? apiKey : "${CORTEX_API_KEY}",
    },
    exposure: "direct",
    timeout,
    description,
  };
}

function stdioEntry(
  options: CortexPiMcpOptions,
  baseUrl: string,
  timeout: number,
  description: string,
): McpServerEntry {
  const env: Record<string, string> = {
    CORTEX_BASE_URL: baseUrl,
    CORTEX_API_KEY: options.apiKey?.trim() ? options.apiKey : "${CORTEX_API_KEY}",
  };
  if (options.scopeId?.trim()) env.CORTEX_SCOPE = options.scopeId.trim();

  return {
    command: options.command ?? CORTEX_MCP_DEFAULT_COMMAND,
    args: options.args ? [...options.args] : [...CORTEX_MCP_DEFAULT_ARGS],
    env,
    exposure: "direct",
    timeout,
    description,
  };
}

function normalizeBaseUrl(input: string): string {
  const trimmed = String(input ?? "").trim().replace(/\/+$/, "");
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`createCortexPiMcpConfig: baseUrl is not a valid URL: "${input}"`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(
      `createCortexPiMcpConfig: baseUrl must use http or https, got "${parsed.protocol}"`,
    );
  }
  return trimmed;
}

function toMcpUrl(baseUrl: string): string {
  return baseUrl.endsWith("/mcp") ? baseUrl : `${baseUrl}/mcp`;
}

function validateServerName(name: string): string {
  const trimmed = name.trim();
  if (!SERVER_NAME_PATTERN.test(trimmed)) {
    throw new Error(
      `createCortexPiMcpConfig: server name "${name}" must match [A-Za-z0-9_-]+`,
    );
  }
  return trimmed;
}

function normalizeTimeout(value: number | undefined): number {
  if (value === undefined) return CORTEX_MCP_DEFAULT_TIMEOUT_SECONDS;
  if (!Number.isFinite(value) || value <= 0) {
    throw new Error("createCortexPiMcpConfig: timeoutSeconds must be a positive number");
  }
  return value;
}
