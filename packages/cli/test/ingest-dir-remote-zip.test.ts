/**
 * Wave 2D — `cortex ingest-dir` as a first-class corpus feeder.
 *
 * One hermetic surface per capability, no external network:
 *
 *   1. a real `.zip` corpus (`.md`, `.xlsx`, `.xml`) ingested entry-by-entry;
 *   2. a Cortex v1 export ZIP (`manifest.json` + `documents.ndjson`) refused
 *      with an actionable `cortex import-v1` hint, and `--raw-zip` overriding;
 *   3. `--dedupe-content` skipping the `foo (1).md` twin of `foo.md`;
 *   4. `--checkpoint` resuming a partially/completely imported tree;
 *   5. `--daemon <url>` uploading bounded multipart batches, polling each job
 *      to a terminal state, and `--local-parse` uploading clean Markdown.
 *
 * Every mock daemon is a `node:http` server bound on `127.0.0.1:0` and closed in
 * `afterEach`.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { createServer, type Server } from "node:http";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deflateRawSync } from "node:zlib";

import { CortexEngine } from "@mocaos/cortex-core";

import {
  commandIngestDir,
  openCliContext,
  parseArgv,
  runCli,
  type CliContext,
  type CliRunResult,
} from "../src/index.ts";

type Json = Record<string, any>;

const dirs: string[] = [];
const contexts: CliContext[] = [];
const servers: Server[] = [];

afterEach(async () => {
  for (const server of servers.splice(0)) {
    server.closeAllConnections?.();
    await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
  }
  for (const ctx of contexts.splice(0)) {
    try {
      ctx.close();
    } catch {
      /* already closed */
    }
  }
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempDir(prefix = "cortex-ingest-zip-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

/** Ambient-free environment: no CORTEX_* leaks into these tests. */
function baseEnv(extra: Record<string, string | undefined> = {}): Record<string, string | undefined> {
  return {
    HOME: process.env.HOME ?? "",
    PATH: process.env.PATH ?? "",
    ...extra,
  };
}

function parseJson(result: CliRunResult): Json {
  const line = result.stdout.trim().split("\n").filter(Boolean).pop();
  if (!line) throw new Error(`no JSON output (exit ${result.exitCode}): ${result.stderr}`);
  return JSON.parse(line) as Json;
}

// ---------------------------------------------------------------------------
// in-memory ZIP fixture builder (same shape the parser tests use)
// ---------------------------------------------------------------------------

const encoder = new TextEncoder();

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

function crc32(bytes: Buffer): number {
  let crc = 0xffffffff;
  for (const byte of bytes) {
    crc = ((CRC_TABLE[(crc ^ byte) & 0xff] as number) ^ (crc >>> 8)) >>> 0;
  }
  return (crc ^ 0xffffffff) >>> 0;
}

interface ZipFile {
  name: string;
  content: string | Uint8Array;
}

function buildZip(files: ZipFile[]): Uint8Array {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const file of files) {
    const name = Buffer.from(file.name, "utf8");
    const data = Buffer.from(
      typeof file.content === "string" ? encoder.encode(file.content) : file.content,
    );
    const compressed = deflateRawSync(data);
    const crc = crc32(data);

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6);
    local.writeUInt16LE(8, 8);
    local.writeUInt16LE(0, 10);
    local.writeUInt16LE(0, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(compressed.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(name.length, 26);
    local.writeUInt16LE(0, 28);
    locals.push(local, name, compressed);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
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
    centrals.push(central, name);

    offset += local.length + name.length + compressed.length;
  }
  const centralBytes = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(files.length, 8);
  eocd.writeUInt16LE(files.length, 10);
  eocd.writeUInt32LE(centralBytes.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);
  return Buffer.concat([...locals, centralBytes, eocd]);
}

const XML_HEADER = '<?xml version="1.0" encoding="UTF-8"?>';

/** A minimal but real workbook: one sheet, one header row, one data row. */
function xlsxBytes(): Uint8Array {
  return buildZip([
    {
      name: "xl/workbook.xml",
      content:
        `${XML_HEADER}<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">` +
        '<sheets><sheet name="Q1" sheetId="1" r:id="rId1" ' +
        'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"/></sheets>' +
        "</workbook>",
    },
    {
      name: "xl/_rels/workbook.xml.rels",
      content:
        `${XML_HEADER}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">` +
        '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" ' +
        'Target="worksheets/sheet1.xml"/></Relationships>',
    },
    {
      name: "xl/worksheets/sheet1.xml",
      content:
        `${XML_HEADER}<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>` +
        '<row r="1"><c r="A1" t="inlineStr"><is><t>Region</t></is></c>' +
        '<c r="B1" t="inlineStr"><is><t>Revenue</t></is></c></row>' +
        '<row r="2"><c r="A2" t="inlineStr"><is><t>Nordics</t></is></c><c r="B2"><v>1250</v></c></row>' +
        "</sheetData></worksheet>",
    },
  ]);
}

function writeZipCorpus(dir: string): string {
  const zipPath = join(dir, "corpus.zip");
  writeFileSync(
    zipPath,
    buildZip([
      {
        name: "docs/runbook.md",
        content:
          "# Frankfurt failover runbook\n\nThe Frankfurt replica is promoted within four minutes.\n",
      },
      { name: "sheets/q1.xlsx", content: xlsxBytes() },
      {
        name: "feeds/catalog.xml",
        content: `${XML_HEADER}<catalog><item id="1">Ostsee support window</item></catalog>`,
      },
      // Never ingested: no supported extension, and a macOS resource fork.
      { name: "assets/logo.svg", content: "<svg></svg>" },
      { name: "__MACOSX/._runbook.md", content: "junk" },
    ]),
  );
  return zipPath;
}

function writeV1Export(dir: string): string {
  const zipPath = join(dir, "v1-library.zip");
  writeFileSync(
    zipPath,
    buildZip([
      {
        name: "manifest.json",
        content: JSON.stringify({ version: 1, exportedAt: "2024-01-01T00:00:00Z", chunks: 1 }),
      },
      {
        name: "documents.ndjson",
        content: `${JSON.stringify({ id: "doc-1", title: "Q1", source_uri: "file:///q1.md" })}\n`,
      },
    ]),
  );
  return zipPath;
}

// ---------------------------------------------------------------------------
// hermetic mock daemon (`GET /health`, `POST /v1/ingest/batch`, status polling)
// ---------------------------------------------------------------------------

interface CapturedBatch {
  contentType: string;
  files: string[];
  bytes: number;
  raw: string;
  json?: Json;
}

interface MockDaemon {
  url: string;
  batches: CapturedBatch[];
  polls: number;
  requests: string[];
}

async function startMockDaemon(): Promise<MockDaemon> {
  const batches: CapturedBatch[] = [];
  const requests: string[] = [];
  const jobs = new Map<string, string[]>();
  const pollsByJob = new Map<string, number>();
  let jobCounter = 0;
  const mock: MockDaemon = { url: "", batches, polls: 0, requests };

  const respond = (res: import("node:http").ServerResponse, status: number, body: unknown): void => {
    const text = JSON.stringify(body);
    res.writeHead(status, { "content-type": "application/json" });
    res.end(text);
  };

  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const body = Buffer.concat(chunks);
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      requests.push(`${req.method} ${url.pathname}`);

      if (req.method === "GET" && url.pathname === "/health") {
        respond(res, 200, {
          status: "ok",
          scope: "scope:remote",
          ingest: { maxFileBytes: 50_000_000 },
          capabilities: { docling: { configured: false } },
        });
        return;
      }

      if (req.method === "POST" && url.pathname === "/v1/ingest/batch") {
        const contentType = String(req.headers["content-type"] ?? "");
        const raw = body.toString("utf8");
        let files: string[] = [];
        let json: Json | undefined;
        if (contentType.includes("application/json")) {
          json = JSON.parse(raw) as Json;
          files = (json["files"] as Json[]).map((file) => String(file["name"]));
        } else {
          files = [...raw.matchAll(/name="files"; filename="([^"]*)"/gu)].map(
            (match) => match[1] as string,
          );
        }
        batches.push({ contentType, files, bytes: body.length, raw, ...(json ? { json } : {}) });
        const jobId = `job-${(jobCounter += 1)}`;
        jobs.set(jobId, files);
        respond(res, 202, {
          success: true,
          jobId,
          accepted: files.length,
          bytes: body.length,
          status: "queued",
        });
        return;
      }

      if (req.method === "GET" && url.pathname === "/v1/ingest/status") {
        const jobId = url.searchParams.get("jobId") ?? "";
        const files = jobs.get(jobId) ?? [];
        const polls = (pollsByJob.get(jobId) ?? 0) + 1;
        pollsByJob.set(jobId, polls);
        mock.polls += 1;
        if (polls === 1) {
          respond(res, 200, {
            id: jobId,
            status: "running",
            totalFiles: files.length,
            processedFiles: 0,
          });
          return;
        }
        respond(res, 200, {
          id: jobId,
          status: "completed",
          scopeId: "scope:remote",
          totalFiles: files.length,
          processedFiles: files.length,
          evidenceCount: files.length,
          failedFiles: 0,
          duplicateFiles: 0,
          blockedFiles: 0,
          bytes: 0,
          items: files.map((filename, index) => ({
            filename,
            evidenceIds: [`ev-${jobId}-${index}`],
          })),
        });
        return;
      }

      respond(res, 404, { success: false, error: `unexpected ${req.method} ${url.pathname}` });
    });
  });

  servers.push(server);
  await new Promise<void>((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("mock daemon has no port");
  mock.url = `http://127.0.0.1:${address.port}`;
  return mock;
}

/** Minimal, valid single-page PDF with the given content stream. */
function buildPdf(contentStream: string): Uint8Array {
  const objects: string[] = [
    "1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj",
    "2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj",
    "3 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] " +
      "/Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >> endobj",
    "4 0 obj << /Type /Font /Subtype /Type1 /BaseFont /Helvetica >> endobj",
    `5 0 obj << /Length ${contentStream.length} >> stream\n${contentStream}\nendstream endobj`,
  ];
  let pdf = "%PDF-1.4\n";
  const offsets: number[] = [];
  for (const object of objects) {
    offsets.push(pdf.length);
    pdf += `${object}\n`;
  }
  const xrefStart = pdf.length;
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const offset of offsets) pdf += `${String(offset).padStart(10, "0")} 00000 n \n`;
  pdf += `trailer << /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefStart}\n%%EOF\n`;
  return new TextEncoder().encode(pdf);
}

function writeDocuments(root: string, count: number): void {
  for (let index = 0; index < count; index += 1) {
    const label = String(index).padStart(2, "0");
    const path = join(root, "notes", `note-${label}.md`);
    mkdirSync(join(path, ".."), { recursive: true });
    writeFileSync(
      path,
      `# Support note ${label}\n\nThe Frankfurt replica is promoted within four minutes (${label}).\n`,
      "utf8",
    );
  }
}

// ---------------------------------------------------------------------------
// local `.zip` corpus
// ---------------------------------------------------------------------------

describe("cortex ingest-dir: zip corpus", () => {
  test("ingests supported entries of a .zip corpus as signed evidence", async () => {
    const dataDir = tempDir("cortex-zip-data-");
    const corpusDir = tempDir("cortex-zip-corpus-");
    const zipPath = writeZipCorpus(corpusDir);

    const result = await runCli(["ingest-dir", zipPath, "--json"], {
      env: baseEnv({ CORTEX_DATA_DIR: dataDir, CORTEX_PRINCIPAL_ID: "agent:zip-corpus" }),
    });
    expect(result.exitCode).toBe(0);
    const data = parseJson(result);
    expect(data.success).toBe(true);
    expect(data.command).toBe("ingest-dir");
    expect(data.zipPath).toBe(zipPath);
    expect(data.files).toBe(3);
    expect(data.evidence).toBe(3);
    expect(data.failed).toBe(0);
    expect((data.failures as unknown[]).length).toBe(0);
    expect((data.evidenceIds as string[]).length).toBe(3);

    const engine = new CortexEngine({ dbPath: join(dataDir, "cortex.db") });
    try {
      for (const id of data.evidenceIds as string[]) {
        const record = engine.getEvidence(id);
        expect(record?.status).toBe("active");
        expect(record?.sourceUri?.startsWith("file://")).toBe(true);
        expect(record?.sourceUri).toContain("!/");
      }
      const recall = await engine.recall({
        scopeId: "scope:private",
        query: "Frankfurt replica failover",
        k: 5,
      });
      expect(recall.items.length).toBeGreaterThan(0);
      expect(recall.fencedContext).toContain("Frankfurt replica");
    } finally {
      engine.close();
    }
  }, 60_000);
});

// ---------------------------------------------------------------------------
// v1 export detection
// ---------------------------------------------------------------------------

describe("cortex ingest-dir: Cortex v1 export ZIP", () => {
  test("refuses a manifest.json + NDJSON archive with an import-v1 hint", async () => {
    const dataDir = tempDir("cortex-v1-data-");
    const corpusDir = tempDir("cortex-v1-corpus-");
    const zipPath = writeV1Export(corpusDir);

    const result = await runCli(["ingest-dir", zipPath, "--json"], {
      env: baseEnv({ CORTEX_DATA_DIR: dataDir, CORTEX_PRINCIPAL_ID: "agent:v1-zip" }),
    });
    expect(result.exitCode).toBe(2);
    const data = parseJson(result);
    expect(data.success).toBe(false);
    expect(String(data.error)).toContain("Cortex v1 library export");
    expect(String(data.error)).toContain(`cortex import-v1 ${zipPath}`);
    expect(String(data.error)).toContain("--raw-zip");

    // Nothing was written: the refusal happens before any evidence is recorded.
    const engine = new CortexEngine({ dbPath: join(dataDir, "cortex.db") });
    try {
      const recall = await engine.recall({ scopeId: "scope:private", query: "Q1", k: 5 });
      expect(recall.items.length).toBe(0);
    } finally {
      engine.close();
    }
  }, 60_000);

  test("--raw-zip overrides the refusal and ingests the entries as documents", async () => {
    const dataDir = tempDir("cortex-v1-raw-data-");
    const corpusDir = tempDir("cortex-v1-raw-corpus-");
    const zipPath = writeV1Export(corpusDir);

    const result = await runCli(["ingest-dir", zipPath, "--raw-zip", "--json"], {
      env: baseEnv({ CORTEX_DATA_DIR: dataDir, CORTEX_PRINCIPAL_ID: "agent:v1-raw" }),
    });
    expect(result.exitCode).toBe(0);
    const data = parseJson(result);
    expect(data.files).toBe(2);
    expect(data.evidence).toBe(2);
    expect(data.failed).toBe(0);
  }, 60_000);
});

// ---------------------------------------------------------------------------
// whole-document dedupe
// ---------------------------------------------------------------------------

describe("cortex ingest-dir: --dedupe-content", () => {
  test("skips the duplicate twin of an identical normalized body", async () => {
    const dataDir = tempDir("cortex-dedupe-data-");
    const docsDir = tempDir("cortex-dedupe-docs-");
    const body = "The Frankfurt replica is promoted within four minutes of a primary failure.";
    mkdirSync(join(docsDir, "a"), { recursive: true });
    mkdirSync(join(docsDir, "b"), { recursive: true });
    writeFileSync(join(docsDir, "a", "foo.md"), `# Q1 Runbook\n\n${body}\n`, "utf8");
    // Same words, different case and whitespace: the v1 `download-zip` twin.
    writeFileSync(join(docsDir, "b", "foo (1).md"), `#  q1   runbook\n\n  ${body.toUpperCase()}\n`, "utf8");

    const result = await runCli(
      ["ingest-dir", docsDir, "--dedupe-content", "--json"],
      { env: baseEnv({ CORTEX_DATA_DIR: dataDir, CORTEX_PRINCIPAL_ID: "agent:dedupe" }) },
    );
    expect(result.exitCode).toBe(0);
    const data = parseJson(result);
    expect(data.files).toBe(2);
    expect(data.evidence).toBe(1);
    expect(data.duplicates).toBe(1);
    expect(data.contentDuplicates).toBe(1);
    const deduped = data.dedupedFiles as Json[];
    expect(deduped.length).toBe(1);
    expect(String(deduped[0]?.path)).toContain("foo (1).md");
    expect(String(deduped[0]?.duplicateOf)).toBe("a/foo.md");
  }, 60_000);

  test("without --dedupe-content both twins are recorded", async () => {
    const dataDir = tempDir("cortex-dedupe-off-data-");
    const docsDir = tempDir("cortex-dedupe-off-docs-");
    mkdirSync(join(docsDir, "a"), { recursive: true });
    mkdirSync(join(docsDir, "b"), { recursive: true });
    writeFileSync(join(docsDir, "a", "foo.md"), "# Q1 Runbook\n\nSame body.\n", "utf8");
    writeFileSync(join(docsDir, "b", "foo (1).md"), "# Q1 Runbook\n\nSame body.\n", "utf8");

    const result = await runCli(["ingest-dir", docsDir, "--json"], {
      env: baseEnv({ CORTEX_DATA_DIR: dataDir, CORTEX_PRINCIPAL_ID: "agent:no-dedupe" }),
    });
    expect(result.exitCode).toBe(0);
    const data = parseJson(result);
    expect(data.evidence).toBe(2);
    expect(data.duplicates).toBe(0);
    expect((data.dedupedFiles as Json[]).length).toBe(0);
  }, 60_000);
});

// ---------------------------------------------------------------------------
// resume checkpoint
// ---------------------------------------------------------------------------

describe("cortex ingest-dir: --checkpoint", () => {
  test("writes a resume file and skips completed files on the next run", async () => {
    const dataDir = tempDir("cortex-checkpoint-data-");
    const docsDir = tempDir("cortex-checkpoint-docs-");
    const checkpointPath = join(tempDir("cortex-checkpoint-file-"), "resume.json");
    writeDocuments(docsDir, 3);

    const first = await runCli(
      ["ingest-dir", docsDir, "--checkpoint", checkpointPath, "--json"],
      { env: baseEnv({ CORTEX_DATA_DIR: dataDir, CORTEX_PRINCIPAL_ID: "agent:checkpoint" }) },
    );
    expect(first.exitCode).toBe(0);
    const firstData = parseJson(first);
    expect(firstData.evidence).toBe(3);
    expect(firstData.skippedCheckpoint).toBe(0);

    const stored = JSON.parse(readFileSync(checkpointPath, "utf8")) as Json;
    expect(stored.version).toBe(1);
    expect(stored.scopeId).toBe("scope:private");
    expect(Object.keys(stored.completed as Json).sort()).toEqual([
      "notes/note-00.md",
      "notes/note-01.md",
      "notes/note-02.md",
    ]);

    const second = await runCli(
      ["ingest-dir", docsDir, "--checkpoint", checkpointPath, "--json"],
      { env: baseEnv({ CORTEX_DATA_DIR: dataDir, CORTEX_PRINCIPAL_ID: "agent:checkpoint" }) },
    );
    expect(second.exitCode).toBe(0);
    const secondData = parseJson(second);
    expect(secondData.evidence).toBe(0);
    expect(secondData.skippedCheckpoint).toBe(3);
    expect(secondData.failed).toBe(0);

    // One changed file is re-imported; the untouched two stay skipped.
    writeFileSync(
      join(docsDir, "notes", "note-01.md"),
      "# Support note 01\n\nRewritten after the incident review.\n",
      "utf8",
    );
    const third = await runCli(
      ["ingest-dir", docsDir, "--checkpoint", checkpointPath, "--json"],
      { env: baseEnv({ CORTEX_DATA_DIR: dataDir, CORTEX_PRINCIPAL_ID: "agent:checkpoint" }) },
    );
    expect(third.exitCode).toBe(0);
    const thirdData = parseJson(third);
    expect(thirdData.evidence).toBe(1);
    expect(thirdData.skippedCheckpoint).toBe(2);
  }, 90_000);
});

// ---------------------------------------------------------------------------
// remote daemon
// ---------------------------------------------------------------------------

describe("cortex ingest-dir: --daemon", () => {
  test("uploads bounded multipart batches, polls each job and resumes from the checkpoint", async () => {
    const daemon = await startMockDaemon();
    const docsDir = tempDir("cortex-remote-docs-");
    const checkpointPath = join(tempDir("cortex-remote-checkpoint-"), "resume.json");
    writeDocuments(docsDir, 5);

    const first = await runCli(
      [
        "ingest-dir",
        docsDir,
        "--daemon",
        daemon.url,
        "--api-key",
        "secret-key",
        "--batch-files",
        "2",
        "--dedupe-content",
        "--checkpoint",
        checkpointPath,
        "--json",
      ],
      { env: baseEnv() },
    );
    expect(first.exitCode).toBe(0);
    const data = parseJson(first);
    expect(data.command).toBe("ingest-dir");
    expect(data.mode).toBe("daemon");
    expect(data.scopeId).toBe("scope:remote");
    expect(data.files).toBe(5);
    expect(data.batches).toBe(3);
    expect(data.evidence).toBe(5);
    expect(data.failed).toBe(0);
    expect((data.jobIds as string[]).length).toBe(3);
    expect(daemon.requests[0]).toBe("GET /health");

    // Bounded batching: 2 + 2 + 1 files, multipart, original filenames kept.
    expect(daemon.batches.map((batch) => batch.files.length)).toEqual([2, 2, 1]);
    for (const batch of daemon.batches) {
      expect(batch.contentType).toContain("multipart/form-data");
      for (const name of batch.files) expect(name.startsWith("notes/note-")).toBe(true);
      // `--dedupe-content` rides to the daemon, which owns whole-body dedupe.
      expect(batch.raw).toContain('name="dedupeByContent"');
      expect(batch.raw).toContain('name="scopeId"');
      expect(batch.raw).toContain("scope:remote");
    }
    // Every job was polled until terminal (two polls per job: running, done).
    expect(daemon.polls).toBe(6);

    const stored = JSON.parse(readFileSync(checkpointPath, "utf8")) as Json;
    expect(Object.keys(stored.completed as Json).length).toBe(5);

    const batchesBefore = daemon.batches.length;
    const second = await runCli(
      [
        "ingest-dir",
        docsDir,
        "--daemon",
        daemon.url,
        "--batch-files",
        "2",
        "--dedupe-content",
        "--checkpoint",
        checkpointPath,
        "--json",
      ],
      { env: baseEnv() },
    );
    expect(second.exitCode).toBe(0);
    const secondData = parseJson(second);
    expect(secondData.skippedCheckpoint).toBe(5);
    expect(secondData.batches).toBe(0);
    expect(secondData.evidence).toBe(0);
    expect(daemon.batches.length).toBe(batchesBefore);
  }, 90_000);

  test("--local-parse uploads clean Markdown as JSON with chunk:true", async () => {
    const daemon = await startMockDaemon();
    const docsDir = tempDir("cortex-local-parse-docs-");
    mkdirSync(join(docsDir, "notes"), { recursive: true });
    writeFileSync(
      join(docsDir, "notes", "vendors.csv"),
      "vendor,region,rto_ms\nvendor-a,emea,120\n",
      "utf8",
    );
    writeFileSync(
      join(docsDir, "notes", "runbook.md"),
      "# Runbook\n\nThe Frankfurt replica is promoted within four minutes.\n",
      "utf8",
    );

    const result = await runCli(
      ["ingest-dir", docsDir, "--daemon", daemon.url, "--local-parse", "--json"],
      { env: baseEnv() },
    );
    expect(result.exitCode).toBe(0);
    const data = parseJson(result);
    expect(data.mode).toBe("daemon");
    expect(data.parsing).toBe("local");
    expect(data.batches).toBe(1);
    expect(data.evidence).toBe(2);

    const batch = daemon.batches[0];
    expect(batch?.contentType).toContain("application/json");
    expect(batch?.json?.["chunk"]).toBe(true);
    const files = batch?.json?.["files"] as Json[];
    expect(files.map((file) => String(file["name"]))).toEqual([
      "notes/runbook.md",
      "notes/vendors.md",
    ]);
    for (const file of files) {
      expect(String(file["text"]).length).toBeGreaterThan(0);
      expect(String(file["name"]).endsWith(".md")).toBe(true);
    }
  }, 60_000);

  test("--local-parse uploads images raw so the daemon still owns media", async () => {
    const daemon = await startMockDaemon();
    const docsDir = tempDir("cortex-local-parse-image-docs-");
    mkdirSync(join(docsDir, "notes"), { recursive: true });
    writeFileSync(
      join(docsDir, "notes", "runbook.md"),
      "# Runbook\n\nThe Frankfurt replica is promoted within four minutes.\n",
      "utf8",
    );
    writeFileSync(
      join(docsDir, "notes", "diagram.png"),
      Buffer.from("89504e470d0a1a0a0000000d49484452", "hex"),
    );

    const result = await runCli(
      ["ingest-dir", docsDir, "--daemon", daemon.url, "--local-parse", "--json"],
      { env: baseEnv() },
    );
    expect(result.exitCode).toBe(0);
    const data = parseJson(result);
    expect(data.batches).toBe(1);
    const batch = daemon.batches[0];
    expect(batch?.contentType).toContain("multipart/form-data");
    expect(batch?.files).toEqual(["notes/diagram.png", "notes/runbook.md"]);
    expect(batch?.raw).toContain('name="chunk"');
  }, 60_000);

  test("--local-parse --ocr replaces an empty PDF text layer with OCR output", async () => {
    const daemon = await startMockDaemon();
    const docsDir = tempDir("cortex-ocr-docs-");
    writeFileSync(join(docsDir, "scan.pdf"), buildPdf(""));

    const ctx = openCliContext({
      dataDir: tempDir("cortex-ocr-data-"),
      env: { CORTEX_PRINCIPAL_ID: "agent:ocr" },
    });
    contexts.push(ctx);

    const ocrCalls: string[] = [];
    const outcome = await commandIngestDir(
      parseArgv([
        "ingest-dir",
        docsDir,
        "--daemon",
        daemon.url,
        "--local-parse",
        "--ocr",
        "--json",
      ]),
      ctx,
      {
        ocr: {
          available: () => true,
          run: () => {
            ocrCalls.push("ocr");
            return "Scanned invoice total 1.250 EUR";
          },
        },
      },
    );

    expect(outcome.data["evidence"]).toBe(1);
    expect(outcome.data["batches"]).toBe(1);
    expect(outcome.data["ocr"]).toBe(true);
    expect(ocrCalls.length).toBe(1);
    const files = daemon.batches[0]?.json?.["files"] as Json[];
    expect(files.length).toBe(1);
    expect(String(files[0]?.["name"])).toBe("scan.md");
    expect(String(files[0]?.["text"])).toContain("Scanned invoice total 1.250 EUR");
  }, 60_000);

  test("CORTEX_URL selects the daemon without any --daemon flag", async () => {
    const daemon = await startMockDaemon();
    const docsDir = tempDir("cortex-env-url-docs-");
    writeDocuments(docsDir, 1);

    const result = await runCli(["ingest-dir", docsDir, "--json"], {
      env: baseEnv({ CORTEX_URL: daemon.url, CORTEX_API_KEY: "env-key" }),
    });
    expect(result.exitCode).toBe(0);
    const data = parseJson(result);
    expect(data.mode).toBe("daemon");
    expect(data.daemonUrl).toBe(daemon.url);
    expect(daemon.batches.length).toBe(1);
  }, 60_000);
});

// The CLI never opens SQLite in daemon mode; `openCliContext` here only proves
// the data directory stays untouched by a remote run.
describe("cortex ingest-dir: daemon mode does not open SQLite", () => {
  test("no local database is created for a remote import", async () => {
    const dataDir = tempDir("cortex-remote-no-sqlite-");
    const docsDir = tempDir("cortex-remote-no-sqlite-docs-");
    const daemon = await startMockDaemon();
    writeDocuments(docsDir, 1);

    const result = await runCli(
      ["ingest-dir", docsDir, "--daemon", daemon.url, "--dir", dataDir, "--json"],
      { env: baseEnv() },
    );
    expect(result.exitCode).toBe(0);
    expect(() => readFileSync(join(dataDir, "cortex.db"))).toThrow();
  }, 60_000);
});
