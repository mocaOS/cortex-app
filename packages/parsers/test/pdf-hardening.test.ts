import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { deflateSync } from "node:zlib";

import {
  defaultPdfToTextRunner,
  extractTextFromContentStream,
  parseToUnicodeCMap,
  pdfToMarkdown,
  type PdfToTextRunner,
} from "../src/index.ts";

const originalFetch = globalThis.fetch;
const originalDoclingEnv = process.env.DOCLING_SERVICE_URL;

beforeEach(() => {
  delete process.env.DOCLING_SERVICE_URL;
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  if (originalDoclingEnv === undefined) delete process.env.DOCLING_SERVICE_URL;
  else process.env.DOCLING_SERVICE_URL = originalDoclingEnv;
});

// ---------------------------------------------------------------------------
// Fixtures (in-memory, hermetic: no network, no binary required)
// ---------------------------------------------------------------------------

/** Minimal single-page PDF fixture with an uncompressed content stream. */
function singlePagePdf(stream: string, flate = false): Uint8Array {
  const payload = flate ? deflateSync(Buffer.from(stream, "latin1")) : Buffer.from(stream, "latin1");
  const filter = flate ? "/Filter /FlateDecode " : "";
  const head = Buffer.from(
    `%PDF-1.4\n1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj\n2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj\n3 0 obj << /Type /Page /Parent 2 0 R /Contents 4 0 R >> endobj\n4 0 obj << /Length ${payload.length} ${filter}>>\nstream\n`,
    "latin1",
  );
  const tail = Buffer.from("\nendstream\nendobj\ntrailer << /Root 1 0 R >>\n%%EOF\n", "latin1");
  return new Uint8Array(Buffer.concat([head, payload, tail]));
}

function pdfFromObjects(objects: string[]): Uint8Array {
  const parts: Buffer[] = [Buffer.from("%PDF-1.7\n", "latin1")];
  for (const [index, body] of objects.entries()) {
    parts.push(Buffer.from(`${index + 1} 0 obj\n${body}\nendobj\n`, "latin1"));
  }
  parts.push(Buffer.from("trailer << /Root 1 0 R >>\n%%EOF\n", "latin1"));
  return new Uint8Array(Buffer.concat(parts));
}

function streamObject(body: string): string {
  return `<< /Length ${Buffer.byteLength(body, "latin1")} >>\nstream\n${body}\nendstream`;
}

const PDF_TEXT =
  "BT /F1 12 Tf 72 720 Td (Cortex Quartalsbericht) Tj 0 -18 Td (Umsatz steigt um 12 Prozent.) Tj ET";

// CID-encoded fonts without ToUnicode CMaps yield glyph-index gibberish like
// this: long enough to pass the length gate, but almost no real letters.
const GARBLED_TEXT = "&#.$-+&.$#-+%'&!.$%&.$#+!&#.$-+&.$#-+%'&!.$%&.$#+!";

const SCANNED_STREAM = "BT /F1 12 Tf ET";

/** > 2 MiB PDF with a text page, a filler stream and a trailer. */
function largePdfFixture(): Uint8Array {
  const content = Buffer.from("BT /F1 12 Tf 72 720 Td (Lokaler Text) Tj ET", "latin1");
  const filler = Buffer.alloc(2 * 1024 * 1024 + 8192, 0x46); // 'F'
  const head = Buffer.from(
    "%PDF-1.7\n1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj\n2 0 obj << /Type /Pages /Kids [3 0 R 7 0 R] /Count 2 >> endobj\n3 0 obj << /Type /Page /Parent 2 0 R /Contents 4 0 R >> endobj\n" +
      `4 0 obj << /Length ${content.length} >>\nstream\n`,
    "latin1",
  );
  const middle = Buffer.from(
    `\nendstream\nendobj\n5 0 obj << /Length ${filler.length} >>\nstream\n`,
    "latin1",
  );
  const tail = Buffer.from(
    "\nendstream\nendobj\n7 0 obj << /Type /Page /Parent 2 0 R /Contents 4 0 R >> endobj\ntrailer << /Root 1 0 R >>\n%%EOF\n",
    "latin1",
  );
  return new Uint8Array(Buffer.concat([head, content, middle, filler, tail]));
}

function pdfWithCompressedStream(payload: Buffer): Uint8Array {
  const head = Buffer.from(
    `%PDF-1.7\n1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj\n2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj\n3 0 obj << /Type /Page /Parent 2 0 R /Contents 4 0 R >> endobj\n4 0 obj << /Length ${payload.length} /Filter /FlateDecode >>\nstream\n`,
    "latin1",
  );
  const tail = Buffer.from("\nendstream\nendobj\ntrailer << /Root 1 0 R >>\n%%EOF\n", "latin1");
  return new Uint8Array(Buffer.concat([head, payload, tail]));
}

// ---------------------------------------------------------------------------
// CID fixture: a Type0 font whose glyph codes are mapped through a ToUnicode
// CMap exactly like Office / LaTeX / German print PDFs do it.
// ---------------------------------------------------------------------------

/** Extra glyph codes (outside the A-Z / a-z ranges) used by the fixture. */
const SPECIAL_GLYPHS = new Map<string, string>([
  ["ä", "0101"],
  ["ö", "0102"],
  ["ü", "0103"],
  ["ß", "0104"],
  ["Ä", "0105"],
  ["Ö", "0106"],
  ["Ü", "0107"],
  ["€", "0108"],
  [" ", "0109"],
  [":", "010a"],
  [".", "010b"],
]);

function glyphCode(char: string): string | undefined {
  if (/[A-Z]/.test(char)) return (0x0001 + char.charCodeAt(0) - 0x41).toString(16).padStart(4, "0");
  if (/[a-z]/.test(char)) return (0x001b + char.charCodeAt(0) - 0x61).toString(16).padStart(4, "0");
  return SPECIAL_GLYPHS.get(char);
}

function encodeGlyphs(text: string): string {
  let hex = "";
  for (const char of text) {
    const code = glyphCode(char);
    if (code === undefined) throw new Error(`fixture has no glyph for ${JSON.stringify(char)}`);
    hex += code;
  }
  return hex;
}

const GERMAN_SENTENCE = "Die Größe der Äpfel: äöüß € aus Öl und Übung";

function buildToUnicodeCMap(): string {
  const pairs = [
    "<0101> <00E4>", // ä
    "<0102> <00F6>", // ö
    "<0103> <00FC>", // ü
    "<0104> <00DF>", // ß
    "<0105> <00C4>", // Ä
    "<0106> <00D6>", // Ö
    "<0107> <00DC>", // Ü
    "<0108> <20AC>", // €
    "<0109> <0020>", // space
    "<010A> <003A>", // :
    "<010B> <002E>", // .
  ];
  return [
    "/CIDInit /ProcSet findresource begin",
    "12 dict begin",
    "begincmap",
    "/CIDSystemInfo << /Registry (Adobe) /Ordering (UCS) /Supplement 0 >> def",
    "/CMapName /Test-UCS def",
    "/CMapType 2 def",
    "1 begincodespacerange",
    "<0000> <FFFF>",
    "endcodespacerange",
    "2 beginbfrange",
    "<0001> <001A> <0041>",
    "<001B> <0034> <0061>",
    "endbfrange",
    `${pairs.length} beginbfchar`,
    ...pairs,
    "endbfchar",
    "endcmap",
    "CMapName currentdict /CMap defineresource pop",
    "end",
    "end",
  ].join("\n");
}

function cidPdf(text: string, cmap: string | undefined): Uint8Array {
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>",
    streamObject(`BT /F1 12 Tf 72 720 Td <${encodeGlyphs(text)}> Tj ET`),
    "<< /Type /Font /Subtype /Type0 /BaseFont /Test+Arial /Encoding /Identity-H /ToUnicode 6 0 R >>",
  ];
  if (cmap !== undefined) objects.push(streamObject(cmap));
  return pdfFromObjects(objects);
}

// ---------------------------------------------------------------------------
// Docling-first short-circuit
// ---------------------------------------------------------------------------

describe("docling-first short-circuit", () => {
  test("calls Docling first for small PDFs and keeps structure metadata", async () => {
    const calls: string[] = [];
    globalThis.fetch = (async (url: string | URL | Request) => {
      calls.push(String(url));
      return new Response(JSON.stringify({ document: { md_content: "# Aus Docling\n\nNur aus Docling." } }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as unknown as typeof fetch;

    const parsed = await pdfToMarkdown(singlePagePdf(PDF_TEXT), "report.pdf", {
      doclingUrl: "http://docling:5001",
      doclingTimeoutMs: 5_000,
    });

    expect(calls).toEqual(["http://docling:5001/v1/convert/file"]);
    expect(parsed.metadata.docling).toBe(true);
    expect(parsed.metadata.streams).toBe(1);
    expect(parsed.metadata.pages).toBe(1);
    expect(parsed.metadata.scanned).toBe(false);
    expect(parsed.markdown).toContain("Nur aus Docling.");
    expect(parsed.markdown).not.toContain("Umsatz steigt um 12 Prozent.");
  });

  test("large PDFs skip stream inflation once Docling returns Markdown", async () => {
    let calls = 0;
    globalThis.fetch = (async () => {
      calls += 1;
      return new Response(JSON.stringify({ document: { md_content: "# Gross\n\nNur aus Docling." } }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as unknown as typeof fetch;

    const bytes = largePdfFixture();
    expect(bytes.byteLength).toBeGreaterThan(2 * 1024 * 1024);

    const parsed = await pdfToMarkdown(bytes, "gross.pdf", { doclingUrl: "http://docling:5001" });

    expect(calls).toBe(1);
    expect(parsed.metadata.docling).toBe(true);
    // `streams: 0` proves no content stream was inflated or latin1-copied.
    expect(parsed.metadata.streams).toBe(0);
    expect(parsed.metadata.scanned).toBe(false);
    expect(parsed.metadata.pages).toBe(2);
    expect(parsed.markdown).toContain("Nur aus Docling.");
    expect(parsed.markdown).not.toContain("Lokaler Text");
  });

  test("large PDFs still fall back to local extraction when Docling fails", async () => {
    globalThis.fetch = (async () => new Response("boom", { status: 500 })) as unknown as typeof fetch;

    const parsed = await pdfToMarkdown(largePdfFixture(), "gross.pdf", {
      doclingUrl: "http://docling:5001",
      doclingTimeoutMs: 5_000,
      pdfToTextRunner: async () => null,
    });

    expect(parsed.metadata.docling).toBe(false);
    expect(parsed.metadata.streams).toBeGreaterThan(0);
    expect(parsed.markdown).toContain("Lokaler Text");
    expect(parsed.warnings.some((warning) => warning.includes("Docling sidecar returned HTTP 500"))).toBe(true);
  });

  test("aborts an in-flight Docling request without falling back", async () => {
    let calls = 0;
    globalThis.fetch = ((_url: string | URL | Request, init?: RequestInit) => {
      calls += 1;
      return new Promise<Response>((_resolve, reject) => {
        const signal = init?.signal;
        const fail = () => {
          const error = new Error("Aborted");
          error.name = "AbortError";
          reject(error);
        };
        if (signal?.aborted === true) {
          fail();
          return;
        }
        signal?.addEventListener("abort", fail, { once: true });
      });
    }) as unknown as typeof fetch;

    const controller = new AbortController();
    const pending = pdfToMarkdown(singlePagePdf(PDF_TEXT), "report.pdf", {
      doclingUrl: "http://docling:5001",
      doclingTimeoutMs: 60_000,
      signal: controller.signal,
    });
    setTimeout(() => controller.abort(), 5);

    await expect(pending).rejects.toThrow(/abort/i);
    expect(calls).toBe(1);
  });

  test("emits a timeout warning instead of throwing when Docling is too slow", async () => {
    globalThis.fetch = ((_url: string | URL | Request, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        const signal = init?.signal;
        const fail = () => {
          const error = new Error("The operation was aborted");
          error.name = "AbortError";
          reject(error);
        };
        if (signal?.aborted === true) {
          fail();
          return;
        }
        signal?.addEventListener("abort", fail, { once: true });
      })) as unknown as typeof fetch;

    const parsed = await pdfToMarkdown(singlePagePdf(PDF_TEXT), "report.pdf", {
      doclingUrl: "http://docling:5001",
      doclingTimeoutMs: 10,
    });

    expect(parsed.warnings.some((warning) => warning.includes("timed out after 10ms"))).toBe(true);
    expect(parsed.metadata.docling).toBe(false);
    expect(parsed.markdown).toContain("Cortex Quartalsbericht");
  });

  test("rejects immediately when the caller signal is already aborted", async () => {
    let calls = 0;
    globalThis.fetch = (async () => {
      calls += 1;
      return new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
    }) as unknown as typeof fetch;

    const controller = new AbortController();
    controller.abort();

    await expect(
      pdfToMarkdown(singlePagePdf(PDF_TEXT), "report.pdf", {
        doclingUrl: "http://docling:5001",
        signal: controller.signal,
      }),
    ).rejects.toThrow(/abort/i);
    expect(calls).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// ToUnicode CMaps
// ---------------------------------------------------------------------------

describe("pure-JS ToUnicode CMaps", () => {
  test("parses bfchar, single-range bfrange and array bfranges", () => {
    const map = parseToUnicodeCMap(
      [
        "begincmap",
        "1 begincodespacerange",
        "<00> <FF>",
        "endcodespacerange",
        "3 beginbfchar",
        "<01> <00E4>",
        "<0002> <00D6>",
        "<0050> <00660069>",
        "endbfchar",
        "2 beginbfrange",
        "<0010> <0012> <0041>",
        "<0030> <0032> <00E4>",
        "endbfrange",
        "1 beginbfrange",
        "<0020> <0022> [<0061> <0062> <20AC>]",
        "endbfrange",
        "endcmap",
      ].join("\n"),
    );

    expect(map.get(0x01)).toBe("ä");
    expect(map.get(0x02)).toBe("Ö");
    expect(map.get(0x50)).toBe("fi");
    expect(map.get(0x10)).toBe("A");
    expect(map.get(0x11)).toBe("B");
    expect(map.get(0x12)).toBe("C");
    expect(map.get(0x30)).toBe("ä");
    expect(map.get(0x31)).toBe("å");
    expect(map.get(0x32)).toBe("æ");
    expect(map.get(0x20)).toBe("a");
    expect(map.get(0x21)).toBe("b");
    expect(map.get(0x22)).toBe("€");
    expect(map.get(0x99)).toBeUndefined();
  });

  test("decodes a German CID-font PDF into clean text instead of gibberish", async () => {
    const parsed = await pdfToMarkdown(cidPdf(GERMAN_SENTENCE, buildToUnicodeCMap()), "deutsch.pdf", {
      allowLocalPdfToText: false,
    });

    expect(parsed.markdown).toContain("Größe der Äpfel");
    expect(parsed.markdown).toContain("äöüß €");
    expect(parsed.markdown).toContain("Öl und Übung");
    expect(parsed.metadata.docling).toBe(false);
    expect(parsed.metadata.scanned).toBe(false);
    expect(parsed.warnings.some((warning) => warning.includes("garbled"))).toBe(false);
  });

  test("without a ToUnicode CMap the same fixture is unreadable", async () => {
    const parsed = await pdfToMarkdown(cidPdf(GERMAN_SENTENCE, undefined), "deutsch.pdf", {
      allowLocalPdfToText: false,
      pdfToTextRunner: async () => null,
    });

    expect(parsed.markdown).not.toContain("Größe der Äpfel");
  });

  test("applies the map to hex strings but preserves UTF-16BE BOM strings", () => {
    const map = new Map<number, string>([[0x0001, "ä"]]);

    expect(extractTextFromContentStream("BT <0001> Tj ET", map)).toBe("ä");
    // FE FF wins: an explicitly UTF-16BE string is never remapped.
    expect(extractTextFromContentStream("BT <FEFF00410042> Tj ET", map)).toBe("AB");
    // No match at all: behaviour is unchanged.
    expect(extractTextFromContentStream("BT <0041> Tj ET", map)).toBe("A");
  });
});

// ---------------------------------------------------------------------------
// pdftotext fallback (injectable, never a hard dependency)
// ---------------------------------------------------------------------------

describe("pdftotext fallback", () => {
  test("rescues garbled pure-JS text when no Docling is configured", async () => {
    let seen: { byteLength: number; timeoutMs?: number } | undefined;
    const runner: PdfToTextRunner = async (bytes, options) => {
      seen = { byteLength: bytes.byteLength, ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}) };
      return "Gescannter Bericht: Umsatz steigt um 12 Prozent aus pdftotext.";
    };

    const bytes = singlePagePdf(`BT /F1 12 Tf 72 720 Td (${GARBLED_TEXT}) Tj ET`);
    const parsed = await pdfToMarkdown(bytes, "garbled.pdf", { pdfToTextRunner: runner });

    expect(seen?.byteLength).toBe(bytes.byteLength);
    expect(seen?.timeoutMs).toBe(30_000);
    expect(parsed.metadata.pdftotext).toBe(true);
    expect(parsed.metadata.docling).toBe(false);
    expect(parsed.metadata.scanned).toBe(false);
    expect(parsed.markdown).toContain("Umsatz steigt um 12 Prozent aus pdftotext.");
    expect(parsed.title).toContain("Gescannter Bericht");
    expect(parsed.warnings.some((warning) => warning.includes("garbled"))).toBe(false);
  });

  test("rescues a scanned PDF whose pure-JS text is thin", async () => {
    const parsed = await pdfToMarkdown(singlePagePdf(SCANNED_STREAM), "scan.pdf", {
      pdfToTextRunner: async () => "Gescannter Bericht: Der Umsatz steigt um 12 Prozent im Quartal.",
    });

    expect(parsed.metadata.pdftotext).toBe(true);
    expect(parsed.metadata.noExtractableText).toBeUndefined();
    expect(parsed.markdown).toContain("Der Umsatz steigt um 12 Prozent im Quartal.");
  });

  test("gracefully falls back when pdftotext is absent or fails", async () => {
    const bytes = singlePagePdf(`BT /F1 12 Tf 72 720 Td (${GARBLED_TEXT}) Tj ET`);
    const parsed = await pdfToMarkdown(bytes, "garbled.pdf", { pdfToTextRunner: async () => null });

    expect(parsed.metadata.pdftotext).toBeUndefined();
    expect(parsed.markdown).toContain(GARBLED_TEXT.slice(0, 12));
    expect(parsed.warnings.some((warning) => warning.includes("garbled"))).toBe(true);
  });

  test("does not call pdftotext when allowLocalPdfToText is false", async () => {
    let calls = 0;
    const parsed = await pdfToMarkdown(singlePagePdf(`BT /F1 12 Tf 72 720 Td (${GARBLED_TEXT}) Tj ET`), "garbled.pdf", {
      allowLocalPdfToText: false,
      pdfToTextRunner: async () => {
        calls += 1;
        return "Ein sauberer deutscher Text über den Umsatz und seine Entwicklung.";
      },
    });

    expect(calls).toBe(0);
    expect(parsed.metadata.pdftotext).toBeUndefined();
    expect(parsed.warnings.some((warning) => warning.includes("garbled"))).toBe(true);
  });

  test("defaultPdfToTextRunner returns null for a pre-aborted signal", async () => {
    const controller = new AbortController();
    controller.abort();

    const result = await defaultPdfToTextRunner(singlePagePdf(PDF_TEXT), { signal: controller.signal });

    expect(result).toBeNull();
  });

  test("is not consulted for healthy pure-JS text", async () => {
    let calls = 0;
    const parsed = await pdfToMarkdown(singlePagePdf(PDF_TEXT), "report.pdf", {
      pdfToTextRunner: async () => {
        calls += 1;
        return "Ein anderer Text, der nicht verwendet werden darf.";
      },
    });

    expect(calls).toBe(0);
    expect(parsed.markdown).toContain("Cortex Quartalsbericht");
    expect(parsed.metadata.pdftotext).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// Honest empty output
// ---------------------------------------------------------------------------

describe("honest empty output", () => {
  test("returns empty Markdown for a scanned PDF with no Docling and no pdftotext", async () => {
    const parsed = await pdfToMarkdown(singlePagePdf(SCANNED_STREAM), "scan.pdf", {
      pdfToTextRunner: async () => null,
    });

    expect(parsed.markdown).toBe("");
    expect(parsed.markdown).not.toContain("_No extractable text._");
    expect(parsed.metadata.noExtractableText).toBe(true);
    expect(parsed.metadata.scanned).toBe(true);
    expect(parsed.metadata.docling).toBe(false);
    expect(parsed.metadata.pages).toBe(1);
    expect(
      parsed.warnings.some((warning) => warning.includes("DOCLING_SERVICE_URL")),
    ).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// CMap DoS bounds
// ---------------------------------------------------------------------------

describe("CMap DoS bounds", () => {
  test("caps 400 hostile bfrange blocks well under 250ms", () => {
    const hostile = `begincmap\n${"beginbfrange<0000><ffff><0000>endbfrange".repeat(400)}\nendcmap`;

    const started = performance.now();
    const map = parseToUnicodeCMap(hostile);
    const elapsed = performance.now() - started;

    expect(elapsed).toBeLessThan(250);
    expect(map.size).toBeGreaterThan(0);
    expect(map.size).toBeLessThanOrEqual(65_536);
  });

  test("scans 10,000 unterminated beginbfchar blocks linearly", () => {
    const hostile = `begincmap\n${"beginbfchar<0001><0041>".repeat(10_000)}`;

    const started = performance.now();
    const map = parseToUnicodeCMap(hostile);
    const elapsed = performance.now() - started;

    expect(elapsed).toBeLessThan(250);
    expect(map.size).toBe(0);
  });

  test("shares one CMap budget across every CMap stream of a PDF", async () => {
    const hostile = `begincmap\n${"beginbfrange<0000><ffff><0000>endbfrange".repeat(400)}\nendcmap`;

    const started = performance.now();
    const parsed = await pdfToMarkdown(cidPdf("A", hostile), "hostile.pdf", { allowLocalPdfToText: false });
    const elapsed = performance.now() - started;

    expect(elapsed).toBeLessThan(250);
    expect(parsed.metadata.docling).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Stream inflation safety
// ---------------------------------------------------------------------------

describe("stream inflation safety", () => {
  test("caps a runaway stream instead of exhausting memory", async () => {
    const payload = deflateSync(Buffer.alloc(33 * 1024 * 1024, 0x41)); // 33 MiB of 'A'
    const parsed = await pdfToMarkdown(pdfWithCompressedStream(payload), "bomb.pdf", {
      allowLocalPdfToText: false,
    });

    expect(parsed.warnings.some((warning) => warning.includes("Failed to inflate"))).toBe(true);
    expect(parsed.markdown).toBe("");
  });
});
