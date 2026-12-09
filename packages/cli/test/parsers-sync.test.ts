/**
 * Wave 8: `@mocaos/cortex-parsers` + `@mocaos/cortex-sync` wired into the CLI.
 *
 * Three hermetic surfaces, no network:
 * 1. `cortex ingest-file` turns HTML and CSV into chunked, signed Evidence
 *    through one atomic `recordEvidenceBatch()` call.
 * 2. `cortex sync --fs <sharedDir>` replicates two independent CLI data dirs
 *    through a shared folder, propagates a deletion tombstone and stores the
 *    receiving replica's Ed25519-signed `DeletionReceipt`.
 * 3. `cortex serve` (the same `createCortexHttpServer` runtime) accepts and
 *    returns verified receipts on `POST/GET /v1/sync/receipts`, including via
 *    the real `HttpPeerSyncTransport` client.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  CortexEngine,
  DEFAULT_PRIVATE_SCOPE_ID,
  sha256Hex,
  type PrincipalKeypair,
} from "@mocaos/cortex-core";
import {
  HttpPeerSyncTransport,
  createDeletionReceipt,
  verifyDeletionReceipt,
} from "@mocaos/cortex-sync";

import {
  createCortexHttpServer,
  loadOrCreateIdentity,
  runCli,
  type CliRunResult,
  type CortexHttpServer,
} from "../src/index.ts";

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

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

function parseJson(result: CliRunResult): Json {
  const line = result.stdout.trim().split("\n").filter(Boolean).pop();
  if (!line) throw new Error(`no JSON output (exit ${result.exitCode}): ${result.stderr}`);
  return JSON.parse(line) as Json;
}

async function cli(
  args: string[],
  env: Record<string, string | undefined>,
): Promise<{ result: CliRunResult; data: Json }> {
  const result = await runCli([...args, "--json"], { env });
  return { result, data: parseJson(result) };
}

function openEngine(dir: string): CortexEngine {
  const engine = new CortexEngine({ dbPath: join(dir, "cortex.db") });
  engines.push(engine);
  return engine;
}

describe("cortex ingest-file", () => {
  test("parses HTML and CSV into chunked signed evidence atomically", async () => {
    const dir = tempDir("cortex-ingest-file-");
    const env = { CORTEX_PRINCIPAL_ID: "agent:ingest-file" };

    const htmlPath = join(dir, "aurora-policy.html");
    writeFileSync(
      htmlPath,
      [
        "<!doctype html><html><head><title>Aurora Policy</title></head><body>",
        "<h1>Aurora Failover Policy</h1>",
        "<p>The Frankfurt replica is promoted within four minutes of a primary failure.</p>",
        "<p>Every failover is logged in the institutional runbook.</p>",
        "</body></html>",
      ].join("\n"),
    );
    const html = await cli(["ingest-file", htmlPath, "--dir", dir], env);
    expect(html.result.exitCode).toBe(0);
    expect(html.data.success).toBe(true);
    expect(html.data.command).toBe("ingest-file");
    expect(html.data.format).toBe("html");
    expect(html.data.chunked).toBe(false);
    expect(html.data.chunks).toBe(1);
    expect(html.data.evidenceIds.length).toBe(1);
    expect(html.data.title).toContain("Aurora");
    expect(html.data.sha256).toMatch(/^[0-9a-f]{64}$/);

    const csvPath = join(dir, "vendors.csv");
    const csvRows = ["vendor,region,rto_ms"];
    for (let index = 0; index < 120; index += 1) {
      csvRows.push(`vendor-${index},region-${index % 5},${100 + index * 3}`);
    }
    const csvText = csvRows.join("\n");
    expect(csvText.length).toBeGreaterThan(2_000);
    writeFileSync(csvPath, csvText);

    const csv = await cli(["ingest-file", csvPath, "--dir", dir], env);
    expect(csv.result.exitCode).toBe(0);
    expect(csv.data.format).toBe("csv");
    expect(csv.data.chunked).toBe(true);
    expect(csv.data.chunks).toBeGreaterThanOrEqual(1);
    expect(csv.data.evidenceIds.length).toBe(csv.data.chunks);

    // The chunks really landed as active, signed evidence in the scope.
    const engine = openEngine(dir);
    const htmlEvidence = engine.getEvidence(html.data.evidenceIds[0]);
    expect(htmlEvidence?.status).toBe("active");
    expect(htmlEvidence?.content).toContain("Frankfurt replica");
    expect(htmlEvidence?.sourceUri).toBe(`file://${htmlPath}`);
    for (const id of csv.data.evidenceIds as string[]) {
      expect(engine.getEvidence(id)?.status).toBe("active");
    }
  }, 60_000);
});

describe("cortex sync --fs", () => {
  test("replicates a deletion across two shared-folder replicas with a signed receipt", async () => {
    const shared = tempDir("cortex-sync-fs-shared-");
    const dirA = tempDir("cortex-sync-fs-a-");
    const dirB = tempDir("cortex-sync-fs-b-");
    const envA = { CORTEX_PRINCIPAL_ID: "agent:fs-replica-a" };
    const envB = { CORTEX_PRINCIPAL_ID: "agent:fs-replica-b" };

    const recorded = await cli(
      ["record", "Aurora failover RTO is four minutes in Frankfurt.", "--dir", dirA],
      envA,
    );
    expect(recorded.result.exitCode).toBe(0);
    const evidenceId = recorded.data.evidenceId as string;
    expect(evidenceId).toMatch(/^ev_/);

    const firstPush = await cli(
      ["sync", "--dir", dirA, "--fs", shared, "--replica-id", "replica-a"],
      envA,
    );
    expect(firstPush.result.exitCode).toBe(0);
    expect(firstPush.data.synced).toBe(true);
    expect(firstPush.data.errors).toEqual([]);
    expect(firstPush.data.transports[0].kind).toBe("fs");
    expect(firstPush.data.transports[0].pushed).toBeGreaterThanOrEqual(1);

    const firstPull = await cli(
      ["sync", "--dir", dirB, "--fs", shared, "--replica-id", "replica-b"],
      envB,
    );
    expect(firstPull.result.exitCode).toBe(0);
    expect(firstPull.data.errors).toEqual([]);
    expect(firstPull.data.transports[0].pulled).toBeGreaterThanOrEqual(1);
    expect(openEngine(dirB).getEvidence(evidenceId)?.status).toBe("active");

    // Delete on A, replicate the tombstone, and let B confirm it with a receipt.
    const forgotten = await cli(
      ["forget", "--evidence", evidenceId, "--reason", "GDPR erasure request", "--dir", dirA],
      envA,
    );
    expect(forgotten.result.exitCode).toBe(0);
    expect((forgotten.data.tombstoneIds as string[]).length).toBeGreaterThanOrEqual(1);

    const secondPush = await cli(
      ["sync", "--dir", dirA, "--fs", shared, "--replica-id", "replica-a"],
      envA,
    );
    expect(secondPush.result.exitCode).toBe(0);

    const secondPull = await cli(
      ["sync", "--dir", dirB, "--fs", shared, "--replica-id", "replica-b", "--require-receipts"],
      envB,
    );
    expect(secondPull.result.exitCode).toBe(0);
    expect(secondPull.data.errors).toEqual([]);
    expect(secondPull.data.tombstonesApplied).toBeGreaterThanOrEqual(1);
    expect(secondPull.data.receiptsPublished).toBeGreaterThanOrEqual(1);
    expect(openEngine(dirB).getEvidence(evidenceId)?.status).toBe("retracted");

    // B signed the receipt: verify it against B's pinned public key.
    const identityB = loadOrCreateIdentity(dirB, { principalId: "agent:fs-replica-b" });
    const receiptDir = join(shared, "receipts", DEFAULT_PRIVATE_SCOPE_ID.replace(/[^A-Za-z0-9._-]/g, "_"));
    const receipts = readdirSync(receiptDir)
      .filter((entry) => entry.endsWith(".json"))
      .map((entry) => JSON.parse(readFileSync(join(receiptDir, entry), "utf8")) as Json);
    expect(receipts.length).toBeGreaterThanOrEqual(1);
    const receipt = receipts.find((entry) => entry.replicaId === "replica-b");
    expect(receipt).toBeDefined();
    expect(receipt?.scopeId).toBe(DEFAULT_PRIVATE_SCOPE_ID);
    expect(receipt?.transport).toBe("fs");
    expect(verifyDeletionReceipt(receipt as never, identityB.publicKeyPem)).toBe(true);
  }, 90_000);
});

describe("POST/GET /v1/sync/receipts", () => {
  test("stores verified deletion receipts and serves them to HttpPeerSyncTransport", async () => {
    const dirA = tempDir("cortex-receipts-a-");
    const dirB = tempDir("cortex-receipts-b-");
    const dirC = tempDir("cortex-receipts-c-");
    const identityA = loadOrCreateIdentity(dirA, { principalId: "agent:receipt-a" });
    const identityB = loadOrCreateIdentity(dirB, { principalId: "agent:receipt-b" });
    const identityC = loadOrCreateIdentity(dirC, { principalId: "agent:receipt-c" });
    const engine = openEngine(dirA);
    engine.registerPrincipal(identityA);
    engine.registerPrincipal(identityB);
    const server = createCortexHttpServer(engine, identityA, {
      port: 0,
      host: "127.0.0.1",
      defaultScopeId: DEFAULT_PRIVATE_SCOPE_ID,
      syncReceiptDir: join(dirA, "receipts"),
    });
    servers.push(server);
    const info = await server.listen(0, "127.0.0.1");

    const receipt = createDeletionReceipt(
      {
        tombstoneId: "tmb_http_receipt_1",
        scopeId: DEFAULT_PRIVATE_SCOPE_ID,
        valueHash: sha256Hex("vendor contract secret"),
        replicaId: "replica-b",
        transport: "http",
        seq: 7,
        appliedAt: Date.now(),
      },
      identityB,
    );

    const posted = await fetch(`${info.url}/v1/sync/receipts`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ receipt }),
    });
    expect(posted.status).toBe(201);
    const postedBody = (await posted.json()) as Json;
    expect(postedBody.verified).toBe(true);
    expect(postedBody.receiptId).toBe(receipt.receiptId);

    const listed = await fetch(
      `${info.url}/v1/sync/receipts?scope=${encodeURIComponent(DEFAULT_PRIVATE_SCOPE_ID)}`,
    );
    expect(listed.status).toBe(200);
    const listedBody = (await listed.json()) as Json;
    expect(listedBody.success).toBe(true);
    expect((listedBody.receipts as Json[]).map((item) => item.receiptId)).toContain(
      receipt.receiptId,
    );

    // Full client parity: the real HTTP transport can publish and read back.
    const transport = new HttpPeerSyncTransport({
      baseUrl: info.url,
      replicaId: "replica-b",
      scopeId: DEFAULT_PRIVATE_SCOPE_ID,
    });
    expect(await transport.publishReceipt(receipt)).toBe(true);
    const pulled = await transport.pull();
    expect(pulled.receipts.map((item) => item.receiptId)).toContain(receipt.receiptId);

    // A tampered body keeps the old signature: content address fails → 400.
    const tampered = { ...receipt, valueHash: sha256Hex("different secret") };
    const tamperedResponse = await fetch(`${info.url}/v1/sync/receipts`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ receipt: tampered }),
    });
    expect(tamperedResponse.status).toBe(400);

    // A receipt from an unpinned principal is rejected, not stored.
    const unknownReceipt = createDeletionReceipt(
      {
        tombstoneId: "tmb_http_receipt_2",
        scopeId: DEFAULT_PRIVATE_SCOPE_ID,
        valueHash: sha256Hex("unknown signer"),
        replicaId: "replica-c",
        transport: "http",
        seq: 8,
        appliedAt: Date.now(),
      },
      identityC,
    );
    const unknownResponse = await fetch(`${info.url}/v1/sync/receipts`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ receipt: unknownReceipt }),
    });
    expect(unknownResponse.ok).toBe(false);

    const finalList = (await (
      await fetch(`${info.url}/v1/sync/receipts?scope=${encodeURIComponent(DEFAULT_PRIVATE_SCOPE_ID)}`)
    ).json()) as Json;
    expect((finalList.receipts as Json[]).map((item) => item.receiptId)).not.toContain(
      unknownReceipt.receiptId,
    );

    const identityB2: PrincipalKeypair = identityB;
    expect(verifyDeletionReceipt(receipt, identityB2.publicKeyPem)).toBe(true);
  }, 60_000);
});
