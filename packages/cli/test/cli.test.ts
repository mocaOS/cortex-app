/**
 * End-to-end tests: CLI lifecycle plus a live loopback daemon.
 *
 * The HTTP suite exercises every `/v1/*` route and replays the exact payload
 * shapes the Hermes client sends, including checkpoint idempotency.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  CortexEngine,
  DEFAULT_PRIVATE_SCOPE_ID,
  generateKeypair,
} from "@mocaos/cortex-core";

import {
  CORTEX_VERSION,
  createCortexHttpServer,
  handleHttpRequest,
  initCortex,
  openCliContext,
  runCli,
  type CliRunResult,
  type CortexHttpServer,
} from "../src/index.ts";
import { loadModelStackFromEnv } from "../src/model-config.ts";

type Json = Record<string, any>;

const dirs: string[] = [];
const engines: CortexEngine[] = [];
const servers: CortexHttpServer[] = [];

afterEach(async () => {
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

function tempDir(prefix = "cortex-cli-test-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

function parseJson(result: CliRunResult): Json {
  const line = result.stdout.trim().split("\n").filter(Boolean).pop();
  if (!line) throw new Error(`no JSON output (exit ${result.exitCode}): ${result.stderr}`);
  return JSON.parse(line) as Json;
}

async function cli(args: string[], stdin?: string): Promise<CliRunResult> {
  return runCli(args, {
    ...(stdin !== undefined ? { stdin } : {}),
    env: { ...process.env, CORTEX_ALLOW_CLI: "0" },
  });
}

async function cliJson(args: string[], stdin?: string): Promise<{ result: CliRunResult; data: Json }> {
  const result = await cli([...args, "--json"], stdin);
  return { result, data: parseJson(result) };
}

function makeEngine(): { engine: CortexEngine; signer: ReturnType<typeof generateKeypair> } {
  const engine = new CortexEngine();
  engines.push(engine);
  const signer = generateKeypair("human:test", "human");
  engine.registerPrincipal(signer);
  return { engine, signer };
}

async function startServer(
  options: Record<string, unknown> = {},
  runtime?: { engine: CortexEngine; signer: ReturnType<typeof generateKeypair> },
) {
  const { engine, signer } = runtime ?? makeEngine();
  const server = createCortexHttpServer(engine, signer, {
    port: 0,
    mcpSurface: "legacy-extended",
    ...options,
  });
  servers.push(server);
  const info = await server.listen(0, "127.0.0.1");
  const call = async (
    method: string,
    path: string,
    body?: unknown,
    headers: Record<string, string> = {},
  ) => {
    const response = await fetch(`${info.url}${path}`, {
      method,
      headers: { "content-type": "application/json", ...headers },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const text = await response.text();
    return {
      status: response.status,
      response,
      json: (text.length > 0 ? JSON.parse(text) : undefined) as Json | undefined,
    };
  };
  return { engine, signer, server, info, call };
}

// ---------------------------------------------------------------------------
// identity and init
// ---------------------------------------------------------------------------

describe("cli identity", () => {
  test("init creates identity.json (0600), cortex.db and scope:private", async () => {
    const dir = tempDir();
    const started = Date.now();
    const { result, data } = await cliJson(["init", "--dir", dir]);
    expect(result.exitCode).toBe(0);
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(data.success).toBe(true);
    expect(data.version).toBe(CORTEX_VERSION);
    expect(data.principalId).toMatch(/^human:/);
    expect(data.scopeId).toBe(DEFAULT_PRIVATE_SCOPE_ID);
    expect(data.scopes).toHaveLength(1);
    expect((data.scopes as Json[])[0]?.id).toBe(DEFAULT_PRIVATE_SCOPE_ID);

    const identityPath = join(dir, "identity.json");
    expect(existsSync(identityPath)).toBe(true);
    expect(existsSync(join(dir, "cortex.db"))).toBe(true);
    expect(statSync(identityPath).mode & 0o777).toBe(0o600);
    expect(statSync(dir).mode & 0o777).toBe(0o700);
    const identity = JSON.parse(readFileSync(identityPath, "utf8")) as Json;
    expect(typeof identity.privateKeyPem).toBe("string");
    expect(data.principalId).toBe(identity.principalId);
  });

  test("in-process init stays under the onboarding budget after a warm-up", () => {
    // Cold shared CI runners can spend ~150ms on the very first fsync +
    // Ed25519 keygen. Warm the code path once, then measure the steady state
    // with headroom for noisy neighbours.
    initCortex({ dataDir: tempDir() });
    const dir = tempDir();
    const started = Date.now();
    const result = initCortex({ dataDir: dir });
    const elapsed = Date.now() - started;
    expect(result.scopeId).toBe(DEFAULT_PRIVATE_SCOPE_ID);
    expect(elapsed).toBeLessThan(250);
  });

  test("init is idempotent and preserves the principal", async () => {
    const dir = tempDir();
    const first = parseJson(await cli(["init", "--dir", dir, "--json"]));
    const second = parseJson(await cli(["init", "--dir", dir, "--json"]));
    expect(second.principalId).toBe(first.principalId);
    expect(second.principal.keyId).toBe(first.principal.keyId);
  });

  test("--db writes the database to an explicit path", async () => {
    const dir = tempDir();
    const dbPath = join(dir, "nested", "custom.db");
    mkdirSync(join(dir, "nested"), { recursive: true });
    const { data } = await cliJson(["init", "--dir", dir, "--db", dbPath]);
    expect(data.dbPath).toBe(dbPath);
    expect(existsSync(dbPath)).toBe(true);
  });

  test("help and version are available without a store", async () => {
    const help = await cli(["--help"]);
    expect(help.exitCode).toBe(0);
    expect(help.stdout).toContain("Usage: cortex");
    expect(help.stdout).toContain("record <text>");

    const version = await cli(["--version"]);
    expect(version.exitCode).toBe(0);
    expect(version.stdout.trim()).toBe(`cortex ${CORTEX_VERSION}`);

    const info = parseJson(await cli(["--version", "--json"]));
    expect(info.version).toBe(CORTEX_VERSION);
  });
});

// ---------------------------------------------------------------------------
// CLI lifecycle
// ---------------------------------------------------------------------------

describe("cli end-to-end", () => {
  test("init → record → assert → recall → forget → verify → export-md", async () => {
    const dir = tempDir();
    const outDir = join(dir, "vault");

    expect((await cliJson(["init", "--dir", dir])).result.exitCode).toBe(0);

    const record1 = await cliJson([
      "record",
      "Release is scheduled for Friday.",
      "--dir",
      dir,
      "--source-uri",
      "note://release",
      "--source-class",
      "note",
    ]);
    expect(record1.result.exitCode).toBe(0);
    expect(record1.data.success).toBe(true);
    const evidence1 = record1.data.evidenceId as string;
    expect(evidence1).toMatch(/^ev_/);
    expect(record1.data.scope).toBe(DEFAULT_PRIVATE_SCOPE_ID);

    const assert1 = await cliJson([
      "assert",
      "--dir",
      dir,
      "--claim-key",
      "release-date",
      "--content",
      "The release ships on Friday.",
      "--derived-from",
      evidence1,
      "--quote",
      "Release is scheduled for Friday.",
    ]);
    expect(assert1.result.exitCode).toBe(0);
    expect(assert1.data.success).toBe(true);
    const belief1 = assert1.data.beliefId as string;
    expect(belief1).toMatch(/^bl_/);
    expect(assert1.data.standing).toBe("accepted");

    const recall = await cliJson(["recall", "when is the release", "--dir", dir, "--k", "5"]);
    expect(recall.result.exitCode).toBe(0);
    expect(recall.data.status).toBe("ok");
    const recallIds = (recall.data.items as Json[]).map((item) => item.id);
    expect(recallIds).toContain(evidence1);
    expect(recallIds).toContain(belief1);
    expect(recall.data.fencedContext).toContain("<cortex_data_only");
    expect(recall.data.stats).toMatchObject({ scopeId: DEFAULT_PRIVATE_SCOPE_ID, abstained: false });

    const forget = await cliJson([
      "forget",
      "--dir",
      dir,
      "--evidence",
      evidence1,
      "--reason",
      "superseded by the final release note",
      "--shred",
    ]);
    expect(forget.result.exitCode).toBe(0);
    expect(forget.data.success).toBe(true);
    expect(forget.data.retractedEvidenceIds).toContain(evidence1);
    expect(forget.data.retractedBeliefIds).toContain(belief1);
    expect(forget.data.cryptoShredded).toBe(true);
    expect((forget.data.tombstoneIds as string[]).length).toBeGreaterThan(0);

    const afterForget = await cliJson(["recall", "when is the release", "--dir", dir]);
    expect(afterForget.data.status).toBe("nothing_known");
    expect(afterForget.data.items).toHaveLength(0);

    const record2 = await cliJson([
      "record",
      "The holiday freeze starts on 20 December.",
      "--dir",
      dir,
      "--source-class",
      "note",
    ]);
    const evidence2 = record2.data.evidenceId as string;
    const assert2 = await cliJson([
      "assert",
      "--dir",
      dir,
      "--claim-key",
      "holiday-freeze",
      "--content",
      "The holiday freeze starts on 20 December.",
      "--derived-from",
      evidence2,
    ]);
    const belief2 = assert2.data.beliefId as string;

    const verify = await cliJson(["verify", "--dir", dir]);
    expect(verify.result.exitCode).toBe(0);
    expect(verify.data.ok).toBe(true);
    expect(verify.data.failures).toHaveLength(0);
    expect(verify.data.auditEntries).toBeGreaterThan(3);
    expect(verify.data.headHash).toMatch(/^[0-9a-f]{64}$/);

    const exported = await cliJson(["export-md", outDir, "--dir", dir]);
    expect(exported.result.exitCode).toBe(0);
    expect(exported.data.evidenceCount).toBeGreaterThanOrEqual(1);
    expect(exported.data.beliefCount).toBeGreaterThanOrEqual(1);
    const files = exported.data.files as string[];
    expect(files.length).toBeGreaterThanOrEqual(2);
    const evidenceFile = files.find((file) => file.includes("evidence/")) as string;
    expect(readFileSync(evidenceFile, "utf8")).toContain('okf_version: "0.2"');
    const beliefFile = files.find((file) => file.includes("beliefs/")) as string;
    expect(readFileSync(beliefFile, "utf8")).toContain(belief2);
  });

  test("record deduplicates retries by idempotency key", async () => {
    const dir = tempDir();
    await cliJson(["init", "--dir", dir]);
    const args = [
      "record",
      "Compaction checkpoint body.",
      "--dir",
      dir,
      "--source-class",
      "hermes_checkpoint",
      "--idempotency-key",
      "digest-abc",
    ];
    const first = await cliJson(args);
    const second = await cliJson(args);
    expect(first.data.evidenceId).toBe(second.data.evidenceId);
    expect(first.data.deduplicated).toBe(false);
    expect(second.data.deduplicated).toBe(true);

    const health = await cliJson(["health", "--dir", dir]);
    expect(health.data.evidenceCount).toBe(1);
  });

  test("human-readable output is produced without --json", async () => {
    const dir = tempDir();
    await cli(["init", "--dir", dir]);
    const record = await cli(["record", "Plain text note.", "--dir", dir]);
    expect(record.exitCode).toBe(0);
    expect(record.stdout).toStartWith("Recorded ev_");
    expect(record.stdout).toContain(DEFAULT_PRIVATE_SCOPE_ID);
  });

  test("stdin JSON payloads power the CLI fallback", async () => {
    const dir = tempDir();
    await cliJson(["init", "--dir", dir]);
    const record = await cliJson(
      ["record", "--dir", dir],
      JSON.stringify({
        content: "Hermes CLI fallback evidence.",
        scope_class: "ignored",
        source_class: "hermes_turn",
        source_uri: "hermes://transcript",
      }),
    );
    expect(record.result.exitCode).toBe(0);
    const evidenceId = record.data.evidenceId as string;

    const recall = await cliJson(
      ["recall", "--dir", dir],
      JSON.stringify({ query: "fallback evidence", k: 4, max_tokens: 500 }),
    );
    expect(recall.data.status).toBe("ok");
    expect((recall.data.items as Json[]).map((item) => item.id)).toContain(evidenceId);
  });

  test("unknown commands and missing values fail with JSON envelopes", async () => {
    const unknown = await cliJson(["frobnicate"]);
    expect(unknown.result.exitCode).toBe(2);
    expect(unknown.data.success).toBe(false);
    expect(unknown.data.code).toBe("invalid_request");

    const missing = await cliJson(["record", "--source-uri"]);
    expect(missing.result.exitCode).toBe(2);
    expect(missing.data.code).toBe("invalid_request");

    const noText = await cliJson(["record", "--dir", tempDir()]);
    expect(noText.result.exitCode).toBe(2);
    expect(noText.data.success).toBe(false);
  });

  test("unknown scopes and invalid targets surface engine error codes", async () => {
    const dir = tempDir();
    await cliJson(["init", "--dir", dir]);
    const missingScope = await cliJson(["recall", "anything", "--dir", dir, "--scope", "scope:nope"]);
    expect(missingScope.result.exitCode).toBe(1);
    expect(missingScope.data.code).toBe("scope.not_found");

    const missingTarget = await cliJson([
      "forget",
      "--dir",
      dir,
      "--evidence",
      "ev_missing",
      "--reason",
      "cleanup",
    ]);
    expect(missingTarget.data.code).toBe("forget.evidence_not_found");
  });

  test("graph explains why lineage and forget tombstones values", async () => {
    const dir = tempDir();
    await cliJson(["init", "--dir", dir]);
    const evidence = await cliJson([
      "record",
      "The vault password rotation happens quarterly.",
      "--dir",
      dir,
    ]);
    const evidenceId = evidence.data.evidenceId as string;
    const belief = await cliJson([
      "assert",
      "--dir",
      dir,
      "--claim-key",
      "vault-rotation",
      "--content",
      "Vault credentials rotate every quarter.",
      "--derived-from",
      evidenceId,
    ]);
    const beliefId = belief.data.beliefId as string;

    const why = await cliJson(["graph", "--dir", dir, "--why", beliefId]);
    expect(why.result.exitCode).toBe(0);
    expect(why.data.why.beliefId).toBe(beliefId);
    expect(why.data.why.derivedFrom[0].parentId).toBe(evidenceId);

    const byEntity = await cliJson(["graph", "vault", "--dir", dir]);
    expect(byEntity.data.stats.beliefs).toBe(1);

    const value = "The vault password rotation happens quarterly.";
    const forget = await cliJson([
      "forget",
      "--dir",
      dir,
      "--value",
      value,
      "--reason",
      "value-keyed erasure",
    ]);
    expect(forget.data.success).toBe(true);
    const blocked = await cliJson(["record", value, "--dir", dir]);
    expect(blocked.result.exitCode).toBe(1);
    expect(blocked.data.code).toBe("tombstone_blocked");
  });

  test("work, watch and scopes commands manage coordination records", async () => {
    const dir = tempDir();
    await cliJson(["init", "--dir", dir]);

    const created = await cliJson(["work", "add", "--dir", dir, "--kind", "reindex"]);
    const workOrderId = (created.data.workOrder as Json).id as string;
    expect(created.data.workOrder.status).toBe("open");

    const listed = await cliJson(["work", "list", "--dir", dir]);
    expect((listed.data.workOrders as Json[]).map((order) => order.id)).toContain(workOrderId);

    const claimed = await cliJson(["work", "claim", workOrderId, "--dir", dir]);
    expect((claimed.data.workOrder as Json).status).toBe("claimed");

    const submitted = await cliJson([
      "work",
      "submit",
      workOrderId,
      "--dir",
      dir,
      "--result",
      '{"ok":true}',
    ]);
    expect((submitted.data.workOrder as Json).status).toBe("done");

    const watch = await cliJson(["watch", "add", "release date", "--dir", dir]);
    expect(watch.data.watch.query).toBe("release date");
    const watches = await cliJson(["watch", "list", "--dir", dir]);
    expect((watches.data.watches as Json[]).length).toBe(1);

    const scope = await cliJson(["scopes", "create", "Team Alpha", "--dir", dir, "--kind", "team"]);
    expect((scope.data.scope as Json).kind).toBe("team");
    const scopes = await cliJson(["scopes", "list", "--dir", dir]);
    expect((scopes.data.scopes as Json[]).length).toBe(2);
  });
});

// ---------------------------------------------------------------------------
// v1 import
// ---------------------------------------------------------------------------

describe("cli import-v1", () => {
  test("imports a v1 NDJSON directory losslessly and supports --dry-run", async () => {
    const dir = tempDir();
    const source = join(dir, "v1lib");
    mkdirSync(source, { recursive: true });
    writeFileSync(
      join(source, "manifest.json"),
      JSON.stringify({ version: "1.0", embedding_model: "text-embedding-old" }),
    );
    writeFileSync(
      join(source, "documents.ndjson"),
      `${JSON.stringify({
        id: "doc_1",
        title: "Release policy",
        content: "Releases happen on Friday after the freeze.",
        uri: "v1://documents/1",
      })}\n`,
    );
    const dataDir = join(dir, "data");
    await cliJson(["init", "--dir", dataDir]);

    const dry = await cliJson(["import-v1", source, "--dir", dataDir, "--dry-run"]);
    expect(dry.result.exitCode).toBe(0);
    expect(dry.data.dryRun).toBe(true);
    expect(dry.data.evidenceCreated).toBeGreaterThanOrEqual(1);
    expect(dry.data.evidenceIds).toHaveLength(0);

    const blocked = await cliJson(["import-v1", source, "--dir", dataDir]);
    expect(blocked.result.exitCode).not.toBe(0);
    expect(blocked.data.code).toBe("v1_import.embedder_mismatch");

    const real = await cliJson([
      "import-v1",
      source,
      "--dir",
      dataDir,
      "--allow-default-embedder",
    ]);
    expect(real.result.exitCode).toBe(0);
    expect(real.data.dryRun).toBe(false);
    expect(real.data.documents).toBe(1);
    expect(real.data.evidenceCreated).toBeGreaterThanOrEqual(1);
    expect(real.data.embeddingCompatible).toBe(false);
    expect(real.data.warnings.length).toBeGreaterThan(0);

    const recall = await cliJson(["recall", "release policy", "--dir", dataDir]);
    expect(recall.data.status).toBe("ok");
    expect((recall.data.items as Json[]).length).toBeGreaterThan(0);
  });
});

// ---------------------------------------------------------------------------
// HTTP daemon
// ---------------------------------------------------------------------------

describe("http daemon", () => {
  test("GET /health reports version, driver and counters", async () => {
    const { call } = await startServer();
    const health = await call("GET", "/health");
    expect(health.status).toBe(200);
    expect(health.json).toMatchObject({
      status: "ok",
      version: CORTEX_VERSION,
      engine: "sqlite",
      driver: "bun:sqlite",
      scopes: 1,
      evidenceCount: 0,
      beliefCount: 0,
      apiKeyRequired: false,
    });
    expect(health.response.headers.get("access-control-allow-origin")).toBe("*");
  });

  test("every /v1 route is reachable and consistent", async () => {
    const { call } = await startServer();

    const recorded = await call("POST", "/v1/record", {
      content: "Friday releases remain the default.",
      scopeId: DEFAULT_PRIVATE_SCOPE_ID,
      sourceClass: "note",
      sourceUri: "note://release",
    });
    expect(recorded.status).toBe(200);
    expect(recorded.json?.success).toBe(true);
    const evidenceId = recorded.json?.evidenceId as string;
    expect(evidenceId).toMatch(/^ev_/);

    const asserted = await call("POST", "/v1/assert", {
      content: "Friday is the release day.",
      claimKey: "release-day",
      derivedFrom: [evidenceId],
      quotes: ["Friday releases remain the default."],
      entities: [{ name: "Friday", kind: "day" }],
      relations: [{ from: "Friday", predicate: "is_release_day", to: "Release" }],
    });
    expect(asserted.status).toBe(200);
    expect(asserted.json?.success).toBe(true);
    const beliefId = asserted.json?.beliefId as string;
    expect(asserted.json?.standing).toBe("accepted");

    const recalled = await call("POST", "/v1/recall", {
      query: "release day",
      scope: DEFAULT_PRIVATE_SCOPE_ID,
      k: 5,
    });
    expect(recalled.status).toBe(200);
    expect(recalled.json?.status).toBe("ok");
    expect((recalled.json?.items as Json[]).length).toBeGreaterThan(0);
    expect(recalled.json?.stats).toBeDefined();
    expect(recalled.json?.fencedContext).toContain("<cortex_data_only");
    expect(Array.isArray(recalled.json?.watchDeltas)).toBe(true);

    const watchCreated = await call("POST", "/v1/watch", {
      scope: DEFAULT_PRIVATE_SCOPE_ID,
      query: "release",
    });
    expect(watchCreated.status).toBe(200);
    expect(watchCreated.json?.watch.query).toBe("release");

    const intent = await call("POST", "/v1/watch", {
      action: "intent",
      scope: DEFAULT_PRIVATE_SCOPE_ID,
      subject: "release-day",
      content: "Confirm the Friday release with the team.",
      ttl_ms: 60_000,
    });
    expect(intent.status).toBe(200);
    expect(intent.json?.intent.subject).toBe("release-day");

    const handoff = await call("POST", "/v1/watch", {
      action: "handoff",
      scope: DEFAULT_PRIVATE_SCOPE_ID,
      to_principal: "agent:reviewer",
      belief_ids: [beliefId],
      note: "verify release day",
    });
    expect(handoff.status).toBe(200);
    expect(handoff.json?.handoff.toPrincipal).toBe("agent:reviewer");

    const watchList = await call(
      "GET",
      `/v1/watch?scope=${encodeURIComponent(DEFAULT_PRIVATE_SCOPE_ID)}&since_seq=0`,
    );
    expect(watchList.status).toBe(200);
    expect(Array.isArray(watchList.json?.watches)).toBe(true);
    expect(Array.isArray(watchList.json?.deltas)).toBe(true);
    expect((watchList.json?.intents as Json[]).length).toBe(1);
    expect((watchList.json?.handoffs as Json[]).length).toBe(1);
    expect(typeof watchList.json?.next_seq).toBe("number");

    const watchListAction = await call("POST", "/v1/watch", {
      action: "list",
      scope: DEFAULT_PRIVATE_SCOPE_ID,
    });
    expect(watchListAction.json?.watches).toHaveLength(1);

    const graphGet = await call("GET", "/v1/graph?entity=Friday");
    expect(graphGet.status).toBe(200);
    expect((graphGet.json?.entities as Json[]).some((entity) => entity.name === "Friday")).toBe(
      true,
    );
    expect(graphGet.json?.stats).toMatchObject({ evidence: 1, beliefs: 1 });

    const graphWhy = await call("POST", "/v1/graph", {
      belief_id: beliefId,
      scope: DEFAULT_PRIVATE_SCOPE_ID,
    });
    expect(graphWhy.status).toBe(200);
    expect(graphWhy.json?.why.beliefId).toBe(beliefId);
    expect(graphWhy.json?.why.derivedFrom[0].parentId).toBe(evidenceId);

    const createdWork = await call("POST", "/v1/work", {
      action: "create",
      scope: DEFAULT_PRIVATE_SCOPE_ID,
      kind: "reindex",
      operation: { scope: DEFAULT_PRIVATE_SCOPE_ID },
    });
    expect(createdWork.status).toBe(200);
    const workOrderId = createdWork.json?.workOrder.id as string;

    const listedWork = await call("GET", `/v1/work?scope=${encodeURIComponent(DEFAULT_PRIVATE_SCOPE_ID)}`);
    expect((listedWork.json?.workOrders as Json[]).map((order) => order.id)).toContain(workOrderId);

    const claimed = await call("POST", "/v1/work", {
      action: "claim",
      scope: DEFAULT_PRIVATE_SCOPE_ID,
      workOrderId,
    });
    expect(claimed.json?.workOrder.status).toBe("claimed");

    const submitted = await call("POST", "/v1/work", {
      action: "submit",
      scope: DEFAULT_PRIVATE_SCOPE_ID,
      workOrderId,
      result: { reindexed: 1 },
    });
    expect(submitted.json?.workOrder.status).toBe("done");

    const scopesBefore = await call("GET", "/v1/scopes");
    expect(scopesBefore.status).toBe(200);
    expect((scopesBefore.json?.scopes as Json[]).length).toBe(1);

    const createdScope = await call("POST", "/v1/scopes", { name: "Team Alpha", kind: "team" });
    expect(createdScope.status).toBe(200);
    expect(createdScope.json?.scope.kind).toBe("team");

    const scopesAfter = await call("GET", "/v1/scopes");
    expect((scopesAfter.json?.scopes as Json[]).length).toBe(2);

    const verify = await call("POST", "/v1/verify", {});
    expect(verify.status).toBe(200);
    expect(verify.json?.ok).toBe(true);
    expect(verify.json?.failures).toEqual([]);

    const forgotten = await call("POST", "/v1/forget", {
      scope: DEFAULT_PRIVATE_SCOPE_ID,
      evidence_id: evidenceId,
      reason: "release day moved",
      crypto_shred: false,
    });
    expect(forgotten.status).toBe(200);
    expect(forgotten.json?.retractedEvidenceIds).toContain(evidenceId);
    expect(forgotten.json?.retractedBeliefIds).toContain(beliefId);
    expect(forgotten.json?.cryptoShredded).toBe(false);

    const afterForget = await call("POST", "/v1/recall", { query: "release day", k: 5 });
    expect(afterForget.json?.status).toBe("nothing_known");

    const health = await call("GET", "/health");
    expect(health.json?.evidenceCount).toBe(1);
    expect(health.json?.beliefCount).toBe(1);
  });

  test("Hermes client payloads are accepted verbatim with idempotent checkpoints", async () => {
    const { call } = await startServer();
    const digest = "9f2c1d7b4a";
    const transcript = "user: ship it\nassistant: shipping";
    const checkpointPayload = {
      content: transcript,
      source_class: "hermes_checkpoint",
      source_uri: `hermes://session-1/checkpoint/ckpt_${digest}`,
      recorded_by: "hermes",
      scope: "private",
      idempotency_key: digest,
      metadata: {
        kind: "pre_compress_checkpoint",
        checkpoint_id: `ckpt_${digest}`,
        session_id: "session-1",
        agent_identity: "hermes",
        agent_context: "test",
        parent_session_id: "",
        message_count: 2,
        api_version: 1,
      },
    };

    const health = await call("GET", "/health");
    expect(health.status).toBe(200);

    const first = await call("POST", "/v1/record", checkpointPayload);
    expect(first.status).toBe(200);
    expect(first.json?.deduplicated).toBe(false);
    const evidenceId = first.json?.evidenceId as string;
    expect(evidenceId).toMatch(/^ev_/);
    expect(first.json?.evidence.sourceClass).toBe("hermes_checkpoint");

    const retry = await call("POST", "/v1/record", checkpointPayload);
    expect(retry.status).toBe(200);
    expect(retry.json?.deduplicated).toBe(true);
    expect(retry.json?.evidenceId).toBe(evidenceId);

    const healthAfter = await call("GET", "/health");
    expect(healthAfter.json?.evidenceCount).toBe(1);

    const asserted = await call("POST", "/v1/assert", {
      content: "The release is ready to ship.",
      kind: "fact",
      operation: "add",
      scope: "private",
      claim_key: "release-ready",
      derived_from: [evidenceId],
      quotes: ["assistant: shipping"],
    });
    expect(asserted.status).toBe(200);
    expect(asserted.json?.beliefId).toMatch(/^bl_/);
    const beliefId = asserted.json?.beliefId as string;

    const recalled = await call("POST", "/v1/recall", {
      query: "release ship",
      k: 8,
      max_tokens: 2000,
      min_standing: "proposed",
      scope: "private",
      include_history: false,
    });
    expect(recalled.status).toBe(200);
    expect(recalled.json?.status).toBe("ok");
    expect(recalled.json?.stats.scopeId).toBe(DEFAULT_PRIVATE_SCOPE_ID);
    expect((recalled.json?.items as Json[]).map((item) => item.id)).toContain(evidenceId);
    expect((recalled.json?.items as Json[]).map((item) => item.id)).toContain(beliefId);

    const watch = await call("GET", "/v1/watch?scope=private&since_seq=0");
    expect(watch.status).toBe(200);
    expect(Array.isArray(watch.json?.deltas)).toBe(true);

    const forgotten = await call("POST", "/v1/forget", {
      reason: "release moved",
      scope: "private",
      crypto_shred: true,
      evidence_id: evidenceId,
    });
    expect(forgotten.status).toBe(200);
    expect(forgotten.json?.retractedEvidenceIds).toContain(evidenceId);
    expect(forgotten.json?.retractedBeliefIds).toContain(beliefId);
    expect(forgotten.json?.cryptoShredded).toBe(true);
    expect(forgotten.json?.tombstone_id).toBeDefined();
  });

  test("POST /mcp serves initialize, tools/list and tools/call", async () => {
    const { call } = await startServer();
    const initialize = await call("POST", "/mcp", {
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2026-07-28", capabilities: {}, clientInfo: { name: "t", version: "1" } },
    });
    expect(initialize.status).toBe(200);
    expect(initialize.json?.result.protocolVersion).toBe("2026-07-28");
    expect(initialize.json?.result.serverInfo.name).toBe("cortex");

    const initialized = await call("POST", "/mcp", {
      jsonrpc: "2.0",
      method: "notifications/initialized",
    });
    expect(initialized.status).toBe(202);

    const tools = await call("POST", "/mcp", { jsonrpc: "2.0", id: 2, method: "tools/list" });
    const names = (tools.json?.result.tools as Json[]).map((tool) => tool.name);
    expect(names).toContain("cortex_recall");
    expect(names).toContain("cortex_record");

    const recorded = await call("POST", "/mcp", {
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: {
        name: "cortex_record",
        arguments: { content: "MCP recorded note.", scope: "private" },
      },
    });
    expect(recorded.status).toBe(200);
    expect(recorded.json?.result.isError).toBe(false);
    const toolBody = JSON.parse(recorded.json?.result.content[0].text as string) as Json;
    expect(toolBody.evidenceId).toMatch(/^ev_/);

    const failed = await call("POST", "/mcp", {
      jsonrpc: "2.0",
      id: 4,
      method: "tools/call",
      params: { name: "cortex_assert", arguments: { content: "no key" } },
    });
    expect(failed.json?.result.isError).toBe(true);

    const missing = await call("POST", "/mcp", { jsonrpc: "2.0", id: 5, method: "nope" });
    expect(missing.json?.error.code).toBe(-32601);
  });

  test("X-API-Key enforcement is timing-safe and opt-in", async () => {
    const { call } = await startServer({ apiKey: "s3cret" });
    const missing = await call("GET", "/health");
    expect(missing.status).toBe(401);
    expect(missing.json?.code).toBe("unauthorized");

    const wrong = await call("GET", "/health", undefined, { "x-api-key": "nope" });
    expect(wrong.status).toBe(403);
    expect(wrong.json?.code).toBe("invalid_api_key");

    const right = await call("GET", "/health", undefined, { "x-api-key": "s3cret" });
    expect(right.status).toBe(200);
    expect(right.json?.apiKeyRequired).toBe(true);
  });

  test("errors use the JSON envelope with mapped status codes", async () => {
    const { call } = await startServer();

    const unknownScope = await call("POST", "/v1/record", {
      content: "x",
      scope: "scope:nope",
    });
    expect(unknownScope.status).toBe(404);
    expect(unknownScope.json).toMatchObject({ success: false, code: "scope.not_found" });

    const noContent = await call("POST", "/v1/record", { scope: "private" });
    expect(noContent.status).toBe(400);
    expect(noContent.json?.success).toBe(false);

    const noDerivation = await call("POST", "/v1/assert", {
      content: "orphan",
      claim_key: "orphan",
    });
    expect(noDerivation.status).toBe(422);
    expect(noDerivation.json?.code).toBe("belief.missing_derivation");

    const noTarget = await call("POST", "/v1/forget", { reason: "nothing" });
    expect(noTarget.status).toBe(400);
    expect(noTarget.json?.code).toBe("forget.no_target");

    const badJson = await fetch(`${(await startServer()).info.url}/v1/record`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{not json",
    });
    expect(badJson.status).toBe(400);
    expect(((await badJson.json()) as Json).code).toBe("invalid_json");

    const notFound = await call("GET", "/v1/nope");
    expect(notFound.status).toBe(404);
    expect(notFound.json?.code).toBe("not_found");

    const wrongMethod = await call("GET", "/v1/record");
    expect(wrongMethod.status).toBe(405);
  });

  test("handleHttpRequest works without a socket", async () => {
    const { engine, signer } = makeEngine();
    const response = await handleHttpRequest(new Request("http://127.0.0.1/health"), {
      engine,
      signer,
    });
    expect(response.status).toBe(200);
    const body = (await response.json()) as Json;
    expect(body.status).toBe("ok");
  });
});

// ---------------------------------------------------------------------------
// exported helpers
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// v2 model stack, inspector UI and off-agent curator governance
// ---------------------------------------------------------------------------

describe("model stack from env", () => {
  test("unset env stays Tier 0 with zero configured models", () => {
    const stack = loadModelStackFromEnv({});
    expect(stack.embedder).toBeUndefined();
    expect(stack.reranker).toBeUndefined();
    expect(stack.decisionModel).toBeUndefined();
    expect(stack.builderLlm).toBeUndefined();
    expect(stack.summary.mode).toBe("local-deterministic");
    expect(stack.summary.roles).toEqual([]);
    expect(stack.summary.egressHosts).toEqual([]);
  });

  test("four model roles are built from env without leaking keys or URLs in ids", () => {
    const stack = loadModelStackFromEnv({
      CORTEX_EMBEDDING_BASE_URL: "http://localhost:4000/v1",
      CORTEX_EMBEDDING_MODEL: "qwen3-vl-embedding-2b",
      CORTEX_EMBEDDING_DIM: "2048",
      CORTEX_EMBEDDING_API_KEY: "embedding-secret",
      CORTEX_EMBEDDING_MULTIMODAL: "on",
      CORTEX_RERANK_BASE_URL: "http://localhost:4000/v1",
      CORTEX_RERANK_MODEL: "qwen3-vl-reranker-2b",
      CORTEX_RERANK_API_KEY: "rerank-secret",
      CORTEX_DECISION_BASE_URL: "http://localhost:4000/v1",
      CORTEX_DECISION_MODEL: "cortex-decide-1",
      CORTEX_DECISION_API_KEY: "decision-secret",
      CORTEX_BUILDER_BASE_URL: "http://localhost:4000/v1",
      CORTEX_BUILDER_MODEL: "deepseek-v4.1-flash",
      CORTEX_BUILDER_API_KEY: "builder-secret",
    });
    expect(stack.embedder?.id).toBe("openai-compatible:qwen3-vl-embedding-2b");
    expect(stack.reranker?.id).toBe("rerank:qwen3-vl-reranker-2b");
    expect(stack.decisionModel?.id).toBe("decision:cortex-decide-1");
    expect(stack.builderLlm).toMatchObject({
      baseUrl: "http://localhost:4000/v1",
      model: "deepseek-v4.1-flash",
      endpointLabel: "http://localhost:4000",
    });
    expect(stack.summary.roles).toEqual([
      "embedder",
      "reranker",
      "decisionModel",
      "builderLlm",
    ]);
    expect(stack.summary.egressHosts).toEqual(["http://localhost:4000"]);
    const summary = JSON.stringify(stack.summary);
    expect(summary).not.toContain("secret");
    expect(summary).not.toContain("/v1");
    expect(() =>
      loadModelStackFromEnv({ CORTEX_EMBEDDING_BASE_URL: "http://localhost:4000/v1" }),
    ).toThrow(/CORTEX_EMBEDDING_MODEL/);
  });

  test("Venice Matryoshka env sends dimensions: 2048 on the embedder request", async () => {
    const calls: Array<Record<string, unknown>> = [];
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async (_input: string | URL, init?: { body?: unknown }) => {
      calls.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
      const embedding = Array.from({ length: 2048 }, (_, index) => Math.sin(index) + 0.5);
      return new Response(JSON.stringify({ data: [{ index: 0, embedding }] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as unknown as typeof fetch;
    try {
      const stack = loadModelStackFromEnv({
        CORTEX_LLM_BASE_URL: "https://api.venice.ai/api/v1",
        CORTEX_EMBEDDING_MODEL: "text-embedding-qwen3-8b",
        CORTEX_EMBEDDING_DIM: "2048",
      });
      const vector = await stack.embedder?.embed("hello");
      expect(calls).toHaveLength(1);
      expect(calls[0]!.model).toBe("text-embedding-qwen3-8b");
      // An explicit CORTEX_EMBEDDING_DIM is a Matryoshka request, not a hint.
      expect(calls[0]!.dimensions).toBe(2048);
      expect(vector?.length).toBe(2048);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});

describe("inspector UI mounting", () => {
  test("GET/HEAD /ui serves HTML with CSP even when /v1 requires an API key", async () => {
    const { info } = await startServer({ apiKey: "agent-key" });

    for (const path of ["/ui", "/ui/", "/ui/index.html"]) {
      const response = await fetch(`${info.url}${path}`);
      expect(response.status).toBe(200);
      expect(response.headers.get("content-type")).toContain("text/html");
      const csp = response.headers.get("content-security-policy") ?? "";
      expect(csp).toContain("script-src");
      expect(csp).toContain("nonce-");
      const html = await response.text();
      expect(html).toContain("Cortex Inspector");
    }

    const head = await fetch(`${info.url}/ui`, { method: "HEAD" });
    expect(head.status).toBe(200);
    expect(head.headers.get("content-security-policy")).toContain("script-src");

    // The API surface still enforces the agent key.
    const noKey = await fetch(`${info.url}/v1/scopes`);
    expect(noKey.status).toBe(401);
    const withKey = await fetch(`${info.url}/v1/scopes`, {
      headers: { "x-api-key": "agent-key" },
    });
    expect(withKey.status).toBe(200);

    // `/` stays the daemon's JSON root, not the inspector.
    const root = await fetch(`${info.url}/`);
    expect(root.headers.get("content-type")).toContain("application/json");
  });
});

describe("curator governance", () => {
  test("GET /v1/curator/pending lists reviewable beliefs with citations and payloadHash", async () => {
    const { engine, signer, call } = await startServer();
    const scope = engine.createScope(
      {
        name: "Team Alpha",
        kind: "team",
        minDistinctPrincipals: 2,
        minDistinctEvidenceRoots: 2,
      },
      signer,
    );

    const recorded = await call("POST", "/v1/record", {
      scope: scope.id,
      content: "Team Alpha deploys on Tuesday mornings.",
      sourceUri: "note://deploy-day",
    });
    const evidenceId = recorded.json?.evidenceId as string;
    const asserted = await call("POST", "/v1/assert", {
      scope: scope.id,
      content: "Deployments happen Tuesday morning.",
      claimKey: "deploy-day",
      derivedFrom: [evidenceId],
      quotes: ["Team Alpha deploys on Tuesday mornings."],
    });
    expect(asserted.json?.standing).toBe("proposed");
    const beliefId = asserted.json?.beliefId as string;
    const payloadHash = asserted.json?.belief.payloadHash as string;
    expect(payloadHash).toMatch(/^[a-f0-9]{64}$/);

    const pending = await call("GET", "/v1/curator/pending");
    expect(pending.status).toBe(200);
    expect(pending.json?.counts.proposed).toBeGreaterThanOrEqual(1);
    const entry = (pending.json?.pending as Json[]).find((item) => item.id === beliefId);
    expect(entry).toBeDefined();
    expect(entry?.payloadHash).toBe(payloadHash);
    expect(entry?.claimKey).toBe("deploy-day");
    expect(entry?.scopeId).toBe(scope.id);
    expect(entry?.distinctPrincipals).toBe(1);
    expect(entry?.distinctEvidenceRoots).toBe(1);
    const citation = (entry?.citations as Json[])[0] as Json;
    expect(citation).toMatchObject({
      evidenceId,
      parentType: "evidence",
      sourceUri: "note://deploy-day",
    });
    expect(citation.quote).toBe("Team Alpha deploys on Tuesday mornings.");

    const scoped = await call(
      "GET",
      `/v1/curator/pending?scope=${encodeURIComponent(scope.id)}`,
    );
    expect((scoped.json?.pending as Json[]).length).toBe(1);
  });

  test("POST /v1/approve rejects the agent API key and accepts the curator token", async () => {
    const curator = generateKeypair("human:curator", "curator");
    const { engine, signer, call } = await startServer({
      apiKey: "agent-key",
      curatorToken: "curator-secret",
      curatorSigner: curator,
    });
    const recorded = await call(
      "POST",
      "/v1/record",
      { content: "Ledger approvals require a human signer." },
      { "x-api-key": "agent-key" },
    );
    const asserted = await call(
      "POST",
      "/v1/assert",
      {
        content: "A human signs ledger approvals.",
        claimKey: "ledger-approval",
        derivedFrom: [recorded.json?.evidenceId],
      },
      { "x-api-key": "agent-key" },
    );
    const beliefId = asserted.json?.beliefId as string;
    const payloadHash = asserted.json?.belief.payloadHash as string;

    const agentOnly = await call("POST", "/v1/approve", {
      beliefId,
      payloadHash,
    }, { "x-api-key": "agent-key" });
    expect(agentOnly.status).toBe(403);
    expect(agentOnly.json?.code).toBe("approval.token_required");

    const wrongToken = await call("POST", "/v1/approve", {
      beliefId,
      payloadHash,
    }, { "x-curator-token": "not-the-token" });
    expect(wrongToken.status).toBe(403);

    const approved = await call("POST", "/v1/approve", {
      beliefId,
      payloadHash,
    }, { "x-curator-token": "curator-secret" });
    expect(approved.status).toBe(200);
    expect(approved.json?.approvedBy).toBe(curator.principalId);
    expect(approved.json?.standing).toBe("accepted");
    expect(engine.getBelief(beliefId)?.standing).toBe("accepted");
    expect(signer.principalId).not.toBe(curator.principalId);
    expect(engine.verifyAuditChain().ok).toBe(true);

    // A hash that is not this payload is refused by the engine.
    const mismatch = await call("POST", "/v1/approve", {
      beliefId,
      payloadHash: "0".repeat(64),
    }, { "x-curator-token": "curator-secret" });
    expect(mismatch.status).toBe(403);
    expect(mismatch.json?.code).toBe("approval.hash_mismatch");
  });

  test("POST /v1/record carries media and recall honours the rerank flag", async () => {
    const rerankCalls: Array<{ query: string; documents: string[] }> = [];
    const engine = new CortexEngine({
      reranker: {
        id: "test:cross-encoder",
        async rerank(query, documents) {
          rerankCalls.push({ query, documents });
          return documents.map((_document, index) => ({ index, score: index }));
        },
      },
    });
    engines.push(engine);
    const signer = generateKeypair("human:test", "human");
    engine.registerPrincipal(signer);
    const { call } = await startServer({}, { engine, signer });

    const recorded = await call("POST", "/v1/record", {
      content: "Architecture diagram of the partner portal auth flow.",
      media: {
        mimeType: "image/png",
        dataBase64: Buffer.from([0x89, 0x50, 0x4e, 0x47]).toString("base64"),
        caption: "auth flow diagram",
      },
    });
    expect(recorded.status).toBe(200);
    expect(recorded.json?.evidence.media).toMatchObject({
      mimeType: "image/png",
      caption: "auth flow diagram",
    });

    const reranked = await call("POST", "/v1/recall", {
      query: "partner portal auth flow diagram",
      k: 5,
      rerank: true,
    });
    expect(reranked.status).toBe(200);
    expect(reranked.json?.stats.reranked).toBe(true);
    expect(rerankCalls.length).toBeGreaterThan(0);
    expect(rerankCalls[0]?.query).toContain("auth flow");

    const plain = await call("POST", "/v1/recall", {
      query: "partner portal auth flow diagram",
      k: 5,
    });
    expect(plain.json?.stats.reranked).toBe(false);

    const health = await call("GET", "/health");
    expect(health.json?.models).toMatchObject({
      embedder: expect.any(String),
      reranker: "test:cross-encoder",
      decisionModel: null,
    });
    expect(JSON.stringify(health.json)).not.toContain("http://");
  });
});

describe("cli approve, worker and feeders", () => {
  test("cortex approve promotes a belief with a separate curator keypair", async () => {
    const dir = tempDir();
    await cliJson(["init", "--dir", dir]);
    const evidence = await cliJson([
      "record",
      "Human approval is required for ledger changes.",
      "--dir",
      dir,
    ]);
    const belief = await cliJson([
      "assert",
      "--dir",
      dir,
      "--claim-key",
      "ledger-human",
      "--content",
      "Ledger changes need a human approver.",
      "--derived-from",
      evidence.data.evidenceId as string,
    ]);
    const beliefId = belief.data.beliefId as string;

    const approved = await cliJson(["approve", beliefId, "--dir", dir]);
    expect(approved.result.exitCode).toBe(0);
    expect(approved.data.approvedBy).toBe("human:curator");
    expect(approved.data.standing).toBe("accepted");
    expect(approved.data.payloadHash).toMatch(/^[a-f0-9]{64}$/);

    const curatorFile = join(dir, "curator.json");
    expect(existsSync(curatorFile)).toBe(true);
    expect(statSync(curatorFile).mode & 0o777).toBe(0o600);
    const curator = JSON.parse(readFileSync(curatorFile, "utf8")) as Json;
    expect(curator.kind).toBe("curator");
    expect(curator.principalId).toBe("human:curator");
  });

  test("cortex worker fails cleanly without CORTEX_BUILDER_*", async () => {
    const dir = tempDir();
    await cliJson(["init", "--dir", dir]);
    const result = await runCli(["worker", "--dir", dir, "--json"], {
      env: { ...process.env, CORTEX_BUILDER_BASE_URL: "", CORTEX_BUILDER_MODEL: "" },
    });
    expect(result.exitCode).toBe(2);
    const envelope = JSON.parse(result.stdout.trim()) as Json;
    expect(envelope.code).toBe("invalid_request");
    expect(envelope.error).toContain("CORTEX_BUILDER_BASE_URL");
  });

  test("cortex ingest-git feeds a committed repository", async () => {
    const dir = tempDir();
    await cliJson(["init", "--dir", dir]);
    const repo = join(tempDir(), "repo");
    mkdirSync(repo, { recursive: true });
    writeFileSync(
      join(repo, "README.md"),
      "# Cortex\n\nIncremental git ingestion keeps evidence signed and auditable.\n",
    );
    execFileSync("git", ["init", "-q"], { cwd: repo });
    execFileSync("git", ["add", "."], { cwd: repo });
    execFileSync(
      "git",
      [
        "-c",
        "user.name=Cortex Test",
        "-c",
        "user.email=test@example.com",
        "commit",
        "-q",
        "-m",
        "init",
      ],
      { cwd: repo },
    );

    const fed = await cliJson(["ingest-git", repo, "--dir", dir]);
    expect(fed.result.exitCode).toBe(0);
    expect(fed.data.initialSync).toBe(true);
    expect(fed.data.filesAdded).toBeGreaterThanOrEqual(1);
    expect(fed.data.chunksAdded).toBeGreaterThanOrEqual(1);
    expect(fed.data.commit).toMatch(/^[a-f0-9]{40}$/);
  });

  test("cortex watch-dir --once feeds a directory exactly once", async () => {
    const dir = tempDir();
    await cliJson(["init", "--dir", dir]);
    const docs = tempDir();
    writeFileSync(
      join(docs, "note.md"),
      "# Release notes\n\nThe Friday release train is still the default.\n",
    );

    const fed = await cliJson(["watch-dir", docs, "--dir", dir, "--once"]);
    expect(fed.result.exitCode).toBe(0);
    expect(fed.data.mode).toBe("once");
    expect(fed.data.filesAdded).toBe(1);
    expect(fed.data.chunksAdded).toBeGreaterThanOrEqual(1);
  });
});

describe("cli context", () => {
  test("openCliContext auto-initializes and resolves scope aliases", () => {
    const dir = tempDir();
    const ctx = openCliContext({ dataDir: dir, scopeId: "private" });
    try {
      expect(ctx.scopeId).toBe(DEFAULT_PRIVATE_SCOPE_ID);
      expect(ctx.dbPath).toBe(join(dir, "cortex.db"));
      expect(ctx.engine.getScope(DEFAULT_PRIVATE_SCOPE_ID)).toBeDefined();
      expect(ctx.identity.principalId).toMatch(/^human:/);
      expect(ctx.models.summary.mode).toBe("local-deterministic");
    } finally {
      ctx.close();
    }
  });
});
