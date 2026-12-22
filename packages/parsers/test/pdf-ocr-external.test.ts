import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import {
  assessPdfTextQuality,
  createOcrClient,
  parseDocument,
  pdfToMarkdown,
  type OcrClient,
  type OcrPageResult,
  type OcrRoleConfig,
  type OcrRunStats,
  type PdfPageRenderer,
  type RenderedPdfPage,
} from "../src/index.ts";

// ---------------------------------------------------------------------------
// Hermetic environment + fixtures (zero live network, zero host binaries)
// ---------------------------------------------------------------------------

const originalFetch = globalThis.fetch;
const originalDoclingEnv = process.env.DOCLING_SERVICE_URL;
const originalOcrModelEnv = process.env.CORTEX_OCR_MODEL;
const originalOcrBaseUrlEnv = process.env.CORTEX_OCR_BASE_URL;

beforeEach(() => {
  delete process.env.DOCLING_SERVICE_URL;
  delete process.env.CORTEX_OCR_MODEL;
  delete process.env.CORTEX_OCR_BASE_URL;
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  if (originalDoclingEnv === undefined) delete process.env.DOCLING_SERVICE_URL;
  else process.env.DOCLING_SERVICE_URL = originalDoclingEnv;
  if (originalOcrModelEnv === undefined) delete process.env.CORTEX_OCR_MODEL;
  else process.env.CORTEX_OCR_MODEL = originalOcrModelEnv;
  if (originalOcrBaseUrlEnv === undefined) delete process.env.CORTEX_OCR_BASE_URL;
  else process.env.CORTEX_OCR_BASE_URL = originalOcrBaseUrlEnv;
});

function baseConfig(overrides: Partial<OcrRoleConfig> = {}): OcrRoleConfig {
  return {
    model: "nvidia/nemotron-3.5-parse",
    baseUrl: "http://ocr.local:8000/v1",
    apiKey: "test-key",
    endpointLabel: "http://ocr.local:8000",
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
    inputTokens: 0,
    outputTokens: 0,
    elapsedMs: 0,
    truncated: false,
    strippedTagCount: 0,
    classesSeen: [],
    ...overrides,
  };
}

function makeClient(
  respond: (pageNumber: number) => OcrPageResult | Promise<OcrPageResult>,
  overrides: Partial<OcrRoleConfig> = {},
): { client: OcrClient; pageNumbers: number[] } {
  const pageNumbers: number[] = [];
  const client: OcrClient = {
    config: baseConfig(overrides),
    async ocrImage(request) {
      const pageNumber = request.pageNumber ?? 1;
      pageNumbers.push(pageNumber);
      return await respond(pageNumber);
    },
  };
  return { client, pageNumbers };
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

/** Minimal single-page PDF with an explicit content stream (pure-JS path). */
function singlePageStreamPdf(stream: string): Uint8Array {
  const payload = Buffer.from(stream, "latin1");
  const head = Buffer.from(
    `%PDF-1.4\n1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj\n2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj\n3 0 obj << /Type /Page /Parent 2 0 R /Contents 4 0 R >> endobj\n4 0 obj << /Length ${payload.length} >>\nstream\n`,
    "latin1",
  );
  const tail = Buffer.from("\nendstream\nendobj\ntrailer << /Root 1 0 R >>\n%%EOF\n", "latin1");
  return new Uint8Array(Buffer.concat([head, payload, tail]));
}

const GARBLED_OCR = "ÞÞ a a7ÞÞ a*ÞÞ ÞÞ a a7ÞÞ a*ÞÞ ÞÞ a a7ÞÞ a*ÞÞ ÞÞ a a7ÞÞ a*ÞÞ";

function chatResponse(content: string, promptTokens: number, completionTokens: number): Response {
  return new Response(
    JSON.stringify({
      choices: [{ message: { role: "assistant", content }, finish_reason: "stop" }],
      usage: { prompt_tokens: promptTokens, completion_tokens: completionTokens },
    }),
    { status: 200, headers: { "content-type": "application/json" } },
  );
}

// ---------------------------------------------------------------------------
// 1. Strict fallback ordering and short-circuiting
// ---------------------------------------------------------------------------

describe("external OCR fallback ordering", () => {
  test("zero OCR calls when Docling succeeds", async () => {
    let fetchCalls = 0;
    globalThis.fetch = (async () => {
      fetchCalls += 1;
      return new Response(
        JSON.stringify({ document: { md_content: "# Docling Title\n\nClean Docling Markdown." } }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }) as unknown as typeof fetch;

    const { client, pageNumbers } = makeClient(() => makePageResult("never"));
    let renderCalls = 0;
    const renderer: PdfPageRenderer = async (pdfBytes, range) => {
      renderCalls += 1;
      return await makeRenderer(1)(pdfBytes, range);
    };

    const parsed = await pdfToMarkdown(pdfWithPageCount(1), "doc.pdf", {
      doclingUrl: "http://docling:5001",
      doclingTimeoutMs: 5_000,
      allowLocalOcr: true,
      ocrClient: client,
      pdfPageRenderer: renderer,
    });

    expect(fetchCalls).toBe(1);
    expect(pageNumbers).toEqual([]);
    expect(renderCalls).toBe(0);
    expect(parsed.metadata.docling).toBe(true);
  });

  test("zero OCR calls when pdftotext returns clean text on every page", async () => {
    const { client, pageNumbers } = makeClient(() => makePageResult("never"));
    let renderCalls = 0;
    const renderer: PdfPageRenderer = async (pdfBytes, range) => {
      renderCalls += 1;
      return await makeRenderer(2)(pdfBytes, range);
    };
    const text =
      "Page one clean native policy text about audit procedures.\f" +
      "Page two clean native appendix text about committee controls.\f";

    const parsed = await pdfToMarkdown(pdfWithPageCount(2, { hasImage: true }), "native.pdf", {
      allowLocalOcr: true,
      ocrClient: client,
      pdfPageRenderer: renderer,
      pdfToTextRunner: async () => text,
    });

    expect(pageNumbers).toEqual([]);
    expect(renderCalls).toBe(0);
    expect(parsed.metadata.pdftotext).toBe(true);
    expect(parsed.markdown).toContain("clean native policy");
  });

  test("zero OCR calls when pure-JS extraction returns clean text", async () => {
    const { client, pageNumbers } = makeClient(() => makePageResult("never"));
    let renderCalls = 0;
    const renderer: PdfPageRenderer = async (pdfBytes, range) => {
      renderCalls += 1;
      return await makeRenderer(1)(pdfBytes, range);
    };
    const stream =
      "BT /F1 12 Tf 72 720 Td (Pure JavaScript extractor reads this clean native sentence.) Tj ET";

    const parsed = await pdfToMarkdown(singlePageStreamPdf(stream), "pure.pdf", {
      allowLocalPdfToText: false,
      allowLocalOcr: true,
      ocrClient: client,
      pdfPageRenderer: renderer,
    });

    expect(pageNumbers).toEqual([]);
    expect(renderCalls).toBe(0);
    expect(parsed.markdown).toContain("Pure JavaScript extractor");
  });

  test("scanned PDF calls external OCR exactly once per rendered page", async () => {
    const { client, pageNumbers } = makeClient((page) =>
      makePageResult(`Scanned page ${page} contains readable institutional prose for auditing.`),
    );

    const parsed = await pdfToMarkdown(pdfWithPageCount(3), "scan.pdf", {
      allowLocalPdfToText: false,
      allowLocalOcr: true,
      ocrClient: client,
      pdfPageRenderer: makeRenderer(3),
    });

    expect(pageNumbers).toEqual([1, 2, 3]);
    expect(parsed.metadata.ocr).toBe(true);
    expect(parsed.metadata.ocrSource).toBe("endpoint");
    expect(parsed.metadata.ocrPages).toBe(3);
    expect(parsed.markdown).toContain("## Page 1");
    expect(parsed.markdown).toContain("## Page 2");
    expect(parsed.markdown).toContain("## Page 3");
  });
});

// ---------------------------------------------------------------------------
// 2. Full-scan Nemotron external OCR through parseDocument
// ---------------------------------------------------------------------------

describe("full-scan external Nemotron OCR", () => {
  test("normalizes tagged Markdown, preserves LaTeX tables, stamps metadata and reports stats", async () => {
    const rawTagged = [
      "<x_10><y_10><class_Title>Quarterly Audit Report",
      "<x_10><y_50><class_Text>Revenue increased by 12 percent in the third quarter of 2026.",
      "<x_10><y_90><class_Table>\\begin{tabular}{ll}",
      "Line & Amount \\\\",
      "Revenue & 1200 \\\\",
      "\\end{tabular}",
    ].join("\n");

    let fetchCalls = 0;
    const fetchImpl = (async () => {
      fetchCalls += 1;
      return chatResponse(rawTagged, 321, 123);
    }) as unknown as typeof fetch;

    const config = baseConfig({ model: "nvidia/nemotron-3.5-parse", profile: "nemotron-parse", dpi: 150 });
    const client = createOcrClient({ config, fetchImpl, maxRetries: 0 });
    const stats: OcrRunStats[] = [];

    const parsed = await parseDocument(pdfWithPageCount(1), "scan.pdf", {
      allowLocalPdfToText: false,
      allowLocalOcr: true,
      ocrClient: client,
      pdfPageRenderer: makeRenderer(1),
      onOcrStats: (value) => stats.push(value),
    });

    expect(fetchCalls).toBe(1);
    expect(parsed.markdown).toContain("## Page 1");
    expect(parsed.markdown).toContain("Quarterly Audit Report");
    expect(parsed.markdown).toContain("Revenue increased by 12 percent");
    expect(parsed.markdown).toContain("\\begin{tabular}{ll}");
    expect(parsed.markdown).toContain("Revenue & 1200");
    expect(parsed.markdown).not.toContain("<x_");
    expect(parsed.markdown).not.toContain("<y_");
    expect(parsed.markdown).not.toContain("<class_");
    expect(assessPdfTextQuality(parsed.markdown).garbled).toBe(false);

    expect(parsed.metadata.ocr).toBe(true);
    expect(parsed.metadata.ocrSource).toBe("endpoint");
    expect(parsed.metadata.ocrModel).toBe("nvidia/nemotron-3.5-parse");
    expect(parsed.metadata.ocrProfile).toBe("nemotron-parse");
    expect(parsed.metadata.ocrDpi).toBe(150);
    expect(parsed.metadata.ocrPages).toBe(1);

    expect(stats).toHaveLength(1);
    expect(stats[0]?.pagesRequested).toBe(1);
    expect(stats[0]?.pagesCompleted).toBe(1);
    expect(stats[0]?.pagesFailed).toBe(0);
    expect(stats[0]?.modelCalls).toBe(1);
    expect(stats[0]?.inputTokens).toBe(321);
    expect(stats[0]?.outputTokens).toBe(123);
  });
});

// ---------------------------------------------------------------------------
// 3 & 4. Mixed-PDF page-aware OCR rescue
// ---------------------------------------------------------------------------

describe("mixed-PDF page-aware OCR", () => {
  test("OCR only the blank middle page and merge pages in exact ascending order", async () => {
    const pdftotext =
      "Page 1 native policy governs all quarterly audit procedures.\f" +
      "\f" +
      "Page 3 native appendix lists committee members and controls.\f";
    const renderedRanges: Array<{ startPage: number; endPage: number }> = [];
    const { client, pageNumbers } = makeClient((page) =>
      makePageResult(`Page ${page} rescan describes risk management controls in detail.`),
    );

    const parsed = await pdfToMarkdown(pdfWithPageCount(3, { hasImage: true }), "mixed.pdf", {
      allowLocalOcr: true,
      ocrClient: client,
      pdfPageRenderer: makeRenderer(3, renderedRanges),
      pdfToTextRunner: async () => pdftotext,
    });

    expect(pageNumbers).toEqual([2]);
    expect(renderedRanges).toEqual([{ startPage: 2, endPage: 2 }]);
    expect(parsed.markdown).toContain("Page 1 native policy");
    expect(parsed.markdown).toContain("Page 2 rescan describes risk management");
    expect(parsed.markdown).toContain("Page 3 native appendix");
    const page1 = parsed.markdown.indexOf("## Page 1");
    const page2 = parsed.markdown.indexOf("## Page 2");
    const page3 = parsed.markdown.indexOf("## Page 3");
    expect(page1).toBeGreaterThanOrEqual(0);
    expect(page2).toBeGreaterThan(page1);
    expect(page3).toBeGreaterThan(page2);

    expect(parsed.metadata.mixed).toBe(true);
    expect(parsed.metadata.ocr).toBe(true);
    expect(parsed.metadata.pdftotext).toBe(true);
    expect(parsed.metadata.scanned).toBe(false);
    expect(parsed.metadata.ocrPages).toBe(1);
    expect(parsed.metadata.nativeTextPages).toBe(2);
    expect(parsed.metadata.ocrSource).toBe("endpoint");
    expect(parsed.metadata.ocrModel).toBe("nvidia/nemotron-3.5-parse");
  });

  test("failed mixed OCR does not trigger a second whole-document OCR pass", async () => {
    const originalPath = process.env.PATH;
    try {
      process.env.PATH = "/nonexistent-cortex-bin";
      const pdftotext =
        "Page 1 native policy governs all quarterly audit procedures.\f" +
        `${GARBLED_OCR}\f`;
      const { client, pageNumbers } = makeClient(() => {
        throw new Error("endpoint down");
      });
      let renderCalls = 0;
      const renderer: PdfPageRenderer = async (pdfBytes, range) => {
        renderCalls += 1;
        return await makeRenderer(2)(pdfBytes, range);
      };

      const parsed = await pdfToMarkdown(pdfWithPageCount(2, { hasImage: true }), "mixed-fail.pdf", {
        allowLocalOcr: true,
        ocrClient: client,
        pdfPageRenderer: renderer,
        pdfToTextRunner: async () => pdftotext,
      });

      expect(pageNumbers).toEqual([2]);
      expect(renderCalls).toBe(1);
      expect(parsed.markdown).toContain("Page 1 native policy");
      expect(parsed.metadata.pdftotext).toBe(true);
      expect(parsed.metadata.ocr).toBeUndefined();
    } finally {
      if (originalPath === undefined) delete process.env.PATH;
      else process.env.PATH = originalPath;
    }
  });

  test("rescues only a CID-garbled page while keeping native pages", async () => {
    const garbled = "&#.$-+&.$#-+%'&!.$%&.$#+!&#.$-+&.$#-+%'&!.$%&.$#+!";
    const pdftotext = `Page 1 native policy governs all quarterly audit procedures.\f${garbled}\f`;
    const { client, pageNumbers } = makeClient(() =>
      makePageResult("Page 2 OCR rescued the garbled CID text with clean institutional prose."),
    );

    const parsed = await pdfToMarkdown(pdfWithPageCount(2, { hasImage: true }), "garbled.pdf", {
      allowLocalOcr: true,
      ocrClient: client,
      pdfPageRenderer: makeRenderer(2),
      pdfToTextRunner: async () => pdftotext,
    });

    expect(pageNumbers).toEqual([2]);
    expect(parsed.markdown).toContain("Page 1 native policy");
    expect(parsed.markdown).toContain("Page 2 OCR rescued");
    expect(parsed.markdown).not.toContain("&#.$-+");
    expect(parsed.metadata.mixed).toBe(true);
    expect(parsed.metadata.ocrPages).toBe(1);
    expect(parsed.metadata.nativeTextPages).toBe(1);
    expect(parsed.metadata.ocrSource).toBe("endpoint");
  });
});

// ---------------------------------------------------------------------------
// 5. Negative control: blank separator page with no embedded image
// ---------------------------------------------------------------------------

describe("mixed-PDF negative control", () => {
  test("text-only multi-page PDF with blank page triggers zero OCR and zero renders", async () => {
    const pdftotext =
      "Page 1 native policy governs all quarterly audit procedures.\f" +
      "\f" +
      "Page 3 native appendix lists committee members and controls.\f";
    const { client, pageNumbers } = makeClient(() => makePageResult("never"));
    let renderCalls = 0;
    const renderer: PdfPageRenderer = async (pdfBytes, range) => {
      renderCalls += 1;
      return await makeRenderer(3)(pdfBytes, range);
    };

    const parsed = await pdfToMarkdown(pdfWithPageCount(3), "text-only.pdf", {
      allowLocalOcr: true,
      ocrClient: client,
      pdfPageRenderer: renderer,
      pdfToTextRunner: async () => pdftotext,
    });

    expect(pageNumbers).toEqual([]);
    expect(renderCalls).toBe(0);
    expect(parsed.metadata.pdftotext).toBe(true);
    expect(parsed.metadata.ocr).toBeUndefined();
    expect(parsed.metadata.mixed).toBeUndefined();
    expect(parsed.markdown).toContain("Page 1 native policy");
    expect(parsed.markdown).toContain("Page 3 native appendix");
    expect(parsed.markdown).not.toContain("## Page");
  });
});

// ---------------------------------------------------------------------------
// 6. External OCR quality gate, failure isolation and config precedence
// ---------------------------------------------------------------------------

describe("external OCR quality gate and failure isolation", () => {
  test("garbled external output fails closed with pdf.no_extractable_text", async () => {
    const { client } = makeClient(() => makePageResult(GARBLED_OCR));
    const stats: OcrRunStats[] = [];

    const parsed = await pdfToMarkdown(pdfWithPageCount(1), "scan.pdf", {
      allowLocalPdfToText: false,
      allowLocalOcr: true,
      ocrClient: client,
      pdfPageRenderer: makeRenderer(1),
      onOcrStats: (value) => stats.push(value),
    });

    expect(parsed.markdown).toBe("");
    expect(parsed.metadata.noExtractableText).toBe(true);
    expect(parsed.metadata.errorCode).toBe("pdf.no_extractable_text");
    expect(parsed.metadata.ocr).toBeUndefined();
    expect(stats).toHaveLength(1);
    expect(stats[0]?.pagesFailed).toBe(1);
  });

  test("does not overwrite pdf.pdftotext_failed from a crashed pdftotext", async () => {
    const { client } = makeClient(() => makePageResult(GARBLED_OCR));

    const parsed = await pdfToMarkdown(pdfWithPageCount(1), "scan.pdf", {
      allowLocalOcr: true,
      ocrClient: client,
      pdfPageRenderer: makeRenderer(1),
      pdfToTextRunner: async () => {
        throw new Error("pdftotext crashed");
      },
    });

    expect(parsed.markdown).toBe("");
    expect(parsed.metadata.errorCode).toBe("pdf.pdftotext_failed");
  });

  test("external failure falls back deterministically to the injected local OCR runner", async () => {
    const { client } = makeClient(() => {
      throw new Error("endpoint is down");
    });
    let localCalls = 0;

    const parsed = await pdfToMarkdown(pdfWithPageCount(1), "scan.pdf", {
      allowLocalPdfToText: false,
      allowLocalOcr: true,
      ocrClient: client,
      pdfPageRenderer: makeRenderer(1),
      pdfOcrRunner: async () => {
        localCalls += 1;
        return "## Page 1\n\nLocal runner rescued the scanned quarterly report.";
      },
    });

    expect(localCalls).toBe(1);
    expect(parsed.metadata.ocr).toBe(true);
    expect(parsed.metadata.ocrSource).toBe("local");
    expect(parsed.metadata.ocrDpi).toBe(200);
    expect(parsed.metadata.ocrPages).toBe(1);
    expect(parsed.metadata.nativeTextPages).toBe(0);
    expect(parsed.markdown).toContain("Local runner rescued the scanned quarterly report");
  });

  test("extracts a real Markdown heading under ## Page marker as the title", async () => {
    const { client } = makeClient(() =>
      makePageResult("### Rechnung 2026-0042\n\nSumme 19,90 EUR"),
    );
    const parsed = await pdfToMarkdown(pdfWithPageCount(1), "scan.pdf", {
      allowLocalPdfToText: false,
      allowLocalOcr: true,
      ocrClient: client,
      pdfPageRenderer: makeRenderer(1),
    });
    expect(parsed.title).toBe("Rechnung 2026-0042");
    expect(parsed.markdown).toContain("### Rechnung 2026-0042");
  });

  test("assessPdfTextQuality accepts numeric and currency LaTeX tables", () => {
    const rows = Array.from({ length: 10 }, (_row, rowIndex) =>
      Array.from({ length: 5 }, (_col, colIndex) => String(rowIndex * 5 + colIndex + 1)).join(" & ") +
      " \\\\",
    ).join("\n");
    const numericTable = `\\begin{tabular}{ccccc}\n${rows}\n\\end{tabular}`;
    const numericQuality = assessPdfTextQuality(numericTable);
    expect(numericQuality.garbled).toBe(false);
    expect(numericQuality.readable).toBe(true);
    expect(numericQuality.reasons).toEqual([]);

    const currencyTable = [
      "\\begin{tabular}{ll}",
      "Artikel & €19,90 \\\\",
      "Bericht & €39,80 \\\\",
      "Rabatt & €5,00 \\\\",
      "Summe & €64,70 \\\\",
      "Netto & €54,37 \\\\",
      "\\hline",
      "\\end{tabular}",
    ].join("\n");
    const currencyQuality = assessPdfTextQuality(currencyTable);
    expect(currencyQuality.garbled).toBe(false);
    expect(currencyQuality.readable).toBe(true);
    expect(currencyQuality.reasons).toEqual([]);

    // CID/glyph checks still run on raw text even inside tabular blocks.
    const garbledTable =
      "\\begin{tabular}{cc}\n" + "ÞÞ & a7ÞÞ \\\\\n".repeat(10) + "\\end{tabular}";
    expect(assessPdfTextQuality(garbledTable).garbled).toBe(true);
  });

  test("ocrConfig false forbids external OCR even when CORTEX_OCR_MODEL is set", async () => {
    process.env.CORTEX_OCR_MODEL = "nvidia/nemotron-3.5-parse";
    process.env.CORTEX_OCR_BASE_URL = "http://127.0.0.1:9999/v1";
    const { client, pageNumbers } = makeClient(() => makePageResult("external text"));
    let localCalls = 0;

    const parsed = await pdfToMarkdown(pdfWithPageCount(1), "scan.pdf", {
      allowLocalPdfToText: false,
      allowLocalOcr: true,
      ocrConfig: false,
      ocrClient: client,
      pdfPageRenderer: makeRenderer(1),
      pdfOcrRunner: async () => {
        localCalls += 1;
        return "## Page 1\n\nLocal fallback text after external OCR was disabled.";
      },
    });

    expect(pageNumbers).toEqual([]);
    expect(localCalls).toBe(1);
    expect(parsed.metadata.ocr).toBe(true);
    expect(parsed.metadata.ocrSource).toBe("local");
    expect(parsed.markdown).toContain("Local fallback text");
  });
});

// ---------------------------------------------------------------------------
// 7. Caller AbortSignal aborts external OCR with AbortError, zero fallback
// ---------------------------------------------------------------------------

describe("external OCR cancellation", () => {
  test("caller abort rejects with AbortError and performs zero fallback calls", async () => {
    const controller = new AbortController();
    let markStarted: () => void = () => undefined;
    const started = new Promise<void>((resolve) => {
      markStarted = resolve;
    });
    const abortableClient: OcrClient = {
      config: baseConfig(),
      async ocrImage(request) {
        markStarted();
        return await new Promise<OcrPageResult>((_resolve, reject) => {
          const fail = () => {
            const error = new Error("aborted");
            error.name = "AbortError";
            reject(error);
          };
          if (request.signal?.aborted === true) {
            fail();
            return;
          }
          request.signal?.addEventListener("abort", fail, { once: true });
        });
      },
    };
    let fallbackCalls = 0;

    const pending = pdfToMarkdown(pdfWithPageCount(1), "scan.pdf", {
      allowLocalPdfToText: false,
      allowLocalOcr: true,
      ocrClient: abortableClient,
      pdfPageRenderer: makeRenderer(1),
      pdfOcrRunner: async () => {
        fallbackCalls += 1;
        return "## Page 1\n\nFallback should never run.";
      },
      signal: controller.signal,
    });

    await started;
    controller.abort();

    let caught: unknown;
    try {
      await pending;
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(Error);
    expect((caught as Error).name).toBe("AbortError");
    expect(fallbackCalls).toBe(0);
  });

  test("multi-page all-scanned PDF (pdftotext returns \\f\\f) still runs Step 4 full-document OCR", async () => {
    const { client, pageNumbers } = makeClient((page) =>
      makePageResult(`Scanned Invoice Page ${page}: Total EUR ${page},499.00 on 2026-12-22.`, {
        inputTokens: 1200,
        outputTokens: 90,
        elapsedMs: 12,
      }),
    );

    const parsed = await pdfToMarkdown(pdfWithPageCount(2, { hasImage: true }), "two-page-scan.pdf", {
      allowLocalPdfToText: true,
      pdfToTextRunner: async () => "\f\f",
      allowLocalOcr: true,
      ocrClient: client,
      pdfPageRenderer: makeRenderer(2),
    });

    expect(pageNumbers).toEqual([1, 2]);
    expect(parsed.metadata.ocr).toBe(true);
    expect(parsed.metadata.ocrSource).toBe("endpoint");
    expect(parsed.metadata.ocrPages).toBe(2);
    expect(parsed.markdown).toContain("## Page 1");
    expect(parsed.markdown).toContain("Scanned Invoice Page 1");
    expect(parsed.markdown).toContain("## Page 2");
    expect(parsed.markdown).toContain("Scanned Invoice Page 2");
  });
});
