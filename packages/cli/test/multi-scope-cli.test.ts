/**
 * `cortex recall` multi-scope flags and the R5 single-scope write guard
 * (`cortex/multi-scope@1` §1, §2 R1–R5, §5 CLI contract).
 *
 * The CLI is exercised end to end through `runCli` against a throwaway store so
 * the assertions cover argument parsing, scope resolution, the federated recall
 * the CLI drives, the human formatter and the failure envelopes.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { DEFAULT_PRIVATE_SCOPE_ID, ALL_SCOPES_WILDCARD } from "@mocaos/cortex-core";

import { runCli, type CliRunResult } from "../src/index.ts";

type Json = Record<string, any>;

const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "cortex-ms-cli-"));
  dirs.push(dir);
  return dir;
}

/** Process env minus any ambient pin, plus the caller's overrides. */
function baseEnv(extra: Record<string, string | undefined> = {}): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = { ...process.env, CORTEX_ALLOW_CLI: "0" };
  delete env.CORTEX_SCOPE;
  for (const [key, value] of Object.entries(extra)) {
    if (value === undefined) delete env[key];
    else env[key] = value;
  }
  return env;
}

interface CliOptions {
  stdin?: string;
  env?: Record<string, string | undefined>;
}

async function cli(argv: string[], options: CliOptions = {}): Promise<CliRunResult> {
  return runCli(argv, {
    ...(options.stdin !== undefined ? { stdin: options.stdin } : {}),
    env: baseEnv(options.env),
  });
}

function parseJson(result: CliRunResult): Json {
  const line = result.stdout.trim().split("\n").filter(Boolean).pop();
  if (!line) throw new Error(`no JSON output (exit ${result.exitCode}): ${result.stderr}`);
  return JSON.parse(line) as Json;
}

async function cliJson(
  argv: string[],
  options: CliOptions = {},
): Promise<{ result: CliRunResult; data: Json }> {
  const result = await cli([...argv, "--json"], options);
  return { result, data: parseJson(result) };
}

async function initStore(dir: string): Promise<void> {
  const { result } = await cliJson(["init", "--dir", dir]);
  expect(result.exitCode).toBe(0);
}

async function createScope(dir: string, id: string): Promise<void> {
  const { result } = await cliJson([
    "scopes",
    "create",
    id,
    "--dir",
    dir,
    "--id",
    id,
    "--kind",
    "team",
  ]);
  expect(result.exitCode).toBe(0);
}

async function record(dir: string, scope: string, text: string): Promise<string> {
  const { result, data } = await cliJson([
    "record",
    text,
    "--dir",
    dir,
    "--scope",
    scope,
    "--source-uri",
    `file://${scope.replace(/[^a-z0-9]+/gu, "-")}.md`,
  ]);
  expect(result.exitCode).toBe(0);
  return data.evidenceId as string;
}

function itemScopes(data: Json): string[] {
  return (data.items as Json[]).map((item) => String(item.scopeId));
}

function itemIds(data: Json): string[] {
  return (data.items as Json[]).map((item) => String(item.id));
}

function facetScopes(data: Json): string[] {
  return (data.scopeFacets as Json[]).map((facet) => String(facet.scopeId));
}

const QUERY = "release train friday";

describe("cortex recall multi-scope flags", () => {
  test("recall searches every scope by default and reports scopesQueried + scopeFacets", async () => {
    const dir = tempDir();
    await initStore(dir);
    await createScope(dir, "scope:repo-a");
    const privateEvidence = await record(
      dir,
      DEFAULT_PRIVATE_SCOPE_ID,
      "Release train leaves Friday from platform nine",
    );
    const repoEvidence = await record(
      dir,
      "scope:repo-a",
      "Release train checklist for repo-a ships Friday",
    );

    const { result, data } = await cliJson(["recall", QUERY, "--dir", dir, "--k", "5"]);

    expect(result.exitCode).toBe(0);
    expect(data.status).toBe("ok");
    expect(data.stats.scopeId).toBe(ALL_SCOPES_WILDCARD);
    expect(data.scopesQueried).toHaveLength(2);
    expect(data.scopesQueried).toEqual(
      expect.arrayContaining([DEFAULT_PRIVATE_SCOPE_ID, "scope:repo-a"]),
    );
    expect(itemIds(data)).toEqual(expect.arrayContaining([privateEvidence, repoEvidence]));
    expect(itemScopes(data)).toEqual(
      expect.arrayContaining([DEFAULT_PRIVATE_SCOPE_ID, "scope:repo-a"]),
    );
    expect(facetScopes(data)).toEqual(
      expect.arrayContaining([DEFAULT_PRIVATE_SCOPE_ID, "scope:repo-a"]),
    );
    for (const facet of data.scopeFacets as Json[]) {
      expect(facet.count).toBe(1);
    }
  });

  test("--scope <id> stays strictly single-scope", async () => {
    const dir = tempDir();
    await initStore(dir);
    await createScope(dir, "scope:repo-a");
    await record(dir, DEFAULT_PRIVATE_SCOPE_ID, "Release train leaves Friday from platform nine");
    const repoEvidence = await record(
      dir,
      "scope:repo-a",
      "Release train checklist for repo-a ships Friday",
    );

    const { result, data } = await cliJson([
      "recall",
      QUERY,
      "--dir",
      dir,
      "--scope",
      "scope:repo-a",
    ]);

    expect(result.exitCode).toBe(0);
    expect(data.status).toBe("ok");
    expect(data.stats.scopeId).toBe("scope:repo-a");
    expect(itemIds(data)).toContain(repoEvidence);
    expect(itemScopes(data).every((scope) => scope === "scope:repo-a")).toBe(true);
    expect(itemScopes(data)).not.toContain(DEFAULT_PRIVATE_SCOPE_ID);
  });

  test("--scopes a,b searches exactly the listed scopes and never a third", async () => {
    const dir = tempDir();
    await initStore(dir);
    await createScope(dir, "scope:repo-a");
    await createScope(dir, "scope:repo-b");
    await createScope(dir, "scope:repo-c");
    const evidenceA = await record(dir, "scope:repo-a", "Release train checklist for repo-a Friday");
    const evidenceB = await record(dir, "scope:repo-b", "Release train checklist for repo-b Friday");
    await record(dir, "scope:repo-c", "Release train checklist for repo-c Friday");

    const { result, data } = await cliJson([
      "recall",
      QUERY,
      "--dir",
      dir,
      "--scopes",
      "scope:repo-a,scope:repo-b",
    ]);

    expect(result.exitCode).toBe(0);
    expect(data.status).toBe("ok");
    expect(data.scopesQueried).toEqual(["scope:repo-a", "scope:repo-b"]);
    expect(itemIds(data)).toEqual(expect.arrayContaining([evidenceA, evidenceB]));
    expect(new Set(itemScopes(data))).toEqual(new Set(["scope:repo-a", "scope:repo-b"]));
    expect(itemScopes(data)).not.toContain("scope:repo-c");
    expect(facetScopes(data)).not.toContain("scope:repo-c");
  });

  test("--scopes accepts the private alias and deduplicates preserving order", async () => {
    const dir = tempDir();
    await initStore(dir);
    await createScope(dir, "scope:repo-a");
    await record(dir, DEFAULT_PRIVATE_SCOPE_ID, "Release train leaves Friday from platform nine");
    await record(dir, "scope:repo-a", "Release train checklist for repo-a Friday");

    const { result, data } = await cliJson([
      "recall",
      QUERY,
      "--dir",
      dir,
      "--scopes",
      "private,scope:private,scope:repo-a",
    ]);

    expect(result.exitCode).toBe(0);
    expect(data.scopesQueried).toEqual([DEFAULT_PRIVATE_SCOPE_ID, "scope:repo-a"]);
  });

  test("--all-scopes ignores a CORTEX_SCOPE pin and searches every scope", async () => {
    const dir = tempDir();
    await initStore(dir);
    await createScope(dir, "scope:repo-a");
    await createScope(dir, "scope:repo-c");
    await record(dir, DEFAULT_PRIVATE_SCOPE_ID, "Release train leaves Friday from platform nine");
    const evidenceA = await record(
      dir,
      "scope:repo-a",
      "Release train checklist for repo-a Friday",
    );
    const evidenceC = await record(
      dir,
      "scope:repo-c",
      "Release train checklist for repo-c Friday",
    );

    const { result, data } = await cliJson(["recall", QUERY, "--dir", dir, "--all-scopes"], {
      env: { CORTEX_SCOPE: "scope:repo-a" },
    });

    expect(result.exitCode).toBe(0);
    expect(data.stats.scopeId).toBe(ALL_SCOPES_WILDCARD);
    expect(data.scopesQueried).toEqual(
      expect.arrayContaining([DEFAULT_PRIVATE_SCOPE_ID, "scope:repo-a", "scope:repo-c"]),
    );
    expect(itemIds(data)).toEqual(expect.arrayContaining([evidenceA, evidenceC]));
    expect(itemScopes(data)).toContain("scope:repo-c");
  });

  test("--scope \"*\" is the same full-scope read as --all-scopes", async () => {
    const dir = tempDir();
    await initStore(dir);
    await createScope(dir, "scope:repo-a");
    await record(dir, "scope:repo-a", "Release train checklist for repo-a Friday");

    const wildcard = await cliJson(["recall", QUERY, "--dir", dir, "--scope", "*"]);
    const allScopes = await cliJson(["recall", QUERY, "--dir", dir, "--all-scopes"]);

    expect(wildcard.result.exitCode).toBe(0);
    expect(wildcard.data.stats.scopeId).toBe(ALL_SCOPES_WILDCARD);
    expect(wildcard.data.scopesQueried).toEqual(allScopes.data.scopesQueried);
    expect(wildcard.data.items).toEqual(allScopes.data.items);
  });

  test("a CORTEX_SCOPE pin still keeps an unpinned recall single-scope", async () => {
    const dir = tempDir();
    await initStore(dir);
    await createScope(dir, "scope:repo-a");
    await record(dir, DEFAULT_PRIVATE_SCOPE_ID, "Release train leaves Friday from platform nine");
    const evidenceA = await record(
      dir,
      "scope:repo-a",
      "Release train checklist for repo-a Friday",
    );

    const { result, data } = await cliJson(["recall", QUERY, "--dir", dir], {
      env: { CORTEX_SCOPE: "scope:repo-a" },
    });

    expect(result.exitCode).toBe(0);
    expect(data.stats.scopeId).toBe("scope:repo-a");
    expect(itemIds(data)).toContain(evidenceA);
    expect(itemScopes(data).every((scope) => scope === "scope:repo-a")).toBe(true);
  });

  test("human output names the scope on every item line and summarizes facets", async () => {
    const dir = tempDir();
    await initStore(dir);
    await createScope(dir, "scope:repo-a");
    await createScope(dir, "scope:repo-b");
    await record(dir, "scope:repo-a", "Release train checklist for repo-a Friday");
    await record(dir, "scope:repo-b", "Release train checklist for repo-b Friday");

    const result = await cli([
      "recall",
      QUERY,
      "--dir",
      dir,
      "--scopes",
      "scope:repo-a,scope:repo-b",
    ]);

    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain("<cortex_data_only");
    expect(result.stdout).toContain("[scope:repo-a]");
    expect(result.stdout).toContain("[scope:repo-b]");
    expect(result.stdout).toContain("Scopes: ");
    expect(result.stdout).toMatch(/scope:repo-a=\d/u);
    expect(result.stdout).toMatch(/scope:repo-b=\d/u);
  });

  test("conflicting and malformed scope selectors fail with invalid_request", async () => {
    const dir = tempDir();
    await initStore(dir);
    await createScope(dir, "scope:repo-a");
    await createScope(dir, "scope:repo-b");

    const conflicts: string[][] = [
      ["--scope", "scope:repo-a", "--scopes", "scope:repo-b"],
      ["--all-scopes", "--scope", "scope:repo-a"],
      ["--all-scopes", "--scopes", "scope:repo-a,scope:repo-b"],
    ];
    for (const flags of conflicts) {
      const { result, data } = await cliJson(["recall", QUERY, "--dir", dir, ...flags]);
      expect(result.exitCode).not.toBe(0);
      expect(data.success).toBe(false);
      expect(data.code).toBe("invalid_request");
    }

    const malformed: string[][] = [
      ["--scopes", ""],
      ["--scopes", ","],
      ["--scopes", "scope:repo-a,"],
      ["--scopes", "scope:repo-a,*"],
    ];
    for (const flags of malformed) {
      const { result, data } = await cliJson(["recall", QUERY, "--dir", dir, ...flags]);
      expect(result.exitCode).not.toBe(0);
      expect(data.success).toBe(false);
      expect(data.code).toBe("invalid_request");
    }
  });
});

describe("R5 single-scope write guard", () => {
  test("record rejects --scope \"*\" with invalid_request", async () => {
    const dir = tempDir();
    await initStore(dir);

    const { result, data } = await cliJson([
      "record",
      "wildcard write",
      "--dir",
      dir,
      "--scope",
      "*",
    ]);

    expect(result.exitCode).not.toBe(0);
    expect(data.success).toBe(false);
    expect(data.code).toBe("invalid_request");
    expect(String(data.error)).toContain(
      "wildcard or multi-scope selectors are not allowed for write commands",
    );
  });

  test("forget rejects --scope \"*\" with invalid_request", async () => {
    const dir = tempDir();
    await initStore(dir);

    const { result, data } = await cliJson([
      "forget",
      "--value",
      "x",
      "--reason",
      "test",
      "--dir",
      dir,
      "--scope",
      "*",
    ]);

    expect(result.exitCode).not.toBe(0);
    expect(data.success).toBe(false);
    expect(data.code).toBe("invalid_request");
  });

  test("record rejects --scopes and --all-scopes with invalid_request", async () => {
    const dir = tempDir();
    await initStore(dir);
    await createScope(dir, "scope:repo-a");
    await createScope(dir, "scope:repo-b");

    for (const flags of [
      ["--scopes", "scope:repo-a,scope:repo-b"],
      ["--all-scopes"],
    ]) {
      const { result, data } = await cliJson([
        "record",
        "plural write",
        "--dir",
        dir,
        ...flags,
      ]);
      expect(result.exitCode).not.toBe(0);
      expect(data.success).toBe(false);
      expect(data.code).toBe("invalid_request");
    }
  });
});
