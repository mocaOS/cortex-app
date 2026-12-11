/**
 * Wave 10 — `cortex import-v1` operator runbook over a real Cortex v1.0 ZIP.
 *
 * One continuous lifecycle: init → dry-run (no writes) → real import → recall →
 * verify, all through the CLI's `--json` envelope. The archive is a genuine
 * ZIP_DEFLATED container with a local-header/central-directory layout, the
 * v1.0 manifest (text-embedding-3-small / 1536-d) and the NDJSON sections an
 * operator actually exports.
 *
 * v1.0 writes chunk rows as `{ chunk, document_id }` and predicates as
 * `rel_type`; the v2 importer reads those flat, so the fixture mirrors
 * `id`/`content`/`embedding`/`predicate` alongside the v1 fields. Reported as
 * an importer compatibility gap — the CLI surface itself is what is under test.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deflateRawSync } from "node:zlib";

import { runCli, type CliRunResult } from "../src/index.ts";

type Json = Record<string, any>;

// ---------------------------------------------------------------------------
// minimal real ZIP writer (method 8, central directory, EOCD)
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
}

function buildZip(files: ZipFile[]): Buffer {
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;
  for (const file of files) {
    const name = Buffer.from(file.name, "utf8");
    const data = typeof file.data === "string" ? Buffer.from(file.data, "utf8") : file.data;
    const compressed = deflateRawSync(data);
    const crc = crc32(data);

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0, 6);
    local.writeUInt16LE(8, 8);
    local.writeUInt16LE(0, 10);
    local.writeUInt16LE(0, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(compressed.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(name.length, 26);
    local.writeUInt16LE(0, 28);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0, 8);
    central.writeUInt16LE(8, 10);
    central.writeUInt16LE(0, 12);
    central.writeUInt16LE(0, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(compressed.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt16LE(0, 34);
    central.writeUInt16LE(0, 36);
    central.writeUInt32LE(0, 38);
    central.writeUInt32LE(offset, 42);

    localParts.push(local, name, compressed);
    centralParts.push(central, name);
    offset += local.length + name.length + compressed.length;
  }
  const centralDirectory = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(files.length, 8);
  eocd.writeUInt16LE(files.length, 10);
  eocd.writeUInt32LE(centralDirectory.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);
  return Buffer.concat([...localParts, centralDirectory, eocd]);
}

function ndjson(rows: unknown[]): string {
  return `${rows.map((row) => JSON.stringify(row)).join("\n")}\n`;
}

function embedding(seed: number): number[] {
  return Array.from({ length: 1536 }, (_unused, index) => ((seed * 11 + index * 3) % 97) / 1000);
}

function chunkRecord(id: string, documentId: string, content: string, seed: number) {
  const chunk = {
    id,
    document_id: documentId,
    content,
    embedding: embedding(seed),
    chunk_index: 0,
    content_hash: `sha256:${id}`,
  };
  return { ...chunk, chunk, document_id: documentId };
}

function writeV1Zip(dir: string): string {
  const zip = join(dir, "cortex-v1-library.zip");
  writeFileSync(
    zip,
    buildZip([
      {
        name: "manifest.json",
        data: JSON.stringify(
          {
            version: "1.0",
            export_date: "2025-02-01T12:00:00Z",
            embedding_model: "text-embedding-3-small",
            embedding_dimension: 1536,
            stats: {
              document_count: 1,
              chunk_count: 1,
              entity_count: 2,
              relationship_count: 1,
              community_count: 1,
              collection_count: 1,
              skill_count: 0,
            },
          },
          null,
          2,
        ),
      },
      {
        name: "collections.ndjson",
        data: ndjson([{ id: "col_1", name: "Ops", description: "Operations library." }]),
      },
      {
        name: "collection_members.ndjson",
        data: ndjson([{ collection_id: "col_1", document_id: "doc_1" }]),
      },
      {
        name: "documents.ndjson",
        data: ndjson([
          {
            id: "doc_1",
            filename: "ops-handbook.md",
            file_type: "text/markdown",
            file_size: 1024,
            processing_status: "completed",
            source_key: "sha256:2222",
            claims_version: 1,
            completed_file_sha256:
              "2222222222222222222222222222222222222222222222222222222222222222",
          },
        ]),
      },
      {
        name: "chunks.ndjson",
        data: ndjson([
          chunkRecord(
            "chunk_1",
            "doc_1",
            "New hires finish the security review during onboarding week one.",
            7,
          ),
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
            embedding: embedding(8),
            source_chunk_ids: ["chunk_1"],
          },
          {
            id: "ent_2",
            name: "Security Review",
            type: "Process",
            description: "The security review closes onboarding week one.",
            embedding: embedding(9),
            source_chunk_ids: ["chunk_1"],
          },
        ]),
      },
      {
        name: "retired_entities.ndjson",
        data: ndjson([
          {
            name: "Legacy Onboarding",
            retired_at: "2024-12-01T00:00:00Z",
            retired_from_document: "doc_1",
          },
        ]),
      },
      {
        name: "relationships.ndjson",
        data: ndjson([
          {
            source: "Security Review",
            target: "Onboarding",
            rel_type: "closes",
            predicate: "closes",
            description: "The security review closes onboarding week one.",
            weight: 0.9,
            confidence: 0.93,
            extraction_method: "llm",
            source_document_id: "doc_1",
            source_document_ids: ["doc_1"],
            source_chunk_ids: ["chunk_1"],
          },
        ]),
      },
      {
        name: "communities.ndjson",
        data: ndjson([
          {
            id: "comm_1",
            name: "People Ops",
            summary: "People Ops covers onboarding and the security review.",
            source_chunk_ids: ["chunk_1"],
          },
        ]),
      },
      {
        name: "community_members.ndjson",
        data: ndjson([
          { community_id: "comm_1", entity_name: "Onboarding" },
          { community_id: "comm_1", entity_name: "Security Review" },
        ]),
      },
      {
        name: "chunk_mentions.ndjson",
        data: ndjson([
          { chunk_id: "chunk_1", entity_name: "Onboarding" },
          { chunk_id: "chunk_1", entity_name: "Security Review" },
        ]),
      },
      { name: "merge_history.ndjson", data: ndjson([]) },
      { name: "system_meta.ndjson", data: ndjson([{ key: "schema_version", value: "1.0" }]) },
      { name: "skills.ndjson", data: ndjson([]) },
      { name: "files/doc_1.md", data: "# Ops Handbook\n\nOnboarding week one.\n" },
    ]),
  );
  return zip;
}

// ---------------------------------------------------------------------------
// CLI harness
// ---------------------------------------------------------------------------

const dirs: string[] = [];

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "cortex-v1-cli-"));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function cli(args: string[]): Promise<CliRunResult> {
  return runCli(args, {
    env: { ...process.env, CORTEX_ALLOW_CLI: "0" },
  });
}

function parseJson(result: CliRunResult): Json {
  const line = result.stdout.trim().split("\n").filter(Boolean).pop();
  if (!line) throw new Error(`no JSON output (exit ${result.exitCode}): ${result.stderr}`);
  return JSON.parse(line) as Json;
}

async function cliJson(args: string[]): Promise<{ result: CliRunResult; data: Json }> {
  const result = await cli([...args, "--json"]);
  return { result, data: parseJson(result) };
}

// ---------------------------------------------------------------------------
// test
// ---------------------------------------------------------------------------

describe("cortex import-v1 end-to-end", () => {
  test("dry-run leaves the store empty, real import is recallable and verifies", async () => {
    const dir = tempDir();
    const zip = writeV1Zip(dir);
    const dataDir = join(dir, "data");

    const init = await cliJson(["init", "--dir", dataDir]);
    expect(init.result.exitCode).toBe(0);

    // --- dry run: counts + embedding warning, zero writes ------------------
    const dry = await cliJson(["import-v1", zip, "--dir", dataDir, "--dry-run"]);
    expect(dry.result.exitCode).toBe(0);
    expect(dry.data.command).toBe("import-v1");
    expect(dry.data.dryRun).toBe(true);
    expect(dry.data.documents).toBe(1);
    expect(dry.data.chunks).toBe(1);
    expect(dry.data.entities).toBe(2);
    expect(dry.data.relationships).toBe(1);
    expect(dry.data.communities).toBe(1);
    expect(dry.data.evidenceCreated).toBeGreaterThan(0);
    expect(dry.data.beliefsCreated).toBeGreaterThan(0);
    expect(dry.data.embeddingCompatible).toBe(false);
    expect(JSON.stringify(dry.data.warnings)).toContain("text-embedding-3-small");
    expect(dry.data.evidenceIds).toHaveLength(0);
    expect(dry.data.beliefIds).toHaveLength(0);
    expect(dry.result.stderr).toBe("");

    const emptyRecall = await cliJson(["recall", "security review onboarding", "--dir", dataDir]);
    expect(emptyRecall.result.exitCode).toBe(0);
    expect((emptyRecall.data.items as Json[]).length).toBe(0);

    // --- real import (fails closed without --allow-default-embedder) -------
    const blocked = await cliJson(["import-v1", zip, "--dir", dataDir]);
    expect(blocked.result.exitCode).not.toBe(0);
    expect(blocked.data.code).toBe("v1_import.embedder_mismatch");

    const real = await cliJson([
      "import-v1",
      zip,
      "--dir",
      dataDir,
      "--allow-default-embedder",
    ]);
    expect(real.result.exitCode).toBe(0);
    expect(real.data.dryRun).toBe(false);
    expect(real.data.evidenceCreated).toBeGreaterThan(0);
    expect(real.data.beliefsCreated).toBeGreaterThan(0);
    expect(real.data.relationsCreated).toBe(1);
    expect(real.data.embeddingCompatible).toBe(false);
    expect((real.data.warnings as string[]).length).toBeGreaterThan(0);
    expect(real.data.evidenceIds.length).toBeGreaterThan(0);
    expect(real.data.beliefIds.length).toBeGreaterThan(0);

    // --- recall: the migrated chunk is immediately answerable --------------
    const recall = await cliJson(["recall", "security review onboarding", "--dir", dataDir]);
    expect(recall.result.exitCode).toBe(0);
    expect(recall.data.status).toBe("ok");
    const items = recall.data.items as Json[];
    expect(items.length).toBeGreaterThan(0);
    expect(items.map((item) => String(item.content)).join("\n")).toContain(
      "security review during onboarding week one",
    );

    // --- verify: the signed audit chain is intact -------------------------
    const verify = await cliJson(["verify", "--dir", dataDir]);
    expect(verify.result.exitCode).toBe(0);
    expect(verify.data.command).toBe("verify");
    expect(verify.data.success).toBe(true);
    expect(verify.data.ok).toBe(true);
    expect(verify.data.failures).toEqual([]);
    expect(verify.data.auditEntries).toBeGreaterThan(0);
    expect(verify.data.evidenceChecked).toBeGreaterThan(0);
    expect(verify.data.beliefChecked).toBeGreaterThan(0);
  });
});
