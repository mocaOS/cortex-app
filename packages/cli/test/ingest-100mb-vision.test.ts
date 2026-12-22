/**
 * Slice 2B — the hardened 100 MB ingest API and the `/v1/vision*` surface.
 *
 * Every test drives a real `createCortexHttpServer` over an in-memory engine:
 * no injected router, no mocked handler. The heavy fixtures (21 MB document,
 * 100 MB + 1 byte refusal, a DOCX carrying a real 96×96 PNG, an XLSX, an ERP
 * XML export, a scanned PDF) are built byte-by-byte here so a failure names a
 * product behaviour rather than a missing fixture.
 *
 * The promises pinned in this file:
 *
 * 1. **100 MB per-file cap** — the parsers' single `DEFAULT_MAX_BYTES` applies
 *    to ingest (a 21 MB document is accepted), a `100 MB + 1` file is a `413`,
 *    and `maxIngestFileBytes` lowers the ceiling without a new env var.
 * 2. **Honest refusals** — a plain `.zip`, a legacy OLE2 `.doc` and a scanned
 *    PDF fail their file with `unsupported_format` / `evidence.empty` instead
 *    of indexing `PK` garbage or a `_No extractable text._` placeholder.
 * 3. **No silent loss** — a directory import reports files over the cap as
 *    `failedFiles` + `skippedFiles`, parser warnings reach the receipt, the
 *    evidence metadata and `warningFiles`.
 * 4. **Live observability + abort** — `currentFile`, `processedBytes`,
 *    `elapsedMs` and `etaMs` move while a job runs, and
 *    `POST /v1/ingest/abort` cancels a running job (`status: "cancelled"`).
 * 5. **Opt-in content dedupe** — `dedupeByContent: true` collapses
 *    `foo (1).md` onto `foo.md` (`duplicateOf`), the default keeps both.
 * 6. **`/health`** advertises the ingest caps, `capabilities.docling` and
 *    `capabilities.vision` with zero SQL (`health-perf` stays green).
 * 7. **Vision end-to-end over HTTP** — ingest auto-registers a DOCX's embedded
 *    PNG, `POST /v1/vision` plans (dry run) and runs, `GET /v1/vision/status`
 *    reports progress + coverage, a second run makes 0 provider calls, a
 *    text-only model flips `/health` to `off`/`vision_unavailable`, and
 *    deleting the parent document scrubs the derived image evidence.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deflateSync } from "node:zlib";

import {
  CortexEngine,
  DEFAULT_PRIVATE_SCOPE_ID,
  generateKeypair,
} from "@mocaos/cortex-core";
import type { VisionLlmClient } from "@mocaos/cortex-worker";

import {
  createCortexHttpServer,
  type CortexHttpOptions,
  type CortexHttpServer,
} from "../src/index.ts";
import { CortexHttpClient } from "../../sdk/src/index.ts";

type Json = Record<string, any>;

// ---------------------------------------------------------------------------
// Lifecycle
// ---------------------------------------------------------------------------

const dirs: string[] = [];
const engines: CortexEngine[] = [];
const servers: CortexHttpServer[] = [];

const originalDoclingUrl = process.env.DOCLING_SERVICE_URL;
const originalOcrModel = process.env.CORTEX_OCR_MODEL;
const originalOcrBaseUrl = process.env.CORTEX_OCR_BASE_URL;

beforeEach(() => {
  delete process.env.DOCLING_SERVICE_URL;
  delete process.env.CORTEX_OCR_MODEL;
  delete process.env.CORTEX_OCR_BASE_URL;
});

afterEach(async () => {
  if (originalDoclingUrl !== undefined) process.env.DOCLING_SERVICE_URL = originalDoclingUrl;
  else delete process.env.DOCLING_SERVICE_URL;
  if (originalOcrModel !== undefined) process.env.CORTEX_OCR_MODEL = originalOcrModel;
  else delete process.env.CORTEX_OCR_MODEL;
  if (originalOcrBaseUrl !== undefined) process.env.CORTEX_OCR_BASE_URL = originalOcrBaseUrl;
  else delete process.env.CORTEX_OCR_BASE_URL;
  for (const server of servers.splice(0)) {
    server.server.closeAllConnections?.();
    await server.close().catch(() => undefined);
  }
  for (const engine of engines.splice(0)) {
    try {
      engine.close();
    } catch {
      /* already closed */
    }
  }
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempDir(prefix = "cortex-ingest-100mb-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

interface Runtime {
  engine: CortexEngine;
  server: CortexHttpServer;
  url: string;
}

async function startServer(options: CortexHttpOptions = {}): Promise<Runtime> {
  const engine = new CortexEngine();
  engines.push(engine);
  const signer = generateKeypair("human:ingest-100mb-test", "human");
  engine.registerPrincipal(signer);
  const server = createCortexHttpServer(engine, signer, {
    port: 0,
    host: "127.0.0.1",
    defaultScopeId: DEFAULT_PRIVATE_SCOPE_ID,
    ...options,
  });
  servers.push(server);
  const info = await server.listen(0, "127.0.0.1");
  return { engine, server, url: info.url };
}

async function call(
  base: string,
  method: string,
  path: string,
  body?: unknown,
): Promise<{ status: number; json: Json }> {
  const response = await fetch(`${base}${path}`, {
    method,
    headers: { "content-type": "application/json" },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const text = await response.text();
  return { status: response.status, json: (text ? JSON.parse(text) : {}) as Json };
}

async function waitForJob(base: string, jobId: string, timeoutMs = 180_000): Promise<Json> {
  const deadline = Date.now() + timeoutMs;
  let last: Json = {};
  while (Date.now() < deadline) {
    const status = await call(
      base,
      "GET",
      `/v1/ingest/status?jobId=${encodeURIComponent(jobId)}`,
    );
    last = status.json;
    if (["completed", "failed", "cancelled"].includes(String(last.status))) return last;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(`ingest job ${jobId} did not settle: ${JSON.stringify(last)}`);
}

async function uploadForm(
  base: string,
  files: Array<{ name: string; bytes: Uint8Array; type?: string }>,
  fields: Record<string, string> = {},
): Promise<{ status: number; json: Json }> {
  const form = new FormData();
  for (const file of files) {
    form.append(
      "files",
      new File([file.bytes], file.name, { type: file.type ?? "application/octet-stream" }),
    );
  }
  for (const [key, value] of Object.entries(fields)) form.append(key, value);
  const response = await fetch(`${base}/v1/ingest/batch`, { method: "POST", body: form });
  const text = await response.text();
  return { status: response.status, json: (text ? JSON.parse(text) : {}) as Json };
}

const text = (value: string): Uint8Array => new TextEncoder().encode(value);

// ---------------------------------------------------------------------------
// Byte-built fixtures (PNG, ZIP/DOCX/XLSX, PDF)
// ---------------------------------------------------------------------------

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

function crc32(input: Uint8Array): number {
  let crc = 0xffffffff;
  for (const byte of input) {
    crc = ((CRC_TABLE[(crc ^ byte) & 0xff] as number) ^ (crc >>> 8)) >>> 0;
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function concat(...parts: Array<Uint8Array | number[]>): Uint8Array {
  const chunks = parts.map((part) => (part instanceof Uint8Array ? part : Uint8Array.from(part)));
  const total = chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

function u16le(value: number): number[] {
  return [value & 0xff, (value >>> 8) & 0xff];
}

function u32le(value: number): number[] {
  return [value & 0xff, (value >>> 8) & 0xff, (value >>> 16) & 0xff, (value >>> 24) & 0xff];
}

function u32be(value: number): number[] {
  return [(value >>> 24) & 0xff, (value >>> 16) & 0xff, (value >>> 8) & 0xff, value & 0xff];
}

function noise(length: number, seed: number): Uint8Array {
  const out = new Uint8Array(length);
  let state = (seed >>> 0) || 1;
  for (let index = 0; index < length; index += 1) {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    out[index] = state >>> 24;
  }
  return out;
}

function pngChunk(type: string, data: Uint8Array): Uint8Array {
  const typeBytes = text(type);
  const crcInput = concat(typeBytes, data);
  return concat(
    Uint8Array.from(u32be(data.byteLength)),
    crcInput,
    Uint8Array.from(u32be(crc32(crcInput))),
  );
}

/**
 * A structurally valid RGBA PNG with noise pixels (so it clears the 4 KiB
 * `minBytes` floor) and an `eXIf` chunk that L1.5 must strip before hashing.
 */
function buildPng(width: number, height: number): Uint8Array {
  const ihdr = concat(
    Uint8Array.from(u32be(width)),
    Uint8Array.from(u32be(height)),
    [8, 6, 0, 0, 0],
  );
  const stride = width * 4 + 1;
  const raw = new Uint8Array(stride * height);
  const pixels = noise(width * height * 4, width * 31 + height);
  for (let row = 0; row < height; row += 1) {
    raw[row * stride] = 0;
    raw.set(pixels.subarray(row * width * 4, (row + 1) * width * 4), row * stride + 1);
  }
  return concat(
    Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk("IHDR", ihdr),
    pngChunk("sRGB", Uint8Array.from([0])),
    pngChunk("eXIf", text("GPSLatitude=52.5163;GPSLongitude=13.3777")),
    pngChunk("tEXt", text("Comment\0Photo of the Zephyrquartz rack")),
    pngChunk("IDAT", new Uint8Array(deflateSync(raw))),
    pngChunk("IEND", new Uint8Array(0)),
  );
}

interface ZipEntry {
  name: string;
  data: Uint8Array;
}

/** Store-only ZIP (the reader in `office.ts` handles method 0). */
function buildZip(entries: ZipEntry[]): Uint8Array {
  const local: Uint8Array[] = [];
  const central: Uint8Array[] = [];
  let offset = 0;
  for (const entry of entries) {
    const nameBytes = text(entry.name);
    const crc = crc32(entry.data);
    const header = concat(
      Uint8Array.from(u32le(0x04034b50)),
      Uint8Array.from(u16le(20)),
      Uint8Array.from(u16le(0)),
      Uint8Array.from(u16le(0)),
      Uint8Array.from(u16le(0)),
      Uint8Array.from(u16le(0)),
      Uint8Array.from(u32le(crc)),
      Uint8Array.from(u32le(entry.data.byteLength)),
      Uint8Array.from(u32le(entry.data.byteLength)),
      Uint8Array.from(u16le(nameBytes.byteLength)),
      Uint8Array.from(u16le(0)),
      nameBytes,
      entry.data,
    );
    local.push(header);
    central.push(
      concat(
        Uint8Array.from(u32le(0x02014b50)),
        Uint8Array.from(u16le(20)),
        Uint8Array.from(u16le(20)),
        Uint8Array.from(u16le(0)),
        Uint8Array.from(u16le(0)),
        Uint8Array.from(u16le(0)),
        Uint8Array.from(u16le(0)),
        Uint8Array.from(u32le(crc)),
        Uint8Array.from(u32le(entry.data.byteLength)),
        Uint8Array.from(u32le(entry.data.byteLength)),
        Uint8Array.from(u16le(nameBytes.byteLength)),
        Uint8Array.from(u16le(0)),
        Uint8Array.from(u16le(0)),
        Uint8Array.from(u16le(0)),
        Uint8Array.from(u16le(0)),
        Uint8Array.from(u32le(0)),
        Uint8Array.from(u32le(offset)),
        nameBytes,
      ),
    );
    offset += header.byteLength;
  }
  const directory = concat(...central);
  return concat(
    ...local,
    directory,
    concat(
      Uint8Array.from(u32le(0x06054b50)),
      Uint8Array.from(u16le(0)),
      Uint8Array.from(u16le(0)),
      Uint8Array.from(u16le(entries.length)),
      Uint8Array.from(u16le(entries.length)),
      Uint8Array.from(u32le(directory.byteLength)),
      Uint8Array.from(u32le(offset)),
      Uint8Array.from(u16le(0)),
    ),
  );
}

/** A DOCX with one paragraph of prose and one embedded 96×96 PNG. */
function buildDocxWithImage(body: string): { docx: Uint8Array; png: Uint8Array } {
  const png = buildPng(96, 96);
  const docx = buildZip([
    {
      name: "word/document.xml",
      data: text(
        `<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>` +
          `<w:p><w:r><w:t>${body}</w:t></w:r></w:p>` +
          `</w:body></w:document>`,
      ),
    },
    { name: "word/media/image1.png", data: png },
  ]);
  return { docx, png };
}

/** A minimal XLSX workbook with one inline-string sheet. */
function buildXlsx(): Uint8Array {
  const header = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>`;
  const rows =
    `<row r="1"><c r="A1" t="inlineStr"><is><t>Monat</t></is></c><c r="B1" t="inlineStr"><is><t>Umsatz</t></is></c></row>` +
    `<row r="2"><c r="A2" t="inlineStr"><is><t>Quarzmonat</t></is></c><c r="B2"><v>4242</v></c></row>`;
  return buildZip([
    {
      name: "xl/workbook.xml",
      data: text(
        `${header}<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Umsatz" sheetId="1" r:id="rId1"/></sheets></workbook>`,
      ),
    },
    {
      name: "xl/_rels/workbook.xml.rels",
      data: text(
        `${header}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/></Relationships>`,
      ),
    },
    {
      name: "xl/worksheets/sheet1.xml",
      data: text(
        `${header}<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>${rows}</sheetData></worksheet>`,
      ),
    },
  ]);
}

/** A one-page PDF with no text objects: the "scanned document" case. */
function buildScannedPdf(): Uint8Array {
  return text(
    "%PDF-1.4\n1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n" +
      "2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n" +
      "3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] >>\nendobj\n" +
      "trailer\n<< /Root 1 0 R /Size 4 >>\n%%EOF\n",
  );
}

// ---------------------------------------------------------------------------
// 1. The 100 MB per-file cap
// ---------------------------------------------------------------------------

describe("100 MB per-file cap", () => {
  test(
    "accepts a 21 MB document under the default cap and completes the job",
    async () => {
      const runtime = await startServer();
      // ~21 MB of real UTF-8 prose: over the historical 20 MB cap, under 100 MB.
      // Every paragraph is unique, so the chunker really produces thousands of
      // distinct chunks instead of collapsing identical text into one record.
      const paragraphs: string[] = ["# Zephyrquartz 21 MB runbook"];
      let total = paragraphs[0]!.length;
      for (let index = 0; total < 21_000_000; index += 1) {
        const paragraph =
          `Absatz ${index}: ` +
          `Zephyrquartz failover runbook entry ${index} with a measured recovery time. `.repeat(30);
        paragraphs.push(paragraph);
        total += paragraph.length + 2;
      }
      const bytes = text(paragraphs.join("\n\n"));
      expect(bytes.byteLength).toBeGreaterThan(20_000_000);
      expect(bytes.byteLength).toBeLessThan(100_000_000);

      const accepted = await uploadForm(runtime.url, [
        { name: "runbook-21mb.md", bytes, type: "text/markdown" },
      ]);
      expect(accepted.status).toBe(202);
      expect(accepted.json.accepted).toBe(1);
      expect(accepted.json.bytes).toBe(bytes.byteLength);

      const job = await waitForJob(runtime.url, String(accepted.json.jobId));
      expect(job.status).toBe("completed");
      expect(job.failedFiles).toBe(0);
      expect(job.evidenceCount).toBeGreaterThan(100);
      // The observability fields settle on the full byte count, not a partial.
      expect(job.processedBytes).toBe(bytes.byteLength);
      expect(job.elapsedMs).toBeGreaterThanOrEqual(0);
      expect(job.currentFile).toBeUndefined();
    },
    240_000,
  );

  test(
    "rejects a 100 MB + 1 byte file with 413 payload_too_large",
    async () => {
      const runtime = await startServer();
      const oversized = "y".repeat(100_000_001);
      const response = await fetch(`${runtime.url}/v1/ingest/batch`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ files: [{ name: "huge.txt", text: oversized }] }),
      });
      expect(response.status).toBe(413);
      const payload = (await response.json()) as Json;
      expect(payload.code).toBe("payload_too_large");
      expect(String(payload.error)).toContain("100000000 byte per-file cap");
    },
    180_000,
  );

  test("a custom maxIngestFileBytes lowers the cap (0 new env vars)", async () => {
    const runtime = await startServer({ maxIngestFileBytes: 1_024 });
    const health = await call(runtime.url, "GET", "/health");
    expect((health.json.ingest as Json).maxFileBytes).toBe(1_024);

    const response = await uploadForm(runtime.url, [
      { name: "two-kib.md", bytes: text("z".repeat(2_048)), type: "text/markdown" },
    ]);
    expect(response.status).toBe(413);
    expect(response.json.code).toBe("payload_too_large");
    expect(String(response.json.error)).toContain("1024 byte per-file cap");

    // A file under the lowered cap is still accepted.
    const accepted = await uploadForm(runtime.url, [
      { name: "small.md", bytes: text("# Smalldoc\n\nSmall is fine."), type: "text/markdown" },
    ]);
    expect(accepted.status).toBe(202);
    const job = await waitForJob(runtime.url, String(accepted.json.jobId));
    expect(job.status).toBe("completed");
    expect(job.evidenceCount).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// 2. XLSX & XML round-trip
// ---------------------------------------------------------------------------

describe("structured ingest round-trip", () => {
  test("an XLSX workbook and an ERP XML export are both recallable", async () => {
    const runtime = await startServer();
    const xml = text(
      `<?xml version="1.0" encoding="UTF-8"?><erp><order id="ORD-7781" customer="Zephyrquartz AG" total="4242">` +
        `<line sku="QZ-1" qty="2">Quarzstativ</line></order></erp>`,
    );
    const accepted = await uploadForm(runtime.url, [
      { name: "umsatz.xlsx", bytes: buildXlsx(), type: "application/vnd.ms-excel" },
      { name: "orders.xml", bytes: xml, type: "application/xml" },
    ]);
    expect(accepted.status).toBe(202);
    const job = await waitForJob(runtime.url, String(accepted.json.jobId));
    expect(job.status).toBe("completed");
    expect(job.failedFiles).toBe(0);
    expect(job.evidenceCount).toBeGreaterThanOrEqual(2);

    const sheet = await call(runtime.url, "POST", "/v1/recall", {
      scope: DEFAULT_PRIVATE_SCOPE_ID,
      query: "Quarzmonat Umsatz 4242",
      k: 5,
    });
    expect(
      (sheet.json.items as Json[]).some((item) => String(item.content).includes("Quarzmonat")),
    ).toBe(true);

    const erp = await call(runtime.url, "POST", "/v1/recall", {
      scope: DEFAULT_PRIVATE_SCOPE_ID,
      query: "ORD-7781 Zephyrquartz AG Quarzstativ",
      k: 5,
    });
    const erpText = (erp.json.items as Json[]).map((item) => String(item.content)).join("\n");
    expect(erpText).toContain("ORD-7781");
    expect(erpText).toContain("Zephyrquartz AG");
  });
});

// ---------------------------------------------------------------------------
// 3. Honest refusals
// ---------------------------------------------------------------------------

describe("unknown binary and scanned-document refusals", () => {
  test("a plain .zip and a legacy OLE2 .doc fail as unsupported_format", async () => {
    const runtime = await startServer();
    const plainZip = buildZip([{ name: "notes.txt", data: text("inside the zip") }]);
    const ole2 = concat(
      Uint8Array.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]),
      noise(4_096, 11),
    );
    const accepted = await uploadForm(runtime.url, [
      { name: "archive.zip", bytes: plainZip, type: "application/zip" },
      { name: "legacy.doc", bytes: ole2, type: "application/msword" },
      { name: "fine.md", bytes: text("# Fine\n\nFinedoc survives."), type: "text/markdown" },
    ]);
    expect(accepted.status).toBe(202);
    const job = await waitForJob(runtime.url, String(accepted.json.jobId));
    expect(job.status).toBe("completed");
    expect(job.failedFiles).toBe(2);
    expect(job.evidenceCount).toBe(1);
    const codes = (job.errors as Json[]).map((entry) => entry.code);
    expect(codes.filter((code) => code === "unsupported_format")).toHaveLength(2);

    // No `PK\x03\x04` garbage reached the graph.
    const recalled = await call(runtime.url, "POST", "/v1/recall", {
      scope: DEFAULT_PRIVATE_SCOPE_ID,
      query: "Finedoc survives",
      k: 5,
    });
    const contents = (recalled.json.items as Json[]).map((item) => String(item.content));
    for (const content of contents) {
      expect(content).not.toContain("PK");
    }
    expect(contents.some((content) => content.includes("Finedoc"))).toBe(true);
  });

  test("a scanned PDF fails honestly instead of indexing a placeholder", async () => {
    const runtime = await startServer({ allowLocalOcr: false });
    const accepted = await uploadForm(runtime.url, [
      { name: "scan.pdf", bytes: buildScannedPdf(), type: "application/pdf" },
    ]);
    expect(accepted.status).toBe(202);
    const job = await waitForJob(runtime.url, String(accepted.json.jobId));
    expect(job.status).toBe("completed");
    expect(job.failedFiles).toBe(1);
    expect(job.evidenceCount).toBe(0);
    // The parser types the failure instead of a bare `evidence.empty`, so an
    // operator (and the CLI's `failures[]`) can tell a scanned page from a crash.
    const failure = (job.errors as Json[])[0];
    expect(failure?.code).toBe("pdf.no_extractable_text");
    expect(String(failure?.message)).toContain("scan.pdf");

    const recalled = await call(runtime.url, "POST", "/v1/recall", {
      scope: DEFAULT_PRIVATE_SCOPE_ID,
      query: "No extractable text",
      k: 5,
    });
    expect(recalled.json.items as Json[]).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// 4. Warnings, live observability, directory skips and abort
// ---------------------------------------------------------------------------

describe("warnings and observability", () => {
  test("parser warnings reach the receipt, the metadata and warningFiles", async () => {
    const runtime = await startServer();
    const accepted = await uploadForm(runtime.url, [
      { name: "broken.json", bytes: text('{"a": "truncated"'), type: "application/json" },
      { name: "fine.md", bytes: text("# Fineline\n\nFineline is clean."), type: "text/markdown" },
    ]);
    expect(accepted.status).toBe(202);
    const job = await waitForJob(runtime.url, String(accepted.json.jobId));
    expect(job.status).toBe("completed");
    expect(job.warningFiles).toBe(1);

    const receipt = (job.items as Json[]).find((item) => item.filename === "broken.json");
    expect(Array.isArray(receipt?.warnings)).toBe(true);
    expect(String(receipt?.warnings?.[0])).toContain("Invalid JSON");

    const evidenceId = String(receipt?.evidenceIds?.[0]);
    expect(evidenceId.length).toBeGreaterThan(0);
    const record = await call(runtime.url, "GET", `/v1/evidence/${evidenceId}`);
    const metadata = record.json.evidence?.metadata as Json;
    expect(Array.isArray(metadata.warnings)).toBe(true);
    expect(String(metadata.warnings[0])).toContain("Invalid JSON");
  });

  test(
    "a running job reports currentFile, processedBytes, elapsedMs and etaMs",
    async () => {
      const runtime = await startServer();
      const paragraphs: string[] = ["# Bigdoc"];
      for (let index = 0; index < 3_000; index += 1) {
        paragraphs.push(
          `Bigline ${index}: ` + "Bigline throughput marker with unique tail. ".repeat(30),
        );
      }
      const big = text(paragraphs.join("\n\n"));
      expect(big.byteLength).toBeGreaterThan(2_000_000);
      const files = [{ name: "big.md", bytes: big, type: "text/markdown" }];
      for (let index = 0; index < 60; index += 1) {
        files.push({
          name: `small-${index}.md`,
          bytes: text(`# Small ${index}\n\nSmallmarker ${index}.`),
          type: "text/markdown",
        });
      }
      const accepted = await uploadForm(runtime.url, files);
      expect(accepted.status).toBe(202);
      const jobId = String(accepted.json.jobId);

      // The 21 MB first file keeps the job in `running` long enough to observe
      // real movement instead of a fabricated snapshot.
      let running: Json | undefined;
      const deadline = Date.now() + 60_000;
      while (Date.now() < deadline) {
        const status = await call(
          runtime.url,
          "GET",
          `/v1/ingest/status?jobId=${encodeURIComponent(jobId)}`,
        );
        if (status.json.status === "running") {
          running = status.json;
          break;
        }
        if (["completed", "failed", "cancelled"].includes(String(status.json.status))) break;
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      expect(running).toBeDefined();
      expect(typeof running?.currentFile).toBe("string");
      expect(
        files.some((file) => file.name === String(running?.currentFile)),
      ).toBe(true);
      expect(Number(running?.processedBytes ?? 0)).toBeGreaterThan(0);
      expect(Number(running?.elapsedMs ?? 0)).toBeGreaterThanOrEqual(0);
      if (running?.etaMs !== undefined) expect(Number(running.etaMs)).toBeGreaterThan(0);

      const settled = await waitForJob(runtime.url, jobId);
      expect(settled.status).toBe("completed");
      expect(settled.processedFiles).toBe(61);
      expect(settled.processedBytes).toBe(
        big.byteLength + files.slice(1).reduce((sum, file) => sum + file.bytes.byteLength, 0),
      );
      expect(settled.etaMs).toBeUndefined();
    },
    180_000,
  );

  test("a directory import reports files over the cap instead of dropping them", async () => {
    const root = tempDir("cortex-ingest-oversize-");
    writeFileSync(join(root, "good.md"), "# Good\n\nGoodfile body.", "utf8");
    // Sparse on disk: 100 MB + 1 without writing 100 MB.
    writeFileSync(join(root, "too-big.md"), "");
    truncateSync(join(root, "too-big.md"), 100_000_001);

    const runtime = await startServer({ ingestDirs: [root] });
    const accepted = await call(runtime.url, "POST", "/v1/ingest/dir", { path: root });
    expect(accepted.status).toBe(202);
    expect(accepted.json.accepted).toBe(1);
    expect(accepted.json.skipped).toBe(1);
    expect(accepted.json.skippedFiles).toEqual(["too-big.md"]);

    const job = await waitForJob(runtime.url, String(accepted.json.jobId));
    expect(job.status).toBe("completed");
    expect(job.totalFiles).toBe(2);
    expect(job.processedFiles).toBe(2);
    // The operator must never read "0 failed" while a file was dropped.
    expect(job.failedFiles).toBe(1);
    expect(job.skippedFiles).toBe(1);
    expect(job.evidenceCount).toBe(1);
    const error = (job.errors as Json[])[0];
    expect(error?.filename).toBe("too-big.md");
    expect(String(error?.message)).toContain("exceeds the 100000000 byte per-file cap");
    expect(error?.code).toBe("payload_too_large");

    // A directory whose every file is oversized still accepts cleanly and
    // completes with an honest all-failed report instead of throwing.
    const onlyOversized = tempDir("cortex-ingest-all-oversize-");
    writeFileSync(join(onlyOversized, "huge.md"), "");
    truncateSync(join(onlyOversized, "huge.md"), 100_000_001);
    const runtimeAll = await startServer({ ingestDirs: [onlyOversized] });
    const all = await call(runtimeAll.url, "POST", "/v1/ingest/dir", {
      path: onlyOversized,
    });
    expect(all.status).toBe(202);
    expect(all.json.accepted).toBe(0);
    const allJob = await waitForJob(runtimeAll.url, String(all.json.jobId));
    expect(allJob.status).toBe("completed");
    expect(allJob.failedFiles).toBe(1);
    expect(allJob.skippedFiles).toBe(1);
    expect(allJob.evidenceCount).toBe(0);
  });

  test("a batch-write failure fails the whole job loudly (never buries it in one file)", async () => {
    const runtime = await startServer();
    // Fail the commit of the *batch*, exactly where a swallowed error would
    // blame a single file after its neighbours' chunks were spliced out.
    (runtime.engine as unknown as { recordEvidenceBatch: unknown }).recordEvidenceBatch =
      async () => {
        throw new Error("batch write exploded");
      };
    const accepted = await uploadForm(runtime.url, [
      { name: "one.md", bytes: text("# One\n\nOnedoc body."), type: "text/markdown" },
      { name: "two.md", bytes: text("# Two\n\nTwodoc body."), type: "text/markdown" },
    ]);
    expect(accepted.status).toBe(202);
    const job = await waitForJob(runtime.url, String(accepted.json.jobId));
    expect(job.status).toBe("failed");
    const errors = job.errors as Json[];
    expect(String(errors[0]?.message)).toContain("batch write exploded");
    // A settled job never carries a leftover estimate.
    expect(job.etaMs).toBeUndefined();
  });

  test("a vision-store failure never fails the text ingest it decorates", async () => {
    const runtime = await startServer();
    (runtime.engine.visionStore as unknown as { registerImage: unknown }).registerImage = () => {
      throw new Error("vision store down");
    };
    const { docx } = buildDocxWithImage("Vision store host");
    const accepted = await uploadForm(runtime.url, [
      {
        name: "host.docx",
        bytes: docx,
        type: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
      },
      { name: "plain.md", bytes: text("# Plain\n\nPlainbody survives."), type: "text/markdown" },
    ]);
    expect(accepted.status).toBe(202);
    const job = await waitForJob(runtime.url, String(accepted.json.jobId));
    expect(job.status).toBe("completed");
    expect(job.failedFiles).toBe(0);
    expect(job.evidenceCount).toBe(2);
  });

  test("the file-count bound applies to oversized entries too", async () => {
    const root = tempDir("cortex-ingest-many-oversize-");
    // 10,001 sparse files, every one over the cap: the walk must refuse on the
    // count instead of walking (and holding) an unbounded tree.
    for (let index = 0; index < 10_001; index += 1) {
      const path = join(root, `big-${index}.md`);
      writeFileSync(path, "");
      truncateSync(path, 100_000_001);
    }
    const runtime = await startServer({ ingestDirs: [root] });
    const rejected = await call(runtime.url, "POST", "/v1/ingest/dir", { path: root });
    expect(rejected.status).toBe(413);
    expect(rejected.json.code).toBe("payload_too_large");
    expect(String(rejected.json.error)).toContain("at most 10000 files");
  }, 180_000);

  test(
    "POST /v1/ingest/abort cancels a running job and reports cancelled",
    async () => {
      const root = tempDir("cortex-ingest-abort-");
      const body = `# Abortdoc\n\n${"Abortline marker. ".repeat(1_200)}`;
      for (let index = 0; index < 600; index += 1) {
        writeFileSync(join(root, `doc-${index}.md`), `${body} ${index}`, "utf8");
      }
      const runtime = await startServer({ ingestDirs: [root] });
      const accepted = await call(runtime.url, "POST", "/v1/ingest/dir", { path: root });
      expect(accepted.status).toBe(202);
      const jobId = String(accepted.json.jobId);

      const aborted = await call(runtime.url, "POST", "/v1/ingest/abort", { jobId });
      expect(aborted.status).toBe(200);
      expect(aborted.json.success).toBe(true);
      expect(aborted.json.aborted).toBe(true);
      expect(aborted.json.status).toBe("cancelled");

      const settled = await waitForJob(runtime.url, jobId);
      expect(settled.status).toBe("cancelled");
      expect(settled.processedFiles).toBeLessThan(600);

      // Idempotent: aborting a settled job is a no-op, never an error.
      const again = await call(runtime.url, "POST", "/v1/ingest/abort", { jobId });
      expect(again.status).toBe(200);
      expect(again.json.aborted).toBe(false);
      expect(again.json.status).toBe("cancelled");

      // Scope-scoped abort with nothing in flight is honest too. A fresh scope
      // keeps this assertion independent of sibling jobs in `scope:private`.
      const created = await call(runtime.url, "POST", "/v1/scopes", {
        name: "Abort Idle",
        kind: "team",
      });
      const idleScope = String(created.json.scope?.id ?? created.json.scopeId);
      const idle = await call(runtime.url, "POST", "/v1/ingest/abort", {
        scopeId: idleScope,
      });
      expect(idle.status).toBe(200);
      expect(idle.json.aborted).toBe(false);
      expect(idle.json.message).toBe("nothing in flight");
    },
    180_000,
  );
});

// ---------------------------------------------------------------------------
// 5. Opt-in content dedupe
// ---------------------------------------------------------------------------

describe("dedupeByContent", () => {
  const sharedBody = "# Zephyrdedupe\n\nZephyrdedupe identical body marker.";

  test("skips foo (1).md when foo.md already carries the same body", async () => {
    const runtime = await startServer();
    const accepted = await uploadForm(
      runtime.url,
      [
        { name: "foo.md", bytes: text(sharedBody), type: "text/markdown" },
        { name: "foo (1).md", bytes: text(sharedBody), type: "text/markdown" },
      ],
      { dedupeByContent: "true" },
    );
    expect(accepted.status).toBe(202);
    const job = await waitForJob(runtime.url, String(accepted.json.jobId));
    expect(job.status).toBe("completed");
    expect(job.evidenceCount).toBe(1);
    expect(job.duplicateFiles).toBe(1);
    const duplicate = (job.items as Json[]).find((item) => item.filename === "foo (1).md");
    expect(duplicate?.duplicateOf).toBe("upload://foo.md");
    expect(duplicate?.evidenceIds).toEqual([]);
  });

  test("the default keeps both files as distinct provenance roots", async () => {
    const runtime = await startServer();
    const accepted = await uploadForm(runtime.url, [
      { name: "bar.md", bytes: text(sharedBody), type: "text/markdown" },
      { name: "qux.md", bytes: text(sharedBody), type: "text/markdown" },
    ]);
    expect(accepted.status).toBe(202);
    const job = await waitForJob(runtime.url, String(accepted.json.jobId));
    expect(job.status).toBe("completed");
    expect(job.evidenceCount).toBe(2);
    const receipts = job.items as Json[];
    expect(receipts.every((item) => item.duplicateOf === undefined)).toBe(true);
    expect(receipts.map((item) => item.sourceUri).sort()).toEqual([
      "upload://bar.md",
      "upload://qux.md",
    ]);
  });

  test("a later batch recognises an already-active document's body", async () => {
    const runtime = await startServer();
    const first = await uploadForm(
      runtime.url,
      [{ name: "baz.md", bytes: text(sharedBody), type: "text/markdown" }],
      { dedupeByContent: "true" },
    );
    expect(first.status).toBe(202);
    expect((await waitForJob(runtime.url, String(first.json.jobId))).status).toBe("completed");

    const second = await uploadForm(
      runtime.url,
      [{ name: "baz-copy.md", bytes: text(sharedBody), type: "text/markdown" }],
      { dedupeByContent: "true" },
    );
    expect(second.status).toBe(202);
    const job = await waitForJob(runtime.url, String(second.json.jobId));
    expect(job.status).toBe("completed");
    expect(job.evidenceCount).toBe(0);
    expect(job.duplicateFiles).toBe(1);
    expect((job.items as Json[])[0]?.duplicateOf).toBe("upload://baz.md");
  });
});

// ---------------------------------------------------------------------------
// 6. /health additions
// ---------------------------------------------------------------------------

describe("/health ingest, docling and vision", () => {
  test("advertises the ingest caps and the additive role blocks", async () => {
    const runtime = await startServer();
    const health = await call(runtime.url, "GET", "/health");
    expect(health.status).toBe(200);
    expect(health.json.ingest).toEqual({
      maxFileBytes: 100_000_000,
      maxImageBytes: 10 * 1024 * 1024,
      maxBatchBytes: 250 * 1024 * 1024,
      maxFiles: 2_000,
    });
    const capabilities = health.json.capabilities as Json;
    expect(capabilities.docling).toEqual({ configured: false });
    expect(capabilities.vision).toEqual({
      active: false,
      mode: "off",
      model: null,
      concurrency: 0,
      reason: "vision_unconfigured",
    });
  });

  test("a dedicated vision role is advertised without leaking its endpoint", async () => {
    const fake = fakeVisionClient("dedicated-vision");
    const runtime = await startServer({
      builderLlm: {
        baseUrl: "http://127.0.0.1:9/v1",
        model: "builder-role",
        endpointLabel: "http://127.0.0.1:9",
      },
      vision: { model: "dedicated-vision", baseUrl: "http://127.0.0.1:10/v1" },
      visionClient: fake.client,
    });
    const health = await call(runtime.url, "GET", "/health");
    const capabilities = health.json.capabilities as Json;
    expect(capabilities.vision).toEqual({
      active: true,
      mode: "dedicated",
      model: "dedicated-vision",
      concurrency: 4,
      reason: null,
    });
    expect(capabilities.llmIngestion).toMatchObject({ active: true, model: "builder-role" });
    // Never a URL, key or key path in the vision block.
    expect(JSON.stringify(capabilities.vision)).not.toContain("127.0.0.1");

    // The dedicated model is the one the run would call, not the builder role.
    const plan = await call(runtime.url, "POST", "/v1/vision", {
      scopeId: DEFAULT_PRIVATE_SCOPE_ID,
      dryRun: true,
    });
    expect(plan.status).toBe(200);
    expect(plan.json.model).toBe("dedicated-vision");
  });

  test("an unconfigured vision role answers 503 on POST /v1/vision", async () => {
    const runtime = await startServer();
    const response = await call(runtime.url, "POST", "/v1/vision", {});
    expect(response.status).toBe(503);
    expect(response.json.code).toBe("vision_unconfigured");
  });
});

// ---------------------------------------------------------------------------
// 7. Vision end-to-end over HTTP
// ---------------------------------------------------------------------------

interface FakeVision {
  client: VisionLlmClient;
  calls: () => number;
}

/** A caption client that never touches a socket and counts paid calls. */
function fakeVisionClient(model = "fallback-vision-model"): FakeVision {
  let calls = 0;
  return {
    calls: () => calls,
    client: {
      model,
      endpointLabel: "mock://vision",
      async captionImage(image: { mimeType: string }) {
        calls += 1;
        return {
          payload: {
            title: "Zephyrquartz rack diagram",
            visible_text: "Captioniumbridge row 4",
            description:
              "The diagram shows the Captioniumbridge failover path through two regions.",
            entities: [
              { name: "Captioniumbridge", type: "system" },
              { name: "Zephyrquartz", type: "system" },
            ],
            relations: [
              { from: "Captioniumbridge", type: "replicates_to", to: "Zephyrquartz" },
            ],
            confidence: 0.92,
          },
          usage: { inputTokens: 120, outputTokens: 48 },
        } as const;
      },
    },
  };
}

/** A probe endpoint that states the model takes images. */
function capableVisionFetch(model: string): typeof fetch {
  return (async (input: string | URL | Request) => {
    const url = String(input);
    if (url.endsWith("/models")) {
      return new Response(
        JSON.stringify({
          data: [{ id: model, capabilities: { supportsVision: true } }],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  }) as typeof fetch;
}

/** A probe endpoint that states the model is text-only. */
function textOnlyVisionFetch(): typeof fetch {
  return (async (input: string | URL | Request) => {
    const url = String(input);
    if (url.endsWith("/models")) {
      return new Response(
        JSON.stringify({ data: [{ id: "text-only-builder", capabilities: { supportsVision: false } }] }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    return new Response(
      JSON.stringify({
        error: { message: "This model does not support image input; it is text-only" },
      }),
      { status: 400, headers: { "content-type": "application/json" } },
    );
  }) as typeof fetch;
}

async function waitForVisionJob(
  base: string,
  jobId: string,
  timeoutMs = 60_000,
): Promise<Json> {
  const deadline = Date.now() + timeoutMs;
  let last: Json = {};
  while (Date.now() < deadline) {
    const status = await call(
      base,
      "GET",
      `/v1/vision/status?jobId=${encodeURIComponent(jobId)}`,
    );
    last = status.json;
    if (["completed", "failed", "cancelled"].includes(String(last.status))) return last;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(`vision job ${jobId} did not settle: ${JSON.stringify(last)}`);
}

describe("vision end-to-end", () => {
  test(
    "fallback mode: ingest registers the DOCX image, dry run plans, the run captions and cascade deletes",
    async () => {
      const fake = fakeVisionClient("fallback-vision-model");
      const runtime = await startServer({
        builderLlm: {
          baseUrl: "http://127.0.0.1:9/v1",
          model: "fallback-vision-model",
          endpointLabel: "http://127.0.0.1:9",
        },
        visionClient: fake.client,
        visionFetchImpl: capableVisionFetch("fallback-vision-model"),
      });

      const health = await call(runtime.url, "GET", "/health");
      expect((health.json.capabilities as Json).vision).toEqual({
        active: true,
        mode: "fallback",
        model: "fallback-vision-model",
        concurrency: 4,
        reason: null,
      });

      // 1. Ingest: the text is committed AND the embedded PNG is registered.
      const { docx } = buildDocxWithImage("Zephyrquartz rack overview");
      const accepted = await uploadForm(runtime.url, [
        { name: "diagram.docx", bytes: docx, type: "application/vnd.openxmlformats-officedocument.wordprocessingml.document" },
      ]);
      expect(accepted.status).toBe(202);
      const ingest = await waitForJob(runtime.url, String(accepted.json.jobId));
      expect(ingest.status).toBe("completed");
      expect(ingest.failedFiles).toBe(0);
      expect(ingest.evidenceCount).toBe(1);

      const before = await call(
        runtime.url,
        "GET",
        `/v1/documents?scope=${encodeURIComponent(DEFAULT_PRIVATE_SCOPE_ID)}`,
      );
      const coverageBefore = (before.json.coverage as Json).vision as Json;
      expect(coverageBefore.imagesTotal).toBe(1);
      expect(coverageBefore.imagesPending).toBe(1);
      expect(coverageBefore.visionComplete).toBe(false);

      // 2. Dry run: a plan with 0 provider calls and 0 writes.
      const plan = await call(runtime.url, "POST", "/v1/vision", {
        scopeId: DEFAULT_PRIVATE_SCOPE_ID,
        dryRun: true,
      });
      expect(plan.status).toBe(200);
      expect(plan.json.success).toBe(true);
      expect(plan.json.dryRun).toBe(true);
      expect(plan.json.imagesTotal).toBe(1);
      expect(plan.json.modelCalls).toBe(1);
      expect(fake.calls()).toBe(0);

      // 3. The real run captions the image.
      const started = await call(runtime.url, "POST", "/v1/vision", {
        scopeId: DEFAULT_PRIVATE_SCOPE_ID,
        storeMedia: false,
      });
      expect(started.status).toBe(202);
      expect(started.json.status).toBe("running");
      expect(started.json.model).toBe("fallback-vision-model");
      const jobId = String(started.json.jobId);
      const settled = await waitForVisionJob(runtime.url, jobId);
      expect(settled.status).toBe("completed");
      expect(settled.imagesTotal).toBe(1);
      expect(settled.imagesCaptioned).toBe(1);
      expect(settled.imagesFailed).toBe(0);
      expect(settled.modelCalls).toBe(1);
      expect(settled.inputTokens).toBe(120);
      expect(settled.outputTokens).toBe(48);
      expect(settled.visionCoverage.imagesCaptioned).toBe(1);
      expect(fake.calls()).toBe(1);

      // The caption is citable evidence and the scope is vision-complete.
      const recalled = await call(runtime.url, "POST", "/v1/recall", {
        scope: DEFAULT_PRIVATE_SCOPE_ID,
        query: "Captioniumbridge failover path",
        k: 5,
      });
      expect(
        (recalled.json.items as Json[]).some((item) =>
          String(item.content).includes("Captioniumbridge"),
        ),
      ).toBe(true);
      const after = await call(
        runtime.url,
        "GET",
        `/v1/documents?scope=${encodeURIComponent(DEFAULT_PRIVATE_SCOPE_ID)}`,
      );
      const coverageAfter = (after.json.coverage as Json).vision as Json;
      expect(coverageAfter.visionComplete).toBe(true);
      expect(coverageAfter.imagesCaptioned).toBe(1);

      // 4. Idempotence: a second run makes 0 provider calls.
      const again = await call(runtime.url, "POST", "/v1/vision", {
        scopeId: DEFAULT_PRIVATE_SCOPE_ID,
      });
      expect(again.status).toBe(202);
      const second = await waitForVisionJob(runtime.url, String(again.json.jobId));
      expect(second.status).toBe("completed");
      expect(second.imagesTotal).toBe(0);
      expect(second.modelCalls).toBe(0);
      expect(fake.calls()).toBe(1);

      // 5. Parent deletion cascade: the derived image evidence is retracted and
      //    the vision layer scrubbed.
      const deleted = await call(runtime.url, "DELETE", "/v1/documents", {
        scopeId: DEFAULT_PRIVATE_SCOPE_ID,
        sourceUri: "upload://diagram.docx",
        reason: "test cascade",
      });
      expect(deleted.json.success).toBe(true);
      if (Number(deleted.json.failed ?? 0) === 1) {
        // A single strict link is enough; the cascade runs inside forget().
        expect(Number(deleted.json.retracted ?? 0)).toBeGreaterThanOrEqual(1);
      }

      const recalledAfterDelete = await call(runtime.url, "POST", "/v1/recall", {
        scope: DEFAULT_PRIVATE_SCOPE_ID,
        query: "Captioniumbridge failover path",
        k: 5,
      });
      expect(
        (recalledAfterDelete.json.items as Json[]).some((item) =>
          String(item.content).includes("Captioniumbridge"),
        ),
      ).toBe(false);

      const finalDocuments = await call(
        runtime.url,
        "GET",
        `/v1/documents?scope=${encodeURIComponent(DEFAULT_PRIVATE_SCOPE_ID)}`,
      );
      const coverageFinal = (finalDocuments.json.coverage as Json).vision as Json;
      expect(coverageFinal.imagesTotal).toBe(0);
      expect(coverageFinal.visionComplete).toBe(false);
    },
    180_000,
  );

  test("a standalone uploaded raster is registered and captionable", async () => {
    const fake = fakeVisionClient("standalone-vision");
    const runtime = await startServer({
      builderLlm: {
        baseUrl: "http://127.0.0.1:9/v1",
        model: "standalone-vision",
        endpointLabel: "http://127.0.0.1:9",
      },
      visionClient: fake.client,
      visionFetchImpl: capableVisionFetch("standalone-vision"),
    });
    const png = buildPng(96, 96);
    const accepted = await uploadForm(runtime.url, [
      { name: "photo.png", bytes: png, type: "image/png" },
    ]);
    expect(accepted.status).toBe(202);
    const job = await waitForJob(runtime.url, String(accepted.json.jobId));
    expect(job.status).toBe("completed");
    const receipt = (job.items as Json[])[0];
    expect(receipt?.hasMedia).toBe(true);
    expect(receipt?.strippedSegments?.length ?? 0).toBeGreaterThan(0);
    const evidenceId = String(receipt?.evidenceIds?.[0]);
    expect(evidenceId.length).toBeGreaterThan(0);

    // The uploaded raster is its own parent: the image row points at the very
    // evidence record the upload wrote, and carries the clean base64 bytes.
    const pending = runtime.engine.visionStore.listPendingImages(DEFAULT_PRIVATE_SCOPE_ID);
    expect(pending).toHaveLength(1);
    expect(pending[0]?.parentSourceUri).toBe("upload://photo.png");
    expect(pending[0]?.parentEvidenceId).toBe(evidenceId);
    expect(pending[0]?.mimeType).toBe("image/png");
    const blob = runtime.engine.visionStore.getImageBlob(
      DEFAULT_PRIVATE_SCOPE_ID,
      String(pending[0]?.imageSha256),
    );
    expect(blob?.dataBase64.startsWith("data:")).toBe(false);
    expect(Number(blob?.byteLength ?? 0)).toBeGreaterThan(4_096);

    const started = await call(runtime.url, "POST", "/v1/vision", {
      scopeId: DEFAULT_PRIVATE_SCOPE_ID,
    });
    expect(started.status).toBe(202);
    const settled = await waitForVisionJob(runtime.url, String(started.json.jobId));
    expect(settled.status).toBe("completed");
    expect(settled.imagesCaptioned).toBe(1);
    expect(fake.calls()).toBe(1);
  });

  test("a text-only model answers 503 and flips /health to off", async () => {
    const fake = fakeVisionClient("text-only-builder");
    const runtime = await startServer({
      builderLlm: {
        baseUrl: "http://127.0.0.1:9/v1",
        model: "text-only-builder",
        endpointLabel: "http://127.0.0.1:9",
      },
      visionClient: fake.client,
      visionFetchImpl: textOnlyVisionFetch(),
    });

    // Ingest is unaffected by the missing vision capability.
    const accepted = await uploadForm(runtime.url, [
      { name: "plain.md", bytes: text("# Plaindoc\n\nPlaindoc body stays."), type: "text/markdown" },
    ]);
    expect(accepted.status).toBe(202);
    expect((await waitForJob(runtime.url, String(accepted.json.jobId))).status).toBe("completed");

    const rejected = await call(runtime.url, "POST", "/v1/vision", {
      scopeId: DEFAULT_PRIVATE_SCOPE_ID,
    });
    expect(rejected.status).toBe(503);
    expect(rejected.json.code).toBe("vision_unavailable");
    expect(fake.calls()).toBe(0);

    const health = await call(runtime.url, "GET", "/health");
    expect((health.json.capabilities as Json).vision).toEqual({
      active: false,
      mode: "off",
      model: "text-only-builder",
      concurrency: 4,
      reason: "vision_unavailable",
    });
  });

  test("POST /v1/vision/abort stops a running vision job", async () => {
    let release: (() => void) | undefined;
    let calls = 0;
    const slowClient: VisionLlmClient = {
      model: "slow-vision",
      endpointLabel: "mock://slow",
      async captionImage() {
        calls += 1;
        await new Promise<void>((resolve) => {
          release = resolve;
        });
        return {
          payload: {
            title: "Slow caption",
            visible_text: "",
            description: "Slowly described image.",
            entities: [],
            relations: [],
            confidence: 0.9,
          },
          usage: { inputTokens: 10, outputTokens: 4 },
        };
      },
    };
    const runtime = await startServer({
      builderLlm: {
        baseUrl: "http://127.0.0.1:9/v1",
        model: "slow-vision",
        endpointLabel: "http://127.0.0.1:9",
      },
      visionClient: slowClient,
      visionFetchImpl: capableVisionFetch("slow-vision"),
    });

    const { docx } = buildDocxWithImage("Slow image host");
    const accepted = await uploadForm(runtime.url, [
      {
        name: "slow.docx",
        bytes: docx,
        type: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
      },
    ]);
    expect(accepted.status).toBe(202);
    expect((await waitForJob(runtime.url, String(accepted.json.jobId))).status).toBe("completed");

    const started = await call(runtime.url, "POST", "/v1/vision", {
      scopeId: DEFAULT_PRIVATE_SCOPE_ID,
    });
    expect(started.status).toBe(202);
    const jobId = String(started.json.jobId);

    // Wait until the provider call is actually in flight, then abort.
    const deadline = Date.now() + 20_000;
    while (calls === 0 && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(calls).toBe(1);

    const aborted = await call(runtime.url, "POST", "/v1/vision/abort", { jobId });
    expect(aborted.status).toBe(200);
    expect(aborted.json.jobId).toBe(jobId);
    expect(aborted.json.aborted).toBe(true);
    expect(aborted.json.status).toBe("cancelled");
    release?.();

    // Idempotent on a settled job.
    const again = await call(runtime.url, "POST", "/v1/vision/abort", { jobId });
    expect(again.status).toBe(200);
    expect(again.json.aborted).toBe(false);
  });

  test(
    "SDK parity: ingestBatch, startVision, visionStatus and abortVision against the live server",
    async () => {
      const fake = fakeVisionClient("sdk-vision-model");
      const runtime = await startServer({
        builderLlm: {
          baseUrl: "http://127.0.0.1:9/v1",
          model: "sdk-vision-model",
          endpointLabel: "http://127.0.0.1:9",
        },
        visionClient: fake.client,
        visionFetchImpl: capableVisionFetch("sdk-vision-model"),
      });
      const client = new CortexHttpClient({
        baseUrl: runtime.url,
        scopeId: DEFAULT_PRIVATE_SCOPE_ID,
        maxRetries: 0,
      });

      const { docx } = buildDocxWithImage("SDK image host document");
      const accepted = await client.ingestBatch(
        [
          { name: "sdk-diagram.docx", content: docx, mimeType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document" },
        ],
        { scopeId: DEFAULT_PRIVATE_SCOPE_ID },
      );
      expect(accepted.success).toBe(true);
      const job = await client.waitForIngestJob?.(accepted.jobId, { pollIntervalMs: 20 });
      expect(job?.status).toBe("completed");

      const plan = await client.startVision({
        scopeId: DEFAULT_PRIVATE_SCOPE_ID,
        dryRun: true,
      });
      expect(plan.scopeId).toBe(DEFAULT_PRIVATE_SCOPE_ID);
      expect(plan.dryRun).toBe(true);
      expect(plan.imagesTotal).toBe(1);

      const started = await client.startVision({ scopeId: DEFAULT_PRIVATE_SCOPE_ID });
      expect(started.status).toBe("running");
      expect(typeof started.jobId).toBe("string");

      const settled = await waitForVisionJob(runtime.url, String(started.jobId));
      expect(settled.status).toBe("completed");
      const status = await client.visionStatus({ jobId: String(started.jobId) });
      expect(status.jobId).toBe(String(started.jobId));
      expect(status.imagesCaptioned).toBe(1);
      expect(status.visionCoverage?.imagesCaptioned).toBe(1);
      expect(status.capability?.mode).toBe("fallback");

      const scopedStatus = await client.visionStatus({ scopeId: DEFAULT_PRIVATE_SCOPE_ID });
      expect(scopedStatus.scopeId).toBe(DEFAULT_PRIVATE_SCOPE_ID);

      const abort = await client.abortVision({ jobId: String(started.jobId) });
      expect(abort.success).toBe(true);
      expect(abort.aborted).toBe(false);
      expect(abort.status).toBe("completed");

      const idleAbort = await client.abortVision({ scopeId: DEFAULT_PRIVATE_SCOPE_ID });
      expect(idleAbort.aborted).toBe(false);
      expect(idleAbort.status).toBe("idle");
    },
    180_000,
  );
});

// ---------------------------------------------------------------------------
// Scoped-key isolation (OB-17) for the new routes
// ---------------------------------------------------------------------------

interface KeyedCall {
  status: number;
  json: Json;
}

async function callWithKey(
  base: string,
  apiKey: string,
  method: string,
  path: string,
  body?: unknown,
): Promise<KeyedCall> {
  const response = await fetch(`${base}${path}`, {
    method,
    headers: { "content-type": "application/json", "x-api-key": apiKey },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const payload = await response.text();
  return { status: response.status, json: (payload ? JSON.parse(payload) : {}) as Json };
}

describe("scoped-key isolation (OB-17)", () => {
  test(
    "a key scoped to one scope cannot read, start or abort another scope's work, and a read key cannot start or abort",
    async () => {
      const ALPHA = "scope:alpha";
      const BETA = "scope:beta";
      const fake = fakeVisionClient("isolation-vision");
      const runtime = await startServer({
        builderLlm: {
          baseUrl: "http://127.0.0.1:9/v1",
          model: "isolation-vision",
          endpointLabel: "http://127.0.0.1:9",
        },
        visionClient: fake.client,
        visionFetchImpl: capableVisionFetch("isolation-vision"),
      });

      // Everything below happens in open mode: the two scopes and the beta
      // jobs must exist BEFORE the first key locks the daemon.
      const alpha = await call(runtime.url, "POST", "/v1/scopes", {
        id: ALPHA,
        name: "Alpha",
        kind: "team",
      });
      expect(alpha.status).toBe(200);
      const beta = await call(runtime.url, "POST", "/v1/scopes", {
        id: BETA,
        name: "Beta",
        kind: "team",
      });
      expect(beta.status).toBe(200);

      // A beta ingest job (it may already have settled; the abort route checks
      // the job's scope before it looks at its status).
      const betaIngest = await uploadForm(
        runtime.url,
        [{ name: "beta.md", bytes: text("# Beta\n\nBetadoc body."), type: "text/markdown" }],
        { scopeId: BETA },
      );
      expect(betaIngest.status).toBe(202);
      const betaIngestJobId = String(betaIngest.json.jobId);
      expect((await waitForJob(runtime.url, betaIngestJobId)).status).toBe("completed");

      // A beta vision job: one DOCX with an embedded image, then the backfill.
      const { docx } = buildDocxWithImage("Betavision host document");
      const betaDoc = await uploadForm(
        runtime.url,
        [
          {
            name: "beta-diagram.docx",
            bytes: docx,
            type: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
          },
        ],
        { scopeId: BETA },
      );
      expect(betaDoc.status).toBe(202);
      expect((await waitForJob(runtime.url, String(betaDoc.json.jobId))).status).toBe("completed");
      const betaVision = await call(runtime.url, "POST", "/v1/vision", { scopeId: BETA });
      expect(betaVision.status).toBe(202);
      const betaVisionJobId = String(betaVision.json.jobId);
      expect((await waitForVisionJob(runtime.url, betaVisionJobId)).status).toBe("completed");

      // Keys: an admin bootstrap (needed because the first key locks the
      // daemon), an alpha writer and an alpha reader.
      const admin = await call(runtime.url, "POST", "/v1/keys", {
        name: "bootstrap-admin",
        role: "admin",
      });
      expect(admin.status).toBe(201);
      const adminKey = String(admin.json.key);
      const writer = await callWithKey(runtime.url, adminKey, "POST", "/v1/keys", {
        name: "alpha-writer",
        role: "write",
        scopes: [ALPHA],
      });
      expect(writer.status).toBe(201);
      const alphaKey = String(writer.json.key);
      const reader = await callWithKey(runtime.url, adminKey, "POST", "/v1/keys", {
        name: "alpha-reader",
        role: "read",
        scopes: [ALPHA],
      });
      expect(reader.status).toBe(201);
      const readerKey = String(reader.json.key);

      // --- a key scoped to alpha never touches beta -------------------------
      const crossStatus = await callWithKey(
        runtime.url,
        alphaKey,
        "GET",
        `/v1/vision/status?jobId=${encodeURIComponent(betaVisionJobId)}`,
      );
      expect(crossStatus.status).toBe(403);
      expect(crossStatus.json.code).toBe("scope_forbidden");

      const crossStart = await callWithKey(runtime.url, alphaKey, "POST", "/v1/vision", {
        scopeId: BETA,
      });
      expect(crossStart.status).toBe(403);
      expect(crossStart.json.code).toBe("scope_forbidden");

      const crossVisionAbort = await callWithKey(
        runtime.url,
        alphaKey,
        "POST",
        "/v1/vision/abort",
        { jobId: betaVisionJobId },
      );
      expect(crossVisionAbort.status).toBe(403);
      expect(crossVisionAbort.json.code).toBe("scope_forbidden");

      const crossIngestAbort = await callWithKey(
        runtime.url,
        alphaKey,
        "POST",
        "/v1/ingest/abort",
        { jobId: betaIngestJobId },
      );
      expect(crossIngestAbort.status).toBe(403);
      expect(crossIngestAbort.json.code).toBe("scope_forbidden");

      // The beta jobs survived both rejected aborts untouched.
      const betaStillThere = await callWithKey(
        runtime.url,
        adminKey,
        "GET",
        `/v1/vision/status?jobId=${encodeURIComponent(betaVisionJobId)}`,
      );
      expect(betaStillThere.status).toBe(200);
      expect(betaStillThere.json.status).toBe("completed");
      expect(betaStillThere.json.imagesCaptioned).toBe(1);

      // --- a read key observes but never starts or aborts --------------------
      const readStart = await callWithKey(runtime.url, readerKey, "POST", "/v1/vision", {
        scopeId: ALPHA,
      });
      expect(readStart.status).toBe(403);
      expect(readStart.json.code).toBe("insufficient_role");

      const readVisionAbort = await callWithKey(
        runtime.url,
        readerKey,
        "POST",
        "/v1/vision/abort",
        { scopeId: ALPHA },
      );
      expect(readVisionAbort.status).toBe(403);
      expect(readVisionAbort.json.code).toBe("insufficient_role");

      const readIngestAbort = await callWithKey(
        runtime.url,
        readerKey,
        "POST",
        "/v1/ingest/abort",
        { scopeId: ALPHA },
      );
      expect(readIngestAbort.status).toBe(403);
      expect(readIngestAbort.json.code).toBe("insufficient_role");

      const readStatus = await callWithKey(
        runtime.url,
        readerKey,
        "GET",
        `/v1/vision/status?scope=${encodeURIComponent(ALPHA)}`,
      );
      expect(readStatus.status).toBe(200);
      expect(readStatus.json.scopeId).toBe(ALPHA);
      expect(readStatus.json.status).toBe("idle");
      expect(readStatus.json.visionCoverage).toMatchObject({ imagesTotal: 0 });
    },
    180_000,
  );
});

// ---------------------------------------------------------------------------
// Route index
// ---------------------------------------------------------------------------

test("the route index names the abort and vision routes", async () => {
  const runtime = await startServer();
  const root = await call(runtime.url, "GET", "/");
  const routes = root.json.routes as string[];
  expect(routes).toContain("POST /v1/ingest/abort");
  expect(routes).toContain("POST /v1/vision");
  expect(routes).toContain("GET /v1/vision/status");
  expect(routes).toContain("POST /v1/vision/abort");
});

// Keep the sha helper honest: the fixtures hash deterministically.
test("fixtures are deterministic", () => {
  const digest = (bytes: Uint8Array): string =>
    createHash("sha256").update(bytes).digest("hex");
  expect(digest(buildPng(96, 96))).toBe(digest(buildPng(96, 96)));
});
