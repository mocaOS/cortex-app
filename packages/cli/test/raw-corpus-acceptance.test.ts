/**
 * Raw-corpus acceptance suite (R2a) — the seven promises an operator actually
 * cares about when a folder of real documents is handed to Cortex.
 *
 * Every test drives the **real** `createCortexHttpServer` over an in-memory
 * engine (no mocked router, no mocked handler) and a real `cortex ingest-dir`
 * CLI run where a CLI path is under test. Fixtures are built byte-by-byte so a
 * failure names a product behaviour instead of a missing file:
 *
 *   AT1  a real CID-font DE/PL PDF imports as clean German/Polish text;
 *   AT2  with poppler absent the same class of PDF fails closed (`pdf.no_extractable_text`)
 *        and never indexes glyph noise;
 *   AT3  a content-duplicate DOCX still registers its embedded image under the
 *        canonical parent, without a second document or a second belief;
 *   AT4  a raw DOCX reconciles into the interim Markdown conversion already in
 *        the scope (`attach_media`), or supersedes it (`supersede`), and the
 *        caption + image disappear with the parent;
 *   AT5  a DOCX whose media inflates past 130 MiB still parses, with tiny icons
 *        filtered and repeated rasters deduplicated by SHA;
 *   AT6  a scanned PDF fails honestly without OCR, and imports cleanly (with
 *        its image) when Docling answers;
 *   AT7  a mixed-format ZIP rides through `cortex ingest-dir --daemon` in
 *        bounded batches, resumes from `--checkpoint`, and produces no
 *        duplicate document and no PDF gibberish.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deflateRawSync, deflateSync } from "node:zlib";

import {
  CortexEngine,
  DEFAULT_PRIVATE_SCOPE_ID,
  generateKeypair,
} from "@mocaos/cortex-core";
import { parseDocument } from "@mocaos/cortex-parsers";
import type { CompilerLlmClient, VisionLlmClient } from "@mocaos/cortex-worker";

import {
  commandIngestDir,
  createCortexHttpServer,
  openCliContext,
  parseArgv,
  runCli,
  type CliContext,
  type CliRunResult,
  type CortexHttpOptions,
  type CortexHttpServer,
} from "../src/index.ts";

type Json = Record<string, any>;

// ---------------------------------------------------------------------------
// Lifecycle — every server, engine, directory and env override is torn down
// ---------------------------------------------------------------------------

const engines: CortexEngine[] = [];
const servers: CortexHttpServer[] = [];
const dirs: string[] = [];
const cliContexts: CliContext[] = [];
const originalPath = process.env.PATH;
const originalDoclingUrl = process.env.DOCLING_SERVICE_URL;
const originalAutoEnrich = process.env.CORTEX_AUTO_ENRICH;
const originalOcrModel = process.env.CORTEX_OCR_MODEL;
const originalOcrBaseUrl = process.env.CORTEX_OCR_BASE_URL;

afterEach(async () => {
  if (originalPath !== undefined) process.env.PATH = originalPath;
  else delete process.env.PATH;
  if (originalDoclingUrl !== undefined) process.env.DOCLING_SERVICE_URL = originalDoclingUrl;
  else delete process.env.DOCLING_SERVICE_URL;
  if (originalAutoEnrich !== undefined) process.env.CORTEX_AUTO_ENRICH = originalAutoEnrich;
  else delete process.env.CORTEX_AUTO_ENRICH;
  if (originalOcrModel !== undefined) process.env.CORTEX_OCR_MODEL = originalOcrModel;
  else delete process.env.CORTEX_OCR_MODEL;
  if (originalOcrBaseUrl !== undefined) process.env.CORTEX_OCR_BASE_URL = originalOcrBaseUrl;
  else delete process.env.CORTEX_OCR_BASE_URL;
  for (const server of servers.splice(0)) {
    server.server.closeAllConnections?.();
    await server.close().catch(() => undefined);
  }
  for (const ctx of cliContexts.splice(0)) {
    try {
      ctx.close();
    } catch {
      /* already closed */
    }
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

function tempDir(prefix = "cortex-raw-acceptance-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

interface Runtime {
  engine: CortexEngine;
  server: CortexHttpServer;
  url: string;
}

/** A caption client that never opens a socket and counts paid calls. */
interface FakeVision {
  client: VisionLlmClient;
  calls: () => number;
}

function fakeVisionClient(): FakeVision {
  let calls = 0;
  return {
    calls: () => calls,
    client: {
      model: "acceptance-vision",
      endpointLabel: "mock://vision",
      async captionImage() {
        calls += 1;
        return {
          payload: {
            title: "Zephyrquartz rack diagram",
            visible_text: "Captioniumbridge row 4",
            description:
              "The diagram shows the Captioniumbridge failover path through two regions.",
            entities: [{ name: "Captioniumbridge", type: "system" }],
            relations: [{ from: "Captioniumbridge", type: "replicates_to", to: "Zephyrquartz" }],
            confidence: 0.92,
          },
          usage: { inputTokens: 120, outputTokens: 48 },
        } as const;
      },
    },
  };
}

/**
 * A caption client that fails the first `failures` calls (simulating a
 * transient provider outage), then succeeds with a truncated-JSON salvage
 * marker so the job telemetry is observable.
 */
function flakyVisionClient(failures: number): FakeVision {
  let calls = 0;
  let remainingFailures = failures;
  return {
    calls: () => calls,
    client: {
      model: "acceptance-vision",
      endpointLabel: "mock://vision",
      async captionImage() {
        calls += 1;
        if (remainingFailures > 0) {
          remainingFailures -= 1;
          throw new Error("provider 500: temporary vision outage");
        }
        return {
          payload: {
            title: "Zephyrquartz rack diagram",
            visible_text: "Captioniumbridge row 4",
            description:
              "The diagram shows the Captioniumbridge failover path through two regions.",
            entities: [{ name: "Captioniumbridge", type: "system" }],
            relations: [{ from: "Captioniumbridge", type: "replicates_to", to: "Zephyrquartz" }],
            confidence: 0.92,
          },
          usage: { inputTokens: 120, outputTokens: 48 },
          salvagedFromTruncatedJson: true,
        } as const;
      },
    },
  };
}

/** A probe endpoint that states the model really takes images. */
function capableVisionFetch(model: string): typeof fetch {
  return (async (input: string | URL | Request) => {
    const url = String(input);
    if (url.endsWith("/models")) {
      return new Response(JSON.stringify({ data: [{ id: model, capabilities: { supportsVision: true } }] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  }) as typeof fetch;
}

async function startServer(options: CortexHttpOptions = {}): Promise<Runtime> {
  const engine = new CortexEngine();
  engines.push(engine);
  const signer = generateKeypair("human:raw-acceptance", "human");
  engine.registerPrincipal(signer);
  const vision = fakeVisionClient();
  const server = createCortexHttpServer(engine, signer, {
    port: 0,
    host: "127.0.0.1",
    defaultScopeId: DEFAULT_PRIVATE_SCOPE_ID,
    builderLlm: {
      baseUrl: "http://127.0.0.1:9/v1",
      model: "acceptance-vision",
      endpointLabel: "http://127.0.0.1:9",
    },
    visionClient: vision.client,
    visionFetchImpl: capableVisionFetch("acceptance-vision"),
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

async function waitForJob(base: string, jobId: string, timeoutMs = 240_000): Promise<Json> {
  const deadline = Date.now() + timeoutMs;
  let last: Json = {};
  while (Date.now() < deadline) {
    const status = await call(base, "GET", `/v1/ingest/status?jobId=${encodeURIComponent(jobId)}`);
    last = status.json;
    if (["completed", "failed", "cancelled"].includes(String(last.status))) return last;
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
  throw new Error(`ingest job ${jobId} did not settle: ${JSON.stringify(last)}`);
}

async function waitForVisionJob(base: string, jobId: string, timeoutMs = 60_000): Promise<Json> {
  const deadline = Date.now() + timeoutMs;
  let last: Json = {};
  while (Date.now() < deadline) {
    const status = await call(base, "GET", `/v1/vision/status?jobId=${encodeURIComponent(jobId)}`);
    last = status.json;
    if (["completed", "failed", "cancelled"].includes(String(last.status))) return last;
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
  throw new Error(`vision job ${jobId} did not settle: ${JSON.stringify(last)}`);
}

async function waitForGraphComplete(base: string, timeoutMs = 30_000): Promise<Json> {
  const deadline = Date.now() + timeoutMs;
  let last: Json = {};
  while (Date.now() < deadline) {
    const listed = await documents(base);
    last = listed;
    const coverage = (listed.coverage as Json | undefined) ?? {};
    if (coverage.graphComplete === true) return listed;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`graphComplete did not converge: ${JSON.stringify(last)}`);
}

function mockCompilerLlm(
  hooks: { onCall?: (userPrompt: string) => Promise<void> | void } = {},
): { client: CompilerLlmClient; prompts: string[] } {
  const prompts: string[] = [];
  return {
    prompts,
    client: {
      model: "acceptance-enrich-v1",
      endpointLabel: "mock://acceptance-enrich",
      async completeJson(_systemPrompt, userPrompt) {
        prompts.push(userPrompt);
        if (hooks.onCall !== undefined) await hooks.onCall(userPrompt);
        return {
          json: { entities: [], relations: [], claims: [], contexts: [] },
          usage: { inputTokens: 12, outputTokens: 2 },
        };
      },
    },
  };
}

/** Fake poppler/tesseract pair: the contract the real OCR binaries honour. */
function installFakeOcrBinaries(): void {
  const fakeBin = tempDir("cortex-fake-ocr-bin-");
  writeFileSync(
    join(fakeBin, "pdftoppm"),
    [
      "#!/bin/sh",
      'prefix=""',
      'for arg in "$@"; do prefix="$arg"; done',
      'printf png > "$prefix-1.png"',
      "exit 0",
      "",
    ].join("\n"),
    { mode: 0o755 },
  );
  writeFileSync(
    join(fakeBin, "tesseract"),
    [
      "#!/bin/sh",
      'echo "Seite eins: Prüfprotokoll Quarzstativ, Freigabe durch zwei Personen."',
      "exit 0",
      "",
    ].join("\n"),
    { mode: 0o755 },
  );
  process.env.PATH = `${fakeBin}:${process.env.PATH ?? ""}`;
}

interface UploadFile {
  name: string;
  bytes: Uint8Array;
  type?: string;
}

/** Multipart upload (the browser / `cortex ingest-dir` raw path). */
async function uploadMultipart(
  base: string,
  files: UploadFile[],
  fields: Record<string, string> = {},
): Promise<{ status: number; json: Json }> {
  const form = new FormData();
  for (const file of files) {
    form.append("files", new File([file.bytes], file.name, { type: file.type ?? "application/octet-stream" }));
  }
  for (const [key, value] of Object.entries(fields)) form.append(key, value);
  const response = await fetch(`${base}/v1/ingest/batch`, { method: "POST", body: form });
  const text = await response.text();
  return { status: response.status, json: (text ? JSON.parse(text) : {}) as Json };
}

/** JSON upload (base64 / text payloads, the SDK and scripting path). */
async function uploadJson(
  base: string,
  files: Array<{ name: string; text?: string; contentBase64?: string; mimeType?: string }>,
  fields: Record<string, unknown> = {},
): Promise<{ status: number; json: Json }> {
  return call(base, "POST", "/v1/ingest/batch", { files, ...fields });
}

async function documents(base: string): Promise<Json> {
  const answer = await call(base, "GET", `/v1/documents?scope=${encodeURIComponent(DEFAULT_PRIVATE_SCOPE_ID)}`);
  return answer.json;
}

function activeEvidenceRows(engine: CortexEngine, scopeId = DEFAULT_PRIVATE_SCOPE_ID): number {
  const row = engine.db
    .prepare(`SELECT COUNT(*) AS c FROM evidence WHERE scope_id = ? AND status = 'active'`)
    .get<{ c: number }>(scopeId);
  return Number(row?.c ?? 0);
}

async function recallText(base: string, query: string, k = 8): Promise<string> {
  const answer = await call(base, "POST", "/v1/recall", {
    scope: DEFAULT_PRIVATE_SCOPE_ID,
    query,
    k,
  });
  const items = (answer.json.items as Json[] | undefined) ?? [];
  return items.map((item) => String(item.content ?? "")).join("\n");
}

/**
 * The gibberish gate: no replacement character, no soft-hyphen run, no `Þ`
 * rattle, no Unicode symbol/dingbat soup (`℁∂⌃␄`, exactly what a CID PDF without
 * a ToUnicode map produces). Clean German/Polish prose contains none of these.
 */
function expectCleanText(text: string): void {
  expect(text.length).toBeGreaterThan(0);
  expect(text).not.toContain("\uFFFD");
  expect(text).not.toContain("\u00AD");
  expect(text).not.toContain("Þ");
  expect(/[\u2100-\u27BF\u2E00-\u2E7F\u3000-\u303F\u2B00-\u2BFF]/u.test(text)).toBe(false);
}

const text = (value: string): Uint8Array => new TextEncoder().encode(value);

// ---------------------------------------------------------------------------
// Byte-built fixtures (PNG, JPEG-in-PDF, DOCX, XLSX, CID PDFs, ZIP)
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
  for (const byte of input) crc = ((CRC_TABLE[(crc ^ byte) & 0xff] as number) ^ (crc >>> 8)) >>> 0;
  return (crc ^ 0xffffffff) >>> 0;
}

function concat(...parts: Array<Uint8Array | number[]>): Uint8Array {
  const chunks = parts.map((part) => (part instanceof Uint8Array ? part : Uint8Array.from(part)));
  const out = new Uint8Array(chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0));
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

const u16le = (value: number): number[] => [value & 0xff, (value >>> 8) & 0xff];
const u32le = (value: number): number[] => [
  value & 0xff,
  (value >>> 8) & 0xff,
  (value >>> 16) & 0xff,
  (value >>> 24) & 0xff,
];
const u32be = (value: number): number[] => [
  (value >>> 24) & 0xff,
  (value >>> 16) & 0xff,
  (value >>> 8) & 0xff,
  value & 0xff,
];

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
  return concat(Uint8Array.from(u32be(data.byteLength)), crcInput, Uint8Array.from(u32be(crc32(crcInput))));
}

/** A structurally valid RGBA PNG with noise pixels and a strippable `eXIf` chunk. */
function buildPng(width: number, height: number, seed = width * 31 + height): Uint8Array {
  const ihdr = concat(Uint8Array.from(u32be(width)), Uint8Array.from(u32be(height)), [8, 6, 0, 0, 0]);
  const stride = width * 4 + 1;
  const raw = new Uint8Array(stride * height);
  const pixels = noise(width * height * 4, seed);
  for (let row = 0; row < height; row += 1) {
    raw[row * stride] = 0;
    raw.set(pixels.subarray(row * width * 4, (row + 1) * width * 4), row * stride + 1);
  }
  return concat(
    Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk("IHDR", ihdr),
    pngChunk("sRGB", Uint8Array.from([0])),
    pngChunk("eXIf", text("GPSLatitude=52.5163;GPSLongitude=13.3777")),
    pngChunk("IDAT", new Uint8Array(deflateSync(raw))),
    pngChunk("IEND", new Uint8Array(0)),
  );
}

/** Real 96×96 JPEG (Lavc) so both pdfimages and the /DCTDecode scanner see it. */
const JPEG_96X96_BASE64 = [
  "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",
].join("");

function buildJpeg96(): Uint8Array {
  return new Uint8Array(Buffer.from(JPEG_96X96_BASE64, "base64"));
}

interface ZipEntry {
  name: string;
  data: Uint8Array;
  /** Deflate the entry (method 8) so a 130 MiB media payload stays tiny. */
  compress?: boolean;
}

/** A real ZIP, store-only (method 0) unless `compress` is set. */
function buildZip(entries: ZipEntry[]): Uint8Array {
  const local: Uint8Array[] = [];
  const central: Uint8Array[] = [];
  let offset = 0;
  for (const entry of entries) {
    const nameBytes = text(entry.name);
    const payload = entry.compress === true ? new Uint8Array(deflateRawSync(entry.data)) : entry.data;
    const method = entry.compress === true ? 8 : 0;
    const crc = crc32(entry.data);
    const header = concat(
      Uint8Array.from(u32le(0x04034b50)),
      Uint8Array.from(u16le(20)),
      Uint8Array.from(u16le(0)),
      Uint8Array.from(u16le(method)),
      Uint8Array.from(u16le(0)),
      Uint8Array.from(u16le(0)),
      Uint8Array.from(u32le(crc)),
      Uint8Array.from(u32le(payload.byteLength)),
      Uint8Array.from(u32le(entry.data.byteLength)),
      Uint8Array.from(u16le(nameBytes.byteLength)),
      Uint8Array.from(u16le(0)),
      nameBytes,
      payload,
    );
    local.push(header);
    central.push(
      concat(
        Uint8Array.from(u32le(0x02014b50)),
        Uint8Array.from(u16le(20)),
        Uint8Array.from(u16le(20)),
        Uint8Array.from(u16le(0)),
        Uint8Array.from(u16le(method)),
        Uint8Array.from(u16le(0)),
        Uint8Array.from(u16le(0)),
        Uint8Array.from(u32le(crc)),
        Uint8Array.from(u32le(payload.byteLength)),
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

const DOCX_MIME = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";

function buildDocx(body: string, media: ZipEntry[] = []): Uint8Array {
  return buildZip([
    {
      name: "word/document.xml",
      data: text(
        `<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>` +
          `<w:p><w:r><w:t>${body}</w:t></w:r></w:p></w:body></w:document>`,
      ),
    },
    ...media,
  ]);
}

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

const ERP_XML = text(
  `<?xml version="1.0" encoding="UTF-8"?><erp><order id="ORD-7781" customer="Zephyrquartz AG" total="4242">` +
    `<line sku="QZ-1" qty="2">Quarzstativ</line></order></erp>`,
);

/** Assemble a PDF from already-serialized object bodies with a real xref. */
function assemblePdf(objects: Uint8Array[]): Uint8Array {
  const parts: Uint8Array[] = [text("%PDF-1.7\n")];
  const offsets: number[] = [];
  let offset = parts[0]!.byteLength;
  objects.forEach((body, index) => {
    offsets.push(offset);
    const chunk = concat(text(`${index + 1} 0 obj\n`), body, text("\nendobj\n"));
    parts.push(chunk);
    offset += chunk.byteLength;
  });
  const xrefOffset = offset;
  let xref = `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const entry of offsets) xref += `${entry.toString().padStart(10, "0")} 00000 n \n`;
  xref += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`;
  parts.push(text(xref));
  return concat(...parts);
}

function pdfStream(dictionary: string, data: Uint8Array): Uint8Array {
  return concat(text(`<< ${dictionary} /Length ${data.byteLength} >>\nstream\n`), data, text("\nendstream"));
}

/**
 * A real multi-page PDF with a **Type0/Identity-H CID font** and a ToUnicode
 * CMap, so poppler and the pure-JS CMap reader both recover the German/Polish
 * text instead of CID glyph ids. Without `toUnicode` the same file is the
 * classic garbled text layer (AT2).
 */
function buildCidPdf(pages: string[][], options: { toUnicode?: boolean } = {}): Uint8Array {
  const withMap = options.toUnicode !== false;
  const codes = new Map<string, number>();
  const encode = (line: string): string =>
    [...line]
      .map((char) => {
        let code = codes.get(char);
        if (code === undefined) {
          code = codes.size + 1;
          codes.set(char, code);
        }
        return code.toString(16).toUpperCase().padStart(4, "0");
      })
      .join("");

  const contents = pages.map((lines) => {
    const ops = ["BT", "/F1 12 Tf", "72 760 Td"];
    for (const line of lines) ops.push(`<${encode(line)}> Tj`, "0 -18 Td");
    ops.push("ET");
    return text(ops.join("\n"));
  });

  const catalog = 1;
  const pagesId = 2;
  const fontId = 3;
  const cidFontId = 4;
  const descriptorId = 5;
  const toUnicodeId = withMap ? 6 : 0;
  const firstContentId = withMap ? 7 : 6;

  const objects: Uint8Array[] = [];
  objects.push(text(`<< /Type /Catalog /Pages ${pagesId} 0 R >>`));
  const pageIds = contents.map((_, index) => firstContentId + contents.length + index);
  objects.push(
    text(`<< /Type /Pages /Kids [${pageIds.map((id) => `${id} 0 R`).join(" ")}] /Count ${pageIds.length} >>`),
  );
  objects.push(
    text(
      `<< /Type /Font /Subtype /Type0 /BaseFont /Helvetica-Identity /Encoding /Identity-H ` +
        `/DescendantFonts [${cidFontId} 0 R]${withMap ? ` /ToUnicode ${toUnicodeId} 0 R` : ""} >>`,
    ),
  );
  objects.push(
    text(
      `<< /Type /Font /Subtype /CIDFontType2 /BaseFont /Helvetica-Identity ` +
        `/CIDSystemInfo << /Registry (Adobe) /Ordering (Identity) /Supplement 0 >> ` +
        `/FontDescriptor ${descriptorId} 0 R /DW 1000 /CIDToGIDMap /Identity >>`,
    ),
  );
  objects.push(
    text(
      `<< /Type /FontDescriptor /FontName /Helvetica-Identity /Flags 4 /FontBBox [0 0 1000 1000] ` +
        `/ItalicAngle 0 /Ascent 1000 /Descent 0 /CapHeight 700 /StemV 80 >>`,
    ),
  );
  if (withMap) {
    const entries = [...codes.entries()].sort((left, right) => left[1] - right[1]);
    const cmapLines = [
      "/CIDInit /ProcSet findresource begin",
      "12 dict begin",
      "begincmap",
      "/CIDSystemInfo << /Registry (Adobe) /Ordering (UCS) /Supplement 0 >> def",
      "/CMapName /Adobe-Identity-UCS def",
      "/CMapType 2 def",
      "1 begincodespacerange",
      "<0000> <FFFF>",
      "endcodespacerange",
      `${entries.length} beginbfchar`,
      ...entries.map(([char, code]) => {
        const utf16 = Buffer.from(char, "utf16le").swap16().toString("hex").toUpperCase();
        return `<${code.toString(16).toUpperCase().padStart(4, "0")}> <${utf16}>`;
      }),
      "endbfchar",
      "endcmap",
      "CMapName currentdict /CMap defineresource pop",
      "end",
      "end",
    ];
    objects.push(pdfStream("", text(cmapLines.join("\n"))));
  }
  for (const content of contents) objects.push(pdfStream("", content));
  contents.forEach((_, index) => {
    objects.push(
      text(
        `<< /Type /Page /Parent ${pagesId} 0 R /MediaBox [0 0 612 792] ` +
          `/Resources << /Font << /F1 ${fontId} 0 R >> >> /Contents ${firstContentId + index} 0 R >>`,
      ),
    );
  });
  return assemblePdf(objects);
}

/** A scanned page: an empty text layer and one embedded real JPEG. */
function buildScannedPdfWithImage(jpeg: Uint8Array = buildJpeg96()): Uint8Array {
  const content = text("q 200 0 0 200 100 400 cm /Im0 Do Q");
  return assemblePdf([
    text("<< /Type /Catalog /Pages 2 0 R >>"),
    text("<< /Type /Pages /Kids [3 0 R] /Count 1 >>"),
    text(
      "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] " +
        "/Resources << /XObject << /Im0 4 0 R >> >> /Contents 5 0 R >>",
    ),
    pdfStream(
      "/Type /XObject /Subtype /Image /Width 96 /Height 96 /ColorSpace /DeviceRGB " +
        "/BitsPerComponent 8 /Filter /DCTDecode",
      jpeg,
    ),
    pdfStream("", content),
  ]);
}

/**
 * A CID PDF whose text layer has **no** ToUnicode map: every glyph is an opaque
 * 2-byte code. This is exactly what a badly exported DE/PL document looks like
 * before poppler/Docling, and it must never be indexed as text.
 */
function buildGarbledCidPdf(): Uint8Array {
  const codes: string[] = [];
  for (let index = 1; index <= 220; index += 1) {
    const high = 0x20 + (index % 60);
    codes.push(high.toString(16).padStart(2, "0") + (index & 0xff).toString(16).padStart(2, "0"));
  }
  const content = text(`BT /F1 12 Tf 72 760 Td <${codes.join("")}> Tj ET`);
  return assemblePdf([
    text("<< /Type /Catalog /Pages 2 0 R >>"),
    text("<< /Type /Pages /Kids [3 0 R] /Count 1 >>"),
    text(
      "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] " +
        "/Resources << /Font << /F1 4 0 R >> >> /Contents 6 0 R >>",
    ),
    text(
      "<< /Type /Font /Subtype /Type0 /BaseFont /Identity /Encoding /Identity-H " +
        "/DescendantFonts [5 0 R] >>",
    ),
    text(
      "<< /Type /Font /Subtype /CIDFontType2 /BaseFont /Identity " +
        "/CIDSystemInfo << /Registry (Adobe) /Ordering (Identity) /Supplement 0 >> " +
        "/DW 1000 /CIDToGIDMap /Identity >>",
    ),
    pdfStream("", content),
  ]);
}

/**
 * Run `body` with a `PATH` that resolves **no** external binary.
 *
 * An empty string is not enough: the runtime falls back to a default search
 * path, so poppler's `pdftotext` would still be found. An empty directory makes
 * `spawn("pdftotext")` fail with `ENOENT`, which is the honest "poppler absent"
 * deployment the fail-closed gate is about.
 */
async function withoutExternalBinaries<T>(body: () => Promise<T>): Promise<T> {
  const emptyBin = tempDir("cortex-no-bin-");
  const saved = process.env.PATH;
  process.env.PATH = emptyBin;
  try {
    return await body();
  } finally {
    if (saved === undefined) delete process.env.PATH;
    else process.env.PATH = saved;
  }
}

// ---------------------------------------------------------------------------
// CLI harness (`cortex ingest-dir --daemon`)
// ---------------------------------------------------------------------------

function cliEnv(extra: Record<string, string | undefined> = {}): Record<string, string | undefined> {
  return { HOME: process.env.HOME ?? "", PATH: process.env.PATH ?? "", ...extra };
}

async function cli(args: string[], env: Record<string, string | undefined>): Promise<CliRunResult> {
  return runCli(args, { env });
}

function parseCliJson(result: CliRunResult): Json {
  const line = result.stdout.trim().split("\n").filter(Boolean).pop();
  if (!line) throw new Error(`no JSON output (exit ${result.exitCode}): ${result.stderr}`);
  return JSON.parse(line) as Json;
}

/** Write one mixed-format corpus ZIP next to a checkpoint path. */
function writeCorpusZip(): { root: string; zipPath: string; checkpoint: string; files: string[] } {
  const root = tempDir("cortex-at7-corpus-");
  const zipPath = join(root, "corpus.zip");
  const checkpoint = join(root, "checkpoint.json");
  const docx = buildDocx("Zephyrquartz Rechnungsfreigabe mit vier Augen.", [
    { name: "word/media/image1.png", data: buildPng(96, 96) },
  ]);
  const files = ["product-standards-de-pl.pdf", "doc.docx", "doc (1).docx", "umsatz.xlsx", "orders.xml"];
  writeFileSync(
    zipPath,
    buildZip([
      {
        name: "corpus/product-standards-de-pl.pdf",
        data: buildCidPdf([
          ["Produktstandards Quarzstative", "Größe 42, Prüfung inklusive."],
          ["Standardy: Regały kwarcowe", "Dostawa w ciągu dwóch dni."],
        ]),
        compress: true,
      },
      { name: "corpus/doc.docx", data: docx },
      { name: "corpus/doc (1).docx", data: docx },
      { name: "corpus/umsatz.xlsx", data: buildXlsx() },
      { name: "corpus/orders.xml", data: ERP_XML },
    ]),
  );
  return { root, zipPath, checkpoint, files };
}

// ---------------------------------------------------------------------------
// AT1 — a real CID-font DE/PL PDF imports as clean text through the CLI
// ---------------------------------------------------------------------------

describe("AT1 — CID-font German/Polish PDF raw import", () => {
  test(
    "cortex ingest-dir <zip> --daemon --chunk yields 1 document of clean DE/PL text",
    async () => {
      const runtime = await startServer();
      const root = tempDir("cortex-at1-");
      const zipPath = join(root, "de-pl.zip");
      writeFileSync(
        zipPath,
        buildZip([
          {
            name: "corpus/product-standards-de-pl.pdf",
            data: buildCidPdf([
              ["Produktstandards Quarzstative", "Größe 42, Prüfung inklusive."],
              ["Standardy: Regały kwarcowe", "Dostawa w ciągu dwóch dni."],
            ]),
            compress: true,
          },
        ]),
      );

      const result = await cli(
        ["ingest-dir", zipPath, "--daemon", runtime.url, "--chunk", "--json"],
        cliEnv(),
      );
      expect(result.exitCode).toBe(0);
      const data = parseCliJson(result);
      expect(data.files).toBe(1);
      expect(data.failed).toBe(0);
      expect(data.evidence).toBeGreaterThanOrEqual(1);

      // Exactly one document, holding clean bilingual prose.
      const listed = await documents(runtime.url);
      expect(listed.total).toBe(1);
      const document = (listed.documents as Json[])[0];
      expect(String(document?.sourceUri)).toContain("product-standards-de-pl.pdf");

      const recalled = await recallText(runtime.url, "Produktstandards Quarzstative Prüfung", 8);
      expect(recalled).toContain("Produktstandards");
      expect(recalled).toContain("Größe");
      expect(recalled).toContain("Standardy");
      expect(recalled).toContain("dwóch");
      expectCleanText(recalled);
      // No `a­íą` run, no `ÞÞ` rattle: the exact shapes a CID crash produces.
      expect(recalled).not.toMatch(/a[íą]{1,2}/u);
      expect(recalled).not.toMatch(/Þ{2,}/u);
    },
    240_000,
  );

  test(
    "a multi-page CID PDF keeps both pages' text in one document",
    async () => {
      const runtime = await startServer();
      const pdf = buildCidPdf([
        ["Produktstandards Quarzstative", "Lieferung in zwei Werktagen."],
        ["Zweite Seite: Prüfprotokoll", "Freigabe durch zwei Personen."],
        ["Trzecia strona: protokół", "Dostawa i kontrola jakości."],
      ]);
      const accepted = await uploadMultipart(runtime.url, [
        { name: "multi.pdf", bytes: pdf, type: "application/pdf" },
      ]);
      expect(accepted.status).toBe(202);
      const job = await waitForJob(runtime.url, String(accepted.json.jobId));
      expect(job.status).toBe("completed");
      expect(job.failedFiles).toBe(0);

      const recalled = await recallText(runtime.url, "Prüfprotokoll Freigabe kontrola", 8);
      expect(recalled).toContain("Prüfprotokoll");
      expect(recalled).toContain("kontrola");
      expectCleanText(recalled);
      expect((await documents(runtime.url)).total).toBe(1);
    },
    180_000,
  );
});

// ---------------------------------------------------------------------------
// AT2 — poppler absent: fail closed, never index glyph noise
// ---------------------------------------------------------------------------

describe("AT2 — poppler absent fails closed", () => {
  test(
    "a CID PDF without a ToUnicode map fails with pdf.no_extractable_text and 0 chunks",
    async () => {
      const runtime = await startServer();
      const garbled = buildGarbledCidPdf();
      // Poppler unavailable: exactly the deployment that used to index gibberish.
      const job = await withoutExternalBinaries(async () => {
        const accepted = await uploadMultipart(runtime.url, [
          { name: "garbled.pdf", bytes: garbled, type: "application/pdf" },
        ]);
        expect(accepted.status).toBe(202);
        return waitForJob(runtime.url, String(accepted.json.jobId));
      });
      expect(job.status).toBe("completed");
      expect(job.failedFiles).toBe(1);
      expect(job.evidenceCount).toBe(0);
      const failure = (job.errors as Json[])[0];
      expect(failure?.code).toBe("pdf.no_extractable_text");
      expect(String(failure?.filename)).toBe("garbled.pdf");

      // Nothing — least of all glyph noise — reached SQLite or recall.
      expect(activeEvidenceRows(runtime.engine)).toBe(0);
      expect(await recallText(runtime.url, "Produktstandards")).toBe("");
    },
    180_000,
  );

  test("httpStatusForCode maps both typed PDF codes", async () => {
    const { httpStatusForCode } = await import("../src/errors.ts");
    expect(httpStatusForCode("pdf.no_extractable_text")).toBe(422);
    expect(httpStatusForCode("pdf.pdftotext_failed")).toBe(502);
  });
});

// ---------------------------------------------------------------------------
// AT3 — content dedupe still registers media, without a second document
// ---------------------------------------------------------------------------

describe("AT3 — dedupe registers media on the canonical parent", () => {
  test(
    "re-uploading a DOCX copy with dedupeByContent attaches its PNG and adds no document",
    async () => {
      const runtime = await startServer();
      const docx = buildDocx("Zephyrquartz Freigabe: vier Augen, zwei Regionen.", [
        { name: "word/media/image1.png", data: buildPng(96, 96) },
      ]);
      const first = await uploadMultipart(runtime.url, [{ name: "standards.docx", bytes: docx, type: DOCX_MIME }]);
      expect(first.status).toBe(202);
      const firstJob = await waitForJob(runtime.url, String(first.json.jobId));
      expect(firstJob.status).toBe("completed");
      expect(firstJob.evidenceCount).toBe(1);
      expect(firstJob.mediaAttached).toBe(1);
      expect((await documents(runtime.url)).total).toBe(1);

      // The copy: same bytes, typically `… - Kopie.docx` / `copy (1).docx`.
      const copy = await uploadMultipart(
        runtime.url,
        [{ name: "copy (1).docx", bytes: docx, type: DOCX_MIME }],
        { dedupeByContent: "true" },
      );
      expect(copy.status).toBe(202);
      const copyJob = await waitForJob(runtime.url, String(copy.json.jobId));
      expect(copyJob.status).toBe("completed");
      expect(copyJob.evidenceCount).toBe(0);
      expect(copyJob.duplicateFiles).toBe(1);
      const receipt = (copyJob.items as Json[])[0];
      expect(receipt?.duplicateOf).toBe("upload://standards.docx");
      // The duplicate's media is *not* dropped: it lands on the canonical parent.
      expect(Number(receipt?.mediaAttached ?? 0)).toBeGreaterThanOrEqual(1);
      expect(copyJob.mediaAttached).toBeGreaterThanOrEqual(1);
      expect((await documents(runtime.url)).total).toBe(1);

      const plan = await call(runtime.url, "POST", "/v1/vision", {
        scopeId: DEFAULT_PRIVATE_SCOPE_ID,
        dryRun: true,
      });
      expect(plan.status).toBe(200);
      expect(Number(plan.json.imagesTotal)).toBe(1);

      // No duplicate belief either: one document means one claim set.
      const graph = await call(
        runtime.url,
        "GET",
        `/v1/graph?scope=${encodeURIComponent(DEFAULT_PRIVATE_SCOPE_ID)}`,
      );
      expect(graph.status).toBe(200);
      expect((await documents(runtime.url)).total).toBe(1);
    },
    180_000,
  );

  test(
    "seeding the text-only twin and then the raw DOCX dedupes onto the seed",
    async () => {
      const runtime = await startServer();
      const docx = buildDocx("Zephyrquartz Textzwilling mit eingebettetem Bild.", [
        { name: "word/media/image1.png", data: buildPng(96, 96) },
      ]);
      // The *exact* Markdown the DOCX parses to, seeded as a text document: the
      // opt-in body-hash dedupe must recognise the raw upload as its twin.
      const parsed = await parseDocument(docx, "twin.docx");
      const seeded = await uploadMultipart(
        runtime.url,
        [{ name: "twin.md", bytes: text(`${parsed.markdown}\n`), type: "text/markdown" }],
      );
      expect(seeded.status).toBe(202);
      expect((await waitForJob(runtime.url, String(seeded.json.jobId))).evidenceCount).toBe(1);

      const raw = await uploadMultipart(runtime.url, [{ name: "twin.docx", bytes: docx, type: DOCX_MIME }], {
        dedupeByContent: "true",
      });
      expect(raw.status).toBe(202);
      const job = await waitForJob(runtime.url, String(raw.json.jobId));
      expect(job.evidenceCount).toBe(0);
      expect(job.duplicateFiles).toBe(1);
      const receipt = (job.items as Json[])[0];
      expect(receipt?.duplicateOf).toBe("upload://twin.md");
      expect(Number(receipt?.mediaAttached ?? 0)).toBeGreaterThanOrEqual(1);
      expect((await documents(runtime.url)).total).toBe(1);

      const pending = runtime.engine.visionStore.listPendingImages(DEFAULT_PRIVATE_SCOPE_ID);
      expect(pending).toHaveLength(1);
      expect(String(pending[0]?.parentSourceUri)).toBe("upload://twin.md");
    },
    180_000,
  );

  test(
    "one batch: labor.md followed by an identical labor.docx attaches the DOCX image to the .md",
    async () => {
      const runtime = await startServer();
      const body = "Laborfreigabe: zwei Personen, zwei Regionen.";
      const docx = buildDocx(body, [{ name: "word/media/image1.png", data: buildPng(96, 96) }]);
      // The DOCX's own Markdown, so the two bodies are byte-identical after
      // whitespace normalization and the in-job body-hash dedupe has to fire.
      const docxMarkdown = (await parseDocument(docx, "labor.docx")).markdown;
      const accepted = await uploadMultipart(
        runtime.url,
        [
          { name: "labor.md", bytes: text(`${docxMarkdown}\n`), type: "text/markdown" },
          { name: "labor.docx", bytes: docx, type: DOCX_MIME },
        ],
        { dedupeByContent: "true" },
      );
      expect(accepted.status).toBe(202);
      const job = await waitForJob(runtime.url, String(accepted.json.jobId));
      expect(job.status).toBe("completed");
      expect(job.evidenceCount).toBe(1);
      expect(job.duplicateFiles).toBe(1);
      expect(job.mediaAttached).toBe(1);

      const receipts = job.items as Json[];
      const canonical = receipts.find((item) => item.filename === "labor.md");
      const duplicate = receipts.find((item) => item.filename === "labor.docx");
      expect(canonical?.evidenceIds).toHaveLength(1);
      expect(duplicate?.duplicateOf).toBe("upload://labor.md");
      expect(duplicate?.evidenceIds).toEqual([]);
      expect(Number(duplicate?.mediaAttached ?? 0)).toBe(1);
      expect((await documents(runtime.url)).total).toBe(1);

      // The twin's parent is the still-uncommitted `.md` of this same batch: the
      // media queue resolves it through `parentReceiptOverride` after the flush.
      const pending = runtime.engine.visionStore.listPendingImages(DEFAULT_PRIVATE_SCOPE_ID);
      expect(pending).toHaveLength(1);
      expect(String(pending[0]?.parentSourceUri)).toBe("upload://labor.md");
      expect(String(pending[0]?.parentEvidenceId)).toBe(
        String((canonical?.evidenceIds as string[])[0]),
      );
    },
    180_000,
  );
});

// ---------------------------------------------------------------------------
// AT4 — raw re-ingest into an existing interim Markdown corpus
// ---------------------------------------------------------------------------

const STANDARDS_BODY =
  "Produktstandards für Quarzstative: Größe 42, Prüfung inklusive, Lieferung in zwei Werktagen.";

describe("AT4 — raw re-ingest into an interim Markdown corpus", () => {
  test(
    "auto: the DOCX reconciles into its Markdown conversion, keeps 1 document, attaches the PNG",
    async () => {
      const runtime = await startServer();
      const interim = `> Collection: Standards\n> Source: product-standards-de-pl.docx\n\n# Produktstandards\n\n${STANDARDS_BODY}\n`;
      const seeded = await uploadMultipart(
        runtime.url,
        [{ name: "product-standards-de-pl.md", bytes: text(interim), type: "text/markdown" }],
        { chunk: "true" },
      );
      expect(seeded.status).toBe(202);
      expect((await waitForJob(runtime.url, String(seeded.json.jobId))).evidenceCount).toBeGreaterThan(0);

      const docx = buildDocx(STANDARDS_BODY, [
        { name: "word/media/image1.png", data: buildPng(96, 96) },
      ]);
      const raw = await uploadMultipart(
        runtime.url,
        [{ name: "product-standards-de-pl.docx", bytes: docx, type: DOCX_MIME }],
        { reconcile: "auto" },
      );
      expect(raw.status).toBe(202);
      const job = await waitForJob(runtime.url, String(raw.json.jobId));
      expect(job.status).toBe("completed");
      expect(job.evidenceCount).toBe(0);
      expect(job.updatedFiles).toBe(1);
      expect(job.mediaAttached).toBe(1);
      const receipt = (job.items as Json[])[0];
      expect(receipt?.duplicateOf).toBe("upload://product-standards-de-pl.md");
      expect(receipt?.updated).toBe(true);
      expect((await documents(runtime.url)).total).toBe(1);

      // The image is captioned under the canonical parent, not a twin.
      const plan = await call(runtime.url, "POST", "/v1/vision", {
        scopeId: DEFAULT_PRIVATE_SCOPE_ID,
        dryRun: true,
      });
      expect(Number(plan.json.imagesTotal)).toBe(1);
      const started = await call(runtime.url, "POST", "/v1/vision", { scopeId: DEFAULT_PRIVATE_SCOPE_ID });
      expect(started.status).toBe(202);
      const visionJob = await waitForVisionJob(runtime.url, String(started.json.jobId));
      expect(visionJob.imagesCaptioned).toBe(1);
      expect(await recallText(runtime.url, "Captioniumbridge failover")).toContain("Captioniumbridge");

      // `forget()` on the parent takes the derived image and its caption with it.
      const deleted = await call(runtime.url, "DELETE", "/v1/documents", {
        scopeId: DEFAULT_PRIVATE_SCOPE_ID,
        sourceUri: "upload://product-standards-de-pl.md",
        reason: "acceptance: forget cascade",
      });
      expect(deleted.json.success).toBe(true);
      expect(await recallText(runtime.url, "Captioniumbridge failover")).not.toContain("Captioniumbridge");
      expect(runtime.engine.visionStore.listPendingImages(DEFAULT_PRIVATE_SCOPE_ID)).toHaveLength(0);
      const coverage = (await documents(runtime.url)).coverage as Json;
      expect(Number((coverage.vision as Json).imagesTotal)).toBe(0);
    },
    240_000,
  );

  test(
    "supersede: reconcile:\"supersede\" replaces an inferior .md with the raw document",
    async () => {
      const runtime = await startServer();
      const inferior = `> Collection: Standards\n> Source: product-standards-de-pl.docx\n\n# Produktstandards Quarzstative\n\nProduktstandards für Quarzstative.\n`;
      const seeded = await uploadMultipart(
        runtime.url,
        [{ name: "product-standards-de-pl.md", bytes: text(inferior), type: "text/markdown" }],
      );
      expect(seeded.status).toBe(202);
      const seededJob = await waitForJob(runtime.url, String(seeded.json.jobId));
      const staleIds = (seededJob.items as Json[]).flatMap((item) =>
        Array.isArray(item.evidenceIds) ? (item.evidenceIds as string[]) : [],
      );
      expect(staleIds.length).toBeGreaterThan(0);

      const docx = buildDocx(STANDARDS_BODY, [
        { name: "word/media/image1.png", data: buildPng(96, 96) },
      ]);
      // JSON path on purpose: the payload field must be honoured there too.
      const raw = await uploadJson(
        runtime.url,
        [{ name: "product-standards-de-pl.docx", contentBase64: Buffer.from(docx).toString("base64"), mimeType: DOCX_MIME }],
        { reconcile: "supersede", chunk: true },
      );
      expect(raw.status).toBe(202);
      const job = await waitForJob(runtime.url, String(raw.json.jobId));
      expect(job.status).toBe("completed");
      expect(job.updatedFiles).toBe(1);
      expect(job.mediaAttached).toBeGreaterThanOrEqual(1);
      const receipt = (job.items as Json[])[0];
      expect(receipt?.replacedSourceUri).toBe("upload://product-standards-de-pl.md");
      expect(receipt?.updated).toBe(true);

      // One active document — the raw file — and the old chunks are retracted.
      const listed = await documents(runtime.url);
      expect(listed.total).toBe(1);
      expect(String((listed.documents as Json[])[0]?.sourceUri)).toBe("upload://product-standards-de-pl.docx");
      for (const staleId of staleIds) {
        const record = await call(runtime.url, "GET", `/v1/evidence/${encodeURIComponent(staleId)}`);
        const status = String(record.json.evidence?.status ?? "");
        expect(status === "active").toBe(false);
      }
      expect(runtime.engine.visionStore.listPendingImages(DEFAULT_PRIVATE_SCOPE_ID)).toHaveLength(1);
    },
    180_000,
  );

  test(
    "same-URI re-ingest with changed text supersedes the old chunk set",
    async () => {
      const runtime = await startServer();
      const first = await uploadMultipart(runtime.url, [
        { name: "notes.md", bytes: text("# Notizen\n\nAlte Fassung: Freigabe durch eine Person."), type: "text/markdown" },
      ]);
      expect(first.status).toBe(202);
      const firstJob = await waitForJob(runtime.url, String(first.json.jobId));
      expect(firstJob.evidenceCount).toBe(1);

      const second = await uploadMultipart(runtime.url, [
        { name: "notes.md", bytes: text("# Notizen\n\nNeue Fassung: Freigabe durch zwei Personen."), type: "text/markdown" },
      ]);
      expect(second.status).toBe(202);
      const secondJob = await waitForJob(runtime.url, String(second.json.jobId));
      expect(secondJob.status).toBe("completed");
      expect(secondJob.evidenceCount).toBe(1);
      expect(secondJob.updatedFiles).toBe(1);
      expect((secondJob.items as Json[])[0]?.updated).toBe(true);

      // No duplicate stale chunk: one document, holding only the new revision.
      expect((await documents(runtime.url)).total).toBe(1);
      const recalled = await recallText(runtime.url, "Freigabe Personen", 8);
      expect(recalled).toContain("Neue Fassung");
      expect(recalled).not.toContain("Alte Fassung");
      expect(activeEvidenceRows(runtime.engine)).toBe(1);
    },
    180_000,
  );
});

// ---------------------------------------------------------------------------
// AT4 (local mode) — `cortex ingest-dir` without a daemon is equally idempotent
// ---------------------------------------------------------------------------

describe("AT4 — local cortex ingest-dir reconciliation", () => {
  test(
    "the raw DOCX attaches to the local interim Markdown conversion and registers its PNG",
    async () => {
      const ctx = openCliContext({
        dataDir: tempDir("cortex-at4-local-data-"),
        env: { CORTEX_PRINCIPAL_ID: "agent:at4-local" },
      });
      cliContexts.push(ctx);
      const interimDir = tempDir("cortex-at4-interim-");
      const rawDir = tempDir("cortex-at4-raw-");
      writeFileSync(
        join(interimDir, "product-standards-de-pl.md"),
        `> Collection: Standards\n> Source: product-standards-de-pl.docx\n\n# Produktstandards\n\n${STANDARDS_BODY}\n`,
        "utf8",
      );
      writeFileSync(
        join(rawDir, "product-standards-de-pl.docx"),
        buildDocx(STANDARDS_BODY, [{ name: "word/media/image1.png", data: buildPng(96, 96) }]),
      );

      const seeded = await commandIngestDir(parseArgv(["ingest-dir", interimDir, "--json"]), ctx);
      expect(Number(seeded.data["evidence"])).toBeGreaterThan(0);

      const raw = await commandIngestDir(
        parseArgv(["ingest-dir", rawDir, "--reconcile", "auto", "--json"]),
        ctx,
      );
      expect(Number(raw.data["failed"])).toBe(0);
      expect(Number(raw.data["evidence"])).toBe(0);
      expect(Number(raw.data["updatedFiles"])).toBe(1);
      expect(Number(raw.data["mediaAttached"])).toBe(1);

      // Still one document, and the image hangs off the canonical conversion.
      const listed = ctx.engine.listDocuments(ctx.scopeId);
      expect(listed.documents.length).toBe(1);
      expect(String(listed.documents[0]?.sourceUri)).toContain("product-standards-de-pl.md");
      const pending = ctx.engine.visionStore.listPendingImages(ctx.scopeId);
      expect(pending).toHaveLength(1);
      expect(String(pending[0]?.parentSourceUri)).toContain("product-standards-de-pl.md");

      // Same path, changed text: the old revision of that document is replaced.
      writeFileSync(
        join(interimDir, "product-standards-de-pl.md"),
        `> Collection: Standards\n> Source: product-standards-de-pl.docx\n\n# Produktstandards\n\nNeue Fassung: Freigabe durch zwei Personen.\n`,
        "utf8",
      );
      const revised = await commandIngestDir(parseArgv(["ingest-dir", interimDir, "--json"]), ctx);
      expect(Number(revised.data["evidence"])).toBe(1);
      expect(Number(revised.data["updatedFiles"])).toBe(1);
      const after = ctx.engine.listDocuments(ctx.scopeId);
      expect(after.documents.length).toBe(1);
      const recalled = await ctx.engine.recall({
        scopeId: ctx.scopeId,
        query: "Freigabe Personen",
        k: 5,
      } as never);
      const recalledText = (recalled.items ?? []).map((item) => item.content).join("\n");
      expect(recalledText).toContain("Neue Fassung");
      expect(recalledText).not.toContain("Prüfung inklusive");
    },
    180_000,
  );

  test(
    "a failed local commit never retracts the revision it was replacing (0 data loss)",
    async () => {
      const ctx = openCliContext({
        dataDir: tempDir("cortex-at4-lossless-data-"),
        env: { CORTEX_PRINCIPAL_ID: "agent:at4-lossless" },
      });
      cliContexts.push(ctx);
      const dir = tempDir("cortex-at4-lossless-");
      const file = join(dir, "notes.md");
      writeFileSync(file, "# Notizen\n\nAlte Fassung: Freigabe durch eine Person.\n", "utf8");
      const seeded = await commandIngestDir(parseArgv(["ingest-dir", dir, "--json"]), ctx);
      expect(Number(seeded.data["evidence"])).toBe(1);

      const activeIds = (): string[] =>
        ctx.engine.db
          .prepare(
            `SELECT id FROM evidence WHERE scope_id = ? AND status = 'active' ORDER BY seq ASC`,
          )
          .all<{ id: string }>(ctx.scopeId)
          .map((row) => row.id);
      const before = activeIds();
      expect(before).toHaveLength(1);

      // Same path, changed text → `supersede`. The deferred write is forced to
      // fail, so the fresh revision never lands on disk.
      writeFileSync(file, "# Notizen\n\nNeue Fassung: Freigabe durch zwei Personen.\n", "utf8");
      const engine = ctx.engine as unknown as { recordEvidenceBatch: unknown };
      const original = engine.recordEvidenceBatch;
      let attempts = 0;
      engine.recordEvidenceBatch = async () => {
        attempts += 1;
        throw new Error("batch write exploded");
      };
      let outcome;
      try {
        outcome = await commandIngestDir(parseArgv(["ingest-dir", dir, "--json"]), ctx);
      } finally {
        engine.recordEvidenceBatch = original;
      }
      expect(attempts).toBeGreaterThanOrEqual(1);
      expect(Number(outcome.data["failed"])).toBe(1);
      expect(String((outcome.data["failures"] as Json[])[0]?.error)).toContain(
        "batch write exploded",
      );

      // Zero data loss: no stale id was retracted before the write that replaces
      // it was durable, so the old revision is still the whole document.
      expect(activeIds()).toEqual(before);
      const recalled = await ctx.engine.recall({
        scopeId: ctx.scopeId,
        query: "Freigabe Person",
        k: 5,
      } as never);
      const recalledText = (recalled.items ?? []).map((item) => item.content).join("\n");
      expect(recalledText).toContain("Alte Fassung");
      expect(ctx.engine.listDocuments(ctx.scopeId).documents).toHaveLength(1);
    },
    120_000,
  );
});

// ---------------------------------------------------------------------------
// AT5 — an image-heavy Office file
// ---------------------------------------------------------------------------

describe("AT5 — image-heavy DOCX", () => {
  test(
    ">130 MiB of uncompressed media parses cleanly; tiny icons filtered, rasters SHA-deduped",
    async () => {
      const runtime = await startServer();
      const png = buildPng(96, 96);
      const huge = new Uint8Array(130 * 1024 * 1024);
      for (let index = 0; index < huge.length; index += 1) huge[index] = index % 251;
      const docx = buildDocx("Zephyrquartz Bildlastige Freigabe mit Anhang.", [
        { name: "word/media/huge.png", data: huge, compress: true },
        { name: "word/media/image1.png", data: png },
        { name: "word/media/image1-copy.png", data: png },
        { name: "word/media/icon.png", data: buildPng(16, 16) },
      ]);
      // The archive itself stays small; only the *uncompressed* media is huge.
      expect(docx.byteLength).toBeLessThan(5_000_000);

      const accepted = await uploadMultipart(runtime.url, [{ name: "imagery.docx", bytes: docx, type: DOCX_MIME }]);
      expect(accepted.status).toBe(202);
      const job = await waitForJob(runtime.url, String(accepted.json.jobId));
      expect(job.status).toBe("completed");
      expect(job.failedFiles).toBe(0);
      expect(job.evidenceCount).toBe(1);
      expect(job.mediaAttached).toBe(1);

      const plan = await call(runtime.url, "POST", "/v1/vision", {
        scopeId: DEFAULT_PRIVATE_SCOPE_ID,
        dryRun: true,
      });
      expect(plan.status).toBe(200);
      expect(Number(plan.json.imagesTotal)).toBe(1);
      const pending = runtime.engine.visionStore.listPendingImages(DEFAULT_PRIVATE_SCOPE_ID);
      expect(pending).toHaveLength(1);
      expect(Number(pending[0]?.width)).toBe(96);
      expect(Number(pending[0]?.height)).toBe(96);
    },
    300_000,
  );
});

// ---------------------------------------------------------------------------
// AT6 — a scanned PDF
// ---------------------------------------------------------------------------

describe("AT6 — scanned PDF", () => {
  test(
    "without Docling/OCR the file fails typed with pdf.no_extractable_text and 0 chunks",
    async () => {
      delete process.env.DOCLING_SERVICE_URL;
      const runtime = await startServer({ allowLocalOcr: false });
      const job = await withoutExternalBinaries(async () => {
        const accepted = await uploadMultipart(runtime.url, [
          { name: "scan.pdf", bytes: buildScannedPdfWithImage(), type: "application/pdf" },
        ]);
        expect(accepted.status).toBe(202);
        return waitForJob(runtime.url, String(accepted.json.jobId));
      });
      expect(job.status).toBe("completed");
      expect(job.failedFiles).toBe(1);
      expect(job.evidenceCount).toBe(0);
      expect((job.errors as Json[])[0]?.code).toBe("pdf.no_extractable_text");
      // No `_No extractable text._` placeholder, no glyph soup.
      expect(activeEvidenceRows(runtime.engine)).toBe(0);
      expect(await recallText(runtime.url, "extractable")).toBe("");
    },
    180_000,
  );

  test(
    "with Docling answering, the same scan imports clean Markdown and its image",
    async () => {
      const runtime = await startServer();
      const docling = Bun.serve({
        port: 0,
        hostname: "127.0.0.1",
        async fetch() {
          return new Response(
            JSON.stringify({
              markdown:
                "# Prüfprotokoll Quarzstativ\n\nErkannte Seite: Freigabe durch zwei Personen, Größe 42.",
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        },
      });
      process.env.DOCLING_SERVICE_URL = `http://127.0.0.1:${docling.port}/docling`;
      try {
        const accepted = await uploadMultipart(runtime.url, [
          { name: "scan.pdf", bytes: buildScannedPdfWithImage(), type: "application/pdf" },
        ]);
        expect(accepted.status).toBe(202);
        const job = await waitForJob(runtime.url, String(accepted.json.jobId));
        expect(job.status).toBe("completed");
        expect(job.failedFiles).toBe(0);
        expect(job.evidenceCount).toBeGreaterThanOrEqual(1);
        expect(job.mediaAttached).toBe(1);

        const recalled = await recallText(runtime.url, "Prüfprotokoll Freigabe");
        expect(recalled).toContain("Prüfprotokoll");
        expectCleanText(recalled);

        const plan = await call(runtime.url, "POST", "/v1/vision", {
          scopeId: DEFAULT_PRIVATE_SCOPE_ID,
          dryRun: true,
        });
        expect(Number(plan.json.imagesTotal)).toBe(1);
      } finally {
        docling.stop(true);
      }
    },
    180_000,
  );

  test(
    "`ocr: true` opts into bounded server OCR; explicit `ocr: false` keeps it off",
    async () => {
      const runtime = await startServer();
      // Fake poppler/tesseract: the same contract the real binaries honour
      // (`pdftoppm <prefix>` writes `<prefix>-N.png`, `tesseract <img> stdout`).
      const fakeBin = tempDir("cortex-fake-ocr-bin-");
      const pdftoppm = join(fakeBin, "pdftoppm");
      writeFileSync(
        pdftoppm,
        [
          "#!/bin/sh",
          'prefix=""',
          'for arg in "$@"; do prefix="$arg"; done',
          'printf png > "$prefix-1.png"',
          "exit 0",
          "",
        ].join("\n"),
        { mode: 0o755 },
      );
      const tesseract = join(fakeBin, "tesseract");
      writeFileSync(
        tesseract,
        [
          "#!/bin/sh",
          'echo "Seite eins: Prüfprotokoll Quarzstativ, Freigabe durch zwei Personen."',
          "exit 0",
          "",
        ].join("\n"),
        { mode: 0o755 },
      );
      process.env.PATH = `${fakeBin}:${process.env.PATH ?? ""}`;
      delete process.env.DOCLING_SERVICE_URL;

      // Explicitly disabled: no OCR, fail closed exactly as before.
      const withoutOcr = await uploadMultipart(
        runtime.url,
        [{ name: "plain-scan.pdf", bytes: buildScannedPdfWithImage(), type: "application/pdf" }],
        { ocr: "false" },
      );
      expect(withoutOcr.status).toBe(202);
      const plainJob = await waitForJob(runtime.url, String(withoutOcr.json.jobId));
      expect(plainJob.failedFiles).toBe(1);
      expect((plainJob.errors as Json[])[0]?.code).toBe("pdf.no_extractable_text");

      // Opt-in: `ocr: true` reaches `parseDocument({ allowLocalOcr: true })`.
      const withOcr = await uploadMultipart(
        runtime.url,
        [{ name: "ocr-scan.pdf", bytes: buildScannedPdfWithImage(), type: "application/pdf" }],
        { ocr: "true" },
      );
      expect(withOcr.status).toBe(202);
      const ocrJob = await waitForJob(runtime.url, String(withOcr.json.jobId));
      expect(ocrJob.failedFiles).toBe(0);
      expect(ocrJob.evidenceCount).toBeGreaterThanOrEqual(1);
      const recalled = await recallText(runtime.url, "Prüfprotokoll Quarzstativ");
      expect(recalled).toContain("Prüfprotokoll");
      expectCleanText(recalled);
    },
    180_000,
  );
});

// ---------------------------------------------------------------------------
// AT7 — the mixed-format corpus through the real CLI
// ---------------------------------------------------------------------------

describe("AT7 — mixed-format ZIP through cortex ingest-dir", () => {
  test(
    "bounded batches, checkpoint resume, no duplicate document, no PDF gibberish",
    async () => {
      const runtime = await startServer();
      const corpus = writeCorpusZip();

      const args = [
        "ingest-dir",
        corpus.zipPath,
        "--daemon",
        runtime.url,
        "--checkpoint",
        corpus.checkpoint,
        "--chunk",
        "--dedupe-content",
        "--batch-files",
        "2",
        "--json",
      ];
      const first = await cli(args, cliEnv());
      expect(first.exitCode).toBe(0);
      const firstData = parseCliJson(first);
      expect(firstData.files).toBe(corpus.files.length);
      expect(firstData.failed).toBe(0);
      expect(Number(firstData.batches)).toBeGreaterThan(1);
      expect(Number(firstData.duplicates)).toBeGreaterThanOrEqual(1);
      expect(Number(firstData.mediaAttached)).toBeGreaterThanOrEqual(1);

      // One document per real file: the `doc (1).docx` copy collapsed onto the
      // docx already in the scope (whichever of the two the ZIP yields first).
      const listed = await documents(runtime.url);
      expect(listed.total).toBe(4);
      const uris = (listed.documents as Json[]).map((entry) => String(entry.sourceUri ?? ""));
      expect(uris.filter((uri) => uri.endsWith(".docx"))).toHaveLength(1);
      expect(uris.filter((uri) => uri.endsWith(".pdf"))).toHaveLength(1);

      // The embedded PNG is registered, and the PDF text is clean.
      const plan = await call(runtime.url, "POST", "/v1/vision", {
        scopeId: DEFAULT_PRIVATE_SCOPE_ID,
        dryRun: true,
      });
      expect(Number(plan.json.imagesTotal)).toBeGreaterThanOrEqual(1);
      const recalled = await recallText(runtime.url, "Zephyrquartz Quarzstative Standardy ORD-7781", 12);
      expect(recalled).toContain("ORD-7781");
      expectCleanText(recalled);
      const sheet = await recallText(runtime.url, "Quarzmonat Umsatz 4242", 5);
      expect(sheet).toContain("Quarzmonat");

      // Rerun: the checkpoint skips every finished entry, nothing is re-ingested.
      const second = await cli(args, cliEnv());
      expect(second.exitCode).toBe(0);
      const secondData = parseCliJson(second);
      expect(Number(secondData.skippedCheckpoint)).toBe(corpus.files.length);
      expect(Number(secondData.evidence)).toBe(0);
      expect(Number(secondData.failed)).toBe(0);
      expect((await documents(runtime.url)).total).toBe(4);
    },
    300_000,
  );

  test(
    "a --reconcile flag is validated and forwarded instead of silently accepted",
    async () => {
      const runtime = await startServer();
      const root = tempDir("cortex-at7-flag-");
      const zipPath = join(root, "flag.zip");
      writeFileSync(
        zipPath,
        buildZip([
          { name: "docs/notes.md", data: text("# Notizen\n\nFreigabe durch zwei Personen.") },
        ]),
      );

      const ok = await cli(
        ["ingest-dir", zipPath, "--daemon", runtime.url, "--reconcile", "attach_media", "--json"],
        cliEnv(),
      );
      expect(ok.exitCode).toBe(0);
      expect(parseCliJson(ok).reconcile).toBe("attach_media");

      const bad = await cli(
        ["ingest-dir", zipPath, "--daemon", runtime.url, "--reconcile", "sideways", "--json"],
        cliEnv(),
      );
      expect(bad.exitCode).not.toBe(0);
      expect(`${bad.stderr}${bad.stdout}`).toContain("sideways");
    },
    120_000,
  );
});

// ---------------------------------------------------------------------------
// B1 — tombstone-aware raw reconciliation (OB-09 stays sacred)
// ---------------------------------------------------------------------------

describe("B1 — tombstone-aware raw reconciliation", () => {
  test(
    "supersede: a tombstoned replacement keeps the active Markdown and attaches media",
    async () => {
      const runtime = await startServer();
      const body = "Zephyrquartz Freigabe: vier Augen, zwei Regionen, Quarzstativ.";
      const docx = buildDocx(body, [
        { name: "word/media/image1.png", data: buildPng(96, 96) },
      ]);
      const first = await uploadMultipart(runtime.url, [
        { name: "doc.docx", bytes: docx, type: DOCX_MIME },
      ]);
      expect(first.status).toBe(202);
      const firstJob = await waitForJob(runtime.url, String(first.json.jobId));
      expect(firstJob.status).toBe("completed");

      const forgotten = await call(runtime.url, "DELETE", "/v1/documents", {
        scopeId: DEFAULT_PRIVATE_SCOPE_ID,
        sourceUri: "upload://doc.docx",
        reason: "B1 tombstone fixture",
      });
      expect(forgotten.json.success).toBe(true);
      const tombstoneCount = (): number =>
        Number(
          runtime.engine.db
            .prepare("SELECT COUNT(*) AS n FROM tombstones WHERE scope_id = ?")
            .get<{ n: number }>(DEFAULT_PRIVATE_SCOPE_ID)?.n ?? 0,
        );
      const tombstonesBefore = tombstoneCount();
      expect(tombstonesBefore).toBeGreaterThan(0);

      const interim = `> Collection: Interim\n> Source: doc.docx\n\n# Zwischenfassung\n\n${body}\n`;
      const seeded = await uploadMultipart(runtime.url, [
        { name: "doc.md", bytes: text(interim), type: "text/markdown" },
      ]);
      expect(seeded.status).toBe(202);
      const seededJob = await waitForJob(runtime.url, String(seeded.json.jobId));
      const markdownId = String(
        ((seededJob.items as Json[])[0]?.evidenceIds as string[] | undefined)?.[0] ?? "",
      );
      expect(markdownId.length).toBeGreaterThan(0);

      const raw = await uploadMultipart(
        runtime.url,
        [{ name: "doc.docx", bytes: docx, type: DOCX_MIME }],
        { reconcile: "supersede" },
      );
      expect(raw.status).toBe(202);
      const job = await waitForJob(runtime.url, String(raw.json.jobId));
      expect(job.status).toBe("completed");
      expect(job.blockedFiles).toBeGreaterThan(0);
      expect(job.mediaAttached).toBe(1);
      expect(tombstoneCount()).toBe(tombstonesBefore);
      const receipt = (job.items as Json[])[0];
      expect(receipt?.duplicateOf).toBe("upload://doc.md");
      expect(
        (receipt?.warnings as string[]).some((warning) =>
          warning.includes("replacement text blocked by value-keyed tombstone"),
        ),
      ).toBe(true);
      expect(Number(job.warningFiles)).toBeGreaterThanOrEqual(1);

      const listed = await documents(runtime.url);
      expect(listed.total).toBe(1);
      expect(String((listed.documents as Json[])[0]?.sourceUri)).toBe("upload://doc.md");
      const active = runtime.engine.db
        .prepare("SELECT status FROM evidence WHERE id = ?")
        .get<{ status: string }>(markdownId);
      expect(active?.status).toBe("active");

      const plan = await call(runtime.url, "POST", "/v1/vision", {
        scopeId: DEFAULT_PRIVATE_SCOPE_ID,
        dryRun: true,
      });
      expect(plan.status).toBe(200);
      expect(Number(plan.json.imagesTotal)).toBe(1);
      const pending = runtime.engine.visionStore.listPendingImages(DEFAULT_PRIVATE_SCOPE_ID);
      expect(pending).toHaveLength(1);
      expect(String(pending[0]?.parentSourceUri)).toBe("upload://doc.md");
    },
    180_000,
  );

  test(
    "insert: a tombstone-blocked raw file attaches media to an active canonical sibling",
    async () => {
      const runtime = await startServer();
      const body = "Zephyrquartz Zweitfassung: zwei Personen, zwei Regionen, Quarzstativ.";
      const docx = buildDocx(body, [
        { name: "word/media/image1.png", data: buildPng(96, 96) },
      ]);
      const first = await uploadMultipart(runtime.url, [
        { name: "other.docx", bytes: docx, type: DOCX_MIME },
      ]);
      expect(first.status).toBe(202);
      expect((await waitForJob(runtime.url, String(first.json.jobId))).status).toBe("completed");
      const forgotten = await call(runtime.url, "DELETE", "/v1/documents", {
        scopeId: DEFAULT_PRIVATE_SCOPE_ID,
        sourceUri: "upload://other.docx",
        reason: "B1 insert tombstone fixture",
      });
      expect(forgotten.json.success).toBe(true);

      const interim = `> Source: other.docx\n\n# Tomaten im Garten\n\nVöllig anderer Text über Tomaten, Kompost und den Schuppen im Garten.\n`;
      const seeded = await uploadMultipart(runtime.url, [
        { name: "other.md", bytes: text(interim), type: "text/markdown" },
      ]);
      expect(seeded.status).toBe(202);
      await waitForJob(runtime.url, String(seeded.json.jobId));

      const raw = await uploadMultipart(runtime.url, [
        { name: "other.docx", bytes: docx, type: DOCX_MIME },
      ]);
      expect(raw.status).toBe(202);
      const job = await waitForJob(runtime.url, String(raw.json.jobId));
      expect(job.status).toBe("completed");
      expect(job.evidenceCount).toBe(0);
      expect(job.blockedFiles).toBeGreaterThan(0);
      expect(job.mediaAttached).toBe(1);
      const receipt = (job.items as Json[])[0];
      expect(receipt?.duplicateOf).toBe("upload://other.md");
      expect(
        (receipt?.warnings as string[]).some((warning) =>
          warning.includes(
            "content blocked by value-keyed tombstone; attached embedded media to active canonical document upload://other.md",
          ),
        ),
      ).toBe(true);

      const listed = await documents(runtime.url);
      expect(listed.total).toBe(1);
      expect(String((listed.documents as Json[])[0]?.sourceUri)).toBe("upload://other.md");
      const configPlan = await call(runtime.url, "POST", "/v1/vision", {
        scopeId: DEFAULT_PRIVATE_SCOPE_ID,
        dryRun: true,
      });
      expect(Number(configPlan.json.imagesTotal)).toBe(1);
    },
    180_000,
  );

  test(
    "insert: a tombstone-blocked raw file with no active sibling warns about a fresh scope",
    async () => {
      const runtime = await startServer();
      const body = "Zephyrquartz Orphan: ein Dokument ohne aktiven Geschwistertext.";
      const docx = buildDocx(body);
      const first = await uploadMultipart(runtime.url, [
        { name: "orphan.docx", bytes: docx, type: DOCX_MIME },
      ]);
      expect(first.status).toBe(202);
      await waitForJob(runtime.url, String(first.json.jobId));
      await call(runtime.url, "DELETE", "/v1/documents", {
        scopeId: DEFAULT_PRIVATE_SCOPE_ID,
        sourceUri: "upload://orphan.docx",
        reason: "B1 orphan tombstone fixture",
      });

      const raw = await uploadMultipart(runtime.url, [
        { name: "orphan.docx", bytes: docx, type: DOCX_MIME },
      ]);
      expect(raw.status).toBe(202);
      const job = await waitForJob(runtime.url, String(raw.json.jobId));
      expect(job.status).toBe("completed");
      expect(job.evidenceCount).toBe(0);
      expect(job.blockedFiles).toBeGreaterThan(0);
      const receipt = (job.items as Json[])[0];
      expect(
        (receipt?.warnings as string[]).some((warning) =>
          warning.includes(
            "content blocked by value-keyed tombstone in this scope; create a fresh scope with 'cortex scopes create <id>'",
          ),
        ),
      ).toBe(true);
      expect((await documents(runtime.url)).total).toBe(0);
    },
    180_000,
  );
});

// ---------------------------------------------------------------------------
// B2 — auto-OCR defaults on server-side; explicit disable still works
// ---------------------------------------------------------------------------

describe("B2 — server-side OCR default", () => {
  test(
    "scanned PDFs OCR by default; ocr:false and allowLocalOcr:false disable it",
    async () => {
      const runtime = await startServer();
      delete process.env.DOCLING_SERVICE_URL;
      installFakeOcrBinaries();

      const scanned = buildScannedPdfWithImage();
      const byDefault = await uploadMultipart(runtime.url, [
        { name: "auto-scan.pdf", bytes: scanned, type: "application/pdf" },
      ]);
      expect(byDefault.status).toBe(202);
      const ocrJob = await waitForJob(runtime.url, String(byDefault.json.jobId));
      expect(ocrJob.status).toBe("completed");
      expect(ocrJob.failedFiles).toBe(0);
      expect(ocrJob.evidenceCount).toBeGreaterThanOrEqual(1);
      expect(await recallText(runtime.url, "Prüfprotokoll Quarzstativ")).toContain(
        "Prüfprotokoll",
      );

      const disabled = await uploadMultipart(
        runtime.url,
        [{ name: "no-scan.pdf", bytes: scanned, type: "application/pdf" }],
        { ocr: "false" },
      );
      expect(disabled.status).toBe(202);
      const disabledJob = await waitForJob(runtime.url, String(disabled.json.jobId));
      expect(disabledJob.status).toBe("completed");
      expect(disabledJob.failedFiles).toBe(1);
      expect((disabledJob.errors as Json[])[0]?.code).toBe("pdf.no_extractable_text");

      const optionOff = await startServer({ allowLocalOcr: false });
      const fromOption = await uploadMultipart(optionOff.url, [
        { name: "option-off.pdf", bytes: scanned, type: "application/pdf" },
      ]);
      expect(fromOption.status).toBe(202);
      const optionJob = await waitForJob(optionOff.url, String(fromOption.json.jobId));
      expect(optionJob.failedFiles).toBe(1);
      expect((optionJob.errors as Json[])[0]?.code).toBe("pdf.no_extractable_text");
    },
    180_000,
  );

  test(
    "POST /v1/ingest/dir preserves explicit ocr:false (and defaults on without it)",
    async () => {
      delete process.env.DOCLING_SERVICE_URL;
      installFakeOcrBinaries();
      const root = tempDir("cortex-b2-dir-");
      writeFileSync(join(root, "dir-scan.pdf"), buildScannedPdfWithImage());
      const runtime = await startServer({ ingestDirs: [root] });

      const disabled = await call(runtime.url, "POST", "/v1/ingest/dir", {
        path: root,
        ocr: false,
      });
      expect(disabled.status).toBe(202);
      const disabledJob = await waitForJob(runtime.url, String(disabled.json.jobId));
      expect(disabledJob.status).toBe("completed");
      expect(disabledJob.failedFiles).toBe(1);
      expect(disabledJob.evidenceCount).toBe(0);
      expect((disabledJob.errors as Json[])[0]?.code).toBe("pdf.no_extractable_text");

      const byDefault = await call(runtime.url, "POST", "/v1/ingest/dir", { path: root });
      expect(byDefault.status).toBe(202);
      const ocrJob = await waitForJob(runtime.url, String(byDefault.json.jobId));
      expect(ocrJob.status).toBe("completed");
      expect(ocrJob.failedFiles).toBe(0);
      expect(ocrJob.evidenceCount).toBeGreaterThanOrEqual(1);
      expect(await recallText(runtime.url, "Prüfprotokoll Quarzstativ")).toContain(
        "Prüfprotokoll",
      );
    },
    180_000,
  );
});

// ---------------------------------------------------------------------------
// B3 — zero copy-suffix / ZIP duplicates through the real CLI
// ---------------------------------------------------------------------------

describe("B3 — ZIP content dedupe default and copy-suffix collapse", () => {
  test(
    "cortex ingest-dir <zip> --daemon --chunk collapses guide + copies to one document",
    async () => {
      const runtime = await startServer();
      const root = tempDir("cortex-b3-zip-");
      const zipPath = join(root, "documents.zip");
      const body = "Zephyrquartz Handbuch: Freigabe durch zwei Personen, Quarzstativ.";
      const docx = buildDocx(body, [
        { name: "word/media/image1.png", data: buildPng(96, 96) },
      ]);
      writeFileSync(
        zipPath,
        buildZip([
          { name: "documents/guide.docx", data: docx },
          { name: "documents/guide (1).docx", data: docx },
          { name: "documents/guide - Kopie.docx", data: docx },
          { name: "documents/renamed-copy.docx", data: docx },
        ]),
      );

      const result = await cli(
        ["ingest-dir", zipPath, "--daemon", runtime.url, "--chunk", "--json"],
        cliEnv(),
      );
      expect(result.exitCode).toBe(0);
      const data = parseCliJson(result);
      expect(Number(data.files)).toBe(4);
      expect(Number(data.failed)).toBe(0);
      expect(Number(data.evidence)).toBeGreaterThanOrEqual(1);
      expect(Number(data.duplicates)).toBeGreaterThanOrEqual(3);
      expect(Number(data.mediaAttached)).toBeGreaterThanOrEqual(1);

      const listed = await documents(runtime.url);
      expect(listed.total).toBe(1);
      expect(String((listed.documents as Json[])[0]?.sourceUri)).toContain("guide");
      const plan = await call(runtime.url, "POST", "/v1/vision", {
        scopeId: DEFAULT_PRIVATE_SCOPE_ID,
        dryRun: true,
      });
      expect(Number(plan.json.imagesTotal)).toBe(1);
    },
    180_000,
  );

  test("--no-dedupe-content disables the .zip content-dedupe default locally", async () => {
    const root = tempDir("cortex-b3-flag-");
    const zipPath = join(root, "twins.zip");
    const body = "# Quarzstativ\n\nIdentical body text for the zip content-dedupe default.\n";
    writeFileSync(
      zipPath,
      buildZip([
        { name: "docs/alpha.md", data: text(body) },
        { name: "docs/beta.md", data: text(body) },
      ]),
    );
    const withDefault = await cli(
      ["ingest-dir", zipPath, "--json"],
      cliEnv({
        CORTEX_DATA_DIR: tempDir("cortex-b3-flag-default-"),
        CORTEX_PRINCIPAL_ID: "agent:b3-default",
      }),
    );
    expect(withDefault.exitCode).toBe(0);
    expect(Number(parseCliJson(withDefault).evidence)).toBe(1);

    const withFlag = await cli(
      ["ingest-dir", zipPath, "--no-dedupe-content", "--json"],
      cliEnv({
        CORTEX_DATA_DIR: tempDir("cortex-b3-flag-off-"),
        CORTEX_PRINCIPAL_ID: "agent:b3-flag-off",
      }),
    );
    expect(withFlag.exitCode).toBe(0);
    expect(Number(parseCliJson(withFlag).evidence)).toBe(2);
  }, 60_000);

  test(
    "local commandIngestDir attaches media for an uncommitted in-job copy-suffix sibling",
    async () => {
      const ctx = openCliContext({
        dataDir: tempDir("cortex-b3-local-data-"),
        env: { CORTEX_PRINCIPAL_ID: "agent:b3-local-copy" },
      });
      cliContexts.push(ctx);
      const dir = tempDir("cortex-b3-local-");
      mkdirSync(join(dir, "docs"), { recursive: true });
      const body = "Zephyrquartz Laborfreigabe: zwei Personen, zwei Regionen, Quarzstativ.";
      const docx = buildDocx(body, [
        { name: "word/media/image1.png", data: buildPng(96, 96) },
      ]);
      const parsed = await parseDocument(docx, "labor.docx");
      // `docs/labor.md` sorts before `labor (1).docx`, so the canonical sibling
      // is still buffered when the copy suffix arrives.
      writeFileSync(join(dir, "docs", "labor.md"), `${parsed.markdown}\n`, "utf8");
      writeFileSync(join(dir, "labor (1).docx"), docx);

      const outcome = await commandIngestDir(parseArgv(["ingest-dir", dir, "--json"]), ctx);
      expect(Number(outcome.data["failed"])).toBe(0);
      expect(Number(outcome.data["evidence"])).toBe(1);
      expect(Number(outcome.data["mediaAttached"])).toBe(1);
      const listed = ctx.engine.listDocuments(ctx.scopeId);
      expect(listed.documents.length).toBe(1);
      expect(String(listed.documents[0]?.sourceUri)).toContain("docs/labor.md");
      const pending = ctx.engine.visionStore.listPendingImages(ctx.scopeId);
      expect(pending).toHaveLength(1);
      expect(String(pending[0]?.parentSourceUri)).toContain("docs/labor.md");
    },
    120_000,
  );
});

// ---------------------------------------------------------------------------
// B4 — a mid-run auto-enrich trigger schedules exactly one follow-up pass
// ---------------------------------------------------------------------------

describe("B4 — auto-enrich pending rerun", () => {
  test(
    "a trigger during a running enrichment job enriches trailing chunks on completion",
    async () => {
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      let firstStarted!: () => void;
      const started = new Promise<void>((resolve) => {
        firstStarted = resolve;
      });
      let blocked = false;
      const llm = mockCompilerLlm({
        async onCall() {
          if (!blocked) {
            blocked = true;
            firstStarted();
            await gate;
          }
        },
      });
      const runtime = await startServer({ compilerLlm: llm.client });
      delete process.env.CORTEX_AUTO_ENRICH;

      const seed = await uploadMultipart(runtime.url, [
        {
          name: "seed.md",
          bytes: text("# Seed\n\nSeedmarker enrichment baseline prose about Frankfurt failover and replication across regions."),
          type: "text/markdown",
        },
      ]);
      expect(seed.status).toBe(202);
      expect((await waitForJob(runtime.url, String(seed.json.jobId))).evidenceCount).toBeGreaterThan(0);

      process.env.CORTEX_AUTO_ENRICH = "on";
      const manual = await call(runtime.url, "POST", "/v1/enrich", {
        scope: DEFAULT_PRIVATE_SCOPE_ID,
        concurrency: 1,
      });
      expect(manual.status).toBe(202);
      await started;

      const late = await uploadMultipart(runtime.url, [
        {
          name: "late.md",
          bytes: text(
            "# Late\n\nLatetoken trailing batch prose about Quarzstativ, Frankfurt and two replicated regions.",
          ),
          type: "text/markdown",
        },
      ]);
      expect(late.status).toBe(202);
      const lateJob = await waitForJob(runtime.url, String(late.json.jobId));
      expect(lateJob.status).toBe("completed");

      release();
      const listed = await waitForGraphComplete(runtime.url, 30_000);
      expect((listed.coverage as Json).graphComplete).toBe(true);
      expect(Number((listed.coverage as Json).unenrichedChunks)).toBe(0);
      expect(llm.prompts.some((prompt) => prompt.includes("Latetoken"))).toBe(true);
    },
    180_000,
  );
});

// ---------------------------------------------------------------------------
// B5 — full vision draining and truthful imagesRemaining
// ---------------------------------------------------------------------------

describe("B5 — vision drain and imagesRemaining", () => {
  async function seedPendingImages(runtime: Runtime, count: number): Promise<void> {
    const parentUpload = await uploadMultipart(runtime.url, [
      {
        name: "album.md",
        bytes: text("# Album\n\nImage provenance parent document for vision backfill."),
        type: "text/markdown",
      },
    ]);
    expect(parentUpload.status).toBe(202);
    const parentJob = await waitForJob(runtime.url, String(parentUpload.json.jobId));
    const parentId = String(((parentJob.items as Json[])[0]?.evidenceIds as string[])[0]);
    const pngBase64 = Buffer.from(buildPng(96, 96)).toString("base64");
    for (let index = 0; index < count; index += 1) {
      const sha256 = index.toString(16).padStart(4, "0").repeat(16);
      runtime.engine.visionStore.registerImage({
        scopeId: DEFAULT_PRIVATE_SCOPE_ID,
        parentEvidenceId: parentId,
        parentSourceUri: "upload://album.md",
        imageSha256: sha256,
        mimeType: "image/png",
        byteLength: 1024,
        dataBase64: pngBase64,
        mediaName: `img-${index + 1}.png`,
      });
    }
    expect(
      runtime.engine.visionStore.countPendingImages(DEFAULT_PRIVATE_SCOPE_ID),
    ).toBe(count);
  }

  test(
    "POST /v1/vision without maxImages drains all 120 pending images to 0 remaining",
    async () => {
      const runtime = await startServer();
      await seedPendingImages(runtime, 120);
      const started = await call(runtime.url, "POST", "/v1/vision", {
        scopeId: DEFAULT_PRIVATE_SCOPE_ID,
        concurrency: 8,
      });
      expect(started.status).toBe(202);
      const settled = await waitForVisionJob(runtime.url, String(started.json.jobId), 120_000);
      expect(settled.status).toBe("completed");
      expect(settled.imagesCaptioned).toBe(120);
      expect(settled.imagesRemaining).toBe(0);
    },
    180_000,
  );

  test(
    "bounded maxImages 15 captions 15 and reports 105 remaining; a full rerun drains them",
    async () => {
      const runtime = await startServer();
      await seedPendingImages(runtime, 120);
      const bounded = await call(runtime.url, "POST", "/v1/vision", {
        scopeId: DEFAULT_PRIVATE_SCOPE_ID,
        concurrency: 8,
        maxImages: 15,
      });
      expect(bounded.status).toBe(202);
      const boundedJob = await waitForVisionJob(runtime.url, String(bounded.json.jobId), 60_000);
      expect(boundedJob.status).toBe("completed");
      expect(boundedJob.imagesCaptioned).toBe(15);
      expect(boundedJob.imagesRemaining).toBe(105);

      const full = await call(runtime.url, "POST", "/v1/vision", {
        scopeId: DEFAULT_PRIVATE_SCOPE_ID,
        concurrency: 8,
      });
      expect(full.status).toBe(202);
      const fullJob = await waitForVisionJob(runtime.url, String(full.json.jobId), 120_000);
      expect(fullJob.status).toBe("completed");
      expect(fullJob.imagesCaptioned).toBe(105);
      expect(fullJob.imagesRemaining).toBe(0);
    },
    180_000,
  );
});

// ---------------------------------------------------------------------------
// B6 — vision captions fold under the parent and auto-enrich automatically
// ---------------------------------------------------------------------------

describe("B6 — auto-enrich after vision backfill", () => {
  test(
    "captioning embedded images keeps totalDocuments 1 and enriches the caption chunks",
    async () => {
      process.env.CORTEX_AUTO_ENRICH = "on";
      delete process.env.DOCLING_SERVICE_URL;
      const llm = mockCompilerLlm();
      const runtime = await startServer({ compilerLlm: llm.client });
      const body = "Zephyrquartz Freigabe: vier Augen, zwei Regionen, Quarzstativ.";
      const docx = buildDocx(body, [
        { name: "word/media/image1.png", data: buildPng(96, 96) },
      ]);
      const uploaded = await uploadMultipart(runtime.url, [
        { name: "vision-doc.docx", bytes: docx, type: DOCX_MIME },
      ]);
      expect(uploaded.status).toBe(202);
      const ingestJob = await waitForJob(runtime.url, String(uploaded.json.jobId));
      expect(ingestJob.status).toBe("completed");
      expect(ingestJob.mediaAttached).toBe(1);
      await waitForGraphComplete(runtime.url, 30_000);
      const promptsBeforeVision = llm.prompts.length;

      const vision = await call(runtime.url, "POST", "/v1/vision", {
        scopeId: DEFAULT_PRIVATE_SCOPE_ID,
        concurrency: 2,
      });
      expect(vision.status).toBe(202);
      const visionJob = await waitForVisionJob(runtime.url, String(vision.json.jobId), 60_000);
      expect(visionJob.status).toBe("completed");
      expect(visionJob.imagesCaptioned).toBe(1);
      expect(visionJob.imagesRemaining).toBe(0);

      const listed = await waitForGraphComplete(runtime.url, 30_000);
      expect(listed.total).toBe(1);
      expect((listed.coverage as Json).graphComplete).toBe(true);
      expect(Number((listed.coverage as Json).unenrichedChunks)).toBe(0);
      expect(await recallText(runtime.url, "Captioniumbridge failover")).toContain(
        "Captioniumbridge",
      );
      expect(
        llm.prompts
          .slice(promptsBeforeVision)
          .some((prompt) => prompt.includes("Captioniumbridge")),
      ).toBe(true);
    },
    180_000,
  );
});

// ---------------------------------------------------------------------------
// F1 — retryFailed, truncated-JSON telemetry and dry-run planning
// ---------------------------------------------------------------------------

async function seedVisionImages(
  runtime: Runtime,
  names: string[],
  shaPrefixes: string[],
): Promise<{ parentId: string; pngBase64: string }> {
  const pngBase64 = Buffer.from(buildPng(96, 96)).toString("base64");
  const parentUpload = await uploadMultipart(runtime.url, [
    {
      name: names[0] ?? "album.md",
      bytes: text("# Album\n\nImage provenance parent document for vision retry proof."),
      type: "text/markdown",
    },
  ]);
  expect(parentUpload.status).toBe(202);
  const parentJob = await waitForJob(runtime.url, String(parentUpload.json.jobId));
  const parentId = String(((parentJob.items as Json[])[0]?.evidenceIds as string[])[0]);
  const parentSourceUri = `upload://${names[0] ?? "album.md"}`;
  for (let index = 0; index < shaPrefixes.length; index += 1) {
    runtime.engine.visionStore.registerImage({
      scopeId: DEFAULT_PRIVATE_SCOPE_ID,
      parentEvidenceId: parentId,
      parentSourceUri,
      imageSha256: (shaPrefixes[index] as string).repeat(64),
      mimeType: "image/png",
      byteLength: 1024,
      dataBase64: pngBase64,
      mediaName: `img-${index + 1}.png`,
    });
  }
  return { parentId, pngBase64 };
}

describe("F1 — vision retryFailed and truncated-JSON telemetry", () => {
  test(
    "retryFailed retries only the failed image, dryRun plans it, and salvage telemetry is exposed",
    async () => {
      const flaky = flakyVisionClient(1);
      const runtime = await startServer({ visionClient: flaky.client });
      await seedVisionImages(runtime, ["retry-parent.md"], ["a", "b"]);

      // First run: one image succeeds, one fails on the provider 500.
      const started = await call(runtime.url, "POST", "/v1/vision", {
        scopeId: DEFAULT_PRIVATE_SCOPE_ID,
        concurrency: 1,
      });
      expect(started.status).toBe(202);
      const first = await waitForVisionJob(runtime.url, String(started.json.jobId));
      expect(first.status).toBe("completed");
      expect(first.imagesTotal).toBe(2);
      expect(first.imagesCaptioned).toBe(1);
      expect(first.imagesFailed).toBe(1);
      expect(first.imagesRemaining).toBe(0);
      expect(first.modelCalls).toBe(2);
      expect(first.salvagedFromTruncatedJson).toBe(1);
      expect(flaky.calls()).toBe(2);

      const coverage = await call(
        runtime.url,
        "GET",
        `/v1/vision/status?scope=${encodeURIComponent(DEFAULT_PRIVATE_SCOPE_ID)}`,
      );
      expect((coverage.json.visionCoverage as Json).imagesFailed).toBe(1);
      expect((coverage.json.visionCoverage as Json).imagesPending).toBe(0);
      expect((coverage.json.visionCoverage as Json).visionComplete).toBe(false);
      expect(coverage.json.salvagedFromTruncatedJson).toBe(1);

      // A dry run with retryFailed plans exactly the failed image.
      const dryRetry = await call(runtime.url, "POST", "/v1/vision", {
        scopeId: DEFAULT_PRIVATE_SCOPE_ID,
        dryRun: true,
        retryFailed: true,
      });
      expect(dryRetry.status).toBe(200);
      expect(Number(dryRetry.json.imagesTotal)).toBe(1);
      expect(Number(dryRetry.json.modelCalls)).toBe(1);

      // Live retry: only the failed image is re-captioned (2 + 1 total calls).
      const retried = await call(runtime.url, "POST", "/v1/vision", {
        scopeId: DEFAULT_PRIVATE_SCOPE_ID,
        concurrency: 1,
        retryFailed: true,
      });
      expect(retried.status).toBe(202);
      expect(retried.json.retryFailed).toBe(true);
      const second = await waitForVisionJob(runtime.url, String(retried.json.jobId));
      expect(second.status).toBe("completed");
      expect(second.imagesTotal).toBe(1);
      expect(second.imagesCaptioned).toBe(1);
      expect(second.imagesFailed).toBe(0);
      expect(second.imagesRemaining).toBe(0);
      expect(second.modelCalls).toBe(1);
      expect(second.retryFailed).toBe(true);
      expect(flaky.calls()).toBe(3);

      const after = await call(
        runtime.url,
        "GET",
        `/v1/vision/status?scope=${encodeURIComponent(DEFAULT_PRIVATE_SCOPE_ID)}`,
      );
      expect((after.json.visionCoverage as Json).imagesFailed).toBe(0);
      expect((after.json.visionCoverage as Json).imagesPending).toBe(0);
      expect((after.json.visionCoverage as Json).visionComplete).toBe(true);
    },
    120_000,
  );
});

// ---------------------------------------------------------------------------
// F2 — graph stats folds `vision://` captions under the parent document
// ---------------------------------------------------------------------------

describe("F2 — canonical document count in graph stats", () => {
  test(
    "GET /v1/graph?mode=stats reports the same document count as GET /v1/documents after captions",
    async () => {
      const runtime = await startServer();
      await seedVisionImages(runtime, ["stats-parent.md"], ["c", "d"]);

      const started = await call(runtime.url, "POST", "/v1/vision", {
        scopeId: DEFAULT_PRIVATE_SCOPE_ID,
        concurrency: 2,
      });
      expect(started.status).toBe(202);
      const visionJob = await waitForVisionJob(runtime.url, String(started.json.jobId));
      expect(visionJob.status).toBe("completed");
      expect(visionJob.imagesCaptioned).toBe(2);

      // Two derived `vision://` caption rows now exist under the single parent.
      const captionRows = runtime.engine.db
        .prepare(
          `SELECT COUNT(*) AS c FROM evidence
            WHERE scope_id = ? AND status = 'active' AND source_uri LIKE 'vision://%'`,
        )
        .get<{ c: number }>(DEFAULT_PRIVATE_SCOPE_ID);
      expect(Number(captionRows?.c ?? 0)).toBe(2);

      const listed = await documents(runtime.url);
      expect(listed.total).toBe(1);

      const single = await call(
        runtime.url,
        "GET",
        `/v1/graph?mode=stats&scope=${encodeURIComponent(DEFAULT_PRIVATE_SCOPE_ID)}`,
      );
      expect(single.status).toBe(200);
      expect((single.json.stats as Json).documents).toBe(listed.total);
      expect((single.json.stats as Json).documents).toBe(1);

      const wildcard = await call(runtime.url, "GET", "/v1/graph?mode=stats");
      expect(wildcard.status).toBe(200);
      expect((wildcard.json.stats as Json).documents).toBe(1);
    },
    120_000,
  );
});
