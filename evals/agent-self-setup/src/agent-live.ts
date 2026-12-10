/**
 * Optional `--live` agent runner: an OpenAI-compatible chat model that gets the
 * same three things the deterministic agent gets — `SKILL.md`, `/mcp`, and an
 * operator it must ask — and drives the protocol itself.
 *
 * Two pseudo-tools represent the human side of the loop; they are not Cortex
 * tools, they are what a real harness would surface to its user:
 *
 *   - `ask_operator({ sourceId, fields })` → only the fields the operator has
 *   - `delete_upstream({ sourceId, item })` → the operator removes a file from
 *     the upstream server so retraction can be proven
 *
 * `--mock` never touches this file, so the deterministic gate stays zero-key.
 */

import { asArray, asObject, asString, type Json } from "./util.ts";
import type { McpBridge } from "./mcp-client.ts";
import type { PaperlessMock } from "./mocks/paperless.ts";
import type { WebDavMock } from "./mocks/webdav.ts";
import type { SimulatedOperator } from "./operator.ts";
import type { TraceRecorder } from "./trace.ts";

export interface LiveAgentOptions {
  skillText: string;
  bridge: McpBridge;
  operator: SimulatedOperator;
  recorder: TraceRecorder;
  webdav: WebDavMock;
  paperless: PaperlessMock;
  /** OpenAI-compatible base URL, e.g. `http://127.0.0.1:11434/v1`. */
  baseUrl: string;
  apiKey: string;
  model: string;
  maxSteps?: number;
}

const ASK_OPERATOR_TOOL = {
  type: "function",
  function: {
    name: "ask_operator",
    description:
      "Ask the human operator for the credential fields a source needs. Returns only the fields they actually have.",
    parameters: {
      type: "object",
      properties: {
        sourceId: { type: "string" },
        fields: { type: "array", items: { type: "string" } },
      },
      required: ["sourceId", "fields"],
    },
  },
} as const;

const DELETE_UPSTREAM_TOOL = {
  type: "function",
  function: {
    name: "delete_upstream",
    description:
      "Ask the operator to delete one document from an upstream server, so the next sync must retract it.",
    parameters: {
      type: "object",
      properties: {
        sourceId: { type: "string" },
        item: { type: "string" },
      },
      required: ["sourceId", "item"],
    },
  },
} as const;

function toOpenAiTool(tool: Json): Json {
  return {
    type: "function",
    function: {
      name: asString(tool["name"]) ?? "unknown",
      description: asString(tool["description"]) ?? "",
      parameters: asObject(tool["inputSchema"]),
    },
  };
}

export async function runLiveAgent(options: LiveAgentOptions): Promise<void> {
  const { bridge, operator, recorder } = options;
  const tools = asArray((await bridge.listTools())["tools"]).map(asObject).map(toOpenAiTool);

  const systemPrompt = [
    "You are an agent connecting knowledge sources to a Cortex daemon.",
    "You have the shipped SKILL.md below and the daemon's MCP tools. Ask the operator only for what you need.",
    "",
    options.skillText,
  ].join("\n");
  recorder.event({ kind: "note", text: `live agent: ${options.model} at ${options.baseUrl}` });

  const messages: Json[] = [
    { role: "system", content: systemPrompt },
    { role: "user", content: "What can be connected?" },
  ];
  recorder.event({ kind: "prompt", index: 0, text: "What can be connected?" });

  const maxSteps = options.maxSteps ?? 40;
  for (let step = 0; step < maxSteps; step += 1) {
    const body: Json = {
      model: options.model,
      messages,
      tools: [...tools, ASK_OPERATOR_TOOL, DELETE_UPSTREAM_TOOL],
      tool_choice: "auto",
      temperature: 0,
    };
    const response = await fetch(`${options.baseUrl.replace(/\/+$/u, "")}/chat/completions`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...(options.apiKey.length > 0 ? { authorization: `Bearer ${options.apiKey}` } : {}),
      },
      body: JSON.stringify(body),
    });
    const text = await response.text();
    if (!response.ok) throw new Error(`chat/completions answered HTTP ${response.status}: ${text.slice(0, 300)}`);
    const completion = asObject(JSON.parse(text) as unknown);
    const choice = asObject(asArray(completion["choices"])[0]);
    const message = asObject(choice["message"]);
    const content = asString(message["content"]) ?? "";
    const toolCalls = asArray(message["tool_calls"]).map(asObject);
    if (content.length > 0) {
      recorder.event({ kind: "assistant", text: content, sourceIds: [] });
    }
    messages.push(message);
    if (toolCalls.length === 0) return;
    for (const call of toolCalls) {
      const fn = asObject(call["function"]);
      const name = asString(fn["name"]) ?? "";
      const args = parseArguments(asString(fn["arguments"]) ?? "{}");
      const toolCallId = asString(call["id"]) ?? `call_${step}`;
      const result = await executeToolCall(name, args, options);
      messages.push({
        role: "tool",
        tool_call_id: toolCallId,
        content: JSON.stringify(result),
      });
    }
  }
  recorder.event({ kind: "error", text: `live agent hit the ${maxSteps}-step budget` });
}

async function executeToolCall(name: string, args: Json, options: LiveAgentOptions): Promise<Json> {
  const { bridge, operator, recorder } = options;
  if (name === "ask_operator") {
    const sourceId = asString(args["sourceId"]) ?? "";
    const fields = asArray(args["fields"])
      .map((field) => asString(field) ?? "")
      .filter((field) => field.length > 0);
    recorder.event({
      kind: "credential-request",
      sourceId,
      requested: fields,
      required: fields,
      questions: fields.map((key) => `${key}: requested by the model`),
    });
    return operator.ask(
      sourceId,
      fields.map((key) => ({ key, required: true })),
    );
  }
  if (name === "delete_upstream") {
    const sourceId = asString(args["sourceId"]) ?? "";
    const item = asString(args["item"]) ?? "";
    const removed: string[] = [];
    if (sourceId === "webdav" && options.webdav.deleteFile(item)) removed.push(item);
    if (sourceId === "paperless-ngx") {
      const id = Number(item);
      if (Number.isFinite(id) && options.paperless.deleteDoc(id)) removed.push(String(id));
    }
    recorder.event({ kind: "upstream-delete", sourceId, removed });
    return { sourceId, removed };
  }
  const outcome = await bridge.callTool(name, args);
  return outcome.payload;
}

function parseArguments(raw: string): Json {
  try {
    return asObject(JSON.parse(raw) as unknown);
  } catch {
    return {};
  }
}
