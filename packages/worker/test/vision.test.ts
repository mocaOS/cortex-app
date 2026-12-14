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

import { sha256Hex } from "@mocaos/cortex-core";

import {
  CompilerLlmError,
  MAX_RATE_LIMIT_RETRIES,
  type CompilerFetch,
} from "../src/llm.ts";
import {
  OpenAICompatibleVisionClient,
  VISION_CAPTION_SYSTEM_PROMPT,
  VISION_PROMPT_HASH,
  VisionBackfillWorker,
  formatVisionEvidenceMarkdown,
  formatVisionRelationLine,
  isAllowedVisionRasterMime,
  isVisionUnsupportedProviderError,
  parseVisionCaptionPayload,
  type VisionCaptionPayload,
  type VisionCaptionRequestOptions,
  type VisionCaptionCompletion,
  type VisionCaptionCacheEntry,
  type VisionEnginePort,
  type VisionImageBlob,
  type VisionImageInput,
  type VisionLlmClient,
  type VisionPendingImage,
  type VisionPendingImagesQuery,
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
    expect(isVisionUnsupportedProviderError(400, "vision is not supported")).toBe(true);
    expect(isVisionUnsupportedProviderError(422, "unknown modality: image")).toBe(true);
    expect(isVisionUnsupportedProviderError(400, "bad chat_template_kwargs")).toBe(false);
    expect(isVisionUnsupportedProviderError(500, "image is not supported")).toBe(false);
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

  test("the prompt contract is pinned by a deterministic SHA-256", () => {
    expect(VISION_PROMPT_HASH).toBe(sha256Hex(VISION_CAPTION_SYSTEM_PROMPT));
    expect(VISION_PROMPT_HASH).toMatch(/^[0-9a-f]{64}$/);
    expect(VISION_CAPTION_SYSTEM_PROMPT).toContain("visible_text");
    expect(VISION_CAPTION_SYSTEM_PROMPT).toContain("Never invent");
    expect(VISION_CAPTION_SYSTEM_PROMPT).toContain('"confidence":0');
  });
});

/* -------------------------------------------------------------- fake ports */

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

interface FakeStoreOptions {
  pending: VisionPendingImage[];
  blobs?: Map<string, VisionImageBlob | Error>;
  cache?: VisionCaptionCacheEntry[];
}

class FakeStore implements VisionStorePort {
  pending: VisionPendingImage[];
  blobs: Map<string, VisionImageBlob | Error>;
  cache = new Map<string, VisionCaptionCacheEntry>();
  writes = 0;
  blobReads = 0;
  cacheReads = 0;
  statuses: Array<{ imageId: string; status: string; detail?: string }> = [];

  constructor(options: FakeStoreOptions) {
    this.pending = [...options.pending];
    this.blobs = options.blobs ?? new Map();
    for (const entry of options.cache ?? []) this.cache.set(cacheKeyOf(entry), entry);
  }

  listPendingImages(query: VisionPendingImagesQuery): VisionPendingImage[] {
    const rows = this.pending.filter(
      (image) =>
        image.scopeId === query.scopeId &&
        (query.sourceUri === undefined || image.parentSourceUri === query.sourceUri),
    );
    return query.limit === undefined ? rows : rows.slice(0, query.limit);
  }

  getImageBlob(image: VisionPendingImage): VisionImageBlob | undefined {
    this.blobReads += 1;
    const entry = this.blobs.get(image.imageSha256);
    if (entry instanceof Error) throw entry;
    return entry;
  }

  getCachedCaption(
    scopeId: string,
    imageSha256: string,
    modelId: string,
    promptHash: string,
  ): VisionCaptionCacheEntry | undefined {
    this.cacheReads += 1;
    return this.cache.get(`${scopeId}\u0000${imageSha256}\u0000${modelId}\u0000${promptHash}`);
  }

  putCachedCaption(entry: VisionCaptionCacheEntry): void {
    this.writes += 1;
    this.cache.set(cacheKeyOf(entry), entry);
  }

  markCaptioned(imageId: string, evidenceId: string): void {
    this.writes += 1;
    this.statuses.push({ imageId, status: "captioned", detail: evidenceId });
    this.pending = this.pending.filter((image) => image.id !== imageId);
  }

  markSkippedLowSignal(imageId: string, reason: string): void {
    this.writes += 1;
    this.statuses.push({ imageId, status: "skipped_low_signal", detail: reason });
    this.pending = this.pending.filter((image) => image.id !== imageId);
  }

  markFailed(imageId: string, message: string): void {
    this.writes += 1;
    this.statuses.push({ imageId, status: "failed", detail: message });
    this.pending = this.pending.filter((image) => image.id !== imageId);
  }

  statusOf(imageId: string): string | undefined {
    return this.statuses.find((entry) => entry.imageId === imageId)?.status;
  }
}

function cacheKeyOf(entry: VisionCaptionCacheEntry): string {
  return `${entry.scopeId}\u0000${entry.imageSha256}\u0000${entry.modelId}\u0000${entry.promptHash}`;
}

interface RecordedEvidence {
  id: string;
  input: Parameters<VisionEnginePort["recordEvidence"]>[0];
}

class FakeEngine implements VisionEnginePort {
  evidence: RecordedEvidence[] = [];
  derivations: Array<{
    scopeId: string;
    derivedEvidenceId: string;
    parentEvidenceId: string;
    mode: string;
  }> = [];
  beliefs: Array<Parameters<VisionEnginePort["assertBelief"]>[0]> = [];
  private seq = 0;

  recordEvidence(
    input: Parameters<VisionEnginePort["recordEvidence"]>[0],
    _signer?: Parameters<VisionEnginePort["recordEvidence"]>[1],
  ): Promise<{ id: string }> {
    this.seq += 1;
    const id = `ev_vision_${this.seq}`;
    this.evidence.push({ id, input });
    return Promise.resolve({ id });
  }

  linkEvidenceDerivation(
    scopeId: string,
    derivedEvidenceId: string,
    parentEvidenceId: string,
    mode: "strict" | "loose",
  ): Promise<void> {
    this.derivations.push({ scopeId, derivedEvidenceId, parentEvidenceId, mode });
    return Promise.resolve();
  }

  assertBelief(
    input: Parameters<VisionEnginePort["assertBelief"]>[0],
    _signer?: Parameters<VisionEnginePort["assertBelief"]>[1],
  ): Promise<{ id: string }> {
    this.beliefs.push(input);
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
  return { mimeType: "image/png", dataBase64, sha256: imageSha256 };
}

/* ------------------------------------------------------------------- worker */

describe("VisionBackfillWorker", () => {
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
          payload: payload({ title: "cached" }),
        },
      ],
    });
    const engine = new FakeEngine();
    const client = new FakeVisionClient();
    const worker = new VisionBackfillWorker({ store, engine, client });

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
    const worker = new VisionBackfillWorker({ store, engine, client });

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
      const link = engine.derivations.find((entry) => entry.derivedEvidenceId === record.id);
      expect(link).toEqual({
        scopeId: SCOPE,
        derivedEvidenceId: record.id,
        parentEvidenceId: image.parentEvidenceId,
        mode: "strict",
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
    const worker = new VisionBackfillWorker({ store, engine, client });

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
      derivedEvidenceId: latest?.id ?? "",
      parentEvidenceId: "ev_doc_c",
      mode: "strict",
    });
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
    const worker = new VisionBackfillWorker({ store, engine, client });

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
    const worker = new VisionBackfillWorker({ store, engine, client });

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

    // A blob whose address disagrees with its row is poison too: never captioned.
    const mismatched = pendingImage({ id: "img-mismatch", imageSha256: SHA_A });
    const mismatchStore = new FakeStore({
      pending: [mismatched],
      blobs: new Map([[SHA_A, { mimeType: "image/png", dataBase64: PNG_B64, sha256: SHA_B }]]),
    });
    const mismatchClient = new FakeVisionClient();
    const mismatchReport = await new VisionBackfillWorker({
      store: mismatchStore,
      engine: new FakeEngine(),
      client: mismatchClient,
    }).run({ scopeId: SCOPE });
    expect(mismatchReport.imagesFailed).toBe(1);
    expect(mismatchStore.statusOf("img-mismatch")).toBe("failed");
    expect(mismatchClient.calls).toHaveLength(0);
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
    const preReport = await new VisionBackfillWorker({ store, engine, client }).run({
      scopeId: SCOPE,
      signal: pre.signal,
    });
    expect(preReport.aborted).toBe(true);
    expect(preReport.modelCalls).toBe(0);
    expect(preReport.imagesUnprocessed).toBe(3);
    expect(client.calls).toHaveLength(0);
    expect(store.writes).toBe(0);

    // Aborted between images: the finished image stays captioned, the rest are
    // neither failed nor captured.
    const mid = new AbortController();
    const midReport = await new VisionBackfillWorker({ store, engine, client }).run({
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
    const report = await new VisionBackfillWorker({ store, engine, client }).run({
      scopeId: SCOPE,
      concurrency: 1,
    });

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
    }).run({ scopeId: SCOPE, sourceUri: "doc-a.md", maxImages: 1 });

    expect(report.imagesTotal).toBe(1);
    expect(report.imagesCaptioned).toBe(1);
    expect(store.statusOf("img-a1")).toBe("captioned");
    expect(store.statusOf("img-b1") ?? "pending").toBe("pending");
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
