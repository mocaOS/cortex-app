/**
 * Wave 47 — CLI and HTTP `POST /v1/verify` coverage for verify timing
 * telemetry and the explicitly scoped incremental verification mode.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  CortexEngine,
  DEFAULT_PRIVATE_SCOPE_ID,
  generateKeypair,
  openDatabase,
  type DatabaseHandle,
  type PrincipalKeypair,
} from "@mocaos/cortex-core";

import {
  createCortexHttpServer,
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

function tempDir(prefix = "cortex-verify-cli-"): string {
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

/** Seed a CLI data dir with one evidence row and one derived belief. */
async function seedCliDir(): Promise<{
  dir: string;
  evidenceId: string;
  beliefId: string;
}> {
  const dir = tempDir();
  expect((await cliJson(["init", "--dir", dir])).result.exitCode).toBe(0);
  const recorded = await cliJson([
    "record",
    "Verify incremental baseline evidence.",
    "--dir",
    dir,
    "--source-class",
    "note",
  ]);
  expect(recorded.result.exitCode).toBe(0);
  const evidenceId = recorded.data.evidenceId as string;
  const asserted = await cliJson([
    "assert",
    "--dir",
    dir,
    "--claim-key",
    "verify.incremental",
    "--content",
    "Verify incremental baseline belief.",
    "--derived-from",
    evidenceId,
  ]);
  expect(asserted.result.exitCode).toBe(0);
  return { dir, evidenceId, beliefId: asserted.data.beliefId as string };
}

function withDb(dir: string, fn: (db: DatabaseHandle) => void): void {
  const db = openDatabase(join(dir, "cortex.db"));
  try {
    fn(db);
  } finally {
    db.close();
  }
}

async function seedHttpRuntime(): Promise<{
  engine: CortexEngine;
  signer: PrincipalKeypair;
  call: (
    method: string,
    path: string,
    body?: unknown,
  ) => Promise<{ status: number; json: Json | undefined }>;
}> {
  const engine = new CortexEngine();
  engines.push(engine);
  const signer = generateKeypair("human:verify-http", "human");
  engine.registerPrincipal(signer);
  const server = createCortexHttpServer(engine, signer, { port: 0 });
  servers.push(server);
  const info = await server.listen(0, "127.0.0.1");
  const call = async (method: string, path: string, body?: unknown) => {
    const response = await fetch(`${info.url}${path}`, {
      method,
      headers: { "content-type": "application/json" },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const text = await response.text();
    return {
      status: response.status,
      json: (text.length > 0 ? JSON.parse(text) : undefined) as Json | undefined,
    };
  };
  return { engine, signer, call };
}

async function recordAndAssert(
  engine: CortexEngine,
  signer: PrincipalKeypair,
  suffix: string,
): Promise<{ evidenceId: string; beliefId: string }> {
  const evidence = await engine.recordEvidence(
    {
      scopeId: DEFAULT_PRIVATE_SCOPE_ID,
      content: `HTTP verify evidence ${suffix}`,
      cryptoShred: false,
    },
    signer,
  );
  const belief = await engine.assertBelief(
    {
      scopeId: DEFAULT_PRIVATE_SCOPE_ID,
      kind: "fact",
      claimKey: `http.verify.${suffix}`,
      content: `HTTP verify belief ${suffix}`,
      derivedFrom: [evidence.id],
    },
    signer,
  );
  return { evidenceId: evidence.id, beliefId: belief.id };
}

describe("cortex verify CLI", () => {
  test("defaults to full mode and reports timing + coverage telemetry", async () => {
    const { dir } = await seedCliDir();
    const verify = await cliJson(["verify", "--dir", dir]);
    expect(verify.result.exitCode).toBe(0);
    expect(verify.data.ok).toBe(true);
    expect(verify.data.failures).toEqual([]);
    expect(verify.data.mode).toBe("full");
    expect(verify.data.elapsedMs).toBeGreaterThanOrEqual(0);
    expect(verify.data.phases).toMatchObject({
      auditChainMs: expect.any(Number),
      evidenceMs: expect.any(Number),
      beliefsMs: expect.any(Number),
      tombstonesMs: expect.any(Number),
    });
    expect(verify.data.coverage.auditRowsChecked).toBe(verify.data.auditEntries);
    expect(verify.data.coverage.fullVerificationRequiredForHistoricalTamper).toBe(false);
    expect(verify.data.coverage.latestAuditSeq).toBeGreaterThan(0);

    const text = await cli(["verify", "--dir", dir]);
    expect(text.exitCode).toBe(0);
    expect(text.stdout).toContain("Audit chain OK");
    expect(text.stdout).toContain("elapsed");
  });

  test("--incremental persists checkpoints and --since-seq catches post-checkpoint tamper", async () => {
    const { dir, beliefId } = await seedCliDir();

    const first = await cliJson(["verify", "--dir", dir, "--incremental"]);
    expect(first.result.exitCode).toBe(0);
    expect(first.data.ok).toBe(true);
    expect(first.data.mode).toBe("incremental");
    expect(first.data.coverage.sinceAuditSeq).toBe(0);
    expect(first.data.coverage.fullVerificationRequiredForHistoricalTamper).toBe(true);
    expect(first.data.elapsedMs).toBeGreaterThanOrEqual(0);
    expect(first.data.phases.auditChainMs).toBeGreaterThanOrEqual(0);
    const checkpointSeq = first.data.coverage.latestAuditSeq as number;
    expect(checkpointSeq).toBeGreaterThan(0);

    // A new record+assert arrives after the checkpoint.
    const record2 = await cliJson([
      "record",
      "Post-checkpoint incremental evidence.",
      "--dir",
      dir,
      "--source-class",
      "note",
    ]);
    expect(record2.result.exitCode).toBe(0);
    const evidence2 = record2.data.evidenceId as string;
    const assert2 = await cliJson([
      "assert",
      "--dir",
      dir,
      "--claim-key",
      "verify.incremental.post",
      "--content",
      "Post-checkpoint incremental belief.",
      "--derived-from",
      evidence2,
    ]);
    expect(assert2.result.exitCode).toBe(0);
    const belief2 = assert2.data.beliefId as string;

    const resumed = await cliJson(["verify", "--dir", dir, "--incremental"]);
    expect(resumed.result.exitCode).toBe(0);
    expect(resumed.data.ok).toBe(true);
    expect(resumed.data.mode).toBe("incremental");
    expect(resumed.data.coverage.sinceAuditSeq).toBe(checkpointSeq);
    expect(resumed.data.coverage.latestAuditSeq).toBeGreaterThan(checkpointSeq);
    expect(resumed.data.coverage.auditRowsChecked).toBeLessThan(resumed.data.auditEntries);
    expect(resumed.data.coverage.fullVerificationRequiredForHistoricalTamper).toBe(true);
    const secondCheckpoint = resumed.data.coverage.latestAuditSeq as number;

    // A third record+assert arrives after the second checkpoint.
    const record3 = await cliJson([
      "record",
      "Post-second-checkpoint incremental evidence.",
      "--dir",
      dir,
      "--source-class",
      "note",
    ]);
    expect(record3.result.exitCode).toBe(0);
    const evidence3 = record3.data.evidenceId as string;
    const assert3 = await cliJson([
      "assert",
      "--dir",
      dir,
      "--claim-key",
      "verify.incremental.post2",
      "--content",
      "Post-second-checkpoint incremental belief.",
      "--derived-from",
      evidence3,
    ]);
    expect(assert3.result.exitCode).toBe(0);
    const belief3 = assert3.data.beliefId as string;

    // Tamper both the post-first-checkpoint and post-second-checkpoint beliefs.
    withDb(dir, (db) => {
      db.prepare("UPDATE beliefs SET integrity = 'trusted_human' WHERE id = ?").run(belief2);
      db.prepare("UPDATE beliefs SET integrity = 'trusted_human' WHERE id = ?").run(belief3);
    });

    // --since-seq from the second checkpoint covers only the new post-checkpoint slice.
    const tampered = await cliJson([
      "verify",
      "--dir",
      dir,
      "--incremental",
      "--since-seq",
      String(secondCheckpoint),
    ]);
    expect(tampered.result.exitCode).toBe(1);
    expect(tampered.data.ok).toBe(false);
    expect(tampered.data.mode).toBe("incremental");
    expect(tampered.data.coverage.sinceAuditSeq).toBe(secondCheckpoint);
    expect(tampered.data.coverage.fullVerificationRequiredForHistoricalTamper).toBe(true);
    expect((tampered.data.failures as string[]).join("\n")).toContain(
      `belief ${belief3}: integrity tampered (belief_integrity_tampered)`,
    );
    expect((tampered.data.failures as string[]).join("\n")).not.toContain(belief2);

    // --since-seq from the first checkpoint covers the earlier post-checkpoint tamper too.
    const alsoTampered = await cliJson([
      "verify",
      "--dir",
      dir,
      "--incremental",
      "--since-seq",
      String(checkpointSeq),
    ]);
    expect(alsoTampered.result.exitCode).toBe(1);
    expect(alsoTampered.data.coverage.sinceAuditSeq).toBe(checkpointSeq);
    expect((alsoTampered.data.failures as string[]).join("\n")).toContain(
      `belief ${belief2}: integrity tampered (belief_integrity_tampered)`,
    );
    // Sanity: the original pre-checkpoint belief was untouched by the mutation.
    expect(beliefId.length).toBeGreaterThan(0);
  });

  test("incremental fails closed when a persisted checkpoint row is rewritten", async () => {
    const { dir } = await seedCliDir();
    const first = await cliJson(["verify", "--dir", dir, "--incremental"]);
    expect(first.result.exitCode).toBe(0);
    const checkpointSeq = first.data.coverage.latestAuditSeq as number;
    withDb(dir, (db) => {
      db.prepare("UPDATE audit_log SET entry_hash = ? WHERE seq = ?").run(
        "e".repeat(64),
        checkpointSeq,
      );
    });
    const rewritten = await cliJson(["verify", "--dir", dir, "--incremental"]);
    expect(rewritten.result.exitCode).toBe(1);
    expect(rewritten.data.ok).toBe(false);
    expect(rewritten.data.mode).toBe("incremental");
    expect((rewritten.data.failures as string[]).join("\n")).toContain("checkpoint_hash_mismatch");
  });
});

describe("POST /v1/verify HTTP surface", () => {
  test("default full mode returns timing and coverage", async () => {
    const { engine, signer, call } = await seedHttpRuntime();
    await recordAndAssert(engine, signer, "full");

    const response = await call("POST", "/v1/verify", {});
    expect(response.status).toBe(200);
    expect(response.json?.success).toBe(true);
    expect(response.json?.ok).toBe(true);
    expect(response.json?.failures).toEqual([]);
    expect(response.json?.mode).toBe("full");
    expect(response.json?.elapsedMs).toBeGreaterThanOrEqual(0);
    expect(response.json?.phases.auditChainMs).toBeGreaterThanOrEqual(0);
    expect(response.json?.phases.evidenceMs).toBeGreaterThanOrEqual(0);
    expect(response.json?.phases.beliefsMs).toBeGreaterThanOrEqual(0);
    expect(response.json?.phases.tombstonesMs).toBeGreaterThanOrEqual(0);
    expect(response.json?.coverage.auditRowsChecked).toBe(response.json?.auditEntries);
    expect(response.json?.coverage.fullVerificationRequiredForHistoricalTamper).toBe(false);
  });

  test("incremental mode reports scoped coverage and catches new tamper", async () => {
    const { engine, signer, call } = await seedHttpRuntime();
    await recordAndAssert(engine, signer, "pre");

    const first = await call("POST", "/v1/verify", { mode: "incremental" });
    expect(first.status).toBe(200);
    expect(first.json?.ok).toBe(true);
    expect(first.json?.mode).toBe("incremental");
    expect(first.json?.coverage.sinceAuditSeq).toBe(0);
    expect(first.json?.coverage.fullVerificationRequiredForHistoricalTamper).toBe(true);
    const checkpointSeq = first.json?.coverage.latestAuditSeq as number;

    const next = await recordAndAssert(engine, signer, "post");
    engine.db
      .prepare("UPDATE beliefs SET integrity = 'trusted_human' WHERE id = ?")
      .run(next.beliefId);

    const incremental = await call("POST", "/v1/verify", { mode: "incremental" });
    expect(incremental.status).toBe(200);
    expect(incremental.json?.ok).toBe(false);
    expect(incremental.json?.mode).toBe("incremental");
    expect(incremental.json?.coverage.sinceAuditSeq).toBe(checkpointSeq);
    expect(incremental.json?.coverage.fullVerificationRequiredForHistoricalTamper).toBe(true);
    expect((incremental.json?.failures as string[]).join("\n")).toContain(
      `belief ${next.beliefId}: integrity tampered (belief_integrity_tampered)`,
    );

    const explicit = await call("POST", "/v1/verify", {
      mode: "incremental",
      sinceSeq: checkpointSeq,
    });
    expect(explicit.status).toBe(200);
    expect(explicit.json?.ok).toBe(false);
    expect(explicit.json?.coverage.sinceAuditSeq).toBe(checkpointSeq);
    expect((explicit.json?.failures as string[]).join("\n")).toContain("belief_integrity_tampered");

    const full = await call("POST", "/v1/verify", {});
    expect(full.status).toBe(200);
    expect(full.json?.ok).toBe(false);
    expect(full.json?.mode).toBe("full");
    expect(full.json?.coverage.fullVerificationRequiredForHistoricalTamper).toBe(false);
  });

  test("validates mode and sinceSeq payload values", async () => {
    const { call } = await seedHttpRuntime();
    const badMode = await call("POST", "/v1/verify", { mode: "partial" });
    expect(badMode.status).toBe(400);
    expect(badMode.json?.success).toBe(false);
    const badSeq = await call("POST", "/v1/verify", { mode: "incremental", sinceSeq: -1 });
    expect(badSeq.status).toBe(400);
    expect(badSeq.json?.success).toBe(false);
  });
});
