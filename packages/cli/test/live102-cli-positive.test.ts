/**
 * p102-19 positive consumer — CLI local and daemon recall return identical
 * restricted results and applied receipts for all seven declared fields.
 *
 * Independent fixture: a disposable real SQLite store initialized through the
 * CLI, seeded with one eligible evidence record plus three same-query decoys
 * (wrong label, outside event interval, recorded after the cutoff), then read
 * through both `recall --local` and `recall --daemon <real loopback server>`.
 * The same flags and JSON stdin must select only the eligible row, preserve
 * the bound clock interpretation, and emit the same core applied receipt.
 * Ordinary unfiltered reads stay usable, and a scripted legacy daemon that
 * omits the receipt fails closed with `recall.unsupported` after one request.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { createServer, type Server } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  CortexEngine,
  DEFAULT_PRIVATE_SCOPE_ID,
  type PrincipalKeypair,
} from "@mocaos/cortex-core";

import {
  createCortexHttpServer,
  openCliContext,
  runCli,
  type CliRunResult,
  type CortexHttpServer,
} from "../src/index.ts";

type Json = Record<string, any>;

const SCOPE = DEFAULT_PRIVATE_SCOPE_ID;
const QUERY = "amber quartz policy route today";
const T = Date.UTC(2026, 11, 28, 2, 0, 0);
const CUTOFF = T + 5_000;
const INTERVAL = { start: T - 1000, end: T + 1000 };
const LABELS = { all: { team: "ops" } };
const PAGE_SLUG = "atlas-maintenance";
const SOURCE_CONTEXT_TOKENS = 64;
const TIME_ZONE = "America/New_York";
const TARGET_ID = "ev-live102-target";
const LABEL_DECOY_ID = "ev-live102-label-decoy";
const TIME_DECOY_ID = "ev-live102-time-decoy";
const RECORDED_DECOY_ID = "ev-live102-recorded-decoy";
const ALL_IDS = [TARGET_ID, LABEL_DECOY_ID, TIME_DECOY_ID, RECORDED_DECOY_ID];
const RESTRICTION_FIELDS = [
  "asOfRecorded",
  "pageSlug",
  "referenceTime",
  "timeZone",
  "eventInterval",
  "labels",
  "sourceContextTokens",
] as const;

const EXPECTED_TIME_INTERPRETATION = {
  referenceTime: T,
  timeZone: TIME_ZONE,
  anchorSource: "referenceTime",
  eventInterval: { start: INTERVAL.start, end: INTERVAL.end },
  relativeWindow: {
    start: Date.UTC(2026, 11, 27, 5, 0, 0),
    end: Date.UTC(2026, 11, 28, 4, 59, 59, 999),
  },
};

const dirs: string[] = [];
const engines: CortexEngine[] = [];
const servers: CortexHttpServer[] = [];
const legacyServers: Server[] = [];

afterEach(async () => {
  for (const server of legacyServers.splice(0)) {
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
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

function baseEnv(home: string): Record<string, string | undefined> {
  return {
    HOME: home,
    PATH: process.env.PATH ?? "/usr/bin:/bin",
    LANG: "C.UTF-8",
    TZ: "UTC",
    NO_COLOR: "1",
    CORTEX_ALLOW_CLI: "0",
  };
}

function parseOutput(result: CliRunResult): Json {
  const line = result.stdout.trim().split("\n").filter(Boolean).pop() ?? "";
  if (!line) {
    throw new Error(`no JSON output (exit ${result.exitCode}): ${result.stderr}`);
  }
  return JSON.parse(line) as Json;
}

async function cliJson(
  argv: string[],
  env: Record<string, string | undefined>,
  stdin = "",
): Promise<{ result: CliRunResult; data: Json }> {
  const result = await runCli([...argv, "--json"], { env, stdin });
  return { result, data: parseOutput(result) };
}

interface Fixture {
  dir: string;
  env: Record<string, string | undefined>;
  url: string;
}

async function makeFixture(): Promise<Fixture> {
  const root = mkdtempSync(join(tmpdir(), "cortex-live102-cli-positive-"));
  dirs.push(root);
  const dataDir = join(root, "data");
  const env = baseEnv(root);
  const initialized = await cliJson(["init", "--dir", dataDir], env);
  expect(initialized.result.exitCode).toBe(0);

  const seed = openCliContext({ dataDir, env });
  const identity: PrincipalKeypair = seed.identity;
  try {
    const records = [
      {
        evidenceId: TARGET_ID,
        content: `${QUERY} ops approved`,
        validAt: T,
        recordedAt: T,
        metadata: { labels: { team: "ops" } },
      },
      {
        evidenceId: LABEL_DECOY_ID,
        content: `${QUERY} sales approved`,
        validAt: T,
        recordedAt: T,
        metadata: { labels: { team: "sales" } },
      },
      {
        evidenceId: TIME_DECOY_ID,
        content: `${QUERY} ops outside interval`,
        validAt: T + 10_000,
        recordedAt: T,
        metadata: { labels: { team: "ops" } },
      },
      {
        evidenceId: RECORDED_DECOY_ID,
        content: `${QUERY} ops recorded later`,
        validAt: T,
        recordedAt: T + 10_000,
        metadata: { labels: { team: "ops" } },
      },
    ];
    for (const record of records) {
      await seed.engine.recordEvidence(
        {
          scopeId: SCOPE,
          evidenceId: record.evidenceId,
          content: record.content,
          validAt: record.validAt,
          recordedAt: record.recordedAt,
          metadata: record.metadata,
        },
        identity,
      );
    }
  } finally {
    seed.close();
  }

  const engine = new CortexEngine({ dbPath: join(dataDir, "cortex.db") });
  engines.push(engine);
  engine.registerPrincipal(identity);
  const server = createCortexHttpServer(engine, identity, {
    host: "127.0.0.1",
    port: 0,
    defaultScopeId: SCOPE,
    dataDir,
  });
  servers.push(server);
  const info = await server.listen(0, "127.0.0.1");
  return { dir: dataDir, env, url: info.url };
}

function restrictionFlagArgs(): string[] {
  return [
    "--labels",
    JSON.stringify(LABELS),
    "--reference-time",
    new Date(T).toISOString(),
    "--time-zone",
    TIME_ZONE,
    "--event-interval",
    JSON.stringify(INTERVAL),
    "--page-slug",
    PAGE_SLUG,
    "--source-context-tokens",
    String(SOURCE_CONTEXT_TOKENS),
    "--as-of-recorded",
    String(CUTOFF),
  ];
}

function restrictionStdin(): string {
  return JSON.stringify({
    labels: LABELS,
    reference_time: T,
    time_zone: TIME_ZONE,
    event_interval: INTERVAL,
    page_slug: PAGE_SLUG,
    source_context_tokens: SOURCE_CONTEXT_TOKENS,
    as_of_recorded: CUTOFF,
  });
}

function itemIds(data: Json): string[] {
  const items = Array.isArray(data["items"]) ? (data["items"] as Json[]) : [];
  return items.map((item) => String(item["id"]));
}

interface RestrictedView {
  scope: unknown;
  status: unknown;
  ids: string[];
  receipt: unknown;
  timeInterpretation: unknown;
}

function assertRestricted(data: Json, expectedScope: string): RestrictedView {
  expect(data["success"]).toBe(true);
  expect(data["status"]).toBe("ok");
  expect(data["scope"]).toBe(expectedScope);
  expect(itemIds(data)).toEqual([TARGET_ID]);
  for (const decoy of [LABEL_DECOY_ID, TIME_DECOY_ID, RECORDED_DECOY_ID]) {
    expect(itemIds(data)).not.toContain(decoy);
  }
  const receipt = data["recallRestrictions"] as Json | undefined;
  expect(receipt?.["schema"]).toBe("cortex/recall-restrictions@1");
  expect(Array.isArray(receipt?.["fields"])).toBe(true);
  const fields = (receipt?.["fields"] as unknown[]).map((field) => String(field));
  expect([...fields].sort()).toEqual([...RESTRICTION_FIELDS].sort());
  expect(data["timeInterpretation"]).toEqual(EXPECTED_TIME_INTERPRETATION);
  return {
    scope: data["scope"],
    status: data["status"],
    ids: itemIds(data),
    receipt: data["recallRestrictions"],
    timeInterpretation: data["timeInterpretation"],
  };
}

describe("live102 CLI positive — identical restricted results in both modes", () => {
  test("all seven restriction flags produce the same receipt and eligible row locally and remotely", async () => {
    const fx = await makeFixture();
    const flags = restrictionFlagArgs();
    const base = ["recall", QUERY, "--dir", fx.dir, "--scope", SCOPE];
    const local = await cliJson([...base, "--local", ...flags], fx.env);
    const remote = await cliJson([...base, "--daemon", fx.url, ...flags], fx.env);

    expect(local.result.exitCode).toBe(0);
    expect(remote.result.exitCode).toBe(0);
    const localView = assertRestricted(local.data, SCOPE);
    const remoteView = assertRestricted(remote.data, SCOPE);
    expect(remoteView).toEqual(localView);
  });

  test("JSON stdin restrictions produce the same applied receipt and filtered result in both modes", async () => {
    const fx = await makeFixture();
    const stdin = restrictionStdin();
    const base = ["recall", QUERY, "--dir", fx.dir, "--scope", SCOPE];
    const flagsLocal = await cliJson([...base, "--local", ...restrictionFlagArgs()], fx.env);
    const local = await cliJson([...base, "--local"], fx.env, stdin);
    const remote = await cliJson([...base, "--daemon", fx.url], fx.env, stdin);

    expect(flagsLocal.result.exitCode).toBe(0);
    expect(local.result.exitCode).toBe(0);
    expect(remote.result.exitCode).toBe(0);
    const flagsView = assertRestricted(flagsLocal.data, SCOPE);
    const localView = assertRestricted(local.data, SCOPE);
    const remoteView = assertRestricted(remote.data, SCOPE);
    expect(localView).toEqual(flagsView);
    expect(remoteView).toEqual(localView);
  });

  test("plural selection applies the same restrictions and receipt locally and remotely", async () => {
    const fx = await makeFixture();
    const flags = restrictionFlagArgs();
    const base = ["recall", QUERY, "--dir", fx.dir, "--all-scopes"];
    const local = await cliJson([...base, "--local", ...flags], fx.env);
    const remote = await cliJson([...base, "--daemon", fx.url, ...flags], fx.env);

    expect(local.result.exitCode).toBe(0);
    expect(remote.result.exitCode).toBe(0);
    const localView = assertRestricted(local.data, "*");
    const remoteView = assertRestricted(remote.data, "*");
    expect(remoteView).toEqual(localView);
  });

  test("ordinary unfiltered recall stays unfiltered and receipt-free in both modes", async () => {
    const fx = await makeFixture();
    const base = [
      "recall",
      QUERY,
      "--dir",
      fx.dir,
      "--scope",
      SCOPE,
      "--k",
      "10",
      "--max-tokens",
      "4096",
    ];
    const local = await cliJson([...base, "--local"], fx.env);
    const remote = await cliJson([...base, "--daemon", fx.url], fx.env);

    expect(local.result.exitCode).toBe(0);
    expect(remote.result.exitCode).toBe(0);
    expect(local.data["status"]).toBe("ok");
    expect(remote.data["status"]).toBe("ok");
    expect(itemIds(local.data)).toEqual(itemIds(remote.data));
    expect(new Set(itemIds(local.data))).toEqual(new Set(ALL_IDS));
    expect(local.data["recallRestrictions"]).toBeUndefined();
    expect(remote.data["recallRestrictions"]).toBeUndefined();
  });

  test("legacy daemon missing receipt fails closed with recall.unsupported while plain reads still work", async () => {
    const captured: Json[] = [];
    const legacy = createServer((request, response) => {
      const pathname = new URL(request.url ?? "/", "http://127.0.0.1").pathname;
      if (request.method === "GET" && pathname === "/health") {
        response.writeHead(200, {
          "content-type": "application/json",
          connection: "close",
        });
        response.end(
          JSON.stringify({
            status: "ok",
            version: "legacy-0",
            principalId: "human:legacy",
            scope: SCOPE,
            apiKeyRequired: false,
          }),
        );
        return;
      }
      if (request.method === "POST" && pathname === "/v1/recall") {
        let body = "";
        request.setEncoding("utf8");
        request.on("data", (chunk: string) => {
          body += chunk;
        });
        request.on("end", () => {
          try {
            captured.push(JSON.parse(body) as Json);
          } catch {
            captured.push({});
          }
          response.writeHead(200, {
            "content-type": "application/json",
            connection: "close",
          });
          response.end(
            JSON.stringify({
              success: true,
              scope: SCOPE,
              status: "ok",
              items: [],
              watchDeltas: [],
              fencedContext: "",
              stats: { returned: 0, abstained: false },
              instruction: false,
            }),
          );
        });
        return;
      }
      request.resume();
      response.writeHead(404, {
        "content-type": "application/json",
        connection: "close",
      });
      response.end(
        JSON.stringify({ success: false, code: "not_found", error: "not found" }),
      );
    });
    legacyServers.push(legacy);
    await new Promise<void>((resolve, reject) => {
      legacy.once("error", reject);
      legacy.listen(0, "127.0.0.1", () => resolve());
    });
    const address = legacy.address();
    if (!address || typeof address === "string") {
      throw new Error("legacy daemon did not bind a TCP port");
    }
    const url = `http://127.0.0.1:${address.port}`;

    const root = mkdtempSync(join(tmpdir(), "cortex-live102-cli-legacy-"));
    dirs.push(root);
    const env = baseEnv(root);
    const base = ["recall", QUERY, "--dir", root, "--daemon", url, "--scope", SCOPE];

    const ordinary = await cliJson(base, env);
    expect(ordinary.result.exitCode).toBe(0);
    expect(ordinary.data["success"]).toBe(true);
    expect(ordinary.data["status"]).toBe("ok");
    expect(ordinary.data["recallRestrictions"]).toBeUndefined();
    expect(captured.length).toBe(1);

    const restricted = await cliJson([...base, ...restrictionFlagArgs()], env);
    expect(restricted.result.exitCode).not.toBe(0);
    expect(restricted.data["success"]).toBe(false);
    expect(restricted.data["code"]).toBe("recall.unsupported");
    // One restricted attempt only: never retry with fewer restrictions.
    expect(captured.length).toBe(2);
    expect(captured[1]?.["labels"]).toEqual(LABELS);
  });
});
