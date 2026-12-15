/**
 * Bulk-ingest parity for the remote client.
 *
 * Every test drives an injected `fetch`, so nothing touches the network: the
 * recorded request is asserted byte for byte (JSON body / `FormData` parts,
 * query string, `X-API-Key`, and the deliberate absence of a manual
 * `Content-Type` on a multipart request so `fetch` owns the boundary), and the
 * responses are the exact shapes `packages/cli/src/server.ts` serves under
 * `/v1/ingest/*`.
 *
 * The polling helper is covered through a scripted status sequence, a real
 * `AbortController`, and a zero budget for the timeout path, so the bounded
 * behaviour is proven rather than assumed.
 */

import { describe, expect, test } from "bun:test";

import {
  CortexError,
  CortexHttpClient,
  CortexHttpError,
  type HttpFetch,
  type IngestBatchAccepted,
  type IngestJob,
  type IngestReconcileMode,
} from "../src/index.ts";

const SCOPE = "scope:team";
const DEFAULT_SCOPE = "scope:private";

interface RecordedCall {
  method: string;
  url: URL;
  /** Lower-cased header names, exactly as they would go on the wire. */
  headers: Record<string, string>;
  /** Parsed JSON body, when the client sent one. */
  json?: unknown;
  /** Multipart body, when the client sent `FormData`. */
  form?: FormData;
}

interface Answer {
  status?: number;
  payload: unknown;
}

function recordingFetch(
  answer: (call: RecordedCall, index: number) => Answer,
): { fetchImpl: HttpFetch; calls: RecordedCall[] } {
  const calls: RecordedCall[] = [];
  const fetchImpl = (async (input: string, init?: RequestInit) => {
    const url = new URL(String(input));
    const method = String(init?.method ?? "GET").toUpperCase();
    const headers: Record<string, string> = {};
    for (const [key, value] of Object.entries(
      (init?.headers ?? {}) as Record<string, string>,
    )) {
      headers[key.toLowerCase()] = value;
    }
    const call: RecordedCall = { method, url, headers };
    const body = init?.body;
    if (body instanceof FormData) call.form = body;
    else if (typeof body === "string") call.json = JSON.parse(body) as unknown;
    calls.push(call);
    const result = answer(call, calls.length - 1);
    return {
      ok: (result.status ?? 200) < 400,
      status: result.status ?? 200,
      text: async () => JSON.stringify(result.payload),
    } as Response;
  }) as HttpFetch;
  return { fetchImpl, calls };
}

function newClient(fetchImpl: HttpFetch, scopeId?: string): CortexHttpClient {
  return new CortexHttpClient({
    baseUrl: "http://cortex.test",
    apiKey: "test-key",
    fetch: fetchImpl,
    maxRetries: 0,
    ...(scopeId !== undefined ? { scopeId } : {}),
  });
}

async function caught(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  throw new Error("expected the promise to reject");
}

/** The `202` answer of `POST /v1/ingest/batch`. */
const ACCEPTED = {
  success: true,
  jobId: "job_upload_1",
  accepted: 2,
  bytes: 42,
  status: "queued",
  hasMedia: true,
  items: [
    {
      filename: "notes.md",
      sourceUri: "upload://notes.md",
      evidenceIds: [],
      evidenceCount: 0,
      hasMedia: false,
    },
    {
      filename: "diagram.png",
      sourceUri: "upload://diagram.png",
      evidenceIds: [],
      evidenceCount: 0,
      hasMedia: true,
      mediaType: "image/png",
    },
  ],
};

/** One live `GET /v1/ingest/status` snapshot, flat like the daemon's answer. */
const JOB_QUEUED = {
  success: true,
  id: "job_upload_1",
  kind: "upload",
  status: "queued",
  scopeId: SCOPE,
  totalFiles: 2,
  accepted: 2,
  processedFiles: 0,
  evidenceCount: 0,
  failedFiles: 0,
  duplicateFiles: 0,
  blockedFiles: 0,
  bytes: 42,
  createdAt: 1_700_000_000_000,
  errors: [],
  items: [],
};

const JOB_RUNNING = {
  ...JOB_QUEUED,
  status: "running",
  processedFiles: 1,
  evidenceCount: 4,
  processedBytes: 24,
  currentFile: "notes.md",
  startedAt: 1_700_000_000_010,
  elapsedMs: 120,
  etaMs: 80,
};

const JOB_COMPLETED = {
  ...JOB_QUEUED,
  status: "completed",
  processedFiles: 2,
  evidenceCount: 9,
  processedBytes: 42,
  startedAt: 1_700_000_000_010,
  finishedAt: 1_700_000_000_500,
  elapsedMs: 490,
  graphEntities: 3,
  graphRelations: 2,
  graphBuildElapsedMs: 12,
  items: [
    {
      filename: "notes.md",
      sourceUri: "upload://notes.md",
      evidenceIds: ["ev_1", "ev_2"],
      evidenceCount: 2,
      hasMedia: false,
    },
    {
      filename: "diagram.png",
      sourceUri: "upload://diagram.png",
      evidenceIds: ["ev_3"],
      evidenceCount: 1,
      hasMedia: true,
      mediaType: "image/png",
      mediaSha256: "a".repeat(64),
      width: 320,
      height: 200,
      caption: "A hand-drawn diagram",
      strippedSegments: ["exif", "xmp"],
    },
  ],
};

describe("CortexHttpClient.ingestBatch", () => {
  test("JSON mode sends text, base64, scope, chunk and dedupeByContent", async () => {
    const { fetchImpl, calls } = recordingFetch(() => ({ status: 202, payload: ACCEPTED }));
    const client = newClient(fetchImpl);

    const accepted: IngestBatchAccepted = await client.ingestBatch(
      [
        { name: "notes.md", text: "# Deploys\n\nFridays only." },
        { name: "scan.pdf", contentBase64: "JVBERi0xLjQ=", mimeType: "application/pdf" },
      ],
      { scopeId: SCOPE, chunk: true, dedupeByContent: true },
    );

    expect(calls).toHaveLength(1);
    const call = calls[0] as RecordedCall;
    expect(call.method).toBe("POST");
    expect(call.url.pathname).toBe("/v1/ingest/batch");
    expect(call.url.search).toBe("");
    expect(call.headers["x-api-key"]).toBe("test-key");
    expect(call.headers["content-type"]).toBe("application/json");
    expect(call.form).toBeUndefined();

    const body = call.json as {
      files: Array<Record<string, unknown>>;
      scopeId: string;
      chunk: boolean;
      dedupeByContent: boolean;
    };
    expect(body.files).toEqual([
      { name: "notes.md", text: "# Deploys\n\nFridays only." },
      { name: "scan.pdf", contentBase64: "JVBERi0xLjQ=", mimeType: "application/pdf" },
    ]);
    expect(body.scopeId).toBe(SCOPE);
    expect(body.chunk).toBe(true);
    expect(body.dedupeByContent).toBe(true);

    expect(accepted.success).toBe(true);
    expect(accepted.jobId).toBe("job_upload_1");
    expect(accepted.accepted).toBe(2);
    expect(accepted.bytes).toBe(42);
    expect(accepted.status).toBe("queued");
    expect(accepted.hasMedia).toBe(true);
    expect(accepted.items?.map((item) => item.filename)).toEqual(["notes.md", "diagram.png"]);
    expect(accepted.items?.[1]?.mediaType).toBe("image/png");
    expect(accepted.items?.[1]?.hasMedia).toBe(true);
  });

  test("omits unset knobs and defaults to the client's write scope", async () => {
    const { fetchImpl, calls } = recordingFetch(() => ({ status: 202, payload: ACCEPTED }));
    const pinned = newClient(fetchImpl, "scope:pinned");

    await pinned.ingestBatch([{ name: "notes.md", text: "hello" }]);

    const body = (calls[0] as RecordedCall).json as Record<string, unknown>;
    expect(body.scopeId).toBe("scope:pinned");
    expect("chunk" in body).toBe(false);
    expect("dedupeByContent" in body).toBe(false);

    await newClient(fetchImpl).ingestBatch([{ name: "notes.md", text: "hello" }]);
    const defaulted = (calls[1] as RecordedCall).json as Record<string, unknown>;
    expect(defaulted.scopeId).toBe(DEFAULT_SCOPE);
  });

  test("JSON mode base64-encodes binary content instead of dropping it", async () => {
    const { fetchImpl, calls } = recordingFetch(() => ({ status: 202, payload: ACCEPTED }));
    const client = newClient(fetchImpl);

    await client.ingestBatch(
      [
        {
          name: "pixel.png",
          content: new Uint8Array([1, 2, 3]),
          mimeType: "image/png",
        },
      ],
      { scopeId: SCOPE, mode: "json" },
    );

    const body = (calls[0] as RecordedCall).json as {
      files: Array<Record<string, unknown>>;
    };
    expect(body.files).toEqual([
      { name: "pixel.png", contentBase64: "AQID", mimeType: "image/png" },
    ]);
  });

  test("multipart mode keeps the filename, bytes, MIME type and fetch's boundary", async () => {
    const bytes = new Uint8Array([1, 2, 3, 4]);
    const { fetchImpl, calls } = recordingFetch(() => ({ status: 202, payload: ACCEPTED }));
    const client = newClient(fetchImpl);

    await client.ingestBatch(
      [{ name: "diagram.png", content: bytes, mimeType: "image/png" }],
      { scopeId: SCOPE, mode: "multipart", chunk: false, dedupeByContent: false },
    );

    const call = calls[0] as RecordedCall;
    expect(call.method).toBe("POST");
    expect(call.url.pathname).toBe("/v1/ingest/batch");
    // The boundary must be generated by `fetch` from the FormData body.
    expect(call.headers["content-type"]).toBeUndefined();
    expect(call.headers["x-api-key"]).toBe("test-key");
    expect(call.json).toBeUndefined();
    expect(call.form).toBeInstanceOf(FormData);

    const form = call.form as FormData;
    const parts = form.getAll("files");
    expect(parts).toHaveLength(1);
    const part = parts[0] as File;
    expect(part.name).toBe("diagram.png");
    expect(part.type).toBe("image/png");
    expect(part.size).toBe(bytes.byteLength);
    expect(new Uint8Array(await part.arrayBuffer())).toEqual(bytes);
    expect(form.get("scopeId")).toBe(SCOPE);
    expect(form.get("chunk")).toBe("false");
    expect(form.get("dedupeByContent")).toBe("false");
  });

  test("binary input selects multipart by default and omits an unset dedupe flag", async () => {
    const { fetchImpl, calls } = recordingFetch(() => ({ status: 202, payload: ACCEPTED }));
    const client = newClient(fetchImpl);

    await client.ingestBatch([{ name: "raw.bin", content: new Uint8Array([9]) }], {
      scopeId: SCOPE,
    });

    const form = (calls[0] as RecordedCall).form as FormData;
    expect(form).toBeInstanceOf(FormData);
    expect((form.get("files") as File).name).toBe("raw.bin");
    expect(form.get("chunk")).toBe("false");
    expect(form.get("dedupeByContent")).toBeNull();
  });

  test("rejects an empty batch before any request is sent", async () => {
    const { fetchImpl, calls } = recordingFetch(() => ({ status: 202, payload: ACCEPTED }));
    const client = newClient(fetchImpl);

    const error = await caught(client.ingestBatch([]));
    expect(error).toBeInstanceOf(CortexError);
    expect((error as CortexError).code).toBe("invalid_request");
    expect(calls).toHaveLength(0);
  });

  test("rejects a nameless file before any request is sent", async () => {
    const { fetchImpl, calls } = recordingFetch(() => ({ status: 202, payload: ACCEPTED }));
    const client = newClient(fetchImpl);

    const error = await caught(client.ingestBatch([{ name: "  ", text: "x" }]));
    expect(error).toBeInstanceOf(CortexError);
    expect((error as CortexError).code).toBe("invalid_request");
    expect(calls).toHaveLength(0);
  });

  test("fails honestly on an acceptance that names no job", async () => {
    const { fetchImpl } = recordingFetch(() => ({
      status: 202,
      payload: { success: true, accepted: 1, bytes: 3, status: "queued" },
    }));
    const client = newClient(fetchImpl);

    const error = await caught(client.ingestBatch([{ name: "notes.md", text: "x" }]));
    expect(error).toBeInstanceOf(CortexHttpError);
    expect((error as CortexHttpError).code).toBe("invalid_response");
  });

  test("JSON mode forwards reconcile and ocr", async () => {
    const { fetchImpl, calls } = recordingFetch(() => ({ status: 202, payload: ACCEPTED }));
    const client = newClient(fetchImpl);
    const reconcile: IngestReconcileMode = "attach_media";

    await client.ingestBatch([{ name: "notes.md", text: "hello" }], {
      scopeId: SCOPE,
      reconcile,
      ocr: true,
    });

    const body = (calls[0] as RecordedCall).json as Record<string, unknown>;
    expect(body.reconcile).toBe("attach_media");
    expect(body.ocr).toBe(true);
    // The pre-existing knobs are untouched by the additive fields.
    expect(body.scopeId).toBe(SCOPE);
    expect(body.files).toHaveLength(1);
  });

  test("multipart mode forwards reconcile and ocr as form parts", async () => {
    const { fetchImpl, calls } = recordingFetch(() => ({ status: 202, payload: ACCEPTED }));
    const client = newClient(fetchImpl);

    await client.ingestBatch(
      [{ name: "scan.png", content: new Uint8Array([4, 5]), mimeType: "image/png" }],
      { scopeId: SCOPE, mode: "multipart", reconcile: "supersede", ocr: false },
    );

    const call = calls[0] as RecordedCall;
    expect(call.json).toBeUndefined();
    const form = call.form as FormData;
    expect(form).toBeInstanceOf(FormData);
    expect(form.get("reconcile")).toBe("supersede");
    // An explicit `false` must reach the daemon, unlike an unset flag.
    expect(form.get("ocr")).toBe("false");
    expect((form.get("files") as File).name).toBe("scan.png");
  });

  test("omits reconcile and ocr when they are unset in both wire modes", async () => {
    const { fetchImpl, calls } = recordingFetch(() => ({ status: 202, payload: ACCEPTED }));
    const client = newClient(fetchImpl);

    await client.ingestBatch([{ name: "notes.md", text: "hello" }], { scopeId: SCOPE });
    const jsonBody = (calls[0] as RecordedCall).json as Record<string, unknown>;
    expect("reconcile" in jsonBody).toBe(false);
    expect("ocr" in jsonBody).toBe(false);

    await client.ingestBatch([{ name: "raw.bin", content: new Uint8Array([6]) }], {
      scopeId: SCOPE,
      mode: "multipart",
    });
    const form = (calls[1] as RecordedCall).form as FormData;
    expect(form.get("reconcile")).toBeNull();
    expect(form.get("ocr")).toBeNull();
  });
});

describe("CortexHttpClient ingest job surface", () => {
  test("ingestDir posts the directory and echoes the canonical path", async () => {
    const { fetchImpl, calls } = recordingFetch(() => ({
      status: 202,
      payload: {
        success: true,
        jobId: "job_dir_1",
        accepted: 3,
        bytes: 900,
        status: "queued",
        path: "/data/imports/q3",
      },
    }));
    const client = newClient(fetchImpl);

    const accepted = await client.ingestDir({
      path: "/data/imports/q3",
      scopeId: SCOPE,
      chunk: true,
    });

    const call = calls[0] as RecordedCall;
    expect(call.method).toBe("POST");
    expect(call.url.pathname).toBe("/v1/ingest/dir");
    expect(call.json).toEqual({ path: "/data/imports/q3", scopeId: SCOPE, chunk: true });
    expect(accepted.jobId).toBe("job_dir_1");
    expect(accepted.accepted).toBe(3);
    expect(accepted.path).toBe("/data/imports/q3");
  });

  test("ingestDir forwards reconcile and ocr in the JSON body", async () => {
    const { fetchImpl, calls } = recordingFetch(() => ({
      status: 202,
      payload: {
        success: true,
        jobId: "job_dir_2",
        accepted: 1,
        bytes: 120,
        status: "queued",
        path: "/data/imports/q4",
      },
    }));
    const client = newClient(fetchImpl);

    const accepted = await client.ingestDir({
      path: "/data/imports/q4",
      scopeId: SCOPE,
      reconcile: "auto",
      ocr: true,
    });

    expect((calls[0] as RecordedCall).json).toEqual({
      path: "/data/imports/q4",
      scopeId: SCOPE,
      reconcile: "auto",
      ocr: true,
    });
    expect(accepted.jobId).toBe("job_dir_2");
    expect(accepted.path).toBe("/data/imports/q4");
  });

  test("ingestDir omits reconcile and ocr when they are unset", async () => {
    const { fetchImpl, calls } = recordingFetch(() => ({
      status: 202,
      payload: { success: true, jobId: "job_dir_3", accepted: 0, bytes: 0, status: "queued" },
    }));
    const client = newClient(fetchImpl);

    await client.ingestDir({ path: "/data/imports/q5" });

    const body = (calls[0] as RecordedCall).json as Record<string, unknown>;
    expect("reconcile" in body).toBe(false);
    expect("ocr" in body).toBe(false);
  });

  test("ingestStatus reads one job by jobId without a scope parameter", async () => {
    const { fetchImpl, calls } = recordingFetch(() => ({ payload: JOB_RUNNING }));
    const client = newClient(fetchImpl);

    const job: IngestJob = await client.ingestStatus({ jobId: "job_upload_1" });

    const call = calls[0] as RecordedCall;
    expect(call.method).toBe("GET");
    expect(call.url.pathname).toBe("/v1/ingest/status");
    expect(call.url.searchParams.get("jobId")).toBe("job_upload_1");
    expect(call.url.searchParams.has("scope")).toBe(false);
    expect(call.headers["x-api-key"]).toBe("test-key");

    expect(job.id).toBe("job_upload_1");
    expect(job.kind).toBe("upload");
    expect(job.status).toBe("running");
    expect(job.scopeId).toBe(SCOPE);
    expect(job.totalFiles).toBe(2);
    expect(job.accepted).toBe(2);
    expect(job.processedFiles).toBe(1);
    expect(job.evidenceCount).toBe(4);
    expect(job.processedBytes).toBe(24);
    expect(job.currentFile).toBe("notes.md");
    expect(job.errors).toEqual([]);
  });

  test("ingestStatus reads the newest job of a scope, including the durable ledger twin", async () => {
    const { fetchImpl, calls } = recordingFetch(() => ({
      payload: {
        success: true,
        id: "job_dir_1",
        jobId: "job_dir_1",
        kind: "directory",
        status: "completed",
        scopeId: SCOPE,
        totalFiles: 3,
        processedFiles: 3,
        evidenceCount: 7,
        failedFiles: 1,
        duplicateFiles: 0,
        blockedFiles: 0,
        createdAt: 100,
        startedAt: 110,
        finishedAt: 130,
        // The ledger nests its live counters under `progress`.
        progress: {
          totalFiles: 3,
          processedFiles: 3,
          evidenceCount: 7,
          currentFile: "docs/q3.md",
        },
        error: "one file produced no readable text",
        durable: true,
      },
    }));
    const client = newClient(fetchImpl);

    const job = await client.ingestStatus({ scopeId: SCOPE });

    const call = calls[0] as RecordedCall;
    expect(call.url.pathname).toBe("/v1/ingest/status");
    expect(call.url.searchParams.get("scope")).toBe(SCOPE);
    expect(call.url.searchParams.has("jobId")).toBe(false);

    expect(job.jobId).toBe("job_dir_1");
    expect(job.kind).toBe("directory");
    expect(job.status).toBe("completed");
    expect(job.processedFiles).toBe(3);
    expect(job.failedFiles).toBe(1);
    expect(job.currentFile).toBe("docs/q3.md");
    expect(job.durable).toBe(true);
    expect(job.finishedAt).toBe(130);
    // The ledger's single top-level `error` is not lost when `errors` is absent.
    expect(job.errors).toEqual([
      { filename: "", message: "one file produced no readable text" },
    ]);
  });

  test("durable failed job keeps its top-level error in errors", async () => {
    const { fetchImpl } = recordingFetch(() => ({
      payload: {
        success: true,
        id: "job_dir_9",
        jobId: "job_dir_9",
        kind: "directory",
        status: "failed",
        scopeId: SCOPE,
        totalFiles: 2,
        processedFiles: 2,
        evidenceCount: 0,
        failedFiles: 2,
        duplicateFiles: 0,
        blockedFiles: 0,
        createdAt: 10,
        startedAt: 12,
        finishedAt: 20,
        error: "readFileSync failed: EIO",
        durable: true,
      },
    }));
    const client = newClient(fetchImpl);

    const job = await client.ingestStatus({ jobId: "job_dir_9" });

    expect(job.status).toBe("failed");
    expect(job.failedFiles).toBe(2);
    expect(job.errors).toEqual([{ filename: "", message: "readFileSync failed: EIO" }]);
  });

  test("ingestStatus keeps reconciliation receipts and typed PDF errors on a live job", async () => {
    const { fetchImpl } = recordingFetch(() => ({
      payload: {
        ...JOB_COMPLETED,
        updatedFiles: 2,
        mediaAttached: 3,
        errors: [
          {
            filename: "scanned.pdf",
            message: "no extractable text after OCR",
            code: "pdf.no_extractable_text",
          },
          {
            filename: "broken.pdf",
            message: "pdftotext exited with status 1",
            code: "pdf.pdftotext_failed",
          },
        ],
        items: [
          {
            filename: "notes.md",
            sourceUri: "upload://notes.md",
            evidenceIds: ["ev_10"],
            evidenceCount: 1,
            hasMedia: false,
            updated: true,
            replacedSourceUri: "upload://notes-v1.md",
          },
          {
            filename: "diagram.png",
            sourceUri: "upload://diagram.png",
            evidenceIds: ["ev_11"],
            evidenceCount: 1,
            hasMedia: true,
            mediaType: "image/png",
            mediaAttached: 2,
          },
        ],
      },
    }));
    const client = newClient(fetchImpl);

    const job = await client.ingestStatus({ jobId: "job_upload_1" });

    expect(job.updatedFiles).toBe(2);
    expect(job.mediaAttached).toBe(3);
    expect(job.items?.[0]?.updated).toBe(true);
    expect(job.items?.[0]?.replacedSourceUri).toBe("upload://notes-v1.md");
    expect(job.items?.[0]?.mediaAttached).toBeUndefined();
    expect(job.items?.[1]?.mediaAttached).toBe(2);
    expect(job.items?.[1]?.updated).toBeUndefined();
    expect(job.errors.map((error) => error.code)).toEqual([
      "pdf.no_extractable_text",
      "pdf.pdftotext_failed",
    ]);
    expect(job.errors.map((error) => error.filename)).toEqual(["scanned.pdf", "broken.pdf"]);
  });

  test("ingestStatus keeps progress-nested reconciliation counters on a durable job", async () => {
    const { fetchImpl } = recordingFetch(() => ({
      payload: {
        success: true,
        id: "job_dir_2",
        jobId: "job_dir_2",
        kind: "directory",
        status: "completed",
        scopeId: SCOPE,
        totalFiles: 2,
        processedFiles: 2,
        evidenceCount: 2,
        failedFiles: 2,
        duplicateFiles: 0,
        blockedFiles: 0,
        createdAt: 40,
        startedAt: 41,
        finishedAt: 60,
        durable: true,
        // The durable ledger nests its live counters (and their receipts).
        progress: {
          totalFiles: 2,
          processedFiles: 2,
          evidenceCount: 2,
          updatedFiles: 1,
          mediaAttached: 1,
          items: [
            {
              filename: "notes.md",
              sourceUri: "upload://notes.md",
              evidenceIds: ["ev_20"],
              evidenceCount: 1,
              hasMedia: false,
              updated: true,
              replacedSourceUri: "upload://notes-v0.md",
            },
            {
              filename: "diagram.png",
              sourceUri: "upload://diagram.png",
              evidenceIds: ["ev_21"],
              evidenceCount: 1,
              hasMedia: true,
              mediaAttached: 1,
            },
          ],
        },
        errors: [
          {
            filename: "scanned.pdf",
            message: "no text layer and OCR found nothing",
            code: "pdf.no_extractable_text",
          },
          {
            filename: "legacy.pdf",
            message: "pdftotext is unavailable",
            code: "pdf.pdftotext_failed",
          },
        ],
      },
    }));
    const client = newClient(fetchImpl);

    const job: IngestJob = await client.ingestStatus({ scopeId: SCOPE });

    expect(job.durable).toBe(true);
    expect(job.status).toBe("completed");
    expect(job.updatedFiles).toBe(1);
    expect(job.mediaAttached).toBe(1);
    expect(job.items).toHaveLength(2);
    expect(job.items?.[0]?.updated).toBe(true);
    expect(job.items?.[0]?.replacedSourceUri).toBe("upload://notes-v0.md");
    expect(job.items?.[1]?.mediaAttached).toBe(1);
    expect(job.errors.map((error) => error.code)).toEqual([
      "pdf.no_extractable_text",
      "pdf.pdftotext_failed",
    ]);
  });

  test("ingestStatus never targets the wildcard scope", async () => {
    const { fetchImpl, calls } = recordingFetch(() => ({ payload: JOB_QUEUED }));
    const client = newClient(fetchImpl);

    const error = await caught(client.ingestStatus({ scopeId: "*" }));
    expect(error).toBeInstanceOf(CortexError);
    expect((error as CortexError).code).toBe("invalid_request");
    expect(calls).toHaveLength(0);
  });

  test("ingestJobs asks for a bounded page and parses every job", async () => {
    const { fetchImpl, calls } = recordingFetch(() => ({
      payload: {
        success: true,
        jobs: [
          {
            success: true,
            id: "job_upload_2",
            kind: "upload",
            status: "completed",
            scopeId: SCOPE,
            totalFiles: 1,
            processedFiles: 1,
            evidenceCount: 3,
            failedFiles: 0,
            duplicateFiles: 1,
            blockedFiles: 0,
            bytes: 12,
            createdAt: 20,
            errors: [],
            items: [],
          },
          {
            success: true,
            id: "job_upload_1",
            kind: "upload",
            status: "failed",
            scopeId: SCOPE,
            totalFiles: 2,
            processedFiles: 2,
            evidenceCount: 0,
            failedFiles: 2,
            duplicateFiles: 0,
            blockedFiles: 0,
            bytes: 8,
            createdAt: 10,
            errors: [
              {
                filename: "broken.pdf",
                message: "produced no readable text",
                code: "evidence.empty",
              },
            ],
          },
        ],
      },
    }));
    const client = newClient(fetchImpl);

    const page = await client.ingestJobs({ limit: 5 });

    const call = calls[0] as RecordedCall;
    expect(call.method).toBe("GET");
    expect(call.url.pathname).toBe("/v1/ingest/jobs");
    expect(call.url.searchParams.get("limit")).toBe("5");

    expect(page.success).toBe(true);
    expect(page.jobs.map((job) => job.id)).toEqual(["job_upload_2", "job_upload_1"]);
    expect(page.jobs[0]?.duplicateFiles).toBe(1);
    expect(page.jobs[1]?.status).toBe("failed");
    expect(page.jobs[1]?.errors).toEqual([
      { filename: "broken.pdf", message: "produced no readable text", code: "evidence.empty" },
    ]);
  });

  test("ingestJobs omits an unset limit so the daemon's default applies", async () => {
    const { fetchImpl, calls } = recordingFetch(() => ({ payload: { success: true, jobs: [] } }));
    const client = newClient(fetchImpl);

    const page = await client.ingestJobs();

    expect((calls[0] as RecordedCall).url.search).toBe("");
    expect(page).toEqual({ success: true, jobs: [] });
  });

  test("abortIngest names the job and reports the terminal status", async () => {
    const { fetchImpl, calls } = recordingFetch(() => ({
      payload: { success: true, aborted: true, jobId: "job_upload_1", status: "aborted" },
    }));
    const client = newClient(fetchImpl);

    const aborted = await client.abortIngest({ jobId: "job_upload_1" });

    const call = calls[0] as RecordedCall;
    expect(call.method).toBe("POST");
    expect(call.url.pathname).toBe("/v1/ingest/abort");
    expect(call.json).toEqual({ jobId: "job_upload_1" });
    expect(aborted).toEqual({
      success: true,
      aborted: true,
      jobId: "job_upload_1",
      status: "cancelled",
    });
  });

  test("abortIngest falls back to the write scope and stays honest when idle", async () => {
    const { fetchImpl, calls } = recordingFetch(() => ({
      payload: { success: true, aborted: false, message: "nothing in flight" },
    }));
    const client = newClient(fetchImpl);

    const aborted = await client.abortIngest({ scopeId: SCOPE });

    expect((calls[0] as RecordedCall).json).toEqual({ scopeId: SCOPE });
    expect(aborted.success).toBe(true);
    expect(aborted.aborted).toBe(false);
    expect(aborted.status).toBeUndefined();
  });
});

describe("CortexHttpClient.waitForIngestJob", () => {
  test("polls queued → running → completed and reports every snapshot", async () => {
    const snapshots = [JOB_QUEUED, JOB_RUNNING, JOB_COMPLETED];
    const { fetchImpl, calls } = recordingFetch((_call, index) => ({
      payload: snapshots[index] ?? JOB_COMPLETED,
    }));
    const client = newClient(fetchImpl);
    const seen: Array<{ status: string; currentFile?: string; processedBytes?: number }> = [];

    const job = await client.waitForIngestJob("job_upload_1", {
      pollIntervalMs: 1,
      onProgress: (snapshot) => {
        seen.push({
          status: snapshot.status,
          ...(snapshot.currentFile !== undefined ? { currentFile: snapshot.currentFile } : {}),
          ...(snapshot.processedBytes !== undefined
            ? { processedBytes: snapshot.processedBytes }
            : {}),
        });
      },
    });

    expect(calls).toHaveLength(3);
    for (const call of calls) {
      expect(call.url.pathname).toBe("/v1/ingest/status");
      expect(call.url.searchParams.get("jobId")).toBe("job_upload_1");
    }
    expect(seen).toEqual([
      { status: "queued" },
      { status: "running", currentFile: "notes.md", processedBytes: 24 },
      { status: "completed", processedBytes: 42 },
    ]);
    expect(job.status).toBe("completed");
    expect(job.evidenceCount).toBe(9);
    expect(job.graphEntities).toBe(3);
    expect(job.graphRelations).toBe(2);
    expect(job.items?.[1]?.caption).toBe("A hand-drawn diagram");
    expect(job.items?.[1]?.width).toBe(320);
    expect(job.items?.[0]?.evidenceIds).toEqual(["ev_1", "ev_2"]);
  });

  test("rejects with CortexError('aborted') when the signal aborts mid-wait", async () => {
    const controller = new AbortController();
    const { fetchImpl, calls } = recordingFetch(() => ({ payload: JOB_RUNNING }));
    const client = newClient(fetchImpl);

    const error = await caught(
      client.waitForIngestJob("job_upload_1", {
        pollIntervalMs: 5,
        timeoutMs: 5_000,
        signal: controller.signal,
        onProgress: () => {
          controller.abort();
        },
      }),
    );

    expect(error).toBeInstanceOf(CortexError);
    expect((error as CortexError).code).toBe("aborted");
    expect(calls).toHaveLength(1);
  });

  test("rejects an already-aborted signal before the first poll", async () => {
    const { fetchImpl, calls } = recordingFetch(() => ({ payload: JOB_RUNNING }));
    const client = newClient(fetchImpl);
    const controller = new AbortController();
    controller.abort();

    const error = await caught(
      client.waitForIngestJob("job_upload_1", { signal: controller.signal }),
    );

    expect(error).toBeInstanceOf(CortexError);
    expect((error as CortexError).code).toBe("aborted");
    expect(calls).toHaveLength(0);
  });

  test("throws CortexError('timeout') instead of polling a non-terminal job forever", async () => {
    const { fetchImpl, calls } = recordingFetch(() => ({ payload: JOB_RUNNING }));
    const client = newClient(fetchImpl);

    const error = await caught(
      client.waitForIngestJob("job_upload_1", { pollIntervalMs: 1, timeoutMs: 0 }),
    );

    expect(error).toBeInstanceOf(CortexError);
    expect((error as CortexError).code).toBe("timeout");
    expect((error as CortexError).details?.jobId).toBe("job_upload_1");
    expect(calls).toHaveLength(1);
  });

  test("clamps each sleep to the remaining budget instead of overshooting it", async () => {
    const { fetchImpl, calls } = recordingFetch(() => ({ payload: JOB_RUNNING }));
    const client = newClient(fetchImpl);
    const startedAt = Date.now();

    // A 2 s cadence against an 80 ms budget must not wait 2 s (or 160 ms) to
    // notice the budget is gone: the single sleep is clamped to ~80 ms.
    const error = await caught(
      client.waitForIngestJob("job_upload_1", { pollIntervalMs: 2_000, timeoutMs: 80 }),
    );

    const elapsed = Date.now() - startedAt;
    expect(error).toBeInstanceOf(CortexError);
    expect((error as CortexError).code).toBe("timeout");
    expect(elapsed).toBeGreaterThanOrEqual(50);
    expect(elapsed).toBeLessThan(1_000);
    expect(calls).toHaveLength(2);
  });

  test("falls back to the default cadence and budget when both numbers are NaN", async () => {
    const snapshots = [JOB_RUNNING, JOB_COMPLETED];
    const { fetchImpl, calls } = recordingFetch((_call, index) => ({
      payload: snapshots[index] ?? JOB_COMPLETED,
    }));
    const client = newClient(fetchImpl);
    const startedAt = Date.now();

    const job = await client.waitForIngestJob("job_upload_1", {
      pollIntervalMs: Number.NaN,
      timeoutMs: Number.NaN,
    });

    const elapsed = Date.now() - startedAt;
    expect(job.status).toBe("completed");
    expect(calls).toHaveLength(2);
    // The default 250 ms cadence applied, so `NaN` neither spun the loop nor
    // defeated the timeout.
    expect(elapsed).toBeGreaterThanOrEqual(150);
  });

  test("returns a job that is already terminal without sleeping", async () => {
    const { fetchImpl, calls } = recordingFetch(() => ({ payload: JOB_COMPLETED }));
    const client = newClient(fetchImpl);

    const job = await client.waitForIngestJob("job_upload_1", {
      pollIntervalMs: 5_000,
      timeoutMs: 0,
    });

    expect(job.status).toBe("completed");
    expect(calls).toHaveLength(1);
  });

  test("rejects an empty job id before any request is sent", async () => {
    const { fetchImpl, calls } = recordingFetch(() => ({ payload: JOB_COMPLETED }));
    const client = newClient(fetchImpl);

    const error = await caught(client.waitForIngestJob("   "));
    expect(error).toBeInstanceOf(CortexError);
    expect((error as CortexError).code).toBe("invalid_request");
    expect(calls).toHaveLength(0);
  });
});

describe("CortexHttpClient ingest error envelopes", () => {
  test("surfaces a 413 payload_too_large as a typed, non-retried HTTP error", async () => {
    const { fetchImpl, calls } = recordingFetch(() => ({
      status: 413,
      payload: {
        success: false,
        code: "payload_too_large",
        error: "ingest accepts at most 2000 files per job (received 2001)",
      },
    }));
    const client = newClient(fetchImpl);

    // `CortexHttpError` is this client's typed failure; the daemon's envelope
    // code and message stay verbatim in `detail`, and a 4xx is never retried.
    const error = await caught(client.ingestBatch([{ name: "notes.md", text: "x" }]));

    expect(error).toBeInstanceOf(CortexHttpError);
    const httpError = error as CortexHttpError;
    expect(httpError.status).toBe(413);
    expect(httpError.code).toBe("http_error");
    expect(httpError.retryable).toBe(false);
    expect(httpError.path).toBe("/v1/ingest/batch");
    expect(httpError.detail).toContain("payload_too_large");
    expect(httpError.detail).toContain("at most 2000 files");
    expect(calls).toHaveLength(1);
  });

  test("surfaces a 403 on a disallowed directory as a typed HTTP error", async () => {
    const { fetchImpl, calls } = recordingFetch(() => ({
      status: 403,
      payload: {
        success: false,
        code: "ingest.path_not_allowed",
        error: "/etc is outside the ingest allowlist",
      },
    }));
    const client = newClient(fetchImpl);

    const error = await caught(client.ingestDir({ path: "/etc" }));

    expect(error).toBeInstanceOf(CortexHttpError);
    expect((error as CortexHttpError).status).toBe(403);
    expect((error as CortexHttpError).detail).toContain("ingest.path_not_allowed");
    expect(calls).toHaveLength(1);
  });

  test("never retries a 413 even when retries are configured", async () => {
    const { fetchImpl, calls } = recordingFetch(() => ({
      status: 413,
      payload: {
        success: false,
        code: "payload_too_large",
        error: "ingest total exceeds 262144000 bytes (received 300000000)",
      },
    }));
    const client = new CortexHttpClient({
      baseUrl: "http://cortex.test",
      apiKey: "test-key",
      fetch: fetchImpl,
      maxRetries: 3,
      retryBaseDelayMs: 1,
    });

    const error = await caught(client.ingestBatch([{ name: "huge.bin", text: "x" }]));

    expect(error).toBeInstanceOf(CortexHttpError);
    expect((error as CortexHttpError).status).toBe(413);
    expect((error as CortexHttpError).retryable).toBe(false);
    expect((error as CortexHttpError).detail).toContain("payload_too_large");
    expect(calls).toHaveLength(1);
  });

  test("retries a multipart batch after a 503 and re-sends the same parts", async () => {
    const { fetchImpl, calls } = recordingFetch((_call, index) =>
      index === 0
        ? { status: 503, payload: { error: "unavailable" } }
        : { status: 202, payload: ACCEPTED },
    );
    const client = new CortexHttpClient({
      baseUrl: "http://cortex.test",
      apiKey: "test-key",
      fetch: fetchImpl,
      maxRetries: 1,
      retryBaseDelayMs: 1,
    });

    const accepted = await client.ingestBatch(
      [{ name: "diagram.png", content: new Uint8Array([7, 8]), mimeType: "image/png" }],
      { scopeId: SCOPE, mode: "multipart" },
    );

    expect(calls).toHaveLength(2);
    for (const call of calls) {
      expect(call.method).toBe("POST");
      expect(call.url.pathname).toBe("/v1/ingest/batch");
      // The boundary stays fetch-owned on the retry too.
      expect(call.headers["content-type"]).toBeUndefined();
      const form = call.form as FormData;
      expect(form).toBeInstanceOf(FormData);
      const part = form.get("files") as File;
      expect(part.name).toBe("diagram.png");
      expect(part.type).toBe("image/png");
      expect(part.size).toBe(2);
      expect(form.get("scopeId")).toBe(SCOPE);
      expect(form.get("chunk")).toBe("false");
    }
    expect(accepted.jobId).toBe("job_upload_1");
    expect(accepted.status).toBe("queued");
  });
});

describe("CortexHttpClient.startVision", () => {
  test("forwards retryFailed when set and omits it when unset", async () => {
    const { fetchImpl, calls } = recordingFetch(() => ({
      status: 202,
      payload: { success: true, scopeId: SCOPE, jobId: "vision_job_1", status: "running" },
    }));
    const client = newClient(fetchImpl);

    await client.startVision({ scopeId: SCOPE, retryFailed: true });

    const withFlag = calls[0] as RecordedCall;
    expect(withFlag.method).toBe("POST");
    expect(withFlag.url.pathname).toBe("/v1/vision");
    expect(withFlag.json).toEqual({ scopeId: SCOPE, retryFailed: true });

    await client.startVision({ scopeId: SCOPE });

    const withoutFlag = calls[1] as RecordedCall;
    expect(withoutFlag.method).toBe("POST");
    expect(withoutFlag.url.pathname).toBe("/v1/vision");
    const body = withoutFlag.json as Record<string, unknown>;
    expect("retryFailed" in body).toBe(false);
    expect(body).toEqual({ scopeId: SCOPE });
  });
});
