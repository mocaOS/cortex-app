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

async function recordWithUri(
  dir: string,
  scope: string,
  text: string,
  sourceUri: string,
): Promise<string> {
  const { result, data } = await cliJson([
    "record",
    text,
    "--dir",
    dir,
    "--scope",
    scope,
    "--source-uri",
    sourceUri,
  ]);
  expect(result.exitCode).toBe(0);
  return data.evidenceId as string;
}

async function record(dir: string, scope: string, text: string): Promise<string> {
  return recordWithUri(
    dir,
    scope,
    text,
    `file://${scope.replace(/[^a-z0-9]+/gu, "-")}.md`,
  );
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
      ["--scope", ""],
      ["--scope", "   "],
    ];
    for (const flags of malformed) {
      const { result, data } = await cliJson(["recall", QUERY, "--dir", dir, ...flags]);
      expect(result.exitCode).not.toBe(0);
      expect(data.success).toBe(false);
      expect(data.code).toBe("invalid_request");
    }
  });

  test("--as-of accepts epoch milliseconds as well as ISO timestamps", async () => {
    const dir = tempDir();
    await initStore(dir);
    await record(dir, DEFAULT_PRIVATE_SCOPE_ID, "Release train leaves Friday from platform nine");

    const epoch = await cliJson(["recall", QUERY, "--dir", dir, "--as-of", "1700000000000"]);
    expect(epoch.result.exitCode).toBe(0);
    expect(epoch.data.success).toBe(true);

    const iso = await cliJson([
      "recall",
      QUERY,
      "--dir",
      dir,
      "--as-of",
      "2023-11-14T22:13:20.000Z",
    ]);
    expect(iso.result.exitCode).toBe(0);

    const recorded = await cliJson([
      "recall",
      QUERY,
      "--dir",
      dir,
      "--as-of-recorded",
      "1700000000000",
    ]);
    expect(recorded.result.exitCode).toBe(0);

    const invalid = await cliJson(["recall", QUERY, "--dir", dir, "--as-of", "not-a-time"]);
    expect(invalid.result.exitCode).not.toBe(0);
    expect(invalid.data.code).toBe("invalid_request");
  });

  test("stdin recall options pass through on a multi-scope default read", async () => {
    const dir = tempDir();
    await initStore(dir);
    await createScope(dir, "scope:repo-a");
    await recordWithUri(
      dir,
      DEFAULT_PRIVATE_SCOPE_ID,
      "Release train checklist for repo-a Friday",
      "file://org/repo-a/doc.md",
    );
    await recordWithUri(
      dir,
      "scope:repo-a",
      "Release train checklist for repo-b Friday",
      "file://org/repo-b/doc.md",
    );

    // `minRelevance` reaches the engine: a permissive floor keeps the hits, an
    // impossible floor abstains honestly.
    const permissive = await cliJson(["recall", "--dir", dir], {
      stdin: JSON.stringify({ query: QUERY, minRelevance: 0.000001 }),
    });
    expect(permissive.result.exitCode).toBe(0);
    expect((permissive.data.items as Json[]).length).toBeGreaterThan(0);

    const impossible = await cliJson(["recall", "--dir", dir], {
      stdin: JSON.stringify({ query: QUERY, minRelevance: 2 }),
    });
    expect(impossible.result.exitCode).toBe(0);
    expect(impossible.data.status).toBe("nothing_known");
    expect((impossible.data.items as Json[]).length).toBe(0);

    // `sourcePrefix` narrows every queried scope, not just one.
    const narrowed = await cliJson(["recall", "--dir", dir], {
      stdin: JSON.stringify({ query: QUERY, sourcePrefix: "file://org/repo-a/" }),
    });
    expect(narrowed.result.exitCode).toBe(0);
    expect(narrowed.data.sourcePrefix).toBe("file://org/repo-a/");
    expect(narrowed.data.itemsFiltered).toBe(true);
    const narrowedItems = narrowed.data.items as Json[];
    expect(narrowedItems).toHaveLength(1);
    expect(narrowedItems[0]?.sourceUri).toBe("file://org/repo-a/doc.md");
    expect(facetScopes(narrowed.data)).toEqual([DEFAULT_PRIVATE_SCOPE_ID]);

    // Type view filters survive too: beliefs-only drops the evidence hits.
    const evidenceOnly = await cliJson(["recall", "--dir", dir], {
      stdin: JSON.stringify({ query: QUERY, includeBeliefs: false }),
    });
    expect(evidenceOnly.result.exitCode).toBe(0);
    expect(
      (evidenceOnly.data.items as Json[]).every((item) => item.type === "evidence"),
    ).toBe(true);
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
      "wildcard or multi-scope selectors are only allowed on recall",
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

describe("central wildcard choke point outside recall", () => {
  test("CORTEX_SCOPE=\"*\" fails a write closed and never falls back to scope:private", async () => {
    const dir = tempDir();
    await initStore(dir);

    const { result, data } = await cliJson(["record", "wildcard ambient write", "--dir", dir], {
      env: { CORTEX_SCOPE: "*" },
    });

    expect(result.exitCode).not.toBe(0);
    expect(data.success).toBe(false);
    expect(data.code).toBe("invalid_request");
    expect(String(data.error)).toContain(
      "wildcard or multi-scope selectors are only allowed on recall",
    );

    // Nothing was silently written to the default scope.
    const after = await cliJson(["recall", "wildcard ambient write", "--dir", dir]);
    expect(after.result.exitCode).toBe(0);
    expect(after.data.status).toBe("nothing_known");
    expect(after.data.items as Json[]).toHaveLength(0);
  });

  test("a concrete --scope still overrides an ambient wildcard", async () => {
    const dir = tempDir();
    await initStore(dir);

    const { result, data } = await cliJson(
      ["record", "concrete ambient write", "--dir", dir, "--scope", "scope:private"],
      { env: { CORTEX_SCOPE: "*" } },
    );

    expect(result.exitCode).toBe(0);
    expect(data.success).toBe(true);
  });

  test("non-recall commands reject every wildcard/multi-scope selector", async () => {
    const dir = tempDir();
    await initStore(dir);
    await createScope(dir, "scope:repo-a");
    await createScope(dir, "scope:repo-b");

    const invocations: string[][] = [
      ["prune", "--all-scopes"],
      ["prune", "--scope", "*"],
      ["approve", "blf_anything", "--all-scopes"],
      ["worker", "--all-scopes"],
      ["assert", "--claim-key", "k", "--content", "c", "--scope", "*"],
      ["export", "--scopes", "scope:repo-a,scope:repo-b"],
      ["sync", "--all-scopes"],
      ["conflicts", "--all-scopes"],
      ["graph", "--all-scopes"],
      ["watch", "--scope", "*"],
      ["ingest-dir", ".", "--all-scopes"],
      ["worker", "--scopes", "scope:repo-a"],
    ];

    for (const argv of invocations) {
      const { result, data } = await cliJson([...argv, "--dir", dir]);
      expect(result.exitCode).not.toBe(0);
      expect(data.success).toBe(false);
      expect(data.code).toBe("invalid_request");
      expect(String(data.error)).toContain(
        "wildcard or multi-scope selectors are only allowed on recall",
      );
    }
  });

  test("--all-scopes still parses as a boolean on write commands (query untouched)", async () => {
    const dir = tempDir();
    await initStore(dir);
    await createScope(dir, "scope:repo-a");

    // `--all-scopes` between positionals must not swallow the record text.
    const { result, data } = await cliJson([
      "record",
      "--all-scopes",
      "swallowed text check",
      "--dir",
      dir,
    ]);

    expect(result.exitCode).not.toBe(0);
    expect(data.code).toBe("invalid_request");
  });

  test("multi-scope recall forwards labels, clock and side-field restrictions", async () => {
    const dir = tempDir();
    await initStore(dir);
    await createScope(dir, "scope:repo-a");
    await createScope(dir, "scope:repo-b");
    const t = Date.UTC(2026, 11, 28, 2, 0, 0);
    const validAt = new Date(t).toISOString();
    const query = "Zephyr opaque train checklist route today";
    const sales = await cliJson(["record", `${query} sales copy`, "--dir", dir, "--scope", "scope:repo-a", "--valid-at", validAt, "--metadata", JSON.stringify({ labels: { team: "sales" } })]);
    expect(sales.result.exitCode).toBe(0);
    const ops = await cliJson(["record", `${query} ops copy`, "--dir", dir, "--scope", "scope:repo-b", "--valid-at", validAt, "--metadata", JSON.stringify({ labels: { team: "ops" } })]);
    expect(ops.result.exitCode).toBe(0);
    const recordedCutoff = Date.now() + 86_400_000;
    const { result, data } = await cliJson(
      ["recall", query, "--dir", dir, "--scopes", "scope:repo-a,scope:repo-b"],
      {
        stdin: JSON.stringify({
          k: 5,
          labels: { all: { team: "ops" } },
          referenceTime: t,
          timeZone: "America/New_York",
          eventInterval: { start: t - 1000, end: t + 1000 },
          asOfRecorded: recordedCutoff,
          pageSlug: "ops",
          sourceContextTokens: 64,
        }),
      },
    );
    expect(result.exitCode).toBe(0);
    expect(data.status).toBe("ok");
    expect((data.items as Json[]).map((item) => item["id"])).toEqual([ops.data["evidenceId"]]);
    expect(data.timeInterpretation).toEqual({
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

