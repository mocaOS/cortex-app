/**
 * Spec 24 §4 — canonical project target and generated installer local configs.
 *
 * Everything runs in disposable temp homes / project directories with an
 * injected environment; no test touches the host store or an external network.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { CortexEngine, generateKeypair } from "@mocaos/cortex-core";

import { writeDaemonLock, type DaemonLock } from "../src/daemon-lock.ts";
import {
  buildHarnessMcpTargetConfig,
  diagnoseCortexTarget,
  formatTargetDiagnostic,
  resolveCanonicalScope,
  resolveCortexTarget,
  verifyCortexTarget,
} from "../src/target-resolver.ts";

const cleanups: Array<() => void> = [];

afterEach(() => {
  while (cleanups.length > 0) (cleanups.pop() as () => void)();
});

function tempDir(prefix = "cortex-p57-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function baseEnv(home: string, extra: Record<string, string | undefined> = {}) {
  return { HOME: home, PATH: process.env.PATH, TMPDIR: process.env.TMPDIR, ...extra };
}

function lockAt(dataDir: string, dbPath: string, port = 8787): DaemonLock {
  const lock: DaemonLock = {
    pid: process.pid,
    host: "127.0.0.1",
    port,
    dbPath,
    principalId: "human:p57-test",
    version: "2.2.0",
    startedAt: Date.now(),
  };
  writeDaemonLock(dataDir, lock);
  return lock;
}

function jsonFetch(handler: (url: string, init?: RequestInit) => Response | Promise<Response>) {
  const calls: string[] = [];
  const fake = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    calls.push(url);
    return handler(url, init);
  }) as unknown as typeof fetch;
  return { fetchImpl: fake, calls };
}

async function seedScopes(dbPath: string, scopeIds: readonly string[]): Promise<void> {
  const engine = new CortexEngine({ dbPath });
  try {
    const signer = generateKeypair("human:p57-seed", "human");
    engine.registerPrincipal(signer);
    for (const scopeId of scopeIds) {
      if (!engine.getScope(scopeId)) {
        engine.createScope({ id: scopeId, name: scopeId, kind: "private" }, signer);
      }
      await engine.recordEvidence(
        {
          scopeId,
          content: `seed content for ${scopeId}`,
          sourceUri: `repo://p57/${scopeId}.md`,
          sourceClass: "doc",
        },
        signer,
      );
    }
  } finally {
    engine.close();
  }
}

// ---------------------------------------------------------------------------
// target precedence
// ---------------------------------------------------------------------------

describe("resolveCortexTarget precedence", () => {
  test("flags beat env, env beats daemon lock, lock beats home default", async () => {
    const home = tempDir("cortex-p57-home-");
    const cwd = tempDir("cortex-p57-cwd-");
    const envDir = join(home, "env-data");
    const envDb = join(home, "env-db", "cortex.db");

    // Explicit --db beats CORTEX_DB, CORTEX_DATA_DIR and a configured CORTEX_URL.
    const explicitDb = join(home, "flag", "explicit.db");
    const fromDbFlag = await resolveCortexTarget({
      dbPath: explicitDb,
      env: baseEnv(home, {
        CORTEX_DB: envDb,
        CORTEX_DATA_DIR: envDir,
        CORTEX_URL: "http://127.0.0.1:1",
      }),
      cwd,
      probe: false,
    });
    expect(fromDbFlag.mode).toBe("local");
    expect(fromDbFlag.source).toBe("flag");
    expect(fromDbFlag.dbPath).toBe(resolve(explicitDb));
    expect(fromDbFlag.scopeId).toBe("scope:private");

    // Explicit --dir beats env and resolves <dir>/cortex.db.
    const explicitDir = join(home, "flag-dir");
    const fromDirFlag = await resolveCortexTarget({
      dir: explicitDir,
      env: baseEnv(home, { CORTEX_DB: envDb, CORTEX_DATA_DIR: envDir }),
      cwd,
      probe: false,
    });
    expect(fromDirFlag).toMatchObject({
      mode: "local",
      source: "flag",
      dbPath: join(resolve(explicitDir), "cortex.db"),
      scopeId: "scope:private",
    });

    // Explicit --url beats env local paths and probes the daemon.
    const explicitUrl = "http://127.0.0.1:8787";
    const explicitProbe = jsonFetch(() =>
      Response.json({ status: "ok", scope: "scope:private", version: "2.2.0" }),
    );
    const fromUrlFlag = await resolveCortexTarget({
      url: explicitUrl,
      env: baseEnv(home, { CORTEX_DB: envDb, CORTEX_DATA_DIR: envDir }),
      cwd,
      fetchImpl: explicitProbe.fetchImpl,
    });
    expect(fromUrlFlag).toMatchObject({
      mode: "daemon",
      source: "flag",
      daemonUrl: explicitUrl,
      scopeId: "scope:private",
      errors: [],
    });
    expect(explicitProbe.calls).toEqual([`${explicitUrl}/health`]);

    // Env CORTEX_DB beats daemon lock and home default.
    lockAt(join(home, ".cortex"), join(home, ".cortex", "cortex.db"));
    const fromEnvDb = await resolveCortexTarget({
      env: baseEnv(home, { CORTEX_DB: envDb }),
      cwd,
      probe: false,
    });
    expect(fromEnvDb).toMatchObject({
      mode: "local",
      source: "env",
      dbPath: resolve(envDb),
    });

    // Env CORTEX_DATA_DIR beats daemon lock and home default.
    const fromEnvDir = await resolveCortexTarget({
      env: baseEnv(home, { CORTEX_DATA_DIR: envDir }),
      cwd,
      probe: false,
    });
    expect(fromEnvDir).toMatchObject({
      mode: "local",
      source: "env",
      dbPath: join(resolve(envDir), "cortex.db"),
    });

    // Env CORTEX_URL prefers the configured daemon over local env.
    const envProbe = jsonFetch(() => Response.json({ status: "ok", scope: "scope:private" }));
    const fromEnvUrl = await resolveCortexTarget({
      env: baseEnv(home, {
        CORTEX_URL: "http://127.0.0.1:8788/",
        CORTEX_DB: envDb,
      }),
      cwd,
      fetchImpl: envProbe.fetchImpl,
    });
    expect(fromEnvUrl.mode).toBe("daemon");
    expect(fromEnvUrl.source).toBe("env");
    expect(fromEnvUrl.daemonUrl).toBe("http://127.0.0.1:8788");
    expect(fromEnvUrl.errors).toEqual([]);
    expect(fromEnvUrl.warnings.some((w) => w.code === "daemon_preferred_over_local_env")).toBe(
      true,
    );

    // Active daemon lock beats the home default.
    const lockProbe = jsonFetch(() => Response.json({ status: "ok", scope: "scope:private" }));
    const fromLock = await resolveCortexTarget({
      env: baseEnv(home),
      cwd,
      fetchImpl: lockProbe.fetchImpl,
    });
    expect(fromLock).toMatchObject({
      mode: "daemon",
      source: "daemon-lock",
      daemonUrl: "http://127.0.0.1:8787",
      dbPath: join(resolve(home), ".cortex", "cortex.db"),
      scopeId: "scope:private",
    });
    expect(lockProbe.calls).toContain("http://127.0.0.1:8787/health");

    // No flags/env and no live lock -> $HOME/.cortex/cortex.db.
    const noLockHome = tempDir("cortex-p57-home-empty-");
    const fromHome = await resolveCortexTarget({
      env: baseEnv(noLockHome),
      cwd,
      probe: false,
    });
    expect(fromHome).toMatchObject({
      mode: "local",
      source: "home",
      dbPath: join(resolve(noLockHome), ".cortex", "cortex.db"),
      scopeId: "scope:private",
    });
    expect(fromHome.errors).toEqual([]);
  });

  test("--local forces standalone local mode over env daemon URL and active lock", async () => {
    const home = tempDir("cortex-p57-local-");
    lockAt(join(home, ".cortex"), join(home, ".cortex", "cortex.db"));
    const result = await resolveCortexTarget({
      local: true,
      env: baseEnv(home, { CORTEX_URL: "http://127.0.0.1:8787" }),
      cwd: tempDir("cortex-p57-local-cwd-"),
      probe: false,
    });
    expect(result).toMatchObject({
      mode: "local",
      source: "home",
      dbPath: join(resolve(home), ".cortex", "cortex.db"),
      scopeId: "scope:private",
    });
    expect(result.errors).toEqual([]);
    expect(result.warnings.some((w) => w.code === "daemon_url_ignored")).toBe(true);
  });

  test("explicit --db plus --url fails closed with a typed conflict", async () => {
    const home = tempDir("cortex-p57-conflict-");
    const result = await resolveCortexTarget({
      dbPath: join(home, "one.db"),
      url: "http://127.0.0.1:8787",
      env: baseEnv(home),
      cwd: home,
      probe: false,
    });
    expect(result.mode).toBe("daemon");
    expect(result.errors.some((e) => e.code === "target_conflict")).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// cwd independence
// ---------------------------------------------------------------------------

describe("resolveCortexTarget cwd independence", () => {
  test("two different cwds resolve the same home store and never create ./cortex.db", async () => {
    const home = tempDir("cortex-p57-cwds-home-");
    const cwdA = tempDir("cortex-p57-cwd-a-");
    const cwdB = tempDir("cortex-p57-cwd-b-");
    const env = baseEnv(home);

    const a = await resolveCortexTarget({ env, cwd: cwdA });
    const b = await resolveCortexTarget({ env, cwd: cwdB });

    const expected = join(resolve(home), ".cortex", "cortex.db");
    expect(a.mode).toBe("local");
    expect(b.mode).toBe("local");
    expect(a.source).toBe("home");
    expect(b.source).toBe("home");
    expect(a.dbPath).toBe(expected);
    expect(b.dbPath).toBe(expected);
    expect(a.scopeId).toBe(b.scopeId);
    expect(existsSync(join(cwdA, "cortex.db"))).toBe(false);
    expect(existsSync(join(cwdB, "cortex.db"))).toBe(false);
  });

  test("two cwds with a live daemon lock resolve the same daemon target", async () => {
    const home = tempDir("cortex-p57-cwds-lock-home-");
    const cwdA = tempDir("cortex-p57-cwd-lock-a-");
    const cwdB = tempDir("cortex-p57-cwd-lock-b-");
    const dbPath = join(resolve(home), ".cortex", "cortex.db");
    lockAt(join(home, ".cortex"), dbPath, 8899);
    const env = baseEnv(home);

    const a = await resolveCortexTarget({ env, cwd: cwdA, probe: false });
    const b = await resolveCortexTarget({ env, cwd: cwdB, probe: false });

    expect(a).toMatchObject({ mode: "daemon", source: "daemon-lock", dbPath });
    expect(b).toMatchObject({ mode: "daemon", source: "daemon-lock", dbPath });
    expect(a.daemonUrl).toBe("http://127.0.0.1:8899");
    expect(b.daemonUrl).toBe(a.daemonUrl);
    expect(existsSync(join(cwdA, "cortex.db"))).toBe(false);
    expect(existsSync(join(cwdB, "cortex.db"))).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// disconnected daemon fails closed
// ---------------------------------------------------------------------------

describe("disconnected daemon fails closed", () => {
  test("CORTEX_URL unreachable returns daemon_unreachable and creates no local store", async () => {
    const home = tempDir("cortex-p57-dead-home-");
    const cwd = tempDir("cortex-p57-dead-cwd-");
    const failing = jsonFetch(() => {
      throw new Error("connect ECONNREFUSED 127.0.0.1:65534");
    });

    const result = await resolveCortexTarget({
      env: baseEnv(home, { CORTEX_URL: "http://127.0.0.1:65534" }),
      cwd,
      fetchImpl: failing.fetchImpl,
    });

    expect(result.mode).toBe("daemon");
    expect(result.source).toBe("env");
    expect(result.daemonUrl).toBe("http://127.0.0.1:65534");
    expect(result.errors.some((e) => e.code === "daemon_unreachable")).toBe(true);
    expect(result.dbPath).toBeUndefined();
    expect(existsSync(join(cwd, "cortex.db"))).toBe(false);
    expect(existsSync(join(home, ".cortex", "cortex.db"))).toBe(false);
    expect(failing.calls).toEqual(["http://127.0.0.1:65534/health"]);
  });

  test("an alive lock whose daemon is unreachable fails closed instead of falling back", async () => {
    const home = tempDir("cortex-p57-dead-lock-home-");
    const cwd = tempDir("cortex-p57-dead-lock-cwd-");
    const dbPath = join(resolve(home), ".cortex", "cortex.db");
    lockAt(join(home, ".cortex"), dbPath, 8790);
    const failing = jsonFetch(() => {
      throw new Error("no route to daemon");
    });

    const result = await resolveCortexTarget({
      env: baseEnv(home),
      cwd,
      fetchImpl: failing.fetchImpl,
    });

    expect(result.mode).toBe("daemon");
    expect(result.source).toBe("daemon-lock");
    expect(result.errors.some((e) => e.code === "daemon_unreachable")).toBe(true);
    expect(existsSync(dbPath)).toBe(false);
    expect(existsSync(join(cwd, "cortex.db"))).toBe(false);

    const formatted = formatTargetDiagnostic(result);
    expect(formatted).toContain("daemon_unreachable");
    expect(formatted).not.toContain("cortex.db\n");
  });

  test("a stale dead-PID lock is ignored with a warning and falls through to home", async () => {
    const home = tempDir("cortex-p57-stale-lock-home-");
    const cwd = tempDir("cortex-p57-stale-lock-cwd-");
    const dataDir = join(home, ".cortex");
    writeDaemonLock(dataDir, {
      pid: 2_147_483_000,
      host: "127.0.0.1",
      port: 8787,
      dbPath: join(dataDir, "cortex.db"),
      principalId: "human:dead",
      version: "2.2.0",
      startedAt: Date.now(),
    });

    const result = await resolveCortexTarget({
      env: baseEnv(home),
      cwd,
      probe: false,
    });

    expect(result.mode).toBe("local");
    expect(result.source).toBe("home");
    expect(result.dbPath).toBe(join(resolve(dataDir), "cortex.db"));
    expect(result.warnings.some((w) => w.code === "stale_daemon_lock")).toBe(true);
    expect(result.errors).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// canonical scope normalization and ambiguity
// ---------------------------------------------------------------------------

describe("resolveCanonicalScope", () => {
  test("maps bare private -> scope:private for new and canonical stores without creating a DB", () => {
    const dir = tempDir("cortex-p57-scope-new-");
    const missingDb = join(dir, "not-yet.db");

    const fresh = resolveCanonicalScope("private", { dbPath: missingDb });
    expect(fresh.scopeId).toBe("scope:private");
    expect(fresh.normalized).toBe(true);
    expect(fresh.ambiguous).toBe(false);
    expect(fresh.errors).toEqual([]);
    expect(existsSync(missingDb)).toBe(false);

    const canonicalOnly = resolveCanonicalScope("private", {
      existingScopes: ["scope:private"],
    });
    expect(canonicalOnly.scopeId).toBe("scope:private");
    expect(canonicalOnly.errors).toEqual([]);

    const legacyOnly = resolveCanonicalScope("private", {
      existingScopes: ["private"],
    });
    expect(legacyOnly.scopeId).toBe("private");
    expect(legacyOnly.errors).toEqual([]);
    expect(legacyOnly.warnings.some((w) => w.code === "legacy_private_scope")).toBe(true);
  });

  test("both literal private and scope:private yield ambiguity without merging data", async () => {
    const home = tempDir("cortex-p57-ambiguous-home-");
    const cwd = tempDir("cortex-p57-ambiguous-cwd-");
    const dbPath = join(home, "ambiguous.db");
    await seedScopes(dbPath, ["private", "scope:private"]);

    const scopeOnly = resolveCanonicalScope("private", {
      existingScopes: ["private", "scope:private"],
    });
    expect(scopeOnly.ambiguous).toBe(true);
    expect(scopeOnly.errors.map((e) => e.code)).toEqual(["ambiguous_private_scope"]);
    expect(scopeOnly.diagnostic?.code).toBe("ambiguous_private_scope");
    expect(scopeOnly.diagnostic?.message).toContain("both");
    expect(scopeOnly.diagnostic?.message).toContain("merge");

    const fromDb = resolveCanonicalScope("private", { dbPath });
    expect(fromDb.ambiguous).toBe(true);
    expect(fromDb.errors.map((e) => e.code)).toEqual(["ambiguous_private_scope"]);
    expect(fromDb.existingScopes).toEqual(["private", "scope:private"]);

    const target = await resolveCortexTarget({
      dbPath,
      env: baseEnv(home),
      cwd,
      probe: false,
    });
    expect(target.mode).toBe("local");
    expect(target.dbPath).toBe(resolve(dbPath));
    expect(target.errors.some((e) => e.code === "ambiguous_private_scope")).toBe(true);
    expect(target.scopeId).toBe("scope:private");

    // Both scopes and their independently seeded content survive untouched.
    const engine = new CortexEngine({ dbPath });
    try {
      const ids = engine.listScopes().map((scope) => scope.id).sort();
      expect(ids).toEqual(["private", "scope:private"]);
      const legacyHits = await engine.recall({
        scopeId: "private",
        query: "seed content for private",
        k: 5,
      });
      const canonicalHits = await engine.recall({
        scopeId: "scope:private",
        query: "seed content for scope:private",
        k: 5,
      });
      expect(legacyHits.items.some((item) => item.content.includes("for private"))).toBe(true);
      expect(
        canonicalHits.items.some((item) => item.content.includes("for scope:private")),
      ).toBe(true);
      expect(legacyHits.items.some((item) => item.scopeId !== "private")).toBe(false);
      expect(canonicalHits.items.some((item) => item.scopeId !== "scope:private")).toBe(false);
    } finally {
      engine.close();
    }
  });
});

// ---------------------------------------------------------------------------
// generated harness configs
// ---------------------------------------------------------------------------

describe("buildHarnessMcpTargetConfig", () => {
  test("pins absolute --db/CORTEX_DB and canonical scope:private with no CORTEX_URL", () => {
    const home = tempDir("cortex-p57-harness-home-");
    const project = tempDir("cortex-p57-harness-project-");
    const relativeDb = "data/cortex.db";
    const expectedDb = resolve(project, relativeDb);

    const claude = buildHarnessMcpTargetConfig("claude-code", {
      dbPath: relativeDb,
      cwd: project,
      homeDir: home,
      scopeId: "private",
      env: { HOME: home, CORTEX_URL: "http://127.0.0.1:8787" },
    });
    expect(claude.command).toBe("npx");
    expect(claude.args).toEqual([
      "-y",
      "@mocaos/cortex-mcp",
      "--db",
      expectedDb,
      "--scope",
      "scope:private",
    ]);
    expect(claude.env.CORTEX_DB).toBe(expectedDb);
    expect(claude.env.CORTEX_SCOPE).toBe("scope:private");
    expect("CORTEX_URL" in claude.env).toBe(false);
    expect(JSON.stringify(claude)).not.toContain("CORTEX_URL");

    const opencode = buildHarnessMcpTargetConfig("opencode", {
      dbPath: relativeDb,
      cwd: project,
      homeDir: home,
      scopeId: "private",
      env: { HOME: home, CORTEX_URL: "http://127.0.0.1:8787" },
    });
    expect(opencode.type).toBe("local");
    expect(opencode.codemode).toBe(false);
    expect(opencode.command).toEqual([
      "npx",
      "-y",
      "@mocaos/cortex-mcp",
      "--db",
      expectedDb,
      "--scope",
      "scope:private",
    ]);
    expect(opencode.environment.CORTEX_DB).toBe(expectedDb);
    expect(opencode.environment.CORTEX_SCOPE).toBe("scope:private");
    expect("CORTEX_URL" in opencode.environment).toBe(false);
    expect(JSON.stringify(opencode)).not.toContain("CORTEX_URL");

    const pi = buildHarnessMcpTargetConfig("pi", {
      dbPath: relativeDb,
      cwd: project,
      homeDir: home,
      scopeId: "private",
      env: { HOME: home, CORTEX_URL: "http://127.0.0.1:8787" },
    });
    expect(pi.exposure).toBe("direct");
    expect(pi.args).toEqual([
      "-y",
      "@mocaos/cortex-mcp",
      "--db",
      expectedDb,
      "--scope",
      "scope:private",
    ]);
    expect(pi.env.CORTEX_DB).toBe(expectedDb);
    expect(pi.env.CORTEX_SCOPE).toBe("scope:private");
    expect("CORTEX_URL" in pi.env).toBe(false);
    expect(JSON.stringify(pi)).not.toContain("CORTEX_URL");
  });

  test("two cwds resolving the same target generate byte-identical local harness pins", async () => {
    const home = tempDir("cortex-p57-harness-cwds-home-");
    const cwdA = tempDir("cortex-p57-harness-cwd-a-");
    const cwdB = tempDir("cortex-p57-harness-cwd-b-");
    const env = baseEnv(home);

    const targetA = await resolveCortexTarget({ env, cwd: cwdA });
    const targetB = await resolveCortexTarget({ env, cwd: cwdB });
    expect(targetA.dbPath).toBe(targetB.dbPath);

    const claudeA = buildHarnessMcpTargetConfig("claude-code", { target: targetA, env, cwd: cwdA });
    const claudeB = buildHarnessMcpTargetConfig("claude-code", { target: targetB, env, cwd: cwdB });
    expect(claudeA.env.CORTEX_DB).toBe(targetA.dbPath);
    expect(claudeB).toEqual(claudeA);
    expect(claudeA.env.CORTEX_SCOPE).toBe("scope:private");
  });
});

// ---------------------------------------------------------------------------
// content-free diagnostics
// ---------------------------------------------------------------------------

describe("diagnostics", () => {
  test("local health is read-only until the explicit disposable write->recall->forget check", async () => {
    const home = tempDir("cortex-p57-diag-home-");
    const cwd = tempDir("cortex-p57-diag-cwd-");
    const env = baseEnv(home);
    const target = await resolveCortexTarget({ env, cwd });
    expect(target.dbPath).toBe(join(resolve(home), ".cortex", "cortex.db"));

    const healthOnly = await diagnoseCortexTarget(target);
    expect(healthOnly.ok).toBe(true);
    expect(healthOnly.contentFree).toBe(true);
    expect(healthOnly.health).toMatchObject({ ok: true, dbExists: false, scopeCount: 0 });
    expect(healthOnly.disposable).toBeUndefined();
    expect(existsSync(target.dbPath as string)).toBe(false);

    const verified = await verifyCortexTarget(target);
    expect(verified.ok).toBe(true);
    expect(verified.health.ok).toBe(true);
    expect(verified.disposable).toMatchObject({
      attempted: true,
      ok: true,
      write: { ok: true },
      recall: { ok: true },
      forget: { ok: true },
    });
    expect(existsSync(target.dbPath as string)).toBe(true);

    const formatted = formatTargetDiagnostic(verified);
    expect(formatted).toContain("target: mode=local");
    expect(formatted).toContain("scope=scope:private");
    expect(formatted).toContain("health: ok");
    expect(formatted).toContain("disposable: ok write=ok recall=ok forget=ok");
    expect(formatted).toContain("result: ok");
    // Content-free: the disposable marker text never appears in the report.
    expect(formatted).not.toContain("cortex target check ");
    expect(JSON.stringify(verified)).not.toContain("cortex target check ");
  });

  test("daemon health and disposable HTTP probe are content-free", async () => {
    const home = tempDir("cortex-p57-diag-daemon-home-");
    let recordedMarker = "";
    let evidenceId = "ev_p57_diag";
    const daemonFetch = jsonFetch(async (url, init) => {
      const path = new URL(url).pathname;
      if (path === "/health") {
        return Response.json({
          status: "ok",
          version: "2.2.0",
          apiKeyRequired: false,
          scopes: 1,
          scope: "scope:private",
        });
      }
      const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      if (path === "/v1/record") {
        recordedMarker = String(body.content ?? "");
        evidenceId = "ev_p57_diag";
        return Response.json({ success: true, evidenceId, scopeId: "scope:private" });
      }
      if (path === "/v1/recall") {
        return Response.json({
          success: true,
          status: "ok",
          items: [{ id: evidenceId, content: recordedMarker, scopeId: "scope:private" }],
        });
      }
      if (path === "/v1/forget") {
        return Response.json({
          success: true,
          scopeId: "scope:private",
          retractedEvidenceIds: [evidenceId],
        });
      }
      return Response.json({ success: false, code: "not_found" }, { status: 404 });
    });

    const target = await resolveCortexTarget({
      url: "http://127.0.0.1:8787",
      env: baseEnv(home),
      cwd: home,
      fetchImpl: daemonFetch.fetchImpl,
    });
    expect(target.mode).toBe("daemon");
    expect(target.errors).toEqual([]);

    const verified = await verifyCortexTarget(target, {
      fetchImpl: daemonFetch.fetchImpl,
      timeoutMs: 500,
    });
    expect(verified.ok).toBe(true);
    expect(verified.disposable?.ok).toBe(true);
    expect(verified.errors).toEqual([]);
    expect(daemonFetch.calls).toContain("http://127.0.0.1:8787/v1/record");
    expect(daemonFetch.calls).toContain("http://127.0.0.1:8787/v1/recall");
    expect(daemonFetch.calls).toContain("http://127.0.0.1:8787/v1/forget");
    expect(recordedMarker.startsWith("cortex target check ")).toBe(true);

    const formatted = formatTargetDiagnostic(verified);
    expect(formatted).toContain("target: mode=daemon");
    expect(formatted).toContain("daemon=http://127.0.0.1:8787");
    expect(formatted).toContain("disposable: ok write=ok recall=ok forget=ok");
    expect(formatted).not.toContain("cortex target check ");
    expect(JSON.stringify(verified)).not.toContain("cortex target check ");
  });
});
