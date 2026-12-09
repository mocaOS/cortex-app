/**
 * Cortex v1.0 library reader: either an extracted directory containing
 * `manifest.json` + NDJSON streams, or the original ZIP archive.
 */

import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { extname, join } from "node:path";
import { inflateRawSync } from "node:zlib";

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

function findEndOfCentralDirectory(buffer: Buffer): number {
  const min = Math.max(0, buffer.length - 65_557);
  for (let offset = buffer.length - 22; offset >= min; offset -= 1) {
    if (buffer.readUInt32LE(offset) === 0x06054b50) return offset;
  }
  throw new Error("readZip: end of central directory not found");
}

function readZip(buffer: Buffer): Map<string, Uint8Array> {
  const eocd = findEndOfCentralDirectory(buffer);
  const entryCount = buffer.readUInt16LE(eocd + 10);
  const centralOffset = buffer.readUInt32LE(eocd + 16);
  const entries = new Map<string, Uint8Array>();
  let cursor = centralOffset;
  for (let i = 0; i < entryCount; i += 1) {
    if (buffer.readUInt32LE(cursor) !== 0x02014b50) {
      throw new Error("readZip: corrupt central directory");
    }
    const method = buffer.readUInt16LE(cursor + 10);
    const compressedSize = buffer.readUInt32LE(cursor + 20);
    const nameLength = buffer.readUInt16LE(cursor + 28);
    const extraLength = buffer.readUInt16LE(cursor + 30);
    const commentLength = buffer.readUInt16LE(cursor + 32);
    const localOffset = buffer.readUInt32LE(cursor + 42);
    const name = buffer.toString("utf8", cursor + 46, cursor + 46 + nameLength);
    cursor += 46 + nameLength + extraLength + commentLength;

    if (buffer.readUInt32LE(localOffset) !== 0x04034b50) {
      throw new Error(`readZip: corrupt local header for ${name}`);
    }
    const localNameLength = buffer.readUInt16LE(localOffset + 26);
    const localExtraLength = buffer.readUInt16LE(localOffset + 28);
    const dataStart = localOffset + 30 + localNameLength + localExtraLength;
    const raw = buffer.subarray(dataStart, dataStart + compressedSize);
    let data: Uint8Array;
    if (method === 0) {
      data = new Uint8Array(raw);
    } else if (method === 8) {
      data = new Uint8Array(inflateRawSync(raw));
    } else {
      throw new Error(`readZip: unsupported compression method ${method} for ${name}`);
    }
    if (!name.endsWith("/")) entries.set(name, data);
  }
  return entries;
}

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
  const zip = readZip(readFileSync(sourcePath));
  const files = new Map<string, string>();
  for (const [name, data] of zip) {
    if (name.endsWith("manifest.json") || name.endsWith(".ndjson")) {
      files.set(name, Buffer.from(data).toString("utf8"));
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
  const zip = readZip(readFileSync(sourcePath));
  return [...zip.entries()].map(([name, data]) => ({ name, data }));
}
