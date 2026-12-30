/**
 * Wave 114 lane 5 (p114-29) — independent negative Bun test for shared-daemon
 * CLI + daemon /mcp + Python SDK interop.
 *
 * One hermetic real `createCortexHttpServer` daemon + SQLite store per fixture
 * is driven through the real product clients (CLI `runCli` over `--daemon`,
 * daemon `POST /mcp` canonical 8-tool surface, Python `CortexClient` /
 * `open_local_cortex`) — zero module mocks, zero typecheck suppressions.
 *
 * Counterexamples:
 *   1. Wrong/missing daemon credential (including Authorization: Bearer and
 *      the Python local-discovery path) fails closed with zero write; a
 *      misconfigured Python client must never launch a second managed daemon.
 *   2. A key scoped to scope A cannot recall or forget scope B through CLI,
 *      MCP or Python: default recall clips to A, explicit foreign scope is
 *      forbidden, foreign forget leaves B active and leaks no marker.
 *   3. After a warm recall + MCP forget + daemon restart, the forgotten
 *      evidence never resurfaces on CLI, MCP or Python while the matched
 *      never-forgotten control evidence does (recovery control), and a
 *      tombstone-blocked re-record still fails after reopen.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";

import {
  ApiKeyStore,
  CortexEngine,
  generateKeypair,
  type PrincipalKeypair,
} from "@mocaos/cortex-core";
import {
  createCortexHttpServer,
  runCli,
  type CliRunResult,
  type CortexHttpServer,
} from "@mocaos/cortex";

type Json = Record<string, any>;

const RUN_ROOT = "/tmp/opencode";
const REPO_ROOT = resolve(import.meta.dir, "../../..");
const ADMIN_KEY = "cortex_p114_29_admin_bearer_token";
const WRONG_TOKEN = "cortex_p114_29_wrong_bearer_token";
const SCOPE_A = "scope:p11429-repo-a";
const SCOPE_B = "scope:p11429-repo-b";
const SCOPE_C = "scope:p11429-repo-c";

mkdirSync(RUN_ROOT, { recursive: true });

// ---------------------------------------------------------------------------
// Python SDK probe (stdlib only, real `cortex_memory` package)
// ---------------------------------------------------------------------------

const PY_PROBE = String.raw`
import json
import sys
from pathlib import Path

payload = json.loads(sys.argv[1])
root = Path(payload["repoRoot"])
sys.path.insert(0, str(root / "packages" / "sdk-python"))
from cortex_memory import CortexClient, CortexError, open_local_cortex

results = []
for action in payload["actions"]:
    kind = action.get("kind")
    if kind == "local_discovery":
        launch_calls = []
        def factory(**kwargs):
            launch_calls.append(kwargs)
            return [sys.executable, "-c", "raise SystemExit(99)"]
        try:
            client = open_local_cortex(
                base_url=action["baseUrl"],
                db_path=action.get("dbPath"),
                scope=action.get("scope") or "scope:private",
                api_key=action.get("apiKey"),
                auto_start=bool(action.get("autoStart", True)),
                command_factory=factory,
                discover_existing=True,
                timeout_s=2.0,
                startup_timeout=2.0,
                poll_interval=0.02,
                health_timeout=0.5,
            )
            try:
                health = client.health()
                res = {
                    "base_url": client.base_url,
                    "managed": bool(getattr(client, "managed", False)),
                    "source": getattr(client, "source", None),
                    "healthStatus": health.get("status") if isinstance(health, dict) else None,
                }
            finally:
                client.close()
            results.append({
                "kind": kind,
                "ok": True,
                "result": res,
                "launchCalls": len(launch_calls),
                "launched": bool(launch_calls),
            })
        except CortexError as exc:
            results.append({
                "kind": kind,
                "ok": False,
                "code": exc.code,
                "status": exc.status,
                "message": str(exc),
                "launchCalls": len(launch_calls),
                "launched": bool(launch_calls),
            })
        except Exception as exc:
            results.append({
                "kind": kind,
                "ok": False,
                "code": "python_exception",
                "status": None,
                "message": repr(exc),
                "launchCalls": len(launch_calls),
                "launched": bool(launch_calls),
            })
        continue
    try:
        options = {
            "base_url": payload["url"],
            "timeout_s": 15.0,
        }
        if action.get("apiKey") is not None:
            options["api_key"] = action["apiKey"]
        if action.get("clientScope") is not None:
            options["scope"] = action["clientScope"]
        client = CortexClient(**options)
        if kind == "record":
            kwargs = {}
            if action.get("scope") is not None:
                kwargs["scope"] = action["scope"]
            res = client.record(action["content"], **kwargs)
        elif kind == "recall":
            kwargs = {"k": action.get("k", 10)}
            if action.get("maxTokens") is not None:
                kwargs["max_tokens"] = action["maxTokens"]
            if action.get("scope") is not None:
                kwargs["scope"] = action["scope"]
            if action.get("scopeIds") is not None:
                kwargs["scope_ids"] = action["scopeIds"]
            res = client.recall(action["query"], **kwargs)
        elif kind == "forget":
            kwargs = {"reason": action["reason"]}
            if action.get("evidenceId") is not None:
                kwargs["evidence_id"] = action["evidenceId"]
            if action.get("value") is not None:
                kwargs["value"] = action["value"]
            if action.get("scope") is not None:
                kwargs["scope"] = action["scope"]
            res = client.forget(**kwargs)
        else:
            raise RuntimeError("unknown action " + str(kind))
        results.append({"kind": kind, "ok": True, "result": res})
    except CortexError as exc:
        results.append({
            "kind": kind,
            "ok": False,
            "code": exc.code,
            "status": exc.status,
            "message": str(exc),
        })
    except Exception as exc:
        results.append({
            "kind": kind,
            "ok": False,
            "code": "python_exception",
            "status": None,
            "message": repr(exc),
        })
print(json.dumps({"results": results}))
`;

interface PyActionResult {
  kind?: string;
  ok: boolean;
  result?: Json;
  code?: string;
  status?: number | null;
  message?: string;
  launchCalls?: number;
  launched?: boolean;
}

// ---------------------------------------------------------------------------
// Hermetic daemon fixture
// ---------------------------------------------------------------------------

interface Fixture {
  dir: string;
  dataDir: string;
  dbPath: string;
  cliDir: string;
  engine: CortexEngine;
  server: CortexHttpServer;
  signer: PrincipalKeypair;
  baseUrl: string;
  runId: string;
  query: string;
  keyA: string;
  aId: string;
  bId: string;
  cId: string;
  aMarker: string;
  bMarker: string;
  cMarker: string;
  requests: Array<{ method: string; path: string; status: number }>;
  restart(): Promise<void>;
  stop(): Promise<void>;
}

const activeFixtures: Fixture[] = [];

afterEach(async () => {
  for (const fixture of activeFixtures.splice(0)) {
    try {
      fixture.server.server.closeAllConnections?.();
    } catch {
      /* already closed */
    }
    try {
      await fixture.server.close();
    } catch {
      /* already closed */
    }
    try {
      fixture.engine.close();
    } catch {
      /* already closed */
    }
    rmSync(fixture.dir, { recursive: true, force: true });
  }
});

async function createFixture(): Promise<Fixture> {
  const runId = randomUUID().replace(/-/gu, "").slice(0, 10);
  const dir = mkdtempSync(join(RUN_ROOT, `cortex-p11429-${runId}-`));
  const dataDir = join(dir, "daemon-data");
  const cliDir = join(dir, "cli-data");
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(cliDir, { recursive: true });
  const dbPath = join(dir, "shared.sqlite");
  const query = `p11429${runId} orchid protocol budget approval`;
  const aMarker = `AMARK${runId}`;
  const bMarker = `BMARK${runId}`;
  const cMarker = `CMARK${runId}`;

  const engine = new CortexEngine({ dbPath });
  const signer = generateKeypair(`human:p11429-${runId}`, "human");
  engine.registerPrincipal(signer);
  for (const [scopeId, name] of [
    [SCOPE_A, "P11429 Repo A"],
    [SCOPE_B, "P11429 Repo B"],
    [SCOPE_C, "P11429 Repo C"],
  ] as const) {
    engine.createScope({ id: scopeId, name, kind: "team" }, signer);
  }

  const recordIn = async (scopeId: string, content: string, sourceUri: string): Promise<string> => {
    const record = await engine.recordEvidence(
      {
        scopeId,
        content,
        sourceUri,
        sourceClass: "e2e_test",
        assertedBy: signer.principalId,
      },
      signer,
    );
    return record.id;
  };
  const aId = await recordIn(SCOPE_A, `${query} ${aMarker} alpha scope evidence`, `note://p11429/${runId}/a`);
  const bId = await recordIn(SCOPE_B, `${query} ${bMarker} beta secret evidence`, `note://p11429/${runId}/b`);
  const cId = await recordIn(SCOPE_C, `${query} ${cMarker} gamma secret evidence`, `note://p11429/${runId}/c`);

  const keyA = new ApiKeyStore(engine.db).create({
    name: `p11429-key-a-${runId}`,
    role: "write",
    scopes: [SCOPE_A],
  }).key;

  const requests: Array<{ method: string; path: string; status: number }> = [];
  const makeServer = (current: CortexEngine): CortexHttpServer =>
    createCortexHttpServer(current, signer, {
      apiKey: ADMIN_KEY,
      defaultScopeId: SCOPE_A,
      dataDir,
      port: 0,
      host: "127.0.0.1",
      onRequest: (info) => {
        requests.push({ method: info.method, path: info.path, status: info.status });
      },
    });

  let server = makeServer(engine);
  let info = await server.listen(0, "127.0.0.1");

  const fixture: Fixture = {
    dir,
    dataDir,
    dbPath,
    cliDir,
    engine,
    server,
    signer,
    baseUrl: info.url,
    runId,
    query,
    keyA,
    aId,
    bId,
    cId,
    aMarker,
    bMarker,
    cMarker,
    requests,
    async restart() {
      try {
        fixture.server.server.closeAllConnections?.();
      } catch {
        /* already closed */
      }
      await fixture.server.close();
      fixture.engine.close();
      const reopened = new CortexEngine({ dbPath });
      if (!reopened.getPrincipal(signer.principalId)) reopened.registerPrincipal(signer);
      const nextServer = makeServer(reopened);
      const nextInfo = await nextServer.listen(0, "127.0.0.1");
      fixture.engine = reopened;
      fixture.server = nextServer;
      fixture.baseUrl = nextInfo.url;
    },
    async stop() {
      try {
        fixture.server.server.closeAllConnections?.();
      } catch {
        /* already closed */
      }
      try {
        await fixture.server.close();
      } catch {
        /* already closed */
      }
      try {
        fixture.engine.close();
      } catch {
        /* already closed */
      }
    },
  };
  activeFixtures.push(fixture);
  return fixture;
}

// ---------------------------------------------------------------------------
// Shared helpers
// ---------------------------------------------------------------------------

function writeCounts(engine: CortexEngine): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const table of ["evidence", "beliefs", "tombstones", "audit_log"]) {
    const row = engine.db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as
      | { n: number }
      | undefined;
    counts[table] = Number(row?.n ?? 0);
  }
  return counts;
}

function parseUiJson(data: string): Json {
  const line = data.trim().split("\n").filter(Boolean).pop() ?? "";
  return line ? (JSON.parse(line) as Json) : {};
}

async function runJson(
  args: string[],
  env: Record<string, string | undefined> = {},
): Promise<{ result: CliRunResult; data: Json }> {
  const result = await runCli([...args, "--json"], { env });
  return { result, data: parseUiJson(result.stdout) };
}

function cliText(pair: { result: CliRunResult; data: Json }): string {
  return `${JSON.stringify(pair.data)}\n${pair.result.stdout}\n${pair.result.stderr}`;
}

interface HttpResult {
  status: number;
  json: Json;
  text: string;
}

async function httpJson(
  fixture: Fixture,
  method: string,
  path: string,
  body?: unknown,
  headers: Record<string, string> = {},
): Promise<HttpResult> {
  const requestHeaders: Record<string, string> = {
    accept: "application/json",
    ...headers,
  };
  const init: RequestInit = { method, headers: requestHeaders };
  if (body !== undefined) {
    requestHeaders["content-type"] = "application/json";
    init.body = JSON.stringify(body);
  }
  const response = await fetch(`${fixture.baseUrl}${path}`, init);
  const text = await response.text();
  let json: Json = {};
  if (text.trim().length > 0) {
    try {
      json = JSON.parse(text) as Json;
    } catch {
      json = {};
    }
  }
  return { status: response.status, json, text };
}

async function adminRecall(fixture: Fixture, query: string): Promise<Json> {
  const response = await httpJson(
    fixture,
    "POST",
    "/v1/recall",
    { query, k: 20, max_tokens: 30_000 },
    { "x-api-key": ADMIN_KEY },
  );
  expect(response.status).toBe(200);
  return response.json;
}

function restItems(body: Json): Json[] {
  return Array.isArray(body["items"]) ? (body["items"] as Json[]) : [];
}
function restItemId(item: Json): string {
  return String(item["id"] ?? item["evidenceId"] ?? "");
}
function restItemScope(item: Json): string {
  return String(item["scopeId"] ?? item["scope_id"] ?? "");
}
function restItemText(item: Json): string {
  return String(item["content"] ?? item["text"] ?? "");
}

async function adminSeesEvidence(
  fixture: Fixture,
  query: string,
  id: string,
  marker: string,
): Promise<boolean> {
  const body = await adminRecall(fixture, query);
  return restItems(body).some(
    (item) => restItemId(item) === id && restItemText(item).includes(marker),
  );
}

interface McpResult {
  status: number;
  raw: Json;
  isError: boolean;
  body: Json;
}

async function mcpCall(
  fixture: Fixture,
  tool: string,
  args: Json,
  headers: Record<string, string> = {},
): Promise<McpResult> {
  const response = await fetch(`${fixture.baseUrl}/mcp`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json",
      ...headers,
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: randomUUID(),
      method: "tools/call",
      params: { name: tool, arguments: args },
    }),
  });
  const text = await response.text();
  let raw: Json = {};
  if (text.trim().length > 0) {
    try {
      raw = JSON.parse(text) as Json;
    } catch {
      raw = {};
    }
  }
  const result = (raw["result"] ?? {}) as Json;
  const structured =
    result["structuredContent"] !== undefined &&
    result["structuredContent"] !== null &&
    typeof result["structuredContent"] === "object" &&
    !Array.isArray(result["structuredContent"])
      ? (result["structuredContent"] as Json)
      : undefined;
  const content = Array.isArray(result["content"]) ? (result["content"] as Json[]) : [];
  let parsedText: Json = {};
  const firstText = content[0]?.["text"];
  if (typeof firstText === "string" && firstText.trim().startsWith("{")) {
    try {
      parsedText = JSON.parse(firstText) as Json;
    } catch {
      parsedText = {};
    }
  }
  const body = structured ?? parsedText;
  return {
    status: response.status,
    raw,
    isError: result["isError"] === true,
    body,
  };
}

function mcpItems(body: Json): Json[] {
  return Array.isArray(body["items"]) ? (body["items"] as Json[]) : [];
}
function mcpItemId(item: Json): string {
  return String(item["id"] ?? item["evidence_id"] ?? item["evidenceId"] ?? "");
}
function mcpItemScope(item: Json): string {
  return String(item["scope_id"] ?? item["scopeId"] ?? "");
}
function mcpItemText(item: Json): string {
  return String(item["text"] ?? item["content"] ?? "");
}

async function runPythonActions(fixture: Fixture, actions: Json[]): Promise<PyActionResult[]> {
  const payload = {
    repoRoot: REPO_ROOT,
    url: fixture.baseUrl,
    actions,
  };
  const env = {
    PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
    HOME: process.env.HOME ?? "/tmp",
    TMPDIR: process.env.TMPDIR ?? "/tmp",
    LANG: "C.UTF-8",
    TZ: "UTC",
    PYTHONDONTWRITEBYTECODE: "1",
    NO_COLOR: "1",
  };
  const proc = Bun.spawn(["python3", "-B", "-c", PY_PROBE, JSON.stringify(payload)], {
    cwd: REPO_ROOT,
    env,
    stdout: "pipe",
    stderr: "pipe",
  });
  const timer = setTimeout(() => {
    try {
      proc.kill();
    } catch {
      /* already gone */
    }
  }, 30_000);
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  clearTimeout(timer);
  if (exitCode !== 0) {
    throw new Error(`python sdk probe failed (${String(exitCode)}): ${stderr || stdout}`);
  }
  const line = stdout.trim().split("\n").filter(Boolean).pop() ?? "";
  if (!line) throw new Error(`python sdk probe produced no JSON output: ${stderr}`);
  const parsed = JSON.parse(line) as { results?: PyActionResult[] };
  return parsed.results ?? [];
}

async function recallOnClients(
  fixture: Fixture,
  query: string,
  apiKey: string,
): Promise<{
  cli: { result: CliRunResult; data: Json };
  mcp: McpResult;
  py: PyActionResult;
}> {
  const cli = await runJson(
    [
      "recall",
      query,
      "--k",
      "20",
      "--max-tokens",
      "30000",
      "--daemon",
      fixture.baseUrl,
      "--api-key",
      apiKey,
      "--dir",
      fixture.cliDir,
    ],
    {},
  );
  const mcp = await mcpCall(
    fixture,
    "cortex_recall",
    { query, k: 20, max_tokens: 30_000 },
    { "x-api-key": apiKey },
  );
  const py = await runPythonActions(fixture, [
    { kind: "recall", apiKey, query, k: 20, maxTokens: 30_000 },
  ]);
  const first = py[0];
  if (first === undefined) throw new Error("python recall produced no result");
  return { cli, mcp, py: first };
}

function clientRecallStrings(recall: {
  cli: { result: CliRunResult; data: Json };
  mcp: McpResult;
  py: PyActionResult;
}): { cli: string; mcp: string; py: string } {
  return {
    cli: cliText(recall.cli),
    mcp: JSON.stringify(recall.mcp.body),
    py: recall.py.ok ? JSON.stringify(recall.py.result ?? {}) : "",
  };
}

// ===========================================================================
// 1. Wrong/missing daemon credential fails closed with zero write
// ===========================================================================

describe("p114-29 auth fail-closed across CLI, MCP and Python", () => {
  test("missing/wrong bearer fails closed with zero writes and Python local discovery never launches a second daemon", async () => {
    const fixture = await createFixture();
    const beforeCounts = writeCounts(fixture.engine);
    const deniedContents = [
      `p11429auth${fixture.runId} rest missing bearer`,
      `p11429auth${fixture.runId} rest wrong bearer`,
      `p11429auth${fixture.runId} cli missing key`,
      `p11429auth${fixture.runId} cli wrong key`,
      `p11429auth${fixture.runId} mcp missing bearer`,
      `p11429auth${fixture.runId} mcp wrong bearer`,
      `p11429auth${fixture.runId} python missing key`,
      `p11429auth${fixture.runId} python wrong key`,
    ];

    // Direct daemon: missing credential -> 401; wrong Authorization: Bearer -> 403.
    const restMissing = await httpJson(fixture, "POST", "/v1/record", {
      scope: SCOPE_A,
      content: deniedContents[0],
      source_class: "api_response",
    });
    expect(restMissing.status).toBe(401);
    expect(restMissing.json["success"]).toBe(false);
    expect(restMissing.json["code"]).toBe("unauthorized");

    const restWrong = await httpJson(
      fixture,
      "POST",
      "/v1/record",
      { scope: SCOPE_A, content: deniedContents[1], source_class: "api_response" },
      { authorization: `Bearer ${WRONG_TOKEN}` },
    );
    expect(restWrong.status).toBe(403);
    expect(restWrong.json["success"]).toBe(false);
    expect(restWrong.json["code"]).toBe("invalid_api_key");

    // CLI: missing and wrong --api-key both fail closed before opening SQLite.
    for (const [label, apiKey] of [
      ["missing", undefined],
      ["wrong", WRONG_TOKEN],
    ] as const) {
      const deniedContent =
        label === "missing" ? (deniedContents[2] ?? "") : (deniedContents[3] ?? "");
      const argv = [
        "record",
        deniedContent,
        "--daemon",
        fixture.baseUrl,
        "--scope",
        SCOPE_A,
        "--dir",
        fixture.cliDir,
      ];
      if (apiKey !== undefined) argv.push("--api-key", apiKey);
      const cli = await runJson(argv, {});
      expect(cli.result.exitCode).not.toBe(0);
      expect(cli.data["success"]).toBe(false);
      expect(["daemon.auth_required", "unauthorized", "invalid_api_key"]).toContain(
        String(cli.data["code"]),
      );
      expect(cli.data["evidenceId"]).toBeUndefined();
      expect(existsSync(join(fixture.cliDir, "cortex.db"))).toBe(false);
    }

    // MCP daemon /mcp: missing and wrong Authorization: Bearer fail before tool call.
    const mcpMissing = await mcpCall(fixture, "cortex_record", {
      content: deniedContents[4],
      source_class: "api_response",
      scope_id: SCOPE_A,
    });
    expect(mcpMissing.status).toBe(401);
    expect(mcpMissing.raw["success"]).toBe(false);
    expect(mcpMissing.raw["code"]).toBe("unauthorized");

    const mcpWrong = await mcpCall(
      fixture,
      "cortex_record",
      { content: deniedContents[5], source_class: "api_response", scope_id: SCOPE_A },
      { authorization: `Bearer ${WRONG_TOKEN}` },
    );
    expect(mcpWrong.status).toBe(403);
    expect(mcpWrong.raw["success"]).toBe(false);
    expect(mcpWrong.raw["code"]).toBe("invalid_api_key");

    // Python SDK: direct CortexClient missing/wrong key -> 401/403 and no write.
    const pyDirect = await runPythonActions(fixture, [
      { kind: "record", content: deniedContents[6], scope: SCOPE_A },
      {
        kind: "record",
        apiKey: WRONG_TOKEN,
        content: deniedContents[7],
        scope: SCOPE_A,
      },
    ]);
    expect(pyDirect.length).toBe(2);
    expect(pyDirect[0]?.ok).toBe(false);
    expect(pyDirect[0]?.status).toBe(401);
    expect(pyDirect[0]?.code).toBe("unauthorized");
    expect(pyDirect[1]?.ok).toBe(false);
    expect(pyDirect[1]?.status).toBe(403);
    expect(pyDirect[1]?.code).toBe("invalid_api_key");

    // Zero domain writes anywhere and no successful POST /v1/record.
    expect(writeCounts(fixture.engine)).toEqual(beforeCounts);
    const successfulRecordWrites = fixture.requests.filter(
      (entry) => entry.method === "POST" && entry.path === "/v1/record" && entry.status < 300,
    );
    expect(successfulRecordWrites).toEqual([]);
    for (const content of deniedContents) {
      const marker = content.slice(0, content.indexOf(" "));
      const body = await adminRecall(fixture, marker);
      expect(JSON.stringify(body)).not.toContain(content);
    }

    // Matched recovery control: the correct credential succeeds on all three
    // client transports (CLI --api-key, MCP Authorization: Bearer, Python SDK).
    const recoveryQuery = `p11429recovery${fixture.runId}`;
    const recoveryCliContent = `${recoveryQuery} cli recovered write`;
    const recoveryMcpContent = `${recoveryQuery} mcp recovered write`;
    const recoveryPyContent = `${recoveryQuery} python recovered write`;

    const cliRecovery = await runJson(
      [
        "record",
        recoveryCliContent,
        "--daemon",
        fixture.baseUrl,
        "--api-key",
        ADMIN_KEY,
        "--scope",
        SCOPE_A,
        "--dir",
        fixture.cliDir,
      ],
      {},
    );
    expect(cliRecovery.result.exitCode).toBe(0);
    expect(cliRecovery.data["success"]).toBe(true);
    expect(String(cliRecovery.data["evidenceId"] ?? "")).toMatch(/^ev_/u);

    const mcpRecovery = await mcpCall(
      fixture,
      "cortex_record",
      {
        content: recoveryMcpContent,
        source_class: "api_response",
        scope_id: SCOPE_A,
      },
      { authorization: `Bearer ${ADMIN_KEY}` },
    );
    expect(mcpRecovery.status).toBe(200);
    expect(mcpRecovery.isError).toBe(false);
    expect(String(mcpRecovery.body["evidence_id"] ?? "")).toMatch(/^ev_/u);

    const pyRecovery = await runPythonActions(fixture, [
      {
        kind: "record",
        apiKey: ADMIN_KEY,
        content: recoveryPyContent,
        scope: SCOPE_A,
      },
    ]);
    expect(pyRecovery[0]?.ok).toBe(true);
    expect(String(pyRecovery[0]?.result?.["evidenceId"] ?? "")).toMatch(/^ev_/u);

    const afterRecovery = writeCounts(fixture.engine);
    expect(afterRecovery["evidence"]).toBe((beforeCounts["evidence"] ?? 0) + 3);
    const recoveredRecall = await adminRecall(fixture, recoveryQuery);
    const recoveredText = JSON.stringify(recoveredRecall);
    expect(recoveredText).toContain(recoveryCliContent);
    expect(recoveredText).toContain(recoveryMcpContent);
    expect(recoveredText).toContain(recoveryPyContent);
  }, 90_000);

  test("Python local discovery against an auth-locked shared daemon fails closed with zero launch/write and recovers with the right key", async () => {
    const fixture = await createFixture();
    const beforeCounts = writeCounts(fixture.engine);

    const denied = await runPythonActions(fixture, [
      {
        kind: "local_discovery",
        baseUrl: fixture.baseUrl,
        dbPath: fixture.dbPath,
        scope: SCOPE_A,
      },
      {
        kind: "local_discovery",
        baseUrl: fixture.baseUrl,
        dbPath: fixture.dbPath,
        scope: SCOPE_A,
        apiKey: WRONG_TOKEN,
      },
    ]);
    expect(denied.length).toBe(2);
    for (const result of denied) {
      expect(result.kind).toBe("local_discovery");
      expect(result.ok).toBe(false);
      expect(["daemon_auth_required", "daemon.auth_required"]).toContain(
        String(result.code),
      );
      expect(result.launched).toBe(false);
      expect(result.launchCalls).toBe(0);
    }
    expect(writeCounts(fixture.engine)).toEqual(beforeCounts);

    // Matched recovery control: with the right key the same loopback daemon
    // is discovered in place (managed=false, no launch) and /health is ok.
    const recovered = await runPythonActions(fixture, [
      {
        kind: "local_discovery",
        baseUrl: fixture.baseUrl,
        dbPath: fixture.dbPath,
        scope: SCOPE_A,
        apiKey: ADMIN_KEY,
      },
    ]);
    expect(recovered.length).toBe(1);
    expect(recovered[0]?.ok).toBe(true);
    expect(recovered[0]?.launched).toBe(false);
    expect(recovered[0]?.launchCalls).toBe(0);
    expect(recovered[0]?.result?.["managed"]).toBe(false);
    expect(recovered[0]?.result?.["source"]).toBe("discovered");
    expect(recovered[0]?.result?.["healthStatus"]).toBe("ok");
    expect(writeCounts(fixture.engine)).toEqual(beforeCounts);
  }, 90_000);
});

// ===========================================================================
// 2. Cross-scope recall/forget leaks zero data on every client
// ===========================================================================

describe("p114-29 cross-scope recall/forget stays isolated across CLI, MCP and Python", () => {
  test("CLI scoped key recalls/forgets only scope A and leaves scope B untouched", async () => {
    const fixture = await createFixture();
    const beforeCounts = writeCounts(fixture.engine);

    const clipped = await runJson(
      [
        "recall",
        fixture.query,
        "--k",
        "10",
        "--daemon",
        fixture.baseUrl,
        "--api-key",
        fixture.keyA,
        "--dir",
        fixture.cliDir,
      ],
      {},
    );
    expect(clipped.result.exitCode).toBe(0);
    expect(clipped.data["success"]).toBe(true);
    const items = Array.isArray(clipped.data["items"]) ? (clipped.data["items"] as Json[]) : [];
    expect(items.length).toBeGreaterThan(0);
    expect(items.some((item) => restItemId(item) === fixture.aId)).toBe(true);
    expect(items.every((item) => restItemScope(item) === SCOPE_A)).toBe(true);
    expect(cliText(clipped)).not.toContain(fixture.bMarker);
    expect(cliText(clipped)).not.toContain(fixture.cMarker);

    const forbiddenRecall = await runJson(
      [
        "recall",
        fixture.query,
        "--k",
        "10",
        "--scope",
        SCOPE_B,
        "--daemon",
        fixture.baseUrl,
        "--api-key",
        fixture.keyA,
        "--dir",
        fixture.cliDir,
      ],
      {},
    );
    expect(forbiddenRecall.result.exitCode).not.toBe(0);
    expect(forbiddenRecall.data["success"]).toBe(false);
    expect(forbiddenRecall.data["code"]).toBe("scope_forbidden");
    expect(cliText(forbiddenRecall)).not.toContain(fixture.bMarker);

    const forbiddenForget = await runJson(
      [
        "forget",
        "--evidence",
        fixture.bId,
        "--scope",
        SCOPE_B,
        "--reason",
        "p11429 cli foreign scope forget",
        "--daemon",
        fixture.baseUrl,
        "--api-key",
        fixture.keyA,
        "--dir",
        fixture.cliDir,
      ],
      {},
    );
    expect(forbiddenForget.result.exitCode).not.toBe(0);
    expect(forbiddenForget.data["success"]).toBe(false);
    expect(forbiddenForget.data["code"]).toBe("scope_forbidden");
    expect(cliText(forbiddenForget)).not.toContain(fixture.bMarker);

    expect(writeCounts(fixture.engine)).toEqual(beforeCounts);
    expect(
      await adminSeesEvidence(fixture, fixture.query, fixture.bId, fixture.bMarker),
    ).toBe(true);
  }, 90_000);

  test("daemon /mcp scoped key recalls/forgets only scope A and leaves scope B untouched", async () => {
    const fixture = await createFixture();
    const beforeCounts = writeCounts(fixture.engine);

    const clipped = await mcpCall(
      fixture,
      "cortex_recall",
      { query: fixture.query, k: 10, max_tokens: 20_000 },
      { "x-api-key": fixture.keyA },
    );
    expect(clipped.status).toBe(200);
    expect(clipped.isError).toBe(false);
    expect(mcpItems(clipped.body).length).toBeGreaterThan(0);
    expect(mcpItems(clipped.body).some((item) => mcpItemId(item) === fixture.aId)).toBe(true);
    expect(mcpItems(clipped.body).every((item) => mcpItemScope(item) === SCOPE_A)).toBe(true);
    expect(JSON.stringify(clipped.body)).not.toContain(fixture.bMarker);
    expect(JSON.stringify(clipped.body)).not.toContain(fixture.cMarker);

    const forbiddenRecall = await mcpCall(
      fixture,
      "cortex_recall",
      { query: fixture.query, scope_id: SCOPE_B, k: 10, max_tokens: 20_000 },
      { "x-api-key": fixture.keyA },
    );
    expect(forbiddenRecall.isError).toBe(true);
    expect(["scope_forbidden", "scope_violation"]).toContain(
      String(forbiddenRecall.body["code"]),
    );
    expect(JSON.stringify(forbiddenRecall.body)).not.toContain(fixture.bMarker);
    expect(mcpItems(forbiddenRecall.body)).toEqual([]);

    const forbiddenForget = await mcpCall(
      fixture,
      "cortex_forget",
      {
        evidence_id: fixture.bId,
        scope_id: SCOPE_B,
        reason: "p11429 mcp foreign scope forget",
      },
      { "x-api-key": fixture.keyA },
    );
    expect(forbiddenForget.isError).toBe(true);
    expect(["scope_forbidden", "scope_violation"]).toContain(
      String(forbiddenForget.body["code"]),
    );
    expect(JSON.stringify(forbiddenForget.body)).not.toContain(fixture.bMarker);

    expect(writeCounts(fixture.engine)).toEqual(beforeCounts);
    expect(
      await adminSeesEvidence(fixture, fixture.query, fixture.bId, fixture.bMarker),
    ).toBe(true);
  }, 90_000);

  test("Python SDK scoped key recalls/forgets only scope A and leaves scope B untouched", async () => {
    const fixture = await createFixture();
    const beforeCounts = writeCounts(fixture.engine);

    const results = await runPythonActions(fixture, [
      {
        kind: "recall",
        apiKey: fixture.keyA,
        query: fixture.query,
        k: 10,
        maxTokens: 20_000,
      },
      {
        kind: "recall",
        apiKey: fixture.keyA,
        query: fixture.query,
        scope: SCOPE_B,
        k: 10,
        maxTokens: 20_000,
      },
      {
        kind: "forget",
        apiKey: fixture.keyA,
        evidenceId: fixture.bId,
        scope: SCOPE_B,
        reason: "p11429 python foreign scope forget",
      },
    ]);
    expect(results.length).toBe(3);

    const clipped = results[0];
    expect(clipped?.ok).toBe(true);
    const items = Array.isArray(clipped?.result?.["items"]) ? (clipped?.result?.["items"] as Json[]) : [];
    expect(items.length).toBeGreaterThan(0);
    expect(items.some((item) => restItemId(item) === fixture.aId)).toBe(true);
    expect(items.every((item) => restItemScope(item) === SCOPE_A)).toBe(true);
    expect(JSON.stringify(clipped?.result)).not.toContain(fixture.bMarker);
    expect(JSON.stringify(clipped?.result)).not.toContain(fixture.cMarker);

    const forbiddenRecall = results[1];
    expect(forbiddenRecall?.ok).toBe(false);
    expect(forbiddenRecall?.status).toBe(403);
    expect(forbiddenRecall?.code).toBe("scope_forbidden");
    expect(JSON.stringify(forbiddenRecall)).not.toContain(fixture.bMarker);

    const forbiddenForget = results[2];
    expect(forbiddenForget?.ok).toBe(false);
    expect(forbiddenForget?.status).toBe(403);
    expect(forbiddenForget?.code).toBe("scope_forbidden");
    expect(JSON.stringify(forbiddenForget)).not.toContain(fixture.bMarker);

    expect(writeCounts(fixture.engine)).toEqual(beforeCounts);
    expect(
      await adminSeesEvidence(fixture, fixture.query, fixture.bId, fixture.bMarker),
    ).toBe(true);
  }, 90_000);
});

// ===========================================================================
// 3. Forget never resurfaces after daemon restart (+ matched recovery control)
// ===========================================================================

describe("p114-29 forget persistence across daemon restart with recovery control", () => {
  test("forgotten target stays gone on CLI/MCP/Python after restart while matched control evidence survives", async () => {
    const fixture = await createFixture();
    const targetMarker = `TARGET${fixture.runId}`;
    const controlMarker = `CONTROL${fixture.runId}`;
    const targetContent = `${fixture.query} ${targetMarker} restart forget target`;
    const controlContent = `${fixture.query} ${controlMarker} restart control keep`;
    const targetRecord = await fixture.engine.recordEvidence(
      {
        scopeId: SCOPE_A,
        content: targetContent,
        sourceUri: `note://p11429/${fixture.runId}/restart-target`,
        sourceClass: "e2e_test",
        assertedBy: fixture.signer.principalId,
      },
      fixture.signer,
    );
    const controlRecord = await fixture.engine.recordEvidence(
      {
        scopeId: SCOPE_A,
        content: controlContent,
        sourceUri: `note://p11429/${fixture.runId}/restart-control`,
        sourceClass: "e2e_test",
        assertedBy: fixture.signer.principalId,
      },
      fixture.signer,
    );
    const targetId = targetRecord.id;
    const controlId = controlRecord.id;

    // Warm all three client recall paths; both target and control are visible.
    const before = await recallOnClients(fixture, fixture.query, ADMIN_KEY);
    expect(before.cli.result.exitCode).toBe(0);
    expect(before.mcp.status).toBe(200);
    expect(before.mcp.isError).toBe(false);
    expect(before.py.ok).toBe(true);
    const beforeStrings = clientRecallStrings(before);
    for (const text of Object.values(beforeStrings)) {
      expect(text).toContain(targetMarker);
      expect(text).toContain(controlMarker);
    }

    // Forget the target through daemon /mcp (the client surface whose
    // projection-invalidation parity is under test), with crypto-shred.
    const forgotten = await mcpCall(
      fixture,
      "cortex_forget",
      {
        evidence_id: targetId,
        scope_id: SCOPE_A,
        reason: "p11429 restart forget target",
        crypto_shred: true,
      },
      { "x-api-key": ADMIN_KEY },
    );
    expect(forgotten.status).toBe(200);
    expect(forgotten.isError).toBe(false);
    const retracted = Array.isArray(forgotten.body["retracted_evidence_ids"])
      ? (forgotten.body["retracted_evidence_ids"] as unknown[]).map(String)
      : [];
    expect(retracted).toContain(targetId);
    expect(String(forgotten.body["tombstone_id"] ?? "")).toMatch(/^ts_/u);
    expect(fixture.engine.getEvidence(targetId)?.status).toBe("retracted");
    expect(fixture.engine.getEvidence(controlId)?.status).toBe("active");

    // Immediately after forget (warm cache, no restart), all three clients see
    // the control and zero target traces.
    const afterForget = await recallOnClients(fixture, fixture.query, ADMIN_KEY);
    expect(afterForget.cli.result.exitCode).toBe(0);
    expect(afterForget.mcp.status).toBe(200);
    expect(afterForget.mcp.isError).toBe(false);
    expect(afterForget.py.ok).toBe(true);
    const afterForgetStrings = clientRecallStrings(afterForget);
    for (const text of Object.values(afterForgetStrings)) {
      expect(text).toContain(controlMarker);
      expect(text).not.toContain(targetMarker);
      expect(text).not.toContain(targetId);
    }

    // Restart the daemon on the same SQLite store.
    await fixture.restart();
    expect(fixture.engine.getEvidence(targetId)?.status).toBe("retracted");
    expect(fixture.engine.getEvidence(controlId)?.status).toBe("active");

    // After restart, no client recalls the forgotten marker/id; the matched
    // never-forgotten control still surfaces on every client.
    const afterRestart = await recallOnClients(fixture, fixture.query, ADMIN_KEY);
    expect(afterRestart.cli.result.exitCode).toBe(0);
    expect(afterRestart.mcp.status).toBe(200);
    expect(afterRestart.mcp.isError).toBe(false);
    expect(afterRestart.py.ok).toBe(true);
    const afterRestartStrings = clientRecallStrings(afterRestart);
    for (const text of Object.values(afterRestartStrings)) {
      expect(text).toContain(controlMarker);
      expect(text).not.toContain(targetMarker);
      expect(text).not.toContain(targetId);
    }

    // Re-recording the exact forgotten content is still tombstone_blocked after
    // reopen, while the control content can be recalled on all clients.
    const replay = await mcpCall(
      fixture,
      "cortex_record",
      {
        content: targetContent,
        source_class: "api_response",
        scope_id: SCOPE_A,
      },
      { "x-api-key": ADMIN_KEY },
    );
    expect(replay.status).toBe(200);
    expect(replay.isError).toBe(true);
    expect(String(replay.body["code"] ?? "")).toBe("tombstone_blocked");

    const recovery = await recallOnClients(fixture, fixture.query, ADMIN_KEY);
    expect(recovery.cli.result.exitCode).toBe(0);
    expect(recovery.mcp.status).toBe(200);
    expect(recovery.py.ok).toBe(true);
    const recoveryStrings = clientRecallStrings(recovery);
    for (const text of Object.values(recoveryStrings)) {
      expect(text).toContain(controlMarker);
      expect(text).toContain(controlId);
      expect(text).not.toContain(targetMarker);
      expect(text).not.toContain(targetId);
    }
  }, 120_000);
});
