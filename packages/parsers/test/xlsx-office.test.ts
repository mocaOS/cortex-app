import { describe, expect, test } from "bun:test";
import { deflateRawSync } from "node:zlib";

import { docxToMarkdown, listZipEntryNames, pptxToMarkdown, readZipArchive } from "../src/office.ts";
import { xlsxToMarkdown } from "../src/xlsx.ts";

const encoder = new TextEncoder();
const HUGE_MEDIA_BYTES = 131 * 1024 * 1024;
const MB = 1024 * 1024;

// ---------------------------------------------------------------------------
// In-memory ZIP fixture builder (deflate, ZIP64) — no external archives.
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

function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (const byte of bytes) {
    crc = ((CRC_TABLE[(crc ^ byte) & 0xff] as number) ^ (crc >>> 8)) >>> 0;
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function writeU64(buffer: Buffer, offset: number, value: number): void {
  buffer.writeUInt32LE(value % 0x1_0000_0000, offset);
  buffer.writeUInt32LE(Math.floor(value / 0x1_0000_0000), offset + 4);
}

interface ZipFixtureFile {
  name: string;
  content: string | Uint8Array;
  /** Store the payload uncompressed (method 0) instead of deflating it. */
  store?: boolean;
  /** Lie about the uncompressed size in both headers (ZIP-bomb forgery). */
  declaredUncompressedSize?: number;
  /** Saturate sizes/offset in the central directory and add a ZIP64 extra field. */
  zip64Extra?: boolean;
}

/**
 * Build a real ZIP archive. `zip64Directory` writes a ZIP64 EOCD record plus
 * locator and saturates the classic EOCD, the shape produced by archives that
 * exceed 4 GiB or 65 535 entries.
 */
function buildZip(files: ZipFixtureFile[], options: { zip64Directory?: boolean } = {}): Uint8Array {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const file of files) {
    const name = Buffer.from(file.name, "utf8");
    const data = Buffer.from(typeof file.content === "string" ? encoder.encode(file.content) : file.content);
    const method = file.store === true ? 0 : 8;
    const compressed = file.store === true ? data : Buffer.from(deflateRawSync(data));
    const declared = file.declaredUncompressedSize ?? data.length;
    const crc = crc32(data);

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(compressed.length, 18);
    local.writeUInt32LE(declared, 22);
    local.writeUInt16LE(name.length, 26);
    local.writeUInt16LE(0, 28);
    locals.push(local, name, compressed);

    let extra = Buffer.alloc(0);
    let centralCompressed = compressed.length;
    let centralUncompressed = declared;
    let centralLocalOffset = offset;
    if (file.zip64Extra === true) {
      extra = Buffer.alloc(28);
      extra.writeUInt16LE(0x0001, 0);
      extra.writeUInt16LE(24, 2);
      writeU64(extra, 4, declared);
      writeU64(extra, 12, compressed.length);
      writeU64(extra, 20, offset);
      centralCompressed = 0xffffffff;
      centralUncompressed = 0xffffffff;
      centralLocalOffset = 0xffffffff;
    }

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(centralCompressed, 20);
    central.writeUInt32LE(centralUncompressed, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt16LE(extra.length, 30);
    central.writeUInt32LE(centralLocalOffset, 42);
    centrals.push(central, name, extra);

    offset += local.length + name.length + compressed.length;
  }
  const centralBytes = Buffer.concat(centrals);
  const centralOffset = offset;

  if (options.zip64Directory === true) {
    const zip64 = Buffer.alloc(56);
    zip64.writeUInt32LE(0x06064b50, 0);
    writeU64(zip64, 4, 44);
    zip64.writeUInt16LE(45, 12);
    zip64.writeUInt16LE(45, 14);
    writeU64(zip64, 24, files.length);
    writeU64(zip64, 32, files.length);
    writeU64(zip64, 40, centralBytes.length);
    writeU64(zip64, 48, centralOffset);

    const locator = Buffer.alloc(20);
    locator.writeUInt32LE(0x07064b50, 0);
    writeU64(locator, 8, centralOffset + centralBytes.length);
    locator.writeUInt32LE(1, 16);

    const eocd = Buffer.alloc(22);
    eocd.writeUInt32LE(0x06054b50, 0);
    eocd.writeUInt16LE(0xffff, 8);
    eocd.writeUInt16LE(0xffff, 10);
    eocd.writeUInt32LE(centralBytes.length, 12);
    eocd.writeUInt32LE(0xffffffff, 16);
    return new Uint8Array(Buffer.concat([...locals, centralBytes, zip64, locator, eocd]));
  }

  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(files.length, 8);
  eocd.writeUInt16LE(files.length, 10);
  eocd.writeUInt32LE(centralBytes.length, 12);
  eocd.writeUInt32LE(centralOffset, 16);
  return new Uint8Array(Buffer.concat([...locals, centralBytes, eocd]));
}

// ---------------------------------------------------------------------------
// DOCX / PPTX fixtures
// ---------------------------------------------------------------------------

const DOCX_DOCUMENT = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:body>
    <w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>Riesenbericht</w:t></w:r></w:p>
    <w:p><w:r><w:t>Der Anhang ist gro&szlig;.</w:t></w:r></w:p>
  </w:body>
</w:document>`;

const DOCX_CORE = `<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>Riesenbericht</dc:title></cp:coreProperties>`;

function slideXml(title: string, bullets: string[]): string {
  const bulletParagraphs = bullets
    .map((bullet) => `<a:p><a:pPr><a:buChar char="•"/></a:pPr><a:r><a:t>${bullet}</a:t></a:r></a:p>`)
    .join("");
  return `<p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><p:cSld><p:spTree>
    <p:sp><p:nvSpPr><p:nvPr><p:ph type="title"/></p:nvPr></p:nvSpPr><p:txBody><a:p><a:r><a:t>${title}</a:t></a:r></a:p></p:txBody></p:sp>
    <p:sp><p:nvSpPr><p:nvPr/></p:nvSpPr><p:txBody>${bulletParagraphs}</p:txBody></p:sp>
  </p:spTree></p:cSld></p:sld>`;
}

// ---------------------------------------------------------------------------
// XLSX fixtures
// ---------------------------------------------------------------------------

const XML_HEADER = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>`;

function worksheet(rows: string): string {
  return `${XML_HEADER}<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>${rows}</sheetData></worksheet>`;
}

function workbook(
  sheets: Array<{ name: string; id: string }>,
  options: { date1904?: boolean } = {},
): string {
  const sheetTags = sheets.map((sheet) => `<sheet name="${sheet.name}" sheetId="1" r:id="${sheet.id}"/>`).join("");
  return `${XML_HEADER}<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><workbookPr date1904="${options.date1904 === true ? "1" : "0"}"/><sheets>${sheetTags}</sheets></workbook>`;
}

function workbookRels(targets: Array<{ id: string; target: string }>): string {
  const relationships = targets
    .map(
      (entry) =>
        `<Relationship Id="${entry.id}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="${entry.target}"/>`,
    )
    .join("");
  return `${XML_HEADER}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${relationships}</Relationships>`;
}

function sharedStringsXml(items: string[]): string {
  return `${XML_HEADER}<sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" count="${items.length}" uniqueCount="${items.length}">${items.join("")}</sst>`;
}

function xlsxFixtureFiles(parts: {
  workbook?: string;
  rels?: string;
  sharedStrings?: string;
  styles?: string;
  core?: string;
  sheets: Array<{ path: string; xml: string }>;
  extra?: ZipFixtureFile[];
}): ZipFixtureFile[] {
  const files: ZipFixtureFile[] = [];
  if (parts.workbook !== undefined) files.push({ name: "xl/workbook.xml", content: parts.workbook });
  if (parts.rels !== undefined) files.push({ name: "xl/_rels/workbook.xml.rels", content: parts.rels });
  if (parts.sharedStrings !== undefined) files.push({ name: "xl/sharedStrings.xml", content: parts.sharedStrings });
  if (parts.styles !== undefined) files.push({ name: "xl/styles.xml", content: parts.styles });
  if (parts.core !== undefined) files.push({ name: "docProps/core.xml", content: parts.core });
  for (const sheet of parts.sheets) files.push({ name: sheet.path, content: sheet.xml });
  files.push(...(parts.extra ?? []));
  return files;
}

const CORE_TITLE = `<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>Quartalsbericht</dc:title></cp:coreProperties>`;

const SHARED_STRINGS = sharedStringsXml([
  "<si><t>Monat</t></si>",
  "<si><t>Umsatz</t></si>",
  "<si><t>Wachstum</t></si>",
  "<si><t>Notiz</t></si>",
  "<si><t>Januar</t></si>",
  // Rich text: multiple runs, one with a bold property.
  '<si><r><rPr><b/></rPr><t>Fett</t></r><r><t xml:space="preserve"> und </t></r><r><t>Kursiv</t></r></si>',
  "<si><t>Umsatz &amp; Marge</t></si>",
  "<si><t>ID</t></si>",
  "<si><t>Beschreibung</t></si>",
  "<si><t>Anhang &amp; Notiz</t></si>",
]);

const STYLES = `${XML_HEADER}<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><numFmts count="2"><numFmt numFmtId="164" formatCode="DD.MM.YYYY"/><numFmt numFmtId="165" formatCode="0.00 &quot;EUR&quot;"/></numFmts><cellXfs count="4"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/><xf numFmtId="14" fontId="0" fillId="0" borderId="0" applyNumberFormat="1"/><xf numFmtId="164" fontId="0" fillId="0" borderId="0" applyNumberFormat="1"/><xf numFmtId="165" fontId="0" fillId="0" borderId="0" applyNumberFormat="1"/></cellXfs></styleSheet>`;

const SUMMARY_ROWS = `
<row r="1">
  <c r="A1" t="s"><v>0</v></c>
  <c r="B1" t="s"><v>1</v></c>
  <c r="C1" t="s"><v>2</v></c>
  <c r="D1" t="s"><v>3</v></c>
</row>
<row r="2">
  <c r="A2" t="s"><v>4</v></c>
  <c r="B2"><v>1200</v></c>
  <c r="C2"><v>0.5</v></c>
  <c r="D2" s="1"><v>45658</v></c>
</row>
<row r="3">
  <c r="A3" t="inlineStr"><is><t>Formel</t></is></c>
  <c r="B3"><f>B2*2</f><v>2400</v></c>
  <c r="C3"><f>SUM(B2:B3)</f></c>
</row>
<row r="4">
  <c r="A4" t="inlineStr"><is><t>Sparse</t></is></c>
  <c r="D4" t="inlineStr"><is><t>Spalte D</t></is></c>
</row>
<row r="5">
  <c r="A5" t="inlineStr"><is><t>Aktiv</t></is></c>
  <c r="B5" t="b"><v>1</v></c>
  <c r="C5" t="b"><v>0</v></c>
  <c r="D5" t="e"><v>#DIV/0!</v></c>
</row>
<row r="6">
  <c r="A6" t="inlineStr"><is><t>Beginn</t></is></c>
  <c r="B6" s="1"><v>45658.5</v></c>
  <c r="C6" s="2"><v>45657</v></c>
</row>
<row r="7">
  <c r="A7" t="inlineStr"><is><t>Reich</t></is></c>
  <c r="B7" t="s"><v>5</v></c>
</row>
<row r="8">
  <c r="A8" t="inlineStr"><is><t>Lauf</t></is></c>
  <c r="B8" t="inlineStr"><is><r><t>Inline</t></r><r><t> Fett</t></r></is></c>
</row>`;

const APPENDIX_ROWS = `
<row r="1"><c r="A1" t="s"><v>7</v></c><c r="B1" t="s"><v>8</v></c></row>
<row r="2"><c r="A2"><v>1</v></c><c r="B2" t="s"><v>9</v></c></row>`;

function summaryWorkbookFixture(): Uint8Array {
  return buildZip(
    xlsxFixtureFiles({
      workbook: workbook([
        { name: "Zusammenfassung", id: "rId1" },
        { name: "Leer", id: "rId2" },
        { name: "Anhang", id: "rId3" },
      ]),
      rels: workbookRels([
        { id: "rId1", target: "worksheets/sheet1.xml" },
        { id: "rId2", target: "worksheets/sheet2.xml" },
        // Absolute (rooted) target, which must be normalized like the others.
        { id: "rId3", target: "/xl/worksheets/sheet3.xml" },
      ]),
      sharedStrings: SHARED_STRINGS,
      styles: STYLES,
      core: CORE_TITLE,
      sheets: [
        // Deliberately out of order: the workbook's sheet order must win.
        { path: "xl/worksheets/sheet3.xml", xml: worksheet(APPENDIX_ROWS) },
        { path: "xl/worksheets/sheet1.xml", xml: worksheet(SUMMARY_ROWS) },
        { path: "xl/worksheets/sheet2.xml", xml: worksheet("<row r=\"1\"/>") },
      ],
      extra: [
        // Media/drawings must never be inflated by the XLSX parser.
        { name: "xl/media/image1.png", content: "not a real png" },
        { name: "xl/drawings/drawing1.xml", content: "<xdr:wsDr/>" },
        { name: "xl/theme/theme1.xml", content: "<a:theme/>" },
      ],
    }),
  );
}

function rowsFixture(rowCount: number): Uint8Array {
  const rows = [`<row r="1"><c r="A1" t="inlineStr"><is><t>id</t></is></c><c r="B1" t="inlineStr"><is><t>name</t></is></c></row>`];
  for (let index = 0; index < rowCount; index += 1) {
    rows.push(
      `<row r="${index + 2}"><c r="A${index + 2}"><v>${index + 1}</v></c><c r="B${index + 2}" t="inlineStr"><is><t>Wert ${index + 1}</t></is></c></row>`,
    );
  }
  return buildZip(
    xlsxFixtureFiles({
      workbook: workbook([{ name: "Liste", id: "rId1" }]),
      rels: workbookRels([{ id: "rId1", target: "worksheets/sheet1.xml" }]),
      sheets: [{ path: "xl/worksheets/sheet1.xml", xml: worksheet(rows.join("")) }],
    }),
  );
}

// ---------------------------------------------------------------------------
// DOCX / PPTX selective inflation
// ---------------------------------------------------------------------------

describe("office ZIP hardening", () => {
  test("docx skips media before word/document.xml even past the 128 MiB total ceiling", () => {
    const huge = Buffer.alloc(HUGE_MEDIA_BYTES);
    const archive = buildZip([
      // 131 MiB of zeros: tiny when deflated, but above every size ceiling.
      { name: "word/media/huge.bmp", content: huge },
      { name: "word/document.xml", content: DOCX_DOCUMENT },
      { name: "docProps/core.xml", content: DOCX_CORE },
    ]);

    const unfiltered = readZipArchive(archive);
    expect(unfiltered.warnings.some((warning) => warning.includes("word/media/huge.bmp"))).toBe(true);

    const result = docxToMarkdown(archive);
    expect(result.title).toBe("Riesenbericht");
    expect(result.markdown).toContain("# Riesenbericht");
    expect(result.markdown).toContain("Der Anhang ist groß.");
    expect(result.warnings).toEqual([]);
  }, 60_000);

  test("pptx skips media before the slides", () => {
    const archive = buildZip([
      { name: "ppt/media/video.bin", content: Buffer.alloc(96 * MB) },
      { name: "ppt/notesSlides/notesSlide1.xml", content: "<p:notes/>" },
      { name: "ppt/slides/slide2.xml", content: slideXml("Zweite Folie", ["Wachstum"]) },
      { name: "ppt/slides/slide1.xml", content: slideXml("Roadmap 2026", ["Ship v2", "Hire"]) },
    ]);

    expect(readZipArchive(archive).warnings.some((warning) => warning.includes("ppt/media/video.bin"))).toBe(true);

    const result = pptxToMarkdown(archive);
    expect(result.markdown).toContain("## Slide 1: Roadmap 2026");
    expect(result.markdown).toContain("## Slide 2: Zweite Folie");
    expect(result.markdown).toContain("- Ship v2");
    expect(result.warnings).toEqual([]);
    expect(result.metadata.slides).toBe(2);
  }, 60_000);

  test("a forged central-directory size cannot inflate past the entry ceiling", () => {
    const archive = buildZip([
      { name: "bomb.txt", content: Buffer.alloc(200_000, 0x41), declaredUncompressedSize: 10 },
      { name: "fine.txt", content: "ok" },
    ]);
    const result = readZipArchive(archive, { maxEntryBytes: 1024 });
    expect(result.entries.has("bomb.txt")).toBe(false);
    expect(result.entries.get("fine.txt")).toBeDefined();
    expect(result.warnings.some((warning) => warning.includes("bomb.txt") && warning.includes("size ceiling"))).toBe(
      true,
    );
  });

  test("breaks when inflated bytes pass maxTotalBytes despite a lying declared size", () => {
    const archive = buildZip([
      { name: "first.txt", content: Buffer.alloc(5000, 0x41), declaredUncompressedSize: 10 },
      { name: "later.txt", content: "later" },
    ]);
    const result = readZipArchive(archive, { maxEntryBytes: 10_000, maxTotalBytes: 1000 });
    expect(result.entries.size).toBe(0);
    expect(result.warnings).toContain("Stopped reading ZIP after 0 uncompressed bytes");
  });

  test("combines a caller entry filter with the built-in DOCX filter", () => {
    const archive = buildZip([
      { name: "word/media/big.bin", content: Buffer.alloc(48 * MB) },
      { name: "word/document.xml", content: DOCX_DOCUMENT },
      { name: "docProps/core.xml", content: DOCX_CORE },
    ]);
    // A caller filter cannot force media back in, and it still applies on top.
    const mediaOnly = docxToMarkdown(archive, { includeEntry: (name) => name.startsWith("word/media/") });
    expect(mediaOnly.markdown).toBe("");
    expect(mediaOnly.warnings).toContain("word/document.xml missing");

    const withoutCore = docxToMarkdown(archive, { includeEntry: (name) => name !== "docProps/core.xml" });
    expect(withoutCore.markdown).toContain("# Riesenbericht");
    expect(withoutCore.warnings).toEqual([]);
  }, 60_000);
});

// ---------------------------------------------------------------------------
// Central directory listing (standard + ZIP64)
// ---------------------------------------------------------------------------

describe("listZipEntryNames", () => {
  test("lists normalized central-directory names without inflating", () => {
    const archive = buildZip([
      { name: "mimetype", content: "application/epub+zip" },
      { name: "word/document.xml", content: DOCX_DOCUMENT },
      { name: "word/", content: "" },
      { name: "./xl/workbook.xml", content: "<workbook/>" },
    ]);
    expect(listZipEntryNames(archive)).toEqual(["mimetype", "word/document.xml", "xl/workbook.xml"]);
  });

  test("follows the ZIP64 EOCD locator on archives with saturated EOCD fields", () => {
    const archive = buildZip(
      [
        { name: "word/document.xml", content: DOCX_DOCUMENT },
        { name: "ppt/slides/slide1.xml", content: slideXml("Zip64", ["Eintrag"]) },
        { name: "xl/workbook.xml", content: "<workbook/>" },
      ],
      { zip64Directory: true },
    );
    expect(listZipEntryNames(archive)).toEqual(["word/document.xml", "ppt/slides/slide1.xml", "xl/workbook.xml"]);

    // The same archive must also be readable, not just listable.
    const archiveRead = readZipArchive(archive);
    expect(archiveRead.warnings).toEqual([]);
    expect(archiveRead.entries.has("word/document.xml")).toBe(true);
  });

  test("applies the ZIP64 extra field when central sizes are saturated", () => {
    const archive = buildZip([
      { name: "zip64.txt", content: "ZIP64 payload", zip64Extra: true },
      { name: "plain.txt", content: "plain payload" },
    ]);
    const result = readZipArchive(archive);
    expect(result.warnings).toEqual([]);
    expect(new TextDecoder().decode(result.entries.get("zip64.txt") as Uint8Array)).toBe("ZIP64 payload");
    expect(new TextDecoder().decode(result.entries.get("plain.txt") as Uint8Array)).toBe("plain payload");
  });

  test("warns when a saturated EOCD resolves to no central records", () => {
    const archive = buildZip([{ name: "a.txt", content: "hello" }]);
    const patched = Buffer.from(archive);
    const eocd = patched.length - 22;
    patched.writeUInt16LE(0xffff, eocd + 8);
    patched.writeUInt16LE(0xffff, eocd + 10);
    // Offset 0 holds the local header, so there is no central record there.
    patched.writeUInt32LE(0, eocd + 16);
    const result = readZipArchive(new Uint8Array(patched));
    expect(result.entries.size).toBe(0);
    expect(result.warnings).toEqual(["ZIP central directory entry 0 is malformed"]);
  });

  test("returns an empty list for a non-ZIP buffer", () => {
    expect(listZipEntryNames(new Uint8Array(64))).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// XLSX
// ---------------------------------------------------------------------------

describe("xlsx", () => {
  test("renders workbook-ordered sheets with strings, numbers, dates and formulas", () => {
    const result = xlsxToMarkdown(summaryWorkbookFixture());
    const markdown = result.markdown;

    expect(result.title).toBe("Quartalsbericht");
    expect(result.metadata).toEqual({ sheets: 3, nonEmptySheets: 2, rows: 8, tables: 2 });

    // Workbook order wins over alphabetical or archive order.
    expect(markdown.indexOf("## Zusammenfassung")).toBeLessThan(markdown.indexOf("## Leer"));
    expect(markdown.indexOf("## Leer")).toBeLessThan(markdown.indexOf("## Anhang"));

    // Header and typed values.
    expect(markdown).toContain("| Monat | Umsatz | Wachstum | Notiz |");
    expect(markdown).toContain("| Januar | 1200 | 0.5 | 2025-01-01 |");
    // Cached formula value wins; a formula without a cached value renders as `=...`.
    expect(markdown).toContain("| Formel | 2400 | =SUM(B2:B3) |  |");
    // Sparse references keep their exact columns instead of collapsing.
    expect(markdown).toContain("| Sparse |  |  | Spalte D |");
    expect(markdown).toContain("| Aktiv | TRUE | FALSE | #DIV/0! |");
    // Built-in (14) and custom (164) date styles both format as ISO.
    expect(markdown).toContain("| Beginn | 2025-01-01 12:00:00 | 2024-12-31 |  |");
    expect(markdown).not.toContain("45658");
    expect(markdown).not.toContain("45657");
    // Shared-string rich text runs are concatenated, entities decoded.
    expect(markdown).toContain("| Reich | Fett und Kursiv |");
    expect(markdown).toContain("| Lauf | Inline Fett |");

    // Empty sheets stay clean and are reported.
    expect(markdown).toContain("## Leer\n\n_Empty sheet._");
    expect(result.warnings).toEqual([`Sheet "Leer" is empty`]);

    // Appendix sheet.
    expect(markdown).toContain("| ID | Beschreibung |");
    expect(markdown).toContain("| 1 | Anhang & Notiz |");
    // Media and drawings were never inflated.
    expect(markdown).not.toContain("not a real png");
  });

  test("formats the 1904 date system without the 1900 leap-year offset", () => {
    const archive = buildZip(
      xlsxFixtureFiles({
        workbook: workbook([{ name: "Datum", id: "rId1" }], { date1904: true }),
        rels: workbookRels([{ id: "rId1", target: "worksheets/sheet1.xml" }]),
        styles: STYLES,
        sheets: [
          {
            path: "xl/worksheets/sheet1.xml",
            xml: worksheet(
              `<row r="1"><c r="A1" t="inlineStr"><is><t>Datum</t></is></c><c r="B1" s="1"><v>0</v></c></row>` +
                `<row r="2"><c r="A2" t="inlineStr"><is><t>Folgetag</t></is></c><c r="B2" s="1"><v>1</v></c></row>`,
            ),
          },
        ],
      }),
    );
    const result = xlsxToMarkdown(archive);
    expect(result.markdown).toContain("| Datum | 1904-01-01 |");
    expect(result.markdown).toContain("| Folgetag | 1904-01-02 |");
  });

  test("chunks wide sheets with a repeated header row", () => {
    const result = xlsxToMarkdown(rowsFixture(5), { maxRowsPerTable: 2 });
    expect(result.metadata.tables).toBe(3);
    expect(result.metadata.rows).toBe(5);
    expect(result.markdown.match(/\| id \| name \|/g)).toHaveLength(3);
    expect(result.markdown).toContain("| 5 | Wert 5 |");
  });

  test("stops at the cell budget with a warning", () => {
    const result = xlsxToMarkdown(rowsFixture(5), { maxCells: 2 });
    expect(result.warnings.some((warning) => warning.includes("Stopped reading cells after 2 cells"))).toBe(true);
    expect(result.markdown).toContain("| id | name |");
  });

  test("guards against absurdly wide and deeply sparse sheets", () => {
    const wide = buildZip(
      xlsxFixtureFiles({
        workbook: workbook([{ name: "Breit", id: "rId1" }]),
        rels: workbookRels([{ id: "rId1", target: "worksheets/sheet1.xml" }]),
        sheets: [
          {
            path: "xl/worksheets/sheet1.xml",
            xml: worksheet(
              `<row r="1"><c r="A1" t="inlineStr"><is><t>Start</t></is></c><c r="XFD1" t="inlineStr"><is><t>Ende</t></is></c></row>` +
                `<row r="2"><c r="A2"><v>1</v></c></row>`,
            ),
          },
        ],
      }),
    );
    const capped = xlsxToMarkdown(wide, { maxCells: 100 });
    expect(capped.warnings.some((warning) => warning.includes("Stopped reading cells after 100 cells"))).toBe(true);
    expect(capped.metadata.rows).toBe(0);
    expect(capped.markdown).toContain("Start");
    expect(capped.markdown).toContain("Ende");

    const outOfRange = buildZip(
      xlsxFixtureFiles({
        workbook: workbook([{ name: "Breit", id: "rId1" }]),
        rels: workbookRels([{ id: "rId1", target: "worksheets/sheet1.xml" }]),
        sheets: [
          {
            path: "xl/worksheets/sheet1.xml",
            xml: worksheet(
              `<row r="1"><c r="A1" t="inlineStr"><is><t>Start</t></is></c><c r="ZZZZ1" t="inlineStr"><is><t>Weit</t></is></c></row>`,
            ),
          },
        ],
      }),
    );
    const overflow = xlsxToMarkdown(outOfRange);
    expect(overflow.warnings.some((warning) => warning.includes("16384-column limit"))).toBe(true);
    expect(overflow.markdown).toContain("| Start |");
    expect(overflow.markdown).not.toContain("Weit");
  });

  test("parses hostile ReDoS-shaped inputs in linear time", () => {
    const archive = buildZip(
      xlsxFixtureFiles({
        workbook: workbook([{ name: "Hostile", id: "rId1" }]),
        rels: workbookRels([{ id: "rId1", target: "worksheets/sheet1.xml" }]),
        // Unclosed `<si` followed by 160 kB of spaces.
        sharedStrings: "<si" + " ".repeat(160_000),
        // 20 000 row openings with no closing tag.
        sheets: [{ path: "xl/worksheets/sheet1.xml", xml: worksheet(`<row r="1">`.repeat(20_000)) }],
      }),
    );
    const started = performance.now();
    const result = xlsxToMarkdown(archive);
    const elapsed = performance.now() - started;
    expect(elapsed).toBeLessThan(200);
    expect(result.warnings.some((warning) => warning.includes(`Sheet "Hostile" is empty`))).toBe(true);
  });

  test("combines caller entry filters and accepts non sheetN.xml worksheets", () => {
    const archive = buildZip(
      xlsxFixtureFiles({
        workbook: workbook([{ name: "Daten", id: "rId1" }]),
        rels: workbookRels([{ id: "rId1", target: "worksheets/data.xml" }]),
        sheets: [
          {
            path: "xl/worksheets/data.xml",
            xml: worksheet(`<row r="1"><c r="A1" t="inlineStr"><is><t>Wert</t></is></c></row>`),
          },
        ],
      }),
    );
    const parsed = xlsxToMarkdown(archive);
    expect(parsed.markdown).toContain("| Wert |");
    expect(parsed.warnings).toEqual([]);

    const filtered = xlsxToMarkdown(archive, { includeEntry: (name) => name !== "xl/worksheets/data.xml" });
    expect(filtered.markdown).toBe("");
    expect(
      filtered.warnings.some(
        (warning) => warning.includes(`sheet "Daten" is missing`) || warning.includes("no worksheets"),
      ),
    ).toBe(true);
  });

  test("does not call a budget-truncated sheet empty", () => {
    const archive = buildZip(
      xlsxFixtureFiles({
        workbook: workbook([
          { name: "Eins", id: "rId1" },
          { name: "Zwei", id: "rId2" },
        ]),
        rels: workbookRels([
          { id: "rId1", target: "worksheets/sheet1.xml" },
          { id: "rId2", target: "worksheets/sheet2.xml" },
        ]),
        sheets: [
          {
            path: "xl/worksheets/sheet1.xml",
            xml: worksheet(
              `<row r="1"><c r="A1" t="inlineStr"><is><t>A</t></is></c><c r="B1" t="inlineStr"><is><t>B</t></is></c></row>`,
            ),
          },
          {
            path: "xl/worksheets/sheet2.xml",
            xml: worksheet(`<row r="1"><c r="A1" t="inlineStr"><is><t>C</t></is></c></row>`),
          },
        ],
      }),
    );
    const result = xlsxToMarkdown(archive, { maxCells: 2 });
    expect(result.warnings.some((warning) => warning.includes("Stopped reading cells after 2 cells"))).toBe(true);
    expect(result.warnings.some((warning) => warning.includes(`Sheet "Zwei" is empty`))).toBe(false);
    expect(result.markdown).toContain("_Empty sheet._");
  });

  test("falls back to sorted worksheet files when the workbook is missing", () => {
    const archive = buildZip([
      { name: "xl/worksheets/sheet10.xml", content: worksheet(`<row r="1"><c r="A1" t="inlineStr"><is><t>Zehn</t></is></c></row>`) },
      { name: "xl/worksheets/sheet2.xml", content: worksheet(`<row r="1"><c r="A1" t="inlineStr"><is><t>Zwei</t></is></c></row>`) },
    ]);
    const result = xlsxToMarkdown(archive);
    expect(result.title).toBe("Sheet 1");
    expect(result.markdown.indexOf("Zwei")).toBeLessThan(result.markdown.indexOf("Zehn"));
    expect(result.metadata.sheets).toBe(2);
  });

  test("skips media larger than the entry ceiling before the workbook", () => {
    const archive = buildZip(
      xlsxFixtureFiles({
        workbook: workbook([{ name: "Liste", id: "rId1" }]),
        rels: workbookRels([{ id: "rId1", target: "worksheets/sheet1.xml" }]),
        sheets: [
          {
            path: "xl/worksheets/sheet1.xml",
            xml: worksheet(`<row r="1"><c r="A1" t="inlineStr"><is><t>Wert</t></is></c></row>`),
          },
        ],
        extra: [{ name: "xl/media/bild.bmp", content: Buffer.alloc(40 * MB) }],
      }),
    );
    expect(readZipArchive(archive).warnings.some((warning) => warning.includes("xl/media/bild.bmp"))).toBe(true);
    const result = xlsxToMarkdown(archive);
    expect(result.warnings).toEqual([]);
    expect(result.markdown).toContain("| Wert |");
  }, 60_000);

  test("reports a workbook without worksheets cleanly", () => {
    const archive = buildZip([{ name: "xl/workbook.xml", content: "<workbook/>" }]);
    const result = xlsxToMarkdown(archive);
    expect(result.title).toBe("Untitled XLSX");
    expect(result.markdown).toBe("");
    expect(result.warnings).toContain("Workbook contains no worksheets");
    expect(result.metadata).toEqual({ sheets: 0, nonEmptySheets: 0, rows: 0, tables: 0 });
  });
});
