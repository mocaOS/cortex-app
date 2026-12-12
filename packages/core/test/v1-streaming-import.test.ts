/**
 * Wave 4 (P2) — streaming, memory-bounded, batched, checkpointed `import-v1`.
 *
 * Contract: `docs/v2/21-PERFORMANCE-AND-OPERATIONS.md` §2.2–§2.4.
 *
 * The suite builds real v1.0 archives byte-for-byte (local headers + central
 * directory + EOCD, stored and deflated, plus a Zip64 variant) so the reader is
 * exercised exactly as an operator's export would exercise it, and asserts:
 *
 * - streaming ZIP (stored + deflate) and directory imports agree exactly;
 * - the Zip64 EOCD helpers and the tail-only central-directory reader;
 * - `stripEmbeddings` drops 2048-float arrays while parsing;
 * - stream provenance evidence is compact (`sha256`, `bytes`, `records`);
 * - `--dry-run` counts without writing;
 * - fail-closed embedder safety (`v1_import.embedder_mismatch`) and the two
 *   explicit escapes (`allowDefaultEmbedder`, matching embedder);
 * - resumable checkpoints (`documents`/`chunks` skipped on resume, zero rows
 *   duplicated);
 * - a 500-chunk / 500-entity / 1,500-relationship import in 500-row batches.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readlinkSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { deflateRawSync } from "node:zlib";

import { CortexEngine, generateKeypair } from "../src/index.ts";
import type { Embedder } from "../src/embedder.ts";
import type { V1ImportSummary } from "../src/types.ts";
import {
  parseZip64EndOfCentralDirectory,
  parseZip64EndOfCentralDirectoryLocator,
  readV1Manifest,
  readZipDirectory,
  statV1Section,
  streamV1Section,
} from "../src/v1.ts";
import { runStreamingV1Import } from "../src/v1-importer.ts";

// ---------------------------------------------------------------------------
// minimal, real ZIP writer (stored + deflate local headers + central directory)
// ---------------------------------------------------------------------------

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) === 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(data: Buffer): number {
  let crc = 0xffffffff;
  for (let index = 0; index < data.length; index += 1) {
    crc = (CRC_TABLE[(crc ^ (data[index] ?? 0)) & 0xff] ?? 0) ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

interface ZipFile {
  name: string;
  data: string | Buffer;
  /** 0 = stored, 8 = deflate (default). */
  method?: 0 | 8;
}

interface ZipOptions {
  /** Force every entry to this method unless the file overrides it. */
  method?: 0 | 8;
  /** Emit the Zip64 EOCD record + locator and sentinel values in the classic EOCD. */
  zip64?: boolean;
}

function buildZip(files: ZipFile[], options: ZipOptions = {}): Buffer {
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;
  for (const file of files) {
    const name = Buffer.from(file.name, "utf8");
    const data = typeof file.data === "string" ? Buffer.from(file.data, "utf8") : file.data;
    const method = file.method ?? options.method ?? 8;
    const payload = method === 8 ? deflateRawSync(data) : data;
    const crc = crc32(data);

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4); // version needed
    local.writeUInt16LE(0, 6); // flags
    local.writeUInt16LE(method, 8);
    local.writeUInt16LE(0, 10); // mod time
    local.writeUInt16LE(0, 12); // mod date
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(payload.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(name.length, 26);
    local.writeUInt16LE(0, 28);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4); // version made by
    central.writeUInt16LE(20, 6); // version needed
    central.writeUInt16LE(0, 8); // flags
    central.writeUInt16LE(method, 10);
    central.writeUInt16LE(0, 12);
    central.writeUInt16LE(0, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(payload.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt16LE(0, 30); // extra length
    central.writeUInt16LE(0, 32); // comment length
    central.writeUInt16LE(0, 34); // disk start
    central.writeUInt16LE(0, 36); // internal attrs
    central.writeUInt32LE(0, 38); // external attrs
    central.writeUInt32LE(offset, 42);

    localParts.push(local, name, payload);
    centralParts.push(central, name);
    offset += local.length + name.length + payload.length;
  }
  const centralDirectory = Buffer.concat(centralParts);
  const centralOffset = offset;

  if (!options.zip64) {
    const eocd = Buffer.alloc(22);
    eocd.writeUInt32LE(0x06054b50, 0);
    eocd.writeUInt16LE(0, 4);
    eocd.writeUInt16LE(0, 6);
    eocd.writeUInt16LE(files.length, 8);
    eocd.writeUInt16LE(files.length, 10);
    eocd.writeUInt32LE(centralDirectory.length, 12);
    eocd.writeUInt32LE(centralOffset, 16);
    eocd.writeUInt16LE(0, 20);
    return Buffer.concat([...localParts, centralDirectory, eocd]);
  }

  const zip64Record = Buffer.alloc(56);
  zip64Record.writeUInt32LE(0x06064b50, 0);
  zip64Record.writeBigUInt64LE(44n, 4); // size of the remaining record
  zip64Record.writeUInt16LE(45, 12); // version made by
  zip64Record.writeUInt16LE(45, 14); // version needed
  zip64Record.writeUInt32LE(0, 16); // this disk
  zip64Record.writeUInt32LE(0, 20); // disk with central directory
  zip64Record.writeBigUInt64LE(BigInt(files.length), 24);
  zip64Record.writeBigUInt64LE(BigInt(files.length), 32);
  zip64Record.writeBigUInt64LE(BigInt(centralDirectory.length), 40);
  zip64Record.writeBigUInt64LE(BigInt(centralOffset), 48);

  const zip64RecordOffset = centralOffset + centralDirectory.length;
  const locator = Buffer.alloc(20);
  locator.writeUInt32LE(0x07064b50, 0);
  locator.writeUInt32LE(0, 4);
  locator.writeBigUInt64LE(BigInt(zip64RecordOffset), 8);
  locator.writeUInt32LE(1, 16);

  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(0xffff, 8);
  eocd.writeUInt16LE(0xffff, 10);
  eocd.writeUInt32LE(0xffffffff, 12);
  eocd.writeUInt32LE(0xffffffff, 16);
  eocd.writeUInt16LE(0, 20);
  return Buffer.concat([...localParts, centralDirectory, zip64Record, locator, eocd]);
}

// ---------------------------------------------------------------------------
// fixture: a realistic Cortex v1.0 export
// ---------------------------------------------------------------------------

const EMBEDDING_DIMENSION = 2048;

function v1Embedding(seed: number): number[] {
  return Array.from(
    { length: EMBEDDING_DIMENSION },
    (_unused, index) => ((seed * 13 + index * 7) % 101) / 1000,
  );
}

function ndjson(rows: unknown[]): string {
  return `${rows.map((row) => JSON.stringify(row)).join("\n")}\n`;
}

function manifest(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify(
    {
      version: "1.0",
      export_date: "2025-01-16T08:00:00Z",
      embedding_model: "cortex-ngram-hash-v2@256",
      embedding_dimension: 256,
      stats: { document_count: 2, chunk_count: 3 },
      ...overrides,
    },
    null,
    2,
  );
}

interface FixtureOptions {
  manifestOverrides?: Record<string, unknown>;
  /** Embeddings per chunk: 2048 floats is the real v1 dimension. */
  embeddingDimension?: number;
}

function v1ArchiveFiles(options: FixtureOptions = {}): ZipFile[] {
  const dim = options.embeddingDimension ?? EMBEDDING_DIMENSION;
  const embedding = (seed: number): number[] =>
    Array.from({ length: dim }, (_unused, index) => ((seed * 13 + index * 7) % 101) / 1000);
  const chunk = (input: {
    id: string;
    documentId: string;
    content: string;
    seed: number;
    chunkIndex: number;
  }): Record<string, unknown> => ({
    chunk: {
      id: input.id,
      content: input.content,
      embedding: embedding(input.seed),
      chunk_index: input.chunkIndex,
      token_count: input.content.split(/\s+/u).length,
      created_at: "2025-01-15T10:05:00Z",
    },
    document_id: input.documentId,
  });

  return [
    { name: "manifest.json", data: manifest(options.manifestOverrides) },
    {
      name: "collections.ndjson",
      data: ndjson([
        { id: "col_1", name: "Engineering", description: "Engineering handbook.", document_count: 2 },
      ]),
    },
    {
      name: "documents.ndjson",
      data: ndjson([
        {
          id: "doc_1",
          filename: "engineering-handbook.md",
          content: "New hires finish the security review during onboarding week one.",
        },
        {
          id: "doc_2",
          filename: "release-policy.md",
          content: "Release freezes begin every Friday before the production deploy.",
        },
      ]),
    },
    {
      name: "chunks.ndjson",
      data: ndjson([
        chunk({
          id: "chunk_1",
          documentId: "doc_1",
          content: "New hires finish the security review during onboarding week one.",
          seed: 21,
          chunkIndex: 0,
        }),
        chunk({
          id: "chunk_2",
          documentId: "doc_2",
          content: "Release freezes begin every Friday before the production deploy.",
          seed: 22,
          chunkIndex: 1,
        }),
        chunk({
          id: "chunk_3",
          documentId: "doc_1",
          content: "The People Team owns onboarding support for new hires.",
          seed: 23,
          chunkIndex: 2,
        }),
      ]),
    },
    {
      name: "entities.ndjson",
      data: ndjson([
        {
          id: "ent_1",
          name: "Onboarding",
          type: "Process",
          description: "Onboarding is the first-week ramp for new hires.",
          embedding: embedding(11),
          source_chunk_ids: ["chunk_1"],
        },
        {
          id: "ent_2",
          name: "People Team",
          type: "Team",
          description: "The People Team owns onboarding and new-hire support.",
          embedding: embedding(12),
          source_chunk_ids: ["chunk_3"],
        },
        {
          id: "ent_3",
          name: "Release Policy",
          type: "Policy",
          description: "The release policy defines the Friday deploy freeze.",
          embedding: embedding(13),
          source_chunk_ids: ["chunk_2"],
        },
      ]),
    },
    {
      name: "relationships.ndjson",
      data: ndjson([
        {
          source: "Onboarding",
          target: "People Team",
          rel_type: "owned_by",
          description: "Onboarding is owned by the People Team.",
          source_chunk_ids: ["chunk_1"],
        },
        {
          source: "Release Policy",
          target: "Friday Freeze",
          rel_type: "requires",
          description: "Release Policy requires a Friday freeze before production deploy.",
          source_document_id: "doc_2",
        },
        {
          source: "Friday Freeze",
          target: "Production Deploy",
          rel_type: "precedes",
          description: "A Friday freeze precedes the production deploy.",
          source_chunk_ids: ["chunk_2"],
        },
      ]),
    },
    {
      name: "communities.ndjson",
      data: ndjson([
        {
          id: "comm_1",
          name: "People Operations",
          summary: "People Operations covers onboarding, teams and the release freeze.",
          source_chunk_ids: ["chunk_3"],
        },
      ]),
    },
    {
      name: "retired_entities.ndjson",
      data: ndjson([
        { name: "Legacy Onboarding", type: "Process", description: "Retired pre-2024 flow." },
        { name: "People Team", type: "Team", retired_at: "2024-12-01T00:00:00Z" },
      ]),
    },
  ];
}

// ---------------------------------------------------------------------------
// environment helpers
// ---------------------------------------------------------------------------

const dirs: string[] = [];

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "cortex-v1-stream-"));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function writeZip(dir: string, files: ZipFile[], options: ZipOptions = {}): string {
  const path = join(dir, "cortex-v1-export.zip");
  writeFileSync(path, buildZip(files, options));
  return path;
}

function writeDirectory(dir: string, files: ZipFile[]): string {
  const root = join(dir, "v1-export");
  for (const file of files) {
    const full = join(root, file.name);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, file.data);
  }
  return root;
}

function setup(options: ConstructorParameters<typeof CortexEngine>[0] = {}) {
  const engine = new CortexEngine(options);
  const human = generateKeypair("human:wave4-streaming-import", "human");
  engine.registerPrincipal(human);
  const scope = engine.createScope({ name: "wave4-streaming-import", kind: "private" }, human);
  return { engine, human, scopeId: scope.id };
}

function stubEmbedder(id: string, dim: number, seed = 3): Embedder {
  const vector = (): Float32Array =>
    Float32Array.from({ length: dim }, (_unused, index) => (((index + seed) % 11) - 5) / 11);
  return {
    id,
    dim,
    embed: async () => vector(),
    embedBatch: async (texts) => texts.map(() => vector()),
    embedSync: () => vector(),
  };
}

function streamProvenance(engine: CortexEngine, scopeId: string) {
  return engine
    .listEvidence(scopeId, false, true)
    .filter((row) => row.sourceClass === "v1_import");
}

function checkpointRows(engine: CortexEngine, scopeId: string) {
  return engine.writeGateway.all<{
    phase: string;
    cursor: number;
    rows_done: number;
    completed: number;
  }>(
    `SELECT phase, cursor, rows_done, completed FROM import_checkpoints
     WHERE scope_id = ? ORDER BY phase`,
    [scopeId],
  );
}

// ---------------------------------------------------------------------------
// shared assertions for "the import landed exactly"
// ---------------------------------------------------------------------------

function expectImported(
  engine: CortexEngine,
  scopeId: string,
  summary: V1ImportSummary,
  expected: { evidenceCreated?: number; beliefsCreated?: number } = {},
): void {
  // Section record counts come from the streaming stat pass.
  expect(summary.collections).toBe(1);
  expect(summary.documents).toBe(2);
  expect(summary.chunks).toBe(3);
  expect(summary.entities).toBe(3);
  expect(summary.relationships).toBe(3);
  expect(summary.communities).toBe(1);
  expect(summary.retiredEntities).toBe(2);

  // 7 non-empty streams (incl. collections) as compact provenance evidence
  // + 2 documents + 3 chunks.
  expect(summary.evidenceCreated).toBe(expected.evidenceCreated ?? 12);
  expect(summary.beliefsCreated).toBe(expected.beliefsCreated ?? 7);
  expect(summary.relationsCreated).toBe(3);
  expect(summary.errors).toEqual([]);

  // Archived stream anchors are still signed evidence rows; the default lists
  // only active rows, so the accounting reads every status.
  const evidence = engine.listEvidence(scopeId, false, true);
  expect(evidence.filter((row) => row.sourceClass === "v1_import")).toHaveLength(7);
  expect(evidence.filter((row) => row.sourceClass === "v1_document")).toHaveLength(2);
  expect(evidence.filter((row) => row.sourceClass === "v1_chunk")).toHaveLength(3);

  const documents = evidence.filter((row) => row.sourceClass === "v1_document");
  expect(documents.map((row) => row.metadata?.["v1DocumentId"]).sort()).toEqual([
    "doc_1",
    "doc_2",
  ]);
  const chunks = evidence.filter((row) => row.sourceClass === "v1_chunk");
  expect(chunks.map((row) => row.metadata?.["v1ChunkId"]).sort()).toEqual([
    "chunk_1",
    "chunk_2",
    "chunk_3",
  ]);

  const beliefs = engine.listBeliefs(scopeId);
  const claimKeys = new Set(beliefs.map((belief) => belief.claimKey));
  expect(claimKeys.has("entity:onboarding")).toBe(true);
  expect(claimKeys.has("entity:release policy")).toBe(true);
  expect(claimKeys.has("relation:onboarding:owned by:people team")).toBe(true);
  expect(claimKeys.has("relation:release policy:requires:friday freeze")).toBe(true);
  expect(claimKeys.has("community:people operations")).toBe(true);
  expect(beliefs.filter((belief) => belief.builderModel === "v1-import")).toHaveLength(6);

  // The retired stream retracts the `People Team` entity belief but keeps it.
  const allBeliefs = engine.listBeliefs(scopeId, true);
  expect(allBeliefs).toHaveLength(7);
  const retired = allBeliefs.find((belief) => belief.claimKey === "entity:people team");
  expect(retired?.standing).toBe("retracted");

  // Relations and graph entities landed through `assertBeliefBatch`.
  const graph = engine.graphInspect(scopeId);
  expect(graph.stats.relations).toBe(3);
  expect(graph.entities.map((entity) => entity.name)).toContain("Onboarding");
  expect(graph.entities.map((entity) => entity.name)).toContain("Release Policy");
}

// ---------------------------------------------------------------------------
// tests
// ---------------------------------------------------------------------------

describe("Zip64 end of central directory helpers", () => {
  test("parses the 56-byte Zip64 EOCD record and its locator", () => {
    const record = buildZip([{ name: "manifest.json", data: "{}" }], { zip64: true });
    // The record sits directly before the 20-byte locator + 22-byte EOCD.
    const recordOffset = record.length - 22 - 20 - 56;
    const recordBytes = record.subarray(recordOffset, recordOffset + 56);
    const parsed = parseZip64EndOfCentralDirectory(recordBytes);
    expect(parsed.entryCount).toBe(1);
    expect(parsed.centralSize).toBeGreaterThan(0);
    expect(parsed.centralOffset).toBeGreaterThan(0);

    const locator = record.subarray(record.length - 22 - 20, record.length - 22);
    expect(parseZip64EndOfCentralDirectoryLocator(locator)).toBe(recordOffset);

    // Sentinel markers in the classic EOCD are what route the reader to Zip64.
    const eocd = record.subarray(record.length - 22);
    expect(eocd.readUInt16LE(10)).toBe(0xffff);
    expect(eocd.readUInt32LE(16)).toBe(0xffffffff);
  });

  test("reads a real Zip64 archive's central directory and manifest", async () => {
    const dir = tempDir();
    const zip = writeZip(dir, v1ArchiveFiles(), { zip64: true });
    const entries = readZipDirectory(zip);
    expect(entries.map((entry) => entry.name)).toContain("chunks.ndjson");

    const info = readV1Manifest(zip);
    expect(info.manifest["version"]).toBe("1.0");
    expect(info.availableStreams).toContain("chunks");
    expect(info.importId).toMatch(/^[0-9a-f]{64}$/);

    const { engine, human, scopeId } = setup();
    try {
      const summary = await runStreamingV1Import(engine, zip, scopeId, human);
      expectImported(engine, scopeId, summary);
    } finally {
      engine.close();
    }
  });
});

describe("streaming v1 manifest, sections and stats", () => {
  test("readV1Manifest reads only manifest.json and fails closed without one", () => {
    const dir = tempDir();
    const zip = writeZip(dir, v1ArchiveFiles());
    const first = readV1Manifest(zip);
    const second = readV1Manifest(zip);
    expect(first.importId).toBe(second.importId);
    expect(first.importId).toMatch(/^[0-9a-f]{64}$/);
    expect(first.availableStreams.map(String).sort()).toEqual(
      [
        "collections",
        "communities",
        "documents",
        "entities",
        "relationships",
        "retired_entities",
        "chunks",
      ].sort(),
    );

    const noManifest = writeZip(dir, [
      { name: "documents.ndjson", data: ndjson([{ id: "doc_1", content: "x" }]) },
    ]);
    expect(() => readV1Manifest(noManifest)).toThrow("v1_import.missing_manifest");
  });

  test("directory importId is deterministic and changes with the manifest", () => {
    const dir = tempDir();
    const root = writeDirectory(dir, v1ArchiveFiles());
    const first = readV1Manifest(root).importId;
    expect(readV1Manifest(root).importId).toBe(first);

    const root2 = writeDirectory(tempDir(), v1ArchiveFiles({ manifestOverrides: { version: "1.1" } }));
    expect(readV1Manifest(root2).importId).not.toBe(first);
  });

  test("stripEmbeddings drops 2048-float arrays during the streaming parse", async () => {
    const dir = tempDir();
    const zip = writeZip(dir, v1ArchiveFiles({ embeddingDimension: EMBEDDING_DIMENSION }));

    const stripped: Array<Record<string, unknown>> = [];
    for await (const { row, index } of streamV1Section(zip, "chunks")) {
      expect(index).toBe(stripped.length);
      stripped.push(row);
    }
    expect(stripped).toHaveLength(3);
    const firstChunk = stripped[0]?.["chunk"] as Record<string, unknown>;
    expect(firstChunk["embedding"]).toBeUndefined();
    expect(firstChunk["id"]).toBe("chunk_1");
    expect(firstChunk["content"]).toContain("security review");
    // Stripping must not serialise the 2048-float array anywhere.
    expect(JSON.stringify(stripped)).not.toContain("embedding");

    const kept: Array<Record<string, unknown>> = [];
    for await (const { row } of streamV1Section(zip, "chunks", { stripEmbeddings: false })) {
      kept.push(row);
    }
    const keptChunk = kept[0]?.["chunk"] as { embedding?: number[] };
    expect(Array.isArray(keptChunk?.embedding)).toBe(true);
    expect(keptChunk.embedding).toHaveLength(EMBEDDING_DIMENSION);
  });

  test("statV1Section matches a local sha256/byte/record count in one streaming pass", async () => {
    const dir = tempDir();
    const files = v1ArchiveFiles({ embeddingDimension: 8 });
    const root = writeDirectory(dir, files);
    const stat = await statV1Section(root, "chunks");
    const raw = files.find((file) => file.name === "chunks.ndjson")?.data as string;
    expect(stat.records).toBe(3);
    expect(stat.bytes).toBe(Buffer.byteLength(raw, "utf8"));
    expect(stat.sha256).toBe(createHash("sha256").update(Buffer.from(raw, "utf8")).digest("hex"));

    // A ZIP section hashes to the same digest (same uncompressed payload).
    const zip = writeZip(dir, files);
    const zipStat = await statV1Section(zip, "chunks");
    expect(zipStat).toEqual(stat);

    // Missing sections are empty, never an error.
    expect(await statV1Section(root, "collections")).toMatchObject({ records: 1 });
    const emptyDir = tempDir();
    writeDirectory(emptyDir, [
      { name: "manifest.json", data: manifest() },
      { name: "documents.ndjson", data: "" },
    ]);
    expect(await statV1Section(join(emptyDir, "v1-export"), "relationships")).toEqual({
      records: 0,
      bytes: 0,
      sha256: createHash("sha256").digest("hex"),
    });
  });

  test("streams a JSON-array .ndjson fixture cleanly", async () => {
    const dir = tempDir();
    const root = writeDirectory(dir, [
      { name: "manifest.json", data: manifest() },
      {
        name: "documents.ndjson",
        data: JSON.stringify(
          [
            { id: "doc_a", content: "First array document." },
            { id: "doc_b", content: "Second array document." },
          ],
          null,
          2,
        ),
      },
    ]);
    const rows: Array<Record<string, unknown>> = [];
    for await (const { row } of streamV1Section(root, "documents")) rows.push(row);
    expect(rows.map((row) => row["id"])).toEqual(["doc_a", "doc_b"]);
    expect(await statV1Section(root, "documents")).toMatchObject({ records: 2 });
  });
});

describe("streaming import parity across ZIP (stored, deflated) and directory", () => {
  test("deflated ZIP", async () => {
    const { engine, human, scopeId } = setup();
    try {
      const zip = writeZip(tempDir(), v1ArchiveFiles(), { method: 8 });
      const summary = await runStreamingV1Import(engine, zip, scopeId, human);
      expectImported(engine, scopeId, summary);
    } finally {
      engine.close();
    }
  });

  test("stored ZIP (method 0) matches the deflated ZIP byte-for-byte", async () => {
    const dir = tempDir();
    const deflated = writeZip(dir, v1ArchiveFiles(), { method: 8 });
    const stored = writeZip(dir, v1ArchiveFiles(), { method: 0 });

    const digests: Array<Record<string, string>> = [];
    const totals: Array<{ evidence: number; beliefs: number }> = [];
    for (const source of [deflated, stored]) {
      const { engine, human, scopeId } = setup();
      try {
        const summary = await runStreamingV1Import(engine, source, scopeId, human);
        expectImported(engine, scopeId, summary);
        const provenance: Record<string, string> = {};
        for (const row of streamProvenance(engine, scopeId)) {
          const name = String(row.metadata?.["v1Stream"]);
          provenance[name] = String(row.metadata?.["sha256"]);
        }
        digests.push(provenance);
        totals.push({ evidence: summary.evidenceCreated, beliefs: summary.beliefsCreated });
      } finally {
        engine.close();
      }
    }
    expect(digests[0]).toEqual(digests[1]);
    expect(totals[0]).toEqual(totals[1]);
  });

  test("directory export", async () => {
    const { engine, human, scopeId } = setup();
    try {
      const root = writeDirectory(tempDir(), v1ArchiveFiles());
      const summary = await runStreamingV1Import(engine, root, scopeId, human);
      expectImported(engine, scopeId, summary);
    } finally {
      engine.close();
    }
  });

  test("stream provenance evidence is compact and carries sha256/bytes/records", async () => {
    const { engine, human, scopeId } = setup();
    try {
      const zip = writeZip(tempDir(), v1ArchiveFiles());
      const summary = await runStreamingV1Import(engine, zip, scopeId, human);
      const provenance = streamProvenance(engine, scopeId);
      expect(provenance).toHaveLength(7);
      for (const row of provenance) {
        const content = row.content ?? "";
        // No raw NDJSON blob: the compact line is well under 500 bytes.
        expect(Buffer.byteLength(content, "utf8")).toBeLessThan(500);
        expect(content).toMatch(/^v1 stream [a-z_]+ \(\d+ records, \d+ bytes, sha256=[0-9a-f]{64}\)$/u);
        expect(content).toContain("sha256=");
        const metadata = row.metadata ?? {};
        expect(typeof metadata["records"]).toBe("number");
        expect(typeof metadata["bytes"]).toBe("number");
        expect(metadata["fileName"]).toBe(`${String(metadata["v1Stream"])}.ndjson`);
        expect(String(metadata["sha256"])).toMatch(/^[0-9a-f]{64}$/);
        expect(row.sourceUri).toMatch(/^v1:\/\/.+\/[a-z_]+\.ndjson$/u);
      }
      // Every evidence row stays small: nothing materialises a multi-MB blob.
      for (const row of engine.listEvidence(scopeId)) {
        expect(Buffer.byteLength(row.content ?? "", "utf8")).toBeLessThan(4096);
      }
      expect(summary.errors).toEqual([]);
    } finally {
      engine.close();
    }
  });
});

describe("streaming dry-run", () => {
  test("counts records exactly and writes nothing", async () => {
    const { engine, human, scopeId } = setup();
    try {
      const zip = writeZip(tempDir(), v1ArchiveFiles());
      const auditBefore = engine.verifyAuditChain().auditEntries;
      const progress: Array<{ phase: string; done: number }> = [];

      const summary = await runStreamingV1Import(engine, zip, scopeId, human, {
        dryRun: true,
        onProgress: (event) => progress.push({ phase: event.phase, done: event.done }),
      });

      expect(summary.dryRun).toBe(true);
      expect(summary.documents).toBe(2);
      expect(summary.chunks).toBe(3);
      expect(summary.entities).toBe(3);
      expect(summary.relationships).toBe(3);
      expect(summary.communities).toBe(1);
      expect(summary.retiredEntities).toBe(2);
      // Same accounting as the legacy dry-run: provenance + docs + chunks.
      expect(summary.evidenceCreated).toBe(7 + 2 + 3);
      expect(summary.beliefsCreated).toBe(3 + 3 + 1);
      expect(summary.relationsCreated).toBe(3);
      expect(summary.skipped).toBe(2);
      expect(progress.map((event) => event.phase)).toEqual([
        "documents",
        "chunks",
        "entities",
        "relationships",
        "communities",
        "retired",
      ]);

      expect(engine.listEvidence(scopeId)).toHaveLength(0);
      expect(engine.listBeliefs(scopeId, true)).toHaveLength(0);
      expect(engine.verifyAuditChain().auditEntries).toBe(auditBefore);
      // No checkpoint tables are created on a dry run.
      expect(
        engine.writeGateway.get(`SELECT name FROM sqlite_master WHERE name = 'import_checkpoints'`),
      ).toBeFalsy();
      expect(
        engine.writeGateway.get(`SELECT name FROM sqlite_master WHERE name = 'import_v1_id_map'`),
      ).toBeFalsy();
    } finally {
      engine.close();
    }
  });
});

describe("fail-closed embedder safety", () => {
  const REAL_MODEL = {
    embedding_model: "qwen3-vl-embedding-2b",
    embedding_dimension: 2048,
  };

  test("rejects a real v1 model against the zero-config hash fallback", async () => {
    const { engine, human, scopeId } = setup();
    try {
      const zip = writeZip(
        tempDir(),
        v1ArchiveFiles({ manifestOverrides: REAL_MODEL }),
      );
      const error = await runStreamingV1Import(engine, zip, scopeId, human).catch(
        (reason: unknown) => reason,
      );
      expect(error).toBeInstanceOf(Error);
      expect((error as { code?: string }).code).toBe("v1_import.embedder_mismatch");
      const message = (error as Error).message;
      expect(message).toContain("qwen3-vl-embedding-2b");
      expect(message).toContain("2048");
      expect(message).toContain("cortex-ngram-hash-v2@256");
      expect(message).toContain("--env-file <path>");
      expect(message).toContain("CORTEX_EMBEDDING_*");
      expect(message).toContain("--allow-default-embedder");
      // Fail closed means nothing was written.
      expect(engine.listEvidence(scopeId)).toHaveLength(0);
      expect(engine.listBeliefs(scopeId, true)).toHaveLength(0);
    } finally {
      engine.close();
    }
  });

  test("allowDefaultEmbedder succeeds and reports embeddingCompatible=false", async () => {
    const { engine, human, scopeId } = setup();
    try {
      const zip = writeZip(
        tempDir(),
        v1ArchiveFiles({ manifestOverrides: REAL_MODEL }),
      );
      const summary = await runStreamingV1Import(engine, zip, scopeId, human, {
        allowDefaultEmbedder: true,
      });
      expect(summary.embeddingCompatible).toBe(false);
      expect(summary.warnings.join(" ")).toContain("qwen3-vl-embedding-2b");
      expect(summary.warnings.join(" ")).toContain("2048");
      expectImported(engine, scopeId, summary);
    } finally {
      engine.close();
    }
  });

  test("a matching embedder succeeds cleanly with no warnings", async () => {
    const { engine, human, scopeId } = setup();
    try {
      const zip = writeZip(tempDir(), v1ArchiveFiles());
      const summary = await runStreamingV1Import(engine, zip, scopeId, human);
      expect(summary.embeddingCompatible).toBe(true);
      expect(summary.warnings).toEqual([]);
      expectImported(engine, scopeId, summary);
    } finally {
      engine.close();
    }
  });

  test("a dry-run never throws on an embedder mismatch but reports it", async () => {
    const { engine, human, scopeId } = setup();
    try {
      const zip = writeZip(tempDir(), v1ArchiveFiles({ manifestOverrides: REAL_MODEL }));
      const summary = await runStreamingV1Import(engine, zip, scopeId, human, { dryRun: true });
      expect(summary.embeddingCompatible).toBe(false);
      expect(summary.warnings.join(" ")).toContain("qwen3-vl-embedding-2b");
    } finally {
      engine.close();
    }
  });

  test("rejects a hash import into a scope that already holds real-model vectors", async () => {
    const dir = tempDir();
    const dbPath = join(dir, "cortex.sqlite");
    const scopeHolder: { scopeId?: string } = {};
    const first = new CortexEngine({
      dbPath,
      embedder: stubEmbedder("qwen3-vl-embedding-2b", 64),
    });
    const human = generateKeypair("human:wave4-existing-vectors", "human");
    try {
      first.registerPrincipal(human);
      const scope = first.createScope({ name: "existing-vectors", kind: "private" }, human);
      scopeHolder.scopeId = scope.id;
      await first.recordEvidence(
        { scopeId: scope.id, content: "Existing real-model evidence row." },
        human,
      );
    } finally {
      first.close();
    }

    const second = new CortexEngine({ dbPath }); // default hash embedder
    try {
      const scopeId = scopeHolder.scopeId as string;
      const zip = writeZip(dir, v1ArchiveFiles());
      const error = await runStreamingV1Import(second, zip, scopeId, human).catch(
        (reason: unknown) => reason,
      );
      expect(error).toBeInstanceOf(Error);
      expect((error as { code?: string }).code).toBe("v1_import.embedder_mismatch");
      expect((error as Error).message).toContain("already holds");
      expect((error as Error).message).toContain("--env-file <path>");
    } finally {
      second.close();
    }
  });
});

describe("resumable checkpoints", () => {
  test("resumes after an interruption without duplicating rows", async () => {
    const { engine, human, scopeId } = setup();
    try {
      const zip = writeZip(tempDir(), v1ArchiveFiles());
      let interrupted = false;
      const firstEvents: string[] = [];
      await runStreamingV1Import(engine, zip, scopeId, human, {
        batchSize: 1,
        onProgress: (event) => {
          firstEvents.push(`${event.phase}:${event.done}${event.skipped ? ":skip" : ""}`);
          if (event.phase === "entities" && !interrupted) {
            interrupted = true;
            throw new Error("simulated interruption after the chunks phase");
          }
        },
      }).catch((error: unknown) => error);
      expect(interrupted).toBe(true);
      // documents + chunks completed before the crash.
      const checkpoints = checkpointRows(engine, scopeId);
      expect(checkpoints.find((row) => row.phase === "documents")?.completed).toBe(1);
      expect(checkpoints.find((row) => row.phase === "chunks")?.completed).toBe(1);
      expect(checkpoints.find((row) => row.phase === "entities")?.completed).toBe(0);
      const evidenceAfterCrash = engine.listEvidence(scopeId, false, true).length;
      expect(evidenceAfterCrash).toBe(7 + 2 + 3);

      const resumeEvents: Array<{ phase: string; skipped?: boolean }> = [];
      const summary = await runStreamingV1Import(engine, zip, scopeId, human, {
        batchSize: 1,
        onProgress: (event) => resumeEvents.push({ phase: event.phase, skipped: event.skipped }),
      });

      // documents/chunks are skipped in O(1) from their checkpoints.
      expect(resumeEvents.find((event) => event.phase === "documents")?.skipped).toBe(true);
      expect(resumeEvents.find((event) => event.phase === "chunks")?.skipped).toBe(true);
      expect(resumeEvents.some((event) => event.phase === "entities" && !event.skipped)).toBe(
        true,
      );
      // Stream provenance duplicates were not re-written.
      expect(engine.listEvidence(scopeId, false, true)).toHaveLength(evidenceAfterCrash);
      // Only the phases after the crash ran: stream provenance was deduplicated
      // and documents/chunks were skipped, so the resumed phase count is the
      // remainder (2 entities + 3 relations + 1 community = 6 beliefs).
      expect(summary.evidenceCreated).toBe(0);
      expect(summary.beliefsCreated).toBe(6);
      expectImported(engine, scopeId, summary, { evidenceCreated: 0, beliefsCreated: 6 });

      // A third run on a fully completed import is a pure skip: zero new rows.
      const finalEvidence = engine.listEvidence(scopeId, false, true).length;
      const finalBeliefs = engine.listBeliefs(scopeId, true).length;
      const skipEvents: Array<{ phase: string; skipped?: boolean }> = [];
      const replay = await runStreamingV1Import(engine, zip, scopeId, human, {
        onProgress: (event) => skipEvents.push({ phase: event.phase, skipped: event.skipped }),
      });
      expect(skipEvents.filter((event) => event.skipped).map((event) => event.phase)).toEqual([
        "documents",
        "chunks",
        "entities",
        "relationships",
        "communities",
        "retired",
      ]);
      expect(replay.evidenceCreated).toBe(0);
      expect(replay.beliefsCreated).toBe(0);
      expect(replay.relationsCreated).toBe(0);
      expect(engine.listEvidence(scopeId, false, true)).toHaveLength(finalEvidence);
      expect(engine.listBeliefs(scopeId, true)).toHaveLength(finalBeliefs);
    } finally {
      engine.close();
    }
  });

  test("resume:false re-runs a completed import without minting duplicates", async () => {
    const { engine, human, scopeId } = setup();
    try {
      const zip = writeZip(tempDir(), v1ArchiveFiles());
      const first = await runStreamingV1Import(engine, zip, scopeId, human);
      expectImported(engine, scopeId, first);
      const evidence = engine.listEvidence(scopeId, false, true).length;
      const beliefs = engine.listBeliefs(scopeId, true).length;

      const second = await runStreamingV1Import(engine, zip, scopeId, human, { resume: false });
      expect(second.evidenceCreated).toBe(0);
      // The retired `People Team` value is tombstoned forever (OB-09), so the
      // re-assert is blocked — never an error, always reported.
      expect(
        second.errors.every((message) => message.includes("tombstone_blocked")),
      ).toBe(true);
      // Re-running merges into the existing rows: no duplicate evidence/beliefs.
      expect(engine.listEvidence(scopeId, false, true)).toHaveLength(evidence);
      expect(engine.listBeliefs(scopeId, true)).toHaveLength(beliefs);
      expect(engine.graphInspect(scopeId).stats.relations).toBe(3);
    } finally {
      engine.close();
    }
  });
});

describe("scale and throughput sanity", () => {
  function scaleFiles(chunks: number, entities: number, relationships: number): ZipFile[] {
    const chunkRows: string[] = [];
    for (let index = 0; index < chunks; index += 1) {
      chunkRows.push(
        JSON.stringify({
          chunk: {
            id: `chunk_${index}`,
            content: `Chunk ${index} documents the onboarding policy section ${index}.`,
            chunk_index: index,
          },
          document_id: `doc_${index}`,
        }),
      );
    }
    const entityRows: string[] = [];
    for (let index = 0; index < entities; index += 1) {
      entityRows.push(
        JSON.stringify({
          id: `ent_${index}`,
          name: `Entity ${index}`,
          description: `Entity ${index} is described by onboarding policy chunk ${index}.`,
          source_chunk_ids: [`chunk_${index}`],
        }),
      );
    }
    const relationshipRows: string[] = [];
    for (let index = 0; index < relationships; index += 1) {
      relationshipRows.push(
        JSON.stringify({
          source: `Entity ${index % entities}`,
          target: `Entity ${(index + 1) % entities}`,
          rel_type: `predicate_${index}`,
          description: `Entity ${index % entities} predicate ${index} entity ${(index + 1) % entities}.`,
          source_chunk_ids: [`chunk_${index % chunks}`],
        }),
      );
    }
    return [
      { name: "manifest.json", data: manifest() },
      { name: "documents.ndjson", data: ndjson([{ id: "doc_0", content: "Scale fixture." }]) },
      { name: "chunks.ndjson", data: `${chunkRows.join("\n")}\n` },
      { name: "entities.ndjson", data: `${entityRows.join("\n")}\n` },
      { name: "relationships.ndjson", data: `${relationshipRows.join("\n")}\n` },
    ];
  }

  test("imports 500 chunks + 500 entities + 1,500 relationships in 500-row batches", async () => {
    const { engine, human, scopeId } = setup();
    try {
      const zip = writeZip(tempDir(), scaleFiles(500, 500, 1500));
      const events: Array<{ phase: string; done: number; total?: number; skipped?: boolean }> = [];
      const started = Date.now();
      const summary = await runStreamingV1Import(engine, zip, scopeId, human, {
        batchSize: 500,
        onProgress: (event) => events.push(event),
      });
      const elapsed = Date.now() - started;

      expect(summary.documents).toBe(1);
      expect(summary.chunks).toBe(500);
      expect(summary.entities).toBe(500);
      expect(summary.relationships).toBe(1500);
      expect(summary.beliefsCreated).toBe(2000);
      expect(summary.relationsCreated).toBe(1500);
      expect(summary.errors).toEqual([]);
      // 4 non-empty streams (documents, chunks, entities, relationships) as
      // provenance + 1 document + 500 chunks.
      expect(summary.evidenceCreated).toBe(4 + 1 + 500);

      expect(engine.listEvidence(scopeId).filter((row) => row.sourceClass === "v1_chunk")).toHaveLength(
        500,
      );
      const graph = engine.graphInspect(scopeId);
      expect(graph.stats.relations).toBe(1500);
      expect(graph.stats.beliefs).toBe(2000);

      // Progress fires per batch and per completed phase, in phase order.
      const phases = events.filter((event) => !event.skipped).map((event) => event.phase);
      expect(new Set(phases)).toEqual(new Set(["documents", "chunks", "entities", "relationships"]));
      expect(events.find((event) => event.phase === "communities")?.skipped).toBe(true);
      const relationshipProgress = events.filter((event) => event.phase === "relationships");
      expect(relationshipProgress.length).toBeGreaterThanOrEqual(4); // 3 batches + completion
      expect(Math.max(...relationshipProgress.map((event) => event.done))).toBe(1500);
      expect(relationshipProgress.every((event) => event.total === 1500)).toBe(true);
      const chunkProgress = events.filter((event) => event.phase === "chunks");
      expect(chunkProgress.find((event) => event.done === 500)).toBeDefined();

      expect(elapsed).toBeLessThan(15_000);
    } finally {
      engine.close();
    }
  }, 60_000);
});

describe("zero partial writes and fail-closed manifests", () => {
  test("malformed NDJSON fails before any evidence row is written", async () => {
    const { engine, human, scopeId } = setup();
    try {
      const dir = tempDir();
      const auditBefore = engine.verifyAuditChain().auditEntries;

      // Scenario A: the FIRST section is malformed.
      const firstSectionBad = join(dir, "malformed-documents.zip");
      writeFileSync(
        firstSectionBad,
        buildZip([
          { name: "manifest.json", data: manifest() },
          {
            name: "documents.ndjson",
            data: `${JSON.stringify({ id: "doc_1", content: "Valid first document." })}\n{not valid json}\n`,
          },
          { name: "chunks.ndjson", data: ndjson([{ chunk: { id: "chunk_1", content: "Chunk text." }, document_id: "doc_1" }]) },
        ]),
      );
      await expect(runStreamingV1Import(engine, firstSectionBad, scopeId, human)).rejects.toThrow(
        /not valid JSON/,
      );

      // Scenario B: documents/chunks are valid, a LATER section is malformed —
      // the streaming pre-flight must still fail before any write, including
      // the compact stream-provenance evidence for the valid sections.
      const laterSectionBad = join(dir, "malformed-entities.zip");
      writeFileSync(
        laterSectionBad,
        buildZip([
          { name: "manifest.json", data: manifest() },
          { name: "documents.ndjson", data: ndjson([{ id: "doc_1", content: "Valid document." }]) },
          {
            name: "chunks.ndjson",
            data: ndjson([{ chunk: { id: "chunk_1", content: "Valid chunk." }, document_id: "doc_1" }]),
          },
          { name: "entities.ndjson", data: `${JSON.stringify({ id: "ent_1", name: "Valid" })}\n{broken]\n` },
        ]),
      );
      await expect(runStreamingV1Import(engine, laterSectionBad, scopeId, human)).rejects.toThrow(
        /not valid JSON/,
      );

      // Fail BEFORE the first write: no stream provenance, no documents.
      expect(engine.listEvidence(scopeId)).toHaveLength(0);
      expect(engine.listBeliefs(scopeId, true)).toHaveLength(0);
      expect(engine.verifyAuditChain().auditEntries).toBe(auditBefore);
      expect(
        engine.writeGateway.get(`SELECT name FROM sqlite_master WHERE name = 'import_checkpoints'`),
      ).toBeFalsy();
      expect(
        engine.writeGateway.get(`SELECT name FROM sqlite_master WHERE name = 'import_v1_id_map'`),
      ).toBeFalsy();
    } finally {
      engine.close();
    }
  });

  test("statV1Section is the pre-flight validator (malformed line, array form too)", async () => {
    const dir = tempDir();
    const root = writeDirectory(dir, [
      { name: "manifest.json", data: manifest() },
      { name: "documents.ndjson", data: `${JSON.stringify({ id: "doc_1" })}\n{oops}\n` },
    ]);
    await expect(statV1Section(root, "documents")).rejects.toThrow(/not valid JSON/u);

    const rootArray = writeDirectory(tempDir(), [
      { name: "manifest.json", data: manifest() },
      { name: "documents.ndjson", data: '[{"id":"doc_1",},]' },
    ]);
    await expect(statV1Section(rootArray, "documents")).rejects.toThrow(/not valid JSON/u);
  });

  test("a whitespace-only manifest.json fails closed for ZIP and directory", async () => {
    const dir = tempDir();
    const zip = writeZip(dir, [
      { name: "manifest.json", data: "  \n\t \n" },
      { name: "documents.ndjson", data: ndjson([{ id: "doc_1", content: "Unreachable." }]) },
    ]);
    expect(() => readV1Manifest(zip)).toThrow("v1_import.missing_manifest");

    const { engine, human, scopeId } = setup();
    try {
      const error = await runStreamingV1Import(engine, zip, scopeId, human).catch(
        (reason: unknown) => reason,
      );
      expect((error as { code?: string }).code).toBe("v1_import.missing_manifest");
      expect(engine.listEvidence(scopeId)).toHaveLength(0);
    } finally {
      engine.close();
    }

    const blankDir = writeDirectory(tempDir(), [
      { name: "manifest.json", data: "\n" },
      { name: "documents.ndjson", data: ndjson([{ id: "doc_1", content: "Unreachable." }]) },
    ]);
    expect(() => readV1Manifest(blankDir)).toThrow("v1_import.missing_manifest");
  });
});

describe("archive file descriptors", () => {
  function openDescriptorsFor(path: string): number {
    let count = 0;
    for (const fd of readdirSync("/proc/self/fd")) {
      try {
        if (readlinkSync(join("/proc/self/fd", fd)) === path) count += 1;
      } catch {
        // The directory entry can disappear between readdir and readlink.
      }
    }
    return count;
  }

  async function settle(path: string, baseline: number): Promise<number> {
    let open = openDescriptorsFor(path);
    for (let attempt = 0; attempt < 20 && open !== baseline; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 10));
      open = openDescriptorsFor(path);
    }
    return open;
  }

  test("early break after row 5 of a deflated ZIP stream closes the fd", async () => {
    if (!existsSync("/proc/self/fd")) return; // Linux-only probe
    const dir = tempDir();
    const rows: string[] = [];
    for (let index = 0; index < 40; index += 1) {
      rows.push(
        JSON.stringify({ chunk: { id: `chunk_${index}`, content: `Chunk ${index} body.` }, document_id: "doc_1" }),
      );
    }
    const zip = writeZip(dir, [
      { name: "manifest.json", data: manifest() },
      { name: "chunks.ndjson", data: `${rows.join("\n")}\n` },
    ], { method: 8 });

    // Establish the closed baseline after the manifest/stat passes.
    readV1Manifest(zip);
    await statV1Section(zip, "chunks");
    const baseline = await settle(zip, 0);
    expect(baseline).toBe(0);

    const seen: number[] = [];
    for await (const { index } of streamV1Section(zip, "chunks")) {
      seen.push(index);
      if (index >= 4) break;
    }
    expect(seen).toEqual([0, 1, 2, 3, 4]);
    expect(await settle(zip, baseline)).toBe(baseline);

    // The archive stays fully readable after the abandoned stream.
    expect(await statV1Section(zip, "chunks")).toMatchObject({ records: 40 });
  });
});

describe("composite provenance", () => {
  test("docId#chunkId refs resolve to the chunk evidence", async () => {
    const { engine, human, scopeId } = setup();
    try {
      const zip = writeZip(tempDir(), [
        { name: "manifest.json", data: manifest() },
        {
          name: "documents.ndjson",
          data: ndjson([{ id: "doc_1", content: "Composite provenance document body." }]),
        },
        {
          name: "chunks.ndjson",
          data: ndjson([
            { chunk: { id: "chunk_1", content: "Composite provenance chunk body." }, document_id: "doc_1" },
          ]),
        },
        {
          name: "entities.ndjson",
          data: ndjson([
            {
              id: "ent_composite",
              name: "Composite Target",
              description: "Resolved through a composite provenance ref.",
              chunk_ids: ["doc_1#chunk_1"],
            },
          ]),
        },
      ]);

      const summary = await runStreamingV1Import(engine, zip, scopeId, human);
      expect(summary.entities).toBe(1);
      expect(summary.beliefsCreated).toBe(1);

      const chunkEvidence = engine
        .listEvidence(scopeId)
        .find((row) => row.metadata?.["v1ChunkId"] === "chunk_1");
      expect(chunkEvidence).toBeDefined();
      const belief = engine
        .listBeliefs(scopeId)
        .find((row) => row.claimKey === "entity:composite target");
      expect(belief).toBeDefined();
      const parents = engine.writeGateway
        .all<{ parent_id: string }>(
          `SELECT parent_id FROM derivations
           WHERE scope_id = ? AND child_id = ? AND parent_type = 'evidence'`,
          [scopeId, belief?.id ?? ""],
        )
        .map((row) => row.parent_id);
      expect(parents).toContain(chunkEvidence?.id as string);
    } finally {
      engine.close();
    }
  });
});
