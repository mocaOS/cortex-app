/**
 * Minimal MCP client: JSON-RPC 2.0 over the daemon's Streamable-HTTP `/mcp`.
 *
 * The agent under test gets exactly this bridge plus `SKILL.md`. Everything it
 * learns about the product has to come back through `tools/list` and
 * `tools/call`, which is what makes the eval a real self-setup proof instead of
 * a hardcoded script.
 *
 * Both directions are recorded into the trace byte-for-byte. A `tools/call`
 * argument object may legitimately carry a raw `token` / `password` / `secrets`
 * value; those exact values are declared as allowed on the request entry only.
 */

import {
  asArray,
  asObject,
  asString,
  type Json,
} from "./util.ts";
import { credentialValuesInArgs, type TraceRecorder } from "./trace.ts";

export interface ToolCallOutcome {
  name: string;
  /** `true` iff the daemon answered without `isError` and without `success:false`. */
  ok: boolean;
  payload: Json;
  text: string;
  isError: boolean;
}

export interface McpBridgeOptions {
  /** Absolute `/mcp` endpoint, e.g. `http://127.0.0.1:4321/mcp`. */
  url: string;
  apiKey?: string;
  recorder: TraceRecorder;
}

const MCP_PROTOCOL_VERSION = "2025-06-18";

export class McpBridge {
  private nextId = 1;
  readonly calls: Array<{ name: string; args: Json; ok: boolean }> = [];
  private readonly url: string;
  private readonly apiKey: string | undefined;
  private readonly recorder: TraceRecorder;

  constructor(options: McpBridgeOptions) {
    this.url = options.url;
    this.apiKey = options.apiKey;
    this.recorder = options.recorder;
  }

  async initialize(): Promise<Json> {
    return this.rpc("initialize", {
      protocolVersion: MCP_PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: { name: "cortex-agent-self-setup-eval", version: "1.0.0" },
    });
  }

  async listTools(): Promise<Json> {
    const result = await this.rpc("tools/list", {});
    return asObject(result);
  }

  /** Call one MCP tool and parse its `content[0].text` JSON payload. */
  async callTool(name: string, args: Json): Promise<ToolCallOutcome> {
    const action = asString(args["action"]) ?? null;
    const allowed = credentialValuesInArgs(args);
    this.recorder.event({ kind: "tool-call", name, action, args }, allowed);

    let result: Json;
    try {
      result = await this.rpc(
        "tools/call",
        { name, arguments: args },
        `tools/call ${name}${action !== null ? ` (${action})` : ""}`,
        allowed,
      );
    } catch (error) {
      const text = error instanceof Error ? error.message : String(error);
      this.recorder.event({ kind: "error", text: `tools/call ${name} failed: ${text}` });
      this.calls.push({ name, args, ok: false });
      throw error;
    }

    const content = asArray(result["content"]);
    const first = asObject(content[0]);
    const text = typeof first["text"] === "string" ? first["text"] : "";
    const payload = parsePayload(text);
    const isError = result["isError"] === true;
    const ok = !isError && payload["success"] !== false;
    this.calls.push({ name, args, ok });
    this.recorder.event({ kind: "tool-result", name, action, ok, payload });
    if (!ok) {
      const message = asString(payload["message"]) ?? asString(payload["code"]) ?? "tool reported failure";
      this.recorder.event({ kind: "error", text: `${name}${action ? `:${action}` : ""} → ${message}` });
    }
    return { name, ok, payload, text, isError };
  }

  private async rpc(
    method: string,
    params: Json,
    label = method,
    allowedSecrets: readonly string[] = [],
  ): Promise<Json> {
    const id = this.nextId;
    this.nextId += 1;
    const message: Json = { jsonrpc: "2.0", id, method, params };
    const body = JSON.stringify(message);
    this.recorder.record("mcp-request", label, body, allowedSecrets);

    const headers: Record<string, string> = {
      "content-type": "application/json",
      "x-cortex-mcp-surface": "legacy-extended",
    };
    if (this.apiKey !== undefined) headers["x-api-key"] = this.apiKey;
    const response = await fetch(this.url, { method: "POST", headers, body });
    const text = await response.text();
    this.recorder.record("mcp-response", `${label} → ${response.status}`, text);
    if (text.length === 0) {
      throw new Error(`MCP ${label} returned an empty body (HTTP ${response.status})`);
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      throw new Error(`MCP ${label} returned non-JSON (HTTP ${response.status})`);
    }
    const envelope = asObject(parsed);
    const error = asObject(envelope["error"]);
    if (Object.keys(error).length > 0) {
      const messageText = asString(error["message"]) ?? "JSON-RPC error";
      this.recorder.event({ kind: "error", text: `MCP ${label} → ${messageText}` });
      throw new Error(`MCP ${label} failed: ${messageText}`);
    }
    return asObject(envelope["result"]);
  }
}

function parsePayload(text: string): Json {
  if (text.length === 0) return {};
  try {
    return asObject(JSON.parse(text));
  } catch {
    return {};
  }
}
