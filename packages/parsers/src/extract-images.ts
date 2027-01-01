/**
 * Embedded raster image extraction for `@mocaos/cortex-parsers`.
 *
 * Cortex v2 treats every image as an `EvidenceMedia` record (`docs/v2/09` §5.1),
 * and L1.5 of `docs/v2/10` fixes the order of operations:
 *
 *   sniff magic bytes → size ceiling → strip EXIF/metadata → sha256(clean) → store
 *
 * so the hash always describes exactly the bytes that are stored and later
 * served. Every candidate extracted from a DOCX/PPTX/XLSX/EPUB/PDF container
 * passes the *same* pipeline as a standalone upload: an `<svg><script>` renamed
 * `image1.png`, a 12 MiB photo, a 16×16 bullet icon or a repeated logo is
 * rejected (or deduplicated) before its bytes reach a hasher or a store.
 *
 * Containers are read with the zero-dependency ZIP reader in `office.ts`
 * (central directory only, size ceilings enforced during inflation) and have
 * their metadata stripped by `image.ts` — no native modules, no image
 * re-encoding. Inflation is bounded twice: per entry (`maxImageBytes`, 10 MiB)
 * and per document (`maxTotalMediaBytes`, 128 MiB), so a zip bomb that expands
 * to gigabytes stops at the budget instead of the heap. PDFs are rasterised by
 * poppler's `pdfimages` when it is on `PATH`, with a pure-JS `/DCTDecode` JPEG
 * scanner — a linear marker walk, never a `FF D9` byte hunt — as the offline
 * fallback.
 */

import { spawn } from "node:child_process";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  parseImageMedia,
  sniffMimeType,
  type SupportedImageMimeType,
} from "./image.ts";
import { listZipEntryNames, readZipArchive } from "./office.ts";

export interface ExtractedImage {
  /** Clean EXIF-stripped raster bytes (never raw unstripped bytes). */
  cleanBytes: Uint8Array;
  mimeType: SupportedImageMimeType;
  /** SHA-256 hex digest computed over `cleanBytes` (L1.5 order). */
  sha256: string;
  width?: number;
  height?: number;
  /** 1-based page or slide number when known (e.g. PDF page or PPTX slide). */
  pageNumber?: number;
  /** Archive entry name or synthetic name (`word/media/image1.png`, `pdf-page-3-img-1.png`). */
  mediaName: string;
  byteLength: number;
  strippedSegments: string[];
}

export type PdfImagesRunner = (
  bytes: Uint8Array,
  options: { timeoutMs?: number; signal?: AbortSignal; maxImages?: number },
) => Promise<Array<{ bytes: Uint8Array; pageNumber?: number; mediaName: string }>>;

export interface ExtractImagesOptions {
  /** Minimum width AND height in pixels (default 64, matching v1 VISION_MIN_IMAGE_SIDE=64). */
  minSide?: number;
  /** Minimum byte length after stripping (default 4_096; callers may pass 20_000 for bulk corpora). */
  minBytes?: number;
  /** Maximum single image size in bytes (default 10 * 1024 * 1024). */
  maxImageBytes?: number;
  /** Maximum unique images returned per document (default 200). */
  maxImages?: number;
  /**
   * Maximum total *uncompressed* media bytes inflated from a container
   * (default and hard ceiling: 128 MiB). A caller may lower it, never lift it —
   * it is what keeps a 2 MB zip bomb from inflating gigabytes.
   */
  maxTotalMediaBytes?: number;
  /** Allow spawning `pdfimages` from poppler-utils when on PATH (default true). */
  allowPdfImagesBinary?: boolean;
  /** Injectable runner for hermetic PDF tests. */
  pdfImagesRunner?: PdfImagesRunner;
  /** Cancellation signal. */
  signal?: AbortSignal;
}

export interface ExtractImagesResult {
  images: ExtractedImage[];
  skippedTiny: number;
  skippedDuplicate: number;
  skippedUnsupported: number;
  warnings: string[];
}

const DEFAULT_MIN_SIDE = 64;
const DEFAULT_MIN_BYTES = 4_096;
const DEFAULT_MAX_IMAGE_BYTES = 10 * 1024 * 1024;
const DEFAULT_MAX_IMAGES = 200;

const PDFIMAGES_TIMEOUT_MS = 30_000;
/** Bytes of PDF scanned for a stream dictionary before each `stream` keyword. */
const PDF_DICT_WINDOW_BYTES = 4_096;
/** Hard cap on `stream` headers examined by the pure-JS fallback (linear work). */
const MAX_PDF_STREAM_SCANS = 10_000;
/**
 * Hard ceiling on total *uncompressed* media inflated from one container
 * (mirrors `office.ts` `DEFAULT_MAX_TOTAL_BYTES`). `maxImages * maxImageBytes`
 * alone would allow a 2 GiB zip bomb to be inflated before the per-image
 * ceiling applies.
 */
const DEFAULT_MAX_TOTAL_MEDIA_BYTES = 128 * 1024 * 1024;

const RASTER_EXTENSIONS = new Set(["png", "jpg", "jpeg", "webp", "gif"]);

/** Image formats a container may carry that Cortex cannot serve as media. */
const UNSUPPORTED_IMAGE_EXTENSIONS = new Set([
  "svg",
  "svgz",
  "emf",
  "wmf",
  "tif",
  "tiff",
  "bmp",
  "ico",
  "psd",
  "eps",
  "ai",
  "avif",
  "heic",
]);

type DocumentKind = "pdf" | "docx" | "pptx" | "xlsx" | "epub" | "image" | "other";
type ArchiveKind = "docx" | "pptx" | "xlsx" | "epub";

const MEDIA_PREFIXES: Record<ArchiveKind, string> = {
  docx: "word/media/",
  pptx: "ppt/media/",
  xlsx: "xl/media/",
  // An EPUB has no fixed media directory: every raster entry counts.
  epub: "",
};

// ---------------------------------------------------------------------------
// Candidates
// ---------------------------------------------------------------------------

interface PipelineSettings {
  minSide: number;
  minBytes: number;
  maxImageBytes: number;
  maxImages: number;
  maxTotalMediaBytes: number;
}

interface ImageCandidate {
  bytes: Uint8Array;
  mediaName: string;
  pageNumber?: number;
  /** Announced-but-unsupported media (SVG/EMF/WMF/…) that was never inflated. */
  unsupported?: boolean;
}

function emptyResult(warnings: string[] = []): ExtractImagesResult {
  return {
    images: [],
    skippedTiny: 0,
    skippedDuplicate: 0,
    skippedUnsupported: 0,
    warnings,
  };
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function extensionOf(name: string): string {
  const base = name.split("/").pop() ?? name;
  const dot = base.lastIndexOf(".");
  return dot <= 0 ? "" : base.slice(dot + 1).toLowerCase();
}

function isRasterName(name: string): boolean {
  return RASTER_EXTENSIONS.has(extensionOf(name));
}

function decodeAsciiPrefix(bytes: Uint8Array, limit: number): string {
  const end = Math.min(bytes.byteLength, limit);
  let out = "";
  for (let index = 0; index < end; index += 1) out += String.fromCharCode(bytes[index] as number);
  return out;
}

/**
 * SVG is markup with script, `xlink:href` and CSS escapes — never a raster, and
 * never served from the media route. It is rejected by extension *and* by
 * payload, so `icon.svg` and an `<svg>` renamed `.png` both fail.
 */
function looksLikeSvg(mediaName: string, bytes: Uint8Array): boolean {
  const extension = extensionOf(mediaName);
  if (extension === "svg" || extension === "svgz") return true;
  const head = decodeAsciiPrefix(bytes, 512).replace(/^\uFEFF/u, "").trimStart().toLowerCase();
  if (!head.startsWith("<")) return false;
  return head.includes("<svg");
}

// ---------------------------------------------------------------------------
// L1.5 pipeline
// ---------------------------------------------------------------------------

/**
 * The single funnel every candidate passes through. The ordering is normative
 * (`docs/v2/10` L1.5) and identical for ZIP media, PDF images and uploads:
 *
 *   1. SVG / unsupported payload      → skippedUnsupported
 *   2. magic-byte sniff               → skippedUnsupported
 *   3. per-image size ceiling         → skippedUnsupported
 *   4. metadata strip (never hashes raw bytes)
 *   5. minSide / minBytes filter      → skippedTiny
 *   6. sha256 dedupe                  → skippedDuplicate
 *   7. maxImages cap
 */
class ImageIngestor {
  readonly images: ExtractedImage[] = [];
  readonly warnings: string[] = [];
  skippedTiny = 0;
  skippedDuplicate = 0;
  skippedUnsupported = 0;

  private readonly settings: PipelineSettings;
  private readonly signal: AbortSignal | undefined;
  private readonly seen = new Set<string>();
  private totalExtractedBytes = 0;
  private truncationNoted = false;
  private abortNoted = false;
  private totalBytesNoted = false;

  constructor(settings: PipelineSettings, signal?: AbortSignal) {
    this.settings = settings;
    this.signal = signal;
  }

  private get aborted(): boolean {
    return this.signal?.aborted === true;
  }

  /** True when no further candidate should be read from the container. */
  get stopped(): boolean {
    return (
      this.aborted ||
      this.images.length >= this.settings.maxImages ||
      this.totalExtractedBytes >= this.settings.maxTotalMediaBytes
    );
  }

  /** Record *why* the loop stopped — only called when a candidate was left over. */
  noteStopped(): void {
    if (this.aborted) {
      if (this.abortNoted) return;
      this.abortNoted = true;
      this.warnings.push("Image extraction aborted");
      return;
    }
    if (this.truncationNoted) return;
    this.truncationNoted = true;
    const limit = this.settings.maxImages;
    this.warnings.push(
      `Stopped after ${limit} embedded image${limit === 1 ? "" : "s"} (limit reached)`,
    );
  }

  add(candidate: ImageCandidate): void {
    const { mediaName } = candidate;
    if (candidate.unsupported === true) {
      this.skippedUnsupported += 1;
      this.warnings.push(`Blocked unsupported embedded media ${mediaName}`);
      return;
    }

    const bytes = candidate.bytes;
    // 1. SVG first: its bytes are hostile markup, never pixels.
    if (looksLikeSvg(mediaName, bytes)) {
      this.skippedUnsupported += 1;
      this.warnings.push(`Blocked SVG embedded media ${mediaName}`);
      return;
    }

    // 2. Never trust the entry name — sniff the magic bytes.
    const sniffed = sniffMimeType(bytes);
    if (sniffed === undefined) {
      this.skippedUnsupported += 1;
      this.warnings.push(
        `Skipped unsupported embedded media ${mediaName} (not a PNG/JPEG/WebP/GIF raster)`,
      );
      return;
    }

    // 3. Ceiling before any parsing work is done.
    if (bytes.byteLength > this.settings.maxImageBytes) {
      this.skippedUnsupported += 1;
      this.warnings.push(
        `Skipped oversized embedded image ${mediaName} (${bytes.byteLength} bytes > ${this.settings.maxImageBytes} byte ceiling)`,
      );
      return;
    }

    // 4. Strip EXIF/metadata *before* hashing. The declared MIME type is the
    //    sniffed one, so a mislabelled entry cannot fail the magic-byte check.
    let parsed: ReturnType<typeof parseImageMedia>;
    try {
      parsed = parseImageMedia(bytes, mediaName, {
        maxBytes: this.settings.maxImageBytes,
        mimeType: sniffed,
      });
    } catch (error) {
      this.skippedUnsupported += 1;
      this.warnings.push(`Failed to strip embedded image ${mediaName}: ${errorMessage(error)}`);
      return;
    }

    // 5. Tiny icons and decorative rules carry no evidence. An image whose
    //    dimensions cannot be read (truncated SOF, corrupt IHDR) can never
    //    prove it clears the minimum side, so it is refused rather than
    //    allowed to slip past the guard.
    const minSide = this.settings.minSide;
    if (minSide > 0 && (parsed.width === undefined || parsed.height === undefined)) {
      this.skippedUnsupported += 1;
      this.warnings.push(
        `Skipped embedded image ${mediaName} with unreadable dimensions (cannot enforce the ${minSide}px minimum)`,
      );
      return;
    }
    if (
      minSide > 0 &&
      ((parsed.width !== undefined && parsed.width < minSide) ||
        (parsed.height !== undefined && parsed.height < minSide))
    ) {
      this.skippedTiny += 1;
      return;
    }
    if (parsed.cleanBytes.byteLength < this.settings.minBytes) {
      this.skippedTiny += 1;
      return;
    }

    // 6. The same logo on ten pages is one piece of evidence.
    if (this.seen.has(parsed.sha256)) {
      this.skippedDuplicate += 1;
      return;
    }
    this.seen.add(parsed.sha256);

    // 7. Cap unique images and cumulative extracted media bytes per document.
    if (this.images.length >= this.settings.maxImages) return;
    if (this.totalExtractedBytes + parsed.cleanBytes.byteLength > this.settings.maxTotalMediaBytes) {
      if (!this.totalBytesNoted) {
        this.totalBytesNoted = true;
        this.warnings.push(
          `Stopped extracting embedded images after reaching ${this.settings.maxTotalMediaBytes} byte cumulative media ceiling`,
        );
      }
      this.skippedUnsupported += 1;
      return;
    }

    this.totalExtractedBytes += parsed.cleanBytes.byteLength;
    this.images.push({
      cleanBytes: parsed.cleanBytes,
      mimeType: parsed.mimeType,
      sha256: parsed.sha256,
      ...(parsed.width !== undefined ? { width: parsed.width } : {}),
      ...(parsed.height !== undefined ? { height: parsed.height } : {}),
      ...(candidate.pageNumber !== undefined ? { pageNumber: candidate.pageNumber } : {}),
      mediaName,
      byteLength: parsed.cleanBytes.byteLength,
      strippedSegments: [...parsed.strippedSegments],
    });
  }

  result(): ExtractImagesResult {
    return {
      images: this.images,
      skippedTiny: this.skippedTiny,
      skippedDuplicate: this.skippedDuplicate,
      skippedUnsupported: this.skippedUnsupported,
      warnings: [...this.warnings],
    };
  }
}

/** Drain candidates in container order, honouring abort and the image cap. */
function ingestAll(ingestor: ImageIngestor, candidates: Iterable<ImageCandidate>): void {
  for (const candidate of candidates) {
    if (ingestor.stopped) {
      ingestor.noteStopped();
      break;
    }
    ingestor.add(candidate);
  }
}

// ---------------------------------------------------------------------------
// ZIP containers: DOCX / PPTX / XLSX / EPUB
// ---------------------------------------------------------------------------

function underMediaRoot(name: string, kind: ArchiveKind): boolean {
  const prefix = MEDIA_PREFIXES[kind];
  return prefix.length === 0 ? true : name.startsWith(prefix);
}

/**
 * Inflate only raster media entries (`word/media/*.png`, `ppt/media/*.jpeg`, …).
 * XML, SVG, video, EMF and WMF are listed from the central directory — never
 * inflated — so a hostile `icon.svg` costs no memory and still gets counted as
 * blocked when it reaches the pipeline.
 */
function extractFromArchive(
  bytes: Uint8Array,
  kind: ArchiveKind,
  ingestor: ImageIngestor,
  settings: PipelineSettings,
): void {
  const archive = readZipArchive(bytes, {
    maxEntryBytes: settings.maxImageBytes,
    maxTotalBytes: settings.maxTotalMediaBytes,
    includeEntry: (name) => underMediaRoot(name, kind) && isRasterName(name),
  });
  for (const warning of archive.warnings) ingestor.warnings.push(warning);

  const candidates: ImageCandidate[] = [];
  for (const name of listZipEntryNames(bytes)) {
    if (!underMediaRoot(name, kind)) continue;
    const extension = extensionOf(name);
    if (UNSUPPORTED_IMAGE_EXTENSIONS.has(extension)) {
      candidates.push({ bytes: new Uint8Array(0), mediaName: name, unsupported: true });
      continue;
    }
    if (!RASTER_EXTENSIONS.has(extension)) continue;
    const entry = archive.entries.get(name);
    if (entry === undefined) continue;
    candidates.push({ bytes: entry, mediaName: name });
  }
  ingestAll(ingestor, candidates);
}

// ---------------------------------------------------------------------------
// PDF
// ---------------------------------------------------------------------------

interface PdfCandidate {
  bytes: Uint8Array;
  pageNumber?: number;
  mediaName: string;
}

type PdfimagesStatus = "ok" | "enoent" | "failed" | "timeout" | "aborted";

function toBufferView(bytes: Uint8Array): Buffer {
  if (Buffer.isBuffer(bytes)) return bytes;
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

/** Run `pdfimages -png -p`, bounded by a timeout and killed on abort. */
function spawnPdfimages(
  pdfPath: string,
  prefix: string,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<PdfimagesStatus> {
  return new Promise<PdfimagesStatus>((resolve) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let child: ReturnType<typeof spawn>;
    const finish = (status: PdfimagesStatus): void => {
      if (settled) return;
      settled = true;
      if (timer !== undefined) clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      resolve(status);
    };
    const onAbort = (): void => {
      child.kill("SIGKILL");
      finish("aborted");
    };
    try {
      child = spawn("pdfimages", ["-png", "-p", pdfPath, prefix], { stdio: "ignore" });
    } catch {
      finish("failed");
      return;
    }
    timer = setTimeout(() => {
      child.kill("SIGKILL");
      finish("timeout");
    }, timeoutMs);
    signal?.addEventListener("abort", onAbort, { once: true });
    if (signal?.aborted === true) {
      child.kill("SIGKILL");
      finish("aborted");
      return;
    }
    child.on("error", (error: NodeJS.ErrnoException) => {
      finish(error.code === "ENOENT" ? "enoent" : "failed");
    });
    child.on("close", (code) => finish(code === 0 ? "ok" : "failed"));
  });
}

/**
 * Rasterise a PDF in a private temp directory. `-p` makes poppler embed the
 * 1-based page number in every output filename (`<prefix>-<page>-<num>.png`),
 * which is how the exact provenance is recovered. The directory is always
 * removed in `finally`; a missing binary returns `[]` instead of throwing.
 */
async function runPdfimagesBinary(
  bytes: Uint8Array,
  settings: PipelineSettings,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<{ status: PdfimagesStatus; candidates: PdfCandidate[] }> {
  const directory = await mkdtemp(join(tmpdir(), "cortex-pdfimages-"));
  try {
    const pdfPath = join(directory, "document.pdf");
    await writeFile(pdfPath, bytes);
    const prefix = join(directory, "img");
    const status = await spawnPdfimages(pdfPath, prefix, timeoutMs, signal);
    if (status !== "ok") return { status, candidates: [] };

    const produced: Array<{ file: string; page: number; index: number }> = [];
    for (const file of await readdir(directory)) {
      const match = /^img-(\d+)-(\d+)\.png$/u.exec(file);
      if (match === null) continue;
      produced.push({
        file,
        page: Number.parseInt(match[1] as string, 10),
        index: Number.parseInt(match[2] as string, 10),
      });
    }
    produced.sort((left, right) => left.page - right.page || left.index - right.index);

    const candidates: PdfCandidate[] = [];
    for (const item of produced) {
      if (candidates.length >= settings.maxImages) break;
      const data = await readFile(join(directory, item.file));
      candidates.push({
        bytes: new Uint8Array(data),
        pageNumber: item.page,
        mediaName: `pdf-page-${item.page}-img-${item.index}.png`,
      });
    }
    return { status, candidates };
  } finally {
    await rm(directory, { recursive: true, force: true }).catch(() => undefined);
  }
}

/**
 * Walk a JPEG's marker segments and return its exact end offset.
 *
 * Scanning for the first `FF D9` after SOI is wrong: an APP1 EXIF segment that
 * carries a thumbnail contains a *complete* `FF D8 … FF D9` JPEG inside its
 * payload, and an entropy-coded scan legitimately contains `FF 00` byte
 * stuffing and `FF D0…D7` restart markers. Only a linear segment walk — skip
 * every variable-length segment by its stated length, then walk the
 * byte-stuffed entropy data between scans — finds the real end, so EXIF (and
 * the GPS coordinates inside it) can never survive into "clean" bytes.
 *
 * `end` is exclusive and points just past EOI; `scannedTo` is where the walk
 * gave up on failure, which lets the PDF scanner resume without re-walking.
 */
interface JpegWalkResult {
  end: number;
  scannedTo: number;
}

/** Skip `FF 00` stuffing and `FF D0…D7` restart markers; stop at a real marker. */
function skipEntropyCodedData(view: Buffer, start: number, limit: number): number {
  let index = start;
  while (index + 1 < limit) {
    if (view[index] !== 0xff) {
      index += 1;
      continue;
    }
    const next = view[index + 1] as number;
    if (next === 0x00 || (next >= 0xd0 && next <= 0xd7)) {
      index += 2;
      continue;
    }
    if (next === 0xff) {
      // Fill byte before the marker proper.
      index += 1;
      continue;
    }
    return index;
  }
  return -1;
}

function walkJpeg(view: Buffer, soi: number, limit: number): JpegWalkResult {
  if (view[soi] !== 0xff || view[soi + 1] !== 0xd8) return { end: -1, scannedTo: soi };
  let offset = soi + 2;
  while (offset + 1 < limit) {
    if (view[offset] !== 0xff) return { end: -1, scannedTo: offset };
    // Skip fill bytes so `FF FF FF E1` still reads as APP1.
    let markerIndex = offset + 1;
    while (markerIndex < limit && view[markerIndex] === 0xff) markerIndex += 1;
    if (markerIndex >= limit) return { end: -1, scannedTo: limit };
    const marker = view[markerIndex] as number;

    if (marker === 0xd9) return { end: markerIndex + 1, scannedTo: markerIndex + 1 };
    // TEM (0x01) and RSTn (0xD0…D7) are standalone: no length field.
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      offset = markerIndex + 1;
      continue;
    }
    if (marker === 0xd8) {
      // A nested SOI is corrupt, but tolerating it keeps the walk monotonic.
      offset = markerIndex + 1;
      continue;
    }
    if (markerIndex + 2 >= limit) return { end: -1, scannedTo: limit };
    const segmentLength =
      ((view[markerIndex + 1] as number) << 8) | (view[markerIndex + 2] as number);
    if (segmentLength < 2) return { end: -1, scannedTo: markerIndex + 1 };
    // markerIndex points at the marker byte; the length counts itself + payload.
    const segmentEnd = markerIndex + 1 + segmentLength;
    if (segmentEnd > limit) return { end: -1, scannedTo: limit };

    if (marker === 0xda) {
      // SOS: skip the header, then the byte-stuffed entropy data until the next
      // real marker — which may be EOI or another SOS (progressive JPEG).
      const nextMarker = skipEntropyCodedData(view, segmentEnd, limit);
      if (nextMarker < 0) return { end: -1, scannedTo: limit };
      offset = nextMarker;
      continue;
    }
    // APPn/SOFn/DQT/DHT/COM/…: jump the whole segment, so any `FF D9` inside an
    // APP1 EXIF thumbnail payload is skipped untouched.
    offset = segmentEnd;
  }
  return { end: -1, scannedTo: limit };
}

/**
 * Pure-JS fallback: walk the PDF bytes for `/Subtype /Image` + `/DCTDecode`
 * streams and copy the embedded JPEG verbatim, using the marker walker above
 * to find its real end.
 *
 * Linear in the file size: the dictionary window moves monotonically forward
 * (each byte is inspected at most once), a failed JPEG walk resumes `searchFrom`
 * where the walk stopped, and the number of `stream` headers examined is capped
 * — so `stream\n` filler or endless `/DCTDecode`+SOI runs cannot go quadratic.
 */
function scanPdfEmbeddedJpegs(
  bytes: Uint8Array,
  settings: PipelineSettings,
): PdfCandidate[] {
  const candidates: PdfCandidate[] = [];
  if (settings.maxImages <= 0 || bytes.byteLength < 16) return candidates;
  const view = toBufferView(bytes);
  const streamKeyword = Buffer.from("stream", "latin1");
  const endKeyword = Buffer.from("end", "latin1");
  const endstreamKeyword = Buffer.from("endstream", "latin1");
  let searchFrom = 0;
  let dictCursor = 0;
  let scans = 0;

  while (candidates.length < settings.maxImages && scans < MAX_PDF_STREAM_SCANS) {
    const position = view.indexOf(streamKeyword, searchFrom);
    if (position < 0) break;
    searchFrom = position + streamKeyword.byteLength;
    // `endstream` ends a stream, it does not start one.
    if (
      position >= endKeyword.byteLength &&
      view.subarray(position - endKeyword.byteLength, position).equals(endKeyword)
    ) {
      continue;
    }
    scans += 1;

    // Only the bytes since the previous header are new: the window can never
    // overlap the previous one, so total dictionary work stays linear.
    const dictStart = Math.max(dictCursor, position - PDF_DICT_WINDOW_BYTES);
    const dictionary = view.subarray(dictStart, position).toString("latin1");
    dictCursor = position;
    if (!/\/DCTDecode\b/u.test(dictionary)) continue;
    if (!/\/Subtype\s*\/Image\b/u.test(dictionary)) continue;

    let start = position + streamKeyword.byteLength;
    if (view[start] === 0x0d) start += 1;
    if (view[start] === 0x0a) start += 1;
    // JPEG SOI — the stream data must actually be a JPEG.
    if (view[start] !== 0xff || view[start + 1] !== 0xd8 || view[start + 2] !== 0xff) continue;

    // The walk is bounded by the per-image ceiling and the file length.
    const walk = walkJpeg(view, start, Math.min(view.byteLength, start + settings.maxImageBytes));
    if (walk.end < 0) {
      // No EOI: resume past the failed JPEG *and* its endstream, or — when the
      // stream is unterminated — past everything the walk already consumed, so
      // no byte is ever walked twice.
      const endstream = view.indexOf(endstreamKeyword, start);
      const resume =
        endstream >= 0 ? endstream + endstreamKeyword.byteLength : walk.scannedTo;
      if (resume <= searchFrom) break;
      searchFrom = resume;
      dictCursor = Math.max(dictCursor, resume);
      continue;
    }

    candidates.push({
      bytes: bytes.slice(start, walk.end),
      mediaName: `pdf-embedded-img-${candidates.length + 1}.jpg`,
    });
    searchFrom = walk.end;
    dictCursor = Math.max(dictCursor, walk.end);
  }
  return candidates;
}

/** Sanitize injected runner output: never trust shapes, page numbers or names. */
function normalizePdfCandidates(
  raw: Array<{ bytes: Uint8Array; pageNumber?: number; mediaName: string }>,
  maxImages: number,
): PdfCandidate[] {
  const candidates: PdfCandidate[] = [];
  for (const item of raw) {
    if (candidates.length >= maxImages) break;
    if (!(item.bytes instanceof Uint8Array) || item.bytes.byteLength === 0) continue;
    const pageNumber =
      typeof item.pageNumber === "number" &&
      Number.isFinite(item.pageNumber) &&
      item.pageNumber >= 1
        ? Math.floor(item.pageNumber)
        : undefined;
    const mediaName =
      typeof item.mediaName === "string" && item.mediaName.length > 0
        ? item.mediaName
        : `pdf-image-${candidates.length + 1}`;
    candidates.push({
      bytes: item.bytes,
      mediaName,
      ...(pageNumber !== undefined ? { pageNumber } : {}),
    });
  }
  return candidates;
}

async function extractPdfCandidates(
  bytes: Uint8Array,
  options: ExtractImagesOptions,
  settings: PipelineSettings,
): Promise<{ candidates: PdfCandidate[]; warnings: string[] }> {
  const warnings: string[] = [];
  const maxImages = settings.maxImages;
  let candidates: PdfCandidate[] = [];

  if (options.pdfImagesRunner !== undefined) {
    try {
      const raw = await options.pdfImagesRunner(bytes, {
        timeoutMs: PDFIMAGES_TIMEOUT_MS,
        ...(options.signal !== undefined ? { signal: options.signal } : {}),
        maxImages,
      });
      candidates = normalizePdfCandidates(raw, maxImages);
    } catch (error) {
      warnings.push(`Injected pdfimages runner failed: ${errorMessage(error)}`);
    }
  } else if (options.allowPdfImagesBinary !== false) {
    try {
      const outcome = await runPdfimagesBinary(
        bytes,
        settings,
        PDFIMAGES_TIMEOUT_MS,
        options.signal,
      );
      candidates = normalizePdfCandidates(outcome.candidates, maxImages);
      if (outcome.status === "enoent") {
        warnings.push(
          "pdfimages (poppler-utils) is not on PATH; used the pure-JS /DCTDecode fallback",
        );
      } else if (outcome.status === "timeout") {
        warnings.push(`pdfimages timed out after ${PDFIMAGES_TIMEOUT_MS} ms`);
      } else if (outcome.status === "aborted") {
        warnings.push("pdfimages was aborted");
      } else if (outcome.status === "failed") {
        warnings.push("pdfimages exited with a non-zero status");
      }
    } catch (error) {
      warnings.push(`pdfimages failed: ${errorMessage(error)}`);
    }
  }

  if (candidates.length === 0) {
    candidates = normalizePdfCandidates(scanPdfEmbeddedJpegs(bytes, settings), maxImages);
  }
  return { candidates, warnings };
}

// ---------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------

function classify(filename: string, bytes: Uint8Array): DocumentKind {
  const extension = extensionOf(filename);
  switch (extension) {
    case "pdf":
      return "pdf";
    case "docx":
    case "docm":
      return "docx";
    case "pptx":
    case "pptm":
      return "pptx";
    case "xlsx":
    case "xlsm":
      return "xlsx";
    case "epub":
      return "epub";
    case "png":
    case "jpg":
    case "jpeg":
    case "webp":
    case "gif":
      return "image";
    default:
      // An unknown extension is not a licence to guess: only the magic bytes
      // may promote a file to an image or a PDF.
      if (sniffMimeType(bytes) !== undefined) return "image";
      if (decodeAsciiPrefix(bytes, 5) === "%PDF-") return "pdf";
      return "other";
  }
}

/**
 * Extract every embedded raster image from `bytes`, in container order, with
 * EXIF/metadata already stripped and `sha256` computed over the clean bytes.
 *
 * Handles DOCX (`word/media/*`), PPTX (`ppt/media/*`), XLSX (`xl/media/*`),
 * EPUB (any raster entry), PDF (pdfimages, or the `/DCTDecode` fallback) and
 * standalone raster uploads. Every other format returns an empty result.
 */
export async function extractEmbeddedImages(
  bytes: Uint8Array,
  filename: string,
  options: ExtractImagesOptions = {},
): Promise<ExtractImagesResult> {
  const maxImages = Math.max(0, options.maxImages ?? DEFAULT_MAX_IMAGES);
  const maxImageBytes = options.maxImageBytes ?? DEFAULT_MAX_IMAGE_BYTES;
  // `maxImages * maxImageBytes` is not a memory bound (200 × 10 MiB = 2 GiB), so
  // the total inflation budget is capped at 128 MiB. A caller may lower it.
  const perDocumentCap = Math.min(
    Math.max(1, maxImages) * maxImageBytes,
    DEFAULT_MAX_TOTAL_MEDIA_BYTES,
  );
  const requestedTotal = options.maxTotalMediaBytes;
  const maxTotalMediaBytes =
    requestedTotal === undefined || !Number.isFinite(requestedTotal) || requestedTotal <= 0
      ? perDocumentCap
      : Math.min(Math.floor(requestedTotal), DEFAULT_MAX_TOTAL_MEDIA_BYTES);
  const settings: PipelineSettings = {
    minSide: options.minSide ?? DEFAULT_MIN_SIDE,
    minBytes: options.minBytes ?? DEFAULT_MIN_BYTES,
    maxImageBytes,
    maxImages,
    maxTotalMediaBytes,
  };
  if (options.signal?.aborted === true) {
    return emptyResult(["Image extraction aborted before start"]);
  }
  if (bytes.byteLength === 0) return emptyResult();

  const ingestor = new ImageIngestor(settings, options.signal);
  const kind = classify(filename, bytes);

  switch (kind) {
    case "image": {
      ingestAll(ingestor, [{ bytes, mediaName: filename }]);
      break;
    }
    case "docx":
    case "pptx":
    case "xlsx":
    case "epub": {
      extractFromArchive(bytes, kind, ingestor, settings);
      break;
    }
    case "pdf": {
      // An abort that lands while pdfimages runs is honoured by `ingestAll`
      // before a single candidate is hashed — see `ImageIngestor.stopped`.
      const { candidates, warnings } = await extractPdfCandidates(bytes, options, settings);
      ingestor.warnings.push(...warnings);
      ingestAll(ingestor, candidates);
      break;
    }
    default: {
      return emptyResult();
    }
  }

  return ingestor.result();
}
