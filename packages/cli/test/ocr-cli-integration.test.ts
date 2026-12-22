/**
 * CLI OCR wiring — hermetic integration through the real commands.
 *
 * Every path uses a local mock OpenAI-compatible OCR endpoint and a fake
 * `pdftoppm` on a temp PATH with **no** `tesseract`, so an external OCR role
 * keeps local OCR available without either real binary package:
 *
 *   1. `cortex ingest-file <scan.pdf> --ocr` parses through the endpoint and
 *      stores clean evidence with safe provenance metadata;
 *   2. `cortex ingest-dir <dir> --ocr` (local SQLite) forwards the same safe
 *      provenance into signed Evidence metadata;
 *   3. `cortex ingest-dir <dir> --daemon <url> --local-parse --ocr` uploads
 *      clean `## Page 1` Markdown without local tesseract;
 *   4. `cortex health --env-file <path>` propagates the OCR role from the env
 *      file into `capabilities.ocr` without mutating `process.env` or leaking
 *      the endpoint URL/key.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { CortexEngine } from "@mocaos/cortex-core";

import { runCli, type CliRunResult } from "../src/index.ts";

type Json = Record<string, any>;

const dirs: string[] = [];
const bunServers: Array<{ stop(closeActiveConnections?: boolean): unknown }> = [];
const engineRefs: CortexEngine[] = [];
const originalPath = process.env.PATH;
const originalDoclingUrl = process.env.DOCLING_SERVICE_URL;
const originalOcrEnv = {
  CORTEX_OCR_MODEL: process.env.CORTEX_OCR_MODEL,
  CORTEX_OCR_BASE_URL: process.env.CORTEX_OCR_BASE_URL,
  CORTEX_OCR_API_KEY: process.env.CORTEX_OCR_API_KEY,
  CORTEX_OCR_PROFILE: process.env.CORTEX_OCR_PROFILE,
};

afterEach(() => {
  if (originalPath !== undefined) process.env.PATH = originalPath;
  else delete process.env.PATH;
  if (originalDoclingUrl !== undefined) process.env.DOCLING_SERVICE_URL = originalDoclingUrl;
  else delete process.env.DOCLING_SERVICE_URL;
  for (const [key, value] of Object.entries(originalOcrEnv)) {
    if (value !== undefined) process.env[key] = value;
    else delete process.env[key];
  }
  for (const server of bunServers.splice(0)) server.stop(true);
  for (const engine of engineRefs.splice(0)) {
    try {
      engine.close();
    } catch {
      /* already closed */
    }
  }
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempDir(prefix = "cortex-ocr-cli-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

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

/** Minimal, valid single-page PDF with an empty content stream (a scan). */
function buildScannedPdf(): Uint8Array {
  const contentStream = "";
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

/**
 * Fake PATH containing only `pdftoppm` (never `tesseract`): renders one PNG
 * page named by the last argument prefix, matching the parser renderer.
 */
function fakePdfBin(): string {
  const bin = tempDir("cortex-ocr-fake-bin-");
  const pdftoppm = join(bin, "pdftoppm");
  writeFileSync(
    pdftoppm,
    [
      "#!/bin/sh",
      'prefix=""',
      'for arg in "$@"; do prefix="$arg"; done',
      'printf "fake-png" > "$prefix-1.png"',
      "exit 0",
      "",
    ].join("\n"),
  );
  chmodSync(pdftoppm, 0o755);
  return bin;
}

const NEMOTRON_TAGGED_OUTPUT =
  "<x_0.06><y_0.06>Scanned Invoice<x_0.45><y_0.09><class_Title>\n" +
  "<x_0.06><y_0.16>Total 1.250 EUR, Frankfurt replica failover.<x_0.45><y_0.20><class_Text>";

interface OcrCall {
  url: string;
  authorization: string | null;
  body: Json;
}

function startMockOcrEndpoint(content = NEMOTRON_TAGGED_OUTPUT): {
  baseUrl: string;
  calls: OcrCall[];
} {
  const calls: OcrCall[] = [];
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      const url = new URL(req.url);
      const body = (await req.json()) as Json;
      calls.push({
        url: `${url.pathname}${url.search}`,
        authorization: req.headers.get("authorization"),
        body,
      });
      return new Response(
        JSON.stringify({
          choices: [
            {
              message: { content },
              finish_reason: "stop",
            },
          ],
          usage: { prompt_tokens: 12, completion_tokens: 6 },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    },
  });
  bunServers.push(server);
  return {
    baseUrl: `http://127.0.0.1:${server.port}/v1`,
    calls,
  };
}

function ocrEnv(baseUrl: string, extra: Record<string, string | undefined> = {}) {
  return baseEnv({
    CORTEX_OCR_MODEL: "nemotron-parse",
    CORTEX_OCR_BASE_URL: baseUrl,
    CORTEX_OCR_API_KEY: "ocr-secret",
    CORTEX_PRINCIPAL_ID: "agent:ocr-wiring",
    ...extra,
  });
}

function openEngine(dataDir: string): CortexEngine {
  const engine = new CortexEngine({ dbPath: join(dataDir, "cortex.db") });
  engineRefs.push(engine);
  return engine;
}

interface MockDaemon {
  url: string;
  batches: Json[];
}

function startMockDaemon(): MockDaemon {
  const batches: Json[] = [];
  const jobs = new Map<string, string[]>();
  const polls = new Map<string, number>();
  let jobCounter = 0;
  const json = (body: unknown, status = 200): Response =>
    new Response(JSON.stringify(body), {
      status,
      headers: { "content-type": "application/json" },
    });

  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      const url = new URL(req.url);
      if (req.method === "GET" && url.pathname === "/health") {
        return json({
          status: "ok",
          scope: "scope:remote",
          ingest: { maxFileBytes: 50_000_000 },
          capabilities: { docling: { configured: false } },
        });
      }
      if (req.method === "POST" && url.pathname === "/v1/ingest/batch") {
        const body = (await req.json()) as Json;
        batches.push(body);
        const files = (body["files"] as Json[]).map((file) => String(file["name"]));
        const jobId = `job-${(jobCounter += 1)}`;
        jobs.set(jobId, files);
        return json(
          { success: true, jobId, accepted: files.length, bytes: 0, status: "queued" },
          202,
        );
      }
      if (req.method === "GET" && url.pathname === "/v1/ingest/status") {
        const jobId = url.searchParams.get("jobId") ?? "";
        const files = jobs.get(jobId) ?? [];
        const poll = (polls.get(jobId) ?? 0) + 1;
        polls.set(jobId, poll);
        if (poll === 1) {
          return json({
            id: jobId,
            status: "running",
            totalFiles: files.length,
            processedFiles: 0,
          });
        }
        return json({
          id: jobId,
          status: "completed",
          scopeId: "scope:remote",
          totalFiles: files.length,
          processedFiles: files.length,
          evidenceCount: files.length,
          failedFiles: 0,
          duplicateFiles: 0,
          updatedFiles: 0,
          mediaAttached: 0,
          blockedFiles: 0,
          bytes: 0,
          items: files.map((filename, index) => ({
            filename,
            evidenceIds: [`ev-${jobId}-${index}`],
          })),
        });
      }
      return json({ success: false, error: `unexpected ${req.method} ${url.pathname}` }, 404);
    },
  });
  bunServers.push(server);
  return { url: `http://127.0.0.1:${server.port}`, batches };
}

// ---------------------------------------------------------------------------
// 1. ingest-file --ocr
// ---------------------------------------------------------------------------

describe("cortex ingest-file --ocr", () => {
  test("uses the configured endpoint without tesseract and stores clean provenance", async () => {
    delete process.env.DOCLING_SERVICE_URL;
    for (const key of Object.keys(originalOcrEnv)) delete process.env[key];
    const bin = fakePdfBin();
    process.env.PATH = bin;

    const endpoint = startMockOcrEndpoint();
    const dataDir = tempDir("cortex-ocr-ingest-file-data-");
    const docsDir = tempDir("cortex-ocr-ingest-file-docs-");
    const scanPath = join(docsDir, "scan.pdf");
    writeFileSync(scanPath, buildScannedPdf());

    const result = await runCli(
      ["ingest-file", scanPath, "--dir", dataDir, "--ocr", "--json"],
      { env: ocrEnv(endpoint.baseUrl, { PATH: bin }) },
    );
    expect(result.exitCode).toBe(0);
    const data = parseJson(result);
    expect(data.command).toBe("ingest-file");
    expect(data.format).toBe("pdf");
    expect(data.ocr).toBe(true);
    expect(data.ocrSource).toBe("endpoint");
    expect(data.evidenceIds.length).toBe(1);

    // One Nemotron request reached the local mock endpoint with the key.
    expect(endpoint.calls.length).toBe(1);
    expect(endpoint.calls[0]?.url).toBe("/v1/chat/completions");
    expect(endpoint.calls[0]?.authorization).toBe("Bearer ocr-secret");
    expect(endpoint.calls[0]?.body["model"]).toBe("nemotron-parse");

    const engine = openEngine(dataDir);
    const record = engine.getEvidence(data.evidenceIds[0] as string);
    expect(record?.status).toBe("active");
    expect(record?.content).toContain("Total 1.250 EUR");
    expect(record?.content).not.toContain("</class_");
    expect(record?.content).not.toContain("<class_");
    expect(record?.content).not.toContain("<x_");
    const metadata = record?.metadata ?? {};
    expect(metadata["ocr"]).toBe(true);
    expect(metadata["ocrSource"]).toBe("endpoint");
    expect(metadata["ocrModel"]).toBe("nemotron-parse");
    expect(metadata["ocrProfile"]).toBe("nemotron-parse");
  }, 60_000);
});

// ---------------------------------------------------------------------------
// 2. local ingest-dir --ocr
// ---------------------------------------------------------------------------

describe("cortex ingest-dir --ocr (local SQLite)", () => {
  test("ingests a scanned PDF through the endpoint and forwards safe provenance", async () => {
    delete process.env.DOCLING_SERVICE_URL;
    for (const key of Object.keys(originalOcrEnv)) delete process.env[key];
    const bin = fakePdfBin();
    process.env.PATH = bin;

    const endpoint = startMockOcrEndpoint();
    const dataDir = tempDir("cortex-ocr-ingest-dir-data-");
    const docsDir = tempDir("cortex-ocr-ingest-dir-docs-");
    mkdirSync(join(docsDir, "inbox"), { recursive: true });
    writeFileSync(join(docsDir, "inbox", "scan.pdf"), buildScannedPdf());

    const result = await runCli(
      ["ingest-dir", docsDir, "--dir", dataDir, "--ocr", "--json"],
      { env: ocrEnv(endpoint.baseUrl, { PATH: bin }) },
    );
    expect(result.exitCode).toBe(0);
    const data = parseJson(result);
    expect(data.command).toBe("ingest-dir");
    expect(data.mode).toBe("local");
    expect(data.ocr).toBe(true);
    expect(data.evidence).toBe(1);
    expect(data.failed).toBe(0);
    expect(endpoint.calls.length).toBe(1);

    const engine = openEngine(dataDir);
    const record = engine.getEvidence((data.evidenceIds as string[])[0] as string);
    expect(record?.status).toBe("active");
    expect(record?.content).toContain("Total 1.250 EUR");
    expect(record?.content).not.toContain("</class_");
    expect(record?.content).not.toContain("<class_");
    expect(record?.content).not.toContain("<x_");
    const metadata = record?.metadata ?? {};
    expect(metadata["ocr"]).toBe(true);
    expect(metadata["ocrSource"]).toBe("endpoint");
    expect(metadata["ocrModel"]).toBe("nemotron-parse");
    expect(metadata["ocrProfile"]).toBe("nemotron-parse");
  }, 60_000);
});

// ---------------------------------------------------------------------------
// 3. remote ingest-dir --daemon --local-parse --ocr
// ---------------------------------------------------------------------------

describe("cortex ingest-dir --daemon --local-parse --ocr", () => {
  test("uploads clean ## Page 1 Markdown when only pdftoppm is on PATH", async () => {
    delete process.env.DOCLING_SERVICE_URL;
    for (const key of Object.keys(originalOcrEnv)) delete process.env[key];
    const bin = fakePdfBin();
    process.env.PATH = bin;

    const endpoint = startMockOcrEndpoint();
    const daemon = startMockDaemon();
    const docsDir = tempDir("cortex-ocr-remote-docs-");
    writeFileSync(join(docsDir, "scan.pdf"), buildScannedPdf());

    const result = await runCli(
      [
        "ingest-dir",
        docsDir,
        "--daemon",
        daemon.url,
        "--local-parse",
        "--ocr",
        "--json",
      ],
      { env: ocrEnv(endpoint.baseUrl, { PATH: bin }) },
    );
    expect(result.exitCode).toBe(0);
    const data = parseJson(result);
    expect(data.mode).toBe("daemon");
    expect(data.parsing).toBe("local");
    expect(data.ocr).toBe(true);
    expect(data.evidence).toBe(1);
    expect(data.failed).toBe(0);
    // External OCR needs no tesseract, so the unavailable-OCR warning is absent.
    expect((data.warnings as string[]).join(" ")).not.toContain("OCR requested");
    expect(endpoint.calls.length).toBe(1);

    expect(daemon.batches.length).toBe(1);
    const files = daemon.batches[0]?.["files"] as Json[];
    expect(files.length).toBe(1);
    expect(files[0]?.["name"]).toBe("scan.md");
    const text = String(files[0]?.["text"]);
    expect(text).toContain("## Page 1");
    expect(text).toContain("Total 1.250 EUR");
    expect(text).not.toContain("</class_");
    expect(text).not.toContain("<class_");
    expect(text).not.toContain("<x_");
  }, 60_000);
});

// ---------------------------------------------------------------------------
// 4. health --env-file propagation
// ---------------------------------------------------------------------------

describe("cortex health --env-file OCR propagation", () => {
  test("reports capabilities.ocr without mutating process.env or leaking secrets", async () => {
    for (const key of Object.keys(originalOcrEnv)) delete process.env[key];
    const dir = tempDir("cortex-ocr-health-data-");
    const envDir = tempDir("cortex-ocr-health-env-");
    const envFile = join(envDir, "cortex.env");
    const baseUrl = "http://ocr.private.test:9123/v1";
    writeFileSync(
      envFile,
      [
        "CORTEX_OCR_MODEL=nemotron-parse",
        `CORTEX_OCR_BASE_URL=${baseUrl}`,
        "CORTEX_OCR_API_KEY=super-secret-ocr-key",
        "CORTEX_OCR_PROFILE=nemotron-parse",
        "",
      ].join("\n"),
      "utf8",
    );

    const before = Object.keys(process.env)
      .filter((key) => key.startsWith("CORTEX_OCR_"))
      .sort();
    const result = await runCli(
      ["health", "--env-file", envFile, "--dir", dir, "--json"],
      { env: baseEnv() },
    );
    expect(result.exitCode).toBe(0);
    const data = parseJson(result);
    const ocr = (data.capabilities as Json)["ocr"] as Json;
    expect(ocr["configured"]).toBe(true);
    expect(ocr["model"]).toBe("nemotron-parse");
    expect(ocr["profile"]).toBe("nemotron-parse");

    // Zero URL/key leak anywhere in the JSON envelope.
    expect(result.stdout).not.toContain(baseUrl);
    expect(result.stdout).not.toContain("ocr.private.test");
    expect(result.stdout).not.toContain("super-secret-ocr-key");

    // `--env-file` is invocation-scoped: process.env stays untouched.
    expect(
      Object.keys(process.env)
        .filter((key) => key.startsWith("CORTEX_OCR_"))
        .sort(),
    ).toEqual(before);
    expect(process.env.CORTEX_OCR_MODEL).toBeUndefined();
    expect(process.env.CORTEX_OCR_BASE_URL).toBeUndefined();
    expect(process.env.CORTEX_OCR_API_KEY).toBeUndefined();
  }, 60_000);
});
