/**
 * Multimodal ingestion — end-to-end red proof.
 *
 * One real daemon over an in-memory engine:
 *   upload PNG + JPEG with fake EXIF/GPS  →  EXIF stripped before hashing
 *   →  one encrypted EvidenceMedia record  →  GET /v1/evidence/:id/media
 *   returns the exact clean bytes with hardening headers
 *   →  a cross-scope key is 403 scope_forbidden
 *   →  forget({ cryptoShred: true }) makes the route 404 and the bytes
 *      unrecoverable from the engine.
 */

import { createHash } from "node:crypto";
import { deflateSync } from "node:zlib";

import { afterEach, describe, expect, test } from "bun:test";

import {
  ApiKeyStore,
  CortexEngine,
  DEFAULT_PRIVATE_SCOPE_ID,
  generateKeypair,
  type PrincipalKeypair,
} from "@mocaos/cortex-core";
import { stripImageMetadata } from "@mocaos/cortex-parsers";

import {
  createCortexHttpServer,
  type CortexHttpServer,
} from "../src/index.ts";

type Json = Record<string, any>;

const engines: CortexEngine[] = [];
const servers: CortexHttpServer[] = [];

afterEach(async () => {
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
});

interface Runtime {
  engine: CortexEngine;
  server: CortexHttpServer;
  url: string;
  signer: PrincipalKeypair;
}

async function startServer(): Promise<Runtime> {
  const engine = new CortexEngine();
  engines.push(engine);
  const signer = generateKeypair("human:multimodal-ingest-test", "human");
  engine.registerPrincipal(signer);
  const server = createCortexHttpServer(engine, signer, {
    port: 0,
    host: "127.0.0.1",
    defaultScopeId: DEFAULT_PRIVATE_SCOPE_ID,
  });
  servers.push(server);
  const info = await server.listen(0, "127.0.0.1");
  return { engine, server, url: info.url, signer };
}

async function waitForJob(base: string, jobId: string, timeoutMs = 60_000): Promise<Json> {
  const deadline = Date.now() + timeoutMs;
  let last: Json = {};
  while (Date.now() < deadline) {
    const response = await fetch(
      `${base}/v1/ingest/status?jobId=${encodeURIComponent(jobId)}`,
    );
    last = (await response.json()) as Json;
    if (last.status === "completed" || last.status === "failed") return last;
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 25));
  }
  throw new Error(`ingest job ${jobId} did not finish: ${JSON.stringify(last)}`);
}

function bytes(...parts: Array<Uint8Array | number[]>): Uint8Array {
  const chunks = parts.map((part) => (part instanceof Uint8Array ? part : Uint8Array.from(part)));
  const out = new Uint8Array(chunks.reduce((sum, part) => sum + part.byteLength, 0));
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

const text = (value: string): Uint8Array => new TextEncoder().encode(value);
const sha = (value: Uint8Array): string => createHash("sha256").update(value).digest("hex");

/** Byte equality without depending on TS' `Uint8Array<ArrayBufferLike>` variance. */
function expectSameBytes(actual: Uint8Array, expected: Uint8Array): void {
  expect(Buffer.from(actual).equals(Buffer.from(expected))).toBe(true);
}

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

function u32be(value: number): number[] {
  return [(value >>> 24) & 0xff, (value >>> 16) & 0xff, (value >>> 8) & 0xff, value & 0xff];
}

function pngChunk(type: string, data: Uint8Array): Uint8Array {
  const typeBytes = text(type);
  const crcInput = bytes(typeBytes, data);
  return bytes(
    Uint8Array.from(u32be(data.byteLength)),
    crcInput,
    Uint8Array.from(u32be(crc32(crcInput))),
  );
}

/** A valid 2×2 RGBA PNG carrying fake EXIF GPS + a text comment. */
function buildPngWithExif(): Uint8Array {
  const width = 2;
  const height = 2;
  const raw = new Uint8Array(width * height * 4 + height);
  for (let index = 0; index < raw.byteLength; index += 1) raw[index] = index & 0xff;
  return bytes(
    Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk("IHDR", bytes(Uint8Array.from(u32be(width)), Uint8Array.from(u32be(height)), [8, 6, 0, 0, 0])),
    pngChunk("sRGB", Uint8Array.from([0])),
    pngChunk("eXIf", text("GPSLatitude=52.5163;GPSLongitude=13.3777")),
    pngChunk("tEXt", text("Comment\0Berlin HQ rooftop")),
    pngChunk("IDAT", new Uint8Array(deflateSync(raw))),
    pngChunk("IEND", new Uint8Array(0)),
  );
}

function jpegSegment(marker: number, payload: Uint8Array): Uint8Array {
  const length = payload.byteLength + 2;
  return bytes(Uint8Array.from([0xff, marker, (length >> 8) & 0xff, length & 0xff]), payload);
}

/** A minimal JPEG with APP1 EXIF/GPS, APP13 IPTC and a COM comment. */
function buildJpegWithExif(variant = 0): Uint8Array {
  const app0 = jpegSegment(0xe0, bytes(text("JFIF\0"), [1, 1, 0, 0, 1, 0, 1, 0, 0]));
  const sof0 = jpegSegment(0xc0, bytes([8], [0x00, 0x40], [0x00, 0x50], [1, 1, 0x11, 0]));
  return bytes(
    Uint8Array.from([0xff, 0xd8]),
    app0,
    sof0,
    jpegSegment(
      0xe1,
      bytes(text("Exif\0\0"), text(`GPSLatitude=52.5163;GPSLongitude=13.3777;variant=${variant}`)),
    ),
    jpegSegment(0xed, text("Photoshop 3.0\0IPTC byline secret")),
    jpegSegment(0xfe, text(`Berlin HQ rooftop camera note ${variant}`)),
    Uint8Array.from([0xff, 0xda, 0x00, 0x08, 1, 1, 0, 0, 63, 0]),
    Uint8Array.from([0x12 ^ variant, 0x34, 0xff, 0x00, 0x56, 0x78]),
    Uint8Array.from([0xff, 0xd9]),
  );
}

function mediaItems(job: Json): Json[] {
  return Array.isArray(job.items) ? (job.items as Json[]) : [];
}

async function call(
  base: string,
  method: string,
  path: string,
  body?: unknown,
  headers: Record<string, string> = {},
): Promise<{ status: number; json: Json }> {
  const init: RequestInit = { method, headers: { ...headers } };
  if (body !== undefined) {
    init.headers = { ...headers, "content-type": "application/json" };
    init.body = JSON.stringify(body);
  }
  const response = await fetch(`${base}${path}`, init);
  const payload = await response.text();
  return {
    status: response.status,
    json: payload.trim().length > 0 ? (JSON.parse(payload) as Json) : {},
  };
}

describe("multimodal ingest — POST /v1/ingest/batch → GET /v1/evidence/:id/media", () => {
  test("strips EXIF before hashing and serves exactly the clean bytes", async () => {
    const runtime = await startServer();
    const png = buildPngWithExif();
    const jpeg = buildJpegWithExif();
    const cleanPng = stripImageMetadata(png, "image/png").cleanBytes;
    const cleanJpeg = stripImageMetadata(jpeg, "image/jpeg").cleanBytes;

    const form = new FormData();
    form.append("files", new File([png], "rooftop-diagram.png", { type: "image/png" }));
    form.append("files", new File([jpeg], "warehouse-photo.jpg", { type: "image/jpeg" }));
    form.append("scopeId", DEFAULT_PRIVATE_SCOPE_ID);

    const response = await fetch(`${runtime.url}/v1/ingest/batch`, {
      method: "POST",
      body: form,
    });
    expect(response.status).toBe(202);
    const accepted = (await response.json()) as Json;
    expect(accepted.success).toBe(true);
    expect(accepted.accepted).toBe(2);
    expect(accepted.hasMedia).toBe(true);
    // The batch item receipt names the raster immediately at acceptance.
    const seeded = mediaItems(accepted);
    expect(seeded.map((item) => item.filename)).toEqual([
      "rooftop-diagram.png",
      "warehouse-photo.jpg",
    ]);
    expect(seeded.every((item) => item.hasMedia === true)).toBe(true);
    expect(seeded[0]?.mediaType).toBe("image/png");
    expect(seeded[1]?.mediaType).toBe("image/jpeg");

    const job = await waitForJob(runtime.url, accepted.jobId as string);
    expect(job.status).toBe("completed");
    expect(job.failedFiles).toBe(0);
    expect(job.evidenceCount).toBe(2);

    const receipts = mediaItems(job);
    const pngReceipt = receipts.find((item) => item.filename === "rooftop-diagram.png") as Json;
    const jpegReceipt = receipts.find((item) => item.filename === "warehouse-photo.jpg") as Json;
    for (const receipt of [pngReceipt, jpegReceipt]) {
      expect(receipt.hasMedia).toBe(true);
      expect(receipt.evidenceIds).toHaveLength(1);
      expect(receipt.mediaSha256).toBe(sha(
        receipt.mediaType === "image/png" ? cleanPng : cleanJpeg,
      ));
      expect(receipt.mediaSha256).not.toBe(sha(
        receipt.mediaType === "image/png" ? png : jpeg,
      ));
      expect(receipt.strippedSegments.length).toBeGreaterThan(0);
    }
    expect(pngReceipt.width).toBe(2);
    expect(pngReceipt.height).toBe(2);
    expect(jpegReceipt.width).toBe(80);
    expect(jpegReceipt.height).toBe(64);

    // Stored bytes (embedded base64 in the decrypted record) carry no GPS.
    const pngRecord = await call(
      runtime.url,
      "GET",
      `/v1/evidence/${encodeURIComponent(pngReceipt.evidenceIds[0] as string)}`,
    );
    expect(pngRecord.status).toBe(200);
    const storedPng = Buffer.from(pngRecord.json.evidence.media.dataBase64, "base64");
    expect(storedPng.includes(Buffer.from("GPSLatitude"))).toBe(false);
    expect(storedPng.includes(Buffer.from("Berlin HQ rooftop"))).toBe(false);
    expect(storedPng.equals(Buffer.from(cleanPng))).toBe(true);
    expect(pngRecord.json.evidence.media.sha256).toBe(sha(cleanPng));
    expect(pngRecord.json.evidence.metadata.format).toBe("image");
    expect(pngRecord.json.evidence.content).toContain("rooftop diagram");

    for (const [receipt, expected, mime] of [
      [pngReceipt, cleanPng, "image/png"],
      [jpegReceipt, cleanJpeg, "image/jpeg"],
    ] as const) {
      const evidenceId = receipt.evidenceIds[0] as string;
      const media = await fetch(
        `${runtime.url}/v1/evidence/${encodeURIComponent(evidenceId)}/media`,
      );
      expect(media.status).toBe(200);
      expect(media.headers.get("content-type")).toBe(mime);
      expect(media.headers.get("x-content-type-options")).toBe("nosniff");
      expect(media.headers.get("content-security-policy")).toBe("default-src 'none'; sandbox");
      expect(media.headers.get("cache-control")).toBe("private, no-store");
      const served = new Uint8Array(await media.arrayBuffer());
      expectSameBytes(served, expected);
      expect(Buffer.from(served).includes(Buffer.from("GPSLatitude"))).toBe(false);
    }
  });

  test("two different images with the same filename and dimensions both persist", async () => {
    const runtime = await startServer();
    const first = buildJpegWithExif(0);
    const second = buildJpegWithExif(1);
    const cleanFirst = stripImageMetadata(first, "image/jpeg").cleanBytes;
    const cleanSecond = stripImageMetadata(second, "image/jpeg").cleanBytes;
    expect(sha(cleanFirst)).not.toBe(sha(cleanSecond));

    const form = new FormData();
    // Same filename, same 80×64 dimensions, different pixels/EXIF.
    form.append("files", new File([first], "IMG_0001.jpg", { type: "image/jpeg" }));
    form.append("files", new File([second], "IMG_0001.jpg", { type: "image/jpeg" }));
    form.append("scopeId", DEFAULT_PRIVATE_SCOPE_ID);
    const accepted = await fetch(`${runtime.url}/v1/ingest/batch`, {
      method: "POST",
      body: form,
    });
    expect(accepted.status).toBe(202);
    const job = await waitForJob(
      runtime.url,
      ((await accepted.json()) as Json).jobId as string,
    );
    expect(job.status).toBe("completed");
    expect(job.failedFiles).toBe(0);
    expect(job.evidenceCount).toBe(2);

    const receipts = mediaItems(job);
    expect(receipts).toHaveLength(2);
    expect(receipts[0]?.filename).toBe("IMG_0001.jpg");
    expect(receipts[1]?.filename).toBe("IMG_0001.jpg");
    const firstId = receipts[0]?.evidenceIds[0] as string;
    const secondId = receipts[1]?.evidenceIds[0] as string;
    expect(typeof firstId).toBe("string");
    expect(typeof secondId).toBe("string");
    expect(firstId).not.toBe(secondId);
    // Each receipt carries the hash of its own stripped bytes, not the other's.
    expect(receipts[0]?.mediaSha256).toBe(sha(cleanFirst));
    expect(receipts[1]?.mediaSha256).toBe(sha(cleanSecond));

    for (const [id, expected] of [
      [firstId, cleanFirst],
      [secondId, cleanSecond],
    ] as const) {
      const served = await fetch(`${runtime.url}/v1/evidence/${encodeURIComponent(id)}/media`);
      expect(served.status).toBe(200);
      expectSameBytes(new Uint8Array(await served.arrayBuffer()), expected);
    }
    const firstRecord = runtime.engine.getEvidence(firstId);
    const secondRecord = runtime.engine.getEvidence(secondId);
    expect(Buffer.from(firstRecord?.media?.dataBase64 ?? "", "base64").equals(Buffer.from(cleanFirst))).toBe(
      true,
    );
    expect(Buffer.from(secondRecord?.media?.dataBase64 ?? "", "base64").equals(Buffer.from(cleanSecond))).toBe(
      true,
    );

    // Re-uploading byte-identical bytes stays idempotent: same evidence id,
    // counted as a duplicate, never a third record.
    const replayForm = new FormData();
    replayForm.append("files", new File([first], "IMG_0001.jpg", { type: "image/jpeg" }));
    replayForm.append("scopeId", DEFAULT_PRIVATE_SCOPE_ID);
    const replayAccepted = await fetch(`${runtime.url}/v1/ingest/batch`, {
      method: "POST",
      body: replayForm,
    });
    expect(replayAccepted.status).toBe(202);
    const replay = await waitForJob(
      runtime.url,
      ((await replayAccepted.json()) as Json).jobId as string,
    );
    expect(replay.status).toBe("completed");
    expect(replay.evidenceCount).toBe(0);
    expect(replay.duplicateFiles).toBe(1);
    expect(mediaItems(replay)[0]?.evidenceIds).toEqual([firstId]);
  });

  test("rejects an SVG renamed .png instead of storing it as an image", async () => {
    const runtime = await startServer();
    const svg = '<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"></svg>';
    const form = new FormData();
    form.append("files", new File([svg], "evil.png", { type: "image/png" }));
    const response = await fetch(`${runtime.url}/v1/ingest/batch`, {
      method: "POST",
      body: form,
    });
    expect(response.status).toBe(400);
    const body = (await response.json()) as Json;
    expect(body.code).toBe("invalid_image");

    const json = await call(runtime.url, "POST", "/v1/ingest/batch", {
      files: [
        {
          name: "evil.gif",
          contentBase64: Buffer.from("<svg><script>alert(1)</script></svg>").toString("base64"),
          mimeType: "image/gif",
        },
      ],
    });
    expect(json.status).toBe(400);
    expect(json.json.code).toBe("invalid_image");
    expect(
      runtime.engine.listEvidenceBySource(DEFAULT_PRIVATE_SCOPE_ID, "upload://evil.png", 10),
    ).toHaveLength(0);
  });

  test("accepts truncated but valid-magic rasters without hanging", async () => {
    const runtime = await startServer();
    const pngSignature = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const form = new FormData();
    form.append("files", new File([pngSignature], "tiny.png", { type: "image/png" }));
    const response = await fetch(`${runtime.url}/v1/ingest/batch`, {
      method: "POST",
      body: form,
    });
    expect(response.status).toBe(202);
    const job = await waitForJob(runtime.url, ((await response.json()) as Json).jobId as string);
    expect(job.status).toBe("completed");
    expect(job.failedFiles).toBe(0);
    expect(mediaItems(job)[0]?.hasMedia).toBe(true);
  });

  test("accepts JSON base64 image uploads", async () => {
    const runtime = await startServer();
    const jpeg = buildJpegWithExif();
    const accepted = await call(runtime.url, "POST", "/v1/ingest/batch", {
      scopeId: DEFAULT_PRIVATE_SCOPE_ID,
      files: [
        {
          name: "scan.jpeg",
          contentBase64: Buffer.from(jpeg).toString("base64"),
          mimeType: "image/jpeg",
        },
      ],
    });
    expect(accepted.status).toBe(202);
    const job = await waitForJob(runtime.url, accepted.json.jobId as string);
    expect(job.status).toBe("completed");
    const receipt = mediaItems(job)[0] as Json;
    expect(receipt.hasMedia).toBe(true);
    expect(receipt.mediaType).toBe("image/jpeg");
    const served = await fetch(
      `${runtime.url}/v1/evidence/${encodeURIComponent(receipt.evidenceIds[0] as string)}/media`,
    );
    expect(served.status).toBe(200);
    const body = new Uint8Array(await served.arrayBuffer());
    expectSameBytes(body, stripImageMetadata(jpeg, "image/jpeg").cleanBytes);
  });

  test("rejects an oversized image synchronously with 413", async () => {
    const runtime = await startServer();
    const oversized = new Uint8Array(10 * 1024 * 1024 + 1);
    oversized.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
    const form = new FormData();
    form.append("files", new File([oversized], "huge.png", { type: "image/png" }));
    const response = await fetch(`${runtime.url}/v1/ingest/batch`, {
      method: "POST",
      body: form,
    });
    expect(response.status).toBe(413);
    const payload = (await response.json()) as Json;
    expect(payload.code).toBe("payload_too_large");
  });

  test("denies a cross-scope read key with 403 scope_forbidden", async () => {
    const runtime = await startServer();
    const jpeg = buildJpegWithExif();
    const accepted = await call(runtime.url, "POST", "/v1/ingest/batch", {
      scopeId: DEFAULT_PRIVATE_SCOPE_ID,
      files: [{ name: "photo.jpg", contentBase64: Buffer.from(jpeg).toString("base64") }],
    });
    const job = await waitForJob(runtime.url, accepted.json.jobId as string);
    const evidenceId = mediaItems(job)[0]?.evidenceIds[0] as string;
    expect(typeof evidenceId).toBe("string");

    runtime.engine.createScope(
      { id: "scope:other-tenant", name: "Other tenant", kind: "team" },
      runtime.signer,
    );
    const keyStore = new ApiKeyStore(runtime.engine.db);
    const otherKey = keyStore.create({
      name: "other-tenant reader",
      role: "read",
      scopes: ["scope:other-tenant"],
    });
    const denied = await fetch(
      `${runtime.url}/v1/evidence/${encodeURIComponent(evidenceId)}/media`,
      { headers: { "x-api-key": otherKey.key } },
    );
    expect(denied.status).toBe(403);
    const body = (await denied.json()) as Json;
    expect(body.code).toBe("scope_forbidden");

    // A key that owns the scope still reads the same bytes.
    const ownerKey = keyStore.create({
      name: "private reader",
      role: "read",
      scopes: [DEFAULT_PRIVATE_SCOPE_ID],
    });
    const allowed = await fetch(
      `${runtime.url}/v1/evidence/${encodeURIComponent(evidenceId)}/media`,
      { headers: { "x-api-key": ownerKey.key } },
    );
    expect(allowed.status).toBe(200);
    expectSameBytes(
      new Uint8Array(await allowed.arrayBuffer()),
      stripImageMetadata(jpeg, "image/jpeg").cleanBytes,
    );
  });

  test("forget({ cryptoShred: true }) shreds the image: 404 and no stored bytes", async () => {
    const runtime = await startServer();
    const png = buildPngWithExif();
    const accepted = await call(runtime.url, "POST", "/v1/ingest/batch", {
      scopeId: DEFAULT_PRIVATE_SCOPE_ID,
      files: [{ name: "secret.png", contentBase64: Buffer.from(png).toString("base64") }],
    });
    const job = await waitForJob(runtime.url, accepted.json.jobId as string);
    const evidenceId = mediaItems(job)[0]?.evidenceIds[0] as string;
    const before = await fetch(
      `${runtime.url}/v1/evidence/${encodeURIComponent(evidenceId)}/media`,
    );
    expect(before.status).toBe(200);

    const forgotten = await call(runtime.url, "POST", "/v1/forget", {
      scope: DEFAULT_PRIVATE_SCOPE_ID,
      evidenceId,
      reason: "multimodal crypto-shred proof",
      cryptoShred: true,
    });
    expect(forgotten.status).toBe(200);
    expect(forgotten.json.cryptoShredded).toBe(true);

    const after = await fetch(
      `${runtime.url}/v1/evidence/${encodeURIComponent(evidenceId)}/media`,
    );
    expect(after.status).toBe(404);
    const body = (await after.json()) as Json;
    expect(body.code).toBe("evidence.media.not_found");

    const record = runtime.engine.getEvidence(evidenceId);
    expect(record?.content).toBeNull();
    // Descriptor-only media survives, payload bytes/URI/caption do not.
    expect(record?.media?.mimeType).toBe("image/png");
    expect(record?.media?.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(record?.media?.dataBase64).toBeUndefined();
    expect(record?.media?.uri).toBeUndefined();
    expect(record?.media?.caption).toBeUndefined();
    const keyRows = runtime.engine.db
      .prepare("SELECT COUNT(*) AS count FROM encryption_keys WHERE evidence_id = ?")
      .get<{ count: number }>(evidenceId);
    expect(keyRows?.count ?? 0).toBe(0);
  });

  test("never serves SVG and 404s a record without inline media", async () => {
    const runtime = await startServer();
    const svg = await runtime.engine.recordEvidence(
      {
        scopeId: DEFAULT_PRIVATE_SCOPE_ID,
        content: "Vector logo evidence",
        sourceClass: "bulk_upload",
        sourceUri: "upload://logo.svg",
        cryptoShred: true,
        media: {
          mimeType: "image/svg+xml",
          dataBase64: Buffer.from("<svg onload=alert(1)></svg>").toString("base64"),
          caption: "logo",
        },
      },
      runtime.signer,
    );
    const svgResponse = await fetch(
      `${runtime.url}/v1/evidence/${encodeURIComponent(svg.id)}/media`,
    );
    expect(svgResponse.status).toBe(404);
    expect(((await svgResponse.json()) as Json).code).toBe("evidence.media.not_found");

    const textOnly = await runtime.engine.recordEvidence(
      {
        scopeId: DEFAULT_PRIVATE_SCOPE_ID,
        content: "No media here",
        sourceClass: "bulk_upload",
        sourceUri: "upload://text.md",
      },
      runtime.signer,
    );
    const textResponse = await fetch(
      `${runtime.url}/v1/evidence/${encodeURIComponent(textOnly.id)}/media`,
    );
    expect(textResponse.status).toBe(404);

    const missing = await fetch(`${runtime.url}/v1/evidence/ev_does_not_exist/media`);
    expect(missing.status).toBe(404);
  });

  test("non-image uploads keep their document behaviour", async () => {
    const runtime = await startServer();
    const accepted = await call(runtime.url, "POST", "/v1/ingest/batch", {
      scopeId: DEFAULT_PRIVATE_SCOPE_ID,
      files: [{ name: "runbook.md", text: "# Runbook\n\nMultimodal does not disturb text." }],
    });
    const job = await waitForJob(runtime.url, accepted.json.jobId as string);
    expect(job.status).toBe("completed");
    const receipt = mediaItems(job)[0] as Json;
    expect(receipt.hasMedia).toBe(false);
    expect(receipt.mediaType).toBeUndefined();
    expect(receipt.evidenceIds).toHaveLength(1);
    const record = runtime.engine.getEvidence(receipt.evidenceIds[0] as string);
    expect(record?.media).toBeUndefined();
    expect(record?.content).toContain("Multimodal does not disturb text");
  });
});
