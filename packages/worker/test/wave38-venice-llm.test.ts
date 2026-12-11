/**
 * Wave 38.1 (P2) — first-class Venice transport + polite 429 backoff, and the
 * restored explicit extraction-wire preamble.
 *
 * Live Venice probes (the evidence this slice is built on):
 *
 *  - `chat_template_kwargs: { enable_thinking: false }` → HTTP 400
 *    (`Unrecognized key(s): 'chat_template_kwargs'`). Venice is not a
 *    Qwen/DeepSeek template endpoint and never accepts that key.
 *  - Without `venice_parameters: { include_venice_system_prompt: false }`,
 *    Venice prepends **1,103 tokens** of default persona system prompt to
 *    every extraction call — paid on every one of a run's calls.
 *  - `{ venice_parameters: { include_venice_system_prompt: false },
 *    reasoning_effort: "none" }` answers HTTP 200 with `reasoning_tokens: 0`
 *    on BOTH `deepseek-v4-1-flash-1017-uncensored` and `qwen-4-35b-a3b`.
 *
 * Four proofs, all hermetic (injected fetch, zero network, disk-backoff ≤ 2
 * clamped waits of 50 ms):
 *
 *  1. Venice request shape, its one `reasoning_effort` fallback retry and the
 *     remembered rejection — `venice_parameters` always stay.
 *  2. Non-Venice endpoint: 100% byte-identical legacy shape
 *     (`chat_template_kwargs: { enable_thinking: false }`, no `venice_parameters`,
 *     no `reasoning_effort`) including the original 400 fallback.
 *  3. HTTP 429: at most two polite retries, provider hints honoured
 *     (`retry-after` / `x-ratelimit-reset-requests` / exponential) and clamped,
 *     and the caller's `AbortSignal` cuts a backoff wait short immediately.
 *  4. `EXTRACTION_WIRE_PREAMBLE` pins the explicit wire-form contract
 *     (`"answer in indexed wire form"`, `Shape:`, 5-slot verbatim quote) and
 *     stays free of `source="` / `<<<CORTEX_CHUNK`.
 */

import { describe, expect, test } from "bun:test";

import {
  CompilerLlmError,
  MAX_RATE_LIMIT_RETRIES,
  OpenAICompatibleCompilerClient,
  isVeniceEndpointUrl,
  resolveRateLimitWaitMs,
  type CompilerFetch,
} from "../src/llm.ts";
import { EXTRACTION_WIRE_PREAMBLE } from "../src/wire-format.ts";

/* ------------------------------------------------------------------ helpers */

function jsonResponse(
  content: unknown,
  status = 200,
  headers: Record<string, string> = {},
): Response {
  return new Response(
    JSON.stringify({
      choices: [
        { message: { content: typeof content === "string" ? content : JSON.stringify(content) } },
      ],
      usage: { prompt_tokens: 12, completion_tokens: 5 },
    }),
    { status, headers: { "content-type": "application/json", ...headers } },
  );
}

function errorResponse(
  status: number,
  message: string,
  headers: Record<string, string> = {},
): Response {
  return new Response(JSON.stringify({ error: { message } }), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
}

/** Records every request body and answers from a per-attempt script. */
function scriptedFetch(
  script: (attempt: number, body: Record<string, unknown>) => Response,
): { fetchImpl: CompilerFetch; bodies: Array<Record<string, unknown>> } {
  const bodies: Array<Record<string, unknown>> = [];
  const fetchImpl: CompilerFetch = async (_input, init) => {
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    bodies.push(body);
    return script(bodies.length - 1, body);
  };
  return { fetchImpl, bodies };
}

async function captureError(run: () => Promise<unknown>): Promise<unknown> {
  try {
    await run();
  } catch (error) {
    return error;
  }
  throw new Error("expected the call to reject");
}

/* ------------------------------------------- 1. Venice request shape */

describe("Wave 38.1 — Venice compiler endpoint", () => {
  test("sends venice_parameters + reasoning_effort, never chat_template_kwargs", async () => {
    const { fetchImpl, bodies } = scriptedFetch(() =>
      jsonResponse({ v: 1, e: [], t: [], c: [] }),
    );
    const client = new OpenAICompatibleCompilerClient({
      baseUrl: "https://api.venice.ai/api/v1",
      model: "deepseek-v4-1-flash-1017-uncensored",
      apiKey: "venice-key",
      fetch: fetchImpl,
    });

    const completion = await client.completeJson("system", "user");
    expect(completion.json).toEqual({ v: 1, e: [], t: [], c: [] });
    expect(bodies).toHaveLength(1);
    // `include_venice_system_prompt: false` avoids the 1,103-token default
    // persona system prompt Venice would otherwise prepend on every call.
    expect(bodies[0]?.venice_parameters).toEqual({ include_venice_system_prompt: false });
    // `reasoning_effort: "none"` is Venice's thinking-off switch.
    expect(bodies[0]?.reasoning_effort).toBe("none");
    // Venice answers HTTP 400 to this key, so it must never be sent there.
    expect(bodies[0]?.chat_template_kwargs).toBeUndefined();
  });

  test("a 400 naming reasoning_effort retries once without it, keeping venice_parameters, and remembers the rejection", async () => {
    const { fetchImpl, bodies } = scriptedFetch((attempt) =>
      attempt === 0
        ? errorResponse(400, "Unrecognized key(s): 'reasoning_effort'")
        : jsonResponse({ v: 1, t: [] }),
    );
    const client = new OpenAICompatibleCompilerClient({
      baseUrl: "https://api.venice.ai/api/v1",
      model: "qwen-4-35b-a3b",
      fetch: fetchImpl,
    });

    const first = await client.completeJson("system", "user");
    expect(first.json).toEqual({ v: 1, t: [] });
    expect(bodies).toHaveLength(2);
    // First attempt: the full Venice shape.
    expect(bodies[0]?.venice_parameters).toEqual({ include_venice_system_prompt: false });
    expect(bodies[0]?.reasoning_effort).toBe("none");
    expect(bodies[0]?.chat_template_kwargs).toBeUndefined();
    // Fallback attempt: only `reasoning_effort` is dropped — the system-prompt
    // suppression must survive, it is not the rejected parameter.
    expect(bodies[1]?.venice_parameters).toEqual({ include_venice_system_prompt: false });
    expect(bodies[1]?.reasoning_effort).toBeUndefined();
    expect(bodies[1]?.chat_template_kwargs).toBeUndefined();

    // The rejection is remembered for the whole client: the next call starts
    // without `reasoning_effort` and still suppresses the Venice persona.
    await client.completeJson("system", "user-2");
    expect(bodies).toHaveLength(3);
    expect(bodies[2]?.venice_parameters).toEqual({ include_venice_system_prompt: false });
    expect(bodies[2]?.reasoning_effort).toBeUndefined();
    expect(bodies[2]?.chat_template_kwargs).toBeUndefined();
  });

  test("disableThinking: false keeps venice_parameters but sends no reasoning_effort", async () => {
    const { fetchImpl, bodies } = scriptedFetch(() => jsonResponse({ ok: true }));
    const client = new OpenAICompatibleCompilerClient({
      baseUrl: "https://api.venice.ai/api/v1",
      model: "qwen-4-35b-a3b",
      fetch: fetchImpl,
      disableThinking: false,
    });

    await client.completeJson("system", "user");
    expect(bodies[0]?.venice_parameters).toEqual({ include_venice_system_prompt: false });
    expect(bodies[0]?.reasoning_effort).toBeUndefined();
    expect(bodies[0]?.chat_template_kwargs).toBeUndefined();
  });

  test("a Venice 400 unrelated to reasoning_effort is a plain http_error", async () => {
    const { fetchImpl, bodies } = scriptedFetch(() =>
      errorResponse(400, "model not found"),
    );
    const client = new OpenAICompatibleCompilerClient({
      baseUrl: "https://api.venice.ai/api/v1",
      model: "missing-model",
      fetch: fetchImpl,
    });

    const error = await captureError(() => client.completeJson("system", "user"));
    expect(error).toBeInstanceOf(CompilerLlmError);
    expect((error as CompilerLlmError).code).toBe("llm.http_error");
    expect((error as CompilerLlmError).details?.status).toBe(400);
    // No doomed fallback retry for an unrelated 400.
    expect(bodies).toHaveLength(1);
  });

  test("isVeniceEndpointUrl matches Venice hosts only and never throws", () => {
    expect(isVeniceEndpointUrl("https://api.venice.ai/api/v1")).toBe(true);
    expect(isVeniceEndpointUrl("https://api.venice.ai/api/v1/chat/completions")).toBe(true);
    expect(isVeniceEndpointUrl("https://API.VENICE.AI/api/v1")).toBe(true);
    expect(isVeniceEndpointUrl("https://eu.venice.ai/api/v1")).toBe(true);
    expect(isVeniceEndpointUrl("https://notvenice.ai/api/v1")).toBe(false);
    expect(isVeniceEndpointUrl("https://venice.ai.evil.example/v1")).toBe(false);
    expect(isVeniceEndpointUrl("https://llm.example.com/v1")).toBe(false);
    expect(isVeniceEndpointUrl("http://localhost:11434/v1")).toBe(false);
    expect(isVeniceEndpointUrl("not a url")).toBe(false);
    expect(isVeniceEndpointUrl("")).toBe(false);
  });
});

/* ------------------------------------- 2. non-Venice endpoint is unchanged */

describe("Wave 38.1 — generic OpenAI-compatible endpoint is byte-identical", () => {
  test("sends chat_template_kwargs and no venice_parameters / reasoning_effort", async () => {
    const { fetchImpl, bodies } = scriptedFetch(() => jsonResponse({ ok: true }));
    const client = new OpenAICompatibleCompilerClient({
      baseUrl: "https://llm.example.com/v1",
      model: "mock-reasoner",
      fetch: fetchImpl,
    });

    await client.completeJson("system", "user");
    expect(bodies).toHaveLength(1);
    expect(bodies[0]?.chat_template_kwargs).toEqual({ enable_thinking: false });
    expect(bodies[0]?.venice_parameters).toBeUndefined();
    expect(bodies[0]?.reasoning_effort).toBeUndefined();
  });

  test("keeps the original chat_template_kwargs 400 fallback and remembers it", async () => {
    const { fetchImpl, bodies } = scriptedFetch((attempt) =>
      attempt === 0
        ? errorResponse(400, "unknown parameter: chat_template_kwargs")
        : jsonResponse({ ok: true }),
    );
    const client = new OpenAICompatibleCompilerClient({
      baseUrl: "https://llm.example.com/v1",
      model: "mock-reasoner",
      fetch: fetchImpl,
    });

    await client.completeJson("system", "user");
    expect(bodies).toHaveLength(2);
    expect(bodies[0]?.chat_template_kwargs).toEqual({ enable_thinking: false });
    expect(bodies[1]?.chat_template_kwargs).toBeUndefined();
    // Venice-only keys never leak into a generic endpoint.
    expect(bodies[1]?.venice_parameters).toBeUndefined();
    expect(bodies[1]?.reasoning_effort).toBeUndefined();

    await client.completeJson("system", "user-2");
    expect(bodies).toHaveLength(3);
    expect(bodies[2]?.chat_template_kwargs).toBeUndefined();
  });
});

/* ------------------------------------------------ 3. polite 429 backoff */

describe("Wave 38.1 — polite HTTP 429 backoff", () => {
  test("two 429s are retried and the third answer wins", async () => {
    const { fetchImpl, bodies } = scriptedFetch((attempt) =>
      attempt < 2
        ? errorResponse(429, "rate limited", { "retry-after": "0" })
        : jsonResponse({ v: 1, c: [] }),
    );
    const client = new OpenAICompatibleCompilerClient({
      baseUrl: "https://llm.example.com/v1",
      model: "mock-reasoner",
      fetch: fetchImpl,
    });

    const startedAt = Date.now();
    const completion = await client.completeJson("system", "user");
    const elapsedMs = Date.now() - startedAt;
    expect(completion.json).toEqual({ v: 1, c: [] });
    expect(bodies).toHaveLength(1 + MAX_RATE_LIMIT_RETRIES);
    // A retried request is the same request: the thinking-off flag survives
    // the backoff, it is not silently dropped by the retry path.
    for (const body of bodies) {
      expect(body.chat_template_kwargs).toEqual({ enable_thinking: false });
      expect(body.venice_parameters).toBeUndefined();
    }
    // `retry-after: 0` is clamped to the 50 ms floor, twice — never a hot loop,
    // never a provider-hint stall.
    expect(elapsedMs).toBeLessThan(2_000);
  });

  test("a Venice 429 retry keeps venice_parameters and reasoning_effort", async () => {
    const { fetchImpl, bodies } = scriptedFetch((attempt) =>
      attempt === 0
        ? errorResponse(429, "rate limited", { "retry-after": "0" })
        : jsonResponse({ v: 1, e: [] }),
    );
    const client = new OpenAICompatibleCompilerClient({
      baseUrl: "https://api.venice.ai/api/v1",
      model: "deepseek-v4-1-flash-1017-uncensored",
      fetch: fetchImpl,
    });

    const completion = await client.completeJson("system", "user");
    expect(completion.json).toEqual({ v: 1, e: [] });
    expect(bodies).toHaveLength(2);
    for (const body of bodies) {
      // The 1,103-token persona suppression must survive a throttled retry.
      expect(body.venice_parameters).toEqual({ include_venice_system_prompt: false });
      expect(body.reasoning_effort).toBe("none");
      expect(body.chat_template_kwargs).toBeUndefined();
    }
  });

  test("a third consecutive 429 is a caller-visible http_error", async () => {
    const { fetchImpl, bodies } = scriptedFetch(() =>
      errorResponse(429, "still throttled", {
        "x-ratelimit-reset-requests": String(Date.now() + 60_000),
      }),
    );
    const client = new OpenAICompatibleCompilerClient({
      baseUrl: "https://llm.example.com/v1",
      model: "mock-reasoner",
      fetch: fetchImpl,
      disableThinking: false,
      // Never block the test on the 60 s provider hint.
      maxRateLimitWaitMs: 60,
    });

    const error = await captureError(() => client.completeJson("system", "user"));
    expect(error).toBeInstanceOf(CompilerLlmError);
    expect((error as CompilerLlmError).code).toBe("llm.http_error");
    expect((error as CompilerLlmError).details?.status).toBe(429);
    expect(bodies).toHaveLength(1 + MAX_RATE_LIMIT_RETRIES);
  });

  test("an AbortSignal cuts the backoff wait short immediately", async () => {
    const { fetchImpl, bodies } = scriptedFetch(() =>
      errorResponse(429, "rate limited", { "retry-after": "30" }),
    );
    const client = new OpenAICompatibleCompilerClient({
      baseUrl: "https://llm.example.com/v1",
      model: "mock-reasoner",
      fetch: fetchImpl,
      disableThinking: false,
    });
    const controller = new AbortController();
    const startedAt = Date.now();
    const abortTimer = setTimeout(() => controller.abort(), 10);

    try {
      const error = await captureError(() =>
        client.completeJson("system", "user", 512, controller.signal),
      );
      expect(error).toBeInstanceOf(CompilerLlmError);
      // An operator abort is never reported as a slow endpoint (llm.timeout).
      expect((error as CompilerLlmError).code).toBe("llm.aborted");
    } finally {
      clearTimeout(abortTimer);
    }
    const elapsedMs = Date.now() - startedAt;
    // The provider asked for 30 s; the abort wins after ~10 ms.
    expect(elapsedMs).toBeLessThan(2_000);
    expect(bodies).toHaveLength(1);
  });

  test("an already-aborted signal never issues a request", async () => {
    const { fetchImpl, bodies } = scriptedFetch(() => jsonResponse({ ok: true }));
    const client = new OpenAICompatibleCompilerClient({
      baseUrl: "https://llm.example.com/v1",
      model: "mock-reasoner",
      fetch: fetchImpl,
      disableThinking: false,
    });
    const controller = new AbortController();
    controller.abort();

    const error = await captureError(() =>
      client.completeJson("system", "user", 512, controller.signal),
    );
    expect(error).toBeInstanceOf(CompilerLlmError);
    expect((error as CompilerLlmError).code).toBe("llm.aborted");
    expect(bodies).toHaveLength(0);
  });

  test("resolveRateLimitWaitMs honours the provider hints in the documented order", () => {
    const now = 1_800_000_000_000;
    const headers = (values: Record<string, string>) => new Headers(values);

    // 1. `x-ratelimit-reset-requests` as a future Unix-ms timestamp.
    expect(
      resolveRateLimitWaitMs(
        headers({ "x-ratelimit-reset-requests": String(now + 3_000) }),
        0,
        { now },
      ),
    ).toBe(3_000);
    // A stale timestamp is ignored in favour of `retry-after`.
    expect(
      resolveRateLimitWaitMs(
        headers({
          "x-ratelimit-reset-requests": String(now - 5_000),
          "retry-after": "2",
        }),
        0,
        { now },
      ),
    ).toBe(2_000);
    // 2. `retry-after` in seconds.
    expect(resolveRateLimitWaitMs(headers({ "retry-after": "1" }), 0, { now })).toBe(1_000);
    // 3. Exponential fallback: 1 s, then 2 s.
    expect(resolveRateLimitWaitMs(headers({}), 0, { now })).toBe(1_000);
    expect(resolveRateLimitWaitMs(headers({}), 1, { now })).toBe(2_000);
    expect(resolveRateLimitWaitMs(undefined, 0, { now })).toBe(1_000);
    // Clamped to [50, 15_000] ms.
    expect(resolveRateLimitWaitMs(headers({ "retry-after": "0" }), 0, { now })).toBe(50);
    expect(resolveRateLimitWaitMs(headers({ "retry-after": "999" }), 0, { now })).toBe(15_000);
    expect(
      resolveRateLimitWaitMs(
        headers({ "x-ratelimit-reset-requests": String(now + 3_600_000) }),
        0,
        { now },
      ),
    ).toBe(15_000);
    // Garbage hints fall through to the exponential fallback.
    expect(
      resolveRateLimitWaitMs(
        headers({ "x-ratelimit-reset-requests": "1s", "retry-after": "soon" }),
        1,
        { now },
      ),
    ).toBe(2_000);
    // `maxRateLimitWaitMs` is an operator/test escape hatch, not a hint clamp.
    expect(
      resolveRateLimitWaitMs(headers({ "retry-after": "30" }), 0, {
        now,
        maxRateLimitWaitMs: 0,
      }),
    ).toBe(0);
    expect(
      resolveRateLimitWaitMs(headers({ "retry-after": "30" }), 0, {
        now,
        maxRateLimitWaitMs: 120,
      }),
    ).toBe(120);
  });
});

/* ------------------------------------- 4. restored wire-form preamble */

describe("Wave 38.1 — explicit extraction wire preamble", () => {
  test("carries the explicit wire-form instruction and no fence markers", () => {
    expect(EXTRACTION_WIRE_PREAMBLE.startsWith("cortex/extract-wire@1")).toBe(true);
    // Wave 38-2 dropped these two lines and live telemetry collapsed the wire
    // answer rate (`local-agent` 523 → 14, qwen/deepseek 0/33): they are the
    // instruction the models actually follow.
    expect(EXTRACTION_WIRE_PREAMBLE).toContain("answer in indexed wire form");
    expect(EXTRACTION_WIRE_PREAMBLE).toContain("Shape:");
    // The 5-slot verbatim quote rule is explicit again.
    expect(EXTRACTION_WIRE_PREAMBLE).toContain(
      '["E1","attribute","claim text","exact verbatim quote from chunk",chunk]',
    );
    expect(EXTRACTION_WIRE_PREAMBLE).toContain("copied character-for-character");
    expect(EXTRACTION_WIRE_PREAMBLE).toContain("never drop the quote");
    // The chunk slot accepts `0` or `"0"`, omissible in a one-chunk pack.
    expect(EXTRACTION_WIRE_PREAMBLE).toContain('0 or "0"');
    expect(EXTRACTION_WIRE_PREAMBLE).toContain("one-chunk pack");
    // Prompt-fence invariants: no per-chunk source attribute, no phantom fence.
    expect(EXTRACTION_WIRE_PREAMBLE).not.toContain('source="');
    expect(EXTRACTION_WIRE_PREAMBLE).not.toContain("<<<CORTEX_CHUNK");
  });
});
