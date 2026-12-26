/**
 * Wave 32 Slice 32W-4A — daemon parity for the fast-tier enrichment controls,
 * signed deletion certificates, contradiction resolution, the bi-temporal
 * entity timeline, the accountable TTL/pin sweep, signed watch webhooks, the
 * full thirteen-plugin connector catalogue and the CLI wiring for every new
 * command.
 *
 * Everything runs against a real `createCortexHttpServer` over an in-memory
 * engine with hermetic transports (injected `compilerLlm`, `webhookFetchImpl`
 * and a blocking embedder), never an env variable. The product invariants
 * pinned here:
 *
 *  - `/v1/connectors` advertises all thirteen built-in plugins;
 *  - `POST /v1/enrich/abort` and `POST /v1/reembed/abort` stop an in-flight run,
 *    mark it `cancelled`, release the lock immediately and are idempotent;
 *  - a deletion certificate is content-free, verifies offline, and any tampered
 *    field invalidates it;
 *  - a contested claim resolves through a signed curator act, the entity
 *    timeline reports event-time vs ledger-time, and a TTL sweep honours pins;
 *  - watch webhooks never leak their secret, isolate scopes for a scoped key,
 *    and deliver a signed `watch.delta` test ping;
 *  - the four new `/mcp` tools work and `cortex_sources { action: "catalog" }`
 *    returns all thirteen connector plugins;
 *  - `runCli` routes `import-letta`, `import-openclaw`, `import-okf`,
 *    `deletion-cert`, `verify-cert`, `conflicts` and `prune`.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  ApiKeyStore,
  CortexEngine,
  DEFAULT_PRIVATE_SCOPE_ID,
  DeterministicMultilingualEmbedder,
  generateKeypair,
  type Embedder,
  type PrincipalKeypair,
} from "@mocaos/cortex-core";
import { verifyWebhookSignature } from "@mocaos/cortex-feeders";

import { requiredRoleForHttp } from "../src/auth.ts";
import { httpStatusForCode } from "../src/errors.ts";
import { runCli } from "../src/commands.ts";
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

function tempDir(prefix = "cortex-wave32-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

interface Runtime {
  engine: CortexEngine;
  server: CortexHttpServer;
  url: string;
  signer: PrincipalKeypair;
}

async function startServer(options: CortexHttpOptions = {}): Promise<Runtime> {
  return startServerWithEngine(new CortexEngine(), options);
}

async function startServerWithEngine(
  engine: CortexEngine,
  options: CortexHttpOptions = {},
): Promise<Runtime> {
  engines.push(engine);
  const signer = generateKeypair("human:wave32-server-test", "human");
  engine.registerPrincipal(signer);
  const dataDir = tempDir();
  const server = createCortexHttpServer(engine, signer, {
    port: 0,
    host: "127.0.0.1",
    defaultScopeId: DEFAULT_PRIVATE_SCOPE_ID,
    mcpSurface: "legacy-extended",
    dataDir,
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

interface McpResult {
  status: number;
  isError: boolean;
  body: Json;
  raw: Json;
}

async function mcpCall(
  url: string,
  name: string,
  args: Json = {},
  headers: Record<string, string> = {},
): Promise<McpResult> {
  const response = await call(
    url,
    "POST",
    "/mcp",
    {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name, arguments: args },
    },
    headers,
  );
  const result = (response.json["result"] ?? {}) as Json;
  const content = Array.isArray(result["content"]) ? result["content"] : [];
  const text = typeof content[0]?.["text"] === "string" ? content[0]["text"] : "{}";
  return {
    status: response.status,
    isError: result["isError"] === true,
    body: JSON.parse(text) as Json,
    raw: result,
  };
}

function newScope(engine: CortexEngine, signer: PrincipalKeypair, id: string, name: string): string {
  return engine.createScope({ id, name, kind: "team" }, signer).id;
}

// ---------------------------------------------------------------------------
// Connector catalogue
// ---------------------------------------------------------------------------

describe("wave32 connector catalogue", () => {
  test("GET /v1/connectors advertises all thirteen built-in plugins", async () => {
    const runtime = await startServer();
    const response = await call(runtime.url, "GET", "/v1/connectors");
    expect(response.status).toBe(200);
    const ids = (response.json["plugins"] as Json[]).map((plugin) => plugin["id"] as string);
    expect(ids.sort()).toEqual([
      "dropbox",
      "gdrive",
      "linear",
      "nextcloud",
      "notion",
      "onedrive",
      "paperless-ngx",
      "s3",
      "sharepoint",
      "slack",
      "web-crawl",
      "webdav",
      "youtube",
    ]);
    for (const plugin of response.json["plugins"] as Json[]) {
      expect(Array.isArray(plugin["configSchema"])).toBe(true);
    }
  });
});

// ---------------------------------------------------------------------------
// Abortable background jobs
// ---------------------------------------------------------------------------

/** An enrichment client that never answers, so a job stays running. */
function hangingLlm(): {
  model: string;
  endpointLabel: string;
  completeJson: () => Promise<never>;
} {
  return {
    model: "wave32-hanging",
    endpointLabel: "test:wave32-hanging",
    completeJson: () => new Promise<never>(() => undefined),
  };
}

describe("wave32 abortable background jobs", () => {
  test("POST /v1/enrich/abort cancels the run, releases the lock and is idempotent", async () => {
    const runtime = await startServer({ compilerLlm: hangingLlm() });
    const scopeId = newScope(runtime.engine, runtime.signer, "scope:w32-abort-enrich", "abort enrich");
    await runtime.engine.recordEvidence(
      {
        scopeId,
        content:
          "The Apollo guidance computer ran at 2.048 MHz and used 36K words of rope-core memory in 1969.",
        sourceUri: "https://example.test/apollo/guidance",
      },
      runtime.signer,
    );

    const started = await call(runtime.url, "POST", "/v1/enrich", {
      scope: scopeId,
      profile: "fast",
      chunksPerCall: 8,
      retireAutoScaffolding: true,
      detailPass: true,
    });
    expect(started.status).toBe(202);
    // Tier D has one unified pipeline now: the deprecated `profile` request
    // field is tolerated (no 400) but no longer brands the response.
    expect(started.json["profile"]).toBeUndefined();
    expect(started.json["chunksPerCall"]).toBe(8);
    expect(started.json["retireAutoScaffolding"]).toBe(true);
    expect(started.json["detailPass"]).toBe(true);
    const jobId = started.json["jobId"] as string;

    const aborted = await call(runtime.url, "POST", "/v1/enrich/abort", { scope: scopeId });
    expect(aborted.status).toBe(200);
    expect(aborted.json["aborted"]).toBe(true);
    expect(aborted.json["job"]["jobId"]).toBe(jobId);
    expect(aborted.json["job"]["status"]).toBe("cancelled");

    // The lock is released immediately: a second abort is a clean no-op.
    const again = await call(runtime.url, "POST", "/v1/enrich/abort", { jobId });
    expect(again.status).toBe(200);
    expect(again.json["aborted"]).toBe(false);
    expect(again.json["job"]["status"]).toBe("cancelled");

    const status = await call(runtime.url, "GET", `/v1/enrich/status?scope=${scopeId}`);
    expect(status.status).toBe(200);
    expect(status.json["status"]).toBe("cancelled");

    // An unknown explicit job id is a 404, never a silent success.
    const missing = await call(runtime.url, "POST", "/v1/enrich/abort", { jobId: "enrich_missing" });
    expect(missing.status).toBe(404);

    // No active job for a fresh scope reports `aborted: false`.
    const none = await call(runtime.url, "POST", "/v1/enrich/abort", { scope: "scope:w32-none" });
    expect([200, 404]).toContain(none.status);
  });

  test("POST /v1/reembed/abort stops an in-flight embedding backfill", async () => {
    const base = new DeterministicMultilingualEmbedder();
    let hang = false;
    const embedder: Embedder = {
      id: base.id,
      dim: base.dim,
      embed: (text: string) => base.embed(text),
      embedBatch: (texts: string[]) =>
        hang ? new Promise<Float32Array[]>(() => undefined) : base.embedBatch(texts),
    };
    const runtime = await startServerWithEngine(new CortexEngine({ embedder }));
    const scopeId = newScope(runtime.engine, runtime.signer, "scope:w32-abort-reembed", "abort reembed");
    await runtime.engine.recordEvidence(
      {
        scopeId,
        content: "The Saturn V first stage burned RP-1 and liquid oxygen for 168 seconds.",
        sourceUri: "https://example.test/saturn-v",
      },
      runtime.signer,
    );
    hang = true;

    const started = await call(runtime.url, "POST", "/v1/reembed", { scope: scopeId, force: true });
    expect(started.status).toBe(202);
    const jobId = started.json["jobId"] as string;

    const aborted = await call(runtime.url, "POST", "/v1/reembed/abort", { jobId });
    expect(aborted.status).toBe(200);
    expect(aborted.json["aborted"]).toBe(true);
    expect(aborted.json["job"]["status"]).toBe("cancelled");

    const again = await call(runtime.url, "POST", "/v1/reembed/abort", { jobId });
    expect(again.json["aborted"]).toBe(false);

    const status = await call(runtime.url, "GET", `/v1/reembed/status?jobId=${jobId}`);
    expect(status.json["status"]).toBe("cancelled");
  });
});

// ---------------------------------------------------------------------------
// Background job hand-off latency
// ---------------------------------------------------------------------------

/**
 * Holds the macrotask that `POST /v1/enrich` / `POST /v1/reembed` use to hand
 * the run to the event loop, so a test can observe the HTTP answer *before* the
 * worker executes. Only timers scheduled from `startEnrichment`/`startReembed`
 * are held (their stack frame is the fingerprint); every other timer — fetch
 * internals, polling, abort idempotency — keeps running normally.
 */
function holdDeferredJobStarts(): {
  held: Array<() => void>;
  release: () => void;
  restore: () => void;
} {
  const realSetTimeout = globalThis.setTimeout;
  const held: Array<() => void> = [];
  globalThis.setTimeout = ((
    handler: ((...a: unknown[]) => void) | string,
    timeout?: number,
    ...args: unknown[]
  ): unknown => {
    const stack = new Error().stack ?? "";
    if (stack.includes("startEnrichment") || stack.includes("startReembed")) {
      held.push(() => {
        if (typeof handler === "function") (handler as (...a: unknown[]) => void)(...args);
      });
      return 0;
    }
    return (realSetTimeout as (...a: unknown[]) => unknown)(handler, timeout, ...args);
  }) as typeof setTimeout;
  return {
    held,
    release: () => {
      for (const start of held.splice(0)) start();
    },
    restore: () => {
      globalThis.setTimeout = realSetTimeout;
    },
  };
}

async function waitFor(condition: () => boolean, label: string, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

describe("wave32 background job hand-off", () => {
  test("POST /v1/enrich answers 202 before the worker executes", async () => {
    let llmCalls = 0;
    const runtime = await startServer({
      // Never answers, so the job stays observably running after it starts.
      compilerLlm: {
        model: "wave32-hand-off",
        endpointLabel: "test:wave32-hand-off",
        completeJson: () => {
          llmCalls += 1;
          return new Promise<never>(() => undefined);
        },
      },
    });
    const scopeId = newScope(runtime.engine, runtime.signer, "scope:w32-hand-off", "hand-off enrich");
    await runtime.engine.recordEvidence(
      {
        scopeId,
        content:
          "The Apollo guidance computer ran at 2.048 MHz and used 36K words of rope-core memory in 1969.",
        sourceUri: "https://example.test/apollo/guidance",
      },
      runtime.signer,
    );

    const gate = holdDeferredJobStarts();
    let started: { status: number; json: Json };
    try {
      started = await call(runtime.url, "POST", "/v1/enrich", { scope: scopeId });
      expect(started.status).toBe(202);
      expect(started.json["status"]).toBe("running");
      // The regression: `worker.run()` (and with it the synchronous evidence
      // scan plus the first LLM call) ran *inside* the request handler, so the
      // 202 only arrived after the whole scan. It must not have run yet.
      expect(llmCalls).toBe(0);
      const status = await call(runtime.url, "GET", `/v1/enrich/status?scope=${scopeId}`);
      expect(status.json["status"]).toBe("running");
      expect(status.json["progress"] ?? null).toBeNull();
    } finally {
      gate.restore();
    }
    expect(gate.held.length).toBe(1);

    // Releasing the deferred hand-off starts the worker exactly once.
    gate.release();
    await waitFor(() => llmCalls > 0, "the enrichment worker to call the LLM");
    expect(llmCalls).toBeGreaterThan(0);

    const aborted = await call(runtime.url, "POST", "/v1/enrich/abort", { scope: scopeId });
    expect(aborted.json["aborted"]).toBe(true);
  });

  test("an abort that lands before the deferred start never runs the worker", async () => {
    let llmCalls = 0;
    const runtime = await startServer({
      compilerLlm: {
        model: "wave32-hand-off-abort",
        endpointLabel: "test:wave32-hand-off-abort",
        completeJson: () => {
          llmCalls += 1;
          return new Promise<never>(() => undefined);
        },
      },
    });
    const scopeId = newScope(
      runtime.engine,
      runtime.signer,
      "scope:w32-hand-off-abort",
      "hand-off abort",
    );
    await runtime.engine.recordEvidence(
      { scopeId, content: "The Saturn V first stage burned RP-1 and liquid oxygen." },
      runtime.signer,
    );

    const gate = holdDeferredJobStarts();
    let jobId: string;
    try {
      const started = await call(runtime.url, "POST", "/v1/enrich", { scope: scopeId });
      expect(started.status).toBe(202);
      jobId = started.json["jobId"] as string;
      // Cancel while the run is still queued: the deferred start must notice the
      // aborted signal instead of firing a worker for a cancelled job.
      const aborted = await call(runtime.url, "POST", "/v1/enrich/abort", { jobId });
      expect(aborted.json["aborted"]).toBe(true);
    } finally {
      gate.restore();
    }
    expect(gate.held.length).toBe(1);
    gate.release();

    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(llmCalls).toBe(0);
    const status = await call(runtime.url, "GET", `/v1/enrich/status?jobId=${jobId}`);
    expect(status.json["status"]).toBe("cancelled");
    expect(status.json["progress"] ?? null).toBeNull();
  });

  test("POST /v1/reembed answers 202 before the backfill scans the scope", async () => {
    const base = new DeterministicMultilingualEmbedder();
    let batchCalls = 0;
    const embedder: Embedder = {
      id: base.id,
      dim: base.dim,
      embed: (text: string) => base.embed(text),
      embedBatch: (texts: string[]) => {
        batchCalls += 1;
        return new Promise<Float32Array[]>(() => undefined);
      },
    };
    const runtime = await startServerWithEngine(new CortexEngine({ embedder }));
    const scopeId = newScope(runtime.engine, runtime.signer, "scope:w32-hand-off-reembed", "hand-off reembed");
    await runtime.engine.recordEvidence(
      { scopeId, content: "The Saturn V first stage burned RP-1 and liquid oxygen for 168 seconds." },
      runtime.signer,
    );

    const gate = holdDeferredJobStarts();
    let jobId: string;
    try {
      const started = await call(runtime.url, "POST", "/v1/reembed", { scope: scopeId, force: true });
      expect(started.status).toBe(202);
      expect(started.json["status"]).toBe("running");
      jobId = started.json["jobId"] as string;
      expect(batchCalls).toBe(0);
    } finally {
      gate.restore();
    }
    expect(gate.held.length).toBe(1);

    gate.release();
    await waitFor(() => batchCalls > 0, "the reembed backfill to embed a batch");

    const aborted = await call(runtime.url, "POST", "/v1/reembed/abort", { jobId });
    expect(aborted.json["aborted"]).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Signed deletion certificates
// ---------------------------------------------------------------------------

describe("wave32 signed deletion certificates", () => {
  test("issues a content-free receipt that verifies offline and rejects tampering", async () => {
    const runtime = await startServer();
    const scopeId = newScope(runtime.engine, runtime.signer, "scope:w32-deletion-cert", "deletion cert");
    const secret = "SECRET-PLAINTEXT-9c1f: Renate Huetter, Hauptstrasse 9, invoice 4711";
    const evidence = await runtime.engine.recordEvidence(
      { scopeId, content: secret, sourceClass: "email" },
      runtime.signer,
    );
    const forgotten = runtime.engine.forget(
      { evidenceId: evidence.id, reason: "GDPR Art. 17 erasure request" },
      runtime.signer,
    );
    const tombstoneId = forgotten.tombstoneIds[0] as string;

    const issued = await call(
      runtime.url,
      "GET",
      `/v1/audit/deletion-certificate/${tombstoneId}`,
    );
    expect(issued.status).toBe(200);
    const certificate = issued.json["certificate"] as Json;
    expect(certificate["certificateId"]).toMatch(/^dcert_[0-9a-f]{16}$/);
    expect(certificate["tombstoneId"]).toBe(tombstoneId);
    expect(certificate["cryptoShredded"]).toBe(true);
    expect(issued.json["markdown"]).toContain(certificate["certificateId"] as string);
    // Zero plaintext in either representation.
    expect(JSON.stringify(issued.json)).not.toContain("Hauptstrasse");
    expect(issued.json["markdown"]).not.toContain("Renate");

    const verified = await call(runtime.url, "POST", "/v1/audit/deletion-certificate/verify", {
      certificate,
      expectedPublicKeyPem: certificate["issuerPublicKeyPem"],
    });
    expect(verified.status).toBe(200);
    expect(verified.json["valid"]).toBe(true);
    expect(verified.json["issues"]).toEqual([]);

    const tampered = await call(runtime.url, "POST", "/v1/audit/deletion-certificate/verify", {
      certificate: { ...certificate, reason: "not what was signed" },
    });
    expect(tampered.status).toBe(200);
    expect(tampered.json["valid"]).toBe(false);
    expect((tampered.json["issues"] as string[]).length).toBeGreaterThan(0);

    const wrongKey = await call(runtime.url, "POST", "/v1/audit/deletion-certificate/verify", {
      certificate,
      expectedPublicKeyPem: generateKeypair("human:someone-else", "human").publicKeyPem,
    });
    expect(wrongKey.json["valid"]).toBe(false);

    const unknown = await call(runtime.url, "GET", "/v1/audit/deletion-certificate/tmb_missing");
    expect(unknown.status).toBe(404);
  });
});

// ---------------------------------------------------------------------------
// Conflicts + entity timeline
// ---------------------------------------------------------------------------

interface ConflictFixture {
  runtime: Runtime;
  scopeId: string;
  curator: PrincipalKeypair;
  group: Json;
  sideIds: string[];
}

async function seedConflict(prefix: string): Promise<ConflictFixture> {
  const curator = generateKeypair(`curator:${prefix}`, "curator");
  const runtime = await startServer({ curatorSigner: curator });
  runtime.engine.registerPrincipal(curator);
  const bob = generateKeypair(`agent:${prefix}-bob`, "agent", "machine-bob", runtime.signer.principalId);
  const dan = generateKeypair(`agent:${prefix}-dan`, "agent", "machine-dan", runtime.signer.principalId);
  runtime.engine.registerPrincipal(bob);
  runtime.engine.registerPrincipal(dan);

  const scopeId = newScope(runtime.engine, runtime.signer, `scope:${prefix}`, prefix);
  const january = await runtime.engine.recordEvidence(
    {
      scopeId,
      content: "Acme's headcount reached 42 employees in January 2026.",
      sourceUri: "https://hr.example.test/january",
    },
    bob,
  );
  const sideA = await runtime.engine.assertBelief(
    {
      scopeId,
      kind: "fact",
      claimKey: "acme#headcount",
      content: "Acme has 42 employees.",
      derivedFrom: [january.id],
      quotes: ["42 employees"],
    },
    bob,
  );
  const february = await runtime.engine.recordEvidence(
    {
      scopeId,
      content: "Acme's headcount reached 57 employees by February 2026.",
      sourceUri: "https://hr.example.test/february",
    },
    dan,
  );
  const sideB = await runtime.engine.assertBelief(
    {
      scopeId,
      kind: "fact",
      claimKey: "acme#headcount",
      content: "Acme has 57 employees.",
      derivedFrom: [february.id],
      quotes: ["57 employees"],
    },
    dan,
  );

  const listed = await call(runtime.url, "GET", `/v1/conflicts?scope=${scopeId}`);
  expect(listed.status).toBe(200);
  const conflicts = listed.json["conflicts"] as Json[];
  expect(conflicts).toHaveLength(1);
  return {
    runtime,
    scopeId,
    curator,
    group: conflicts[0] as Json,
    sideIds: [sideA.id, sideB.id],
  };
}

describe("wave32 contradictions and entity timeline", () => {
  test("GET /v1/conflicts exposes both sides; POST /v1/conflicts/resolve signs the outcome", async () => {
    const fixture = await seedConflict("w32-conflict");
    const { runtime, scopeId, group, sideIds } = fixture;

    expect(group["claimKey"]).toBe("acme#headcount");
    const candidates = group["candidates"] as Json[];
    expect(candidates).toHaveLength(2);
    for (const candidate of candidates) {
      expect(candidate["standing"]).toBe("contested");
      expect(candidate["assertedBy"]).toMatch(/^agent:/);
      expect(Array.isArray(candidate["quotes"])).toBe(true);
    }

    const winner = sideIds[1] as string;
    const resolved = await call(runtime.url, "POST", "/v1/conflicts/resolve", {
      scopeId,
      claimKey: "acme#headcount",
      action: "accept_winner",
      winnerBeliefId: winner,
      reason: "February HR report supersedes January.",
    });
    expect(resolved.status).toBe(200);
    const result = resolved.json["result"] as Json;
    expect(result["winnerBeliefId"]).toBe(winner);
    expect(result["retractedBeliefIds"]).toContain(sideIds[0] as string);
    expect(result["approvedBeliefId"]).toBe(winner);

    const after = await call(runtime.url, "GET", `/v1/conflicts?scope=${scopeId}`);
    expect(after.json["conflicts"]).toHaveLength(0);
    expect(runtime.engine.getBelief(winner)?.standing).toBe("accepted");
    expect(runtime.engine.getBelief(sideIds[0] as string)?.standing).toBe("retracted");

    // Validation is pre-write and maps onto caller errors.
    const shortReason = await call(runtime.url, "POST", "/v1/conflicts/resolve", {
      scopeId,
      claimKey: "acme#headcount",
      action: "retract_both",
      reason: "x",
    });
    expect(shortReason.status).toBe(400);
    expect(shortReason.json["code"]).toBe("conflict.invalid_reason");

    const badAction = await call(runtime.url, "POST", "/v1/conflicts/resolve", {
      scopeId,
      claimKey: "acme#headcount",
      action: "pick_something",
      reason: "a valid reason",
    });
    expect(badAction.status).toBe(400);

    const unknownClaim = await call(runtime.url, "POST", "/v1/conflicts/resolve", {
      scopeId,
      claimKey: "acme#unknown",
      action: "retract_both",
      reason: "a valid reason",
    });
    expect(unknownClaim.status).toBe(404);
    expect(unknownClaim.json["code"]).toBe("conflict.not_found");
  });

  test("POST /v1/conflicts/resolve checks X-Curator-Token when the daemon has one", async () => {
    const curator = generateKeypair("curator:w32-token", "curator");
    const runtime = await startServer({ curatorSigner: curator, curatorToken: "wave32-curator-token" });
    runtime.engine.registerPrincipal(curator);
    const scopeId = newScope(runtime.engine, runtime.signer, "scope:w32-token", "token");

    const denied = await call(
      runtime.url,
      "POST",
      "/v1/conflicts/resolve",
      { scopeId, claimKey: "a#b", action: "retract_both", reason: "valid reason" },
      { "x-curator-token": "wrong" },
    );
    expect(denied.status).toBe(403);
    expect(denied.json["code"]).toBe("approval.token_required");
  });

  test("GET /v1/graph/entity/:id/timeline reports event time and ledger time", async () => {
    const runtime = await startServer();
    const scopeId = newScope(runtime.engine, runtime.signer, "scope:w32-timeline", "timeline");
    const evidence = await runtime.engine.recordEvidence(
      {
        scopeId,
        content: "Acme Corporation employed 42 people in January 2026.",
        sourceUri: "https://hr.example.test/acme/january",
      },
      runtime.signer,
    );
    await runtime.engine.assertBelief(
      {
        scopeId,
        kind: "fact",
        claimKey: "acme corporation#headcount",
        content: "Acme Corporation has 42 employees.",
        derivedFrom: [evidence.id],
        quotes: ["42 people"],
        entities: [{ name: "Acme Corporation", kind: "org" }],
      },
      runtime.signer,
    );
    // Register the evidence mention exactly like the enrichment worker does, so
    // the timeline has both the belief and its evidence root.
    runtime.engine.enrichmentStore.upsertEnrichedEntity({
      scopeId,
      name: "Acme Corporation",
      kind: "org",
      evidenceIds: [evidence.id],
      modelId: "wave32-server-test",
    });

    const byName = await call(
      runtime.url,
      "GET",
      `/v1/graph/entity/${encodeURIComponent("Acme Corporation")}/timeline?scope=${scopeId}`,
      undefined, // GET
    );
    expect(byName.status).toBe(200);
    const timeline = byName.json["timeline"] as Json;
    expect(timeline["scopeId"]).toBe(scopeId);
    expect(timeline["entity"]["name"]).toBe("Acme Corporation");
    const events = timeline["events"] as Json[];
    expect(events.some((event) => event["kind"] === "evidence")).toBe(true);
    const belief = events.find((event) => event["kind"] === "belief");
    expect(belief?.["recordedAt"]).toBeNumber();
    expect(belief?.["quotes"]).toEqual([{ evidenceId: evidence.id, quote: "42 people" }]);

    const limited = await call(
      runtime.url,
      "GET",
      `/v1/graph/entity/${encodeURIComponent("Acme Corporation")}/timeline?scope=${scopeId}&includeRetracted=true&limit=1`,
    );
    expect(limited.status).toBe(200);
    expect((limited.json["timeline"]["events"] as Json[]).length).toBe(1);

    const missing = await call(
      runtime.url,
      "GET",
      `/v1/graph/entity/${encodeURIComponent("Nobody At All")}/timeline?scope=${scopeId}`,
    );
    expect(missing.status).toBe(404);
  });
});

// ---------------------------------------------------------------------------
// TTL / pinning sweep
// ---------------------------------------------------------------------------

describe("wave32 auto-prune", () => {
  test("POST /v1/prune honours dryRun, pins and the real sweep", async () => {
    const runtime = await startServer();
    const scopeId = newScope(runtime.engine, runtime.signer, "scope:w32-prune", "prune");
    const stale = await runtime.engine.recordEvidence(
      {
        scopeId,
        content: "Ephemeral status note that should expire quickly.",
        sourceUri: "https://example.test/ephemeral",
        metadata: { ttlMs: 60_000 },
      },
      runtime.signer,
    );
    const pinned = await runtime.engine.recordEvidence(
      {
        scopeId,
        content: "Pinned retention note a human asked Cortex to keep forever.",
        sourceUri: "https://example.test/pinned",
        metadata: { ttlMs: 60_000, pin: true },
      },
      runtime.signer,
    );
    const now = stale.recordedAt + 120_000;

    const dry = await call(runtime.url, "POST", "/v1/prune", {
      scopeId,
      now,
      dryRun: true,
    });
    expect(dry.status).toBe(200);
    const dryReport = dry.json["report"] as Json;
    expect(dryReport["dryRun"]).toBe(true);
    expect(dryReport["expiredEvidenceIds"]).toContain(stale.id);
    expect(dryReport["expiredEvidenceIds"]).not.toContain(pinned.id);
    expect(dryReport["prunedEvidenceCount"]).toBe(0);
    expect(dryReport["pinnedSkipped"]).toBeGreaterThanOrEqual(1);

    const real = await call(runtime.url, "POST", "/v1/prune", { scopeId, now });
    expect(real.status).toBe(200);
    const report = real.json["report"] as Json;
    expect(report["dryRun"]).toBe(false);
    expect(report["prunedEvidenceCount"]).toBe(1);
    expect(runtime.engine.getEvidence(pinned.id)?.status).toBe("active");

    const unknown = await call(runtime.url, "POST", "/v1/prune", { scopeId: "scope:w32-missing" });
    expect(unknown.status).toBe(404);
  });
});

// ---------------------------------------------------------------------------
// Signed watch webhooks
// ---------------------------------------------------------------------------

interface CapturedDelivery {
  url: string;
  headers: Record<string, string>;
  body: string;
}

function capturingFetch(): { impl: typeof fetch; deliveries: CapturedDelivery[] } {
  const deliveries: CapturedDelivery[] = [];
  const impl = (async (input: string | URL | Request, init?: RequestInit) => {
    const raw =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.toString()
          : (input as Request).url;
    const headers = new Headers(
      init?.headers ?? (typeof input === "object" && "headers" in input ? input.headers : undefined),
    );
    deliveries.push({
      url: raw,
      headers: Object.fromEntries(headers.entries()),
      body: typeof init?.body === "string" ? init.body : "",
    });
    return new Response(JSON.stringify({ ok: true }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  }) as typeof fetch;
  return { impl, deliveries };
}

describe("wave32 signed watch webhooks", () => {
  test("CRUD never leaks the secret and the test ping is signed", async () => {
    const { impl, deliveries } = capturingFetch();
    const runtime = await startServer({
      allowPrivateWebhooks: true,
      webhookFetchImpl: impl,
    });
    const scopeId = newScope(runtime.engine, runtime.signer, "scope:w32-hooks", "hooks");
    const secret = "wave32-hmac-secret";

    const created = await call(runtime.url, "POST", "/v1/webhooks", {
      scope: scopeId,
      url: "http://127.0.0.1:9/cortex-hook",
      name: "watch feed",
      secret,
      events: ["watch.delta"],
    });
    expect(created.status).toBe(201);
    const webhook = created.json["webhook"] as Json;
    expect(webhook["scopeId"]).toBe(scopeId);
    expect(webhook["hasSecret"]).toBe(true);
    expect(webhook["enabled"]).toBe(true);
    expect(Object.prototype.hasOwnProperty.call(webhook, "secret")).toBe(false);
    expect(JSON.stringify(created.json)).not.toContain(secret);
    const webhookId = webhook["id"] as string;

    const listed = await call(runtime.url, "GET", `/v1/webhooks?scope=${scopeId}`);
    expect(listed.status).toBe(200);
    expect((listed.json["webhooks"] as Json[]).map((entry) => entry["id"])).toEqual([webhookId]);

    const fetched = await call(runtime.url, "GET", `/v1/webhooks/${webhookId}`);
    expect(fetched.status).toBe(200);
    expect(fetched.json["webhook"]["name"]).toBe("watch feed");

    const patched = await call(runtime.url, "PATCH", `/v1/webhooks/${webhookId}`, {
      name: "watch feed v2",
      enabled: false,
    });
    expect(patched.status).toBe(200);
    expect(patched.json["webhook"]["enabled"]).toBe(false);

    // A disabled endpoint reports `delivered: false` without a network hop.
    const disabledPing = await call(runtime.url, "POST", `/v1/webhooks/${webhookId}/test`);
    expect(disabledPing.status).toBe(200);
    expect(disabledPing.json["delivered"]).toBe(false);
    expect(deliveries).toHaveLength(0);

    await call(runtime.url, "PATCH", `/v1/webhooks/${webhookId}`, { enabled: true });
    const ping = await call(runtime.url, "POST", `/v1/webhooks/${webhookId}/test`);
    expect(ping.status).toBe(200);
    expect(ping.json["delivered"]).toBe(true);
    expect(deliveries).toHaveLength(1);
    const delivery = deliveries[0] as CapturedDelivery;
    expect(delivery.headers["x-cortex-event"]).toBe("watch.delta");
    const signature = delivery.headers["x-cortex-signature-256"] ?? "";
    expect(signature.startsWith("t=")).toBe(true);
    expect(verifyWebhookSignature(delivery.body, secret, signature)).toBe(true);
    expect(delivery.body).toContain("cortex webhook test ping");

    const deleted = await call(runtime.url, "DELETE", `/v1/webhooks/${webhookId}`);
    expect(deleted.status).toBe(200);
    expect(deleted.json["deleted"]).toBe(true);
    const gone = await call(runtime.url, "GET", `/v1/webhooks/${webhookId}`);
    expect(gone.status).toBe(404);
  });

  test("a scoped API key only sees and mutates its own scope's webhooks", async () => {
    const runtime = await startServer({ allowPrivateWebhooks: true });
    const scopeA = newScope(runtime.engine, runtime.signer, "scope:w32-hook-a", "hook a");
    const scopeB = newScope(runtime.engine, runtime.signer, "scope:w32-hook-b", "hook b");

    const hookA = (
      await call(runtime.url, "POST", "/v1/webhooks", {
        scope: scopeA,
        url: "http://127.0.0.1:9/a",
      })
    ).json["webhook"] as Json;
    const hookB = (
      await call(runtime.url, "POST", "/v1/webhooks", {
        scope: scopeB,
        url: "http://127.0.0.1:9/b",
      })
    ).json["webhook"] as Json;

    const keyStore = new ApiKeyStore(runtime.engine.db);
    const scoped = keyStore.create({
      name: "wave32 scope a admin",
      role: "admin",
      scopes: [scopeA],
    });
    const headers = { "x-api-key": scoped.key };

    const listed = await call(runtime.url, "GET", "/v1/webhooks", undefined, headers);
    expect(listed.status).toBe(200);
    expect((listed.json["webhooks"] as Json[]).map((entry) => entry["id"])).toEqual([
      hookA["id"],
    ]);

    const foreignScope = await call(
      runtime.url,
      "GET",
      `/v1/webhooks?scope=${scopeB}`,
      undefined,
      headers,
    );
    expect(foreignScope.status).toBe(403);
    expect(foreignScope.json["code"]).toBe("scope_forbidden");

    for (const [method, body] of [
      ["GET", undefined],
      ["PATCH", { name: "hijack" }],
      ["DELETE", undefined],
      ["POST", undefined],
    ] as Array<[string, unknown]>) {
      const path =
        method === "POST" ? `/v1/webhooks/${hookB["id"]}/test` : `/v1/webhooks/${hookB["id"]}`;
      const denied = await call(runtime.url, method, path, body, headers);
      expect(denied.status).toBe(403);
      expect(denied.json["code"]).toBe("scope_forbidden");
    }

    const ownDelete = await call(
      runtime.url,
      "DELETE",
      `/v1/webhooks/${hookA["id"]}`,
      undefined,
      headers,
    );
    expect(ownDelete.status).toBe(200);
  });
});

// ---------------------------------------------------------------------------
// MCP tools
// ---------------------------------------------------------------------------

describe("wave32 /mcp tools", () => {
  test("tools/list advertises the four new tools", async () => {
    const runtime = await startServer();
    const listed = await call(runtime.url, "POST", "/mcp", {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/list",
      params: {},
    });
    const names = (listed.json["result"]["tools"] as Json[]).map((tool) => tool["name"] as string);
    for (const tool of [
      "cortex_conflicts",
      "cortex_entity_timeline",
      "cortex_deletion_cert",
      "cortex_prune",
    ]) {
      expect(names).toContain(tool);
    }
  });

  test("cortex_conflicts, cortex_entity_timeline, cortex_deletion_cert and cortex_prune work", async () => {
    const fixture = await seedConflict("w32-mcp-conflict");
    const { runtime, scopeId, sideIds } = fixture;

    const listed = await mcpCall(runtime.url, "cortex_conflicts", { action: "list", scopeId });
    expect(listed.isError).toBe(false);
    expect((listed.body["conflicts"] as Json[])[0]?.["claimKey"]).toBe("acme#headcount");

    const resolved = await mcpCall(runtime.url, "cortex_conflicts", {
      action: "resolve",
      scopeId,
      claimKey: "acme#headcount",
      resolutionAction: "retract_both",
      reason: "Neither HR report is trustworthy; ask finance.",
    });
    expect(resolved.isError).toBe(false);
    expect((resolved.body["result"]["retractedBeliefIds"] as string[]).sort()).toEqual(
      [...sideIds].sort(),
    );

    // Entity timeline through MCP.
    const evidence = await runtime.engine.recordEvidence(
      {
        scopeId,
        content: "Acme Corporation opened an office in Zurich in March 2026.",
        sourceUri: "https://hr.example.test/acme/zurich",
      },
      runtime.signer,
    );
    await runtime.engine.assertBelief(
      {
        scopeId,
        kind: "fact",
        claimKey: "acme corporation#headquarters",
        content: "Acme Corporation is headquartered in Zurich.",
        derivedFrom: [evidence.id],
        entities: [{ name: "Acme Corporation", kind: "org" }],
      },
      runtime.signer,
    );
    runtime.engine.enrichmentStore.upsertEnrichedEntity({
      scopeId,
      name: "Acme Corporation",
      kind: "org",
      evidenceIds: [evidence.id],
      modelId: "wave32-server-test",
    });
    const timeline = await mcpCall(runtime.url, "cortex_entity_timeline", {
      entityIdOrName: "Acme Corporation",
      scopeId,
      limit: 10,
    });
    expect(timeline.isError).toBe(false);
    expect(timeline.body["timeline"]["entity"]["name"]).toBe("Acme Corporation");
    expect((timeline.body["timeline"]["events"] as Json[]).length).toBeGreaterThan(0);

    // Deletion certificate issue + verify through MCP.
    const scopeCert = newScope(runtime.engine, runtime.signer, "scope:w32-mcp-cert", "mcp cert");
    const row = await runtime.engine.recordEvidence(
      { scopeId: scopeCert, content: "MCP certificate secret payload 12ab34cd" },
      runtime.signer,
    );
    const tombstoneId = runtime.engine.forget(
      { evidenceId: row.id, reason: "mcp certificate test" },
      runtime.signer,
    ).tombstoneIds[0] as string;
    const issued = await mcpCall(runtime.url, "cortex_deletion_cert", {
      action: "issue",
      tombstoneId,
    });
    expect(issued.isError).toBe(false);
    const certificate = issued.body["certificate"] as Json;
    expect(issued.body["markdown"]).toContain(certificate["certificateId"] as string);
    const verified = await mcpCall(runtime.url, "cortex_deletion_cert", {
      action: "verify",
      certificate,
    });
    expect(verified.body["valid"]).toBe(true);

    // TTL sweep through MCP.
    const pruned = await mcpCall(runtime.url, "cortex_prune", { scopeId: scopeCert, dryRun: true });
    expect(pruned.isError).toBe(false);
    expect(pruned.body["report"]["dryRun"]).toBe(true);
    expect(pruned.body["report"]["scopeId"]).toBe(scopeCert);
  });

  test('cortex_sources { action: "catalog" } returns all thirteen connector plugins', async () => {
    const runtime = await startServer();
    const catalog = await mcpCall(runtime.url, "cortex_sources", { action: "catalog" });
    expect(catalog.isError).toBe(false);
    const plugins = (catalog.body["connectorPlugins"] as Json[]).map(
      (plugin) => plugin["id"] as string,
    );
    expect(plugins.sort()).toEqual([
      "dropbox",
      "gdrive",
      "linear",
      "nextcloud",
      "notion",
      "onedrive",
      "paperless-ngx",
      "s3",
      "sharepoint",
      "slack",
      "web-crawl",
      "webdav",
      "youtube",
    ]);
  });
});

// ---------------------------------------------------------------------------
// RBAC + error mapping
// ---------------------------------------------------------------------------

describe("wave32 RBAC and error mapping", () => {
  test("every new route sits on the documented role rung", () => {
    expect(requiredRoleForHttp("POST", "/v1/enrich/abort")).toBe("ingest");
    expect(requiredRoleForHttp("POST", "/v1/reembed/abort")).toBe("ingest");
    expect(requiredRoleForHttp("GET", "/v1/audit/deletion-certificate/tmb_1")).toBe("read");
    expect(requiredRoleForHttp("POST", "/v1/audit/deletion-certificate/verify")).toBe("read");
    expect(requiredRoleForHttp("GET", "/v1/conflicts")).toBe("read");
    expect(requiredRoleForHttp("POST", "/v1/conflicts/resolve")).toBe("write");
    expect(requiredRoleForHttp("GET", "/v1/graph/entity/Acme/timeline")).toBe("read");
    expect(requiredRoleForHttp("POST", "/v1/prune")).toBe("write");
    expect(requiredRoleForHttp("GET", "/v1/webhooks")).toBe("read");
    expect(requiredRoleForHttp("POST", "/v1/webhooks")).toBe("admin");
    expect(requiredRoleForHttp("GET", "/v1/webhooks/whk_1")).toBe("read");
    expect(requiredRoleForHttp("PATCH", "/v1/webhooks/whk_1")).toBe("admin");
    expect(requiredRoleForHttp("DELETE", "/v1/webhooks/whk_1")).toBe("admin");
    expect(requiredRoleForHttp("POST", "/v1/webhooks/whk_1/test")).toBe("admin");
  });

  test("conflict codes map onto 404 / 400", () => {
    expect(httpStatusForCode("conflict.not_found")).toBe(404);
    for (const code of [
      "conflict.invalid_action",
      "conflict.invalid_reason",
      "conflict.invalid_winner",
      "conflict.winner_retracted",
    ]) {
      expect(httpStatusForCode(code)).toBe(400);
    }
  });
});

// ---------------------------------------------------------------------------
// Scoped-key scope isolation regressions
// ---------------------------------------------------------------------------

/** A scoped admin key for exactly one scope, plus its request headers. */
function scopedKey(
  engine: CortexEngine,
  name: string,
  scopeId: string,
  role: "read" | "admin" = "admin",
): Record<string, string> {
  const created = new ApiKeyStore(engine.db).create({ name, role, scopes: [scopeId] });
  return { "x-api-key": created.key };
}

describe("wave32 scoped-key scope isolation (regressions)", () => {
  test("an omitted scope falls back to the daemon default and is still enforced", async () => {
    const defaultScope = "scope:w32-default-b";
    const runtime = await startServer({ defaultScopeId: defaultScope });
    newScope(runtime.engine, runtime.signer, defaultScope, "daemon default b");
    const scopeA = newScope(runtime.engine, runtime.signer, "scope:w32-key-a", "key a");

    // Real default-scope data a leaked read would have exposed.
    const evidence = await runtime.engine.recordEvidence(
      {
        scopeId: defaultScope,
        content: "Acme Corporation employed 42 people in January 2026.",
        sourceUri: "https://hr.example.test/acme/january",
      },
      runtime.signer,
    );
    await runtime.engine.assertBelief(
      {
        scopeId: defaultScope,
        kind: "fact",
        claimKey: "acme corporation#headcount",
        content: "Acme Corporation has 42 employees.",
        derivedFrom: [evidence.id],
        entities: [{ name: "Acme Corporation", kind: "org" }],
      },
      runtime.signer,
    );
    runtime.engine.enrichmentStore.upsertEnrichedEntity({
      scopeId: defaultScope,
      name: "Acme Corporation",
      kind: "org",
      evidenceIds: [evidence.id],
      modelId: "wave32-server-test",
    });
    const timelinePath = `/v1/graph/entity/${encodeURIComponent("Acme Corporation")}/timeline`;

    // Open mode proves the data really is in the default scope.
    expect((await call(runtime.url, "GET", timelinePath)).status).toBe(200);

    const headers = scopedKey(runtime.engine, "wave32 scope a admin", scopeA);

    const conflicts = await call(runtime.url, "GET", "/v1/conflicts", undefined, headers);
    expect(conflicts.status).toBe(403);
    expect(conflicts.json["code"]).toBe("scope_forbidden");

    const resolved = await call(
      runtime.url,
      "POST",
      "/v1/conflicts/resolve",
      { claimKey: "acme corporation#headcount", action: "retract_both", reason: "valid reason" },
      headers,
    );
    expect(resolved.status).toBe(403);
    expect(resolved.json["code"]).toBe("scope_forbidden");

    const pruned = await call(runtime.url, "POST", "/v1/prune", {}, headers);
    expect(pruned.status).toBe(403);
    expect(pruned.json["code"]).toBe("scope_forbidden");

    const timeline = await call(runtime.url, "GET", timelinePath, undefined, headers);
    expect(timeline.status).toBe(403);
    expect(timeline.json["code"]).toBe("scope_forbidden");

    // The graph is untouched by the rejected resolution.
    const beliefs = runtime.engine.listBeliefs(defaultScope);
    expect(beliefs.some((belief) => belief.claimKey === "acme corporation#headcount")).toBe(true);
    expect(beliefs.every((belief) => belief.standing !== "retracted")).toBe(true);

    // A key for the default scope keeps working, so this is isolation, not a lockout.
    const defaultHeaders = scopedKey(runtime.engine, "wave32 default admin", defaultScope);
    expect((await call(runtime.url, "GET", "/v1/conflicts", undefined, defaultHeaders)).status).toBe(
      200,
    );
    expect((await call(runtime.url, "GET", timelinePath, undefined, defaultHeaders)).status).toBe(
      200,
    );
  });

  test("abort by jobId cannot reach another scope's background job", async () => {
    const base = new DeterministicMultilingualEmbedder();
    let hang = false;
    const embedder: Embedder = {
      id: base.id,
      dim: base.dim,
      embed: (text: string) => base.embed(text),
      embedBatch: (texts: string[]) =>
        hang ? new Promise<Float32Array[]>(() => undefined) : base.embedBatch(texts),
    };
    const runtime = await startServerWithEngine(new CortexEngine({ embedder }), {
      compilerLlm: hangingLlm(),
    });
    const scopeA = newScope(runtime.engine, runtime.signer, "scope:w32-abort-a", "abort a");
    const scopeB = newScope(runtime.engine, runtime.signer, "scope:w32-abort-b", "abort b");
    const emptyScope = newScope(runtime.engine, runtime.signer, "scope:w32-abort-empty", "abort empty");
    await runtime.engine.recordEvidence(
      {
        scopeId: scopeB,
        content:
          "The Apollo guidance computer ran at 2.048 MHz and used 36K words of rope-core memory in 1969.",
        sourceUri: "https://example.test/apollo/guidance",
      },
      runtime.signer,
    );
    hang = true;

    const enrich = await call(runtime.url, "POST", "/v1/enrich", { scope: scopeB });
    expect(enrich.status).toBe(202);
    const reembed = await call(runtime.url, "POST", "/v1/reembed", { scope: scopeB, force: true });
    expect(reembed.status).toBe(202);
    const enrichJobId = enrich.json["jobId"] as string;
    const reembedJobId = reembed.json["jobId"] as string;

    const headers = scopedKey(runtime.engine, "wave32 abort scope a", scopeA);

    for (const [path, body] of [
      ["/v1/enrich/abort", { jobId: enrichJobId }],
      ["/v1/reembed/abort", { jobId: reembedJobId }],
      ["/v1/enrich/abort", { scope: scopeB }],
      ["/v1/reembed/abort", { scope: scopeB }],
      // No running job for this scope: the isolation check still runs.
      ["/v1/enrich/abort", { scope: emptyScope }],
    ] as Array<[string, Json]>) {
      const denied = await call(runtime.url, "POST", path, body, headers);
      expect(denied.status).toBe(403);
      expect(denied.json["code"]).toBe("scope_forbidden");
    }

    // Neither job was touched by a foreign-scope abort attempt.
    const status = await call(runtime.url, "GET", `/v1/enrich/status?jobId=${enrichJobId}`);
    expect(status.json["status"]).toBe("running");

    // Open mode still aborts its own job.
    const aborted = await call(runtime.url, "POST", "/v1/enrich/abort", { jobId: enrichJobId });
    expect(aborted.status).toBe(200);
    expect(aborted.json["aborted"]).toBe(true);
  });

  test("deletion-certificate issuance is scope-isolated over HTTP and MCP", async () => {
    const scopeB = "scope:w32-cert-b";
    const runtime = await startServer({ defaultScopeId: scopeB });
    newScope(runtime.engine, runtime.signer, scopeB, "cert b");
    const scopeA = newScope(runtime.engine, runtime.signer, "scope:w32-cert-a", "cert a");
    const row = await runtime.engine.recordEvidence(
      { scopeId: scopeB, content: "Scope B deletion secret 77aa" },
      runtime.signer,
    );
    const tombstoneId = runtime.engine.forget(
      { evidenceId: row.id, reason: "scope B erasure request" },
      runtime.signer,
    ).tombstoneIds[0] as string;
    const certPath = `/v1/audit/deletion-certificate/${tombstoneId}`;

    const headers = scopedKey(runtime.engine, "wave32 cert scope a", scopeA);
    const denied = await call(runtime.url, "GET", certPath, undefined, headers);
    expect(denied.status).toBe(403);
    expect(denied.json["code"]).toBe("scope_forbidden");

    const mcpDenied = await mcpCall(
      runtime.url,
      "cortex_deletion_cert",
      { action: "issue", tombstoneId },
      headers,
    );
    expect(mcpDenied.isError).toBe(true);
    expect(mcpDenied.body["code"]).toBe("scope_forbidden");

    // Open mode still issues the receipt.
    expect((await call(runtime.url, "GET", certPath)).status).toBe(200);

    // When the daemon default already matches the key, MCP's coarse authorize
    // passes and the certificate's own scope is the only guard.
    const otherDefault = "scope:w32-cert-a2";
    const runtime2 = await startServer({ defaultScopeId: otherDefault });
    newScope(runtime2.engine, runtime2.signer, otherDefault, "cert a2");
    const scopeB2 = newScope(runtime2.engine, runtime2.signer, "scope:w32-cert-b2", "cert b2");
    const row2 = await runtime2.engine.recordEvidence(
      { scopeId: scopeB2, content: "Other scope deletion secret 88bb" },
      runtime2.signer,
    );
    const tombstone2 = runtime2.engine.forget(
      { evidenceId: row2.id, reason: "other scope erasure request" },
      runtime2.signer,
    ).tombstoneIds[0] as string;
    const headers2 = scopedKey(runtime2.engine, "wave32 cert a2", otherDefault);

    const httpDenied2 = await call(
      runtime2.url,
      "GET",
      `/v1/audit/deletion-certificate/${tombstone2}`,
      undefined,
      headers2,
    );
    expect(httpDenied2.status).toBe(403);
    expect(httpDenied2.json["code"]).toBe("scope_forbidden");

    const mcpDenied2 = await mcpCall(
      runtime2.url,
      "cortex_deletion_cert",
      { action: "issue", tombstoneId: tombstone2 },
      headers2,
    );
    expect(mcpDenied2.isError).toBe(true);
    expect(mcpDenied2.body["code"]).toBe("scope_forbidden");
  });

  test("MCP action-aware RBAC: read lists conflicts, write is required to resolve", async () => {
    const runtime = await startServer();
    const scopeA = newScope(runtime.engine, runtime.signer, "scope:w32-mcp-rbac-a", "mcp rbac a");
    const scopeB = newScope(runtime.engine, runtime.signer, "scope:w32-mcp-rbac-b", "mcp rbac b");

    const headers = scopedKey(runtime.engine, "wave32 mcp reader", scopeA, "read");

    const listed = await mcpCall(
      runtime.url,
      "cortex_conflicts",
      { action: "list", scopeId: scopeA },
      headers,
    );
    expect(listed.isError).toBe(false);
    expect(listed.body["scopeId"]).toBe(scopeA);

    const foreignScope = await mcpCall(
      runtime.url,
      "cortex_conflicts",
      { action: "list", scopeId: scopeB },
      headers,
    );
    expect(foreignScope.isError).toBe(true);
    expect(foreignScope.body["code"]).toBe("scope_forbidden");

    const resolved = await mcpCall(
      runtime.url,
      "cortex_conflicts",
      {
        action: "resolve",
        scopeId: scopeA,
        claimKey: "acme#headcount",
        resolutionAction: "retract_both",
        reason: "valid reason",
      },
      headers,
    );
    expect(resolved.isError).toBe(true);
    expect(resolved.body["code"]).toBe("insufficient_role");
  });
});

// ---------------------------------------------------------------------------
// CLI wiring
// ---------------------------------------------------------------------------

describe("wave32 CLI wiring", () => {
  test("import-letta, import-openclaw and import-okf run through runCli", async () => {
    const dataDir = tempDir("cortex-wave32-cli-");
    expect((await runCli(["init", "--dir", dataDir, "--json"])).exitCode).toBe(0);

    const letta = tempDir("cortex-wave32-letta-");
    mkdirSync(join(letta, "system"), { recursive: true });
    writeFileSync(
      join(letta, "system", "persona.md"),
      ["---", 'label: "persona"', "pin: true", "---", "", "# Persona", "", "Calm, precise, cites evidence.", ""].join("\n"),
    );
    const lettaRun = await runCli(["import-letta", letta, "--dir", dataDir, "--json"]);
    expect(lettaRun.exitCode).toBe(0);
    const lettaData = JSON.parse(lettaRun.stdout.trim()) as Json;
    expect(lettaData.command).toBe("import-letta");
    expect(lettaData.evidenceImported).toBe(1);

    const openclaw = tempDir("cortex-wave32-openclaw-");
    mkdirSync(join(openclaw, "pages"), { recursive: true });
    writeFileSync(
      join(openclaw, "pages", "moon.md"),
      [
        "---",
        'title: "Apollo 11 landing"',
        "status: active",
        "claims:",
        '  - claim: "Apollo 11 landed on the Moon in July 1969."',
        "    status: accepted",
        '    evidence: "Apollo 11 landed on the Moon in July 1969."',
        "---",
        "",
        "# Apollo 11",
        "",
        "Apollo 11 landed on the Moon in July 1969.",
        "",
      ].join("\n"),
    );
    const openclawRun = await runCli(["import-openclaw", openclaw, "--dir", dataDir, "--json"]);
    expect(openclawRun.exitCode).toBe(0);
    const openclawData = JSON.parse(openclawRun.stdout.trim()) as Json;
    expect(openclawData.command).toBe("import-openclaw");
    expect(openclawData.evidenceImported).toBe(1);
    expect(openclawData.beliefsImported).toBe(1);

    const okf = tempDir("cortex-wave32-okf-");
    mkdirSync(join(okf, "pages"), { recursive: true });
    writeFileSync(
      join(okf, "pages", "human.md"),
      [
        "---",
        'okf_version: "0.2"',
        'title: "Human reviewed"',
        'trust_tier: "human-reviewed"',
        "---",
        "",
        "Human-reviewed content about the Apollo program.",
        "",
      ].join("\n"),
    );
    const okfRun = await runCli(["import-okf", okf, "--dir", dataDir, "--json"]);
    expect(okfRun.exitCode).toBe(0);
    const okfData = JSON.parse(okfRun.stdout.trim()) as Json;
    expect(okfData.command).toBe("import-okf");
    expect(okfData.evidenceImported).toBe(1);
  });

  test("deletion-cert and verify-cert round-trip, and tampering exits 1", async () => {
    const dataDir = tempDir("cortex-wave32-cert-");
    expect((await runCli(["init", "--dir", dataDir, "--json"])).exitCode).toBe(0);

    const recorded = await runCli([
      "record",
      "Secret note: Renate Huetter prefers the Hauptstrasse 9 invoice address.",
      "--dir",
      dataDir,
      "--json",
    ]);
    expect(recorded.exitCode).toBe(0);
    const evidenceId = (JSON.parse(recorded.stdout.trim()) as Json)["evidenceId"] as string;

    const forgotten = await runCli([
      "forget",
      "--evidence",
      evidenceId,
      "--reason",
      "GDPR erasure request",
      "--dir",
      dataDir,
      "--json",
    ]);
    expect(forgotten.exitCode).toBe(0);
    const tombstoneId = (JSON.parse(forgotten.stdout.trim()) as Json)["tombstoneIds"][0] as string;

    const issued = await runCli(["deletion-cert", tombstoneId, "--dir", dataDir, "--json"]);
    expect(issued.exitCode).toBe(0);
    const issuedData = JSON.parse(issued.stdout.trim()) as Json;
    expect(issuedData.command).toBe("deletion-cert");
    expect(issuedData.certificate.certificateId).toMatch(/^dcert_[0-9a-f]{16}$/);
    expect(issuedData.markdown).toContain(issuedData.certificate.certificateId);

    const certFile = join(tempDir("cortex-wave32-certfile-"), "cert.json");
    writeFileSync(certFile, issued.stdout);
    const verified = await runCli(["verify-cert", certFile, "--dir", dataDir, "--json"]);
    expect(verified.exitCode).toBe(0);
    const verifiedData = JSON.parse(verified.stdout.trim()) as Json;
    expect(verifiedData.valid).toBe(true);
    expect(verifiedData.issues).toEqual([]);

    const tamperedFile = join(tempDir("cortex-wave32-tampered-"), "cert.json");
    writeFileSync(
      tamperedFile,
      JSON.stringify({
        certificate: { ...issuedData.certificate, reason: "tampered reason" },
      }),
    );
    const tampered = await runCli(["verify-cert", tamperedFile, "--dir", dataDir, "--json"]);
    expect(tampered.exitCode).toBe(1);
    const tamperedData = JSON.parse(tampered.stdout.trim()) as Json;
    expect(tamperedData.valid).toBe(false);
    expect((tamperedData.issues as string[]).length).toBeGreaterThan(0);
  });

  test("conflicts and prune run through runCli", async () => {
    const dataDir = tempDir("cortex-wave32-cp-");
    expect((await runCli(["init", "--dir", dataDir, "--json"])).exitCode).toBe(0);

    const listed = await runCli(["conflicts", "--dir", dataDir, "--json"]);
    expect(listed.exitCode).toBe(0);
    const listedData = JSON.parse(listed.stdout.trim()) as Json;
    expect(listedData.command).toBe("conflicts");
    expect(listedData.conflicts).toEqual([]);

    const unresolved = await runCli([
      "conflicts",
      "resolve",
      "--claim-key",
      "acme#unknown",
      "--action",
      "retract_both",
      "--reason",
      "no such claim",
      "--dir",
      dataDir,
      "--json",
    ]);
    expect(unresolved.exitCode).toBe(1);
    expect((JSON.parse(unresolved.stdout.trim()) as Json)["code"]).toBe("conflict.not_found");

    const badAction = await runCli([
      "conflicts",
      "resolve",
      "--claim-key",
      "acme#headcount",
      "--action",
      "pick_something",
      "--reason",
      "valid reason",
      "--dir",
      dataDir,
      "--json",
    ]);
    expect(badAction.exitCode).toBe(2);

    const recorded = await runCli([
      "record",
      "Ephemeral status note that must expire after its declared lifetime.",
      "--metadata",
      JSON.stringify({ ttlMs: 60_000 }),
      "--dir",
      dataDir,
      "--json",
    ]);
    expect(recorded.exitCode).toBe(0);

    const dry = await runCli(["prune", "--dry-run", "--json", "--dir", dataDir]);
    expect(dry.exitCode).toBe(0);
    const dryData = JSON.parse(dry.stdout.trim()) as Json;
    expect(dryData.command).toBe("prune");
    expect(dryData.dryRun).toBe(true);
    expect(dryData.prunedEvidenceCount).toBe(0);

    const sweep = await runCli([
      "prune",
      "--hard-forget",
      "--now",
      String(Date.now() + 30 * 86_400_000),
      "--dir",
      dataDir,
      "--json",
    ]);
    expect(sweep.exitCode).toBe(0);
    const sweepData = JSON.parse(sweep.stdout.trim()) as Json;
    expect(sweepData.dryRun).toBe(false);
    expect(sweepData.prunedEvidenceCount).toBe(1);
  });
});
