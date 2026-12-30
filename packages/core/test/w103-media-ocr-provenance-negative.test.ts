import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  CortexEngine,
  generateKeypair,
  sha256Hex,
  type PrincipalKeypair,
} from "../src/index.ts";
import {
  pdfToMarkdown,
  type OcrClient,
  type OcrPageResult,
  type OcrRoleConfig,
  type PdfPageRenderer,
  type RenderedPdfPage,
} from "../../parsers/src/index.ts";

const NOW = 1_700_000_000_000;
const SCOPE = "scope:w103-lane6-negative";

// ---------------------------------------------------------------------------
// Shared helpers
// ---------------------------------------------------------------------------

const cleanups: Array<() => void> = [];

afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()?.();
});

function makeEngine(): { engine: CortexEngine; human: PrincipalKeypair } {
  const engine = new CortexEngine({ now: () => NOW });
  cleanups.push(() => engine.close());
  const human = generateKeypair(`human:${SCOPE}`, "human");
  engine.registerPrincipal(human);
  engine.createScope({ id: SCOPE, name: "wave103 lane6 media", kind: "team" }, human);
  return { engine, human };
}

function flipHex(hex: string): string {
  const first = hex[0] === "0" ? "1" : "0";
  return `${first}${hex.slice(1)}`;
}

function allPersistedText(engine: CortexEngine): string {
  const tables = engine.db
    .prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
    )
    .all<{ name: string }>();
  let dump = "";
  for (const { name } of tables) {
    try {
      const rows = engine.db.prepare(`SELECT * FROM "${name.replace(/"/gu, '""')}"`).all();
      dump += JSON.stringify(rows);
    } catch {
      // FTS virtual tables / shadow tables may reject a plain SELECT; the
      // ordinary tables already carry every byte the engine can read back.
    }
  }
  return dump;
}

function containsDescriptor(
  value: unknown,
  sha256: string,
  mimeType: string,
): Record<string, unknown> | undefined {
  if (Array.isArray(value)) {
    for (const item of value) {
      const hit = containsDescriptor(item, sha256, mimeType);
      if (hit) return hit;
    }
    return undefined;
  }
  if (value !== null && typeof value === "object") {
    const record = value as Record<string, unknown>;
    const mime = record.mimeType ?? record.mime;
    if (record.sha256 === sha256 && mime === mimeType) return record;
    for (const child of Object.values(record)) {
      const hit = containsDescriptor(child, sha256, mimeType);
      if (hit) return hit;
    }
  }
  return undefined;
}

interface DescriptorCell {
  table: "evidence" | "audit_log";
  column: string;
  key: string | number;
  raw: string;
  parsed: unknown;
  descriptor: Record<string, unknown>;
}

function findDescriptorCell(
  engine: CortexEngine,
  evidenceId: string,
  sha256: string,
  mimeType: string,
): DescriptorCell | undefined {
  const row = engine.db
    .prepare("SELECT * FROM evidence WHERE id = ?")
    .get<Record<string, unknown>>(evidenceId);
  if (row) {
    for (const [column, value] of Object.entries(row)) {
      if (typeof value !== "string" || !value.startsWith("{")) continue;
      let parsed: unknown;
      try {
        parsed = JSON.parse(value);
      } catch {
        continue;
      }
      const descriptor = containsDescriptor(parsed, sha256, mimeType);
      if (descriptor) {
        return { table: "evidence", column, key: evidenceId, raw: value, parsed, descriptor };
      }
    }
  }
  const audits = engine.db
    .prepare("SELECT seq, metadata_json FROM audit_log WHERE metadata_json IS NOT NULL ORDER BY seq ASC")
    .all<{ seq: number; metadata_json: string }>();
  for (const audit of audits) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(audit.metadata_json);
    } catch {
      continue;
    }
    const descriptor = containsDescriptor(parsed, sha256, mimeType);
    if (descriptor) {
      return {
        table: "audit_log",
        column: "metadata_json",
        key: audit.seq,
        raw: audit.metadata_json,
        parsed,
        descriptor,
      };
    }
  }
  return undefined;
}

function writeDescriptorCell(engine: CortexEngine, cell: DescriptorCell, raw: string | null): void {
  if (cell.table === "evidence") {
    engine.db
      .prepare(`UPDATE evidence SET "${cell.column.replace(/"/gu, '""')}" = ? WHERE id = ?`)
      .run(raw, cell.key);
    return;
  }
  engine.db.prepare("UPDATE audit_log SET metadata_json = ? WHERE seq = ?").run(raw, cell.key);
}

function mutateDescriptor(
  value: unknown,
  sha256: string,
  mimeType: string,
  mode: "sha256" | "mimeType",
): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => mutateDescriptor(item, sha256, mimeType, mode));
  }
  if (value !== null && typeof value === "object") {
    const record = { ...(value as Record<string, unknown>) };
    const mimeKey = "mimeType" in record ? "mimeType" : "mime" in record ? "mime" : undefined;
    if (record.sha256 === sha256 && mimeKey !== undefined && record[mimeKey] === mimeType) {
      if (mode === "sha256") record.sha256 = flipHex(sha256);
      else record[mimeKey] = "image/jpeg";
      return record;
    }
    for (const key of Object.keys(record)) {
      record[key] = mutateDescriptor(record[key], sha256, mimeType, mode);
    }
    return record;
  }
  return value;
}

function removeDescriptor(value: unknown, sha256: string, mimeType: string): unknown {
  if (Array.isArray(value)) {
    return value
      .map((item) => removeDescriptor(item, sha256, mimeType))
      .filter((item) => item !== undefined);
  }
  if (value !== null && typeof value === "object") {
    const record = value as Record<string, unknown>;
    const mime = record.mimeType ?? record.mime;
    if (record.sha256 === sha256 && mime === mimeType) return undefined;
    const next: Record<string, unknown> = {};
    for (const [key, child] of Object.entries(record)) {
      const cleaned = removeDescriptor(child, sha256, mimeType);
      if (cleaned !== undefined) next[key] = cleaned;
    }
    return next;
  }
  return value;
}

// ---------------------------------------------------------------------------
// A — preserved media audit descriptor: tamper must fail, missing must be
// explicit, and no payload bytes/caption/URI may survive forget.
// ---------------------------------------------------------------------------

describe("A: media erasure audit descriptor", () => {
  const PAYLOAD_TEXT = "PNG-PAYLOAD-SECRET-bytes-w103-lane6-001";
  const PAYLOAD_B64 = Buffer.from(PAYLOAD_TEXT, "utf8").toString("base64");
  const PAYLOAD_SHA = sha256Hex(PAYLOAD_TEXT);
  const MEDIA_URI = "https://files.example.test/private/w103-contract-secret.png";
  const MEDIA_CAPTION = "CAPTION-SECRET: signed scan of patient Renate Hutter";
  const CONTENT = "Signed contract scan with one attached raster image.";

  test("forgotten media keeps a minimal descriptor, survives verify, and fails closed on every tamper", async () => {
    const { engine, human } = makeEngine();
    const record = await engine.recordEvidence(
      {
        scopeId: SCOPE,
        content: CONTENT,
        sourceUri: "upload://w103/contract-scan.png",
        sourceClass: "upload",
        cryptoShred: true,
        media: {
          mimeType: "image/png",
          dataBase64: PAYLOAD_B64,
          uri: MEDIA_URI,
          caption: MEDIA_CAPTION,
          sha256: PAYLOAD_SHA,
        },
      },
      human,
    );

    // Positive control before erasure: the complete media row verifies.
    expect(engine.verifyAuditChain().ok).toBe(true);

    const forgotten = engine.forget(
      { evidenceId: record.id, reason: "GDPR Art. 17 erasure", cryptoShred: true },
      human,
    );
    expect(forgotten.cryptoShredded).toBe(true);
    expect(forgotten.retractedEvidenceIds).toContain(record.id);

    // ---- matched recovery control (A): untampered erased media verifies ----
    const goodReport = engine.verifyAuditChain();
    expect(goodReport.ok).toBe(true);
    expect(goodReport.failures).toEqual([]);

    // The descriptor exists, identifies the erased blob, and carries no
    // payload bytes, caption or URI.
    const cell = findDescriptorCell(engine, record.id, PAYLOAD_SHA, "image/png");
    expect(cell).toBeDefined();
    expect(cell?.descriptor.sha256).toBe(PAYLOAD_SHA);
    expect(cell?.descriptor.mimeType ?? cell?.descriptor.mime).toBe("image/png");
    expect("dataBase64" in (cell?.descriptor ?? {})).toBe(false);
    expect("uri" in (cell?.descriptor ?? {})).toBe(false);
    expect("caption" in (cell?.descriptor ?? {})).toBe(false);

    // Zero payload bytes / caption / URI anywhere in the persisted store.
    const persisted = allPersistedText(engine);
    expect(persisted).not.toContain(PAYLOAD_B64);
    expect(persisted).not.toContain(PAYLOAD_TEXT);
    expect(persisted).not.toContain(MEDIA_CAPTION);
    expect(persisted).not.toContain(MEDIA_URI);
    expect(persisted).not.toContain("Renate Hutter");
    const keys = engine.db
      .prepare("SELECT COUNT(*) AS n FROM encryption_keys WHERE evidence_id = ?")
      .get<{ n: number }>(record.id);
    expect(Number(keys?.n ?? 0)).toBe(0);
    expect(engine.getEvidence(record.id)?.content ?? null).toBeNull();
    expect(engine.getEvidence(record.id)?.media?.dataBase64).toBeUndefined();
    expect(engine.getEvidence(record.id)?.media?.uri).toBeUndefined();
    expect(engine.getEvidence(record.id)?.media?.caption).toBeUndefined();

    const originalRaw = cell!.raw;
    try {
      // ---- counterexample A1: alter descriptor sha256 ----
      const shaTampered = JSON.stringify(
        mutateDescriptor(JSON.parse(originalRaw), PAYLOAD_SHA, "image/png", "sha256"),
      );
      expect(shaTampered).not.toBe(originalRaw);
      writeDescriptorCell(engine, cell!, shaTampered);
      const shaReport = engine.verifyAuditChain();
      expect(shaReport.ok).toBe(false);
      expect(shaReport.failures.length).toBeGreaterThan(0);
      expect(shaReport.failures.join("\n")).toMatch(/media|descriptor|signature|evidence/i);

      // Restore -> verification recovers (proves the failure is the tamper).
      writeDescriptorCell(engine, cell!, originalRaw);
      expect(engine.verifyAuditChain().ok).toBe(true);

      // ---- counterexample A2: alter descriptor mimeType ----
      const mimeTampered = JSON.stringify(
        mutateDescriptor(JSON.parse(originalRaw), PAYLOAD_SHA, "image/png", "mimeType"),
      );
      expect(mimeTampered).not.toBe(originalRaw);
      writeDescriptorCell(engine, cell!, mimeTampered);
      const mimeReport = engine.verifyAuditChain();
      expect(mimeReport.ok).toBe(false);
      expect(mimeReport.failures.join("\n")).toMatch(/media|descriptor|signature|evidence/i);

      writeDescriptorCell(engine, cell!, originalRaw);
      expect(engine.verifyAuditChain().ok).toBe(true);

      // ---- counterexample A3: old/incomplete row whose descriptor is gone ----
      const stripped = removeDescriptor(JSON.parse(originalRaw), PAYLOAD_SHA, "image/png");
      writeDescriptorCell(engine, cell!, stripped === undefined ? null : JSON.stringify(stripped));
      expect(findDescriptorCell(engine, record.id, PAYLOAD_SHA, "image/png")).toBeUndefined();

      const missingReport = engine.verifyAuditChain();
      const explicitStatus =
        !missingReport.ok ||
        /unverifiable|media[_ -]?descriptor|descriptor[_ -]?missing|historical/i.test(
          JSON.stringify(missingReport),
        );
      expect(explicitStatus).toBe(true);
      if (missingReport.ok) {
        expect(JSON.stringify(missingReport)).toMatch(
          /unverifiable|media[_ -]?descriptor|descriptor[_ -]?missing|historical/i,
        );
      }
      // Verification must never invent/repair the descriptor back into the row.
      expect(findDescriptorCell(engine, record.id, PAYLOAD_SHA, "image/png")).toBeUndefined();

      // Restore -> verification recovers again.
      writeDescriptorCell(engine, cell!, originalRaw);
      expect(engine.verifyAuditChain().ok).toBe(true);
    } finally {
      writeDescriptorCell(engine, cell!, originalRaw);
    }
  });
});

// ---------------------------------------------------------------------------
// B — PDF OCR fallback provenance: local fallback must never be attributed to
// the endpoint or its ocrModel.
// ---------------------------------------------------------------------------

// Hermetic PDF/OCR fixtures (zero live network; fake local tesseract).
const originalFetch = globalThis.fetch;
const originalDoclingEnv = process.env.DOCLING_SERVICE_URL;
const originalOcrModelEnv = process.env.CORTEX_OCR_MODEL;
const originalOcrBaseUrlEnv = process.env.CORTEX_OCR_BASE_URL;
const originalPath = process.env.PATH;

beforeEach(() => {
  delete process.env.DOCLING_SERVICE_URL;
  delete process.env.CORTEX_OCR_MODEL;
  delete process.env.CORTEX_OCR_BASE_URL;
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  if (originalPath === undefined) delete process.env.PATH;
  else process.env.PATH = originalPath;
  if (originalDoclingEnv === undefined) delete process.env.DOCLING_SERVICE_URL;
  else process.env.DOCLING_SERVICE_URL = originalDoclingEnv;
  if (originalOcrModelEnv === undefined) delete process.env.CORTEX_OCR_MODEL;
  else process.env.CORTEX_OCR_MODEL = originalOcrModelEnv;
  if (originalOcrBaseUrlEnv === undefined) delete process.env.CORTEX_OCR_BASE_URL;
  else process.env.CORTEX_OCR_BASE_URL = originalOcrBaseUrlEnv;
});

function installFakeTesseract(text: string): void {
  const dir = mkdtempSync(join(tmpdir(), "cortex-w103-tesseract-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const binary = join(dir, "tesseract");
  writeFileSync(
    binary,
    `#!/bin/sh\nprintf '%s\\n' '${text.replace(/'/gu, "'\\\\''")}'\nexit 0\n`,
    { encoding: "utf8" },
  );
  chmodSync(binary, 0o755);
  process.env.PATH = `${dir}:${originalPath ?? ""}`;
}

function baseOcrConfig(overrides: Partial<OcrRoleConfig> = {}): OcrRoleConfig {
  return {
    model: "nvidia/nemotron-3.5-parse",
    baseUrl: "http://ocr.local:8000/v1",
    apiKey: "test-key",
    endpointLabel: "http://ocr.local:8000",
    profile: "nemotron-parse",
    prompt: "OCR this page",
    concurrency: 2,
    dpi: 150,
    maxPages: 200,
    timeoutMs: 5_000,
    ...overrides,
  };
}

function pageResult(markdown: string): OcrPageResult {
  return {
    markdown,
    rawText: markdown,
    inputTokens: 11,
    outputTokens: 17,
    elapsedMs: 1,
    truncated: false,
    strippedTagCount: 0,
    classesSeen: [],
  };
}

function makeOcrClient(
  respond: (pageNumber: number) => OcrPageResult | Promise<OcrPageResult>,
  overrides: Partial<OcrRoleConfig> = {},
): { client: OcrClient; calls: number[] } {
  const calls: number[] = [];
  const config = baseOcrConfig(overrides);
  const client: OcrClient = {
    config,
    async ocrImage(request) {
      const pageNumber = request.pageNumber ?? 1;
      calls.push(pageNumber);
      return await respond(pageNumber);
    },
  };
  return { client, calls };
}

function pdfWithPageCount(pageCount: number, options: { hasImage?: boolean } = {}): Uint8Array {
  const bodies: string[] = [];
  bodies.push("<< /Type /Catalog /Pages 2 0 R >>");
  const kids = Array.from({ length: pageCount }, (_value, index) => `${index + 3} 0 R`).join(" ");
  bodies.push(`<< /Type /Pages /Kids [${kids}] /Count ${pageCount} >>`);
  const contentObjectNumber = 3 + pageCount;
  for (let index = 0; index < pageCount; index += 1) {
    bodies.push(`<< /Type /Page /Parent 2 0 R /Contents ${contentObjectNumber} 0 R >>`);
  }
  bodies.push("<< /Length 0 >>\nstream\n\nendstream");
  if (options.hasImage === true) {
    bodies.push(
      "<< /Type /XObject /Subtype /Image /Width 1 /Height 1 /Length 0 >>\nstream\n\nendstream",
    );
  }
  const bodyText = bodies
    .map((body, index) => `${index + 1} 0 obj\n${body}\nendobj\n`)
    .join("");
  return new Uint8Array(
    Buffer.from(`%PDF-1.7\n${bodyText}trailer << /Root 1 0 R >>\n%%EOF\n`, "latin1"),
  );
}

function makeRenderer(totalPages: number): PdfPageRenderer {
  return async (_pdfBytes, range) => {
    const pages: RenderedPdfPage[] = [];
    const last = Math.min(range.endPage, totalPages);
    for (let pageNumber = range.startPage; pageNumber <= last; pageNumber += 1) {
      pages.push({
        pageNumber,
        bytes: Uint8Array.from([pageNumber, 1, 2, 3]),
        mimeType: "image/png",
      });
    }
    return { ok: true, pages, reachedEof: last < range.endPage };
  };
}

const LOCAL_FALLBACK_TEXT =
  "Local tesseract fallback recovered clean readable institutional prose for this page.";

describe("B: PDF OCR fallback source attribution", () => {
  test("full-scan per-page local fallback is reported as local and never attributed to the external ocrModel", async () => {
    installFakeTesseract(LOCAL_FALLBACK_TEXT);
    const { client, calls } = makeOcrClient(() => {
      throw new Error("OCR endpoint down");
    });

    const parsed = await pdfToMarkdown(pdfWithPageCount(2), "scan-local.pdf", {
      allowLocalPdfToText: false,
      allowLocalOcr: true,
      ocrClient: client,
      pdfPageRenderer: makeRenderer(2),
    });

    expect(calls).toEqual([1, 2]);
    expect(parsed.markdown).toContain(LOCAL_FALLBACK_TEXT);
    expect(parsed.metadata.ocr).toBe(true);
    expect(parsed.metadata.ocrSource).toBe("local");
    expect(parsed.metadata.ocrSource).not.toBe("endpoint");
    expect(parsed.metadata.ocrModel).toBeUndefined();
    expect(parsed.metadata.ocrProfile).toBeUndefined();
    expect(parsed.metadata.ocrPages).toBe(2);

    // Matched recovery control: the same fixture through a healthy endpoint
    // reports endpoint provenance and the configured model.
    const healthy = makeOcrClient(
      (page) => pageResult(`Endpoint OCR page ${page}: clean readable quarterly audit report prose.`),
    );
    const endpointParsed = await pdfToMarkdown(pdfWithPageCount(2), "scan-endpoint.pdf", {
      allowLocalPdfToText: false,
      allowLocalOcr: true,
      ocrClient: healthy.client,
      pdfPageRenderer: makeRenderer(2),
    });
    expect(healthy.calls).toEqual([1, 2]);
    expect(endpointParsed.metadata.ocrSource).toBe("endpoint");
    expect(endpointParsed.metadata.ocrModel).toBe("nvidia/nemotron-3.5-parse");
    expect(endpointParsed.metadata.ocrProfile).toBe("nemotron-parse");
  });

  test("mixed-PDF rescue local fallback is not endpoint and not attributed to external ocrModel", async () => {
    installFakeTesseract(LOCAL_FALLBACK_TEXT);
    const pdftotext =
      "Page 1 native policy governs all quarterly audit procedures.\f" +
      "\f" +
      "Page 3 native appendix lists committee members and controls.\f";
    const { client, calls } = makeOcrClient(() => {
      throw new Error("OCR endpoint down");
    });

    const parsed = await pdfToMarkdown(pdfWithPageCount(3, { hasImage: true }), "mixed-local.pdf", {
      allowLocalOcr: true,
      ocrClient: client,
      pdfPageRenderer: makeRenderer(3),
      pdfToTextRunner: async () => pdftotext,
    });

    expect(calls).toEqual([2]);
    expect(parsed.metadata.mixed).toBe(true);
    expect(parsed.metadata.ocr).toBe(true);
    expect(parsed.metadata.ocrSource).toBe("local");
    expect(parsed.metadata.ocrSource).not.toBe("endpoint");
    expect(parsed.metadata.ocrModel).toBeUndefined();
    expect(parsed.metadata.ocrProfile).toBeUndefined();
    expect(parsed.metadata.ocrPages).toBe(1);

    // Matched recovery control: healthy endpoint on the same mixed PDF.
    const healthy = makeOcrClient(
      (page) => pageResult(`Endpoint OCR page ${page}: clean readable risk management controls.`),
    );
    const endpointParsed = await pdfToMarkdown(
      pdfWithPageCount(3, { hasImage: true }),
      "mixed-endpoint.pdf",
      {
        allowLocalOcr: true,
        ocrClient: healthy.client,
        pdfPageRenderer: makeRenderer(3),
        pdfToTextRunner: async () => pdftotext,
      },
    );
    expect(healthy.calls).toEqual([2]);
    expect(endpointParsed.metadata.ocrSource).toBe("endpoint");
    expect(endpointParsed.metadata.ocrModel).toBe("nvidia/nemotron-3.5-parse");
    expect(endpointParsed.metadata.ocrProfile).toBe("nemotron-parse");
  });

  test("mixed-PDF partial endpoint + local fallback never labels the result endpoint or applies the external model to local pages", async () => {
    installFakeTesseract(LOCAL_FALLBACK_TEXT);
    const pdftotext =
      "Page 1 native policy governs all quarterly audit procedures.\f" +
      "\f" +
      "\f";
    const { client, calls } = makeOcrClient((page) => {
      if (page === 2) {
        return pageResult("Endpoint OCR page 2: clean readable risk management controls.");
      }
      throw new Error("OCR endpoint down for page 3");
    });

    const parsed = await pdfToMarkdown(pdfWithPageCount(3, { hasImage: true }), "mixed-partial.pdf", {
      allowLocalOcr: true,
      ocrClient: client,
      pdfPageRenderer: makeRenderer(3),
      pdfToTextRunner: async () => pdftotext,
    });

    expect(calls).toEqual([2, 3]);
    expect(parsed.markdown).toContain("Endpoint OCR page 2");
    expect(parsed.markdown).toContain(LOCAL_FALLBACK_TEXT);
    expect(parsed.metadata.mixed).toBe(true);
    expect(parsed.metadata.ocrSource).toBe("mixed");
    expect(parsed.metadata.ocrSource).not.toBe("endpoint");
    // A single unscoped ocrModel would claim page 3 (local-only) came from the
    // external model; it must be absent or explicitly scoped to endpoint pages.
    expect(parsed.metadata.ocrModel).not.toBe("nvidia/nemotron-3.5-parse");

    // Matched recovery control: both weak pages through the healthy endpoint.
    const healthy = makeOcrClient(
      (page) => pageResult(`Endpoint OCR page ${page}: clean readable risk management controls.`),
    );
    const endpointParsed = await pdfToMarkdown(
      pdfWithPageCount(3, { hasImage: true }),
      "mixed-partial-endpoint.pdf",
      {
        allowLocalOcr: true,
        ocrClient: healthy.client,
        pdfPageRenderer: makeRenderer(3),
        pdfToTextRunner: async () => pdftotext,
      },
    );
    expect(healthy.calls).toEqual([2, 3]);
    expect(endpointParsed.metadata.ocrSource).toBe("endpoint");
    expect(endpointParsed.metadata.ocrModel).toBe("nvidia/nemotron-3.5-parse");
  });
});
