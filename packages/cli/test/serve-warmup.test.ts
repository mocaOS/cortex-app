/**
 * Wave 46 D-14 — opt-in `cortex serve --warmup` daemon wiring.
 *
 * Pinned through the real HTTP surface:
 *
 * 1. Starting a daemon with `warmup: true` binds and answers `/health`
 *    immediately (< 100 ms) while warm-up runs asynchronously in the
 *    background; `/health` carries additive read-only `warmup` telemetry.
 * 2. `GET /v1/warmup/status` transitions to `"ready"` with per-scope
 *    `PrewarmScopeResult` telemetry, and the first `/v1/recall` after ready
 *    hits the warm visibility cache (zero projection SQL, tiny visibilityMs).
 * 3. `close()` aborts an in-flight/queued warm-up cleanly via AbortController
 *    (status reports `"aborted"`, no lingering server/timer handles).
 */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, test } from "bun:test";

import {
  CortexEngine,
  DEFAULT_PRIVATE_SCOPE_ID,
  generateKeypair,
  type PrincipalKeypair,
} from "@mocaos/cortex-core";

import {
  createCortexHttpServer,
  type CortexHttpServer,
} from "../src/index.ts";

type Json = Record<string, any>;

const NOW = 3_000_000;
const SCOPE = "scope:w46-serve-warmup";
const MARKER = "W46-SERVEWARM-5";

const engines: CortexEngine[] = [];
const servers: CortexHttpServer[] = [];
const dirs: string[] = [];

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

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "cortex-w46-serve-warmup-"));
  dirs.push(dir);
  return dir;
}

async function seedCorpus(dbPath: string): Promise<{ engine: CortexEngine; signer: PrincipalKeypair }> {
  const seedEngine = new CortexEngine({ dbPath, now: () => NOW });
  const signer = generateKeypair("human:w46-serve", "human");
  try {
    seedEngine.registerPrincipal(signer);
    seedEngine.createScope({ id: SCOPE, name: "Serve warmup", kind: "team" }, signer);
    const inputs = Array.from({ length: 650 }, (_, index) => ({
      scopeId: SCOPE,
      content:
        index === 0
          ? `${MARKER} is the codename for the serve warmup ledger.`
          : `Filler passage ${index} about calibration schedules for the serve warmup store.`,
      sourceClass: "test",
      assertedBy: signer.principalId,
    }));
    const batch = await seedEngine.recordEvidenceBatch(inputs, signer);
    const parent = batch.records[0];
    if (parent) {
      await seedEngine.assertBeliefBatch(
        [
          {
            scopeId: SCOPE,
            kind: "fact" as const,
            claimKey: "w46.servewarm#window",
            content: `${MARKER} closes on the fourteenth day of the serve warmup window.`,
            derivedFrom: [parent.id],
            entities: [{ name: `${MARKER} Ledger` }],
          },
        ],
        signer,
      );
    }
  } finally {
    seedEngine.close();
  }
  const engine = new CortexEngine({ dbPath, now: () => NOW });
  engines.push(engine);
  return { engine, signer };
}

function startServer(engine: CortexEngine, signer: PrincipalKeypair, extra: Record<string, unknown> = {}): CortexHttpServer {
  const server = createCortexHttpServer(engine, signer, {
    host: "127.0.0.1",
    defaultScopeId: SCOPE,
    dataDir: tempDir(),
    ...extra,
  });
  servers.push(server);
  return server;
}

function isEvidenceProjection(sql: string): boolean {
  return sql.includes("crypto_shred") && /FROM\s+evidence/iu.test(sql);
}

async function capturePrepare<T>(
  engine: CortexEngine,
  fn: () => Promise<T>,
): Promise<{ result: T; sqls: string[] }> {
  const db = engine.db as unknown as { prepare(sql: string): unknown };
  const original = db.prepare.bind(engine.db);
  const sqls: string[] = [];
  db.prepare = (sql: string) => {
    sqls.push(sql);
    return original(sql);
  };
  try {
    const result = await fn();
    return { result, sqls };
  } finally {
    delete (db as { prepare?: unknown }).prepare;
  }
}

async function jsonFetch(url: string, init?: RequestInit): Promise<{ status: number; body: Json }> {
  const response = await fetch(url, init);
  const body = (await response.json()) as Json;
  return { status: response.status, body };
}

describe("W46 serve --warmup", () => {
  test("answers /health immediately, reaches status ready, and the first recall hits the warm cache", async () => {
    const dir = tempDir();
    const { engine, signer } = await seedCorpus(join(dir, "cortex.db"));
    const server = startServer(engine, signer, {
      warmup: true,
      warmupScopes: [SCOPE],
      warmupMaxScopes: 1,
    });
    const info = await server.listen(0, "127.0.0.1");
    try {
      // `/health` responds immediately even while warm-up runs in the background.
      const healthStarted = performance.now();
      const health = await jsonFetch(`${info.url}/health`);
      const healthElapsedMs = performance.now() - healthStarted;
      expect(health.status).toBe(200);
      expect(healthElapsedMs).toBeLessThan(100);
      expect(health.body.warmup).toBeDefined();
      expect(["idle", "warming", "ready"]).toContain(health.body.warmup.state);
      expect(typeof health.body.warmup.scopesWarmed).toBe("number");
      expect(typeof health.body.warmup.elapsedMs).toBe("number");

      // Poll `/v1/warmup/status` until warm-up completes.
      const deadline = Date.now() + 10_000;
      let statusBody: Json | undefined;
      while (Date.now() < deadline) {
        const status = await jsonFetch(`${info.url}/v1/warmup/status`);
        expect(status.status).toBe(200);
        statusBody = status.body;
        if (
          statusBody?.state === "ready" ||
          statusBody?.state === "aborted" ||
          statusBody?.state === "failed"
        ) {
          break;
        }
        await new Promise<void>((resolve) => setTimeout(resolve, 10));
      }
      expect(statusBody?.state).toBe("ready");
      expect(statusBody?.scopesWarmed).toBe(1);
      expect(statusBody?.scopesSkipped).toBe(0);
      expect(statusBody?.totalElapsedMs).toBeGreaterThanOrEqual(0);
      expect(Array.isArray(statusBody?.results)).toBe(true);
      expect(statusBody?.results?.[0]?.scopeId).toBe(SCOPE);
      expect(statusBody?.results?.[0]?.warmed).toBe(true);
      expect(statusBody?.results?.[0]?.evidenceRows).toBeGreaterThanOrEqual(650);

      const healthAfter = await jsonFetch(`${info.url}/health`);
      expect(healthAfter.body.warmup?.state).toBe("ready");
      expect(healthAfter.body.warmup?.scopesWarmed).toBe(1);

      // The first recall after warm-up reuses the materialized visibility maps.
      const { result: recall, sqls } = await capturePrepare(engine, () =>
        jsonFetch(`${info.url}/v1/recall`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ scope: SCOPE, query: `${MARKER} serve warmup ledger`, k: 5 }),
        }),
      );
      expect(recall.status).toBe(200);
      expect(recall.body.items?.length).toBeGreaterThan(0);
      expect(sqls.filter(isEvidenceProjection)).toEqual([]);
      expect(recall.body.stats?.phases?.visibilityMs).toBeLessThan(5);
    } finally {
      server.server.closeAllConnections?.();
      await server.close();
    }
  });

  test("warmup disabled reports idle telemetry and supports scoped status reads", async () => {
    const dir = tempDir();
    const { engine, signer } = await seedCorpus(join(dir, "cortex.db"));
    const server = startServer(engine, signer);
    try {
      const health = await server.handle(new Request("http://127.0.0.1/health"));
      expect(health.status).toBe(200);
      const body = (await health.json()) as Json;
      expect(body.warmup?.state).toBe("idle");
      expect(body.warmup?.scopesWarmed).toBe(0);

      const status = await server.handle(
        new Request("http://127.0.0.1/v1/warmup/status"),
      );
      expect(status.status).toBe(200);
      const statusBody = (await status.json()) as Json;
      expect(statusBody.state).toBe("idle");
      expect(statusBody.results).toEqual([]);
      expect(statusBody.scopesWarmed).toBe(0);
    } finally {
      await server.close();
    }
  });

  test("close() aborts a pending warm-up cleanly with no lingering server handle", async () => {
    const dir = tempDir();
    const { engine, signer } = await seedCorpus(join(dir, "cortex.db"));
    const server = startServer(engine, signer, {
      warmup: true,
      warmupScopes: [SCOPE],
      warmupMaxScopes: 1,
    });
    // Close before the deferred warm-up tick begins: the AbortController must
    // stop it and the close promise must settle quickly.
    const started = performance.now();
    await server.close();
    expect(performance.now() - started).toBeLessThan(500);
    expect(server.server.listening).toBe(false);

    const status = await server.handle(new Request("http://127.0.0.1/v1/warmup/status"));
    expect(status.status).toBe(200);
    const statusBody = (await status.json()) as Json;
    expect(statusBody.state).toBe("aborted");

    const health = await server.handle(new Request("http://127.0.0.1/health"));
    const healthBody = (await health.json()) as Json;
    expect(healthBody.warmup?.state).toBe("aborted");
  });

  test("default scope constant stays unchanged for the daemon fixture", () => {
    expect(DEFAULT_PRIVATE_SCOPE_ID).toBe("scope:private");
  });
});
