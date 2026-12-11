/**
 * Cortex v1.0 library reader: either an extracted directory containing
 * `manifest.json` + NDJSON streams, or the original ZIP archive.
 *
 * Wave 4 (`cortex/perf-ops@1` §2.2) makes the reader streaming-first.
 *
 * - `readV1Manifest()` reads ONLY `manifest.json` (central-directory lookup for
 *   a ZIP, never the whole archive) and derives a deterministic `importId`
 *   from a streaming SHA-256 of the file (or, for a directory, a hash of the
 *   manifest plus each stream's size/mtime).
 * - `streamV1Section()` yields one parsed row at a time. A ZIP entry's local
 *   data offset + compressed size come from the central directory, a bounded
 *   `{ start, end }` read stream is inflated through `zlib.createInflateRaw()`
 *   (or passed through raw for `method === 0`) and split by `readline`; a
 *   directory section is read with `fs.createReadStream` the same way.
 * - `statV1Section()` counts records/bytes and an incremental SHA-256 in
 *   O(1) memory.
 *
 * Large v1 `embedding` float arrays (57k chunks × 2048 floats ≈ 900 MB) are
 * dropped by a `JSON.parse` reviver during the streaming parse unless the
 * caller explicitly asks to keep them.
 *
 * `readV1Library()` / `zipEntries()` stay exported and byte-identical in
 * behaviour for existing callers; they materialise whole streams and are the
 * small-fixture / backwards-compatible surface.
 */

import { createHash } from "node:crypto";
import {
  closeSync,
  createReadStream,
  existsSync,
  fstatSync,
  openSync,
  readFileSync,
  readdirSync,
  readSync,
  statSync,
} from "node:fs";
import { extname, join } from "node:path";
import { createInterface } from "node:readline";
import { Readable } from "node:stream";
import { createInflateRaw, inflateRawSync } from "node:zlib";

import { CortexError } from "./types.ts";

export const V1_STREAMS = [
  "collections",
  "documents",
  "chunks",
  "entities",
  "retired_entities",
  "relationships",
  "communities",
] as const;

export type V1StreamName = (typeof V1_STREAMS)[number];

export interface V1Library {
  sourcePath: string;
  manifest: Record<string, unknown>;
  streams: Record<V1StreamName, Array<Record<string, unknown>>>;
  rawStreamText: Record<V1StreamName, string>;
}

interface ZipEntry {
  name: string;
  data: Uint8Array;
}

/** One central-directory record of a ZIP archive (plus its resolved data offset). */
export interface ZipDirectoryEntry {
  name: string;
  /** 0 = stored, 8 = deflate. */
  method: number;
  compressedSize: number;
  uncompressedSize: number;
  /** Offset of the local file header. */
  localOffset: number;
  /** Absolute byte offset of the (possibly compressed) payload. */
  dataStart: number;
}

/** Zip64 end of central directory *record* values. */
export interface Zip64DirectoryInfo {
  entryCount: number;
  centralOffset: number;
  centralSize: number;
}

const EOCD_SIGNATURE = 0x06054b50;
const ZIP64_EOCD_SIGNATURE = 0x06064b50;
const ZIP64_LOCATOR_SIGNATURE = 0x07064b50;
const CENTRAL_HEADER_SIGNATURE = 0x02014b50;
const LOCAL_HEADER_SIGNATURE = 0x04034b50;
const ZIP64_EXTRA_ID = 0x0001;
const EOCD_LENGTH = 22;
const ZIP64_EOCD_RECORD_LENGTH = 56;
const ZIP64_LOCATOR_LENGTH = 20;
/** Maximum bytes the EOCD (22) + its comment (65 535) can occupy. */
const EOCD_TAIL_WINDOW = 65_535 + EOCD_LENGTH;
/** Streaming hash/read chunk size for the ZIP import id. */
const HASH_CHUNK_BYTES = 1024 * 1024;

// ---------------------------------------------------------------------------
// ZIP central directory (Zip64 aware, tail-only reads)
// ---------------------------------------------------------------------------

/**
 * Locate the end-of-central-directory signature scanning backwards through the
 * tail buffer. Throws the historical `end of central directory` error so the
 * malformed-archive contract is unchanged.
 */
export function findEndOfCentralDirectory(tail: Buffer): number {
  for (let offset = tail.length - EOCD_LENGTH; offset >= 0; offset -= 1) {
    if (tail.readUInt32LE(offset) === EOCD_SIGNATURE) return offset;
  }
  throw new Error("readZip: end of central directory not found");
}

/**
 * Parse the fixed 56-byte Zip64 end-of-central-directory record.
 *
 * Zip64 replaces the 16-bit entry count and 32-bit central directory offset/size
 * of the classic EOCD with 64-bit fields; a classic EOCD carrying `0xFFFF` /
 * `0xFFFFFFFF` sentinels points at this record through the Zip64 locator.
 */
export function parseZip64EndOfCentralDirectory(record: Buffer): Zip64DirectoryInfo {
  if (record.length < ZIP64_EOCD_RECORD_LENGTH || record.readUInt32LE(0) !== ZIP64_EOCD_SIGNATURE) {
    throw new Error("readZip: corrupt Zip64 end of central directory record");
  }
  return {
    entryCount: Number(record.readBigUInt64LE(32)),
    centralSize: Number(record.readBigUInt64LE(40)),
    centralOffset: Number(record.readBigUInt64LE(48)),
  };
}

/** Parse the 20-byte Zip64 locator; returns the absolute Zip64 EOCD record offset. */
export function parseZip64EndOfCentralDirectoryLocator(locator: Buffer): number {
  if (locator.length < ZIP64_LOCATOR_LENGTH || locator.readUInt32LE(0) !== ZIP64_LOCATOR_SIGNATURE) {
    throw new Error("readZip: corrupt Zip64 end of central directory locator");
  }
  return Number(locator.readBigUInt64LE(8));
}

/** Resolve the central directory location from the EOCD tail (classic or Zip64). */
function resolveCentralDirectory(
  fd: number,
  tail: Buffer,
  eocdOffset: number,
): { entryCount: number; centralOffset: number; centralSize: number } {
  const entryCount = tail.readUInt16LE(eocdOffset + 10);
  const centralSize = tail.readUInt32LE(eocdOffset + 12);
  const centralOffset = tail.readUInt32LE(eocdOffset + 16);
  if (
    entryCount !== 0xffff &&
    centralSize !== 0xffffffff &&
    centralOffset !== 0xffffffff
  ) {
    return { entryCount, centralOffset, centralSize };
  }
  // Zip64: the locator sits directly before the classic EOCD record.
  const locatorOffset = eocdOffset - ZIP64_LOCATOR_LENGTH;
  if (locatorOffset < 0) {
    throw new Error("readZip: Zip64 end of central directory locator missing");
  }
  const recordOffset = parseZip64EndOfCentralDirectoryLocator(
    tail.subarray(locatorOffset, locatorOffset + ZIP64_LOCATOR_LENGTH),
  );
  const record = Buffer.alloc(ZIP64_EOCD_RECORD_LENGTH);
  const read = readSync(fd, record, 0, ZIP64_EOCD_RECORD_LENGTH, recordOffset);
  if (read !== ZIP64_EOCD_RECORD_LENGTH) {
    throw new Error("readZip: truncated Zip64 end of central directory record");
  }
  return parseZip64EndOfCentralDirectory(record);
}

/** Parse the Zip64 extended-information extra field for sentinel values. */
function parseZip64Extra(
  extra: Buffer,
  fields: { uncompressedSize: number; compressedSize: number; localOffset: number; disk: number },
): void {
  let cursor = 0;
  while (cursor + 4 <= extra.length) {
    const id = extra.readUInt16LE(cursor);
    const size = extra.readUInt16LE(cursor + 2);
    const bodyStart = cursor + 4;
    const bodyEnd = bodyStart + size;
    if (bodyEnd > extra.length) return;
    if (id === ZIP64_EXTRA_ID) {
      let field = bodyStart;
      if (fields.uncompressedSize === 0xffffffff && field + 8 <= bodyEnd) {
        fields.uncompressedSize = Number(extra.readBigUInt64LE(field));
        field += 8;
      }
      if (fields.compressedSize === 0xffffffff && field + 8 <= bodyEnd) {
        fields.compressedSize = Number(extra.readBigUInt64LE(field));
        field += 8;
      }
      if (fields.localOffset === 0xffffffff && field + 8 <= bodyEnd) {
        fields.localOffset = Number(extra.readBigUInt64LE(field));
        field += 8;
      }
      if (fields.disk === 0xffff && field + 4 <= bodyEnd) {
        fields.disk = extra.readUInt32LE(field);
      }
      return;
    }
    cursor = bodyEnd;
  }
}

/**
 * Read a ZIP's central directory with tail-only `readSync` calls.
 *
 * Only the EOCD window and the central directory itself are loaded; the entry
 * payloads (which are the multi-gigabyte part of a v1 export) never are.
 */
export function readZipDirectory(sourcePath: string): ZipDirectoryEntry[] {
  const fd = openSync(sourcePath, "r");
  try {
    const size = fstatSync(fd).size;
    if (size < EOCD_LENGTH) throw new Error("readZip: end of central directory not found");
    const tailLength = Math.min(size, EOCD_TAIL_WINDOW);
    const tail = Buffer.alloc(tailLength);
    const tailRead = readSync(fd, tail, 0, tailLength, size - tailLength);
    if (tailRead !== tailLength) throw new Error("readZip: truncated end of central directory");
    const eocdOffset = findEndOfCentralDirectory(tail);
    const { entryCount, centralOffset, centralSize } = resolveCentralDirectory(
      fd,
      tail,
      eocdOffset,
    );
    if (centralSize === 0) return [];
    const directory = Buffer.alloc(centralSize);
    const directoryRead = readSync(fd, directory, 0, centralSize, centralOffset);
    if (directoryRead !== centralSize) {
      throw new Error("readZip: truncated central directory");
    }
    const entries: ZipDirectoryEntry[] = [];
    let cursor = 0;
    for (let index = 0; index < entryCount; index += 1) {
      if (cursor + 46 > directory.length) {
        throw new Error("readZip: corrupt central directory");
      }
      if (directory.readUInt32LE(cursor) !== CENTRAL_HEADER_SIGNATURE) {
        throw new Error("readZip: corrupt central directory");
      }
      const method = directory.readUInt16LE(cursor + 10);
      const fields = {
        compressedSize: directory.readUInt32LE(cursor + 20),
        uncompressedSize: directory.readUInt32LE(cursor + 24),
        localOffset: directory.readUInt32LE(cursor + 42),
        disk: directory.readUInt16LE(cursor + 34),
      };
      const nameLength = directory.readUInt16LE(cursor + 28);
      const extraLength = directory.readUInt16LE(cursor + 30);
      const commentLength = directory.readUInt16LE(cursor + 32);
      const nameStart = cursor + 46;
      const name = directory.toString("utf8", nameStart, nameStart + nameLength);
      const extraStart = nameStart + nameLength;
      if (extraLength > 0) {
        parseZip64Extra(directory.subarray(extraStart, extraStart + extraLength), fields);
      }
      cursor = extraStart + extraLength + commentLength;

      // A local header re-states the name/extra lengths used by the writer;
      // the payload only starts after them.
      const header = Buffer.alloc(30);
      const headerRead = readSync(fd, header, 0, 30, fields.localOffset);
      if (headerRead !== 30 || header.readUInt32LE(0) !== LOCAL_HEADER_SIGNATURE) {
        throw new Error(`readZip: corrupt local header for ${name}`);
      }
      const localNameLength = header.readUInt16LE(26);
      const localExtraLength = header.readUInt16LE(28);
      const dataStart = fields.localOffset + 30 + localNameLength + localExtraLength;
      entries.push({
        name,
        method,
        compressedSize: fields.compressedSize,
        uncompressedSize: fields.uncompressedSize,
        localOffset: fields.localOffset,
        dataStart,
      });
    }
    return entries;
  } finally {
    closeSync(fd);
  }
}

/** Read one entry's payload completely (legacy in-memory path). */
function readEntryBytes(sourcePath: string, entry: ZipDirectoryEntry): Uint8Array {
  if (entry.compressedSize === 0) return new Uint8Array(0);
  const fd = openSync(sourcePath, "r");
  try {
    const raw = Buffer.alloc(entry.compressedSize);
    const read = readSync(fd, raw, 0, entry.compressedSize, entry.dataStart);
    if (read !== entry.compressedSize) {
      throw new Error(`readZip: truncated data for ${entry.name}`);
    }
    if (entry.method === 0) return new Uint8Array(raw);
    if (entry.method === 8) return new Uint8Array(inflateRawSync(raw));
    throw new Error(`readZip: unsupported compression method ${entry.method} for ${entry.name}`);
  } finally {
    closeSync(fd);
  }
}

// ---------------------------------------------------------------------------
// legacy (whole-stream) surface
// ---------------------------------------------------------------------------

function parseNdjson(text: string, path: string): Array<Record<string, unknown>> {
  const trimmed = text.trim();
  if (trimmed.length === 0) return [];
  if (trimmed.startsWith("[")) {
    const parsed = JSON.parse(trimmed) as unknown;
    if (!Array.isArray(parsed)) throw new Error(`parseNdjson: ${path} is not an array`);
    return parsed.filter((row): row is Record<string, unknown> => typeof row === "object" && row !== null);
  }
  const rows: Array<Record<string, unknown>> = [];
  for (const line of trimmed.split(/\r?\n/u)) {
    const value = line.trim();
    if (value.length === 0) continue;
    const parsed = JSON.parse(value) as unknown;
    if (typeof parsed === "object" && parsed !== null) rows.push(parsed as Record<string, unknown>);
  }
  return rows;
}

function emptyStreams(): Record<V1StreamName, Array<Record<string, unknown>>> {
  return {
    collections: [],
    documents: [],
    chunks: [],
    entities: [],
    retired_entities: [],
    relationships: [],
    communities: [],
  };
}

function emptyRawStreams(): Record<V1StreamName, string> {
  return {
    collections: "",
    documents: "",
    chunks: "",
    entities: "",
    retired_entities: "",
    relationships: "",
    communities: "",
  };
}

function assemble(
  sourcePath: string,
  manifestText: string,
  files: Map<string, string>,
): V1Library {
  const streams = emptyStreams();
  const rawStreamText = emptyRawStreams();
  for (const name of V1_STREAMS) {
    const direct = files.get(`${name}.ndjson`);
    const nested = files.get(`data/${name}.ndjson`);
    const text = direct ?? nested ?? "";
    rawStreamText[name] = text;
    if (text.length > 0) streams[name] = parseNdjson(text, `${sourcePath}/${name}.ndjson`);
  }
  let manifest: Record<string, unknown> = {};
  if (manifestText.trim().length > 0) {
    const parsed = JSON.parse(manifestText) as unknown;
    if (typeof parsed === "object" && parsed !== null) manifest = parsed as Record<string, unknown>;
  }
  return { sourcePath, manifest, streams, rawStreamText };
}

function parseManifestObject(manifestText: string, path: string): Record<string, unknown> {
  if (manifestText.trim().length === 0) return {};
  const parsed = JSON.parse(manifestText) as unknown;
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error(`readV1Manifest: ${path} is not a JSON object`);
  }
  return parsed as Record<string, unknown>;
}

export function readV1Library(sourcePath: string): V1Library {
  if (!existsSync(sourcePath)) {
    throw new Error(`readV1Library: path does not exist: ${sourcePath}`);
  }
  const stats = statSync(sourcePath);
  if (stats.isDirectory()) {
    const files = new Map<string, string>();
    const walk = (dir: string, prefix: string): void => {
      for (const name of readdirSync(dir)) {
        const full = join(dir, name);
        const rel = prefix ? `${prefix}/${name}` : name;
        if (statSync(full).isDirectory()) walk(full, rel);
        else if (extname(name) === ".ndjson" || name === "manifest.json") {
          files.set(rel, readFileSync(full, "utf8"));
        }
      }
    };
    walk(sourcePath, "");
    return assemble(sourcePath, files.get("manifest.json") ?? "", files);
  }
  if (extname(sourcePath).toLowerCase() !== ".zip") {
    throw new Error(`readV1Library: expected a directory or .zip, received ${sourcePath}`);
  }
  const entries = readZipDirectory(sourcePath);
  const files = new Map<string, string>();
  for (const entry of entries) {
    if (entry.name.endsWith("manifest.json") || entry.name.endsWith(".ndjson")) {
      files.set(entry.name, Buffer.from(readEntryBytes(sourcePath, entry)).toString("utf8"));
    }
  }
  const manifestEntry =
    files.get("manifest.json") ??
    [...files.entries()].find(([name]) => name.endsWith("/manifest.json"))?.[1] ??
    "";
  if (manifestEntry.trim().length === 0) {
    // v1.0 contract: a ZIP export always carries manifest.json (version,
    // embedding model, stats). Fail closed instead of importing blind.
    throw new CortexError(
      "v1_import.missing_manifest",
      `v1.0 ZIP export ${sourcePath} has no manifest.json`,
    );
  }
  return assemble(sourcePath, manifestEntry, files);
}

export function zipEntries(sourcePath: string): ZipEntry[] {
  const entries: ZipEntry[] = [];
  for (const entry of readZipDirectory(sourcePath)) {
    // Directory records carry no payload; the legacy reader never surfaced them.
    if (entry.name.endsWith("/")) continue;
    entries.push({ name: entry.name, data: readEntryBytes(sourcePath, entry) });
  }
  return entries;
}

// ---------------------------------------------------------------------------
// streaming surface
// ---------------------------------------------------------------------------

export interface V1ManifestInfo {
  manifest: Record<string, unknown>;
  /** Sections whose `.ndjson` file/entry exists (they may still be empty). */
  availableStreams: V1StreamName[];
  /**
   * Deterministic identity of this export. ZIP: streaming SHA-256 of the whole
   * archive. Directory: SHA-256 of the manifest bytes plus each stream's
   * size/mtime — never the stream content.
   */
  importId: string;
}

export interface StreamV1SectionOptions {
  /**
   * Drop the v1 `embedding` / `embeddings` float arrays while parsing.
   * Default `true`: 57k × 2048 floats never enter the JS heap.
   */
  stripEmbeddings?: boolean;
}

export interface V1SectionStat {
  records: number;
  /** Uncompressed UTF-8 payload bytes of the section. */
  bytes: number;
  sha256: string;
}

type SectionSource =
  | { kind: "file"; path: string }
  | { kind: "zip"; path: string; entry: ZipDirectoryEntry };

function sectionSource(sourcePath: string, section: V1StreamName): SectionSource | undefined {
  const stats = statSync(sourcePath);
  if (stats.isDirectory()) {
    const direct = join(sourcePath, `${section}.ndjson`);
    if (existsSync(direct)) return { kind: "file", path: direct };
    const nested = join(sourcePath, "data", `${section}.ndjson`);
    if (existsSync(nested)) return { kind: "file", path: nested };
    return undefined;
  }
  const entries = readZipDirectory(sourcePath);
  const entry =
    entries.find((candidate) => candidate.name === `${section}.ndjson`) ??
    entries.find((candidate) => candidate.name === `data/${section}.ndjson`);
  if (!entry) return undefined;
  return { kind: "zip", path: sourcePath, entry };
}

function rawSectionStream(source: SectionSource): Readable {
  if (source.kind === "file") return createReadStream(source.path);
  const { path, entry } = source;
  if (entry.compressedSize === 0) return Readable.from([]);
  const bytes = createReadStream(path, {
    start: entry.dataStart,
    end: entry.dataStart + entry.compressedSize - 1,
  });
  if (entry.method === 0) return bytes;
  if (entry.method === 8) {
    const inflate = createInflateRaw();
    // Early `break` / a thrown `onProgress` destroys the inflate stream only.
    // Every terminal transition of `inflate` must also close the underlying
    // `fs.ReadStream`, otherwise the archive's file descriptor leaks.
    bytes.once("error", (error) => inflate.destroy(error));
    inflate.once("error", () => {
      if (!bytes.destroyed) bytes.destroy();
    });
    inflate.once("close", () => {
      if (!bytes.destroyed) bytes.destroy();
    });
    return bytes.pipe(inflate);
  }
  throw new Error(`readZip: unsupported compression method ${entry.method} for ${entry.name}`);
}

function sha256FileStreaming(sourcePath: string): string {
  const fd = openSync(sourcePath, "r");
  try {
    const hash = createHash("sha256");
    const buffer = Buffer.alloc(HASH_CHUNK_BYTES);
    let position = 0;
    for (;;) {
      const read = readSync(fd, buffer, 0, HASH_CHUNK_BYTES, position);
      if (read <= 0) break;
      hash.update(buffer.subarray(0, read));
      position += read;
    }
    return hash.digest("hex");
  } finally {
    closeSync(fd);
  }
}

function directoryImportId(sourcePath: string, manifestText: string): string {
  const hash = createHash("sha256");
  hash.update("cortex-v1-directory\n");
  hash.update(manifestText);
  for (const name of V1_STREAMS) {
    const direct = join(sourcePath, `${name}.ndjson`);
    const nested = join(sourcePath, "data", `${name}.ndjson`);
    const file = existsSync(direct) ? direct : existsSync(nested) ? nested : undefined;
    hash.update(`\n${name}:`);
    if (!file) {
      hash.update("absent");
      continue;
    }
    const stats = statSync(file);
    hash.update(`${stats.size}:${Math.floor(stats.mtimeMs)}`);
  }
  return hash.digest("hex");
}

function availableDirectoryStreams(sourcePath: string): V1StreamName[] {
  return V1_STREAMS.filter(
    (name) =>
      existsSync(join(sourcePath, `${name}.ndjson`)) ||
      existsSync(join(sourcePath, "data", `${name}.ndjson`)),
  );
}

function availableZipStreams(entries: ZipDirectoryEntry[]): V1StreamName[] {
  return V1_STREAMS.filter((name) =>
    entries.some(
      (entry) => entry.name === `${name}.ndjson` || entry.name === `data/${name}.ndjson`,
    ),
  );
}

/**
 * Read only `manifest.json` (plus the cheap export identity) for a v1 export.
 * Fails closed with `v1_import.missing_manifest` for a ZIP without one.
 */
export function readV1Manifest(sourcePath: string): V1ManifestInfo {
  if (!existsSync(sourcePath)) {
    throw new Error(`readV1Manifest: path does not exist: ${sourcePath}`);
  }
  const stats = statSync(sourcePath);
  if (stats.isDirectory()) {
    const manifestPath = join(sourcePath, "manifest.json");
    if (!existsSync(manifestPath)) {
      throw new CortexError(
        "v1_import.missing_manifest",
        `v1.0 export directory ${sourcePath} has no manifest.json`,
      );
    }
    const manifestText = readFileSync(manifestPath, "utf8");
    if (manifestText.trim().length === 0) {
      throw new CortexError(
        "v1_import.missing_manifest",
        `v1.0 export directory ${sourcePath} has an empty manifest.json`,
      );
    }
    return {
      manifest: parseManifestObject(manifestText, manifestPath),
      availableStreams: availableDirectoryStreams(sourcePath),
      importId: directoryImportId(sourcePath, manifestText),
    };
  }
  if (extname(sourcePath).toLowerCase() !== ".zip") {
    throw new Error(`readV1Manifest: expected a directory or .zip, received ${sourcePath}`);
  }
  const entries = readZipDirectory(sourcePath);
  const manifestEntry =
    entries.find((entry) => entry.name === "manifest.json") ??
    entries.find((entry) => entry.name.endsWith("/manifest.json"));
  if (!manifestEntry) {
    throw new CortexError(
      "v1_import.missing_manifest",
      `v1.0 ZIP export ${sourcePath} has no manifest.json`,
    );
  }
  const manifestText = Buffer.from(readEntryBytes(sourcePath, manifestEntry)).toString("utf8");
  if (manifestText.trim().length === 0) {
    // A truncated export must never bypass the fail-closed embedder check by
    // presenting a present-but-blank manifest.
    throw new CortexError(
      "v1_import.missing_manifest",
      `v1.0 ZIP export ${sourcePath} has an empty manifest.json`,
    );
  }
  return {
    manifest: parseManifestObject(manifestText, manifestEntry.name),
    availableStreams: availableZipStreams(entries),
    importId: sha256FileStreaming(sourcePath),
  };
}

function embeddingReviver(key: string, value: unknown): unknown {
  if (key === "embedding" || key === "embeddings") return undefined;
  return value;
}

async function* lineIterator(input: Readable): AsyncGenerator<string> {
  const interface_ = createInterface({ input, crlfDelay: Infinity });
  try {
    for await (const line of interface_) yield line;
  } finally {
    interface_.close();
    input.destroy();
  }
}

function parseJsonLine(
  line: string,
  sourceLabel: string,
  lineNumber: number,
  stripEmbeddings: boolean,
): unknown {
  try {
    return stripEmbeddings ? JSON.parse(line, embeddingReviver) : JSON.parse(line);
  } catch (error) {
    throw new Error(
      `readV1Section: ${sourceLabel} line ${lineNumber} is not valid JSON: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }
}

function parseRow(
  line: string,
  stripEmbeddings: boolean,
  sourceLabel: string,
  lineNumber: number,
): Record<string, unknown> | undefined {
  const parsed = parseJsonLine(line, sourceLabel, lineNumber, stripEmbeddings);
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return undefined;
  return parsed as Record<string, unknown>;
}

/**
 * Stream one v1 section, one parsed row at a time.
 *
 * A section that does not exist yields nothing. Both NDJSON (one object per
 * line) and a JSON array document are accepted; the array form (small test
 * fixtures) is detected from the first content character and only then
 * buffered.
 */
export async function* streamV1Section(
  sourcePath: string,
  section: V1StreamName,
  options: StreamV1SectionOptions = {},
): AsyncGenerator<{ row: Record<string, unknown>; index: number }> {
  const stripEmbeddings = options.stripEmbeddings !== false;
  const source = sectionSource(sourcePath, section);
  if (!source) return;
  const label = source.kind === "file" ? source.path : `${source.path}!${source.entry.name}`;
  const stream = rawSectionStream(source);
  let mode: "unknown" | "lines" | "array" = "unknown";
  let buffered = "";
  let lineNumber = 0;
  let index = 0;
  for await (const line of lineIterator(stream)) {
    lineNumber += 1;
    if (mode === "unknown") {
      const trimmed = line.trim();
      if (trimmed.length === 0) continue;
      mode = trimmed.startsWith("[") ? "array" : "lines";
      if (mode === "array") {
        buffered = line;
        continue;
      }
    }
    if (mode === "array") {
      buffered += `\n${line}`;
      continue;
    }
    if (line.trim().length === 0) continue;
    const row = parseRow(line, stripEmbeddings, label, lineNumber);
    if (row) {
      yield { row, index };
      index += 1;
    }
  }
  if (mode === "array") {
    const parsed = parseJsonLine(buffered, label, 1, stripEmbeddings);
    if (!Array.isArray(parsed)) return;
    for (const entry of parsed) {
      if (typeof entry !== "object" || entry === null || Array.isArray(entry)) continue;
      yield { row: entry as Record<string, unknown>, index };
      index += 1;
    }
  }
}

/**
 * Count a section's records and uncompressed bytes and hash it, in O(1) memory.
 *
 * Used by `--dry-run` (exact counts without materialising rows) and by the
 * compact stream-provenance evidence entry (`sha256`, `bytes`, `records`).
 *
 * It doubles as the streaming pre-flight validator: every non-empty NDJSON line
 * (or the whole JSON-array document) is parsed with the embedding-stripping
 * reviver, so a malformed archive throws from this pass BEFORE the importer
 * writes a single evidence row — no partial import is ever observable.
 */
export async function statV1Section(
  sourcePath: string,
  section: V1StreamName,
): Promise<V1SectionStat> {
  const hash = createHash("sha256");
  const source = sectionSource(sourcePath, section);
  if (!source) {
    return { records: 0, bytes: 0, sha256: hash.digest("hex") };
  }
  const label = source.kind === "file" ? source.path : `${source.path}!${source.entry.name}`;
  const decoder = new TextDecoder();
  let bytes = 0;
  let records = 0;
  let lineNumber = 0;
  let mode: "unknown" | "lines" | "array" = "unknown";
  let carry = "";
  let arrayText = "";
  for await (const chunk of rawSectionStream(source) as AsyncIterable<Buffer>) {
    bytes += chunk.length;
    hash.update(chunk);
    const text = decoder.decode(chunk, { stream: true });
    if (mode === "array") {
      arrayText += text;
      continue;
    }
    carry += text;
    if (mode === "unknown") {
      const trimmed = carry.replace(/^\uFEFF/u, "").trimStart();
      if (trimmed.length === 0) continue;
      mode = trimmed.startsWith("[") ? "array" : "lines";
      if (mode === "array") {
        arrayText = carry;
        carry = "";
        continue;
      }
    }
    const parts = carry.split("\n");
    carry = parts.pop() ?? "";
    for (const part of parts) {
      lineNumber += 1;
      if (part.trim().length === 0) continue;
      records += 1;
      // Validate (and strip the unused embedding arrays) without keeping rows.
      parseJsonLine(part, label, lineNumber, true);
    }
  }
  if (mode === "lines" && carry.trim().length > 0) {
    lineNumber += 1;
    records += 1;
    parseJsonLine(carry, label, lineNumber, true);
  }
  if (mode === "array" && arrayText.trim().length > 0) {
    const parsed = parseJsonLine(arrayText, label, 1, true);
    records = Array.isArray(parsed) ? parsed.length : 0;
  }
  return { records, bytes, sha256: hash.digest("hex") };
}
