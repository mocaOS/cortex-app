/**
 * Wave V1c — multimodal vision client + resumable image backfill.
 *
 * Four families of proofs, all hermetic (injected fetch, fake store/engine,
 * zero network, at most 50 ms of backoff sleep):
 *
 *  1. `OpenAICompatibleVisionClient` builds exactly one `data:<raster>;base64`
 *     URL, applies the Venice (`reasoning_effort: "none"`) vs generic
 *     (`chat_template_kwargs`) thinking-off shape with one remembered fallback,
 *     rejects SVG / `http://` / `data:` references *before* a request, backs off
 *     politely on 429, aborts instantly on `AbortSignal` and maps a text-only
 *     provider to `vision.unsupported`.
 *  2. A live run records derived evidence with `cryptoShred: true`, the image
 *     as `media`, the `vision://` source URI, a `strict` derivation link to the
 *     parent document and grounded relation beliefs whose quotes are verbatim
 *     in the derived Markdown.
 *  3. Idempotence / zero re-billing: the same `image_sha256` in a second
 *     document is a cache hit that still links its own derived evidence.
 *  4. Operational resilience: decorative low-signal images are skipped, one
 *     poisoned image never drops its neighbours, and aborts or a
 *     vision-unavailable provider stop the run cleanly.
 */

import { describe, expect, test } from "bun:test";

import { sha256Hex, type PrincipalKeypair } from "@mocaos/cortex-core";

import {
  CompilerLlmError,
  MAX_RATE_LIMIT_RETRIES,
  type CompilerFetch,
} from "../src/llm.ts";
import {
  OpenAICompatibleVisionClient,
  VISION_CAPTION_SYSTEM_PROMPT,
  VISION_DEFAULT_MAX_TOKENS,
  VISION_PROMPT_HASH,
  VisionBackfillWorker,
  escapeRawNewlinesInJsonStrings,
  formatVisionEvidenceMarkdown,
  formatVisionRelationLine,
  isAllowedVisionRasterMime,
  isVisionUnsupportedProviderError,
  parseCachedVisionCaptionJson,
  parseVisionCaptionPayload,
  salvageTruncatedVisionJson,
  salvageVisionCaptionFromProse,
  VISION_STRICT_JSON_RETRY_REMINDER,
  type VisionCaptionCacheRecord,
  type VisionCaptionCacheWrite,
  type VisionCaptionCompletion,
  type VisionCaptionPayload,
  type VisionCaptionRequestOptions,
  type VisionEnginePort,
  type VisionImageBlob,
  type VisionImageInput,
  type VisionLlmClient,
  type VisionPendingImage,
  type VisionStorePort,
} from "../src/vision.ts";

/* ------------------------------------------------------------------ fixtures */

const SCOPE = "scope-vision";

/** Local "bytes": the client never decodes them, the guard only checks base64. */
const PNG_B64 = Buffer.from("cortex-vision-png-fixture").toString("base64");
const JPEG_B64 = Buffer.from("cortex-vision-jpeg-fixture").toString("base64");

const SHA_A = sha256Hex("image-a");
const SHA_B = sha256Hex("image-b");
const SHA_C = sha256Hex("image-c");
const SHA_SHARED = sha256Hex("image-shared");

function png(suffix = ""): VisionImageInput {
  return { mimeType: "image/png", dataBase64: `${PNG_B64}${suffix}`, imageSha256: SHA_A };
}

function payload(overrides: Partial<VisionCaptionPayload> = {}): VisionCaptionPayload {
  return {
    title: "Checkout flow",
    visible_text: "Ingest API\nVector DB\nOrder service",
    description:
      "The diagram shows the checkout workflow: the Ingest API calls the Vector DB and the Order service.",
    entities: [
      { name: "Ingest API", type: "system" },
      { name: "Vector DB", type: "system" },
    ],
    relations: [{ from: "Ingest API", type: "calls", to: "Vector DB" }],
    confidence: 0.82,
    ...overrides,
  };
}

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
      usage: { prompt_tokens: 120, completion_tokens: 40 },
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
    const attempt = bodies.length;
    bodies.push(body);
    return script(attempt, body);
  };
  return { fetchImpl, bodies };
}

type MessagePart = { type: string; text?: string; image_url?: { url?: string } };
type Message = { role?: string; content?: unknown };

function messagesOf(body: Record<string, unknown>): Message[] {
  return Array.isArray(body.messages) ? (body.messages as Message[]) : [];
}

function userPartsOf(body: Record<string, unknown>): MessagePart[] {
  const user = messagesOf(body)[1];
  return Array.isArray(user?.content) ? (user.content as MessagePart[]) : [];
}

/** The code of a `CompilerLlmError` rejection, or the raw failure label. */
async function rejectionCode(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (error) {
    return error instanceof CompilerLlmError ? error.code : `non-compiler:${String(error)}`;
  }
  return "resolved";
}

/* ------------------------------------------------------------------- client */

describe("OpenAICompatibleVisionClient", () => {
  test("inlines exactly one local data: raster URL and keeps the JSON contract", async () => {
    const { fetchImpl, bodies } = scriptedFetch(() => jsonResponse(payload()));

    const client = new OpenAICompatibleVisionClient({
      baseUrl: "https://api.venice.ai/api/v1",
      model: "vision-model-1",
      fetch: fetchImpl,
      maxRateLimitWaitMs: 50,
    });
    const result = await client.captionImage(png(), {
      meta: { parentSourceUri: "doc.md", pageNumber: 3, mediaName: "checkout.png" },
    });

    expect(bodies).toHaveLength(1);
    const body = bodies[0] as Record<string, unknown>;
    expect(body.model).toBe("vision-model-1");
    expect(body.temperature).toBe(0);
    expect(body.response_format).toEqual({ type: "json_object" });

    const parts = userPartsOf(body);
    expect(parts[0]?.type).toBe("text");
    expect(parts[0]?.text).toContain("doc.md");
    expect(parts[0]?.text).toContain("checkout.png");
    expect(parts[0]?.text).toContain("Page: 3");
    expect(parts[1]?.type).toBe("image_url");
    expect(parts[1]?.image_url?.url).toBe(`data:image/png;base64,${PNG_B64}`);
    expect(parts[1]?.image_url?.url?.startsWith("http")).toBe(false);

    expect(result.payload.title).toBe("Checkout flow");
    expect(result.payload.confidence).toBe(0.82);
    expect(result.usage).toEqual({ inputTokens: 120, outputTokens: 40 });
    expect(client.promptHash).toBe(VISION_PROMPT_HASH);
  });

  test("Venice gets reasoning_effort:none + venice_parameters; generic endpoints get chat_template_kwargs", async () => {
    const venice = scriptedFetch(() => jsonResponse(payload()));
    const veniceClient = new OpenAICompatibleVisionClient({
      baseUrl: "https://api.venice.ai/api/v1",
      model: "venice-vision",
      fetch: venice.fetchImpl,
      maxRateLimitWaitMs: 50,
    });
    await veniceClient.captionImage(png());
    const veniceBody = venice.bodies[0] as Record<string, unknown>;
    expect(veniceBody.reasoning_effort).toBe("none");
    expect(veniceBody.venice_parameters).toEqual({ include_venice_system_prompt: false });
    expect(veniceBody.chat_template_kwargs).toBeUndefined();

    const generic = scriptedFetch(() => jsonResponse(payload()));
    const genericClient = new OpenAICompatibleVisionClient({
      baseUrl: "https://vision.example.com/v1",
      model: "generic-vision",
      fetch: generic.fetchImpl,
      maxRateLimitWaitMs: 50,
    });
    await genericClient.captionImage(png());
    const genericBody = generic.bodies[0] as Record<string, unknown>;
    expect(genericBody.chat_template_kwargs).toEqual({ enable_thinking: false });
    expect(genericBody.reasoning_effort).toBeUndefined();
    expect(genericBody.venice_parameters).toBeUndefined();
  });

  test("one remembered fallback when the endpoint rejects the thinking flag", async () => {
    const generic = scriptedFetch((attempt) =>
      attempt === 0
        ? errorResponse(400, "Unrecognized key(s): 'chat_template_kwargs'")
        : jsonResponse(payload()),
    );
    const genericClient = new OpenAICompatibleVisionClient({
      baseUrl: "https://vision.example.com/v1",
      model: "generic-vision",
      fetch: generic.fetchImpl,
      maxRateLimitWaitMs: 50,
    });
    await genericClient.captionImage(png());
    expect(generic.bodies).toHaveLength(2);
    expect((generic.bodies[1] as Record<string, unknown>).chat_template_kwargs).toBeUndefined();

    // The rejection is remembered: the next call never sends the flag again.
    await genericClient.captionImage(png());
    expect(generic.bodies).toHaveLength(3);
    expect((generic.bodies[2] as Record<string, unknown>).chat_template_kwargs).toBeUndefined();

    const venice = scriptedFetch((attempt) =>
      attempt === 0
        ? errorResponse(400, "reasoning_effort is not supported by this model")
        : jsonResponse(payload()),
    );
    const veniceClient = new OpenAICompatibleVisionClient({
      baseUrl: "https://api.venice.ai/api/v1",
      model: "venice-vision",
      fetch: venice.fetchImpl,
      maxRateLimitWaitMs: 50,
    });
    await veniceClient.captionImage(png());
    expect(venice.bodies).toHaveLength(2);
    const retried = venice.bodies[1] as Record<string, unknown>;
    expect(retried.reasoning_effort).toBeUndefined();
    expect(retried.venice_parameters).toEqual({ include_venice_system_prompt: false });
  });

  test("SSRF guard rejects svg, external URLs and caller-built data: URIs before any request", async () => {
    const { fetchImpl, bodies } = scriptedFetch(() => jsonResponse(payload()));
    const client = new OpenAICompatibleVisionClient({
      baseUrl: "https://vision.example.com/v1",
      model: "generic-vision",
      fetch: fetchImpl,
      maxRateLimitWaitMs: 50,
    });

    expect(isAllowedVisionRasterMime("image/svg+xml")).toBe(false);
    expect(isAllowedVisionRasterMime("IMAGE/PNG; charset=binary")).toBe(true);

    const svg = await rejectionCode(
      client.captionImage({ mimeType: "image/svg+xml", dataBase64: PNG_B64 }),
    );
    expect(svg).toBe("vision.invalid_image");

    const external = await rejectionCode(
      client.captionImage({ mimeType: "image/png", dataBase64: "http://169.254.169.254/latest" }),
    );
    expect(external).toBe("vision.invalid_image");

    const externalHttps = await rejectionCode(
      client.captionImage({ mimeType: "image/png", dataBase64: "https://evil.example/x.png" }),
    );
    expect(externalHttps).toBe("vision.invalid_image");

    const dataUri = await rejectionCode(
      client.captionImage({
        mimeType: "image/png",
        dataBase64: `data:image/png;base64,${PNG_B64}`,
      }),
    );
    expect(dataUri).toBe("vision.invalid_image");

    const empty = await rejectionCode(
      client.captionImage({ mimeType: "image/png", dataBase64: "   " }),
    );
    expect(empty).toBe("vision.invalid_image");

    // Zero sockets for every rejected reference.
    expect(bodies).toHaveLength(0);
  });

  test("retries HTTP 429 politely and clamps the wait", async () => {
    const { fetchImpl, bodies } = scriptedFetch((attempt) =>
      attempt === 0
        ? errorResponse(429, "rate limited", { "retry-after": "0" })
        : jsonResponse(payload()),
    );
    const client = new OpenAICompatibleVisionClient({
      baseUrl: "https://vision.example.com/v1",
      model: "generic-vision",
      fetch: fetchImpl,
      maxRateLimitWaitMs: 50,
    });

    const startedAt = Date.now();
    const result = await client.captionImage(png());
    expect(result.payload.title).toBe("Checkout flow");
    expect(bodies).toHaveLength(2);
    // 0 s hint clamped to the 50 ms floor, never a hot loop.
    expect(Date.now() - startedAt).toBeLessThan(2_000);
    expect(MAX_RATE_LIMIT_RETRIES).toBeGreaterThanOrEqual(1);
  });

  test("a caller abort is llm.aborted immediately, including during 429 backoff", async () => {
    const hanging: CompilerFetch = (_input, init) =>
      new Promise<Response>((_resolve, reject) => {
        const signal = init?.signal;
        if (!signal) return;
        if (signal.aborted) reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
        signal.addEventListener(
          "abort",
          () => reject(Object.assign(new Error("aborted"), { name: "AbortError" })),
          { once: true },
        );
      });
    const client = new OpenAICompatibleVisionClient({
      baseUrl: "https://vision.example.com/v1",
      model: "generic-vision",
      fetch: hanging,
      timeoutMs: 60_000,
      maxRateLimitWaitMs: 50,
    });
    const controller = new AbortController();
    const pending = client.captionImage(png(), { signal: controller.signal });
    controller.abort();
    expect(await rejectionCode(pending)).toBe("llm.aborted");

    // Already-aborted signal never opens a request at all.
    const second = new AbortController();
    second.abort();
    expect(await rejectionCode(client.captionImage(png(), { signal: second.signal }))).toBe(
      "llm.aborted",
    );

    // Abort during the 429 wait cuts the backoff short.
    const limited = scriptedFetch(() => errorResponse(429, "slow down", { "retry-after": "30" }));
    const limitedClient = new OpenAICompatibleVisionClient({
      baseUrl: "https://vision.example.com/v1",
      model: "generic-vision",
      fetch: limited.fetchImpl,
      maxRateLimitWaitMs: 15_000,
    });
    const third = new AbortController();
    const limitedCall = limitedClient.captionImage(png(), { signal: third.signal });
    setTimeout(() => third.abort(), 5);
    expect(await rejectionCode(limitedCall)).toBe("llm.aborted");
    expect(limited.bodies).toHaveLength(1);
  });

  test("maps a text-only provider to vision.unsupported", async () => {
    const { fetchImpl, bodies } = scriptedFetch(() =>
      errorResponse(400, "This model does not support image input"),
    );
    const client = new OpenAICompatibleVisionClient({
      baseUrl: "https://vision.example.com/v1",
      model: "text-only",
      fetch: fetchImpl,
      maxRateLimitWaitMs: 50,
    });
    expect(await rejectionCode(client.captionImage(png()))).toBe("vision.unsupported");
    expect(bodies).toHaveLength(1);
  });

  test("isVisionUnsupportedProviderError only matches model/modality-level statements", () => {
    // A model that genuinely cannot see.
    expect(isVisionUnsupportedProviderError(400, "This model does not support image input")).toBe(
      true,
    );
    expect(isVisionUnsupportedProviderError(400, "does not support vision")).toBe(true);
    expect(isVisionUnsupportedProviderError(400, "this is not a vision model")).toBe(true);
    expect(isVisionUnsupportedProviderError(400, "vision is not supported")).toBe(true);
    expect(isVisionUnsupportedProviderError(422, "unknown modality: image")).toBe(true);
    expect(isVisionUnsupportedProviderError(400, "text-only model")).toBe(true);
    expect(isVisionUnsupportedProviderError(400, "model does not accept images")).toBe(true);
    expect(isVisionUnsupportedProviderError(400, "image input is not supported")).toBe(true);
    expect(isVisionUnsupportedProviderError(422, "multimodal input not supported")).toBe(true);

    // A format-only rejection is a bad image, not a text-only endpoint.
    expect(isVisionUnsupportedProviderError(400, "unsupported image format: image/bmp")).toBe(false);
    expect(isVisionUnsupportedProviderError(400, "unsupported image format: image/webp")).toBe(false);
    expect(isVisionUnsupportedProviderError(400, "unsupported image format: image/gif")).toBe(false);
    expect(isVisionUnsupportedProviderError(400, "unsupported image format: image/svg+xml")).toBe(
      false,
    );
    // "image/png is not supported" is a format complaint, not a blind model.
    expect(isVisionUnsupportedProviderError(400, "image/png is not supported")).toBe(false);

    // Request-shape rejections are our bug, not the model's modality.
    expect(isVisionUnsupportedProviderError(400, "invalid content for image_url: expected object")).toBe(
      false,
    );
    expect(isVisionUnsupportedProviderError(422, "missing required field: schema")).toBe(false);

    // Auth, quota and throttling are not vision statements either.
    expect(isVisionUnsupportedProviderError(400, "invalid api key for image input")).toBe(false);
    expect(isVisionUnsupportedProviderError(400, "unauthorized: vision quota exhausted")).toBe(false);
    expect(isVisionUnsupportedProviderError(422, "rate limit reached for image requests")).toBe(false);

    // Shape guards.
    expect(isVisionUnsupportedProviderError(500, "does not support image input")).toBe(false);
    expect(isVisionUnsupportedProviderError(400, "")).toBe(false);
  });

  test("parses fenced JSON, clamps confidence and normalizes junk arrays", async () => {
    const fenced = `\`\`\`json\n${JSON.stringify({
      title: "  Order service  ",
      visible_text: "Line one  \r\nLine two",
      description: "The order service writes to the Vector DB on checkout.",
      entities: [
        { name: "Order service", type: "system" },
        { name: "Order service", type: "system" },
        { name: "", type: "system" },
        { nope: true },
      ],
      relations: [
        { from: "Order service", type: "writes_to", to: "Vector DB" },
        { from: "Order service", type: "", to: "Vector DB" },
      ],
      confidence: 3.7,
    })}\n\`\`\``;
    const { fetchImpl } = scriptedFetch(() => jsonResponse(fenced));
    const client = new OpenAICompatibleVisionClient({
      baseUrl: "https://vision.example.com/v1",
      model: "generic-vision",
      fetch: fetchImpl,
      maxRateLimitWaitMs: 50,
    });
    const { payload: parsed } = await client.captionImage({
      mimeType: "image/jpeg",
      dataBase64: JPEG_B64,
    });
    expect(parsed.title).toBe("Order service");
    expect(parsed.visible_text).toBe("Line one\nLine two");
    expect(parsed.confidence).toBe(1);
    expect(parsed.entities).toEqual([{ name: "Order service", type: "system" }]);
    expect(parsed.relations).toEqual([
      { from: "Order service", type: "writes_to", to: "Vector DB" },
    ]);

    // A non-object answer is a transport failure, not an empty caption.
    expect(() => parseVisionCaptionPayload(["nope"])).toThrow(/vision.invalid_payload/);
    expect(parseVisionCaptionPayload({ confidence: -4 }).confidence).toBe(0);
  });

  test("cached caption JSON parsing is total: corrupt rows are misses", () => {
    const valid = JSON.stringify(payload());
    expect(parseCachedVisionCaptionJson(valid)?.title).toBe("Checkout flow");
    expect(parseCachedVisionCaptionJson("{truncated")).toBeUndefined();
    expect(parseCachedVisionCaptionJson("")).toBeUndefined();
    expect(parseCachedVisionCaptionJson("[]")).toBeUndefined();
    expect(parseCachedVisionCaptionJson(null)).toBeUndefined();
    expect(parseCachedVisionCaptionJson(42)).toBeUndefined();
    expect(parseCachedVisionCaptionJson('{"confidence": 9}')?.confidence).toBe(1);
  });

  test("the prompt contract is pinned by a deterministic SHA-256", () => {
    expect(VISION_PROMPT_HASH).toBe(sha256Hex(VISION_CAPTION_SYSTEM_PROMPT));
    expect(VISION_PROMPT_HASH).toMatch(/^[0-9a-f]{64}$/);
    expect(VISION_CAPTION_SYSTEM_PROMPT).toContain("visible_text");
    expect(VISION_CAPTION_SYSTEM_PROMPT).toContain("Never invent");
    expect(VISION_CAPTION_SYSTEM_PROMPT).toContain('"confidence":0');
  });

  test("extracts prose-wrapped, trailing-comma and 1-element-array JSON on attempt 1", async () => {
    const cases: Array<{ content: string; title: string }> = [
      {
        content: `Sure! Here is the JSON:\n${JSON.stringify(payload({ title: "Prose wrapped" }))}\nHope that helps.`,
        title: "Prose wrapped",
      },
      {
        content: `{"title":"Comma","visible_text":"","description":"Valid desc with {braces} in string","entities":[],"relations":[],"confidence":0.6,}`,
        title: "Comma",
      },
      {
        content: `[${JSON.stringify(payload({ title: "Array wrapped" }))}]`,
        title: "Array wrapped",
      },
    ];
    for (const entry of cases) {
      const scripted = scriptedFetch(() => jsonResponse(entry.content));
      const client = new OpenAICompatibleVisionClient({
        baseUrl: "https://vision.example.com/v1",
        model: "generic-vision",
        fetch: scripted.fetchImpl,
        maxRateLimitWaitMs: 50,
      });
      const result = await client.captionImage(png());
      expect(scripted.bodies).toHaveLength(1);
      expect(result.payload.title).toBe(entry.title);
      expect(result.formatRetries).toBeUndefined();
      expect(result.salvagedFromProse).toBeUndefined();
    }
  });

  test("one-shot strict JSON retry sums token usage from both calls", async () => {
    const scripted = scriptedFetch((attempt) =>
      attempt === 0
        ? jsonResponse("Not JSON yet")
        : jsonResponse(payload({ title: "Retried caption" })),
    );
    const client = new OpenAICompatibleVisionClient({
      baseUrl: "https://vision.example.com/v1",
      model: "generic-vision",
      fetch: scripted.fetchImpl,
      maxRateLimitWaitMs: 50,
    });
    const result = await client.captionImage(png(), {
      meta: { parentSourceUri: "doc.md" },
    });
    expect(scripted.bodies).toHaveLength(2);
    const retryBody = scripted.bodies[1] as Record<string, unknown>;
    expect(retryBody.response_format).toEqual({ type: "json_object" });
    expect(userPartsOf(retryBody)[0]?.text).toContain(VISION_STRICT_JSON_RETRY_REMINDER);
    expect(result.payload.title).toBe("Retried caption");
    expect(result.formatRetries).toBe(1);
    expect(result.salvagedFromProse).toBeUndefined();
    expect(result.usage).toEqual({ inputTokens: 240, outputTokens: 80 });
  });

  test("strict retry falls back once without response_format on HTTP 400", async () => {
    const scripted = scriptedFetch((attempt) => {
      if (attempt === 0) return jsonResponse("Not JSON yet");
      if (attempt === 1) {
        return errorResponse(400, "response_format is not supported by this model");
      }
      return jsonResponse(payload({ title: "No format fallback" }));
    });
    const client = new OpenAICompatibleVisionClient({
      baseUrl: "https://vision.example.com/v1",
      model: "generic-vision",
      fetch: scripted.fetchImpl,
      maxRateLimitWaitMs: 50,
    });
    const result = await client.captionImage(png());
    expect(scripted.bodies).toHaveLength(3);
    expect((scripted.bodies[1] as Record<string, unknown>).response_format).toEqual({
      type: "json_object",
    });
    expect((scripted.bodies[2] as Record<string, unknown>).response_format).toBeUndefined();
    expect(result.payload.title).toBe("No format fallback");
    expect(result.formatRetries).toBe(1);
    expect(result.usage).toEqual({ inputTokens: 240, outputTokens: 80 });
  });

  test("prose salvage succeeds after retry while empty and refusal answers throw", async () => {
    const prose =
      "A German-language process diagram showing the six-step ERP supplier migration workflow.";
    const proseScript = scriptedFetch(() => jsonResponse(prose));
    const proseClient = new OpenAICompatibleVisionClient({
      baseUrl: "https://vision.example.com/v1",
      model: "generic-vision",
      fetch: proseScript.fetchImpl,
      maxRateLimitWaitMs: 50,
    });
    const salvaged = await proseClient.captionImage(png());
    expect(proseScript.bodies).toHaveLength(2);
    expect(salvaged.salvagedFromProse).toBe(true);
    expect(salvaged.formatRetries).toBe(1);
    expect(salvaged.payload.confidence).toBe(0.5);
    expect(salvaged.payload.description).toBe(prose);
    expect(salvaged.payload.visible_text).toBe("");
    expect(salvaged.payload.entities).toEqual([]);
    expect(salvaged.payload.relations).toEqual([]);
    expect(salvaged.payload.title.length).toBeGreaterThan(0);
    expect(salvaged.usage).toEqual({ inputTokens: 240, outputTokens: 80 });

    expect(salvageVisionCaptionFromProse("")).toBeUndefined();
    expect(salvageVisionCaptionFromProse("too short")).toBeUndefined();
    expect(salvageVisionCaptionFromProse("Sorry, I cannot process images")).toBeUndefined();
    expect(salvageVisionCaptionFromProse("Sorry, I can't process this image")).toBeUndefined();
    expect(salvageVisionCaptionFromProse('{"title":"A","description":')).toBeUndefined();

    for (const content of ["", "Sorry, I cannot process images"]) {
      const scripted = scriptedFetch(() => jsonResponse(content));
      const client = new OpenAICompatibleVisionClient({
        baseUrl: "https://vision.example.com/v1",
        model: "generic-vision",
        fetch: scripted.fetchImpl,
        maxRateLimitWaitMs: 50,
      });
      expect(await rejectionCode(client.captionImage(png()))).toBe("vision.invalid_payload");
      expect(scripted.bodies).toHaveLength(2);
    }
  });

  test("salvages truncated JSON cut off mid-visible_text and mid-entities/relations", () => {
    const cutMidVisible =
      '{"title":"ERP order form","description":"A dense ERP order screen showing one order and its line items.","visible_text":"Order 1001\\nCustomer: ACME\\nItem: Widget';
    const midVisible = salvageTruncatedVisionJson(cutMidVisible);
    expect(midVisible).toBeDefined();
    expect(midVisible?.title).toBe("ERP order form");
    expect(midVisible?.description).toBe(
      "A dense ERP order screen showing one order and its line items.",
    );
    expect(midVisible?.visible_text).toBe("Order 1001\nCustomer: ACME\nItem: Widget");
    expect(midVisible?.confidence).toBe(0.5);
    expect(midVisible?.entities).toEqual([]);
    expect(midVisible?.relations).toEqual([]);

    const cutMidEntities =
      '{"title":"ERP order table","visible_text":"Order 1001\\nCustomer: ACME","description":"A dense ERP order table with customer and line item columns.","confidence":0.8,"entities":[{"name":"Order 1001","type":"order"},{"name":"ACME","type":"customer"},{"name":"Truncated';
    const midEntities = salvageTruncatedVisionJson(cutMidEntities);
    expect(midEntities).toBeDefined();
    expect(midEntities?.title).toBe("ERP order table");
    expect(midEntities?.visible_text).toBe("Order 1001\nCustomer: ACME");
    expect(midEntities?.confidence).toBe(0.8);
    expect(midEntities?.entities).toEqual([
      { name: "Order 1001", type: "order" },
      { name: "ACME", type: "customer" },
    ]);
    expect(midEntities?.relations).toEqual([]);

    const cutMidRelations =
      '{"title":"ERP order table","description":"An order linked to its customer and line items.","visible_text":"Order 1001","confidence":1.9,"entities":[{"name":"Order 1001","type":"order"},{"name":"ACME","type":"customer"}],"relations":[{"from":"Order 1001","type":"belongs_to","to":"ACME"},{"from":"Order 1001","type":"has_item","to":"Wid';
    const midRelations = salvageTruncatedVisionJson(cutMidRelations);
    expect(midRelations).toBeDefined();
    expect(midRelations?.confidence).toBe(1);
    expect(midRelations?.entities).toHaveLength(2);
    expect(midRelations?.relations).toEqual([
      { from: "Order 1001", type: "belongs_to", to: "ACME" },
    ]);

    // Not enough recovered signal is still a miss.
    expect(salvageTruncatedVisionJson('{"title":"A","description":')).toBeUndefined();
    expect(salvageTruncatedVisionJson("plain prose without braces")).toBeUndefined();
  });

  test("repairs raw unescaped newlines inside JSON strings but not structural whitespace", async () => {
    const rawStructural = '{\n  "a": "x\ty"\n}';
    expect(escapeRawNewlinesInJsonStrings(rawStructural)).toBe(
      '{\n  "a": "x\\ty"\n}',
    );

    const rawWithNewlines =
      '{"title":"Line chart","visible_text":"Revenue 2024\nQ1: 10\nQ2: 20","description":"A quarterly revenue line chart with two data points.","entities":[],"relations":[],"confidence":0.7}';
    const scripted = scriptedFetch(() => jsonResponse(rawWithNewlines));
    const client = new OpenAICompatibleVisionClient({
      baseUrl: "https://vision.example.com/v1",
      model: "generic-vision",
      fetch: scripted.fetchImpl,
      maxRateLimitWaitMs: 50,
    });
    const result = await client.captionImage(png());
    expect(scripted.bodies).toHaveLength(1);
    expect(result.formatRetries).toBeUndefined();
    expect(result.salvagedFromTruncatedJson).toBeUndefined();
    expect(result.payload.title).toBe("Line chart");
    expect(result.payload.visible_text).toBe("Revenue 2024\nQ1: 10\nQ2: 20");
    expect(result.payload.confidence).toBe(0.7);
  });

  test("falls back to reasoning_content when message.content is empty", async () => {
    const reasoningPayload = payload({ title: "Reasoned caption" });
    const reasoningResponse = new Response(
      JSON.stringify({
        choices: [
          {
            message: {
              content: "",
              reasoning_content: JSON.stringify(reasoningPayload),
            },
            finish_reason: "stop",
          },
        ],
        usage: { prompt_tokens: 120, completion_tokens: 40 },
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
    const scripted = scriptedFetch(() => reasoningResponse);
    const client = new OpenAICompatibleVisionClient({
      baseUrl: "https://vision.example.com/v1",
      model: "reasoning-vision",
      fetch: scripted.fetchImpl,
      maxRateLimitWaitMs: 50,
    });
    const result = await client.captionImage(png());
    expect(scripted.bodies).toHaveLength(1);
    expect(result.payload.title).toBe("Reasoned caption");
    expect(result.payload.confidence).toBe(0.82);

    // Also handles `message.reasoning` with null `content`.
    const reasoningFieldResponse = new Response(
      JSON.stringify({
        choices: [
          {
            message: {
              content: null,
              reasoning: JSON.stringify(payload({ title: "Reasoning field" })),
            },
          },
        ],
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
    const scripted2 = scriptedFetch(() => reasoningFieldResponse);
    const client2 = new OpenAICompatibleVisionClient({
      baseUrl: "https://vision.example.com/v1",
      model: "reasoning-vision",
      fetch: scripted2.fetchImpl,
      maxRateLimitWaitMs: 50,
    });
    const result2 = await client2.captionImage(png());
    expect(result2.payload.title).toBe("Reasoning field");

    // An empty reasoning_content must not shadow a populated reasoning string.
    const shadowResponse = new Response(
      JSON.stringify({
        choices: [
          {
            message: {
              content: "",
              reasoning_content: "",
              reasoning: JSON.stringify(payload({ title: "Non-empty reasoning fallback" })),
            },
          },
        ],
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
    const scripted3 = scriptedFetch(() => shadowResponse);
    const client3 = new OpenAICompatibleVisionClient({
      baseUrl: "https://vision.example.com/v1",
      model: "reasoning-vision",
      fetch: scripted3.fetchImpl,
      maxRateLimitWaitMs: 50,
    });
    const result3 = await client3.captionImage(png());
    expect(result3.payload.title).toBe("Non-empty reasoning fallback");
  });

  test("strict retry doubles max_tokens (capped at 4096) and includes concise bounds", async () => {
    expect(VISION_DEFAULT_MAX_TOKENS).toBe(2_048);
    const scripted = scriptedFetch((attempt) =>
      attempt === 0
        ? jsonResponse('{"title":"Truncated","visible_text":"partial')
        : jsonResponse(payload({ title: "Complete after bump" })),
    );
    const client = new OpenAICompatibleVisionClient({
      baseUrl: "https://vision.example.com/v1",
      model: "generic-vision",
      fetch: scripted.fetchImpl,
      maxRateLimitWaitMs: 50,
    });
    const result = await client.captionImage(png());
    expect(scripted.bodies).toHaveLength(2);
    expect((scripted.bodies[0] as Record<string, unknown>).max_tokens).toBe(2_048);
    expect((scripted.bodies[1] as Record<string, unknown>).max_tokens).toBe(4_096);
    expect(userPartsOf(scripted.bodies[1] as Record<string, unknown>)[0]?.text).toContain(
      "Keep visible_text under 1500 characters and entities/relations under 12 items",
    );
    expect(result.payload.title).toBe("Complete after bump");
    expect(result.formatRetries).toBe(1);
    expect(result.salvagedFromTruncatedJson).toBeUndefined();

    const doubled = scriptedFetch((attempt) =>
      attempt === 0
        ? jsonResponse("Not JSON yet")
        : jsonResponse(payload({ title: "Doubled" })),
    );
    const doubledClient = new OpenAICompatibleVisionClient({
      baseUrl: "https://vision.example.com/v1",
      model: "generic-vision",
      fetch: doubled.fetchImpl,
      maxTokens: 1_000,
      maxRateLimitWaitMs: 50,
    });
    await doubledClient.captionImage(png());
    expect((doubled.bodies[0] as Record<string, unknown>).max_tokens).toBe(1_000);
    expect((doubled.bodies[1] as Record<string, unknown>).max_tokens).toBe(2_000);
  });

  test("salvages the richer truncated JSON when the retry also truncates", async () => {
    const firstTruncated =
      '{"title":"First pass","description":"Short description.","visible_text":"partial text';
    const secondTruncated =
      '{"title":"Second pass","description":"A richer truncated description recovered on the doubled token retry.","visible_text":"Order 1001\\nCustomer ACME\\nItem Widget\\nTotal 42.00","confidence":0.75,"entities":[{"name":"Order 1001","type":"order"}],"relations":[{"from":"Order 1001","type":"has_item","to":"Widget';
    const scripted = scriptedFetch((attempt) =>
      jsonResponse(attempt === 0 ? firstTruncated : secondTruncated),
    );
    const client = new OpenAICompatibleVisionClient({
      baseUrl: "https://vision.example.com/v1",
      model: "generic-vision",
      fetch: scripted.fetchImpl,
      maxRateLimitWaitMs: 50,
    });
    const result = await client.captionImage(png());
    expect(scripted.bodies).toHaveLength(2);
    expect(result.salvagedFromTruncatedJson).toBe(true);
    expect(result.salvagedFromProse).toBeUndefined();
    expect(result.formatRetries).toBe(1);
    expect(result.payload.title).toBe("Second pass");
    expect(result.payload.visible_text).toBe(
      "Order 1001\nCustomer ACME\nItem Widget\nTotal 42.00",
    );
    expect(result.payload.entities).toEqual([{ name: "Order 1001", type: "order" }]);
    expect(result.payload.confidence).toBe(0.75);
    expect(result.usage).toEqual({ inputTokens: 240, outputTokens: 80 });
  });

  test("unclosed fence/prose never lets an inner complete entity hijack a truncated caption", async () => {
    const truncatedWithCompleteInnerEntity =
      '{"title":"ERP order form","description":"A dense ERP order screen showing an order and its customer.","visible_text":"Order 1001\\nCustomer ACME","entities":[{"name":"Order 1001","type":"order"},{"name":"ACME","type":"customer"}],"relations":[{"from":"Order 1001","type":"belongs_to","to":"AC';
    const wrappedCases = [
      `\`\`\`json\n${truncatedWithCompleteInnerEntity}`,
      `Here is the JSON:\n${truncatedWithCompleteInnerEntity}`,
    ];
    for (const content of wrappedCases) {
      const scripted = scriptedFetch(() => jsonResponse(content));
      const client = new OpenAICompatibleVisionClient({
        baseUrl: "https://vision.example.com/v1",
        model: "generic-vision",
        fetch: scripted.fetchImpl,
        maxRateLimitWaitMs: 50,
      });
      const result = await client.captionImage(png());
      expect(scripted.bodies).toHaveLength(2);
      expect(result.salvagedFromTruncatedJson).toBe(true);
      expect(result.payload.title).toBe("ERP order form");
      expect(result.payload.description).toBe(
        "A dense ERP order screen showing an order and its customer.",
      );
      expect(result.payload.visible_text).toBe("Order 1001\nCustomer ACME");
      expect(result.payload.entities).toEqual([
        { name: "Order 1001", type: "order" },
        { name: "ACME", type: "customer" },
      ]);
      expect(result.payload.relations).toEqual([]);
    }
  });
});

/* -------------------------------------------------------------- fake ports */

const SIGNER: PrincipalKeypair = {
  principalId: "agent:vision-test",
  kind: "agent",
  publicKeyPem: "-----BEGIN PUBLIC KEY-----vision-test",
  privateKeyPem: "-----BEGIN PRIVATE KEY-----vision-test",
  keyId: "key-vision-test",
};

function pendingImage(
  overrides: Partial<VisionPendingImage> & { id: string; imageSha256: string },
): VisionPendingImage {
  return {
    scopeId: SCOPE,
    parentEvidenceId: `ev_parent_${overrides.id}`,
    parentSourceUri: "doc-a.md",
    mimeType: "image/png",
    ...overrides,
  };
}

interface CachedCaptionFixture {
  scopeId: string;
  imageSha256: string;
  modelId: string;
  promptHash: string;
  /** Raw `vision_captions.caption_json` column value. */
  captionJson: string;
}

interface FakeStoreOptions {
  pending: VisionPendingImage[];
  blobs?: Map<string, VisionImageBlob | Error>;
  cache?: CachedCaptionFixture[];
}

/**
 * Exact V1b `VisionStore` surface: `listPendingImages(scopeId, options)`,
 * `getImageBlob(scopeId, sha)`, JSON-text cache rows, status writes with an
 * optional `now`.
 */
class FakeStore implements VisionStorePort {
  pending: VisionPendingImage[];
  /** Rows whose last caption attempt failed; returned only with `includeFailed`. */
  failedRows: VisionPendingImage[] = [];
  blobs: Map<string, VisionImageBlob | Error>;
  cache = new Map<string, VisionCaptionCacheRecord>();
  putEntries: VisionCaptionCacheWrite[] = [];
  writes = 0;
  blobReads = 0;
  cacheReads = 0;
  /** Blob reads that must throw (cache-hit media isolation proof). */
  failBlobReads = new Set<string>();
  /** When true, every cache write throws (paid-caption isolation proof). */
  failCacheWrites = false;
  statuses: Array<{ imageId: string; status: string; detail?: string }> = [];

  constructor(options: FakeStoreOptions) {
    this.pending = [...options.pending];
    this.blobs = options.blobs ?? new Map();
    for (const entry of options.cache ?? []) {
      this.cache.set(cacheKeyOf(entry), {
        captionJson: entry.captionJson,
      });
    }
  }

  private eligibleRows(
    scopeId: string,
    options: { sourceUri?: string; includeFailed?: boolean } = {},
  ): VisionPendingImage[] {
    const includeFailed = options.includeFailed === true;
    return [...this.pending, ...this.failedRows].filter((image) => {
      if (image.scopeId !== scopeId) return false;
      if (options.sourceUri !== undefined && image.parentSourceUri !== options.sourceUri) {
        return false;
      }
      const status = image.status ?? "pending";
      return status === "pending" || (includeFailed && status === "failed");
    });
  }

  listPendingImages(
    scopeId: string,
    options: {
      sourceUri?: string;
      limit?: number;
      includeFailed?: boolean;
      offset?: number;
      afterId?: string;
    } = {},
  ): VisionPendingImage[] {
    const rows = this.eligibleRows(scopeId, options);
    let start = 0;
    if (typeof options.afterId === "string" && options.afterId.length > 0) {
      const anchorIndex = rows.findIndex((image) => image.id === options.afterId);
      if (anchorIndex >= 0) start = anchorIndex + 1;
    } else if (typeof options.offset === "number" && Number.isFinite(options.offset)) {
      start = Math.max(0, Math.floor(options.offset));
    }
    // Mirrors the real store's default page size and max page cap.
    const limit =
      typeof options.limit === "number" && Number.isFinite(options.limit)
        ? Math.max(1, Math.min(5_000, Math.floor(options.limit)))
        : 100;
    return rows.slice(start, start + limit);
  }

  countPendingImages(
    scopeId: string,
    options: { sourceUri?: string; includeFailed?: boolean } = {},
  ): number {
    return this.eligibleRows(scopeId, options).length;
  }

  getImageBlob(scopeId: string, imageSha256: string): VisionImageBlob | undefined {
    this.blobReads += 1;
    expect(scopeId).toBe(SCOPE);
    if (this.failBlobReads.has(imageSha256)) throw new Error("blob store offline");
    const entry = this.blobs.get(imageSha256);
    if (entry instanceof Error) throw entry;
    return entry;
  }

  getCachedCaption(
    scopeId: string,
    imageSha256: string,
    modelId: string,
    promptHash: string,
  ): VisionCaptionCacheRecord | undefined {
    this.cacheReads += 1;
    return this.cache.get(
      `${scopeId}\u0000${imageSha256}\u0000${modelId}\u0000${promptHash}`,
    );
  }

  putCachedCaption(entry: VisionCaptionCacheWrite): void {
    this.writes += 1;
    if (this.failCacheWrites) throw new Error("caption cache is read-only");
    this.putEntries.push(entry);
    this.cache.set(
      `${entry.scopeId}\u0000${entry.imageSha256}\u0000${entry.modelId}\u0000${entry.promptHash}`,
      {
        captionJson: entry.captionJson,
        ...(entry.inputTokens !== undefined ? { inputTokens: entry.inputTokens } : {}),
        ...(entry.outputTokens !== undefined ? { outputTokens: entry.outputTokens } : {}),
      },
    );
  }

  markCaptioned(id: string, derivedEvidenceId: string): void {
    this.writes += 1;
    this.statuses.push({ imageId: id, status: "captioned", detail: derivedEvidenceId });
    this.pending = this.pending.filter((image) => image.id !== id);
    this.failedRows = this.failedRows.filter((image) => image.id !== id);
  }

  markSkippedLowSignal(id: string, reason?: string): void {
    this.writes += 1;
    this.statuses.push({ imageId: id, status: "skipped_low_signal", detail: reason });
    this.pending = this.pending.filter((image) => image.id !== id);
    this.failedRows = this.failedRows.filter((image) => image.id !== id);
  }

  markFailed(id: string, error: string): void {
    this.writes += 1;
    this.statuses.push({ imageId: id, status: "failed", detail: error });
    const failedRow =
      this.pending.find((image) => image.id === id) ??
      this.failedRows.find((image) => image.id === id);
    this.pending = this.pending.filter((image) => image.id !== id);
    this.failedRows = this.failedRows.filter((image) => image.id !== id);
    if (failedRow !== undefined) {
      this.failedRows.push({ ...failedRow, status: "failed" });
    }
  }

  statusOf(imageId: string): string | undefined {
    return this.statuses.find((entry) => entry.imageId === imageId)?.status;
  }
}

function cacheKeyOf(entry: {
  scopeId: string;
  imageSha256: string;
  modelId: string;
  promptHash: string;
}): string {
  return `${entry.scopeId}\u0000${entry.imageSha256}\u0000${entry.modelId}\u0000${entry.promptHash}`;
}

interface RecordedEvidence {
  id: string;
  input: Parameters<VisionEnginePort["recordEvidence"]>[0];
}

/**
 * Exact `CortexEngine`-shaped fake: evidence/belief inputs are the core
 * `EvidenceInput` / `BeliefInput`, and derivation edges are
 * `(scopeId, childEvidenceId, parentEvidenceId, strength?)`.
 */
class FakeEngine implements VisionEnginePort {
  evidence: RecordedEvidence[] = [];
  derivations: Array<{
    scopeId: string;
    childEvidenceId: string;
    parentEvidenceId: string;
    strength?: string;
  }> = [];
  beliefs: Array<Parameters<VisionEnginePort["assertBelief"]>[0]> = [];
  evidenceSigners: Array<PrincipalKeypair | undefined> = [];
  beliefSigners: Array<PrincipalKeypair | undefined> = [];
  private seq = 0;

  recordEvidence(
    input: Parameters<VisionEnginePort["recordEvidence"]>[0],
    signer?: Parameters<VisionEnginePort["recordEvidence"]>[1],
  ): Promise<{ id: string }> {
    this.seq += 1;
    const id = `ev_vision_${this.seq}`;
    this.evidence.push({ id, input });
    this.evidenceSigners.push(signer);
    return Promise.resolve({ id });
  }

  linkEvidenceDerivation(
    scopeId: string,
    childEvidenceId: string,
    parentEvidenceId: string,
    strength?: "strict" | "weak",
  ): Promise<void> {
    this.derivations.push({
      scopeId,
      childEvidenceId,
      parentEvidenceId,
      ...(strength !== undefined ? { strength } : {}),
    });
    return Promise.resolve();
  }

  assertBelief(
    input: Parameters<VisionEnginePort["assertBelief"]>[0],
    signer?: Parameters<VisionEnginePort["assertBelief"]>[1],
  ): Promise<{ id: string }> {
    this.beliefs.push(input);
    this.beliefSigners.push(signer);
    this.seq += 1;
    return Promise.resolve({ id: `bl_${this.seq}` });
  }

  contentOf(evidenceId: string): string {
    return this.evidence.find((entry) => entry.id === evidenceId)?.input.content ?? "";
  }
}

type CaptionScript = VisionCaptionPayload | Error;

class FakeVisionClient implements VisionLlmClient {
  readonly model = "fake-vision-1";
  readonly endpointLabel = "fake.vision.test/v1";
  readonly promptHash = VISION_PROMPT_HASH;
  calls: Array<{ image: VisionImageInput; options?: VisionCaptionRequestOptions }> = [];
  private readonly script: Map<string, CaptionScript>;
  private readonly fallback: CaptionScript;

  constructor(script: Record<string, CaptionScript> = {}, fallback: CaptionScript = payload()) {
    this.script = new Map(Object.entries(script));
    this.fallback = fallback;
  }

  captionImage(
    image: VisionImageInput,
    options?: VisionCaptionRequestOptions,
  ): Promise<VisionCaptionCompletion> {
    this.calls.push({ image, options });
    const entry =
      (image.imageSha256 !== undefined ? this.script.get(image.imageSha256) : undefined) ??
      this.fallback;
    if (entry instanceof Error) return Promise.reject(entry);
    return Promise.resolve({ payload: entry, usage: { inputTokens: 100, outputTokens: 20 } });
  }
}

function blobFor(imageSha256: string, dataBase64 = PNG_B64): VisionImageBlob {
  return { mimeType: "image/png", dataBase64, byteLength: dataBase64.length };
}

/* ------------------------------------------------------------------- worker */

describe("VisionBackfillWorker", () => {
  test("requires a signer principal (CortexEngine would throw on undefined)", () => {
    expect(
      () =>
        new VisionBackfillWorker({
          store: new FakeStore({ pending: [] }),
          engine: new FakeEngine(),
          client: new FakeVisionClient(),
          signer: undefined as unknown as PrincipalKeypair,
        }),
    ).toThrow(/signer principal is required/);
  });

  test("dryRun plans pending images and cache hits with zero calls and zero writes", async () => {
    const images = [
      pendingImage({ id: "img-1", imageSha256: SHA_A }),
      pendingImage({ id: "img-2", imageSha256: SHA_B }),
      pendingImage({ id: "img-3", imageSha256: SHA_C, parentSourceUri: "doc-b.md" }),
    ];
    const store = new FakeStore({
      pending: images,
      cache: [
        {
          scopeId: SCOPE,
          imageSha256: SHA_C,
          modelId: "fake-vision-1",
          promptHash: VISION_PROMPT_HASH,
          captionJson: JSON.stringify(payload({ title: "cached" })),
        },
        {
          // Corrupt JSON is a miss, never a crashed plan.
          scopeId: SCOPE,
          imageSha256: SHA_B,
          modelId: "fake-vision-1",
          promptHash: VISION_PROMPT_HASH,
          captionJson: "{not json",
        },
      ],
    });
    const engine = new FakeEngine();
    const client = new FakeVisionClient();
    const worker = new VisionBackfillWorker({ store, engine, client, signer: SIGNER });

    const report = await worker.run({ scopeId: SCOPE, dryRun: true });

    expect(report.dryRun).toBe(true);
    expect(report.imagesTotal).toBe(3);
    expect(report.cacheHits).toBe(1);
    expect(report.modelCalls).toBe(2);
    expect(report.imagesCaptioned).toBe(0);
    expect(report.imagesFailed).toBe(0);
    expect(report.aborted).toBe(false);
    expect(report.visionUnavailable).toBe(false);
    expect(report.elapsedMs).toBeGreaterThanOrEqual(0);

    expect(client.calls).toHaveLength(0);
    expect(store.writes).toBe(0);
    expect(store.blobReads).toBe(0);
    expect(engine.evidence).toHaveLength(0);
  });

  test("derived evidence is shreddable, media-bearing and strictly derived from the parent", async () => {
    const first = pendingImage({ id: "img-1", imageSha256: SHA_A });
    const second = pendingImage({ id: "img-2", imageSha256: SHA_B, mediaName: "flow.png" });
    const store = new FakeStore({
      pending: [first, second],
      blobs: new Map([
        [SHA_A, blobFor(SHA_A)],
        [SHA_B, blobFor(SHA_B)],
      ]),
    });
    const engine = new FakeEngine();
    const client = new FakeVisionClient();
    const worker = new VisionBackfillWorker({ store, engine, client, signer: SIGNER });

    const progress: string[] = [];
    const report = await worker.run({
      scopeId: SCOPE,
      concurrency: 2,
      onProgress: (event) => {
        progress.push(`${event.processed}/${event.total}:${event.status}`);
      },
    });

    expect(report.imagesTotal).toBe(2);
    expect(report.imagesCaptioned).toBe(2);
    expect(report.imagesFailed).toBe(0);
    expect(report.cacheHits).toBe(0);
    expect(report.modelCalls).toBe(2);
    expect(report.inputTokens).toBe(200);
    expect(report.outputTokens).toBe(40);
    expect(report.errors).toEqual([]);
    expect(store.statusOf("img-1")).toBe("captioned");
    expect(store.statusOf("img-2")).toBe("captioned");
    expect(store.cache.size).toBe(2);
    expect(progress.sort()).toEqual(["1/2:captioned", "2/2:captioned"]);

    // The paid captions are cached as JSON text plus their exact token spend.
    const writes = store.putEntries;
    expect(writes).toHaveLength(2);
    for (const write of writes) {
      expect(write.scopeId).toBe(SCOPE);
      expect(write.modelId).toBe("fake-vision-1");
      expect(write.promptHash).toBe(VISION_PROMPT_HASH);
      expect(write.inputTokens).toBe(100);
      expect(write.outputTokens).toBe(20);
      expect(JSON.parse(write.captionJson)).toMatchObject({ title: "Checkout flow" });
    }

    expect(engine.evidence).toHaveLength(2);
    for (const [index, image] of [first, second].entries()) {
      const record = engine.evidence[index];
      if (record === undefined) throw new Error("missing evidence");
      const input = record.input;
      expect(input.scopeId).toBe(SCOPE);
      expect(input.cryptoShred).toBe(true);
      expect(input.sourceClass).toBe("agent_artifact");
      expect(input.sourceUri).toBe(
        `vision://${image.parentSourceUri}#${image.imageSha256.slice(0, 16)}`,
      );
      expect(input.content).toContain("# Checkout flow");
      expect(input.content).toContain(`> Source: ${image.parentSourceUri}`);
      expect(input.content).toContain("## Description");
      expect(input.content).toContain("## Visible Text");
      expect(input.content).toContain("Ingest API\nVector DB");
      expect(input.content).toContain("## Entities");
      expect(input.content).toContain("## Relations");
      expect(input.content).toContain(formatVisionRelationLine(payload().relations[0]!));

      expect(input.media).toBeDefined();
      expect(input.media?.mimeType).toBe("image/png");
      expect(input.media?.dataBase64).toBe(PNG_B64);
      expect(input.media?.sha256).toBe(image.imageSha256);
      expect(input.media?.caption).toBe("Checkout flow");

      const metadata = input.metadata ?? {};
      expect(metadata.parentSourceUri).toBe(image.parentSourceUri);
      expect(metadata.parentEvidenceId).toBe(image.parentEvidenceId);
      expect(metadata.imageSha256).toBe(image.imageSha256);
      expect(metadata.modelId).toBe("fake-vision-1");
      expect(metadata.promptHash).toBe(VISION_PROMPT_HASH);
      expect(metadata.hasMedia).toBe(true);
      expect(metadata.visionConfidence).toBe(0.82);
      expect(metadata.visionTitle).toBe("Checkout flow");

      // Strict cascade: forgetting the parent document retracts the image evidence.
      const link = engine.derivations.find((entry) => entry.childEvidenceId === record.id);
      expect(link).toEqual({
        scopeId: SCOPE,
        childEvidenceId: record.id,
        parentEvidenceId: image.parentEvidenceId,
        strength: "strict",
      });

      // Grounded beliefs cite the derived evidence with a verbatim quote.
      const beliefs = engine.beliefs.filter((belief) => belief.derivedFrom?.[0] === record.id);
      expect(beliefs.length).toBeGreaterThan(0);
      for (const belief of beliefs) {
        expect(belief.kind).toBe("relation");
        expect(belief.quotes).toBeDefined();
        const quote = belief.quotes?.[0] ?? "";
        expect(quote.length).toBeGreaterThan(0);
        expect(engine.contentOf(record.id)).toContain(quote);
        expect(belief.builderModel).toBe("fake-vision-1");
        expect(belief.builderEndpoint).toBe("fake.vision.test/v1");
      }
    }

    // The worker always hands the real signer to the governed write surface.
    expect(engine.evidenceSigners).toEqual([SIGNER, SIGNER]);
    expect(engine.beliefSigners.every((signer) => signer === SIGNER)).toBe(true);
  });

  test("the same image_sha256 in a second document is a cache hit that still links its own evidence", async () => {
    const docA = pendingImage({
      id: "img-a",
      imageSha256: SHA_SHARED,
      parentSourceUri: "doc-a.md",
      parentEvidenceId: "ev_doc_a",
    });
    const docB = pendingImage({
      id: "img-b",
      imageSha256: SHA_SHARED,
      parentSourceUri: "doc-b.md",
      parentEvidenceId: "ev_doc_b",
    });
    const store = new FakeStore({
      pending: [docA, docB],
      blobs: new Map([[SHA_SHARED, blobFor(SHA_SHARED)]]),
    });
    const engine = new FakeEngine();
    const client = new FakeVisionClient();
    const worker = new VisionBackfillWorker({ store, engine, client, signer: SIGNER });

    // Serial pool: the first document pays for the caption, the second is free.
    const first = await worker.run({ scopeId: SCOPE, concurrency: 1 });
    expect(first.modelCalls).toBe(1);
    expect(first.cacheHits).toBe(1);
    expect(first.imagesCaptioned).toBe(2);
    expect(client.calls).toHaveLength(1);
    expect(store.cache.size).toBe(1);
    expect(engine.evidence.map((entry) => entry.input.metadata?.parentSourceUri).sort()).toEqual([
      "doc-a.md",
      "doc-b.md",
    ]);
    expect(engine.derivations.map((entry) => entry.parentEvidenceId).sort()).toEqual([
      "ev_doc_a",
      "ev_doc_b",
    ]);

    // A later run over a third document reuses the cache: zero re-billing.
    store.pending = [
      pendingImage({
        id: "img-c",
        imageSha256: SHA_SHARED,
        parentSourceUri: "doc-c.md",
        parentEvidenceId: "ev_doc_c",
      }),
    ];
    const second = await worker.run({ scopeId: SCOPE, concurrency: 1 });
    expect(second.modelCalls).toBe(0);
    expect(second.cacheHits).toBe(1);
    expect(second.imagesCaptioned).toBe(1);
    expect(client.calls).toHaveLength(1);
    expect(engine.evidence).toHaveLength(3);
    const latest = engine.evidence[2];
    expect(latest?.input.metadata?.parentSourceUri).toBe("doc-c.md");
    expect(engine.derivations.at(-1)).toEqual({
      scopeId: SCOPE,
      childEvidenceId: latest?.id ?? "",
      parentEvidenceId: "ev_doc_c",
      strength: "strict",
    });
  });

  test("concurrent rows sharing one image_sha256 coalesce onto ONE provider call", async () => {
    const rows = [
      pendingImage({
        id: "img-1",
        imageSha256: SHA_SHARED,
        parentSourceUri: "doc-1.md",
        parentEvidenceId: "ev_doc_1",
      }),
      pendingImage({
        id: "img-2",
        imageSha256: SHA_SHARED,
        parentSourceUri: "doc-2.md",
        parentEvidenceId: "ev_doc_2",
      }),
      pendingImage({
        id: "img-3",
        imageSha256: SHA_SHARED,
        parentSourceUri: "doc-3.md",
        parentEvidenceId: "ev_doc_3",
      }),
    ];
    const store = new FakeStore({
      pending: rows,
      blobs: new Map([[SHA_SHARED, blobFor(SHA_SHARED)]]),
    });
    const engine = new FakeEngine();
    const client = new FakeVisionClient();
    const worker = new VisionBackfillWorker({ store, engine, client, signer: SIGNER });

    // Wide pool: without in-flight coalescing this would bill three calls
    // (the cache is only written after the first call returns).
    const report = await worker.run({ scopeId: SCOPE, concurrency: 4 });
    expect(report.imagesCaptioned).toBe(3);
    expect(report.modelCalls).toBe(1);
    expect(report.cacheHits).toBe(2);
    expect(report.inputTokens).toBe(100);
    expect(report.outputTokens).toBe(20);
    expect(client.calls).toHaveLength(1);
    expect(store.putEntries).toHaveLength(1);

    // Every row still gets its own derived evidence and its own strict link.
    expect(engine.evidence).toHaveLength(3);
    expect(engine.derivations).toHaveLength(3);
    expect(engine.derivations.map((entry) => entry.parentEvidenceId).sort()).toEqual([
      "ev_doc_1",
      "ev_doc_2",
      "ev_doc_3",
    ]);
    for (const derivation of engine.derivations) {
      expect(derivation.strength).toBe("strict");
      expect(engine.evidence.some((entry) => entry.id === derivation.childEvidenceId)).toBe(true);
    }
    expect(store.statuses.every((entry) => entry.status === "captioned")).toBe(true);
  });

  test("corrupt cached captionJson is a miss, never a crash", async () => {
    const image = pendingImage({ id: "img-corrupt", imageSha256: SHA_A });
    const store = new FakeStore({
      pending: [image],
      blobs: new Map([[SHA_A, blobFor(SHA_A)]]),
      cache: [
        {
          scopeId: SCOPE,
          imageSha256: SHA_A,
          modelId: "fake-vision-1",
          promptHash: VISION_PROMPT_HASH,
          captionJson: '{"title": "trunc',
        },
      ],
    });
    const engine = new FakeEngine();
    const client = new FakeVisionClient();
    const report = await new VisionBackfillWorker({
      store,
      engine,
      client,
      signer: SIGNER,
    }).run({ scopeId: SCOPE });

    expect(report.imagesCaptioned).toBe(1);
    expect(report.cacheHits).toBe(0);
    expect(report.modelCalls).toBe(1);
    expect(client.calls).toHaveLength(1);
    expect(store.statusOf("img-corrupt")).toBe("captioned");

    // A parseable but non-object cache value is a miss too.
    const listStore = new FakeStore({
      pending: [pendingImage({ id: "img-list", imageSha256: SHA_B })],
      blobs: new Map([[SHA_B, blobFor(SHA_B)]]),
      cache: [
        {
          scopeId: SCOPE,
          imageSha256: SHA_B,
          modelId: "fake-vision-1",
          promptHash: VISION_PROMPT_HASH,
          captionJson: "[]",
        },
      ],
    });
    const listClient = new FakeVisionClient();
    const listReport = await new VisionBackfillWorker({
      store: listStore,
      engine: new FakeEngine(),
      client: listClient,
      signer: SIGNER,
    }).run({ scopeId: SCOPE });
    expect(listReport.modelCalls).toBe(1);
    expect(listClient.calls).toHaveLength(1);
  });

  test("a cache hit can never attach a non-raster (svg) image to evidence.media", async () => {
    const svgRow = pendingImage({
      id: "img-svg",
      imageSha256: SHA_A,
      mimeType: "image/svg+xml",
    });
    const store = new FakeStore({
      pending: [svgRow],
      // The store row agrees: both ends say svg, only a cache hit reaches here.
      blobs: new Map([[SHA_A, { mimeType: "image/svg+xml", dataBase64: PNG_B64, byteLength: 4 }]]),
      cache: [
        {
          scopeId: SCOPE,
          imageSha256: SHA_A,
          modelId: "fake-vision-1",
          promptHash: VISION_PROMPT_HASH,
          captionJson: JSON.stringify(payload()),
        },
      ],
    });
    const engine = new FakeEngine();
    const client = new FakeVisionClient();
    const report = await new VisionBackfillWorker({ store, engine, client, signer: SIGNER }).run({
      scopeId: SCOPE,
    });

    expect(report.cacheHits).toBe(1);
    expect(report.modelCalls).toBe(0);
    expect(report.imagesCaptioned).toBe(1);
    expect(client.calls).toHaveLength(0);
    expect(engine.evidence).toHaveLength(1);
    expect(engine.evidence[0]?.input.media).toBeUndefined();
    expect(engine.evidence[0]?.input.metadata?.hasMedia).toBe(false);
  });

  test("a cache-hit blob read failure still records the paid caption", async () => {
    const image = pendingImage({ id: "img-cached", imageSha256: SHA_A });
    const store = new FakeStore({
      pending: [image],
      blobs: new Map([[SHA_A, blobFor(SHA_A)]]),
      cache: [
        {
          scopeId: SCOPE,
          imageSha256: SHA_A,
          modelId: "fake-vision-1",
          promptHash: VISION_PROMPT_HASH,
          captionJson: JSON.stringify(payload()),
        },
      ],
    });
    store.failBlobReads.add(SHA_A);
    const engine = new FakeEngine();
    const client = new FakeVisionClient();
    const report = await new VisionBackfillWorker({ store, engine, client, signer: SIGNER }).run({
      scopeId: SCOPE,
    });

    expect(report.cacheHits).toBe(1);
    expect(report.imagesCaptioned).toBe(1);
    expect(report.imagesFailed).toBe(0);
    expect(client.calls).toHaveLength(0);
    expect(engine.evidence[0]?.input.media).toBeUndefined();
  });

  test("a throwing caption cache write never discards an already-paid caption", async () => {
    const image = pendingImage({ id: "img-1", imageSha256: SHA_A });
    const store = new FakeStore({
      pending: [image],
      blobs: new Map([[SHA_A, blobFor(SHA_A)]]),
    });
    store.failCacheWrites = true;
    const engine = new FakeEngine();
    const client = new FakeVisionClient();
    const report = await new VisionBackfillWorker({ store, engine, client, signer: SIGNER }).run({
      scopeId: SCOPE,
    });

    expect(report.modelCalls).toBe(1);
    expect(report.imagesCaptioned).toBe(1);
    expect(report.imagesFailed).toBe(0);
    expect(report.errors).toEqual([]);
    expect(store.statusOf("img-1")).toBe("captioned");
    expect(engine.evidence).toHaveLength(1);
  });

  test("a decorative spacer is skipped as low signal; a legible low-confidence image is kept", async () => {
    const spacer = pendingImage({ id: "img-spacer", imageSha256: SHA_A });
    const faint = pendingImage({ id: "img-faint", imageSha256: SHA_B });
    const store = new FakeStore({
      pending: [spacer, faint],
      blobs: new Map([
        [SHA_A, blobFor(SHA_A)],
        [SHA_B, blobFor(SHA_B)],
      ]),
    });
    const engine = new FakeEngine();
    const client = new FakeVisionClient({
      [SHA_A]: {
        title: "",
        visible_text: "",
        description: "",
        entities: [],
        relations: [],
        confidence: 0,
      },
      [SHA_B]: {
        title: "Faint table",
        visible_text: "",
        description: "A quarterly revenue table whose axis labels are barely legible.",
        entities: [],
        relations: [],
        confidence: 0.05,
      },
    });
    const worker = new VisionBackfillWorker({ store, engine, client, signer: SIGNER });

    const report = await worker.run({ scopeId: SCOPE, concurrency: 1 });
    expect(report.imagesSkippedLowSignal).toBe(1);
    expect(report.imagesCaptioned).toBe(1);
    expect(report.imagesFailed).toBe(0);
    expect(store.statusOf("img-spacer")).toBe("skipped_low_signal");
    expect(store.statuses.find((entry) => entry.imageId === "img-spacer")?.detail).toBe(
      "low_signal",
    );
    expect(store.statusOf("img-faint")).toBe("captioned");
    expect(engine.evidence).toHaveLength(1);
    expect(engine.evidence[0]?.input.content).toContain("quarterly revenue table");
  });

  test("one poisoned image is marked failed while its siblings still succeed", async () => {
    const ok1 = pendingImage({ id: "img-ok-1", imageSha256: SHA_A });
    const poison = pendingImage({ id: "img-poison", imageSha256: SHA_B });
    const ok2 = pendingImage({ id: "img-ok-2", imageSha256: SHA_C });
    const store = new FakeStore({
      pending: [ok1, poison, ok2],
      blobs: new Map([
        [SHA_A, blobFor(SHA_A)],
        [SHA_B, blobFor(SHA_B)],
        [SHA_C, blobFor(SHA_C)],
      ]),
    });
    const engine = new FakeEngine();
    const corrupt = new Error("provider exploded on this image");
    const client = new FakeVisionClient({ [SHA_B]: corrupt }, payload());
    const worker = new VisionBackfillWorker({ store, engine, client, signer: SIGNER });

    const report = await worker.run({ scopeId: SCOPE, concurrency: 1 });
    expect(report.imagesCaptioned).toBe(2);
    expect(report.imagesFailed).toBe(1);
    expect(report.aborted).toBe(false);
    expect(report.visionUnavailable).toBe(false);
    expect(report.errors).toHaveLength(1);
    expect(report.errors[0]?.imageId).toBe("img-poison");
    expect(report.errors[0]?.message).toContain("provider exploded");
    expect(store.statusOf("img-poison")).toBe("failed");
    expect(store.statusOf("img-ok-1")).toBe("captioned");
    expect(store.statusOf("img-ok-2")).toBe("captioned");
    expect(engine.evidence).toHaveLength(2);

    // A row whose bytes are missing is poison too: failed, siblings untouched.
    const missing = pendingImage({ id: "img-missing", imageSha256: SHA_A });
    const sibling = pendingImage({ id: "img-sibling", imageSha256: SHA_C });
    const missingStore = new FakeStore({
      pending: [missing, sibling],
      blobs: new Map([[SHA_C, blobFor(SHA_C)]]),
    });
    const missingClient = new FakeVisionClient();
    const missingReport = await new VisionBackfillWorker({
      store: missingStore,
      engine: new FakeEngine(),
      client: missingClient,
      signer: SIGNER,
    }).run({ scopeId: SCOPE, concurrency: 1 });
    expect(missingReport.imagesFailed).toBe(1);
    expect(missingReport.imagesCaptioned).toBe(1);
    expect(missingStore.statusOf("img-missing")).toBe("failed");
    expect(missingStore.statusOf("img-sibling")).toBe("captioned");
    expect(missingClient.calls).toHaveLength(1);
  });

  test("stops cleanly on AbortSignal without blaming pending images", async () => {
    const images = [
      pendingImage({ id: "img-1", imageSha256: SHA_A }),
      pendingImage({ id: "img-2", imageSha256: SHA_B }),
      pendingImage({ id: "img-3", imageSha256: SHA_C }),
    ];
    const store = new FakeStore({
      pending: images,
      blobs: new Map([
        [SHA_A, blobFor(SHA_A)],
        [SHA_B, blobFor(SHA_B)],
        [SHA_C, blobFor(SHA_C)],
      ]),
    });
    const engine = new FakeEngine();
    const client = new FakeVisionClient();

    // Already aborted: zero work, zero writes.
    const pre = new AbortController();
    pre.abort();
    const preReport = await new VisionBackfillWorker({
      store,
      engine,
      client,
      signer: SIGNER,
    }).run({ scopeId: SCOPE, signal: pre.signal });
    expect(preReport.aborted).toBe(true);
    expect(preReport.modelCalls).toBe(0);
    expect(preReport.imagesUnprocessed).toBe(3);
    expect(client.calls).toHaveLength(0);
    expect(store.writes).toBe(0);

    // Aborted between images: the finished image stays captioned, the rest are
    // neither failed nor captured.
    const mid = new AbortController();
    const midReport = await new VisionBackfillWorker({
      store,
      engine,
      client,
      signer: SIGNER,
    }).run({
      scopeId: SCOPE,
      concurrency: 1,
      signal: mid.signal,
      onProgress: () => mid.abort(),
    });
    expect(midReport.aborted).toBe(true);
    expect(midReport.imagesCaptioned).toBe(1);
    expect(midReport.imagesFailed).toBe(0);
    expect(midReport.errors).toEqual([]);
    expect(midReport.imagesUnprocessed).toBe(2);
    expect(store.statuses.filter((entry) => entry.status === "failed")).toEqual([]);
  });

  test("vision.unsupported stops the run and reports vision_unavailable", async () => {
    const images = [
      pendingImage({ id: "img-1", imageSha256: SHA_A }),
      pendingImage({ id: "img-2", imageSha256: SHA_B }),
      pendingImage({ id: "img-3", imageSha256: SHA_C }),
    ];
    const store = new FakeStore({
      pending: images,
      blobs: new Map([
        [SHA_A, blobFor(SHA_A)],
        [SHA_B, blobFor(SHA_B)],
        [SHA_C, blobFor(SHA_C)],
      ]),
    });
    const engine = new FakeEngine();
    const client = new FakeVisionClient(
      {},
      new CompilerLlmError("vision.unsupported", "model cannot see images"),
    );
    const report = await new VisionBackfillWorker({
      store,
      engine,
      client,
      signer: SIGNER,
    }).run({ scopeId: SCOPE, concurrency: 1 });

    expect(report.visionUnavailable).toBe(true);
    expect(report.aborted).toBe(false);
    expect(report.imagesCaptioned).toBe(0);
    expect(report.imagesFailed).toBe(0);
    expect(report.imagesUnprocessed).toBe(3);
    expect(report.errors).toEqual([]);
    expect(client.calls).toHaveLength(1);
    expect(store.statuses.filter((entry) => entry.status === "failed")).toEqual([]);
    expect(store.writes).toBe(0);
  });

  test("scopes the run to one parent document and respects maxImages", async () => {
    const store = new FakeStore({
      pending: [
        pendingImage({ id: "img-a1", imageSha256: SHA_A, parentSourceUri: "doc-a.md" }),
        pendingImage({ id: "img-a2", imageSha256: SHA_B, parentSourceUri: "doc-a.md" }),
        pendingImage({ id: "img-b1", imageSha256: SHA_C, parentSourceUri: "doc-b.md" }),
      ],
      blobs: new Map([
        [SHA_A, blobFor(SHA_A)],
        [SHA_B, blobFor(SHA_B)],
        [SHA_C, blobFor(SHA_C)],
      ]),
    });
    const report = await new VisionBackfillWorker({
      store,
      engine: new FakeEngine(),
      client: new FakeVisionClient(),
      signer: SIGNER,
    }).run({ scopeId: SCOPE, sourceUri: "doc-a.md", maxImages: 1 });

    expect(report.imagesTotal).toBe(1);
    expect(report.imagesCaptioned).toBe(1);
    expect(store.statusOf("img-a1")).toBe("captioned");
    expect(store.statusOf("img-b1") ?? "pending").toBe("pending");
  });

  function bulkFixture(count: number): { store: FakeStore; images: VisionPendingImage[] } {
    const images = Array.from({ length: count }, (_, index) =>
      pendingImage({
        id: `img-bulk-${index}`,
        imageSha256: sha256Hex(`bulk-image-${index}`),
      }),
    );
    const blobs = new Map(
      images.map((image) => [image.imageSha256, blobFor(image.imageSha256)]),
    );
    return { store: new FakeStore({ pending: images, blobs }), images };
  }

  test("drains all 155 pending images past the store's default 100 page size", async () => {
    const { store } = bulkFixture(155);
    const client = new FakeVisionClient();
    const report = await new VisionBackfillWorker({
      store,
      engine: new FakeEngine(),
      client,
      signer: SIGNER,
    }).run({ scopeId: SCOPE, concurrency: 8 });

    expect(report.imagesTotal).toBe(155);
    expect(report.imagesCaptioned).toBe(155);
    expect(report.imagesFailed).toBe(0);
    expect(report.imagesRemaining).toBe(0);
    expect(report.imagesUnprocessed).toBe(0);
    expect(client.calls).toHaveLength(155);
    expect(store.pending).toHaveLength(0);
  });

  test("bounded maxImages run captions exactly 25 of 155 and reports 130 remaining", async () => {
    const { store } = bulkFixture(155);
    const client = new FakeVisionClient();
    const report = await new VisionBackfillWorker({
      store,
      engine: new FakeEngine(),
      client,
      signer: SIGNER,
    }).run({ scopeId: SCOPE, maxImages: 25, concurrency: 4 });

    expect(report.imagesTotal).toBe(25);
    expect(report.imagesCaptioned).toBe(25);
    expect(report.imagesRemaining).toBe(130);
    expect(client.calls).toHaveLength(25);
    expect(store.pending).toHaveLength(130);
  });

  test("dryRun plans all 155 when unbounded and exact remaining when maxImages is set", async () => {
    const full = bulkFixture(155);
    const fullClient = new FakeVisionClient();
    const fullReport = await new VisionBackfillWorker({
      store: full.store,
      engine: new FakeEngine(),
      client: fullClient,
      signer: SIGNER,
    }).run({ scopeId: SCOPE, dryRun: true });

    expect(fullReport.imagesTotal).toBe(155);
    expect(fullReport.modelCalls).toBe(155);
    expect(fullReport.cacheHits).toBe(0);
    expect(fullReport.imagesRemaining).toBe(0);
    expect(fullClient.calls).toHaveLength(0);
    expect(full.store.writes).toBe(0);
    expect(full.store.pending).toHaveLength(155);

    const bounded = bulkFixture(155);
    const boundedClient = new FakeVisionClient();
    const boundedReport = await new VisionBackfillWorker({
      store: bounded.store,
      engine: new FakeEngine(),
      client: boundedClient,
      signer: SIGNER,
    }).run({ scopeId: SCOPE, dryRun: true, maxImages: 25 });

    expect(boundedReport.imagesTotal).toBe(25);
    expect(boundedReport.modelCalls).toBe(25);
    expect(boundedReport.imagesRemaining).toBe(130);
    expect(boundedClient.calls).toHaveLength(0);
    expect(bounded.store.writes).toBe(0);
    expect(bounded.store.pending).toHaveLength(155);
  });

  test("counts strict-JSON retries in modelCalls and sums token usage across both calls", async () => {
    const image = pendingImage({ id: "img-retry", imageSha256: SHA_A });
    const store = new FakeStore({
      pending: [image],
      blobs: new Map([[SHA_A, blobFor(SHA_A)]]),
    });
    const scripted = scriptedFetch((attempt) =>
      attempt === 0
        ? jsonResponse("Not JSON yet")
        : jsonResponse(payload({ title: "Retried caption" })),
    );
    const client = new OpenAICompatibleVisionClient({
      baseUrl: "https://vision.example.com/v1",
      model: "fake-vision-1",
      fetch: scripted.fetchImpl,
      maxRateLimitWaitMs: 50,
    });
    const report = await new VisionBackfillWorker({
      store,
      engine: new FakeEngine(),
      client,
      signer: SIGNER,
    }).run({ scopeId: SCOPE });

    expect(scripted.bodies).toHaveLength(2);
    expect(report.imagesCaptioned).toBe(1);
    expect(report.modelCalls).toBe(2);
    expect(report.formatRetries).toBe(1);
    expect(report.inputTokens).toBe(240);
    expect(report.outputTokens).toBe(80);
  });

  test("counts prose-salvaged captions transparently in the report", async () => {
    const image = pendingImage({ id: "img-prose", imageSha256: SHA_A });
    const store = new FakeStore({
      pending: [image],
      blobs: new Map([[SHA_A, blobFor(SHA_A)]]),
    });
    const engine = new FakeEngine();
    const prose =
      "A German-language process diagram showing the six-step ERP supplier migration workflow.";
    const scripted = scriptedFetch(() => jsonResponse(prose));
    const client = new OpenAICompatibleVisionClient({
      baseUrl: "https://vision.example.com/v1",
      model: "fake-vision-1",
      fetch: scripted.fetchImpl,
      maxRateLimitWaitMs: 50,
    });
    const report = await new VisionBackfillWorker({
      store,
      engine,
      client,
      signer: SIGNER,
    }).run({ scopeId: SCOPE });

    expect(scripted.bodies).toHaveLength(2);
    expect(report.imagesCaptioned).toBe(1);
    expect(report.salvagedFromProse).toBe(1);
    expect(report.formatRetries).toBe(1);
    expect(report.modelCalls).toBe(2);
    expect(engine.evidence[0]?.input.content).toContain("six-step ERP supplier migration workflow");
    expect(engine.evidence[0]?.input.metadata?.visionConfidence).toBe(0.5);
  });

  test("retryFailed/includeFailed retries only failed rows and reports remaining accurately", async () => {
    const skipSha = sha256Hex("skip-image");
    const buildStore = (): FakeStore => {
      const images = [
        pendingImage({ id: "img-failed-1", imageSha256: SHA_A, status: "failed" }),
        pendingImage({ id: "img-failed-2", imageSha256: SHA_B, status: "failed" }),
        pendingImage({ id: "img-pending-1", imageSha256: SHA_C, status: "pending" }),
        pendingImage({
          id: "img-captioned",
          imageSha256: SHA_SHARED,
          status: "captioned",
        }),
        pendingImage({
          id: "img-skipped",
          imageSha256: skipSha,
          status: "skipped_low_signal",
        }),
      ];
      const blobs = new Map(
        [SHA_A, SHA_B, SHA_C, SHA_SHARED, skipSha].map((sha) => [sha, blobFor(sha)]),
      );
      return new FakeStore({ pending: images, blobs });
    };

    // Default run selects only pending rows; failed/captioned/skipped are untouched.
    const plainStore = buildStore();
    const plainClient = new FakeVisionClient();
    const plainReport = await new VisionBackfillWorker({
      store: plainStore,
      engine: new FakeEngine(),
      client: plainClient,
      signer: SIGNER,
    }).run({ scopeId: SCOPE, concurrency: 1 });
    expect(plainReport.imagesTotal).toBe(1);
    expect(plainReport.imagesCaptioned).toBe(1);
    expect(plainReport.imagesRemaining).toBe(0);
    expect(plainClient.calls).toHaveLength(1);
    expect(plainStore.statuses.map((entry) => entry.imageId)).toEqual(["img-pending-1"]);
    expect(plainStore.statusOf("img-captioned")).toBeUndefined();
    expect(plainStore.statusOf("img-skipped")).toBeUndefined();

    // dryRun with retryFailed counts pending + failed rows and leaves terminal rows out.
    const dryStore = buildStore();
    const dryClient = new FakeVisionClient();
    const dryReport = await new VisionBackfillWorker({
      store: dryStore,
      engine: new FakeEngine(),
      client: dryClient,
      signer: SIGNER,
    }).run({ scopeId: SCOPE, retryFailed: true, dryRun: true, maxImages: 2 });
    expect(dryReport.imagesTotal).toBe(2);
    expect(dryReport.imagesRemaining).toBe(1);
    expect(dryReport.modelCalls).toBe(2);
    expect(dryClient.calls).toHaveLength(0);
    expect(dryStore.writes).toBe(0);

    // Live retryFailed run processes a failed row first and reports exact remaining.
    const retryStore = buildStore();
    const retryClient = new FakeVisionClient();
    const worker = new VisionBackfillWorker({
      store: retryStore,
      engine: new FakeEngine(),
      client: retryClient,
      signer: SIGNER,
    });
    const first = await worker.run({
      scopeId: SCOPE,
      retryFailed: true,
      maxImages: 1,
      concurrency: 1,
    });
    expect(first.imagesTotal).toBe(1);
    expect(first.imagesCaptioned).toBe(1);
    expect(first.imagesRemaining).toBe(2);
    expect(retryClient.calls).toHaveLength(1);
    expect(retryStore.statuses.map((entry) => entry.imageId)).toEqual(["img-failed-1"]);

    // `includeFailed` alias drains the remaining failed + pending rows and skips terminal rows.
    const second = await worker.run({ scopeId: SCOPE, includeFailed: true, concurrency: 1 });
    expect(second.imagesTotal).toBe(2);
    expect(second.imagesCaptioned).toBe(2);
    expect(second.imagesRemaining).toBe(0);
    expect(retryClient.calls).toHaveLength(3);
    expect(retryStore.statuses.map((entry) => entry.imageId)).toEqual([
      "img-failed-1",
      "img-failed-2",
      "img-pending-1",
    ]);
    expect(retryStore.statusOf("img-captioned")).toBeUndefined();
    expect(retryStore.statusOf("img-skipped")).toBeUndefined();
  });
});

/* -------------------------------------------------------------- formatter */

describe("formatVisionEvidenceMarkdown", () => {
  test("renders citable Markdown whose relation lines are verbatim quotes", () => {
    const caption = payload({
      entities: [
        { name: "Ingest API", type: "system" },
        { name: "Vector DB", type: "system" },
      ],
      relations: [{ from: "Ingest API", type: "calls", to: "Vector DB" }],
    });
    const markdown = formatVisionEvidenceMarkdown(caption, {
      parentSourceUri: "docs/architecture.md",
      pageNumber: 4,
      imageSha256: SHA_A,
      mediaName: "architecture.png",
      modelId: "fake-vision-1",
    });

    expect(markdown.startsWith("# Checkout flow\n")).toBe(true);
    expect(markdown).toContain("> Source: docs/architecture.md (page 4)");
    expect(markdown).toContain("> Image: architecture.png · sha256:" + SHA_A.slice(0, 16));
    expect(markdown).toContain("> Captioned by: fake-vision-1");
    expect(markdown).toContain("## Description");
    expect(markdown).toContain("Ingest API calls the Vector DB");
    expect(markdown).toContain("## Visible Text\n\nIngest API\nVector DB\nOrder service");
    expect(markdown).toContain("- Ingest API (system)");
    const relationLine = formatVisionRelationLine({
      from: "Ingest API",
      type: "calls",
      to: "Vector DB",
    });
    expect(relationLine).toBe("Ingest API → calls → Vector DB");
    expect(markdown).toContain(`- ${relationLine}`);
    expect(markdown.endsWith("\n")).toBe(true);

    // No title / no text still yields citable structure, never an empty body.
    const bare = formatVisionEvidenceMarkdown(
      { title: "", visible_text: "", description: "", entities: [], relations: [], confidence: 0 },
      { parentSourceUri: "doc.md", mediaName: "spacer.png" },
    );
    expect(bare).toContain("# Image: spacer.png");
    expect(bare).toContain("_No clearly visible text._");
    expect(bare).toContain("_No semantic description available._");
  });
});
