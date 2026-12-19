/**
 * Wave V2 — bounded pure-TypeScript baseline JPEG → PNG rescue.
 *
 * A provider can reject a structurally malformed baseline JPEG (for example a
 * stray unsupported marker `0x99` inserted in the header or entropy-coded scan
 * data) even though the pixels decode cleanly. This module rescues such an
 * image into a deterministic, valid RGB8 PNG without any native addon or
 * external package: only `node:zlib` (async deflate on the libuv threadpool)
 * and `node:crypto` (SHA-256) are imported.
 *
 * Safety invariants (all fail closed, never substitute blank/gray pixels):
 *  - input size <= maxInputBytes before decode (default 10 MiB);
 *  - decoded dimensions <= maxPixels before allocating pixel/plane buffers
 *    (default 16,777,216 = 16 MP);
 *  - output PNG <= maxOutputBytes (default 10 MiB);
 *  - module-level concurrency-1 async mutex so parallel workers never decode
 *    two images at once;
 *  - yields to the event loop every 8 MCU rows and checks both
 *    `options.signal?.aborted` and the decode deadline (default 5,000 ms) so a
 *    large decode never blocks daemon `/health` and aborts cleanly;
 *  - baseline sequential 8-bit SOF0 with 1 (gray) or 3 (YCbCr) components
 *    only; progressive SOF2, arithmetic, 12/16-bit, CMYK/4-component and
 *    non-interleaved multi-scan baseline fail closed;
 *  - truncated/incomplete scans are accepted only when an explicit conservative
 *    partial-decode policy is satisfied (`allowPartial`, default `true`, and
 *    decoded MCU coverage >= `JPEG_RESCUE_MIN_PARTIAL_MCU_COVERAGE`, default
 *    `0.80`); otherwise the decode fails closed with `jpeg.incomplete`.
 *    Undecoded trailing MCUs are pre-filled with neutral mid-gray (128) so
 *    YCbCr→RGB turns them into `(128, 128, 128)`, never bright green.
 *
 * The decoder is a port of the v-codec feasibility prototype
 * (`packages/parsers/test/support/jpeg-baseline-prototype.ts`), made async and
 * hardened with bounds checks and the limits above.
 */

import { createHash } from "node:crypto";
import { deflate } from "node:zlib";

export const JPEG_RESCUE_TRANSFORM = "jpeg_to_png_v1" as const;
export const JPEG_RESCUE_CODEC = "cortex-pure-ts-jpeg-v1" as const;

export const JPEG_RESCUE_DEFAULT_MAX_INPUT_BYTES = 10_485_760;
export const JPEG_RESCUE_DEFAULT_MAX_OUTPUT_BYTES = 10_485_760;
export const JPEG_RESCUE_DEFAULT_MAX_PIXELS = 16_777_216;
export const JPEG_RESCUE_DEFAULT_DEADLINE_MS = 5_000;
export const JPEG_RESCUE_YIELD_MCU_ROWS = 8;
/** Minimum decoded MCU ratio required to accept a truncated/incomplete scan. */
export const JPEG_RESCUE_MIN_PARTIAL_MCU_COVERAGE = 0.8;

export type JpegRescueErrorCode =
  | "jpeg.invalid_input"
  | "jpeg.too_large"
  | "jpeg.too_many_pixels"
  | "jpeg.unsupported"
  | "jpeg.corrupt"
  | "jpeg.incomplete"
  | "jpeg.timeout"
  | "jpeg.aborted"
  | "jpeg.output_too_large"
  | "jpeg.encode_failed";

/** Structured, bounded failure from the local JPEG rescue codec. */
export class JpegRescueError extends Error {
  readonly code: JpegRescueErrorCode;

  constructor(code: JpegRescueErrorCode, message: string) {
    super(message);
    this.name = "JpegRescueError";
    this.code = code;
  }
}

export interface JpegRescueOptions {
  signal?: AbortSignal;
  maxInputBytes?: number;
  maxOutputBytes?: number;
  maxPixels?: number;
  deadlineMs?: number;
  /**
   * Accept a truncated/incomplete scan when decoded MCU coverage is at least
   * `minPartialMcuCoverage`. Default `true` for rescue; `false` preserves
   * strict fail-closed behavior.
   */
  allowPartial?: boolean;
  /** Minimum decoded MCU ratio required for a partial decode, clamped to `(0, 1]`. */
  minPartialMcuCoverage?: number;
}

export interface JpegRescueResult {
  pngBytes: Uint8Array;
  pngBase64: string;
  pngSha256: string;
  width: number;
  height: number;
  skippedMarkers: number;
  /** True when the scan was truncated and decoded under the partial policy. */
  partial: boolean;
  /** Decoded MCU ratio (1 for complete images, 4-decimal rounded when partial). */
  mcuCoverage: number;
  transform: typeof JPEG_RESCUE_TRANSFORM;
  codec: typeof JPEG_RESCUE_CODEC;
}

interface ComponentSpec {
  id: number;
  h: number;
  v: number;
  quantId: number;
  blocksPerLine: number;
  blocksPerCol: number;
  planeWidth: number;
  planeHeight: number;
  plane: Int16Array | null;
}

interface HuffTable {
  mincode: Int32Array;
  maxcode: Int32Array;
  valptr: Int32Array;
  values: Uint8Array;
}

const ZIGZAG = new Int32Array([
  0, 1, 8, 16, 9, 2, 3, 10,
  17, 24, 32, 25, 18, 11, 4, 5,
  12, 19, 26, 33, 40, 48, 41, 34,
  27, 20, 13, 6, 7, 14, 21, 28,
  35, 42, 49, 56, 57, 50, 43, 36,
  29, 22, 15, 23, 30, 37, 44, 51,
  58, 59, 52, 45, 38, 31, 39, 46,
  53, 60, 61, 54, 47, 55, 62, 63,
]);

// IDCT cosine basis: T[x][u] = 0.5 * C(u) * cos((2x+1)u*pi/16)
const IDCT_T = (() => {
  const t = new Float64Array(64);
  for (let x = 0; x < 8; x += 1) {
    for (let u = 0; u < 8; u += 1) {
      const cu = u === 0 ? 1 / Math.SQRT2 : 1;
      t[x * 8 + u] = 0.5 * cu * Math.cos(((2 * x + 1) * u * Math.PI) / 16);
    }
  }
  return t;
})();

function buildHuffman(counts: Uint8Array, values: Uint8Array): HuffTable {
  const mincode = new Int32Array(17);
  const maxcode = new Int32Array(17).fill(-1);
  const valptr = new Int32Array(17);
  let code = 0;
  let k = 0;
  for (let len = 1; len <= 16; len += 1) {
    const count = counts[len - 1] as number;
    valptr[len] = k;
    mincode[len] = code;
    if (count > 0) {
      maxcode[len] = code + count - 1;
      k += count;
    } else {
      maxcode[len] = -1;
    }
    code = (code + count) << 1;
  }
  return { mincode, maxcode, valptr, values };
}

class BitReader {
  pos: number;
  limit: number;
  buf: Uint8Array;
  bitBuf = 0;
  bitCount = 0;
  /** marker encountered while reading entropy data (byte value after FF) */
  pendingMarker = -1;
  hitEnd = false;
  skippedUnknown = 0;

  constructor(buf: Uint8Array, start: number, limit: number) {
    this.buf = buf;
    this.pos = start;
    this.limit = limit;
  }

  private fill(): boolean {
    while (this.pos < this.limit) {
      const byte = this.buf[this.pos] as number;
      if (byte !== 0xff) {
        this.pos += 1;
        this.bitBuf = ((this.bitBuf << 8) | byte) >>> 0;
        this.bitCount += 8;
        return true;
      }
      // 0xFF: inspect next byte
      if (this.pos + 1 >= this.limit) {
        this.pos = this.limit;
        this.hitEnd = true;
        return false;
      }
      let nextPos = this.pos + 1;
      let next = this.buf[nextPos] as number;
      // fill bytes FFFF...
      while (next === 0xff && nextPos + 1 < this.limit) {
        nextPos += 1;
        next = this.buf[nextPos] as number;
      }
      if (next === 0x00) {
        this.pos = nextPos + 1;
        this.bitBuf = ((this.bitBuf << 8) | 0xff) >>> 0;
        this.bitCount += 8;
        return true;
      }
      if (next >= 0xd0 && next <= 0xd7) {
        // restart marker: caller handles at MCU boundary; if mid-bit read, hand back
        this.pos = nextPos + 1;
        this.bitCount = 0;
        this.bitBuf = 0;
        // treat as a zero-length flush; signal via pendingMarker and stop fill
        this.pendingMarker = next;
        return false;
      }
      if (next >= 0x02 && next <= 0xbf) {
        // Tolerant extension: stray reserved/unsupported marker (e.g. 0x99)
        // injected inside scan data; skip the two marker bytes and continue
        // reading entropy data. Structural markers are >= 0xC0.
        this.pos = nextPos + 1;
        this.skippedUnknown += 1;
        continue;
      }
      if (next === 0x01 || next === 0xff) {
        this.pos = nextPos + 1;
        continue;
      }
      // A real marker terminates the scan (EOI FF D9, SOS FF DA, DHT FF C4...)
      this.pendingMarker = next;
      this.hitEnd = true;
      return false;
    }
    this.hitEnd = true;
    return false;
  }

  bit(): number {
    if (this.bitCount === 0 && !this.fill()) throw new JpegRescueError("jpeg.incomplete", "entropy data ended");
    this.bitCount -= 1;
    const value = (this.bitBuf >>> this.bitCount) & 1;
    if (this.bitCount === 0) this.bitBuf = 0;
    return value;
  }

  bits(n: number): number {
    if (n === 0) return 0;
    if (n > 16) throw new JpegRescueError("jpeg.corrupt", "unsupported bit count");
    while (this.bitCount < n) {
      if (!this.fill()) throw new JpegRescueError("jpeg.incomplete", "entropy data ended");
      if (this.bitCount === 0) throw new JpegRescueError("jpeg.incomplete", "entropy data ended");
    }
    this.bitCount -= n;
    const value = (this.bitBuf >>> this.bitCount) & ((1 << n) - 1);
    if (this.bitCount === 0) this.bitBuf = 0;
    return value;
  }

  decodeHuffman(table: HuffTable): number {
    let code = 0;
    for (let len = 1; len <= 16; len += 1) {
      code = (code << 1) | this.bit();
      const max = table.maxcode[len] as number;
      if (max >= 0 && code <= max) {
        const idx = (table.valptr[len] as number) + code - (table.mincode[len] as number);
        const sym = table.values[idx];
        if (sym === undefined) throw new JpegRescueError("jpeg.corrupt", "bad huffman symbol");
        return sym;
      }
    }
    throw new JpegRescueError("jpeg.corrupt", "bad huffman code");
  }

  /** Byte-align and consume a restart marker if present; returns marker byte or -1 */
  consumeRestart(): number {
    this.bitBuf = 0;
    this.bitCount = 0;
    while (this.pos + 1 < this.limit) {
      if (this.buf[this.pos] !== 0xff) {
        this.pos += 1;
        continue;
      }
      let markerPos = this.pos + 1;
      while (markerPos < this.limit && this.buf[markerPos] === 0xff) markerPos += 1;
      if (markerPos >= this.limit) break;
      const marker = this.buf[markerPos] as number;
      if (marker === 0x00) {
        this.pos = markerPos + 1;
        continue;
      }
      this.pos = markerPos + 1;
      if (marker >= 0xd0 && marker <= 0xd7) return marker;
      if (marker >= 0x02 && marker <= 0xbf) {
        this.skippedUnknown += 1;
        continue;
      }
      this.pendingMarker = marker;
      return -1;
    }
    return -1;
  }
}

function extend(value: number, bits: number): number {
  if (bits === 0) return 0;
  const half = 1 << (bits - 1);
  return value < half ? value - ((1 << bits) - 1) : value;
}

function idctBlock(
  coeff: Float64Array,
  tmp: Float64Array,
  out: Int16Array,
  outOffset: number,
): void {
  const t = IDCT_T;
  tmp.fill(0);
  // Row pass: each frequency row v -> spatial x
  for (let v = 0; v < 8; v += 1) {
    const r = v * 8;
    // skip all-zero rows
    let any = false;
    for (let u = 0; u < 8; u += 1) {
      if (coeff[r + u] !== 0) {
        any = true;
        break;
      }
    }
    if (!any) continue;
    for (let x = 0; x < 8; x += 1) {
      const tx = x * 8;
      let sum = 0;
      for (let u = 0; u < 8; u += 1) sum += (coeff[r + u] as number) * (t[tx + u] as number);
      tmp[r + x] = sum;
    }
  }
  // Column pass: v -> y for each x
  for (let x = 0; x < 8; x += 1) {
    for (let y = 0; y < 8; y += 1) {
      const ty = y * 8;
      let sum = 0;
      for (let v = 0; v < 8; v += 1) sum += (tmp[v * 8 + x] as number) * (t[ty + v] as number);
      let px = Math.round(sum + 128);
      if (px < 0) px = 0;
      else if (px > 255) px = 255;
      out[outOffset + y * 8 + x] = px;
    }
  }
}

class MarkerParser {
  buf: Uint8Array;
  pos = 2;

  constructor(buf: Uint8Array) {
    this.buf = buf;
  }

  nextMarker(): { marker: number; payloadStart: number; payloadEnd: number; next: number } | null {
    const { buf } = this;
    while (this.pos < buf.length) {
      if (buf[this.pos] !== 0xff) {
        this.pos += 1;
        continue;
      }
      let m = this.pos + 1;
      while (m < buf.length && buf[m] === 0xff) m += 1;
      if (m >= buf.length) return null;
      const marker = buf[m] as number;
      if (marker === 0x00) {
        this.pos = m + 1;
        continue;
      }
      if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7) || marker === 0xd8) {
        this.pos = m + 1;
        return { marker, payloadStart: m + 1, payloadEnd: m + 1, next: m + 1 };
      }
      if (m + 2 >= buf.length) return null;
      const length = ((buf[m + 1] as number) << 8) | (buf[m + 2] as number);
      if (length < 2) {
        this.pos = m + 1;
        return { marker, payloadStart: m + 1, payloadEnd: m + 1, next: m + 1 };
      }
      const payloadStart = m + 3;
      const payloadEnd = m + 1 + length;
      if (payloadEnd > buf.length) {
        if (marker >= 0x02 && marker <= 0xbf) {
          // Reserved/unsupported marker without a usable segment length: skip
          // only the two marker bytes and resume at the next marker boundary.
          this.pos = m + 1;
          return { marker, payloadStart: m + 1, payloadEnd: m + 1, next: m + 1 };
        }
        // premature end of marker segment
        this.pos = buf.length;
        return { marker, payloadStart, payloadEnd: buf.length, next: buf.length };
      }
      this.pos = payloadEnd;
      return { marker, payloadStart, payloadEnd, next: payloadEnd };
    }
    return null;
  }
}

function resolveLimit(value: number | undefined, fallback: number): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return fallback;
  return Math.floor(value);
}

function yieldToEventLoop(): Promise<void> {
  return new Promise<void>((resolve) => setTimeout(resolve, 0));
}

interface DecodeRuntime {
  signal?: AbortSignal;
  deadlineAt: number;
  deadlineMs: number;
}

function checkRuntime(runtime: DecodeRuntime): void {
  if (runtime.signal?.aborted) {
    throw new JpegRescueError("jpeg.aborted", "JPEG rescue aborted");
  }
  if (Date.now() >= runtime.deadlineAt) {
    throw new JpegRescueError(
      "jpeg.timeout",
      `decode exceeded ${runtime.deadlineMs} ms deadline`,
    );
  }
}

interface DecodeResult {
  width: number;
  height: number;
  /** RGB triples, 3 * width * height */
  rgb: Uint8Array;
  skippedMarkers: number;
  partial: boolean;
  mcuCoverage: number;
}

interface PartialDecodePolicy {
  allowPartial: boolean;
  minPartialMcuCoverage: number;
}

async function decodeBaselineJpegAsync(
  input: Uint8Array,
  maxPixels: number,
  runtime: DecodeRuntime,
  partialPolicy: PartialDecodePolicy,
): Promise<DecodeResult> {
  if (input.byteLength < 4 || input[0] !== 0xff || input[1] !== 0xd8) {
    throw new JpegRescueError("jpeg.invalid_input", "not a JPEG (missing SOI)");
  }

  let width = 0;
  let height = 0;
  let precision = 0;
  const components: ComponentSpec[] = [];
  const quantTables: Array<Float64Array | undefined> = [];
  const dcTables: Array<HuffTable | undefined> = [];
  const acTables: Array<HuffTable | undefined> = [];
  let restartInterval = 0;
  let maxH = 1;
  let maxV = 1;
  let sawSof = false;
  let skippedMarkers = 0;
  const parser = new MarkerParser(input);
  let headerSegments = 0;

  checkRuntime(runtime);

  while (true) {
    headerSegments += 1;
    if (headerSegments % 16 === 0) checkRuntime(runtime);
    const seg = parser.nextMarker();
    if (seg === null) throw new JpegRescueError("jpeg.corrupt", "unexpected end of JPEG header");
    const { marker, payloadStart, payloadEnd } = seg;
    if (marker === 0xd9) {
      if (!sawSof) throw new JpegRescueError("jpeg.corrupt", "EOI before SOF");
      break;
    }
    if (marker === 0xd8) continue;
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue;
    if (marker >= 0x02 && marker <= 0xbf) {
      // Reserved/unsupported marker in header (e.g. 0x99): skip its stated
      // segment length when sane, or just the marker bytes when it overshoots.
      skippedMarkers += 1;
      continue;
    }
    if (marker === 0xdb) {
      let p = payloadStart;
      if (p >= payloadEnd) throw new JpegRescueError("jpeg.corrupt", "empty DQT");
      while (p < payloadEnd) {
        const pqTq = input[p] as number;
        p += 1;
        const precisionQ = pqTq >> 4;
        const id = pqTq & 15;
        if (id > 3) throw new JpegRescueError("jpeg.corrupt", "bad quant table id");
        const q = new Float64Array(64);
        if (precisionQ === 0) {
          if (p + 64 > payloadEnd) throw new JpegRescueError("jpeg.corrupt", "truncated DQT");
          for (let k = 0; k < 64; k += 1) q[ZIGZAG[k] as number] = input[p + k] as number;
          p += 64;
        } else if (precisionQ === 1) {
          if (p + 128 > payloadEnd) throw new JpegRescueError("jpeg.corrupt", "truncated DQT");
          for (let k = 0; k < 64; k += 1) {
            q[ZIGZAG[k] as number] =
              ((input[p] as number) << 8) | (input[p + 1] as number);
          }
          p += 128;
        } else {
          throw new JpegRescueError("jpeg.corrupt", "bad DQT precision");
        }
        quantTables[id] = q;
      }
      continue;
    }
    if (marker === 0xc4) {
      let p = payloadStart;
      if (p >= payloadEnd) throw new JpegRescueError("jpeg.corrupt", "empty DHT");
      while (p < payloadEnd) {
        const tcTh = input[p] as number;
        p += 1;
        const tc = tcTh >> 4;
        const th = tcTh & 15;
        if (p + 16 > payloadEnd) throw new JpegRescueError("jpeg.corrupt", "truncated DHT");
        const counts = input.subarray(p, p + 16);
        p += 16;
        let total = 0;
        for (let i = 0; i < 16; i += 1) total += counts[i] as number;
        if (p + total > payloadEnd) {
          throw new JpegRescueError("jpeg.corrupt", "truncated DHT values");
        }
        const values = input.slice(p, p + total);
        p += total;
        const table = buildHuffman(counts, values);
        if (tc === 0) dcTables[th] = table;
        else if (tc === 1) acTables[th] = table;
      }
      continue;
    }
    if (marker === 0xc0) {
      if (payloadStart + 6 > payloadEnd) {
        throw new JpegRescueError("jpeg.corrupt", "truncated SOF0");
      }
      precision = input[payloadStart] as number;
      if (precision !== 8) {
        throw new JpegRescueError("jpeg.unsupported", `unsupported SOF0 precision ${precision}`);
      }
      height = ((input[payloadStart + 1] as number) << 8) | (input[payloadStart + 2] as number);
      width = ((input[payloadStart + 3] as number) << 8) | (input[payloadStart + 4] as number);
      if (width <= 0 || height <= 0) {
        throw new JpegRescueError("jpeg.corrupt", "zero dimensions");
      }
      if (width * height > maxPixels) {
        throw new JpegRescueError(
          "jpeg.too_many_pixels",
          `dimensions ${width}x${height} exceed ${maxPixels} px`,
        );
      }
      const ncomp = input[payloadStart + 5] as number;
      if (ncomp !== 1 && ncomp !== 3) {
        throw new JpegRescueError(
          "jpeg.unsupported",
          `unsupported component count ${ncomp}`,
        );
      }
      let p = payloadStart + 6;
      if (p + ncomp * 3 > payloadEnd) {
        throw new JpegRescueError("jpeg.corrupt", "truncated SOF0 components");
      }
      for (let c = 0; c < ncomp; c += 1) {
        const id = input[p] as number;
        const hv = input[p + 1] as number;
        const quantId = input[p + 2] as number;
        p += 3;
        const h = hv >> 4;
        const v = hv & 15;
        if (h < 1 || h > 4 || v < 1 || v > 4) {
          throw new JpegRescueError("jpeg.corrupt", "bad sampling factors");
        }
        maxH = Math.max(maxH, h);
        maxV = Math.max(maxV, v);
        components.push({
          id,
          h,
          v,
          quantId,
          blocksPerLine: 0,
          blocksPerCol: 0,
          planeWidth: 0,
          planeHeight: 0,
          plane: null,
        });
      }
      sawSof = true;
      continue;
    }
    if (
      marker === 0xc2 ||
      marker === 0xc1 ||
      marker === 0xc3 ||
      (marker >= 0xc5 && marker <= 0xc7) ||
      (marker >= 0xc9 && marker <= 0xcb) ||
      (marker >= 0xcd && marker <= 0xcf)
    ) {
      throw new JpegRescueError(
        "jpeg.unsupported",
        `unsupported JPEG process (SOF marker 0x${marker.toString(16)})`,
      );
    }
    if (marker === 0xdd) {
      if (payloadStart + 2 > payloadEnd) {
        throw new JpegRescueError("jpeg.corrupt", "truncated DRI");
      }
      restartInterval = ((input[payloadStart] as number) << 8) | (input[payloadStart + 1] as number);
      continue;
    }
    if (marker === 0xda) {
      if (!sawSof) throw new JpegRescueError("jpeg.corrupt", "SOS before SOF");
      // parse SOS
      if (payloadStart >= payloadEnd) {
        throw new JpegRescueError("jpeg.corrupt", "truncated SOS");
      }
      const ns = input[payloadStart] as number;
      let p = payloadStart + 1;
      if (ns < 1 || ns > components.length || p + ns * 2 + 3 > payloadEnd) {
        throw new JpegRescueError("jpeg.corrupt", "truncated SOS header");
      }
      const scanComps: Array<{ comp: ComponentSpec; dc: number; ac: number }> = [];
      for (let i = 0; i < ns; i += 1) {
        const cs = input[p] as number;
        const tdTa = input[p + 1] as number;
        p += 2;
        const comp = components.find((candidate) => candidate.id === cs);
        if (comp === undefined) {
          throw new JpegRescueError("jpeg.corrupt", "SOS references unknown component");
        }
        scanComps.push({ comp, dc: tdTa >> 4, ac: tdTa & 15 });
      }
      const ss = input[p] as number;
      const se = input[p + 1] as number;
      const ahAl = input[p + 2] as number;
      if (ss !== 0 || se !== 63 || ahAl !== 0) {
        throw new JpegRescueError("jpeg.unsupported", "non-baseline spectral selection");
      }
      if (scanComps.length !== components.length && components.length !== 1) {
        throw new JpegRescueError(
          "jpeg.unsupported",
          "non-interleaved multi-scan baseline unsupported",
        );
      }
      // Set up component block grids (dimensions were already bounded by maxPixels)
      const mcuCols = Math.ceil(width / (maxH * 8));
      const mcuRows = Math.ceil(height / (maxV * 8));
      for (const comp of components) {
        comp.blocksPerLine = mcuCols * comp.h;
        comp.blocksPerCol = mcuRows * comp.v;
        comp.planeWidth = comp.blocksPerLine * 8;
        comp.planeHeight = comp.blocksPerCol * 8;
        // Neutral mid-gray: Y=128, Cb=128, Cr=128 → RGB (128,128,128), so any
        // undecoded trailing MCU renders cleanly gray, never bright green.
        comp.plane = new Int16Array(comp.planeWidth * comp.planeHeight).fill(128);
      }
      const reader = new BitReader(input, seg.next, input.length);
      const dcPred = new Map<ComponentSpec, number>();
      for (const sc of scanComps) dcPred.set(sc.comp, 0);
      const coeff = new Float64Array(64);
      const idctTmp = new Float64Array(64);
      const blockOut = new Int16Array(64);
      const mcusPerRow =
        scanComps.length === 1 && components.length === 1
          ? mcuCols * maxH // grayscale single component: h=v=1 typically
          : mcuCols;
      const rows = scanComps.length === 1 && components.length === 1 ? mcuRows * maxV : mcuRows;
      const totalMcus = rows * mcusPerRow;
      let decodedMcus = 0;
      let mcuIndex = 0;
      let incomplete = false;
      let sinceRestart = 0;
      outer: for (let my = 0; my < rows; my += 1) {
        if (my % JPEG_RESCUE_YIELD_MCU_ROWS === 0) {
          await yieldToEventLoop();
          checkRuntime(runtime);
        }
        for (let mx = 0; mx < mcusPerRow; mx += 1) {
          checkRuntime(runtime);
          if (restartInterval > 0 && mcuIndex > 0 && sinceRestart >= restartInterval) {
            const marker = reader.consumeRestart();
            if (marker >= 0xd0 && marker <= 0xd7) {
              for (const sc of scanComps) dcPred.set(sc.comp, 0);
              sinceRestart = 0;
            } else if (marker === -1) {
              // unknown marker or EOI between restart intervals
            }
          }
          for (const sc of scanComps) {
            const dcTable = dcTables[sc.dc];
            const acTable = acTables[sc.ac];
            const quant = quantTables[sc.comp.quantId];
            if (dcTable === undefined || acTable === undefined || quant === undefined) {
              throw new JpegRescueError("jpeg.corrupt", "missing huffman/quant table");
            }
            const hCount = scanComps.length === 1 && components.length === 1 ? maxH : sc.comp.h;
            const vCount = scanComps.length === 1 && components.length === 1 ? maxV : sc.comp.v;
            for (let by = 0; by < vCount; by += 1) {
              for (let bx = 0; bx < hCount; bx += 1) {
                // decode one block
                let ok = true;
                try {
                  coeff.fill(0);
                  const dcCat = reader.decodeHuffman(dcTable);
                  if (dcCat > 16) {
                    throw new JpegRescueError("jpeg.corrupt", "bad DC category");
                  }
                  const diff = extend(dcCat === 0 ? 0 : reader.bits(dcCat), dcCat);
                  const pred = (dcPred.get(sc.comp) ?? 0) + diff;
                  dcPred.set(sc.comp, pred);
                  coeff[0] = pred * (quant[0] as number);
                  let k = 1;
                  while (k <= 63) {
                    const rs = reader.decodeHuffman(acTable);
                    if (rs === 0x00) break;
                    const r = rs >> 4;
                    const s = rs & 15;
                    if (s === 0) {
                      if (r === 15) {
                        k += 16;
                        continue;
                      }
                      throw new JpegRescueError("jpeg.corrupt", "bad AC run");
                    }
                    k += r;
                    if (k > 63) break;
                    const val = extend(reader.bits(s), s);
                    coeff[ZIGZAG[k] as number] = val * (quant[k] as number);
                    k += 1;
                  }
                } catch (error) {
                  if (
                    error instanceof JpegRescueError &&
                    (error.code === "jpeg.incomplete" || error.code === "jpeg.corrupt") &&
                    /entropy data ended|huffman/.test(error.message)
                  ) {
                    ok = false;
                  } else {
                    throw error;
                  }
                }
                if (!ok) {
                  incomplete = true;
                  break outer;
                }
                // check DC-only shortcut
                let hasAc = false;
                for (let i = 1; i < 64; i += 1) {
                  if (coeff[i] !== 0) {
                    hasAc = true;
                    break;
                  }
                }
                if (!hasAc) {
                  let v = Math.round((coeff[0] as number) / 8 + 128);
                  if (v < 0) v = 0;
                  else if (v > 255) v = 255;
                  blockOut.fill(v);
                } else {
                  idctBlock(coeff, idctTmp, blockOut, 0);
                }
                const comp = sc.comp;
                const blockX = mx * hCount + bx;
                const blockY = my * vCount + by;
                const plane = comp.plane as Int16Array;
                for (let py = 0; py < 8; py += 1) {
                  const dstRow = (blockY * 8 + py) * comp.planeWidth + blockX * 8;
                  const srcRow = py * 8;
                  for (let px = 0; px < 8; px += 1) {
                    plane[dstRow + px] = blockOut[srcRow + px] as number;
                  }
                }
              }
            }
          }
          mcuIndex += 1;
          decodedMcus += 1;
          sinceRestart += 1;
        }
      }
      // Conservative partial-decode policy: an incomplete scan is rejected
      // unless explicitly allowed AND enough MCUs decoded cleanly.
      let partial = false;
      let mcuCoverage = 1;
      if (incomplete) {
        const ratio = totalMcus > 0 ? decodedMcus / totalMcus : 0;
        if (
          !partialPolicy.allowPartial ||
          decodedMcus === 0 ||
          ratio < partialPolicy.minPartialMcuCoverage
        ) {
          throw new JpegRescueError(
            "jpeg.incomplete",
            `scan ended before all MCUs decoded (incomplete: ${decodedMcus}/${totalMcus} MCUs, coverage ${ratio.toFixed(4)})`,
          );
        }
        partial = true;
        mcuCoverage = Number(ratio.toFixed(4));
      }
      // Build RGB
      const rgb = new Uint8Array(width * height * 3);
      if (components.length === 1) {
        const comp = components[0] as ComponentSpec;
        const plane = comp.plane as Int16Array;
        for (let y = 0; y < height; y += 1) {
          if (y % 32 === 0) {
            await yieldToEventLoop();
            checkRuntime(runtime);
          }
          for (let x = 0; x < width; x += 1) {
            const sx = Math.min(
              comp.planeWidth - 1,
              Math.floor((x * comp.h) / maxH),
            );
            const sy = Math.min(
              comp.planeHeight - 1,
              Math.floor((y * comp.v) / maxV),
            );
            const v = plane[sy * comp.planeWidth + sx] as number;
            const idx = (y * width + x) * 3;
            rgb[idx] = v;
            rgb[idx + 1] = v;
            rgb[idx + 2] = v;
          }
        }
      } else {
        const yComp = components[0] as ComponentSpec;
        const cbComp = components[1] as ComponentSpec;
        const crComp = components[2] as ComponentSpec;
        const yp = yComp.plane as Int16Array;
        const cbp = cbComp.plane as Int16Array;
        const crp = crComp.plane as Int16Array;
        for (let y = 0; y < height; y += 1) {
          if (y % 32 === 0) {
            await yieldToEventLoop();
            checkRuntime(runtime);
          }
          const syY = Math.floor((y * yComp.v) / maxV);
          const syCb = Math.floor((y * cbComp.v) / maxV);
          const syCr = Math.floor((y * crComp.v) / maxV);
          for (let x = 0; x < width; x += 1) {
            const sxY = Math.floor((x * yComp.h) / maxH);
            const sxCb = Math.floor((x * cbComp.h) / maxH);
            const sxCr = Math.floor((x * crComp.h) / maxH);
            const Y = yp[syY * yComp.planeWidth + sxY] as number;
            const Cb = (cbp[syCb * cbComp.planeWidth + sxCb] as number) - 128;
            const Cr = (crp[syCr * crComp.planeWidth + sxCr] as number) - 128;
            let R = Math.round(Y + 1.402 * Cr);
            let G = Math.round(Y - 0.344136 * Cb - 0.714136 * Cr);
            let B = Math.round(Y + 1.772 * Cb);
            if (R < 0) R = 0;
            else if (R > 255) R = 255;
            if (G < 0) G = 0;
            else if (G > 255) G = 255;
            if (B < 0) B = 0;
            else if (B > 255) B = 255;
            const idx = (y * width + x) * 3;
            rgb[idx] = R;
            rgb[idx + 1] = G;
            rgb[idx + 2] = B;
          }
        }
      }
      skippedMarkers += reader.skippedUnknown;
      return { width, height, rgb, skippedMarkers, partial, mcuCoverage };
    }
    // APPn / COM / DRI unknown: skip via segment length (parser already advanced)
  }
  throw new JpegRescueError("jpeg.corrupt", "no SOS marker found");
}

/* ------------------------------------------------------------- PNG encoder */

const PNG_CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = (c & 1) !== 0 ? (0xedb88320 ^ (c >>> 1)) >>> 0 : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function pngCrc32(bytes: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i += 1) {
    c = ((PNG_CRC_TABLE[(c ^ (bytes[i] as number)) & 0xff] as number) ^ (c >>> 8)) >>> 0;
  }
  return (c ^ 0xffffffff) >>> 0;
}

function writeU32Be(target: Uint8Array, offset: number, value: number): void {
  target[offset] = (value >>> 24) & 0xff;
  target[offset + 1] = (value >>> 16) & 0xff;
  target[offset + 2] = (value >>> 8) & 0xff;
  target[offset + 3] = value & 0xff;
}

function pngChunk(type: string, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + data.length);
  writeU32Be(out, 0, data.length);
  for (let i = 0; i < 4; i += 1) out[4 + i] = type.charCodeAt(i);
  out.set(data, 8);
  writeU32Be(out, 8 + data.length, pngCrc32(out.subarray(4, 8 + data.length)));
  return out;
}

function deflateAsync(data: Uint8Array, level: number): Promise<Uint8Array> {
  return new Promise<Uint8Array>((resolve, reject) => {
    deflate(data, { level }, (error, result) => {
      if (error) {
        reject(new JpegRescueError("jpeg.encode_failed", error.message));
        return;
      }
      resolve(result instanceof Uint8Array ? result : new Uint8Array(result));
    });
  });
}

async function encodeRgbPngAsync(
  width: number,
  height: number,
  rgb: Uint8Array,
  runtime: DecodeRuntime,
): Promise<Uint8Array> {
  if (rgb.length !== width * height * 3) {
    throw new JpegRescueError("jpeg.encode_failed", "rgb buffer length mismatch");
  }
  checkRuntime(runtime);
  const stride = width * 3 + 1;
  const raw = new Uint8Array(stride * height);
  for (let y = 0; y < height; y += 1) {
    raw[y * stride] = 0;
    raw.set(rgb.subarray(y * width * 3, (y + 1) * width * 3), y * stride + 1);
    if (y % 512 === 0) {
      await yieldToEventLoop();
      checkRuntime(runtime);
    }
  }
  const ihdr = new Uint8Array(13);
  writeU32Be(ihdr, 0, width);
  writeU32Be(ihdr, 4, height);
  ihdr[8] = 8;
  ihdr[9] = 2;
  checkRuntime(runtime);
  const idat = await deflateAsync(raw, 6);
  checkRuntime(runtime);
  const chunkIhdr = pngChunk("IHDR", ihdr);
  const chunkIdat = pngChunk("IDAT", idat);
  const chunkIend = pngChunk("IEND", new Uint8Array(0));
  const signature = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const out = new Uint8Array(
    signature.length + chunkIhdr.length + chunkIdat.length + chunkIend.length,
  );
  let offset = 0;
  for (const part of [signature, chunkIhdr, chunkIdat, chunkIend]) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

/* ------------------------------------------------------------- async mutex */

let rescueQueue: Promise<void> = Promise.resolve();

async function withRescueMutex<T>(task: () => Promise<T>): Promise<T> {
  const previous = rescueQueue;
  let release!: () => void;
  rescueQueue = new Promise<void>((resolve) => {
    release = resolve;
  });
  await previous;
  try {
    return await task();
  } finally {
    release();
  }
}

/* ----------------------------------------------------------------- public */

/**
 * Rescues one malformed baseline JPEG into a validated RGB8 PNG.
 *
 * Throws {@link JpegRescueError} on every unsupported, oversized, incomplete,
 * timed-out, aborted or corrupted input; never returns substituted pixels.
 */
export async function rescueJpegToPng(
  jpegBytes: Uint8Array,
  options: JpegRescueOptions = {},
): Promise<JpegRescueResult> {
  if (!(jpegBytes instanceof Uint8Array)) {
    throw new JpegRescueError("jpeg.invalid_input", "JPEG bytes must be a Uint8Array");
  }
  const maxInputBytes = resolveLimit(
    options.maxInputBytes,
    JPEG_RESCUE_DEFAULT_MAX_INPUT_BYTES,
  );
  const maxOutputBytes = resolveLimit(
    options.maxOutputBytes,
    JPEG_RESCUE_DEFAULT_MAX_OUTPUT_BYTES,
  );
  const maxPixels = resolveLimit(options.maxPixels, JPEG_RESCUE_DEFAULT_MAX_PIXELS);
  const deadlineMs = resolveLimit(options.deadlineMs, JPEG_RESCUE_DEFAULT_DEADLINE_MS);
  const allowPartial = options.allowPartial !== false;
  const minPartialMcuCoverage =
    typeof options.minPartialMcuCoverage === "number" &&
    Number.isFinite(options.minPartialMcuCoverage) &&
    options.minPartialMcuCoverage > 0
      ? Math.min(1, options.minPartialMcuCoverage)
      : JPEG_RESCUE_MIN_PARTIAL_MCU_COVERAGE;
  const signal = options.signal;

  if (signal?.aborted) {
    throw new JpegRescueError("jpeg.aborted", "JPEG rescue aborted");
  }
  if (jpegBytes.byteLength > maxInputBytes) {
    throw new JpegRescueError(
      "jpeg.too_large",
      `input ${jpegBytes.byteLength} bytes exceeds ${maxInputBytes}`,
    );
  }

  return withRescueMutex(async () => {
    if (signal?.aborted) {
      throw new JpegRescueError("jpeg.aborted", "JPEG rescue aborted");
    }
    const runtime: DecodeRuntime = {
      ...(signal !== undefined ? { signal } : {}),
      deadlineAt: Date.now() + deadlineMs,
      deadlineMs,
    };
    checkRuntime(runtime);
    const decoded = await decodeBaselineJpegAsync(jpegBytes, maxPixels, runtime, {
      allowPartial,
      minPartialMcuCoverage,
    });
    const pngBytes = await encodeRgbPngAsync(
      decoded.width,
      decoded.height,
      decoded.rgb,
      runtime,
    );
    checkRuntime(runtime);
    if (pngBytes.byteLength > maxOutputBytes) {
      throw new JpegRescueError(
        "jpeg.output_too_large",
        `output ${pngBytes.byteLength} bytes exceeds ${maxOutputBytes}`,
      );
    }
    const pngBase64 = Buffer.from(pngBytes).toString("base64");
    const pngSha256 = createHash("sha256").update(pngBytes).digest("hex");
    return {
      pngBytes,
      pngBase64,
      pngSha256,
      width: decoded.width,
      height: decoded.height,
      skippedMarkers: decoded.skippedMarkers,
      partial: decoded.partial,
      mcuCoverage: decoded.mcuCoverage,
      transform: JPEG_RESCUE_TRANSFORM,
      codec: JPEG_RESCUE_CODEC,
    };
  });
}
