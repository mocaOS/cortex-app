/**
 * Server-side external OCR integration — hermetic proof.
 *
 * Drives the real `createCortexHttpServer` over an in-memory engine with a
 * mocked endpoint, injected page renderer and an empty `PATH` (no pdftoppm,
 * tesseract or pdftotext unless a test installs a scripted stub). One
 * `OcrClient` (and therefore one concurrency limiter) is shared per engine.
 */

import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deflateSync } from "node:zlib";

import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import { CortexEngine, DEFAULT_PRIVATE_SCOPE_ID, generateKeypair } from "@mocaos/cortex-core";
import { stripImageMetadata } from "@mocaos/cortex-parsers";

import {
  createCortexHttpServer,
  type CortexHttpOptions,
  type CortexHttpServer,
} from "../src/index.ts";
import {
  type OcrClient,
  type OcrPageRequest,
  type OcrPageResult,
  type OcrRoleConfig,
  type PdfPageRenderer,
  type RenderedPdfPage,
} from "../src/ocr-config.ts";
import type { StackCapabilities } from "../src/model-config.ts";

type Json = Record<string, any>;

// ---------------------------------------------------------------------------
// Lifecycle — env isolation + zero host OCR binaries
// ---------------------------------------------------------------------------

const ENGINES: CortexEngine[] = [];
const SERVERS: CortexHttpServer[] = [];
const DIRS: string[] = [];

const ENV_KEYS = [
  "CORTEX_OCR_MODEL",
  "CORTEX_OCR_BASE_URL",
  "CORTEX_OCR_API_KEY",
  "CORTEX_OCR_PROFILE",
  "CORTEX_OCR_PROMPT",
  "CORTEX_OCR_CONCURRENCY",
  "CORTEX_OCR_DPI",
  "CORTEX_OCR_MAX_PAGES",
  "CORTEX_OCR_TIMEOUT_MS",
  "DOCLING_SERVICE_URL",
] as const;

const ORIGINAL_ENV = new Map<string, string | undefined>();
const ORIGINAL_PATH = process.env.PATH;

beforeEach(() => {
  for (const key of ENV_KEYS) {
    ORIGINAL_ENV.set(key, process.env[key]);
    delete process.env[key];
  }
  const emptyBin = mkdtempSync(join(tmpdir(), "cortex-ocr-server-empty-bin-"));
  DIRS.push(emptyBin);
  process.env.PATH = emptyBin;
});

afterEach(async () => {
  for (const server of SERVERS.splice(0)) {
    server.server.closeAllConnections?.();
    await server.close().catch(() => undefined);
  }
  for (const engine of ENGINES.splice(0)) {
    try {
      engine.close();
    } catch {
      /* already closed */
    }
  }
  for (const dir of DIRS.splice(0)) rmSync(dir, { recursive: true, force: true });
  for (const key of ENV_KEYS) {
    const original = ORIGINAL_ENV.get(key);
    if (original === undefined) delete process.env[key];
    else process.env[key] = original;
  }
  if (ORIGINAL_PATH !== undefined) process.env.PATH = ORIGINAL_PATH;
  else delete process.env.PATH;
});

interface Runtime {
  engine: CortexEngine;
  server: CortexHttpServer;
  url: string;
}

async function startServer(options: CortexHttpOptions = {}): Promise<Runtime> {
  const engine = new CortexEngine();
  ENGINES.push(engine);
  const signer = generateKeypair("human:ocr-server-integration-test", "human");
  engine.registerPrincipal(signer);
  const server = createCortexHttpServer(engine, signer, {
    port: 0,
    host: "127.0.0.1",
    defaultScopeId: DEFAULT_PRIVATE_SCOPE_ID,
    ...options,
  });
  SERVERS.push(server);
  const info = await server.listen(0, "127.0.0.1");
  return { engine, server, url: info.url };
}

async function call(
  base: string,
  method: string,
  path: string,
  body?: unknown,
): Promise<{ status: number; json: Json }> {
  const init: RequestInit = { method, headers: {} };
  if (body !== undefined) {
    init.headers = { "content-type": "application/json" };
    init.body = JSON.stringify(body);
  }
  const response = await fetch(`${base}${path}`, init);
  const raw = await response.text();
  return {
    status: response.status,
    json: raw.trim().length > 0 ? (JSON.parse(raw) as Json) : {},
  };
}

interface UploadFile {
  name: string;
  bytes: Uint8Array;
  type?: string;
}

async function uploadMultipart(
  base: string,
  files: UploadFile[],
  fields: Record<string, string> = {},
): Promise<{ status: number; json: Json }> {
  const form = new FormData();
  for (const file of files) {
    const payload = new Uint8Array(file.bytes.byteLength);
    payload.set(file.bytes);
    form.append(
      "files",
      new File([payload], file.name, { type: file.type ?? "application/octet-stream" }),
    );
  }
  for (const [key, value] of Object.entries(fields)) form.append(key, value);
  const response = await fetch(`${base}/v1/ingest/batch`, { method: "POST", body: form });
  const raw = await response.text();
  return {
    status: response.status,
    json: raw.trim().length > 0 ? (JSON.parse(raw) as Json) : {},
  };
}

async function waitForJob(base: string, jobId: string, timeoutMs = 30_000): Promise<Json> {
  const deadline = Date.now() + timeoutMs;
  let last: Json = {};
  while (Date.now() < deadline) {
    const response = await fetch(
      `${base}/v1/ingest/status?jobId=${encodeURIComponent(jobId)}`,
    );
    last = (await response.json()) as Json;
    if (last.status === "completed" || last.status === "failed" || last.status === "cancelled") {
      return last;
    }
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 20));
  }
  throw new Error(`ingest job ${jobId} did not finish: ${JSON.stringify(last)}`);
}

async function recallText(base: string, query: string, k = 8): Promise<string> {
  const answer = await call(base, "POST", "/v1/recall", {
    scope: DEFAULT_PRIVATE_SCOPE_ID,
    query,
    k,
  });
  const items = (answer.json.items as Json[] | undefined) ?? [];
  return items.map((item) => String(item.content ?? "")).join("\n");
}

// ---------------------------------------------------------------------------
// Fixtures + mocks
// ---------------------------------------------------------------------------

const text = (value: string): Uint8Array => new TextEncoder().encode(value);
const sha = (value: Uint8Array): string => createHash("sha256").update(value).digest("hex");

function baseConfig(overrides: Partial<OcrRoleConfig> = {}): OcrRoleConfig {
  return {
    model: "nvidia/nemotron-3.5-parse",
    baseUrl: "http://ocr.test:8000/v1",
    apiKey: "mock-ocr-key",
    endpointLabel: "http://ocr.test:8000",
    profile: "nemotron-parse",
    prompt: "OCR this page",
    concurrency: 4,
    dpi: 150,
    maxPages: 200,
    timeoutMs: 5_000,
    ...overrides,
  };
}

function makePageResult(markdown: string, overrides: Partial<OcrPageResult> = {}): OcrPageResult {
  return {
    markdown,
    rawText: markdown,
    inputTokens: 10,
    outputTokens: 5,
    elapsedMs: 1,
    truncated: false,
    strippedTagCount: 0,
    classesSeen: [],
    ...overrides,
  };
}

function makeClient(
  respond: (request: OcrPageRequest) => OcrPageResult | Promise<OcrPageResult>,
  overrides: Partial<OcrRoleConfig> = {},
): { client: OcrClient; requests: OcrPageRequest[] } {
  const requests: OcrPageRequest[] = [];
  const client: OcrClient = {
    config: baseConfig(overrides),
    async ocrImage(request) {
      requests.push(request);
      return await respond(request);
    },
  };
  return { client, requests };
}

function makeRenderer(
  totalPages: number,
  log?: Array<{ startPage: number; endPage: number }>,
): PdfPageRenderer {
  return async (pdfBytes, range) => {
    log?.push({ startPage: range.startPage, endPage: range.endPage });
    const pages: RenderedPdfPage[] = [];
    const last = Math.min(range.endPage, totalPages);
    for (let pageNumber = range.startPage; pageNumber <= last; pageNumber += 1) {
      pages.push({
        pageNumber,
        bytes: Uint8Array.from([pageNumber, ...pdfBytes.subarray(0, 4)]),
        mimeType: "image/png",
      });
    }
    return { ok: true, pages, reachedEof: last < range.endPage };
  };
}

/** Minimal N-page PDF; optionally carries an embedded raster image object. */
function pdfWithPageCount(pageCount: number, options: { hasImage?: boolean } = {}): Uint8Array {
  const bodies: string[] = [];
  bodies.push("<< /Type /Catalog /Pages 2 0 R >>");
  const kids = Array.from({ length: pageCount }, (_value, index) => `${index + 3} 0 R`).join(" ");
  bodies.push(`<< /Type /Pages /Kids [${kids}] /Count ${pageCount} >>`);
  const contentObjectNumber = 3 + pageCount;
  for (let index = 0; index < pageCount; index += 1) {
    bodies.push(`<< /Type /Page /Parent 2 0 R /Contents ${contentObjectNumber} 0 R >>`);
  }
  bodies.push("<< /Length 0 >>\nstream\n\nendstream");
  if (options.hasImage === true) {
    bodies.push(
      "<< /Type /XObject /Subtype /Image /Width 1 /Height 1 /Length 0 >>\nstream\n\nendstream",
    );
  }
  const bodyText = bodies
    .map((body, index) => `${index + 1} 0 obj\n${body}\nendobj\n`)
    .join("");
  return new Uint8Array(
    Buffer.from(`%PDF-1.7\n${bodyText}trailer << /Root 1 0 R >>\n%%EOF\n`, "latin1"),
  );
}

function installFakePdftotext(output: string): void {
  const dir = mkdtempSync(join(tmpdir(), "cortex-ocr-server-pdftotext-"));
  DIRS.push(dir);
  writeFileSync(
    join(dir, "pdftotext"),
    `#!/bin/sh\nprintf '%s' '${output.replace(/'/gu, "'\\''")}'\n`,
    { mode: 0o755 },
  );
  process.env.PATH = dir;
}

function chatResponse(content: string, promptTokens: number, completionTokens: number): Response {
  return new Response(
    JSON.stringify({
      choices: [{ message: { role: "assistant", content }, finish_reason: "stop" }],
      usage: { prompt_tokens: promptTokens, completion_tokens: completionTokens },
    }),
    { status: 200, headers: { "content-type": "application/json" } },
  );
}

const bytes = (...parts: Array<Uint8Array | number[]>): Uint8Array => {
  const chunks = parts.map((part) => (part instanceof Uint8Array ? part : Uint8Array.from(part)));
  const out = new Uint8Array(chunks.reduce((sum, part) => sum + part.byteLength, 0));
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
};

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let index = 0; index < 256; index += 1) {
    let value = index;
    for (let bit = 0; bit < 8; bit += 1) {
      value = (value & 1) === 1 ? (0xedb88320 ^ (value >>> 1)) >>> 0 : value >>> 1;
    }
    table[index] = value >>> 0;
  }
  return table;
})();

function crc32(input: Uint8Array): number {
  let crc = 0xffffffff;
  for (const byte of input) {
    crc = ((CRC_TABLE[(crc ^ byte) & 0xff] as number) ^ (crc >>> 8)) >>> 0;
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function u32be(value: number): number[] {
  return [(value >>> 24) & 0xff, (value >>> 16) & 0xff, (value >>> 8) & 0xff, value & 0xff];
}

function pngChunk(type: string, data: Uint8Array): Uint8Array {
  const typeBytes = text(type);
  const crcInput = bytes(typeBytes, data);
  return bytes(
    Uint8Array.from(u32be(data.byteLength)),
    crcInput,
    Uint8Array.from(u32be(crc32(crcInput))),
  );
}

/** A valid 2×2 RGBA PNG carrying fake EXIF GPS + a text comment. */
function buildPngWithExif(): Uint8Array {
  const width = 2;
  const height = 2;
  const raw = new Uint8Array(width * height * 4 + height);
  for (let index = 0; index < raw.byteLength; index += 1) raw[index] = index & 0xff;
  return bytes(
    Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk(
      "IHDR",
      bytes(Uint8Array.from(u32be(width)), Uint8Array.from(u32be(height)), [8, 6, 0, 0, 0]),
    ),
    pngChunk("sRGB", Uint8Array.from([0])),
    pngChunk("eXIf", text("GPSLatitude=52.5163;GPSLongitude=13.3777")),
    pngChunk("tEXt", text("Comment\0Berlin HQ rooftop")),
    pngChunk("IDAT", new Uint8Array(deflateSync(raw))),
    pngChunk("IEND", new Uint8Array(0)),
  );
}

function jpegSegment(marker: number, payload: Uint8Array): Uint8Array {
  const length = payload.byteLength + 2;
  return bytes(Uint8Array.from([0xff, marker, (length >> 8) & 0xff, length & 0xff]), payload);
}

/** A minimal JPEG with APP1 EXIF/GPS, APP13 IPTC and a COM comment. */
function buildJpegWithExif(): Uint8Array {
  const app0 = jpegSegment(0xe0, bytes(text("JFIF\0"), [1, 1, 0, 0, 1, 0, 1, 0, 0]));
  const sof0 = jpegSegment(0xc0, bytes([8], [0x00, 0x40], [0x00, 0x50], [1, 1, 0x11, 0]));
  return bytes(
    Uint8Array.from([0xff, 0xd8]),
    app0,
    sof0,
    jpegSegment(
      0xe1,
      bytes(text("Exif\0\0"), text("GPSLatitude=52.5163;GPSLongitude=13.3777")),
    ),
    jpegSegment(0xed, text("Photoshop 3.0\0IPTC byline secret")),
    jpegSegment(0xfe, text("Berlin HQ rooftop camera note")),
    Uint8Array.from([0xff, 0xda, 0x00, 0x08, 1, 1, 0, 0, 63, 0]),
    Uint8Array.from([0x12, 0x34, 0xff, 0x00, 0x56, 0x78]),
    Uint8Array.from([0xff, 0xd9]),
  );
}

function sameBytes(left: Uint8Array, right: Uint8Array): boolean {
  return Buffer.from(left).equals(Buffer.from(right));
}

// ---------------------------------------------------------------------------
// /health — additive OCR capability and env/option isolation
// ---------------------------------------------------------------------------

describe("server /health OCR capability", () => {
  test("reports configured OCR without leaking URL, key or prompt", async () => {
    const runtime = await startServer({
      env: {
        CORTEX_OCR_MODEL: "nvidia/nemotron-3.5-parse",
        CORTEX_OCR_BASE_URL: "http://ocr.secret-host.test:8000/v1",
        CORTEX_OCR_API_KEY: "super-secret-key",
        CORTEX_OCR_PROMPT: "Secret OCR prompt",
      },
    });
    const health = await call(runtime.url, "GET", "/health");
    expect(health.status).toBe(200);
    const ocr = health.json.capabilities.ocr as Json;
    expect(ocr).toMatchObject({
      configured: true,
      model: "nvidia/nemotron-3.5-parse",
      profile: "nemotron-parse",
      concurrency: 4,
      dpi: 150,
      maxPages: 200,
    });
    const serialized = JSON.stringify(health.json);
    expect(serialized).not.toContain("ocr.secret-host.test");
    expect(serialized).not.toContain("super-secret-key");
    expect(serialized).not.toContain("Secret OCR prompt");
  });

  test("reports configured: false when OCR is off", async () => {
    const runtime = await startServer({ env: {} });
    const health = await call(runtime.url, "GET", "/health");
    expect(health.status).toBe(200);
    expect(health.json.capabilities.ocr).toMatchObject({
      configured: false,
      model: null,
      profile: null,
      concurrency: 0,
    });
  });

  test("reports ocr_config_error without crashing when model is set without baseUrl", async () => {
    const runtime = await startServer({
      env: { CORTEX_OCR_MODEL: "nvidia/nemotron-3.5-parse" },
    });
    const health = await call(runtime.url, "GET", "/health");
    expect(health.status).toBe(200);
    expect(health.json.capabilities.ocr).toMatchObject({
      configured: false,
      reason: "ocr_config_error",
    });
  });

  test("keeps an explicit 3-light capabilities summary byte-identical when OCR is off", async () => {
    const full: StackCapabilities = {
      tier: "full",
      tierLabel: "Full Stack",
      reranker: { active: true, mode: "gpu", model: "bge-reranker-v2" },
      embeddings: { active: true, mode: "remote", model: "bge-m3", concurrency: 32 },
      llmIngestion: {
        active: true,
        model: "qwen3-32b",
        concurrency: 32,
        autoEnrich: true,
      },
    };
    const runtime = await startServer({ capabilities: full, env: {} });
    const health = await call(runtime.url, "GET", "/health");
    expect(health.json.capabilities).toEqual({
      ...full,
      resolution: { schema: "cortex/resolution@1", supported: true },
      continuity: runtime.engine.continuity.advertisedCapabilities(),
    });
    expect("ocr" in (health.json.capabilities as Json)).toBe(false);

    const configured = await startServer({
      capabilities: full,
      env: {
        CORTEX_OCR_MODEL: "nvidia/nemotron-3.5-parse",
        CORTEX_OCR_BASE_URL: "http://ocr.test:8000/v1",
      },
    });
    const configuredHealth = await call(configured.url, "GET", "/health");
    expect(configuredHealth.json.capabilities).toMatchObject(full);
    expect(configuredHealth.json.capabilities.ocr.configured).toBe(true);
  });

  test("options.env activates OCR without touching process.env and whitespace docling does not disable it", async () => {
    let fetchCalls = 0;
    const runtime = await startServer({
      env: {
        CORTEX_OCR_MODEL: "nvidia/nemotron-3.5-parse",
        CORTEX_OCR_BASE_URL: "http://ocr.env.test:8000/v1",
        CORTEX_OCR_API_KEY: "env-only-secret",
        DOCLING_SERVICE_URL: "   ",
      },
      ocrFetchImpl: (async () => {
        fetchCalls += 1;
        return chatResponse(
          "Scanned page text from the environment configured endpoint confirms quarterly audit controls.",
          50,
          20,
        );
      }) as unknown as typeof fetch,
      ocrPageRenderer: makeRenderer(1),
    });
    expect(process.env.CORTEX_OCR_MODEL).toBeUndefined();
    expect(process.env.CORTEX_OCR_BASE_URL).toBeUndefined();

    const health = await call(runtime.url, "GET", "/health");
    expect(health.json.capabilities.docling.configured).toBe(false);
    expect(health.json.capabilities.ocr.configured).toBe(true);
    expect(health.json.capabilities.ocr.model).toBe("nvidia/nemotron-3.5-parse");
    expect(JSON.stringify(health.json)).not.toContain("env-only-secret");
    expect(JSON.stringify(health.json)).not.toContain("ocr.env.test");

    const accepted = await uploadMultipart(runtime.url, [
      { name: "env-scan.pdf", bytes: pdfWithPageCount(1), type: "application/pdf" },
    ]);
    expect(accepted.status).toBe(202);
    const job = await waitForJob(runtime.url, String(accepted.json.jobId));
    expect(job.status).toBe("completed");
    expect(job.failedFiles).toBe(0);
    expect(job.evidenceCount).toBe(1);
    expect(fetchCalls).toBe(1);
    expect(job.ocr).toMatchObject({
      pagesRequested: 1,
      pagesCompleted: 1,
      pagesFailed: 0,
      modelCalls: 1,
      inputTokens: 50,
      outputTokens: 20,
    });
    expect(
      await recallText(runtime.url, "environment configured endpoint quarterly audit controls"),
    ).toContain("environment configured endpoint");
  });

  test("options.env with explicit empty DOCLING_SERVICE_URL overrides ambient process.env and routes to OCR", async () => {
    process.env.DOCLING_SERVICE_URL = "http://docling.ambient.test:5001";
    let fetchCalls = 0;
    const runtime = await startServer({
      env: {
        DOCLING_SERVICE_URL: "",
        CORTEX_OCR_MODEL: "nvidia/nemotron-3.5-parse",
        CORTEX_OCR_BASE_URL: "http://ocr.env.test:8000/v1",
        CORTEX_OCR_API_KEY: "env-only-secret",
      },
      ocrFetchImpl: (async () => {
        fetchCalls += 1;
        return chatResponse(
          "Explicit empty Docling URL routes the scanned page to external OCR controls.",
          40,
          15,
        );
      }) as unknown as typeof fetch,
      ocrPageRenderer: makeRenderer(1),
    });

    const health = await call(runtime.url, "GET", "/health");
    expect(health.status).toBe(200);
    expect(health.json.capabilities.docling.configured).toBe(false);
    expect(health.json.capabilities.ocr.configured).toBe(true);

    const accepted = await uploadMultipart(runtime.url, [
      { name: "override-scan.pdf", bytes: pdfWithPageCount(1), type: "application/pdf" },
    ]);
    expect(accepted.status).toBe(202);
    const job = await waitForJob(runtime.url, String(accepted.json.jobId));
    expect(job.status).toBe("completed");
    expect(job.failedFiles).toBe(0);
    expect(job.evidenceCount).toBe(1);
    expect(fetchCalls).toBe(1);
    expect(job.ocr).toMatchObject({
      pagesRequested: 1,
      pagesCompleted: 1,
      pagesFailed: 0,
      modelCalls: 1,
    });
    expect(await recallText(runtime.url, "Explicit empty Docling URL external OCR")).toContain(
      "Explicit empty Docling URL",
    );
  });
});

// ---------------------------------------------------------------------------
// Scanned PDF — external Nemotron OCR, metadata, stats, recall
// ---------------------------------------------------------------------------

describe("server external OCR for scanned PDFs", () => {
  test("normalizes Nemotron tags, preserves LaTeX, stamps provenance and reports job.ocr stats", async () => {
    const rawTagged = [
      "<x_10><y_10><class_Title>Quarterly Audit Report",
      "<x_10><y_50><class_Text>Revenue increased by 12 percent in the third quarter of 2026.",
      "<x_10><y_90><class_Table>\\begin{tabular}{ll}",
      "Line & Amount \\\\",
      "Revenue & 1200 \\\\",
      "\\end{tabular}",
    ].join("\n");

    const requests: Array<{ url: string; body: Json }> = [];
    const runtime = await startServer({
      ocr: {
        model: "nvidia/nemotron-3.5-parse",
        baseUrl: "http://ocr.test:8000/v1",
        apiKey: "mock-key",
        dpi: 150,
        concurrency: 2,
      },
      ocrFetchImpl: (async (input: unknown, init?: { body?: string }) => {
        requests.push({
          url: String(input),
          body: JSON.parse(init?.body ?? "{}") as Json,
        });
        return chatResponse(rawTagged, 321, 123);
      }) as unknown as typeof fetch,
      ocrPageRenderer: makeRenderer(1),
    });

    const accepted = await uploadMultipart(
      runtime.url,
      [{ name: "scan.pdf", bytes: pdfWithPageCount(1), type: "application/pdf" }],
      { ocr: "true" },
    );
    expect(accepted.status).toBe(202);
    const job = await waitForJob(runtime.url, String(accepted.json.jobId));
    expect(job.status).toBe("completed");
    expect(job.failedFiles).toBe(0);
    expect(job.evidenceCount).toBe(1);

    const receipt = (job.items as Json[])[0] as Json;
    const evidenceId = String(receipt.evidenceIds[0]);
    const record = await call(runtime.url, "GET", `/v1/evidence/${encodeURIComponent(evidenceId)}`);
    expect(record.status).toBe(200);
    const metadata = record.json.evidence.metadata as Json;
    expect(metadata.ocr).toBe(true);
    expect(metadata.ocrSource).toBe("endpoint");
    expect(metadata.ocrModel).toBe("nvidia/nemotron-3.5-parse");
    expect(metadata.ocrProfile).toBe("nemotron-parse");
    expect(metadata.ocrDpi).toBe(150);
    expect(metadata.ocrPages).toBe(1);

    const content = String(record.json.evidence.content ?? "");
    expect(content).toContain("\\begin{tabular}{ll}");
    expect(content).toContain("Revenue & 1200");
    expect(content).not.toContain("<x_");
    expect(content).not.toContain("<y_");
    expect(content).not.toContain("<class_");

    const recalled = await recallText(runtime.url, "Quarterly Audit Report Revenue");
    expect(recalled).toContain("Quarterly Audit Report");
    expect(recalled).toContain("Revenue increased by 12 percent");

    expect(requests).toHaveLength(1);
    expect(requests[0]?.url).toBe("http://ocr.test:8000/v1/chat/completions");
    expect(requests[0]?.body.model).toBe("nvidia/nemotron-3.5-parse");
    expect(job.ocr).toMatchObject({
      pagesRequested: 1,
      pagesCompleted: 1,
      pagesFailed: 0,
      pagesLocalFallback: 0,
      modelCalls: 1,
      inputTokens: 321,
      outputTokens: 123,
    });
    expect(typeof job.ocr.elapsedMs).toBe("number");
  });

  test("mixed PDF OCRs only the weak middle page and merges all pages in order", async () => {
    installFakePdftotext(
      "Page 1 native policy governs all quarterly audit procedures.\f" +
        "\f" +
        "Page 3 native appendix lists committee members and controls.\f",
    );
    const pageNumbers: number[] = [];
    const renderedRanges: Array<{ startPage: number; endPage: number }> = [];
    const { client } = makeClient((request) => {
      const pageNumber = request.pageNumber ?? 1;
      pageNumbers.push(pageNumber);
      return makePageResult(
        `Page ${pageNumber} rescan describes risk management controls in detail.`,
      );
    });
    const runtime = await startServer({
      ocrClient: client,
      ocrPageRenderer: makeRenderer(3, renderedRanges),
    });

    const accepted = await uploadMultipart(runtime.url, [
      {
        name: "mixed.pdf",
        bytes: pdfWithPageCount(3, { hasImage: true }),
        type: "application/pdf",
      },
    ]);
    expect(accepted.status).toBe(202);
    const job = await waitForJob(runtime.url, String(accepted.json.jobId));
    expect(job.status).toBe("completed");
    expect(job.failedFiles).toBe(0);
    expect(job.evidenceCount).toBe(1);

    expect(pageNumbers).toEqual([2]);
    expect(renderedRanges).toEqual([{ startPage: 2, endPage: 2 }]);

    const receipt = (job.items as Json[])[0] as Json;
    const evidenceId = String(receipt.evidenceIds[0]);
    const record = await call(runtime.url, "GET", `/v1/evidence/${encodeURIComponent(evidenceId)}`);
    const content = String(record.json.evidence.content ?? "");
    const page1 = content.indexOf("## Page 1");
    const page2 = content.indexOf("## Page 2");
    const page3 = content.indexOf("## Page 3");
    expect(page1).toBeGreaterThanOrEqual(0);
    expect(page2).toBeGreaterThan(page1);
    expect(page3).toBeGreaterThan(page2);
    expect(content).toContain("Page 1 native policy");
    expect(content).toContain("Page 2 rescan describes risk management");
    expect(content).toContain("Page 3 native appendix");

    const metadata = record.json.evidence.metadata as Json;
    expect(metadata.mixed).toBe(true);
    expect(metadata.ocr).toBe(true);
    expect(metadata.ocrPages).toBe(1);
    expect(metadata.nativeTextPages).toBe(2);
    expect(metadata.ocrSource).toBe("endpoint");
    expect(metadata.ocrModel).toBe("nvidia/nemotron-3.5-parse");
    expect(job.ocr).toMatchObject({
      pagesRequested: 1,
      pagesCompleted: 1,
      modelCalls: 1,
    });
  });

  test("explicit ocr:false makes zero external OCR calls and fails typed pdf.no_extractable_text", async () => {
    const { client, requests } = makeClient(() => makePageResult("never"));
    let renderCalls = 0;
    const renderer: PdfPageRenderer = async (pdfBytes, range) => {
      renderCalls += 1;
      return await makeRenderer(1)(pdfBytes, range);
    };
    const runtime = await startServer({ ocrClient: client, ocrPageRenderer: renderer });

    const accepted = await uploadMultipart(
      runtime.url,
      [{ name: "scan-off.pdf", bytes: pdfWithPageCount(1), type: "application/pdf" }],
      { ocr: "false" },
    );
    expect(accepted.status).toBe(202);
    const job = await waitForJob(runtime.url, String(accepted.json.jobId));
    expect(job.status).toBe("completed");
    expect(job.failedFiles).toBe(1);
    expect(job.evidenceCount).toBe(0);
    expect((job.errors as Json[])[0]?.code).toBe("pdf.no_extractable_text");
    expect(requests).toHaveLength(0);
    expect(renderCalls).toBe(0);
    expect(job.ocr).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// Standalone PNG/JPEG — caption-only by default, explicit OCR opt-in
// ---------------------------------------------------------------------------

describe("standalone raster explicit OCR", () => {
  test("with no ocr field stays caption-only and makes zero OCR calls", async () => {
    const { client, requests } = makeClient(() => makePageResult("never"));
    const runtime = await startServer({ ocrClient: client });
    const png = buildPngWithExif();
    const jpeg = buildJpegWithExif();

    const accepted = await uploadMultipart(runtime.url, [
      { name: "rooftop.png", bytes: png, type: "image/png" },
      { name: "warehouse.jpg", bytes: jpeg, type: "image/jpeg" },
    ]);
    expect(accepted.status).toBe(202);
    const job = await waitForJob(runtime.url, String(accepted.json.jobId));
    expect(job.status).toBe("completed");
    expect(job.failedFiles).toBe(0);
    expect(job.evidenceCount).toBe(2);
    expect(requests).toHaveLength(0);
    expect(job.ocr).toBeUndefined();

    for (const receipt of job.items as Json[]) {
      const record = await call(
        runtime.url,
        "GET",
        `/v1/evidence/${encodeURIComponent(String(receipt.evidenceIds[0]))}`,
      );
      const metadata = record.json.evidence.metadata as Json;
      expect(metadata.ocr).toBeUndefined();
      expect(String(record.json.evidence.content)).not.toContain("Invoice Number");
    }
  });

  test("explicit ocr:true OCRs stripped clean bytes, recalls text, preserves media and replays idempotently", async () => {
    const png = buildPngWithExif();
    const jpeg = buildJpegWithExif();
    const cleanPng = stripImageMetadata(png, "image/png").cleanBytes;
    const cleanJpeg = stripImageMetadata(jpeg, "image/jpeg").cleanBytes;

    const { client, requests } = makeClient((request) =>
      makePageResult(
        request.mimeType === "image/png"
          ? "Invoice Number INV-2026-0042 from Quarzstativ GmbH."
          : "Warehouse receipt INV-2026-0042 from Quarzstativ GmbH.",
      ),
    );
    const runtime = await startServer({ ocrClient: client });

    const accepted = await uploadMultipart(
      runtime.url,
      [
        { name: "invoice.png", bytes: png, type: "image/png" },
        { name: "receipt.jpg", bytes: jpeg, type: "image/jpeg" },
      ],
      { ocr: "true" },
    );
    expect(accepted.status).toBe(202);
    const job = await waitForJob(runtime.url, String(accepted.json.jobId));
    expect(job.status).toBe("completed");
    expect(job.failedFiles).toBe(0);
    expect(job.evidenceCount).toBe(2);
    expect(requests).toHaveLength(2);
    expect(sameBytes(requests[0]!.imageBytes, cleanPng)).toBe(true);
    expect(Buffer.from(requests[0]!.imageBytes).includes(Buffer.from("GPSLatitude"))).toBe(false);
    expect(sameBytes(requests[1]!.imageBytes, cleanJpeg)).toBe(true);
    expect(Buffer.from(requests[1]!.imageBytes).includes(Buffer.from("GPSLatitude"))).toBe(false);

    const receipts = job.items as Json[];
    const pngReceipt = receipts.find((item) => item.filename === "invoice.png") as Json;
    const jpegReceipt = receipts.find((item) => item.filename === "receipt.jpg") as Json;
    expect(pngReceipt.mediaSha256).toBe(sha(cleanPng));
    expect(jpegReceipt.mediaSha256).toBe(sha(cleanJpeg));

    for (const [receipt, expected] of [
      [pngReceipt, cleanPng],
      [jpegReceipt, cleanJpeg],
    ] as const) {
      const evidenceId = String(receipt.evidenceIds[0]);
      const record = await call(
        runtime.url,
        "GET",
        `/v1/evidence/${encodeURIComponent(evidenceId)}`,
      );
      expect(record.status).toBe(200);
      const metadata = record.json.evidence.metadata as Json;
      expect(metadata.ocr).toBe(true);
      expect(metadata.ocrSource).toBe("endpoint");
      expect(metadata.ocrModel).toBe("nvidia/nemotron-3.5-parse");
      expect(metadata.ocrProfile).toBe("nemotron-parse");
      expect(record.json.evidence.media.sha256).toBe(sha(expected));
      expect(String(record.json.evidence.content)).toContain("INV-2026-0042");
      expect(String(record.json.evidence.content)).toContain("Quarzstativ GmbH");

      const served = await fetch(
        `${runtime.url}/v1/evidence/${encodeURIComponent(evidenceId)}/media`,
      );
      expect(served.status).toBe(200);
      expect(sameBytes(new Uint8Array(await served.arrayBuffer()), expected)).toBe(true);
    }

    expect(await recallText(runtime.url, "INV-2026-0042 Quarzstativ GmbH")).toContain(
      "INV-2026-0042",
    );
    expect(job.ocr).toMatchObject({
      pagesRequested: 2,
      pagesCompleted: 2,
      pagesFailed: 0,
      modelCalls: 2,
    });

    const replay = await uploadMultipart(
      runtime.url,
      [
        { name: "invoice.png", bytes: png, type: "image/png" },
        { name: "receipt.jpg", bytes: jpeg, type: "image/jpeg" },
      ],
      { ocr: "true" },
    );
    expect(replay.status).toBe(202);
    const replayJob = await waitForJob(runtime.url, String(replay.json.jobId));
    expect(replayJob.status).toBe("completed");
    expect(replayJob.evidenceCount).toBe(0);
    expect(replayJob.duplicateFiles).toBe(2);
    const replayReceipts = replayJob.items as Json[];
    expect(
      replayReceipts.find((item) => item.filename === "invoice.png")?.evidenceIds,
    ).toEqual(pngReceipt.evidenceIds);
    expect(
      replayReceipts.find((item) => item.filename === "receipt.jpg")?.evidenceIds,
    ).toEqual(jpegReceipt.evidenceIds);
  });

  test("fails soft with a warning when the OCR endpoint errors and still stores the media", async () => {
    const png = buildPngWithExif();
    const cleanPng = stripImageMetadata(png, "image/png").cleanBytes;
    const client: OcrClient = {
      config: baseConfig(),
      async ocrImage() {
        throw new Error("endpoint down");
      },
    };
    const runtime = await startServer({ ocrClient: client });

    const accepted = await uploadMultipart(
      runtime.url,
      [{ name: "soft-fail.png", bytes: png, type: "image/png" }],
      { ocr: "true" },
    );
    expect(accepted.status).toBe(202);
    const job = await waitForJob(runtime.url, String(accepted.json.jobId));
    expect(job.status).toBe("completed");
    expect(job.failedFiles).toBe(0);
    expect(job.evidenceCount).toBe(1);
    expect(job.warningFiles).toBe(1);

    const receipt = (job.items as Json[])[0] as Json;
    expect(receipt.hasMedia).toBe(true);
    expect(receipt.mediaSha256).toBe(sha(cleanPng));
    expect(Array.isArray(receipt.warnings)).toBe(true);
    expect((receipt.warnings as string[]).some((w) => w.includes("OCR failed for image"))).toBe(
      true,
    );

    const evidenceId = String(receipt.evidenceIds[0]);
    const record = await call(runtime.url, "GET", `/v1/evidence/${encodeURIComponent(evidenceId)}`);
    expect(record.status).toBe(200);
    const metadata = record.json.evidence.metadata as Json;
    expect(metadata.ocr).toBeUndefined();
    expect(Array.isArray(metadata.warnings)).toBe(true);
    expect((metadata.warnings as string[]).some((w) => w.includes("OCR failed for image"))).toBe(
      true,
    );
    const served = await fetch(
      `${runtime.url}/v1/evidence/${encodeURIComponent(evidenceId)}/media`,
    );
    expect(served.status).toBe(200);
    expect(sameBytes(new Uint8Array(await served.arrayBuffer()), cleanPng)).toBe(true);
    expect(job.ocr).toMatchObject({
      pagesRequested: 1,
      pagesCompleted: 0,
      pagesFailed: 1,
      modelCalls: 1,
    });
  });
});

// ---------------------------------------------------------------------------
// Shared instance concurrency limiter across simultaneous ingest jobs
// ---------------------------------------------------------------------------

describe("server OCR shared concurrency limiter", () => {
  test("simultaneous ingest jobs share one engine limiter (maxInFlight <= concurrency)", async () => {
    let active = 0;
    let maxInFlight = 0;
    let totalCalls = 0;
    let onFirstFetch: () => void = () => undefined;
    const firstFetch = new Promise<void>((resolve) => {
      onFirstFetch = resolve;
    });
    let releaseGate: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      releaseGate = resolve;
    });

    const fetchImpl = (async () => {
      totalCalls += 1;
      active += 1;
      maxInFlight = Math.max(maxInFlight, active);
      if (totalCalls === 1) onFirstFetch();
      await gate;
      await new Promise((resolvePromise) => setTimeout(resolvePromise, 10));
      active -= 1;
      return chatResponse(
        "Page report confirms quarterly audit controls and committee procedures.",
        12,
        6,
      );
    }) as unknown as typeof fetch;

    const runtime = await startServer({
      ocr: {
        model: "nvidia/nemotron-3.5-parse",
        baseUrl: "http://ocr.test:8000/v1",
        concurrency: 2,
      },
      ocrFetchImpl: fetchImpl,
      ocrPageRenderer: makeRenderer(4),
    });

    const first = await uploadMultipart(runtime.url, [
      { name: "job-one.pdf", bytes: pdfWithPageCount(4), type: "application/pdf" },
    ]);
    expect(first.status).toBe(202);
    await firstFetch;

    const second = await uploadMultipart(runtime.url, [
      { name: "job-two.pdf", bytes: pdfWithPageCount(4), type: "application/pdf" },
    ]);
    expect(second.status).toBe(202);
    // Give job two time to parse, render and enqueue behind the shared limiter.
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 50));
    expect(maxInFlight).toBeLessThanOrEqual(2);
    expect(totalCalls).toBeLessThanOrEqual(2);

    releaseGate();
    const [jobOne, jobTwo] = await Promise.all([
      waitForJob(runtime.url, String(first.json.jobId)),
      waitForJob(runtime.url, String(second.json.jobId)),
    ]);
    expect(jobOne.status).toBe("completed");
    expect(jobOne.failedFiles).toBe(0);
    expect(jobTwo.status).toBe("completed");
    expect(jobTwo.failedFiles).toBe(0);
    expect(totalCalls).toBe(8);
    expect(maxInFlight).toBeLessThanOrEqual(2);
    expect(maxInFlight).toBe(2);
  });
});
