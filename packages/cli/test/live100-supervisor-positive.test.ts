/**
 * Wave 100 lane 5 positive consumer — opt-in learning supervisor runtime.
 *
 * Independent fixture: a disposable real SQLite store with two scopes, an
 * explicit learning profile, continuity grant and promoted learning event in
 * each scope, and a hot scope carrying a larger-than-page open learning
 * backlog. A real loopback daemon started with `learningWorker: true` must
 * complete the quiet scope's promoted job under that backlog, persist the
 * consolidation effect, and stop scheduling after bounded shutdown.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CortexEngine,
  generateKeypair,
  type LearningProfile,
  type PrincipalKeypair,
} from "@mocaos/cortex-core";
import { createCortexHttpServer, type CortexHttpServer } from "../src/index.ts";

type Json = Record<string, any>;

const NOW = Date.UTC(2026, 11, 28, 12);
const HOT_SCOPE = "scope:live100-supervisor-hot";
const QUIET_SCOPE = "scope:live100-supervisor-quiet";
const HOT_BACKLOG = 250;
const PROGRESS_DEADLINE_MS = 10_000;
const SHUTDOWN_DEADLINE_MS = 5_000;
const POST_CLOSE_SETTLE_MS = 1_200;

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

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function call(
  url: string,
  method: string,
  path: string,
): Promise<{ status: number; json: Json; text: string }> {
  const response = await fetch(`${url}${path}`, { method });
  const text = await response.text();
  return {
    status: response.status,
    json: text.trim().length > 0 ? (JSON.parse(text) as Json) : {},
    text,
  };
}

async function seedScope(
  engine: CortexEngine,
  signer: PrincipalKeypair,
  scopeId: string,
  suffix: string,
  content: string,
  profile: LearningProfile,
): Promise<{ evidenceId: string; workOrderId: string }> {
  engine.createScope({ id: scopeId, name: scopeId, kind: "team" }, signer);
  const configured = engine.configureLearning(scopeId, profile, signer);
  expect(configured.changed).toBe(true);
  engine.grantContinuity(scopeId, signer.principalId);

  const sessionId = `session:live100-supervisor-${suffix}`;
  const eventId = `event:live100-supervisor-${suffix}`;
  const staged = engine.appendLearningEvents(
    {
      scopeId,
      sessionId,
      consent: true,
      events: [
        {
          eventId,
          sequence: 1,
          role: "user",
          content,
          timestamp: NOW,
          final: true,
        },
      ],
    },
    signer,
  );
  const receipt = staged.receipts[0];
  expect(receipt).toMatchObject({ eventId, status: "staged" });
  if (!receipt || typeof receipt.revision !== "string") {
    throw new Error("staged learning event did not produce a revision");
  }
  const promoted = await engine.promoteLearningEvent(
    { scopeId, sessionId, eventId, revision: receipt.revision, consent: true },
    signer,
  );
  expect(promoted.duplicate).toBe(false);
  expect(engine.getWorkOrder(promoted.workOrderId)).toMatchObject({
    scopeId,
    kind: "learning.consolidate",
    status: "open",
  });
  return promoted;
}

describe("live100 learning supervisor positive — quiet scope under hot backlog", () => {
  test("completes the quiet promoted job, preserves the hot backlog and stops scheduling on close", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cortex-live100-supervisor-positive-"));
    dirs.push(dir);
    const engine = new CortexEngine({ dbPath: join(dir, "cortex.db"), now: () => NOW });
    engines.push(engine);
    const signer = generateKeypair("human:live100-supervisor-positive", "human");
    engine.registerPrincipal(signer);
    const profile: LearningProfile = {
      purposes: ["stage", "promote", "outcome", "share", "inference"],
      ttlMs: 60_000,
      privacy: "minimize",
    };

    const hot = await seedScope(
      engine,
      signer,
      HOT_SCOPE,
      "hot",
      "Hot depot routes ordinary parcels through Red.",
      profile,
    );
    const quiet = await seedScope(
      engine,
      signer,
      QUIET_SCOPE,
      "quiet",
      "Quiet depot routes ordinary parcels through Blue.",
      profile,
    );
    for (let index = 0; index < HOT_BACKLOG - 1; index += 1) {
      engine.createWorkOrder(
        {
          scopeId: HOT_SCOPE,
          workOrderId: `wo_live100_hot_${String(index).padStart(3, "0")}`,
          kind: "learning.consolidate",
          operation: { target: hot.evidenceId },
        },
        signer,
      );
    }
    expect(
      engine.listWorkOrders(HOT_SCOPE, { kind: "learning.consolidate", status: "open" }),
    ).toHaveLength(HOT_BACKLOG);
    expect(engine.getWorkOrder(quiet.workOrderId)?.status).toBe("open");

    const server = createCortexHttpServer(engine, signer, {
      host: "127.0.0.1",
      port: 0,
      dataDir: join(dir, "daemon"),
      defaultScopeId: QUIET_SCOPE,
      learningWorker: true,
    });
    servers.push(server);
    const info = await server.listen(0, "127.0.0.1");

    // Bounded wait for real loopback progress in the quiet scope only.
    const deadline = Date.now() + PROGRESS_DEADLINE_MS;
    let quietSnapshot: Json = {};
    let quietDone = false;
    while (Date.now() < deadline) {
      const jobs = await call(
        info.url,
        "GET",
        `/v1/jobs?kind=work&scope_id=${encodeURIComponent(QUIET_SCOPE)}&limit=20`,
      );
      expect(jobs.status).toBe(200);
      quietSnapshot = jobs.json;
      const row = (jobs.json.jobs as Json[] | undefined)?.find(
        (job) => job.jobId === quiet.workOrderId,
      );
      if (row?.status === "done") {
        quietDone = true;
        break;
      }
      await sleep(25);
    }
    expect(quietDone).toBe(true);
    const quietRow = (quietSnapshot.jobs as Json[] | undefined)?.find(
      (job) => job.jobId === quiet.workOrderId,
    );
    expect(quietRow).toMatchObject({ scopeId: QUIET_SCOPE, status: "done" });
    expect(Number(quietRow?.generation ?? 0)).toBeGreaterThanOrEqual(1);
    expect(typeof quietSnapshot.learningReadiness?.lastSuccessfulDrainMs).toBe("number");

    // Independent expected effect: the promoted quiet turn reached the
    // persisted consolidation projection attributed to the consented signer.
    const consolidated = engine.db
      .prepare("SELECT result_json FROM p65_consolidated_observations WHERE scope_id = ?")
      .get(QUIET_SCOPE) as { result_json: string } | undefined;
    expect(consolidated?.result_json).toBeTruthy();
    const parsed = JSON.parse(consolidated!.result_json) as Json;
    const observations = Array.isArray(parsed.observations) ? (parsed.observations as Json[]) : [];
    expect(observations.length).toBeGreaterThan(0);
    expect(
      observations.some(
        (observation) =>
          Array.isArray(observation.sources) &&
          observation.sources.some(
            (source: Json) =>
              source.principalId === signer.principalId &&
              typeof source.evidenceId === "string" &&
              source.evidenceId.length > 0,
          ),
      ),
    ).toBe(true);

    // The quiet scope finished while the hot bounded-page backlog survived.
    const hotOpen = await call(
      info.url,
      "GET",
      `/v1/jobs?kind=work&scope_id=${encodeURIComponent(HOT_SCOPE)}&status=open&limit=200`,
    );
    expect(hotOpen.status).toBe(200);
    expect(Number(hotOpen.json.total ?? 0)).toBeGreaterThan(0);

    // Bounded shutdown stops the supervisor timer and closes the socket.
    server.server.closeAllConnections?.();
    const closeStarted = performance.now();
    await server.close();
    expect(performance.now() - closeStarted).toBeLessThan(SHUTDOWN_DEADLINE_MS);
    expect(server.server.listening).toBe(false);

    // A fresh open job created after close must stay untouched; a leaked timer
    // would drain it and hide an orphaned scheduler.
    const postClose = engine.createWorkOrder(
      {
        scopeId: QUIET_SCOPE,
        workOrderId: "wo_live100_supervisor_after_close",
        kind: "learning.consolidate",
        operation: { target: quiet.evidenceId },
      },
      signer,
    );
    await sleep(POST_CLOSE_SETTLE_MS);
    expect(engine.getWorkOrder(postClose.id)?.status).toBe("open");
  }, 20_000);
});
