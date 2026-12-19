/**
 * Oracle suite for plan J1/J2/J3 (large-ingest-2026-12-19):
 *
 *  - J1/J2 overlap of vision caption commits and enrichment with
 *    CORTEX_AUTO_ENRICH on, in both finish orders, with a deterministic
 *    barrier, exact LLM call accounting and zero rebilling of unchanged chunks.
 *  - Bounded follow-up contracts: targeted sourceUri / maxChunks never widen,
 *    abort cancels the pending follow-up, and pending state is per engine.
 *  - J1/J2 with auto-enrich off: zero automatic extra model calls, truthful
 *    unenriched gap on `/v1/enrich/status` and `/v1/documents`.
 *  - J3: durable vision status across a daemon restart (explicit jobId and
 *    scope latest), enrich/vision phase isolation, scoped-key authorization,
 *    and durable/live numeric phase timings alongside community digest reuse.
 *
 * Self-contained: real HTTP server over real SQLite, deterministic mock LLM
 * and vision clients, no external network.
 */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, test } from "bun:test";

import {
  ApiKeyStore,
  CortexEngine,
  DEFAULT_PRIVATE_SCOPE_ID,
  generateKeypair,
  type PrincipalKeypair,
} from "@mocaos/cortex-core";
import type { CompilerLlmClient, VisionLlmClient } from "@mocaos/cortex-worker";

import { DaemonJobStore } from "../src/daemon-jobs.ts";
import {
  createCortexHttpServer,
  type CortexHttpOptions,
  type CortexHttpServer,
} from "../src/index.ts";

type Json = Record<string, any>;

const SCOPE = DEFAULT_PRIVATE_SCOPE_ID;
const SEED_MARKER = "Seedmarker";
const LATE_MARKER = "Latearrival";
const CAPTION_MARKER = "Captioniumbridge";
const SEED_TEXT =
  "Seedmarker baseline prose about Frankfurt failover, replication and durable checkpoints across two regions.";
const LATE_TEXT =
  "Latearrival trailing paragraph prose about Quarzstativ, Frankfurt and two replicated regions.";
const CAPTION_TITLE = "Zephyrquartz rack diagram";
const CAPTION_DESCRIPTION = `The diagram shows the ${CAPTION_MARKER} failover path through two regions.`;
const TINY_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAFgwJ/lxy6WQAAAABJRU5ErkJggg==";

const originalAutoEnrich = process.env.CORTEX_AUTO_ENRICH;
const originalDoclingUrl = process.env.DOCLING_SERVICE_URL;

const engines: CortexEngine[] = [];
const servers: CortexHttpServer[] = [];
const dirs: string[] = [];
const gateReleases: Array<() => void> = [];
const serverModuleGroups = new Map<string, typeof createCortexHttpServer>();
let runtimeSequence = 0;
let serverModuleSequence = 0;

afterEach(async () => {
  if (originalAutoEnrich !== undefined) process.env.CORTEX_AUTO_ENRICH = originalAutoEnrich;
  else delete process.env.CORTEX_AUTO_ENRICH;
  if (originalDoclingUrl !== undefined) process.env.DOCLING_SERVICE_URL = originalDoclingUrl;
  else delete process.env.DOCLING_SERVICE_URL;
  // Release any deterministic model/vision barriers left behind by a failed
  // assertion so a still-running job never poisons the global job maps of a
  // later test in this Bun process.
  for (const release of gateReleases.splice(0)) {
    try {
      release();
    } catch {
      /* already settled */
    }
  }
  await sleep(30);
  serverModuleGroups.clear();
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

function tempDir(prefix = "cortex-jco-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function trackedGate(): { promise: Promise<void>; release: () => void } {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  gateReleases.push(release);
  return { promise, release };
}

interface Runtime {
  engine: CortexEngine;
  server: CortexHttpServer;
  url: string;
  signer: PrincipalKeypair;
  dataDir: string;
  dbPath?: string;
}

interface StartOptions {
  dbPath?: string;
  compilerLlm?: CompilerLlmClient;
  visionClient?: VisionLlmClient;
  extraOptions?: CortexHttpOptions;
  /**
   * Two daemons sharing a module group share the same module-global job maps
   * (as two hosts in one process would); omitting it loads a fresh copy of
   * server.ts, which is what a clean process restart gives a new boot.
   */
  serverModuleGroup?: string;
}

function capableVisionFetch(model: string): typeof fetch {
  return (async (input: string | URL | Request) => {
    const url = String(input);
    if (url.endsWith("/models")) {
      return new Response(
        JSON.stringify({ data: [{ id: model, capabilities: { supportsVision: true } }] }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  }) as typeof fetch;
}

async function startServer(options: StartOptions = {}): Promise<Runtime> {
  const engine = options.dbPath
    ? new CortexEngine({ dbPath: options.dbPath })
    : new CortexEngine();
  engines.push(engine);
  const signer = generateKeypair(`human:jco-${++runtimeSequence}`, "human");
  engine.registerPrincipal(signer);
  const dataDir = tempDir("cortex-jco-data-");
  let createServer: typeof createCortexHttpServer;
  if (options.serverModuleGroup !== undefined) {
    const existing = serverModuleGroups.get(options.serverModuleGroup);
    if (existing !== undefined) {
      createServer = existing;
    } else {
      createServer = (
        (await import(
          `../src/server.ts?jco-group=${options.serverModuleGroup}-${++serverModuleSequence}`
        )) as { createCortexHttpServer: typeof createCortexHttpServer }
      ).createCortexHttpServer;
      serverModuleGroups.set(options.serverModuleGroup, createServer);
    }
  } else {
    createServer = (
      (await import(`../src/server.ts?jco-fresh=${++serverModuleSequence}`)) as {
        createCortexHttpServer: typeof createCortexHttpServer;
      }
    ).createCortexHttpServer;
  }
  const server = createServer(engine, signer, {
    port: 0,
    host: "127.0.0.1",
    defaultScopeId: SCOPE,
    dataDir,
    builderLlm: {
      baseUrl: "http://127.0.0.1:9/v1",
      model: "oracle-vision",
      endpointLabel: "http://127.0.0.1:9",
    },
    ...(options.compilerLlm ? { compilerLlm: options.compilerLlm } : {}),
    ...(options.visionClient ? { visionClient: options.visionClient } : {}),
    visionFetchImpl: capableVisionFetch("oracle-vision"),
    ...(options.extraOptions ?? {}),
  });
  servers.push(server);
  const info = await server.listen(0, "127.0.0.1");
  return {
    engine,
    server,
    url: info.url,
    signer,
    dataDir,
    ...(options.dbPath ? { dbPath: options.dbPath } : {}),
  };
}

async function stopRuntime(runtime: Runtime): Promise<void> {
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

async function call(
  base: string,
  method: string,
  path: string,
  body?: unknown,
  headers: Record<string, string> = {},
): Promise<{ status: number; json: Json; text: string }> {
  const init: RequestInit = { method, headers: { ...headers } };
  if (body !== undefined) {
    init.headers = { ...headers, "content-type": "application/json" };
    init.body = JSON.stringify(body);
  }
  const response = await fetch(`${base}${path}`, init);
  const text = await response.text();
  return { status: response.status, json: text.trim() ? (JSON.parse(text) as Json) : {}, text };
}

async function waitFor<T>(
  probe: () => Promise<T | undefined | null | false>,
  label: string,
  timeoutMs = 15_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await probe();
    if (value !== undefined && value !== null && value !== false) return value as T;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
    await sleep(15);
  }
}

async function uploadMultipart(
  base: string,
  name: string,
  content: string,
  type = "text/markdown",
): Promise<{ status: number; json: Json }> {
  const form = new FormData();
  form.append("files", new File([new TextEncoder().encode(content)], name, { type }));
  const response = await fetch(`${base}/v1/ingest/batch`, { method: "POST", body: form });
  const text = await response.text();
  return { status: response.status, json: text ? (JSON.parse(text) as Json) : {} };
}

async function waitForIngestJob(base: string, jobId: string, timeoutMs = 30_000): Promise<Json> {
  return waitFor(async () => {
    const status = await call(base, "GET", `/v1/ingest/status?jobId=${encodeURIComponent(jobId)}`);
    if (["completed", "failed", "cancelled"].includes(String(status.json.status))) {
      return status.json;
    }
    return undefined;
  }, `ingest job ${jobId}`, timeoutMs);
}

async function waitForVisionJob(base: string, jobId: string, timeoutMs = 30_000): Promise<Json> {
  return waitFor(async () => {
    const status = await call(base, "GET", `/v1/vision/status?jobId=${encodeURIComponent(jobId)}`);
    if (["completed", "failed", "cancelled", "aborted", "interrupted"].includes(String(status.json.status))) {
      return status.json;
    }
    return undefined;
  }, `vision job ${jobId}`, timeoutMs);
}

async function waitForEnrichJob(
  base: string,
  jobId: string,
  timeoutMs = 30_000,
  accept: string[] = ["completed", "failed", "cancelled", "aborted"],
): Promise<Json> {
  return waitFor(async () => {
    const status = await call(base, "GET", `/v1/enrich/status?jobId=${encodeURIComponent(jobId)}`);
    if (accept.includes(String(status.json.status))) return status.json;
    return undefined;
  }, `enrich job ${jobId}`, timeoutMs);
}

async function waitForGraphComplete(base: string, timeoutMs = 30_000): Promise<Json> {
  return waitFor(async () => {
    const listed = await call(base, "GET", `/v1/documents?scope=${encodeURIComponent(SCOPE)}`);
    const coverage = (listed.json.coverage as Json | undefined) ?? {};
    if (coverage.graphComplete === true) return listed.json;
    return undefined;
  }, "graphComplete", timeoutMs);
}

function mockCompilerLlm(
  hooks: { onCall?: (userPrompt: string, call: number) => Promise<void> | void } = {},
): { client: CompilerLlmClient; prompts: string[] } {
  const prompts: string[] = [];
  let calls = 0;
  return {
    prompts,
    client: {
      model: "oracle-enrich-v1",
      endpointLabel: "mock://oracle-enrich",
      async completeJson(_systemPrompt: string, userPrompt: string) {
        calls += 1;
        prompts.push(userPrompt);
        if (hooks.onCall !== undefined) await hooks.onCall(userPrompt, calls);
        return {
          json: { entities: [], relations: [], claims: [], contexts: [] },
          usage: { inputTokens: 12, outputTokens: 2 },
        };
      },
    },
  };
}

interface FakeVisionHooks {
  onBefore?: (call: number) => Promise<void> | void;
  gate?: Promise<void>;
  blockCall?: number;
}

function fakeVisionClient(hooks: FakeVisionHooks = {}): {
  client: VisionLlmClient;
  calls: () => number;
} {
  let calls = 0;
  return {
    calls: () => calls,
    client: {
      model: "oracle-vision",
      endpointLabel: "mock://oracle-vision",
      async captionImage() {
        calls += 1;
        const current = calls;
        if (hooks.onBefore !== undefined) await hooks.onBefore(current);
        if (hooks.blockCall === current && hooks.gate !== undefined) await hooks.gate;
        return {
          payload: {
            title: CAPTION_TITLE,
            visible_text: `${CAPTION_MARKER} row 4`,
            description: CAPTION_DESCRIPTION,
            entities: [{ name: CAPTION_MARKER, type: "system" }],
            relations: [{ from: CAPTION_MARKER, type: "replicates_to", to: "Zephyrquartz" }],
            confidence: 0.92,
          },
          usage: { inputTokens: 120, outputTokens: 48 },
        } as const;
      },
    },
  };
}

async function seedEvidence(
  runtime: Runtime,
  content: string,
  sourceUri: string,
): Promise<string> {
  const evidence = await runtime.engine.recordEvidence(
    {
      scopeId: SCOPE,
      content,
      sourceUri,
      sourceClass: "test",
      assertedBy: runtime.signer.principalId,
    },
    runtime.signer,
  );
  return evidence.id;
}

function registerPendingImage(
  runtime: Runtime,
  parentEvidenceId: string,
  parentSourceUri: string,
  shaHex: string,
  mediaName = "img-1.png",
): void {
  runtime.engine.visionStore.registerImage({
    scopeId: SCOPE,
    parentEvidenceId,
    parentSourceUri,
    imageSha256: shaHex,
    mimeType: "image/png",
    byteLength: 1024,
    dataBase64: TINY_PNG_BASE64,
    mediaName,
  });
}

interface DaemonRow {
  id: string;
  kind: string;
  scope_id: string;
  status: string;
  phase: string | null;
  request: Json | undefined;
}

function parseJsonColumn(value: unknown): Json | undefined {
  if (typeof value !== "string" || value.trim().length === 0) return undefined;
  try {
    const parsed = JSON.parse(value) as unknown;
    return parsed !== null && typeof parsed === "object" ? (parsed as Json) : undefined;
  } catch {
    return undefined;
  }
}

function daemonEnrichRows(engine: CortexEngine, scopeId = SCOPE): DaemonRow[] {
  try {
    return engine.db
      .prepare(
        `SELECT id, kind, scope_id, status, phase, request_json
           FROM daemon_jobs
          WHERE kind = 'enrich' AND scope_id = ?
          ORDER BY created_at ASC, id ASC`,
      )
      .all<{
        id: string;
        kind: string;
        scope_id: string;
        status: string;
        phase: string | null;
        request_json: string | null;
      }>(scopeId)
      .map((row) => ({
        id: row.id,
        kind: row.kind,
        scope_id: row.scope_id,
        status: row.status,
        phase: row.phase,
        request: parseJsonColumn(row.request_json),
      }));
  } catch {
    return [];
  }
}

function isVisionRow(row: DaemonRow): boolean {
  return row.phase === "vision" || row.request?.vision === true;
}

function nonVisionEnrichRows(engine: CortexEngine, scopeId = SCOPE): DaemonRow[] {
  return daemonEnrichRows(engine, scopeId).filter((row) => !isVisionRow(row));
}

function startEnrichConcurrencyProbe(
  engine: CortexEngine,
  scopeId = SCOPE,
): { stop: () => number } {
  const state = { max: 0 };
  const sample = (): void => {
    try {
      const rows = nonVisionEnrichRows(engine, scopeId).filter((row) => row.status === "running");
      state.max = Math.max(state.max, rows.length);
    } catch {
      /* a transient read must never break the probe */
    }
  };
  const timer = setInterval(sample, 4);
  sample();
  return {
    stop: () => {
      clearInterval(timer);
      sample();
      return state.max;
    },
  };
}

async function waitForEnrichQuiescence(
  runtime: Runtime,
  llm?: { prompts: string[] },
  quietMs = 300,
  timeoutMs = 5_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let lastSignature = "";
  let stableSince = Date.now();
  for (;;) {
    const running = nonVisionEnrichRows(runtime.engine).filter(
      (row) => row.status === "running",
    ).length;
    const promptCount = llm?.prompts.length ?? 0;
    const signature = `${running}:${promptCount}`;
    if (signature !== lastSignature) {
      lastSignature = signature;
      stableSince = Date.now();
    }
    if (running === 0 && Date.now() - stableSince >= quietMs) return;
    if (Date.now() > deadline) throw new Error(`enrich did not quiesce (${signature})`);
    await sleep(15);
  }
}

function captionEvidenceCount(engine: CortexEngine, scopeId = SCOPE): number {
  const row = engine.db
    .prepare(
      "SELECT COUNT(*) AS n FROM evidence WHERE scope_id = ? AND status = 'active' AND source_uri LIKE 'vision://%'",
    )
    .get<{ n: number }>(scopeId);
  return Number(row?.n ?? 0);
}

function unenrichedCaptionCount(engine: CortexEngine, scopeId = SCOPE): number {
  const row = engine.db
    .prepare(
      `SELECT COUNT(*) AS n
         FROM evidence e
         LEFT JOIN enrichment_state s ON s.evidence_id = e.id
        WHERE e.scope_id = ? AND e.status = 'active' AND e.expired_at IS NULL
          AND e.source_uri LIKE 'vision://%'
          AND (s.evidence_id IS NULL OR s.content_hash <> e.content_hash)`,
    )
    .get<{ n: number }>(scopeId);
  return Number(row?.n ?? 0);
}

function isExtractionPrompt(prompt: string): boolean {
  return prompt.includes("cortex/extract-wire@1");
}

function unenrichedEvidenceBySourceUri(
  engine: CortexEngine,
  sourceUri: string,
  scopeId = SCOPE,
): number {
  const row = engine.db
    .prepare(
      `SELECT COUNT(*) AS n
         FROM evidence e
         LEFT JOIN enrichment_state s ON s.evidence_id = e.id
        WHERE e.scope_id = ? AND e.status = 'active' AND e.expired_at IS NULL
          AND e.source_uri = ?
          AND (s.evidence_id IS NULL OR s.content_hash <> e.content_hash)`,
    )
    .get<{ n: number }>(scopeId, sourceUri);
  return Number(row?.n ?? 0);
}

function assertPhaseTimings(container: Json | undefined, label: string): void {
  expect(container).toBeTruthy();
  const value = container as Json;
  const wall = value.phaseWallMs as Json | undefined;
  expect(wall).toBeTruthy();
  for (const key of ["extract", "consolidate", "communities"]) {
    expect(typeof wall?.[key]).toBe("number");
    expect(Number(wall?.[key])).toBeGreaterThanOrEqual(0);
  }
  const calls = value.phaseCalls as Json | undefined;
  expect(calls).toBeTruthy();
  for (const [key, count] of Object.entries(calls ?? {})) {
    expect(typeof count, `${label} phaseCalls.${key}`).toBe("number");
    expect(Number(count)).toBeGreaterThanOrEqual(0);
  }
  expect(typeof calls?.extract).toBe("number");
  expect(typeof calls?.communities).toBe("number");
  expect(typeof value.communitySummariesReused).toBe("number");
  expect(typeof value.communitySummariesGenerated).toBe("number");
}

// ---------------------------------------------------------------------------
// J1/J2 — overlap with CORTEX_AUTO_ENRICH=on (both finish orders)
// ---------------------------------------------------------------------------

describe("J1/J2 — auto-enrich on: overlapping vision + enrich", () => {
  test(
    "Order A: vision finishes while enrich is still running; bounded follow-up drains late caption chunks exactly once",
    async () => {
      process.env.CORTEX_AUTO_ENRICH = "on";
      const first = trackedGate();
      const firstGate = first.promise;
      const releaseFirst = first.release;
      let signalFirst!: () => void;
      const firstStarted = new Promise<void>((resolve) => {
        signalFirst = resolve;
      });
      const llm = mockCompilerLlm({
        async onCall(_prompt, call) {
          if (call === 1) {
            signalFirst();
            await firstGate;
          }
        },
      });
      const vision = fakeVisionClient();
      const runtime = await startServer({ compilerLlm: llm.client, visionClient: vision.client });

      const parentId = await seedEvidence(runtime, SEED_TEXT, "repo://jco/order-a.md");
      registerPendingImage(runtime, parentId, "repo://jco/order-a.md", "a".repeat(64));
      const probe = startEnrichConcurrencyProbe(runtime.engine);

      const manual = await call(runtime.url, "POST", "/v1/enrich", {
        scope: SCOPE,
        concurrency: 1,
      });
      expect(manual.status).toBe(202);
      const manualJobId = String(manual.json.jobId);
      await firstStarted;
      expect(llm.prompts).toHaveLength(1);
      expect(llm.prompts[0]).toContain(SEED_MARKER);

      // Vision captions while the enrich plan snapshot is already frozen and the
      // first model call is still in flight.
      const visionStart = await call(runtime.url, "POST", "/v1/vision", {
        scopeId: SCOPE,
        concurrency: 1,
      });
      expect(visionStart.status).toBe(202);
      const visionJob = await waitForVisionJob(runtime.url, String(visionStart.json.jobId));
      expect(visionJob.status).toBe("completed");
      expect(visionJob.imagesCaptioned).toBe(1);
      expect(captionEvidenceCount(runtime.engine)).toBe(1);

      // Enrich is still blocked: no duplicate concurrent worker, no extra call.
      await sleep(60);
      expect(llm.prompts).toHaveLength(1);
      expect(
        nonVisionEnrichRows(runtime.engine).filter((row) => row.status === "running"),
      ).toHaveLength(1);
      expect(nonVisionEnrichRows(runtime.engine)).toHaveLength(1);

      releaseFirst();
      const listed = await waitForGraphComplete(runtime.url, 30_000);
      expect((listed.coverage as Json).graphComplete).toBe(true);
      expect(Number((listed.coverage as Json).unenrichedChunks)).toBe(0);

      const manualStatus = await waitForEnrichJob(runtime.url, manualJobId);
      expect(manualStatus.status).toBe("completed");
      await waitForEnrichQuiescence(runtime, llm);
      expect(probe.stop()).toBeLessThanOrEqual(1);

      const status = await call(
        runtime.url,
        "GET",
        `/v1/enrich/status?scope=${encodeURIComponent(SCOPE)}`,
      );
      expect(status.status).toBe(200);
      const counts = status.json.counts as Json;
      expect(counts.graphComplete).toBe(true);
      expect(Number(counts.unenrichedEvidence)).toBe(0);
      expect(Number(counts.activeEvidence)).toBe(2);
      expect(Number(counts.enrichedEvidence)).toBe(2);

      // Exact extraction call accounting: seed chunk once, late caption chunk
      // once. Community digest summaries are not per-chunk extraction billing.
      const extractionPrompts = llm.prompts.filter(isExtractionPrompt);
      const seedPrompts = extractionPrompts.filter((prompt) => prompt.includes(SEED_MARKER));
      const captionPrompts = extractionPrompts.filter((prompt) => prompt.includes(CAPTION_MARKER));
      expect(seedPrompts).toHaveLength(1);
      expect(captionPrompts).toHaveLength(1);
      expect(extractionPrompts).toHaveLength(2);
      expect(llm.prompts.filter((prompt) => !isExtractionPrompt(prompt)).length).toBeLessThanOrEqual(
        1,
      );
      expect(unenrichedCaptionCount(runtime.engine)).toBe(0);

      const enrichRows = nonVisionEnrichRows(runtime.engine);
      expect(enrichRows).toHaveLength(2);
      expect(enrichRows[0]?.id).toBe(manualJobId);
      expect(enrichRows[1]?.id).not.toBe(manualJobId);
      expect(enrichRows.every((row) => row.status === "completed")).toBe(true);
    },
    60_000,
  );

  test(
    "Order B: enrich finishes before vision; late captions trigger one clean follow-up with zero unchanged rebilling",
    async () => {
      process.env.CORTEX_AUTO_ENRICH = "on";
      const llmBarrier = trackedGate();
      const llmGate = llmBarrier.promise;
      const releaseLlm = llmBarrier.release;
      const visionBarrier = trackedGate();
      const visionGate = visionBarrier.promise;
      const releaseVision = visionBarrier.release;
      let signalLlm!: () => void;
      const llmStarted = new Promise<void>((resolve) => {
        signalLlm = resolve;
      });
      const llm = mockCompilerLlm({
        async onCall(_prompt, call) {
          if (call === 1) {
            signalLlm();
            await llmGate;
          }
        },
      });
      const vision = fakeVisionClient({ blockCall: 2, gate: visionGate });
      const runtime = await startServer({ compilerLlm: llm.client, visionClient: vision.client });

      const parentId = await seedEvidence(runtime, SEED_TEXT, "repo://jco/order-b.md");
      registerPendingImage(runtime, parentId, "repo://jco/order-b.md", "b".repeat(64), "img-1.png");
      registerPendingImage(runtime, parentId, "repo://jco/order-b.md", "c".repeat(64), "img-2.png");
      const probe = startEnrichConcurrencyProbe(runtime.engine);

      const manual = await call(runtime.url, "POST", "/v1/enrich", {
        scope: SCOPE,
        concurrency: 1,
      });
      expect(manual.status).toBe(202);
      const manualJobId = String(manual.json.jobId);
      await llmStarted;
      expect(llm.prompts).toHaveLength(1);

      const visionStart = await call(runtime.url, "POST", "/v1/vision", {
        scopeId: SCOPE,
        concurrency: 1,
      });
      expect(visionStart.status).toBe(202);
      const visionJobId = String(visionStart.json.jobId);

      // First caption commits while enrich is still running; the second is
      // parked so vision cannot finish before enrich does.
      await waitFor(
        async () => (captionEvidenceCount(runtime.engine) >= 1 ? true : undefined),
        "first caption commit",
        10_000,
      );
      const visionLive = await call(
        runtime.url,
        "GET",
        `/v1/vision/status?jobId=${encodeURIComponent(visionJobId)}`,
      );
      expect(visionLive.json.status).toBe("running");
      expect(vision.calls()).toBe(2);
      expect(llm.prompts).toHaveLength(1);

      // Enrich finishes BEFORE vision.
      releaseLlm();
      const manualSettled = await waitForEnrichJob(runtime.url, manualJobId);
      expect(manualSettled.status).toBe("completed");
      await sleep(60);
      expect(nonVisionEnrichRows(runtime.engine)).toHaveLength(1);
      expect(llm.prompts).toHaveLength(1);
      expect(unenrichedCaptionCount(runtime.engine)).toBe(1);
      expect(probe.stop()).toBeLessThanOrEqual(1);

      // Vision now finishes and commits its second caption -> follow-up.
      releaseVision();
      const visionJob = await waitForVisionJob(runtime.url, visionJobId);
      expect(visionJob.status).toBe("completed");
      expect(visionJob.imagesCaptioned).toBe(2);
      expect(captionEvidenceCount(runtime.engine)).toBe(2);

      const listed = await waitForGraphComplete(runtime.url, 30_000);
      expect((listed.coverage as Json).graphComplete).toBe(true);
      expect(Number((listed.coverage as Json).unenrichedChunks)).toBe(0);

      const freshProbe = startEnrichConcurrencyProbe(runtime.engine);
      await waitForEnrichQuiescence(runtime, llm);
      expect(freshProbe.stop()).toBeLessThanOrEqual(1);

      const status = await call(
        runtime.url,
        "GET",
        `/v1/enrich/status?scope=${encodeURIComponent(SCOPE)}`,
      );
      expect(status.status).toBe(200);
      const counts = status.json.counts as Json;
      expect(counts.graphComplete).toBe(true);
      expect(Number(counts.unenrichedEvidence)).toBe(0);
      expect(Number(counts.activeEvidence)).toBe(3);
      expect(Number(counts.enrichedEvidence)).toBe(3);
      expect(unenrichedCaptionCount(runtime.engine)).toBe(0);

      const extractionPrompts = llm.prompts.filter(isExtractionPrompt);
      const seedPrompts = extractionPrompts.filter((prompt) => prompt.includes(SEED_MARKER));
      const captionPrompts = extractionPrompts.filter((prompt) => prompt.includes(CAPTION_MARKER));
      // Unchanged seed chunk is never rebilled.
      expect(seedPrompts).toHaveLength(1);
      expect(captionPrompts.length).toBeGreaterThanOrEqual(1);
      expect(captionPrompts.length).toBeLessThanOrEqual(2);
      expect(extractionPrompts.length).toBe(1 + captionPrompts.length);
      expect(llm.prompts.filter((prompt) => !isExtractionPrompt(prompt)).length).toBeLessThanOrEqual(
        1,
      );

      const enrichRows = nonVisionEnrichRows(runtime.engine);
      expect(enrichRows).toHaveLength(2);
      expect(enrichRows[0]?.id).toBe(manualJobId);
      expect(enrichRows[1]?.status).toBe("completed");
      expect(enrichRows[1]?.id).not.toBe(manualJobId);
    },
    60_000,
  );

  test(
    "targeted sourceUri enrichment does not silently widen when a late trigger arrives",
    async () => {
      process.env.CORTEX_AUTO_ENRICH = "on";
      const first = trackedGate();
      const firstGate = first.promise;
      const releaseFirst = first.release;
      let signalFirst!: () => void;
      const firstStarted = new Promise<void>((resolve) => {
        signalFirst = resolve;
      });
      const llm = mockCompilerLlm({
        async onCall(_prompt, call) {
          if (call === 1) {
            signalFirst();
            await firstGate;
          }
        },
      });
      const runtime = await startServer({ compilerLlm: llm.client });

      const targetUri = "repo://jco/target-scope-a.md";
      const otherUri = "repo://jco/other-scope-b.md";
      await seedEvidence(
        runtime,
        "Targetmarker scoped prose about Frankfurt failover, replication and durable checkpoints.",
        targetUri,
      );
      await seedEvidence(
        runtime,
        "Othermarker outside prose about Quarzstativ and two replicated regions for comparison.",
        otherUri,
      );

      const manual = await call(runtime.url, "POST", "/v1/enrich", {
        scope: SCOPE,
        concurrency: 1,
        sourceUri: targetUri,
      });
      expect(manual.status).toBe(202);
      const manualJobId = String(manual.json.jobId);
      await firstStarted;
      expect(llm.prompts).toHaveLength(1);
      expect(llm.prompts[0]).toContain("Targetmarker");
      expect(llm.prompts[0]).not.toContain("Othermarker");

      // Producer completion while the targeted run is active attempts to set
      // the pending-rerun flag of the scope.
      const late = await uploadMultipart(runtime.url, "late-outside.md", LATE_TEXT);
      expect(late.status).toBe(202);
      const lateJob = await waitForIngestJob(runtime.url, String(late.json.jobId));
      expect(lateJob.status).toBe("completed");
      expect(llm.prompts).toHaveLength(1);

      releaseFirst();
      await waitForEnrichJob(runtime.url, manualJobId);
      await waitForEnrichQuiescence(runtime, llm);

      // The follow-up derived from the constrained run must not widen into the
      // whole scope: only the targeted chunk was ever extracted.
      const extractionPrompts = llm.prompts.filter(isExtractionPrompt);
      expect(extractionPrompts).toHaveLength(1);
      expect(extractionPrompts[0]).toContain("Targetmarker");
      expect(extractionPrompts.some((prompt) => prompt.includes("Othermarker"))).toBe(false);
      expect(extractionPrompts.some((prompt) => prompt.includes(LATE_MARKER))).toBe(false);

      const status = await call(
        runtime.url,
        "GET",
        `/v1/enrich/status?scope=${encodeURIComponent(SCOPE)}`,
      );
      expect(status.status).toBe(200);
      const counts = status.json.counts as Json;
      expect(Number(counts.enrichedEvidence)).toBe(1);
      expect(Number(counts.unenrichedEvidence)).toBe(2);
      expect(counts.graphComplete).toBe(false);
    },
    60_000,
  );

  test(
    "maxChunks-bounded enrichment does not widen its follow-up beyond the capped contract",
    async () => {
      process.env.CORTEX_AUTO_ENRICH = "on";
      const first = trackedGate();
      const firstGate = first.promise;
      const releaseFirst = first.release;
      let signalFirst!: () => void;
      const firstStarted = new Promise<void>((resolve) => {
        signalFirst = resolve;
      });
      const llm = mockCompilerLlm({
        async onCall(_prompt, call) {
          if (call === 1) {
            signalFirst();
            await firstGate;
          }
        },
      });
      const runtime = await startServer({ compilerLlm: llm.client });

      await seedEvidence(
        runtime,
        "Capmarker alpha prose about Frankfurt failover, replication and durable checkpoints across regions.",
        "repo://jco/cap-a.md",
      );
      await seedEvidence(
        runtime,
        "Capmarker beta prose about Quarzstativ and two replicated regions for the capped corpus.",
        "repo://jco/cap-b.md",
      );
      await seedEvidence(
        runtime,
        "Capmarker gamma prose about failover, durable checkpoints and three replicated regions.",
        "repo://jco/cap-c.md",
      );

      const manual = await call(runtime.url, "POST", "/v1/enrich", {
        scope: SCOPE,
        concurrency: 1,
        maxChunks: 1,
      });
      expect(manual.status).toBe(202);
      const manualJobId = String(manual.json.jobId);
      await firstStarted;
      expect(llm.prompts).toHaveLength(1);

      const late = await uploadMultipart(runtime.url, "late-capped.md", LATE_TEXT);
      expect(late.status).toBe(202);
      const lateJob = await waitForIngestJob(runtime.url, String(late.json.jobId));
      expect(lateJob.status).toBe("completed");
      expect(llm.prompts).toHaveLength(1);

      releaseFirst();
      await waitForEnrichJob(runtime.url, manualJobId);
      await waitForEnrichQuiescence(runtime, llm);

      const status = await call(
        runtime.url,
        "GET",
        `/v1/enrich/status?scope=${encodeURIComponent(SCOPE)}`,
      );
      expect(status.status).toBe(200);
      const counts = status.json.counts as Json;
      // One initial chunk + at most one capped follow-up chunk; the remaining
      // documents stay unenriched instead of widening to the full scope.
      expect(Number(counts.enrichedEvidence)).toBeGreaterThanOrEqual(1);
      expect(Number(counts.enrichedEvidence)).toBeLessThanOrEqual(2);
      expect(Number(counts.unenrichedEvidence)).toBeGreaterThanOrEqual(2);
      expect(counts.graphComplete).toBe(false);

      for (const row of nonVisionEnrichRows(runtime.engine).slice(1)) {
        expect(row.request?.maxChunks).toBe(1);
      }
    },
    60_000,
  );

  test(
    "aborting an active enrichment clears its pending follow-up: AUTO_ENRICH never fires after abort",
    async () => {
      process.env.CORTEX_AUTO_ENRICH = "on";
      const first = trackedGate();
      const firstGate = first.promise;
      const releaseFirst = first.release;
      let signalFirst!: () => void;
      const firstStarted = new Promise<void>((resolve) => {
        signalFirst = resolve;
      });
      const llm = mockCompilerLlm({
        async onCall(_prompt, call) {
          if (call === 1) {
            signalFirst();
            await firstGate;
          }
        },
      });
      const runtime = await startServer({ compilerLlm: llm.client });

      await seedEvidence(runtime, SEED_TEXT, "repo://jco/abort-seed.md");
      const manual = await call(runtime.url, "POST", "/v1/enrich", {
        scope: SCOPE,
        concurrency: 1,
      });
      expect(manual.status).toBe(202);
      const manualJobId = String(manual.json.jobId);
      await firstStarted;

      const late = await uploadMultipart(runtime.url, "late-aborted.md", LATE_TEXT);
      expect(late.status).toBe(202);
      const lateJob = await waitForIngestJob(runtime.url, String(late.json.jobId));
      expect(lateJob.status).toBe("completed");
      expect(llm.prompts).toHaveLength(1);

      const abort = await call(runtime.url, "POST", "/v1/enrich/abort", {
        jobId: manualJobId,
      });
      expect(abort.status).toBe(200);
      expect(abort.json.aborted).toBe(true);
      expect(abort.json.status).toBe("aborted");

      releaseFirst();
      const settled = await waitForEnrichJob(
        runtime.url,
        manualJobId,
        15_000,
        ["cancelled", "aborted", "failed", "completed"],
      );
      expect(["cancelled", "aborted"]).toContain(String(settled.status));
      await sleep(80);
      await waitForEnrichQuiescence(runtime, llm);

      expect(llm.prompts).toHaveLength(1);
      expect(llm.prompts.some((prompt) => prompt.includes(LATE_MARKER))).toBe(false);
      expect(nonVisionEnrichRows(runtime.engine)).toHaveLength(1);
      expect(unenrichedEvidenceBySourceUri(runtime.engine, "upload://late-aborted.md")).toBe(1);

      const status = await call(
        runtime.url,
        "GET",
        `/v1/enrich/status?scope=${encodeURIComponent(SCOPE)}`,
      );
      expect(status.status).toBe(200);
      const counts = status.json.counts as Json;
      expect(Number(counts.unenrichedEvidence)).toBeGreaterThanOrEqual(1);
      expect(counts.graphComplete).toBe(false);
    },
    60_000,
  );

  test(
    "pending reruns and active lookups are isolated per engine even when two daemons share a scope name",
    async () => {
      process.env.CORTEX_AUTO_ENRICH = "on";
      const barrierA = trackedGate();
      const gateA = barrierA.promise;
      const releaseA = barrierA.release;
      let signalA!: () => void;
      const startedA = new Promise<void>((resolve) => {
        signalA = resolve;
      });
      const llmA = mockCompilerLlm({
        async onCall(_prompt, call) {
          if (call === 1) {
            signalA();
            await gateA;
          }
        },
      });
      const llmB = mockCompilerLlm();
      const runtimeA = await startServer({
        compilerLlm: llmA.client,
        serverModuleGroup: "multi-engine",
      });
      const runtimeB = await startServer({
        compilerLlm: llmB.client,
        serverModuleGroup: "multi-engine",
      });

      await seedEvidence(runtimeA, SEED_TEXT, "repo://jco/engine-a.md");

      const manualA = await call(runtimeA.url, "POST", "/v1/enrich", {
        scope: SCOPE,
        concurrency: 1,
      });
      expect(manualA.status).toBe(202);
      const manualAJobId = String(manualA.json.jobId);
      await startedA;

      // Set engine A's pending flag through a late producer completion.
      const lateA = await uploadMultipart(runtimeA.url, "late-engine-a.md", LATE_TEXT);
      expect(lateA.status).toBe(202);
      expect((await waitForIngestJob(runtimeA.url, String(lateA.json.jobId))).status).toBe(
        "completed",
      );
      expect(llmA.prompts).toHaveLength(1);

      // Engine B is a separate daemon over the same scope name. Its producer
      // completion must not see A's running job as its own active run, and its
      // automatic enrichment must run (and settle) independently.
      const uploadB = await uploadMultipart(
        runtimeB.url,
        "engine-b.md",
        "EngineBseed prose about Frankfurt failover, replication and durable checkpoints.",
      );
      expect(uploadB.status).toBe(202);
      expect((await waitForIngestJob(runtimeB.url, String(uploadB.json.jobId))).status).toBe(
        "completed",
      );
      await waitFor(
        async () => (llmB.prompts.length >= 1 ? true : undefined),
        "engine B automatic enrichment",
        5_000,
      );
      await waitFor(
        async () => {
          const listed = await call(
            runtimeB.url,
            "GET",
            `/v1/documents?scope=${encodeURIComponent(SCOPE)}`,
          );
          return (listed.json.coverage as Json)?.graphComplete === true ? true : undefined;
        },
        "engine B graphComplete",
        5_000,
      );
      await waitForEnrichQuiescence(runtimeB, llmB);
      expect(nonVisionEnrichRows(runtimeB.engine)).toHaveLength(1);
      expect(llmB.prompts.filter((prompt) => prompt.includes("EngineBseed"))).toHaveLength(1);

      // A's pending flag is still intact and is consumed only by A's own
      // completion, draining A's late evidence without touching B.
      releaseA();
      await waitForGraphComplete(runtimeA.url, 30_000);
      await waitForEnrichQuiescence(runtimeA, llmA);
      const extractionA = llmA.prompts.filter(isExtractionPrompt);
      expect(extractionA.filter((prompt) => prompt.includes(SEED_MARKER))).toHaveLength(1);
      expect(extractionA.filter((prompt) => prompt.includes(LATE_MARKER))).toHaveLength(1);
      expect(extractionA).toHaveLength(2);
      const statusA = await call(
        runtimeA.url,
        "GET",
        `/v1/enrich/status?scope=${encodeURIComponent(SCOPE)}`,
      );
      expect((statusA.json.counts as Json).graphComplete).toBe(true);
      expect(Number((statusA.json.counts as Json).unenrichedEvidence)).toBe(0);

      // B remains settled and unaffected by A's later follow-up.
      expect(nonVisionEnrichRows(runtimeB.engine)).toHaveLength(1);
      expect(llmB.prompts.filter((prompt) => prompt.includes("EngineBseed"))).toHaveLength(1);
      const statusB = await call(
        runtimeB.url,
        "GET",
        `/v1/enrich/status?scope=${encodeURIComponent(SCOPE)}`,
      );
      expect((statusB.json.counts as Json).graphComplete).toBe(true);
      expect(Number((statusB.json.counts as Json).unenrichedEvidence)).toBe(0);
      expect(manualAJobId).toBeTruthy();
    },
    60_000,
  );
});

// ---------------------------------------------------------------------------
// J1/J2 — overlap with CORTEX_AUTO_ENRICH off
// ---------------------------------------------------------------------------

describe("J1/J2 — auto-enrich off: zero extra model work and truthful gap", () => {
  test(
    "vision commits a caption after the enrich snapshot; both finish with zero automatic extra enrich jobs",
    async () => {
      delete process.env.CORTEX_AUTO_ENRICH;
      const first = trackedGate();
      const firstGate = first.promise;
      const releaseFirst = first.release;
      let signalFirst!: () => void;
      const firstStarted = new Promise<void>((resolve) => {
        signalFirst = resolve;
      });
      const llm = mockCompilerLlm({
        async onCall(_prompt, call) {
          if (call === 1) {
            signalFirst();
            await firstGate;
          }
        },
      });
      const vision = fakeVisionClient();
      const runtime = await startServer({ compilerLlm: llm.client, visionClient: vision.client });

      const parentId = await seedEvidence(runtime, SEED_TEXT, "repo://jco/off.md");
      registerPendingImage(runtime, parentId, "repo://jco/off.md", "d".repeat(64));

      const manual = await call(runtime.url, "POST", "/v1/enrich", {
        scope: SCOPE,
        concurrency: 1,
      });
      expect(manual.status).toBe(202);
      const manualJobId = String(manual.json.jobId);
      await firstStarted;
      expect(llm.prompts).toHaveLength(1);

      const visionStart = await call(runtime.url, "POST", "/v1/vision", {
        scopeId: SCOPE,
        concurrency: 1,
      });
      expect(visionStart.status).toBe(202);
      const visionJob = await waitForVisionJob(runtime.url, String(visionStart.json.jobId));
      expect(visionJob.status).toBe("completed");
      expect(visionJob.imagesCaptioned).toBe(1);
      expect(captionEvidenceCount(runtime.engine)).toBe(1);

      releaseFirst();
      expect((await waitForEnrichJob(runtime.url, manualJobId)).status).toBe("completed");
      // Both jobs finished; give any erroneous automatic trigger ample time.
      await sleep(350);
      await waitForEnrichQuiescence(runtime, llm);

      // Exact zero-extra-work proof: only the original seed extraction call
      // (plus at most one community digest call from that same job), never an
      // extraction of the late caption chunk and never a second enrich job.
      const extractionPrompts = llm.prompts.filter(isExtractionPrompt);
      expect(extractionPrompts).toHaveLength(1);
      expect(extractionPrompts[0]).toContain(SEED_MARKER);
      expect(extractionPrompts.some((prompt) => prompt.includes(CAPTION_MARKER))).toBe(false);
      expect(llm.prompts.length).toBeLessThanOrEqual(2);
      expect(nonVisionEnrichRows(runtime.engine)).toHaveLength(1);
      expect(unenrichedCaptionCount(runtime.engine)).toBe(1);

      const enrichStatus = await call(
        runtime.url,
        "GET",
        `/v1/enrich/status?scope=${encodeURIComponent(SCOPE)}`,
      );
      expect(enrichStatus.status).toBe(200);
      const counts = enrichStatus.json.counts as Json;
      expect(counts.graphComplete).toBe(false);
      expect(Number(counts.unenrichedEvidence)).toBe(1);
      expect(Number(counts.enrichedEvidence)).toBe(1);
      expect(Number(counts.activeEvidence)).toBe(2);
      if (enrichStatus.json.postJobUnenrichedEvidence !== undefined) {
        expect(Number(enrichStatus.json.postJobUnenrichedEvidence)).toBe(1);
      }

      const listed = await call(
        runtime.url,
        "GET",
        `/v1/documents?scope=${encodeURIComponent(SCOPE)}`,
      );
      expect(listed.status).toBe(200);
      expect((listed.json.coverage as Json).graphComplete).toBe(false);
      expect(Number((listed.json.coverage as Json).unenrichedChunks)).toBe(1);
    },
    60_000,
  );

  test(
    "auto-enrich off on a fresh scope with only a late caption still reports the exact unenriched count",
    async () => {
      delete process.env.CORTEX_AUTO_ENRICH;
      const llm = mockCompilerLlm();
      const vision = fakeVisionClient();
      const runtime = await startServer({ compilerLlm: llm.client, visionClient: vision.client });

      const parentId = await seedEvidence(
        runtime,
        "Parentprose baseline prose about Frankfurt failover, replication and durable checkpoints.",
        "repo://jco/off-control.md",
      );
      registerPendingImage(runtime, parentId, "repo://jco/off-control.md", "e".repeat(64));

      // Enrich first (snapshot excludes the not-yet-existing caption evidence).
      const manual = await call(runtime.url, "POST", "/v1/enrich", {
        scope: SCOPE,
        concurrency: 1,
      });
      expect(manual.status).toBe(202);
      expect((await waitForEnrichJob(runtime.url, String(manual.json.jobId))).status).toBe(
        "completed",
      );
      expect(llm.prompts).toHaveLength(1);

      // Vision completes later with auto-enrich off.
      const visionStart = await call(runtime.url, "POST", "/v1/vision", {
        scopeId: SCOPE,
        concurrency: 1,
      });
      expect(visionStart.status).toBe(202);
      expect((await waitForVisionJob(runtime.url, String(visionStart.json.jobId))).status).toBe(
        "completed",
      );
      await sleep(300);

      expect(llm.prompts).toHaveLength(1);
      expect(nonVisionEnrichRows(runtime.engine)).toHaveLength(1);
      const unenriched = unenrichedCaptionCount(runtime.engine);
      expect(unenriched).toBe(1);

      const enrichStatus = await call(
        runtime.url,
        "GET",
        `/v1/enrich/status?scope=${encodeURIComponent(SCOPE)}`,
      );
      expect(enrichStatus.status).toBe(200);
      const counts = enrichStatus.json.counts as Json;
      expect(counts.graphComplete).toBe(false);
      expect(Number(counts.unenrichedEvidence)).toBe(unenriched);
      expect(Number(counts.enrichedEvidence)).toBe(1);
      if (enrichStatus.json.postJobUnenrichedEvidence !== undefined) {
        expect(Number(enrichStatus.json.postJobUnenrichedEvidence)).toBe(unenriched);
      }
    },
    60_000,
  );
});

// ---------------------------------------------------------------------------
// J3 — durable vision status, phase isolation, authorization
// ---------------------------------------------------------------------------

describe("J3 — durable vision status after restart", () => {
  test(
    "an orphaned vision job is queryable by id and by scope as interrupted with truthful coverage",
    async () => {
      delete process.env.CORTEX_AUTO_ENRICH;
      const dbPath = join(tempDir("cortex-jco-vision-db-"), "cortex.db");
      let signalBlocked!: () => void;
      const blockedStarted = new Promise<void>((resolve) => {
        signalBlocked = resolve;
      });
      // Never resolves: the old boot is crashed mid-caption.
      const never = new Promise<void>(() => undefined);
      const vision = fakeVisionClient({
        blockCall: 1,
        gate: never,
        onBefore(call) {
          if (call === 1) signalBlocked();
        },
      });
      const llm = mockCompilerLlm();
      const first = await startServer({
        dbPath,
        compilerLlm: llm.client,
        visionClient: vision.client,
      });
      const parentId = await seedEvidence(first, SEED_TEXT, "repo://jco/vision-crash.md");
      registerPendingImage(first, parentId, "repo://jco/vision-crash.md", "f".repeat(64));

      const started = await call(first.url, "POST", "/v1/vision", {
        scopeId: SCOPE,
        concurrency: 1,
      });
      expect(started.status).toBe(202);
      const visionJobId = String(started.json.jobId);
      await blockedStarted;

      // The durable twin names the run enrich/vision while running.
      const liveRow = daemonEnrichRows(first.engine).find((row) => row.id === visionJobId);
      expect(liveRow?.kind).toBe("enrich");
      expect(liveRow?.phase).toBe("vision");
      expect(liveRow?.status).toBe("running");

      // Crash: close the old daemon without settling the in-memory job.
      await stopRuntime(first);

      const second = await startServer({
        dbPath,
        compilerLlm: llm.client,
        visionClient: fakeVisionClient().client,
      });

      // Control: startup recovery really did mark the previous boot's vision
      // row interrupted in the durable ledger.
      const durableJob = await call(
        second.url,
        "GET",
        `/v1/jobs/${encodeURIComponent(visionJobId)}`,
      );
      expect(durableJob.status).toBe(200);
      expect((durableJob.json.job as Json).status).toBe("interrupted");

      const byId = await call(
        second.url,
        "GET",
        `/v1/vision/status?jobId=${encodeURIComponent(visionJobId)}`,
      );
      expect(byId.status).toBe(200);
      expect(byId.json.status).toBe("interrupted");
      expect(byId.json.durable).toBe(true);
      expect(byId.json.jobId).toBe(visionJobId);
      expect(byId.json.scopeId).toBe(SCOPE);
      const coverage = byId.json.visionCoverage as Json;
      expect(coverage).toBeTruthy();
      expect(Number(coverage.imagesTotal)).toBe(1);
      expect(Number(coverage.imagesPending)).toBe(1);
      expect(Number(coverage.imagesCaptioned)).toBe(0);
      expect(Number(coverage.imagesFailed)).toBe(0);
      expect(coverage.visionComplete).toBe(false);

      const byScope = await call(
        second.url,
        "GET",
        `/v1/vision/status?scope=${encodeURIComponent(SCOPE)}`,
      );
      expect(byScope.status).toBe(200);
      expect(byScope.json.status).toBe("interrupted");
      expect(byScope.json.durable).toBe(true);
      expect(byScope.json.jobId).toBe(visionJobId);
      expect(byScope.json.visionCoverage as Json).toMatchObject({
        imagesPending: 1,
        imagesCaptioned: 0,
      });
    },
    60_000,
  );

  test(
    "phase isolation: durable enrich status returns the enrich job and vision status returns the later vision job",
    async () => {
      delete process.env.CORTEX_AUTO_ENRICH;
      const dbPath = join(tempDir("cortex-jco-phase-db-"), "cortex.db");
      const llm = mockCompilerLlm();
      const first = await startServer({
        dbPath,
        compilerLlm: llm.client,
        visionClient: fakeVisionClient().client,
      });
      const parentId = await seedEvidence(first, SEED_TEXT, "repo://jco/phase.md");
      registerPendingImage(first, parentId, "repo://jco/phase.md", "1".repeat(64));

      const enrichStart = await call(first.url, "POST", "/v1/enrich", {
        scope: SCOPE,
        concurrency: 1,
      });
      expect(enrichStart.status).toBe(202);
      const enrichJobId = String(enrichStart.json.jobId);
      expect((await waitForEnrichJob(first.url, enrichJobId)).status).toBe("completed");

      await sleep(10);
      const visionStart = await call(first.url, "POST", "/v1/vision", {
        scopeId: SCOPE,
        concurrency: 1,
      });
      expect(visionStart.status).toBe(202);
      const visionJobId = String(visionStart.json.jobId);
      expect((await waitForVisionJob(first.url, visionJobId)).status).toBe("completed");
      expect(visionJobId).not.toBe(enrichJobId);

      await stopRuntime(first);

      const second = await startServer({
        dbPath,
        compilerLlm: llm.client,
        visionClient: fakeVisionClient().client,
      });

      // Enrich status must NOT be shadowed by the newer vision row of the same
      // `enrich` ledger kind.
      const enrichByScope = await call(
        second.url,
        "GET",
        `/v1/enrich/status?scope=${encodeURIComponent(SCOPE)}`,
      );
      expect(enrichByScope.status).toBe(200);
      expect(enrichByScope.json.jobId).toBe(enrichJobId);
      expect(enrichByScope.json.durable).toBe(true);
      expect(enrichByScope.json.status).toBe("completed");

      // Vision status returns the vision job by scope and by explicit id.
      const visionByScope = await call(
        second.url,
        "GET",
        `/v1/vision/status?scope=${encodeURIComponent(SCOPE)}`,
      );
      expect(visionByScope.status).toBe(200);
      expect(visionByScope.json.jobId).toBe(visionJobId);
      expect(visionByScope.json.status).toBe("completed");
      expect(visionByScope.json.durable).toBe(true);

      const visionById = await call(
        second.url,
        "GET",
        `/v1/vision/status?jobId=${encodeURIComponent(visionJobId)}`,
      );
      expect(visionById.status).toBe(200);
      expect(visionById.json.jobId).toBe(visionJobId);
      expect(visionById.json.durable).toBe(true);

      // Explicit ids are filtered by phase in both directions.
      const enrichWithVisionId = await call(
        second.url,
        "GET",
        `/v1/enrich/status?jobId=${encodeURIComponent(visionJobId)}`,
      );
      expect(enrichWithVisionId.status).toBe(404);
      const visionWithEnrichId = await call(
        second.url,
        "GET",
        `/v1/vision/status?jobId=${encodeURIComponent(enrichJobId)}`,
      );
      expect(visionWithEnrichId.status).not.toBe(200);
      expect(visionWithEnrichId.json.jobId).not.toBe(enrichJobId);
    },
    60_000,
  );

  test(
    "a scoped API key outside the durable vision job's scope gets 403 scope_forbidden",
    async () => {
      delete process.env.CORTEX_AUTO_ENRICH;
      const dbPath = join(tempDir("cortex-jco-vision-auth-db-"), "cortex.db");
      const seedEngine = new CortexEngine({ dbPath });
      engines.push(seedEngine);
      const previous = new DaemonJobStore(seedEngine.db, { owner: "previous-boot", pid: 111 });
      previous.create({
        id: "vision_orphan_auth",
        kind: "enrich",
        scopeId: SCOPE,
        status: "running",
        phase: "vision",
        request: { vision: true, model: "oracle-vision", concurrency: 1 },
        startedAt: Date.now(),
      });
      seedEngine.close();
      engines.splice(engines.indexOf(seedEngine), 1);

      const runtime = await startServer({
        dbPath,
        compilerLlm: mockCompilerLlm().client,
        visionClient: fakeVisionClient().client,
      });

      const open = await call(runtime.url, "GET", "/v1/vision/status?jobId=vision_orphan_auth");
      expect(open.status).toBe(200);
      expect(open.json.status).toBe("interrupted");
      expect(open.json.durable).toBe(true);

      const foreign = new ApiKeyStore(runtime.engine.db).create({
        name: "vision-foreign-reader",
        role: "read",
        scopes: ["scope:jco-foreign"],
      });
      const denied = await call(
        runtime.url,
        "GET",
        "/v1/vision/status?jobId=vision_orphan_auth",
        undefined,
        { "x-api-key": foreign.key },
      );
      expect(denied.status).toBe(403);
      expect(denied.json.code).toBe("scope_forbidden");

      const own = new ApiKeyStore(runtime.engine.db).create({
        name: "vision-own-reader",
        role: "read",
        scopes: [SCOPE],
      });
      const allowed = await call(
        runtime.url,
        "GET",
        "/v1/vision/status?jobId=vision_orphan_auth",
        undefined,
        { "x-api-key": own.key },
      );
      expect(allowed.status).toBe(200);
      expect(allowed.json.status).toBe("interrupted");
    },
    60_000,
  );
});

// ---------------------------------------------------------------------------
// J3 — durable phase timings
// ---------------------------------------------------------------------------

describe("J3 — durable phase timings", () => {
  test(
    "live and post-restart durable enrich status preserve phaseWallMs, phaseCalls and community digest counters",
    async () => {
      delete process.env.CORTEX_AUTO_ENRICH;
      const dbPath = join(tempDir("cortex-jco-timing-db-"), "cortex.db");
      const llm = mockCompilerLlm();
      const first = await startServer({ dbPath, compilerLlm: llm.client });
      await seedEvidence(
        first,
        "Timingprobe enrichment baseline prose about Frankfurt failover, replication and durable checkpoints across three regions.",
        "repo://jco/timing.md",
      );

      const started = await call(first.url, "POST", "/v1/enrich", {
        scope: SCOPE,
        concurrency: 1,
      });
      expect(started.status).toBe(202);
      const jobId = String(started.json.jobId);
      const settled = await waitForEnrichJob(first.url, jobId);
      expect(settled.status).toBe("completed");

      const live = await call(first.url, "GET", `/v1/enrich/status?jobId=${encodeURIComponent(jobId)}`);
      expect(live.status).toBe(200);
      expect(live.json.status).toBe("completed");
      const liveProgress = live.json.progress as Json | null;
      assertPhaseTimings(liveProgress ?? undefined, "live progress");
      if (live.json.phaseWallMs !== undefined) assertPhaseTimings(live.json, "live top-level");

      await stopRuntime(first);

      const second = await startServer({
        dbPath,
        compilerLlm: llm.client,
      });
      const durable = await call(
        second.url,
        "GET",
        `/v1/enrich/status?jobId=${encodeURIComponent(jobId)}`,
      );
      expect(durable.status).toBe(200);
      expect(durable.json.status).toBe("completed");
      expect(durable.json.durable).toBe(true);
      const durableProgress = durable.json.progress as Json | null;
      assertPhaseTimings(durableProgress ?? undefined, "durable progress");

      // Values are preserved, not reseeded with zeros/defaults.
      const liveWall = (liveProgress ?? {}).phaseWallMs as Json;
      const durableWall = (durableProgress ?? {}).phaseWallMs as Json;
      for (const key of ["extract", "consolidate", "communities"]) {
        expect(Number(durableWall[key])).toBe(Number(liveWall[key]));
      }
      const liveCalls = (liveProgress ?? {}).phaseCalls as Json;
      const durableCalls = (durableProgress ?? {}).phaseCalls as Json;
      expect(durableCalls).toEqual(liveCalls);
      expect(Number((durableProgress ?? {}).communitySummariesReused)).toBe(
        Number((liveProgress ?? {}).communitySummariesReused),
      );
      expect(Number((durableProgress ?? {}).communitySummariesGenerated)).toBe(
        Number((liveProgress ?? {}).communitySummariesGenerated),
      );
    },
    60_000,
  );
});
