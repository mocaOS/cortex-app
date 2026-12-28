/**
 * p100-22 positive consumer — Worker: two competing processes publish once;
 * ordinary work still runs past custom and reserved learning orders; the CLI
 * `cortex worker --learning` drains one bounded learning batch without a model.
 *
 * Real product boundaries only: a CLI-initialized disposable data directory,
 * a real SQLite queue, two competing Bun child processes driving the real
 * SwarmCompilerWorker, and fresh Engine/reopen reads as the oracle.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

import {
  CortexEngine,
  generateKeypair,
  type PrincipalKeypair,
} from "@mocaos/cortex-core";

import { initCortex, runCli } from "../../cli/src/commands.ts";

const dirs: string[] = [];
const engines: CortexEngine[] = [];

afterEach(() => {
  for (const engine of engines.splice(0)) {
    try {
      engine.close();
    } catch {
      /* already closed */
    }
  }
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function trackEngine(engine: CortexEngine): CortexEngine {
  engines.push(engine);
  return engine;
}

interface ChildSummary {
  processed: number;
  succeeded: number;
  failed: number;
  beliefsCreated: number;
  stopReason: string;
  receiptKinds: string[];
}

interface ChildResult {
  ok: boolean;
  calls: number;
  summary?: ChildSummary;
  error?: string;
}

interface ChildPayload {
  dbPath: string;
  scopeId: string;
  signer: PrincipalKeypair;
  now: number;
  model: string;
  endpoint: string;
  readyPath: string;
  startPath: string;
  resultPath: string;
}

describe("p100-22 positive worker consumer", () => {
  test(
    "two competing processes publish once while ordinary work still runs past custom and learning kinds",
    async () => {
      const dir = mkdtempSync(join(tmpdir(), "cortex-live100-worker-pos-"));
      dirs.push(dir);

      const cliEnv: Record<string, string | undefined> = {
        PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
        HOME: dir,
        TMPDIR: dir,
        TMP: dir,
        TEMP: dir,
        LANG: "C.UTF-8",
        LC_ALL: "C.UTF-8",
        TZ: "UTC",
        NO_COLOR: "1",
        CORTEX_ALLOW_CLI: "0",
        CORTEX_BUILDER_BASE_URL: "",
        CORTEX_BUILDER_MODEL: "",
        CORTEX_BUILDER_API_KEY: "",
      };

      // A real CLI-initialized data directory so the later --learning drain
      // signs as the same human principal that seeded and promoted the work.
      const initialized = initCortex({ dataDir: dir, env: cliEnv });
      const dbPath = initialized.dbPath;
      const scopeId = initialized.scopeId;
      const human = initialized.identity;

      let now = Date.now();
      const seed = trackEngine(new CortexEngine({ dbPath, now: () => now }));
      const workerA = generateKeypair(
        "agent:live100-worker-a",
        "agent",
        "machine-live100-a",
        human.principalId,
      );
      const workerB = generateKeypair(
        "agent:live100-worker-b",
        "agent",
        "machine-live100-b",
        human.principalId,
      );
      seed.registerPrincipal(workerA);
      seed.registerPrincipal(workerB);

      // Oldest: an unknown custom kind that the ordinary compiler must leave open.
      const customOrder = seed.createWorkOrder(
        { scopeId, kind: "custom_live100_kind", operation: { note: "leave open" } },
        human,
      );

      // Next: a real promoted learning.consolidate order (reserved learning.*).
      seed.configureLearning(
        scopeId,
        { purposes: ["stage", "promote"], ttlMs: 60_000, privacy: "reject" },
        human,
      );
      seed.grantContinuity(scopeId, human.principalId);
      now += 10;
      const staged = seed.appendLearningEvents(
        {
          scopeId,
          sessionId: "session:live100-worker",
          consent: true,
          events: [
            {
              eventId: "event-live100-worker",
              sequence: 1,
              role: "user",
              content: "Route ordinary parcels through Blue depot.",
              timestamp: now,
              final: true,
            },
          ],
        },
        human,
      );
      const receipt = staged.receipts[0];
      if (!receipt || receipt.status !== "staged" || typeof receipt.revision !== "string") {
        throw new Error("live100 fixture: learning event was not staged with a revision");
      }
      const promoted = await seed.promoteLearningEvent(
        {
          scopeId,
          sessionId: "session:live100-worker",
          eventId: "event-live100-worker",
          revision: receipt.revision,
          consent: true,
        },
        human,
      );
      expect(promoted.duplicate).toBe(false);
      expect(seed.getWorkOrder(promoted.workOrderId)).toMatchObject({
        kind: "learning.consolidate",
        status: "open",
      });
      const learningOrderId = promoted.workOrderId;

      // Newest: an ordinary supported compiler kind behind the custom and
      // learning orders, so a limit applied before kind filtering would miss it.
      now += 10;
      const supportedEvidence = await seed.recordEvidence(
        {
          scopeId,
          content: "Atlas maintenance is Monday.",
          sourceUri: "https://docs.example.com/atlas-maintenance",
        },
        human,
      );
      const supportedOrder = seed.createWorkOrder(
        { scopeId, kind: "extract_graph", operation: { evidenceIds: [supportedEvidence.id] } },
        human,
      );
      now += 10;
      const childNow = now;
      seed.close();

      const repoRoot = resolve(import.meta.dir, "../../..");
      const coreModule = pathToFileURL(
        resolve(import.meta.dir, "../../core/src/index.ts"),
      ).href;
      const workerModule = pathToFileURL(
        resolve(import.meta.dir, "../src/index.ts"),
      ).href;
      const childScriptPath = join(dir, "live100-worker-child.ts");
      const childScript = `
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { CortexEngine } from ${JSON.stringify(coreModule)};
import { SwarmCompilerWorker } from ${JSON.stringify(workerModule)};

const payload = JSON.parse(readFileSync(process.env.LIVE100_PAYLOAD ?? "", "utf8"));
let calls = 0;
let engine;
let ready = false;
const writeResult = (value) => {
  writeFileSync(payload.resultPath, JSON.stringify(value));
};

try {
  engine = new CortexEngine({ dbPath: payload.dbPath, now: () => payload.now });
  engine.db.exec("PRAGMA busy_timeout = 30000");
  writeFileSync(payload.readyPath, "ready");
  ready = true;
  const barrierDeadline = Date.now() + 15000;
  while (!existsSync(payload.startPath)) {
    if (Date.now() > barrierDeadline) throw new Error("worker start barrier timed out");
    await Bun.sleep(5);
  }
  const llm = {
    model: payload.model,
    endpointLabel: payload.endpoint,
    async completeJson() {
      calls += 1;
      return {
        json: {
          operations: [
            {
              operation: "add",
              kind: "fact",
              claimKey: "atlas.maintenance",
              content: "Atlas maintenance is Monday.",
              quotes: ["Atlas maintenance is Monday"],
              entities: [{ name: "Atlas", type: "project" }],
            },
          ],
        },
        usage: { inputTokens: 12, outputTokens: 12 },
      };
    },
  };
  const worker = new SwarmCompilerWorker({
    engine,
    signer: payload.signer,
    llm,
    scopeId: payload.scopeId,
    concurrency: 1,
    maxOrdersPerRun: 1,
    maxTokensPerRun: 100000,
    leaseTtlMs: 60000,
    maxRetriesPerOrder: 0,
  });
  const summary = await worker.runOnce();
  writeResult({
    ok: true,
    calls,
    summary: {
      processed: summary.processed,
      succeeded: summary.succeeded,
      failed: summary.failed,
      beliefsCreated: summary.beliefsCreated,
      stopReason: summary.stopReason,
      receiptKinds: summary.orderReceipts.map((item) => item.kind),
    },
  });
} catch (error) {
  if (!ready) {
    try {
      writeFileSync(payload.readyPath, "failed");
    } catch {
      /* ignore */
    }
  }
  writeResult({
    ok: false,
    calls,
    error: error instanceof Error ? error.message : String(error),
  });
  process.exitCode = 1;
} finally {
  try {
    engine?.close();
  } catch {
    /* ignore */
  }
}
`;
      writeFileSync(childScriptPath, childScript);
      const startPath = join(dir, "start.flag");
      const childEnv = {
        PATH: cliEnv.PATH as string,
        HOME: dir,
        TMPDIR: dir,
        TMP: dir,
        TEMP: dir,
        LANG: "C.UTF-8",
        LC_ALL: "C.UTF-8",
        TZ: "UTC",
        NO_COLOR: "1",
      };

      const launch = (signer: PrincipalKeypair, label: string) => {
        const readyPath = join(dir, `${label}.ready`);
        const resultPath = join(dir, `${label}.result.json`);
        const payloadPath = join(dir, `${label}.payload.json`);
        const payload: ChildPayload = {
          dbPath,
          scopeId,
          signer,
          now: childNow,
          model: "live100-fixture-model",
          endpoint: "mock://live100",
          readyPath,
          startPath,
          resultPath,
        };
        writeFileSync(payloadPath, JSON.stringify(payload));
        const proc = Bun.spawn(
          [process.execPath, "--no-env-file", childScriptPath],
          {
            cwd: repoRoot,
            env: { ...childEnv, LIVE100_PAYLOAD: payloadPath },
            stdin: "ignore",
            stdout: "pipe",
            stderr: "pipe",
          },
        );
        return { proc, readyPath, resultPath };
      };

      const children = [launch(workerA, "a"), launch(workerB, "b")];
      try {
        const barrierDeadline = Date.now() + 20_000;
        while (!(existsSync(children[0]!.readyPath) && existsSync(children[1]!.readyPath))) {
          const failed = children.find((child) => existsSync(child.resultPath));
          if (failed) {
            throw new Error(
              `worker child failed before start barrier: ${readFileSync(failed.resultPath, "utf8")}`,
            );
          }
          if (Date.now() > barrierDeadline) {
            throw new Error("worker children did not reach the start barrier");
          }
          await Bun.sleep(10);
        }
        writeFileSync(startPath, "go");

        const outcomes = await Promise.all(
          children.map(async ({ proc }) => {
            let timedOut = false;
            const timer = setTimeout(() => {
              timedOut = true;
              try {
                proc.kill();
              } catch {
                /* already exited */
              }
            }, 20_000);
            try {
              const [stdout, stderr, exitCode] = await Promise.all([
                new Response(proc.stdout).text(),
                new Response(proc.stderr).text(),
                proc.exited,
              ]);
              return { stdout, stderr, exitCode, timedOut };
            } finally {
              clearTimeout(timer);
            }
          }),
        );
        for (const outcome of outcomes) {
          expect(outcome.timedOut).toBe(false);
          expect(outcome.exitCode, outcome.stderr || outcome.stdout).toBe(0);
        }
      } finally {
        for (const { proc } of children) {
          try {
            proc.kill();
          } catch {
            /* already exited */
          }
        }
        await Promise.allSettled(children.map(({ proc }) => proc.exited));
      }

      const childResults = children.map(
        ({ resultPath }) =>
          JSON.parse(readFileSync(resultPath, "utf8")) as ChildResult,
      );
      for (const result of childResults) {
        expect(result.ok, result.error).toBe(true);
        expect(result.summary).toBeDefined();
      }
      const summaries = childResults.map((result) => result.summary as ChildSummary);
      expect(childResults.reduce((total, result) => total + result.calls, 0)).toBe(1);
      expect(summaries.reduce((total, summary) => total + summary.processed, 0)).toBe(1);
      expect(summaries.reduce((total, summary) => total + summary.succeeded, 0)).toBe(1);
      expect(summaries.reduce((total, summary) => total + summary.failed, 0)).toBe(0);
      expect(summaries.reduce((total, summary) => total + summary.beliefsCreated, 0)).toBe(1);
      const receiptKinds = summaries.flatMap((summary) => summary.receiptKinds);
      expect(receiptKinds.every((kind) => kind === "extract_graph")).toBe(true);
      expect(receiptKinds).not.toContain("custom_live100_kind");
      expect(receiptKinds).not.toContain("learning.consolidate");

      // Independent reopen oracle: exactly one published belief, supported
      // order done, and the older custom/learning orders untouched.
      const verify = trackEngine(new CortexEngine({ dbPath, now: () => childNow }));
      const supportedAfter = verify.getWorkOrder(supportedOrder.id);
      expect(supportedAfter?.status).toBe("done");
      expect(supportedAfter?.result?.operationsAccepted).toBe(1);
      const createdBeliefIds = supportedAfter?.result?.beliefsCreated;
      expect(Array.isArray(createdBeliefIds)).toBe(true);
      expect((createdBeliefIds as unknown[]).length).toBe(1);

      const beliefs = verify.listBeliefs(scopeId);
      expect(beliefs).toHaveLength(1);
      const belief = beliefs[0]!;
      expect(belief.claimKey).toBe("atlas.maintenance");
      expect(belief.content).toBe("Atlas maintenance is Monday.");
      expect(belief.builderModel).toBe("live100-fixture-model");
      expect(belief.builderEndpoint).toBe("mock://live100");
      const why = verify.graphInspect(scopeId, { beliefId: belief.id }).why;
      expect(
        why?.derivedFrom.some(
          (edge) => edge.parentType === "evidence" && edge.parentId === supportedEvidence.id,
        ),
      ).toBe(true);

      const customAfter = verify.getWorkOrder(customOrder.id);
      expect(customAfter?.status).toBe("open");
      expect(customAfter?.attempt ?? 0).toBe(0);
      expect(customAfter?.generation ?? 0).toBe(0);
      expect(customAfter?.leaseOwner).toBeUndefined();
      expect(customAfter?.failureCode).toBeUndefined();
      expect(customAfter?.result).toBeUndefined();

      const learningAfter = verify.getWorkOrder(learningOrderId);
      expect(learningAfter?.status).toBe("open");
      expect(learningAfter?.attempt ?? 0).toBe(0);
      expect(learningAfter?.generation ?? 0).toBe(0);
      expect(learningAfter?.leaseOwner).toBeUndefined();
      expect(learningAfter?.failureCode).toBeUndefined();
      expect(learningAfter?.result).toBeUndefined();
      verify.close();

      // `cortex worker --learning` drains the bounded one-shot learning batch
      // through the same engine with no builder model configured; ordinary and
      // custom work remain exactly as the compiler left them.
      const cliResult = await runCli(
        ["worker", "--learning", "--dir", dir, "--json"],
        { env: cliEnv },
      );
      expect(cliResult.exitCode, `${cliResult.stdout}\n${cliResult.stderr}`).toBe(0);
      const cliLine = cliResult.stdout
        .trim()
        .split(/\r?\n/u)
        .filter((line) => line.trim().length > 0)
        .pop();
      expect(cliLine).toBeDefined();
      const cliPayload = JSON.parse(cliLine ?? "{}") as Record<string, unknown>;
      expect(cliPayload["success"]).toBe(true);

      const repeat = await runCli(
        ["worker", "--learning", "--dir", dir, "--json"],
        { env: cliEnv },
      );
      expect(repeat.exitCode, `${repeat.stdout}\n${repeat.stderr}`).toBe(0);

      const finalVerify = trackEngine(new CortexEngine({ dbPath, now: () => childNow }));
      const learningDone = finalVerify.getWorkOrder(learningOrderId);
      expect(learningDone?.status).toBe("done");
      expect(learningDone?.result).toBeDefined();
      expect(learningDone?.failureCode).toBeUndefined();
      expect(learningDone?.leaseOwner).toBe(human.principalId);
      expect(learningDone?.leaseExpiresAt).toBeUndefined();
      const supportedFinal = finalVerify.getWorkOrder(supportedOrder.id);
      expect(supportedFinal?.status).toBe("done");
      expect(finalVerify.listBeliefs(scopeId)).toHaveLength(1);
      const customFinal = finalVerify.getWorkOrder(customOrder.id);
      expect(customFinal?.status).toBe("open");
      expect(customFinal?.attempt ?? 0).toBe(0);
      expect(customFinal?.failureCode).toBeUndefined();
      expect(customFinal?.leaseOwner).toBeUndefined();
    },
    60_000,
  );
});
