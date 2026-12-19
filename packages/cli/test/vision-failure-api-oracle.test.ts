/**
 * Wave V (oracle) — V3 live HTTP daemon, SDK parser and Inspector rendering.
 *
 * Independent of the implementation patch: every case fails on v2.1.1 because
 * coverage has no `imagesFailedRetryable` / `imagesFailedPermanent` /
 * `visionSettled`, status has no `failedImages`, `retryImageId` is ignored and
 * the Inspector cannot distinguish a settled permanent failure ("needs repair")
 * from a retryable one.
 *
 * What is pinned here:
 *  - a real `createCortexHttpServer` + file-backed engine where a provider 400
 *    `invalid_image` becomes a permanent failure while a 503 becomes transient;
 *  - `GET /v1/vision/status` and `GET /v1/documents` expose the additive
 *    coverage fields, per-document fields and a sanitized `failedImages` sample
 *    that survives closing and reopening the database;
 *  - `POST /v1/vision { retryFailed: true }` skips the permanent failure and
 *    heals the transient one; `dryRun: true` makes 0 provider calls and 0 row
 *    writes;
 *  - `POST /v1/vision { retryImageId }` requires ingest auth, respects scope
 *    isolation (403) and selects exactly 0 for a mismatched/foreign id;
 *  - `CortexHttpClient.visionStatus()` parses the four additive fields without
 *    dropping them;
 *  - the Inspector renders "needs repair", hides the bulk Retry button when
 *    retryable is zero, and falls back cleanly for legacy daemons.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  CortexEngine,
  DEFAULT_PRIVATE_SCOPE_ID,
  generateKeypair,
  sha256Hex,
  type PrincipalKeypair,
} from "@mocaos/cortex-core";

import {
  createCortexHttpServer,
  type CortexHttpOptions,
  type CortexHttpServer,
} from "../src/index.ts";
import { CortexHttpClient, type HttpFetch } from "../../sdk/src/index.ts";
import { CLIENT_CORE } from "../../../apps/inspector/src/client/core.ts";
import { CLIENT_DOCUMENTS } from "../../../apps/inspector/src/client/documents.ts";

type Json = Record<string, any>;

const PRIVATE = DEFAULT_PRIVATE_SCOPE_ID;
const BETA = "scope:v-oracle-beta";
const PARENT_URI = "upload://v-oracle/document.pdf";
const LEAK_BASE64 = Buffer.from("SECRET-IMAGE-BASE64-DO-NOT-ECHO").toString("base64");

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

const CAPTION_PAYLOAD = {
  title: "Oracle diagram",
  visible_text: "Oracle row 4",
  description: "A neutral diagram used by the vision oracle test.",
  entities: [{ name: "Oracle", type: "system" }],
  relations: [{ from: "Oracle", type: "runs", to: "Oracle diagram" }],
  confidence: 0.9,
};

const dirs: string[] = [];
const engines: CortexEngine[] = [];
const servers: CortexHttpServer[] = [];

function tempDir(prefix = "cortex-v-oracle-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

async function stopRuntime(runtime: { engine: CortexEngine; server: CortexHttpServer }): Promise<void> {
  const serverIndex = servers.indexOf(runtime.server);
  if (serverIndex >= 0) servers.splice(serverIndex, 1);
  runtime.server.server.closeAllConnections?.();
  await runtime.server.close().catch(() => undefined);
  const engineIndex = engines.indexOf(runtime.engine);
  if (engineIndex >= 0) engines.splice(engineIndex, 1);
  try {
    runtime.engine.close();
  } catch {
    /* already closed */
  }
}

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
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/* ------------------------------------------------------- provider + helpers */

interface ProviderState {
  captionCalls: number;
  allowedBad: boolean;
  attempts: Map<string, number>;
  badBase64: string;
  transientBase64: string;
}

function imageBase64Of(body: Record<string, unknown>): string {
  const messages = Array.isArray(body.messages) ? (body.messages as Array<Record<string, unknown>>) : [];
  for (const message of messages) {
    if (!Array.isArray(message.content)) continue;
    for (const part of message.content as Array<Record<string, any>>) {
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

function providerFetch(state: ProviderState): typeof fetch {
  return (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    if (url.endsWith("/models")) {
      return new Response(
        JSON.stringify({ data: [{ id: "oracle-vision", capabilities: { supportsVision: true } }] }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    if (url.endsWith("/chat/completions")) {
      state.captionCalls += 1;
      const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      const image = imageBase64Of(body);
      const attempt = (state.attempts.get(image) ?? 0) + 1;
      state.attempts.set(image, attempt);

      if (image === state.transientBase64 && attempt === 1) {
        return new Response(
          JSON.stringify({ error: { message: "upstream temporary outage" } }),
          { status: 503, headers: { "content-type": "application/json" } },
        );
      }
      if (image === state.badBase64 && !state.allowedBad) {
        return new Response(JSON.stringify(INVALID_IMAGE_BODY), {
          status: 400,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response(
        JSON.stringify({
          choices: [{ message: { content: JSON.stringify(CAPTION_PAYLOAD) } }],
          usage: { prompt_tokens: 10, completion_tokens: 5 },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    return new Response(JSON.stringify({ ok: true }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  }) as typeof fetch;
}

let runtimeSeq = 0;
async function startRuntime(
  dbPath: string,
  visionFetchImpl: typeof fetch,
  options: CortexHttpOptions = {},
): Promise<{ engine: CortexEngine; server: CortexHttpServer; url: string }> {
  const engine = new CortexEngine({ dbPath });
  engines.push(engine);
  runtimeSeq += 1;
  const signer: PrincipalKeypair = generateKeypair(`human:v-oracle-${runtimeSeq}`, "human");
  engine.registerPrincipal(signer);
  const server = createCortexHttpServer(engine, signer, {
    port: 0,
    host: "127.0.0.1",
    defaultScopeId: PRIVATE,
    requireApiKey: true,
    builderLlm: {
      baseUrl: "http://127.0.0.1:9/v1",
      model: "oracle-vision",
      endpointLabel: "http://127.0.0.1:9",
    },
    visionFetchImpl,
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
  headers: Record<string, string> = {},
): Promise<{ status: number; json: Json }> {
  const response = await fetch(`${base}${path}`, {
    method,
    headers: { "content-type": "application/json", ...headers },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const text = await response.text();
  return { status: response.status, json: (text.length > 0 ? JSON.parse(text) : {}) as Json };
}

function withKey(key: string): Record<string, string> {
  return { "x-api-key": key };
}

async function waitForVisionJob(
  base: string,
  jobId: string,
  headers: Record<string, string> = {},
  timeoutMs = 30_000,
): Promise<Json> {
  const deadline = Date.now() + timeoutMs;
  let last: Json = {};
  while (Date.now() < deadline) {
    const status = await call(
      base,
      "GET",
      `/v1/vision/status?jobId=${encodeURIComponent(jobId)}`,
      undefined,
      headers,
    );
    last = status.json;
    if (["completed", "failed", "cancelled"].includes(String(last.status))) return last;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(`vision job ${jobId} did not settle: ${JSON.stringify(last)}`);
}

function snapshotVisionRows(engine: CortexEngine): string {
  return JSON.stringify(
    engine.db
      .prepare(
        `SELECT id, scope_id, status, error, failure_code, failure_class,
                derived_evidence_id, updated_at
           FROM vision_images
          ORDER BY id`,
      )
      .all(),
  );
}

/* ------------------------------------------- live daemon + SDK integration */

describe("V3 — live HTTP daemon status, documents, retry and repair", () => {
  test(
    "permanent vs transient failure, dry run/live retry, status persistence across reopen, auth and scope isolation",
    async () => {
      const dir = tempDir();
      const dbPath = join(dir, "cortex.db");
      const badBase64 = Buffer.from("not-a-real-jpeg-oracle-bad", "utf8").toString("base64");
      const transientBase64 = Buffer.from("oracle-transient-raster", "utf8").toString("base64");
      const state: ProviderState = {
        captionCalls: 0,
        allowedBad: false,
        attempts: new Map(),
        badBase64,
        transientBase64,
      };
      const fetchImpl = providerFetch(state);
      let runtime = await startRuntime(dbPath, fetchImpl);

      // Parent document + two images: one permanently rejected, one transient.
      const recorded = await call(runtime.url, "POST", "/v1/record", {
        scopeId: PRIVATE,
        content: "Parent document carrying two embedded images for the V oracle.",
        sourceUri: PARENT_URI,
        sourceClass: "local_document",
      });
      expect(recorded.status).toBe(200);
      const parentId = String(recorded.json.evidenceId ?? recorded.json.id ?? "");
      expect(parentId.length).toBeGreaterThan(0);

      const badImage = runtime.engine.visionStore.registerImage({
        scopeId: PRIVATE,
        parentEvidenceId: parentId,
        parentSourceUri: PARENT_URI,
        imageSha256: sha256Hex("oracle-bad-image"),
        mimeType: "image/jpeg",
        byteLength: 64,
        dataBase64: badBase64,
        mediaName: "bad.jpg",
      });
      const transientImage = runtime.engine.visionStore.registerImage({
        scopeId: PRIVATE,
        parentEvidenceId: parentId,
        parentSourceUri: PARENT_URI,
        imageSha256: sha256Hex("oracle-transient-image"),
        mimeType: "image/jpeg",
        byteLength: 64,
        dataBase64: transientBase64,
        mediaName: "transient.jpg",
      });

      // A second scope with its own failed row for scope isolation proofs.
      const betaScope = await call(runtime.url, "POST", "/v1/scopes", {
        id: BETA,
        name: "Beta",
        kind: "team",
      });
      expect(betaScope.status).toBe(200);
      const betaDoc = await call(runtime.url, "POST", "/v1/record", {
        scopeId: BETA,
        content: "Beta document carrying one failed image.",
        sourceUri: "upload://v-oracle/beta.pdf",
      });
      expect(betaDoc.status).toBe(200);
      const betaParentId = String(betaDoc.json.evidenceId ?? betaDoc.json.id ?? "");
      const betaBad = runtime.engine.visionStore.registerImage({
        scopeId: BETA,
        parentEvidenceId: betaParentId,
        parentSourceUri: "upload://v-oracle/beta.pdf",
        imageSha256: sha256Hex("beta-bad-image"),
        mimeType: "image/jpeg",
        byteLength: 64,
        dataBase64: Buffer.from("beta-bad-raster", "utf8").toString("base64"),
        mediaName: "beta-bad.jpg",
      });
      runtime.engine.visionStore.markFailed(betaBad.id, "legacy beta failure");

      // 1. Initial run: both images fail (1 permanent, 1 transient).
      const started = await call(runtime.url, "POST", "/v1/vision", {
        scopeId: PRIVATE,
        concurrency: 1,
      });
      expect(started.status).toBe(202);
      const first = await waitForVisionJob(runtime.url, String(started.json.jobId));
      expect(first.status).toBe("completed");
      expect(first.imagesTotal).toBe(2);
      expect(first.imagesCaptioned).toBe(0);
      expect(first.imagesFailed).toBe(2);
      expect(state.captionCalls).toBe(2);

      // 2. Status: additive coverage + bounded sanitized failedImages sample.
      const status1 = await call(
        runtime.url,
        "GET",
        `/v1/vision/status?scope=${encodeURIComponent(PRIVATE)}`,
      );
      expect(status1.status).toBe(200);
      const coverage1 = status1.json.visionCoverage as Json;
      expect(coverage1.imagesFailed).toBe(2);
      expect(coverage1.imagesFailedRetryable).toBe(1);
      expect(coverage1.imagesFailedPermanent).toBe(1);
      expect(coverage1.imagesPending).toBe(0);
      expect(coverage1.visionSettled).toBe(false);
      expect(coverage1.visionComplete).toBe(false);
      expect(Array.isArray(status1.json.failedImages)).toBe(true);
      const failedImagesText = JSON.stringify(status1.json.failedImages);
      expect(failedImagesText).toContain(badImage.id);
      expect(failedImagesText).toContain("invalid_image");
      expect(failedImagesText).toContain("0x99");
      expect(failedImagesText).not.toContain("https://");
      expect(failedImagesText).not.toContain("sk-secret-123");
      expect(failedImagesText).not.toContain("provider_specific_fields");
      expect(failedImagesText.length).toBeLessThan(20_000);

      // 3. Documents: scope coverage.vision + per-document vision additive fields.
      const docs1 = await call(
        runtime.url,
        "GET",
        `/v1/documents?scope=${encodeURIComponent(PRIVATE)}`,
      );
      expect(docs1.status).toBe(200);
      const docsCoverage = docs1.json.coverage.vision as Json;
      expect(docsCoverage.imagesFailedRetryable).toBe(1);
      expect(docsCoverage.imagesFailedPermanent).toBe(1);
      expect(docsCoverage.visionSettled).toBe(false);
      const docRow = (docs1.json.documents as Json[]).find(
        (entry) => entry.sourceUri === PARENT_URI,
      );
      expect(docRow).toBeDefined();
      expect(docRow?.vision).toMatchObject({
        imagesTotal: 2,
        imagesCaptioned: 0,
        imagesFailed: 2,
        imagesFailedRetryable: 1,
        imagesFailedPermanent: 1,
      });

      // 4. Reopen the database: failedImages and coverage persist on a new engine.
      await stopRuntime(runtime);
      runtime = await startRuntime(dbPath, fetchImpl);
      const reopenedStatus = await call(
        runtime.url,
        "GET",
        `/v1/vision/status?scope=${encodeURIComponent(PRIVATE)}`,
      );
      expect(reopenedStatus.status).toBe(200);
      const reopenedCoverage = reopenedStatus.json.visionCoverage as Json;
      expect(reopenedCoverage.imagesFailed).toBe(2);
      expect(reopenedCoverage.imagesFailedRetryable).toBe(1);
      expect(reopenedCoverage.imagesFailedPermanent).toBe(1);
      expect(reopenedCoverage.visionSettled).toBe(false);
      const reopenedFailed = JSON.stringify(reopenedStatus.json.failedImages);
      expect(reopenedFailed).toContain(badImage.id);
      expect(reopenedFailed).toContain("invalid_image");
      expect(reopenedFailed).toContain("0x99");
      expect(reopenedFailed).not.toContain("https://");
      expect(reopenedFailed).not.toContain("sk-secret-123");

      // SDK parses the additive fields from the live status response.
      const sdk = new CortexHttpClient({ baseUrl: runtime.url, maxRetries: 0, scopeId: PRIVATE });
      const sdkStatus = (await sdk.visionStatus({ scopeId: PRIVATE })) as unknown as Json;
      expect(sdkStatus.visionCoverage?.imagesFailedRetryable).toBe(1);
      expect(sdkStatus.visionCoverage?.imagesFailedPermanent).toBe(1);
      expect(sdkStatus.visionCoverage?.visionSettled).toBe(false);
      expect(Array.isArray(sdkStatus.failedImages)).toBe(true);
      expect(JSON.stringify(sdkStatus.failedImages)).toContain(badImage.id);

      // 5. Dry run retryFailed: selects only the retryable row, 0 calls, 0 writes.
      const rowsBeforeDry = snapshotVisionRows(runtime.engine);
      const callsBeforeDry = state.captionCalls;
      const dryRetry = await call(runtime.url, "POST", "/v1/vision", {
        scopeId: PRIVATE,
        retryFailed: true,
        dryRun: true,
      });
      expect(dryRetry.status).toBe(200);
      expect(Number(dryRetry.json.imagesTotal)).toBe(1);
      expect(Number(dryRetry.json.modelCalls)).toBe(1);
      expect(state.captionCalls).toBe(callsBeforeDry);
      expect(snapshotVisionRows(runtime.engine)).toBe(rowsBeforeDry);

      // 6. Live retryFailed: heals the transient image, skips the permanent one.
      const retried = await call(runtime.url, "POST", "/v1/vision", {
        scopeId: PRIVATE,
        retryFailed: true,
        concurrency: 1,
      });
      expect(retried.status).toBe(202);
      const second = await waitForVisionJob(runtime.url, String(retried.json.jobId));
      expect(second.status).toBe("completed");
      expect(second.imagesTotal).toBe(1);
      expect(second.imagesCaptioned).toBe(1);
      expect(second.imagesFailed).toBe(0);
      expect(second.modelCalls).toBe(1);
      expect(state.captionCalls).toBe(callsBeforeDry + 1);
      expect(state.attempts.get(badBase64)).toBe(1);
      expect(runtime.engine.visionStore.getImage(transientImage.id)?.status).toBe("captioned");
      expect(runtime.engine.visionStore.getImage(badImage.id)?.status).toBe("failed");

      const status2 = await call(
        runtime.url,
        "GET",
        `/v1/vision/status?scope=${encodeURIComponent(PRIVATE)}`,
      );
      const coverage2 = status2.json.visionCoverage as Json;
      expect(coverage2.imagesTotal).toBe(2);
      expect(coverage2.imagesCaptioned).toBe(1);
      expect(coverage2.imagesFailed).toBe(1);
      expect(coverage2.imagesFailedRetryable).toBe(0);
      expect(coverage2.imagesFailedPermanent).toBe(1);
      expect(coverage2.imagesPending).toBe(0);
      expect(coverage2.visionSettled).toBe(true);
      expect(coverage2.visionComplete).toBe(false);
      expect(JSON.stringify(status2.json.failedImages)).toContain(badImage.id);

      // 7. Now the only failure is permanent: dry retryFailed selects 0, bills 0.
      const rowsBeforeDry2 = snapshotVisionRows(runtime.engine);
      const callsBeforeDry2 = state.captionCalls;
      const drySettled = await call(runtime.url, "POST", "/v1/vision", {
        scopeId: PRIVATE,
        retryFailed: true,
        dryRun: true,
      });
      expect(drySettled.status).toBe(200);
      expect(Number(drySettled.json.imagesTotal)).toBe(0);
      expect(Number(drySettled.json.modelCalls)).toBe(0);
      expect(state.captionCalls).toBe(callsBeforeDry2);
      expect(snapshotVisionRows(runtime.engine)).toBe(rowsBeforeDry2);

      // 8. Keys: retryImageId requires ingest role and obeys scope isolation.
      const admin = await call(runtime.url, "POST", "/v1/keys", {
        name: "oracle-admin",
        role: "admin",
      });
      expect(admin.status).toBe(201);
      const adminKey = String(admin.json.key);
      const makeKey = async (body: Json): Promise<string> => {
        const created = await call(runtime.url, "POST", "/v1/keys", body, withKey(adminKey));
        expect(created.status).toBe(201);
        return String(created.json.key);
      };
      const ingestAlpha = await makeKey({
        name: "oracle-ingest-alpha",
        role: "ingest",
        scopes: [PRIVATE],
      });
      const ingestBeta = await makeKey({
        name: "oracle-ingest-beta",
        role: "ingest",
        scopes: [BETA],
      });
      const readAlpha = await makeKey({
        name: "oracle-read-alpha",
        role: "read",
        scopes: [PRIVATE],
      });

      // No credential after a key exists → 401.
      const noKey = await call(runtime.url, "POST", "/v1/vision", {
        scopeId: PRIVATE,
        retryImageId: badImage.id,
      });
      expect(noKey.status).toBe(401);
      expect(noKey.json.code).toBe("unauthorized");

      // Read key lacks the ingest role required to start any vision run.
      const readAttempt = await call(
        runtime.url,
        "POST",
        "/v1/vision",
        { scopeId: PRIVATE, retryImageId: badImage.id },
        withKey(readAlpha),
      );
      expect(readAttempt.status).toBe(403);
      expect(readAttempt.json.code).toBe("insufficient_role");

      // A beta-scoped key cannot target the private scope.
      const forbiddenPrivate = await call(
        runtime.url,
        "POST",
        "/v1/vision",
        { scopeId: PRIVATE, retryImageId: badImage.id },
        withKey(ingestBeta),
      );
      expect(forbiddenPrivate.status).toBe(403);
      expect(forbiddenPrivate.json.code).toBe("scope_forbidden");

      // An alpha key cannot target the beta scope either.
      const forbiddenBeta = await call(
        runtime.url,
        "POST",
        "/v1/vision",
        { scopeId: BETA, retryImageId: betaBad.id },
        withKey(ingestAlpha),
      );
      expect(forbiddenBeta.status).toBe(403);
      expect(forbiddenBeta.json.code).toBe("scope_forbidden");

      // Unknown id: selects 0, never the whole queue, 0 provider calls.
      const callsBeforeMismatch = state.captionCalls;
      const unknownStart = await call(
        runtime.url,
        "POST",
        "/v1/vision",
        { scopeId: PRIVATE, retryFailed: true, retryImageId: "vi_unknown_oracle" },
        withKey(ingestAlpha),
      );
      expect(unknownStart.status).toBe(202);
      const unknownJob = await waitForVisionJob(
        runtime.url,
        String(unknownStart.json.jobId),
        withKey(adminKey),
      );
      expect(unknownJob.status).toBe("completed");
      expect(unknownJob.imagesTotal).toBe(0);
      expect(unknownJob.modelCalls).toBe(0);
      expect(state.captionCalls).toBe(callsBeforeMismatch);
      expect(snapshotVisionRows(runtime.engine)).toBe(rowsBeforeDry2);

      // A mismatched id belonging to another scope also selects 0 in this scope.
      const foreignStart = await call(
        runtime.url,
        "POST",
        "/v1/vision",
        { scopeId: PRIVATE, retryFailed: true, retryImageId: betaBad.id },
        withKey(ingestAlpha),
      );
      expect(foreignStart.status).toBe(202);
      const foreignJob = await waitForVisionJob(
        runtime.url,
        String(foreignStart.json.jobId),
        withKey(adminKey),
      );
      expect(foreignJob.imagesTotal).toBe(0);
      expect(foreignJob.modelCalls).toBe(0);
      expect(state.captionCalls).toBe(callsBeforeMismatch);
      expect(snapshotVisionRows(runtime.engine)).toBe(rowsBeforeDry2);

      // 9. Explicit single repair after a model/codec change: retryImageId
      //    retries exactly the permanent row and completes the scope.
      state.allowedBad = true;
      const callsBeforeRepair = state.captionCalls;
      const repairStart = await call(
        runtime.url,
        "POST",
        "/v1/vision",
        { scopeId: PRIVATE, retryImageId: badImage.id },
        withKey(ingestAlpha),
      );
      expect(repairStart.status).toBe(202);
      const repaired = await waitForVisionJob(
        runtime.url,
        String(repairStart.json.jobId),
        withKey(adminKey),
      );
      expect(repaired.status).toBe("completed");
      expect(repaired.imagesTotal).toBe(1);
      expect(repaired.imagesCaptioned).toBe(1);
      expect(repaired.imagesFailed).toBe(0);
      expect(repaired.modelCalls).toBe(1);
      expect(state.captionCalls).toBe(callsBeforeRepair + 1);
      expect(state.attempts.get(badBase64)).toBe(2);
      expect(runtime.engine.visionStore.getImage(badImage.id)?.status).toBe("captioned");

      const finalStatus = await call(
        runtime.url,
        "GET",
        `/v1/vision/status?scope=${encodeURIComponent(PRIVATE)}`,
        undefined,
        withKey(adminKey),
      );
      expect(finalStatus.status).toBe(200);
      const finalCoverage = finalStatus.json.visionCoverage as Json;
      expect(finalCoverage.imagesTotal).toBe(2);
      expect(finalCoverage.imagesCaptioned).toBe(2);
      expect(finalCoverage.imagesFailed).toBe(0);
      expect(finalCoverage.imagesFailedRetryable).toBe(0);
      expect(finalCoverage.imagesFailedPermanent).toBe(0);
      expect(finalCoverage.visionSettled).toBe(true);
      expect(finalCoverage.visionComplete).toBe(true);
      expect(Array.isArray(finalStatus.json.failedImages)).toBe(true);
      expect(finalStatus.json.failedImages).toHaveLength(0);
    },
    60_000,
  );
});

/* ---------------------------------------------------- SDK parser unit check */

describe("V3 — CortexHttpClient vision parser", () => {
  test("parses imagesFailedRetryable, imagesFailedPermanent, visionSettled and failedImages without dropping them", async () => {
    const calls: string[] = [];
    const fetchImpl: HttpFetch = async (input) => {
      const url = String(input);
      calls.push(url);
      return {
        ok: true,
        status: 200,
        text: async () =>
          JSON.stringify({
            success: true,
            scopeId: PRIVATE,
            jobId: "vjob_1",
            status: "completed",
            imagesTotal: 8215,
            imagesCaptioned: 8117,
            imagesSkippedLowSignal: 97,
            imagesFailed: 1,
            cacheHits: 0,
            modelCalls: 0,
            inputTokens: 0,
            outputTokens: 0,
            elapsedMs: 5,
            visionCoverage: {
              documentsWithImages: 3,
              imagesTotal: 8215,
              imagesCaptioned: 8117,
              imagesSkippedLowSignal: 97,
              imagesFailed: 1,
              imagesPending: 0,
              imagesFailedRetryable: 0,
              imagesFailedPermanent: 1,
              visionSettled: true,
              visionComplete: false,
            },
            failedImages: [
              {
                imageId: "vi_permanent_1",
                sourceUri: PARENT_URI,
                failureCode: "vision.invalid_image",
                failureClass: "permanent",
                message: "invalid_image: Unsupported marker type 0x99",
              },
            ],
            capability: {
              active: true,
              mode: "dedicated",
              model: "oracle-vision",
              concurrency: 1,
              reason: null,
            },
          }),
      } as Response;
    };
    const client = new CortexHttpClient({ baseUrl: "http://cortex.test", fetch: fetchImpl, maxRetries: 0 });
    const status = (await client.visionStatus({ scopeId: PRIVATE })) as unknown as Json;

    expect(calls[0]).toContain("/v1/vision/status");
    expect(status.visionCoverage).toMatchObject({
      imagesFailedRetryable: 0,
      imagesFailedPermanent: 1,
      visionSettled: true,
      visionComplete: false,
    });
    expect(Array.isArray(status.failedImages)).toBe(true);
    expect(status.failedImages).toHaveLength(1);
    const entryText = JSON.stringify(status.failedImages);
    expect(entryText).toContain("vi_permanent_1");
    expect(entryText).toContain("invalid_image");
    expect(entryText).toContain("0x99");
  });
});

/* ------------------------------------------------------ Inspector DOM check */

type Handler = (event?: unknown) => void;

class FakeElement {
  tagName: string;
  children: FakeElement[] = [];
  attrs = new Map<string, string>();
  className = "";
  textContent = "";
  type = "";
  value = "";
  disabled = false;
  hidden = false;
  title = "";
  style: Record<string, string> = {};
  handlers: Record<string, Handler[]> = {};
  classList = {
    add: (): void => undefined,
    remove: (): void => undefined,
    toggle: (): void => undefined,
    contains: () => false,
  };

  constructor(tag: string) {
    this.tagName = tag;
  }

  setAttribute(name: string, value: string): void {
    this.attrs.set(name, String(value));
  }

  getAttribute(name: string): string | null {
    return this.attrs.get(name) ?? null;
  }

  removeAttribute(name: string): void {
    this.attrs.delete(name);
  }

  closest(): null {
    return null;
  }

  addEventListener(name: string, handler: Handler): void {
    const list = this.handlers[name] ?? [];
    list.push(handler);
    this.handlers[name] = list;
  }

  appendChild(child: FakeElement): FakeElement {
    this.children.push(child);
    return child;
  }

  removeChild(child: FakeElement): FakeElement {
    this.children = this.children.filter((entry) => entry !== child);
    return child;
  }
}

function fakeNode(seed: Partial<FakeElement> = {}): FakeElement {
  return Object.assign(new FakeElement("div"), seed);
}

function installFakeDom(elements: Record<string, FakeElement>): () => void {
  const global = globalThis as { document?: unknown; window?: unknown };
  const savedDocument = global.document;
  const savedWindow = global.window;
  global.document = {
    getElementById: (id: string) => elements[id] ?? null,
    createElement: (tag: string) => new FakeElement(tag),
    querySelector: () => null,
    querySelectorAll: () => [],
    addEventListener: () => undefined,
    activeElement: null,
  };
  global.window = {
    setTimeout: () => 1,
    clearTimeout: () => undefined,
    setInterval: () => 1,
    clearInterval: () => undefined,
    sessionStorage: { getItem: () => null, setItem: () => undefined },
    localStorage: { getItem: () => null, setItem: () => undefined },
  };
  return () => {
    global.document = savedDocument;
    global.window = savedWindow;
  };
}

function evalInspectorDocs<T>(names: string[]): T {
  const picks = names.map((name) => `${name}: ${name}`).join(", ");
  const factory = new Function(
    `return ${CLIENT_CORE.trim()}\n${CLIENT_DOCUMENTS}\nreturn { ${picks} };\n})();`,
  );
  return factory() as T;
}

function coverageDom(): Record<string, FakeElement> {
  return {
    "docs-coverage-banner": fakeNode(),
    "docs-coverage-title": fakeNode(),
    "docs-coverage-hint": fakeNode(),
    "docs-coverage-percent": fakeNode(),
    "docs-coverage-bar": fakeNode(),
    "docs-coverage-bar-fill": fakeNode(),
    "docs-close-gaps-btn": fakeNode({ hidden: true }),
    "docs-reembed-btn": fakeNode({ hidden: true }),
    "docs-vision-coverage": fakeNode({ hidden: true }),
    "docs-vision-coverage-title": fakeNode(),
    "docs-vision-coverage-hint": fakeNode(),
    "docs-vision-coverage-percent": fakeNode(),
    "doc-vision-start": fakeNode({ hidden: true }),
    "doc-vision-retry-failed": fakeNode({ hidden: true }),
    "doc-vision-stop": fakeNode({ hidden: true }),
    "doc-upload-start": fakeNode({ disabled: true }),
    "api-key-input": fakeNode({ tagName: "input", value: "cortex_rw_oracle" }),
    toast: fakeNode(),
  };
}

describe("V3 — Inspector needs-repair rendering and legacy fallback", () => {
  test("settled permanent-only coverage renders 'needs repair' and hides the bulk Retry button", () => {
    const dom = coverageDom();
    const restore = installFakeDom(dom);
    try {
      const api = evalInspectorDocs<{
        state: { capabilities: unknown };
        renderDocsCoverage(coverage: unknown): void;
      }>(["state", "renderDocsCoverage"]);
      api.state.capabilities = {
        llm: { active: true },
        embeddings: { active: true },
        vision: { active: true, mode: "dedicated", model: "oracle-vision", reason: "" },
      };

      api.renderDocsCoverage({
        totalDocuments: 3,
        tierDDocuments: 3,
        unenrichedDocuments: 0,
        totalChunks: 3,
        enrichedChunks: 3,
        graphComplete: true,
        vision: {
          documentsWithImages: 3,
          imagesTotal: 8215,
          imagesCaptioned: 8117,
          imagesSkippedLowSignal: 97,
          imagesFailed: 1,
          imagesPending: 0,
          imagesFailedRetryable: 0,
          imagesFailedPermanent: 1,
          visionSettled: true,
          visionComplete: false,
        },
      });

      const title = dom["docs-vision-coverage-title"]?.textContent ?? "";
      const hint = dom["docs-vision-coverage-hint"]?.textContent ?? "";
      const rendered = `${title} ${hint}`;
      expect(rendered).toContain("needs repair");
      expect(title).not.toContain("vision complete");
      expect(rendered).toMatch(/8,?117/u);
      expect(rendered).toMatch(/\b97\b/u);
      expect(rendered).toContain("needs repair");
      expect(dom["doc-vision-retry-failed"]?.hidden).toBe(true);
    } finally {
      restore();
    }
  });

  test("retryable failures keep a visible enabled Retry action (positive control)", () => {
    const dom = coverageDom();
    const restore = installFakeDom(dom);
    try {
      const api = evalInspectorDocs<{
        state: { capabilities: unknown };
        renderDocsCoverage(coverage: unknown): void;
      }>(["state", "renderDocsCoverage"]);
      api.state.capabilities = {
        vision: { active: true, mode: "dedicated", model: "oracle-vision", reason: "" },
      };
      api.renderDocsCoverage({
        totalDocuments: 3,
        tierDDocuments: 3,
        unenrichedDocuments: 0,
        totalChunks: 3,
        enrichedChunks: 3,
        graphComplete: true,
        vision: {
          documentsWithImages: 3,
          imagesTotal: 8215,
          imagesCaptioned: 8117,
          imagesSkippedLowSignal: 97,
          imagesFailed: 2,
          imagesPending: 0,
          imagesFailedRetryable: 1,
          imagesFailedPermanent: 1,
          visionSettled: false,
          visionComplete: false,
        },
      });
      expect(dom["doc-vision-retry-failed"]?.hidden).toBe(false);
      expect(dom["doc-vision-retry-failed"]?.disabled).toBe(false);
      expect(dom["doc-vision-retry-failed"]?.textContent ?? "").toContain("Retry");
    } finally {
      restore();
    }
  });

  test("legacy daemons omitting the additive fields fall back cleanly", () => {
    const dom = coverageDom();
    const restore = installFakeDom(dom);
    try {
      const api = evalInspectorDocs<{
        state: { capabilities: unknown };
        renderDocsCoverage(coverage: unknown): void;
      }>(["state", "renderDocsCoverage"]);
      api.state.capabilities = {
        vision: { active: true, mode: "fallback", model: "legacy-vision", reason: "" },
      };
      // Pre-V daemon: only the original seven coverage fields.
      api.renderDocsCoverage({
        totalDocuments: 2,
        tierDDocuments: 1,
        embeddedDocuments: 1,
        unenrichedDocuments: 1,
        totalChunks: 4,
        enrichedChunks: 2,
        graphComplete: false,
        vision: {
          documentsWithImages: 2,
          imagesTotal: 8,
          imagesCaptioned: 3,
          imagesSkippedLowSignal: 1,
          imagesFailed: 1,
          imagesPending: 4,
          visionComplete: false,
        },
      });
      const title = dom["docs-vision-coverage-title"]?.textContent ?? "";
      const hint = dom["docs-vision-coverage-hint"]?.textContent ?? "";
      expect(title).not.toContain("undefined");
      expect(title).not.toContain("NaN");
      expect(hint).not.toContain("undefined");
      expect(hint).not.toContain("NaN");
      expect(title).toContain("3/8 captioned");
      expect(title).toContain("4 pending");
      expect(`${title} ${hint}`).not.toContain("needs repair");
      expect(dom["docs-vision-coverage"]?.hidden).toBe(false);
      expect(dom["doc-vision-retry-failed"]?.hidden).toBe(false);
      expect(dom["doc-vision-retry-failed"]?.textContent ?? "").toContain("Retry");
    } finally {
      restore();
    }
  });
});
