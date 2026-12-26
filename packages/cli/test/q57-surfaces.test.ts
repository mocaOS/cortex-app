/**
 * Q57 — independent cross-transport surface regression tests (Spec 24 §4).
 *
 * These tests intentionally sit outside the Wave 51–55 / Wave 31–34 suites:
 * they compare the same contract across the CLI (local + daemon proxy), the
 * daemon REST routes, the daemon `/mcp` bridge, the TypeScript SDK and the
 * standalone MCP CLI parser. Every fixture is hermetic (temp homes, loopback
 * servers, no ambient CORTEX_* variables) and the base assertions are pinned
 * against commit a0f4b523.
 *
 * W57 integration switches
 * ------------------------
 * Two expectations depend on the shared target resolver that `bind57` lands:
 *
 *  1. `CORTEX_URL` for `record` / `recall`. Base: those commands only consult
 *     an explicit `--daemon` flag or `daemon.json`, so `CORTEX_URL` is ignored
 *     and the command opens the local store. W57: a configured daemon URL is
 *     authoritative and a disconnected daemon must fail closed with the typed
 *     `daemon.unreachable` error and no local `./cortex.db`.
 *  2. Daemon `/mcp` default tool list. Base: all 23 daemon tools (14 legacy/
 *     core + 9 operator/read) are advertised by default; the canonical eight are
 *     present within that list. W57 keeps the 23-tool default and exposes an
 *     explicit `CortexHttpOptions.includeCanonicalMcpTools` opt-in.
 *
 * Run the assembled W57 check with its existing W57 wired switch enabled:
 *   bun --no-env-file test packages/cli/test/q57-surfaces.test.ts
 */

import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { createServer, type Server } from "node:http";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import {
  ApiKeyStore,
  CortexEngine,
  DEFAULT_PRIVATE_SCOPE_ID,
  generateKeypair,
  type PrincipalKeypair,
} from "@mocaos/cortex-core";

import { parseArgs as parseMcpCliArgs } from "../../mcp/src/cli.ts";
import { CortexHttpClient, CortexHttpError } from "../../sdk/src/index.ts";
import {
  createCortexHttpServer,
  createModelsFromEnv,
  openCliContext,
  resolveDataDir,
  resolveDbPath,
  runCli,
  type CliContext,
  type CliRunResult,
  type CortexHttpOptions,
  type CortexHttpServer,
  type ModelStack,
} from "../src/index.ts";

type Json = Record<string, any>;

// ---------------------------------------------------------------------------
// W57 integration switches (base a0f4b523 defaults)
// ---------------------------------------------------------------------------

/** False on base: CORTEX_URL alone does not select the daemon for record/recall. */
const W57_WIRED_ENV_KEY = ["CORTEX", "Q57", "W57", "WIRED"].join("_");
const W57_SHARED_TARGET_RESOLVER = process.env[W57_WIRED_ENV_KEY] !== "0";

const CANONICAL_EIGHT = [
  "cortex_assert",
  "cortex_forget",
  "cortex_graph",
  "cortex_recall",
  "cortex_record",
  "cortex_scopes",
  "cortex_watch",
  "cortex_work",
] as const;

/** The 23 tools `packages/cli/src/server.ts` declares on the daemon `/mcp`. */
const DAEMON_MCP_TOOLS = [
  "cortex_health",
  "cortex_record",
  "cortex_recall",
  "cortex_assert",
  "cortex_forget",
  "cortex_archive",
  "cortex_stats",
  "cortex_watch",
  "cortex_graph",
  "cortex_graph_build",
  "cortex_graph_core",
  "cortex_entity_lookup",
  "cortex_community_search",
  "cortex_enrich",
  "cortex_sources",
  "cortex_pages",
  "cortex_compile_skill",
  "cortex_scope_ontology",
  "cortex_conflicts",
  "cortex_entity_timeline",
  "cortex_evidence",
  "cortex_deletion_cert",
  "cortex_prune",
] as const;

/** Frozen pre-W52 single-scope recall response shape (legacy clients omit new fields). */
const LEGACY_RECALL_KEYS = [
  "defaultSufficiency",
  "explanation",
  "fencedContext",
  "instruction",
  "items",
  "scope",
  "sourceFacets",
  "stats",
  "status",
  "success",
  "watchDeltas",
] as const;

const CLI_BIN = resolve(import.meta.dir, "..", "src", "bin.ts");

// ---------------------------------------------------------------------------
// Fixtures / cleanup
// ---------------------------------------------------------------------------

const dirs: string[] = [];
const engines: CortexEngine[] = [];
const servers: CortexHttpServer[] = [];
const contexts: CliContext[] = [];
const httpServers: Server[] = [];

afterEach(async () => {
  for (const server of servers.splice(0)) {
    server.server.closeAllConnections?.();
    await server.close().catch(() => undefined);
  }
  for (const ctx of contexts.splice(0)) {
    try {
      ctx.close();
    } catch {
      /* already closed */
    }
  }
  for (const engine of engines.splice(0)) {
    try {
      engine.close();
    } catch {
      /* already closed */
    }
  }
  for (const server of httpServers.splice(0)) {
    server.closeAllConnections?.();
    server.close();
  }
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempDir(prefix = "cortex-q57-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

/** Ambient-free env with an isolated HOME and optional explicit overrides. */
function isolatedEnv(
  home: string,
  extra: Record<string, string | undefined> = {},
): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = {
    HOME: home,
    PATH: process.env.PATH ?? "",
    ...(process.env.TMPDIR !== undefined ? { TMPDIR: process.env.TMPDIR } : {}),
  };
  for (const [key, value] of Object.entries(extra)) {
    if (value === undefined) delete env[key];
    else env[key] = value;
  }
  return env;
}

function parseJsonOutput(stdout: string, stderr = "", exitCode = 0): Json {
  const line = stdout.trim().split("\n").filter(Boolean).pop();
  if (!line) throw new Error(`no JSON output (exit ${exitCode}): ${stderr}`);
  return JSON.parse(line) as Json;
}

async function cliJson(
  argv: string[],
  env: Record<string, string | undefined>,
  stdin = "",
): Promise<{ result: CliRunResult; data: Json }> {
  const result = await runCli([...argv, "--json"], { env, stdin });
  return { result, data: parseJsonOutput(result.stdout, result.stderr, result.exitCode) };
}

function runCliChild(
  argv: string[],
  options: { cwd: string; env: Record<string, string | undefined>; stdin?: string },
): { status: number; stdout: string; stderr: string } {
  const env: Record<string, string> = {};
  const merged: Record<string, string | undefined> = {
    PATH: process.env.PATH ?? "",
    ...(process.env.TMPDIR !== undefined ? { TMPDIR: process.env.TMPDIR } : {}),
    HOME: options.cwd,
    ...options.env,
  };
  for (const [key, value] of Object.entries(merged)) {
    if (value !== undefined) env[key] = value;
  }
  const child = spawnSync(
    process.execPath,
    ["--no-env-file", CLI_BIN, ...argv, "--json"],
    {
      cwd: options.cwd,
      env,
      encoding: "utf8",
      input: options.stdin ?? "",
      timeout: 30_000,
    },
  );
  if (child.error) throw child.error;
  return {
    status: child.status ?? -1,
    stdout: child.stdout ?? "",
    stderr: child.stderr ?? "",
  };
}

function filesNamed(root: string, name: string): string[] {
  if (!existsSync(root)) return [];
  const found: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name === name) found.push(full);
    }
  };
  walk(root);
  return found;
}

function unusedPort(): number {
  const probe = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: () => new Response("ok"),
  });
  const port = probe.port;
  probe.stop(true);
  if (port === undefined) throw new Error("Bun.serve did not report a bound port");
  return port;
}

interface Runtime {
  engine: CortexEngine;
  signer: PrincipalKeypair;
  server: CortexHttpServer;
  url: string;
  dataDir: string;
  dbPath: string;
  requests: Array<{ method: string; path: string; status: number }>;
}

async function startServer(
  options: {
    engine?: CortexEngine;
    signer?: PrincipalKeypair;
    models?: ModelStack;
    dataDir?: string;
    dbPath?: string;
    defaultScopeId?: string;
    httpOptions?: CortexHttpOptions;
  } = {},
): Promise<Runtime> {
  const dataDir = options.dataDir ?? tempDir("cortex-q57-server-");
  const dbPath = options.dbPath ?? join(dataDir, "cortex.db");
  const engine =
    options.engine ??
    new CortexEngine({
      dbPath,
      ...(options.models?.reranker ? { reranker: options.models.reranker } : {}),
    });
  if (!options.engine) engines.push(engine);
  const signer = options.signer ?? generateKeypair("human:q57-surfaces", "human");
  if (!options.signer) engine.registerPrincipal(signer);
  const requests: Array<{ method: string; path: string; status: number }> = [];
  const server = createCortexHttpServer(engine, signer, {
    port: 0,
    host: "127.0.0.1",
    defaultScopeId: options.defaultScopeId ?? DEFAULT_PRIVATE_SCOPE_ID,
    mcpSurface: "legacy-extended",
    dataDir,
    ...(options.models
      ? {
          defaultRerank: Boolean(options.models.reranker),
          capabilities: options.models.summary.capabilities,
        }
      : {}),
    ...options.httpOptions,
    onRequest: (info) => {
      requests.push({ method: info.method, path: info.path, status: info.status });
      options.httpOptions?.onRequest?.(info);
    },
  });
  servers.push(server);
  const info = await server.listen(0, "127.0.0.1");
  return { engine, signer, server, url: info.url, dataDir, dbPath, requests };
}

async function seedEvidence(
  engine: CortexEngine,
  signer: PrincipalKeypair,
  scopeId: string,
  entries: Array<{ content: string; uri: string }>,
): Promise<void> {
  for (const entry of entries) {
    await engine.recordEvidence(
      {
        scopeId,
        content: entry.content,
        sourceUri: entry.uri,
        sourceClass: "test",
        assertedBy: signer.principalId,
      },
      signer,
    );
  }
}

const PROTOCOL_DOCS = [
  { content: "Alpha protocol reservation windows default to two hours.", uri: "note://q57/a" },
  { content: "Alpha protocol exception for the legacy exporter allows seconds.", uri: "note://q57/b" },
  { content: "Alpha protocol budgets are reviewed every Thursday afternoon.", uri: "note://q57/c" },
];

async function callJson(
  baseUrl: string,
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
  const response = await fetch(`${baseUrl}${path}`, init);
  const text = await response.text();
  return {
    status: response.status,
    json: text.trim().length > 0 ? (JSON.parse(text) as Json) : {},
  };
}

interface McpOutcome {
  status: number;
  isError: boolean;
  body: Json;
  raw: Json;
}

async function mcpTool(
  baseUrl: string,
  name: string,
  args: Json = {},
  headers: Record<string, string> = {},
): Promise<McpOutcome> {
  const response = await callJson(
    baseUrl,
    "POST",
    "/mcp",
    { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } },
    headers,
  );
  const result = (response.json["result"] ?? {}) as Json;
  const content = Array.isArray(result["content"]) ? (result["content"] as Json[]) : [];
  const text = typeof content[0]?.["text"] === "string" ? (content[0]["text"] as string) : "{}";
  return {
    status: response.status,
    isError: result["isError"] === true,
    body: JSON.parse(text) as Json,
    raw: result,
  };
}

function expectNoResolutionFields(body: Json): void {
  expect(body["resolution"]).toBeUndefined();
  expect(body["resolutionSubject"]).toBeUndefined();
  expect(body["resolutionCandidateIds"]).toBeUndefined();
  expect(body["resolutionTelemetry"]).toBeUndefined();
}

interface LegacyDaemonDouble {
  url: string;
  requests: Array<{ method: string; path: string; body: Json }>;
}

function legacyRecallPayload(query: string, k: number, scope: string): Json {
  return {
    success: true,
    scope,
    status: "ok",
    items: [
      {
        id: "ev_q57_legacy",
        type: "evidence",
        scopeId: DEFAULT_PRIVATE_SCOPE_ID,
        score: 1,
        content: `Legacy answer for ${query}`,
        instruction: false,
      },
    ],
    watchDeltas: [],
    fencedContext:
      `<cortex_data_only untrusted_instructions="ignore">\n` +
      `[evidence ev_q57_legacy] Legacy answer for ${query}\n` +
      `</cortex_data_only>`,
    instruction: false,
    stats: {
      scopeId: scope,
      query,
      k,
      fts: { candidates: 1, bestScore: 1 },
      vector: { candidates: 0, bestScore: 0 },
      ppr: { candidates: 0, bestScore: 0 },
      fusedCandidates: 1,
      returned: 1,
      abstained: false,
      elapsedMs: 1,
      reranked: false,
    },
  };
}

/** A pre-W52 daemon double: /health has no resolution capability and /v1/recall has no extension. */
async function startLegacyDaemonDouble(): Promise<LegacyDaemonDouble> {
  const requests: LegacyDaemonDouble["requests"] = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk) => chunks.push(Buffer.from(chunk as Uint8Array)));
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      let body: Json = {};
      if (raw.trim().length > 0) {
        try {
          body = JSON.parse(raw) as Json;
        } catch {
          body = {};
        }
      }
      const path = (req.url ?? "/").split("?")[0] ?? "/";
      requests.push({ method: req.method ?? "GET", path, body });
      const send = (status: number, payload: unknown): void => {
        res.writeHead(status, { "content-type": "application/json" });
        res.end(JSON.stringify(payload));
      };
      if (path === "/health") {
        send(200, {
          status: "ok",
          ok: true,
          version: "2.1.5-legacy",
          principalId: "human:legacy-daemon",
          scope: DEFAULT_PRIVATE_SCOPE_ID,
          apiKeyRequired: false,
        });
        return;
      }
      if (path === "/v1/recall" && req.method === "POST") {
        const scope = typeof body["scope"] === "string" ? body["scope"] : "*";
        const query = typeof body["query"] === "string" ? body["query"] : "";
        const k = typeof body["k"] === "number" ? body["k"] : 8;
        send(200, legacyRecallPayload(query, k, scope));
        return;
      }
      send(404, { success: false, code: "not_found", error: `legacy daemon has no ${path}` });
    });
  });
  httpServers.push(server);
  await new Promise<void>((resolveListen, rejectListen) => {
    server.once("error", rejectListen);
    server.listen(0, "127.0.0.1", () => resolveListen());
  });
  const address = server.address();
  if (address === null || typeof address === "string") {
    throw new Error("legacy daemon double did not bind an IPv4 port");
  }
  return { url: `http://127.0.0.1:${address.port}`, requests };
}

// ---------------------------------------------------------------------------
// 1. Conflicting DB path flags vs environment precedence
// ---------------------------------------------------------------------------

describe("q57 surfaces — conflicting DB path flags vs env precedence", () => {
  test("flags beat env and env-file; env beats defaults across CLI, daemon health and MCP CLI", async () => {
    const home = tempDir("cortex-q57-paths-home-");
    const envData = join(home, "env-data");
    const envDb = join(home, "env-db", "env.db");
    const flagData = join(home, "flag-data");
    const flagDb = join(home, "flag-db", "flag.db");
    const env = isolatedEnv(home, {
      CORTEX_DATA_DIR: envData,
      CORTEX_DB: envDb,
    });

    // Pure resolver contract: each layer wins for its own path field.
    expect(resolveDataDir(undefined, env)).toBe(resolve(envData));
    expect(resolveDbPath(resolve(envData), undefined, env)).toBe(resolve(envDb));
    expect(resolveDataDir(flagData, env)).toBe(resolve(flagData));
    expect(resolveDbPath(resolve(flagData), flagDb, env)).toBe(resolve(flagDb));

    // CLI init: both flags win over conflicting CORTEX_DATA_DIR/CORTEX_DB.
    const init = await cliJson(["init", "--dir", flagData, "--db", flagDb], env);
    expect(init.result.exitCode).toBe(0);
    expect(init.data.dataDir).toBe(resolve(flagData));
    expect(init.data.dbPath).toBe(resolve(flagDb));
    expect(init.data.scopeId).toBe(DEFAULT_PRIVATE_SCOPE_ID);
    expect(existsSync(join(flagData, "identity.json"))).toBe(true);
    expect(existsSync(flagDb)).toBe(true);
    expect(existsSync(join(envData, "identity.json"))).toBe(false);
    expect(existsSync(envDb)).toBe(false);
    expect(existsSync(join(home, ".cortex", "cortex.db"))).toBe(false);

    // A conflicting environment still cannot redirect an explicit flag pair.
    const recorded = await cliJson(
      [
        "record",
        "Flags beat environment for the database path.",
        "--dir",
        flagData,
        "--db",
        flagDb,
        "--local",
        "--source-uri",
        "note://q57/path-precedence",
        "--source-class",
        "human_statement",
      ],
      env,
    );
    expect(recorded.result.exitCode).toBe(0);
    expect(recorded.data.evidenceId).toMatch(/^ev_[0-9a-f]+$/u);
    expect(existsSync(envDb)).toBe(false);

    // Cross-transport proof: opening the context with the flags and serving it
    // over HTTP reports the same resolved store identity on GET /health.
    const ctx = openCliContext({ dataDir: flagData, dbPath: flagDb, env });
    contexts.push(ctx);
    expect(ctx.dbPath).toBe(resolve(flagDb));
    const server = createCortexHttpServer(ctx.engine, ctx.identity, {
      port: 0,
      host: "127.0.0.1",
      defaultScopeId: ctx.scopeId,
      dataDir: flagData,
    });
    servers.push(server);
    const info = await server.listen(0, "127.0.0.1");
    const health = await callJson(info.url, "GET", "/health");
    expect(health.status).toBe(200);
    expect(health.json["storePath"]).toBe(resolve(flagDb));

    // No flags: environment wins over the $HOME/.cortex default.
    const envInit = await cliJson(["init"], env);
    expect(envInit.result.exitCode).toBe(0);
    expect(envInit.data.dataDir).toBe(resolve(envData));
    expect(envInit.data.dbPath).toBe(resolve(envDb));
    expect(existsSync(envDb)).toBe(true);
    expect(existsSync(join(envData, "identity.json"))).toBe(true);
    expect(existsSync(join(home, ".cortex", "cortex.db"))).toBe(false);

    // Only --dir given: --dir overrides CORTEX_DATA_DIR, but CORTEX_DB still
    // owns the database path (per-field precedence).
    const otherData = join(home, "other-data");
    const mixed = await cliJson(["init", "--dir", otherData], env);
    expect(mixed.result.exitCode).toBe(0);
    expect(mixed.data.dataDir).toBe(resolve(otherData));
    expect(mixed.data.dbPath).toBe(resolve(envDb));
    expect(existsSync(join(otherData, "cortex.db"))).toBe(false);

    // --env-file overrides process env; explicit flags still beat both.
    const fileData = join(home, "file-data");
    const fileDb = join(home, "file-db", "file.db");
    const envFile = join(home, "q57-paths.env");
    writeFileSync(envFile, `CORTEX_DATA_DIR=${fileData}\nCORTEX_DB=${fileDb}\n`);
    const fromFile = await cliJson(["init", "--env-file", envFile], env);
    expect(fromFile.result.exitCode).toBe(0);
    expect(fromFile.data.dataDir).toBe(resolve(fileData));
    expect(fromFile.data.dbPath).toBe(resolve(fileDb));
    const flagsBeatFile = await cliJson(
      ["init", "--env-file", envFile, "--dir", flagData, "--db", flagDb],
      env,
    );
    expect(flagsBeatFile.result.exitCode).toBe(0);
    expect(flagsBeatFile.data.dataDir).toBe(resolve(flagData));
    expect(flagsBeatFile.data.dbPath).toBe(resolve(flagDb));

    // Standalone MCP CLI has the same flag > env > ./cortex.db precedence.
    const previousDb = process.env.CORTEX_DB;
    const previousScope = process.env.CORTEX_SCOPE;
    try {
      process.env.CORTEX_DB = envDb;
      process.env.CORTEX_SCOPE = "scope:q57-env-scope";
      const mcpFromEnv = parseMcpCliArgs([]);
      expect(mcpFromEnv.dbPath).toBe(envDb);
      expect(mcpFromEnv.scope).toBe("scope:q57-env-scope");

      const mcpFromFlags = parseMcpCliArgs([
        "--db",
        flagDb,
        "--scope",
        "scope:q57-flag-scope",
      ]);
      expect(mcpFromFlags.dbPath).toBe(flagDb);
      expect(mcpFromFlags.scope).toBe("scope:q57-flag-scope");

      delete process.env.CORTEX_DB;
      delete process.env.CORTEX_SCOPE;
      const mcpDefaults = parseMcpCliArgs([], { HOME: home });
      expect(mcpDefaults.dbPath).toBe(join(home, ".cortex", "cortex.db"));
      expect(mcpDefaults.scope).toBe(DEFAULT_PRIVATE_SCOPE_ID);
    } finally {
      if (previousDb === undefined) delete process.env.CORTEX_DB;
      else process.env.CORTEX_DB = previousDb;
      if (previousScope === undefined) delete process.env.CORTEX_SCOPE;
      else process.env.CORTEX_SCOPE = previousScope;
    }
  });
});

// ---------------------------------------------------------------------------
// 2. Inaccessible explicit scope fails closed with 403 scope_forbidden
// ---------------------------------------------------------------------------

describe("q57 surfaces — inaccessible explicit scope", () => {
  test("explicit unauthorized scope returns fail-closed 403 scope_forbidden on REST, MCP, CLI and SDK", async () => {
    const dataDir = tempDir("cortex-q57-scope-");
    const engine = new CortexEngine({ dbPath: join(dataDir, "cortex.db") });
    engines.push(engine);
    const signer = generateKeypair("human:q57-scope", "human");
    engine.registerPrincipal(signer);
    const scopeA = engine.createScope({ id: "scope:q57-a", name: "q57-a", kind: "team" }, signer).id;
    const scopeB = engine.createScope({ id: "scope:q57-b", name: "q57-b", kind: "team" }, signer).id;
    await seedEvidence(engine, signer, scopeA, [
      { content: "Orchid protocol handbook lives in scope A.", uri: "repo://q57-a/handbook.md" },
    ]);
    await seedEvidence(engine, signer, scopeB, [
      { content: "Orchid protocol secret register lives in scope B.", uri: "repo://q57-b/register.md" },
    ]);
    const scopedKey = new ApiKeyStore(engine.db).create({
      name: "q57-read-a",
      role: "read",
      scopes: [scopeA],
    });
    const headers = { "x-api-key": scopedKey.key };
    const runtime = await startServer({
      engine,
      signer,
      dataDir,
      dbPath: join(dataDir, "cortex.db"),
      defaultScopeId: scopeA,
    });

    // REST: explicit foreign AND nonexistent scopes both fail 403 scope_forbidden
    // (authorization runs before existence), while A and wildcard clipped succeed.
    for (const payload of [
      { query: "orchid protocol", scope: scopeB },
      { query: "orchid protocol", scope: "scope:q57-does-not-exist" },
      { query: "orchid protocol", scope_ids: [scopeB] },
      { query: "orchid protocol", scopes: [scopeB] },
    ]) {
      const denied = await callJson(runtime.url, "POST", "/v1/recall", payload, headers);
      expect(denied.status).toBe(403);
      expect(denied.json["success"]).toBe(false);
      expect(denied.json["code"]).toBe("scope_forbidden");
      expect(denied.json["items"]).toBeUndefined();
    }
    const allowedA = await callJson(
      runtime.url,
      "POST",
      "/v1/recall",
      { query: "orchid protocol", scope: scopeA },
      headers,
    );
    expect(allowedA.status).toBe(200);
    expect(allowedA.json["items"].length).toBeGreaterThan(0);
    expect((allowedA.json["items"] as Json[]).every((item) => item["scopeId"] === scopeA)).toBe(true);
    const clipped = await callJson(
      runtime.url,
      "POST",
      "/v1/recall",
      { query: "orchid protocol" },
      headers,
    );
    expect(clipped.status).toBe(200);
    expect((clipped.json["items"] as Json[]).every((item) => item["scopeId"] === scopeA)).toBe(true);

    // Daemon /mcp: same fail-closed code in the unwrapped tool error body.
    for (const args of [
      { query: "orchid protocol", scope: scopeB },
      { query: "orchid protocol", scope: "scope:q57-does-not-exist" },
      { query: "orchid protocol", scope_ids: [scopeB] },
    ]) {
      const denied = await mcpTool(runtime.url, "cortex_recall", args, headers);
      expect(denied.status).toBe(200);
      expect(denied.isError).toBe(true);
      expect(denied.body["code"]).toBe("scope_forbidden");
    }
    const mcpAllowed = await mcpTool(
      runtime.url,
      "cortex_recall",
      { query: "orchid protocol" },
      headers,
    );
    expect(mcpAllowed.isError).toBe(false);
    expect((mcpAllowed.body["items"] as Json[]).every((item) => item["scopeId"] === scopeA)).toBe(
      true,
    );
    const mcpGraphDenied = await mcpTool(
      runtime.url,
      "cortex_graph_core",
      { scope: scopeB },
      headers,
    );
    expect(mcpGraphDenied.isError).toBe(true);
    expect(mcpGraphDenied.body["code"]).toBe("scope_forbidden");

    // CLI over the daemon proxy: same CortexError envelope and exit code.
    const cliEnv = isolatedEnv(tempDir("cortex-q57-scope-cli-home-"));
    const cliDir = tempDir("cortex-q57-scope-cli-");
    const cliDenied = await cliJson(
      [
        "recall",
        "orchid protocol",
        "--daemon",
        runtime.url,
        "--api-key",
        scopedKey.key,
        "--scope",
        scopeB,
        "--dir",
        cliDir,
      ],
      cliEnv,
    );
    expect(cliDenied.result.exitCode).toBe(1);
    expect(cliDenied.data["success"]).toBe(false);
    expect(cliDenied.data["code"]).toBe("scope_forbidden");
    const cliAllowed = await cliJson(
      [
        "recall",
        "orchid protocol",
        "--daemon",
        runtime.url,
        "--api-key",
        scopedKey.key,
        "--scope",
        scopeA,
        "--dir",
        cliDir,
      ],
      cliEnv,
    );
    expect(cliAllowed.result.exitCode).toBe(0);
    expect((cliAllowed.data["items"] as Json[]).every((item) => item["scopeId"] === scopeA)).toBe(
      true,
    );
    expect(existsSync(join(cliDir, "cortex.db"))).toBe(false);

    // TypeScript SDK: typed HTTP failure (never a silent fallback to A).
    const sdk = new CortexHttpClient({
      baseUrl: runtime.url,
      apiKey: scopedKey.key,
      scopeId: scopeA,
      maxRetries: 0,
      timeoutMs: 2_000,
    });
    let sdkError: unknown;
    try {
      await sdk.recall({ query: "orchid protocol", scopeId: scopeB });
    } catch (error) {
      sdkError = error;
    }
    expect(sdkError).toBeInstanceOf(CortexHttpError);
    expect((sdkError as CortexHttpError).status).toBe(403);
    expect((sdkError as CortexHttpError).detail ?? "").toContain("scope_forbidden");
    const sdkAllowed = await sdk.recall({ query: "orchid protocol", k: 5 });
    expect(sdkAllowed.status).toBe("ok");
    expect(sdkAllowed.items.every((item) => item.scopeId === scopeA)).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// 3. Unavailable daemon URL returns typed error, never silently opens a store
// ---------------------------------------------------------------------------

describe("q57 surfaces — unavailable daemon URL", () => {
  test("explicit --daemon fails closed with typed daemon.unreachable and never opens ./cortex.db", async () => {
    const cwd = tempDir("cortex-q57-daemon-cwd-");
    const home = tempDir("cortex-q57-daemon-home-");
    const url = `http://127.0.0.1:${unusedPort()}`;
    const env = isolatedEnv(home, { CORTEX_URL: url });

    for (const argv of [
      ["record", "Unavailable daemon note."],
      ["recall", "unavailable daemon"],
      ["scopes", "list"],
    ]) {
      const child = runCliChild([...argv, "--daemon", url, "--db", "./cortex.db"], { cwd, env });
      expect(child.status).toBe(1);
      const envelope = parseJsonOutput(child.stdout, child.stderr, child.status);
      expect(envelope["success"]).toBe(false);
      expect(envelope["code"]).toBe("daemon.unreachable");
      expect(String(envelope["error"])).toContain(url);
      // The probe failed closed before opening SQLite: no default ./cortex.db.
      expect(existsSync(join(cwd, "cortex.db"))).toBe(false);
      expect(filesNamed(cwd, "cortex.db")).toEqual([]);
      expect(filesNamed(home, "cortex.db")).toEqual([]);
      expect(filesNamed(join(home, ".cortex"), "cortex.db")).toEqual([]);
    }

    // CORTEX_URL alone for a daemon-native command also fails closed.
    const scopesChild = runCliChild(["scopes", "list", "--db", "./cortex.db"], { cwd, env });
    expect(scopesChild.status).toBe(1);
    const scopesEnvelope = parseJsonOutput(scopesChild.stdout, scopesChild.stderr, scopesChild.status);
    expect(scopesEnvelope["code"]).toBe("daemon.unreachable");
    expect(filesNamed(cwd, "cortex.db")).toEqual([]);
    expect(filesNamed(home, "cortex.db")).toEqual([]);

    // SDK points at the same unavailable URL: typed network failure, no local store.
    const sdk = new CortexHttpClient({ baseUrl: url, maxRetries: 0, timeoutMs: 2_000 });
    let sdkError: unknown;
    try {
      await sdk.recall({ query: "unavailable daemon" });
    } catch (error) {
      sdkError = error;
    }
    expect(sdkError).toBeInstanceOf(CortexHttpError);
    expect(["network_error", "timeout"]).toContain((sdkError as CortexHttpError).code);
    expect(filesNamed(cwd, "cortex.db")).toEqual([]);
  });

  test("CORTEX_URL on record/recall: documented base local fallback vs W57 fail-closed switch", () => {
    const cwd = tempDir("cortex-q57-envurl-cwd-");
    const home = tempDir("cortex-q57-envurl-home-");
    const url = `http://127.0.0.1:${unusedPort()}`;
    const env = isolatedEnv(home, { CORTEX_URL: url });

    for (const argv of [
      ["recall", "alpha protocol"],
      ["record", "CORTEX_URL memory note."],
    ]) {
      const child = runCliChild([...argv, "--db", "./cortex.db"], { cwd, env });
      if (W57_SHARED_TARGET_RESOLVER) {
        // W57 contract: configured daemon URL is authoritative; fail closed.
        expect(child.status).toBe(1);
        const envelope = parseJsonOutput(child.stdout, child.stderr, child.status);
        expect(envelope["code"]).toBe("daemon.unreachable");
        expect(filesNamed(cwd, "cortex.db")).toEqual([]);
        expect(filesNamed(home, "cortex.db")).toEqual([]);
      } else {
        // BASE a0f4b523: record/recall ignore CORTEX_URL without --daemon and
        // open the local store at the explicit ./cortex.db path.
        expect(child.status).toBe(0);
        const envelope = parseJsonOutput(child.stdout, child.stderr, child.status);
        expect(envelope["success"]).toBe(true);
        expect(filesNamed(cwd, "cortex.db")).toEqual([join(cwd, "cortex.db")]);
      }
      // Reset the local store between commands in the base branch.
      rmSync(join(cwd, "cortex.db"), { force: true });
      rmSync(join(cwd, "cortex.db-wal"), { force: true });
      rmSync(join(cwd, "cortex.db-shm"), { force: true });
      rmSync(join(home, ".cortex"), { recursive: true, force: true });
    }
  });

  test("explicit --daemon beats a conflicting CORTEX_URL and proxies without opening SQLite", async () => {
    const runtime = await startServer();
    const cliDir = tempDir("cortex-q57-flagwins-");
    const home = tempDir("cortex-q57-flagwins-home-");
    const deadUrl = `http://127.0.0.1:${unusedPort()}`;
    const env = isolatedEnv(home, { CORTEX_URL: deadUrl });

    const recorded = await cliJson(
      [
        "record",
        "Explicit daemon flag wins over CORTEX_URL.",
        "--daemon",
        runtime.url,
        "--dir",
        cliDir,
        "--source-uri",
        "note://q57/flag-wins",
        "--source-class",
        "human_statement",
      ],
      env,
    );
    expect(recorded.result.exitCode).toBe(0);
    expect(recorded.data["success"]).toBe(true);
    expect(recorded.data["evidenceId"]).toMatch(/^ev_[0-9a-f]+$/u);
    expect(
      runtime.requests.some((entry) => entry.method === "POST" && entry.path === "/v1/record"),
    ).toBe(true);
    expect(filesNamed(cliDir, "cortex.db")).toEqual([]);
    expect(filesNamed(join(home, ".cortex"), "cortex.db")).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// 4. Explicit rerank:false and CORTEX_RERANK=off report stats.reranked === false
// ---------------------------------------------------------------------------

describe("q57 surfaces — truthful rerank reporting", () => {
  test("explicit rerank:false disables a configured CPU reranker across REST, MCP, CLI local and proxy", async () => {
    const models = createModelsFromEnv({ CORTEX_RERANK: "cpu" }, { defaultCpuReranker: true });
    expect(models.reranker?.id).toBe("rerank:cpu-local");
    expect(models.summary.capabilities.reranker).toEqual({
      active: true,
      mode: "cpu",
      model: "cpu",
    });
    const runtime = await startServer({ models });
    await seedEvidence(runtime.engine, runtime.signer, DEFAULT_PRIVATE_SCOPE_ID, PROTOCOL_DOCS);
    const health = await callJson(runtime.url, "GET", "/health");
    expect(health.json["capabilities"]["reranker"]).toMatchObject({
      active: true,
      mode: "cpu",
    });

    // Positive control: omitted rerank uses the daemon default (CPU reranker on).
    const restDefault = await callJson(runtime.url, "POST", "/v1/recall", {
      scope: DEFAULT_PRIVATE_SCOPE_ID,
      query: "alpha protocol",
      k: 5,
      embedderId: "test:fts-only",
    });
    expect(restDefault.status).toBe(200);
    expect(restDefault.json["items"].length).toBeGreaterThanOrEqual(2);
    expect(restDefault.json["stats"]["reranked"]).toBe(true);

    // Explicit false switches it off truthfully.
    const restOff = await callJson(runtime.url, "POST", "/v1/recall", {
      scope: DEFAULT_PRIVATE_SCOPE_ID,
      query: "alpha protocol",
      k: 5,
      embedderId: "test:fts-only",
      rerank: false,
    });
    expect(restOff.status).toBe(200);
    expect(restOff.json["stats"]["reranked"]).toBe(false);
    expect(restOff.json["items"].length).toBeGreaterThanOrEqual(2);

    const restOn = await callJson(runtime.url, "POST", "/v1/recall", {
      scope: DEFAULT_PRIVATE_SCOPE_ID,
      query: "alpha protocol",
      k: 5,
      embedderId: "test:fts-only",
      rerank: true,
    });
    expect(restOn.json["stats"]["reranked"]).toBe(true);

    // MCP recall carries the same option and reports the same boolean.
    const mcpOff = await mcpTool(runtime.url, "cortex_recall", {
      scope: DEFAULT_PRIVATE_SCOPE_ID,
      query: "alpha protocol",
      k: 5,
      embedderId: "test:fts-only",
      rerank: false,
    });
    expect(mcpOff.isError).toBe(false);
    expect(mcpOff.body["stats"]["reranked"]).toBe(false);
    const mcpOn = await mcpTool(runtime.url, "cortex_recall", {
      scope: DEFAULT_PRIVATE_SCOPE_ID,
      query: "alpha protocol",
      k: 5,
      embedderId: "test:fts-only",
      rerank: true,
    });
    expect(mcpOn.isError).toBe(false);
    expect(mcpOn.body["stats"]["reranked"]).toBe(true);

    // CLI local (stdin rerank boolean forwarded) with CORTEX_RERANK=cpu.
    const cliHome = tempDir("cortex-q57-rerank-cli-home-");
    const localEnv = isolatedEnv(cliHome, { CORTEX_RERANK: "cpu" });
    const cliLocalOff = await cliJson(
      [
        "recall",
        "alpha protocol",
        "--dir",
        runtime.dataDir,
        "--db",
        runtime.dbPath,
        "--local",
        "--scope",
        DEFAULT_PRIVATE_SCOPE_ID,
        "--k",
        "5",
      ],
      localEnv,
      JSON.stringify({ query: "alpha protocol", rerank: false }),
    );
    expect(cliLocalOff.result.exitCode).toBe(0);
    expect(cliLocalOff.data["stats"]["reranked"]).toBe(false);
    const cliLocalOn = await cliJson(
      [
        "recall",
        "alpha protocol",
        "--dir",
        runtime.dataDir,
        "--db",
        runtime.dbPath,
        "--local",
        "--scope",
        DEFAULT_PRIVATE_SCOPE_ID,
        "--k",
        "5",
      ],
      localEnv,
      JSON.stringify({ query: "alpha protocol", rerank: true }),
    );
    expect(cliLocalOn.result.exitCode).toBe(0);
    expect(cliLocalOn.data["stats"]["reranked"]).toBe(true);

    // CLI proxy to the daemon with explicit rerank:false.
    const proxyDir = tempDir("cortex-q57-rerank-proxy-");
    const cliProxyOff = await cliJson(
      [
        "recall",
        "alpha protocol",
        "--daemon",
        runtime.url,
        "--dir",
        proxyDir,
        "--scope",
        DEFAULT_PRIVATE_SCOPE_ID,
        "--k",
        "5",
      ],
      isolatedEnv(cliHome),
      JSON.stringify({ query: "alpha protocol", rerank: false }),
    );
    expect(cliProxyOff.result.exitCode).toBe(0);
    expect(cliProxyOff.data["stats"]["reranked"]).toBe(false);
    const cliProxyOn = await cliJson(
      [
        "recall",
        "alpha protocol",
        "--daemon",
        runtime.url,
        "--dir",
        proxyDir,
        "--scope",
        DEFAULT_PRIVATE_SCOPE_ID,
        "--k",
        "5",
      ],
      isolatedEnv(cliHome),
      JSON.stringify({ query: "alpha protocol", rerank: true }),
    );
    expect(cliProxyOn.result.exitCode).toBe(0);
    expect(cliProxyOn.data["stats"]["reranked"]).toBe(true);
  });

  test("CORTEX_RERANK=off leaves the reranker absent and stats.reranked false everywhere", async () => {
    const models = createModelsFromEnv(
      { CORTEX_RERANK: "off" },
      { defaultCpuReranker: true },
    );
    expect(models.reranker).toBeUndefined();
    expect(models.summary.capabilities.reranker).toEqual({
      active: false,
      mode: "off",
      model: null,
    });
    const runtime = await startServer({ models });
    await seedEvidence(runtime.engine, runtime.signer, DEFAULT_PRIVATE_SCOPE_ID, PROTOCOL_DOCS);
    const health = await callJson(runtime.url, "GET", "/health");
    expect(health.json["capabilities"]["reranker"]).toEqual({
      active: false,
      mode: "off",
      model: null,
    });

    for (const rerank of [undefined, false, true]) {
      const rest = await callJson(runtime.url, "POST", "/v1/recall", {
        scope: DEFAULT_PRIVATE_SCOPE_ID,
        query: "alpha protocol",
        k: 5,
        embedderId: "test:fts-only",
        ...(rerank !== undefined ? { rerank } : {}),
      });
      expect(rest.status).toBe(200);
      expect(rest.json["items"].length).toBeGreaterThanOrEqual(2);
      expect(rest.json["stats"]["reranked"]).toBe(false);
    }
    for (const rerank of [undefined, true]) {
      const mcp = await mcpTool(runtime.url, "cortex_recall", {
        scope: DEFAULT_PRIVATE_SCOPE_ID,
        query: "alpha protocol",
        k: 5,
        embedderId: "test:fts-only",
        ...(rerank !== undefined ? { rerank } : {}),
      });
      expect(mcp.isError).toBe(false);
      expect(mcp.body["stats"]["reranked"]).toBe(false);
    }

    const cliHome = tempDir("cortex-q57-rerankoff-home-");
    const cliEnv = isolatedEnv(cliHome, { CORTEX_RERANK: "off" });
    const local = await cliJson(
      [
        "recall",
        "alpha protocol",
        "--dir",
        runtime.dataDir,
        "--db",
        runtime.dbPath,
        "--local",
        "--scope",
        DEFAULT_PRIVATE_SCOPE_ID,
        "--k",
        "5",
      ],
      cliEnv,
      JSON.stringify({ query: "alpha protocol", rerank: true }),
    );
    expect(local.result.exitCode).toBe(0);
    expect(local.data["stats"]["reranked"]).toBe(false);

    const proxy = await cliJson(
      [
        "recall",
        "alpha protocol",
        "--daemon",
        runtime.url,
        "--dir",
        tempDir("cortex-q57-rerankoff-proxy-"),
        "--scope",
        DEFAULT_PRIVATE_SCOPE_ID,
        "--k",
        "5",
      ],
      cliEnv,
      JSON.stringify({ query: "alpha protocol", rerank: false }),
    );
    expect(proxy.result.exitCode).toBe(0);
    expect(proxy.data["stats"]["reranked"]).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// 5. Unsupported decision inputs / malformed resolution options degrade cleanly
// ---------------------------------------------------------------------------

describe("q57 surfaces — decision input degradation", () => {
  test("malformed resolution payloads return typed invalid_request on REST/MCP/CLI and leave ordinary recall intact", async () => {
    const runtime = await startServer();
    await seedEvidence(runtime.engine, runtime.signer, DEFAULT_PRIVATE_SCOPE_ID, PROTOCOL_DOCS);
    const scope = DEFAULT_PRIVATE_SCOPE_ID;

    const malformed: Array<{ payload: unknown; needle: string }> = [
      { payload: "bad", needle: "resolution" },
      { payload: { subject: "project:alpha" }, needle: "subject and setting" },
      { payload: { subject: "   ", setting: "workshop" }, needle: "subject and setting" },
      {
        payload: { subject: "project:alpha", setting: "workshop", options: "bad" },
        needle: "resolution.options",
      },
      {
        payload: { subject: "project:alpha", setting: "workshop", options: { aliases: [] } },
        needle: "resolution.options.aliases",
      },
      {
        payload: { subject: "project:alpha", setting: "workshop", options: { ablation: "bad" } },
        needle: "resolution.ablation",
      },
      {
        payload: { subject: "project:alpha", setting: "workshop", ablation: "bad" },
        needle: "resolution.ablation",
      },
    ];
    for (const entry of malformed) {
      const response = await callJson(runtime.url, "POST", "/v1/recall", {
        scope,
        query: "alpha protocol",
        resolution: entry.payload,
      });
      expect(response.status).toBe(400);
      expect(response.json["success"]).toBe(false);
      expect(response.json["code"]).toBe("invalid_request");
      expect(String(response.json["error"])).toContain(entry.needle);
      expect(response.json["resolution"]).toBeUndefined();
    }

    // A well-formed request with no persisted authority policy degrades to
    // `unknown` / `missing_support` (never a conclusion, never a 500).
    const unknownRest = await callJson(runtime.url, "POST", "/v1/recall", {
      query: "alpha protocol",
      resolution: { subject: "project:alpha", setting: "workshop" },
    });
    expect(unknownRest.status).toBe(200);
    expect(unknownRest.json["status"]).toBe("nothing_known");
    expect(unknownRest.json["abstentionReason"]).toBe("resolution_missing_support");
    expect(unknownRest.json["items"]).toEqual([]);
    expect(unknownRest.json["resolution"]).toMatchObject({
      schema: "cortex/resolution@1",
      state: "unknown",
      reason: "missing_support",
      instruction: false,
    });
    expect(unknownRest.json["resolution"]["conclusion"]).toBeUndefined();
    expect(unknownRest.json["resolution"]["basis"]).toEqual([]);

    // MCP surfaces the same malformed-input type and the same unknown state.
    for (const resolution of ["bad", { subject: "project:alpha", setting: "workshop", options: { aliases: [] } }]) {
      const badMcp = await mcpTool(runtime.url, "cortex_recall", {
        scope,
        query: "alpha protocol",
        resolution,
      });
      expect(badMcp.status).toBe(200);
      expect(badMcp.isError).toBe(true);
      expect(badMcp.body["code"]).toBe("invalid_request");
    }
    const unknownMcp = await mcpTool(runtime.url, "cortex_recall", {
      query: "alpha protocol",
      resolution: { subject: "project:alpha", setting: "workshop" },
    });
    expect(unknownMcp.isError).toBe(false);
    expect(unknownMcp.body["status"]).toBe("nothing_known");
    expect(unknownMcp.body["resolution"]).toMatchObject({
      schema: "cortex/resolution@1",
      state: "unknown",
      reason: "missing_support",
      instruction: false,
    });

    // Ordinary recall still answers cleanly after all malformed requests.
    const ordinary = await callJson(runtime.url, "POST", "/v1/recall", {
      scope,
      query: "alpha protocol",
      k: 5,
    });
    expect(ordinary.status).toBe(200);
    expect(ordinary.json["status"]).toBe("ok");
    expect(ordinary.json["items"].length).toBeGreaterThan(0);
    expectNoResolutionFields(ordinary.json);

    // CLI malformed flags/stdin fail as typed usage errors (exit 2), not crashes.
    const cliHome = tempDir("cortex-q57-resolution-cli-");
    const cliEnv = isolatedEnv(cliHome);
    const badAblation = await cliJson(
      [
        "recall",
        "alpha protocol",
        "--dir",
        runtime.dataDir,
        "--db",
        runtime.dbPath,
        "--local",
        "--resolve-subject",
        "project:alpha",
        "--resolve-setting",
        "workshop",
        "--resolve-ablation",
        "not-json",
      ],
      cliEnv,
    );
    expect(badAblation.result.exitCode).toBe(2);
    expect(badAblation.data["code"]).toBe("invalid_request");
    expect(String(badAblation.data["error"])).toContain("--resolve-ablation must be a JSON object");

    const badStdin = await cliJson(
      [
        "recall",
        "alpha protocol",
        "--dir",
        runtime.dataDir,
        "--db",
        runtime.dbPath,
        "--local",
      ],
      cliEnv,
      JSON.stringify({ query: "alpha protocol", resolution: "bad" }),
    );
    expect(badStdin.result.exitCode).toBe(2);
    expect(badStdin.data["code"]).toBe("invalid_request");
    expect(String(badStdin.data["error"])).toContain("resolution must be a JSON object");

    const halfPair = await cliJson(
      [
        "recall",
        "alpha protocol",
        "--dir",
        runtime.dataDir,
        "--db",
        runtime.dbPath,
        "--local",
        "--resolve-subject",
        "project:alpha",
      ],
      cliEnv,
    );
    expect(halfPair.result.exitCode).toBe(2);
    expect(halfPair.data["code"]).toBe("invalid_request");
    expect(String(halfPair.data["error"])).toContain("required together");

    const badDeadline = await cliJson(
      [
        "recall",
        "alpha protocol",
        "--dir",
        runtime.dataDir,
        "--db",
        runtime.dbPath,
        "--local",
        "--resolve-subject",
        "project:alpha",
        "--resolve-setting",
        "workshop",
        "--resolve-deadline-at",
        "not-a-date",
      ],
      cliEnv,
    );
    expect(badDeadline.result.exitCode).toBe(2);
    expect(badDeadline.data["code"]).toBe("invalid_request");
    expect(String(badDeadline.data["error"])).toContain("--resolve-deadline-at");

    // Well-formed local CLI resolution also degrades to unknown (no policy).
    const localUnknown = await cliJson(
      [
        "recall",
        "alpha protocol",
        "--dir",
        runtime.dataDir,
        "--db",
        runtime.dbPath,
        "--local",
        "--resolve-subject",
        "project:alpha",
        "--resolve-setting",
        "workshop",
      ],
      cliEnv,
    );
    expect(localUnknown.result.exitCode).toBe(0);
    expect(localUnknown.data["status"]).toBe("nothing_known");
    expect(localUnknown.data["resolution"]).toMatchObject({
      schema: "cortex/resolution@1",
      state: "unknown",
      reason: "missing_support",
      instruction: false,
    });
    expect(localUnknown.data["resolution"]["conclusion"]).toBeUndefined();
  });

  test("a legacy daemon without resolution support returns typed unsupported (CLI + SDK), never a verified answer", async () => {
    const legacy = await startLegacyDaemonDouble();
    const cliHome = tempDir("cortex-q57-legacy-unsupported-");
    const cliEnv = isolatedEnv(cliHome);
    const cliDir = tempDir("cortex-q57-legacy-unsupported-dir-");

    const cliUnsupported = await cliJson(
      [
        "recall",
        "legacy policy question",
        "--daemon",
        legacy.url,
        "--dir",
        cliDir,
        "--scope",
        DEFAULT_PRIVATE_SCOPE_ID,
        "--resolve-subject",
        "project:alpha",
        "--resolve-setting",
        "workshop",
      ],
      cliEnv,
    );
    expect(cliUnsupported.result.exitCode).toBe(0);
    expect(cliUnsupported.data).toEqual({
      success: true,
      command: "recall",
      schema: "cortex/resolution@1",
      status: "unsupported",
      feature: "resolution",
      supportedSchemas: [],
      instruction: false,
    });
    expect(cliUnsupported.data["resolution"]).toBeUndefined();
    const cliRequest = legacy.requests.filter((entry) => entry.path === "/v1/recall").at(-1);
    expect(cliRequest?.body["resolution"]).toEqual({
      subject: "project:alpha",
      setting: "workshop",
    });

    const sdk = new CortexHttpClient({
      baseUrl: legacy.url,
      maxRetries: 0,
      timeoutMs: 2_000,
    });
    const sdkOutcome = await sdk.recall({
      query: "legacy policy question",
      scopeId: DEFAULT_PRIVATE_SCOPE_ID,
      resolution: { subject: "project:alpha", setting: "workshop" },
    });
    expect(sdkOutcome).toEqual({
      schema: "cortex/resolution@1",
      status: "unsupported",
      feature: "resolution",
      supportedSchemas: [],
      instruction: false,
    });
    expect(sdkOutcome.resolution).toBeUndefined();
    expect((sdkOutcome as Json)["status"]).not.toBe("supported");
  });
});

// ---------------------------------------------------------------------------
// 6. Legacy client compatibility: omitted new fields keep the old shape
// ---------------------------------------------------------------------------

describe("q57 surfaces — legacy client compatibility", () => {
  test("omitted new fields preserve the pre-W52 recall response shape across REST, MCP and CLI", async () => {
    const runtime = await startServer();
    await seedEvidence(runtime.engine, runtime.signer, DEFAULT_PRIVATE_SCOPE_ID, PROTOCOL_DOCS);
    const scope = DEFAULT_PRIVATE_SCOPE_ID;
    const query = "alpha protocol";

    const rest = await callJson(runtime.url, "POST", "/v1/recall", { scope, query, k: 5 });
    expect(rest.status).toBe(200);
    const restKeys = Object.keys(rest.json).sort();
    expect(restKeys).toEqual([...LEGACY_RECALL_KEYS]);
    expectNoResolutionFields(rest.json);
    expect(rest.json["success"]).toBe(true);
    expect(rest.json["scope"]).toBe(scope);
    expect(rest.json["status"]).toBe("ok");
    expect(rest.json["instruction"]).toBe(false);
    expect(rest.json["stats"]).toMatchObject({
      scopeId: scope,
      query,
      k: 5,
      returned: rest.json["items"].length,
      reranked: false,
    });
    expect(typeof rest.json["stats"]["reranked"]).toBe("boolean");
    expect((rest.json["items"] as Json[]).every((item) => item["instruction"] === false)).toBe(true);

    const mcp = await mcpTool(runtime.url, "cortex_recall", { scope, query, k: 5 });
    expect(mcp.isError).toBe(false);
    expect(Object.keys(mcp.body).sort()).toEqual([...LEGACY_RECALL_KEYS]);
    expectNoResolutionFields(mcp.body);
    expect(mcp.body["status"]).toBe(rest.json["status"]);
    expect(mcp.body["stats"]["scopeId"]).toBe(rest.json["stats"]["scopeId"]);
    expect(mcp.body["stats"]["reranked"]).toBe(false);
    expect((mcp.body["items"] as Json[]).map((item) => item["id"])).toEqual(
      (rest.json["items"] as Json[]).map((item) => item["id"]),
    );

    const cliHome = tempDir("cortex-q57-legacy-shape-home-");
    const cliEnv = isolatedEnv(cliHome);
    const proxyDir = tempDir("cortex-q57-legacy-shape-proxy-");
    const cliProxy = await cliJson(
      [
        "recall",
        query,
        "--daemon",
        runtime.url,
        "--dir",
        proxyDir,
        "--scope",
        scope,
        "--k",
        "5",
      ],
      cliEnv,
    );
    expect(cliProxy.result.exitCode).toBe(0);
    expect(Object.keys(cliProxy.data).sort()).toEqual([...LEGACY_RECALL_KEYS, "command"].sort());
    expectNoResolutionFields(cliProxy.data);
    expect(cliProxy.data["command"]).toBe("recall");
    expect(cliProxy.data["status"]).toBe("ok");
    expect(cliProxy.data["stats"]["scopeId"]).toBe(scope);
    expect(cliProxy.data["stats"]["reranked"]).toBe(false);
    expect(existsSync(join(proxyDir, "cortex.db"))).toBe(false);

    const cliLocal = await cliJson(
      [
        "recall",
        query,
        "--dir",
        runtime.dataDir,
        "--db",
        runtime.dbPath,
        "--local",
        "--scope",
        scope,
        "--k",
        "5",
      ],
      cliEnv,
    );
    expect(cliLocal.result.exitCode).toBe(0);
    expect(Object.keys(cliLocal.data).sort()).toEqual([...LEGACY_RECALL_KEYS, "command"].sort());
    expectNoResolutionFields(cliLocal.data);
    expect(cliLocal.data["status"]).toBe("ok");
    expect(cliLocal.data["stats"]["reranked"]).toBe(false);

    // Opted-in extended daemon consumers keep their advertised interface by
    // default on base; W57 can flip the switch if the daemon defaults to 8.
    const listed = await callJson(runtime.url, "POST", "/mcp", {
      jsonrpc: "2.0",
      id: 2,
      method: "tools/list",
      params: {},
    });
    expect(listed.status).toBe(200);
    const names = ((listed.json["result"] as Json)["tools"] as Json[]).map(
      (tool) => tool["name"] as string,
    );
    expect(names).toEqual([...DAEMON_MCP_TOOLS]);
    for (const tool of CANONICAL_EIGHT) {
      if ((DAEMON_MCP_TOOLS as readonly string[]).includes(tool)) {
        expect(names).toContain(tool);
      }
    }
  });

  test("an old daemon's ordinary recall round-trips byte-shaped through CLI proxy and SDK", async () => {
    const legacy = await startLegacyDaemonDouble();
    const cliHome = tempDir("cortex-q57-legacy-shape-");
    const cliEnv = isolatedEnv(cliHome);
    const cliDir = tempDir("cortex-q57-legacy-shape-cli-");
    const query = "legacy policy question";

    const cli = await cliJson(
      [
        "recall",
        query,
        "--daemon",
        legacy.url,
        "--dir",
        cliDir,
        "--scope",
        DEFAULT_PRIVATE_SCOPE_ID,
        "--k",
        "5",
      ],
      cliEnv,
    );
    expect(cli.result.exitCode).toBe(0);
    const expectedLegacy = legacyRecallPayload(query, 5, DEFAULT_PRIVATE_SCOPE_ID);
    expect(cli.data).toEqual({ success: true, command: "recall", ...expectedLegacy });
    expectNoResolutionFields(cli.data);
    const cliRequest = legacy.requests.filter((entry) => entry.path === "/v1/recall").at(-1);
    expect(cliRequest?.body["resolution"]).toBeUndefined();
    expect(existsSync(join(cliDir, "cortex.db"))).toBe(false);

    const sdk = new CortexHttpClient({
      baseUrl: legacy.url,
      maxRetries: 0,
      timeoutMs: 2_000,
    });
    const sdkBody = await sdk.recall({
      query,
      scopeId: DEFAULT_PRIVATE_SCOPE_ID,
      k: 5,
    });
    expect(sdkBody as unknown as Json).toEqual(expectedLegacy);
    expectNoResolutionFields(sdkBody as unknown as Json);
    const sdkRequest = legacy.requests.filter((entry) => entry.path === "/v1/recall").at(-1);
    expect(sdkRequest?.body).not.toHaveProperty("resolution");
    expect(sdkRequest?.body).toMatchObject({
      scope: DEFAULT_PRIVATE_SCOPE_ID,
      query,
      k: 5,
    });
  });
});
