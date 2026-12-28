/**
 * Wave 93 server /v1/recall transport regressions: fail-closed restriction
 * validation before the empty-scope early return and bound-clock
 * interpretation preservation over HTTP.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  ApiKeyStore,
  CortexEngine,
  DEFAULT_PRIVATE_SCOPE_ID,
  generateKeypair,
  type PrincipalKeypair,
} from "@mocaos/cortex-core";
import {
  createCortexHttpServer,
  type CortexHttpOptions,
  type CortexHttpServer,
} from "../src/index.ts";

type Json = Record<string, any>;

const dirs: string[] = [];
const engines: CortexEngine[] = [];
const servers: CortexHttpServer[] = [];

afterEach(async () => {
  for (const server of servers.splice(0)) {
    server.server.closeAllConnections?.();
    await server.close().catch(() => undefined);
  }
  for (const engine of engines.splice(0)) {
    try { engine.close(); } catch { /* already closed */ }
  }
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "cortex-p93-server-"));
  dirs.push(dir);
  return dir;
}

interface Fixture {
  engine: CortexEngine;
  signer: PrincipalKeypair;
  server: CortexHttpServer;
}

async function setup(options: CortexHttpOptions = {}): Promise<Fixture> {
  const engine = new CortexEngine({ dbPath: ":memory:" });
  engines.push(engine);
  const signer = generateKeypair("human:p93-server", "human");
  engine.registerPrincipal(signer);
  const server = createCortexHttpServer(engine, signer, {
    host: "127.0.0.1",
    defaultScopeId: DEFAULT_PRIVATE_SCOPE_ID,
    mcpSurface: "legacy-extended",
    dataDir: tempDir(),
    ...options,
  });
  servers.push(server);
  return { engine, signer, server };
}

async function call(
  server: CortexHttpServer,
  method: string,
  path: string,
  body?: unknown,
  headers: Record<string, string> = {},
): Promise<{ status: number; json: Json }> {
  const response = await server.handle(
    new Request(`http://127.0.0.1${path}`, {
      method,
      headers: { "content-type": "application/json", ...headers },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    }),
  );
  const text = await response.text();
  return { status: response.status, json: (text.length > 0 ? JSON.parse(text) : {}) as Json };
}

function keyFor(
  engine: CortexEngine,
  name: string,
  scopes: string[],
  role: "read" | "write" | "ingest" | "admin" = "read",
): Record<string, string> {
  const created = new ApiKeyStore(engine.db).create({ name, role, scopes });
  return { "x-api-key": created.key };
}

describe("p93 server /v1/recall fail-closed restrictions", () => {
  test("malformed, conflicting and oversized labels fail closed before the empty-scope receipt", async () => {
    const fx = await setup();
    const ghostKey = keyFor(fx.engine, "p93 ghost", ["scope:p93-ghost"]);
    const tooMany = Object.fromEntries(Array.from({ length: 17 }, (_, index) => [`k${index}`, `v${index}`]));
    const invalidLabels: unknown[] = [
      { all: { team: 7 } },
      { all: { team: "ops" }, none: { team: "ops" } },
      { all: tooMany },
      { unknown: { team: "ops" } },
      { all: {} },
    ];
    for (const labels of invalidLabels) {
      const response = await call(
        fx.server,
        "POST",
        "/v1/recall",
        { query: "q", labels },
        ghostKey,
      );
      expect(response.status).toBe(400);
      expect(response.json["success"]).toBe(false);
      expect(response.json["code"]).toBe("invalid_request");
      expect(response.json["recallRestrictions"]).toBeUndefined();
    }
    // Invalid request-clock restrictions also fail closed on the empty scope.
    for (const restriction of [
      { timeZone: "Mars/Olympus" },
      { eventInterval: { start: DEFAULT_CLOCK, end: DEFAULT_CLOCK } },
      { eventInterval: { start: DEFAULT_CLOCK, end: DEFAULT_CLOCK - 1 } },
    ]) {
      const response = await call(
        fx.server,
        "POST",
        "/v1/recall",
        { query: "q", ...restriction },
        ghostKey,
      );
      expect(response.status).toBe(400);
      expect(response.json["success"]).toBe(false);
      expect(response.json["recallRestrictions"]).toBeUndefined();
    }
    // A valid restricted empty-scope request still gets the applied receipt.
    const valid = await call(
      fx.server,
      "POST",
      "/v1/recall",
      { query: "q", labels: { all: { team: "ops" } }, timeZone: "UTC" },
      ghostKey,
    );
    expect(valid.status).toBe(200);
    expect(valid.json["status"]).toBe("nothing_known");
    expect(valid.json["abstentionReason"]).toBe("scope_empty");
    expect(valid.json["recallRestrictions"]?.["schema"]).toBe("cortex/recall-restrictions@1");
    expect(valid.json["recallRestrictions"]?.["fields"]).toContain("labels");
  });

  test("HTTP recall applies restrictions and preserves timeInterpretation", async () => {
    const fx = await setup();
    const scopeId = fx.engine.createScope({ id: "scope:p93-http", name: "p93 http", kind: "team" }, fx.signer).id;
    const t = Date.UTC(2026, 11, 28, 2, 0, 0);
    await fx.engine.recordEvidence({
      scopeId,
      evidenceId: "ev-http-sales",
      content: "amber quartz policy route requires two reviewers",
      validAt: t,
      metadata: { labels: { team: "sales" } },
    }, fx.signer);
    await fx.engine.recordEvidence({
      scopeId,
      evidenceId: "ev-http-ops",
      content: "amber quartz policy route for operations",
      validAt: t,
      metadata: { labels: { team: "ops" } },
    }, fx.signer);
    const headers = keyFor(fx.engine, "p93 http key", [scopeId]);
    const response = await call(
      fx.server,
      "POST",
      "/v1/recall",
      {
        query: "amber quartz policy route today",
        k: 5,
        labels: { all: { team: "ops" } },
        referenceTime: t,
        timeZone: "America/New_York",
        eventInterval: { start: t - 1000, end: t + 1000 },
        sourceContextTokens: 64,
      },
      headers,
    );
    expect(response.status).toBe(200);
    expect(response.json["status"]).toBe("ok");
    expect(response.json["items"].map((item: Json) => item["id"])).toEqual(["ev-http-ops"]);
    expect(response.json["recallRestrictions"]?.["fields"]).toEqual([
      "referenceTime",
      "timeZone",
      "eventInterval",
      "labels",
      "sourceContextTokens",
    ]);
    expect(response.json["timeInterpretation"]).toEqual({
      referenceTime: t,
      timeZone: "America/New_York",
      anchorSource: "referenceTime",
      eventInterval: { start: t - 1000, end: t + 1000 },
      relativeWindow: {
        start: Date.UTC(2026, 11, 27, 5, 0, 0),
        end: Date.UTC(2026, 11, 28, 4, 59, 59, 999),
      },
    });
  });
});

const DEFAULT_CLOCK = Date.UTC(2026, 11, 28, 2, 0, 0);
