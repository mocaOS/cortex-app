/**
 * Wave 33 Slice 33C — wire-level `AbortSignal` cancellation, opt-in lazy
 * Tier D (`lazyEnrichOnEscalation`) and the live-corpus hot-path caches.
 *
 * Everything here runs against a real `createCortexHttpServer` plus a hermetic
 * loopback `node:http` model endpoint on `127.0.0.1:0`. No env variable, no
 * external network, no model download. The invariants pinned here are exactly
 * Doc 18 §1.3:
 *
 *  1. `POST /v1/enrich/abort` aborts the daemon-scoped controller *first*, so
 *     the in-flight LLM socket is torn down (mock active-connection count drops
 *     to zero) instead of awaited: the abort answers `status: "aborted"` in
 *     ≤ 250 ms, the job reports `lastStatus: "aborted"` plus the batch index
 *     reached, batches already committed stay committed with no double-counted
 *     usage, and a second enrich on the same scope starts and completes.
 *  2. The same proof for `POST /v1/reembed/abort` over a hanging `/embeddings`
 *     endpoint.
 *  3. Opt-in lazy Tier D is off by default (zero LLM calls), and when enabled
 *     it enqueues exactly one bounded background run for the escalated top-K
 *     unenriched documents, dedupes per `(scope, document)` for an hour,
 *     counts failures once without retrying, and leaves the recall response
 *     byte-identical to the lazy-off run.
 *  4. `GET /v1/graph/core` under a live enrich job never re-runs synchronous
 *     community detection.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { createServer as createNetServer, type AddressInfo, type Socket } from "node:net";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  ApiKeyStore,
  CortexEngine,
  DEFAULT_PRIVATE_SCOPE_ID,
  generateKeypair,
  HttpOpenAIEmbedder,
  type ApiKeyRole,
  type PrincipalKeypair,
  type QueryDecomposer,
} from "@mocaos/cortex-core";
import { OpenAICompatibleCompilerClient } from "@mocaos/cortex-worker";

import {
  createCortexHttpServer,
  type CortexHttpOptions,
  type CortexHttpServer,
} from "../src/index.ts";

type Json = Record<string, any>;

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const dirs: string[] = [];
const engines: CortexEngine[] = [];
const servers: CortexHttpServer[] = [];
const mocks: WireMockServer[] = [];

afterEach(async () => {
  for (const mock of mocks.splice(0)) await mock.close().catch(() => undefined);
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

function tempDir(prefix = "cortex-wave33-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

async function startServer(
  options: CortexHttpOptions = {},
  engineOptions: ConstructorParameters<typeof CortexEngine>[0] = {},
): Promise<Runtime> {
  const engine = new CortexEngine(engineOptions);
  engines.push(engine);
  const signer = generateKeypair("human:wave33-wire-test", "human");
  engine.registerPrincipal(signer);
  const server = createCortexHttpServer(engine, signer, {
    port: 0,
    host: "127.0.0.1",
    defaultScopeId: DEFAULT_PRIVATE_SCOPE_ID,
    dataDir: tempDir(),
    ...options,
  });
  servers.push(server);
  const info = await server.listen(0, "127.0.0.1");
  return { engine, server, url: info.url, signer };
}

async function call(
  url: string,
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
  const response = await fetch(`${url}${path}`, init);
  const text = await response.text();
  return {
    status: response.status,
    json: text.trim().length > 0 ? (JSON.parse(text) as Json) : {},
  };
}

async function waitFor(
  condition: () => boolean,
  label: string,
  timeoutMs = 5_000,
): Promise<number> {
  const startedAt = Date.now();
  const deadline = startedAt + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  return Date.now() - startedAt;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

interface Runtime {
  engine: CortexEngine;
  server: CortexHttpServer;
  url: string;
  signer: PrincipalKeypair;
}

function newScope(engine: CortexEngine, signer: PrincipalKeypair, scopeId: string): string {
  engine.createScope({ id: scopeId, name: scopeId.replace(/^scope:/u, "") }, signer);
  return scopeId;
}

// ---------------------------------------------------------------------------
// Hermetic loopback model endpoint
// ---------------------------------------------------------------------------

interface WireMockServer {
  /** `http://127.0.0.1:<port>` */
  url: string;
  port: number;
  /** Requests currently in flight (answered ones already dropped). */
  active: () => number;
  /** Total requests the endpoint accepted. */
  requests: () => number;
  /** Request bodies in arrival order (parsed JSON). */
  bodies: () => unknown[];
  close: () => Promise<void>;
}

/** Minimal HTTP/1.1 reply on a raw socket (JSON body, keep-alive friendly). */
function writeJson(socket: Socket, payload: unknown): void {
  const text = JSON.stringify(payload);
  socket.write(
    `HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: ${Buffer.byteLength(
      text,
    )}\r\nconnection: keep-alive\r\n\r\n${text}`,
  );
}

/** A responder calls `reply` to answer; returning unanswered leaves it hanging. */
type WireResponder = (index: number, body: unknown, reply: (payload: unknown) => void) => void;

/**
 * A real loopback HTTP endpoint whose reply policy is the caller's.
 *
 * It is built on `node:net` rather than `node:http` on purpose: the whole point
 * of this fixture is to observe the **TCP** lifecycle. Bun's `node:http` server
 * never surfaces a peer FIN on `req.socket`/`res` (it keeps the
 * `ServerResponse` object alive), so a "connection dropped" assertion on it
 * would count promises rather than wires. A raw socket sees `end`/`close` the
 * instant the daemon destroys the connection — that is the Doc 18 §1.3 proof.
 */
async function startWireMock(respond: WireResponder): Promise<WireMockServer> {
  let active = 0;
  let requests = 0;
  const bodies: unknown[] = [];
  const sockets = new Set<Socket>();
  const server = createNetServer((socket) => {
    sockets.add(socket);
    let buffer = Buffer.alloc(0);
    /** Releases of every accepted-but-unanswered request on this socket. */
    const inFlight = new Set<() => void>();
    const dropAll = (): void => {
      for (const release of [...inFlight]) release();
    };
    socket.on("error", () => undefined);
    socket.on("end", dropAll);
    socket.on("close", () => {
      sockets.delete(socket);
      dropAll();
    });
    socket.on("data", (chunk) => {
      buffer = Buffer.concat([buffer, chunk as Buffer]);
      for (;;) {
        const headerEnd = buffer.indexOf("\r\n\r\n");
        if (headerEnd < 0) return;
        const head = buffer.subarray(0, headerEnd).toString("utf8");
        const lengthMatch = /content-length:\s*(\d+)/iu.exec(head);
        const length = lengthMatch?.[1] ? Number(lengthMatch[1]) : 0;
        const total = headerEnd + 4 + length;
        if (buffer.length < total) return;
        const rawBody = buffer.subarray(headerEnd + 4, total).toString("utf8");
        buffer = buffer.subarray(total);
        const index = requests;
        requests += 1;
        let body: unknown;
        try {
          body = rawBody.length > 0 ? JSON.parse(rawBody) : undefined;
        } catch {
          body = undefined;
        }
        bodies.push(body);
        active += 1;
        let released = false;
        const release = (): void => {
          if (released) return;
          released = true;
          inFlight.delete(release);
          active -= 1;
        };
        inFlight.add(release);
        respond(index, body, (payload) => {
          writeJson(socket, payload);
          release();
        });
        // A responder that returned without replying keeps the request in
        // flight until the peer closes the connection.
        if (socket.destroyed) release();
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address() as AddressInfo;
  const mock: WireMockServer = {
    url: `http://127.0.0.1:${address.port}`,
    port: address.port,
    active: () => active,
    requests: () => requests,
    bodies: () => [...bodies],
    close: async () => {
      for (const socket of sockets) socket.destroy();
      sockets.clear();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
  mocks.push(mock);
  return mock;
}

const EXTRACTION_REPLY = {
  entities: [
    {
      name: "Apollo Guidance Computer",
      type: "system",
      description: "The Apollo Guidance Computer ran at 2.048 MHz.",
      chunks: [0],
      aliases: [],
    },
  ],
  relations: [],
  claims: [],
};

function chatCompletion(content: string, usage = { prompt_tokens: 11, completion_tokens: 5 }): Json {
  return { choices: [{ message: { content } }], usage };
}

// ---------------------------------------------------------------------------
// 1. Wire-level abort proof — POST /v1/enrich/abort
// ---------------------------------------------------------------------------

describe("wave33 wire-level enrich abort", () => {
  test("aborting a hanging extraction tears the socket down, keeps committed batches and releases the lock", async () => {
    let respondAll = false;
    const mock = await startWireMock((index, _body, reply) => {
      // The first batch really answers (and therefore commits); every later
      // request is accepted and never answered.
      if (!respondAll && index > 0) return;
      reply(chatCompletion(JSON.stringify(EXTRACTION_REPLY)));
    });
    const llm = new OpenAICompatibleCompilerClient({
      baseUrl: `${mock.url}/v1`,
      model: "wire-mock-enrich",
      endpointLabel: "test:wire-mock-enrich",
      timeoutMs: 60_000,
    });
    const runtime = await startServer({ compilerLlm: llm });
    const scopeId = newScope(runtime.engine, runtime.signer, "scope:w33-wire-enrich");
    await runtime.engine.recordEvidence(
      {
        scopeId,
        content:
          "The Apollo guidance computer ran at 2.048 MHz and used 36K words of rope-core memory during the 1969 lunar landing.",
        sourceUri: "upload://w33-wire/first.md",
      },
      runtime.signer,
    );
    await runtime.engine.recordEvidence(
      {
        scopeId,
        content:
          "The Saturn V first stage burned RP-1 and liquid oxygen for 168 seconds before staging over the Atlantic.",
        sourceUri: "upload://w33-wire/second.md",
      },
      runtime.signer,
    );

    const rejections: unknown[] = [];
    const onRejection = (reason: unknown): void => {
      rejections.push(reason);
    };
    process.on("unhandledRejection", onRejection);
    try {
      // `chunksPerCall: 1` + `concurrency: 1` makes batch 1/2 deterministic:
      // batch 1 commits, batch 2 is the batch that hangs on the wire.
      const started = await call(runtime.url, "POST", "/v1/enrich", {
        scope: scopeId,
        concurrency: 1,
        chunksPerCall: 1,
      });
      expect(started.status).toBe(202);
      const jobId = started.json["jobId"] as string;

      // The hanging batch is genuinely on the wire before the abort lands.
      await waitFor(() => mock.active() >= 1, "hanging LLM request on the mock");
      expect(mock.requests()).toBeGreaterThanOrEqual(2);

      const abortStartedAt = Date.now();
      const aborted = await call(runtime.url, "POST", "/v1/enrich/abort", { scope: scopeId });
      const abortMs = Date.now() - abortStartedAt;

      expect(aborted.status).toBe(200);
      expect(aborted.json["aborted"]).toBe(true);
      // Doc 18 §1.3: the abort route answers `{ status: "aborted" }`.
      expect(aborted.json["status"]).toBe("aborted");
      expect(abortMs).toBeLessThanOrEqual(250);
      expect(aborted.json["job"]["jobId"]).toBe(jobId);
      expect(aborted.json["job"]["lastStatus"]).toBe("aborted");
      // The batch index reached is reported, never invented.
      expect(Number(aborted.json["job"]["batchIndexReached"] ?? 0)).toBeGreaterThanOrEqual(1);

      // The socket really went away — not merely the promise.
      await waitFor(() => mock.active() === 0, "LLM socket teardown", 250);
      expect(mock.active()).toBe(0);

      // Already-committed batches stay committed (evidence-first, no rollback);
      // exactly one extraction batch was stamped, the cancelled one was not.
      const status = await call(runtime.url, "GET", `/v1/enrich/status?scope=${scopeId}`);
      expect(status.status).toBe(200);
      expect(status.json["status"]).toBe("cancelled");
      expect(status.json["lastStatus"]).toBe("aborted");
      expect(status.json["job"]["lastStatus"]).toBe("aborted");
      const committed =
        runtime.engine.db
          .prepare("SELECT COUNT(*) AS n FROM enrichment_state WHERE scope_id = ?")
          .get<{ n: number }>(scopeId)?.n ?? 0;
      expect(committed).toBe(1);

      // Usage is counted once for the batch that answered, and the aborted
      // batch contributes nothing (no double-count, no partial booking).
      const progress = status.json["progress"] as Json;
      expect(progress?.["inputTokens"]).toBe(11);
      expect(progress?.["outputTokens"]).toBe(5);
      expect(progress?.["failedChunks"]).toBe(0);

      // A second enrich on the same scope starts immediately — and, once the
      // endpoint answers again, completes cleanly.
      respondAll = true;
      const second = await call(runtime.url, "POST", "/v1/enrich", {
        scope: scopeId,
        concurrency: 1,
        chunksPerCall: 1,
      });
      expect(second.status).toBe(202);
      expect(second.json["alreadyRunning"]).toBeUndefined();
      expect(second.json["jobId"]).not.toBe(jobId);

      const completed = await (async (): Promise<Json> => {
        const secondJobId = String(second.json["jobId"]);
        const deadline = Date.now() + 10_000;
        for (;;) {
          const poll = await call(
            runtime.url,
            "GET",
            `/v1/enrich/status?jobId=${encodeURIComponent(secondJobId)}`,
          );
          if (poll.json["status"] === "completed") return poll.json;
          if (Date.now() > deadline) {
            throw new Error(`second enrich did not complete: ${JSON.stringify(poll.json)}`);
          }
          await sleep(10);
        }
      })();
      expect(completed["lastStatus"]).toBe("completed");
      expect(completed["progress"]?.["failedChunks"]).toBe(0);

      // No promise from the aborted run surfaced as an unhandled rejection.
      await sleep(20);
      expect(rejections).toEqual([]);
    } finally {
      process.off("unhandledRejection", onRejection);
    }
  }, 30_000);
});

// ---------------------------------------------------------------------------
// 2. Wire-level abort proof — POST /v1/reembed/abort
// ---------------------------------------------------------------------------

describe("wave33 wire-level reembed abort", () => {
  test("aborting a hanging embedding batch tears the socket down and releases the lock", async () => {
    let hang = false;
    const embedding = Array.from({ length: 8 }, (_, index) => (index === 0 ? 1 : 0));
    const mock = await startWireMock((_index, body, reply) => {
      if (hang) return;
      const input = (body as { input?: unknown } | undefined)?.input;
      const texts = Array.isArray(input) ? input : [input];
      reply({
        model: "wire-mock-embed",
        data: texts.map((_text, index) => ({ index, embedding })),
      });
    });
    // Seed through a real loopback embedder (the daemon's own transport), then
    // flip the endpoint to "accept and never answer" for the backfill.
    const embedder = new HttpOpenAIEmbedder({
      baseUrl: `${mock.url}/v1`,
      model: "wire-mock-embed",
      dim: 8,
      timeoutMs: 60_000,
    });
    const runtime = await startServer({}, { embedder });
    const scopeId = newScope(runtime.engine, runtime.signer, "scope:w33-wire-reembed");
    await runtime.engine.recordEvidence(
      {
        scopeId,
        content: "The Saturn V first stage burned RP-1 and liquid oxygen for 168 seconds.",
        sourceUri: "upload://w33-wire-reembed/one.md",
      },
      runtime.signer,
    );
    hang = true;

    const started = await call(runtime.url, "POST", "/v1/reembed", {
      scope: scopeId,
      force: true,
    });
    expect(started.status).toBe(202);
    const jobId = started.json["jobId"] as string;

    await waitFor(() => mock.active() >= 1, "hanging embeddings request on the mock");

    const abortStartedAt = Date.now();
    const aborted = await call(runtime.url, "POST", "/v1/reembed/abort", { jobId });
    const abortMs = Date.now() - abortStartedAt;
    expect(aborted.status).toBe(200);
    expect(aborted.json["aborted"]).toBe(true);
    expect(aborted.json["status"]).toBe("aborted");
    expect(abortMs).toBeLessThanOrEqual(250);
    expect(aborted.json["job"]["lastStatus"]).toBe("aborted");

    await waitFor(() => mock.active() === 0, "embeddings socket teardown", 250);
    expect(mock.active()).toBe(0);

    // Idempotent repeat, and the lock was released immediately.
    const again = await call(runtime.url, "POST", "/v1/reembed/abort", { jobId });
    expect(again.json["aborted"]).toBe(false);

    hang = false;
    const second = await call(runtime.url, "POST", "/v1/reembed", { scope: scopeId });
    expect(second.status).toBe(202);
    expect(second.json["alreadyRunning"]).toBeUndefined();
    expect(second.json["jobId"]).not.toBe(jobId);
    await call(runtime.url, "POST", "/v1/reembed/abort", { jobId: String(second.json["jobId"]) });
  }, 30_000);
});

// ---------------------------------------------------------------------------
// 3. Opt-in lazy Tier D
// ---------------------------------------------------------------------------

/** Minimal zero-oracle decomposer: enough to activate the confidence router. */
function emptyDecomposer(): QueryDecomposer {
  return {
    id: "test:empty-decomposer",
    async decompose() {
      return [];
    },
    async expand() {
      return { subQueries: [], synonyms: [] };
    },
    async followUp() {
      return [];
    },
  };
}

const LAZY_DOC_ONE =
  "The Museum of Crypto Art was founded in 2020 by Colborn Bell as a virtual institution in New York. " +
  "The browser-based gallery curates digital artwork and themed exhibitions for a global audience.";
const LAZY_DOC_TWO =
  "Colborn Bell founded the Museum of Crypto Art in 2020, and the permanent collection focuses on " +
  "crypto art history. MOCA publishes interviews, essays and collector guides every season.";

async function seedLazyCorpus(runtime: Runtime, scopeId: string): Promise<void> {
  await runtime.engine.recordEvidence(
    { scopeId, content: LAZY_DOC_ONE, sourceUri: "upload://w33-lazy/one.md" },
    runtime.signer,
  );
  await runtime.engine.recordEvidence(
    { scopeId, content: LAZY_DOC_TWO, sourceUri: "upload://w33-lazy/two.md" },
    runtime.signer,
  );
}

/** `routerTau > 1` forces the zero-oracle router past every confidence score. */
const ESCALATING_RECALL = {
  query: "What does the Museum of Crypto Art collection cover across these documents?",
  k: 6,
  useDecomposer: true,
  routerTau: 1.01,
  maxTokens: 8_000,
};

function recallSignature(response: Json): string {
  const items = (response["items"] ?? []) as Json[];
  return JSON.stringify(
    items.map((item) => ({
      id: item["id"],
      type: item["type"],
      score: item["score"],
      sourceUri: item["sourceUri"] ?? null,
    })),
  );
}

function isEscalated(response: Json): boolean {
  return response["stats"]?.["router"]?.["route"] === "escalated";
}

describe("wave33 opt-in lazy Tier D", () => {
  test("off by default: an escalated recall triggers zero enrich calls", async () => {
    let enrichCalls = 0;
    const runtime = await startServer(
      {
        compilerLlm: {
          model: "lazy-mock-off",
          endpointLabel: "test:lazy-mock-off",
          async completeJson() {
            enrichCalls += 1;
            return {
              json: EXTRACTION_REPLY,
              usage: { inputTokens: 3, outputTokens: 1 },
            };
          },
        },
      },
      { queryDecomposer: emptyDecomposer() },
    );
    const scopeId = newScope(runtime.engine, runtime.signer, "scope:w33-lazy-off");
    await seedLazyCorpus(runtime, scopeId);

    const health = await call(runtime.url, "GET", "/health");
    expect(health.json["capabilities"]["lazyEnrich"]).toEqual({ enabled: false, queued: 0 });

    const recalled = await call(runtime.url, "POST", "/v1/recall", {
      scope: scopeId,
      ...ESCALATING_RECALL,
    });
    expect(recalled.status).toBe(200);
    expect(isEscalated(recalled.json)).toBe(true);
    expect((recalled.json["items"] as Json[]).length).toBeGreaterThan(0);
    expect(recalled.json["lazyEnrichOnEscalation"]).toBeUndefined();

    await sleep(200);
    expect(enrichCalls).toBe(0);

    const counts =
      runtime.engine.db
        .prepare("SELECT COUNT(*) AS n FROM enrichment_state WHERE scope_id = ?")
        .get<{ n: number }>(scopeId)?.n ?? 0;
    expect(counts).toBe(0);
  }, 30_000);

  test("enabled: one bounded background run per top-K set, byte-identical recall, deduped for an hour", async () => {
    let enrichCalls = 0;
    const enrichBodies: Json[] = [];
    const llm = {
      model: "lazy-mock-on",
      endpointLabel: "test:lazy-mock-on",
      async completeJson(systemPrompt: string, userPrompt: string) {
        enrichCalls += 1;
        enrichBodies.push({ systemPrompt, userPrompt });
        return { json: EXTRACTION_REPLY, usage: { inputTokens: 7, outputTokens: 2 } };
      },
    };

    // Same corpus, lazy off: the reference response.
    const off = await startServer({ compilerLlm: llm }, { queryDecomposer: emptyDecomposer() });
    // Same scope id in two independent databases: evidence ids (and therefore
    // the recall items) are then directly comparable byte for byte.
    const offScope = newScope(off.engine, off.signer, "scope:w33-lazy-bytes");
    await seedLazyCorpus(off, offScope);
    const reference = await call(off.url, "POST", "/v1/recall", {
      scope: offScope,
      ...ESCALATING_RECALL,
    });
    expect(isEscalated(reference.json)).toBe(true);
    const referenceItems = recallSignature(reference.json);
    expect(referenceItems.length).toBeGreaterThan(2);

    // Same corpus, lazy on.
    const on = await startServer(
      { compilerLlm: llm, lazyEnrichOnEscalation: true },
      { queryDecomposer: emptyDecomposer() },
    );
    const scopeId = newScope(on.engine, on.signer, "scope:w33-lazy-bytes");
    await seedLazyCorpus(on, scopeId);

    const enabled = await call(on.url, "POST", "/v1/recall", {
      scope: scopeId,
      ...ESCALATING_RECALL,
    });
    expect(enabled.status).toBe(200);
    expect(isEscalated(enabled.json)).toBe(true);
    // Non-blocking: the answer is already final, and identical to the off run.
    expect(recallSignature(enabled.json)).toBe(referenceItems);

    // Exactly one background run was queued and the candidates were enriched.
    await waitFor(() => enrichCalls >= 1, "background lazy enrichment", 5_000);
    const enriched =
      on.engine.db
        .prepare("SELECT COUNT(*) AS n FROM enrichment_state WHERE scope_id = ?")
        .get<{ n: number }>(scopeId)?.n ?? 0;
    expect(enriched).toBeGreaterThanOrEqual(1);
    const firstStatus = await call(on.url, "GET", `/v1/enrich/status?scope=${scopeId}`);
    expect(firstStatus.status).toBe(200);
    const firstLazy = firstStatus.json["lazy"] as Json;
    expect(firstLazy["enabled"]).toBe(true);
    expect(Number(firstLazy["lazyEnqueued"])).toBeGreaterThanOrEqual(1);
    expect(Number(firstStatus.json["lazyEnqueued"])).toBe(Number(firstLazy["lazyEnqueued"]));
    expect(firstLazy["lazyFailed"]).toBe(0);
    const callsAfterFirst = enrichCalls;

    // The same escalated query inside the hour: no second run, one skip per
    // already-queued document (dedupe proof).
    const repeated = await call(on.url, "POST", "/v1/recall", {
      scope: scopeId,
      ...ESCALATING_RECALL,
    });
    expect(repeated.status).toBe(200);
    expect(isEscalated(repeated.json)).toBe(true);
    await sleep(150);
    const secondStatus = await call(on.url, "GET", `/v1/enrich/status?scope=${scopeId}`);
    const secondLazy = secondStatus.json["lazy"] as Json;
    expect(Number(secondLazy["lazyEnqueued"])).toBe(Number(firstLazy["lazyEnqueued"]));
    expect(Number(secondLazy["lazySkipped"])).toBeGreaterThan(Number(firstLazy["lazySkipped"]));
    expect(enrichCalls).toBe(callsAfterFirst);

    // The three lights are untouched by the lazy capability.
    const healthOn = await call(on.url, "GET", "/health");
    const healthOff = await call(off.url, "GET", "/health");
    const capsOn = healthOn.json["capabilities"] as Json;
    const capsOff = healthOff.json["capabilities"] as Json;
    expect(capsOn["lazyEnrich"]["enabled"]).toBe(true);
    expect(typeof capsOn["lazyEnrich"]["queued"]).toBe("number");
    expect(capsOn["tier"]).toBe(capsOff["tier"]);
    expect(capsOn["tierLabel"]).toBe(capsOff["tierLabel"]);
    expect(capsOn["reranker"]).toEqual(capsOff["reranker"]);
    expect(capsOn["embeddings"]).toEqual(capsOff["embeddings"]);
    expect(capsOn["llmIngestion"]).toEqual(capsOff["llmIngestion"]);

    // The per-request flag enables lazy mode on a daemon that has it off.
    const perRequest = await call(off.url, "POST", "/v1/recall", {
      scope: offScope,
      ...ESCALATING_RECALL,
      lazyEnrichOnEscalation: true,
    });
    expect(recallSignature(perRequest.json)).toBe(referenceItems);
    await waitFor(() => enrichCalls > callsAfterFirst, "per-request lazy enqueue");

    // A future query after the TTL proves the window rather than a blacklist:
    // the failing endpoint below keeps the documents unenriched, so only the
    // dedupe window can hold a second run back.
    let clock = Date.now();
    let failingCalls = 0;
    const failing = await startServer(
      {
        compilerLlm: {
          model: "lazy-mock-failing",
          endpointLabel: "test:lazy-mock-failing",
          async completeJson() {
            failingCalls += 1;
            throw new Error("lazy mock endpoint is down");
          },
        },
        lazyEnrichOnEscalation: true,
        now: () => clock,
      },
      { queryDecomposer: emptyDecomposer() },
    );
    const failingScope = newScope(failing.engine, failing.signer, "scope:w33-lazy-failing");
    await seedLazyCorpus(failing, failingScope);

    const failRun = await call(failing.url, "POST", "/v1/recall", {
      scope: failingScope,
      ...ESCALATING_RECALL,
    });
    expect(failRun.status).toBe(200);
    expect(isEscalated(failRun.json)).toBe(true);
    await waitFor(() => failingCalls >= 1, "failing lazy run", 5_000);
    await sleep(150);
    const failedStatus = await call(failing.url, "GET", `/v1/enrich/status?scope=${failingScope}`);
    const failedLazy = failedStatus.json["lazy"] as Json;
    expect(Number(failedLazy["lazyFailed"])).toBe(1);
    const failedCallsAfterOneRun = failingCalls;

    // Never retried in a loop: the count stays put.
    await sleep(200);
    expect(failingCalls).toBe(failedCallsAfterOneRun);

    // Inside the hour: skipped, no new attempt.
    await call(failing.url, "POST", "/v1/recall", {
      scope: failingScope,
      ...ESCALATING_RECALL,
    });
    await sleep(150);
    const skippedStatus = await call(failing.url, "GET", `/v1/enrich/status?scope=${failingScope}`);
    const skippedLazy = skippedStatus.json["lazy"] as Json;
    expect(Number(skippedLazy["lazyEnqueued"])).toBe(Number(failedLazy["lazyEnqueued"]));
    expect(Number(skippedLazy["lazySkipped"])).toBeGreaterThan(Number(failedLazy["lazySkipped"]));
    expect(failingCalls).toBe(failedCallsAfterOneRun);

    // Past the TTL: the same document is eligible again, exactly once.
    clock += 2 * 3_600_000;
    await call(failing.url, "POST", "/v1/recall", {
      scope: failingScope,
      ...ESCALATING_RECALL,
    });
    await waitFor(() => failingCalls > failedCallsAfterOneRun, "post-TTL lazy attempt", 5_000);
    const afterTtlStatus = await call(failing.url, "GET", `/v1/enrich/status?scope=${failingScope}`);
    const afterTtlLazy = afterTtlStatus.json["lazy"] as Json;
    expect(Number(afterTtlLazy["lazyEnqueued"])).toBeGreaterThan(
      Number(failedLazy["lazyEnqueued"]),
    );
    expect(Number(afterTtlLazy["lazyFailed"])).toBeGreaterThanOrEqual(2);
  }, 60_000);
});

// ---------------------------------------------------------------------------
// 4. Live-corpus hot path
// ---------------------------------------------------------------------------

describe("wave33 live-corpus hot paths", () => {
  test("GET /v1/graph/core never re-runs community detection while an enrich job is live", async () => {
    const mock = await startWireMock((_index, _body, _reply) => {
      // Accept and never answer: the enrich job stays `running`.
    });
    const llm = new OpenAICompatibleCompilerClient({
      baseUrl: `${mock.url}/v1`,
      model: "wire-mock-graph",
      endpointLabel: "test:wire-mock-graph",
      timeoutMs: 60_000,
    });
    const runtime = await startServer({ compilerLlm: llm });
    const scopeId = newScope(runtime.engine, runtime.signer, "scope:w33-graph-hot");
    await runtime.engine.recordEvidence(
      {
        scopeId,
        content:
          "Halden Works is headquartered in Trondheim and runs the Aurora reactor design lab there.",
        sourceUri: "upload://w33-graph/one.md",
      },
      runtime.signer,
    );

    // Spy: the memoized community partition is what used to cost 4.6 s.
    let communityDetectionCalls = 0;
    const engine = runtime.engine as unknown as {
      searchCommunities: (...args: unknown[]) => { totalCommunities: number };
    };
    const original = engine.searchCommunities.bind(runtime.engine);
    engine.searchCommunities = ((...args: unknown[]) => {
      communityDetectionCalls += 1;
      return original(...args);
    }) as typeof engine.searchCommunities;

    // A quiet, small scope keeps the exact existing call.
    const quiet = await call(runtime.url, "GET", `/v1/graph/core?scope=${scopeId}`);
    expect(quiet.status).toBe(200);
    expect(typeof quiet.json["communities"]).toBe("number");
    expect(communityDetectionCalls).toBe(1);

    const started = await call(runtime.url, "POST", "/v1/enrich", {
      scope: scopeId,
      concurrency: 1,
    });
    expect(started.status).toBe(202);
    await waitFor(() => mock.active() >= 1, "hanging enrich request");

    const hotStartedAt = Date.now();
    const hot = await call(runtime.url, "GET", `/v1/graph/core?scope=${scopeId}`);
    const hotMs = Date.now() - hotStartedAt;
    expect(hot.status).toBe(200);
    expect(typeof hot.json["communities"]).toBe("number");
    // No synchronous Louvain over the scope while the run is live.
    expect(communityDetectionCalls).toBe(1);
    expect(hotMs).toBeLessThan(1_000);

    await call(runtime.url, "POST", "/v1/enrich/abort", { scope: scopeId });
  }, 30_000);
});

// ---------------------------------------------------------------------------
// 5. Status-answer scope isolation + read-only lazy guard (review regressions)
// ---------------------------------------------------------------------------

function scopedKey(
  engine: CortexEngine,
  name: string,
  scopeId: string,
  role: ApiKeyRole,
): Record<string, string> {
  const created = new ApiKeyStore(engine.db).create({ name, role, scopes: [scopeId] });
  return { "x-api-key": created.key };
}

/**
 * Holds the macrotask that `maybeQueueLazyEnrich` uses to hand a queued batch to
 * the background pump, so a test can observe the lazy-only `/v1/enrich/status`
 * shape (counters, no job) before any run exists.
 */
function holdLazyQueuePumps(): { release: () => void; restore: () => void } {
  const realSetTimeout = globalThis.setTimeout;
  const held: Array<() => void> = [];
  globalThis.setTimeout = ((
    handler: ((...a: unknown[]) => void) | string,
    timeout?: number,
    ...args: unknown[]
  ): unknown => {
    const stack = new Error().stack ?? "";
    if (stack.includes("maybeQueueLazyEnrich")) {
      held.push(() => {
        if (typeof handler === "function") (handler as (...a: unknown[]) => void)(...args);
      });
      return 0;
    }
    return (realSetTimeout as (...a: unknown[]) => unknown)(handler, timeout, ...args);
  }) as typeof setTimeout;
  return {
    release: () => {
      for (const start of held.splice(0)) start();
    },
    restore: () => {
      globalThis.setTimeout = realSetTimeout;
    },
  };
}

describe("wave33 enrich status scope isolation", () => {
  test("an unknown jobId is a 404, another scope never sees lazy counters, and the lazy-only answer is schema-shaped", async () => {
    let enrichCalls = 0;
    const runtime = await startServer(
      {
        compilerLlm: {
          model: "status-isolation-mock",
          endpointLabel: "test:status-isolation-mock",
          async completeJson() {
            enrichCalls += 1;
            return { json: EXTRACTION_REPLY, usage: { inputTokens: 3, outputTokens: 1 } };
          },
        },
        lazyEnrichOnEscalation: true,
      },
      { queryDecomposer: emptyDecomposer() },
    );
    const lazyScope = newScope(runtime.engine, runtime.signer, "scope:w33-status-lazy");
    const quietScope = newScope(runtime.engine, runtime.signer, "scope:w33-status-quiet");
    await seedLazyCorpus(runtime, lazyScope);

    const held = holdLazyQueuePumps();
    let firstStatus: { status: number; json: Json };
    try {
      const recalled = await call(runtime.url, "POST", "/v1/recall", {
        scope: lazyScope,
        ...ESCALATING_RECALL,
      });
      expect(recalled.status).toBe(200);
      expect(isEscalated(recalled.json)).toBe(true);

      // The batch is queued but the pump has not run: no job exists yet.
      firstStatus = await call(runtime.url, "GET", `/v1/enrich/status?scope=${lazyScope}`);
    } finally {
      held.restore();
    }

    // Lazy-only answer: schema-valid `EnrichStatus`, scoped to THIS scope.
    expect(firstStatus.status).toBe(200);
    expect(firstStatus.json["success"]).toBe(true);
    expect(firstStatus.json["scopeId"]).toBe(lazyScope);
    expect(firstStatus.json["status"]).toBe("idle");
    expect(firstStatus.json["jobId"]).toBeNull();
    expect(firstStatus.json["job"]).toBeNull();
    expect(firstStatus.json["progress"]).toBeNull();
    expect(firstStatus.json["error"]).toBeNull();
    expect(typeof firstStatus.json["counts"]).toBe("object");
    expect(firstStatus.json["counts"]).not.toBeNull();
    expect(Number(firstStatus.json["lazyEnqueued"])).toBeGreaterThanOrEqual(1);
    expect(Number(firstStatus.json["queued"])).toBeGreaterThanOrEqual(1);
    expect(firstStatus.json["lazy"]["enabled"]).toBe(true);

    // An explicit unknown jobId is always a 404 — never a lazy-only 200.
    const unknown = await call(runtime.url, "GET", "/v1/enrich/status?jobId=does-not-exist");
    expect(unknown.status).toBe(404);
    expect(unknown.json["code"]).toBe("not_found");

    // Another scope never inherits this scope's lazy counters.
    const quiet = await call(runtime.url, "GET", `/v1/enrich/status?scope=${quietScope}`);
    expect(quiet.status).toBe(404);
    expect(quiet.json["code"]).toBe("not_found");
    expect(quiet.json["lazyEnqueued"]).toBeUndefined();
    expect(quiet.json["queued"]).toBeUndefined();

    // Released pump: the queued batch really enriches, and status then reports
    // the job for the same scope.
    held.release();
    await waitFor(() => enrichCalls >= 1, "released lazy pump", 5_000);
    const afterRun = await call(runtime.url, "GET", `/v1/enrich/status?scope=${lazyScope}`);
    expect(afterRun.status).toBe(200);
    expect(afterRun.json["scopeId"]).toBe(lazyScope);
    expect(Number(afterRun.json["lazyEnqueued"])).toBeGreaterThanOrEqual(1);
  }, 30_000);
});

describe("wave33 read-only key lazy guard", () => {
  test("a read-only key cannot force lazy enrichment on a daemon that has it off", async () => {
    let enrichCalls = 0;
    const runtime = await startServer(
      {
        compilerLlm: {
          model: "readonly-guard-mock",
          endpointLabel: "test:readonly-guard-mock",
          async completeJson() {
            enrichCalls += 1;
            return { json: EXTRACTION_REPLY, usage: { inputTokens: 3, outputTokens: 1 } };
          },
        },
      },
      { queryDecomposer: emptyDecomposer() },
    );
    const scopeId = newScope(runtime.engine, runtime.signer, "scope:w33-lazy-readonly");
    await seedLazyCorpus(runtime, scopeId);
    const readKey = scopedKey(runtime.engine, "wave33 lazy read", scopeId, "read");
    const ingestKey = scopedKey(runtime.engine, "wave33 lazy ingest", scopeId, "ingest");
    const scopedRecall = { scope: scopeId, ...ESCALATING_RECALL, lazyEnrichOnEscalation: true };

    // Daemon lazy mode is off: only an ingest-grade caller may spend on it.
    const asRead = await call(runtime.url, "POST", "/v1/recall", scopedRecall, readKey);
    expect(asRead.status).toBe(200);
    expect(isEscalated(asRead.json)).toBe(true);
    await sleep(250);
    expect(enrichCalls).toBe(0);
    // Nothing was enqueued for the scope at all.
    const afterRead = await call(runtime.url, "GET", `/v1/enrich/status?scope=${scopeId}`);
    expect(afterRead.status).toBe(404);

    // Control: the same per-request flag from an `ingest` key does enqueue, so
    // the guard narrows the caller and not the flag itself.
    const asIngest = await call(runtime.url, "POST", "/v1/recall", scopedRecall, ingestKey);
    expect(asIngest.status).toBe(200);
    expect(isEscalated(asIngest.json)).toBe(true);
    await waitFor(() => enrichCalls >= 1, "ingest-key lazy enqueue", 5_000);
    const afterIngest = await call(runtime.url, "GET", `/v1/enrich/status?scope=${scopeId}`);
    expect(afterIngest.status).toBe(200);
    expect(Number(afterIngest.json["lazyEnqueued"])).toBeGreaterThanOrEqual(1);
  }, 30_000);
});
