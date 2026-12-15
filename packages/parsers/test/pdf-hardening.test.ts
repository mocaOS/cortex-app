import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { spawn as nodeSpawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { chmod, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deflateSync } from "node:zlib";

import {
  assessPdfTextQuality,
  defaultPdfOcrRunner,
  defaultPdfToTextRunner,
  extractTextFromContentStream,
  looksGarbledPdfText,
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

/**
 * Structurally valid single-page PDF with a real xref table and a Helvetica
 * font, so a real `pdftotext` could parse it. Used to prove that a configured
 * Docling result wins *before* the local extractor is ever consulted.
 */
function validHelveticaPdf(line: string): Uint8Array {
  const content = `BT /F1 11 Tf 40 800 Td (${line}) Tj ET`;
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 5 0 R >> >> /Contents 4 0 R >>",
    `<< /Length ${Buffer.byteLength(content, "latin1")} >>\nstream\n${content}\nendstream`,
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
  ];
  let out = "%PDF-1.7\n";
  const offsets: number[] = [];
  for (const [index, body] of objects.entries()) {
    offsets.push(Buffer.byteLength(out, "latin1"));
    out += `${index + 1} 0 obj\n${body}\nendobj\n`;
  }
  const xrefStart = Buffer.byteLength(out, "latin1");
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const offset of offsets) out += `${String(offset).padStart(10, "0")} 00000 n \n`;
  out += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefStart}\n%%EOF\n`;
  return new Uint8Array(Buffer.from(out, "latin1"));
}

// ---------------------------------------------------------------------------
// The live production failure (Defect 2.1): an Identity-H CID-font PDF whose
// glyph codes land in Latin-1. `a` and `Þ` are BOTH `\p{L}`, so the historical
// letter-ratio heuristic saw ~80 % letters and called 488 chunks of
// `a\n\na\n\nÞÞ\n\na7ÞÞ` "clean" — and `pdftotext` was never invoked.
// ---------------------------------------------------------------------------

const CID_NOISE_LINES = ["a", "a", "ÞÞ", "a7ÞÞ", "a*ÞÞ", "a\u00ADí"];

/** Uncompressed content stream reproducing the poisoned text layer. */
function cidNoiseStream(repeats = 12): string {
  const parts = ["BT /F1 12 Tf 72 720 Td"];
  for (let index = 0; index < repeats; index += 1) {
    for (const line of CID_NOISE_LINES) parts.push(`(${line}) Tj 0 -14 Td`);
  }
  parts.push("ET");
  return parts.join(" ");
}

/** What `pdftotext -layout` produces for the same 16-page German/Polish PDF. */
const CLEAN_SPEC_TEXT = [
  "DIN EN 1335-1 Bürodrehstühle — Anforderungen an Sicherheit und Maße.",
  "Polska Norma PN-EN 1335-1: wymagania bezpieczeństwa i trwałości krzeseł biurowych.",
  "Die Größe der Äpfel: äöüß € aus Öl und Übung. ISO-27001 Audit am 2026-12-14,",
  "12.5% Reserve, 120 × 80 cm Stellfläche, ±2 mm Toleranz.",
].join("\n");

/** The exact short snippet from the bug report (compact length 12). */
const SHORT_CID_SNIPPET = "a\n\na\n\nÞÞ\n\na7ÞÞ\n\na*ÞÞ";

/** The same snippet as a PDF text layer. */
const SHORT_CID_STREAM =
  "BT /F1 12 Tf 40 800 Td (a) Tj 0 -14 Td (a) Tj 0 -14 Td (ÞÞ) Tj 0 -14 Td (a7ÞÞ) Tj 0 -14 Td (a*ÞÞ) Tj ET";

/** Clean numeric invoice table as `pdftotext -layout` emits it. */
const INVOICE_TABLE = [
  "Artikel Menge Einzelpreis Gesamt",
  "1001 12 19,90 238,80",
  "1002 4 249,00 996,00",
  "1003 7 12,50 87,50",
  "1004 2 1.234,00 2.468,00",
  "1005 1 99,95 99,95",
  "Summe 1.234,80 EUR",
].join("\n");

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

  test("fails closed instead of indexing pure-JS gibberish when pdftotext yields nothing", async () => {
    const bytes = singlePagePdf(`BT /F1 12 Tf 72 720 Td (${GARBLED_TEXT}) Tj ET`);
    const parsed = await pdfToMarkdown(bytes, "garbled.pdf", { pdfToTextRunner: async () => null });

    expect(parsed.metadata.pdftotext).toBeUndefined();
    expect(parsed.markdown).toBe("");
    expect(parsed.markdown).not.toContain(GARBLED_TEXT.slice(0, 12));
    expect(parsed.metadata.noExtractableText).toBe(true);
    expect(parsed.metadata.garbled).toBe(true);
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

  test("uses healthy pure-JS text when pdftotext yields nothing", async () => {
    let calls = 0;
    const parsed = await pdfToMarkdown(singlePagePdf(PDF_TEXT), "report.pdf", {
      pdfToTextRunner: async () => {
        calls += 1;
        return null;
      },
    });

    // Poppler is asked first, but an empty answer never overrides clean text.
    expect(calls).toBe(1);
    expect(parsed.markdown).toContain("Cortex Quartalsbericht");
    expect(parsed.markdown).toContain("Umsatz steigt um 12 Prozent.");
    expect(parsed.metadata.pdftotext).toBeUndefined();
    expect(parsed.metadata.streams).toBe(1);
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

// ---------------------------------------------------------------------------
// Poppler-first extraction order (AT1 / R2)
// ---------------------------------------------------------------------------

describe("poppler-first extraction order", () => {
  test("AT1: pdftotext runs before pure JS and the clean CID-font text wins", async () => {
    const order: string[] = [];
    const bytes = singlePagePdf(cidNoiseStream());

    const parsed = await pdfToMarkdown(bytes, "dguv-norm.pdf", {
      pdfToTextRunner: async () => {
        order.push("pdftotext");
        return CLEAN_SPEC_TEXT;
      },
    });

    expect(order).toEqual(["pdftotext"]);
    expect(parsed.metadata.pdftotext).toBe(true);
    expect(parsed.metadata.docling).toBe(false);
    expect(parsed.metadata.scanned).toBe(false);
    // `streams: 0` proves no content stream was inflated: poppler really ran first.
    expect(parsed.metadata.streams).toBe(0);
    expect(parsed.markdown).toContain("DIN EN 1335-1 Bürodrehstühle");
    expect(parsed.markdown).toContain("Polska Norma PN-EN 1335-1");
    expect(parsed.markdown).toContain("wymagania bezpieczeństwa i trwałości krzeseł biurowych");
    expect(parsed.markdown).toContain("äöüß €");
    expect(parsed.markdown).not.toContain("Þ");
    expect(parsed.title).toContain("DIN EN 1335-1");
    expect(parsed.warnings.some((warning) => warning.includes("garbled"))).toBe(false);
  });

  test("the same fixture really is the production garbage in pure JS (letters > 80 %)", () => {
    const rawText = extractTextFromContentStream(cidNoiseStream());
    const quality = assessPdfTextQuality(rawText);

    // The old heuristic only measured `letters / compact.length` — which is high.
    expect(quality.letterRatio).toBeGreaterThanOrEqual(0.8);
    // …but the oracle names the real failure classes.
    expect(quality.garbled).toBe(true);
    expect(quality.readable).toBe(false);
    expect(quality.reasons).toContain("suspicious_glyphs");
    expect(quality.reasons).toContain("low_word_ratio");
    expect(looksGarbledPdfText(rawText)).toBe(true);
  });

  test("rejects garbled pdftotext output instead of indexing a corrupt text layer", async () => {
    const parsed = await pdfToMarkdown(singlePagePdf(`BT /F1 12 Tf 72 720 Td (${GARBLED_TEXT}) Tj ET`), "corrupt.pdf", {
      pdfToTextRunner: async () => GARBLED_TEXT,
    });

    expect(parsed.metadata.pdftotext).toBeUndefined();
    expect(parsed.markdown).toBe("");
    expect(parsed.warnings.some((warning) => warning.includes("pdftotext output"))).toBe(true);
  });

  test("keeps a clean but short pdftotext result instead of dropping the document", async () => {
    const parsed = await pdfToMarkdown(singlePagePdf(SCANNED_STREAM), "kurz.pdf", {
      pdfToTextRunner: async () => "Kurz.",
    });

    expect(parsed.markdown).toContain("Kurz.");
    expect(parsed.metadata.pdftotext).toBe(true);
    expect(parsed.metadata.noExtractableText).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// Fail closed on garbled PDFs (AT2 / R1 / R6)
// ---------------------------------------------------------------------------

describe("fail closed on CID gibberish", () => {
  test("AT2: poppler absent → empty Markdown, no indexed gibberish", async () => {
    const bytes = singlePagePdf(cidNoiseStream());

    const parsed = await pdfToMarkdown(bytes, "dguv-norm.pdf", { pdfToTextRunner: async () => null });

    expect(parsed.markdown).toBe("");
    expect(parsed.markdown).not.toContain("Þ");
    expect(parsed.markdown).not.toContain("_No extractable text._");
    expect(parsed.metadata.noExtractableText).toBe(true);
    expect(parsed.metadata.garbled).toBe(true);
    expect(parsed.metadata.docling).toBe(false);
    expect(parsed.metadata.errorCode).toBe("pdf.no_extractable_text");
    expect(parsed.metadata.qualityReasons).toContain("suspicious_glyphs");
    expect(parsed.metadata.pages).toBe(1);
    expect(parsed.warnings.some((warning) => warning.includes("garbled"))).toBe(true);
  });

  test("surfaces pdf.pdftotext_failed when the extractor crashes on an unreadable PDF", async () => {
    const parsed = await pdfToMarkdown(singlePagePdf(SCANNED_STREAM), "scan.pdf", {
      pdfToTextRunner: async () => {
        throw new Error("pdftotext exited with code 3");
      },
    });

    expect(parsed.markdown).toBe("");
    expect(parsed.metadata.noExtractableText).toBe(true);
    expect(parsed.metadata.errorCode).toBe("pdf.pdftotext_failed");
  });

  test("a missing pdftotext binary is not reported as an extractor failure", async () => {
    const parsed = await pdfToMarkdown(singlePagePdf(SCANNED_STREAM), "scan.pdf", {
      pdfToTextRunner: async () => null,
    });

    expect(parsed.metadata.errorCode).toBe("pdf.no_extractable_text");
  });
});

// ---------------------------------------------------------------------------
// Multi-signal quality oracle (positive and negative controls)
// ---------------------------------------------------------------------------

describe("PDF text quality oracle", () => {
  const GARBLED_SAMPLES: Array<{ label: string; text: string; reason: string }> = [
    {
      label: "live production CID repeated-glyph noise",
      text: "a\n\na\n\nÞÞ\n\na7ÞÞ\n\na*ÞÞ\n\na\u00ADí".repeat(4),
      reason: "suspicious_glyphs",
    },
    {
      label: "soft-hyphen CID runs twice",
      text: "a\u00ADíą ".repeat(12),
      reason: "suspicious_glyphs",
    },
    {
      label: "collapsed repeated-glyph loop",
      text: "a".repeat(120),
      reason: "low_char_entropy",
    },
    {
      label: "punctuation soup without letters",
      text: GARBLED_TEXT,
      reason: "low_letter_ratio",
    },
    {
      label: "fragmented single-character lines",
      text: "a\nb\nc\nd\ne\nf\ng\nh\ni\nj\n".repeat(4),
      reason: "fragmented_short_lines",
    },
    {
      label: "glyph-index pairs without real words",
      text: "a1 b2 c3 d4 e5 f6 g7 h8 i9 j0 ".repeat(4),
      reason: "low_word_ratio",
    },
  ];

  for (const sample of GARBLED_SAMPLES) {
    test(`flags ${sample.label} as garbled`, () => {
      const quality = assessPdfTextQuality(sample.text);

      expect(quality.garbled).toBe(true);
      expect(quality.readable).toBe(false);
      expect(quality.reasons).toContain(sample.reason);
      expect(looksGarbledPdfText(sample.text)).toBe(true);
      expect(quality.entropyBits).toBeGreaterThanOrEqual(0);
      expect(quality.suspiciousGlyphRatio).toBeGreaterThanOrEqual(0);
    });
  }

  const CLEAN_SAMPLES: Array<{ label: string; text: string }> = [
    {
      label: "German prose with umlauts and ß",
      text: "Die Größe der Äpfel: äöüß € aus Öl und Übung. Die Bürodrehstühle nach DIN EN 1335-1 erfüllen alle Anforderungen an Sicherheit und Haltbarkeit.",
    },
    {
      label: "Polish prose with full diacritics",
      text: "Polska Norma PN-EN 1335-1: wymagania bezpieczeństwa i trwałości krzeseł biurowych. Łódź, ćma, źródło, śnieg, żółć, ąćęłńóśźż ĄĆĘŁŃÓŚŹŻ.",
    },
    {
      label: "English technical spec with dates, percentages and tolerances",
      text: "ISO-27001 audit 2026-12-14: RTO 4 min, 12.5% reserve, 120 × 80 cm, ±2 mm tolerance, RAM 32 GB.",
    },
    {
      label: "CJK prose",
      text: "漢字の文章です。東京は日本の首都であり、人口は約1400万人です。日本語のテキストを正しく解析できることを確認します。",
    },
    {
      label: "Cyrillic prose",
      text: "Москва является столицей Российской Федерации, население составляет более двенадцати миллионов человек.",
    },
    {
      label: "German legal prose with § references",
      text: "§ 433 BGB: Der Verkäufer hat dem Käufer die Sache frei von Sach- und Rechtsmängeln zu verschaffen. § 434 BGB regelt den Sachmangel.",
    },
    {
      label: "Danish prose with Æ/Ø",
      text: "Ændringerne i økonomien er store. Sørensen Økonomi A/S har ansat Søren Østergaard og Rasmus Ørsted.",
    },
    {
      label: "Norwegian prose with Æ/Ø",
      text: "Ærlig talt er økonomien i Østlandet sterk, og Sørensen Økonomi AS vokser hvert eneste år.",
    },
    {
      label: "Icelandic prose with Þ/ð",
      text: "Þetta er íslenskur texti um veður og vind. Þjóðin býr við norðurslóðir og talar íslensku. Þórður og Guðrún fóru til Reykjavíkur í gær.",
    },
    {
      label: "clean German/Polish spec extracted by pdftotext",
      text: CLEAN_SPEC_TEXT,
    },
  ];

  for (const sample of CLEAN_SAMPLES) {
    test(`accepts ${sample.label}`, () => {
      const quality = assessPdfTextQuality(sample.text);

      expect(quality.reasons).toEqual([]);
      expect(quality.garbled).toBe(false);
      expect(quality.readable).toBe(true);
      expect(looksGarbledPdfText(sample.text)).toBe(false);
      expect(quality.letterRatio).toBeGreaterThan(0.35);
    });
  }

  test("never judges a short text garbled and reports honest metrics", () => {
    const quality = assessPdfTextQuality("Lokaler Text");

    expect(quality.garbled).toBe(false);
    expect(quality.readable).toBe(true);
    expect(quality.reasons).toEqual([]);
    expect(assessPdfTextQuality("").readable).toBe(false);
    expect(assessPdfTextQuality("").garbled).toBe(false);
  });

  test("accepts a single × / ± in a long technical text", () => {
    const text =
      "Abmessungen und Toleranzen: 120 × 80 cm Stellfläche, ±2 mm Maßtoleranz, " +
      "Gewicht 24 kg, Farbe Anthrazit, Lieferzeit 4 Wochen ab Bestellung.";

    expect(assessPdfTextQuality(text).garbled).toBe(false);
    expect(assessPdfTextQuality(text).suspiciousGlyphRatio).toBeLessThan(0.08);
  });
});

// ---------------------------------------------------------------------------
// Scanned PDFs and optional bounded local OCR (AT6)
// ---------------------------------------------------------------------------

describe("scanned PDFs and optional bounded local OCR", () => {
  test("without Docling and without OCR it fails closed with a stable code", async () => {
    const parsed = await pdfToMarkdown(singlePagePdf(SCANNED_STREAM), "scan.pdf", {
      pdfToTextRunner: async () => null,
    });

    expect(parsed.markdown).toBe("");
    expect(parsed.metadata.noExtractableText).toBe(true);
    expect(parsed.metadata.errorCode).toBe("pdf.no_extractable_text");
    expect(parsed.metadata.ocr).toBeUndefined();
    expect(parsed.metadata.scanned).toBe(true);
  });

  test("runs the injected OCR runner only when allowLocalOcr is true", async () => {
    let calls = 0;
    const pdfOcrRunner = async () => {
      calls += 1;
      return "Gescannter Bericht über den Umsatz im dritten Quartal 2026.";
    };

    const skipped = await pdfToMarkdown(singlePagePdf(SCANNED_STREAM), "scan.pdf", {
      pdfToTextRunner: async () => null,
      pdfOcrRunner,
    });
    expect(calls).toBe(0);
    expect(skipped.markdown).toBe("");

    const parsed = await pdfToMarkdown(singlePagePdf(SCANNED_STREAM), "scan.pdf", {
      pdfToTextRunner: async () => null,
      allowLocalOcr: true,
      pdfOcrRunner,
    });

    expect(calls).toBe(1);
    expect(parsed.metadata.ocr).toBe(true);
    expect(parsed.metadata.scanned).toBe(true);
    expect(parsed.metadata.docling).toBe(false);
    expect(parsed.metadata.noExtractableText).toBeUndefined();
    expect(parsed.markdown).toContain("## Page 1");
    expect(parsed.markdown).toContain("dritten Quartal 2026");
  });

  test("also OCRs a PDF whose text layer is garbled, not just an empty one", async () => {
    const parsed = await pdfToMarkdown(singlePagePdf(cidNoiseStream()), "dguv-norm.pdf", {
      pdfToTextRunner: async () => null,
      allowLocalOcr: true,
      pdfOcrRunner: async () => "## Page 1\n\nDIN EN 1335-1 Bürodrehstühle, geprüft am 2026-12-14.",
    });

    expect(parsed.metadata.ocr).toBe(true);
    expect(parsed.markdown).toContain("## Page 1");
    expect(parsed.markdown).toContain("Bürodrehstühle");
    expect(parsed.markdown).not.toContain("Þ");
  });

  test("discards garbled OCR output and still fails closed", async () => {
    const parsed = await pdfToMarkdown(singlePagePdf(SCANNED_STREAM), "scan.pdf", {
      pdfToTextRunner: async () => null,
      allowLocalOcr: true,
      pdfOcrRunner: async () => "ÞÞ a a7ÞÞ a*ÞÞ ÞÞ a a7ÞÞ a*ÞÞ ÞÞ a a7ÞÞ a*ÞÞ ÞÞ a a7ÞÞ a*ÞÞ",
    });

    expect(parsed.markdown).toBe("");
    expect(parsed.metadata.ocr).toBeUndefined();
    expect(parsed.metadata.noExtractableText).toBe(true);
    expect(parsed.warnings.some((warning) => warning.includes("garbled"))).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Missing binaries must never crash the runner (GitHub Actions has no poppler)
// ---------------------------------------------------------------------------

describe("binary absence (CI runners without poppler-utils)", () => {
  test("pre-aborted signals and missing binaries return null without unhandled errors", async () => {
    const originalPath = process.env.PATH;
    const controller = new AbortController();
    controller.abort();
    try {
      // Simulate a runner where `pdftotext`/`pdftoppm`/`tesseract` are absent.
      process.env.PATH = "/nonexistent-cortex-bin";

      await expect(
        defaultPdfToTextRunner(singlePagePdf(PDF_TEXT), { signal: controller.signal }),
      ).resolves.toBeNull();
      await expect(
        defaultPdfOcrRunner(singlePagePdf(PDF_TEXT), { signal: controller.signal }),
      ).resolves.toBeNull();
      await expect(defaultPdfToTextRunner(singlePagePdf(PDF_TEXT), { timeoutMs: 5_000 })).resolves.toBeNull();

      // A missing binary is absence, not an extractor failure.
      const parsed = await pdfToMarkdown(singlePagePdf(SCANNED_STREAM), "scan.pdf", {});
      expect(parsed.markdown).toBe("");
      expect(parsed.metadata.errorCode).toBe("pdf.no_extractable_text");

      // Give a late `ENOENT` `error` event the chance to surface as unhandled.
      await new Promise((resolve) => setTimeout(resolve, 100));
    } finally {
      if (originalPath === undefined) delete process.env.PATH;
      else process.env.PATH = originalPath;
    }
  });
});

// ---------------------------------------------------------------------------
// Numeric invoice / spec tables are not garbled
// ---------------------------------------------------------------------------

describe("numeric invoice and spec tables", () => {
  test("accepts a clean invoice table with letterRatio below 0.35", () => {
    const quality = assessPdfTextQuality(INVOICE_TABLE);

    expect(quality.letterRatio).toBeLessThan(0.35);
    expect(quality.reasons).toEqual([]);
    expect(quality.garbled).toBe(false);
    expect(quality.readable).toBe(true);
    expect(looksGarbledPdfText(INVOICE_TABLE)).toBe(false);
  });

  test("passes an invoice table straight through pdftotext", async () => {
    const parsed = await pdfToMarkdown(singlePagePdf(SCANNED_STREAM), "rechnung.pdf", {
      pdfToTextRunner: async () => INVOICE_TABLE,
    });

    expect(parsed.metadata.pdftotext).toBe(true);
    expect(parsed.metadata.noExtractableText).toBeUndefined();
    expect(parsed.markdown).toContain("Artikel Menge Einzelpreis");
    expect(parsed.markdown).toContain("19,90");
    expect(parsed.warnings.some((warning) => warning.includes("garbled"))).toBe(false);
  });

  test("still rejects punctuation soup with no letters or digits", () => {
    const quality = assessPdfTextQuality(GARBLED_TEXT);

    expect(quality.garbled).toBe(true);
    expect(quality.reasons).toContain("low_letter_ratio");
  });
});

// ---------------------------------------------------------------------------
// Short CID snippets (the exact bug-report rattle, under 40 characters)
// ---------------------------------------------------------------------------

describe("short CID snippets", () => {
  test("flags the exact production snippet below the 40-character floor", () => {
    const quality = assessPdfTextQuality(SHORT_CID_SNIPPET);

    expect(SHORT_CID_SNIPPET.replace(/\s+/g, "").length).toBeLessThan(40);
    expect(quality.garbled).toBe(true);
    expect(quality.readable).toBe(false);
    expect(quality.reasons).toContain("short_cid_garbage");
    expect(looksGarbledPdfText(SHORT_CID_SNIPPET)).toBe(true);
  });

  test("keeps short clean phrases readable", () => {
    for (const text of ["Lokaler Text", "Øl og æbler", "RTO: 4 min", "Inhalt: 12 Seiten"]) {
      expect(assessPdfTextQuality(text).garbled).toBe(false);
    }
  });

  test("a PDF whose whole text layer is that snippet fails closed", async () => {
    const parsed = await pdfToMarkdown(singlePagePdf(SHORT_CID_STREAM), "snippet.pdf", {
      pdfToTextRunner: async () => null,
    });

    expect(parsed.markdown).toBe("");
    expect(parsed.markdown).not.toContain("Þ");
    expect(parsed.metadata.garbled).toBe(true);
    expect(parsed.metadata.noExtractableText).toBe(true);
    expect(parsed.metadata.errorCode).toBe("pdf.no_extractable_text");
    expect(parsed.metadata.qualityReasons).toContain("short_cid_garbage");
  });
});

// ---------------------------------------------------------------------------
// Docling always precedes the local extractors, small PDFs included
// ---------------------------------------------------------------------------

describe("Docling precedence over local extractors", () => {
  test("Docling wins on a small PDF and pdftotext is never spawned", async () => {
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ document: { md_content: "# Aus Docling\n\nNur aus Docling." } }), {
        status: 200,
        headers: { "content-type": "application/json" },
      })) as unknown as typeof fetch;

    let calls = 0;
    const bytes = validHelveticaPdf("Lokaler Text aus poppler");
    const parsed = await pdfToMarkdown(bytes, "report.pdf", {
      doclingUrl: "http://docling:5001",
      doclingTimeoutMs: 5_000,
      pdfToTextRunner: async () => {
        calls += 1;
        return "Lokaler Text aus poppler, lang genug fuer einen sauberen Treffer.";
      },
    });

    expect(calls).toBe(0);
    expect(parsed.metadata.docling).toBe(true);
    expect(parsed.metadata.pdftotext).toBeUndefined();
    expect(parsed.metadata.noExtractableText).toBeUndefined();
    expect(parsed.markdown).toContain("Nur aus Docling.");
    expect(parsed.markdown).not.toContain("aus poppler");
  });

  test("rejects garbled Docling Markdown and falls through to the local extractor", async () => {
    const doclingGarbage = "a\n\na\n\nÞÞ\n\na7ÞÞ\n\na*ÞÞ\n\na\u00ADí".repeat(4);
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ document: { md_content: doclingGarbage } }), {
        status: 200,
        headers: { "content-type": "application/json" },
      })) as unknown as typeof fetch;

    const parsed = await pdfToMarkdown(validHelveticaPdf("Lokaler Text aus poppler"), "report.pdf", {
      doclingUrl: "http://docling:5001",
      doclingTimeoutMs: 5_000,
      pdfToTextRunner: async () => "Gescannter Bericht: Umsatz steigt um 12 Prozent im Quartal.",
    });

    expect(parsed.metadata.docling).toBe(false);
    expect(parsed.metadata.pdftotext).toBe(true);
    expect(parsed.markdown).not.toContain("Þ");
    expect(parsed.markdown).toContain("Umsatz steigt um 12 Prozent");
    expect(parsed.warnings.some((warning) => warning.includes("Docling returned garbled"))).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Local OCR honours ONE total per-run budget
// ---------------------------------------------------------------------------

describe("local OCR total budget", () => {
  test("one deadline spans render plus every page, never per-call timeouts", async () => {
    const binDir = await mkdtemp(join(tmpdir(), "cortex-fake-ocr-"));
    const originalPath = process.env.PATH;
    try {
      // Fake `pdftoppm`: instantly writes 8 page renders.
      const render = [
        "#!/bin/sh",
        'for arg in "$@"; do prefix="$arg"; done',
        "i=1",
        'while [ $i -le 8 ]; do printf "png" > "$prefix-$i.png"; i=$((i+1)); done',
        "exit 0",
      ].join("\n");
      // Fake `tesseract`: slower than the whole budget.
      const ocr = ["#!/bin/sh", "sleep 0.5", 'echo "Seite eins"', "exit 0"].join("\n");
      await writeFile(join(binDir, "pdftoppm"), render);
      await writeFile(join(binDir, "tesseract"), ocr);
      await chmod(join(binDir, "pdftoppm"), 0o755);
      await chmod(join(binDir, "tesseract"), 0o755);

      process.env.PATH = `${binDir}:/usr/bin:/bin`;
      const started = Date.now();
      const text = await defaultPdfOcrRunner(singlePagePdf(SCANNED_STREAM), { timeoutMs: 300 });
      const elapsed = Date.now() - started;

      // Per-call budgets would take 8 × 300 ms; one deadline stays near 300 ms.
      expect(elapsed).toBeLessThan(1500);
      expect(text).toBeNull();
    } finally {
      if (originalPath === undefined) delete process.env.PATH;
      else process.env.PATH = originalPath;
      await rm(binDir, { recursive: true, force: true });
    }
  });
});

// ---------------------------------------------------------------------------
// Local OCR renders in bounded batches so tmpfs /tmp survives 149-page scans
// ---------------------------------------------------------------------------

describe("local OCR batched rendering (tmpfs-safe)", () => {
  test("15-page scan renders in <=10-page batches, OCRs every page in order and deletes each PNG", async () => {
    const binDir = await mkdtemp(join(tmpdir(), "cortex-fake-ocr-batch-"));
    const logDir = await mkdtemp(join(tmpdir(), "cortex-fake-ocr-logs-"));
    const originalPath = process.env.PATH;
    const renderLog = join(logDir, "pdftoppm.log");
    const peakLog = join(logDir, "peak.log");
    const ocrLog = join(logDir, "tesseract.log");
    try {
      // Fake `pdftoppm`: honours -f/-l and emits pages f..min(l, 15).
      const render = [
        "#!/bin/sh",
        "f=1",
        "l=15",
        "prefix=''",
        "while [ $# -gt 0 ]; do",
        '  case "$1" in',
        '    -f) f="$2"; shift 2 ;;',
        '    -l) l="$2"; shift 2 ;;',
        '    *) prefix="$1"; shift ;;',
        "  esac",
        "done",
        `echo "$f $l" >> "${renderLog}"`,
        'end=$l',
        'if [ "$end" -gt 15 ]; then end=15; fi',
        "i=$f",
        'while [ $i -le $end ]; do printf "png" > "$prefix-$i.png"; i=$((i+1)); done',
        'count=$(ls "$prefix"-*.png 2>/dev/null | wc -l | tr -d " ")',
        `echo "$count" >> "${peakLog}"`,
        "exit 0",
      ].join("\n");
      // Fake `tesseract`: asserts the PNG exists, logs peak PNG count and lang.
      const ocr = [
        "#!/bin/sh",
        'png="$1"',
        'lang="$4"',
        'dir=$(dirname "$png")',
        'base=$(basename "$png")',
        'if [ ! -s "$png" ]; then exit 2; fi',
        'stem=${base%.png}',
        'num=${stem##*-}',
        'count=$(ls "$dir"/*.png 2>/dev/null | wc -l | tr -d " ")',
        `echo "$count" >> "${peakLog}"`,
        `echo "$base $lang" >> "${ocrLog}"`,
        'echo "Gescannter Bericht auf Seite $num."',
        "exit 0",
      ].join("\n");
      await writeFile(join(binDir, "pdftoppm"), render);
      await writeFile(join(binDir, "tesseract"), ocr);
      await chmod(join(binDir, "pdftoppm"), 0o755);
      await chmod(join(binDir, "tesseract"), 0o755);

      process.env.PATH = `${binDir}:/usr/bin:/bin`;
      const before = new Set(
        (await readdir(tmpdir())).filter((name) => name.startsWith("cortex-pdf-ocr-")),
      );
      const text = await defaultPdfOcrRunner(singlePagePdf(SCANNED_STREAM), { timeoutMs: 30_000 });
      const leaked = (await readdir(tmpdir())).filter(
        (name) => name.startsWith("cortex-pdf-ocr-") && !before.has(name),
      );

      expect(leaked).toEqual([]);
      const batches = (await readFile(renderLog, "utf8"))
        .trim()
        .split("\n")
        .map((line) => line.split(" ").map(Number));
      expect(batches).toEqual([
        [1, 10],
        [11, 20],
      ]);

      expect(text).not.toBeNull();
      const markdown = text as string;
      for (let page = 1; page <= 15; page += 1) {
        expect(markdown).toContain(`## Page ${page}\n\nGescannter Bericht auf Seite ${page}.`);
      }
      const positions = Array.from({ length: 15 }, (_, index) =>
        markdown.indexOf(`## Page ${index + 1}\n\n`),
      );
      expect(positions.every((position) => position >= 0)).toBe(true);
      expect(positions).toEqual([...positions].sort((left, right) => left - right));

      const ocrCalls = (await readFile(ocrLog, "utf8")).trim().split("\n");
      expect(ocrCalls.length).toBe(15);
      expect(ocrCalls.every((line) => line.endsWith(" deu+eng"))).toBe(true);

      // Peak PNGs in the temp directory never exceeded one batch of 10.
      const peaks = (await readFile(peakLog, "utf8"))
        .trim()
        .split("\n")
        .map(Number);
      expect(Math.max(...peaks)).toBeLessThanOrEqual(10);
    } finally {
      if (originalPath === undefined) delete process.env.PATH;
      else process.env.PATH = originalPath;
      await rm(binDir, { recursive: true, force: true });
      await rm(logDir, { recursive: true, force: true });
    }
  });

  test("falls back from deu+eng to eng once on a real tesseract exit and latches it", async () => {
    const binDir = await mkdtemp(join(tmpdir(), "cortex-fake-ocr-lang-"));
    const logDir = await mkdtemp(join(tmpdir(), "cortex-fake-ocr-lang-logs-"));
    const originalPath = process.env.PATH;
    const ocrLog = join(logDir, "tesseract.log");
    try {
      // Fake `pdftoppm`: a 3-page document.
      const render = [
        "#!/bin/sh",
        "f=1",
        "l=10",
        "prefix=''",
        "while [ $# -gt 0 ]; do",
        '  case "$1" in',
        '    -f) f="$2"; shift 2 ;;',
        '    -l) l="$2"; shift 2 ;;',
        '    *) prefix="$1"; shift ;;',
        "  esac",
        "done",
        'end=$l',
        'if [ "$end" -gt 3 ]; then end=3; fi',
        "i=$f",
        'while [ $i -le $end ]; do printf "png" > "$prefix-$i.png"; i=$((i+1)); done',
        "exit 0",
      ].join("\n");
      // Fake `tesseract`: `deu+eng` exits 1 (missing deu), `eng` succeeds.
      const ocr = [
        "#!/bin/sh",
        'png="$1"',
        'lang="$4"',
        'base=$(basename "$png")',
        "stem=${base%.png}",
        "num=${stem##*-}",
        `echo "$lang" >> "${ocrLog}"`,
        'if [ "$lang" = "deu+eng" ]; then exit 1; fi',
        'echo "Gescannter Bericht auf Seite $num."',
        "exit 0",
      ].join("\n");
      await writeFile(join(binDir, "pdftoppm"), render);
      await writeFile(join(binDir, "tesseract"), ocr);
      await chmod(join(binDir, "pdftoppm"), 0o755);
      await chmod(join(binDir, "tesseract"), 0o755);

      process.env.PATH = `${binDir}:/usr/bin:/bin`;
      const text = await defaultPdfOcrRunner(singlePagePdf(SCANNED_STREAM), { timeoutMs: 30_000 });

      expect(text).not.toBeNull();
      const markdown = text as string;
      for (let page = 1; page <= 3; page += 1) {
        expect(markdown).toContain(`## Page ${page}\n\nGescannter Bericht auf Seite ${page}.`);
      }
      // Page 1 tries `deu+eng` then falls back to `eng`; pages 2+ go straight
      // to `eng` because the fallback is latched.
      const languages = (await readFile(ocrLog, "utf8")).trim().split("\n");
      expect(languages).toEqual(["deu+eng", "eng", "eng", "eng"]);
    } finally {
      if (originalPath === undefined) delete process.env.PATH;
      else process.env.PATH = originalPath;
      await rm(binDir, { recursive: true, force: true });
      await rm(logDir, { recursive: true, force: true });
    }
  });

  test("returns null after one tesseract attempt when tesseract is missing (ENOENT)", async () => {
    const binDir = await mkdtemp(join(tmpdir(), "cortex-fake-ocr-enoent-"));
    const originalPath = process.env.PATH;
    const renderLog = join(binDir, "pdftoppm.log");
    const realSpawn = nodeSpawn;
    let tesseractSpawns = 0;
    try {
      // Fake `pdftoppm` only: there is NO `tesseract` on PATH.
      const render = [
        "#!/bin/sh",
        `echo "render" >> "${renderLog}"`,
        "f=1",
        "l=10",
        "prefix=''",
        "while [ $# -gt 0 ]; do",
        '  case "$1" in',
        '    -f) f="$2"; shift 2 ;;',
        '    -l) l="$2"; shift 2 ;;',
        '    *) prefix="$1"; shift ;;',
        "  esac",
        "done",
        'end=$l',
        'if [ "$end" -gt 15 ]; then end=15; fi',
        "i=$f",
        'while [ $i -le $end ]; do printf "png" > "$prefix-$i.png"; i=$((i+1)); done',
        "exit 0",
      ].join("\n");
      await writeFile(join(binDir, "pdftoppm"), render);
      await chmod(join(binDir, "pdftoppm"), 0o755);

      process.env.PATH = binDir;
      mock.module("node:child_process", () => ({
        spawn: (command: string, args: string[], options: unknown) => {
          if (command === "tesseract") {
            tesseractSpawns += 1;
            const child = new EventEmitter() as EventEmitter & {
              stdout: EventEmitter;
              stdin: null;
              kill: () => boolean;
            };
            child.stdout = new EventEmitter();
            child.stdin = null;
            child.kill = () => true;
            queueMicrotask(() =>
              child.emit("error", Object.assign(new Error("spawn tesseract ENOENT"), { code: "ENOENT" })),
            );
            return child;
          }
          return realSpawn(command, args, options as Parameters<typeof realSpawn>[2]);
        },
      }));
      try {
        const text = await defaultPdfOcrRunner(singlePagePdf(SCANNED_STREAM), { timeoutMs: 30_000 });

        expect(text).toBeNull();
        expect(tesseractSpawns).toBe(1);
        // Returned before requesting a second render batch.
        expect((await readFile(renderLog, "utf8")).trim().split("\n").length).toBe(1);
      } finally {
        mock.restore();
      }
    } finally {
      if (originalPath === undefined) delete process.env.PATH;
      else process.env.PATH = originalPath;
      await rm(binDir, { recursive: true, force: true });
    }
  });
});

describe("thin pdftotext candidates", () => {
  test("never rescues glyph noise without a real word", async () => {
    // Real poppler on an Identity-H font without a ToUnicode CMap emits this
    // kind of 8-character approximation; it must not become Markdown.
    const parsed = await pdfToMarkdown(singlePagePdf(SHORT_CID_STREAM), "snippet.pdf", {
      pdfToTextRunner: async () => "a\na*\na›\na12",
    });

    expect(parsed.markdown).toBe("");
    expect(parsed.metadata.pdftotext).toBeUndefined();
    expect(parsed.metadata.noExtractableText).toBe(true);
    expect(parsed.metadata.errorCode).toBe("pdf.no_extractable_text");
  });

  test("still keeps a short candidate that holds a real word", async () => {
    const parsed = await pdfToMarkdown(singlePagePdf(SCANNED_STREAM), "kurz.pdf", {
      pdfToTextRunner: async () => "Kurz.",
    });

    expect(parsed.markdown).toContain("Kurz.");
    expect(parsed.metadata.pdftotext).toBe(true);
  });
});
