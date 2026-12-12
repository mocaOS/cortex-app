/**
 * Image ingestion — EXIF stripping happens **before** SHA-256 (docs/v2/10 L1.5).
 *
 * Every fixture is built byte-by-byte here, so the tests prove the stripper on
 * the exact marker/chunk layout it claims to support without shipping binary
 * blobs. The fixtures also assert that pixel/scan bytes survive untouched.
 */

import { createHash } from "node:crypto";
import { describe, expect, test } from "bun:test";
import { deflateSync } from "node:zlib";

import {
  detectFormat,
  imageDimensions,
  inferImageMimeType,
  parseDocument,
  parseImageMedia,
  stripImageMetadata,
} from "../src/index.ts";

const sha = (bytes: Uint8Array): string =>
  createHash("sha256").update(bytes).digest("hex");

function bytes(...parts: Array<Uint8Array | number[]>): Uint8Array {
  const chunks = parts.map((part) => (part instanceof Uint8Array ? part : Uint8Array.from(part)));
  const total = chunks.reduce((sum, part) => sum + part.byteLength, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

const text = (value: string): Uint8Array => new TextEncoder().encode(value);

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

function pngChunk(type: string, data: Uint8Array): Uint8Array {
  const typeBytes = text(type);
  const crcInput = bytes(typeBytes, data);
  return bytes(
    Uint8Array.from(u32be(data.byteLength)),
    crcInput,
    Uint8Array.from(u32be(crc32(crcInput))),
  );
}

function buildPng(options: { width: number; height: number; withMetadata: boolean }): Uint8Array {
  const signature = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = bytes(
    Uint8Array.from(u32be(options.width)),
    Uint8Array.from(u32be(options.height)),
    [8, 6, 0, 0, 0],
  );
  // 2×3 RGBA scanlines, zlib-compressed as a real PNG requires.
  const raw = new Uint8Array(options.width * options.height * 4 + options.height);
  for (let row = 0; row < options.height; row += 1) {
    raw[row * (options.width * 4 + 1)] = 0;
    for (let index = 0; index < options.width * 4; index += 1) {
      raw[row * (options.width * 4 + 1) + 1 + index] = (row * 17 + index * 3) & 0xff;
    }
  }
  const parts: Uint8Array[] = [
    signature,
    pngChunk("IHDR", ihdr),
    pngChunk("sRGB", Uint8Array.from([0])),
    pngChunk("pHYs", Uint8Array.from([0, 0, 11, 0x13, 0, 0, 11, 0x13, 1])),
  ];
  if (options.withMetadata) {
    parts.push(pngChunk("eXIf", text("GPSLatitude=52.5163;GPSLongitude=13.3777")));
    parts.push(pngChunk("tEXt", text("Comment\0Shot at the Berlin HQ rooftop")));
    parts.push(pngChunk("iTXt", text("XML:com.adobe.xmp\0\0\0\0\0<x:xmpmeta>secret</x:xmpmeta>")));
    parts.push(pngChunk("tIME", Uint8Array.from([0x07, 0xea, 1, 2, 3, 4, 5])));
  }
  parts.push(pngChunk("IDAT", new Uint8Array(deflateSync(raw))));
  parts.push(pngChunk("IEND", new Uint8Array(0)));
  return bytes(...parts);
}

// ---------------------------------------------------------------------------
// JPEG
// ---------------------------------------------------------------------------

function jpegSegment(marker: number, payload: Uint8Array): Uint8Array {
  const length = payload.byteLength + 2;
  return bytes(Uint8Array.from([0xff, marker, (length >> 8) & 0xff, length & 0xff]), payload);
}

function buildJpeg(options: { withMetadata: boolean }): Uint8Array {
  const app0 = jpegSegment(0xe0, bytes(text("JFIF\0"), [1, 1, 0, 0, 1, 0, 1, 0, 0]));
  const sof0 = jpegSegment(
    0xc0,
    bytes([8], [0x01, 0xe0], [0x02, 0x80], [1, 1, 0x11, 0]), // precision, 480×640, 1 component
  );
  const sosPayload = bytes([1, 1, 0, 0, 63, 0]);
  const scan = Uint8Array.from([0x12, 0x34, 0xff, 0x00, 0x56, 0x78]);
  const parts: Uint8Array[] = [
    Uint8Array.from([0xff, 0xd8]),
    app0,
    sof0,
  ];
  if (options.withMetadata) {
    parts.push(
      jpegSegment(0xe1, bytes(text("Exif\0\0"), text("GPSLatitude=52.5163;GPSLongitude=13.3777"))),
    );
    parts.push(jpegSegment(0xed, text("Photoshop 3.0\0IPTC secret byline")));
    parts.push(jpegSegment(0xfe, text("Shot at the Berlin HQ rooftop")));
  }
  parts.push(
    Uint8Array.from([0xff, 0xda, 0x00, 0x08]),
    sosPayload,
    scan,
    Uint8Array.from([0xff, 0xd9]),
  );
  return bytes(...parts);
}

// ---------------------------------------------------------------------------
// WebP
// ---------------------------------------------------------------------------

function riffChunk(fourcc: string, payload: Uint8Array): Uint8Array {
  const pad = payload.byteLength % 2 === 1 ? [0] : [];
  return bytes(
    text(fourcc),
    Uint8Array.from([
      payload.byteLength & 0xff,
      (payload.byteLength >>> 8) & 0xff,
      (payload.byteLength >>> 16) & 0xff,
      (payload.byteLength >>> 24) & 0xff,
    ]),
    payload,
    pad,
  );
}

function u24le(value: number): number[] {
  return [value & 0xff, (value >>> 8) & 0xff, (value >>> 16) & 0xff];
}

function buildWebp(options: { withMetadata: boolean; flags?: number }): Uint8Array {
  const width = 300;
  const height = 200;
  // EXIF 0x08 + XMP 0x04 are the bits a stripped VP8X header must clear.
  const flags = options.flags ?? (options.withMetadata ? 0x0c : 0x00);
  const vp8x = bytes([flags, 0, 0, 0], u24le(width - 1), u24le(height - 1));
  const lossless = bytes([0x2f, 0x01, 0x00, 0x00, 0x00]);
  const parts: Uint8Array[] = [
    text("RIFF"),
    Uint8Array.from([0, 0, 0, 0]),
    text("WEBP"),
    riffChunk("VP8X", vp8x),
    riffChunk("VP8L", lossless),
  ];
  if (options.withMetadata) {
    parts.push(riffChunk("EXIF", text("Exif\0\0GPSLatitude=52.5163")));
    parts.push(riffChunk("XMP ", text("<x:xmpmeta>creator secret</x:xmpmeta>")));
  }
  const body = bytes(...parts);
  const size = body.byteLength - 8;
  body.set([size & 0xff, (size >>> 8) & 0xff, (size >>> 16) & 0xff, (size >>> 24) & 0xff], 4);
  return body;
}

// ---------------------------------------------------------------------------
// GIF
// ---------------------------------------------------------------------------

function gifSubBlock(payload: string | Uint8Array): Uint8Array {
  const data = typeof payload === "string" ? text(payload) : payload;
  return bytes(Uint8Array.from([data.byteLength]), data);
}

function buildGif(options: { withMetadata: boolean }): Uint8Array {
  const header = bytes(text("GIF89a"), [0x02, 0x00, 0x03, 0x00, 0x00, 0x00, 0x00]);
  const parts: Uint8Array[] = [header];
  if (options.withMetadata) {
    parts.push(
      bytes([0x21, 0xfe], gifSubBlock("Shot at the Berlin HQ rooftop"), [0]),
    );
    parts.push(
      bytes(
        [0x21, 0xff],
        gifSubBlock("XMP DataXMP"),
        gifSubBlock("<x:xmpmeta>secret</x:xmpmeta>"),
        [0],
      ),
    );
  }
  parts.push(
    bytes(
      [0x2c, 0x00, 0x00, 0x00, 0x00, 0x02, 0x00, 0x03, 0x00, 0x00],
      [0x02],
      gifSubBlock(Uint8Array.from([0x44, 0x01])),
      [0],
    ),
  );
  parts.push(Uint8Array.from([0x3b]));
  return bytes(...parts);
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("detectFormat — images", () => {
  test("maps every raster extension to the image format", () => {
    for (const name of ["diagram.png", "photo.JPG", "scan.jpeg", "hero.webp", "anim.gif"]) {
      expect(detectFormat(name)).toBe("image");
    }
    expect(inferImageMimeType("photo.jpg")).toBe("image/jpeg");
    expect(inferImageMimeType("photo.svg")).toBeUndefined();
  });

  test("sniffs an image signature when the extension lies", () => {
    expect(detectFormat("upload.bin", buildPng({ width: 1, height: 1, withMetadata: false }))).toBe(
      "image",
    );
    expect(detectFormat("upload.bin", buildJpeg({ withMetadata: false }))).toBe("image");
    expect(detectFormat("upload.bin", buildGif({ withMetadata: false }))).toBe("image");
    expect(detectFormat("upload.bin", buildWebp({ withMetadata: false }))).toBe("image");
  });
});

describe("stripImageMetadata — JPEG", () => {
  test("removes APP1 EXIF, APP13 and COM while preserving SOI, SOF and scan bytes", () => {
    const original = buildJpeg({ withMetadata: true });
    const result = stripImageMetadata(original, "image/jpeg");

    expect(result.mimeType).toBe("image/jpeg");
    expect(result.strippedSegments).toEqual(["APP1(EXIF/XMP)", "APP13(IPTC)", "COM"]);
    expect(result.width).toBe(640);
    expect(result.height).toBe(480);

    const cleaned = Buffer.from(result.cleanBytes);
    expect(cleaned.subarray(0, 2)).toEqual(Buffer.from([0xff, 0xd8]));
    expect(cleaned.subarray(-2)).toEqual(Buffer.from([0xff, 0xd9]));
    // APP0 JFIF survives; APP1/APP13/COM are gone.
    expect(cleaned.includes(Buffer.from([0xff, 0xe0]))).toBe(true);
    expect(cleaned.includes(Buffer.from([0xff, 0xe1]))).toBe(false);
    expect(cleaned.includes(Buffer.from([0xff, 0xed]))).toBe(false);
    expect(cleaned.includes(Buffer.from([0xff, 0xfe]))).toBe(false);
    expect(cleaned.includes(Buffer.from("GPSLatitude"))).toBe(false);
    expect(cleaned.includes(Buffer.from("Berlin HQ rooftop"))).toBe(false);
    // Dimension segment and entropy-coded scan survive byte-intact.
    expect(cleaned.includes(Buffer.from([0xff, 0xc0]))).toBe(true);
    expect(
      cleaned.includes(Buffer.from([0x12, 0x34, 0xff, 0x00, 0x56, 0x78])),
    ).toBe(true);
    expect(cleaned.byteLength).toBeLessThan(original.byteLength);
  });

  test("hashes the cleaned bytes, never the EXIF-bearing original", () => {
    const original = buildJpeg({ withMetadata: true });
    const result = stripImageMetadata(original, "image/jpeg");
    expect(result.sha256).toBe(sha(result.cleanBytes));
    expect(result.sha256).not.toBe(sha(original));
  });

  test("leaves an already-clean JPEG unchanged and reports no stripped segments", () => {
    const original = buildJpeg({ withMetadata: false });
    const result = stripImageMetadata(original, "image/jpeg");
    expect(result.strippedSegments).toEqual([]);
    expect(result.cleanBytes).toEqual(original);
    expect(result.sha256).toBe(sha(original));
  });
});

describe("stripImageMetadata — PNG", () => {
  test("removes eXIf/tEXt/iTXt/tIME and keeps critical chunks plus pHYs/sRGB", () => {
    const original = buildPng({ width: 2, height: 3, withMetadata: true });
    const result = stripImageMetadata(original, "image/png");

    expect(result.mimeType).toBe("image/png");
    expect(result.strippedSegments).toEqual(["eXIf", "tEXt", "iTXt", "tIME"]);
    expect(result.width).toBe(2);
    expect(result.height).toBe(3);

    const cleaned = Buffer.from(result.cleanBytes);
    expect(cleaned.subarray(0, 8)).toEqual(
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    );
    for (const kept of ["IHDR", "sRGB", "pHYs", "IDAT", "IEND"]) {
      expect(cleaned.includes(Buffer.from(kept))).toBe(true);
    }
    for (const gone of ["eXIf", "tEXt", "iTXt", "tIME"]) {
      expect(cleaned.includes(Buffer.from(gone))).toBe(false);
    }
    expect(cleaned.includes(Buffer.from("GPSLatitude"))).toBe(false);
    expect(cleaned.includes(Buffer.from("Berlin HQ rooftop"))).toBe(false);
    expect(result.sha256).toBe(sha(result.cleanBytes));
    expect(result.sha256).not.toBe(sha(original));
  });

  test("a clean PNG is byte-identical after stripping", () => {
    const original = buildPng({ width: 2, height: 3, withMetadata: false });
    const result = stripImageMetadata(original, "image/png");
    expect(result.strippedSegments).toEqual([]);
    expect(result.cleanBytes).toEqual(original);
  });
});

describe("stripImageMetadata — WebP", () => {
  test("removes EXIF and XMP chunks and repairs the RIFF size", () => {
    const original = buildWebp({ withMetadata: true });
    const result = stripImageMetadata(original, "image/webp");

    expect(result.mimeType).toBe("image/webp");
    expect(result.strippedSegments).toEqual(["EXIF", "XMP"]);
    expect(result.width).toBe(300);
    expect(result.height).toBe(200);

    const cleaned = Buffer.from(result.cleanBytes);
    expect(cleaned.subarray(0, 4).toString("latin1")).toBe("RIFF");
    expect(cleaned.subarray(8, 12).toString("latin1")).toBe("WEBP");
    expect(cleaned.readUInt32LE(4)).toBe(cleaned.byteLength - 8);
    expect(cleaned.includes(Buffer.from("EXIF"))).toBe(false);
    expect(cleaned.includes(Buffer.from("XMP "))).toBe(false);
    expect(cleaned.includes(Buffer.from("GPSLatitude"))).toBe(false);
    expect(cleaned.includes(Buffer.from("VP8X"))).toBe(true);
    expect(cleaned.includes(Buffer.from("VP8L"))).toBe(true);
    expect(result.sha256).toBe(sha(result.cleanBytes));
    expect(result.sha256).not.toBe(sha(original));
  });

  test("clears the VP8X EXIF/XMP flag bits but keeps every other flag", () => {
    const original = buildWebp({ withMetadata: true, flags: 0x1c }); // alpha + EXIF + XMP
    const result = stripImageMetadata(original, "image/webp");
    const cleaned = Buffer.from(result.cleanBytes);
    const vp8xPayload = cleaned.indexOf(Buffer.from("VP8X")) + 8;
    expect(vp8xPayload).toBe(20);
    expect(cleaned[vp8xPayload]).toBe(0x10); // alpha survives, 0x0c cleared
    expect((cleaned[vp8xPayload] as number) & 0x0c).toBe(0);
    // RIFF size still describes the stripped file.
    expect(cleaned.readUInt32LE(4)).toBe(cleaned.byteLength - 8);
  });
});

describe("stripImageMetadata — GIF", () => {
  test("removes comment and XMP application extensions, keeps the frame", () => {
    const original = buildGif({ withMetadata: true });
    const result = stripImageMetadata(original, "image/gif");
    expect(result.mimeType).toBe("image/gif");
    expect(result.strippedSegments).toEqual(["CommentExtension", "ApplicationExtension(XMP)"]);
    expect(result.width).toBe(2);
    expect(result.height).toBe(3);
    const cleaned = Buffer.from(result.cleanBytes);
    expect(cleaned.includes(Buffer.from("Berlin HQ rooftop"))).toBe(false);
    expect(cleaned.includes(Buffer.from("xmpmeta"))).toBe(false);
    expect(cleaned.includes(Buffer.from([0x2c]))).toBe(true);
    expect(cleaned.subarray(-1)[0]).toBe(0x3b);
  });
});

describe("parseImageMedia / parseDocument", () => {
  test("parseImageMedia returns a caption, dimensions and the stripped hash", () => {
    const original = buildPng({ width: 2, height: 3, withMetadata: true });
    const parsed = parseImageMedia(original, "Rooftop_Diagram.png");
    expect(parsed.mimeType).toBe("image/png");
    expect(parsed.title).toBe("Rooftop Diagram");
    expect(parsed.caption).toContain("PNG");
    expect(parsed.width).toBe(2);
    expect(parsed.height).toBe(3);
    expect(parsed.sha256).toBe(sha(parsed.cleanBytes));
    expect(parsed.markdown).toContain("# Rooftop Diagram");
    expect(parsed.markdown).toContain(parsed.sha256);
  });

  test("parseDocument routes images through the stripped media metadata", async () => {
    const original = buildJpeg({ withMetadata: true });
    const parsed = await parseDocument(original, "warehouse.jpg");
    expect(parsed.format).toBe("image");
    expect(parsed.title).toBe("warehouse");
    expect(parsed.sha256).toBe(sha(stripImageMetadata(original, "image/jpeg").cleanBytes));
    expect(parsed.sha256).not.toBe(sha(original));
    expect(parsed.metadata["hasMedia"]).toBe(true);
    expect(parsed.metadata["mimeType"]).toBe("image/jpeg");
    expect(parsed.metadata["width"]).toBe(640);
    expect(parsed.metadata["height"]).toBe(480);
    expect(parsed.metadata["strippedSegments"]).toEqual(["APP1(EXIF/XMP)", "APP13(IPTC)", "COM"]);
    expect(parsed.byteLength).toBe(stripImageMetadata(original, "image/jpeg").cleanBytes.byteLength);
    expect(parsed.markdown).not.toContain("GPSLatitude");
  });

  test("imageDimensions reads a header without stripping", () => {
    expect(imageDimensions(buildPng({ width: 7, height: 9, withMetadata: true }))).toEqual({
      width: 7,
      height: 9,
    });
    expect(imageDimensions(buildJpeg({ withMetadata: true }))).toEqual({
      width: 640,
      height: 480,
    });
    expect(imageDimensions(buildWebp({ withMetadata: true }))).toEqual({
      width: 300,
      height: 200,
    });
  });

  test("rejects unsupported types and oversized images", () => {
    expect(() => stripImageMetadata(text("<svg/>"), "image/svg+xml")).toThrow("unsupported image type");
    expect(() =>
      stripImageMetadata(buildPng({ width: 1, height: 1, withMetadata: false }), "image/png", {
        maxBytes: 8,
      }),
    ).toThrow("ingestion cap");
  });

  test("rejects an SVG renamed .png instead of trusting the extension", () => {
    const svg = text('<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"></svg>');
    let thrown: unknown;
    try {
      parseImageMedia(svg, "evil.png");
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(Error);
    expect((thrown as Error).message).toContain("not a recognised");
    expect((thrown as Error & { code?: string }).code).toBe("invalid_image");
  });

  test("rejects a raster whose magic bytes contradict its extension", () => {
    const png = buildPng({ width: 1, height: 1, withMetadata: false });
    expect(() => parseImageMedia(png, "actually-a-jpeg.jpg")).toThrow(
      "declares image/jpeg but its magic bytes are image/png",
    );
  });

  test("truncated or adversarial buffers never throw or hang", () => {
    const pngSignature = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const cases: Array<[string, string, Uint8Array]> = [
      ["image/png", "tiny.png", pngSignature],
      [
        "image/png",
        "truncated-chunk.png",
        bytes(pngSignature, Uint8Array.from([0x00, 0x00, 0x00, 0x0d]), text("IHDR")),
      ],
      ["image/jpeg", "soi.jpg", Uint8Array.from([0xff, 0xd8, 0xff])],
      ["image/jpeg", "truncated-app1.jpg", Uint8Array.from([0xff, 0xd8, 0xff, 0xe1, 0x00, 0x40])],
      ["image/webp", "riff-only.webp", bytes(text("RIFF"), [0, 0, 0, 0], text("WEBP"))],
      [
        "image/webp",
        "truncated-webp.webp",
        bytes(text("RIFF"), [0, 0, 0, 0], text("WEBP"), text("VP8X"), [0x0c, 0, 0, 0]),
      ],
      ["image/gif", "header-only.gif", text("GIF89a")],
      ["image/gif", "truncated-lsd.gif", bytes(text("GIF89a"), [0x02, 0x00])],
    ];
    for (const [mime, filename, buffer] of cases) {
      let stripped: ReturnType<typeof stripImageMetadata> | undefined;
      expect(() => {
        stripped = stripImageMetadata(buffer, mime);
      }).not.toThrow();
      expect(stripped?.sha256).toBe(sha(stripped?.cleanBytes as Uint8Array));
      expect(() => parseImageMedia(buffer, filename)).not.toThrow();
    }
    // A pile of random bytes carrying a valid signature is still bounded.
    const adversarial = bytes(
      pngSignature,
      Uint8Array.from(Array.from({ length: 64 }, (_, index) => (index * 37) & 0xff)),
    );
    expect(() => stripImageMetadata(adversarial, "image/png")).not.toThrow();
    expect(() => parseImageMedia(adversarial, "random.png")).not.toThrow();
  });
});
