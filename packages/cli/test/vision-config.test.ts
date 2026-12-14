/**
 * Vision configuration & capability detector — hermetic proof.
 *
 * Every network interaction is an injected `fetch` that records its calls, so
 * these tests pin three operator-visible contracts without touching a socket:
 *
 *   1. resolution order — explicit option → CORTEX_VISION_* → the builder role
 *      as a fallback → off with the honest reason `vision_unconfigured`;
 *   2. detection — an explicit provider `/models` statement is final, otherwise
 *      exactly one 1×1 PNG chat probe decides (capable / unavailable /
 *      probe_failed) and the verdict is cached per endpoint+model;
 *   3. `/health` safety — `getCachedStatus()` is synchronous, does zero I/O,
 *      and a runtime `markUnavailable()` flips it immediately.
 *
 * Secret hygiene is asserted, not assumed: `endpointLabel` and every
 * `VisionCapabilityStatus` must be free of keys, URLs and userinfo.
 */

import { describe, expect, test } from "bun:test";

import { createModelsFromEnv } from "../src/model-config.ts";
import {
  VISION_PROBE_IMAGE_BASE64,
  VISION_PROBE_IMAGE_DATA_URI,
  VisionCapabilityRegistry,
  explicitVisionFlag,
  isVisionUnsupportedError,
  resolveVisionConfig,
  type VisionRoleConfig,
} from "../src/vision-config.ts";

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

interface RecordedCall {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: Record<string, any> | undefined;
}

function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function errorResponse(body: string, status: number): Response {
  return new Response(body, {
    status,
    headers: { "content-type": "application/json" },
  });
}

function makeFetch(
  handler: (call: RecordedCall) => Response | Promise<Response>,
): { calls: RecordedCall[]; fetchImpl: typeof fetch } {
  const calls: RecordedCall[] = [];
  const fetchImpl = (async (input: any, init?: any) => {
    const call: RecordedCall = {
      url: String(input),
      method: init?.method ?? "GET",
      headers: (init?.headers ?? {}) as Record<string, string>,
      body:
        typeof init?.body === "string"
          ? (JSON.parse(init.body) as Record<string, any>)
          : undefined,
    };
    calls.push(call);
    return handler(call);
  }) as unknown as typeof fetch;
  return { calls, fetchImpl };
}

function dedicatedConfig(overrides: Partial<VisionRoleConfig> = {}): VisionRoleConfig {
  return {
    baseUrl: "http://localhost:7777/v1",
    model: "vision-dedicated",
    endpointLabel: "http://localhost:7777",
    concurrency: 4,
    mode: "dedicated",
    ...overrides,
  };
}

/** A catalogue entry for `model` that states nothing about vision. */
function unstatedCatalogue(model: string): unknown {
  return { data: [{ id: model, object: "model" }] };
}

const builderStack = createModelsFromEnv({
  CORTEX_LLM_BASE_URL: "http://localhost:4000/v1",
  CORTEX_INGEST_MODEL: "builder-model",
});

// ---------------------------------------------------------------------------
// 1. Resolution order
// ---------------------------------------------------------------------------

describe("resolveVisionConfig: resolution order", () => {
  test("explicit option model wins over env and the builder role", () => {
    const config = resolveVisionConfig(
      { CORTEX_VISION_MODEL: "env-vision", CORTEX_LLM_BASE_URL: "http://localhost:4000/v1" },
      builderStack.builderLlm,
      { model: "option-vision" },
    );

    expect(config).toBeDefined();
    expect(config?.model).toBe("option-vision");
    expect(config?.mode).toBe("dedicated");
    expect(config?.baseUrl).toBe("http://localhost:4000/v1");
    expect(config?.endpointLabel).toBe("http://localhost:4000");
    expect(config?.concurrency).toBe(4);
  });

  test("CORTEX_VISION_MODEL wins over the builder fallback", () => {
    const config = resolveVisionConfig(
      { CORTEX_VISION_MODEL: "env-vision" },
      builderStack.builderLlm,
    );

    expect(config?.mode).toBe("dedicated");
    expect(config?.model).toBe("env-vision");
    expect(config?.baseUrl).toBe("http://localhost:4000/v1");
  });

  test("falls back to the builder role verbatim (zero extra env vars)", () => {
    const builder = createModelsFromEnv({
      CORTEX_INGEST_BASE_URL: "http://builder.local:8080/v1",
      CORTEX_INGEST_MODEL: "builder-model",
      CORTEX_INGEST_API_KEY: "builder-key",
    }).builderLlm;

    const config = resolveVisionConfig({}, builder);
    expect(config).toEqual({
      baseUrl: "http://builder.local:8080/v1",
      model: "builder-model",
      apiKey: "builder-key",
      endpointLabel: "http://builder.local:8080",
      concurrency: 4,
      mode: "fallback",
    });
  });

  test("CORTEX_BUILDER_* aliases also provide the fallback", () => {
    const builder = createModelsFromEnv({
      CORTEX_LLM_BASE_URL: "http://shared:1234/v1",
      CORTEX_BUILDER_MODEL: "builder-alias",
    }).builderLlm;

    const config = resolveVisionConfig({}, builder);
    expect(config?.mode).toBe("fallback");
    expect(config?.model).toBe("builder-alias");
  });

  test("empty CORTEX_VISION_MODEL is unset, not a model named ''", () => {
    const config = resolveVisionConfig({ CORTEX_VISION_MODEL: "   " }, builderStack.builderLlm);
    expect(config?.mode).toBe("fallback");
    expect(config?.model).toBe("builder-model");
  });

  test("nothing configured is off with an honest reason", () => {
    expect(resolveVisionConfig({})).toBeUndefined();
    expect(
      new VisionCapabilityRegistry().getCachedStatus(undefined),
    ).toEqual({
      active: false,
      mode: "off",
      model: null,
      concurrency: 0,
      reason: "vision_unconfigured",
    });
  });
});

// ---------------------------------------------------------------------------
// 2. Per-role overrides vs inherited shared values
// ---------------------------------------------------------------------------

describe("resolveVisionConfig: per-role overrides", () => {
  test("CORTEX_VISION_* overrides the shared CORTEX_LLM_* values", () => {
    const config = resolveVisionConfig({
      CORTEX_VISION_MODEL: "vision-a",
      CORTEX_VISION_BASE_URL: "https://vision.example.com/v1",
      CORTEX_VISION_API_KEY: "vision-key",
      CORTEX_VISION_CONCURRENCY: "8",
      CORTEX_LLM_BASE_URL: "http://localhost:4000/v1",
      CORTEX_LLM_API_KEY: "shared-key",
    });

    expect(config).toMatchObject({
      baseUrl: "https://vision.example.com/v1",
      apiKey: "vision-key",
      concurrency: 8,
      mode: "dedicated",
      model: "vision-a",
      endpointLabel: "https://vision.example.com",
    });
  });

  test("inherits the shared key and clamps concurrency to 64", () => {
    const config = resolveVisionConfig({
      CORTEX_VISION_MODEL: "vision-a",
      CORTEX_LLM_BASE_URL: "http://localhost:4000/v1",
      CORTEX_LLM_API_KEY: "shared-key",
      CORTEX_VISION_CONCURRENCY: "512",
    });

    expect(config?.apiKey).toBe("shared-key");
    expect(config?.concurrency).toBe(64);
    expect(config?.endpointLabel).toBe("http://localhost:4000");
  });

  test("caller options beat every env value", () => {
    const config = resolveVisionConfig(
      {
        CORTEX_VISION_MODEL: "env-model",
        CORTEX_VISION_BASE_URL: "http://env:1111/v1",
        CORTEX_VISION_API_KEY: "env-key",
        CORTEX_VISION_CONCURRENCY: "2",
      },
      undefined,
      {
        model: "opt-model",
        baseUrl: "http://opt:2222/v1",
        apiKey: "opt-key",
        concurrency: 3,
      },
    );

    expect(config).toMatchObject({
      model: "opt-model",
      baseUrl: "http://opt:2222/v1",
      apiKey: "opt-key",
      concurrency: 3,
      endpointLabel: "http://opt:2222",
    });
  });

  test("a dedicated model with no base URL names both variables", () => {
    expect(() => resolveVisionConfig({ CORTEX_VISION_MODEL: "vision-a" })).toThrow(
      "CORTEX_VISION_BASE_URL (or CORTEX_LLM_BASE_URL) is required alongside CORTEX_VISION_MODEL",
    );
    expect(() => resolveVisionConfig({}, undefined, { model: "vision-a" })).toThrow(
      /CORTEX_VISION_BASE_URL \(or CORTEX_LLM_BASE_URL\)/u,
    );
  });

  test("the builder base URL satisfies a dedicated model", () => {
    const config = resolveVisionConfig(
      { CORTEX_VISION_MODEL: "vision-a" },
      { baseUrl: "http://builder.local:8080/v1", model: "builder-model" },
    );
    expect(config?.mode).toBe("dedicated");
    expect(config?.baseUrl).toBe("http://builder.local:8080/v1");
  });

  test("invalid CORTEX_VISION_CONCURRENCY is an operator error", () => {
    for (const value of ["abc", "0", "-2", "1.5"]) {
      expect(() =>
        resolveVisionConfig({
          CORTEX_VISION_MODEL: "vision-a",
          CORTEX_LLM_BASE_URL: "http://localhost:4000/v1",
          CORTEX_VISION_CONCURRENCY: value,
        }),
      ).toThrow("CORTEX_VISION_CONCURRENCY must be a positive integer");
    }
  });

  test("invalid option concurrency is an operator error too", () => {
    const env = {
      CORTEX_VISION_MODEL: "vision-a",
      CORTEX_LLM_BASE_URL: "http://localhost:4000/v1",
    };
    expect(() => resolveVisionConfig(env, undefined, { concurrency: 0 })).toThrow(
      /concurrency must be a positive integer/u,
    );
    expect(() => resolveVisionConfig(env, undefined, { concurrency: 2.5 })).toThrow(
      /concurrency must be a positive integer/u,
    );
  });

  test("the fallback honours CORTEX_VISION_CONCURRENCY without new keys", () => {
    const config = resolveVisionConfig(
      { CORTEX_VISION_CONCURRENCY: "16" },
      builderStack.builderLlm,
    );
    expect(config?.mode).toBe("fallback");
    expect(config?.concurrency).toBe(16);
  });
});

// ---------------------------------------------------------------------------
// 3. Provider /models metadata
// ---------------------------------------------------------------------------

describe("probeCapability: /models metadata", () => {
  test("Venice supportsVision: true is capable with zero chat calls", async () => {
    const config = dedicatedConfig({
      baseUrl: "https://api.venice.ai/api/v1",
      endpointLabel: "https://api.venice.ai",
      apiKey: "venice-key",
    });
    const { calls, fetchImpl } = makeFetch((call) => {
      expect(call.url).toBe("https://api.venice.ai/api/v1/models");
      expect(call.method).toBe("GET");
      expect(call.headers.authorization).toBe("Bearer venice-key");
      return jsonResponse({
        data: [
          { id: "other-model", model_spec: { capabilities: { supportsVision: false } } },
          {
            id: "vision-dedicated",
            model_spec: { capabilities: { supportsVision: true } },
          },
        ],
      });
    });

    const status = await new VisionCapabilityRegistry().probeCapability(config, { fetchImpl });
    expect(status).toEqual({
      active: true,
      mode: "dedicated",
      model: "vision-dedicated",
      concurrency: 4,
      reason: null,
    });
    expect(calls).toHaveLength(1);
    expect(calls.every((call) => call.url.endsWith("/models"))).toBe(true);
  });

  test("Venice supportsVision: false is unavailable with zero chat calls", async () => {
    const config = dedicatedConfig({
      baseUrl: "https://api.venice.ai/api/v1",
      endpointLabel: "https://api.venice.ai",
    });
    const { calls, fetchImpl } = makeFetch(() =>
      jsonResponse({
        data: [
          { id: "vision-dedicated", model_spec: { capabilities: { supportsVision: false } } },
        ],
      }),
    );

    const status = await new VisionCapabilityRegistry().probeCapability(config, { fetchImpl });
    expect(status).toEqual({
      active: false,
      mode: "off",
      model: "vision-dedicated",
      concurrency: 4,
      reason: "vision_unavailable",
    });
    expect(calls).toHaveLength(1);
  });

  test("non-Venice explicit flags are believed in either direction", async () => {
    const statements: Array<{ entry: Record<string, unknown>; active: boolean }> = [
      { entry: { capabilities: { supportsVision: true } }, active: true },
      { entry: { capabilities: { vision: true } }, active: true },
      { entry: { supports_vision: true }, active: true },
      { entry: { architecture: { modality: "text+image->text" } }, active: true },
      { entry: { architecture: { input_modalities: ["text", "image"] } }, active: true },
      { entry: { capabilities: { supportsVision: false } }, active: false },
      { entry: { capabilities: { vision: false } }, active: false },
      { entry: { supports_vision: false }, active: false },
      { entry: { architecture: { modality: "text" } }, active: false },
      { entry: { architecture: { input_modalities: ["text"] } }, active: false },
    ];

    for (const { entry, active } of statements) {
      let chats = 0;
      const { fetchImpl } = makeFetch((call) => {
        if (call.url.endsWith("/chat/completions")) chats += 1;
        return jsonResponse({ data: [{ id: "vision-dedicated", ...entry }] });
      });

      const status = await new VisionCapabilityRegistry().probeCapability(
        dedicatedConfig(),
        { fetchImpl },
      );
      expect(status.active).toBe(active);
      expect(status.reason).toBe(active ? null : "vision_unavailable");
      expect(chats).toBe(0);
    }
  });

  test("no statement about the configured model means 'undecided', not 'capable'", async () => {
    const { calls, fetchImpl } = makeFetch((call) =>
      call.url.endsWith("/models")
        ? jsonResponse({
            data: [{ id: "some-other-model", capabilities: { vision: true } }],
          })
        : errorResponse("upstream exploded", 500),
    );

    const status = await new VisionCapabilityRegistry().probeCapability(
      dedicatedConfig(),
      { fetchImpl },
    );
    expect(calls.map((call) => call.url)).toEqual([
      "http://localhost:7777/v1/models",
      "http://localhost:7777/v1/chat/completions",
    ]);
    expect(status.reason).toBe("vision_probe_failed");
  });
});

// ---------------------------------------------------------------------------
// 4. Fallback 1×1 PNG chat probe
// ---------------------------------------------------------------------------

describe("probeCapability: 1×1 PNG probe", () => {
  test("HTTP 200 proves vision and sends a bounded image request", async () => {
    const { calls, fetchImpl } = makeFetch((call) =>
      call.url.endsWith("/models")
        ? jsonResponse(unstatedCatalogue("vision-dedicated"))
        : jsonResponse({ choices: [{ message: { content: "OK" } }] }),
    );

    const status = await new VisionCapabilityRegistry().probeCapability(
      dedicatedConfig({ apiKey: "secret-key" }),
      { fetchImpl },
    );

    expect(status).toEqual({
      active: true,
      mode: "dedicated",
      model: "vision-dedicated",
      concurrency: 4,
      reason: null,
    });
    expect(calls).toHaveLength(2);

    const chat = calls[1]!;
    expect(chat.url).toBe("http://localhost:7777/v1/chat/completions");
    expect(chat.method).toBe("POST");
    expect(chat.headers.authorization).toBe("Bearer secret-key");
    expect(chat.body?.max_tokens).toBe(16);
    expect(chat.body?.model).toBe("vision-dedicated");

    const parts = chat.body?.messages?.[0]?.content as Array<Record<string, any>>;
    expect(parts[0]).toEqual({ type: "text", text: "Reply with the single word OK." });
    expect(parts[1]).toEqual({
      type: "image_url",
      image_url: { url: VISION_PROBE_IMAGE_DATA_URI },
    });

    // vLLM/SGLang knob for a self-hosted OpenAI-compatible endpoint.
    expect(chat.body?.chat_template_kwargs).toEqual({ enable_thinking: false });
    expect(chat.body?.reasoning_effort).toBeUndefined();
  });

  test("Venice hosts get reasoning_effort instead of chat_template_kwargs", async () => {
    const { calls, fetchImpl } = makeFetch((call) =>
      call.url.endsWith("/models")
        ? jsonResponse(unstatedCatalogue("vision-dedicated"))
        : jsonResponse({ choices: [{ message: { content: "OK" } }] }),
    );

    await new VisionCapabilityRegistry().probeCapability(
      dedicatedConfig({
        baseUrl: "https://api.venice.ai/api/v1",
        endpointLabel: "https://api.venice.ai",
      }),
      { fetchImpl },
    );

    const chat = calls[1]!;
    expect(chat.body?.reasoning_effort).toBe("none");
    expect(chat.body?.chat_template_kwargs).toBeUndefined();
  });

  test("400 'does not support image input' is unavailable", async () => {
    const { calls, fetchImpl } = makeFetch((call) =>
      call.url.endsWith("/models")
        ? jsonResponse(unstatedCatalogue("vision-dedicated"))
        : errorResponse(
            JSON.stringify({
              error: { message: "This model does not support image input" },
            }),
            400,
          ),
    );

    const status = await new VisionCapabilityRegistry().probeCapability(
      dedicatedConfig(),
      { fetchImpl },
    );
    expect(status.active).toBe(false);
    expect(status.mode).toBe("off");
    expect(status.reason).toBe("vision_unavailable");
    expect(calls).toHaveLength(2);
  });

  test("a 5xx is probe_failed, not a vision verdict", async () => {
    const { fetchImpl } = makeFetch((call) =>
      call.url.endsWith("/models")
        ? jsonResponse(unstatedCatalogue("vision-dedicated"))
        : errorResponse("upstream exploded", 500),
    );

    const status = await new VisionCapabilityRegistry().probeCapability(
      dedicatedConfig(),
      { fetchImpl },
    );
    expect(status).toEqual({
      active: false,
      mode: "off",
      model: "vision-dedicated",
      concurrency: 4,
      reason: "vision_probe_failed",
    });
  });

  test("/models outage still falls through to the chat probe", async () => {
    const { calls, fetchImpl } = makeFetch((call) =>
      call.url.endsWith("/models")
        ? errorResponse("catalogue offline", 503)
        : jsonResponse({ choices: [{ message: { content: "OK" } }] }),
    );

    const status = await new VisionCapabilityRegistry().probeCapability(
      dedicatedConfig(),
      { fetchImpl },
    );
    expect(status.active).toBe(true);
    expect(calls).toHaveLength(2);
  });

  test("network failure on both steps is probe_failed", async () => {
    const fetchImpl = (async () => {
      throw new Error("ECONNREFUSED");
    }) as unknown as typeof fetch;

    const status = await new VisionCapabilityRegistry().probeCapability(
      dedicatedConfig(),
      { fetchImpl },
    );
    expect(status.reason).toBe("vision_probe_failed");
  });

  test("a timeout aborts the probe and reports probe_failed", async () => {
    const hanging = (async (_input: any, init?: any) => {
      await new Promise<void>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => {
          reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
        });
      });
      return jsonResponse({});
    }) as unknown as typeof fetch;

    const status = await new VisionCapabilityRegistry().probeCapability(
      dedicatedConfig(),
      { fetchImpl: hanging, timeoutMs: 5 },
    );
    expect(status.reason).toBe("vision_probe_failed");
  });

  test("a stalled body cannot outlive the timeout (headers alone prove nothing)", async () => {
    let calls = 0;
    const stalling = (async () => {
      calls += 1;
      // Headers resolve immediately; the body never enqueues and never closes.
      return new Response(new ReadableStream<Uint8Array>({ start() {} }));
    }) as unknown as typeof fetch;

    const started = Date.now();
    const status = await new VisionCapabilityRegistry().probeCapability(
      dedicatedConfig(),
      { fetchImpl: stalling, timeoutMs: 50 },
    );
    const elapsed = Date.now() - started;

    expect(status.reason).toBe("vision_probe_failed");
    expect(calls).toBe(2); // catalogue + chat both stalled and timed out
    expect(elapsed).toBeLessThan(300);
  });

  test("a caller abort mid-body settles fast and never poisons the cache", async () => {
    const controller = new AbortController();
    const stalling = (async () =>
      new Response(new ReadableStream<Uint8Array>({ start() {} }))) as unknown as typeof fetch;
    const registry = new VisionCapabilityRegistry();
    const config = dedicatedConfig();

    const pending = registry.probeCapability(config, {
      fetchImpl: stalling,
      timeoutMs: 5_000,
      signal: controller.signal,
    });
    await new Promise((resolve) => setTimeout(resolve, 10));
    controller.abort();
    const started = Date.now();
    const status = await pending;

    expect(Date.now() - started).toBeLessThan(300);
    expect(status.reason).toBe("vision_probe_failed");
    // The abort is not a fact about the endpoint: nothing may be cached.
    expect(registry.cachedVerdict(config)).toBeUndefined();
    expect(registry.getCachedStatus(config).active).toBe(true);
  });

  test("an already-aborted caller signal does not poison the cache either", async () => {
    const config = dedicatedConfig();
    const registry = new VisionCapabilityRegistry();
    const controller = new AbortController();
    controller.abort();
    const abortAware = (async (_input: any, init?: any) => {
      if (init?.signal?.aborted) {
        throw Object.assign(new Error("aborted"), { name: "AbortError" });
      }
      return jsonResponse({});
    }) as unknown as typeof fetch;

    const aborted = await registry.probeCapability(config, {
      fetchImpl: abortAware,
      signal: controller.signal,
    });
    expect(aborted.reason).toBe("vision_probe_failed");
    expect(registry.cachedVerdict(config)).toBeUndefined();

    // A later, non-aborted probe still runs and succeeds: the role was never
    // disabled by the cancellation.
    const healthy = makeFetch((call) =>
      call.url.endsWith("/models")
        ? jsonResponse(unstatedCatalogue("vision-dedicated"))
        : jsonResponse({ choices: [{ message: { content: "OK" } }] }),
    );
    const recovered = await registry.probeCapability(config, { fetchImpl: healthy.fetchImpl });
    expect(recovered.active).toBe(true);
    expect(recovered.reason).toBeNull();
    expect(healthy.calls).toHaveLength(2);
  });

  test("the verdict is cached per (baseUrl, model): second call is 0 requests", async () => {
    const { calls, fetchImpl } = makeFetch((call) =>
      call.url.endsWith("/models")
        ? jsonResponse(unstatedCatalogue("vision-dedicated"))
        : jsonResponse({ choices: [{ message: { content: "OK" } }] }),
    );
    const registry = new VisionCapabilityRegistry();

    const first = await registry.probeCapability(dedicatedConfig(), { fetchImpl });
    expect(first.active).toBe(true);
    expect(calls).toHaveLength(2);

    // Same endpoint with a trailing slash — normalized to the same cache key.
    const second = await registry.probeCapability(
      dedicatedConfig({ baseUrl: "http://localhost:7777/v1/" }),
      { fetchImpl },
    );
    expect(second).toEqual(first);
    expect(calls).toHaveLength(2);

    // A different model is a different verdict and does probe again.
    await registry.probeCapability(dedicatedConfig({ model: "vision-dedicated-2" }), {
      fetchImpl,
    });
    expect(calls).toHaveLength(4);
  });

  test("force re-probes and can upgrade a cached unavailable verdict", async () => {
    let allowImage = false;
    const { calls, fetchImpl } = makeFetch((call) =>
      call.url.endsWith("/models")
        ? jsonResponse(unstatedCatalogue("vision-dedicated"))
        : allowImage
          ? jsonResponse({ choices: [{ message: { content: "OK" } }] })
          : errorResponse("model does not support image input", 400),
    );
    const registry = new VisionCapabilityRegistry();

    const first = await registry.probeCapability(dedicatedConfig(), { fetchImpl });
    expect(first.reason).toBe("vision_unavailable");
    expect(calls).toHaveLength(2);

    // Cached: still unavailable, no new requests.
    expect(await registry.probeCapability(dedicatedConfig(), { fetchImpl })).toEqual(first);
    expect(calls).toHaveLength(2);

    allowImage = true;
    const forced = await registry.probeCapability(dedicatedConfig(), {
      fetchImpl,
      force: true,
    });
    expect(forced.active).toBe(true);
    expect(forced.reason).toBeNull();
    expect(calls).toHaveLength(4);
  });
});

// ---------------------------------------------------------------------------
// 5. /health safety: synchronous, O(1), latched by the runtime
// ---------------------------------------------------------------------------

describe("getCachedStatus: health-safe and runtime-latched", () => {
  test("is synchronous and performs zero I/O", () => {
    const original = globalThis.fetch;
    let fetched = 0;
    globalThis.fetch = (async () => {
      fetched += 1;
      return jsonResponse({});
    }) as unknown as typeof fetch;

    try {
      const registry = new VisionCapabilityRegistry();
      const config = dedicatedConfig();

      const status = registry.getCachedStatus(config);
      expect(status instanceof Promise).toBe(false);
      expect((status as unknown as { then?: unknown }).then).toBeUndefined();
      expect(status.active).toBe(true);

      registry.markUnavailable(config);
      for (let index = 0; index < 100; index += 1) {
        expect(registry.getCachedStatus(config).reason).toBe("vision_unavailable");
      }
      expect(registry.cachedVerdict(config)).toBe("unavailable");
    } finally {
      globalThis.fetch = original;
    }

    // `getCachedStatus` never reached the stubbed global fetch.
    expect(fetched).toBe(0);
  });

  test("an unprobed configured role reports active without a socket", () => {
    const registry = new VisionCapabilityRegistry();
    expect(registry.getCachedStatus(dedicatedConfig())).toEqual({
      active: true,
      mode: "dedicated",
      model: "vision-dedicated",
      concurrency: 4,
      reason: null,
    });
    expect(registry.getCachedStatus(dedicatedConfig({ mode: "fallback" }))).toEqual({
      active: true,
      mode: "fallback",
      model: "vision-dedicated",
      concurrency: 4,
      reason: null,
    });
    expect(registry.cachedVerdict(dedicatedConfig())).toBeUndefined();
  });

  test("markUnavailable flips /health immediately, markCapable flips it back", () => {
    const registry = new VisionCapabilityRegistry();
    const config = dedicatedConfig({ mode: "fallback" });

    expect(registry.markUnavailable(config)).toEqual({
      active: false,
      mode: "off",
      model: "vision-dedicated",
      concurrency: 4,
      reason: "vision_unavailable",
    });
    expect(registry.getCachedStatus(config).active).toBe(false);

    expect(registry.markCapable(config)).toEqual({
      active: true,
      mode: "fallback",
      model: "vision-dedicated",
      concurrency: 4,
      reason: null,
    });
    expect(registry.getCachedStatus(config).reason).toBeNull();
  });

  test("markUnavailable is latch-only and scoped per endpoint+model", () => {
    const registry = new VisionCapabilityRegistry();
    const a = dedicatedConfig({ model: "model-a" });
    const b = dedicatedConfig({ model: "model-b", baseUrl: "http://other:9999/v1" });

    registry.markUnavailable(a);
    expect(registry.getCachedStatus(a).reason).toBe("vision_unavailable");
    expect(registry.getCachedStatus(b).reason).toBeNull();
    expect(registry.getCachedStatus(b).active).toBe(true);

    expect(registry.markUnavailable(undefined).reason).toBe("vision_unconfigured");
    expect(registry.markCapable(undefined).mode).toBe("off");
  });

  test("a failed probe is cached and reported without re-probing", async () => {
    const { calls, fetchImpl } = makeFetch(() => errorResponse("boom", 500));
    const registry = new VisionCapabilityRegistry();

    const probed = await registry.probeCapability(dedicatedConfig(), { fetchImpl });
    expect(probed.reason).toBe("vision_probe_failed");
    const callCount = calls.length;

    expect(registry.getCachedStatus(dedicatedConfig()).reason).toBe("vision_probe_failed");
    expect(await registry.probeCapability(dedicatedConfig(), { fetchImpl })).toEqual(probed);
    expect(calls).toHaveLength(callCount);
  });

  test("a startup blip is retried after the probe_failed TTL", async () => {
    let healthy = false;
    const { calls, fetchImpl } = makeFetch((call) =>
      call.url.endsWith("/models")
        ? jsonResponse(unstatedCatalogue("vision-dedicated"))
        : healthy
          ? jsonResponse({ choices: [{ message: { content: "OK" } }] })
          : errorResponse("upstream exploded", 500),
    );
    // Registry-level override: the retry window is a policy, not a magic number.
    const registry = new VisionCapabilityRegistry({ probeFailedTtlMs: 0 });
    const config = dedicatedConfig();

    const first = await registry.probeCapability(config, { fetchImpl });
    expect(first.reason).toBe("vision_probe_failed");
    expect(calls).toHaveLength(2);

    // Past the TTL the next call re-probes on its own and recovers.
    healthy = true;
    const recovered = await registry.probeCapability(config, { fetchImpl });
    expect(recovered.active).toBe(true);
    expect(recovered.reason).toBeNull();
    expect(calls).toHaveLength(4);
  });

  test("the retry TTL can also be set per probe call", async () => {
    let healthy = false;
    const { calls, fetchImpl } = makeFetch((call) =>
      call.url.endsWith("/models")
        ? jsonResponse(unstatedCatalogue("vision-dedicated"))
        : healthy
          ? jsonResponse({ choices: [{ message: { content: "OK" } }] })
          : errorResponse("upstream exploded", 500),
    );
    const registry = new VisionCapabilityRegistry(); // default 30 s window
    const config = dedicatedConfig();

    expect((await registry.probeCapability(config, { fetchImpl })).reason).toBe(
      "vision_probe_failed",
    );
    expect(calls).toHaveLength(2);

    // Default policy: still cached and reported as probe_failed.
    expect((await registry.probeCapability(config, { fetchImpl })).reason).toBe(
      "vision_probe_failed",
    );
    expect(calls).toHaveLength(2);

    healthy = true;
    const recovered = await registry.probeCapability(config, {
      fetchImpl,
      probeFailedTtlMs: 0,
    });
    expect(recovered.active).toBe(true);
    expect(calls).toHaveLength(4);
  });
});

// ---------------------------------------------------------------------------
// 6. Secret hygiene
// ---------------------------------------------------------------------------

describe("secret hygiene", () => {
  test("endpointLabel is the origin only", () => {
    const config = resolveVisionConfig({
      CORTEX_VISION_MODEL: "vision-a",
      CORTEX_VISION_BASE_URL: "http://user:pass@localhost:4000/v1?api_key=leaky",
      CORTEX_VISION_API_KEY: "top-secret-key",
    });

    expect(config?.endpointLabel).toBe("http://localhost:4000");
    expect(config?.endpointLabel).not.toContain("top-secret-key");
    expect(config?.endpointLabel).not.toContain("pass");
    expect(config?.endpointLabel).not.toContain("leaky");
    expect(config?.endpointLabel).not.toContain("/v1");
  });

  test("a scheme-less host:port yields an http origin, never 'null'", () => {
    const config = resolveVisionConfig({
      CORTEX_VISION_MODEL: "vision-a",
      CORTEX_VISION_BASE_URL: "localhost:8080",
    });
    expect(config?.endpointLabel).toBe("http://localhost:8080");
    expect(config?.endpointLabel).not.toBe("null");

    const withPath = resolveVisionConfig({
      CORTEX_VISION_MODEL: "vision-a",
      CORTEX_VISION_BASE_URL: "localhost:8080/v1",
    });
    expect(withPath?.endpointLabel).toBe("http://localhost:8080");
  });

  test("an unparseable base URL never leaks userinfo", () => {
    const config = resolveVisionConfig({
      CORTEX_VISION_MODEL: "vision-a",
      CORTEX_VISION_BASE_URL: "ht tp://user:pass@host/v1",
    });

    expect(config?.endpointLabel).not.toContain("null");
    expect(config?.endpointLabel).not.toContain("pass");
    expect(config?.endpointLabel).not.toContain("user");
    expect(config?.endpointLabel).toContain("host");
  });

  test("VisionCapabilityStatus never carries a URL, key or key path", async () => {
    const config = dedicatedConfig({
      baseUrl: "https://api.venice.ai/api/v1",
      endpointLabel: "https://api.venice.ai",
      apiKey: "top-secret-key",
    });
    const { fetchImpl } = makeFetch(() =>
      jsonResponse({
        data: [{ id: "vision-dedicated", model_spec: { capabilities: { supportsVision: true } } }],
      }),
    );

    const status = await new VisionCapabilityRegistry().probeCapability(config, { fetchImpl });
    expect(Object.keys(status).sort()).toEqual([
      "active",
      "concurrency",
      "mode",
      "model",
      "reason",
    ]);
    const serialized = JSON.stringify(status);
    expect(serialized).not.toContain("top-secret-key");
    expect(serialized).not.toContain("http");
    expect(serialized).not.toContain("api/v1");

    const off = new VisionCapabilityRegistry().markUnavailable(config);
    expect(JSON.stringify(off)).not.toContain("top-secret-key");
    expect(JSON.stringify(off)).not.toContain("http");
  });

  test("the probe image is a real 1×1 PNG", () => {
    const bytes = Buffer.from(VISION_PROBE_IMAGE_BASE64, "base64");
    expect(bytes.subarray(0, 8)).toEqual(
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    );
    // IHDR width/height at bytes 16..24.
    expect(bytes.readUInt32BE(16)).toBe(1);
    expect(bytes.readUInt32BE(20)).toBe(1);
    expect(VISION_PROBE_IMAGE_DATA_URI.startsWith("data:image/png;base64,")).toBe(true);
    expect(VISION_PROBE_IMAGE_DATA_URI).not.toContain("data:image/png;base64,data");
  });
});

// ---------------------------------------------------------------------------
// Primitive classifiers (exported for runtime latching)
// ---------------------------------------------------------------------------

describe("isVisionUnsupportedError", () => {
  test("matches explicit vision-capability phrases", () => {
    expect(isVisionUnsupportedError(400, "This model does not support image input")).toBe(true);
    expect(isVisionUnsupportedError(422, "multimodal input unsupported")).toBe(true);
    expect(isVisionUnsupportedError(404, "vision modality not supported by model")).toBe(true);
    expect(isVisionUnsupportedError(400, "model does not accept images")).toBe(true);
    expect(isVisionUnsupportedError(400, "This is a text-only model")).toBe(true);
    expect(isVisionUnsupportedError(400, "not a vision model")).toBe(true);
    expect(isVisionUnsupportedError(400, "'image_url' is not supported")).toBe(true);
    expect(
      isVisionUnsupportedError(400, '{"error":"unsupported image_url content part"}'),
    ).toBe(true);
  });

  test("auth, billing and rate-limit bodies are never a vision verdict", () => {
    expect(isVisionUnsupportedError(400, "invalid image api key")).toBe(false);
    expect(isVisionUnsupportedError(400, "Unauthorized")).toBe(false);
    expect(isVisionUnsupportedError(400, "Forbidden: image input rejected")).toBe(false);
    expect(isVisionUnsupportedError(400, "quota exceeded for image requests")).toBe(false);
    expect(
      isVisionUnsupportedError(400, "rate limit reached; image input not supported"),
    ).toBe(false);
    expect(isVisionUnsupportedError(401, "does not support image input")).toBe(false);
    expect(isVisionUnsupportedError(403, "does not support image input")).toBe(false);
    expect(isVisionUnsupportedError(429, "does not support image input")).toBe(false);
  });

  test("format-only and audio-only complaints are not vision verdicts", () => {
    expect(isVisionUnsupportedError(400, "Unsupported modality: audio")).toBe(false);
    expect(isVisionUnsupportedError(400, "unsupported image format: image/webp")).toBe(false);
    expect(isVisionUnsupportedError(400, "audio input is not supported")).toBe(false);
  });

  test("never mistakes unrelated failures for a vision verdict", () => {
    expect(isVisionUnsupportedError(404, "model not found")).toBe(false);
    expect(isVisionUnsupportedError(400, "invalid api key")).toBe(false);
    expect(
      isVisionUnsupportedError(400, '{"error":{"type":"invalid_image","message":"bad image"}}'),
    ).toBe(false);
    expect(isVisionUnsupportedError(500, "does not support image input")).toBe(false);
    expect(isVisionUnsupportedError(200, "does not support image input")).toBe(false);
  });
});

describe("explicitVisionFlag", () => {
  test("returns undefined when the provider states nothing", () => {
    expect(explicitVisionFlag({ id: "m" })).toBeUndefined();
    expect(explicitVisionFlag({ id: "m", capabilities: {} })).toBeUndefined();
    expect(
      explicitVisionFlag({ id: "m", architecture: { input_modalities: [] } }),
    ).toBeUndefined();
  });

  test("reads Venice's nested model_spec capability", () => {
    expect(
      explicitVisionFlag({ model_spec: { capabilities: { supportsVision: true } } }),
    ).toBe(true);
    expect(
      explicitVisionFlag({ model_spec: { capabilities: { supportsVision: false } } }),
    ).toBe(false);
  });
});
