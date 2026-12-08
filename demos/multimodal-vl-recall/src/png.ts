/**
 * Tiny zero-dependency PNG encoder.
 *
 * Produces real, spec-compliant 8-bit RGB PNGs in memory using only Node's
 * built-in `zlib.deflateSync` plus an in-house CRC32. No `sharp`, no `canvas`,
 * no native addons — the demo can render architecture diagrams inside a
 * hermetic CI run.
 *
 * The encoder is deliberately small: solid rectangles + straight lines are
 * enough to draw block diagrams, runbook cards and topology maps. `tEXt`
 * chunks carry human-readable metadata (title, caption, author…) so the image
 * itself stays self-describing, exactly like a real screenshot or PDF render.
 */

import { deflateSync } from "node:zlib";

export type RGB = readonly [number, number, number];

export interface PngRect {
  x: number;
  y: number;
  width: number;
  height: number;
  color: RGB;
}

export interface PngLine {
  x1: number;
  y1: number;
  x2: number;
  y2: number;
  color: RGB;
  /** Line thickness in pixels (default 1). */
  thickness?: number;
}

export interface PngImageSpec {
  width: number;
  height: number;
  background: RGB;
  rects?: PngRect[];
  lines?: PngLine[];
  /** Latin-1 `tEXt` metadata embedded in the PNG itself. */
  metadata?: Record<string, string>;
}

/** The 8-byte PNG file signature. */
export const PNG_SIGNATURE = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) !== 0 ? (0xedb88320 ^ (c >>> 1)) >>> 0 : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
})();

export function crc32(bytes: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i += 1) {
    c = ((CRC_TABLE[(c ^ (bytes[i] ?? 0)) & 0xff] ?? 0) ^ (c >>> 8)) >>> 0;
  }
  return (c ^ 0xffffffff) >>> 0;
}

function writeU32BE(target: Uint8Array, offset: number, value: number): void {
  target[offset] = (value >>> 24) & 0xff;
  target[offset + 1] = (value >>> 16) & 0xff;
  target[offset + 2] = (value >>> 8) & 0xff;
  target[offset + 3] = value & 0xff;
}

function asciiBytes(text: string): Uint8Array {
  const out = new Uint8Array(text.length);
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code > 0xff) {
      throw new Error(`PNG metadata must be Latin-1; found U+${code.toString(16)}`);
    }
    out[i] = code;
  }
  return out;
}

function concat(parts: Uint8Array[]): Uint8Array {
  let total = 0;
  for (const part of parts) total += part.length;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

/** Build one length/type/data/crc chunk. */
export function pngChunk(type: string, data: Uint8Array): Uint8Array {
  if (type.length !== 4) throw new Error("PNG chunk type must be exactly 4 ASCII bytes");
  const out = new Uint8Array(12 + data.length);
  writeU32BE(out, 0, data.length);
  const typeBytes = asciiBytes(type);
  out.set(typeBytes, 4);
  out.set(data, 8);
  const crc = crc32(out.subarray(4, 8 + data.length));
  writeU32BE(out, 8 + data.length, crc);
  return out;
}

function textChunk(keyword: string, text: string): Uint8Array {
  if (keyword.length === 0 || keyword.length > 79) {
    throw new Error("PNG tEXt keyword must be 1..79 bytes");
  }
  return pngChunk("tEXt", concat([asciiBytes(keyword), new Uint8Array([0x00]), asciiBytes(text)]));
}

function clamp(value: number, min: number, max: number): number {
  return value < min ? min : value > max ? max : value;
}

function shade(color: RGB, factor: number): RGB {
  return [
    clamp(Math.round(color[0] * factor), 0, 255),
    clamp(Math.round(color[1] * factor), 0, 255),
    clamp(Math.round(color[2] * factor), 0, 255),
  ];
}

class Raster {
  private readonly pixels: Uint8Array;

  constructor(
    readonly width: number,
    readonly height: number,
    background: RGB,
  ) {
    this.pixels = new Uint8Array(width * height * 3);
    for (let i = 0; i < width * height; i += 1) {
      this.pixels[i * 3] = background[0];
      this.pixels[i * 3 + 1] = background[1];
      this.pixels[i * 3 + 2] = background[2];
    }
  }

  set(x: number, y: number, color: RGB): void {
    if (x < 0 || y < 0 || x >= this.width || y >= this.height) return;
    const offset = (y * this.width + x) * 3;
    this.pixels[offset] = color[0];
    this.pixels[offset + 1] = color[1];
    this.pixels[offset + 2] = color[2];
  }

  fillRect(rect: PngRect): void {
    const x0 = clamp(Math.round(rect.x), 0, this.width);
    const y0 = clamp(Math.round(rect.y), 0, this.height);
    const x1 = clamp(Math.round(rect.x + rect.width), 0, this.width);
    const y1 = clamp(Math.round(rect.y + rect.height), 0, this.height);
    for (let y = y0; y < y1; y += 1) {
      for (let x = x0; x < x1; x += 1) this.set(x, y, rect.color);
    }
  }

  /** A 2px lighter border + one scanline of hatch texture gives blocks depth. */
  strokeRect(rect: PngRect, color: RGB): void {
    const x0 = clamp(Math.round(rect.x), 0, this.width - 1);
    const y0 = clamp(Math.round(rect.y), 0, this.height - 1);
    const x1 = clamp(Math.round(rect.x + rect.width) - 1, 0, this.width - 1);
    const y1 = clamp(Math.round(rect.y + rect.height) - 1, 0, this.height - 1);
    for (let x = x0; x <= x1; x += 1) {
      this.set(x, y0, color);
      this.set(x, y0 + 1, color);
      this.set(x, y1, color);
    }
    for (let y = y0; y <= y1; y += 1) {
      this.set(x0, y, color);
      this.set(x0 + 1, y, color);
      this.set(x1, y, color);
    }
  }

  drawLine(line: PngLine): void {
    const thickness = Math.max(1, Math.round(line.thickness ?? 1));
    const x0 = Math.round(line.x1);
    const y0 = Math.round(line.y1);
    const x1 = Math.round(line.x2);
    const y1 = Math.round(line.y2);
    const dx = Math.abs(x1 - x0);
    const dy = Math.abs(y1 - y0);
    const steps = Math.max(dx, dy, 1);
    for (let step = 0; step <= steps; step += 1) {
      const x = Math.round(x0 + ((x1 - x0) * step) / steps);
      const y = Math.round(y0 + ((y1 - y0) * step) / steps);
      const pad = Math.floor(thickness / 2);
      for (let oy = -pad; oy <= pad; oy += 1) {
        for (let ox = -pad; ox <= pad; ox += 1) this.set(x + ox, y + oy, line.color);
      }
    }
  }

  /** Filter byte 0 (None) per scanline, then raw RGB triples. */
  scanlines(): Uint8Array {
    const stride = this.width * 3 + 1;
    const out = new Uint8Array(stride * this.height);
    for (let y = 0; y < this.height; y += 1) {
      out[y * stride] = 0;
      out.set(this.pixels.subarray(y * this.width * 3, (y + 1) * this.width * 3), y * stride + 1);
    }
    return out;
  }
}

function ihdr(width: number, height: number): Uint8Array {
  const data = new Uint8Array(13);
  writeU32BE(data, 0, width);
  writeU32BE(data, 4, height);
  data[8] = 8; // bit depth
  data[9] = 2; // color type: truecolour RGB
  data[10] = 0; // compression: deflate
  data[11] = 0; // filter method
  data[12] = 0; // interlace: none
  return pngChunk("IHDR", data);
}

/** Encode a hermetic RGB PNG. Returns the complete file bytes. */
export function encodePng(spec: PngImageSpec): Uint8Array {
  const width = Math.round(spec.width);
  const height = Math.round(spec.height);
  if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0) {
    throw new Error("encodePng: width and height must be positive integers");
  }
  const raster = new Raster(width, height, spec.background);
  for (const rect of spec.rects ?? []) {
    raster.fillRect(rect);
    raster.strokeRect(rect, shade(rect.color, 1.45));
  }
  for (const line of spec.lines ?? []) raster.drawLine(line);

  const parts: Uint8Array[] = [PNG_SIGNATURE, ihdr(width, height)];
  const meta = spec.metadata ?? {};
  for (const [keyword, text] of Object.entries(meta)) parts.push(textChunk(keyword, text));
  parts.push(pngChunk("IDAT", new Uint8Array(deflateSync(raster.scanlines(), { level: 9 }))));
  parts.push(pngChunk("IEND", new Uint8Array(0)));
  return concat(parts);
}

export function toBase64(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("base64");
}

/** Cheap structural validation used by the demo and its tests. */
export function isPng(bytes: Uint8Array): boolean {
  if (bytes.length < PNG_SIGNATURE.length + 12) return false;
  for (let i = 0; i < PNG_SIGNATURE.length; i += 1) {
    if (bytes[i] !== PNG_SIGNATURE[i]) return false;
  }
  return bytes[12] === 0x49 && bytes[13] === 0x48 && bytes[14] === 0x44 && bytes[15] === 0x52; // IHDR
}
