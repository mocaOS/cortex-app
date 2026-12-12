/**
 * Raster image ingestion for `@mocaos/cortex-parsers`.
 *
 * Cortex v2 treats an image as an `EvidenceMedia` record, not an attachment
 * (`docs/v2/09` §5.1). L1.5 of `docs/v2/10` makes the ordering normative:
 *
 *   strip EXIF/metadata  →  sha256(clean bytes)  →  encrypt  →  record
 *
 * so the hash describes exactly the bytes that are stored and later served.
 * This module is therefore a *pure TypeScript* metadata stripper with no native
 * dependency and no image re-encoding: every byte of the pixel/scan payload is
 * preserved, only metadata containers are removed.
 *
 * Supported inputs: PNG, JPEG, WebP and GIF. SVG is deliberately absent — it
 * is markup, not a raster, and it is never served from the media route.
 */

import { createHash } from "node:crypto";

export type SupportedImageMimeType =
  | "image/png"
  | "image/jpeg"
  | "image/webp"
  | "image/gif";

export interface ImageStripOptions {
  /** Input ceiling in bytes (default 64 MiB). */
  maxBytes?: number;
}

export interface ImageMetadataStripResult {
  /** Bytes after metadata stripping; image payload bytes are unchanged. */
  cleanBytes: Uint8Array;
  mimeType: SupportedImageMimeType;
  /** Human-readable labels of every removed segment/chunk. */
  strippedSegments: string[];
  width?: number;
  height?: number;
  /** SHA-256 hex digest computed over `cleanBytes` (never the original). */
  sha256: string;
}

export interface ParsedImageMedia extends ImageMetadataStripResult {
  /** Human-readable title derived from the filename. */
  title: string;
  /** Text stand-in for embedded by text-only embedders/rerankers. */
  caption: string;
  /** Descriptive fallback Markdown for callers that need a document body. */
  markdown: string;
  warnings: string[];
  /** Size of the input before stripping. */
  originalByteLength: number;
}

const DEFAULT_MAX_BYTES = 64 * 1024 * 1024;

const IMAGE_EXTENSIONS: Record<string, SupportedImageMimeType> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  webp: "image/webp",
  gif: "image/gif",
};

const SUPPORTED_MIME_TYPES = new Set<string>([
  "image/png",
  "image/jpeg",
  "image/webp",
  "image/gif",
]);

const MIME_LABELS: Record<SupportedImageMimeType, string> = {
  "image/png": "PNG",
  "image/jpeg": "JPEG",
  "image/webp": "WebP",
  "image/gif": "GIF",
};

export const SUPPORTED_IMAGE_MIME_TYPES: readonly SupportedImageMimeType[] = [
  "image/png",
  "image/jpeg",
  "image/webp",
  "image/gif",
];

function concatBytes(parts: Uint8Array[]): Uint8Array {
  let total = 0;
  for (const part of parts) total += part.byteLength;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.byteLength;
  }
  return out;
}

function ascii(bytes: Uint8Array, start: number, end: number): string {
  let out = "";
  for (let index = start; index < Math.min(end, bytes.byteLength); index += 1) {
    out += String.fromCharCode(bytes[index] as number);
  }
  return out;
}

function startsWithBytes(bytes: Uint8Array, signature: readonly number[]): boolean {
  if (bytes.byteLength < signature.length) return false;
  return signature.every((value, index) => bytes[index] === value);
}

function readUInt16BE(bytes: Uint8Array, offset: number): number {
  return ((bytes[offset] as number) << 8) | (bytes[offset + 1] as number);
}

function readUInt16LE(bytes: Uint8Array, offset: number): number {
  return (bytes[offset] as number) | ((bytes[offset + 1] as number) << 8);
}

function readUInt24LE(bytes: Uint8Array, offset: number): number {
  return (
    (bytes[offset] as number) |
    ((bytes[offset + 1] as number) << 8) |
    ((bytes[offset + 2] as number) << 16)
  );
}

function readUInt32BE(bytes: Uint8Array, offset: number): number {
  return (
    (((bytes[offset] as number) << 24) >>> 0) +
    ((bytes[offset + 1] as number) << 16) +
    ((bytes[offset + 2] as number) << 8) +
    (bytes[offset + 3] as number)
  );
}

function readUInt32LE(bytes: Uint8Array, offset: number): number {
  return (
    (bytes[offset] as number) +
    ((bytes[offset + 1] as number) << 8) +
    ((bytes[offset + 2] as number) << 16) +
    (((bytes[offset + 3] as number) << 24) >>> 0)
  );
}

function writeUInt32LE(bytes: Uint8Array, offset: number, value: number): void {
  bytes[offset] = value & 0xff;
  bytes[offset + 1] = (value >>> 8) & 0xff;
  bytes[offset + 2] = (value >>> 16) & 0xff;
  bytes[offset + 3] = (value >>> 24) & 0xff;
}

/** Normalize a declared MIME type (`image/jpg` → `image/jpeg`, params dropped). */
export function normalizeImageMimeType(
  mimeType: string | undefined | null,
): SupportedImageMimeType | undefined {
  if (typeof mimeType !== "string") return undefined;
  const base = mimeType.split(";")[0]?.trim().toLowerCase() ?? "";
  if (base === "image/jpg" || base === "image/pjpeg") return "image/jpeg";
  if (SUPPORTED_MIME_TYPES.has(base)) return base as SupportedImageMimeType;
  return undefined;
}

/** Infer the MIME type from a filename's extension. */
export function inferImageMimeType(
  filename: string,
): SupportedImageMimeType | undefined {
  const extension = filename.includes(".")
    ? (filename.split(".").pop() ?? "").toLowerCase()
    : "";
  return IMAGE_EXTENSIONS[extension];
}

/** True when an extension or declared MIME identifies a supported raster. */
export function isSupportedImage(
  filename: string,
  declaredMimeType?: string | null,
): boolean {
  return (
    inferImageMimeType(filename) !== undefined ||
    normalizeImageMimeType(declaredMimeType) !== undefined
  );
}

function sniffMimeType(bytes: Uint8Array): SupportedImageMimeType | undefined {
  if (startsWithBytes(bytes, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) {
    return "image/png";
  }
  if (startsWithBytes(bytes, [0xff, 0xd8, 0xff])) return "image/jpeg";
  if (startsWithBytes(bytes, [0x47, 0x49, 0x46, 0x38])) return "image/gif";
  if (
    bytes.byteLength >= 12 &&
    ascii(bytes, 0, 4) === "RIFF" &&
    ascii(bytes, 8, 12) === "WEBP"
  ) {
    return "image/webp";
  }
  return undefined;
}

/** Dimensions carried by the image header, when the format exposes them. */
export function imageDimensions(
  bytes: Uint8Array,
  mimeType?: SupportedImageMimeType,
): { width?: number; height?: number } {
  const mime = mimeType ?? sniffMimeType(bytes);
  if (mime === undefined) return {};
  try {
    switch (mime) {
      case "image/png": {
        if (bytes.byteLength < 24 || ascii(bytes, 12, 16) !== "IHDR") return {};
        return { width: readUInt32BE(bytes, 16), height: readUInt32BE(bytes, 20) };
      }
      case "image/jpeg": {
        return jpegDimensions(bytes);
      }
      case "image/webp": {
        return webpDimensions(bytes);
      }
      case "image/gif": {
        if (bytes.byteLength < 10) return {};
        return { width: readUInt16LE(bytes, 6), height: readUInt16LE(bytes, 8) };
      }
      default:
        return {};
    }
  } catch {
    return {};
  }
}

// ---------------------------------------------------------------------------
// JPEG
// ---------------------------------------------------------------------------

/**
 * Markers removed from a JPEG:
 *   APP1  (0xFFE1) — EXIF, GPS, XMP and camera provenance
 *   APP13 (0xFFED) — IPTC / Photoshop resource blocks
 *   COM   (0xFFFE) — free-text comments
 *
 * APP0 (JFIF) and APP2 (ICC colour profile) survive: they are structural.
 * The SOS header and every entropy-coded byte after it are copied verbatim, so
 * the scan data stays byte-identical.
 */
function stripJpeg(bytes: Uint8Array): {
  cleanBytes: Uint8Array;
  strippedSegments: string[];
  width?: number;
  height?: number;
} {
  const parts: Uint8Array[] = [bytes.subarray(0, 2)];
  const strippedSegments: string[] = [];
  let width: number | undefined;
  let height: number | undefined;
  let index = 2;

  while (index + 1 < bytes.byteLength) {
    if (bytes[index] !== 0xff) {
      // Not a marker boundary (tolerant: keep the remainder verbatim).
      parts.push(bytes.subarray(index));
      index = bytes.byteLength;
      break;
    }
    let markerIndex = index + 1;
    while (markerIndex < bytes.byteLength && bytes[markerIndex] === 0xff) {
      markerIndex += 1;
    }
    if (markerIndex >= bytes.byteLength) {
      parts.push(bytes.subarray(index));
      index = bytes.byteLength;
      break;
    }
    const marker = bytes[markerIndex] as number;

    // Start of scan: everything from here (header + entropy data + EOI) is
    // opaque to a metadata stripper.
    if (marker === 0xda) {
      parts.push(bytes.subarray(index));
      index = bytes.byteLength;
      break;
    }
    // End of image, restart markers and TEM are standalone.
    if (marker === 0xd9) {
      parts.push(bytes.subarray(index));
      index = bytes.byteLength;
      break;
    }
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      parts.push(bytes.subarray(index, markerIndex + 1));
      index = markerIndex + 1;
      continue;
    }

    if (markerIndex + 2 >= bytes.byteLength) {
      parts.push(bytes.subarray(index));
      index = bytes.byteLength;
      break;
    }
    const segmentLength = readUInt16BE(bytes, markerIndex + 1);
    const segmentEnd = markerIndex + 1 + segmentLength;
    if (segmentLength < 2 || segmentEnd > bytes.byteLength) {
      parts.push(bytes.subarray(index));
      index = bytes.byteLength;
      break;
    }

    if (marker === 0xe1) {
      strippedSegments.push("APP1(EXIF/XMP)");
    } else if (marker === 0xed) {
      strippedSegments.push("APP13(IPTC)");
    } else if (marker === 0xfe) {
      strippedSegments.push("COM");
    } else {
      parts.push(bytes.subarray(index, segmentEnd));
      // SOF0…SOF15 (except DHT C4, JPG C8, DAC CC) carry dimensions.
      if (
        marker >= 0xc0 &&
        marker <= 0xcf &&
        marker !== 0xc4 &&
        marker !== 0xc8 &&
        marker !== 0xcc
      ) {
        const payload = markerIndex + 3;
        if (payload + 4 < segmentEnd) {
          height = readUInt16BE(bytes, payload + 1);
          width = readUInt16BE(bytes, payload + 3);
        }
      }
    }
    index = segmentEnd;
  }

  return {
    cleanBytes: concatBytes(parts),
    strippedSegments,
    ...(width !== undefined ? { width } : {}),
    ...(height !== undefined ? { height } : {}),
  };
}

function jpegDimensions(bytes: Uint8Array): { width?: number; height?: number } {
  let index = 2;
  while (index + 1 < bytes.byteLength) {
    if (bytes[index] !== 0xff) return {};
    let markerIndex = index + 1;
    while (markerIndex < bytes.byteLength && bytes[markerIndex] === 0xff) markerIndex += 1;
    if (markerIndex >= bytes.byteLength) return {};
    const marker = bytes[markerIndex] as number;
    if (marker === 0xda || marker === 0xd9) return {};
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      index = markerIndex + 1;
      continue;
    }
    if (markerIndex + 2 >= bytes.byteLength) return {};
    const segmentLength = readUInt16BE(bytes, markerIndex + 1);
    const segmentEnd = markerIndex + 1 + segmentLength;
    if (segmentLength < 2 || segmentEnd > bytes.byteLength) return {};
    if (
      marker >= 0xc0 &&
      marker <= 0xcf &&
      marker !== 0xc4 &&
      marker !== 0xc8 &&
      marker !== 0xcc
    ) {
      const payload = markerIndex + 3;
      if (payload + 4 < segmentEnd) {
        return {
          height: readUInt16BE(bytes, payload + 1),
          width: readUInt16BE(bytes, payload + 3),
        };
      }
      return {};
    }
    index = segmentEnd;
  }
  return {};
}

// ---------------------------------------------------------------------------
// PNG
// ---------------------------------------------------------------------------

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a] as const;

/** Ancillary chunks that carry text, EXIF or timestamps. Structural ancillary
 * chunks (`gAMA`, `cHRM`, `sRGB`, `iCCP`, `pHYs`, `tRNS`) survive untouched. */
const PNG_STRIP_CHUNKS = new Set(["eXIf", "tEXt", "zTXt", "iTXt", "tIME"]);

function stripPng(bytes: Uint8Array): {
  cleanBytes: Uint8Array;
  strippedSegments: string[];
  width?: number;
  height?: number;
} {
  const parts: Uint8Array[] = [bytes.subarray(0, 8)];
  const strippedSegments: string[] = [];
  let width: number | undefined;
  let height: number | undefined;
  let index = 8;
  while (index + 8 <= bytes.byteLength) {
    const length = readUInt32BE(bytes, index);
    const type = ascii(bytes, index + 4, index + 8);
    const chunkEnd = index + 12 + length;
    if (chunkEnd > bytes.byteLength || chunkEnd < index + 12) {
      parts.push(bytes.subarray(index));
      index = bytes.byteLength;
      break;
    }
    if (type === "IHDR" && length >= 8) {
      width = readUInt32BE(bytes, index + 8);
      height = readUInt32BE(bytes, index + 12);
    }
    if (PNG_STRIP_CHUNKS.has(type)) {
      strippedSegments.push(type);
    } else {
      parts.push(bytes.subarray(index, chunkEnd));
    }
    index = chunkEnd;
    if (type === "IEND") break;
  }
  if (index < bytes.byteLength) parts.push(bytes.subarray(index));
  return {
    cleanBytes: concatBytes(parts),
    strippedSegments,
    ...(width !== undefined ? { width } : {}),
    ...(height !== undefined ? { height } : {}),
  };
}

// ---------------------------------------------------------------------------
// WebP
// ---------------------------------------------------------------------------

function stripWebp(bytes: Uint8Array): {
  cleanBytes: Uint8Array;
  strippedSegments: string[];
  width?: number;
  height?: number;
} {
  const parts: Uint8Array[] = [bytes.subarray(0, 12)];
  const strippedSegments: string[] = [];
  let width: number | undefined;
  let height: number | undefined;
  let index = 12;
  while (index + 8 <= bytes.byteLength) {
    const fourcc = ascii(bytes, index, index + 4);
    const size = readUInt32LE(bytes, index + 4);
    const dataStart = index + 8;
    const chunkEnd = dataStart + size;
    if (chunkEnd > bytes.byteLength) {
      parts.push(bytes.subarray(index));
      index = bytes.byteLength;
      break;
    }
    const paddedEnd = chunkEnd + (size % 2);
    const copiedEnd = Math.min(paddedEnd, bytes.byteLength);
    if (fourcc === "EXIF" || fourcc === "XMP ") {
      strippedSegments.push(fourcc === "EXIF" ? "EXIF" : "XMP");
    } else {
      parts.push(bytes.subarray(index, copiedEnd));
      if (fourcc === "VP8X" && size >= 10) {
        width = readUInt24LE(bytes, dataStart + 4) + 1;
        height = readUInt24LE(bytes, dataStart + 7) + 1;
      } else if (fourcc === "VP8L" && size >= 5 && width === undefined) {
        const b0 = bytes[dataStart + 1] as number;
        const b1 = bytes[dataStart + 2] as number;
        const b2 = bytes[dataStart + 3] as number;
        const b3 = bytes[dataStart + 4] as number;
        width = 1 + (b0 | ((b1 & 0x3f) << 8));
        height = 1 + (((b1 & 0xc0) >> 6) | (b2 << 2) | ((b3 & 0x0f) << 10));
      } else if (fourcc === "VP8 " && size >= 10 && width === undefined) {
        const keyframe = (bytes[dataStart] as number) & 0x01;
        if (keyframe === 0 && readUInt24LE(bytes, dataStart + 3) === 0x2a019d) {
          width = readUInt16LE(bytes, dataStart + 6) & 0x3fff;
          height = readUInt16LE(bytes, dataStart + 8) & 0x3fff;
        }
      }
    }
    index = paddedEnd;
  }
  if (index < bytes.byteLength) parts.push(bytes.subarray(index));
  const cleanBytes = concatBytes(parts);
  // RIFF size = file length − 8; metadata chunks changed that length.
  writeUInt32LE(cleanBytes, 4, cleanBytes.byteLength - 8);
  // A VP8X header advertises which optional chunks follow. Clearing the EXIF
  // (0x08) and XMP (0x04) bits keeps the stripped file spec-compliant; every
  // other flag (alpha, animation, ICC) is left exactly as authored.
  if (strippedSegments.length > 0) {
    const cleared =
      (strippedSegments.includes("EXIF") ? 0x08 : 0) |
      (strippedSegments.includes("XMP") ? 0x04 : 0);
    if (cleared !== 0) clearVp8xFlags(cleanBytes, cleared);
  }
  return {
    cleanBytes,
    strippedSegments,
    ...(width !== undefined && width > 0 ? { width } : {}),
    ...(height !== undefined && height > 0 ? { height } : {}),
  };
}

/** Clear bits in the first VP8X chunk's flags byte of an already-clean WebP. */
function clearVp8xFlags(cleanBytes: Uint8Array, flags: number): void {
  let offset = 12;
  while (offset + 8 <= cleanBytes.byteLength) {
    const fourcc = ascii(cleanBytes, offset, offset + 4);
    const size = readUInt32LE(cleanBytes, offset + 4);
    const dataStart = offset + 8;
    if (dataStart + size > cleanBytes.byteLength) return;
    if (fourcc === "VP8X" && size >= 10) {
      cleanBytes[dataStart] = (cleanBytes[dataStart] as number) & ~flags & 0xff;
      return;
    }
    offset = dataStart + size + (size % 2);
  }
}

function webpDimensions(bytes: Uint8Array): { width?: number; height?: number } {
  let index = 12;
  while (index + 8 <= bytes.byteLength) {
    const fourcc = ascii(bytes, index, index + 4);
    const size = readUInt32LE(bytes, index + 4);
    const dataStart = index + 8;
    if (dataStart + size > bytes.byteLength) return {};
    if (fourcc === "VP8X" && size >= 10) {
      return {
        width: readUInt24LE(bytes, dataStart + 4) + 1,
        height: readUInt24LE(bytes, dataStart + 7) + 1,
      };
    }
    if (fourcc === "VP8L" && size >= 5) {
      const b0 = bytes[dataStart + 1] as number;
      const b1 = bytes[dataStart + 2] as number;
      const b2 = bytes[dataStart + 3] as number;
      const b3 = bytes[dataStart + 4] as number;
      return {
        width: 1 + (b0 | ((b1 & 0x3f) << 8)),
        height: 1 + (((b1 & 0xc0) >> 6) | (b2 << 2) | ((b3 & 0x0f) << 10)),
      };
    }
    if (fourcc === "VP8 " && size >= 10) {
      const keyframe = (bytes[dataStart] as number) & 0x01;
      if (keyframe === 0 && readUInt24LE(bytes, dataStart + 3) === 0x2a019d) {
        return {
          width: readUInt16LE(bytes, dataStart + 6) & 0x3fff,
          height: readUInt16LE(bytes, dataStart + 8) & 0x3fff,
        };
      }
    }
    index = dataStart + size + (size % 2);
  }
  return {};
}

// ---------------------------------------------------------------------------
// GIF
// ---------------------------------------------------------------------------

function gifSubBlocks(
  bytes: Uint8Array,
  start: number,
): { next: number; parts: Uint8Array[] } {
  const parts: Uint8Array[] = [];
  let index = start;
  while (index < bytes.byteLength) {
    const size = bytes[index] as number;
    if (size === 0) {
      parts.push(bytes.subarray(index, index + 1));
      return { next: index + 1, parts };
    }
    const end = index + 1 + size;
    if (end > bytes.byteLength) {
      parts.push(bytes.subarray(index));
      return { next: bytes.byteLength, parts };
    }
    parts.push(bytes.subarray(index, end));
    index = end;
  }
  return { next: index, parts };
}

function stripGif(bytes: Uint8Array): {
  cleanBytes: Uint8Array;
  strippedSegments: string[];
  width?: number;
  height?: number;
} {
  const parts: Uint8Array[] = [];
  const strippedSegments: string[] = [];
  const hasGifSignature =
    bytes.byteLength >= 6 &&
    (ascii(bytes, 0, 6) === "GIF87a" || ascii(bytes, 0, 6) === "GIF89a");
  if (!hasGifSignature || bytes.byteLength < 10) {
    // Truncated/adversarial input: never read width/height out of bounds and
    // never throw in a batch — the bytes simply pass through unstripped.
    return { cleanBytes: bytes, strippedSegments };
  }
  const width = readUInt16LE(bytes, 6);
  const height = readUInt16LE(bytes, 8);
  const packed = bytes[10] as number;
  const colorTableBytes = packed & 0x80 ? 3 * 2 ** ((packed & 0x07) + 1) : 0;
  const headerEnd = Math.min(13 + colorTableBytes, bytes.byteLength);
  parts.push(bytes.subarray(0, headerEnd));
  let index = headerEnd;

  while (index < bytes.byteLength) {
    const block = bytes[index] as number;
    if (block === 0x3b) {
      parts.push(bytes.subarray(index));
      index = bytes.byteLength;
      break;
    }
    if (block === 0x21 && index + 1 < bytes.byteLength) {
      const label = bytes[index + 1] as number;
      const sub = gifSubBlocks(bytes, index + 2);
      if (label === 0xfe) {
        strippedSegments.push("CommentExtension");
        index = sub.next;
        continue;
      }
      if (label === 0xff) {
        // Application extension: XMP lives here (`XMP DataXMP`).
        const first = sub.parts[0];
        const identifier =
          first && first.byteLength > 1 ? ascii(first, 1, first.byteLength) : "";
        if (identifier.startsWith("XMP")) {
          strippedSegments.push("ApplicationExtension(XMP)");
          index = sub.next;
          continue;
        }
      }
      parts.push(bytes.subarray(index, index + 2), ...sub.parts);
      index = sub.next;
      continue;
    }
    if (block === 0x2c && index + 10 <= bytes.byteLength) {
      const imagePacked = bytes[index + 9] as number;
      const localTableBytes = imagePacked & 0x80 ? 3 * 2 ** ((imagePacked & 0x07) + 1) : 0;
      const descriptorEnd = index + 10 + localTableBytes;
      if (descriptorEnd > bytes.byteLength) {
        parts.push(bytes.subarray(index));
        index = bytes.byteLength;
        break;
      }
      const minCodeSize = descriptorEnd < bytes.byteLength ? 1 : 0;
      const sub = gifSubBlocks(bytes, descriptorEnd + minCodeSize);
      parts.push(bytes.subarray(index, descriptorEnd + minCodeSize), ...sub.parts);
      index = sub.next;
      continue;
    }
    // Unknown structure: keep the remainder byte-intact.
    parts.push(bytes.subarray(index));
    index = bytes.byteLength;
  }

  return {
    cleanBytes: concatBytes(parts),
    strippedSegments,
    ...(width > 0 ? { width } : {}),
    ...(height > 0 ? { height } : {}),
  };
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/**
 * Remove EXIF/XMP/comment metadata **before** hashing (`docs/v2/10` L1.5).
 *
 * Returns the clean bytes, the surviving MIME type, the removed segment labels,
 * the raster dimensions and `sha256(cleanBytes)`. Image payload bytes are
 * preserved — no re-encoding is performed.
 */
export function stripImageMetadata(
  bytes: Uint8Array,
  mimeType: string,
  options: ImageStripOptions = {},
): ImageMetadataStripResult {
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;
  if (bytes.byteLength > maxBytes) {
    throw new Error(
      `image is ${bytes.byteLength} bytes, above the ${maxBytes} byte ingestion cap`,
    );
  }
  const mime = normalizeImageMimeType(mimeType) ?? sniffMimeType(bytes);
  if (mime === undefined) {
    throw new Error(`unsupported image type ${mimeType}`);
  }
  const stripped =
    mime === "image/png"
      ? stripPng(bytes)
      : mime === "image/jpeg"
        ? stripJpeg(bytes)
        : mime === "image/webp"
          ? stripWebp(bytes)
          : stripGif(bytes);
  const sha256 = createHash("sha256").update(stripped.cleanBytes).digest("hex");
  return {
    cleanBytes: stripped.cleanBytes,
    mimeType: mime,
    strippedSegments: stripped.strippedSegments,
    ...(stripped.width !== undefined ? { width: stripped.width } : {}),
    ...(stripped.height !== undefined ? { height: stripped.height } : {}),
    sha256,
  };
}

function humanizeFilename(filename: string): string {
  const base = filename
    .split("/")
    .pop()
    ?.replace(/\.[^.]+$/u, "")
    .replace(/[_-]+/gu, " ")
    .trim();
  return base && base.length > 0 ? base : "Untitled image";
}

/** Error shape server routes map to `400 invalid_image`. */
function invalidImage(message: string): Error {
  const error = new Error(message);
  (error as Error & { code?: string }).code = "invalid_image";
  return error;
}

function formatBytes(value: number): string {
  if (value >= 1024 * 1024) return `${(value / (1024 * 1024)).toFixed(2)} MiB`;
  if (value >= 1024) return `${(value / 1024).toFixed(1)} KiB`;
  return `${value} B`;
}

/**
 * Parse an image upload into a descriptive fallback document plus `media`
 * metadata. The returned `sha256` is computed over the stripped bytes.
 */
export function parseImageMedia(
  bytes: Uint8Array,
  filename: string,
  options: ImageStripOptions & { mimeType?: string; caption?: string } = {},
): ParsedImageMedia {
  const declared =
    normalizeImageMimeType(options.mimeType) ?? inferImageMimeType(filename);
  // Never trust an extension or content type: an `<svg><script>` renamed to
  // `.png` must fail here, not be stored as `image/png`.
  const sniffed = sniffMimeType(bytes);
  if (sniffed === undefined) {
    throw invalidImage(`${filename} is not a recognised PNG/JPEG/WebP/GIF raster`);
  }
  if (declared !== undefined && declared !== sniffed) {
    throw invalidImage(
      `${filename} declares ${declared} but its magic bytes are ${sniffed}`,
    );
  }
  const stripped = stripImageMetadata(bytes, sniffed, options);
  const title = humanizeFilename(filename);
  const dimensions =
    stripped.width !== undefined && stripped.height !== undefined
      ? `${stripped.width}×${stripped.height}`
      : "dimensions unknown";
  const caption =
    options.caption?.trim() ||
    `${title} (${MIME_LABELS[stripped.mimeType]}, ${dimensions})`;
  const warnings: string[] = [];
  if (stripped.strippedSegments.length === 0) {
    warnings.push("Image carried no removable EXIF/metadata segments");
  }
  if (bytes.byteLength !== stripped.cleanBytes.byteLength) {
    warnings.push(
      `Metadata stripped: ${bytes.byteLength - stripped.cleanBytes.byteLength} bytes removed`,
    );
  }
  const lines = [
    `# ${title}`,
    "",
    `Image evidence · ${stripped.mimeType} · ${dimensions}`,
    "",
    `- Original size: ${formatBytes(bytes.byteLength)}`,
    `- Stored size: ${formatBytes(stripped.cleanBytes.byteLength)}`,
    `- Media SHA-256: \`${stripped.sha256}\``,
    `- Metadata stripped: ${
      stripped.strippedSegments.length > 0
        ? stripped.strippedSegments.join(", ")
        : "none"
    }`,
  ];
  return {
    ...stripped,
    title,
    caption,
    markdown: lines.join("\n"),
    warnings,
    originalByteLength: bytes.byteLength,
  };
}

/** True when `bytes` carries a recognisable raster signature. */
export function isImageBytes(bytes: Uint8Array): boolean {
  return sniffMimeType(bytes) !== undefined;
}

export { sniffMimeType };
