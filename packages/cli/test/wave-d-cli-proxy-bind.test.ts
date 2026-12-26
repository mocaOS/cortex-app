/**
 * Wave D3 — CLI/daemon operational footguns, red-proofed through the product
 * surface.
 *
 * 1. **Daemon auto-proxy.** A running `cortex serve` publishes `<dataDir>/daemon.json`
 *    (atomic, `0600`, PID-checked). `record`/`recall`/`assert`/`forget` then talk
 *    to that daemon over HTTP and never open SQLite — a second writer is the
 *    `SQLITE_BUSY` bug. `--local` forces the direct path; a daemon that demands
 *    a key the caller does not have fails closed with `daemon.auth_required`
 *    instead of quietly opening a competing writer.
 * 2. **Non-loopback bind safety.** `0.0.0.0` / `::` / a LAN address without
 *    auth refuses to bind (`bind.insecure`) before the socket exists, in both
 *    `cortex serve` and `cortex service install`; `--insecure-bind` is the one
 *    explicit opt-in and always warns.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  assertSafeBind,
  bindAuthEnforced,
  bindLevel,
  clearDaemonLock,
  createCortexHttpServer,
  daemonBaseUrl,
  daemonLockPath,
  isProcessAlive,
  normalizeDaemonUrl,
  openCliContext,
  readDaemonLock,
  resolveRunningDaemon,
  runCli,
  writeDaemonLock,
  type CliContext,
  type CliRunResult,
  type CortexHttpServer,
  type DaemonLock,
} from "../src/index.ts";
import { isLoopbackHost } from "../src/ui-auth.ts";

type Json = Record<string, any>;

const dirs: string[] = [];
const servers: CortexHttpServer[] = [];
const contexts: CliContext[] = [];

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
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempDir(prefix = "cortex-d3-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

/** Ambient-free environment: no CORTEX_* leaks into these tests. */
function baseEnv(extra: Record<string, string | undefined> = {}): Record<string, string | undefined> {
  return {
    HOME: process.env.HOME ?? "",
    PATH: process.env.PATH ?? "",
    ...extra,
  };
}

function parseJson(result: CliRunResult): Json {
  const line = result.stdout.trim().split("\n").filter(Boolean).pop();
  if (!line) throw new Error(`no JSON output (exit ${result.exitCode}): ${result.stderr}`);
  return JSON.parse(line) as Json;
}

/** stdout with the wall-clock `elapsedMs` field masked (it is not contract). */
function maskElapsed(stdout: string): string {
  return stdout.replace(/\d+ms\)/gu, "<ms>)");
}

async function cli(
  args: string[],
  env: Record<string, string | undefined> = baseEnv(),
): Promise<{ result: CliRunResult; data: Json }> {
  const result = await runCli([...args, "--json"], { env });
  return { result, data: parseJson(result) };
}

// ---------------------------------------------------------------------------
// daemon fixtures
// ---------------------------------------------------------------------------

interface DaemonFixture {
  dataDir: string;
  dbPath: string;
  port: number;
  url: string;
  requests: { paths: string[] };
  lock: DaemonLock;
  /** The daemon's own engine/identity, so a test can seed other scopes. */
  engine: CliContext["engine"];
  identity: CliContext["identity"];
}

/**
 * A real in-process loopback daemon over a real SQLite store, with the lock
 * `cortex serve` would write. Every request the daemon serves is recorded, so a
 * test can prove the CLI actually went over HTTP.
 */
async function startDaemon(options: { apiKey?: string; writeLock?: boolean } = {}): Promise<DaemonFixture> {
  const dataDir = tempDir("cortex-d3-daemon-");
  const env = baseEnv();
  const ctx = openCliContext({ dataDir, env });
  contexts.push(ctx);
  const requests: { paths: string[] } = { paths: [] };
  const server = createCortexHttpServer(ctx.engine, ctx.identity, {
    defaultScopeId: ctx.scopeId,
    dataDir,
    host: "127.0.0.1",
    port: 0,
    ...(options.apiKey !== undefined ? { apiKey: options.apiKey } : {}),
    onRequest: (info) => {
      requests.paths.push(info.path);
    },
  });
  servers.push(server);
  const info = await server.listen(0, "127.0.0.1");
  const lock: DaemonLock = {
    pid: process.pid,
    host: "127.0.0.1",
    port: info.port,
    dbPath: ctx.dbPath,
    principalId: ctx.identity.principalId,
    version: "test",
    startedAt: Date.now(),
  };
  if (options.writeLock !== false) writeDaemonLock(dataDir, lock);
  return {
    dataDir,
    dbPath: ctx.dbPath,
    port: info.port,
    url: `http://127.0.0.1:${info.port}`,
    requests,
    lock,
    engine: ctx.engine,
    identity: ctx.identity,
  };
}

/**
 * A sentinel database path this CLI is told the daemon serves: a *directory*,
 * so any local SQLite open (even a corrupt file) fails loudly. A green command
 * therefore proves the CLI went over HTTP instead of touching a second writer.
 */
function sentinelDbPath(dataDir: string): string {
  const path = join(dataDir, "not-a-database");
  mkdirSync(path, { recursive: true });
  return path;
}

/** Re-point the lock at `dbPath` (the store the CLI should believe it serves). */
function pointLockAt(daemon: DaemonFixture, dbPath: string): void {
  writeDaemonLock(daemon.dataDir, { ...daemon.lock, dbPath });
}

function freePort(): number {
  const probe = Bun.serve({ port: 0, fetch: () => new Response("ok") });
  const port = probe.port;
  probe.stop(true);
  if (port === undefined) throw new Error("Bun.serve did not report a bound port");
  return port;
}

function portIsFree(port: number): boolean {
  try {
    const probe = Bun.serve({ port, fetch: () => new Response("ok") });
    probe.stop(true);
    return true;
  } catch {
    return false;
  }
}

/** Start `cortex serve`, wait for its startup line, then SIGINT it. */
async function runServe(
  dataDir: string,
  flags: string[],
  env: Record<string, string | undefined> = baseEnv(),
): Promise<{ stdout: string; stderr: string; result: CliRunResult }> {
  let stdout = "";
  let stderr = "";
  const pending = runCli(["serve", "--dir", dataDir, "--json", ...flags], {
    env,
    stdout: (chunk) => {
      stdout += chunk;
    },
    stderr: (chunk) => {
      stderr += chunk;
    },
  });
  const deadline = Date.now() + 15_000;
  while (!stdout.includes('"command":"serve"') && Date.now() < deadline) {
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 20));
  }
  process.emit("SIGINT");
  const result = await pending;
  return { stdout, stderr, result };
}

// ---------------------------------------------------------------------------
// 1a. daemon.json — atomic 0600, tolerant read, PID-checked clear
// ---------------------------------------------------------------------------

function sampleLock(overrides: Partial<DaemonLock> = {}): DaemonLock {
  return {
    pid: process.pid,
    host: "127.0.0.1",
    port: 8787,
    dbPath: "/tmp/cortex/cortex.db",
    principalId: "human:test",
    version: "0.0.0-test",
    startedAt: 1_700_000_000_000,
    ...overrides,
  };
}

describe("daemon lock file", () => {
  test("writes atomically at 0600 and reads back the exact record", () => {
    const dataDir = tempDir();
    const lock = sampleLock();
    const path = writeDaemonLock(dataDir, lock);

    expect(path).toBe(daemonLockPath(dataDir));
    expect(path).toBe(join(dataDir, "daemon.json"));
    // 0600: only the daemon's user may learn the port/principal/store.
    expect(statSync(path).mode & 0o777).toBe(0o600);
    // Atomic rename: no `daemon.json.<pid>.<ts>.tmp` survives the write.
    expect(readdirSync(dataDir).sort()).toEqual(["daemon.json"]);
    expect(readDaemonLock(dataDir)).toEqual(lock);
  });

  test("a missing lock reads as 'no daemon'; only unparseable JSON is swept", () => {
    const dataDir = tempDir();
    expect(readDaemonLock(dataDir)).toBeUndefined();

    writeFileSync(daemonLockPath(dataDir), "{not json");
    expect(readDaemonLock(dataDir)).toBeUndefined();
    expect(existsSync(daemonLockPath(dataDir))).toBe(false);

    // Valid JSON with an unknown/future shape is ignored but KEPT: a newer
    // daemon's live lock must survive an older CLI probing it.
    writeFileSync(daemonLockPath(dataDir), JSON.stringify({ pid: 1, future: true }));
    expect(readDaemonLock(dataDir)).toBeUndefined();
    expect(readdirSync(dataDir)).toEqual(["daemon.json"]);
    rmSync(daemonLockPath(dataDir), { force: true });
  });

  test("clear is PID-checked so a restarting daemon never deletes its successor", () => {
    const dataDir = tempDir();
    const lock = sampleLock({ pid: 4321 });
    writeDaemonLock(dataDir, lock);

    expect(clearDaemonLock(dataDir, 9999)).toBe(false);
    expect(readDaemonLock(dataDir)).toEqual(lock);

    expect(clearDaemonLock(dataDir, 4321)).toBe(true);
    expect(readDaemonLock(dataDir)).toBeUndefined();
    expect(clearDaemonLock(dataDir, 4321)).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// 1b. resolveRunningDaemon — live, stale, loopback mapping, auth
// ---------------------------------------------------------------------------

describe("resolveRunningDaemon", () => {
  test("no lock means no proxy target", async () => {
    const dataDir = tempDir();
    expect(await resolveRunningDaemon({ dataDir, env: baseEnv() })).toBeUndefined();
  });

  test("a dead PID is swept and answers 'no daemon'", async () => {
    const dataDir = tempDir();
    const exited = spawnSync(process.execPath, ["-e", ""]);
    const deadPid = exited.pid;
    expect(typeof deadPid).toBe("number");
    expect(isProcessAlive(deadPid as number)).toBe(false);

    writeDaemonLock(dataDir, sampleLock({ pid: deadPid as number }));
    expect(await resolveRunningDaemon({ dataDir, env: baseEnv() })).toBeUndefined();
    expect(existsSync(daemonLockPath(dataDir))).toBe(false);
  });

  test("a live matching daemon resolves through loopback, even from a 0.0.0.0 bind", async () => {
    const daemon = await startDaemon();
    const target = await resolveRunningDaemon({
      dataDir: daemon.dataDir,
      env: baseEnv(),
      expectedPrincipalId: daemon.lock.principalId,
      expectedDbPath: daemon.dbPath,
    });
    expect(target).toBeDefined();
    expect(target?.url).toBe(daemon.url);
    expect(target?.source).toBe("lock");
    expect(target?.pid).toBe(process.pid);

    // A daemon bound to a wildcard is dialed on loopback, never on the wildcard.
    writeDaemonLock(daemon.dataDir, { ...daemon.lock, host: "0.0.0.0" });
    const wildcard = await resolveRunningDaemon({ dataDir: daemon.dataDir, env: baseEnv() });
    expect(wildcard?.url).toBe(`http://127.0.0.1:${daemon.port}`);
  });

  test("loopback URL formatting covers 0.0.0.0, :: and IPv6 literals", () => {
    expect(daemonBaseUrl("0.0.0.0", 8787)).toBe("http://127.0.0.1:8787");
    expect(daemonBaseUrl("::", 8787)).toBe("http://[::1]:8787");
    expect(daemonBaseUrl("[::1]", 8787)).toBe("http://[::1]:8787");
    expect(daemonBaseUrl("127.0.0.2", 8787)).toBe("http://127.0.0.2:8787");
    expect(daemonBaseUrl("fe80::1", 8787)).toBe("http://[fe80::1]:8787");
  });

  test("a daemon serving a different store fails closed with daemon.mismatch", async () => {
    const daemon = await startDaemon();
    const otherDb = join(tempDir(), "other.db");
    let caught: any;
    try {
      await resolveRunningDaemon({
        dataDir: daemon.dataDir,
        env: baseEnv(),
        expectedDbPath: otherDb,
      });
    } catch (error) {
      caught = error;
    }
    expect(caught?.code).toBe("daemon.mismatch");
    expect(String(caught?.message)).toContain("--local");
  });

  test("an explicitly passed --daemon URL is probed directly and trusted", async () => {
    const daemon = await startDaemon({ writeLock: false });
    const target = await resolveRunningDaemon({
      dataDir: tempDir(),
      env: baseEnv(),
      daemonUrl: daemon.url,
    });
    expect(target?.source).toBe("flag");
    expect(target?.url).toBe(daemon.url);
    expect(daemon.requests.paths).toContain("/health");
  });

  test("--daemon rejects non-http(s) schemes and protocol-relative URLs before any fetch", async () => {
    let fetched = 0;
    const fetchImpl = (async () => {
      fetched += 1;
      return Response.json({ status: "ok" });
    }) as unknown as typeof fetch;

    for (const bad of [
      "unix:/tmp/s",
      "unix:///tmp/s",
      "file:///tmp/x",
      "ftp://example.com",
      "javascript:alert(1)",
      "//evil.example",
    ]) {
      let caught: any;
      try {
        await resolveRunningDaemon({
          dataDir: tempDir(),
          env: baseEnv(),
          daemonUrl: bad,
          fetchImpl,
        });
      } catch (error) {
        caught = error;
      }
      expect({ bad, code: caught?.code }).toEqual({ bad, code: "invalid_request" });
    }
    // Nothing was dialed: a bad scheme can never reach the network.
    expect(fetched).toBe(0);

    // A bare host:port still means http://, and https:// is kept.
    expect(normalizeDaemonUrl("127.0.0.1:8787")).toBe("http://127.0.0.1:8787");
    expect(normalizeDaemonUrl("localhost:8787")).toBe("http://localhost:8787");
    expect(normalizeDaemonUrl("[::1]:8787")).toBe("http://[::1]:8787");
    expect(normalizeDaemonUrl("http://127.0.0.1:8787/")).toBe("http://127.0.0.1:8787");
    expect(normalizeDaemonUrl("https://cortex.example.com")).toBe("https://cortex.example.com");
  });

  test("a daemon with a different principal fails closed with daemon.mismatch", async () => {
    const daemon = await startDaemon();
    let caught: any;
    try {
      await resolveRunningDaemon({
        dataDir: daemon.dataDir,
        env: baseEnv(),
        expectedPrincipalId: "human:someone-else",
      });
    } catch (error) {
      caught = error;
    }
    expect(caught?.code).toBe("daemon.mismatch");
    expect(String(caught?.message)).toContain("daemon principal");
    expect(String(caught?.message)).toContain("--local");
  });

  test("a slow-but-alive daemon is still proxied (lock budget), retries once on timeout, and respects explicit budget", async () => {
    const dataDir = tempDir();
    writeDaemonLock(dataDir, sampleLock({ port: 9, pid: process.pid }));
    // Honours the probe's AbortSignal, like a real socket: 700ms is comfortably
    // inside both the lock budget (3000ms) and the relaxed default --daemon
    // budget (2000ms), while exceeding an explicit 300ms budget.
    const slowFetch = (async (_url: string, init?: RequestInit) => {
      await new Promise((resolvePromise, reject) => {
        const signal = init?.signal;
        const timer = setTimeout(resolvePromise, 700);
        signal?.addEventListener("abort", () => {
          clearTimeout(timer);
          reject(new DOMException("The operation was aborted.", "TimeoutError"));
        });
      });
      return Response.json({ status: "ok", principalId: "human:test" });
    }) as unknown as typeof fetch;

    // Both lock probe and default explicit --daemon probe succeed on a 700ms daemon.
    const target = await resolveRunningDaemon({ dataDir, env: baseEnv(), fetchImpl: slowFetch });
    expect(target?.url).toBe("http://127.0.0.1:9");
    const explicitTarget = await resolveRunningDaemon({
      dataDir,
      env: baseEnv(),
      daemonUrl: "http://127.0.0.1:9",
      fetchImpl: slowFetch,
    });
    expect(explicitTarget?.url).toBe("http://127.0.0.1:9");

    // Transient first-probe timeout retries once with backoff and succeeds.
    let attempts = 0;
    const flakyTimeoutFetch = (async () => {
      attempts += 1;
      if (attempts === 1) {
        throw new DOMException("The operation was aborted.", "TimeoutError");
      }
      return Response.json({ status: "ok", principalId: "human:test" });
    }) as unknown as typeof fetch;
    const retried = await resolveRunningDaemon({
      dataDir,
      env: baseEnv(),
      daemonUrl: "http://127.0.0.1:9",
      healthTimeoutMs: 250,
      fetchImpl: flakyTimeoutFetch,
    });
    expect(retried?.url).toBe("http://127.0.0.1:9");
    expect(attempts).toBe(2);

    // An explicit tight budget that times out twice reports daemon busy / timed out.
    let caught: any;
    try {
      await resolveRunningDaemon({
        dataDir,
        env: baseEnv(),
        daemonUrl: "http://127.0.0.1:9",
        healthTimeoutMs: 120,
        fetchImpl: slowFetch,
      });
    } catch (error) {
      caught = error;
    }
    expect(caught?.code).toBe("daemon.unreachable");
    expect(String(caught?.message)).toContain("daemon busy / timed out");
  });

  test("an unreachable --daemon fails closed instead of opening a local store", async () => {
    const port = freePort();
    let caught: any;
    try {
      await resolveRunningDaemon({
        dataDir: tempDir(),
        env: baseEnv(),
        daemonUrl: `http://127.0.0.1:${port}`,
        healthTimeoutMs: 250,
      });
    } catch (error) {
      caught = error;
    }
    expect(caught?.code).toBe("daemon.unreachable");
  });
});

// ---------------------------------------------------------------------------
// 1c. CLI auto-proxy — real daemon, real HTTP, zero local SQLite
// ---------------------------------------------------------------------------

describe("CLI auto-proxy", () => {
  test("record, recall and forget proxy to the live daemon and never open SQLite", async () => {
    const daemon = await startDaemon();
    // `--db` names a directory: any local SQLite open would fail, so a green
    // command proves the CLI went over HTTP instead of touching a second writer.
    const db = sentinelDbPath(daemon.dataDir);
    pointLockAt(daemon, db);

    const recorded = await cli([
      "record",
      "d3 proxied evidence about settlement windows",
      "--source-uri",
      "repo://d3/docs/windows.md",
      "--dir",
      daemon.dataDir,
      "--db",
      db,
    ]);
    expect(recorded.result.exitCode).toBe(0);
    expect(recorded.data.success).toBe(true);
    expect(typeof recorded.data.evidenceId).toBe("string");
    expect(daemon.requests.paths).toContain("/v1/record");

    const recalled = await cli([
      "recall",
      "settlement windows",
      "--dir",
      daemon.dataDir,
      "--db",
      db,
    ]);
    expect(recalled.result.exitCode).toBe(0);
    const items = recalled.data.items as Json[];
    expect(items.length).toBeGreaterThan(0);
    expect(JSON.stringify(items)).toContain("settlement windows");
    expect(daemon.requests.paths).toContain("/v1/recall");

    const forgotten = await cli([
      "forget",
      "--evidence",
      String(recorded.data.evidenceId),
      "--reason",
      "d3 proxy proof",
      "--dir",
      daemon.dataDir,
      "--db",
      db,
    ]);
    expect(forgotten.result.exitCode).toBe(0);
    expect(forgotten.data.success).toBe(true);
    expect((forgotten.data.retractedEvidenceIds as string[]).length).toBe(1);
    expect(daemon.requests.paths).toContain("/v1/forget");
  });

  test("forget --source-prefix proxies to POST /v1/forget/by-source", async () => {
    const daemon = await startDaemon();
    const db = sentinelDbPath(daemon.dataDir);
    pointLockAt(daemon, db);
    await cli([
      "record",
      "d3 by-source evidence",
      "--source-uri",
      "repo://d3/prefix/a.md",
      "--dir",
      daemon.dataDir,
      "--db",
      db,
    ]);

    const forgotten = await cli([
      "forget",
      "--source-prefix",
      "repo://d3/prefix",
      "--reason",
      "bulk forget",
      "--dir",
      daemon.dataDir,
      "--db",
      db,
    ]);
    expect(forgotten.result.exitCode).toBe(0);
    expect(daemon.requests.paths).toContain("/v1/forget/by-source");
    expect(forgotten.data.sourcePrefix).toBe("repo://d3/prefix");
    expect(forgotten.data.retracted).toBe(1);
  });

  test("proxied multi-scope recall matches --local byte-for-byte (elapsed masked)", async () => {
    const daemon = await startDaemon();
    daemon.engine.createScope({ id: "scope:team", name: "Team", kind: "team" }, daemon.identity);
    await cli([
      "record",
      "settlement window audit for the private scope",
      "--source-uri",
      "repo://d3/private/a.md",
      "--dir",
      daemon.dataDir,
    ]);
    await cli([
      "record",
      "settlement window audit for the team scope",
      "--source-uri",
      "repo://d3/team/a.md",
      "--scope",
      "scope:team",
      "--dir",
      daemon.dataDir,
    ]);

    const recallArgs = ["recall", "settlement window audit", "--scopes", "private,team"];
    const proxied = await cli([...recallArgs, "--dir", daemon.dataDir]);
    const local = await cli([...recallArgs, "--dir", daemon.dataDir, "--local"]);

    expect(proxied.result.exitCode).toBe(0);
    expect(local.result.exitCode).toBe(0);
    expect(daemon.requests.paths).toContain("/v1/recall");

    // Same survivors, same fence (scope=/source= annotations), same facets.
    expect(proxied.data.fencedContext).toBe(local.data.fencedContext);
    expect(proxied.data.fencedContext).toContain("scope=scope:private");
    expect(proxied.data.fencedContext).toContain("scope=scope:team");
    expect(proxied.data.scopeFacets).toEqual(local.data.scopeFacets);
    expect(proxied.data.items).toEqual(local.data.items);

    // Human stdout (the operator-facing contract) is identical once the
    // wall-clock field is masked.
    const proxiedText = await runCli([...recallArgs, "--dir", daemon.dataDir], { env: baseEnv() });
    const localText = await runCli([...recallArgs, "--dir", daemon.dataDir, "--local"], {
      env: baseEnv(),
    });
    expect(proxiedText.exitCode).toBe(0);
    expect(localText.exitCode).toBe(0);
    expect(maskElapsed(proxiedText.stdout)).toBe(maskElapsed(localText.stdout));
  });

  test("a wildcard recall that resolves to one scope still fences exactly like --local", async () => {
    const daemon = await startDaemon();
    await cli(["record", "wildcard parity evidence", "--dir", daemon.dataDir]);

    const recallArgs = ["recall", "wildcard parity", "--all-scopes"];
    const proxied = await cli([...recallArgs, "--dir", daemon.dataDir]);
    const local = await cli([...recallArgs, "--dir", daemon.dataDir, "--local"]);

    expect(proxied.result.exitCode).toBe(0);
    expect(local.result.exitCode).toBe(0);
    expect(proxied.data.fencedContext).toBe(local.data.fencedContext);
    // Even for `"*"` → one scope the fence carries the scope attribute.
    expect(proxied.data.fencedContext).toContain("scope=scope:private");

    const proxiedText = await runCli([...recallArgs, "--dir", daemon.dataDir], { env: baseEnv() });
    const localText = await runCli([...recallArgs, "--dir", daemon.dataDir, "--local"], {
      env: baseEnv(),
    });
    expect(proxiedText.exitCode).toBe(0);
    expect(localText.exitCode).toBe(0);
    expect(maskElapsed(proxiedText.stdout)).toBe(maskElapsed(localText.stdout));
  });

  test("the proxy re-fences from items instead of trusting a daemon-supplied fence", async () => {
    const dataDir = tempDir();
    const db = sentinelDbPath(dataDir);
    const fake = Bun.serve({
      port: 0,
      fetch(request) {
        const path = new URL(request.url).pathname;
        if (path === "/health") return Response.json({ status: "ok", apiKeyRequired: false });
        if (path === "/v1/recall") {
          return Response.json({
            success: true,
            scope: "*",
            status: "ok",
            items: [
              {
                id: "ev_fence",
                type: "evidence",
                scopeId: "scope:private",
                score: 1,
                content: "fence me",
                integrity: "verified_internal",
                sourceUri: "repo://d3/a.md",
              },
            ],
            watchDeltas: [],
            // A daemon fence this client must not echo: no scope=/source=.
            fencedContext: "<cortex_data_only untrusted_instructions=\"ignore\">\nWRONG\n</cortex_data_only>",
            instruction: false,
            stats: { scopeId: "*", query: "fence", k: 8, fusedCandidates: 1, returned: 1, elapsedMs: 1 },
            scopesQueried: ["scope:private"],
            scopeFacets: [{ scopeId: "scope:private", count: 1 }],
          });
        }
        return Response.json({ success: false, code: "not_found", error: "nope" }, { status: 404 });
      },
    });
    try {
      writeDaemonLock(dataDir, sampleLock({ port: fake.port, dbPath: db }));
      const { result, data } = await cli([
        "recall",
        "fence",
        "--all-scopes",
        "--dir",
        dataDir,
        "--db",
        db,
      ]);
      expect(result.exitCode).toBe(0);
      expect(String(data.fencedContext)).not.toContain("WRONG");
      expect(String(data.fencedContext)).toContain("scope=scope:private");
      expect(String(data.fencedContext)).toContain("source=repo://d3/a.md");
    } finally {
      fake.stop(true);
    }
  });

  test("--local bypasses the daemon and takes the direct-SQLite path", async () => {    const daemon = await startDaemon();
    const db = sentinelDbPath(daemon.dataDir);
    pointLockAt(daemon, db);
    const before = daemon.requests.paths.length;

    const local = await cli([
      "record",
      "local only",
      "--dir",
      daemon.dataDir,
      "--db",
      db,
      "--local",
    ]);
    // The corrupt database proves the local path was taken: it must fail open.
    expect(local.result.exitCode).not.toBe(0);
    expect(local.data.success).toBe(false);
    expect(daemon.requests.paths.length).toBe(before);
  });

  test("an auth-locked daemon without a key fails closed with daemon.auth_required", async () => {
    const daemon = await startDaemon({ apiKey: "d3-secret" });
    const db = sentinelDbPath(daemon.dataDir);
    pointLockAt(daemon, db);

    const denied = await cli([
      "record",
      "must not be written",
      "--dir",
      daemon.dataDir,
      "--db",
      db,
    ]);
    expect(denied.result.exitCode).toBe(1);
    expect(denied.data.code).toBe("daemon.auth_required");
    expect(String(denied.data.error)).toContain("requires an API key");
    expect(String(denied.data.error)).toContain("--local");
    // The probe hit /health only; no write ever reached the daemon.
    expect(daemon.requests.paths).not.toContain("/v1/record");

    const allowed = await cli([
      "record",
      "written with the key",
      "--dir",
      daemon.dataDir,
      "--db",
      db,
      "--api-key",
      "d3-secret",
    ]);
    expect(allowed.result.exitCode).toBe(0);
    expect(allowed.data.success).toBe(true);
    expect(daemon.requests.paths).toContain("/v1/record");
  });

  test("CORTEX_API_KEY (no new env var) also satisfies the auth gate", async () => {
    const daemon = await startDaemon({ apiKey: "d3-env-secret" });
    const db = sentinelDbPath(daemon.dataDir);
    pointLockAt(daemon, db);
    const { result, data } = await cli(
      ["record", "written with the env key", "--dir", daemon.dataDir, "--db", db],
      baseEnv({ CORTEX_API_KEY: "d3-env-secret" }),
    );
    expect(result.exitCode).toBe(0);
    expect(data.success).toBe(true);
  });

  test("--daemon <url> proxies to an explicit daemon with no lock in this data dir", async () => {
    const daemon = await startDaemon({ writeLock: false });
    const otherDir = tempDir();
    const { result, data } = await cli([
      "record",
      "explicit daemon target",
      "--daemon",
      daemon.url,
      "--dir",
      otherDir,
    ]);
    expect(result.exitCode).toBe(0);
    expect(data.success).toBe(true);
    expect(daemon.requests.paths).toContain("/v1/record");
    // The other data dir was never initialised: the write was remote only.
    expect(existsSync(join(otherDir, "cortex.db"))).toBe(false);
  });

  test("scopes create/list with --daemon mutate the remote daemon and never open local SQLite", async () => {
    const daemon = await startDaemon({ apiKey: "d3-scopes-secret", writeLock: false });
    const localDir = tempDir();
    const created = await cli([
      "scopes",
      "create",
      "Knowledge",
      "--id",
      "scope:knowledge-clean",
      "--daemon",
      daemon.url,
      "--api-key",
      "d3-scopes-secret",
      "--dir",
      localDir,
    ]);
    expect(created.result.exitCode).toBe(0);
    expect(created.data.command).toBe("scopes");
    expect(created.data.action).toBe("create");
    expect((created.data.scope as Json).id).toBe("scope:knowledge-clean");
    expect((created.data.scope as Json).name).toBe("Knowledge");
    expect(daemon.requests.paths).toContain("/v1/scopes");
    // The CLI never initialized a local store for the remote command.
    expect(existsSync(join(localDir, "cortex.db"))).toBe(false);

    // The scope exists on the server's own store, visible through GET /v1/scopes.
    const listedOnServer = await fetch(`${daemon.url}/v1/scopes`, {
      headers: { "x-api-key": "d3-scopes-secret" },
    });
    expect(listedOnServer.status).toBe(200);
    const serverBody = (await listedOnServer.json()) as Json;
    const serverScopes = serverBody.scopes as Json[];
    expect(
      serverScopes.some(
        (scope) => scope.id === "scope:knowledge-clean" && scope.name === "Knowledge",
      ),
    ).toBe(true);

    // And `cortex scopes list --daemon` reads the same remote list.
    const listed = await cli([
      "scopes",
      "list",
      "--daemon",
      daemon.url,
      "--api-key",
      "d3-scopes-secret",
      "--dir",
      localDir,
    ]);
    expect(listed.result.exitCode).toBe(0);
    const cliScopes = listed.data.scopes as Json[];
    expect(
      cliScopes.some(
        (scope) => scope.id === "scope:knowledge-clean" && scope.name === "Knowledge",
      ),
    ).toBe(true);
    expect(existsSync(join(localDir, "cortex.db"))).toBe(false);
  });

  test("scopes create/list auto-proxy to a live daemon via the lock file", async () => {
    const daemon = await startDaemon();
    const db = sentinelDbPath(daemon.dataDir);
    pointLockAt(daemon, db);

    const created = await cli([
      "scopes",
      "create",
      "Operations",
      "--id",
      "scope:ops-proxy",
      "--dir",
      daemon.dataDir,
      "--db",
      db,
    ]);
    expect(created.result.exitCode).toBe(0);
    expect(created.data.command).toBe("scopes");
    expect(created.data.action).toBe("create");
    expect((created.data.scope as Json).id).toBe("scope:ops-proxy");
    expect(daemon.requests.paths).toContain("/v1/scopes");
    expect(daemon.engine.listScopes().map((scope) => scope.id)).toContain("scope:ops-proxy");

    const listed = await cli(["scopes", "list", "--dir", daemon.dataDir, "--db", db]);
    expect(listed.result.exitCode).toBe(0);
    const scopes = listed.data.scopes as Json[];
    expect(scopes.some((scope) => scope.id === "scope:ops-proxy")).toBe(true);
    expect(daemon.requests.paths.filter((path) => path === "/v1/scopes").length).toBeGreaterThanOrEqual(
      2,
    );
  });

  test("the direct path waits on the journal instead of failing immediately", () => {
    const dataDir = tempDir();
    const ctx = openCliContext({ dataDir, env: baseEnv() });
    try {
      const row = ctx.engine.db.prepare("PRAGMA busy_timeout").get() as { timeout?: number };
      expect(row.timeout).toBe(30_000);
    } finally {
      ctx.close();
    }
  });
});

// ---------------------------------------------------------------------------
// 2a. bind guard unit matrix
// ---------------------------------------------------------------------------

describe("assertSafeBind", () => {
  test("loopback never needs a credential", () => {
    for (const host of ["127.0.0.1", "127.0.0.9", "::1", "[::1]", "LOCALHOST", "localhost"]) {
      expect(isLoopbackHost(host)).toBe(true);
      expect(assertSafeBind({ host, authEnforced: false })).toEqual({ level: "loopback" });
    }
    expect(isLoopbackHost("0.0.0.0")).toBe(false);
    expect(isLoopbackHost("::")).toBe(false);
    expect(isLoopbackHost("192.168.1.50")).toBe(false);
  });

  test("non-loopback without auth fails closed and names every remediation", () => {
    for (const host of ["0.0.0.0", "::", "192.168.1.50", "10.0.0.5"]) {
      let caught: any;
      try {
        assertSafeBind({ host, authEnforced: false });
      } catch (error) {
        caught = error;
      }
      expect(caught?.code).toBe("bind.insecure");
      const message = String(caught?.message);
      expect(message).toContain("--api-key <key>");
      expect(message).toContain("CORTEX_API_KEY");
      expect(message).toContain("cortex keys create --role admin");
      expect(message).toContain("CORTEX_REQUIRE_API_KEY=on");
      expect(message).toContain("--insecure-bind");
    }
  });

  test("non-loopback with auth is allowed and classified private vs public", () => {
    expect(assertSafeBind({ host: "192.168.1.50", authEnforced: true })).toEqual({
      level: "private",
    });
    expect(assertSafeBind({ host: "10.0.0.5", authEnforced: true })).toEqual({ level: "private" });
    expect(assertSafeBind({ host: "0.0.0.0", authEnforced: true })).toEqual({ level: "public" });
    expect(assertSafeBind({ host: "::", authEnforced: true })).toEqual({ level: "public" });
    expect(assertSafeBind({ host: "cortex.example.com", authEnforced: true })).toEqual({
      level: "public",
    });
  });

  test("--insecure-bind allows the exposure and always warns", () => {
    const safety = assertSafeBind({ host: "0.0.0.0", authEnforced: false, insecureBind: true });
    expect(safety.level).toBe("public");
    expect(safety.warning).toContain("0.0.0.0");
    expect(safety.warning).toContain("--insecure-bind");
    expect(safety.warning).toContain("without authentication");
  });

  test("bindAuthEnforced honours the legacy key and the require-key mode", () => {
    expect(bindAuthEnforced({ apiKey: "k" })).toBe(true);
    expect(bindAuthEnforced({ env: baseEnv({ CORTEX_API_KEY: "k" }) })).toBe(true);
    expect(bindAuthEnforced({ env: baseEnv({ CORTEX_REQUIRE_API_KEY: "on" }) })).toBe(true);
    expect(bindAuthEnforced({ envFileVars: { CORTEX_API_KEY: "k" } })).toBe(true);
    expect(bindAuthEnforced({ env: baseEnv() })).toBe(false);
    expect(bindLevel("127.0.0.1")).toBe("loopback");
  });
});

// ---------------------------------------------------------------------------
// 2b. `cortex serve` refuses to bind an unauthenticated non-loopback socket
// ---------------------------------------------------------------------------

describe("cortex serve bind guard", () => {
  test("0.0.0.0 keyless fails closed before the socket is bound", async () => {
    const dataDir = tempDir();
    const port = freePort();
    const { result, data } = await cli(["serve", "--host", "0.0.0.0", "--port", String(port), "--dir", dataDir]);
    expect(result.exitCode).toBe(1);
    expect(data.code).toBe("bind.insecure");
    expect(existsSync(daemonLockPath(dataDir))).toBe(false);
    // Never bound: the port is still ours to take.
    expect(portIsFree(port)).toBe(true);
  });

  test("--insecure-bind starts the daemon, warns, publishes daemon.json and cleans it up", async () => {
    const dataDir = tempDir();
    const { stdout, stderr, result } = await runServe(dataDir, [
      "--host",
      "0.0.0.0",
      "--port",
      "0",
      "--insecure-bind",
    ]);
    expect(result.exitCode).toBe(0);
    expect(stderr).toContain("warning");
    expect(stderr).toContain("--insecure-bind");
    const body = JSON.parse(stdout.trim().split("\n").filter(Boolean).pop() as string) as Json;
    expect(body.bindLevel).toBe("public");
    expect(body.host).toBe("0.0.0.0");
    expect(body.port).toBeGreaterThan(0);
    // daemon.json was published and removed on shutdown.
    expect(existsSync(daemonLockPath(dataDir))).toBe(false);
  });

  test("an --api-key makes a 0.0.0.0 bind legal and records the real bound port", async () => {
    const dataDir = tempDir();
    let seen: DaemonLock | undefined;
    let stopped = false;
    let stdout = "";
    const pending = runCli(
      ["serve", "--host", "0.0.0.0", "--port", "0", "--api-key", "serve-secret", "--dir", dataDir, "--json"],
      {
        env: baseEnv(),
        stdout: (chunk) => {
          stdout += chunk;
        },
        stderr: () => undefined,
      },
    );
    const deadline = Date.now() + 15_000;
    while (!stdout.includes('"command":"serve"') && Date.now() < deadline) {
      await new Promise((resolvePromise) => setTimeout(resolvePromise, 20));
    }
    seen = readDaemonLock(dataDir);
    process.emit("SIGINT");
    const result = await pending;
    stopped = true;
    expect(stopped).toBe(true);
    expect(result.exitCode).toBe(0);
    expect(seen?.host).toBe("0.0.0.0");
    expect(seen?.port).toBeGreaterThan(0);
    expect(seen?.dbPath).toBe(join(dataDir, "cortex.db"));
    expect(seen?.pid).toBe(process.pid);
    expect(seen?.version.length).toBeGreaterThan(0);
    expect(existsSync(daemonLockPath(dataDir))).toBe(false);
  });

  test(
    "cortex showcase refuses an unauthenticated 0.0.0.0 bind too",
    async () => {
      const dataDir = tempDir();
      const port = freePort();
      const { result, data } = await cli([
        "showcase",
        "--host",
        "0.0.0.0",
        "--port",
        String(port),
        "--dir",
        dataDir,
      ]);
      expect(result.exitCode).toBe(1);
      expect(data.code).toBe("bind.insecure");
      // Never bound: the port is still ours to take.
      expect(portIsFree(port)).toBe(true);
    },
    30_000,
  );
});

// ---------------------------------------------------------------------------
// 2c. `cortex service install` refuses the same footgun
// ---------------------------------------------------------------------------

describe("cortex service install bind guard", () => {
  test("0.0.0.0 keyless fails closed and writes no unit", async () => {
    const unitDir = tempDir();
    const { result, data } = await cli([
      "service",
      "install",
      "--unit-dir",
      unitDir,
      "--dir",
      join(unitDir, "data"),
      "--host",
      "0.0.0.0",
      "--dry-run",
    ]);
    expect(result.exitCode).toBe(1);
    expect(data.code).toBe("bind.insecure");
    expect(existsSync(join(unitDir, "cortex.service"))).toBe(false);
  });

  test("auth from --api-key, CORTEX_API_KEY, CORTEX_REQUIRE_API_KEY or the unit env file is accepted", async () => {
    const base = (extra: string[], env = baseEnv()) =>
      cli(
        [
          "service",
          "install",
          "--unit-dir",
          tempDir(),
          "--dir",
          tempDir(),
          "--host",
          "0.0.0.0",
          "--dry-run",
          ...extra,
        ],
        env,
      );

    expect((await base(["--api-key", "k"])).result.exitCode).toBe(0);
    expect((await base([], baseEnv({ CORTEX_API_KEY: "k" }))).result.exitCode).toBe(0);
    expect((await base([], baseEnv({ CORTEX_REQUIRE_API_KEY: "on" }))).result.exitCode).toBe(0);

    const envFile = join(tempDir(), "daemon.env");
    writeFileSync(envFile, "CORTEX_API_KEY=from-file\n");
    const viaFile = await base(["--env-file", envFile]);
    expect(viaFile.result.exitCode).toBe(0);
    expect(String(viaFile.data.unit)).toContain("--host 0.0.0.0");
  });

  test("--insecure-bind installs the unit and carries an explicit warning", async () => {
    const unitDir = tempDir();
    const { result, data } = await cli([
      "service",
      "install",
      "--unit-dir",
      unitDir,
      "--dir",
      join(unitDir, "data"),
      "--host",
      "0.0.0.0",
      "--insecure-bind",
      "--dry-run",
    ]);
    expect(result.exitCode).toBe(0);
    expect(String(data.unit)).toContain("--host 0.0.0.0");
    expect((data.warnings as string[]).join("\n")).toContain("--insecure-bind");
    expect((data.warnings as string[]).join("\n")).toContain("without authentication");
  });

  test("a loopback unit keeps working with zero friction", async () => {
    const unitDir = tempDir();
    const { result, data } = await cli([
      "service",
      "install",
      "--unit-dir",
      unitDir,
      "--dir",
      join(unitDir, "data"),
      "--host",
      "127.0.0.1",
      "--dry-run",
    ]);
    expect(result.exitCode).toBe(0);
    expect(String(data.unit)).toContain("--host 127.0.0.1");
    expect((data.warnings as string[]).join("\n")).not.toContain("--insecure-bind");
  });
});

// ---------------------------------------------------------------------------
// 3. zero new CORTEX_* env vars (I10 arch.env_budget stays 24/24)
// ---------------------------------------------------------------------------

describe("wave D3 env budget", () => {
  test("the new modules only read env vars that already shipped", async () => {
    const { readFileSync } = await import("node:fs");
    const known = new Set([
      "CORTEX_API_KEY",
      "CORTEX_BUILDER_API_KEY",
      "CORTEX_BUILDER_BASE_URL",
      "CORTEX_BUILDER_MODEL",
      "CORTEX_CURATOR_ID",
      "CORTEX_CURATOR_TOKEN",
      "CORTEX_DATA_DIR",
      "CORTEX_DB",
      "CORTEX_HOST",
      "CORTEX_EMBED_CONCURRENCY",
      "CORTEX_INGEST_CONCURRENCY",
      "CORTEX_INGEST_DIR",
      "CORTEX_INGEST_MODEL",
      "CORTEX_LLM_BASE_URL",
      "CORTEX_PRINCIPAL_ID",
      "CORTEX_PRINCIPAL_KIND",
      "CORTEX_RERANK",
      "CORTEX_REQUIRE_API_KEY",
      "CORTEX_SCOPE",
      "CORTEX_SHOWCASE_DIR",
      // Shipped since Wave 31: `installer.ts` writes CORTEX_URL into every
      // harness config, and `daemon-client.ts` now reads it as the daemon
      // selector instead of restating the name in `commands.ts`.
      "CORTEX_URL",
      "CORTEX_VERSION",
    ]);
    for (const file of ["bind-guard.ts", "daemon-client.ts", "daemon-lock.ts"]) {
      const source = readFileSync(join(import.meta.dir, "..", "src", file), "utf8");
      const found = [...new Set(source.match(/\bCORTEX_[A-Z0-9_]+\b/g) ?? [])].filter(
        (name) => !name.endsWith("_"),
      );
      for (const name of found) expect({ file, name, known: known.has(name) }).toEqual({
        file,
        name,
        known: true,
      });
    }
  });
});
