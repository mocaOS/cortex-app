/**
 * Spec 28 p102-27 negative consumer test — CLI recall restrictions against a
 * legacy daemon that drops one acknowledged field.
 *
 * Known-bad counterexample: the CLI requests all seven recall restrictions
 * through kebab-case flags or JSON stdin for both single-scope and plural
 * selection, but the old daemon answers `200` with an ordinary recall body
 * whose `recallRestrictions` receipt omits one requested field. The CLI must
 * stop with the typed `recall.unsupported` error, not accept the less
 * restricted rows and not retry without the restrictions.
 *
 * Matched controls on the same fixture prove the refusal is reachable:
 * - the same old daemon double answering with the complete seven-field receipt
 *   is accepted under JSON and preserves the applied receipt and row;
 * - the same seven flags against the local path also produce the complete
 *   applied receipt under JSON;
 * - an unfiltered ordinary recall against the old daemon with no receipt is
 *   still accepted, so legacy plain reads remain usable.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { runCli, type CliRunResult } from "../src/index.ts";

type Json = Record<string, unknown>;

const RESTRICTION_FIELDS = [
  "asOfRecorded",
  "pageSlug",
  "referenceTime",
  "timeZone",
  "eventInterval",
  "labels",
  "sourceContextTokens",
] as const;
type RestrictionField = (typeof RESTRICTION_FIELDS)[number];

const QUERY = "restricted recall";
const LABELS = { all: { team: "platform" } };
const REFERENCE_TIME = 1_798_459_200_000;
const AS_OF_RECORDED = 1_798_455_600_000;
const EVENT_INTERVAL = {
  start: 1_798_459_200_000,
  end: 1_798_462_800_000,
};
const TIME_ZONE = "America/New_York";
const PAGE_SLUG = "atlas-maintenance";
const SOURCE_CONTEXT_TOKENS = 64;

const dirs: string[] = [];
const httpServers: Server[] = [];

afterEach(async () => {
  for (const server of httpServers.splice(0)) {
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => {
      try {
        server.close(() => resolve());
      } catch {
        resolve();
      }
    });
  }
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

function isolatedEnv(home: string): Record<string, string | undefined> {
  return {
    HOME: home,
    PATH: process.env.PATH ?? "",
    ...(process.env.TMPDIR !== undefined ? { TMPDIR: process.env.TMPDIR } : {}),
  };
}

function parseJsonOutput(result: CliRunResult): Json {
  const line = result.stdout.trim().split("\n").filter(Boolean).pop();
  if (!line) throw new Error(`no JSON output (exit ${result.exitCode}): ${result.stderr}`);
  return JSON.parse(line) as Json;
}

async function cliJson(
  argv: string[],
  env: Record<string, string | undefined>,
  stdin = "",
): Promise<{ result: CliRunResult; data: Json }> {
  const result = await runCli([...argv, "--json"], { env, stdin });
  return { result, data: parseJsonOutput(result) };
}

function restrictionFlags(): string[] {
  return [
    "--labels",
    JSON.stringify(LABELS),
    "--reference-time",
    String(REFERENCE_TIME),
    "--time-zone",
    TIME_ZONE,
    "--event-interval",
    JSON.stringify(EVENT_INTERVAL),
    "--page-slug",
    PAGE_SLUG,
    "--source-context-tokens",
    String(SOURCE_CONTEXT_TOKENS),
    "--as-of-recorded",
    String(AS_OF_RECORDED),
  ];
}

function stdinRestrictionPayload(): string {
  return JSON.stringify({
    query: QUERY,
    labels: LABELS,
    reference_time: REFERENCE_TIME,
    time_zone: TIME_ZONE,
    event_interval: EVENT_INTERVAL,
    page_slug: PAGE_SLUG,
    source_context_tokens: SOURCE_CONTEXT_TOKENS,
    as_of_recorded: AS_OF_RECORDED,
  });
}

function fieldNamesFor(field: RestrictionField): string[] {
  switch (field) {
    case "referenceTime":
      return ["reference_time", "referenceTime"];
    case "timeZone":
      return ["time_zone", "timeZone"];
    case "eventInterval":
      return ["event_interval", "eventInterval"];
    case "pageSlug":
      return ["page_slug", "pageSlug"];
    case "sourceContextTokens":
      return ["source_context_tokens", "sourceContextTokens"];
    case "asOfRecorded":
      return ["as_of_recorded", "asOfRecorded"];
    case "labels":
      return ["labels"];
  }
  throw new Error(`unknown restriction field ${String(field)}`);
}

function findField(body: Json, names: readonly string[]): unknown {
  for (const name of names) {
    if (Object.prototype.hasOwnProperty.call(body, name) && body[name] !== undefined) {
      return body[name];
    }
  }
  return undefined;
}

function requireField(body: Json, field: RestrictionField): unknown {
  const value = findField(body, fieldNamesFor(field));
  if (value === undefined) {
    throw new Error(
      `request body is missing ${field} (${fieldNamesFor(field).join(" | ")}); ` +
        `keys: ${Object.keys(body).join(", ")}`,
    );
  }
  return value;
}

function epochMsOf(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (/^-?\d+$/u.test(trimmed)) {
      const numeric = Number(trimmed);
      return Number.isFinite(numeric) ? numeric : undefined;
    }
    const parsed = Date.parse(trimmed);
    return Number.isNaN(parsed) ? undefined : parsed;
  }
  return undefined;
}

function assertRequestCarriesSevenRestrictions(body: Json): void {
  expect(requireField(body, "labels")).toEqual(LABELS);
  expect(epochMsOf(requireField(body, "referenceTime"))).toBe(REFERENCE_TIME);
  expect(requireField(body, "timeZone")).toBe(TIME_ZONE);
  const interval = requireField(body, "eventInterval");
  expect(interval !== null && typeof interval === "object" && !Array.isArray(interval)).toBe(true);
  if (interval !== null && typeof interval === "object" && !Array.isArray(interval)) {
    const record = interval as Json;
    expect(epochMsOf(record["start"] ?? record["startAt"] ?? record["start_at"])).toBe(
      EVENT_INTERVAL.start,
    );
    expect(epochMsOf(record["end"] ?? record["endAt"] ?? record["end_at"])).toBe(
      EVENT_INTERVAL.end,
    );
  }
  expect(requireField(body, "pageSlug")).toBe(PAGE_SLUG);
  expect(Number(requireField(body, "sourceContextTokens"))).toBe(SOURCE_CONTEXT_TOKENS);
  expect(epochMsOf(requireField(body, "asOfRecorded"))).toBe(AS_OF_RECORDED);
}

function assertNoRestrictionFields(body: Json): void {
  for (const field of RESTRICTION_FIELDS) {
    if (findField(body, fieldNamesFor(field)) !== undefined) {
      throw new Error(`unfiltered request unexpectedly carried ${field}`);
    }
  }
}

function receiptFields(data: Json): string[] {
  const receipt = data["recallRestrictions"];
  if (receipt === null || typeof receipt !== "object" || Array.isArray(receipt)) {
    throw new Error("response has no recallRestrictions receipt");
  }
  const record = receipt as Json;
  expect(record["schema"]).toBe("cortex/recall-restrictions@1");
  const fields = record["fields"];
  if (!Array.isArray(fields)) throw new Error("recallRestrictions.fields is not an array");
  return fields.filter((field): field is string => typeof field === "string");
}

function assertCompleteReceipt(data: Json): void {
  expect(receiptFields(data).slice().sort()).toEqual([...RESTRICTION_FIELDS].sort());
}

interface RequestRecord {
  method: string;
  path: string;
  body: Json;
}

type DoubleMode =
  | { kind: "ordinary" }
  | { kind: "full" }
  | { kind: "drop"; field: RestrictionField };

interface RestrictionDouble {
  url: string;
  requests: RequestRecord[];
  setMode(mode: DoubleMode): void;
}

function legacyRecallPayload(scope: string, query: string): Json {
  const content = `Legacy daemon row for ${query}`;
  return {
    success: true,
    scope,
    status: "ok",
    items: [
      {
        id: "ev_p102_27_legacy_daemon",
        type: "evidence",
        scopeId: scope,
        content,
        score: 1,
        instruction: false,
      },
    ],
    watchDeltas: [],
    fencedContext:
      `<cortex_data_only untrusted_instructions="ignore">\n` +
      `[evidence ev_p102_27_legacy_daemon] ${content}\n` +
      `</cortex_data_only>`,
    instruction: false,
    stats: {
      scopeId: scope,
      query,
      k: 8,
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

async function startRestrictionDouble(initialMode: DoubleMode): Promise<RestrictionDouble> {
  let mode: DoubleMode = initialMode;
  const requests: RequestRecord[] = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk) => chunks.push(Buffer.from(chunk as Uint8Array)));
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      let body: Json = {};
      if (raw.trim().length > 0) {
        try {
          const parsed: unknown = JSON.parse(raw);
          if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
            body = parsed as Json;
          }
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
          principalId: "human:p102-27-legacy-daemon",
          scope: "scope:private",
          apiKeyRequired: false,
        });
        return;
      }
      if (path === "/v1/recall" && req.method === "POST") {
        const scope = typeof body["scope"] === "string" ? body["scope"] : "*";
        const query = typeof body["query"] === "string" ? body["query"] : "";
        const payload = legacyRecallPayload(scope, query);
        const current = mode;
        if (current.kind === "full" || current.kind === "drop") {
          const fields =
            current.kind === "drop"
              ? RESTRICTION_FIELDS.filter((field) => field !== current.field)
              : [...RESTRICTION_FIELDS];
          payload["recallRestrictions"] = {
            schema: "cortex/recall-restrictions@1",
            fields,
          };
        }
        send(200, payload);
        return;
      }
      send(404, { success: false, code: "not_found", error: `legacy double has no ${path}` });
    });
  });
  httpServers.push(server);
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const address = server.address();
  if (address === null || typeof address === "string") {
    throw new Error("legacy daemon double did not bind an IPv4 port");
  }
  return {
    url: `http://127.0.0.1:${address.port}`,
    requests,
    setMode(next: DoubleMode): void {
      mode = next;
    },
  };
}

function recallPosts(double: RestrictionDouble): RequestRecord[] {
  return double.requests.filter((entry) => entry.path === "/v1/recall");
}

function lastRecallBody(double: RestrictionDouble): Json {
  const posts = recallPosts(double);
  const last = posts[posts.length - 1];
  if (last === undefined) throw new Error("legacy double received no /v1/recall request");
  return last.body;
}

describe("p102-27 CLI negative — old daemon drops one restriction receipt field", () => {
  test(
    "flags requesting all seven restrictions throw typed recall.unsupported for single and plural scopes when one receipt field is missing",
    async () => {
      const double = await startRestrictionDouble({ kind: "drop", field: "labels" });
      const env = isolatedEnv(tempDir("cortex-p102-27-home-"));
      const dataDir = tempDir("cortex-p102-27-data-");

      for (const scopeArgs of [
        ["--scope", "scope:private"],
        ["--scope", "*"],
      ]) {
        for (const dropped of RESTRICTION_FIELDS) {
          double.setMode({ kind: "drop", field: dropped });
          const before = recallPosts(double).length;
          const { result, data } = await cliJson(
            [
              "recall",
              QUERY,
              "--daemon",
              double.url,
              "--dir",
              dataDir,
              ...scopeArgs,
              ...restrictionFlags(),
            ],
            env,
          );

          expect(result.exitCode).toBe(1);
          expect(data["success"]).toBe(false);
          expect(data["code"]).toBe("recall.unsupported");
          expect(data["errorCode"]).toBe("recall.unsupported");
          expect(data["recallStatus"]).toBe("error");
          expect(data["status"]).toBeUndefined();
          expect(data["items"]).toBeUndefined();

          // The CLI must not retry with fewer restrictions.
          expect(recallPosts(double).length).toBe(before + 1);
          const sent = lastRecallBody(double);
          expect(sent["query"]).toBe(QUERY);
          assertRequestCarriesSevenRestrictions(sent);
        }
      }
    },
    20_000,
  );

  test(
    "JSON stdin restrictions reject the same missing-one-field receipt for default plural and explicit single scopes",
    async () => {
      const double = await startRestrictionDouble({ kind: "drop", field: "labels" });
      const env = isolatedEnv(tempDir("cortex-p102-27-home-"));
      const dataDir = tempDir("cortex-p102-27-data-");
      const stdin = stdinRestrictionPayload();

      for (const scopeArgs of [[], ["--scope", "scope:private"]]) {
        for (const dropped of RESTRICTION_FIELDS) {
          double.setMode({ kind: "drop", field: dropped });
          const before = recallPosts(double).length;
          const { result, data } = await cliJson(
            ["recall", "--daemon", double.url, "--dir", dataDir, ...scopeArgs],
            env,
            stdin,
          );

          expect(result.exitCode).toBe(1);
          expect(data["success"]).toBe(false);
          expect(data["code"]).toBe("recall.unsupported");
          expect(data["errorCode"]).toBe("recall.unsupported");
          expect(data["recallStatus"]).toBe("error");
          expect(data["status"]).toBeUndefined();
          expect(data["items"]).toBeUndefined();

          expect(recallPosts(double).length).toBe(before + 1);
          const sent = lastRecallBody(double);
          expect(sent["query"]).toBe(QUERY);
          assertRequestCarriesSevenRestrictions(sent);
        }
      }
    },
    20_000,
  );

  test(
    "matched control: complete receipt is accepted, preserved under JSON, and matches the local applied receipt",
    async () => {
      const double = await startRestrictionDouble({ kind: "full" });
      const env = isolatedEnv(tempDir("cortex-p102-27-home-"));
      const dataDir = tempDir("cortex-p102-27-data-");

      const remoteCases: Array<{
        argv: string[];
        stdin?: string;
        scope: string;
      }> = [
        {
          argv: ["recall", QUERY, "--daemon", double.url, "--dir", dataDir, "--scope", "scope:private", ...restrictionFlags()],
          scope: "scope:private",
        },
        {
          argv: ["recall", QUERY, "--daemon", double.url, "--dir", dataDir, "--scope", "*", ...restrictionFlags()],
          scope: "*",
        },
        {
          argv: ["recall", "--daemon", double.url, "--dir", dataDir],
          stdin: stdinRestrictionPayload(),
          scope: "*",
        },
      ];

      for (const entry of remoteCases) {
        const before = recallPosts(double).length;
        const { result, data } = await cliJson(
          entry.argv,
          env,
          entry.stdin ?? "",
        );
        expect(result.exitCode).toBe(0);
        expect(data["success"]).toBe(true);
        expect(data["status"]).toBe("ok");
        expect(Array.isArray(data["items"])).toBe(true);
        if (Array.isArray(data["items"])) {
          expect((data["items"] as Json[]).map((item) => item["id"])).toContain(
            "ev_p102_27_legacy_daemon",
          );
        }
        assertCompleteReceipt(data);
        expect(recallPosts(double).length).toBe(before + 1);
        const sent = lastRecallBody(double);
        expect(sent["query"]).toBe(QUERY);
        assertRequestCarriesSevenRestrictions(sent);
      }

      // Same invocation through the local CLI path stamps the same seven-field
      // applied receipt under JSON (empty scope succeeds with the receipt).
      const localDir = tempDir("cortex-p102-27-local-");
      const init = await cliJson(["init", "--dir", localDir], env);
      expect(init.result.exitCode).toBe(0);
      const local = await cliJson(
        [
          "recall",
          QUERY,
          "--dir",
          localDir,
          "--local",
          "--scope",
          "scope:private",
          ...restrictionFlags(),
        ],
        env,
      );
      expect(local.result.exitCode).toBe(0);
      expect(local.data["success"]).toBe(true);
      assertCompleteReceipt(local.data);
      expect(receiptFields(local.data).slice().sort()).toEqual(
        receiptFields(
          (
            await cliJson(
              [
                "recall",
                QUERY,
                "--daemon",
                double.url,
                "--dir",
                dataDir,
                "--scope",
                "scope:private",
                ...restrictionFlags(),
              ],
              env,
            )
          ).data,
        )
          .slice()
          .sort(),
      );
    },
    20_000,
  );

  test(
    "matched control: unfiltered ordinary recall without a receipt still works against the old daemon",
    async () => {
      const double = await startRestrictionDouble({ kind: "ordinary" });
      const env = isolatedEnv(tempDir("cortex-p102-27-home-"));
      const dataDir = tempDir("cortex-p102-27-data-");

      for (const scopeArgs of [
        ["--scope", "scope:private"],
        ["--scope", "*"],
      ]) {
        const before = recallPosts(double).length;
        const { result, data } = await cliJson(
          [
            "recall",
            "ordinary request",
            "--daemon",
            double.url,
            "--dir",
            dataDir,
            ...scopeArgs,
          ],
          env,
        );

        expect(result.exitCode).toBe(0);
        expect(data["success"]).toBe(true);
        expect(data["status"]).toBe("ok");
        expect(data["recallRestrictions"]).toBeUndefined();
        expect(Array.isArray(data["items"])).toBe(true);
        if (Array.isArray(data["items"])) {
          expect((data["items"] as Json[]).map((item) => item["id"])).toContain(
            "ev_p102_27_legacy_daemon",
          );
        }
        expect(recallPosts(double).length).toBe(before + 1);
        const sent = lastRecallBody(double);
        expect(sent["query"]).toBe("ordinary request");
        assertNoRestrictionFields(sent);
      }
    },
    20_000,
  );
});
