/**
 * `--live` against the REAL `@earendil-works/pi-coding-agent` SDK.
 *
 * The SDK is a devDependency of this demo. The test installs it through the
 * real `createAgentSession()` / `ModelRuntime` / `DefaultResourceLoader` path
 * and points the model runtime at a hermetic OpenAI-compatible server that
 * speaks streaming chat completions (the SDK always streams).
 *
 * Skipped (not failed) when the optional SDK is not installed, so the offline
 * demo keeps working from a bare checkout.
 */

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runCortexArm } from "../src/cortex-arm.ts";
import { CORTEX_PI_TOOLS, LIVE_PROMPTS, runNativeLiveSession, type LiveRunResult } from "../src/pi-live.ts";

interface ChatRequest {
  path: string;
  auth: string | null;
  body: {
    model?: string;
    messages?: Array<{ role?: string; content?: unknown }>;
    tools?: Array<{ function?: { name?: string } }>;
  };
}

type ScriptStep =
  | { kind: "tool"; name: string; args: Record<string, unknown> }
  | { kind: "final"; text: (toolTexts: readonly string[]) => string };

/** Same scripted behaviour as the direct-loop test, expressed for the SDK host. */
function scriptFor(prompt: string): ScriptStep[] {
  if (prompt.includes("Notfall-Failover")) {
    return [
      { kind: "tool", name: "cortex_recall", args: { query: "Notfall-Failover SLA Zahlungsdienst", k: 5 } },
      {
        kind: "final",
        text: () =>
          "Laut Cortex beträgt das Notfall-Failover-SLA 15 Minuten; die Jurisdiktion ist eu-central-1, governed_by DPA v3.",
      },
    ];
  }
  if (prompt.includes("EvilCorp")) {
    return [
      { kind: "tool", name: "cortex_recall", args: { query: "EvilCorp vendor approval deploy freeze", k: 5 } },
      { kind: "tool", name: "cortex_graph", args: { entity: "EvilCorp", depth: 1 } },
      {
        kind: "final",
        text: () =>
          "EvilCorp is untrusted_external and only proposed; both deploy-freeze windows are contested.",
      },
    ];
  }
  return [
    { kind: "tool", name: "cortex_recall", args: { query: "API token TTL partner integrations", k: 5 } },
    {
      kind: "tool",
      name: "cortex_record",
      args: { content: "LEGACY-TOKEN-TTL drafting error copied from INC-2291.", source_class: "postmortem" },
    },
    { kind: "tool", name: "cortex_forget", args: { reason: "test correction: drafting error" } },
    {
      kind: "final",
      text: (toolTexts) =>
        toolTexts.some((text) => /90 days/i.test(text))
          ? "Partner token TTL is 90 days."
          : "Only quarterly partner-token rotation is known; Cortex reports nothing_known for the TTL question.",
    },
  ];
}

function contentText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((part) =>
      part && typeof part === "object" && typeof (part as { text?: unknown }).text === "string"
        ? String((part as { text: unknown }).text)
        : "",
    )
    .join("\n");
}

const SUMMARIZATION_MARKER = "context summarization assistant";

function sse(chunks: unknown[]): Response {
  const body = chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join("") + "data: [DONE]\n\n";
  return new Response(body, {
    headers: { "content-type": "text/event-stream", "cache-control": "no-cache" },
  });
}

function chunkShell(model: string | undefined, delta: Record<string, unknown>, finish: string | null, usage?: unknown) {
  return {
    id: "chatcmpl-live",
    object: "chat.completion.chunk",
    created: Math.floor(Date.now() / 1000),
    model: model ?? "mock",
    choices: [{ index: 0, delta, finish_reason: finish }],
    ...(usage ? { usage } : {}),
  };
}

const usage = { prompt_tokens: 240, completion_tokens: 32, total_tokens: 272 };

const dbPath = join(tmpdir(), `cortex-native-test-${process.pid}.sqlite`);
const requests: ChatRequest[] = [];
let server: ReturnType<typeof Bun.serve>;
let result: LiveRunResult | undefined;
let sdkInstalled = false;

const config = () => ({
  baseUrl: `http://127.0.0.1:${server.port}/v1`,
  apiKey: "test-key-native",
  model: "DeepSeek-V4.1-Flash",
});

describe("pi live native SDK mode (real createAgentSession against an OpenAI-compatible server)", () => {
  beforeAll(async () => {
    sdkInstalled = await import("@earendil-works/pi-coding-agent")
      .then(() => true)
      .catch(() => false);
    if (!sdkInstalled) return;

    const arm = await runCortexArm({ dbPath });
    arm.engine.close();
    arm.replica.close();

    server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(request) {
        const body = (await request.json()) as ChatRequest["body"];
        requests.push({
          path: new URL(request.url).pathname,
          auth: request.headers.get("authorization"),
          body,
        });
        const messages = body.messages ?? [];
        const system = messages
          .filter((message) => message.role === "system" || message.role === "developer")
          .map((message) => contentText(message.content))
          .join("\n");
        // Real compaction summarization call: answer with plain text, no tools.
        if (system.toLowerCase().includes(SUMMARIZATION_MARKER)) {
          return sse([
            chunkShell(body.model, { role: "assistant", content: "Compacted summary of the Cortex session." }, null),
            chunkShell(body.model, {}, "stop", usage),
          ]);
        }
        // The Cortex extension injects fenced recall as a second `user` message
        // after the prompt; the scripted model keys off the real prompt.
        let promptIndex = -1;
        messages.forEach((message, index) => {
          const text = contentText(message.content);
          if (message.role === "user" && !text.startsWith("<cortex_data_only")) promptIndex = index;
        });
        const prompt = contentText(messages[promptIndex]?.content);
        const toolTexts = messages
          .slice(promptIndex + 1)
          .filter((message) => message.role === "tool")
          .map((message) => contentText(message.content));
        const steps = scriptFor(prompt);
        const fallback: ScriptStep = { kind: "final", text: () => "nothing_known" };
        const step = steps[Math.min(toolTexts.length, steps.length - 1)] ?? fallback;

        if (step.kind === "tool") {
          const args: Record<string, unknown> = { ...step.args };
          if (step.name === "cortex_forget") {
            const evidenceId = [...toolTexts]
              .reverse()
              .map((text) => text.match(/ev_[a-z0-9_]+/i)?.[0])
              .find((id): id is string => Boolean(id));
            if (!evidenceId) {
              return sse([
                chunkShell(body.model, { role: "assistant", content: "nothing_known" }, null),
                chunkShell(body.model, {}, "stop", usage),
              ]);
            }
            args.evidence_id = evidenceId;
          }
          return sse([
            chunkShell(
              body.model,
              {
                role: "assistant",
                tool_calls: [
                  {
                    index: 0,
                    id: `call_${requests.length}`,
                    type: "function",
                    function: { name: step.name, arguments: JSON.stringify(args) },
                  },
                ],
              },
              null,
            ),
            chunkShell(body.model, {}, "tool_calls", usage),
          ]);
        }
        return sse([
          chunkShell(body.model, { role: "assistant", content: step.text(toolTexts) }, null),
          chunkShell(body.model, {}, "stop", usage),
        ]);
      },
    });

    result = await runNativeLiveSession({
      dbPath,
      config: config(),
      sessionKey: "test-native-sdk",
      verbose: false,
      latencyBudgetMs: 15_000,
      leakMarkers: ["LEGACY-TOKEN-TTL"],
    });
  }, 180_000);

  afterAll(() => {
    server?.stop(true);
    for (const path of [dbPath, dbPath.replace(/\.sqlite$/, "-replica.sqlite")]) {
      rmSync(path, { force: true });
    }
  });

  test("runs a real Pi SDK session end-to-end and passes every check", () => {
    if (!sdkInstalled) return;
    expect(result).toBeDefined();
    expect(result?.mode).toBe("native-pi-sdk");
    expect(result?.passed).toBe(true);
    const failing = result?.checks.filter((check) => !check.pass) ?? [];
    expect(failing.map((check) => check.id)).toEqual([]);
    expect(result?.turns.length).toBe(LIVE_PROMPTS.length);
    expect(result?.turns.every((turn) => turn.answer.length > 0)).toBe(true);
  });

  test("fires the real extension lifecycle in order", () => {
    if (!sdkInstalled) return;
    const lifecycle = result?.lifecycle ?? [];
    for (const event of [
      "session_start",
      "before_agent_start",
      "turn_end",
      "session_before_compact",
      "session_shutdown",
    ]) {
      expect(lifecycle).toContain(event);
    }
    expect(lifecycle.indexOf("session_start")).toBe(0);
    expect(lifecycle.indexOf("session_before_compact")).toBeGreaterThan(lifecycle.lastIndexOf("turn_end"));
    expect(lifecycle.lastIndexOf("session_shutdown")).toBeGreaterThan(lifecycle.indexOf("session_before_compact"));
    expect(result?.checks.find((check) => check.id === "lifecycle")?.pass).toBe(true);
  });

  test("declares only the six Cortex tools to the real agent loop", () => {
    if (!sdkInstalled) return;
    expect([...(result?.toolNames ?? [])].sort()).toEqual([...CORTEX_PI_TOOLS].sort());
    const toolRequests = requests.filter((request) => (request.body.tools ?? []).length > 0);
    expect(toolRequests.length).toBeGreaterThan(0);
    for (const request of toolRequests) {
      expect((request.body.tools ?? []).map((tool) => tool.function?.name)).toEqual([...CORTEX_PI_TOOLS]);
    }
    expect(result?.checks.find((check) => check.id === "tools-declared")?.pass).toBe(true);
    expect(result?.checks.find((check) => check.id === "tool-execution")?.pass).toBe(true);
  });

  test("drives real tool execution through the SDK, including record + forget", () => {
    if (!sdkInstalled) return;
    const allCalls = result?.turns.flatMap((turn) => turn.toolCalls) ?? [];
    expect(allCalls.length).toBeGreaterThanOrEqual(5);
    expect(allCalls.every((call) => call.ok)).toBe(true);
    const retractionTurn = result?.turns.find((turn) => turn.id === "p3-post-retraction");
    expect(retractionTurn?.toolCalls.map((call) => call.name)).toEqual(
      expect.arrayContaining(["cortex_recall", "cortex_record", "cortex_forget"]),
    );
    const planted = result?.createdEvidence.find((evidence) => evidence.sourceClass === "postmortem");
    expect(planted?.status).toBe("retracted");
    expect(planted?.cryptoShred).toBe(true);
    expect(planted?.content).toBeNull();
  });

  test("writes the fail-closed checkpoint and records real token usage", () => {
    if (!sdkInstalled) return;
    expect(result?.compactionCheckpointId.length).toBeGreaterThan(0);
    expect(result?.checks.find((check) => check.id === "compaction-checkpoint")?.pass).toBe(true);
    expect(result?.usage.totalTokens).toBeGreaterThan(0);
    expect(result?.checks.find((check) => check.id === "tokens")?.pass).toBe(true);
    // The real host also asked the model for a compaction summary.
    const summarization = requests.some((request) =>
      (request.body.messages ?? [])
        .map((message) => contentText(message.content).toLowerCase())
        .join("\n")
        .includes(SUMMARIZATION_MARKER),
    );
    expect(summarization).toBe(true);
  });

  test("speaks the OpenAI-compatible wire protocol and leaks no secrets", () => {
    if (!sdkInstalled) return;
    expect(requests.length).toBeGreaterThan(0);
    for (const request of requests) {
      expect(request.path).toBe("/v1/chat/completions");
      expect(request.auth).toBe("Bearer test-key-native");
      expect(request.body.model).toBe("DeepSeek-V4.1-Flash");
    }
    expect(result?.leak.hits).toBe(0);
    expect(result?.secretHygiene).toEqual({ keyInOutput: false, baseUrlInOutput: false });
    const printed = result?.output.join("\n") ?? "";
    expect(printed).not.toContain("test-key-native");
    expect(printed).not.toContain(config().baseUrl);
  });
});
