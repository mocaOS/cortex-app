import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { deflateRawSync } from "node:zlib";

import {
  csvToMarkdown,
  DEFAULT_MAX_BYTES,
  decodeHtmlEntities,
  docxToMarkdown,
  epubToMarkdown,
  extractTextFromContentStream,
  htmlToMarkdown,
  inspectArchive,
  looksLikeBinary,
  parseDelimited,
  parseDocument,
  parseYaml,
  PayloadTooLargeError,
  pptxToMarkdown,
  SUPPORTED_DOCUMENT_EXTENSIONS,
  SUPPORTED_IMAGE_EXTENSIONS,
  SUPPORTED_TEXT_AND_DOCUMENT_EXTENSIONS,
  UnsupportedFormatError,
  yamlToMarkdown,
} from "../src/index.ts";

const encoder = new TextEncoder();
const decode = (value: string | Uint8Array): string =>
  typeof value === "string" ? value : new TextDecoder().decode(value);

const originalFetch = globalThis.fetch;
const originalDoclingUrl = process.env.DOCLING_SERVICE_URL;
const originalOcrModel = process.env.CORTEX_OCR_MODEL;

beforeEach(() => {
  delete process.env.DOCLING_SERVICE_URL;
  delete process.env.CORTEX_OCR_MODEL;
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  if (originalDoclingUrl !== undefined) process.env.DOCLING_SERVICE_URL = originalDoclingUrl;
  else delete process.env.DOCLING_SERVICE_URL;
  if (originalOcrModel !== undefined) process.env.CORTEX_OCR_MODEL = originalOcrModel;
  else delete process.env.CORTEX_OCR_MODEL;
});

// ---------------------------------------------------------------------------
// In-memory ZIP fixture builder (deflate) — no external archives, no network.
// ---------------------------------------------------------------------------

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

function crc32(bytes: Buffer): number {
  let crc = 0xffffffff;
  for (const byte of bytes) {
    crc = ((CRC_TABLE[(crc ^ byte) & 0xff] as number) ^ (crc >>> 8)) >>> 0;
  }
  return (crc ^ 0xffffffff) >>> 0;
}

interface ZipFixtureFile {
  name: string;
  content: string | Uint8Array;
}

function buildZip(files: ZipFixtureFile[]): Uint8Array {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const file of files) {
    const name = Buffer.from(file.name, "utf8");
    const data = Buffer.from(typeof file.content === "string" ? encoder.encode(file.content) : file.content);
    const compressed = deflateRawSync(data);
    const crc = crc32(data);

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6);
    local.writeUInt16LE(8, 8);
    local.writeUInt16LE(0, 10);
    local.writeUInt16LE(0, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(compressed.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(name.length, 26);
    local.writeUInt16LE(0, 28);
    locals.push(local, name, compressed);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(8, 10);
    central.writeUInt16LE(0, 12);
    central.writeUInt16LE(0, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(compressed.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt16LE(0, 34);
    central.writeUInt16LE(0, 36);
    central.writeUInt32LE(0, 38);
    central.writeUInt32LE(offset, 42);
    centrals.push(central, name);

    offset += local.length + name.length + compressed.length;
  }
  const centralBytes = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(files.length, 8);
  eocd.writeUInt16LE(files.length, 10);
  eocd.writeUInt32LE(centralBytes.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);
  return Buffer.concat([...locals, centralBytes, eocd]);
}

function docxFixture(): Uint8Array {
  const documentXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:body>
    <w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>Quartalsbericht</w:t></w:r></w:p>
    <w:p><w:r><w:t>Umsatz &amp; Marge</w:t></w:r></w:p>
    <w:p><w:pPr><w:numPr><w:ilvl w:val="0"/></w:numPr></w:pPr><w:r><w:t>Punkt eins</w:t></w:r></w:p>
    <w:p><w:pPr><w:pStyle w:val="Heading2"/></w:pPr><w:r><w:t>Detail</w:t></w:r></w:p>
    <w:tbl>
      <w:tr><w:tc><w:p><w:r><w:t>Monat</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>Umsatz</w:t></w:r></w:p></w:tc></w:tr>
      <w:tr><w:tc><w:p><w:r><w:t>Januar</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>120</w:t></w:r></w:p></w:tc></w:tr>
    </w:tbl>
  </w:body>
</w:document>`;
  const coreXml = `<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>Quartalsbericht</dc:title></cp:coreProperties>`;
  return buildZip([
    { name: "docProps/core.xml", content: coreXml },
    { name: "word/document.xml", content: documentXml },
  ]);
}

function slideXml(title: string, bullets: string[]): string {
  const bulletParagraphs = bullets
    .map((bullet) => `<a:p><a:pPr><a:buChar char="•"/></a:pPr><a:r><a:t>${bullet}</a:t></a:r></a:p>`)
    .join("");
  return `<p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><p:cSld><p:spTree>
    <p:sp><p:nvSpPr><p:nvPr><p:ph type="title"/></p:nvPr></p:nvSpPr><p:txBody><a:p><a:r><a:t>${title}</a:t></a:r></a:p></p:txBody></p:sp>
    <p:sp><p:nvSpPr><p:nvPr/></p:nvSpPr><p:txBody>${bulletParagraphs}</p:txBody></p:sp>
  </p:spTree></p:cSld></p:sld>`;
}

function pptxFixture(): Uint8Array {
  return buildZip([
    // Deliberately out of order: the parser must sort by slide number.
    { name: "ppt/slides/slide2.xml", content: slideXml("Zweite Folie", ["Wachstum"]) },
    { name: "ppt/slides/slide1.xml", content: slideXml("Roadmap 2026", ["Ship v2", "Hire"]) },
  ]);
}

function epubFixture(): Uint8Array {
  const container = `<?xml version="1.0"?><container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>`;
  const opf = `<?xml version="1.0"?><package xmlns="http://www.idpf.org/2007/opf" version="3.0"><metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>Institutionelles Wissen</dc:title></metadata><manifest><item id="c1" href="chapter1.xhtml" media-type="application/xhtml+xml"/><item id="c2" href="chapter2.xhtml" media-type="application/xhtml+xml"/></manifest><spine><itemref idref="c2"/><itemref idref="c1"/></spine></package>`;
  const chapterOne = `<?xml version="1.0"?><html><head><title>Kapitel eins</title><style>p { color: red; }</style></head><body><h1>Kapitel eins</h1><p>Die Gr&ouml;&szlig;e des Wissens.</p></body></html>`;
  const chapterTwo = `<?xml version="1.0"?><html><body><h2>Kapitel zwei</h2><ul><li>Evidenz</li><li>Vertrauen</li></ul></body></html>`;
  return buildZip([
    { name: "mimetype", content: "application/epub+zip" },
    { name: "META-INF/container.xml", content: container },
    { name: "OEBPS/content.opf", content: opf },
    { name: "OEBPS/chapter1.xhtml", content: chapterOne },
    { name: "OEBPS/chapter2.xhtml", content: chapterTwo },
  ]);
}

const XLSX_HEADER = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>`;

/**
 * Minimal but real XLSX: workbook + relationship map + one worksheet. The
 * central directory carries `xl/workbook.xml`, which is what the router uses to
 * recognise a spreadsheet without any filename hint.
 */
function xlsxFixture(): Uint8Array {
  const coreXml = `<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>Budget 2026</dc:title></cp:coreProperties>`;
  const workbook = `${XLSX_HEADER}<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Budget" sheetId="1" r:id="rId1"/></sheets></workbook>`;
  const rels = `${XLSX_HEADER}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/></Relationships>`;
  const worksheet = `${XLSX_HEADER}<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>
    <row r="1"><c r="A1" t="inlineStr"><is><t>Monat</t></is></c><c r="B1" t="inlineStr"><is><t>Umsatz</t></is></c></row>
    <row r="2"><c r="A2" t="inlineStr"><is><t>Januar</t></is></c><c r="B2"><v>1200</v></c></row>
    <row r="3"><c r="A3" t="inlineStr"><is><t>Februar</t></is></c><c r="B3"><v>950</v></c></row>
  </sheetData></worksheet>`;
  return buildZip([
    { name: "docProps/core.xml", content: coreXml },
    { name: "xl/workbook.xml", content: workbook },
    { name: "xl/_rels/workbook.xml.rels", content: rels },
    { name: "xl/worksheets/sheet1.xml", content: worksheet },
  ]);
}

/** Attribute-heavy ERP form export: the facts live in the attributes. */
const FORM_CONFIG_XML = `<?xml version="1.0" encoding="UTF-8"?>
<FormConfig name="InvoiceForm" version="2.1">
  <Section key="header" label="Kopfbereich">
    <Field id="F01" name="InvoiceDate" type="date" required="true" label="Rechnungsdatum" />
    <Field id="F02" name="CustomerName" type="string" maxLength="80" />
  </Section>
</FormConfig>`;

async function captureError(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  return undefined;
}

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

// ---------------------------------------------------------------------------
// HTML
// ---------------------------------------------------------------------------

describe("html", () => {
  test("decodes entities including German umlauts", () => {
    expect(decodeHtmlEntities("Gr&ouml;&szlig;e &amp; &auml;&Auml;&uuml;&Uuml;&szlig; &#65;&#x42;")).toBe(
      "Größe & äÄüÜß AB",
    );
  });

  test("strips chrome and converts structure to GFM", () => {
    const html = `<!DOCTYPE html><html><head><title>Fallback</title><script>alert("x")</script><style>body{}</style></head>
      <body>
        <nav>Menü</nav>
        <h1>M&uuml;ller &amp; S&ouml;hne</h1>
        <p>Ein <strong>wichtiger</strong> Absatz mit <a href="https://example.com/docs">Doku</a>.</p>
        <ul><li>Alpha</li><li>Beta</li></ul>
        <pre><code class="language-ts">const x = 1;</code></pre>
        <table><thead><tr><th>Name</th><th>Wert</th></tr></thead>
          <tbody><tr><td>Gr&ouml;&szlig;e</td><td>42</td></tr></tbody></table>
        <footer>Impressum</footer>
      </body></html>`;
    const result = htmlToMarkdown(html);
    expect(result.title).toBe("Müller & Söhne");
    expect(result.markdown).toContain("# Müller & Söhne");
    expect(result.markdown).toContain("**wichtiger**");
    expect(result.markdown).toContain("[Doku](https://example.com/docs)");
    expect(result.markdown).toContain("- Alpha\n- Beta");
    expect(result.markdown).toContain("```ts\nconst x = 1;\n```");
    expect(result.markdown).toContain("| Name | Wert |");
    expect(result.markdown).toContain("| Größe | 42 |");
    expect(result.markdown).not.toContain("alert");
    expect(result.markdown).not.toContain("Menü");
    expect(result.markdown).not.toContain("Impressum");
    expect(result.markdown).not.toContain("body{}");
  });

  test("parses via the router", async () => {
    const parsed = await parseDocument("<h2>Notiz</h2><p>Inhalt</p>", "note.html");
    expect(parsed.format).toBe("html");
    expect(parsed.title).toBe("Notiz");
  });
});

// ---------------------------------------------------------------------------
// CSV / TSV
// ---------------------------------------------------------------------------

describe("csv", () => {
  test("handles RFC-4180 quoting, escaped quotes and embedded newlines", () => {
    const csv =
      'name,description,price\n"Widget, klein","Sagt ""Hallo""\nzweite Zeile",9.99\nNormal,plain,1.00\n';
    const rows = parseDelimited(csv);
    expect(rows).toHaveLength(3);
    expect(rows[1]).toEqual(["Widget, klein", 'Sagt "Hallo"\nzweite Zeile', "9.99"]);
    const result = csvToMarkdown(csv);
    expect(result.markdown).toContain("| name | description | price |");
    expect(result.markdown).toContain("| Widget, klein |");
    expect(result.markdown).toContain('Sagt "Hallo"<br>zweite Zeile');
    expect(result.rows).toBe(2);
  });

  test("chunks large tables with repeated headers", () => {
    const csv = ["id,value", ...Array.from({ length: 5 }, (_, index) => `${index},v${index}`)].join("\n");
    const result = csvToMarkdown(csv, { maxRowsPerTable: 2 });
    expect(result.tables).toBe(3);
    expect(result.markdown.match(/\| id \| value \|/g)).toHaveLength(3);
  });

  test("parses TSV through the router", async () => {
    const parsed = await parseDocument("a\tb\n1\t2\n", "data.tsv");
    expect(parsed.format).toBe("tsv");
    expect(parsed.markdown).toContain("| a | b |");
    expect(parsed.markdown).toContain("| 1 | 2 |");
  });
});

// ---------------------------------------------------------------------------
// Office Open XML + EPUB
// ---------------------------------------------------------------------------

describe("office", () => {
  test("extracts DOCX headings, lists and tables", async () => {
    const direct = docxToMarkdown(docxFixture());
    expect(direct.title).toBe("Quartalsbericht");
    expect(direct.markdown).toContain("# Quartalsbericht");
    expect(direct.markdown).toContain("Umsatz & Marge");
    expect(direct.markdown).toContain("- Punkt eins");
    expect(direct.markdown).toContain("## Detail");
    expect(direct.markdown).toContain("| Monat | Umsatz |");
    expect(direct.markdown).toContain("| Januar | 120 |");

    const parsed = await parseDocument(docxFixture(), "report.docx");
    expect(parsed.format).toBe("docx");
    expect(parsed.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(parsed.byteLength).toBeGreaterThan(0);
  });

  test("extracts PPTX slides in numeric order", async () => {
    const result = pptxToMarkdown(pptxFixture());
    expect(result.markdown).toContain("## Slide 1: Roadmap 2026");
    expect(result.markdown).toContain("- Ship v2");
    const first = result.markdown.indexOf("Roadmap 2026");
    const second = result.markdown.indexOf("Zweite Folie");
    expect(first).toBeGreaterThan(-1);
    expect(second).toBeGreaterThan(first);

    const parsed = await parseDocument(pptxFixture(), "deck.pptx");
    expect(parsed.format).toBe("pptx");
    expect(parsed.metadata.slides).toBe(2);
  });

  test("follows the EPUB spine and converts XHTML", async () => {
    const result = epubToMarkdown(epubFixture());
    expect(result.title).toBe("Institutionelles Wissen");
    expect(result.markdown).toContain("# Institutionelles Wissen");
    expect(result.markdown).toContain("## Kapitel zwei");
    expect(result.markdown).toContain("Die Größe des Wissens.");
    // Spine puts chapter2 before chapter1.
    expect(result.markdown.indexOf("Kapitel zwei")).toBeLessThan(result.markdown.indexOf("Kapitel eins"));
    expect(result.markdown).toContain("- Evidenz");

    const parsed = await parseDocument(epubFixture(), "book.epub");
    expect(parsed.format).toBe("epub");
    expect(parsed.metadata.chapters).toBe(2);
  });

  test("detects ZIP-based formats by magic bytes without an extension", async () => {
    const parsed = await parseDocument(docxFixture(), "upload.bin");
    expect(parsed.format).toBe("docx");
    expect(parsed.markdown).toContain("# Quartalsbericht");
  });

  test("guards against ZIP bombs and path traversal", () => {
    const archive = buildZip([
      { name: "small.txt", content: "hello world" },
      { name: "../escape.txt", content: "evil" },
    ]);
    const strict = inspectArchive(archive, { maxZipEntryBytes: 4 });
    expect(strict.entries).not.toContain("small.txt");
    expect(strict.warnings.length).toBeGreaterThan(0);
    expect(strict.entries.some((name) => name.includes("escape"))).toBe(false);
    expect(strict.warnings.some((warning) => warning.includes("unsafe"))).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// PDF
// ---------------------------------------------------------------------------

describe("pdf", () => {
  test("extracts text operators from an uncompressed content stream", () => {
    expect(extractTextFromContentStream(PDF_TEXT)).toContain("Cortex Quartalsbericht");
    expect(extractTextFromContentStream(PDF_TEXT)).toContain("Umsatz steigt um 12 Prozent.");
  });

  test("extracts a plain text PDF through the router", async () => {
    const parsed = await parseDocument(pdfFixture(PDF_TEXT), "report.pdf", {
      allowLocalPdfToText: false,
    });
    expect(parsed.format).toBe("pdf");
    expect(parsed.title).toContain("Cortex Quartalsbericht");
    expect(parsed.markdown).toContain("Umsatz steigt um 12 Prozent.");
    expect(parsed.metadata.pages).toBe(1);
    expect(parsed.warnings.some((warning) => warning.includes("scanned"))).toBe(false);
  });

  test("inflates FlateDecode content streams", async () => {
    const parsed = await parseDocument(pdfFixture(PDF_TEXT, true), "compressed.pdf", {
      allowLocalPdfToText: false,
    });
    expect(parsed.markdown).toContain("Cortex Quartalsbericht");
    expect(parsed.markdown).toContain("Umsatz steigt um 12 Prozent.");
  });

  test("falls back to a Docling sidecar for scanned PDFs", async () => {
    let calls = 0;
    globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
      calls += 1;
      expect(String(url)).toBe("http://docling.test/parse");
      expect(init?.method).toBe("POST");
      expect(init?.body).toBeInstanceOf(FormData);
      return new Response(
        JSON.stringify({ markdown: "# Gescannt\n\nOCR-Text aus Docling", title: "Gescannt" }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }) as unknown as typeof fetch;

    const scanned = pdfFixture("BT /F1 12 Tf ET");
    const parsed = await parseDocument(scanned, "scan.pdf", {
      doclingUrl: "http://docling.test/parse",
      doclingTimeoutMs: 5_000,
      allowLocalPdfToText: false,
    });
    expect(calls).toBe(1);
    expect(parsed.markdown).toContain("OCR-Text aus Docling");
    expect(parsed.metadata.docling).toBe(true);
    expect(parsed.metadata.scanned).toBe(true);
  });

  test("warns when a scanned PDF has no Docling configured", async () => {
    const parsed = await parseDocument(pdfFixture("BT /F1 12 Tf ET"), "scan.pdf", {
      allowLocalPdfToText: false,
    });
    expect(parsed.warnings.some((warning) => warning.includes("DOCLING_SERVICE_URL"))).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// JSON / JSONL / YAML
// ---------------------------------------------------------------------------

describe("structured data", () => {
  test("converts JSON into searchable sections", async () => {
    const source = JSON.stringify({
      title: "Cortex",
      version: 2,
      tags: ["graph", "evidence"],
      owner: { name: "Platform", team: "Core" },
    });
    const parsed = await parseDocument(source, "config.json");
    expect(parsed.title).toBe("Cortex");
    expect(parsed.markdown).toContain("# Cortex");
    expect(parsed.markdown).toContain("- **version**: 2");
    expect(parsed.markdown).toContain("- **tags**: graph, evidence");
    expect(parsed.markdown).toContain("## owner");
    expect(parsed.markdown).toContain("- **team**: Core");
  });

  test("converts JSONL records into sections and skips bad lines", async () => {
    const source = '{"id":1,"name":"Alpha"}\nnot json\n{"id":2,"name":"Beta"}\n';
    const parsed = await parseDocument(source, "events.jsonl");
    expect(parsed.markdown).toContain("## Record 1");
    expect(parsed.markdown).toContain("- **name**: Beta");
    expect(parsed.warnings).toHaveLength(1);
    expect(parsed.metadata.records).toBe(2);
  });

  test("parses YAML block maps, sequences and inline values", () => {
    const value = parseYaml("a: 1\nb: [x, y]\nc:\n  - z\n  - w\nd:\n  nested: true\n");
    expect(value).toEqual({ a: 1, b: ["x", "y"], c: ["z", "w"], d: { nested: true } });
  });

  test("renders an OpenAPI YAML document with path headings", async () => {
    const source = `openapi: 3.1.0
info:
  title: Cortex API
  version: 1.0.0
paths:
  /users:
    get:
      summary: List users
      responses:
        "200":
          description: OK
`;
    const direct = yamlToMarkdown(source, "openapi.yaml");
    expect(direct.title).toBe("Cortex API");
    expect(direct.metadata.openapi).toBe(true);
    expect(direct.metadata.paths).toBe(1);
    expect(direct.markdown).toContain("### /users");
    expect(direct.markdown).toContain("List users");

    const parsed = await parseDocument(source, "openapi.yaml");
    expect(parsed.format).toBe("yaml");
    expect(parsed.markdown).toContain("- **openapi**: 3.1.0");
  });

  test("reports invalid JSON without throwing", async () => {
    const parsed = await parseDocument("{not json", "broken.json");
    expect(parsed.warnings.some((warning) => warning.includes("Invalid JSON"))).toBe(true);
    expect(parsed.markdown).toContain("```");
  });
});

// ---------------------------------------------------------------------------
// Router concerns: limits, hashing, passthrough
// ---------------------------------------------------------------------------

describe("router", () => {
  test("hashes original bytes and preserves markdown", async () => {
    const source = "# Titel\n\nEin Absatz.";
    const parsed = await parseDocument(source, "note.md");
    expect(parsed.format).toBe("markdown");
    expect(parsed.title).toBe("Titel");
    expect(parsed.markdown).toBe(source);
    expect(parsed.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(parsed.byteLength).toBe(encoder.encode(source).length);
  });

  test("cuts oversized input and warns", async () => {
    const parsed = await parseDocument("x".repeat(100), "big.txt", { maxBytes: 10 });
    expect(parsed.byteLength).toBe(100);
    expect(parsed.warnings.some((warning) => warning.includes("truncated"))).toBe(true);
  });

  test("hashes strings and bytes identically", async () => {
    const source = "same content";
    const fromString = await parseDocument(source, "a.txt");
    const fromBytes = await parseDocument(encoder.encode(source), "a.txt");
    expect(fromString.sha256).toBe(fromBytes.sha256);
  });

  test("detects PDF by magic bytes without an extension", async () => {
    const parsed = await parseDocument(pdfFixture(PDF_TEXT), "upload");
    expect(parsed.format).toBe("pdf");
  });

  test("decode helper keeps binary and text fixtures interchangeable", () => {
    expect(decode("abc")).toBe("abc");
    expect(decode(encoder.encode("äöü"))).toBe("äöü");
  });
});

// ---------------------------------------------------------------------------
// Router — XLSX, XML, binary refusal and clean binary oversize rejection
// ---------------------------------------------------------------------------

describe("router — xlsx and xml routing", () => {
  test("parses an XLSX workbook into per-sheet GFM tables", async () => {
    const parsed = await parseDocument(xlsxFixture(), "budget.xlsx");
    expect(parsed.format).toBe("xlsx");
    expect(parsed.title).toBe("Budget 2026");
    expect(parsed.markdown).toContain("## Budget");
    expect(parsed.markdown).toContain("| Monat | Umsatz |");
    expect(parsed.markdown).toContain("| Januar | 1200 |");
    expect(parsed.metadata.sheets).toBe(1);
  });

  test("detects a spreadsheet from the ZIP central directory without an extension", async () => {
    const parsed = await parseDocument(xlsxFixture(), "upload.bin");
    expect(parsed.format).toBe("xlsx");
    expect(parsed.markdown).toContain("| Februar | 950 |");
  });

  test("routes .xml to the XML parser and keeps attributes verbatim", async () => {
    const parsed = await parseDocument(FORM_CONFIG_XML, "form-config.xml");
    expect(parsed.format).toBe("xml");
    expect(parsed.title).toBe("FormConfig: InvoiceForm");
    // The HTML parser would strip every tag and attribute; XML keeps them.
    expect(parsed.markdown).toContain("**Field**");
    expect(parsed.markdown).toContain('id="F01"');
    expect(parsed.markdown).toContain('required="true"');
    expect(parsed.markdown).toContain('maxLength="80"');
    expect(parsed.metadata.rootTag).toBe("FormConfig");
    expect(parsed.metadata.attributes).toBeGreaterThan(5);
  });

  test("routes extensionless XML with a prolog to the XML parser", async () => {
    const parsed = await parseDocument(FORM_CONFIG_XML, "config");
    expect(parsed.format).toBe("xml");
    expect(parsed.markdown).toContain('label="Rechnungsdatum"');
  });

  test("still routes HTML without an extension to the HTML parser", async () => {
    const html = "<!doctype html><html><head><title>Handbuch</title></head><body><h1>Handbuch</h1><p>Text</p></body></html>";
    expect((await parseDocument(html, "handbook")).format).toBe("html");
    expect((await parseDocument("<html><body><p>hi</p></body></html>", "page")).format).toBe("html");
  });
});

describe("router — binary refusal", () => {
  test("refuses a plain ZIP archive instead of decoding it as text", async () => {
    const archive = buildZip([{ name: "a.txt", content: "hi" }]);
    const error = await captureError(parseDocument(archive, "archive.zip"));
    expect(error).toBeInstanceOf(UnsupportedFormatError);
    expect((error as UnsupportedFormatError).code).toBe("unsupported_format");
    expect((error as UnsupportedFormatError).filename).toBe("archive.zip");
    expect((error as Error).message).toContain("archive.zip");
    expect((error as Error).message).toContain("ZIP");
  });

  test("refuses a legacy binary .doc (OLE2) instead of returning garbage", async () => {
    const ole2 = new Uint8Array(2048);
    ole2.set([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1], 0);
    const error = await captureError(parseDocument(ole2, "legacy-report.doc"));
    expect(error).toBeInstanceOf(UnsupportedFormatError);
    expect((error as Error).message).toContain("legacy-report.doc");
    expect((error as UnsupportedFormatError).reason).toContain("Office");
  });

  test("refuses NUL-heavy binary data instead of returning garbage text", async () => {
    const binary = new Uint8Array(4096);
    for (let index = 0; index < binary.length; index += 4) binary[index] = 0x07;
    const error = await captureError(parseDocument(binary, "payload.bin"));
    expect(error).toBeInstanceOf(UnsupportedFormatError);
    expect((error as UnsupportedFormatError).code).toBe("unsupported_format");
  });

  test("keeps valid UTF-8 text (umlauts, CJK, emoji) as text", async () => {
    expect(looksLikeBinary(encoder.encode("Größe: 100 MB — äöü ß 漢字 🚀"))).toBe(false);
    const parsed = await parseDocument("Größe 100 MB — 漢字", "note.txt");
    expect(parsed.format).toBe("text");
    expect(parsed.markdown).toContain("Größe 100 MB — 漢字");
  });

  test("refuses a binary blob misnamed .md instead of ingesting PK garbage", async () => {
    const archive = buildZip([{ name: "a.txt", content: "hi" }]);
    const error = await captureError(parseDocument(archive, "misnamed.md"));
    expect(error).toBeInstanceOf(UnsupportedFormatError);
    expect((error as UnsupportedFormatError).code).toBe("unsupported_format");
    expect((error as Error).message).toContain("misnamed.md");
    expect((error as Error).message).not.toContain("PK");
  });

  test("classifies known binary signatures without any parser hint", () => {
    expect(looksLikeBinary(new Uint8Array([0x1f, 0x8b, 0x08, 0x00]))).toBe(true);
    expect(looksLikeBinary(new Uint8Array([0x37, 0x7a, 0xbc, 0xaf, 0x27, 0x1c]))).toBe(true);
    expect(looksLikeBinary(new Uint8Array([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00]))).toBe(true);
    expect(looksLikeBinary(buildZip([{ name: "a.txt", content: "hi" }]))).toBe(true);
    expect(looksLikeBinary(docxFixture())).toBe(true);
    expect(looksLikeBinary(new Uint8Array(0))).toBe(false);
  });
});

describe("router — clean oversize handling", () => {
  test("refuses an oversized DOCX instead of corrupting the archive", async () => {
    const docx = docxFixture();
    const error = await captureError(parseDocument(docx, "report.docx", { maxBytes: 100 }));
    expect(error).toBeInstanceOf(PayloadTooLargeError);
    const tooLarge = error as PayloadTooLargeError;
    expect(tooLarge.code).toBe("payload_too_large");
    expect(tooLarge.maxBytes).toBe(100);
    expect(tooLarge.actualBytes).toBe(docx.byteLength);
    expect(tooLarge.format).toBe("docx");
    expect((error as Error).message).toContain("report.docx");
  });

  test("refuses an oversized PDF instead of slicing off its xref trailer", async () => {
    const pdf = pdfFixture(PDF_TEXT);
    const error = await captureError(parseDocument(pdf, "report.pdf", { maxBytes: 100 }));
    expect(error).toBeInstanceOf(PayloadTooLargeError);
    expect((error as PayloadTooLargeError).format).toBe("pdf");
  });

  test("keeps truncate-with-warning for text formats", async () => {
    const parsed = await parseDocument("x".repeat(100), "big.txt", { maxBytes: 10 });
    expect(parsed.warnings.some((warning) => warning.includes("truncated"))).toBe(true);
    expect(parsed.byteLength).toBe(100);
  });

  test("exports one authoritative default ceiling of 100 MB", () => {
    expect(DEFAULT_MAX_BYTES).toBe(100_000_000);
  });
});

describe("router — multi-byte UTF-8 across the 8 KiB sample boundary", () => {
  // 8 KiB is not a multiple of 3, so the sample prefix ends *inside* a 2-, 3-
  // or 4-byte sequence for most real corpora. A one-shot fatal decode used to
  // misclassify these valid files as binary; streaming validation must not.
  const fixtures: Array<{ label: string; text: string }> = [
    { label: "Japanese", text: "漢字の文章です。".repeat(900) },
    { label: "Thai", text: "ภาษาไทยทดสอบ".repeat(700) },
    { label: "emoji at offset 1", text: "a" + "🚀".repeat(4000) },
    { label: "dense German umlauts at offset 1", text: "x" + "äöü".repeat(4000) },
  ];

  for (const fixture of fixtures) {
    test(`${fixture.label} text longer than 8 KiB stays text`, async () => {
      const bytes = encoder.encode(fixture.text);
      expect(bytes.byteLength).toBeGreaterThan(8 * 1024);
      expect(looksLikeBinary(bytes)).toBe(false);
      const parsed = await parseDocument(bytes, "notiz.txt");
      expect(parsed.format).toBe("text");
      expect(parsed.markdown).toBe(fixture.text);
    });
  }

  test("every byte alignment of a 3-byte script stays text", async () => {
    for (const prefix of ["", "a", "ab", "abc"]) {
      const text = `${prefix}${"漢字の文章です。".repeat(900)}`;
      const bytes = encoder.encode(text);
      expect(bytes.byteLength).toBeGreaterThan(8 * 1024);
      expect(looksLikeBinary(bytes)).toBe(false);
      const parsed = await parseDocument(bytes, "notiz.txt");
      expect(parsed.format).toBe("text");
      expect(parsed.markdown).toBe(text);
    }
  });
});

describe("router — cancellation", () => {
  test("rejects with an AbortError when the caller aborts", async () => {
    const controller = new AbortController();
    controller.abort();
    const error = await captureError(parseDocument(docxFixture(), "report.docx", { signal: controller.signal }));
    expect((error as Error).name).toBe("AbortError");
    expect(error).not.toBeInstanceOf(UnsupportedFormatError);
    expect(error).not.toBeInstanceOf(PayloadTooLargeError);
  });
});

describe("router — authoritative extension lists", () => {
  test("SUPPORTED_DOCUMENT_EXTENSIONS covers every routed format", () => {
    for (const extension of ["xlsx", "xml", "docx", "pptx", "epub", "pdf", "csv", "html", "png"]) {
      expect(SUPPORTED_DOCUMENT_EXTENSIONS).toContain(extension);
    }
    expect(SUPPORTED_DOCUMENT_EXTENSIONS).toEqual([...SUPPORTED_DOCUMENT_EXTENSIONS].sort());
  });

  test("SUPPORTED_TEXT_AND_DOCUMENT_EXTENSIONS excludes rasters only", () => {
    expect(SUPPORTED_IMAGE_EXTENSIONS).toEqual(["gif", "jpeg", "jpg", "png", "webp"]);
    expect(SUPPORTED_TEXT_AND_DOCUMENT_EXTENSIONS).toContain("xlsx");
    expect(SUPPORTED_TEXT_AND_DOCUMENT_EXTENSIONS).toContain("xml");
    for (const image of SUPPORTED_IMAGE_EXTENSIONS) {
      expect(SUPPORTED_TEXT_AND_DOCUMENT_EXTENSIONS).not.toContain(image);
    }
    expect(SUPPORTED_TEXT_AND_DOCUMENT_EXTENSIONS.length).toBe(
      SUPPORTED_DOCUMENT_EXTENSIONS.length - SUPPORTED_IMAGE_EXTENSIONS.length,
    );
  });
});
