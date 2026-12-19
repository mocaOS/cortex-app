/**
 * Wave V2 (oracle) — bounded pure-TS JPEG→PNG rescue end-to-end through the
 * vision worker, plus safety-bound rejections and bundle purity.
 *
 * Fixtures are ported self-contained from the v-codec baseline JPEG fixture
 * builder (128×128 4:4:4 quadrant baseline JPEG with embedded ICC APP2 and
 * injected unsupported `0x99` marker / truncation variants).
 */

import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inflateSync } from "node:zlib";

import { sha256Hex, type PrincipalKeypair } from "@mocaos/cortex-core";

import { CompilerLlmError, type CompilerFetch } from "../src/llm.ts";
import {
  JPEG_RESCUE_CODEC,
  JPEG_RESCUE_MIN_PARTIAL_MCU_COVERAGE,
  JPEG_RESCUE_TRANSFORM,
  JpegRescueError,
  rescueJpegToPng,
} from "../src/jpeg-rescue.ts";
import {
  OpenAICompatibleVisionClient,
  VISION_PROMPT_HASH,
  VISION_RESCUE_CODEC,
  VISION_RESCUE_PARTIAL_TRANSFORM,
  VISION_RESCUE_TRANSFORM,
  VisionBackfillWorker,
  rescuePromptHash,
  type VisionCaptionCacheRecord,
  type VisionCaptionCacheWrite,
  type VisionCaptionPayload,
  type VisionCaptionRequestOptions,
  type VisionEnginePort,
  type VisionImageBlob,
  type VisionImageInput,
  type VisionLlmClient,
  type VisionPendingImage,
  type VisionStorePort,
} from "../src/vision.ts";

/* ------------------------------------------------------------------ fixture */

const SCOPE = "scope:v2-rescue-oracle";
const NOW = 1_700_000_000_000;

const SIGNER: PrincipalKeypair = {
  principalId: "agent:v2-rescue",
  kind: "agent",
  publicKeyPem: "-----BEGIN PUBLIC KEY-----v2-rescue",
  privateKeyPem: "-----BEGIN PRIVATE KEY-----v2-rescue",
  keyId: "key-v2-rescue",
};

const LEAK_BASE64 = Buffer.from("PRIVATE-RESCUE-BYTES-DO-NOT-STORE").toString("base64");

function sha256Bytes(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

// Self-authored offline baseline JPEG (128×128, 4:4:4, quality 85, SOF0).
const BASE_JPEG_BASE64 =
  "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" +
  "aLC0aAO/S6prD9SGClnvg+e/H4mRoP/Z";

const BASE_JPEG = new Uint8Array(Buffer.from(BASE_JPEG_BASE64, "base64"));
const EXPECTED_QUADRANT_MEANS: ReadonlyArray<ReadonlyArray<number>> = [
  [220, 40, 40],
  [40, 200, 60],
  [40, 80, 220],
  [230, 220, 40],
];

function concat(...parts: Uint8Array[]): Uint8Array {
  const total = parts.reduce((sum, part) => sum + part.byteLength, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.byteLength;
  }
  return out;
}

function text(value: string): Uint8Array {
  return new TextEncoder().encode(value);
}

function writeAscii(target: Uint8Array, offset: number, value: string): void {
  for (let i = 0; i < value.length; i += 1) target[offset + i] = value.charCodeAt(i);
}

function syntheticIccProfile(): Uint8Array {
  const icc = new Uint8Array(132);
  const view = new DataView(icc.buffer);
  view.setUint32(0, 132);
  writeAscii(icc, 4, "lcms");
  view.setUint32(8, 0x04300000);
  writeAscii(icc, 12, "mntr");
  writeAscii(icc, 16, "RGB ");
  writeAscii(icc, 20, "XYZ ");
  view.setUint16(24, 2026);
  view.setUint16(26, 12);
  view.setUint16(28, 19);
  view.setUint16(30, 12);
  view.setUint16(32, 0);
  view.setUint16(34, 0);
  writeAscii(icc, 36, "acsp");
  writeAscii(icc, 40, "APPL");
  view.setUint32(64, 0);
  view.setUint32(68, 0x0000f6d6);
  view.setUint32(72, 0x00010000);
  view.setUint32(76, 0x0000d32d);
  view.setUint32(128, 0);
  return icc;
}

const ICC_PROFILE = syntheticIccProfile();

function jpegSegment(marker: number, payload: Uint8Array): Uint8Array {
  const length = payload.byteLength + 2;
  return concat(Uint8Array.from([0xff, marker, (length >> 8) & 0xff, length & 0xff]), payload);
}

function app2IccSegment(icc: Uint8Array): Uint8Array {
  return jpegSegment(0xe2, concat(text("ICC_PROFILE\0"), Uint8Array.from([1, 1]), icc));
}

function insertAfterSoi(jpeg: Uint8Array, segment: Uint8Array): Uint8Array {
  return concat(jpeg.subarray(0, 2), segment, jpeg.subarray(2));
}

interface JpegSections {
  app2End: number;
  sosStart: number;
  entropyStart: number;
  eoiStart: number;
}

function locateSections(jpeg: Uint8Array): JpegSections {
  let index = 2;
  let app2End = -1;
  let sosStart = -1;
  let entropyStart = -1;
  while (index + 3 < jpeg.byteLength) {
    if (jpeg[index] !== 0xff) throw new Error("lost marker sync");
    let markerIndex = index + 1;
    while (markerIndex < jpeg.byteLength && jpeg[markerIndex] === 0xff) markerIndex += 1;
    const marker = jpeg[markerIndex] as number;
    if (marker === 0xda) {
      sosStart = index;
      const length = ((jpeg[markerIndex + 1] as number) << 8) | (jpeg[markerIndex + 2] as number);
      entropyStart = markerIndex + 1 + length;
      break;
    }
    if (marker === 0xd9) break;
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      index = markerIndex + 1;
      continue;
    }
    const length = ((jpeg[markerIndex + 1] as number) << 8) | (jpeg[markerIndex + 2] as number);
    const end = markerIndex + 1 + length;
    if (marker === 0xe2 && app2End < 0) app2End = end;
    index = end;
  }
  const eoiStart = jpeg.byteLength - 2;
  if (app2End < 0 || sosStart < 0 || entropyStart < 0) throw new Error("unexpected control layout");
  if (jpeg[eoiStart] !== 0xff || jpeg[eoiStart + 1] !== 0xd9) throw new Error("missing EOI");
  return { app2End, sosStart, entropyStart, eoiStart };
}

interface CodecFixtures {
  cleanWithIcc: Uint8Array;
  malformedHeader0x99: Uint8Array;
  malformedInScan0x99: Uint8Array;
  malformedAfterScan0x99: Uint8Array;
  prematureEnd: Uint8Array;
  slightlyTruncatedWith0x99: Uint8Array;
  heavilyTruncated: Uint8Array;
}

function buildCodecFixtures(): CodecFixtures {
  const cleanWithIcc = insertAfterSoi(BASE_JPEG, app2IccSegment(ICC_PROFILE));
  const { app2End, entropyStart, eoiStart } = locateSections(cleanWithIcc);
  const unsupportedSegment = Uint8Array.from([0xff, 0x99, 0x00, 0x04, 0x00, 0x00]);
  const malformedHeader0x99 = concat(
    cleanWithIcc.subarray(0, app2End),
    unsupportedSegment,
    cleanWithIcc.subarray(app2End),
  );
  const midScan = entropyStart + Math.floor((eoiStart - entropyStart) / 2);
  const malformedInScan0x99 = concat(
    cleanWithIcc.subarray(0, midScan),
    Uint8Array.from([0xff, 0x99]),
    cleanWithIcc.subarray(midScan),
  );
  const malformedAfterScan0x99 = concat(
    cleanWithIcc.subarray(0, eoiStart),
    Uint8Array.from([0xff, 0x99]),
    cleanWithIcc.subarray(eoiStart),
  );
  const prematureEnd = cleanWithIcc.subarray(0, cleanWithIcc.byteLength - 256);
  // ~6% tail truncated with an in-scan 0x99, like the corrupt EPUB JPEG:
  // decodes well above the 0.80 MCU coverage floor.
  const slightlyTruncatedWith0x99 = malformedInScan0x99.subarray(
    0,
    Math.floor(malformedInScan0x99.byteLength * 0.94),
  );
  // Truncated at 40%: far below the 0.80 floor, must still fail closed.
  const heavilyTruncated = cleanWithIcc.subarray(
    0,
    Math.floor(cleanWithIcc.byteLength * 0.4),
  );
  return {
    cleanWithIcc,
    malformedHeader0x99,
    malformedInScan0x99,
    malformedAfterScan0x99,
    prematureEnd,
    slightlyTruncatedWith0x99,
    heavilyTruncated,
  };
}

const FIXTURES = buildCodecFixtures();

/** Finds the SOF marker offset (`FF <marker>`) in the header (before SOS). */
function findSofMarkerOffset(jpeg: Uint8Array, marker = 0xc0): number {
  for (let i = 2; i + 1 < jpeg.byteLength; i += 1) {
    if (jpeg[i] === 0xff && jpeg[i + 1] === marker) return i;
    if (jpeg[i] === 0xff && jpeg[i + 1] === 0xda) break;
  }
  throw new Error(`SOF marker 0x${marker.toString(16)} not found`);
}

function patchSofDimensions(jpeg: Uint8Array, width: number, height: number): Uint8Array {
  const out = jpeg.slice();
  const at = findSofMarkerOffset(out, 0xc0);
  out[at + 5] = (height >> 8) & 0xff;
  out[at + 6] = height & 0xff;
  out[at + 7] = (width >> 8) & 0xff;
  out[at + 8] = width & 0xff;
  return out;
}

function toProgressiveSof2(jpeg: Uint8Array): Uint8Array {
  const out = jpeg.slice();
  const at = findSofMarkerOffset(out, 0xc0);
  out[at + 1] = 0xc2;
  return out;
}

/* ------------------------------------------------------------- PNG decoding */

function readU32Be(bytes: Uint8Array, offset: number): number {
  return (
    ((bytes[offset] as number) << 24) |
    ((bytes[offset + 1] as number) << 16) |
    ((bytes[offset + 2] as number) << 8) |
    (bytes[offset + 3] as number)
  ) >>> 0;
}

function decodeRgbPng(png: Uint8Array): { width: number; height: number; rgb: Uint8Array } {
  expect(Buffer.from(png.subarray(0, 8)).toString("hex")).toBe("89504e470d0a1a0a");
  let offset = 8;
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  const idatParts: Uint8Array[] = [];
  while (offset + 12 <= png.byteLength) {
    const length = readU32Be(png, offset);
    const type = Buffer.from(png.subarray(offset + 4, offset + 8)).toString("ascii");
    const data = png.subarray(offset + 8, offset + 8 + length);
    if (type === "IHDR") {
      width = readU32Be(data, 0);
      height = readU32Be(data, 4);
      bitDepth = data[8] as number;
      colorType = data[9] as number;
    } else if (type === "IDAT") {
      idatParts.push(data);
    } else if (type === "IEND") {
      break;
    }
    offset += 12 + length;
  }
  expect(bitDepth).toBe(8);
  expect(colorType).toBe(2);
  const raw = new Uint8Array(inflateSync(Buffer.concat(idatParts)));
  const bpp = 3;
  const stride = width * bpp;
  const out = new Uint8Array(width * height * bpp);
  for (let y = 0; y < height; y += 1) {
    const filter = raw[y * (stride + 1)] as number;
    const rowStart = y * (stride + 1) + 1;
    const outRowStart = y * stride;
    for (let x = 0; x < stride; x += 1) {
      const current = raw[rowStart + x] as number;
      const left = x >= bpp ? (out[outRowStart + x - bpp] as number) : 0;
      const up = y > 0 ? (out[outRowStart - stride + x] as number) : 0;
      const upLeft = y > 0 && x >= bpp ? (out[outRowStart - stride + x - bpp] as number) : 0;
      let value: number;
      switch (filter) {
        case 0:
          value = current;
          break;
        case 1:
          value = current + left;
          break;
        case 2:
          value = current + up;
          break;
        case 3:
          value = current + Math.floor((left + up) / 2);
          break;
        case 4: {
          const p = left + up - upLeft;
          const pa = Math.abs(p - left);
          const pb = Math.abs(p - up);
          const pc = Math.abs(p - upLeft);
          const predictor = pa <= pb && pa <= pc ? left : pb <= pc ? up : upLeft;
          value = current + predictor;
          break;
        }
        default:
          throw new Error(`unexpected PNG filter ${filter}`);
      }
      out[outRowStart + x] = value & 0xff;
    }
  }
  return { width, height, rgb: out };
}

function quadrantMeans(rgb: Uint8Array, width: number, height: number): number[][] {
  const sums = [
    [0, 0, 0],
    [0, 0, 0],
    [0, 0, 0],
    [0, 0, 0],
  ];
  const counts = [0, 0, 0, 0];
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const quadrant = (y >= height / 2 ? 2 : 0) + (x >= width / 2 ? 1 : 0);
      const index = (y * width + x) * 3;
      const row = sums[quadrant] as number[];
      for (let channel = 0; channel < 3; channel += 1) {
        row[channel] = (row[channel] as number) + (rgb[index + channel] as number);
      }
      counts[quadrant] = (counts[quadrant] as number) + 1;
    }
  }
  return sums.map((sum, quadrant) =>
    sum.map((value) => Math.round(value / (counts[quadrant] as number))),
  );
}

function expectQuadrantsMatch(rgb: Uint8Array, width: number, height: number): void {
  expect(width).toBe(128);
  expect(height).toBe(128);
  const means = quadrantMeans(rgb, width, height);
  for (let quadrant = 0; quadrant < 4; quadrant += 1) {
    for (let channel = 0; channel < 3; channel += 1) {
      const actual = (means[quadrant] as number[])[channel] as number;
      const expected = (EXPECTED_QUADRANT_MEANS[quadrant] as number[])[channel] as number;
      expect(Math.abs(actual - expected)).toBeLessThanOrEqual(3);
    }
  }
}

function regionMean(
  rgb: Uint8Array,
  width: number,
  x0: number,
  x1: number,
  y0: number,
  y1: number,
): [number, number, number] {
  const sums = [0, 0, 0];
  let count = 0;
  for (let y = y0; y < y1; y += 1) {
    for (let x = x0; x < x1; x += 1) {
      const index = (y * width + x) * 3;
      for (let channel = 0; channel < 3; channel += 1) {
        sums[channel] = (sums[channel] as number) + (rgb[index + channel] as number);
      }
      count += 1;
    }
  }
  return [
    Math.round((sums[0] as number) / count),
    Math.round((sums[1] as number) / count),
    Math.round((sums[2] as number) / count),
  ];
}

/** Asserts the undecoded bottom tail is neutral mid-gray, never bright green. */
function expectNeutralGrayTail(rgb: Uint8Array, width: number, height: number): void {
  for (let y = height - 8; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const index = (y * width + x) * 3;
      expect(Math.abs((rgb[index] as number) - 128)).toBeLessThanOrEqual(1);
      expect(Math.abs((rgb[index + 1] as number) - 128)).toBeLessThanOrEqual(1);
      expect(Math.abs((rgb[index + 2] as number) - 128)).toBeLessThanOrEqual(1);
    }
  }
  // No bright-green YCbCr(0,0,0) artifact in the undecoded tail region.
  let brightGreen = 0;
  for (let y = height - 8; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const index = (y * width + x) * 3;
      const r = rgb[index] as number;
      const g = rgb[index + 1] as number;
      const b = rgb[index + 2] as number;
      if (g > 100 && r < 30 && b < 30) brightGreen += 1;
    }
  }
  expect(brightGreen).toBe(0);
}

/* --------------------------------------------------------------- provider */

const INVALID_IMAGE_BODY = {
  error: {
    message:
      `litellm.BadRequestError: OpenAIException - invalid JPEG: TurboJPEG error: Unsupported marker type 0x99 ... ` +
      `https://secret.internal/v1 sk-secret-123 raw=${LEAK_BASE64}`,
    type: "invalid_request_error",
    code: "400",
    provider_specific_fields: { code: "invalid_image" },
  },
};

function captionPayload(title = "Rescued caption"): VisionCaptionPayload {
  return {
    title,
    visible_text: "Quadrant diagram",
    description: "A four-quadrant colour diagram rescued from a malformed baseline JPEG.",
    entities: [{ name: "Quadrant diagram", type: "diagram" }],
    relations: [],
    confidence: 0.9,
  };
}

function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function invalidImageResponse(): Response {
  return jsonResponse(INVALID_IMAGE_BODY, 400);
}

function captionResponse(title?: string): Response {
  return jsonResponse({
    choices: [{ message: { content: JSON.stringify(captionPayload(title)) } }],
    usage: { prompt_tokens: 10, completion_tokens: 5 },
  });
}

interface ProviderCall {
  mimeType: string;
  base64: string;
}

type MessagePart = { type?: string; image_url?: { url?: string } };
type Message = { role?: string; content?: unknown };

function extractImagePart(body: Record<string, unknown>): ProviderCall {
  const messages = Array.isArray(body.messages) ? (body.messages as Message[]) : [];
  for (const message of messages) {
    if (!Array.isArray(message.content)) continue;
    for (const part of message.content as MessagePart[]) {
      const url = part?.image_url?.url;
      if (typeof url !== "string") continue;
      const marker = ";base64,";
      const at = url.indexOf(marker);
      if (at < 0) continue;
      return {
        mimeType: url.startsWith("data:") ? url.slice(5, at) : "",
        base64: url.slice(at + marker.length),
      };
    }
  }
  return { mimeType: "", base64: "" };
}

function scriptedProvider(
  handler: (call: ProviderCall, state: { pngAttempts: number }) => Response,
): { fetchImpl: CompilerFetch; calls: ProviderCall[] } {
  const calls: ProviderCall[] = [];
  let pngAttempts = 0;
  const fetchImpl: CompilerFetch = async (_input, init) => {
    const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
    const call = extractImagePart(body);
    calls.push(call);
    if (call.mimeType === "image/png") pngAttempts += 1;
    return handler(call, { pngAttempts });
  };
  return { fetchImpl, calls };
}

function rescueProvider(): { fetchImpl: CompilerFetch; calls: ProviderCall[] } {
  return scriptedProvider((call) => {
    if (call.mimeType === "image/jpeg") return invalidImageResponse();
    if (call.mimeType === "image/png") return captionResponse();
    return jsonResponse({ error: { message: "unexpected image mime" } }, 400);
  });
}

function realClient(fetchImpl: CompilerFetch): OpenAICompatibleVisionClient {
  return new OpenAICompatibleVisionClient({
    baseUrl: "https://vision.example.test/v1",
    model: "rescue-vision",
    fetch: fetchImpl,
    maxRateLimitWaitMs: 50,
  });
}

/* --------------------------------------------------------------- fake store */

class RescueFakeStore implements VisionStorePort {
  rows: VisionPendingImage[] = [];
  blobs = new Map<string, VisionImageBlob>();
  cache = new Map<string, VisionCaptionCacheRecord>();
  putEntries: VisionCaptionCacheWrite[] = [];
  failEntries: Array<{
    imageId: string;
    error: string;
    failureCode: string | null;
    failureClass: string | null;
  }> = [];
  writes = 0;

  private cacheKey(scopeId: string, sha: string, modelId: string, promptHash: string): string {
    return `${scopeId}\u0000${sha}\u0000${modelId}\u0000${promptHash}`;
  }

  private eligible(
    scopeId: string,
    options: {
      sourceUri?: string;
      includeFailed?: boolean;
      retryImageId?: string;
      includePermanentFailed?: boolean;
    } = {},
  ): VisionPendingImage[] {
    return this.rows.filter((row) => {
      if (row.scopeId !== scopeId) return false;
      if (options.sourceUri !== undefined && row.parentSourceUri !== options.sourceUri) {
        return false;
      }
      if (options.retryImageId !== undefined) {
        return row.id === options.retryImageId && row.status === "failed";
      }
      const status = row.status ?? "pending";
      if (status === "pending") return true;
      if (!options.includeFailed || status !== "failed") return false;
      if (row.failureClass === "permanent" && options.includePermanentFailed !== true) {
        return false;
      }
      return true;
    });
  }

  listPendingImages(
    scopeId: string,
    options: {
      sourceUri?: string;
      limit?: number;
      includeFailed?: boolean;
      retryImageId?: string;
      includePermanentFailed?: boolean;
      offset?: number;
      afterId?: string;
    } = {},
  ): VisionPendingImage[] {
    const rows = this.eligible(scopeId, options);
    let start = 0;
    if (typeof options.afterId === "string" && options.afterId.length > 0) {
      const anchorIndex = rows.findIndex((row) => row.id === options.afterId);
      if (anchorIndex >= 0) start = anchorIndex + 1;
    } else if (typeof options.offset === "number" && Number.isFinite(options.offset)) {
      start = Math.max(0, Math.floor(options.offset));
    }
    const limit =
      typeof options.limit === "number" && Number.isFinite(options.limit)
        ? Math.max(1, Math.floor(options.limit))
        : 100;
    return rows.slice(start, start + limit);
  }

  countPendingImages(
    scopeId: string,
    options: {
      sourceUri?: string;
      includeFailed?: boolean;
      retryImageId?: string;
      includePermanentFailed?: boolean;
    } = {},
  ): number {
    return this.eligible(scopeId, options).length;
  }

  getImageBlob(scopeId: string, imageSha256: string): VisionImageBlob | undefined {
    void scopeId;
    return this.blobs.get(imageSha256);
  }

  getCachedCaption(
    scopeId: string,
    imageSha256: string,
    modelId: string,
    promptHash: string,
  ): VisionCaptionCacheRecord | undefined {
    return this.cache.get(this.cacheKey(scopeId, imageSha256, modelId, promptHash));
  }

  putCachedCaption(entry: VisionCaptionCacheWrite): void {
    this.writes += 1;
    this.putEntries.push(entry);
    this.cache.set(this.cacheKey(entry.scopeId, entry.imageSha256, entry.modelId, entry.promptHash), {
      captionJson: entry.captionJson,
      ...(entry.inputTokens !== undefined ? { inputTokens: entry.inputTokens } : {}),
      ...(entry.outputTokens !== undefined ? { outputTokens: entry.outputTokens } : {}),
    });
  }

  markCaptioned(id: string, derivedEvidenceId: string): void {
    this.writes += 1;
    const row = this.rows.find((entry) => entry.id === id);
    if (row) {
      row.status = "captioned";
      row.failureCode = null;
      row.failureClass = null;
    }
    void derivedEvidenceId;
  }

  markSkippedLowSignal(id: string): void {
    this.writes += 1;
    const row = this.rows.find((entry) => entry.id === id);
    if (row) row.status = "skipped_low_signal";
  }

  markFailed(
    id: string,
    error: string,
    nowOrOptions?:
      | number
      | { failureCode?: string | null; failureClass?: "permanent" | "transient" | null; now?: number },
  ): void {
    this.writes += 1;
    const options =
      typeof nowOrOptions === "object" && nowOrOptions !== null ? nowOrOptions : {};
    const row = this.rows.find((entry) => entry.id === id);
    if (row) {
      row.status = "failed";
      row.failureCode = options.failureCode ?? null;
      row.failureClass = options.failureClass ?? null;
    }
    this.failEntries.push({
      imageId: id,
      error,
      failureCode: options.failureCode ?? null,
      failureClass: options.failureClass ?? null,
    });
  }

  seed(input: {
    id: string;
    bytes: Uint8Array;
    mimeType?: string;
    parentSourceUri?: string;
    parentEvidenceId?: string;
    sha?: string;
  }): VisionPendingImage {
    const base64 = Buffer.from(input.bytes).toString("base64");
    const sha = input.sha ?? sha256Bytes(input.bytes);
    const mimeType = input.mimeType ?? "image/jpeg";
    this.blobs.set(sha, { mimeType, dataBase64: base64, byteLength: input.bytes.byteLength });
    const row: VisionPendingImage = {
      id: input.id,
      scopeId: SCOPE,
      parentEvidenceId: input.parentEvidenceId ?? "ev_parent",
      parentSourceUri: input.parentSourceUri ?? "upload://rescue-doc.pdf",
      imageSha256: sha,
      mimeType,
      status: "pending",
      mediaName: `${input.id}.jpg`,
      failureCode: null,
      failureClass: null,
    };
    this.rows.push(row);
    return row;
  }
}

class RescueFakeEngine {
  evidence: Array<{ id: string; input: Parameters<VisionEnginePort["recordEvidence"]>[0] }> = [];
  derivations: Array<{
    scopeId: string;
    childEvidenceId: string;
    parentEvidenceId: string;
    strength?: string;
  }> = [];
  beliefs: Array<Parameters<VisionEnginePort["assertBelief"]>[0]> = [];
  private seq = 0;

  recordEvidence(
    input: Parameters<VisionEnginePort["recordEvidence"]>[0],
  ): Promise<{ id: string }> {
    this.seq += 1;
    const id = `ev_rescue_${this.seq}`;
    this.evidence.push({ id, input });
    return Promise.resolve({ id });
  }

  linkEvidenceDerivation(
    scopeId: string,
    childEvidenceId: string,
    parentEvidenceId: string,
    strength?: "strict" | "weak",
  ): Promise<void> {
    this.derivations.push({
      scopeId,
      childEvidenceId,
      parentEvidenceId,
      ...(strength !== undefined ? { strength } : {}),
    });
    return Promise.resolve();
  }

  assertBelief(
    input: Parameters<VisionEnginePort["assertBelief"]>[0],
  ): Promise<{ id: string }> {
    this.beliefs.push(input);
    this.seq += 1;
    return Promise.resolve({ id: `bl_rescue_${this.seq}` });
  }
}

function workerFor(
  store: RescueFakeStore,
  fetchImpl: CompilerFetch,
  engine = new RescueFakeEngine(),
): { engine: RescueFakeEngine; worker: VisionBackfillWorker } {
  return {
    engine,
    worker: new VisionBackfillWorker({
      store,
      engine: engine as unknown as VisionEnginePort,
      client: realClient(fetchImpl) as unknown as VisionLlmClient,
      signer: SIGNER,
    }),
  };
}

async function rescueErrorCode(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof JpegRescueError) return error.code;
    if (error instanceof CompilerLlmError) return `compiler:${error.code}`;
    return `other:${String(error)}`;
  }
  return "resolved";
}

function assertNoLeak(text: string): void {
  expect(text).not.toContain("https://");
  expect(text).not.toContain("sk-secret-123");
  expect(text).not.toContain("provider_specific_fields");
  expect(text).not.toContain("OpenAIException");
  expect(text).not.toContain("litellm.BadRequestError");
  expect(text).not.toContain(LEAK_BASE64);
}

const openDirs: string[] = [];

afterEach(() => {
  for (const dir of openDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/* ------------------------------------------------ V2 codec + fixture checks */

describe("V2 — pure-TS JPEG→PNG rescue codec", () => {
  test("rescues malformed header/in-scan/after-scan 0x99 fixtures into valid non-blank PNGs", async () => {
    const cases: Array<[string, Uint8Array, boolean]> = [
      ["malformedHeader0x99", FIXTURES.malformedHeader0x99, true],
      ["malformedInScan0x99", FIXTURES.malformedInScan0x99, true],
      ["malformedAfterScan0x99", FIXTURES.malformedAfterScan0x99, false],
    ];
    for (const [label, fixture, expectSkipped] of cases) {
      const result = await rescueJpegToPng(fixture);
      expect({ label, transform: result.transform }).toEqual({
        label,
        transform: JPEG_RESCUE_TRANSFORM,
      });
      expect({ label, codec: result.codec }).toEqual({ label, codec: JPEG_RESCUE_CODEC });
      expect(result.width).toBe(128);
      expect(result.height).toBe(128);
      expect(result.partial).toBe(false);
      expect(result.mcuCoverage).toBe(1);
      expect(result.pngSha256).toBe(sha256Bytes(result.pngBytes));
      expect(Buffer.from(result.pngBase64, "base64").equals(Buffer.from(result.pngBytes))).toBe(
        true,
      );
      if (expectSkipped) expect(result.skippedMarkers).toBeGreaterThanOrEqual(1);
      const decoded = decodeRgbPng(result.pngBytes);
      expectQuadrantsMatch(decoded.rgb, decoded.width, decoded.height);
    }
  });

  test("rejects heavily truncated, strict opt-out truncated and progressive SOF2 inputs (fail closed, no blank pixels)", async () => {
    expect(JPEG_RESCUE_MIN_PARTIAL_MCU_COVERAGE).toBe(0.8);
    expect(FIXTURES.heavilyTruncated.byteLength).toBeLessThan(FIXTURES.cleanWithIcc.byteLength);
    // Heavily truncated (~40% kept) is far below the 0.80 coverage floor.
    expect(await rescueErrorCode(rescueJpegToPng(FIXTURES.heavilyTruncated))).toBe(
      "jpeg.incomplete",
    );
    // Strict opt-out: even a ~95%-decoded truncated JPEG fails closed.
    expect(
      await rescueErrorCode(rescueJpegToPng(FIXTURES.prematureEnd, { allowPartial: false })),
    ).toBe("jpeg.incomplete");
    expect(
      await rescueErrorCode(
        rescueJpegToPng(FIXTURES.slightlyTruncatedWith0x99, { allowPartial: false }),
      ),
    ).toBe("jpeg.incomplete");
    // Raising the coverage floor above the decoded ratio also fails closed.
    expect(
      await rescueErrorCode(
        rescueJpegToPng(FIXTURES.slightlyTruncatedWith0x99, { minPartialMcuCoverage: 0.99 }),
      ),
    ).toBe("jpeg.incomplete");
    const progressive = toProgressiveSof2(FIXTURES.cleanWithIcc);
    expect(await rescueErrorCode(rescueJpegToPng(progressive))).toBe("jpeg.unsupported");
  });

  test("accepts slightly truncated 0x99 JPEG under the partial policy with neutral gray tail (no green bars)", async () => {
    expect(FIXTURES.slightlyTruncatedWith0x99.byteLength).toBeLessThan(
      FIXTURES.malformedInScan0x99.byteLength,
    );
    const result = await rescueJpegToPng(FIXTURES.slightlyTruncatedWith0x99);
    expect(result.partial).toBe(true);
    expect(result.mcuCoverage).toBeGreaterThanOrEqual(
      JPEG_RESCUE_MIN_PARTIAL_MCU_COVERAGE,
    );
    expect(result.mcuCoverage).toBeGreaterThanOrEqual(0.85);
    expect(result.mcuCoverage).toBeLessThan(1);
    expect(result.skippedMarkers).toBeGreaterThanOrEqual(1);
    expect(result.width).toBe(128);
    expect(result.height).toBe(128);
    expect(result.pngSha256).toBe(sha256Bytes(result.pngBytes));
    const decoded = decodeRgbPng(result.pngBytes);
    // Intact upper quadrants decode cleanly to their expected colors.
    const topLeft = regionMean(decoded.rgb, decoded.width, 0, 64, 0, 64);
    const topRight = regionMean(decoded.rgb, decoded.width, 64, 128, 0, 64);
    for (let channel = 0; channel < 3; channel += 1) {
      expect(Math.abs((topLeft[channel] as number) - (EXPECTED_QUADRANT_MEANS[0] as number[])[channel]!)).toBeLessThanOrEqual(3);
      expect(Math.abs((topRight[channel] as number) - (EXPECTED_QUADRANT_MEANS[1] as number[])[channel]!)).toBeLessThanOrEqual(3);
    }
    // Undecoded tail is neutral gray, never the (0,135,0) green artifact.
    expectNeutralGrayTail(decoded.rgb, decoded.width, decoded.height);
  });

  test("enforces input, pixel, output, abort and deadline bounds", async () => {
    // >10 MiB input cap (default).
    const oversized = new Uint8Array(10_485_760 + 1);
    oversized[0] = 0xff;
    oversized[1] = 0xd8;
    expect(await rescueErrorCode(rescueJpegToPng(oversized))).toBe("jpeg.too_large");
    expect(
      await rescueErrorCode(rescueJpegToPng(FIXTURES.cleanWithIcc, { maxInputBytes: 100 })),
    ).toBe("jpeg.too_large");

    // >16 MP dimensions rejected before allocating pixel/plane buffers.
    const hugeDimensions = patchSofDimensions(FIXTURES.cleanWithIcc, 5000, 5000);
    expect(await rescueErrorCode(rescueJpegToPng(hugeDimensions))).toBe("jpeg.too_many_pixels");

    // Output cap rejection after PNG encode.
    expect(
      await rescueErrorCode(rescueJpegToPng(FIXTURES.cleanWithIcc, { maxOutputBytes: 1000 })),
    ).toBe("jpeg.output_too_large");

    // AbortSignal cancellation.
    const controller = new AbortController();
    controller.abort();
    expect(
      await rescueErrorCode(rescueJpegToPng(FIXTURES.cleanWithIcc, { signal: controller.signal })),
    ).toBe("jpeg.aborted");

    // Deadline expiry.
    expect(
      await rescueErrorCode(rescueJpegToPng(FIXTURES.cleanWithIcc, { deadlineMs: 0 })),
    ).toBe("jpeg.timeout");

    // Concurrency-1 mutex still finishes two concurrent decodes deterministically.
    const [first, second] = await Promise.all([
      rescueJpegToPng(FIXTURES.malformedHeader0x99),
      rescueJpegToPng(FIXTURES.malformedInScan0x99),
    ]);
    expect(first.pngSha256).toBe(second.pngSha256);
  });

  test("jpeg-rescue.ts bundles for node with zero non-node external imports", () => {
    const dir = mkdtempSync(join(tmpdir(), "cortex-jpeg-rescue-bundle-"));
    openDirs.push(dir);
    const entry = join(import.meta.dir, "..", "src", "jpeg-rescue.ts");
    const outfile = join(dir, "jpeg-rescue.bundle.mjs");
    const result = spawnSync(
      process.execPath,
      ["build", entry, "--target", "node", "--format", "esm", "--outfile", outfile],
      { encoding: "utf8", timeout: 60_000 },
    );
    expect(result.status).toBe(0);
    const source = readFileSync(outfile, "utf8");
    const specifiers = new Set<string>();
    const patterns = [
      /\bfrom\s+["']([^"']+)["']/g,
      /\bimport\s+["']([^"']+)["']/g,
      /\brequire\(\s*["']([^"']+)["']\s*\)/g,
      /\bimport\(\s*["']([^"']+)["']\s*\)/g,
    ];
    for (const pattern of patterns) {
      let match: RegExpExecArray | null;
      while ((match = pattern.exec(source)) !== null) {
        if (typeof match[1] === "string") specifiers.add(match[1]);
      }
    }
    const nonNode = [...specifiers].filter(
      (specifier) => !specifier.startsWith("node:") && !specifier.startsWith("bun:"),
    );
    expect(nonNode).toEqual([]);
    expect(source).toContain(JPEG_RESCUE_TRANSFORM);
    expect(source).toContain(JPEG_RESCUE_CODEC);
  });
});

/* --------------------------------------------- V2 end-to-end worker rescue */

describe("V2 — worker rescues rejected JPEG and replays from the rescue cache", () => {
  for (const [label, fixture] of [
    ["malformedHeader0x99", FIXTURES.malformedHeader0x99],
    ["malformedInScan0x99", FIXTURES.malformedInScan0x99],
  ] as const) {
    test(`${label}: rejects JPEG → rescues to PNG → one retry, untouched blob/media, rescue metadata, replay 0 calls`, async () => {
      const store = new RescueFakeStore();
      const row = store.seed({ id: "vi_rescue_main", bytes: fixture });
      const provider = rescueProvider();
      const { engine, worker } = workerFor(store, provider.fetchImpl);

      const report = await worker.run({ scopeId: SCOPE, concurrency: 1 });
      expect(report.imagesCaptioned).toBe(1);
      expect(report.imagesFailed).toBe(0);
      expect(report.modelCalls).toBe(2);
      expect(report.cacheHits).toBe(0);

      // Exactly two provider calls: original JPEG rejected, single PNG retry.
      expect(provider.calls).toHaveLength(2);
      const firstCall = provider.calls[0] as ProviderCall;
      const secondCall = provider.calls[1] as ProviderCall;
      expect(firstCall.mimeType).toBe("image/jpeg");
      expect(firstCall.base64).toBe(Buffer.from(fixture).toString("base64"));
      expect(secondCall.mimeType).toBe("image/png");
      const sentPng = new Uint8Array(Buffer.from(secondCall.base64, "base64"));
      const sentPngSha = sha256Bytes(sentPng);
      const sentDecoded = decodeRgbPng(sentPng);
      expectQuadrantsMatch(sentDecoded.rgb, sentDecoded.width, sentDecoded.height);

      // Original blob bytes / MIME / SHA stay untouched.
      const originalBase64 = Buffer.from(fixture).toString("base64");
      const blob = store.blobs.get(row.imageSha256);
      expect(blob?.mimeType).toBe("image/jpeg");
      expect(blob?.dataBase64).toBe(originalBase64);
      expect(row.imageSha256).toBe(sha256Bytes(fixture));
      expect(row.status).toBe("captioned");

      // Derived evidence keeps original media and gains the four rescue fields.
      expect(engine.evidence).toHaveLength(1);
      const evidence = engine.evidence[0]?.input as Record<string, any>;
      expect(evidence.sourceUri).toBe(
        `vision://upload://rescue-doc.pdf#${row.imageSha256.slice(0, 16)}`,
      );
      expect(evidence.media).toMatchObject({
        mimeType: "image/jpeg",
        dataBase64: originalBase64,
        sha256: row.imageSha256,
      });
      expect(evidence.metadata).toMatchObject({
        parentSourceUri: "upload://rescue-doc.pdf",
        imageSha256: row.imageSha256,
        visionRescueTransform: VISION_RESCUE_TRANSFORM,
        visionRescueCodec: VISION_RESCUE_CODEC,
        visionRescueSentSha256: sentPngSha,
        visionRescueSentMimeType: "image/png",
      });
      expect(evidence.metadata.visionRescuePartial).toBeUndefined();
      expect(evidence.metadata.visionRescueMcuCoverage).toBeUndefined();
      expect(engine.derivations).toEqual([
        {
          scopeId: SCOPE,
          childEvidenceId: engine.evidence[0]?.id ?? "",
          parentEvidenceId: "ev_parent",
          strength: "strict",
        },
      ]);

      // Cached under the rescue prompt-hash namespace, not the plain cache.
      const rescueHash = rescuePromptHash(VISION_PROMPT_HASH);
      expect(store.putEntries).toHaveLength(1);
      expect(store.putEntries[0]?.promptHash).toBe(rescueHash);
      expect(
        store.getCachedCaption(SCOPE, row.imageSha256, "rescue-vision", VISION_PROMPT_HASH),
      ).toBeUndefined();
      expect(
        store.getCachedCaption(SCOPE, row.imageSha256, "rescue-vision", rescueHash),
      ).toBeDefined();

      // Replay a second row with the same image SHA: rescue cache hit, 0 calls.
      const replayRow = store.seed({
        id: "vi_rescue_replay",
        bytes: fixture,
        sha: row.imageSha256,
        parentSourceUri: "upload://other-doc.pdf",
        parentEvidenceId: "ev_parent_other",
      });
      const replayReport = await worker.run({ scopeId: SCOPE, concurrency: 1 });
      expect(replayReport.modelCalls).toBe(0);
      expect(replayReport.cacheHits).toBe(1);
      expect(replayReport.imagesCaptioned).toBe(1);
      expect(provider.calls).toHaveLength(2);
      expect(replayRow.status).toBe("captioned");
      expect(engine.evidence).toHaveLength(2);
      const replayMeta = (engine.evidence[1]?.input as Record<string, any>)?.metadata as Record<
        string,
        unknown
      >;
      expect(replayMeta).toMatchObject({
        visionRescueTransform: VISION_RESCUE_TRANSFORM,
        visionRescueCodec: VISION_RESCUE_CODEC,
        visionRescueSentSha256: sentPngSha,
        visionRescueSentMimeType: "image/png",
      });
      expect(replayMeta.visionRescuePartial).toBeUndefined();
      expect(store.blobs.get(row.imageSha256)?.dataBase64).toBe(originalBase64);
    });
  }

  test("partial rescue: truncated 0x99 JPEG → PNG retry with partial metadata, distinct cache namespace, replay 0 calls", async () => {
    const fixture = FIXTURES.slightlyTruncatedWith0x99;
    const store = new RescueFakeStore();
    const row = store.seed({ id: "vi_rescue_partial", bytes: fixture });
    const provider = rescueProvider();
    const { engine, worker } = workerFor(store, provider.fetchImpl);

    const report = await worker.run({ scopeId: SCOPE, concurrency: 1 });
    expect(report.imagesCaptioned).toBe(1);
    expect(report.imagesFailed).toBe(0);
    expect(report.modelCalls).toBe(2);
    expect(report.cacheHits).toBe(0);

    expect(provider.calls).toHaveLength(2);
    const firstCall = provider.calls[0] as ProviderCall;
    const secondCall = provider.calls[1] as ProviderCall;
    expect(firstCall.mimeType).toBe("image/jpeg");
    expect(secondCall.mimeType).toBe("image/png");
    const sentPng = new Uint8Array(Buffer.from(secondCall.base64, "base64"));
    const sentPngSha = sha256Bytes(sentPng);
    const sentDecoded = decodeRgbPng(sentPng);
    const topLeft = regionMean(sentDecoded.rgb, sentDecoded.width, 0, 64, 0, 64);
    const topRight = regionMean(sentDecoded.rgb, sentDecoded.width, 64, 128, 0, 64);
    for (let channel = 0; channel < 3; channel += 1) {
      expect(Math.abs((topLeft[channel] as number) - (EXPECTED_QUADRANT_MEANS[0] as number[])[channel]!)).toBeLessThanOrEqual(3);
      expect(Math.abs((topRight[channel] as number) - (EXPECTED_QUADRANT_MEANS[1] as number[])[channel]!)).toBeLessThanOrEqual(3);
    }
    expectNeutralGrayTail(sentDecoded.rgb, sentDecoded.width, sentDecoded.height);

    // Original blob bytes / MIME / SHA stay untouched.
    const originalBase64 = Buffer.from(fixture).toString("base64");
    const blob = store.blobs.get(row.imageSha256);
    expect(blob?.mimeType).toBe("image/jpeg");
    expect(blob?.dataBase64).toBe(originalBase64);
    expect(row.status).toBe("captioned");

    // Derived evidence carries original media + partial rescue provenance.
    expect(engine.evidence).toHaveLength(1);
    const evidence = engine.evidence[0]?.input as Record<string, any>;
    expect(evidence.media).toMatchObject({
      mimeType: "image/jpeg",
      dataBase64: originalBase64,
      sha256: row.imageSha256,
    });
    expect(evidence.metadata).toMatchObject({
      visionRescueTransform: VISION_RESCUE_TRANSFORM,
      visionRescueCodec: VISION_RESCUE_CODEC,
      visionRescueSentSha256: sentPngSha,
      visionRescueSentMimeType: "image/png",
      visionRescuePartial: true,
    });
    expect(typeof evidence.metadata.visionRescueMcuCoverage).toBe("number");
    expect(evidence.metadata.visionRescueMcuCoverage).toBeGreaterThanOrEqual(0.8);
    expect(evidence.metadata.visionRescueMcuCoverage).toBeLessThanOrEqual(1);
    expect(engine.derivations).toEqual([
      {
        scopeId: SCOPE,
        childEvidenceId: engine.evidence[0]?.id ?? "",
        parentEvidenceId: "ev_parent",
        strength: "strict",
      },
    ]);

    // Distinct cache namespace: never confused with a full rescue or plain caption.
    const partialHash = rescuePromptHash(
      VISION_PROMPT_HASH,
      VISION_RESCUE_PARTIAL_TRANSFORM,
    );
    const fullRescueHash = rescuePromptHash(VISION_PROMPT_HASH);
    expect(partialHash).not.toBe(fullRescueHash);
    expect(store.putEntries).toHaveLength(1);
    expect(store.putEntries[0]?.promptHash).toBe(partialHash);
    expect(
      store.getCachedCaption(SCOPE, row.imageSha256, "rescue-vision", VISION_PROMPT_HASH),
    ).toBeUndefined();
    expect(
      store.getCachedCaption(SCOPE, row.imageSha256, "rescue-vision", fullRescueHash),
    ).toBeUndefined();
    const cachedRecord = store.getCachedCaption(
      SCOPE,
      row.imageSha256,
      "rescue-vision",
      partialHash,
    );
    expect(cachedRecord).toBeDefined();
    expect(JSON.parse(cachedRecord?.captionJson ?? "{}")).toMatchObject({
      visionRescuePartial: true,
      visionRescueTransform: VISION_RESCUE_TRANSFORM,
      visionRescueSentSha256: sentPngSha,
    });

    // Replay a second row with the same image SHA: partial rescue cache hit, 0 calls.
    const replayRow = store.seed({
      id: "vi_rescue_partial_replay",
      bytes: fixture,
      sha: row.imageSha256,
      parentSourceUri: "upload://other-doc.pdf",
      parentEvidenceId: "ev_parent_other",
    });
    const replayReport = await worker.run({ scopeId: SCOPE, concurrency: 1 });
    expect(replayReport.modelCalls).toBe(0);
    expect(replayReport.cacheHits).toBe(1);
    expect(replayReport.imagesCaptioned).toBe(1);
    expect(provider.calls).toHaveLength(2);
    expect(replayRow.status).toBe("captioned");
    expect(engine.evidence).toHaveLength(2);
    const replayMeta = (engine.evidence[1]?.input as Record<string, any>)?.metadata as Record<
      string,
      unknown
    >;
    expect(replayMeta).toMatchObject({
      visionRescueTransform: VISION_RESCUE_TRANSFORM,
      visionRescueCodec: VISION_RESCUE_CODEC,
      visionRescueSentSha256: sentPngSha,
      visionRescueSentMimeType: "image/png",
      visionRescuePartial: true,
    });
    expect(typeof replayMeta.visionRescueMcuCoverage).toBe("number");
    expect(store.blobs.get(row.imageSha256)?.dataBase64).toBe(originalBase64);
  });

  test("duplicate image_sha256 rows share ONE rescue decode and ONE PNG retry", async () => {
    const store = new RescueFakeStore();
    const sha = sha256Bytes(FIXTURES.malformedHeader0x99);
    store.seed({
      id: "vi_dup_1",
      bytes: FIXTURES.malformedHeader0x99,
      sha,
      parentSourceUri: "upload://dup-a.pdf",
      parentEvidenceId: "ev_dup_a",
    });
    store.seed({
      id: "vi_dup_2",
      bytes: FIXTURES.malformedHeader0x99,
      sha,
      parentSourceUri: "upload://dup-b.pdf",
      parentEvidenceId: "ev_dup_b",
    });
    const provider = rescueProvider();
    const { engine, worker } = workerFor(store, provider.fetchImpl);

    const report = await worker.run({ scopeId: SCOPE, concurrency: 4 });
    expect(report.imagesCaptioned).toBe(2);
    expect(report.imagesFailed).toBe(0);
    expect(report.modelCalls).toBe(2);
    expect(report.cacheHits).toBe(1);
    expect(provider.calls.map((call) => call.mimeType)).toEqual(["image/jpeg", "image/png"]);
    expect(engine.evidence).toHaveLength(2);
    expect(engine.derivations).toHaveLength(2);
    for (const entry of engine.evidence) {
      expect((entry.input as Record<string, any>).metadata).toMatchObject({
        visionRescueTransform: VISION_RESCUE_TRANSFORM,
        visionRescueCodec: VISION_RESCUE_CODEC,
        visionRescueSentMimeType: "image/png",
      });
    }
  });

  test("heavily truncated and progressive SOF2 JPEGs fail closed permanently with 1 call only", async () => {
    const cases: Array<[string, Uint8Array]> = [
      ["heavilyTruncated", FIXTURES.heavilyTruncated],
      ["progressiveSof2", toProgressiveSof2(FIXTURES.cleanWithIcc)],
    ];
    for (const [label, fixture] of cases) {
      const store = new RescueFakeStore();
      const row = store.seed({ id: `vi_${label}`, bytes: fixture });
      const provider = scriptedProvider((call) => {
        if (call.mimeType === "image/jpeg") return invalidImageResponse();
        // Must never be reached: rescue must not send blank/gray pixels.
        return captionResponse();
      });
      const { engine, worker } = workerFor(store, provider.fetchImpl);

      const report = await worker.run({ scopeId: SCOPE, concurrency: 1 });
      expect({ label, calls: provider.calls.length }).toEqual({ label, calls: 1 });
      expect(provider.calls.every((call) => call.mimeType === "image/jpeg")).toBe(true);
      expect(report.imagesFailed).toBe(1);
      expect(report.imagesCaptioned).toBe(0);
      expect(report.modelCalls).toBe(1);
      expect(engine.evidence).toHaveLength(0);
      expect(row.status).toBe("failed");
      expect(row.failureCode).toBe("vision.invalid_image");
      expect(row.failureClass).toBe("permanent");
      const failure = store.failEntries[0];
      expect(failure?.error).toContain("invalid_image");
      expect(failure?.error).toContain("0x99");
      assertNoLeak(failure?.error ?? "");
      expect(failure?.failureClass).toBe("permanent");
      expect(
        store.getCachedCaption(
          SCOPE,
          row.imageSha256,
          "rescue-vision",
          rescuePromptHash(VISION_PROMPT_HASH),
        ),
      ).toBeUndefined();
    }
  });

  test("transient 503 on the PNG retry stays transient/retryable and heals on retryFailed", async () => {
    const store = new RescueFakeStore();
    const row = store.seed({ id: "vi_transient", bytes: FIXTURES.malformedHeader0x99 });
    const provider = scriptedProvider((call, state) => {
      if (call.mimeType === "image/jpeg") return invalidImageResponse();
      if (call.mimeType === "image/png") {
        if (state.pngAttempts === 1) {
          return jsonResponse({ error: { message: "upstream temporary outage" } }, 503);
        }
        return captionResponse("Healed after transient PNG retry");
      }
      return jsonResponse({ error: { message: "unexpected image mime" } }, 400);
    });
    const { worker } = workerFor(store, provider.fetchImpl);

    const first = await worker.run({ scopeId: SCOPE, concurrency: 1 });
    expect(first.imagesFailed).toBe(1);
    expect(first.imagesCaptioned).toBe(0);
    expect(first.modelCalls).toBe(2);
    expect(provider.calls).toHaveLength(2);
    expect(row.status).toBe("failed");
    expect(row.failureClass).toBe("transient");
    expect(row.failureCode).toBe("llm.http_error");
    const failure = store.failEntries[0];
    expect(failure?.failureClass).toBe("transient");
    expect(failure?.error).toContain("HTTP 503");
    assertNoLeak(failure?.error ?? "");
    expect(
      store.getCachedCaption(
        SCOPE,
        row.imageSha256,
        "rescue-vision",
        rescuePromptHash(VISION_PROMPT_HASH),
      ),
    ).toBeUndefined();

    // Retryable: a retryFailed pass selects the transient row and heals it.
    const retry = await worker.run({ scopeId: SCOPE, retryFailed: true, concurrency: 1 });
    expect(retry.imagesTotal).toBe(1);
    expect(retry.imagesCaptioned).toBe(1);
    expect(retry.imagesFailed).toBe(0);
    expect(retry.modelCalls).toBe(2);
    expect(row.status).toBe("captioned");
    expect(row.failureClass).toBeNull();
    expect(row.failureCode).toBeNull();
    expect(provider.calls).toHaveLength(4);
    expect(provider.calls.map((call) => call.mimeType)).toEqual([
      "image/jpeg",
      "image/png",
      "image/jpeg",
      "image/png",
    ]);
  });
});
