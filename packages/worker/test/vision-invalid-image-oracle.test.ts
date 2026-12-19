/**
 * Wave V (oracle) — V1 + V3 failure classification, bounded diagnostics and
 * queue-selection invariants, independent of the implementation patch.
 *
 * The baseline v2.1.1 turns every provider 400 into a generic
 * `llm.http_error`, keeps the raw body in memory, saves only the message and
 * lets every later `retryFailed` run re-bill the same permanently broken image.
 * These tests are written against the V contract:
 *
 *  - a structured `invalid_image` envelope is `vision.invalid_image`
 *    (never `vision.unsupported` / `vision_unavailable`), stored with a
 *    controlled diagnostic (`invalid_image` + `0x99`) and zero leaked URLs,
 *    credentials, raw JSON or base64;
 *  - a healthy sibling in the same run is still captioned;
 *  - 5 initial failures (4 transient 500/503 + 1 permanent) are repaired 4-to-1
 *    by a retry pass; permanent failures are then excluded from bulk retries
 *    (dry run and live both select 0 and make 0 caption calls);
 *  - misleading free-text 400 ("Unsupported marker") stays per-image, while a
 *    true text-only model error still maps to `vision.unsupported`
 *    (`visionUnavailable`) and blames no image;
 *  - an explicit `retryImageId` repairs exactly one row (even a permanent
 *    failure), while an unknown/mismatched id selects 0 and never the queue;
 *  - an `AbortSignal` never marks untouched pending rows permanently failed.
 */

import { afterEach, describe, expect, test } from "bun:test";

import {
  openDatabase,
  sha256Hex,
  VisionStore,
  type DatabaseHandle,
  type PrincipalKeypair,
} from "@mocaos/cortex-core";

import {
  CompilerLlmError,
  type CompilerFetch,
} from "../src/llm.ts";
import {
  OpenAICompatibleVisionClient,
  VisionBackfillWorker,
  type VisionCaptionPayload,
  type VisionEnginePort,
  type VisionLlmClient,
  type VisionStorePort,
} from "../src/vision.ts";

/* ------------------------------------------------------------------ fixtures */

const SCOPE = "scope:v-oracle";
const NOW = 1_700_000_000_000;

const SIGNER: PrincipalKeypair = {
  principalId: "agent:v-oracle",
  kind: "agent",
  publicKeyPem: "-----BEGIN PUBLIC KEY-----v-oracle",
  privateKeyPem: "-----BEGIN PRIVATE KEY-----v-oracle",
  keyId: "key-v-oracle",
};

/** Marker deliberately included so we can prove secrets never reach storage. */
const LEAK_BASE64 = Buffer.from("PRIVATE-IMAGE-BYTES-DO-NOT-STORE").toString("base64");

const INVALID_IMAGE_BODY = {
  error: {
    message:
      `litellm.BadRequestError: OpenAIException - invalid JPEG: TurboJPEG error: Unsupported marker type 0x99 ... ` +
      `https://secret.internal/v1 sk-secret-123 raw=${LEAK_BASE64}`,
    type: "invalid_request_error",
    code: "400",
    provider_specific_fields: { code: "invalid_image" },
  },
};

function captionPayload(title = "Oracle caption"): VisionCaptionPayload {
  return {
    title,
    visible_text: "Oracle row 4",
    description: "A neutral diagram used as a healthy positive control.",
    entities: [{ name: "Oracle", type: "system" }],
    relations: [{ from: "Oracle", type: "runs", to: "Oracle caption" }],
    confidence: 0.9,
  };
}

function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function captionResponse(title?: string): Response {
  return jsonResponse({
    choices: [{ message: { content: JSON.stringify(captionPayload(title)) } }],
    usage: { prompt_tokens: 10, completion_tokens: 5 },
  });
}

function errorResponse(status: number, message: string): Response {
  return jsonResponse({ error: { message } }, status);
}

type MessagePart = { type?: string; text?: string; image_url?: { url?: string } };
type Message = { role?: string; content?: unknown };

function imageBase64Of(body: Record<string, unknown>): string {
  const messages = Array.isArray(body.messages) ? (body.messages as Message[]) : [];
  for (const message of messages) {
    if (!Array.isArray(message.content)) continue;
    for (const part of message.content as MessagePart[]) {
      const url = part?.image_url?.url;
      if (typeof url === "string") {
        const marker = "base64,";
        const at = url.indexOf(marker);
        if (at >= 0) return url.slice(at + marker.length);
      }
    }
  }
  return "";
}

interface ScriptedVisionFetch {
  fetchImpl: CompilerFetch;
  captionCalls: () => number;
  bodyOf: (index: number) => Record<string, unknown>;
}

/** Inspects `image_url` base64 and dispatches a deterministic provider script. */
function scriptedVisionFetch(
  handler: (imageBase64: string, attemptForImage: number) => Response,
): ScriptedVisionFetch {
  const calls: Array<Record<string, unknown>> = [];
  const attempts = new Map<string, number>();
  const fetchImpl: CompilerFetch = async (_input, init) => {
    const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
    calls.push(body);
    const image = imageBase64Of(body);
    const attempt = (attempts.get(image) ?? 0) + 1;
    attempts.set(image, attempt);
    return handler(image, attempt);
  };
  return {
    fetchImpl,
    captionCalls: () => calls.length,
    bodyOf: (index) => calls[index] ?? {},
  };
}

function realClient(fetchImpl: CompilerFetch): OpenAICompatibleVisionClient {
  return new OpenAICompatibleVisionClient({
    baseUrl: "https://vision.example.test/v1",
    model: "oracle-vision",
    fetch: fetchImpl,
    maxRateLimitWaitMs: 50,
  });
}

class OracleEngine {
  evidence: Array<{ id: string; input: Record<string, unknown> }> = [];
  derivations: Array<Record<string, unknown>> = [];
  beliefs: Array<Record<string, unknown>> = [];
  private seq = 0;

  recordEvidence(input: Record<string, unknown>): Promise<{ id: string }> {
    this.seq += 1;
    const id = `ev_oracle_${this.seq}`;
    this.evidence.push({ id, input });
    return Promise.resolve({ id });
  }

  linkEvidenceDerivation(
    scopeId: string,
    childEvidenceId: string,
    parentEvidenceId: string,
    strength?: string,
  ): Promise<void> {
    this.derivations.push({ scopeId, childEvidenceId, parentEvidenceId, strength });
    return Promise.resolve();
  }

  assertBelief(input: Record<string, unknown>): Promise<{ id: string }> {
    this.seq += 1;
    this.beliefs.push(input);
    return Promise.resolve({ id: `bl_oracle_${this.seq}` });
  }
}

interface SeedImage {
  id: string;
  sha: string;
  base64: string;
}

const openDbs: DatabaseHandle[] = [];

afterEach(() => {
  for (const db of openDbs.splice(0)) {
    try {
      db.close();
    } catch {
      /* already closed */
    }
  }
});

function seedStore(
  images: Array<{ label: string; sourceUri?: string; pageNumber?: number; mimeType?: string }>,
): { db: DatabaseHandle; store: VisionStore; images: SeedImage[] } {
  const db = openDatabase(":memory:");
  openDbs.push(db);
  const store = new VisionStore(db, { now: () => NOW });
  const seeded = images.map((spec, index) => {
    const base64 = Buffer.from(`oracle-raster:${spec.label}:${index}`, "utf8").toString("base64");
    const sha = sha256Hex(`oracle-image:${spec.label}:${index}`);
    const record = store.registerImage({
      scopeId: SCOPE,
      parentEvidenceId: `ev_parent_${index}`,
      parentSourceUri: spec.sourceUri ?? "upload://oracle-doc.pdf",
      imageSha256: sha,
      mimeType: spec.mimeType ?? "image/jpeg",
      byteLength: 64,
      dataBase64: base64,
      mediaName: `${spec.label}.jpg`,
      ...(spec.pageNumber !== undefined ? { pageNumber: spec.pageNumber } : {}),
      now: NOW + index,
    });
    return { id: record.id, sha, base64 };
  });
  return { db, store, images: seeded };
}

function rowOf(
  db: DatabaseHandle,
  id: string,
): {
  status: string;
  error: string | null;
  failure_code: string | null;
  failure_class: string | null;
} | undefined {
  return db
    .prepare(
      `SELECT status, error, failure_code, failure_class
         FROM vision_images
        WHERE id = ?`,
    )
    .get<{
      status: string;
      error: string | null;
      failure_code: string | null;
      failure_class: string | null;
    }>(id);
}

function snapshotRows(db: DatabaseHandle): string {
  return JSON.stringify(
    db
      .prepare(
        `SELECT id, status, error, derived_evidence_id, updated_at
           FROM vision_images
          ORDER BY id`,
      )
      .all(),
  );
}

function assertNoSecretLeak(text: string, label: string): void {
  expect({ label, hasUrl: text.includes("https://") }).toEqual({ label, hasUrl: false });
  expect({ label, hasSecret: text.includes("sk-secret-123") }).toEqual({
    label,
    hasSecret: false,
  });
  expect({ label, hasRawCode: text.includes("provider_specific_fields") }).toEqual({
    label,
    hasRawCode: false,
  });
  expect({ label, hasProviderName: text.includes("OpenAIException") }).toEqual({
    label,
    hasProviderName: false,
  });
  expect({ label, hasRawPrefix: text.includes("litellm.BadRequestError") }).toEqual({
    label,
    hasRawPrefix: false,
  });
  expect({ label, hasBase64: text.includes(LEAK_BASE64) }).toEqual({
    label,
    hasBase64: false,
  });
}

function workerFor(store: VisionStore, fetchImpl: CompilerFetch, engine = new OracleEngine()) {
  return {
    engine,
    worker: new VisionBackfillWorker({
      store: store as unknown as VisionStorePort,
      engine: engine as unknown as VisionEnginePort,
      client: realClient(fetchImpl) as unknown as VisionLlmClient,
      signer: SIGNER,
    }),
  };
}

/* ------------------------------------------------------------ V1 classification */

describe("V1 — nested invalid_image classification and controlled diagnostics", () => {
  test("HTTP 400 provider_specific_fields.code=invalid_image is vision.invalid_image, never vision.unsupported", async () => {
    const scripted = scriptedVisionFetch(() => jsonResponse(INVALID_IMAGE_BODY, 400));
    const client = realClient(scripted.fetchImpl);

    let caught: unknown;
    try {
      await client.captionImage({
        mimeType: "image/jpeg",
        dataBase64: LEAK_BASE64,
        imageSha256: sha256Hex("bad"),
      });
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(CompilerLlmError);
    const error = caught as CompilerLlmError;
    expect(error.code).toBe("vision.invalid_image");
    expect(error.code).not.toBe("vision.unsupported");
    expect(error.code).not.toBe("llm.http_error");
  });

  test("error.code=invalid_image with outer code 400 is also vision.invalid_image", async () => {
    const envelope = {
      error: {
        message: "invalid JPEG: Unsupported marker type 0x99",
        type: "invalid_request_error",
        code: "invalid_image",
      },
    };
    const scripted = scriptedVisionFetch(() => jsonResponse(envelope, 400));
    const client = realClient(scripted.fetchImpl);

    let code = "resolved";
    try {
      await client.captionImage({ mimeType: "image/jpeg", dataBase64: LEAK_BASE64 });
    } catch (error) {
      code = error instanceof CompilerLlmError ? error.code : `other:${String(error)}`;
    }
    expect(code).toBe("vision.invalid_image");
  });

  test("stored error keeps the controlled diagnostic (invalid_image + 0x99) and never leaks raw body, URL, secret or base64", async () => {
    const { db, store, images } = seedStore([
      { label: "bad" },
      { label: "healthy" },
    ]);
    const bad = images[0] as SeedImage;
    const healthy = images[1] as SeedImage;
    const scripted = scriptedVisionFetch((image) => {
      if (image === bad.base64) return jsonResponse(INVALID_IMAGE_BODY, 400);
      if (image === healthy.base64) return captionResponse("Healthy neighbor");
      return captionResponse();
    });
    const { engine, worker } = workerFor(store, scripted.fetchImpl);

    const report = await worker.run({ scopeId: SCOPE, concurrency: 1 });

    // The healthy sibling in the same run is still captioned.
    expect(report.imagesCaptioned).toBe(1);
    expect(report.imagesFailed).toBe(1);
    expect(report.visionUnavailable).toBe(false);
    expect(report.aborted).toBe(false);
    expect(engine.evidence).toHaveLength(1);
    expect(rowOf(db, healthy.id)?.status).toBe("captioned");
    expect(rowOf(db, healthy.id)?.failure_class).toBeNull();

    // The bad image is a permanent per-image failure with controlled fields.
    const badRow = rowOf(db, bad.id);
    expect(badRow?.status).toBe("failed");
    expect(badRow?.failure_class).toBe("permanent");
    expect(String(badRow?.failure_code ?? "")).toContain("invalid_image");
    const storedError = String(badRow?.error ?? "");
    expect(storedError).toContain("invalid_image");
    expect(storedError).toContain("0x99");
    expect(storedError.length).toBeLessThanOrEqual(500);
    const storedText = JSON.stringify({
      error: badRow?.error,
      failure_code: badRow?.failure_code,
      failure_class: badRow?.failure_class,
    });
    assertNoSecretLeak(storedText, "stored-row");
    expect(storedText).not.toContain(bad.base64);

    // The report's diagnostic sample is equally bounded and sanitized.
    expect(report.errors).toHaveLength(1);
    expect(report.errors[0]?.imageId).toBe(bad.id);
    const reportText = JSON.stringify(report.errors);
    expect(reportText).toContain("invalid_image");
    expect(reportText).toContain("0x99");
    assertNoSecretLeak(reportText, "report-errors");
    expect(reportText).not.toContain(bad.base64);

    // Coverage separates retryable from permanent.
    const coverage = store.getScopeVisionCoverage(SCOPE) as unknown as Record<string, unknown>;
    expect(coverage.imagesTotal).toBe(2);
    expect(coverage.imagesCaptioned).toBe(1);
    expect(coverage.imagesFailed).toBe(1);
    expect(coverage.imagesFailedRetryable).toBe(0);
    expect(coverage.imagesFailedPermanent).toBe(1);
    expect(coverage.visionSettled).toBe(true);
    expect(coverage.visionComplete).toBe(false);
  });

  test("misleading free-text 'unsupported marker' stays per-image while a true text-only body maps to vision.unsupported", async () => {
    // 1. Misleading free-text 400: no structured invalid_image code, prose says
    //    "Unsupported marker type 0x99" — must not stop the scope as unavailable.
    const misleading = seedStore([{ label: "bad-prose" }, { label: "healthy-prose" }]);
    const misleadingBad = misleading.images[0] as SeedImage;
    const misleadingOk = misleading.images[1] as SeedImage;
    const misleadingFetch = scriptedVisionFetch((image) => {
      if (image === misleadingBad.base64) {
        return jsonResponse(
          { error: { message: "Unsupported marker type 0x99", type: "invalid_request_error" } },
          400,
        );
      }
      return captionResponse("Neighbor survives misleading 400");
    });
    const misleadingRun = await workerFor(misleading.store, misleadingFetch.fetchImpl).worker.run({
      scopeId: SCOPE,
      concurrency: 1,
    });
    expect(misleadingRun.visionUnavailable).toBe(false);
    expect(misleadingRun.aborted).toBe(false);
    expect(misleadingRun.imagesCaptioned).toBe(1);
    expect(misleadingRun.imagesFailed).toBe(1);
    expect(rowOf(misleading.db, misleadingBad.id)?.status).toBe("failed");
    expect(rowOf(misleading.db, misleadingOk.id)?.status).toBe("captioned");

    // 2. True text-only model rejection: stops the run cleanly and blames no image.
    const textOnly = seedStore([{ label: "pending-1" }, { label: "pending-2" }]);
    const textOnlyFetch = scriptedVisionFetch(() =>
      jsonResponse(
        {
          error: {
            message: "This is a text-only model and does not support image input",
            type: "invalid_request_error",
          },
        },
        400,
      ),
    );
    const textOnlyRun = await workerFor(textOnly.store, textOnlyFetch.fetchImpl).worker.run({
      scopeId: SCOPE,
      concurrency: 1,
    });
    expect(textOnlyRun.visionUnavailable).toBe(true);
    expect(textOnlyRun.imagesFailed).toBe(0);
    expect(textOnlyRun.errors).toEqual([]);
    expect(textOnlyFetch.captionCalls()).toBe(1);
    expect(textOnly.store.countPendingImages(SCOPE)).toBe(2);
    expect(
      (textOnly.store.listPendingImages(SCOPE) as unknown as Array<{ failureClass?: unknown }>).every(
        (row) => row.failureClass === null || row.failureClass === undefined,
      ),
    ).toBe(true);
  });
});

/* ------------------------------------------------------------ V3 retry behavior */

describe("V3 — retry pass heals transient failures and stops retrying permanent ones", () => {
  test("5 initial failures (4 transient + 1 permanent) → retry heals 4, then retryFailed dry/live select 0 and bill 0", async () => {
    const { db, store, images } = seedStore([
      { label: "bad-permanent" },
      { label: "transient-1" },
      { label: "transient-2" },
      { label: "transient-3" },
      { label: "transient-4" },
    ]);
    const bad = images[0] as SeedImage;
    // First two transient failures are HTTP 500, the next two HTTP 503.
    const transientStatuses = new Map(
      images.slice(1).map((entry, index) => [entry.base64, index < 2 ? 500 : 503] as const),
    );

    const scripted = scriptedVisionFetch((image, attempt) => {
      if (image === bad.base64) return jsonResponse(INVALID_IMAGE_BODY, 400);
      const transientStatus = transientStatuses.get(image);
      if (transientStatus !== undefined) {
        if (attempt === 1) {
          return errorResponse(transientStatus, "upstream temporary outage");
        }
        return captionResponse("Healed after retry");
      }
      return captionResponse();
    });
    const { worker } = workerFor(store, scripted.fetchImpl);

    // Run 1: all five fail (four transient, one permanent).
    const first = await worker.run({ scopeId: SCOPE, concurrency: 1 });
    expect(first.imagesTotal).toBe(5);
    expect(first.imagesCaptioned).toBe(0);
    expect(first.imagesFailed).toBe(5);
    expect(first.visionUnavailable).toBe(false);
    expect(scripted.captionCalls()).toBe(5);

    const coverageAfterFirst = store.getScopeVisionCoverage(SCOPE) as unknown as Record<
      string,
      unknown
    >;
    expect(coverageAfterFirst.imagesFailed).toBe(5);
    expect(coverageAfterFirst.imagesFailedRetryable).toBe(4);
    expect(coverageAfterFirst.imagesFailedPermanent).toBe(1);
    expect(coverageAfterFirst.imagesPending).toBe(0);
    expect(coverageAfterFirst.visionSettled).toBe(false);
    expect(coverageAfterFirst.visionComplete).toBe(false);

    expect(rowOf(db, bad.id)?.failure_class).toBe("permanent");
    for (const transient of images.slice(1)) {
      expect(rowOf(db, transient.id)?.failure_class).toBe("transient");
    }

    // Run 2: retryFailed heals the four transient failures, skips the permanent one.
    const retry = await worker.run({ scopeId: SCOPE, retryFailed: true, concurrency: 1 });
    expect(retry.imagesTotal).toBe(4);
    expect(retry.imagesCaptioned).toBe(4);
    expect(retry.imagesFailed).toBe(0);
    expect(retry.modelCalls).toBe(4);
    expect(scripted.captionCalls()).toBe(9);
    expect(rowOf(db, bad.id)?.status).toBe("failed");
    expect(rowOf(db, bad.id)?.failure_class).toBe("permanent");
    for (const transient of images.slice(1)) {
      const row = rowOf(db, transient.id);
      expect(row?.status).toBe("captioned");
      expect(row?.failure_code).toBeNull();
      expect(row?.failure_class).toBeNull();
    }

    const coverageAfterRetry = store.getScopeVisionCoverage(SCOPE) as unknown as Record<
      string,
      unknown
    >;
    expect(coverageAfterRetry.imagesCaptioned).toBe(4);
    expect(coverageAfterRetry.imagesFailed).toBe(1);
    expect(coverageAfterRetry.imagesFailedRetryable).toBe(0);
    expect(coverageAfterRetry.imagesFailedPermanent).toBe(1);
    expect(coverageAfterRetry.visionSettled).toBe(true);
    expect(coverageAfterRetry.visionComplete).toBe(false);

    // Run 3: a subsequent dry retryFailed selects 0 images and makes 0 calls.
    const beforeDry = snapshotRows(db);
    const dry = await worker.run({
      scopeId: SCOPE,
      retryFailed: true,
      dryRun: true,
      concurrency: 1,
    });
    expect(dry.imagesTotal).toBe(0);
    expect(dry.modelCalls).toBe(0);
    expect(dry.imagesCaptioned).toBe(0);
    expect(scripted.captionCalls()).toBe(9);
    expect(snapshotRows(db)).toBe(beforeDry);

    // Run 4: a live retryFailed also selects 0 and makes 0 caption calls.
    const live = await worker.run({ scopeId: SCOPE, retryFailed: true, concurrency: 1 });
    expect(live.imagesTotal).toBe(0);
    expect(live.modelCalls).toBe(0);
    expect(live.imagesCaptioned).toBe(0);
    expect(live.imagesFailed).toBe(0);
    expect(scripted.captionCalls()).toBe(9);
    expect(snapshotRows(db)).toBe(beforeDry);
  });

  test("explicit retryImageId retries exactly one failed image; an unknown/mismatched id selects 0, never the queue", async () => {
    const { db, store, images } = seedStore([{ label: "perm-1" }, { label: "perm-2" }]);
    const first = images[0] as SeedImage;
    const second = images[1] as SeedImage;
    let allowSuccess = false;

    const scripted = scriptedVisionFetch((image, attempt) => {
      if (!allowSuccess) return jsonResponse(INVALID_IMAGE_BODY, 400);
      if (image === first.base64 || image === second.base64) {
        return captionResponse(`Repaired (${attempt})`);
      }
      return captionResponse();
    });
    const { worker } = workerFor(store, scripted.fetchImpl);

    // Both images become permanent failures.
    const initial = await worker.run({ scopeId: SCOPE, concurrency: 1 });
    expect(initial.imagesFailed).toBe(2);
    expect(scripted.captionCalls()).toBe(2);
    expect(rowOf(db, first.id)?.failure_class).toBe("permanent");
    expect(rowOf(db, second.id)?.failure_class).toBe("permanent");

    // A mismatched/unknown id with retryFailed still selects 0 — never the queue.
    const beforeUnknown = snapshotRows(db);
    const unknown = (await worker.run({
      scopeId: SCOPE,
      retryFailed: true,
      ...({ retryImageId: "vi_unknown_not_in_scope" } as Record<string, unknown>),
      concurrency: 1,
    })) as unknown as { imagesTotal: number; modelCalls: number };
    expect(unknown.imagesTotal).toBe(0);
    expect(unknown.modelCalls).toBe(0);
    expect(scripted.captionCalls()).toBe(2);
    expect(snapshotRows(db)).toBe(beforeUnknown);

    // An explicit retryImageId repairs ONLY that single permanent row.
    allowSuccess = true;
    const single = (await worker.run({
      scopeId: SCOPE,
      ...({ retryImageId: first.id } as Record<string, unknown>),
      concurrency: 1,
    })) as unknown as { imagesTotal: number; imagesCaptioned: number; modelCalls: number };
    expect(single.imagesTotal).toBe(1);
    expect(single.imagesCaptioned).toBe(1);
    expect(single.modelCalls).toBe(1);
    expect(scripted.captionCalls()).toBe(3);
    expect(rowOf(db, first.id)?.status).toBe("captioned");
    expect(rowOf(db, second.id)?.status).toBe("failed");
    expect(rowOf(db, second.id)?.failure_class).toBe("permanent");
  });
});

/* ------------------------------------------------------------ cancellation */

describe("V3 — cancellation never marks pending images permanently failed", () => {
  test("pre-aborted and mid-run aborts leave untouched pending rows pending with no failure class", async () => {
    const { db, store, images } = seedStore([{ label: "abort-1" }, { label: "abort-2" }]);
    const scripted = scriptedVisionFetch(() => captionResponse("Abort control"));
    const { worker } = workerFor(store, scripted.fetchImpl);

    // Pre-aborted: zero calls, zero writes; columns are present after the
    // lazy registration write above but every failure class is NULL.
    const pre = new AbortController();
    pre.abort();
    const preReport = await worker.run({ scopeId: SCOPE, signal: pre.signal, concurrency: 1 });
    expect(preReport.aborted).toBe(true);
    expect(preReport.modelCalls).toBe(0);
    expect(scripted.captionCalls()).toBe(0);
    expect(rowOf(db, (images[0] as SeedImage).id)?.status).toBe("pending");
    expect(rowOf(db, (images[0] as SeedImage).id)?.failure_class).toBeNull();
    expect(rowOf(db, (images[1] as SeedImage).id)?.status).toBe("pending");
    expect(rowOf(db, (images[1] as SeedImage).id)?.failure_class).toBeNull();

    // Mid-run abort in onProgress: first caption wins, untouched rows stay pending.
    const mid = new AbortController();
    const midReport = await worker.run({
      scopeId: SCOPE,
      concurrency: 1,
      signal: mid.signal,
      onProgress: () => mid.abort(),
    });
    expect(midReport.aborted).toBe(true);
    expect(midReport.imagesCaptioned).toBe(1);
    expect(midReport.imagesFailed).toBe(0);
    expect(midReport.errors).toEqual([]);
    const captioned = images.find((entry) => rowOf(db, entry.id)?.status === "captioned");
    const pending = images.find((entry) => rowOf(db, entry.id)?.status === "pending");
    expect(captioned).toBeDefined();
    expect(pending).toBeDefined();
    if (pending) {
      const row = rowOf(db, pending.id);
      expect(row?.status).toBe("pending");
      expect(row?.failure_class).toBeNull();
      expect(row?.failure_code).toBeNull();
    }
  });
});
