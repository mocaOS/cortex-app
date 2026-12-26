/**
 * Wave 64 (Spec 25 §4) — canonical target resolver tests.
 *
 * Covers store precedence, cwd independence (no stray `<cwd>/.cortex/scope.db`),
 * private -> scope:private canonicalization, literal-vs-canonical scope split
 * diagnostics, fail-closed disconnected-daemon behavior, content-free store
 * fingerprints, effective model roles and strict env/hygiene constraints.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { CortexEngine, generateKeypair } from "../src/index.ts";
import {
  UNIFIED_DOCUMENTED_ENV_VARS,
  UNIFIED_TARGET_DIAGNOSTIC_CODES,
  computeStoreFingerprint,
  formatUnifiedTargetDiagnostic,
  resolveUnifiedCortexTarget,
  resolveUnifiedScope,
  type UnifiedCortexTargetResolution,
} from "../src/p64-target-resolver.ts";

const cleanups: Array<() => void> = [];

afterEach(() => {
  while (cleanups.length > 0) (cleanups.pop() as () => void)();
});

function tempDir(prefix = "cortex-p64-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function baseEnv(
  home: string,
  extra: Record<string, string | undefined> = {},
): Record<string, string | undefined> {
  return { HOME: home, PATH: process.env.PATH, TMPDIR: process.env.TMPDIR, ...extra };
}

function expectOk(result: UnifiedCortexTargetResolution) {
  if (!result.ok) {
    throw new Error(`expected ok target, got ${result.code}: ${result.message}`);
  }
  return result;
}

function expectFailure(result: UnifiedCortexTargetResolution) {
  if (result.ok) {
    throw new Error(`expected failed target, got mode=${result.mode} db=${result.dbPath}`);
  }
  return result;
}

function jsonFetch(
  handler: (url: string, init?: RequestInit) => Response | Promise<Response>,
) {
  const calls: Array<{ url: string; headers: Record<string, string> }> = [];
  const fake = (async (input: string | URL | Request, init?: RequestInit) => {
    const url =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.toString()
          : input.url;
    const headers: Record<string, string> = {};
    if (init?.headers && typeof init.headers === "object" && !Array.isArray(init.headers)) {
      for (const [key, value] of Object.entries(init.headers as Record<string, string>)) {
        headers[key.toLowerCase()] = String(value);
      }
    }
    calls.push({ url, headers });
    return handler(url, init);
  }) as unknown as typeof fetch;
  return { fetchImpl: fake, calls };
}

async function seedScopes(
  dbPath: string,
  scopeIds: readonly string[],
  contentByScope: Record<string, string> = {},
): Promise<void> {
  const engine = new CortexEngine({ dbPath, ensureDefaultScope: false });
  try {
    const signer = generateKeypair("human:p64-seed", "human");
    engine.registerPrincipal(signer);
    for (const scopeId of scopeIds) {
      if (!engine.getScope(scopeId)) {
        engine.createScope({ id: scopeId, name: scopeId, kind: "private" }, signer);
      }
      const content = contentByScope[scopeId];
      if (content !== undefined) {
        await engine.recordEvidence(
          {
            scopeId,
            content,
            sourceUri: `repo://p64/${encodeURIComponent(scopeId)}.md`,
            sourceClass: "doc",
          },
          signer,
        );
      }
    }
  } finally {
    engine.close();
  }
}

// ---------------------------------------------------------------------------
// 1. store path precedence and defaults
// ---------------------------------------------------------------------------

describe("resolveUnifiedCortexTarget store precedence", () => {
  test("explicit --db beats CORTEX_DB, profile config and the home default", async () => {
    const home = tempDir("cortex-p64-precedence-home-");
    const cwd = tempDir("cortex-p64-precedence-cwd-");
    const explicit = join(home, "flag", "explicit.db");
    const envDb = join(home, "env", "env.db");
    const profileDb = join(home, "profile", "profile.db");

    const result = await resolveUnifiedCortexTarget({
      dbPath: explicit,
      profileConfig: { dbPath: profileDb },
      env: baseEnv(home, { CORTEX_DB: envDb, CORTEX_DATA_DIR: join(home, "env-data") }),
      cwd,
    });

    expect(result.ok).toBe(true);
    const ok = expectOk(result);
    expect(ok.mode).toBe("local");
    expect(ok.source).toBe("flag");
    expect(ok.dbPath).toBe(resolve(explicit));
    expect(ok.scopeId).toBe("scope:private");
    expect(ok.profileConfigUsed).toBe(true);
    expect(ok.storeFingerprint?.canonicalPath).toBe(resolve(explicit));
    expect(ok.storeFingerprint?.exists).toBe(false);
    expect(existsSync(explicit)).toBe(false);
    expect(existsSync(envDb)).toBe(false);
    expect(existsSync(profileDb)).toBe(false);
  });

  test("explicit --dir resolves <dir>/cortex.db and beats env/profile", async () => {
    const home = tempDir("cortex-p64-dir-home-");
    const cwd = tempDir("cortex-p64-dir-cwd-");
    const explicitDir = join(home, "explicit-dir");
    const result = await resolveUnifiedCortexTarget({
      dir: explicitDir,
      profileConfig: { dbPath: join(home, "profile.db") },
      env: baseEnv(home, { CORTEX_DB: join(home, "env.db") }),
      cwd,
    });
    const ok = expectOk(result);
    expect(ok.source).toBe("flag");
    expect(ok.dbPath).toBe(join(resolve(explicitDir), "cortex.db"));
    expect(ok.storeFingerprint?.exists).toBe(false);
  });

  test("CORTEX_DB beats profile config and home; CORTEX_DB_PATH is the documented fallback", async () => {
    const home = tempDir("cortex-p64-envdb-home-");
    const cwd = tempDir("cortex-p64-envdb-cwd-");
    const envDb = join(home, "env", "chosen.db");

    const fromDb = expectOk(
      await resolveUnifiedCortexTarget({
        profileConfig: { dbPath: join(home, "profile.db") },
        env: baseEnv(home, { CORTEX_DB: envDb }),
        cwd,
      }),
    );
    expect(fromDb.source).toBe("env");
    expect(fromDb.dbPath).toBe(resolve(envDb));
    expect(fromDb.storeFingerprint?.exists).toBe(false);

    const fromDbPath = expectOk(
      await resolveUnifiedCortexTarget({
        profileConfig: { dbPath: join(home, "profile.db") },
        env: baseEnv(home, { CORTEX_DB_PATH: join(home, "harness", "harness.db") }),
        cwd,
      }),
    );
    expect(fromDbPath.source).toBe("env");
    expect(fromDbPath.dbPath).toBe(resolve(home, "harness", "harness.db"));

    const fromDataDir = expectOk(
      await resolveUnifiedCortexTarget({
        profileConfig: { dbPath: join(home, "profile.db") },
        env: baseEnv(home, { CORTEX_DATA_DIR: join(home, "data-dir") }),
        cwd,
      }),
    );
    expect(fromDataDir.source).toBe("env");
    expect(fromDataDir.dbPath).toBe(join(resolve(home, "data-dir"), "cortex.db"));
  });

  test("profile config (object and JSON file) beats the home default", async () => {
    const home = tempDir("cortex-p64-profile-home-");
    const cwd = tempDir("cortex-p64-profile-cwd-");

    const fromObject = expectOk(
      await resolveUnifiedCortexTarget({
        profileConfig: { store_path: "data/from-object.db", scope: "private" },
        env: baseEnv(home),
        cwd,
      }),
    );
    expect(fromObject.source).toBe("profile");
    expect(fromObject.dbPath).toBe(resolve(cwd, "data/from-object.db"));
    expect(fromObject.scopeId).toBe("scope:private");
    expect(fromObject.profileConfigUsed).toBe(true);

    const configDir = join(home, "profile-config");
    mkdirSync(configDir, { recursive: true });
    const configPath = join(configDir, "cortex.json");
    writeFileSync(
      configPath,
      JSON.stringify({
        db_path: "./stores/custom.db",
        scope: "scope:team",
        profiles: {
          work: { db_path: "./work.db", scope: "scope:team:work" },
        },
      }),
    );

    const fromFile = expectOk(
      await resolveUnifiedCortexTarget({
        profileConfigPath: configPath,
        env: baseEnv(home),
        cwd,
      }),
    );
    expect(fromFile.source).toBe("profile");
    expect(fromFile.dbPath).toBe(resolve(configDir, "stores/custom.db"));
    expect(fromFile.scopeId).toBe("scope:team");
    expect(existsSync(configDir)).toBe(true);

    const fromNamedProfile = expectOk(
      await resolveUnifiedCortexTarget({
        profileConfigPath: configPath,
        profileName: "work",
        env: baseEnv(home),
        cwd,
      }),
    );
    expect(fromNamedProfile.dbPath).toBe(resolve(configDir, "work.db"));
    expect(fromNamedProfile.scopeId).toBe("scope:team:work");
  });

  test("profile config diagnostics: missing path warns through; invalid JSON fails closed", async () => {
    const home = tempDir("cortex-p64-profilebad-home-");
    const cwd = tempDir("cortex-p64-profilebad-cwd-");
    const missing = join(home, "missing.json");

    const missingResult = expectOk(
      await resolveUnifiedCortexTarget({
        profileConfigPath: missing,
        env: baseEnv(home),
        cwd,
      }),
    );
    expect(missingResult.source).toBe("home");
    expect(missingResult.dbPath).toBe(join(resolve(home), ".cortex", "cortex.db"));
    expect(
      missingResult.warnings.some((entry) => entry.code === "profile_config_missing"),
    ).toBe(true);
    expect(existsSync(join(home, ".cortex"))).toBe(false);

    const badPath = join(home, "bad.json");
    writeFileSync(badPath, "{ not json");
    const bad = expectFailure(
      await resolveUnifiedCortexTarget({
        profileConfigPath: badPath,
        env: baseEnv(home),
        cwd,
      }),
    );
    expect(bad.code).toBe(UNIFIED_TARGET_DIAGNOSTIC_CODES.PROFILE_CONFIG_INVALID);
    expect(bad.errors.some((entry) => entry.code === "profile_config_invalid")).toBe(true);
    expect(existsSync(join(home, ".cortex"))).toBe(false);
    expect(existsSync(join(cwd, ".cortex"))).toBe(false);
  });

  test("two different cwds resolve the exact same home store and create nothing local", async () => {
    const home = tempDir("cortex-p64-cwds-home-");
    const cwdA = tempDir("cortex-p64-cwd-a-");
    const cwdB = tempDir("cortex-p64-cwd-b-");
    const env = baseEnv(home);

    const a = expectOk(
      await resolveUnifiedCortexTarget({ env, cwd: cwdA, harness: "pi" }),
    );
    const b = expectOk(
      await resolveUnifiedCortexTarget({ env, cwd: cwdB, harness: "opencode" }),
    );

    const expected = join(resolve(home), ".cortex", "cortex.db");
    expect(a.dbPath).toBe(expected);
    expect(b.dbPath).toBe(expected);
    expect(a.source).toBe("home");
    expect(b.source).toBe("home");
    expect(a.scopeId).toBe("scope:private");
    expect(b.scopeId).toBe("scope:private");
    expect(a.storeFingerprint).toEqual(b.storeFingerprint);
    expect(a.storeFingerprint?.exists).toBe(false);

    for (const cwd of [cwdA, cwdB]) {
      expect(existsSync(join(cwd, ".cortex", "scope.db"))).toBe(false);
      expect(existsSync(join(cwd, ".cortex"))).toBe(false);
      expect(existsSync(join(cwd, "cortex.db"))).toBe(false);
    }
    expect(existsSync(join(home, ".cortex"))).toBe(false);
  });

  test("tilde expansion applies to explicit, env and homeDir paths", async () => {
    const home = tempDir("cortex-p64-tilde-home-");
    const cwd = tempDir("cortex-p64-tilde-cwd-");
    const result = expectOk(
      await resolveUnifiedCortexTarget({
        dbPath: "~/nested/tilde.db",
        env: baseEnv(home),
        cwd,
      }),
    );
    expect(result.dbPath).toBe(join(resolve(home), "nested", "tilde.db"));
    expect(result.storeFingerprint?.canonicalPath).toBe(join(resolve(home), "nested", "tilde.db"));
  });
});

// ---------------------------------------------------------------------------
// 2. canonical scope resolution and literal/canonical split diagnostics
// ---------------------------------------------------------------------------

describe("scope canonicalization and ambiguous_scope_split", () => {
  test("bare private canonicalizes to scope:private on a fresh store without creating a DB", () => {
    const dir = tempDir("cortex-p64-scope-fresh-");
    const missingDb = join(dir, "not-yet.db");

    const scope = resolveUnifiedScope({ requestedScope: "private", dbPath: missingDb });
    expect(scope.scopeId).toBe("scope:private");
    expect(scope.normalized).toBe(true);
    expect(scope.ambiguous).toBe(false);
    expect(scope.errors).toEqual([]);
    expect(scope.warnings.some((entry) => entry.code === "scope_normalized")).toBe(true);
    expect(existsSync(missingDb)).toBe(false);
  });

  test("canonical-only store maps private -> scope:private; legacy-only keeps literal private with warning", async () => {
    const home = tempDir("cortex-p64-scope-legacy-home-");
    const canonicalDb = join(home, "canonical.db");
    await seedScopes(canonicalDb, ["scope:private"]);

    const canonical = resolveUnifiedScope({ requestedScope: "private", dbPath: canonicalDb });
    expect(canonical.scopeId).toBe("scope:private");
    expect(canonical.ambiguous).toBe(false);
    expect(canonical.existingScopes).toEqual(["scope:private"]);
    expect(canonical.errors).toEqual([]);

    const legacyDb = join(home, "legacy.db");
    await seedScopes(legacyDb, ["private"]);
    const legacy = resolveUnifiedScope({ requestedScope: "private", dbPath: legacyDb });
    expect(legacy.scopeId).toBe("private");
    expect(legacy.normalized).toBe(false);
    expect(legacy.ambiguous).toBe(false);
    expect(legacy.errors).toEqual([]);
    expect(legacy.warnings.some((entry) => entry.code === "legacy_private_scope")).toBe(true);

    const legacyTarget = expectOk(
      await resolveUnifiedCortexTarget({
        dbPath: legacyDb,
        env: baseEnv(home),
        cwd: home,
      }),
    );
    expect(legacyTarget.scopeId).toBe("private");
    expect(legacyTarget.warnings.some((entry) => entry.code === "legacy_private_scope")).toBe(
      true,
    );
  });

  test("both literal private and scope:private yield typed ambiguity without merge or mutation", async () => {
    const home = tempDir("cortex-p64-ambiguous-home-");
    const cwd = tempDir("cortex-p64-ambiguous-cwd-");
    const dbPath = join(home, "ambiguous.db");
    await seedScopes(dbPath, ["private", "scope:private"], {
      private: "LEGACY_PRIVATE_MARKER",
      "scope:private": "CANONICAL_PRIVATE_MARKER",
    });
    const before = computeStoreFingerprint(dbPath);

    for (const requestedScope of ["private", "scope:private"] as const) {
      const scope = resolveUnifiedScope({ requestedScope, dbPath });
      expect(scope.ambiguous).toBe(true);
      expect(scope.scopeId).toBe("scope:private");
      expect(scope.diagnostic?.code).toBe("ambiguous_scope_split");
      expect(scope.diagnostic?.severity).toBe("error");
      expect(scope.diagnostic?.message).toContain("both");
      expect(scope.diagnostic?.message).toContain("merge");
      expect(scope.candidateIds).toEqual(["private", "scope:private"]);
      expect(scope.existingScopes).toEqual(["private", "scope:private"]);
      expect(scope.errors.map((entry) => entry.code)).toEqual(["ambiguous_scope_split"]);
    }

    const result = expectFailure(
      await resolveUnifiedCortexTarget({
        dbPath,
        env: baseEnv(home),
        cwd,
        harness: "hermes",
      }),
    );
    expect(result.code).toBe("ambiguous_scope_split");
    expect(result.mode).toBe("local");
    expect(result.source).toBe("flag");
    expect(result.dbPath).toBe(resolve(dbPath));
    expect(result.scopeId).toBe("scope:private");
    expect(result.scope?.ambiguous).toBe(true);
    expect(result.existingScopes).toEqual(["private", "scope:private"]);
    expect(
      result.diagnostics.some(
        (entry) => entry.code === "ambiguous_scope_split" && entry.severity === "error",
      ),
    ).toBe(true);
    expect(result.errors.some((entry) => entry.code === "ambiguous_scope_split")).toBe(true);
    expect(result.storeFingerprint?.digest).toBe(before.digest);
    expect(result.storeFingerprint?.isSqlite).toBe(true);

    // Content-free diagnostics and zero writes/merges.
    expect(JSON.stringify(result)).not.toContain("LEGACY_PRIVATE_MARKER");
    expect(JSON.stringify(result)).not.toContain("CANONICAL_PRIVATE_MARKER");
    expect(computeStoreFingerprint(dbPath).digest).toBe(before.digest);
    expect(existsSync(join(cwd, ".cortex"))).toBe(false);

    const engine = new CortexEngine({ dbPath, ensureDefaultScope: false });
    try {
      expect(engine.listScopes().map((scope) => scope.id).sort()).toEqual([
        "private",
        "scope:private",
      ]);
      const legacyHits = await engine.recall({
        scopeId: "private",
        query: "LEGACY_PRIVATE_MARKER",
        k: 5,
      });
      const canonicalHits = await engine.recall({
        scopeId: "scope:private",
        query: "CANONICAL_PRIVATE_MARKER",
        k: 5,
      });
      expect(legacyHits.items.some((item) => item.content.includes("LEGACY_PRIVATE_MARKER"))).toBe(
        true,
      );
      expect(
        canonicalHits.items.some((item) => item.content.includes("CANONICAL_PRIVATE_MARKER")),
      ).toBe(true);
      expect(legacyHits.items.every((item) => item.scopeId === "private")).toBe(true);
      expect(canonicalHits.items.every((item) => item.scopeId === "scope:private")).toBe(true);
    } finally {
      engine.close();
    }
  });

  test("wildcard scope bypasses the split diagnostic; non-private aliases resolve to existing scope ids", async () => {
    const home = tempDir("cortex-p64-wildcard-home-");
    const dbPath = join(home, "wild.db");
    await seedScopes(dbPath, ["private", "scope:private", "scope:team-docs"]);

    const wildcard = expectOk(
      await resolveUnifiedCortexTarget({
        dbPath,
        scopeId: "*",
        env: baseEnv(home),
        cwd: home,
      }),
    );
    expect(wildcard.scopeId).toBe("*");
    expect(wildcard.scope.ambiguous).toBe(false);
    expect(wildcard.existingScopes).toEqual(["private", "scope:private", "scope:team-docs"]);
    expect(wildcard.errors).toEqual([]);

    const team = resolveUnifiedScope({ requestedScope: "team-docs", existingScopes: ["scope:team-docs"] });
    expect(team.scopeId).toBe("scope:team-docs");
    expect(team.normalized).toBe(true);
    expect(team.ambiguous).toBe(false);
    expect(team.candidateIds).toEqual(["scope:team-docs"]);
  });
});

// ---------------------------------------------------------------------------
// 3. disconnected daemon fail-closed
// ---------------------------------------------------------------------------

describe("disconnected daemon fails closed", () => {
  test("CORTEX_URL unreachable returns daemon_unreachable and creates no local store", async () => {
    const home = tempDir("cortex-p64-dead-home-");
    const cwd = tempDir("cortex-p64-dead-cwd-");
    const url = "http://127.0.0.1:65534";
    const failing = jsonFetch(() => {
      throw new Error("connect ECONNREFUSED 127.0.0.1:65534");
    });

    const result = expectFailure(
      await resolveUnifiedCortexTarget({
        env: baseEnv(home, { CORTEX_URL: url }),
        cwd,
        fetchImpl: failing.fetchImpl,
        harness: "cli",
      }),
    );

    expect(result.code).toBe("daemon_unreachable");
    expect(result.mode).toBe("daemon");
    expect(result.source).toBe("env");
    expect(result.daemonUrl).toBe(url);
    expect(result.dbPath).toBeUndefined();
    expect(result.errors.some((entry) => entry.code === "daemon_unreachable")).toBe(true);
    expect(result.warnings.every((entry) => entry.severity === "warning")).toBe(true);
    expect(failing.calls.map((call) => call.url)).toEqual([`${url}/health`]);
    expect(existsSync(join(home, ".cortex"))).toBe(false);
    expect(existsSync(join(cwd, ".cortex"))).toBe(false);
    expect(existsSync(join(cwd, "cortex.db"))).toBe(false);
    expect(result.diagnostics.some((entry) => entry.code === "daemon_unreachable")).toBe(true);
  });

  test("explicit --url and profile daemon URL are fail-closed even when a local db is configured", async () => {
    const home = tempDir("cortex-p64-dead-url-home-");
    const cwd = tempDir("cortex-p64-dead-url-cwd-");
    const failing = jsonFetch(() => {
      throw new Error("no route to daemon");
    });
    const explicitUrl = "http://127.0.0.1:65533";
    const envDb = join(home, "stray-env.db");

    const fromFlag = expectFailure(
      await resolveUnifiedCortexTarget({
        url: explicitUrl,
        env: baseEnv(home, { CORTEX_DB: envDb }),
        cwd,
        fetchImpl: failing.fetchImpl,
      }),
    );
    expect(fromFlag.code).toBe("daemon_unreachable");
    expect(fromFlag.source).toBe("flag");
    expect(fromFlag.daemonUrl).toBe(explicitUrl);
    expect(fromFlag.dbPath).toBeUndefined();
    expect(existsSync(envDb)).toBe(false);

    const profileDb = join(home, "profile.db");
    const fromProfile = expectFailure(
      await resolveUnifiedCortexTarget({
        profileConfig: { daemonUrl: "http://127.0.0.1:65532", dbPath: profileDb },
        env: baseEnv(home),
        cwd,
        fetchImpl: failing.fetchImpl,
      }),
    );
    expect(fromProfile.code).toBe("daemon_unreachable");
    expect(fromProfile.source).toBe("profile");
    expect(fromProfile.daemonUrl).toBe("http://127.0.0.1:65532");
    expect(fromProfile.dbPath).toBeUndefined();
    expect(existsSync(profileDb)).toBe(false);
    expect(existsSync(join(home, ".cortex"))).toBe(false);
    expect(
      fromProfile.warnings.some((entry) => entry.code === "daemon_preferred_over_local"),
    ).toBe(true);
  });

  test("daemon HTTP failures, auth failures, non-JSON health and invalid URLs are typed", async () => {
    const home = tempDir("cortex-p64-daemon-errors-home-");
    const cwd = tempDir("cortex-p64-daemon-errors-cwd-");
    const url = "http://127.0.0.1:8787";

    const badStatus = expectFailure(
      await resolveUnifiedCortexTarget({
        url,
        env: baseEnv(home),
        cwd,
        fetchImpl: jsonFetch(() => Response.json({ code: "warming" }, { status: 503 })).fetchImpl,
      }),
    );
    expect(badStatus.code).toBe("daemon_unreachable");

    const nonJson = expectFailure(
      await resolveUnifiedCortexTarget({
        url,
        env: baseEnv(home),
        cwd,
        fetchImpl: jsonFetch(() => new Response("<html>not json</html>", { status: 200 })).fetchImpl,
      }),
    );
    expect(nonJson.code).toBe("daemon_unreachable");

    const notOk = expectFailure(
      await resolveUnifiedCortexTarget({
        url,
        env: baseEnv(home),
        cwd,
        fetchImpl: jsonFetch(() => Response.json({ status: "degraded" })).fetchImpl,
      }),
    );
    expect(notOk.code).toBe("daemon_unreachable");

    const auth = expectFailure(
      await resolveUnifiedCortexTarget({
        url,
        env: baseEnv(home),
        cwd,
        fetchImpl: jsonFetch(() => Response.json({ error: "unauthorized" }, { status: 401 })).fetchImpl,
      }),
    );
    expect(auth.code).toBe("daemon_auth_required");
    expect(auth.errors.some((entry) => entry.code === "daemon_auth_required")).toBe(true);

    const invalid = expectFailure(
      await resolveUnifiedCortexTarget({
        url: "ftp://127.0.0.1:8787",
        env: baseEnv(home),
        cwd,
      }),
    );
    expect(invalid.code).toBe("invalid_daemon_url");
    expect(invalid.errors.some((entry) => entry.code === "invalid_daemon_url")).toBe(true);

    expect(existsSync(join(home, ".cortex"))).toBe(false);
    expect(existsSync(join(cwd, ".cortex"))).toBe(false);
  });

  test("explicit --db + --url conflict fails closed; --local and explicit --db bypass env daemon", async () => {
    const home = tempDir("cortex-p64-conflict-home-");
    const cwd = tempDir("cortex-p64-conflict-cwd-");
    const env = baseEnv(home, { CORTEX_URL: "http://127.0.0.1:65531", CORTEX_DB: join(home, "env.db") });

    const conflict = expectFailure(
      await resolveUnifiedCortexTarget({
        dbPath: join(home, "one.db"),
        url: "http://127.0.0.1:65530",
        env,
        cwd,
        probe: false,
      }),
    );
    expect(conflict.code).toBe("target_conflict");
    expect(conflict.errors.some((entry) => entry.code === "target_conflict")).toBe(true);
    expect(existsSync(join(home, "one.db"))).toBe(false);

    const probe = jsonFetch(() => Response.json({ status: "ok" }));
    const local = expectOk(
      await resolveUnifiedCortexTarget({
        local: true,
        dbPath: join(home, "local.db"),
        env,
        cwd,
        fetchImpl: probe.fetchImpl,
      }),
    );
    expect(local.mode).toBe("local");
    expect(local.source).toBe("flag");
    expect(local.dbPath).toBe(resolve(home, "local.db"));
    expect(probe.calls).toEqual([]);
    expect(local.warnings.some((entry) => entry.code === "daemon_url_ignored")).toBe(true);
    expect(existsSync(join(home, "local.db"))).toBe(false);

    const explicitLocal = expectOk(
      await resolveUnifiedCortexTarget({
        dbPath: join(home, "explicit-local.db"),
        env,
        cwd,
        fetchImpl: probe.fetchImpl,
      }),
    );
    expect(explicitLocal.mode).toBe("local");
    expect(explicitLocal.source).toBe("flag");
    expect(explicitLocal.dbPath).toBe(resolve(home, "explicit-local.db"));
    expect(probe.calls).toEqual([]);
    expect(explicitLocal.warnings.some((entry) => entry.code === "daemon_url_ignored")).toBe(true);
  });

  test("reachable daemon returns daemon mode, health metadata, advertised store path and fingerprint", async () => {
    const home = tempDir("cortex-p64-live-home-");
    const cwd = tempDir("cortex-p64-live-cwd-");
    const dbPath = join(home, "daemon-store.db");
    await seedScopes(dbPath, ["scope:private"], { "scope:private": "SECRET_DAEMON_CONTENT" });

    const mock = jsonFetch((url, init) => {
      if (url !== "http://127.0.0.1:8788/health") {
        return Response.json({ error: "unexpected path" }, { status: 404 });
      }
      expect((init?.headers as Record<string, string> | undefined)?.["x-api-key"]).toBe("test-key");
      return Response.json({
        status: "ok",
        version: "2.2.0",
        apiKeyRequired: true,
        scopes: 1,
        scope: "private",
        storePath: dbPath,
      });
    });

    const result = expectOk(
      await resolveUnifiedCortexTarget({
        env: baseEnv(home, {
          CORTEX_URL: "http://127.0.0.1:8788/mcp/",
          CORTEX_API_KEY: "test-key",
        }),
        cwd,
        fetchImpl: mock.fetchImpl,
        harness: "mcp",
      }),
    );

    expect(result.mode).toBe("daemon");
    expect(result.source).toBe("env");
    expect(result.daemonUrl).toBe("http://127.0.0.1:8788");
    expect(result.dbPath).toBe(resolve(dbPath));
    expect(result.scopeId).toBe("scope:private");
    expect(result.scope.normalized).toBe(true);
    expect(result.existingScopes).toEqual(["scope:private"]);
    expect(result.health).toEqual({
      status: "ok",
      version: "2.2.0",
      apiKeyRequired: true,
      scopeCount: 1,
    });
    expect(result.storeFingerprint).toEqual(computeStoreFingerprint(dbPath));
    expect(mock.calls).toHaveLength(1);
    expect(mock.calls[0]?.url).toBe("http://127.0.0.1:8788/health");
    expect(mock.calls[0]?.headers["x-api-key"]).toBe("test-key");
    expect(JSON.stringify(result)).not.toContain("SECRET_DAEMON_CONTENT");
    expect(result.contentFree).toBe(true);
  });

  test("daemon lock resolution, stale lock fallback and disconnected live lock fail closed", async () => {
    const home = tempDir("cortex-p64-lock-home-");
    const cwd = tempDir("cortex-p64-lock-cwd-");
    const dbPath = join(home, "lock-store.db");
    await seedScopes(dbPath, ["scope:private"]);
    const dataDir = join(home, ".cortex");
    mkdirSync(dataDir, { recursive: true });
    writeFileSync(
      join(dataDir, "daemon.json"),
      JSON.stringify({
        pid: process.pid,
        host: "127.0.0.1",
        port: 8899,
        dbPath,
        principalId: "human:p64",
        version: "2.2.0",
        startedAt: Date.now(),
      }),
    );
    const liveMock = jsonFetch(() =>
      Response.json({ status: "ok", scope: "scope:private", storePath: dbPath }),
    );
    const fromLock = expectOk(
      await resolveUnifiedCortexTarget({
        env: baseEnv(home),
        cwd,
        fetchImpl: liveMock.fetchImpl,
      }),
    );
    expect(fromLock.mode).toBe("daemon");
    expect(fromLock.source).toBe("daemon-lock");
    expect(fromLock.daemonUrl).toBe("http://127.0.0.1:8899");
    expect(fromLock.dbPath).toBe(resolve(dbPath));
    expect(fromLock.storeFingerprint?.digest).toBe(computeStoreFingerprint(dbPath).digest);

    const deadMock = jsonFetch(() => {
      throw new Error("lock daemon offline");
    });
    const deadLock = expectFailure(
      await resolveUnifiedCortexTarget({
        env: baseEnv(home),
        cwd,
        fetchImpl: deadMock.fetchImpl,
      }),
    );
    expect(deadLock.code).toBe("daemon_unreachable");
    expect(deadLock.source).toBe("daemon-lock");
    expect(deadLock.dbPath).toBeUndefined();
    expect(existsSync(dbPath)).toBe(true);

    // A stale dead-PID lock is ignored with a warning and falls through to home.
    const staleHome = tempDir("cortex-p64-stale-lock-home-");
    const staleDir = join(staleHome, ".cortex");
    mkdirSync(staleDir, { recursive: true });
    writeFileSync(
      join(staleDir, "daemon.json"),
      JSON.stringify({
        pid: 2_147_483_000,
        host: "127.0.0.1",
        port: 8787,
        dbPath: join(staleDir, "cortex.db"),
        principalId: "human:dead",
        version: "2.2.0",
        startedAt: Date.now(),
      }),
    );
    const fromStale = expectOk(
      await resolveUnifiedCortexTarget({
        env: baseEnv(staleHome),
        cwd: tempDir("cortex-p64-stale-cwd-"),
      }),
    );
    expect(fromStale.mode).toBe("local");
    expect(fromStale.source).toBe("home");
    expect(fromStale.dbPath).toBe(join(resolve(staleHome), ".cortex", "cortex.db"));
    expect(fromStale.warnings.some((entry) => entry.code === "stale_daemon_lock")).toBe(true);
    expect(fromStale.errors).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// 4. content-free store fingerprint equality
// ---------------------------------------------------------------------------

describe("storeFingerprint", () => {
  test("two harnesses and two cwds prove they hit the exact same store", async () => {
    const home = tempDir("cortex-p64-fp-home-");
    const cwdA = tempDir("cortex-p64-fp-cwd-a-");
    const cwdB = tempDir("cortex-p64-fp-cwd-b-");
    const cwdC = tempDir("cortex-p64-fp-cwd-c-");
    const store = join(home, "shared-store.db");
    await seedScopes(store, ["scope:private"], { "scope:private": "SECRET_FINGERPRINT_CONTENT" });

    const pi = expectOk(
      await resolveUnifiedCortexTarget({
        harness: "pi",
        env: baseEnv(home, { CORTEX_DB: store }),
        cwd: cwdA,
      }),
    );
    const hermes = expectOk(
      await resolveUnifiedCortexTarget({
        harness: "hermes",
        profileConfig: { dbPath: store },
        env: baseEnv(home),
        cwd: cwdB,
      }),
    );
    const claude = expectOk(
      await resolveUnifiedCortexTarget({
        harness: "claude-code",
        dbPath: store,
        env: baseEnv(home),
        cwd: cwdC,
      }),
    );
    const opencode = expectOk(
      await resolveUnifiedCortexTarget({
        harness: "opencode",
        env: baseEnv(home, { CORTEX_DB: store }),
        cwd: cwdC,
      }),
    );

    const realStore = resolve(store);
    for (const result of [pi, hermes, claude, opencode]) {
      expect(result.dbPath).toBe(realStore);
      expect(result.storeFingerprint?.digest).toMatch(/^[0-9a-f]{64}$/);
      expect(result.storeFingerprint?.canonicalPath).toBe(realStore);
      expect(result.storeFingerprint?.exists).toBe(true);
      expect(result.storeFingerprint?.isSqlite).toBe(true);
      expect(result.storeFingerprint?.inode).toBe(statSync(realStore).ino.toString());
    }
    expect(hermes.storeFingerprint).toEqual(pi.storeFingerprint);
    expect(claude.storeFingerprint).toEqual(pi.storeFingerprint);
    expect(opencode.storeFingerprint).toEqual(pi.storeFingerprint);
    expect(pi.harness).toBe("pi");
    expect(hermes.harness).toBe("hermes");

    const bytes = readFileSync(realStore);
    const expectedHeaderHash = createHash("sha256").update(bytes.subarray(0, 100)).digest("hex");
    expect(pi.storeFingerprint?.headerHash).toBe(expectedHeaderHash);
    expect(JSON.stringify(pi.storeFingerprint)).not.toContain("SECRET_FINGERPRINT_CONTENT");
    expect(JSON.stringify(pi)).not.toContain("SECRET_FINGERPRINT_CONTENT");
  });

  test("symlinked store/parent paths canonicalize to the same fingerprint; copies differ", async () => {
    const home = tempDir("cortex-p64-fp-symlink-home-");
    const store = join(home, "real.db");
    await seedScopes(store, ["scope:private"]);
    const link = join(home, "link.db");
    symlinkSync(store, link);

    const direct = computeStoreFingerprint(store);
    const viaLink = computeStoreFingerprint(link);
    expect(viaLink.canonicalPath).toBe(direct.canonicalPath);
    expect(viaLink.digest).toBe(direct.digest);
    expect(viaLink.inode).toBe(direct.inode);
    expect(viaLink.headerHash).toBe(direct.headerHash);

    const copy = join(home, "copy.db");
    copyFileSync(store, copy);
    const copied = computeStoreFingerprint(copy);
    expect(copied.exists).toBe(true);
    expect(copied.isSqlite).toBe(true);
    expect(copied.headerHash).toBe(direct.headerHash);
    expect(copied.canonicalPath).not.toBe(direct.canonicalPath);
    expect(copied.digest).not.toBe(direct.digest);

    // Missing file behind a symlinked parent canonicalizes consistently.
    const realDir = join(home, "real-dir");
    mkdirSync(realDir);
    const aliasDir = join(home, "alias-dir");
    symlinkSync(realDir, aliasDir);
    const fromReal = computeStoreFingerprint(join(realDir, "future.db"));
    const fromAlias = computeStoreFingerprint(join(aliasDir, "future.db"));
    expect(fromReal.exists).toBe(false);
    expect(fromReal.headerHash).toBeNull();
    expect(fromReal.inode).toBeNull();
    expect(fromAlias.canonicalPath).toBe(fromReal.canonicalPath);
    expect(fromAlias.digest).toBe(fromReal.digest);
  });

  test("missing default store fingerprints are equal across cwds and stable before creation", async () => {
    const home = tempDir("cortex-p64-fp-missing-home-");
    const cwdA = tempDir("cortex-p64-fp-missing-cwd-a-");
    const cwdB = tempDir("cortex-p64-fp-missing-cwd-b-");
    const env = baseEnv(home);

    const a = expectOk(await resolveUnifiedCortexTarget({ env, cwd: cwdA }));
    const b = expectOk(await resolveUnifiedCortexTarget({ env, cwd: cwdB }));
    expect(a.storeFingerprint).toEqual(b.storeFingerprint);
    expect(a.storeFingerprint?.exists).toBe(false);
    expect(a.storeFingerprint?.isSqlite).toBe(false);
    expect(a.storeFingerprint?.headerHash).toBeNull();
    expect(a.storeFingerprint?.canonicalPath).toBe(join(resolve(home), ".cortex", "cortex.db"));
    expect(existsSync(join(home, ".cortex"))).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// 5. effective model roles, diagnostics and hygiene
// ---------------------------------------------------------------------------

describe("effective model roles and diagnostics", () => {
  test("local defaults report hash+off; daemon defaults report hash+cpu; CORTEX_RERANK=off disables rerank", async () => {
    const home = tempDir("cortex-p64-models-home-");
    const cwd = tempDir("cortex-p64-models-cwd-");

    const local = expectOk(
      await resolveUnifiedCortexTarget({ env: baseEnv(home), cwd }),
    );
    expect(local.effectiveModelRoles?.embedder.effectiveMode).toBe("hash");
    expect(local.effectiveModelRoles?.reranker.effectiveMode).toBe("off");
    expect(local.effectiveModelRoles?.effectiveMode).toBe("hash+off");
    expect(local.effectiveModelRoles?.egressHosts).toEqual([]);
    expect(local.effectiveModelRoles?.degraded).toBe(false);

    const daemon = expectOk(
      await resolveUnifiedCortexTarget({
        url: "http://127.0.0.1:8787",
        env: baseEnv(home),
        cwd,
        fetchImpl: jsonFetch(() => Response.json({ status: "ok" })).fetchImpl,
      }),
    );
    expect(daemon.effectiveModelRoles?.embedder.effectiveMode).toBe("hash");
    expect(daemon.effectiveModelRoles?.reranker.effectiveMode).toBe("cpu");
    expect(daemon.effectiveModelRoles?.effectiveMode).toBe("hash+cpu");

    const rerankOff = expectOk(
      await resolveUnifiedCortexTarget({
        url: "http://127.0.0.1:8787",
        env: baseEnv(home, { CORTEX_RERANK: "off" }),
        cwd,
        fetchImpl: jsonFetch(() => Response.json({ status: "ok" })).fetchImpl,
      }),
    );
    expect(rerankOff.effectiveModelRoles?.reranker.effectiveMode).toBe("off");
    expect(rerankOff.effectiveModelRoles?.effectiveMode).toBe("hash+off");
  });

  test("invalid model configuration degrades truthfully with a typed warning", async () => {
    const home = tempDir("cortex-p64-modeldegrade-home-");
    const cwd = tempDir("cortex-p64-modeldegrade-cwd-");
    const result = expectOk(
      await resolveUnifiedCortexTarget({
        env: baseEnv(home, {
          CORTEX_EMBEDDING_MODEL: "embed-model",
          CORTEX_EMBEDDING_BASE_URL: "not-a-url",
        }),
        cwd,
      }),
    );
    expect(result.effectiveModelRoles?.degraded).toBe(true);
    expect(result.effectiveModelRoles?.embedder.configuredMode).toBe("remote");
    expect(result.effectiveModelRoles?.embedder.effectiveMode).toBe("hash");
    expect(result.warnings.some((entry) => entry.code === "model_role_degraded")).toBe(true);
  });

  test("diagnostic formatter and frozen inputs stay content-free and mutation-free", async () => {
    const home = tempDir("cortex-p64-frozen-home-");
    const cwd = tempDir("cortex-p64-frozen-cwd-");
    const env = Object.freeze(baseEnv(home, { CORTEX_DB: join(home, "frozen.db") }));
    const options = Object.freeze({
      env: env as Record<string, string | undefined>,
      cwd,
      harness: "cli" as const,
    });
    const result = expectOk(await resolveUnifiedCortexTarget(options));
    const formatted = formatUnifiedTargetDiagnostic(result);
    expect(formatted).toContain("target: mode=local source=env");
    expect(formatted).toContain("fingerprint=");
    expect(formatted).toContain("result: ok");
    expect(env.CORTEX_DB).toBe(join(home, "frozen.db"));
  });
});

describe("source hygiene", () => {
  const moduleSource = readFileSync(
    new URL("../src/p64-target-resolver.ts", import.meta.url),
    "utf8",
  );

  test("reads only existing documented CORTEX_* variables", () => {
    const found = new Set(moduleSource.match(/\bCORTEX_[A-Z0-9_]+\b/g) ?? []);
    const allowed = new Set<string>(UNIFIED_DOCUMENTED_ENV_VARS);
    for (const name of found) {
      expect(allowed.has(name)).toBe(true);
    }
    expect(moduleSource).toContain("CORTEX_DB");
    expect(moduleSource).toContain("CORTEX_URL");
  });

  test("imports nothing from packages/cli or packages/mcp", () => {
    expect(moduleSource).not.toMatch(
      /from\s+["'][^"']*(?:packages\/(?:cli|mcp)|\/cli\/|\/mcp\/)/u,
    );
    expect(moduleSource).not.toContain("@mocaos/cortex-cli");
    expect(moduleSource).not.toContain("@mocaos/cortex-mcp");
  });

  test("carries no benchmark or competitor names", () => {
    const forbidden = [
      "BEIR",
      "LongMemEval",
      "LoCoMo",
      "BRIGHT",
      "ALCE",
      "MultiHop-RAG",
      "Mem0",
      "Zep",
      "Letta",
      "LangMem",
      "Cognee",
      "Graphiti",
      "Pinecone",
      "Chroma",
    ];
    for (const name of forbidden) {
      const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      expect(moduleSource).not.toMatch(new RegExp(`\\b${escaped}\\b`, "iu"));
    }
  });
});
