import { afterEach, describe, expect, test } from "bun:test";
import { deflateRawSync } from "node:zlib";

import {
  csvToMarkdown,
  decodeHtmlEntities,
  docxToMarkdown,
  epubToMarkdown,
  extractTextFromContentStream,
  htmlToMarkdown,
  inspectArchive,
  parseDelimited,
  parseDocument,
  parseYaml,
  pptxToMarkdown,
  yamlToMarkdown,
} from "../src/index.ts";

const encoder = new TextEncoder();
const decode = (value: string | Uint8Array): string =>
  typeof value === "string" ? value : new TextDecoder().decode(value);

const originalFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = originalFetch;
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
    const parsed = await parseDocument(pdfFixture(PDF_TEXT), "report.pdf");
    expect(parsed.format).toBe("pdf");
    expect(parsed.title).toContain("Cortex Quartalsbericht");
    expect(parsed.markdown).toContain("Umsatz steigt um 12 Prozent.");
    expect(parsed.metadata.pages).toBe(1);
    expect(parsed.warnings.some((warning) => warning.includes("scanned"))).toBe(false);
  });

  test("inflates FlateDecode content streams", async () => {
    const parsed = await parseDocument(pdfFixture(PDF_TEXT, true), "compressed.pdf");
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
    });
    expect(calls).toBe(1);
    expect(parsed.markdown).toContain("OCR-Text aus Docling");
    expect(parsed.metadata.docling).toBe(true);
    expect(parsed.metadata.scanned).toBe(true);
  });

  test("warns when a scanned PDF has no Docling configured", async () => {
    const parsed = await parseDocument(pdfFixture("BT /F1 12 Tf ET"), "scan.pdf");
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
