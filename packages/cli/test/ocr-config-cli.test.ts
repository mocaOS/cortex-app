/**
 * CLI OCR config & consolidated ingest runner — hermetic proof.
 *
 * Four operator-visible contracts, no real binaries or provider:
 *
 *   1. an external OCR role needs ONLY `pdftoppm` on PATH (never `tesseract`);
 *   2. the external runner sends rendered pages to a mock client / `fetch`
 *      and returns clean `## Page N` Markdown without local tesseract;
 *   3. when no external role is configured, the local runner requires BOTH
 *      `pdftoppm` and `tesseract`;
 *   4. `pickSafePdfOcrMetadata` forwards only the provenance allowlist and
 *      drops secrets, URLs and prompts.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  createCliIngestOcrRunner,
  pickSafePdfOcrMetadata,
  resolveOcrConfig,
  type OcrClient,
  type PdfPageRenderer,
} from "../src/ocr-config.ts";

const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** Create a temp PATH dir containing dummy executable files for `names`. */
function binDir(names: string[]): string {
  const dir = mkdtempSync(join(tmpdir(), "cortex-ocr-bin-"));
  dirs.push(dir);
  for (const name of names) writeFileSync(join(dir, name), "#!/bin/sh\n");
  return dir;
}

const EXTERNAL_ENV = {
  CORTEX_OCR_MODEL: "nemotron-parse",
  CORTEX_OCR_BASE_URL: "http://ocr.test:8000/v1",
};

const PDF_BYTES = new TextEncoder().encode("%PDF-1.4\n% minimal fixture\n");

function pageRendererReturning(pages: Array<{ pageNumber: number; text: string }>): PdfPageRenderer {
  return async () => ({
    ok: true,
    reachedEof: true,
    pages: pages.map((page) => ({
      pageNumber: page.pageNumber,
      bytes: new TextEncoder().encode(page.text),
      mimeType: "image/png" as const,
    })),
  });
}

function mockClientConfig() {
  const config = resolveOcrConfig({
    CORTEX_OCR_MODEL: "generic-vlm",
    CORTEX_OCR_BASE_URL: "http://ocr.test:8000/v1",
  });
  if (!config) throw new Error("fixture ocr config missing");
  return config;
}

function mockOcrClient(answers: Record<number, string>): OcrClient {
  return {
    config: mockClientConfig(),
    async ocrImage(request) {
      const pageNumber = request.pageNumber ?? 1;
      const markdown = answers[pageNumber] ?? "";
      return {
        markdown,
        rawText: markdown,
        inputTokens: 10,
        outputTokens: 5,
        elapsedMs: 1,
        truncated: false,
        strippedTagCount: 0,
        classesSeen: [],
      };
    },
  };
}

// ---------------------------------------------------------------------------
// 1. External OCR availability
// ---------------------------------------------------------------------------

describe("createCliIngestOcrRunner: external OCR availability", () => {
  test("available() is true with only pdftoppm on PATH (tesseract absent)", () => {
    const env = { ...EXTERNAL_ENV, PATH: binDir(["pdftoppm"]) };
    const runner = createCliIngestOcrRunner({ env });

    expect(runner.external).toBe(true);
    expect(runner.available()).toBe(true);
    expect(runner.unavailableHint).toContain("pdftoppm");
  });

  test("available() is false when pdftoppm is missing even if tesseract exists", () => {
    const env = { ...EXTERNAL_ENV, PATH: binDir(["tesseract"]) };
    const runner = createCliIngestOcrRunner({ env });

    expect(runner.available()).toBe(false);
  });

  test("an injected pageRenderer makes an external runner available without binaries", () => {
    const runner = createCliIngestOcrRunner({
      env: { ...EXTERNAL_ENV, PATH: binDir([]) },
      pageRenderer: pageRendererReturning([{ pageNumber: 1, text: "page" }]),
    });

    expect(runner.external).toBe(true);
    expect(runner.available()).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// 2. External OCR run()
// ---------------------------------------------------------------------------

describe("createCliIngestOcrRunner: external OCR run", () => {
  test("sends rendered pages to a mock OcrClient and returns ## Page N Markdown", async () => {
    const env = { ...EXTERNAL_ENV, PATH: binDir(["pdftoppm"]) };
    const runner = createCliIngestOcrRunner({
      env,
      client: mockOcrClient({ 1: "First page", 2: "Second page" }),
      pageRenderer: pageRendererReturning([
        { pageNumber: 1, text: "one" },
        { pageNumber: 2, text: "two" },
      ]),
    });

    const markdown = await runner.run(PDF_BYTES);

    expect(markdown).toBe("## Page 1\n\nFirst page\n\n## Page 2\n\nSecond page");
  });

  test("sends rendered pages through fetchImpl without local tesseract", async () => {
    const calls: Array<{ url: string; body: Record<string, any> }> = [];
    const fetchImpl = (async (input: any, init?: any) => {
      calls.push({
        url: String(input),
        body: JSON.parse(init?.body ?? "{}") as Record<string, any>,
      });
      return new Response(
        JSON.stringify({
          choices: [
            {
              message: { content: "```markdown\nHello from endpoint\n```" },
              finish_reason: "stop",
            },
          ],
          usage: { prompt_tokens: 12, completion_tokens: 6 },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }) as unknown as typeof fetch;

    const runner = createCliIngestOcrRunner({
      env: {
        CORTEX_OCR_MODEL: "generic-vlm",
        CORTEX_OCR_BASE_URL: "http://ocr.test:8000/v1",
        PATH: binDir(["pdftoppm"]),
      },
      fetchImpl,
      pageRenderer: pageRendererReturning([{ pageNumber: 1, text: "one" }]),
    });

    const markdown = await runner.run(PDF_BYTES);

    expect(markdown).toBe("## Page 1\n\nHello from endpoint");
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe("http://ocr.test:8000/v1/chat/completions");
    expect(calls[0]?.body.model).toBe("generic-vlm");
    expect(calls[0]?.body.messages[0].content[0].type).toBe("image_url");
  });
});

// ---------------------------------------------------------------------------
// 3. Unconfigured (local-only) OCR
// ---------------------------------------------------------------------------

describe("createCliIngestOcrRunner: local OCR requires both binaries", () => {
  test("requires both pdftoppm and tesseract and reports external=false", () => {
    const onlyPdf = createCliIngestOcrRunner({ env: { PATH: binDir(["pdftoppm"]) } });
    const onlyTess = createCliIngestOcrRunner({ env: { PATH: binDir(["tesseract"]) } });
    const both = createCliIngestOcrRunner({ env: { PATH: binDir(["pdftoppm", "tesseract"]) } });

    expect(onlyPdf.external).toBe(false);
    expect(onlyPdf.available()).toBe(false);
    expect(onlyTess.available()).toBe(false);
    expect(both.external).toBe(false);
    expect(both.available()).toBe(true);
    expect(both.unavailableHint).toContain("pdftoppm/tesseract");
  });

  test("ocrOption: false forces local mode even when env configures external OCR", () => {
    const runner = createCliIngestOcrRunner({
      env: { ...EXTERNAL_ENV, PATH: binDir(["pdftoppm"]) },
      ocrOption: false,
    });

    expect(runner.external).toBe(false);
    expect(runner.available()).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// 4. Safe provenance allowlist
// ---------------------------------------------------------------------------

describe("pickSafePdfOcrMetadata", () => {
  test("forwards all safe provenance fields and drops unknown/secret fields", () => {
    const metadata = {
      pages: 3,
      scanned: true,
      mixed: false,
      docling: true,
      pdftotext: "layout",
      ocr: true,
      ocrSource: "endpoint",
      ocrModel: "generic-vlm",
      ocrProfile: "generic-markdown",
      ocrDpi: 150,
      ocrPages: [1, 2, 3],
      nativeTextPages: [1],
      baseUrl: "http://ocr.test:8000/v1",
      apiKey: "super-secret",
      prompt: "transcribe",
      endpointLabel: "http://ocr.test:8000",
      filename: "scan.pdf",
    };

    const safe = pickSafePdfOcrMetadata(metadata);

    expect(safe).toEqual({
      pages: 3,
      scanned: true,
      mixed: false,
      docling: true,
      pdftotext: "layout",
      ocr: true,
      ocrSource: "endpoint",
      ocrModel: "generic-vlm",
      ocrProfile: "generic-markdown",
      ocrDpi: 150,
      ocrPages: [1, 2, 3],
      nativeTextPages: [1],
    });
    expect(safe).not.toHaveProperty("baseUrl");
    expect(safe).not.toHaveProperty("apiKey");
    expect(safe).not.toHaveProperty("prompt");
  });

  test("omits absent and undefined allowlisted fields", () => {
    const safe = pickSafePdfOcrMetadata({ pages: 2, scanned: undefined });

    expect(safe).toEqual({ pages: 2 });
  });
});
