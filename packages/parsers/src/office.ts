/**
 * Office Open XML (DOCX / PPTX) and EPUB extraction.
 *
 * A pure-Node ZIP reader built on `node:zlib`: no native modules, no external
 * binaries. Every archive is checked against size ceilings, and entry paths are
 * normalized so `../` cannot escape the archive.
 */

import { inflateRawSync } from "node:zlib";

import { decodeHtmlEntities, htmlToMarkdown } from "./html.ts";

export interface ZipLimits {
  maxEntryBytes?: number;
  maxTotalBytes?: number;
}

export interface ZipArchive {
  entries: Map<string, Uint8Array>;
  warnings: string[];
}

export interface OfficeResult {
  title: string;
  markdown: string;
  warnings: string[];
  metadata: Record<string, unknown>;
}

const DEFAULT_MAX_ENTRY_BYTES = 32 * 1024 * 1024;
const DEFAULT_MAX_TOTAL_BYTES = 128 * 1024 * 1024;

const SIG_EOCD = 0x06054b50;
const SIG_CENTRAL = 0x02014b50;
const SIG_LOCAL = 0x04034b50;

function readU16(bytes: Uint8Array, offset: number): number {
  if (offset + 2 > bytes.length) return -1;
  return (bytes[offset] as number) | ((bytes[offset + 1] as number) << 8);
}

function readU32(bytes: Uint8Array, offset: number): number {
  if (offset + 4 > bytes.length) return -1;
  return (
    ((bytes[offset] as number) |
      ((bytes[offset + 1] as number) << 8) |
      ((bytes[offset + 2] as number) << 16) |
      ((bytes[offset + 3] as number) << 24)) >>>
    0
  );
}

function decodeUtf8(bytes: Uint8Array): string {
  return new TextDecoder("utf-8", { fatal: false }).decode(bytes);
}

/** Normalize an archive path; returns null when it would escape the root. */
export function normalizeArchivePath(raw: string): string | null {
  let path = raw.replace(/\\/g, "/");
  if (path.startsWith("/")) path = path.slice(1);
  if (/^[a-zA-Z]:/.test(path)) return null;
  const segments: string[] = [];
  for (const segment of path.split("/")) {
    if (segment.length === 0 || segment === ".") continue;
    if (segment === "..") {
      if (segments.length === 0) return null;
      segments.pop();
      continue;
    }
    segments.push(segment);
  }
  return segments.join("/");
}

function findEndOfCentralDirectory(bytes: Uint8Array): number {
  const maxBack = Math.min(bytes.length, 0xffff + 22);
  for (let offset = bytes.length - 22; offset >= bytes.length - maxBack && offset >= 0; offset -= 1) {
    if (readU32(bytes, offset) === SIG_EOCD) return offset;
  }
  return -1;
}

/**
 * Read a ZIP archive into memory with ZIP-bomb and path-traversal guards.
 * Unsupported or oversized entries are skipped with a warning.
 */
export function readZipArchive(bytes: Uint8Array, limits: ZipLimits = {}): ZipArchive {
  const warnings: string[] = [];
  const entries = new Map<string, Uint8Array>();
  const maxEntryBytes = limits.maxEntryBytes ?? DEFAULT_MAX_ENTRY_BYTES;
  const maxTotalBytes = limits.maxTotalBytes ?? DEFAULT_MAX_TOTAL_BYTES;

  if (bytes.length < 22) {
    return { entries, warnings: ["ZIP archive is too short"] };
  }
  const eocd = findEndOfCentralDirectory(bytes);
  if (eocd < 0) {
    return { entries, warnings: ["ZIP end-of-central-directory record not found"] };
  }
  const entryCount = readU16(bytes, eocd + 10);
  const centralOffset = readU32(bytes, eocd + 16);
  if (entryCount < 0 || centralOffset < 0 || centralOffset >= bytes.length) {
    return { entries, warnings: ["ZIP central directory offset is invalid"] };
  }

  let totalUncompressed = 0;
  let cursor = centralOffset;
  for (let index = 0; index < entryCount; index += 1) {
    if (readU32(bytes, cursor) !== SIG_CENTRAL) {
      warnings.push(`ZIP central directory entry ${index} is malformed`);
      break;
    }
    const flags = readU16(bytes, cursor + 8);
    const method = readU16(bytes, cursor + 10);
    const compressedSize = readU32(bytes, cursor + 20);
    const uncompressedSize = readU32(bytes, cursor + 24);
    const nameLength = readU16(bytes, cursor + 28);
    const extraLength = readU16(bytes, cursor + 30);
    const commentLength = readU16(bytes, cursor + 32);
    const localOffset = readU32(bytes, cursor + 42);
    if (
      method < 0 ||
      compressedSize < 0 ||
      uncompressedSize < 0 ||
      nameLength < 0 ||
      extraLength < 0 ||
      commentLength < 0 ||
      localOffset < 0
    ) {
      warnings.push(`ZIP central directory entry ${index} has invalid lengths`);
      break;
    }
    const nameStart = cursor + 46;
    if (nameStart + nameLength > bytes.length) {
      warnings.push(`ZIP entry ${index} name runs past the archive`);
      break;
    }
    const rawName = decodeUtf8(bytes.subarray(nameStart, nameStart + nameLength));
    cursor = nameStart + nameLength + extraLength + commentLength;

    const name = normalizeArchivePath(rawName);
    if (name === null || name.length === 0) {
      warnings.push(`Skipped unsafe ZIP path: ${rawName}`);
      continue;
    }
    if (name.endsWith("/")) continue;
    // Bit 0 of the flags means the file is encrypted.
    if ((flags & 0x1) !== 0) {
      warnings.push(`Skipped encrypted ZIP entry: ${name}`);
      continue;
    }
    if (uncompressedSize > maxEntryBytes) {
      warnings.push(`Skipped oversized ZIP entry ${name} (${uncompressedSize} bytes)`);
      continue;
    }
    if (totalUncompressed + uncompressedSize > maxTotalBytes) {
      warnings.push(`Stopped reading ZIP after ${totalUncompressed} uncompressed bytes`);
      break;
    }

    if (readU32(bytes, localOffset) !== SIG_LOCAL) {
      warnings.push(`ZIP local header missing for ${name}`);
      continue;
    }
    const localNameLength = readU16(bytes, localOffset + 26);
    const localExtraLength = readU16(bytes, localOffset + 28);
    if (localNameLength < 0 || localExtraLength < 0) {
      warnings.push(`ZIP local header is invalid for ${name}`);
      continue;
    }
    const dataStart = localOffset + 30 + localNameLength + localExtraLength;
    const dataEnd = dataStart + compressedSize;
    if (dataEnd > bytes.length) {
      warnings.push(`ZIP entry ${name} data runs past the archive`);
      continue;
    }
    const compressed = bytes.subarray(dataStart, dataEnd);
    let content: Uint8Array;
    if (method === 0) {
      content = compressed.slice();
    } else if (method === 8) {
      try {
        content = new Uint8Array(inflateRawSync(compressed));
      } catch {
        warnings.push(`Failed to inflate ZIP entry ${name}`);
        continue;
      }
    } else {
      warnings.push(`Unsupported ZIP compression method ${method} for ${name}`);
      continue;
    }
    if (content.byteLength > maxEntryBytes) {
      warnings.push(`ZIP entry ${name} exceeded the size ceiling after inflation`);
      continue;
    }
    totalUncompressed += content.byteLength;
    entries.set(name, content);
  }

  return { entries, warnings };
}

function escapeXmlText(value: string): string {
  return decodeHtmlEntities(value).replace(/\s+/g, " ").trim();
}

function collectXmlText(xml: string, tag: string): string[] {
  const re = new RegExp(`<${tag}\\b[^>]*>([\\s\\S]*?)</${tag}>`, "g");
  const values: string[] = [];
  let match: RegExpExecArray | null = re.exec(xml);
  while (match !== null) {
    values.push(escapeXmlText(match[1] as string));
    match = re.exec(xml);
  }
  return values;
}

function docxParagraphText(paragraphXml: string): string {
  let out = "";
  const re = /<w:t(?:\s[^>]*)?>([\s\S]*?)<\/w:t>|<w:tab\b[^>]*\/?>|<w:br\b[^>]*\/?>|<w:cr\b[^>]*\/?>/g;
  let match: RegExpExecArray | null = re.exec(paragraphXml);
  while (match !== null) {
    if (match[1] !== undefined) out += decodeHtmlEntities(match[1]);
    else out += " ";
    match = re.exec(paragraphXml);
  }
  return out.replace(/[ \t]+/g, " ").trim();
}

function docxHeadingLevel(paragraphXml: string): number {
  const style = /<w:pStyle\b[^>]*w:val="([^"]+)"/.exec(paragraphXml)?.[1] ?? "";
  const heading = /heading\s*([1-9])/i.exec(style);
  if (heading !== null) return Number.parseInt(heading[1] as string, 10);
  const outline = /<w:outlineLvl\b[^>]*w:val="(\d+)"/.exec(paragraphXml)?.[1];
  if (outline !== undefined) return Math.min(6, Number.parseInt(outline, 10) + 1);
  if (/^Title$/i.test(style)) return 1;
  return 0;
}

function docxTable(tableXml: string): string {
  const rows: string[][] = [];
  const rowRe = /<w:tr\b[\s\S]*?<\/w:tr>/g;
  let rowMatch: RegExpExecArray | null = rowRe.exec(tableXml);
  while (rowMatch !== null) {
    const cells: string[] = [];
    const cellRe = /<w:tc\b[\s\S]*?<\/w:tc>/g;
    let cellMatch: RegExpExecArray | null = cellRe.exec(rowMatch[0]);
    while (cellMatch !== null) {
      const paragraphs = cellMatch[0].match(/<w:p\b[\s\S]*?<\/w:p>/g) ?? [];
      const text = paragraphs.map((paragraph) => docxParagraphText(paragraph)).join(" ").trim();
      cells.push(text.replace(/\|/g, "\\|"));
      cellMatch = cellRe.exec(rowMatch[0]);
    }
    if (cells.length > 0) rows.push(cells);
    rowMatch = rowRe.exec(tableXml);
  }
  if (rows.length === 0) return "";
  const width = Math.max(...rows.map((row) => row.length));
  const pad = (cells: string[]): string => {
    const copy = cells.slice();
    while (copy.length < width) copy.push("");
    return `| ${copy.join(" | ")} |`;
  };
  const header = rows[0] as string[];
  const lines = [pad(header), `| ${Array.from({ length: width }, () => "---").join(" | ")} |`];
  for (const row of rows.slice(1)) lines.push(pad(row));
  return lines.join("\n");
}

/** Extract DOCX body content (headings, paragraphs, lists, tables) as Markdown. */
export function docxToMarkdown(bytes: Uint8Array, limits: ZipLimits = {}): OfficeResult {
  const archive = readZipArchive(bytes, limits);
  const warnings = [...archive.warnings];
  const documentXml = archive.entries.get("word/document.xml");
  if (documentXml === undefined) {
    return { title: "Untitled DOCX", markdown: "", warnings: [...warnings, "word/document.xml missing"], metadata: {} };
  }
  const xml = decodeUtf8(documentXml);
  const coreXml = archive.entries.get("docProps/core.xml");
  const coreTitle = coreXml !== undefined ? collectXmlText(decodeUtf8(coreXml), "dc:title")[0] : undefined;

  const blocks: string[] = [];
  const blockRe = /<w:tbl\b[\s\S]*?<\/w:tbl>|<w:p\b[\s\S]*?<\/w:p>/g;
  let match: RegExpExecArray | null = blockRe.exec(xml);
  let paragraphs = 0;
  let tables = 0;
  let firstHeading = "";
  while (match !== null) {
    const chunk = match[0];
    if (chunk.startsWith("<w:tbl")) {
      const table = docxTable(chunk);
      if (table.length > 0) {
        blocks.push(table);
        tables += 1;
      }
      match = blockRe.exec(xml);
      continue;
    }
    const text = docxParagraphText(chunk);
    if (text.length === 0) {
      match = blockRe.exec(xml);
      continue;
    }
    const level = docxHeadingLevel(chunk);
    if (level > 0) {
      const heading = `${"#".repeat(Math.min(6, level))} ${text}`;
      blocks.push(heading);
      if (firstHeading.length === 0) firstHeading = text;
      paragraphs += 1;
    } else if (/<w:numPr\b/.test(chunk)) {
      blocks.push(`- ${text}`);
      paragraphs += 1;
    } else {
      blocks.push(text);
      paragraphs += 1;
    }
    match = blockRe.exec(xml);
  }

  const title = firstHeading || coreTitle || "Untitled DOCX";
  const markdown = blocks.join("\n\n").trim();
  return {
    title,
    markdown,
    warnings,
    metadata: { paragraphs, tables, entries: archive.entries.size },
  };
}

interface PptxParagraph {
  text: string;
  title: boolean;
  bullet: boolean;
}

function pptxSlideTexts(slideXml: string): PptxParagraph[] {
  const paragraphs: PptxParagraph[] = [];
  const shapeRe = /<p:sp\b[\s\S]*?<\/p:sp>/g;
  let shapeMatch: RegExpExecArray | null = shapeRe.exec(slideXml);
  while (shapeMatch !== null) {
    const shape = shapeMatch[0];
    const isTitleShape = /<p:ph\b[^>]*type="(?:title|ctrTitle)"/.test(shape);
    const paragraphRe = /<a:p\b[\s\S]*?<\/a:p>/g;
    let paragraphMatch: RegExpExecArray | null = paragraphRe.exec(shape);
    while (paragraphMatch !== null) {
      const chunk = paragraphMatch[0];
      const text = collectXmlText(chunk, "a:t").join(" ").trim();
      if (text.length > 0) {
        paragraphs.push({
          text,
          title: isTitleShape,
          bullet: /<a:bu(?:Char|AutoNum)\b/.test(chunk),
        });
      }
      paragraphMatch = paragraphRe.exec(shape);
    }
    shapeMatch = shapeRe.exec(slideXml);
  }
  // Fall back to text-bearing paragraphs outside shapes (e.g. graphic frames).
  if (paragraphs.length === 0) {
    const paragraphRe = /<a:p\b[\s\S]*?<\/a:p>/g;
    let paragraphMatch: RegExpExecArray | null = paragraphRe.exec(slideXml);
    while (paragraphMatch !== null) {
      const text = collectXmlText(paragraphMatch[0], "a:t").join(" ").trim();
      if (text.length > 0) paragraphs.push({ text, title: false, bullet: /<a:bu(?:Char|AutoNum)\b/.test(paragraphMatch[0]) });
      paragraphMatch = paragraphRe.exec(slideXml);
    }
  }
  return paragraphs;
}

/** Extract a PPTX deck, one Markdown section per slide, in slide order. */
export function pptxToMarkdown(bytes: Uint8Array, limits: ZipLimits = {}): OfficeResult {
  const archive = readZipArchive(bytes, limits);
  const warnings = [...archive.warnings];
  const slides: Array<{ number: number; name: string }> = [];
  for (const name of archive.entries.keys()) {
    const match = /^ppt\/slides\/slide(\d+)\.xml$/.exec(name);
    if (match !== null) slides.push({ number: Number.parseInt(match[1] as string, 10), name });
  }
  slides.sort((left, right) => left.number - right.number);
  if (slides.length === 0) {
    return { title: "Untitled PPTX", markdown: "", warnings: [...warnings, "No slides found"], metadata: { slides: 0 } };
  }

  const coreXml = archive.entries.get("docProps/core.xml");
  let deckTitle = coreXml !== undefined ? (collectXmlText(decodeUtf8(coreXml), "dc:title")[0] ?? "") : "";
  const sections: string[] = [];
  for (const slide of slides) {
    const entry = archive.entries.get(slide.name);
    if (entry === undefined) continue;
    const paragraphs = pptxSlideTexts(decodeUtf8(entry));
    if (paragraphs.length === 0) {
      warnings.push(`Slide ${slide.number} contains no text`);
      continue;
    }
    const titleParagraph = paragraphs.find((paragraph) => paragraph.title);
    const slideTitle = titleParagraph?.text ?? paragraphs[0]?.text ?? "";
    if (deckTitle.length === 0 && slide.number === slides[0]?.number) deckTitle = slideTitle;
    const lines: string[] = [`## Slide ${slide.number}${slideTitle.length > 0 ? `: ${slideTitle}` : ""}`];
    for (const paragraph of paragraphs) {
      if (paragraph === titleParagraph) continue;
      lines.push(paragraph.bullet ? `- ${paragraph.text}` : paragraph.text);
    }
    sections.push(lines.join("\n\n"));
  }

  const title = deckTitle.length > 0 ? deckTitle : "Untitled PPTX";
  const markdown = [`# ${title}`, ...sections].join("\n\n").trim();
  return { title, markdown, warnings, metadata: { slides: slides.length } };
}

interface OpfManifestItem {
  id: string;
  href: string;
  mediaType: string;
}

function parseOpf(opfXml: string): {
  title: string;
  manifest: Map<string, OpfManifestItem>;
  spine: string[];
  manifestOrder: OpfManifestItem[];
} {
  const title = collectXmlText(opfXml, "dc:title")[0] ?? "";
  const manifest = new Map<string, OpfManifestItem>();
  const manifestOrder: OpfManifestItem[] = [];
  const itemRe = /<item\b([^>]*)\/?>/g;
  let match: RegExpExecArray | null = itemRe.exec(opfXml);
  while (match !== null) {
    const attrs = match[1] as string;
    const id = /\bid\s*=\s*"([^"]*)"/.exec(attrs)?.[1] ?? "";
    const href = decodeHtmlEntities(/\bhref\s*=\s*"([^"]*)"/.exec(attrs)?.[1] ?? "");
    const mediaType = /\bmedia-type\s*=\s*"([^"]*)"/.exec(attrs)?.[1] ?? "";
    if (id.length > 0 && href.length > 0) {
      const item = { id, href, mediaType };
      manifest.set(id, item);
      manifestOrder.push(item);
    }
    match = itemRe.exec(opfXml);
  }
  const spine: string[] = [];
  const refRe = /<itemref\b([^>]*)\/?>/g;
  let refMatch: RegExpExecArray | null = refRe.exec(opfXml);
  while (refMatch !== null) {
    const idref = /\bidref\s*=\s*"([^"]*)"/.exec(refMatch[1] as string)?.[1] ?? "";
    if (idref.length > 0) spine.push(idref);
    refMatch = refRe.exec(opfXml);
  }
  return { title, manifest, spine, manifestOrder };
}

function resolveArchivePath(baseDir: string, href: string): string | null {
  const withoutFragment = href.split("#")[0] ?? href;
  const decoded = (() => {
    try {
      return decodeURIComponent(withoutFragment);
    } catch {
      return withoutFragment;
    }
  })();
  return normalizeArchivePath(baseDir.length > 0 ? `${baseDir}/${decoded}` : decoded);
}

/** Extract an EPUB through its OPF spine, preserving reading order. */
export function epubToMarkdown(bytes: Uint8Array, limits: ZipLimits = {}): OfficeResult {
  const archive = readZipArchive(bytes, limits);
  const warnings = [...archive.warnings];

  const container = archive.entries.get("META-INF/container.xml");
  let opfPath: string | undefined;
  if (container !== undefined) {
    const rootfile = /<rootfile\b[^>]*full-path="([^"]+)"/.exec(decodeUtf8(container))?.[1];
    if (rootfile !== undefined) opfPath = normalizeArchivePath(rootfile) ?? undefined;
  }
  if (opfPath === undefined) {
    for (const name of archive.entries.keys()) {
      if (name.toLowerCase().endsWith(".opf")) {
        opfPath = name;
        break;
      }
    }
  }
  if (opfPath === undefined) {
    return { title: "Untitled EPUB", markdown: "", warnings: [...warnings, "EPUB OPF package not found"], metadata: {} };
  }
  const opfEntry = archive.entries.get(opfPath);
  if (opfEntry === undefined) {
    return { title: "Untitled EPUB", markdown: "", warnings: [...warnings, `OPF ${opfPath} missing`], metadata: {} };
  }
  const opf = parseOpf(decodeUtf8(opfEntry));
  const baseDir = opfPath.includes("/") ? opfPath.slice(0, opfPath.lastIndexOf("/")) : "";

  const ordered: OpfManifestItem[] = [];
  if (opf.spine.length > 0) {
    for (const idref of opf.spine) {
      const item = opf.manifest.get(idref);
      if (item !== undefined) ordered.push(item);
    }
  }
  if (ordered.length === 0) {
    for (const item of opf.manifestOrder) {
      if (/xhtml|html/i.test(item.mediaType) || /\.x?html?$/i.test(item.href)) ordered.push(item);
    }
  }

  const chapters: string[] = [];
  const seen = new Set<string>();
  for (const item of ordered) {
    const path = resolveArchivePath(baseDir, item.href);
    if (path === null || seen.has(path)) continue;
    seen.add(path);
    const entry = archive.entries.get(path);
    if (entry === undefined) {
      warnings.push(`EPUB spine document ${path} missing`);
      continue;
    }
    const parsed = htmlToMarkdown(decodeUtf8(entry));
    warnings.push(...parsed.warnings.map((warning) => `${path}: ${warning}`));
    const body = parsed.markdown.trim();
    if (body.length > 0) chapters.push(body);
  }

  const fallbackTitle = opf.title || chapters.find((chapter) => /^#\s+/m.test(chapter))?.match(/^#\s+(.+)$/m)?.[1] || "Untitled EPUB";
  const title = opf.title.length > 0 ? opf.title : fallbackTitle;
  const markdown = opf.title.length > 0 ? `# ${opf.title}\n\n${chapters.join("\n\n")}` : chapters.join("\n\n");
  return {
    title,
    markdown: markdown.trim(),
    warnings,
    metadata: { chapters: chapters.length, opf: opfPath, files: archive.entries.size },
  };
}
