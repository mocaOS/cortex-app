/**
 * Wave 103 p103-22 — independent positive controls for media erasure
 * provenance through WriteGateway and local OCR fallback provenance.
 *
 * A. A real PNG record and an independent sibling text record are stored in
 *    a file-backed Cortex database. The media evidence is forgotten through
 *    engine.forget()/WriteGateway only (zero direct SQL repair). The database
 *    is closed and reopened, then verifyAuditChain() must verify offline while
 *    the media payload/caption/URI/key are gone and the sibling remains a
 *    live, recallable citation source.
 *
 * B. A real image-only scanned PDF fixture is parsed with allowLocalOcr:true
 *    and an external OcrClient that throws / returns empty. The parser must
 *    fall back to the real local pdftoppm + tesseract binaries on PATH, extract
 *    the scanned words, and report local fallback provenance without leaking
 *    the failed external client's model/profile.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  CortexEngine,
  DeterministicMultilingualEmbedder,
  generateKeypair,
  sha256Hex,
} from "../src/index.ts";
import {
  pdfToMarkdown,
  type OcrClient,
  type OcrPageResult,
  type OcrRoleConfig,
} from "../../parsers/src/index.ts";

// ---------------------------------------------------------------------------
// Shared cleanup + environment isolation
// ---------------------------------------------------------------------------

const cleanups: Array<() => void> = [];
const originalDocling = process.env.DOCLING_SERVICE_URL;
const originalOcrModel = process.env.CORTEX_OCR_MODEL;
const originalOcrBaseUrl = process.env.CORTEX_OCR_BASE_URL;

beforeEach(() => {
  delete process.env.DOCLING_SERVICE_URL;
  delete process.env.CORTEX_OCR_MODEL;
  delete process.env.CORTEX_OCR_BASE_URL;
});

afterEach(() => {
  if (originalDocling === undefined) delete process.env.DOCLING_SERVICE_URL;
  else process.env.DOCLING_SERVICE_URL = originalDocling;
  if (originalOcrModel === undefined) delete process.env.CORTEX_OCR_MODEL;
  else process.env.CORTEX_OCR_MODEL = originalOcrModel;
  if (originalOcrBaseUrl === undefined) delete process.env.CORTEX_OCR_BASE_URL;
  else process.env.CORTEX_OCR_BASE_URL = originalOcrBaseUrl;
  while (cleanups.length > 0) {
    const cleanup = cleanups.pop();
    try {
      cleanup?.();
    } catch {
      // Best-effort cleanup in tests.
    }
  }
});

function tempDir(prefix: string): string {
  const directory = mkdtempSync(join(tmpdir(), prefix));
  cleanups.push(() => rmSync(directory, { recursive: true, force: true }));
  return directory;
}

// ---------------------------------------------------------------------------
// A. Media erasure through WriteGateway, offline audit verification, sibling
//    evidence remains citable after close/reopen.
// ---------------------------------------------------------------------------

/** Real 1x1 RGB PNG (valid signature, IHDR, IDAT and IEND chunks). */
const REAL_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";

const MEDIA_SECRET = "Confidential legacy topology: embedded credential sk-w103-22-positive.";
const MEDIA_CAPTION = "Confidential legacy topology caption w103-22";
const MEDIA_URI = "inline:legacy-topology-w103-22.png";
const SIBLING_TEXT = "Sibling policy: ordinary parcels route through Blue depot nightly.";

describe("p103-22 media erasure positive control", () => {
  test("forget via WriteGateway leaves a verifiable audit chain after reopen, erases media, and keeps sibling citable", async () => {
    const directory = tempDir("cortex-p103-22-media-");
    const dbPath = join(directory, "cortex.db");
    const pngBytes = Buffer.from(REAL_PNG_BASE64, "base64");
    expect(Array.from(pngBytes.subarray(0, 8))).toEqual([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
    ]);
    const mediaSha = sha256Hex(pngBytes);

    let engine = new CortexEngine({
      dbPath,
      embedder: new DeterministicMultilingualEmbedder(256),
    });
    cleanups.push(() => {
      try {
        engine.close();
      } catch {
        // Already closed after the reopen step.
      }
    });

    const human = generateKeypair("human:p103-22-media", "human");
    engine.registerPrincipal(human);
    const scope = engine.createScope(
      {
        name: "p103-22 Media Provenance",
        kind: "team",
        minDistinctPrincipals: 1,
        minDistinctEvidenceRoots: 1,
      },
      human,
    );

    const mediaRecord = await engine.recordEvidence(
      {
        scopeId: scope.id,
        content: MEDIA_SECRET,
        sourceUri: "https://wiki.example.test/legacy/topology.png",
        sourceClass: "diagram",
        cryptoShred: true,
        metadata: { title: "Confidential legacy topology" },
        media: {
          mimeType: "image/png",
          dataBase64: REAL_PNG_BASE64,
          caption: MEDIA_CAPTION,
          uri: MEDIA_URI,
          sha256: mediaSha,
        },
      },
      human,
    );
    const siblingRecord = await engine.recordEvidence(
      {
        scopeId: scope.id,
        content: SIBLING_TEXT,
        sourceUri: "https://wiki.example.test/policy/parcels.md",
        sourceClass: "policy-note",
        cryptoShred: true,
      },
      human,
    );

    // Precondition: media payload is live and retrievable before forget.
    const beforeForget = engine.getEvidence(mediaRecord.id);
    expect(beforeForget?.media?.dataBase64).toBe(REAL_PNG_BASE64);
    expect(beforeForget?.media?.caption).toBe(MEDIA_CAPTION);
    expect(beforeForget?.media?.uri).toBe(MEDIA_URI);
    expect(engine.verifyAuditChain().ok).toBe(true);

    // Erase through the public engine/WriteGateway path only. No direct SQL
    // UPDATE/INSERT/DELETE repairs the descriptor or signature afterwards.
    const forgotten = engine.forget(
      {
        evidenceId: mediaRecord.id,
        reason: "w103-22 media erasure positive control",
        cryptoShred: true,
      },
      human,
    );
    expect(forgotten.cryptoShredded).toBe(true);
    expect(forgotten.retractedEvidenceIds).toContain(mediaRecord.id);
    expect(forgotten.retractedEvidenceIds).not.toContain(siblingRecord.id);

    // Close and reopen the database before verifying offline.
    engine.close();
    engine = new CortexEngine({
      dbPath,
      embedder: new DeterministicMultilingualEmbedder(256),
    });
    cleanups.push(() => engine.close());

    const audit = engine.verifyAuditChain();
    expect(audit.ok).toBe(true);
    expect(audit.failures).toEqual([]);
    expect(audit.evidenceChecked).toBeGreaterThanOrEqual(2);

    const mediaRow = engine.writeGateway.get<{
      status: string;
      content: string | null;
      media_json: string | null;
    }>("SELECT status, content, media_json FROM evidence WHERE id = ?", [mediaRecord.id]);
    expect(mediaRow?.status).toBe("retracted");
    expect(mediaRow?.content).toBeNull();

    // The signed descriptor survives as the minimum digest only; the payload,
    // caption and URI are gone from both the column and the decrypted record.
    expect(mediaRow?.media_json).not.toBeNull();
    const descriptor = JSON.parse(String(mediaRow?.media_json)) as Record<string, unknown>;
    expect(descriptor).toEqual({ mimeType: "image/png", sha256: mediaSha });
    expect(mediaRow?.media_json ?? "").not.toContain(REAL_PNG_BASE64.slice(0, 64));
    expect(mediaRow?.media_json ?? "").not.toContain(MEDIA_CAPTION);
    expect(mediaRow?.media_json ?? "").not.toContain(MEDIA_URI);

    const forgottenRecord = engine.getEvidence(mediaRecord.id);
    expect(forgottenRecord?.content).toBeNull();
    expect(forgottenRecord?.media?.dataBase64).toBeUndefined();
    expect(forgottenRecord?.media?.caption).toBeUndefined();
    expect(forgottenRecord?.media?.uri).toBeUndefined();

    const keys = engine.writeGateway.get<{ n: number | bigint }>(
      "SELECT COUNT(*) AS n FROM encryption_keys WHERE evidence_id = ?",
      [mediaRecord.id],
    );
    expect(Number(keys?.n ?? 0)).toBe(0);

    // Sibling text evidence remains active and citable after reopen.
    const siblingAfter = engine.getEvidence(siblingRecord.id);
    expect(siblingAfter?.status).toBe("active");
    expect(siblingAfter?.content).toBe(SIBLING_TEXT);
    expect(siblingAfter?.sourceUri).toBe("https://wiki.example.test/policy/parcels.md");

    const recall = await engine.recall({
      scopeId: scope.id,
      query: "ordinary parcels route Blue depot nightly",
      k: 5,
    });
    const siblingHit = recall.items.find((item) => item.id === siblingRecord.id);
    expect(siblingHit?.type).toBe("evidence");
    expect(siblingHit?.content).toContain("Blue depot nightly");
    expect(siblingHit?.sourceUri).toBe("https://wiki.example.test/policy/parcels.md");

    const erasedRecall = await engine.recall({
      scopeId: scope.id,
      query: "Confidential legacy topology caption",
      k: 5,
    });
    expect(erasedRecall.items.some((item) => item.id === mediaRecord.id)).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// B. Real scanned image-only PDF + failing/empty external OCR client +
//    allowLocalOcr:true using real pdftoppm + tesseract on PATH.
// ---------------------------------------------------------------------------

/**
 * Real single-page image-only PDF fixture: a 1240x1754 DeviceGray FlateDecode
 * /XObject /Image drawn as the whole 612x792 page, with no text operators.
 * The raster was rendered at 150 dpi from Helvetica text:
 *   "SCANNED REPORT 2026"
 *   "Quarterly figures approved"
 * pdftotext returns only a form feed; local OCR must read the image.
 */

function hasExecutableOnPath(binary: string): boolean {
  const result = spawnSync(binary, ["--version"], { stdio: "ignore" });
  return result.error === undefined;
}

const hasLocalOcrBinaries = hasExecutableOnPath("pdftoppm") && hasExecutableOnPath("tesseract");

const SCANNED_PDF_BASE64 = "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";

const EXTERNAL_OCR_MODEL = "nvidia/nemotron-3.5-parse";
const EXTERNAL_OCR_PROFILE = "nemotron-parse";

function externalOcrConfig(): OcrRoleConfig {
  return {
    model: EXTERNAL_OCR_MODEL,
    baseUrl: "http://ocr.local:8000/v1",
    apiKey: "test-key-not-a-secret",
    endpointLabel: "http://ocr.local:8000",
    profile: EXTERNAL_OCR_PROFILE,
    prompt: "OCR this page",
    concurrency: 4,
    dpi: 150,
    maxPages: 200,
    timeoutMs: 5_000,
  };
}

function emptyPageResult(): OcrPageResult {
  return {
    markdown: "   ",
    rawText: "   ",
    inputTokens: 0,
    outputTokens: 0,
    elapsedMs: 0,
    truncated: false,
    strippedTagCount: 0,
    classesSeen: [],
  };
}

function scannedPdfBytes(): Uint8Array {
  const bytes = Buffer.from(SCANNED_PDF_BASE64, "base64");
  expect(bytes.subarray(0, 5).toString("latin1")).toBe("%PDF-");
  const latin1 = bytes.toString("latin1");
  expect(latin1).toContain("/Subtype /Image");
  expect(latin1).toContain("/Filter /FlateDecode");
  return new Uint8Array(bytes);
}

function assertLocalFallbackProvenance(parsed: Awaited<ReturnType<typeof pdfToMarkdown>>): void {
  const normalizedMarkdown = parsed.markdown.replace(/\s+/g, " ");
  expect(normalizedMarkdown).toContain("SCANNED REPORT 2026");
  expect(normalizedMarkdown).toContain("Quarterly figures approved");

  expect(parsed.metadata.ocr).toBe(true);
  expect(parsed.metadata.ocrSource).toBe("local");
  expect(parsed.metadata.scanned).toBe(true);
  expect(parsed.metadata.nativeTextPages).toBe(0);
  expect(parsed.metadata.ocrPages).toBe(1);

  // The failed external client must not be reported as the OCR provenance.
  expect(parsed.metadata.ocrModel ?? undefined).toBeUndefined();
  expect(parsed.metadata.ocrProfile ?? undefined).toBeUndefined();
  expect(parsed.metadata.ocrModel).not.toBe(EXTERNAL_OCR_MODEL);
  expect(parsed.metadata.ocrProfile).not.toBe(EXTERNAL_OCR_PROFILE);
}

describe("p103-22 local OCR fallback provenance positive control", () => {
  test.skipIf(!hasLocalOcrBinaries)("failing external OCR client falls back to real local pdftoppm+tesseract with local provenance", async () => {
    const bytes = scannedPdfBytes();
    let externalCalls = 0;
    const failingClient: OcrClient = {
      config: externalOcrConfig(),
      async ocrImage() {
        externalCalls += 1;
        throw new Error("connection refused");
      },
    };

    const parsed = await pdfToMarkdown(bytes, "scanned-report.pdf", {
      allowLocalOcr: true,
      ocrClient: failingClient,
    });

    expect(externalCalls).toBe(1);
    assertLocalFallbackProvenance(parsed);
  });

  test.skipIf(!hasLocalOcrBinaries)("empty external OCR output falls back to real local pdftoppm+tesseract with local provenance", async () => {
    const bytes = scannedPdfBytes();
    let externalCalls = 0;
    const emptyClient: OcrClient = {
      config: externalOcrConfig(),
      async ocrImage() {
        externalCalls += 1;
        return emptyPageResult();
      },
    };

    const parsed = await pdfToMarkdown(bytes, "scanned-report.pdf", {
      allowLocalOcr: true,
      ocrClient: emptyClient,
    });

    expect(externalCalls).toBe(1);
    assertLocalFallbackProvenance(parsed);
  });
});
