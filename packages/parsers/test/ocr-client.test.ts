import { describe, expect, test } from "bun:test";

import { NEMOTRON_PARSE_PROMPT, type OcrRoleConfig } from "../src/ocr-config.ts";
import {
  OcrConcurrencyLimiter,
  OcrEndpointError,
  createOcrClient,
  normalizeOcrOutput,
} from "../src/ocr-client.ts";

function baseConfig(overrides: Partial<OcrRoleConfig> = {}): OcrRoleConfig {
  return {
    model: "nvidia/nemotron-parse",
    baseUrl: "http://ocr.local:8000/v1",
    apiKey: "sk-test-key",
    endpointLabel: "http://ocr.local:8000",
    profile: "nemotron-parse",
    prompt: NEMOTRON_PARSE_PROMPT,
    concurrency: 2,
    dpi: 150,
    maxPages: 10,
    timeoutMs: 5_000,
    ...overrides,
  };
}

interface FetchCall {
  url: string;
  init: RequestInit | undefined;
  headers: Headers;
  body: string | undefined;
}

function makeFetch(
  handler: (call: FetchCall, index: number) => Response | Promise<Response>,
): { fetchImpl: typeof fetch; calls: FetchCall[] } {
  const calls: FetchCall[] = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url =
      typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const call: FetchCall = {
      url,
      init,
      headers: new Headers(init?.headers),
      body: typeof init?.body === "string" ? init.body : undefined,
    };
    calls.push(call);
    return await handler(call, calls.length - 1);
  }) as unknown as typeof fetch;
  return { fetchImpl, calls };
}

function chatResponse(
  content: string | unknown[],
  options: {
    finishReason?: string;
    promptTokens?: number;
    completionTokens?: number;
    omitUsage?: boolean;
    status?: number;
  } = {},
): Response {
  const body: Record<string, unknown> = {
    choices: [
      {
        message: { role: "assistant", content },
        ...(options.finishReason !== undefined
          ? { finish_reason: options.finishReason }
          : { finish_reason: "stop" }),
      },
    ],
  };
  if (options.omitUsage !== true) {
    body.usage = {
      prompt_tokens: options.promptTokens ?? 0,
      completion_tokens: options.completionTokens ?? 0,
    };
  }
  return new Response(JSON.stringify(body), {
    status: options.status ?? 200,
    headers: { "content-type": "application/json" },
  });
}

async function expectRejectsAbort(promise: Promise<unknown>): Promise<void> {
  let caught: unknown;
  try {
    await promise;
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(Error);
  expect((caught as Error).name).toBe("AbortError");
}

describe("OpenAICompatibleOcrClient request shape", () => {
  test("sends exact Nemotron request with image_url first, text second and Bearer auth", async () => {
    const bytes = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
    const { fetchImpl, calls } = makeFetch(() => chatResponse("Invoice", {
      promptTokens: 123,
      completionTokens: 45,
    }));
    const config = baseConfig({ baseUrl: "http://ocr.local:8000/v1/" });
    const client = createOcrClient({ config, fetchImpl });

    const result = await client.ocrImage({
      imageBytes: bytes,
      mimeType: "image/png",
      pageNumber: 1,
    });

    expect(calls).toHaveLength(1);
    const call = calls[0];
    expect(call).toBeDefined();
    expect(call?.url).toBe("http://ocr.local:8000/v1/chat/completions");
    expect(call?.init?.method).toBe("POST");
    expect(call?.headers.get("content-type")).toBe("application/json");
    expect(call?.headers.get("accept")).toBe("application/json");
    expect(call?.headers.get("authorization")).toBe("Bearer sk-test-key");

    const payload = JSON.parse(call?.body ?? "{}") as {
      model: string;
      max_tokens: number;
      temperature: number;
      messages: Array<{ role: string; content: Array<Record<string, unknown>> }>;
    };
    expect(payload.model).toBe("nvidia/nemotron-parse");
    expect(payload.max_tokens).toBe(4096);
    expect(payload.temperature).toBe(0.01);
    expect(payload.messages).toHaveLength(1);
    expect(payload.messages[0]?.role).toBe("user");
    const content = payload.messages[0]?.content ?? [];
    expect(content).toHaveLength(2);
    expect(content[0]?.type).toBe("image_url");
    expect(content[0]?.image_url).toEqual({
      url: `data:image/png;base64,${Buffer.from(bytes).toString("base64")}`,
    });
    expect(content[1]?.type).toBe("text");
    expect(content[1]?.text).toBe(NEMOTRON_PARSE_PROMPT);

    expect(result.rawText).toBe("Invoice");
    expect(result.markdown).toBe("Invoice");
    expect(result.inputTokens).toBe(123);
    expect(result.outputTokens).toBe(45);
    expect(result.finishReason).toBe("stop");
    expect(result.truncated).toBe(false);
    expect(result.strippedTagCount).toBe(0);
    expect(result.classesSeen).toEqual([]);
    expect(result.elapsedMs).toBeGreaterThanOrEqual(0);
  });

  test("omits Authorization when apiKey is absent", async () => {
    const config = baseConfig();
    delete config.apiKey;
    const { fetchImpl, calls } = makeFetch(() => chatResponse("ok"));
    const client = createOcrClient({ config, fetchImpl });

    await client.ocrImage({
      imageBytes: new Uint8Array([1, 2, 3]),
      mimeType: "image/jpeg",
    });

    expect(calls).toHaveLength(1);
    expect(calls[0]?.headers.has("authorization")).toBe(false);
    const payload = JSON.parse(calls[0]?.body ?? "{}") as {
      messages: Array<{ content: Array<{ type: string; image_url?: { url: string } }> }>;
    };
    expect(payload.messages[0]?.content[0]?.image_url?.url).toBe(
      `data:image/jpeg;base64,${Buffer.from([1, 2, 3]).toString("base64")}`,
    );
    expect(client.config).toBe(config);
  });
});

describe("OCR output normalization", () => {
  test("normalizes real Nemotron tagged invoice Markdown", async () => {
    const raw = [
      "</s><s><predict_bbox><predict_classes><output_markdown><predict_no_text_in_pic>",
      "<x_0.0605><y_0.0602>Rechnung Nr. 2026-0042<x_0.4688><y_0.0867><class_Title>",
      "<x_0.0605><y_0.0900>Übersicht Kunde<x_0.5000><y_0.1000><class_Section-header>",
      "<x_0.0605><y_0.1200>Rechnungsdatum: 22.12.2026<x_0.5000><y_0.1500><class_Text>",
      "<x_0.0605><y_0.1600>Position Eins<x_0.5000><y_0.1700><class_List-item>",
      "<x_0.0605><y_0.1800>Position Zwei<x_0.5000><y_0.1900><class_List-item>",
      "<x_0.0605><y_0.1950><x_0.583><y_0.3281><class_Picture>",
      "<x_0.0605><y_0.2100>\\begin{tabular}{cc}",
      "Posten & Betrag \\\\",
      "OCR & 2.499,00 \\\\",
      "\\end{tabular}<x_0.583><y_0.3281><class_Table>",
    ].join("\n");

    const { fetchImpl } = makeFetch(() => chatResponse(raw));
    const client = createOcrClient({ config: baseConfig(), fetchImpl });
    const result = await client.ocrImage({
      imageBytes: new Uint8Array([1, 2, 3]),
      mimeType: "image/png",
    });

    expect(result.markdown).toBe(
      [
        "### Rechnung Nr. 2026-0042",
        "",
        "#### Übersicht Kunde",
        "",
        "Rechnungsdatum: 22.12.2026",
        "",
        "- Position Eins",
        "- Position Zwei",
        "",
        "\\begin{tabular}{cc}",
        "Posten & Betrag \\\\",
        "OCR & 2.499,00 \\\\",
        "\\end{tabular}",
      ].join("\n"),
    );
    expect(result.markdown).not.toContain("<x_");
    expect(result.markdown).not.toContain("<y_");
    expect(result.markdown).not.toContain("<class_");
    expect(result.markdown).not.toContain("<predict_");
    expect(result.markdown).not.toContain("</s>");
    expect(result.markdown).not.toContain("<tbc>");
    expect(result.strippedTagCount).toBeGreaterThan(0);
    expect(result.classesSeen).toEqual([
      "Title",
      "Section-header",
      "Text",
      "List-item",
      "Picture",
      "Table",
    ]);
  });

  test("normalizes leading hashes, existing list markers and untagged Markdown", () => {
    const tagged =
      "# Already heading<class_Title>\n## Subhead<class_Section-header>\n" +
      "- Item one<class_List-item>\n2. Item two<class_List-item>\n" +
      "<class_Picture>";
    const normalized = normalizeOcrOutput(tagged, "nemotron-parse");
    expect(normalized.markdown).toBe(
      "### Already heading\n\n#### Subhead\n\n- Item one\n2. Item two",
    );
    expect(normalized.classesSeen).toEqual([
      "Title",
      "Section-header",
      "List-item",
      "Picture",
    ]);

    const untagged = normalizeOcrOutput(
      "<x_0.1><y_0.2># Plain **Markdown**\n\n\n\nSecond line<x_0.3><y_0.4>",
      "nemotron-parse",
    );
    expect(untagged.markdown).toBe("# Plain **Markdown**\n\nSecond line");
    expect(untagged.classesSeen).toEqual([]);
    expect(untagged.strippedTagCount).toBe(4);
  });

  test("normalizes paired/prefix class tags and strips stray closing or malformed tags", () => {
    const raw = [
      "<class_title>Rechnung\nNr. 2026</class_title>",
      "<class_Section-header>Übersicht Kunde</class_Section-header>",
      "<class_Text>Rechnungsdatum: 22.12.2026</class_Text>",
      "<class_List-item>Position Eins</class_List-item>",
      "<class_List-item>Position Zwei</class_List-item>",
      "<class_Text>Ende</class_Text>",
      "</class_Title> <class_> <x_bad> <y_bad> <class_Broken",
    ].join("\n");

    const normalized = normalizeOcrOutput(raw, "nemotron-parse");

    expect(normalized.markdown).toBe(
      [
        "### Rechnung Nr. 2026",
        "",
        "#### Übersicht Kunde",
        "",
        "Rechnungsdatum: 22.12.2026",
        "",
        "- Position Eins",
        "- Position Zwei",
        "",
        "Ende",
      ].join("\n"),
    );
    expect(normalized.markdown).not.toContain("</class_");
    expect(normalized.markdown).not.toContain("<class_");
    expect(normalized.markdown).not.toContain("<x_");
    expect(normalized.markdown).not.toContain("<y_");
    expect(normalized.classesSeen).toEqual([
      "title",
      "Section-header",
      "Text",
      "List-item",
    ]);
  });

  test("prefix-only class tags label following text", () => {
    const normalized = normalizeOcrOutput(
      "<x_0.1><class_Title>Invoice<class_Text>Body text<class_List-item>First item",
      "nemotron-parse",
    );
    expect(normalized.markdown).toBe("### Invoice\n\nBody text\n\n- First item");
    expect(normalized.classesSeen).toEqual(["Title", "Text", "List-item"]);
  });

  test("collapses short multiline headings and preserves long multi-paragraph titles", () => {
    const short = normalizeOcrOutput(
      "<class_Title>Invoice\nNumber 42</class_Title>",
      "nemotron-parse",
    );
    expect(short.markdown).toBe("### Invoice Number 42");

    const paragraph =
      "This is a genuinely long title paragraph with many words that should remain body text instead of being collapsed into a heading line.";
    const long = normalizeOcrOutput(
      `<class_Title>${paragraph}\n\n${paragraph}</class_Title>`,
      "nemotron-parse",
    );
    expect(long.markdown).not.toContain("###");
    expect(long.markdown).toBe(`${paragraph}\n\n${paragraph}`);
  });

  test("generic-markdown unwraps a single outer code fence", () => {
    for (const fence of ["markdown", "md", ""]) {
      const raw = "```" + fence + "\r\n# Bericht\r\n\r\n\r\n\r\nText hier   \r\n\r\n```";
      const normalized = normalizeOcrOutput(raw, "generic-markdown");
      expect(normalized.markdown).toBe("# Bericht\n\nText hier");
      expect(normalized.strippedTagCount).toBe(0);
      expect(normalized.classesSeen).toEqual([]);
    }
  });

  test("finish_reason length sets truncated and array content parts are joined", async () => {
    const { fetchImpl } = makeFetch(() =>
      chatResponse(
        [
          { type: "text", text: "```markdown\n" },
          { type: "text", text: "# Page\n" },
          { type: "text", text: "```" },
        ],
        { finishReason: "length", omitUsage: true },
      ),
    );
    const client = createOcrClient({
      config: baseConfig({ profile: "generic-markdown", prompt: "Transcribe." }),
      fetchImpl,
    });
    const result = await client.ocrImage({
      imageBytes: new Uint8Array([9]),
      mimeType: "image/png",
    });

    expect(result.rawText).toBe("```markdown\n# Page\n```");
    expect(result.markdown).toBe("# Page");
    expect(result.finishReason).toBe("length");
    expect(result.truncated).toBe(true);
    expect(result.inputTokens).toBe(0);
    expect(result.outputTokens).toBe(0);
  });
});

describe("OcrConcurrencyLimiter", () => {
  test("clamps limit to an integer >= 1", () => {
    expect(new OcrConcurrencyLimiter(0).limit).toBe(1);
    expect(new OcrConcurrencyLimiter(-3).limit).toBe(1);
    expect(new OcrConcurrencyLimiter(2.9).limit).toBe(2);
    expect(new OcrConcurrencyLimiter(Number.NaN).limit).toBe(1);
  });

  test("bounds in-flight calls to limit and preserves FIFO wake-up", async () => {
    const limiter = new OcrConcurrencyLimiter(2);
    const started: string[] = [];
    const resolvers = new Map<string, () => void>();
    const makeTask = (name: string) =>
      limiter.run(async () => {
        started.push(name);
        await new Promise<void>((resolve) => resolvers.set(name, resolve));
        return name;
      });

    const a = makeTask("a");
    const b = makeTask("b");
    await Bun.sleep(0);
    expect(limiter.active).toBe(2);
    expect(limiter.pending).toBe(0);
    expect(started).toEqual(["a", "b"]);

    const c = makeTask("c");
    const d = makeTask("d");
    await Bun.sleep(0);
    expect(limiter.active).toBe(2);
    expect(limiter.pending).toBe(2);
    expect(started).toEqual(["a", "b"]);

    resolvers.get("a")?.();
    expect(await a).toBe("a");
    await Bun.sleep(0);
    expect(started).toEqual(["a", "b", "c"]);
    expect(limiter.active).toBe(2);
    expect(limiter.pending).toBe(1);

    resolvers.get("b")?.();
    expect(await b).toBe("b");
    await Bun.sleep(0);
    expect(started).toEqual(["a", "b", "c", "d"]);

    resolvers.get("c")?.();
    resolvers.get("d")?.();
    expect(await Promise.all([c, d])).toEqual(["c", "d"]);
    expect(limiter.active).toBe(0);
    expect(limiter.pending).toBe(0);
  });

  test("rejects aborted waiters immediately without consuming slots", async () => {
    const limiter = new OcrConcurrencyLimiter(1);
    let releaseRunning: (() => void) | undefined;
    const running = limiter.run(async () => {
      await new Promise<void>((resolve) => {
        releaseRunning = resolve;
      });
      return "running";
    });
    await Bun.sleep(0);

    const controller = new AbortController();
    let waiterRan = false;
    const queued = limiter.run(async () => {
      waiterRan = true;
      return "queued";
    }, controller.signal);
    await Bun.sleep(0);
    expect(limiter.active).toBe(1);
    expect(limiter.pending).toBe(1);

    controller.abort();
    await expectRejectsAbort(queued);
    expect(waiterRan).toBe(false);
    expect(limiter.pending).toBe(0);
    expect(limiter.active).toBe(1);

    releaseRunning?.();
    expect(await running).toBe("running");
    await Bun.sleep(0);
    expect(limiter.active).toBe(0);
    expect(await limiter.run(async () => "after")).toBe("after");
    expect(limiter.active).toBe(0);
  });

  test("rejects immediately when signal is already aborted", async () => {
    const limiter = new OcrConcurrencyLimiter(2);
    const controller = new AbortController();
    controller.abort();
    let ran = false;
    await expectRejectsAbort(
      limiter.run(async () => {
        ran = true;
        return "never";
      }, controller.signal),
    );
    expect(ran).toBe(false);
    expect(limiter.active).toBe(0);
    expect(limiter.pending).toBe(0);
  });
});

describe("OpenAICompatibleOcrClient retries and timeouts", () => {
  test("retries 429 honouring numeric Retry-After clamped to maxRetryDelayMs", async () => {
    const { fetchImpl, calls } = makeFetch((_call, index) => {
      if (index === 0) {
        return new Response("slow down", {
          status: 429,
          headers: { "retry-after": "0.02" },
        });
      }
      return chatResponse("done");
    });
    const client = createOcrClient({
      config: baseConfig(),
      fetchImpl,
      maxRetries: 2,
      retryBaseDelayMs: 1,
      maxRetryDelayMs: 100,
    });
    const started = Date.now();
    const result = await client.ocrImage({
      imageBytes: new Uint8Array([1]),
      mimeType: "image/png",
    });
    const elapsed = Date.now() - started;

    expect(result.markdown).toBe("done");
    expect(calls).toHaveLength(2);
    expect(elapsed).toBeGreaterThanOrEqual(10);

    const clamped = makeFetch((_call, index) => {
      if (index === 0) {
        return new Response("slow down", {
          status: 429,
          headers: { "retry-after": "999" },
        });
      }
      return chatResponse("clamped");
    });
    const clampedClient = createOcrClient({
      config: baseConfig(),
      fetchImpl: clamped.fetchImpl,
      maxRetries: 1,
      retryBaseDelayMs: 1,
      maxRetryDelayMs: 20,
    });
    const clampedStart = Date.now();
    const clampedResult = await clampedClient.ocrImage({
      imageBytes: new Uint8Array([1]),
      mimeType: "image/png",
    });
    const clampedElapsed = Date.now() - clampedStart;
    expect(clampedResult.markdown).toBe("clamped");
    expect(clamped.calls).toHaveLength(2);
    expect(clampedElapsed).toBeGreaterThanOrEqual(10);
    expect(clampedElapsed).toBeLessThan(500);
  });

  test("retries 429 and 503 honouring HTTP-date Retry-After clamped to maxRetryDelayMs", async () => {
    for (const status of [429, 503]) {
      const retryDate = new Date(Date.now() + 30_000).toUTCString();
      const { fetchImpl, calls } = makeFetch((_call, index) => {
        if (index === 0) {
          return new Response("slow down", {
            status,
            headers: { "retry-after": retryDate },
          });
        }
        return chatResponse("done");
      });
      const client = createOcrClient({
        config: baseConfig(),
        fetchImpl,
        maxRetries: 1,
        retryBaseDelayMs: 1,
        maxRetryDelayMs: 50,
      });
      const started = Date.now();
      const result = await client.ocrImage({
        imageBytes: new Uint8Array([1]),
        mimeType: "image/png",
      });
      const elapsed = Date.now() - started;
      expect(result.markdown).toBe("done");
      expect(calls).toHaveLength(2);
      expect(elapsed).toBeGreaterThanOrEqual(30);
      expect(elapsed).toBeLessThan(500);
    }
  });

  test("releases concurrency limiter slot during retry backoff", async () => {
    const limiter = new OcrConcurrencyLimiter(1);
    const { fetchImpl, calls } = makeFetch((_call, index) => {
      if (index === 0) return new Response("busy", { status: 503 });
      return chatResponse(`call-${index}`);
    });
    const client = createOcrClient({
      config: baseConfig(),
      fetchImpl,
      limiter,
      maxRetries: 1,
      retryBaseDelayMs: 400,
      maxRetryDelayMs: 400,
    });
    const pageA = client.ocrImage({ imageBytes: new Uint8Array([1]), mimeType: "image/png" });
    await Bun.sleep(30);
    expect(calls).toHaveLength(1);
    expect(limiter.active).toBe(0);

    const bStarted = Date.now();
    const resultB = await client.ocrImage({
      imageBytes: new Uint8Array([2]),
      mimeType: "image/png",
    });
    expect(Date.now() - bStarted).toBeLessThan(200);
    expect(resultB.markdown).toBe("call-1");

    const resultA = await pageA;
    expect(resultA.markdown).toBe("call-2");
    expect(calls).toHaveLength(3);
  });

  test("caps response body at 4 MiB and cancels the stream", async () => {
    let cancelled = false;
    const chunk = new Uint8Array(1024 * 1024);
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.enqueue(chunk);
      },
      cancel() {
        cancelled = true;
      },
    });
    const { fetchImpl } = makeFetch(
      () =>
        new Response(stream, {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
    );
    const client = createOcrClient({ config: baseConfig(), fetchImpl, maxRetries: 0 });

    let caught: unknown;
    try {
      await client.ocrImage({ imageBytes: new Uint8Array([1]), mimeType: "image/png" });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(OcrEndpointError);
    const endpointError = caught as OcrEndpointError;
    expect(endpointError.retryable).toBe(false);
    expect(endpointError.message).toContain("exceeded");
    expect(endpointError.message).not.toContain("sk-test-key");
    expect(cancelled).toBe(true);
  });

  test("400 with a stalled body is non-retryable", async () => {
    let cancelled = false;
    const stuck = new ReadableStream<Uint8Array>({
      start() {
        /* never enqueues or closes */
      },
      cancel() {
        cancelled = true;
      },
    });
    const { fetchImpl, calls } = makeFetch(
      () =>
        new Response(stuck, {
          status: 400,
          headers: { "content-type": "text/plain" },
        }),
    );
    const client = createOcrClient({
      config: baseConfig({ timeoutMs: 25 }),
      fetchImpl,
      maxRetries: 2,
      retryBaseDelayMs: 1,
      maxRetryDelayMs: 10,
    });

    let caught: unknown;
    try {
      await client.ocrImage({ imageBytes: new Uint8Array([1]), mimeType: "image/png" });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(OcrEndpointError);
    const endpointError = caught as OcrEndpointError;
    expect(endpointError.status).toBe(400);
    expect(endpointError.retryable).toBe(false);
    expect(endpointError.message).toContain("HTTP 400");
    expect(calls).toHaveLength(1);
    expect(cancelled).toBe(true);
  });

  test("cancels a fetch response that resolves after timeout", async () => {
    let cancelled = false;
    const stream = new ReadableStream<Uint8Array>({
      start() {
        /* never enqueues or closes */
      },
      cancel() {
        cancelled = true;
      },
    });
    const { fetchImpl, calls } = makeFetch(
      () =>
        new Promise<Response>((resolve) => {
          setTimeout(
            () =>
              resolve(
                new Response(stream, {
                  status: 200,
                  headers: { "content-type": "application/json" },
                }),
              ),
            40,
          );
        }),
    );
    const client = createOcrClient({
      config: baseConfig({ timeoutMs: 15 }),
      fetchImpl,
      maxRetries: 0,
    });

    let caught: unknown;
    try {
      await client.ocrImage({ imageBytes: new Uint8Array([1]), mimeType: "image/png" });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(OcrEndpointError);
    expect((caught as OcrEndpointError).message).toContain("timed out");
    expect(calls).toHaveLength(1);
    await Bun.sleep(60);
    expect(cancelled).toBe(true);
  });

  test("retries 503 up to maxRetries and succeeds", async () => {
    const { fetchImpl, calls } = makeFetch((_call, index) => {
      if (index < 2) return new Response("unavailable", { status: 503 });
      return chatResponse("recovered");
    });
    const client = createOcrClient({
      config: baseConfig(),
      fetchImpl,
      maxRetries: 2,
      retryBaseDelayMs: 1,
      maxRetryDelayMs: 10,
    });
    const result = await client.ocrImage({
      imageBytes: new Uint8Array([1]),
      mimeType: "image/png",
    });
    expect(result.markdown).toBe("recovered");
    expect(calls).toHaveLength(3);
  });

  test("exhausts default retries on persistent 503", async () => {
    const { fetchImpl, calls } = makeFetch(
      () => new Response("down", { status: 503 }),
    );
    const client = createOcrClient({
      config: baseConfig(),
      fetchImpl,
      retryBaseDelayMs: 1,
      maxRetryDelayMs: 10,
    });
    let caught: unknown;
    try {
      await client.ocrImage({ imageBytes: new Uint8Array([1]), mimeType: "image/png" });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(OcrEndpointError);
    const endpointError = caught as OcrEndpointError;
    expect(endpointError.status).toBe(503);
    expect(endpointError.retryable).toBe(true);
    expect(endpointError.endpointLabel).toBe("http://ocr.local:8000");
    expect(calls).toHaveLength(3);
  });

  test("does not retry 400, 401, 403 or 422", async () => {
    for (const status of [400, 401, 403, 422]) {
      const { fetchImpl, calls } = makeFetch(
        () => new Response(`error ${status}`, { status }),
      );
      const client = createOcrClient({
        config: baseConfig(),
        fetchImpl,
        maxRetries: 2,
        retryBaseDelayMs: 1,
        maxRetryDelayMs: 10,
      });
      let caught: unknown;
      try {
        await client.ocrImage({ imageBytes: new Uint8Array([1]), mimeType: "image/png" });
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(OcrEndpointError);
      const endpointError = caught as OcrEndpointError;
      expect(endpointError.status).toBe(status);
      expect(endpointError.retryable).toBe(false);
      expect(endpointError.endpointLabel).toBe("http://ocr.local:8000");
      expect(calls).toHaveLength(1);
    }
  });

  test("timeout aborts a stalled body read cleanly", async () => {
    let cancelled = false;
    const stuck = new ReadableStream<Uint8Array>({
      start() {
        /* never enqueues or closes */
      },
      cancel() {
        cancelled = true;
      },
    });
    const { fetchImpl, calls } = makeFetch(
      () =>
        new Response(stuck, {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
    );
    const client = createOcrClient({
      config: baseConfig({ timeoutMs: 25 }),
      fetchImpl,
      maxRetries: 0,
    });
    const started = Date.now();
    let caught: unknown;
    try {
      await client.ocrImage({ imageBytes: new Uint8Array([1]), mimeType: "image/png" });
    } catch (error) {
      caught = error;
    }
    const elapsed = Date.now() - started;

    expect(caught).toBeInstanceOf(OcrEndpointError);
    const endpointError = caught as OcrEndpointError;
    expect(endpointError.retryable).toBe(true);
    expect(endpointError.message).toContain("timed out");
    expect(elapsed).toBeLessThan(1_000);
    expect(calls).toHaveLength(1);
    expect(cancelled).toBe(true);
  });

  test("caller AbortSignal aborts an in-flight request immediately", async () => {
    const controller = new AbortController();
    let seenSignal: AbortSignal | undefined;
    const { fetchImpl, calls } = makeFetch((call) => {
      seenSignal = call.init?.signal ?? undefined;
      return new Promise<Response>(() => {
        /* never settles */
      });
    });
    const client = createOcrClient({
      config: baseConfig(),
      fetchImpl,
      maxRetries: 2,
      retryBaseDelayMs: 5,
    });
    const promise = client.ocrImage({
      imageBytes: new Uint8Array([1]),
      mimeType: "image/png",
      signal: controller.signal,
    });
    await Bun.sleep(5);
    controller.abort();

    let caught: unknown;
    try {
      await promise;
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(Error);
    expect((caught as Error).name).toBe("AbortError");
    expect(caught).not.toBeInstanceOf(OcrEndpointError);
    expect(calls).toHaveLength(1);
    expect(seenSignal?.aborted).toBe(true);
  });

  test("caller AbortSignal interrupts a retry backoff wait with AbortError", async () => {
    const controller = new AbortController();
    const { fetchImpl, calls } = makeFetch(
      () => new Response("unavailable", { status: 503 }),
    );
    const client = createOcrClient({
      config: baseConfig(),
      fetchImpl,
      maxRetries: 2,
      retryBaseDelayMs: 1_000,
      maxRetryDelayMs: 1_000,
    });
    const started = Date.now();
    const promise = client.ocrImage({
      imageBytes: new Uint8Array([1]),
      mimeType: "image/png",
      signal: controller.signal,
    });
    await Bun.sleep(20);
    controller.abort();

    let caught: unknown;
    try {
      await promise;
    } catch (error) {
      caught = error;
    }
    const elapsed = Date.now() - started;
    expect(caught).toBeInstanceOf(Error);
    expect((caught as Error).name).toBe("AbortError");
    expect(caught).not.toBeInstanceOf(OcrEndpointError);
    expect(calls).toHaveLength(1);
    expect(elapsed).toBeLessThan(500);
  });
});

describe("OcrEndpointError secret hygiene", () => {
  test("messages never leak apiKey or full raw URL credentials", async () => {
    const apiKey = "sk-super-secret";
    const baseUrl = "https://user:pass@ocr.example:8443/secret/v1";
    const endpointLabel = "https://ocr.example:8443";
    const config = baseConfig({ apiKey, baseUrl, endpointLabel });
    const { fetchImpl } = makeFetch(
      () =>
        new Response(
          `invalid key ${apiKey} at ${baseUrl}/chat/completions`,
          { status: 401 },
        ),
    );
    const client = createOcrClient({ config, fetchImpl, maxRetries: 2 });

    let caught: unknown;
    try {
      await client.ocrImage({ imageBytes: new Uint8Array([1]), mimeType: "image/png" });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(OcrEndpointError);
    const endpointError = caught as OcrEndpointError;
    expect(endpointError.message).toContain(endpointLabel);
    expect(endpointError.message).not.toContain(apiKey);
    expect(endpointError.message).not.toContain("user:pass");
    expect(endpointError.message).not.toContain("/secret/v1");
    expect(endpointError.message).not.toContain("chat/completions");
    expect(endpointError.endpointLabel).toBe(endpointLabel);
  });

  test("scrubs configured custom prompt from upstream error details", async () => {
    const prompt = "CORTEX_OCR_PROMPT secret custom prompt";
    const config = baseConfig({ prompt });
    const { fetchImpl } = makeFetch(
      () => new Response(`bad request echoing ${prompt}`, { status: 400 }),
    );
    const client = createOcrClient({ config, fetchImpl, maxRetries: 0 });

    let caught: unknown;
    try {
      await client.ocrImage({ imageBytes: new Uint8Array([1]), mimeType: "image/png" });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(OcrEndpointError);
    const endpointError = caught as OcrEndpointError;
    expect(endpointError.message).toContain("[prompt]");
    expect(endpointError.message).not.toContain(prompt);
  });

  test("network error messages scrub key and full URL too", async () => {
    const apiKey = "sk-network-secret";
    const baseUrl = "https://user:pass@ocr.example:8443/secret/v1";
    const endpointLabel = "https://ocr.example:8443";
    const config = baseConfig({ apiKey, baseUrl, endpointLabel });
    const { fetchImpl } = makeFetch(() => {
      throw new Error(`connect failed key=${apiKey} url=${baseUrl}/chat/completions`);
    });
    const client = createOcrClient({ config, fetchImpl, maxRetries: 0 });

    let caught: unknown;
    try {
      await client.ocrImage({ imageBytes: new Uint8Array([1]), mimeType: "image/png" });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(OcrEndpointError);
    const endpointError = caught as OcrEndpointError;
    expect(endpointError.retryable).toBe(true);
    expect(endpointError.message).toContain(endpointLabel);
    expect(endpointError.message).not.toContain(apiKey);
    expect(endpointError.message).not.toContain("user:pass");
    expect(endpointError.message).not.toContain("/secret/v1");
    expect(endpointError.message).not.toContain("chat/completions");
  });
});
