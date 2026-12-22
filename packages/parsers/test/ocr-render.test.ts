import { describe, expect, test } from "bun:test";
import { chmod, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { OcrClient, OcrPageResult } from "../src/ocr-client.ts";
import type { OcrRoleConfig } from "../src/ocr-config.ts";
import {
  createEmptyOcrStats,
  defaultPdfPageRenderer,
  hasEmbeddedImageObject,
  isBinaryOnPath,
  mergeOcrStats,
  runExternalPdfOcr,
  runImageOcr,
  runLocalPdfOcrPages,
  runLocalTesseractOnImageBytes,
  type PdfPageRenderer,
  type RenderedPdfPage,
} from "../src/ocr-render.ts";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function makeConfig(overrides: Partial<OcrRoleConfig> = {}): OcrRoleConfig {
  return {
    model: "test-model",
    baseUrl: "http://127.0.0.1:9999/v1",
    apiKey: "secret-api-key",
    endpointLabel: "test-ocr-endpoint",
    profile: "nemotron-parse",
    prompt: "OCR this page",
    concurrency: 4,
    dpi: 150,
    maxPages: 200,
    timeoutMs: 60_000,
    ...overrides,
  };
}

function makePageResult(
  markdown: string,
  overrides: Partial<OcrPageResult> = {},
): OcrPageResult {
  return {
    markdown,
    rawText: markdown,
    inputTokens: 0,
    outputTokens: 0,
    elapsedMs: 0,
    truncated: false,
    strippedTagCount: 0,
    classesSeen: [],
    ...overrides,
  };
}

function makeRenderer(
  totalPages: number,
  log?: Array<{ startPage: number; endPage: number; dpi: number; timeoutMs: number }>,
): PdfPageRenderer {
  return async (pdfBytes, range) => {
    log?.push({
      startPage: range.startPage,
      endPage: range.endPage,
      dpi: range.dpi,
      timeoutMs: range.timeoutMs,
    });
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

async function withFakePath<T>(
  scripts: Record<string, string>,
  run: (binDir: string) => Promise<T>,
): Promise<T> {
  const binDir = await mkdtemp(join(tmpdir(), "cortex-ocr-test-bin-"));
  const originalPath = process.env.PATH;
  try {
    for (const [name, script] of Object.entries(scripts)) {
      const file = join(binDir, name);
      await writeFile(file, script);
      await chmod(file, 0o755);
    }
    process.env.PATH = `${binDir}:/usr/bin:/bin`;
    return await run(binDir);
  } finally {
    if (originalPath === undefined) delete process.env.PATH;
    else process.env.PATH = originalPath;
    await rm(binDir, { recursive: true, force: true });
  }
}

async function tmpEntries(prefix: string): Promise<Set<string>> {
  return new Set((await readdir(tmpdir())).filter((name) => name.startsWith(prefix)));
}

async function newTmpEntries(prefix: string, before: Set<string>): Promise<string[]> {
  return (await readdir(tmpdir())).filter(
    (name) => name.startsWith(prefix) && !before.has(name),
  );
}

// ---------------------------------------------------------------------------
// Telemetry + structural probes + binary lookup
// ---------------------------------------------------------------------------

describe("ocr telemetry", () => {
  test("createEmptyOcrStats and mergeOcrStats mutate and return the target", () => {
    const target = createEmptyOcrStats();
    expect(target).toEqual({
      pagesRequested: 0,
      pagesCompleted: 0,
      pagesFailed: 0,
      pagesLocalFallback: 0,
      modelCalls: 0,
      inputTokens: 0,
      outputTokens: 0,
      elapsedMs: 0,
    });
    const delta = {
      pagesRequested: 3,
      pagesCompleted: 2,
      pagesFailed: 1,
      pagesLocalFallback: 1,
      modelCalls: 3,
      inputTokens: 120,
      outputTokens: 45,
      elapsedMs: 17,
    };
    expect(mergeOcrStats(target, delta)).toBe(target);
    expect(target).toEqual(delta);
  });
});

describe("hasEmbeddedImageObject", () => {
  test("detects /Subtype /Image across PDF whitespace", () => {
    const spaced = Buffer.from("%PDF-1.7\n5 0 obj << /Type /XObject /Subtype /Image /Width 10 >> endobj\n", "latin1");
    const newline = Buffer.from("%PDF-1.7\n5 0 obj << /Subtype\n/Image >> endobj\n", "latin1");
    const tab = Buffer.from("%PDF-1.7 5 0 obj << /Subtype\t\r\n  /Image >> endobj", "latin1");
    expect(hasEmbeddedImageObject(new Uint8Array(spaced))).toBe(true);
    expect(hasEmbeddedImageObject(new Uint8Array(newline))).toBe(true);
    expect(hasEmbeddedImageObject(new Uint8Array(tab))).toBe(true);
  });

  test("returns false for pure text PDFs and empty bytes", () => {
    const textPdf = Buffer.from(
      "%PDF-1.4\n3 0 obj << /Type /Page /Subtype /Type1 /Contents 4 0 R >> endobj\nBT (Hello) Tj ET\n%%EOF\n",
      "latin1",
    );
    expect(hasEmbeddedImageObject(new Uint8Array(textPdf))).toBe(false);
    expect(hasEmbeddedImageObject(new Uint8Array())).toBe(false);
    expect(hasEmbeddedImageObject(Buffer.from("not a pdf at all", "latin1"))).toBe(false);
  });

  test("handles /Subtype/ImageMask as false and /Subtype/Form/Subtype/Image as true", () => {
    const mask = Buffer.from("<< /Subtype/ImageMask >>", "latin1");
    const formThenImage = Buffer.from("<< /Subtype/Form/Subtype/Image >>", "latin1");
    expect(hasEmbeddedImageObject(new Uint8Array(mask))).toBe(false);
    expect(hasEmbeddedImageObject(new Uint8Array(formThenImage))).toBe(true);
  });
});

describe("isBinaryOnPath", () => {
  test("finds an executable in the supplied PATH and misses elsewhere", async () => {
    await withFakePath({ pdftoppm: "#!/bin/sh\nexit 0\n" }, async (binDir) => {
      expect(isBinaryOnPath("pdftoppm", { PATH: binDir })).toBe(true);
      expect(isBinaryOnPath("pdftoppm")).toBe(true);
      expect(isBinaryOnPath("tesseract", { PATH: binDir })).toBe(false);
      expect(isBinaryOnPath("pdftoppm", { PATH: "/nonexistent-cortex-bin" })).toBe(false);
    });
  });
});

// ---------------------------------------------------------------------------
// defaultPdfPageRenderer
// ---------------------------------------------------------------------------

describe("defaultPdfPageRenderer", () => {
  test("honours -png/-r/-f/-l, sorts pages numerically, reads PNG bytes and cleans temp dirs", async () => {
    const before = await tmpEntries("cortex-pdf-render-");
    const binDir = await mkdtemp(join(tmpdir(), "cortex-ocr-test-bin-"));
    const originalPath = process.env.PATH;
    try {
      const logPath = join(binDir, "render.log");
      const script = [
        "#!/bin/sh",
        'dpi=""',
        "first=1",
        "last=10",
        'prefix=""',
        "while [ $# -gt 0 ]; do",
        '  case "$1" in',
        '    -r) dpi="$2"; shift 2 ;;',
        '    -f) first="$2"; shift 2 ;;',
        '    -l) last="$2"; shift 2 ;;',
        "    *) prefix=\"$1\"; shift ;;",
        "  esac",
        "done",
        `echo "$dpi $first $last" >> "${logPath}"`,
        "end=$last",
        'if [ "$end" -gt 10 ]; then end=10; fi',
        "i=$end",
        'while [ $i -ge $first ]; do printf "PNG-%s" "$i" > "$prefix-$i.png"; i=$((i-1)); done',
        "exit 0",
      ].join("\n");
      await writeFile(join(binDir, "pdftoppm"), script);
      await chmod(join(binDir, "pdftoppm"), 0o755);
      process.env.PATH = `${binDir}:/usr/bin:/bin`;

      const pdfBytes = Uint8Array.of(0x25, 0x50, 0x44, 0x46);
      const first = await defaultPdfPageRenderer(pdfBytes, {
        startPage: 2,
        endPage: 3,
        dpi: 200,
        timeoutMs: 5_000,
      });
      expect(first.ok).toBe(true);
      expect(first.reachedEof).toBe(false);
      expect(first.pages.map((page) => page.pageNumber)).toEqual([2, 3]);
      expect(first.pages.every((page) => page.mimeType === "image/png")).toBe(true);
      expect(Buffer.from(first.pages[0]!.bytes).toString("utf8")).toBe("PNG-2");
      expect(Buffer.from(first.pages[1]!.bytes).toString("utf8")).toBe("PNG-3");

      // 2..10 with descending emission must come back numerically sorted.
      const wide = await defaultPdfPageRenderer(pdfBytes, {
        startPage: 2,
        endPage: 10,
        dpi: 150,
        timeoutMs: 5_000,
      });
      expect(wide.ok).toBe(true);
      expect(wide.reachedEof).toBe(false);
      expect(wide.pages.map((page) => page.pageNumber)).toEqual([2, 3, 4, 5, 6, 7, 8, 9, 10]);

      const eof = await defaultPdfPageRenderer(pdfBytes, {
        startPage: 9,
        endPage: 12,
        dpi: 150,
        timeoutMs: 5_000,
      });
      expect(eof.ok).toBe(true);
      expect(eof.reachedEof).toBe(true);
      expect(eof.pages.map((page) => page.pageNumber)).toEqual([9, 10]);

      const logged = (await readFile(logPath, "utf8")).trim().split("\n");
      expect(logged).toEqual(["200 2 3", "150 2 10", "150 9 12"]);
      expect(await newTmpEntries("cortex-pdf-render-", before)).toEqual([]);
    } finally {
      if (originalPath === undefined) delete process.env.PATH;
      else process.env.PATH = originalPath;
      await rm(binDir, { recursive: true, force: true });
    }
  });

  test("returns ENOENT on a missing pdftoppm and still cleans its temp dir", async () => {
    const originalPath = process.env.PATH;
    const before = await tmpEntries("cortex-pdf-render-");
    try {
      process.env.PATH = "/nonexistent-cortex-bin";
      const result = await defaultPdfPageRenderer(Uint8Array.of(1, 2, 3), {
        startPage: 1,
        endPage: 2,
        dpi: 150,
        timeoutMs: 5_000,
      });
      expect(result).toEqual({ ok: false, pages: [], reachedEof: true, reason: "ENOENT" });
      expect(await newTmpEntries("cortex-pdf-render-", before)).toEqual([]);
    } finally {
      if (originalPath === undefined) delete process.env.PATH;
      else process.env.PATH = originalPath;
    }
  });

  test("pre-aborted and in-flight signals return aborted, kill immediately and clean up", async () => {
    const before = await tmpEntries("cortex-pdf-render-");
    await withFakePath({ pdftoppm: "#!/bin/sh\nexec sleep 5\n" }, async (binDir) => {
      const logPath = join(binDir, "aborted.log");
      await writeFile(
        join(binDir, "pdftoppm"),
        `#!/bin/sh\necho spawn >> "${logPath}"\nexec sleep 5\n`,
      );
      await chmod(join(binDir, "pdftoppm"), 0o755);

      const preAborted = new AbortController();
      preAborted.abort();
      const pre = await defaultPdfPageRenderer(Uint8Array.of(1), {
        startPage: 1,
        endPage: 2,
        dpi: 150,
        timeoutMs: 5_000,
        signal: preAborted.signal,
      });
      expect(pre).toEqual({ ok: false, pages: [], reachedEof: true, reason: "aborted" });
      const logAfterPre = await readFile(logPath, "utf8").catch(() => "");
      expect(logAfterPre).toBe("");

      const controller = new AbortController();
      const abortTimer = setTimeout(() => controller.abort(), 30);
      const started = Date.now();
      const inFlight = await defaultPdfPageRenderer(Uint8Array.of(1), {
        startPage: 1,
        endPage: 2,
        dpi: 150,
        timeoutMs: 5_000,
        signal: controller.signal,
      });
      clearTimeout(abortTimer);
      expect(inFlight).toEqual({ ok: false, pages: [], reachedEof: true, reason: "aborted" });
      expect(Date.now() - started).toBeLessThan(1_500);
      expect(await newTmpEntries("cortex-pdf-render-", before)).toEqual([]);
    });
  });
});

// ---------------------------------------------------------------------------
// Local tesseract helpers
// ---------------------------------------------------------------------------

describe("runLocalTesseractOnImageBytes", () => {
  test("uses input.jpg, falls back deu+eng -> eng on exit and cleans temp dirs", async () => {
    const before = await tmpEntries("cortex-image-ocr-");
    await withFakePath(
      {
        tesseract: [
          "#!/bin/sh",
          'image="$1"',
          'lang="$4"',
          `echo "$(basename "$image") $lang" >> "LOG_PATH"`,
          'if [ "$lang" = "deu+eng" ]; then exit 1; fi',
          'echo "Erkannter Text"',
          "exit 0",
        ].join("\n"),
      },
      async (binDir) => {
        const logPath = join(binDir, "tesseract.log");
        const script = [
          "#!/bin/sh",
          'image="$1"',
          'lang="$4"',
          `echo "$(basename "$image") $lang" >> "${logPath}"`,
          'if [ "$lang" = "deu+eng" ]; then exit 1; fi',
          'echo "Erkannter Text"',
          "exit 0",
        ].join("\n");
        await writeFile(join(binDir, "tesseract"), script);
        await chmod(join(binDir, "tesseract"), 0o755);

        const result = await runLocalTesseractOnImageBytes(
          Uint8Array.of(0xff, 0xd8, 0xff),
          "image/jpeg",
          { timeoutMs: 5_000 },
        );
        expect(result).toEqual({ ok: true, text: "Erkannter Text" });
        const calls = (await readFile(logPath, "utf8")).trim().split("\n");
        expect(calls).toEqual(["input.jpg deu+eng", "input.jpg eng"]);
        expect(await newTmpEntries("cortex-image-ocr-", before)).toEqual([]);
      },
    );
  });

  test("returns ENOENT for missing tesseract and cleans temp dirs", async () => {
    const originalPath = process.env.PATH;
    const before = await tmpEntries("cortex-image-ocr-");
    try {
      process.env.PATH = "/nonexistent-cortex-bin";
      const result = await runLocalTesseractOnImageBytes(
        Uint8Array.of(1, 2, 3),
        "image/png",
        { timeoutMs: 5_000 },
      );
      expect(result.ok).toBe(false);
      expect(result.text).toBe("");
      expect(result.reason).toBe("ENOENT");
      expect(await newTmpEntries("cortex-image-ocr-", before)).toEqual([]);
    } finally {
      if (originalPath === undefined) delete process.env.PATH;
      else process.env.PATH = originalPath;
    }
  });
});

describe("runLocalPdfOcrPages", () => {
  test("renders sequential batches, latches deu+eng -> eng, and cleans up", async () => {
    const before = await tmpEntries("cortex-pdf-ocr-");
    await withFakePath(
      {
        tesseract: [
          "#!/bin/sh",
          'image="$1"',
          'lang="$4"',
          "base=$(basename \"$image\")",
          "stem=${base%.png}",
          "num=${stem##*-}",
          'if [ "$lang" = "deu+eng" ]; then exit 1; fi',
          'echo "Lokale Seite $num"',
          "exit 0",
        ].join("\n"),
      },
      async (binDir) => {
        const logPath = join(binDir, "tesseract.log");
        const script = [
          "#!/bin/sh",
          'image="$1"',
          'lang="$4"',
          "base=$(basename \"$image\")",
          "stem=${base%.png}",
          "num=${stem##*-}",
          `echo "$base $lang" >> "${logPath}"`,
          'if [ "$lang" = "deu+eng" ]; then exit 1; fi',
          'echo "Lokale Seite $num"',
          "exit 0",
        ].join("\n");
        await writeFile(join(binDir, "tesseract"), script);
        await chmod(join(binDir, "tesseract"), 0o755);

        const ranges: Array<{ startPage: number; endPage: number }> = [];
        const baseRenderer = makeRenderer(3);
        const pageRenderer: PdfPageRenderer = async (pdfBytes, range) => {
          ranges.push({ startPage: range.startPage, endPage: range.endPage });
          return baseRenderer(pdfBytes, range);
        };
        const result = await runLocalPdfOcrPages(Uint8Array.of(0x25, 0x50, 0x44, 0x46), {
          batchSize: 2,
          timeoutMs: 30_000,
          pageRenderer,
        });
        expect(ranges).toEqual([
          { startPage: 1, endPage: 2 },
          { startPage: 3, endPage: 4 },
        ]);
        expect(result.markdown).toBe(
          "## Page 1\n\nLokale Seite 1\n\n## Page 2\n\nLokale Seite 2\n\n## Page 3\n\nLokale Seite 3",
        );
        expect(result.pages.map((page) => page.pageNumber)).toEqual([1, 2, 3]);
        expect(result.stats.pagesRequested).toBe(3);
        expect(result.stats.pagesCompleted).toBe(3);
        expect(result.stats.pagesFailed).toBe(0);
        expect(result.stats.modelCalls).toBe(0);
        expect(result.missingBinary).toBeUndefined();
        expect((await readFile(logPath, "utf8")).trim().split("\n")).toEqual([
          "page-1.png deu+eng",
          "page-1.png eng",
          "page-2.png eng",
          "page-3.png eng",
        ]);
        expect(await newTmpEntries("cortex-pdf-ocr-", before)).toEqual([]);
      },
    );
  });

  test("explicit pageNumbers renders and OCRs only the sorted unique requested pages", async () => {
    await withFakePath(
      {
        tesseract: [
          "#!/bin/sh",
          'image="$1"',
          "base=$(basename \"$image\")",
          "stem=${base%.png}",
          "num=${stem##*-}",
          'echo "Seite $num"',
          "exit 0",
        ].join("\n"),
      },
      async () => {
        const ranges: Array<{ startPage: number; endPage: number }> = [];
        const baseRenderer = makeRenderer(6);
        const pageRenderer: PdfPageRenderer = async (pdfBytes, range) => {
          ranges.push({ startPage: range.startPage, endPage: range.endPage });
          return baseRenderer(pdfBytes, range);
        };
        const result = await runLocalPdfOcrPages(Uint8Array.of(1, 2, 3, 4), {
          pageNumbers: [5, 2, 5],
          batchSize: 2,
          timeoutMs: 30_000,
          pageRenderer,
        });
        expect(ranges).toEqual([
          { startPage: 2, endPage: 2 },
          { startPage: 5, endPage: 5 },
        ]);
        expect(result.markdown).toBe("## Page 2\n\nSeite 2\n\n## Page 5\n\nSeite 5");
        expect(result.pages).toEqual([
          { pageNumber: 2, text: "Seite 2" },
          { pageNumber: 5, text: "Seite 5" },
        ]);
        expect(result.stats.pagesRequested).toBe(2);
        expect(result.stats.pagesCompleted).toBe(2);
      },
    );
  });

  test("fast-exits with missingBinary on tesseract ENOENT after one render batch", async () => {
    const originalPath = process.env.PATH;
    try {
      process.env.PATH = "/nonexistent-cortex-bin";
      let renderCalls = 0;
      const baseRenderer = makeRenderer(5);
      const pageRenderer: PdfPageRenderer = async (pdfBytes, range) => {
        renderCalls += 1;
        return baseRenderer(pdfBytes, range);
      };
      const result = await runLocalPdfOcrPages(Uint8Array.of(1, 2, 3), {
        batchSize: 1,
        timeoutMs: 30_000,
        pageRenderer,
      });
      expect(result.missingBinary).toBe(true);
      expect(result.markdown).toBeNull();
      expect(result.pages).toEqual([]);
      expect(renderCalls).toBe(1);
      expect(result.stats.pagesRequested).toBe(1);
      expect(result.stats.pagesFailed).toBe(1);
    } finally {
      if (originalPath === undefined) delete process.env.PATH;
      else process.env.PATH = originalPath;
    }
  });
});

// ---------------------------------------------------------------------------
// runExternalPdfOcr
// ---------------------------------------------------------------------------

describe("runExternalPdfOcr", () => {
  test("preserves strict ascending page order when HTTP responses finish out of order", async () => {
    const completionOrder: number[] = [];
    const client: OcrClient = {
      config: makeConfig({ concurrency: 3 }),
      async ocrImage(request) {
        const page = request.pageNumber ?? 0;
        const delay = page === 3 ? 5 : page === 2 ? 20 : 30;
        await new Promise((resolve) => setTimeout(resolve, delay));
        completionOrder.push(page);
        return makePageResult(`Text ${page}`, {
          inputTokens: 10 + page,
          outputTokens: 5 + page,
          elapsedMs: delay,
          truncated: page === 2,
        });
      },
    };
    const ranges: Array<{ startPage: number; endPage: number; dpi: number; timeoutMs: number }> = [];
    const result = await runExternalPdfOcr(Uint8Array.of(0x25, 0x50, 0x44, 0x46), client, {
      pageRenderer: makeRenderer(3, ranges),
      batchSize: 10,
      dpi: 175,
      timeoutMs: 12_345,
    });
    expect(completionOrder).toEqual([3, 2, 1]);
    expect(ranges).toHaveLength(1);
    expect(ranges[0]!.startPage).toBe(1);
    expect(ranges[0]!.endPage).toBe(10);
    expect(ranges[0]!.dpi).toBe(175);
    expect(ranges[0]!.timeoutMs).toBeGreaterThan(0);
    expect(ranges[0]!.timeoutMs).toBeLessThanOrEqual(12_345);
    expect(result.pages.map((page) => page.pageNumber)).toEqual([1, 2, 3]);
    expect(result.pages.every((page) => page.source === "endpoint")).toBe(true);
    expect(result.markdown).toBe(
      "## Page 1\n\nText 1\n\n## Page 2\n\nText 2\n\n## Page 3\n\nText 3",
    );
    expect(result.ocrSource).toBe("endpoint");
    expect(result.stats.pagesRequested).toBe(3);
    expect(result.stats.pagesCompleted).toBe(3);
    expect(result.stats.pagesFailed).toBe(0);
    expect(result.stats.pagesLocalFallback).toBe(0);
    expect(result.stats.modelCalls).toBe(3);
    expect(result.stats.inputTokens).toBe(11 + 12 + 13);
    expect(result.stats.outputTokens).toBe(6 + 7 + 8);
    expect(result.stats.elapsedMs).toBeGreaterThanOrEqual(20);
    expect(result.warnings).toContain(
      "OCR page 2 output hit max_tokens limit and may be truncated",
    );
  });

  test("forwards client.config.timeoutMs per page without overriding with 600000/60000", async () => {
    const requestTimeouts: Array<number | undefined> = [];
    const client: OcrClient = {
      config: makeConfig({ timeoutMs: 1_234 }),
      async ocrImage(request) {
        requestTimeouts.push(request.timeoutMs);
        return makePageResult(`Text ${request.pageNumber ?? 0}`);
      },
    };
    const result = await runExternalPdfOcr(Uint8Array.of(1, 2), client, {
      pageRenderer: makeRenderer(2),
      batchSize: 2,
    });
    expect(result.stats.pagesCompleted).toBe(2);
    expect(requestTimeouts).toEqual([1_234, 1_234]);
  });

  test("whole-document deadline stops remaining batches cleanly", async () => {
    let modelCalls = 0;
    const client: OcrClient = {
      config: makeConfig({ timeoutMs: 1_234, concurrency: 1 }),
      async ocrImage(request) {
        modelCalls += 1;
        await new Promise((resolve) => setTimeout(resolve, 60));
        return makePageResult(`Text ${request.pageNumber ?? 0}`);
      },
    };
    const ranges: Array<{ startPage: number; endPage: number }> = [];
    const baseRenderer = makeRenderer(3);
    const result = await runExternalPdfOcr(Uint8Array.of(1, 2), client, {
      batchSize: 1,
      timeoutMs: 20,
      pageRenderer: async (pdfBytes, range) => {
        ranges.push({ startPage: range.startPage, endPage: range.endPage });
        return baseRenderer(pdfBytes, range);
      },
    });
    expect(modelCalls).toBe(1);
    expect(result.stats.modelCalls).toBe(1);
    expect(result.pages.map((page) => page.pageNumber)).toEqual([1]);
    expect(ranges).toEqual([{ startPage: 1, endPage: 1 }]);
    expect(result.warnings.some((warning) => /deadline/i.test(warning))).toBe(true);
  });

  test("explicit pageNumbers [2, 5] renders and OCRs only pages 2 and 5", async () => {
    const ranges: Array<{ startPage: number; endPage: number }> = [];
    const requestedPages: number[] = [];
    const client: OcrClient = {
      config: makeConfig(),
      async ocrImage(request) {
        const page = request.pageNumber ?? 0;
        requestedPages.push(page);
        return makePageResult(`Page ${page}`);
      },
    };
    const baseRenderer = makeRenderer(8);
    const result = await runExternalPdfOcr(Uint8Array.of(1, 2, 3), client, {
      pageNumbers: [5, 2, 5],
      batchSize: 10,
      pageRenderer: async (pdfBytes, range) => {
        ranges.push({ startPage: range.startPage, endPage: range.endPage });
        return baseRenderer(pdfBytes, range);
      },
    });
    expect(ranges).toEqual([
      { startPage: 2, endPage: 2 },
      { startPage: 5, endPage: 5 },
    ]);
    expect(requestedPages).toEqual([2, 5]);
    expect(result.pages.map((page) => page.pageNumber)).toEqual([2, 5]);
    expect(result.markdown).toBe("## Page 2\n\nPage 2\n\n## Page 5\n\nPage 5");
    expect(result.ocrSource).toBe("endpoint");
    expect(result.stats.pagesRequested).toBe(2);
    expect(result.stats.pagesCompleted).toBe(2);
    expect(result.stats.modelCalls).toBe(2);
  });

  test("caps concurrent in-flight page calls to client.config.concurrency", async () => {
    let inFlight = 0;
    let maxInFlight = 0;
    const client: OcrClient = {
      config: makeConfig({ concurrency: 2 }),
      async ocrImage(request) {
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        await new Promise((resolve) => setTimeout(resolve, 10));
        inFlight -= 1;
        const page = request.pageNumber ?? 0;
        return makePageResult(`Text ${page}`, { inputTokens: 100 + page, outputTokens: 20 + page });
      },
    };
    const result = await runExternalPdfOcr(Uint8Array.of(1), client, {
      pageRenderer: makeRenderer(6),
      batchSize: 6,
      pageNumbers: [1, 2, 3, 4, 5, 6],
    });
    expect(maxInFlight).toBeLessThanOrEqual(2);
    expect(result.pages.map((page) => page.pageNumber)).toEqual([1, 2, 3, 4, 5, 6]);
    expect(result.stats.pagesRequested).toBe(6);
    expect(result.stats.pagesCompleted).toBe(6);
    expect(result.stats.modelCalls).toBe(6);
    expect(result.stats.inputTokens).toBe(621);
    expect(result.stats.outputTokens).toBe(141);
    expect(result.stats.elapsedMs).toBeGreaterThanOrEqual(0);
  });

  test("per-page endpoint failure falls back locally (mixed) and total failure yields none", async () => {
    const endpointFailure: OcrClient = {
      config: makeConfig({ endpointLabel: "label-only", baseUrl: "http://127.0.0.1:9999/v1", apiKey: "top-secret" }),
      async ocrImage(request) {
        const page = request.pageNumber ?? 0;
        if (page === 2) throw new Error("boom http://127.0.0.1:9999/v1?api_key=top-secret");
        return makePageResult(`Endpoint ${page}`, { inputTokens: 7, outputTokens: 3 });
      },
    };
    const fallbackPages: RenderedPdfPage[] = [];
    const mixed = await runExternalPdfOcr(Uint8Array.of(9, 8, 7, 6), endpointFailure, {
      pageRenderer: makeRenderer(2),
      batchSize: 10,
      localPageOcr: async (page) => {
        fallbackPages.push(page);
        return `Local ${page.pageNumber}`;
      },
    });
    expect(mixed.ocrSource).toBe("mixed");
    expect(mixed.pages).toEqual([
      { pageNumber: 1, markdown: "Endpoint 1", source: "endpoint" },
      { pageNumber: 2, markdown: "Local 2", source: "local" },
    ]);
    expect(mixed.markdown).toBe("## Page 1\n\nEndpoint 1\n\n## Page 2\n\nLocal 2");
    expect(fallbackPages.length).toBe(1);
    expect(fallbackPages[0]!.pageNumber).toBe(2);
    // Fallback receives the ALREADY-RENDERED bytes for page 2.
    expect(Array.from(fallbackPages[0]!.bytes)).toEqual([2, 9, 8, 7, 6]);
    expect(mixed.stats.pagesRequested).toBe(2);
    expect(mixed.stats.pagesCompleted).toBe(2);
    expect(mixed.stats.pagesFailed).toBe(0);
    expect(mixed.stats.pagesLocalFallback).toBe(1);
    expect(mixed.stats.modelCalls).toBe(2);
    expect(mixed.stats.inputTokens).toBe(7);
    expect(mixed.stats.outputTokens).toBe(3);
    expect(mixed.warnings.length).toBe(1);
    expect(mixed.warnings[0]).toContain("label-only");
    expect(mixed.warnings[0]).toContain("page 2");
    expect(mixed.warnings[0]).not.toContain("127.0.0.1");
    expect(mixed.warnings[0]).not.toContain("top-secret");

    const failingClient: OcrClient = {
      config: makeConfig({ endpointLabel: "dead-endpoint" }),
      async ocrImage() {
        throw new Error("connection refused");
      },
    };
    const none = await runExternalPdfOcr(Uint8Array.of(1, 2), failingClient, {
      pageRenderer: makeRenderer(2),
      batchSize: 10,
      localPageOcr: async () => null,
    });
    expect(none.ocrSource).toBe("none");
    expect(none.markdown).toBe("");
    expect(none.pages.every((page) => page.source === "failed")).toBe(true);
    expect(none.stats.pagesRequested).toBe(2);
    expect(none.stats.pagesCompleted).toBe(0);
    expect(none.stats.pagesFailed).toBe(2);
    expect(none.stats.modelCalls).toBe(2);
    expect(none.warnings.length).toBe(2);
    expect(none.warnings.every((warning) => warning.includes("dead-endpoint"))).toBe(true);
  });

  test("quality check rejection of garbled external output falls back cleanly", async () => {
    const client: OcrClient = {
      config: makeConfig({ endpointLabel: "quality-endpoint" }),
      async ocrImage() {
        return makePageResult("GARBLED &#.$-+ noise");
      },
    };
    const fallbackCalls: number[] = [];
    const result = await runExternalPdfOcr(Uint8Array.of(1, 2), client, {
      pageRenderer: makeRenderer(1),
      qualityCheck: (text) => {
        const garbled = text.includes("GARBLED");
        return { readable: !garbled, garbled };
      },
      localPageOcr: async (page) => {
        fallbackCalls.push(page.pageNumber);
        return "Sauberer lokaler Text";
      },
    });
    expect(fallbackCalls).toEqual([1]);
    expect(result.ocrSource).toBe("local");
    expect(result.pages).toEqual([
      { pageNumber: 1, markdown: "Sauberer lokaler Text", source: "local" },
    ]);
    expect(result.markdown).toBe("## Page 1\n\nSauberer lokaler Text");
    expect(result.stats.pagesLocalFallback).toBe(1);
    expect(result.stats.pagesCompleted).toBe(1);
    expect(result.warnings.some((warning) => warning.includes("quality-endpoint"))).toBe(true);

    // Empty external output also triggers fallback.
    const emptyClient: OcrClient = {
      config: makeConfig({ endpointLabel: "empty-endpoint" }),
      async ocrImage() {
        return makePageResult("   ");
      },
    };
    const emptyResult = await runExternalPdfOcr(Uint8Array.of(1), emptyClient, {
      pageRenderer: makeRenderer(1),
      localPageOcr: async () => "Lokaler Ersatz",
    });
    expect(emptyResult.ocrSource).toBe("local");
    expect(emptyResult.markdown).toBe("## Page 1\n\nLokaler Ersatz");
    expect(emptyResult.stats.pagesLocalFallback).toBe(1);
    expect(emptyResult.warnings.some((warning) => warning.includes("empty-endpoint"))).toBe(true);
  });

  test("AbortSignal throws AbortError without running remaining batches or fallback", async () => {
    const preController = new AbortController();
    preController.abort();
    let preRenderCalls = 0;
    let preClientCalls = 0;
    let preFallbackCalls = 0;
    const preClient: OcrClient = {
      config: makeConfig(),
      async ocrImage() {
        preClientCalls += 1;
        return makePageResult("never");
      },
    };
    let preCaught: unknown;
    try {
      await runExternalPdfOcr(Uint8Array.of(1), preClient, {
        pageRenderer: async (pdfBytes, range) => {
          preRenderCalls += 1;
          return makeRenderer(3)(pdfBytes, range);
        },
        localPageOcr: async () => {
          preFallbackCalls += 1;
          return "fallback";
        },
        signal: preController.signal,
      });
    } catch (error) {
      preCaught = error;
    }
    expect((preCaught as Error).name).toBe("AbortError");
    expect(preRenderCalls).toBe(0);
    expect(preClientCalls).toBe(0);
    expect(preFallbackCalls).toBe(0);

    const controller = new AbortController();
    let renderCalls = 0;
    let fallbackCalls = 0;
    const client: OcrClient = {
      config: makeConfig(),
      async ocrImage() {
        controller.abort();
        throw new Error("aborted mid-flight");
      },
    };
    let caught: unknown;
    try {
      await runExternalPdfOcr(Uint8Array.of(1), client, {
        batchSize: 1,
        pageRenderer: async (pdfBytes, range) => {
          renderCalls += 1;
          return makeRenderer(3)(pdfBytes, range);
        },
        localPageOcr: async () => {
          fallbackCalls += 1;
          return "fallback";
        },
        signal: controller.signal,
      });
    } catch (error) {
      caught = error;
    }
    expect((caught as Error).name).toBe("AbortError");
    expect(renderCalls).toBe(1);
    expect(fallbackCalls).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// runImageOcr
// ---------------------------------------------------------------------------

describe("runImageOcr", () => {
  test("external success reports endpoint source and token stats", async () => {
    let receivedMimeType = "";
    let receivedTimeout = 0;
    let receivedBytes: number[] = [];
    const client: OcrClient = {
      config: makeConfig({ endpointLabel: "image-endpoint" }),
      async ocrImage(request) {
        receivedMimeType = request.mimeType;
        receivedTimeout = request.timeoutMs ?? 0;
        receivedBytes = Array.from(request.imageBytes);
        return makePageResult("Endpoint Bildtext", {
          inputTokens: 21,
          outputTokens: 9,
          truncated: true,
        });
      },
    };
    const result = await runImageOcr(Uint8Array.of(4, 5, 6), "image/jpeg", {
      client,
      timeoutMs: 1_234,
    });
    expect(result.source).toBe("endpoint");
    expect(result.markdown).toBe("Endpoint Bildtext");
    expect(result.stats.pagesRequested).toBe(1);
    expect(result.stats.pagesCompleted).toBe(1);
    expect(result.stats.pagesFailed).toBe(0);
    expect(result.stats.pagesLocalFallback).toBe(0);
    expect(result.stats.modelCalls).toBe(1);
    expect(result.stats.inputTokens).toBe(21);
    expect(result.stats.outputTokens).toBe(9);
    expect(receivedMimeType).toBe("image/jpeg");
    expect(receivedTimeout).toBe(1_234);
    expect(receivedBytes).toEqual([4, 5, 6]);
    expect(result.warnings).toContain(
      "OCR image output hit max_tokens limit and may be truncated",
    );
  });

  test("forwards client.config.timeoutMs when options.timeoutMs is omitted", async () => {
    let receivedTimeout = 0;
    const client: OcrClient = {
      config: makeConfig({ timeoutMs: 1_234 }),
      async ocrImage(request) {
        receivedTimeout = request.timeoutMs ?? 0;
        return makePageResult("Endpoint Bildtext");
      },
    };
    const result = await runImageOcr(Uint8Array.of(4, 5, 6), "image/png", { client });
    expect(result.source).toBe("endpoint");
    expect(receivedTimeout).toBe(1_234);
  });

  test("emits a warning when local tesseract fails or is missing", async () => {
    await withFakePath({ tesseract: "#!/bin/sh\nexit 1\n" }, async () => {
      const failed = await runImageOcr(Uint8Array.of(1, 2, 3), "image/png", {});
      expect(failed.source).toBe("none");
      expect(failed.stats.pagesFailed).toBe(1);
      expect(failed.warnings.some((warning) => warning.includes("Local OCR failed"))).toBe(true);
    });

    const originalPath = process.env.PATH;
    try {
      process.env.PATH = "/nonexistent-cortex-bin";
      const missing = await runImageOcr(Uint8Array.of(1, 2, 3), "image/png", {});
      expect(missing.source).toBe("none");
      expect(
        missing.warnings.some((warning) =>
          warning.includes("Local OCR unavailable (tesseract not installed)"),
        ),
      ).toBe(true);
    } finally {
      if (originalPath === undefined) delete process.env.PATH;
      else process.env.PATH = originalPath;
    }
  });

  test("external failure falls back to local tesseract with endpoint warning", async () => {
    const before = await tmpEntries("cortex-image-ocr-");
    await withFakePath(
      { tesseract: "#!/bin/sh\necho \"Lokaler Bildtext\"\nexit 0\n" },
      async () => {
        const client: OcrClient = {
          config: makeConfig({
            endpointLabel: "failing-endpoint",
            baseUrl: "http://127.0.0.1:9999/v1",
            apiKey: "secret-key",
          }),
          async ocrImage() {
            throw new Error("boom http://127.0.0.1:9999/v1 secret-key");
          },
        };
        const result = await runImageOcr(Uint8Array.of(1, 2, 3), "image/png", { client });
        expect(result.source).toBe("local");
        expect(result.markdown).toBe("Lokaler Bildtext");
        expect(result.stats.pagesRequested).toBe(1);
        expect(result.stats.pagesCompleted).toBe(1);
        expect(result.stats.pagesFailed).toBe(0);
        expect(result.stats.pagesLocalFallback).toBe(1);
        expect(result.stats.modelCalls).toBe(1);
        expect(result.warnings.length).toBe(1);
        expect(result.warnings[0]).toContain("failing-endpoint");
        expect(result.warnings[0]).not.toContain("127.0.0.1");
        expect(result.warnings[0]).not.toContain("secret-key");
        expect(await newTmpEntries("cortex-image-ocr-", before)).toEqual([]);
      },
    );
  });

  test("fails soft to source none on empty/error output and throws AbortError when aborted", async () => {
    const failingClient: OcrClient = {
      config: makeConfig({ endpointLabel: "waves-endpoint" }),
      async ocrImage() {
        throw new Error("network down");
      },
    };
    const failed = await runImageOcr(Uint8Array.of(1), "image/png", {
      client: failingClient,
      allowLocalFallback: false,
    });
    expect(failed.source).toBe("none");
    expect(failed.markdown).toBe("");
    expect(failed.stats.pagesRequested).toBe(1);
    expect(failed.stats.pagesCompleted).toBe(0);
    expect(failed.stats.pagesFailed).toBe(1);
    expect(failed.stats.modelCalls).toBe(1);
    expect(failed.warnings.length).toBe(1);
    expect(failed.warnings[0]).toContain("waves-endpoint");

    const emptyClient: OcrClient = {
      config: makeConfig({ endpointLabel: "quiet-endpoint" }),
      async ocrImage() {
        return makePageResult("  \n  ");
      },
    };
    const empty = await runImageOcr(Uint8Array.of(1), "image/png", {
      client: emptyClient,
      allowLocalFallback: false,
    });
    expect(empty.source).toBe("none");
    expect(empty.markdown).toBe("");
    expect(empty.stats.pagesFailed).toBe(1);
    expect(empty.warnings[0]).toContain("quiet-endpoint");

    // No client + local fallback disabled still fails soft.
    const noClient = await runImageOcr(Uint8Array.of(1), "image/png", {
      allowLocalFallback: false,
    });
    expect(noClient.source).toBe("none");
    expect(noClient.stats.pagesFailed).toBe(1);

    const controller = new AbortController();
    controller.abort();
    let clientCalled = false;
    const abortClient: OcrClient = {
      config: makeConfig(),
      async ocrImage() {
        clientCalled = true;
        return makePageResult("never");
      },
    };
    let caught: unknown;
    try {
      await runImageOcr(Uint8Array.of(1), "image/png", {
        client: abortClient,
        signal: controller.signal,
      });
    } catch (error) {
      caught = error;
    }
    expect((caught as Error).name).toBe("AbortError");
    expect(clientCalled).toBe(false);
  });

  test("quality check rejection falls back to local tesseract", async () => {
    await withFakePath(
      { tesseract: "#!/bin/sh\necho \"Sauberer Text\"\nexit 0\n" },
      async () => {
        const client: OcrClient = {
          config: makeConfig({ endpointLabel: "garbled-endpoint" }),
          async ocrImage() {
            return makePageResult("GARBLED STRING");
          },
        };
        const result = await runImageOcr(Uint8Array.of(1), "image/png", {
          client,
          qualityCheck: (text) => {
            const garbled = text.includes("GARBLED");
            return { readable: !garbled, garbled };
          },
        });
        expect(result.source).toBe("local");
        expect(result.markdown).toBe("Sauberer Text");
        expect(result.stats.pagesLocalFallback).toBe(1);
        expect(result.warnings.some((warning) => warning.includes("garbled-endpoint"))).toBe(true);
      },
    );
  });
});
