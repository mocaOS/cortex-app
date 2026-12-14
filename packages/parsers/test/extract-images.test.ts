/**
 * Embedded raster image extraction — the L1.5 order is proven on byte-built
 * containers (`docs/v2/10`: strip EXIF → sha256(clean bytes) → record).
 *
 * Every fixture (PNG, JPEG, ZIP, PDF) is generated here byte-by-byte, so the
 * tests need no binary blobs and no external tooling: the DOCX/PPTX/XLSX/PDF
 * wrappers are real ZIP/PDF structures, and the images inside them are real
 * PNG/JPEG files with real `IHDR`/`SOF0` headers and a real APP1 EXIF segment.
 */

import { createHash } from "node:crypto";
import { describe, expect, test } from "bun:test";
import { deflateRawSync, deflateSync } from "node:zlib";

import {
  extractEmbeddedImages,
  type ExtractedImage,
  type PdfImagesRunner,
} from "../src/extract-images.ts";
import { stripImageMetadata } from "../src/image.ts";

const sha = (bytes: Uint8Array): string => createHash("sha256").update(bytes).digest("hex");
const text = (value: string): Uint8Array => new TextEncoder().encode(value);

function concat(...parts: Array<Uint8Array | number[]>): Uint8Array {
  const chunks = parts.map((part) => (part instanceof Uint8Array ? part : Uint8Array.from(part)));
  const total = chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

function image(result: { images: ExtractedImage[] }, index: number): ExtractedImage {
  const picked = result.images[index];
  if (picked === undefined) throw new Error(`no extracted image at index ${index}`);
  return picked;
}

/** Deterministic pseudo-random bytes (an LCG, no dependency on `crypto`). */
function noise(length: number, seed: number): Uint8Array {
  const out = new Uint8Array(length);
  let state = (seed >>> 0) || 1;
  for (let index = 0; index < length; index += 1) {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    out[index] = state >>> 24;
  }
  return out;
}

// ---------------------------------------------------------------------------
// PNG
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

function crc32(input: Uint8Array): number {
  let crc = 0xffffffff;
  for (const byte of input) {
    crc = ((CRC_TABLE[(crc ^ byte) & 0xff] as number) ^ (crc >>> 8)) >>> 0;
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function u32be(value: number): number[] {
  return [(value >>> 24) & 0xff, (value >>> 16) & 0xff, (value >>> 8) & 0xff, value & 0xff];
}

function u16le(value: number): number[] {
  return [value & 0xff, (value >>> 8) & 0xff];
}

function u32le(value: number): number[] {
  return [
    value & 0xff,
    (value >>> 8) & 0xff,
    (value >>> 16) & 0xff,
    (value >>> 24) & 0xff,
  ];
}

function pngChunk(type: string, data: Uint8Array): Uint8Array {
  const typeBytes = text(type);
  const crcInput = concat(typeBytes, data);
  return concat(
    Uint8Array.from(u32be(data.byteLength)),
    crcInput,
    Uint8Array.from(u32be(crc32(crcInput))),
  );
}

/**
 * A structurally valid RGBA PNG. The pixel payload is noise so the deflated
 * `IDAT` comfortably clears the default 4 KiB `minBytes` floor for real-sized
 * photos.
 */
function buildPng(options: { width: number; height: number; metadata?: boolean }): Uint8Array {
  const signature = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = concat(
    Uint8Array.from(u32be(options.width)),
    Uint8Array.from(u32be(options.height)),
    [8, 6, 0, 0, 0],
  );
  const stride = options.width * 4 + 1;
  const raw = new Uint8Array(stride * options.height);
  const pixels = noise(options.width * options.height * 4, options.width * 31 + options.height);
  for (let row = 0; row < options.height; row += 1) {
    raw[row * stride] = 0;
    raw.set(pixels.subarray(row * options.width * 4, (row + 1) * options.width * 4), row * stride + 1);
  }
  const parts: Uint8Array[] = [signature, pngChunk("IHDR", ihdr), pngChunk("sRGB", Uint8Array.from([0]))];
  if (options.metadata === true) {
    parts.push(pngChunk("eXIf", text("GPSLatitude=52.5163;GPSLongitude=13.3777")));
    parts.push(pngChunk("tEXt", text("Comment\0Shot at the Berlin HQ rooftop")));
  }
  parts.push(pngChunk("IDAT", new Uint8Array(deflateSync(raw))));
  parts.push(pngChunk("IEND", new Uint8Array(0)));
  return concat(...parts);
}

// ---------------------------------------------------------------------------
// JPEG
// ---------------------------------------------------------------------------

function jpegSegment(marker: number, payload: Uint8Array): Uint8Array {
  const length = payload.byteLength + 2;
  return concat(Uint8Array.from([0xff, marker, (length >> 8) & 0xff, length & 0xff]), payload);
}

/**
 * A structurally valid JPEG: SOI, APP0 JFIF, optional APP1 EXIF, SOF0 carrying
 * the real dimensions, SOS + entropy-coded scan and EOI. The scan payload is
 * large so the file clears the default `minBytes` floor.
 *
 * With `thumbnail`, the APP1 payload carries a *complete* nested JPEG
 * (`FF D8 … FF D9`) plus GPS tags — exactly the shape that makes a naive
 * "first `FF D9` after SOI" scan truncate the file inside APP1 and leak EXIF.
 */
function buildJpeg(options: {
  width: number;
  height: number;
  exif?: boolean;
  thumbnail?: boolean;
  scanBytes?: number;
  seed?: number;
}): Uint8Array {
  const app0 = jpegSegment(0xe0, concat(text("JFIF\0"), [1, 1, 0, 0, 1, 0, 1, 0, 0]));
  const sof0 = jpegSegment(
    0xc0,
    concat(
      [8],
      [(options.height >> 8) & 0xff, options.height & 0xff],
      [(options.width >> 8) & 0xff, options.width & 0xff],
      [1, 1, 0x11, 0],
    ),
  );
  // Scan bytes stay below 0x80, so no accidental marker appears in the payload.
  const scanLength = options.scanBytes ?? 6_000;
  const scan = noise(scanLength, options.seed ?? options.width * 17 + options.height).map(
    (byte) => byte >>> 1,
  );
  const parts: Uint8Array[] = [Uint8Array.from([0xff, 0xd8]), app0];
  if (options.exif === true) {
    const thumbnail =
      options.thumbnail === true
        ? concat(
            Uint8Array.from([0xff, 0xd8]),
            jpegSegment(0xe0, concat(text("JFIF\0"), [1, 1, 0, 0, 1, 0, 1, 0, 0])),
            Uint8Array.from([0xff, 0xd9]),
          )
        : new Uint8Array(0);
    parts.push(
      jpegSegment(
        0xe1,
        concat(
          text("Exif\0\0"),
          text("GPSLatitude=52.5163;GPSLongitude=13.3777"),
          thumbnail,
          text("CameraOwner=Secret Person"),
        ),
      ),
    );
  }
  parts.push(sof0);
  parts.push(Uint8Array.from([0xff, 0xda, 0x00, 0x08]), Uint8Array.from([1, 1, 0, 0, 63, 0]));
  parts.push(scan);
  parts.push(Uint8Array.from([0xff, 0xd9]));
  return concat(...parts);
}

// ---------------------------------------------------------------------------
// ZIP (store-only; the reader in office.ts handles method 0)
// ---------------------------------------------------------------------------

interface ZipEntry {
  name: string;
  data: Uint8Array;
  /** Deflate the entry (method 8) so a zip bomb stays small on disk. */
  compress?: boolean;
}

function buildZip(entries: ZipEntry[]): Uint8Array {
  const local: Uint8Array[] = [];
  const central: Uint8Array[] = [];
  let offset = 0;
  for (const entry of entries) {
    const nameBytes = text(entry.name);
    const crc = crc32(entry.data);
    const stored = entry.compress === true ? new Uint8Array(deflateRawSync(entry.data)) : entry.data;
    const method = entry.compress === true ? 8 : 0;
    const localHeader = concat(
      Uint8Array.from(u32le(0x04034b50)),
      Uint8Array.from(u16le(20)),
      Uint8Array.from(u16le(0)),
      Uint8Array.from(u16le(method)),
      Uint8Array.from(u16le(0)),
      Uint8Array.from(u16le(0)),
      Uint8Array.from(u32le(crc)),
      Uint8Array.from(u32le(stored.byteLength)),
      Uint8Array.from(u32le(entry.data.byteLength)),
      Uint8Array.from(u16le(nameBytes.byteLength)),
      Uint8Array.from(u16le(0)),
      nameBytes,
      stored,
    );
    local.push(localHeader);
    central.push(
      concat(
        Uint8Array.from(u32le(0x02014b50)),
        Uint8Array.from(u16le(20)),
        Uint8Array.from(u16le(20)),
        Uint8Array.from(u16le(0)),
        Uint8Array.from(u16le(method)),
        Uint8Array.from(u16le(0)),
        Uint8Array.from(u16le(0)),
        Uint8Array.from(u32le(crc)),
        Uint8Array.from(u32le(stored.byteLength)),
        Uint8Array.from(u32le(entry.data.byteLength)),
        Uint8Array.from(u16le(nameBytes.byteLength)),
        Uint8Array.from(u16le(0)),
        Uint8Array.from(u16le(0)),
        Uint8Array.from(u16le(0)),
        Uint8Array.from(u16le(0)),
        Uint8Array.from(u32le(0)),
        Uint8Array.from(u32le(offset)),
        nameBytes,
      ),
    );
    offset += localHeader.byteLength;
  }
  const centralDirectory = concat(...central);
  const eocd = concat(
    Uint8Array.from(u32le(0x06054b50)),
    Uint8Array.from(u16le(0)),
    Uint8Array.from(u16le(0)),
    Uint8Array.from(u16le(entries.length)),
    Uint8Array.from(u16le(entries.length)),
    Uint8Array.from(u32le(centralDirectory.byteLength)),
    Uint8Array.from(u32le(offset)),
    Uint8Array.from(u16le(0)),
  );
  return concat(...local, centralDirectory, eocd);
}

// ---------------------------------------------------------------------------
// PDF
// ---------------------------------------------------------------------------

/** A minimal PDF carrying `/Subtype /Image` + `/DCTDecode` JPEG streams. */
function buildPdf(jpegs: Uint8Array[]): Uint8Array {
  const parts: Uint8Array[] = [text("%PDF-1.4\n")];
  parts.push(text("1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n"));
  parts.push(
    text(
      `2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count ${jpegs.length || 1} >>\nendobj\n`,
    ),
  );
  parts.push(
    text(
      "3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /XObject << >> >> >>\nendobj\n",
    ),
  );
  jpegs.forEach((jpeg, index) => {
    const objectNumber = 4 + index;
    parts.push(
      text(
        `${objectNumber} 0 obj\n<< /Type /XObject /Subtype /Image /Width 96 /Height 96 /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ${jpeg.byteLength} >>\nstream\n`,
      ),
    );
    parts.push(jpeg);
    parts.push(text("\nendstream\nendobj\n"));
  });
  parts.push(text("trailer\n<< /Root 1 0 R /Size 400 >>\n%%EOF\n"));
  return concat(...parts);
}

// ---------------------------------------------------------------------------
// Fixtures shared across tests
// ---------------------------------------------------------------------------

const ISO_PNG = buildPng({ width: 96, height: 96 });
const ISO_JPEG = buildJpeg({ width: 96, height: 96 });

// ---------------------------------------------------------------------------
// 1. DOCX — L1.5 order, dedupe, tiny icons, blocked SVG
// ---------------------------------------------------------------------------

describe("extractEmbeddedImages — DOCX", () => {
  const exifJpeg = buildJpeg({ width: 96, height: 96, exif: true, seed: 7 });
  const tinyIcon = buildPng({ width: 16, height: 16 });
  const docx = buildZip([
    { name: "word/document.xml", data: text("<w:document/>") },
    { name: "word/media/image1.png", data: ISO_PNG },
    // Byte-identical copy under a different name: one piece of evidence.
    { name: "word/media/image2.png", data: ISO_PNG },
    { name: "word/media/image3.jpeg", data: exifJpeg },
    { name: "word/media/image4.png", data: tinyIcon },
    {
      name: "word/media/icon.svg",
      data: text('<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"></svg>'),
    },
  ]);

  test("extracts unique rasters, strips EXIF and hashes the clean bytes", async () => {
    const result = await extractEmbeddedImages(docx, "quarterly-report.docx");

    expect(result.images).toHaveLength(2);
    expect(result.images.map((entry) => entry.mediaName)).toEqual([
      "word/media/image1.png",
      "word/media/image3.jpeg",
    ]);
    expect(result.skippedTiny).toBe(1);
    expect(result.skippedDuplicate).toBe(1);
    expect(result.skippedUnsupported).toBe(1);

    for (const entry of result.images) {
      // L1.5: the digest describes the stored (stripped) bytes, nothing else.
      expect(entry.sha256).toBe(sha(entry.cleanBytes));
      expect(entry.byteLength).toBe(entry.cleanBytes.byteLength);
      expect(entry.width).toBe(96);
      expect(entry.height).toBe(96);
    }

    const photo = image(result, 1);
    expect(photo.mimeType).toBe("image/jpeg");
    expect(photo.strippedSegments.length).toBeGreaterThan(0);
    expect(photo.strippedSegments).toContain("APP1(EXIF/XMP)");
    // EXIF existed in the archive and is gone from what gets stored/hashed.
    expect(Buffer.from(exifJpeg).includes(Buffer.from("GPSLatitude"))).toBe(true);
    expect(Buffer.from(photo.cleanBytes).includes(Buffer.from("GPSLatitude"))).toBe(false);
    expect(Buffer.from(photo.cleanBytes).includes(Buffer.from("Secret Person"))).toBe(false);
    expect(photo.cleanBytes.byteLength).toBeLessThan(exifJpeg.byteLength);
    expect(photo.sha256).not.toBe(sha(exifJpeg));

    // The clean PNG is a byte-identical copy of the archive entry.
    expect(Buffer.from(image(result, 0).cleanBytes).equals(Buffer.from(ISO_PNG))).toBe(true);
    expect(image(result, 0).strippedSegments).toEqual([]);

    // The SVG never reaches the images list, and the pipeline says so.
    expect(result.images.some((entry) => entry.mediaName.endsWith(".svg"))).toBe(false);
    expect(result.warnings.some((warning) => warning.includes("icon.svg"))).toBe(true);
  });

  test("deduplicates a repeated logo and skips the tiny icon without warnings noise", async () => {
    const repeated = buildZip([
      { name: "word/media/logo.png", data: ISO_PNG },
      { name: "word/media/logo-copy.png", data: ISO_PNG },
      { name: "word/media/logo-again.png", data: ISO_PNG },
    ]);
    const result = await extractEmbeddedImages(repeated, "memo.docx");
    expect(result.images).toHaveLength(1);
    expect(result.skippedDuplicate).toBe(2);
    expect(result.skippedTiny).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// 2. PPTX / XLSX media parts
// ---------------------------------------------------------------------------

describe("extractEmbeddedImages — PPTX and XLSX", () => {
  test("reads ppt/media and blocks a mislabelled SVG that claims to be a PNG", async () => {
    const pptx = buildZip([
      { name: "ppt/slides/slide1.xml", data: text("<p:sld/>") },
      { name: "ppt/media/image1.png", data: ISO_PNG },
      { name: "ppt/media/image2.jpeg", data: ISO_JPEG },
      {
        name: "ppt/media/image3.png",
        data: text('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>'),
      },
    ]);
    const result = await extractEmbeddedImages(pptx, "deck.pptx");

    expect(result.images).toHaveLength(2);
    expect(result.images.map((entry) => entry.mediaName)).toEqual([
      "ppt/media/image1.png",
      "ppt/media/image2.jpeg",
    ]);
    expect(result.images.map((entry) => entry.mimeType)).toEqual(["image/png", "image/jpeg"]);
    // The .png entry is markup: the extension lies, the magic bytes decide.
    expect(result.skippedUnsupported).toBe(1);
    expect(result.warnings.some((warning) => warning.includes("ppt/media/image3.png"))).toBe(true);
  });

  test("reads xl/media and counts unsupported EMF artwork", async () => {
    const xlsx = buildZip([
      { name: "xl/workbook.xml", data: text("<workbook/>") },
      { name: "xl/media/image1.jpeg", data: buildJpeg({ width: 120, height: 80, exif: true }) },
      { name: "xl/media/image2.emf", data: text("EMF-ish vector artwork") },
      { name: "xl/media/image3.svg", data: text('<svg xmlns="http://www.w3.org/2000/svg"/>') },
    ]);
    const result = await extractEmbeddedImages(xlsx, "workbook.xlsx");

    expect(result.images).toHaveLength(1);
    const sheet = image(result, 0);
    expect(sheet.mediaName).toBe("xl/media/image1.jpeg");
    expect(sheet.mimeType).toBe("image/jpeg");
    expect(sheet.width).toBe(120);
    expect(sheet.height).toBe(80);
    expect(sheet.strippedSegments).toContain("APP1(EXIF/XMP)");
    expect(sheet.sha256).toBe(sha(sheet.cleanBytes));
    expect(result.skippedUnsupported).toBe(2);
    expect(result.warnings.some((warning) => warning.includes("image2.emf"))).toBe(true);
    expect(result.warnings.some((warning) => warning.includes("image3.svg"))).toBe(true);
  });

  test("reads EPUB raster entries in archive order", async () => {
    const epub = buildZip([
      { name: "META-INF/container.xml", data: text("<container/>") },
      { name: "OEBPS/Images/cover.png", data: ISO_PNG },
      { name: "OEBPS/Images/figure.jpeg", data: ISO_JPEG },
    ]);
    const result = await extractEmbeddedImages(epub, "book.epub");
    expect(result.images.map((entry) => entry.mediaName)).toEqual([
      "OEBPS/Images/cover.png",
      "OEBPS/Images/figure.jpeg",
    ]);
  });
});

// ---------------------------------------------------------------------------
// 3. PDF through the injected pdfimages runner
// ---------------------------------------------------------------------------

describe("extractEmbeddedImages — PDF runner", () => {
  test("keeps 1-based page numbers and collapses logos repeated across pages", async () => {
    const logo = buildPng({ width: 64, height: 64 });
    const chart = buildJpeg({ width: 96, height: 96, exif: true });
    const pdf = buildPdf([chart]);
    const seenOptions: Array<{ timeoutMs?: number; maxImages?: number; signal?: AbortSignal }> = [];
    const runner: PdfImagesRunner = async (bytes, runnerOptions) => {
      seenOptions.push(runnerOptions);
      expect(bytes.byteLength).toBe(pdf.byteLength);
      return [
        { bytes: logo, pageNumber: 1, mediaName: "pdf-page-1-img-1.png" },
        { bytes: logo, pageNumber: 2, mediaName: "pdf-page-2-img-1.png" },
        { bytes: chart, pageNumber: 3, mediaName: "pdf-page-3-img-1.png" },
      ];
    };

    const result = await extractEmbeddedImages(pdf, "annual-report.pdf", {
      pdfImagesRunner: runner,
    });

    expect(result.images).toHaveLength(2);
    expect(result.images.map((entry) => entry.pageNumber)).toEqual([1, 3]);
    expect(result.images.map((entry) => entry.mediaName)).toEqual([
      "pdf-page-1-img-1.png",
      "pdf-page-3-img-1.png",
    ]);
    expect(result.skippedDuplicate).toBe(1);
    expect(seenOptions).toHaveLength(1);
    expect(seenOptions[0]?.timeoutMs).toBe(30_000);
    expect(seenOptions[0]?.maxImages).toBe(200);
    // The chart's EXIF is stripped before hashing, exactly as in a DOCX.
    const extractedChart = image(result, 1);
    expect(extractedChart.strippedSegments).toContain("APP1(EXIF/XMP)");
    expect(extractedChart.sha256).toBe(sha(extractedChart.cleanBytes));
    expect(extractedChart.sha256).not.toBe(sha(chart));
  });

  test("drops out-of-range page numbers instead of inventing provenance", async () => {
    const pdf = buildPdf([ISO_JPEG]);
    const result = await extractEmbeddedImages(pdf, "scan.pdf", {
      pdfImagesRunner: async () => [
        { bytes: ISO_PNG, pageNumber: 0, mediaName: "zero-page.png" },
      ],
    });
    expect(result.images).toHaveLength(1);
    expect(result.images[0]?.pageNumber).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// 4. PDF with the binary disabled — pure-JS /DCTDecode fallback
// ---------------------------------------------------------------------------

describe("extractEmbeddedImages — PDF /DCTDecode fallback", () => {
  test("extracts embedded JPEG streams and strips their EXIF", async () => {
    const embedded = buildJpeg({ width: 96, height: 96, exif: true, seed: 11 });
    const pdf = buildPdf([embedded]);

    const result = await extractEmbeddedImages(pdf, "scanned-contract.pdf", {
      allowPdfImagesBinary: false,
    });

    expect(result.images).toHaveLength(1);
    const extracted = image(result, 0);
    expect(extracted.mimeType).toBe("image/jpeg");
    expect(extracted.width).toBe(96);
    expect(extracted.height).toBe(96);
    expect(extracted.strippedSegments).toContain("APP1(EXIF/XMP)");
    expect(Buffer.from(extracted.cleanBytes).includes(Buffer.from("GPSLatitude"))).toBe(false);
    expect(extracted.cleanBytes.byteLength).toBeLessThan(embedded.byteLength);
    expect(extracted.sha256).toBe(sha(extracted.cleanBytes));
    expect(extracted.sha256).not.toBe(sha(embedded));
    // The stream was copied verbatim: SOI … EOI survive.
    const cleaned = Buffer.from(extracted.cleanBytes);
    expect(cleaned.subarray(0, 2)).toEqual(Buffer.from([0xff, 0xd8]));
    expect(cleaned.subarray(-2)).toEqual(Buffer.from([0xff, 0xd9]));
  });

  test("deduplicates the same stream appearing twice and finds nothing in a text-only PDF", async () => {
    const embedded = buildJpeg({ width: 96, height: 96 });
    const duplicated = await extractEmbeddedImages(
      buildPdf([embedded, embedded]),
      "duplicated.pdf",
      { allowPdfImagesBinary: false },
    );
    expect(duplicated.images).toHaveLength(1);
    expect(duplicated.skippedDuplicate).toBe(1);

    const textOnly = await extractEmbeddedImages(
      buildPdf([]),
      "text-only.pdf",
      { allowPdfImagesBinary: false },
    );
    expect(textOnly.images).toHaveLength(0);
    expect(textOnly.skippedUnsupported).toBe(0);
  });

  test("walks APP1 past an embedded EXIF thumbnail: full JPEG, no GPS leak, dimensions kept", async () => {
    // The APP1 EXIF segment contains a complete `FF D8 … FF D9` thumbnail, so a
    // "first FF D9 after SOI" scan truncates inside APP1 — leaking GPS and
    // destroying SOF0.
    const embedded = buildJpeg({ width: 96, height: 96, exif: true, thumbnail: true, seed: 13 });
    const raw = Buffer.from(embedded);
    expect(raw.includes(Buffer.from("GPSLatitude"))).toBe(true);
    const thumbnailEnd = raw.indexOf(Buffer.from([0xff, 0xd9]));
    expect(thumbnailEnd).toBeGreaterThan(0);
    // The thumbnail EOI is a decoy: the real EOI is the last two bytes.
    expect(thumbnailEnd).toBeLessThan(embedded.byteLength - 2);

    const result = await extractEmbeddedImages(buildPdf([embedded]), "exif-thumb.pdf", {
      allowPdfImagesBinary: false,
    });

    expect(result.images).toHaveLength(1);
    expect(result.skippedUnsupported).toBe(0);
    const extracted = image(result, 0);
    expect(extracted.mimeType).toBe("image/jpeg");
    // SOF0 survives the walk, so the minimum-side guard stays enforceable.
    expect(extracted.width).toBe(96);
    expect(extracted.height).toBe(96);
    expect(extracted.strippedSegments).toContain("APP1(EXIF/XMP)");
    // 100% of the EXIF — GPS *and* the thumbnail's own payload — is gone.
    const cleaned = Buffer.from(extracted.cleanBytes);
    expect(cleaned.includes(Buffer.from("GPSLatitude"))).toBe(false);
    expect(cleaned.includes(Buffer.from("Secret Person"))).toBe(false);
    expect(cleaned.includes(Buffer.from("Exif\0\0"))).toBe(false);
    // …and the extraction is the *whole* JPEG, not a truncated prefix.
    const expected = stripImageMetadata(embedded, "image/jpeg");
    expect(cleaned.equals(Buffer.from(expected.cleanBytes))).toBe(true);
    expect(extracted.sha256).toBe(expected.sha256);
    expect(extracted.strippedSegments).toEqual(expected.strippedSegments);
    expect(cleaned.subarray(0, 2)).toEqual(Buffer.from([0xff, 0xd8]));
    expect(cleaned.subarray(-2)).toEqual(Buffer.from([0xff, 0xd9]));
    // The entropy-coded tail (last scan bytes before EOI) survived.
    expect(cleaned.includes(raw.subarray(raw.length - 8, raw.length - 2))).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// 4b. PDF fallback must stay linear (no quadratic re-scans)
// ---------------------------------------------------------------------------

describe("extractEmbeddedImages — PDF fallback is linear", () => {
  test("1 MiB of stream header filler finishes in well under 200 ms", async () => {
    const filler = "stream\n".repeat(Math.ceil((1024 * 1024) / 7));
    const pdf = concat(text("%PDF-1.4\n"), text(filler), text("%%EOF\n"));
    const started = performance.now();
    const result = await extractEmbeddedImages(pdf, "filler.pdf", {
      allowPdfImagesBinary: false,
    });
    const elapsed = performance.now() - started;
    expect(result.images).toHaveLength(0);
    expect(elapsed).toBeLessThan(200);
  });

  test("repeated /DCTDecode + SOI without EOI finishes in well under 200 ms", async () => {
    const unit = concat(
      text(
        "4 0 obj\n<< /Type /XObject /Subtype /Image /Filter /DCTDecode >>\nstream\n",
      ),
      Uint8Array.from([0xff, 0xd8, 0xff]),
      new Uint8Array(64),
      text("\nendstream\nendobj\n"),
    );
    const pieces: Uint8Array[] = [text("%PDF-1.4\n")];
    let size = 9;
    while (size < 256 * 1024) {
      pieces.push(unit);
      size += unit.byteLength;
    }
    pieces.push(text("%%EOF\n"));
    const pdf = concat(...pieces);
    // No EOI anywhere: every candidate must fail forward, never re-scan.
    expect(Buffer.from(pdf).includes(Buffer.from([0xff, 0xd9]))).toBe(false);

    const started = performance.now();
    const result = await extractEmbeddedImages(pdf, "no-eoi.pdf", {
      allowPdfImagesBinary: false,
    });
    const elapsed = performance.now() - started;
    expect(result.images).toHaveLength(0);
    expect(elapsed).toBeLessThan(200);
  });
});

// ---------------------------------------------------------------------------
// 5. Standalone raster, maxImages cap, abort and non-image formats
// ---------------------------------------------------------------------------

describe("extractEmbeddedImages — standalone uploads and limits", () => {
  test("extracts a standalone raster through the same L1.5 pipeline", async () => {
    const upload = buildPng({ width: 120, height: 90, metadata: true });
    const result = await extractEmbeddedImages(upload, "whiteboard.png");

    expect(result.images).toHaveLength(1);
    const extracted = image(result, 0);
    expect(extracted.mediaName).toBe("whiteboard.png");
    expect(extracted.mimeType).toBe("image/png");
    expect(extracted.width).toBe(120);
    expect(extracted.height).toBe(90);
    expect(extracted.byteLength).toBe(extracted.cleanBytes.byteLength);
    expect(extracted.strippedSegments).toContain("tEXt");
    expect(extracted.strippedSegments).toContain("eXIf");
    expect(extracted.sha256).toBe(sha(extracted.cleanBytes));
    expect(extracted.sha256).not.toBe(sha(upload));
    expect(result.skippedTiny).toBe(0);
    expect(result.skippedDuplicate).toBe(0);
    expect(result.skippedUnsupported).toBe(0);
  });

  test("stops at maxImages and warns about truncation", async () => {
    const archive = buildZip([
      { name: "word/media/image1.png", data: ISO_PNG },
      { name: "word/media/image2.jpeg", data: ISO_JPEG },
      { name: "word/media/image3.png", data: buildPng({ width: 80, height: 80 }) },
    ]);
    const result = await extractEmbeddedImages(archive, "report.docx", { maxImages: 2 });
    expect(result.images).toHaveLength(2);
    expect(result.warnings.some((warning) => /limit reached/u.test(warning))).toBe(true);
  });

  test("a pre-aborted signal returns no images and never parses", async () => {
    const controller = new AbortController();
    controller.abort();
    const result = await extractEmbeddedImages(
      buildPng({ width: 120, height: 90 }),
      "whiteboard.png",
      { signal: controller.signal },
    );
    expect(result.images).toHaveLength(0);
    expect(result.warnings.some((warning) => /aborted/u.test(warning))).toBe(true);
  });

  test("returns an empty result for text formats and unknown extensions", async () => {
    for (const [name, data] of [
      ["notes.md", text("# Notes\n\nNo images here.\n")],
      ["table.csv", text("a,b\n1,2\n")],
      ["payload.bin", text("not a document at all")],
    ] as const) {
      const result = await extractEmbeddedImages(data, name);
      expect(result).toEqual({
        images: [],
        skippedTiny: 0,
        skippedDuplicate: 0,
        skippedUnsupported: 0,
        warnings: [],
      });
    }
  });

  test("honours minSide, minBytes and maxImageBytes", async () => {
    const smallSide = await extractEmbeddedImages(
      buildPng({ width: 32, height: 32 }),
      "icon.png",
      { minBytes: 0 },
    );
    expect(smallSide.images).toHaveLength(0);
    expect(smallSide.skippedTiny).toBe(1);

    // 64×64 noise deflates to ~16 KiB: below the documented 20 000 bulk floor.
    const bulkFloor = await extractEmbeddedImages(
      buildPng({ width: 64, height: 64 }),
      "logo.png",
      { minBytes: 20_000 },
    );
    expect(bulkFloor.images).toHaveLength(0);
    expect(bulkFloor.skippedTiny).toBe(1);

    const ceiling = await extractEmbeddedImages(ISO_PNG, "photo.png", { maxImageBytes: 1_024 });
    expect(ceiling.images).toHaveLength(0);
    expect(ceiling.skippedUnsupported).toBe(1);
    expect(ceiling.warnings.some((warning) => /oversized/u.test(warning))).toBe(true);
  });

  test("refuses an image whose dimensions cannot be read (no minSide bypass)", async () => {
    // A SOI + junk JPEG parses as a raster but has no SOF0, so it cannot prove
    // it clears 64 px: unknown dimensions must never pass the side guard.
    const headless = concat(
      Uint8Array.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]),
      text("JFIF\0"),
      new Uint8Array(4_500),
      Uint8Array.from([0xff, 0xd9]),
    );
    const result = await extractEmbeddedImages(headless, "corrupt.jpg", { minBytes: 0 });
    expect(result.images).toHaveLength(0);
    expect(result.skippedUnsupported).toBe(1);
    expect(result.warnings.some((warning) => /unreadable dimensions/u.test(warning))).toBe(true);
  });

  test("caps total media inflation at 128 MiB for a zip-bomb DOCX", async () => {
    // 18 deflated 8 MiB entries: ~150 KiB on disk, 144 MiB uncompressed. The
    // old `maxImages * maxImageBytes` budget (2 GiB) inflated all of it.
    const eightMiB = new Uint8Array(8 * 1024 * 1024);
    const bomb = buildZip(
      Array.from({ length: 18 }, (_, index) => ({
        name: `word/media/bomb${index}.png`,
        data: eightMiB,
        compress: true,
      })),
    );
    expect(bomb.byteLength).toBeLessThan(400 * 1024);

    const result = await extractEmbeddedImages(bomb, "bomb.docx");
    expect(result.images).toHaveLength(0);
    expect(
      result.warnings.filter((warning) => /Stopped reading ZIP/u.test(warning)),
    ).toHaveLength(1);
  });
});
