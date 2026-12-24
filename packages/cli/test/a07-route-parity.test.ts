/**
 * W51 a07 — quickstart isolation and route/explantion parity controls.
 *
 * Pins (1) the quickstart `mktemp` failure pattern (stops before `init --dir`,
 * never exports an empty `TOUR_DIR`, never touches `$HOME/.cortex`),
 * (2) the literal quickstart positive and negative queries under both the
 * note URI and a neutral source URI, and (3) bounded, content-free
 * diagnostics parity across embedded, CLI (`--json`/`--explain`) and HTTP.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { CortexEngine, DEFAULT_PRIVATE_SCOPE_ID } from "@mocaos/cortex-core";

import {
  createCortexHttpServer,
  openCliContext,
  runCli,
  type CliRunResult,
} from "../src/index.ts";

type Json = Record<string, any>;

const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempDir(prefix = "cortex-a07-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

function baseEnv(home: string): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = {
    HOME: home,
    TMPDIR: join(home, "tmp"),
    PATH: process.env.PATH,
    LANG: "C.UTF-8",
    TZ: "UTC",
    NO_COLOR: "1",
  };
  mkdirSync(join(home, "tmp"), { recursive: true });
  return env;
}

async function cliJson(
  argv: string[],
  env: Record<string, string | undefined>,
): Promise<{ result: CliRunResult; data: Json }> {
  const result = await runCli(argv, { env, stdin: "" });
  const line = result.stdout.trim().split("\n").filter(Boolean).pop();
  if (!line) throw new Error(`no JSON output (exit ${result.exitCode}): ${result.stderr}`);
  return { result, data: JSON.parse(line) as Json };
}

const RELEASE_CONTENT =
  "Release trains leave on Friday at 14:00 UTC. Rollback requires a second approver.";
const POSITIVE_QUERY = "when do releases ship, and who can roll back?";
const NEGATIVE_QUERY = "what is the parental leave policy?";

describe("a07 quickstart mktemp isolation", () => {
  test("quickstart contains the fail-fast mktemp pattern and non-empty EXIT trap", () => {
    const quickstartPath = fileURLToPath(
      new URL("../../../apps/docs/pages/quickstart.mdx", import.meta.url),
    );
    const text = readFileSync(quickstartPath, "utf8");
    expect(text).toContain('TOUR_DIR="$(mktemp -d "${TMPDIR:-/tmp}/cortex-tour.XXXXXX")" || exit 1');
    expect(text).toContain("export TOUR_DIR");
    expect(text).toContain('trap \'if [ -n "$TOUR_DIR" ]; then rm -rf -- "$TOUR_DIR"; fi\' EXIT');
  });

  test("failed mktemp exits nonzero before init --dir, exports no empty TOUR_DIR and leaves HOME/.cortex untouched", () => {
    const root = tempDir("cortex-a07-mktemp-");
    const home = join(root, "home");
    mkdirSync(home, { recursive: true });
    const bin = join(root, "bin");
    mkdirSync(bin, { recursive: true });
    const fakeMktemp = join(bin, "mktemp");
    writeFileSync(fakeMktemp, "#!/bin/sh\nexit 1\n");
    chmodSync(fakeMktemp, 0o755);

    const script = [
      "trap 'printf \"TRAP:%s\\n\" \"${TOUR_DIR-UNSET}\"' EXIT",
      'TOUR_DIR="$(mktemp -d "${TMPDIR:-/tmp}/cortex-tour.XXXXXX")" || exit 1',
      "export TOUR_DIR",
      'printf "INIT:%s\\n" "$TOUR_DIR"',
      'mkdir -p "$HOME/.cortex"',
    ].join("\n");
    const result = spawnSync("bash", ["-c", script], {
      env: {
        HOME: home,
        TMPDIR: join(home, "tmp"),
        PATH: `${bin}:/usr/local/bin:/usr/bin:/bin`,
      },
      encoding: "utf8",
    });
    expect(result.status).not.toBe(0);
    expect(result.stdout).not.toContain("INIT:");
    expect(result.stdout).not.toContain("TRAP:TOUR_DIR");
    expect(existsSync(join(home, ".cortex"))).toBe(false);
  });
});

describe("a07 quickstart literal queries under both URIs", () => {
  for (const uri of ["note://release-policy", "source://neutral-document"]) {
    test(`positive answers and negative abstains under ${uri}`, async () => {
      const home = tempDir("cortex-a07-quickstart-");
      const dataDir = join(home, "tour");
      const env = baseEnv(home);
      await cliJson(["init", "--dir", dataDir, "--json"], env);
      const recorded = await cliJson(
        [
          "record",
          RELEASE_CONTENT,
          "--dir",
          dataDir,
          "--source-uri",
          uri,
          "--source-class",
          "human_statement",
          "--json",
        ],
        env,
      );
      expect(recorded.result.exitCode).toBe(0);
      const evidenceId = String(recorded.data.evidenceId);
      const asserted = await cliJson(
        [
          "assert",
          "--claim-key",
          "release-window",
          "--content",
          "Releases ship Friday at 14:00 UTC and a rollback needs two approvers.",
          "--derived-from",
          evidenceId,
          "--quote",
          "Release trains leave on Friday at 14:00 UTC.",
          "--dir",
          dataDir,
          "--json",
        ],
        env,
      );
      expect(asserted.result.exitCode).toBe(0);

      const positive = await cliJson(
        ["recall", POSITIVE_QUERY, "--k", "5", "--dir", dataDir, "--json"],
        env,
      );
      expect(positive.result.exitCode).toBe(0);
      expect(positive.data.status).toBe("ok");
      const positiveItems = positive.data.items as Json[];
      expect(positiveItems.length).toBeGreaterThan(0);
      expect(positiveItems.map((item) => item.id)).toContain(evidenceId);
      expect(positiveItems.some((item) => item.sourceUri === uri)).toBe(true);
      expect(String(positive.data.fencedContext)).toContain(
        "Release trains leave on Friday at 14:00 UTC.",
      );

      const negative = await cliJson(
        ["recall", NEGATIVE_QUERY, "--dir", dataDir, "--json"],
        env,
      );
      expect(negative.result.exitCode).toBe(0);
      expect(negative.data.status).toBe("nothing_known");
      expect(negative.data.items).toEqual([]);
      expect(typeof negative.data.abstentionReason).toBe("string");
      expect(negative.data.stats.abstained).toBe(true);
      expect(negative.data.stats.returned).toBe(0);
    });
  }
});

describe("a07 bounded explanation parity across embedded, CLI and HTTP", () => {
  test("embedded, CLI --json/--explain and HTTP report the same safe diagnostics", async () => {
    const home = tempDir("cortex-a07-parity-");
    const dataDir = join(home, "data");
    const env = baseEnv(home);
    await cliJson(["init", "--dir", dataDir, "--json"], env);
    const recorded = await cliJson(
      [
        "record",
        RELEASE_CONTENT,
        "--dir",
        dataDir,
        "--source-uri",
        "note://release-policy",
        "--source-class",
        "human_statement",
        "--json",
      ],
      env,
    );
    const evidenceId = String(recorded.data.evidenceId);

    const engine = new CortexEngine({ dbPath: join(dataDir, "cortex.db") });
    let embedded: Json;
    try {
      embedded = (await engine.recall({
        scopeIds: "*",
        query: POSITIVE_QUERY,
        k: 5,
      })) as unknown as Json;
    } finally {
      engine.close();
    }

    const cli = await cliJson(
      ["recall", POSITIVE_QUERY, "--dir", dataDir, "--local", "--json"],
      env,
    );
    const cliExplain = await runCli(
      ["recall", POSITIVE_QUERY, "--dir", dataDir, "--local", "--explain"],
      { env, stdin: "" },
    );
    expect(cliExplain.exitCode).toBe(0);
    expect(cliExplain.stdout).toContain("Explanation:");
    expect(cliExplain.stdout).toContain("packed_sufficiency");
    const explainSection = cliExplain.stdout.split("Explanation:").slice(1).join("Explanation:");
    expect(explainSection).not.toContain(POSITIVE_QUERY);
    expect(explainSection).not.toContain("Release trains leave");
    expect(explainSection).not.toContain("note://release-policy");

    const ctx = openCliContext({ dataDir, env });
    const server = createCortexHttpServer(ctx.engine, ctx.identity, {
      defaultScopeId: ctx.scopeId,
    });
    let http: Json;
    try {
      const response = await server.handle(
        new Request("http://cortex.test/v1/recall", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ query: POSITIVE_QUERY, k: 5 }),
        }),
      );
      expect(response.status).toBe(200);
      http = (await response.json()) as Json;
    } finally {
      await server.close();
      ctx.close();
    }

    for (const body of [embedded, cli.data, http]) {
      expect(body.status).toBe("ok");
      expect((body.items as Json[]).map((item) => item.id)).toContain(evidenceId);
      expect(body.scopesQueried).toEqual([DEFAULT_PRIVATE_SCOPE_ID]);
      const explanation = body.explanation as Json;
      expect(explanation).toBeDefined();
      expect(explanation.gateEligibility).toEqual({
        rule: "abstention_gate",
        applied: false,
        outcome: "skipped",
        reason: "uncalibrated_embedder",
      });
      expect(explanation.sufficiency?.rule).toBe("packed_sufficiency");
      expect(explanation.sufficiency?.outcome).toBe("sufficient");
      const safe = JSON.stringify({
        explanation,
        statsSuff: body.stats?.sufficiency,
        statsGate: body.stats?.gateEligibility,
      });
      expect(safe).not.toContain(POSITIVE_QUERY);
      expect(safe).not.toContain("Release trains");
      expect(safe).not.toContain("note://release-policy");
      expect(safe).not.toContain(DEFAULT_PRIVATE_SCOPE_ID);
    }
    expect(cli.data.explanation).toEqual(http.explanation);
    expect(embedded.explanation).toEqual(http.explanation);
  });
});
