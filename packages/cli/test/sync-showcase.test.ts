/**
 * Wave 4A: live two-node peer sync and the `cortex showcase` launcher.
 *
 * Node A and node B are real loopback `cortex serve` daemons (same
 * `createCortexHttpServer` runtime) on ephemeral ports. Sync happens over live
 * HTTP through the `cortex sync` CLI; deletions must cascade via tombstones.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { CortexEngine, DEFAULT_PRIVATE_SCOPE_ID, type PrincipalKeypair } from "@mocaos/cortex-core";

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
const children: ChildProcess[] = [];

afterEach(async () => {
  for (const child of children.splice(0)) {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill("SIGTERM");
      await new Promise<void>((resolvePromise) => {
        const timer = setTimeout(resolvePromise, 2_000);
        child.once("exit", () => {
          clearTimeout(timer);
          resolvePromise();
        });
      });
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    }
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

function tempDir(prefix = "cortex-sync-test-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

function parseJson(result: CliRunResult): Json {
  const line = result.stdout.trim().split("\n").filter(Boolean).pop();
  if (!line) throw new Error(`no JSON output (exit ${result.exitCode}): ${result.stderr}`);
  return JSON.parse(line) as Json;
}

async function cliJson(args: string[], env: Record<string, string | undefined>): Promise<{
  result: CliRunResult;
  data: Json;
}> {
  const result = await runCli([...args, "--json"], {
    env: { ...env, CORTEX_ALLOW_CLI: "0" },
  });
  return { result, data: parseJson(result) };
}

interface NodeRuntime {
  engine: CortexEngine;
  identity: PrincipalKeypair;
  server: CortexHttpServer;
  url: string;
  dir: string;
}

async function bootNode(
  label: string,
  options: { apiKey?: string } = {},
): Promise<NodeRuntime> {
  const dir = tempDir(`cortex-${label}-`);
  const dbPath = join(dir, "cortex.db");
  const identity = loadOrCreateIdentity(dir, { principalId: `agent:${label}` });
  const engine = new CortexEngine({ dbPath });
  engines.push(engine);
  engine.registerPrincipal(identity);
  const server = createCortexHttpServer(engine, identity, {
    port: 0,
    host: "127.0.0.1",
    defaultScopeId: DEFAULT_PRIVATE_SCOPE_ID,
    ...(options.apiKey ? { apiKey: options.apiKey } : {}),
  });
  servers.push(server);
  const info = await server.listen(0, "127.0.0.1");
  return { engine, identity, server, url: info.url, dir };
}

async function call(
  base: string,
  method: string,
  path: string,
  body?: unknown,
  headers: Record<string, string> = {},
): Promise<{ status: number; json: Json }> {
  const response = await fetch(`${base}${path}`, {
    method,
    headers: { "content-type": "application/json", ...headers },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const text = await response.text();
  return {
    status: response.status,
    json: (text.length > 0 ? JSON.parse(text) : {}) as Json,
  };
}

describe("live peer sync", () => {
  test("syncs signed evidence, beliefs and cascading tombstones over HTTP", async () => {
    const peerKey = "peer-b-secret";
    const nodeA = await bootNode("node-a");
    const nodeB = await bootNode("node-b", { apiKey: peerKey });

    // ---- node A records evidence + derived belief + derived summary ------
    const recorded = await call(nodeA.url, "POST", "/v1/record", {
      scope: DEFAULT_PRIVATE_SCOPE_ID,
      content: "Aurora primary failover RTO is four minutes in Frankfurt.",
      sourceUri: "docs://runbooks/aurora-failover.en.md",
      sourceClass: "runbook",
    });
    expect(recorded.status).toBe(200);
    const evidenceId = recorded.json.evidenceId as string;
    expect(evidenceId).toMatch(/^ev_/);

    const asserted = await call(nodeA.url, "POST", "/v1/assert", {
      scope: DEFAULT_PRIVATE_SCOPE_ID,
      claimKey: "aurora.failover.rto",
      content: "Aurora failover promotes the Frankfurt replica with a four minute RTO.",
      kind: "fact",
      derivedFrom: [evidenceId],
    });
    expect(asserted.status).toBe(200);
    const beliefId = asserted.json.beliefId as string;

    const summarized = await call(nodeA.url, "POST", "/v1/assert", {
      scope: DEFAULT_PRIVATE_SCOPE_ID,
      claimKey: "aurora.failover.summary",
      content:
        "Summary: Aurora failover into Frankfurt takes four minutes and is documented in the runbook.",
      kind: "summary",
      derivedFrom: [beliefId],
    });
    expect(summarized.status).toBe(200);
    const summaryId = summarized.json.beliefId as string;

    // Positive control: never forgotten, must survive on both replicas.
    const control = await call(nodeA.url, "POST", "/v1/record", {
      scope: DEFAULT_PRIVATE_SCOPE_ID,
      content: "Aurora replica lag stayed under 250 ms during the November load test.",
    });
    const controlEvidenceId = control.json.evidenceId as string;
    const controlBelief = await call(nodeA.url, "POST", "/v1/assert", {
      scope: DEFAULT_PRIVATE_SCOPE_ID,
      claimKey: "aurora.replica.lag",
      content: "Aurora replica lag stays under 250 ms under November load.",
      kind: "fact",
      derivedFrom: [controlEvidenceId],
    });
    expect(controlBelief.status).toBe(200);
    const controlBeliefId = controlBelief.json.beliefId as string;

    // ---- live HTTP sync A -> B (and B -> A) ------------------------------
    const first = await cliJson(
      [
        "sync",
        "--dir",
        nodeA.dir,
        "--peer",
        nodeB.url,
        "--scope",
        DEFAULT_PRIVATE_SCOPE_ID,
        "--direction",
        "both",
        "--api-key",
        peerKey,
      ],
      process.env,
    );
    expect(first.result.exitCode).toBe(0);
    expect(first.data.success).toBe(true);
    expect(first.data.pushed.evidenceImported).toBeGreaterThanOrEqual(2);
    expect(first.data.pushed.beliefsImported).toBeGreaterThanOrEqual(2);
    expect(first.data.pushed.signatureValid).toBe(true);
    expect(first.data.pulled.signatureValid).toBe(true);
    expect(first.data.signaturesValid).toBe(true);

    // node B recalls what node A recorded.
    const recalledOnB = await call(
      nodeB.url,
      "POST",
      "/v1/recall",
      {
        scope: DEFAULT_PRIVATE_SCOPE_ID,
        query: "Aurora failover four minutes",
        k: 10,
      },
      { "x-api-key": peerKey },
    );
    expect(recalledOnB.json.status).toBe("ok");
    const recalledIds = (recalledOnB.json.items as Json[]).map((item) => item.id);
    expect(recalledIds).toContain(beliefId);
    expect(nodeB.engine.getEvidence(evidenceId)?.status).toBe("active");
    expect(nodeB.engine.getBelief(summaryId)?.standing).not.toBe("retracted");

    // ---- node A forgets the evidence; tombstones must cascade to B -------
    const forgotten = await call(nodeA.url, "POST", "/v1/forget", {
      evidence_id: evidenceId,
      reason: "GDPR erasure request",
    });
    expect(forgotten.status).toBe(200);
    expect(forgotten.json.retractedEvidenceIds).toContain(evidenceId);
    expect(forgotten.json.retractedBeliefIds).toContain(beliefId);
    expect(forgotten.json.retractedBeliefIds).toContain(summaryId);
    expect((forgotten.json.tombstoneIds as string[]).length).toBeGreaterThan(0);

    const second = await cliJson(
      [
        "sync",
        "--dir",
        nodeA.dir,
        "--peer",
        nodeB.url,
        "--scope",
        DEFAULT_PRIVATE_SCOPE_ID,
        "--direction",
        "push",
        "--api-key",
        peerKey,
      ],
      process.env,
    );
    expect(second.result.exitCode).toBe(0);
    expect(second.data.pushed.tombstonesImported).toBeGreaterThanOrEqual(1);
    expect(second.data.pushed.evidenceRetractedByTombstone).toContain(evidenceId);
    expect(second.data.tombstonesPropagated).toBeGreaterThanOrEqual(1);
    expect(second.data.signaturesValid).toBe(true);

    // ...deleted evidence, derived belief AND derived summary are gone on B.
    expect(nodeB.engine.getEvidence(evidenceId)?.status).toBe("retracted");
    expect(nodeB.engine.getBelief(beliefId)?.standing).toBe("retracted");
    expect(nodeB.engine.getBelief(summaryId)?.standing).toBe("retracted");

    const afterForgetOnB = await call(
      nodeB.url,
      "POST",
      "/v1/recall",
      {
        scope: DEFAULT_PRIVATE_SCOPE_ID,
        query: "Aurora failover four minutes",
        k: 10,
      },
      { "x-api-key": peerKey },
    );
    const survivingIds = (afterForgetOnB.json.items as Json[]).map((item) => item.id);
    expect(survivingIds).not.toContain(evidenceId);
    expect(survivingIds).not.toContain(beliefId);
    expect(survivingIds).not.toContain(summaryId);
    expect(
      (afterForgetOnB.json.items as Json[]).some((item) =>
        String(item.content).includes("four minutes"),
      ),
    ).toBe(false);

    // Positive control survives on both replicas.
    expect(nodeB.engine.getEvidence(controlEvidenceId)?.status).toBe("active");
    expect(nodeB.engine.getBelief(controlBeliefId)?.standing).not.toBe("retracted");
    const controlOnB = await call(
      nodeB.url,
      "POST",
      "/v1/recall",
      {
        scope: DEFAULT_PRIVATE_SCOPE_ID,
        query: "replica lag 250 ms",
        k: 10,
      },
      { "x-api-key": peerKey },
    );
    const controlIds = (controlOnB.json.items as Json[]).map((item) => item.id);
    expect(controlIds).toContain(controlBeliefId);
    expect(nodeA.engine.getBelief(controlBeliefId)?.standing).not.toBe("retracted");
  }, 60_000);

  test("sync surfaces a clear error when the peer is unreachable", async () => {
    const nodeA = await bootNode("node-a-unreachable");
    const { result, data } = await cliJson(
      ["sync", "--dir", nodeA.dir, "--peer", "http://127.0.0.1:9", "--direction", "push"],
      process.env,
    );
    expect(result.exitCode).toBe(1);
    expect(data.success).toBe(false);
    expect(data.code).toBe("sync.peer_unreachable");
  }, 30_000);
});

describe("cortex showcase", () => {
  test("seeds a rich institutional swarm with a valid offline audit chain", async () => {
    const dir = tempDir("cortex-showcase-");
    const { result, data } = await cliJson(
      ["showcase", "--dir", dir, "--seed-only"],
      process.env,
    );
    expect(result.exitCode).toBe(0);
    expect(data.success).toBe(true);
    expect(data.mode).toBe("seed-only");
    expect(data.seed.seeded).toBe(true);
    expect(data.seed.scopeId).toBe("scope:org");
    expect(data.seed.scopeName).toContain("Aurora");

    // Rich multi-hop graph.
    expect(data.seed.evidenceCount).toBeGreaterThanOrEqual(8);
    expect(data.seed.beliefCount).toBeGreaterThanOrEqual(8);
    expect(data.seed.entityCount).toBeGreaterThanOrEqual(7);
    expect(data.seed.relationCount).toBeGreaterThanOrEqual(3);
    expect(data.seed.derivationCount).toBeGreaterThanOrEqual(10);

    // Contested claims + pending curator queue in the org scope.
    expect(data.seed.contested).toBeGreaterThanOrEqual(2);
    expect(data.seed.pending.total).toBeGreaterThanOrEqual(5);
    expect(data.seed.pending.proposed).toBeGreaterThanOrEqual(1);
    expect(data.seed.pending.contested).toBeGreaterThanOrEqual(2);
    expect(data.seed.approvalSample?.payloadHash).toMatch(/^[0-9a-f]{64}$/);

    // Coordination surface.
    expect(data.seed.watches).toBeGreaterThanOrEqual(2);
    expect(data.seed.intents).toBeGreaterThanOrEqual(1);
    expect(data.seed.handoffs).toBeGreaterThanOrEqual(1);
    expect(data.seed.workOrders).toBeGreaterThanOrEqual(2);

    // Bilingual EN+DE content and a verified Ed25519 chain.
    expect(data.seed.languages).toEqual(["en", "de"]);
    expect(data.seed.audit.ok).toBe(true);
    expect(data.seed.audit.auditEntries).toBeGreaterThan(10);
    expect(data.seed.audit.failures).toEqual([]);
    expect(data.sample.curl.length).toBeGreaterThanOrEqual(3);
    expect(data.sample.mcp.length).toBeGreaterThanOrEqual(1);
    expect(data.sample.approve?.length).toBeGreaterThanOrEqual(1);

    // A second run is idempotent and reports the existing graph.
    const again = await cliJson(["showcase", "--dir", dir, "--seed-only"], process.env);
    expect(again.result.exitCode).toBe(0);
    expect(again.data.seed.seeded).toBe(false);
    expect(again.data.seed.evidenceCount).toBe(data.seed.evidenceCount);
    expect(again.data.seed.beliefCount).toBe(data.seed.beliefCount);

    // Offline verification from a fresh engine instance (no daemon involved).
    const offline = new CortexEngine({ dbPath: join(dir, "cortex.db") });
    engines.push(offline);
    const audit = offline.verifyAuditChain();
    expect(audit.ok).toBe(true);
    expect(audit.failures).toEqual([]);

    const recalled = await offline.recall({
      scopeId: "scope:org",
      query: "Aurora failover runbook",
      k: 20,
    });
    expect(recalled.status).toBe("ok");
    const contents = recalled.items.map((item) => item.content);
    expect(contents.some((content) => content.includes("Runbook (EN)"))).toBe(true);
    expect(contents.some((content) => content.includes("Runbook (DE)"))).toBe(true);

    const graph = offline.graphInspect("scope:org");
    expect(graph.entities.length).toBeGreaterThanOrEqual(7);
    expect(graph.stats.relations).toBeGreaterThanOrEqual(3);
    expect(graph.contested.length).toBeGreaterThanOrEqual(2);
  }, 60_000);

  test("launcher prints a clickable /ui URL, curator token and sample commands", async () => {
    const dir = tempDir("cortex-showcase-live-");
    const repoRoot = join(import.meta.dir, "..", "..", "..");
    const child = spawn(
      process.execPath,
      ["packages/cli/src/bin.ts", "showcase", "--dir", dir, "--port", "0", "--json"],
      {
        cwd: repoRoot,
        env: { ...process.env, CORTEX_ALLOW_CLI: "0" },
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    children.push(child);

    const line = await new Promise<Json>((resolvePromise, reject) => {
      let buffer = "";
      const timer = setTimeout(() => {
        reject(new Error(`showcase launcher produced no JSON: ${buffer}`));
      }, 20_000);
      child.stdout?.on("data", (chunk: Buffer) => {
        buffer += chunk.toString("utf8");
        const newline = buffer.indexOf("\n");
        if (newline < 0) return;
        clearTimeout(timer);
        const first = buffer.slice(0, newline);
        try {
          resolvePromise(JSON.parse(first) as Json);
        } catch (error) {
          reject(error as Error);
        }
      });
      child.once("error", (error) => {
        clearTimeout(timer);
        reject(error);
      });
    });

    expect(line.success).toBe(true);
    expect(line.mode).toBe("serve");
    expect(line.running).toBe(true);
    expect(line.ui).toMatch(/\/ui$/u);
    expect(line.mcp).toMatch(/\/mcp$/u);
    expect(line.curatorToken).toMatch(/^[0-9a-f]{48}$/u);
    expect(line.seed.seeded).toBe(true);
    expect(line.sample.curl.some((command: string) => command.includes("/ui") || command.includes("/v1/recall"))).toBe(true);
    expect(line.sample.mcp.length).toBeGreaterThanOrEqual(1);

    const health = await fetch(`${line.url}/health`);
    expect(health.status).toBe(200);
    const healthBody = (await health.json()) as Json;
    expect(healthBody.status).toBe("ok");
    expect(healthBody.scope).toBe("scope:org");

    const ui = await fetch(line.ui);
    expect(ui.status).toBe(200);
    expect(await ui.text()).toContain("<");

    const pending = await fetch(`${line.url}/v1/curator/pending?scope=scope%3Aorg`, {
      headers: { "x-curator-token": line.curatorToken },
    });
    expect(pending.status).toBe(200);
    const pendingBody = (await pending.json()) as Json;
    expect(pendingBody.total).toBeGreaterThanOrEqual(5);
  }, 60_000);
});
