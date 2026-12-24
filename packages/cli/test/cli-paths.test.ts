/**
 * W51 §3 — CLI state-path and scope presentation.
 *
 * Pure resolver checks pin the precedence contract:
 *   data dir:  --dir  > CORTEX_DATA_DIR > $HOME/.cortex
 *   database:  --db   > CORTEX_DB       > <dataDir>/cortex.db
 * CLI checks drive the real handlers with independent homes so no test reads
 * or writes the host user's ~/.cortex.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { DEFAULT_PRIVATE_SCOPE_ID } from "@mocaos/cortex-core";

import {
  CORTEX_VERSION,
  resolveDataDir,
  resolveDbPath,
  runCli,
  type CliRunResult,
} from "../src/index.ts";

type Json = Record<string, any>;

const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempDir(prefix = "cortex-cli-paths-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

/** Process env with ambient Cortex path/scope pins removed, plus an isolated HOME. */
function baseEnv(
  home: string,
  extra: Record<string, string | undefined> = {},
): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = {
    HOME: home,
    PATH: process.env.PATH,
    TMPDIR: process.env.TMPDIR,
  };
  for (const [key, value] of Object.entries(extra)) {
    if (value === undefined) delete env[key];
    else env[key] = value;
  }
  return env;
}

async function cliJson(
  argv: string[],
  env: Record<string, string | undefined>,
): Promise<{ result: CliRunResult; data: Json }> {
  const result = await runCli([...argv, "--json"], { env });
  const line = result.stdout.trim().split("\n").filter(Boolean).pop();
  if (!line) throw new Error(`no JSON output (exit ${result.exitCode}): ${result.stderr}`);
  return { result, data: JSON.parse(line) as Json };
}

async function cli(
  argv: string[],
  env: Record<string, string | undefined>,
): Promise<CliRunResult> {
  return runCli(argv, { env });
}

describe("resolveDataDir / resolveDbPath precedence", () => {
  test("default resolves under the supplied HOME, not the host home", () => {
    const home = tempDir("cortex-home-default-");
    const env = { HOME: home };
    const dataDir = resolveDataDir(undefined, env);
    expect(dataDir).toBe(join(home, ".cortex"));
    expect(resolveDbPath(dataDir, undefined, env)).toBe(join(home, ".cortex", "cortex.db"));
    expect(dataDir).not.toBe(join(homedir(), ".cortex"));
    // No environment input still preserves the existing host-home location.
    expect(resolveDataDir(undefined, {})).toBe(join(homedir(), ".cortex"));
    expect(resolveDataDir()).toBe(join(homedir(), ".cortex"));
    // Injected environments may carry Windows-style USERPROFILE without HOME.
    expect(resolveDataDir(undefined, { USERPROFILE: join(home, "windows-home") })).toBe(
      resolve(join(home, "windows-home", ".cortex")),
    );
  });

  test("flags beat environment, environment beats the home default", () => {
    const home = tempDir("cortex-home-precedence-");
    const env = {
      HOME: home,
      CORTEX_DATA_DIR: join(home, "env-data"),
      CORTEX_DB: join(home, "env-db", "cortex.db"),
    };

    expect(resolveDataDir(undefined, env)).toBe(resolve(join(home, "env-data")));
    expect(resolveDataDir(join(home, "flag-data"), env)).toBe(resolve(join(home, "flag-data")));
    expect(resolveDbPath(resolve(join(home, "env-data")), undefined, env)).toBe(
      resolve(join(home, "env-db", "cortex.db")),
    );
    expect(resolveDbPath(resolve(join(home, "flag-data")), join(home, "flag.db"), env)).toBe(
      resolve(join(home, "flag.db")),
    );
  });

  test("blank values fall through to the next layer", () => {
    const home = tempDir("cortex-home-blank-");
    expect(resolveDataDir("   ", { HOME: home, CORTEX_DATA_DIR: "  " })).toBe(
      join(home, ".cortex"),
    );
    expect(
      resolveDbPath(join(home, ".cortex"), " ", { HOME: home, CORTEX_DB: "" }),
    ).toBe(join(home, ".cortex", "cortex.db"));
  });

  test("~ expands against the supplied HOME and relative paths become absolute", () => {
    const home = tempDir("cortex-home-tilde-");
    const env = { HOME: home };
    expect(resolveDataDir("~/isolated", env)).toBe(resolve(join(home, "isolated")));
    expect(resolveDataDir("~", env)).toBe(resolve(home));
    expect(resolveDbPath(resolve(home), "~/db/custom.db", env)).toBe(
      resolve(join(home, "db", "custom.db")),
    );
    expect(resolveDataDir("relative-data", env)).toBe(resolve("relative-data"));
    expect(resolveDataDir("~/isolated", env)).not.toBe(join(homedir(), "isolated"));
  });
});

describe("cortex init path and scope output", () => {
  test("default init writes to $HOME/.cortex and prints the resolved path and scope", async () => {
    const home = tempDir("cortex-home-init-");
    const env = baseEnv(home);

    const result = await cli(["init"], env);
    expect(result.exitCode).toBe(0);
    expect(result.stderr).toBe("");
    expect(result.stdout).toContain(
      `Cortex ${CORTEX_VERSION} initialized at ${join(home, ".cortex")}`,
    );
    expect(result.stdout).toContain(`database:  ${join(home, ".cortex", "cortex.db")}`);
    expect(result.stdout).toContain(`scope:     ${DEFAULT_PRIVATE_SCOPE_ID}`);
    expect(result.stdout).not.toContain("./.cortex");
    expect(result.stdout).not.toContain("privateKeyPem");

    expect(existsSync(join(home, ".cortex", "identity.json"))).toBe(true);
    expect(existsSync(join(home, ".cortex", "cortex.db"))).toBe(true);
    expect(existsSync(join(home, "cortex.db"))).toBe(false);

    const { result: jsonResult, data } = await cliJson(["init"], env);
    expect(jsonResult.exitCode).toBe(0);
    expect(data.dataDir).toBe(join(home, ".cortex"));
    expect(data.dbPath).toBe(join(home, ".cortex", "cortex.db"));
    expect(data.scopeId).toBe(DEFAULT_PRIVATE_SCOPE_ID);
    expect(data.principalId).toMatch(/^human:/u);
  });

  test("--dir and --db win over environment and defaults", async () => {
    const home = tempDir("cortex-home-flags-");
    mkdirSync(join(home, "env-db"), { recursive: true });
    const flagData = join(home, "flag-data");
    const flagDb = join(home, "flag-db", "custom.db");
    mkdirSync(join(home, "flag-db"), { recursive: true });
    const env = baseEnv(home, {
      CORTEX_DATA_DIR: join(home, "env-data"),
      CORTEX_DB: join(home, "env-db", "cortex.db"),
    });

    const { result, data } = await cliJson(["init", "--dir", flagData, "--db", flagDb], env);
    expect(result.exitCode).toBe(0);
    expect(data.dataDir).toBe(flagData);
    expect(data.dbPath).toBe(flagDb);
    expect(existsSync(join(flagData, "identity.json"))).toBe(true);
    expect(existsSync(flagDb)).toBe(true);
    expect(existsSync(join(home, "env-data", "identity.json"))).toBe(false);
    expect(existsSync(join(home, "env-db", "cortex.db"))).toBe(false);
    expect(existsSync(join(home, ".cortex", "cortex.db"))).toBe(false);
  });

  test("environment fallbacks apply when flags are absent", async () => {
    const home = tempDir("cortex-home-env-");
    const envData = join(home, "env-data");
    const envDb = join(home, "env-db", "override.db");
    mkdirSync(join(home, "env-db"), { recursive: true });
    const env = baseEnv(home, {
      CORTEX_DATA_DIR: envData,
      CORTEX_DB: envDb,
    });

    const { result, data } = await cliJson(["init"], env);
    expect(result.exitCode).toBe(0);
    expect(data.dataDir).toBe(envData);
    expect(data.dbPath).toBe(envDb);
    expect(existsSync(join(envData, "identity.json"))).toBe(true);
    expect(existsSync(envDb)).toBe(true);
    expect(existsSync(join(home, ".cortex", "cortex.db"))).toBe(false);

    // --dir overrides CORTEX_DATA_DIR; CORTEX_DB still owns the database path.
    const flagData = join(home, "flag-data");
    const onlyDir = await cliJson(["init", "--dir", flagData], env);
    expect(onlyDir.data.dataDir).toBe(flagData);
    expect(onlyDir.data.dbPath).toBe(envDb);
  });

  test("--env-file supplies path overrides but --dir still wins", async () => {
    const home = tempDir("cortex-home-envfile-");
    const fileData = join(home, "file-data");
    const flagData = join(home, "flag-data");
    const envFile = join(home, "operator.env");
    writeFileSync(envFile, `CORTEX_DATA_DIR=${fileData}\n`);

    const fromFile = await cliJson(["init", "--env-file", envFile], baseEnv(home));
    expect(fromFile.data.dataDir).toBe(fileData);
    expect(fromFile.data.dbPath).toBe(join(fileData, "cortex.db"));

    const withFlag = await cliJson(
      ["init", "--env-file", envFile, "--dir", flagData],
      baseEnv(home),
    );
    expect(withFlag.data.dataDir).toBe(flagData);
    expect(withFlag.data.dbPath).toBe(join(flagData, "cortex.db"));
  });

  test("inherited CORTEX_DB redirects --dir until all Cortex env vars are neutralized", async () => {
    const home = tempDir("cortex-home-redirect-");
    const inheritedDb = join(home, "inherited.db");
    const inheritedData = join(home, "inherited-data");
    const polluted = baseEnv(home, {
      CORTEX_DATA_DIR: inheritedData,
      CORTEX_DB: inheritedDb,
      CORTEX_SCOPE: "scope:missing",
      CORTEX_URL: "http://127.0.0.1:9",
      CORTEX_API_KEY: "inherited-api-key",
      CORTEX_PRINCIPAL_ID: "agent:inherited",
    });

    // A bare --dir is not isolated when CORTEX_DB is inherited: the database
    // lands at the inherited path while identity stays under --dir.
    const tourA = join(home, "tour-redirected");
    const redirected = await cliJson(["init", "--dir", tourA], polluted);
    expect(redirected.result.exitCode).toBe(0);
    expect(redirected.data.dataDir).toBe(tourA);
    expect(redirected.data.dbPath).toBe(inheritedDb);
    expect(redirected.data.principalId).toBe("agent:inherited");
    expect(existsSync(inheritedDb)).toBe(true);
    expect(existsSync(join(tourA, "cortex.db"))).toBe(false);

    // The quickstart subshell clears every inherited CORTEX_* variable before
    // choosing its fresh mktemp directory.
    const clean: Record<string, string | undefined> = {};
    for (const [key, value] of Object.entries(polluted)) {
      if (!key.startsWith("CORTEX_")) clean[key] = value;
    }
    const tourB = join(home, "tour-clean");
    const isolated = await cliJson(["init", "--dir", tourB], clean);
    expect(isolated.result.exitCode).toBe(0);
    expect(isolated.data.dataDir).toBe(tourB);
    expect(isolated.data.dbPath).toBe(join(tourB, "cortex.db"));
    expect(isolated.data.principalId).toMatch(/^human:/u);
    expect(existsSync(join(tourB, "cortex.db"))).toBe(true);
    expect(existsSync(join(tourB, "identity.json"))).toBe(true);
    expect(existsSync(join(tourB, "daemon.json"))).toBe(false);

    const recorded = await cliJson(
      [
        "record",
        "Isolated workshop note.",
        "--dir",
        tourB,
        "--source-uri",
        "note://a06-isolated",
        "--source-class",
        "human_statement",
      ],
      clean,
    );
    expect(recorded.result.exitCode).toBe(0);
    expect(recorded.data.scope).toBe(DEFAULT_PRIVATE_SCOPE_ID);
  });

  test("one home shares default state across projects; --dir isolates a fresh identity", async () => {
    const home = tempDir("cortex-home-shared-");
    const env = baseEnv(home);

    const first = await cliJson(["init"], env);
    const second = await cliJson(["init"], env);
    expect(second.data.dataDir).toBe(first.data.dataDir);
    expect(second.data.dbPath).toBe(first.data.dbPath);
    expect(second.data.principal.keyId).toBe(first.data.principal.keyId);

    const isolated = join(home, "isolated-tour");
    const third = await cliJson(["init", "--dir", isolated], env);
    expect(third.data.dataDir).toBe(isolated);
    expect(third.data.dbPath).toBe(join(isolated, "cortex.db"));
    expect(third.data.principal.keyId).not.toBe(first.data.principal.keyId);
    expect(existsSync(join(isolated, "identity.json"))).toBe(true);
    expect(existsSync(join(isolated, "cortex.db"))).toBe(true);
  });

  test("scopes report canonical resolved ids and reject a missing scope without fallback", async () => {
    const home = tempDir("cortex-home-scope-");
    const env = baseEnv(home);
    const dataDir = join(home, "data");
    await cliJson(["init", "--dir", dataDir], env);
    const created = await cliJson(
      ["scopes", "create", "team-docs", "--dir", dataDir, "--id", "scope:team-docs", "--kind", "team"],
      env,
    );
    expect(created.result.exitCode).toBe(0);

    const alias = await cli(["health", "--dir", dataDir, "--scope", "team-docs"], env);
    expect(alias.exitCode).toBe(0);
    expect(alias.stdout).toContain("scope: scope:team-docs");
    expect(alias.stdout).not.toContain(`scope: ${DEFAULT_PRIVATE_SCOPE_ID}`);

    const fromEnv = await cli(
      ["health", "--dir", dataDir],
      baseEnv(home, { CORTEX_SCOPE: "team-docs" }),
    );
    expect(fromEnv.exitCode).toBe(0);
    expect(fromEnv.stdout).toContain("scope: scope:team-docs");

    const flagBeatsEnv = await cli(
      ["health", "--dir", dataDir, "--scope", "private"],
      baseEnv(home, { CORTEX_SCOPE: "team-docs" }),
    );
    expect(flagBeatsEnv.exitCode).toBe(0);
    expect(flagBeatsEnv.stdout).toContain(`scope: ${DEFAULT_PRIVATE_SCOPE_ID}`);

    const missing = await cli(["--json", "health", "--dir", dataDir, "--scope", "scope:missing"], env);
    expect(missing.exitCode).not.toBe(0);
    const envelope = JSON.parse(missing.stdout.trim().split("\n").pop() as string) as Json;
    expect(envelope.success).toBe(false);
    expect(envelope.code).toBe("scope.not_found");
    expect(envelope.error).toContain("scope:missing");
  });

  test("isolated walkthrough uses a neutral URI and reports its resolved scope", async () => {
    const home = tempDir("cortex-home-walkthrough-");
    const dataDir = join(home, "cortex-tour");
    const env = baseEnv(home);
    await cliJson(["init", "--dir", dataDir], env);

    const recorded = await cliJson(
      [
        "record",
        "Workshop reservations default to two hours.",
        "--source-uri",
        "note://workshop-policy",
        "--source-class",
        "human_statement",
        "--dir",
        dataDir,
      ],
      env,
    );
    expect(recorded.result.exitCode).toBe(0);
    expect(recorded.data.scope).toBe(DEFAULT_PRIVATE_SCOPE_ID);
    expect(recorded.data.evidenceId).toMatch(/^ev_[0-9a-f]+$/u);
    expect(existsSync(join(dataDir, "cortex.db"))).toBe(true);
    expect(existsSync(join(home, ".cortex", "cortex.db"))).toBe(false);
  });
});
