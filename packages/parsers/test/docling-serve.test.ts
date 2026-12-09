import { afterEach, describe, expect, test } from "bun:test";
import { deflateRawSync } from "node:zlib";

import { looksGarbledPdfText, parseDocument } from "../src/index.ts";

const originalFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = originalFetch;
});

/** Minimal single-page PDF fixture with an uncompressed content stream. */
function pdfFixture(stream: string, flate = false): Uint8Array {
  const payload = flate ? deflateRawSync(Buffer.from(stream, "latin1")) : Buffer.from(stream, "latin1");
  const filter = flate ? "/Filter /FlateDecode " : "";
  const head = Buffer.from(
    `%PDF-1.4\n1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj\n2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj\n3 0 obj << /Type /Page /Parent 2 0 R /Contents 4 0 R >> endobj\n4 0 obj << /Length ${payload.length} ${filter}>>\nstream\n`,
    "latin1",
  );
  const tail = Buffer.from("\nendstream\nendobj\ntrailer << /Root 1 0 R >>\n%%EOF\n", "latin1");
  return new Uint8Array(Buffer.concat([head, payload, tail]));
}

const PDF_TEXT = "BT /F1 12 Tf 72 720 Td (Cortex Quartalsbericht) Tj 0 -18 Td (Umsatz steigt um 12 Prozent.) Tj ET";

// CID-encoded fonts without ToUnicode CMaps yield glyph-index gibberish like
// this: long enough to pass a length gate, but almost no real letters.
const GARBLED_TEXT = "&#.$-+&.$#-+%'&!.$%&.$#+!&#.$-+&.$#-+%'&!.$%&.$#+!";

const OFFICIAL_RESPONSE = {
  document: { md_content: "# Artnet Report\n\nColborn Bell founded MOCA." },
  status: "success",
};

describe("docling-serve", () => {
  test("uses official docling-serve first even when JS extraction is long but garbled", async () => {
    const calls: string[] = [];
    const forms: FormData[] = [];
    globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
      calls.push(String(url));
      if (init?.body instanceof FormData) forms.push(init.body);
      return new Response(JSON.stringify(OFFICIAL_RESPONSE), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as unknown as typeof fetch;

    const bytes = pdfFixture(`BT /F1 12 Tf 72 720 Td (${GARBLED_TEXT}) Tj ET`);
    expect(looksGarbledPdfText(GARBLED_TEXT)).toBe(true);

    const parsed = await parseDocument(bytes, "artnet.pdf", {
      doclingUrl: "http://docling:5001/v1/convert/file",
      doclingTimeoutMs: 5_000,
    });

    expect(calls).toEqual(["http://docling:5001/v1/convert/file"]);
    const form = forms[0];
    expect(form).toBeInstanceOf(FormData);
    expect(form?.has("files")).toBe(true);
    expect(form?.has("file")).toBe(false);
    expect(form?.get("to_formats")).toBe("md");
    expect(parsed.markdown).toContain("Colborn Bell founded MOCA.");
    expect(parsed.metadata.docling).toBe(true);
    expect(parsed.warnings.some((warning) => warning.includes("garbled"))).toBe(false);
  });

  test("auto-targets /v1/convert/file for a bare origin", async () => {
    const calls: string[] = [];
    let sawFilesField = false;
    globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
      calls.push(String(url));
      sawFilesField = init?.body instanceof FormData && init.body.has("files");
      return new Response(JSON.stringify(OFFICIAL_RESPONSE), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as unknown as typeof fetch;

    const parsed = await parseDocument(pdfFixture(PDF_TEXT), "report.pdf", {
      doclingUrl: "http://docling:5001",
      doclingTimeoutMs: 5_000,
    });

    expect(calls).toEqual(["http://docling:5001/v1/convert/file"]);
    expect(sawFilesField).toBe(true);
    expect(parsed.markdown).toContain("Colborn Bell founded MOCA.");
    expect(parsed.metadata.docling).toBe(true);
  });

  test("falls back to JS extraction with a warning when Docling fails", async () => {
    globalThis.fetch = (async () => new Response("boom", { status: 500 })) as unknown as typeof fetch;

    const parsed = await parseDocument(pdfFixture(PDF_TEXT), "report.pdf", {
      doclingUrl: "http://docling:5001/v1/convert/file",
      doclingTimeoutMs: 5_000,
    });

    expect(parsed.markdown).toContain("Cortex Quartalsbericht");
    expect(parsed.markdown).toContain("Umsatz steigt um 12 Prozent.");
    expect(parsed.metadata.docling).toBe(false);
    expect(parsed.warnings.some((warning) => warning.includes("Docling sidecar returned HTTP 500"))).toBe(true);
  });

  test("keeps custom sidecars on the exact configured URL with the file field", async () => {
    const calls: string[] = [];
    let sawFileField = false;
    globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
      calls.push(String(url));
      sawFileField = init?.body instanceof FormData && init.body.has("file");
      return new Response(JSON.stringify({ markdown: "# Gescannt\n\nOCR-Text aus Docling" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as unknown as typeof fetch;

    const parsed = await parseDocument(pdfFixture("BT /F1 12 Tf ET"), "scan.pdf", {
      doclingUrl: "http://docling.test/parse",
      doclingTimeoutMs: 5_000,
    });

    expect(calls).toEqual(["http://docling.test/parse"]);
    expect(sawFileField).toBe(true);
    expect(parsed.markdown).toContain("OCR-Text aus Docling");
    expect(parsed.metadata.docling).toBe(true);
  });

  test("warns about garbled JS text when no Docling is configured", async () => {
    const parsed = await parseDocument(pdfFixture(`BT /F1 12 Tf 72 720 Td (${GARBLED_TEXT}) Tj ET`), "garbled.pdf");
    expect(parsed.metadata.docling).toBe(false);
    expect(parsed.warnings.some((warning) => warning.includes("garbled"))).toBe(true);
  });
});
