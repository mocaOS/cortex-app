/**
 * Wave 46 — community diagnostics over HTTP and CLI.
 *
 * Pins:
 *  - `GET /v1/graph/communities/diagnose` is advertised in the root descriptor,
 *    maps to `read`, is read-only and scope-clipped (`403 scope_forbidden` for
 *    a scope outside a scoped key's allowlist);
 *  - `cortex diagnose communities --json [--min-size n]` returns the same
 *    zero-LLM diagnosis from a local store;
 *  - `cortex import-v1 ... --reset-phase communities` forwards the checkpoint
 *    reset without altering existing flags/help.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  ApiKeyStore,
  CortexEngine,
  DEFAULT_PRIVATE_SCOPE_ID,
  generateKeypair,
  type PrincipalKeypair,
} from "@mocaos/cortex-core";

import { requiredRoleForHttp } from "../src/auth.ts";
import {
  createCortexHttpServer,
  runCli,
  type CliRunResult,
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
    try {
      engine.close();
    } catch {
      /* already closed */
    }
  }
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempDir(prefix = "cortex-community-diag-cli-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

function baseEnv(
  extra: Record<string, string | undefined> = {},
): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = { ...process.env, CORTEX_ALLOW_CLI: "0" };
  delete env.CORTEX_SCOPE;
  for (const [key, value] of Object.entries(extra)) {
    if (value === undefined) delete env[key];
    else env[key] = value;
  }
  return env;
}

function parseJson(result: CliRunResult): Json {
  const line = result.stdout.trim().split("\n").filter(Boolean).pop();
  if (!line) throw new Error(`no JSON output (exit ${result.exitCode}): ${result.stderr}`);
  return JSON.parse(line) as Json;
}

async function cliJson(argv: string[]): Promise<{ result: CliRunResult; data: Json }> {
  const result = await runCli([...argv, "--json"], { env: baseEnv() });
  return { result, data: parseJson(result) };
}

const SCOPE_A = "scope:diag-a";
const SCOPE_B = "scope:diag-b";

interface Runtime {
  engine: CortexEngine;
  server: CortexHttpServer;
  url: string;
  signer: PrincipalKeypair;
}

async function startServer(options: CortexHttpOptions = {}): Promise<Runtime> {
  const engine = new CortexEngine();
  engines.push(engine);
  const signer = generateKeypair("human:community-diag-server", "human");
  engine.registerPrincipal(signer);
  engine.createScope({ id: SCOPE_A, name: SCOPE_A, kind: "team" }, signer);
  engine.createScope({ id: SCOPE_B, name: SCOPE_B, kind: "team" }, signer);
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
  headers: Record<string, string> = {},
): Promise<{ status: number; json: Json }> {
  const response = await fetch(`${url}${path}`, { method, headers });
  const text = await response.text();
  return {
    status: response.status,
    json: text.trim().length > 0 ? (JSON.parse(text) as Json) : {},
  };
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

function ndjson(rows: unknown[]): string {
  return `${rows.map((row) => JSON.stringify(row)).join("\n")}\n`;
}

function writeV1Dir(dir: string): string {
  const source = join(dir, "v1lib");
  mkdirSync(source, { recursive: true });
  writeFileSync(
    join(source, "manifest.json"),
    JSON.stringify({
      version: "1.0",
      embedding_model: "cortex-ngram-hash-v2@256",
      embedding_dimension: 256,
    }),
  );
  writeFileSync(
    join(source, "documents.ndjson"),
    ndjson([{ id: "doc_1", filename: "handbook.md", content: "Onboarding week one." }]),
  );
  writeFileSync(
    join(source, "chunks.ndjson"),
    ndjson([{ id: "chunk_1", document_id: "doc_1", content: "Onboarding week one." }]),
  );
  writeFileSync(
    join(source, "communities.ndjson"),
    ndjson([
      {
        id: "comm_1",
        name: "Onboarding",
        summary: "Onboarding covers the first week.",
        source_chunk_ids: ["chunk_1"],
      },
    ]),
  );
  return source;
}

describe("GET /v1/graph/communities/diagnose", () => {
  test("descriptor + read role map the route", async () => {
    const runtime = await startServer();
    const root = await call(runtime.url, "GET", "/");
    expect(root.status).toBe(200);
    expect(root.json.routes).toContain("GET /v1/graph/communities/diagnose");
    expect(requiredRoleForHttp("GET", "/v1/graph/communities/diagnose")).toBe("read");
  });

  test("returns the read-only diagnosis and enforces scope isolation with 403", async () => {
    const runtime = await startServer();
    const headers = keyFor(runtime.engine, "diag A", [SCOPE_A]);

    const allowed = await call(
      runtime.url,
      "GET",
      `/v1/graph/communities/diagnose?scopeId=${SCOPE_A}&minCommunitySize=4`,
      headers,
    );
    expect(allowed.status).toBe(200);
    expect(allowed.json.success).toBe(true);
    expect(allowed.json.scope).toBe(SCOPE_A);
    expect(allowed.json.scopeId).toBe(SCOPE_A);
    expect(allowed.json.minCommunitySize).toBe(4);
    expect(allowed.json.storedSummaries).toEqual({
      total: 0,
      fromV1Import: 0,
      fromWorker: 0,
    });
    expect(allowed.json.detectedCommunities.minCommunitySize).toBe(4);
    expect(allowed.json.v1ImportCheckpoints.tablePresent).toBe(false);
    expect(Array.isArray(allowed.json.likelyCauses)).toBe(true);
    expect(String(allowed.json.recommendedAction)).toContain("POST /v1/enrich");

    const forbidden = await call(
      runtime.url,
      "GET",
      `/v1/graph/communities/diagnose?scopeId=${SCOPE_B}`,
      headers,
    );
    expect(forbidden.status).toBe(403);
    expect(forbidden.json.code).toBe("scope_forbidden");
    expect(forbidden.json.storedSummaries).toBeUndefined();
  });
});

describe("cortex diagnose communities CLI", () => {
  test("--json returns the zero-LLM diagnosis for the local store", async () => {
    const dir = tempDir();
    const dataDir = join(dir, "data");
    const init = await cliJson(["init", "--dir", dataDir]);
    expect(init.result.exitCode).toBe(0);

    const { result, data } = await cliJson([
      "diagnose",
      "communities",
      "--dir",
      dataDir,
      "--min-size",
      "7",
    ]);
    expect(result.exitCode).toBe(0);
    expect(result.stderr).toBe("");
    expect(data.command).toBe("diagnose");
    expect(data.subcommand).toBe("communities");
    expect(data.scopeId).toBe(DEFAULT_PRIVATE_SCOPE_ID);
    expect(data.minCommunitySize).toBe(7);
    expect(data.storedSummaries.total).toBe(0);
    expect(data.v1ImportCheckpoints.tablePresent).toBe(false);
    expect(data.likelyCauses).toContain("no_detected_communities");

    const human = await runCli(["diagnose", "communities", "--dir", dataDir], {
      env: baseEnv(),
    });
    expect(human.exitCode).toBe(0);
    expect(human.stdout).toContain("Community diagnosis");
    expect(human.stdout).toContain("zero-LLM, read-only");
    expect(human.stdout).toContain("next:");
  });

  test("unknown diagnose subject fails with a usage error", async () => {
    const dir = tempDir();
    const dataDir = join(dir, "data");
    await cliJson(["init", "--dir", dataDir]);
    const result = await runCli(["diagnose", "graphs", "--dir", dataDir, "--json"], {
      env: baseEnv(),
    });
    expect(result.exitCode).toBe(2);
    expect(parseJson(result).success).toBe(false);
  });

  test("import-v1 --reset-phase communities is accepted and reports summaries present", async () => {
    const dir = tempDir();
    const source = writeV1Dir(dir);
    const dataDir = join(dir, "data");
    await cliJson(["init", "--dir", dataDir]);

    const first = await cliJson(["import-v1", source, "--dir", dataDir]);
    expect(first.result.exitCode).toBe(0);
    expect(first.data.skippedReasons).toBeDefined();

    const reset = await cliJson([
      "import-v1",
      source,
      "--dir",
      dataDir,
      "--reset-phase",
      "communities",
    ]);
    expect(reset.result.exitCode).toBe(0);
    expect(reset.data.resetPhases).toEqual(["communities"]);
    expect(reset.data.communities).toBe(1);

    const { data } = await cliJson(["diagnose", "communities", "--dir", dataDir]);
    expect(data.storedSummaries.fromV1Import).toBe(1);
    expect(data.likelyCauses).toContain("summaries_present");
  });
});
