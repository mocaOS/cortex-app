/**
 * Spec 28 p100-29 negative consumer test — opt-in learning supervisor runtime.
 *
 * Known-bad counterexamples:
 * 1. A disabled (explicit `learningWorker: false`) or omitted opt-in daemon
 *    drains a promoted learning job anyway, or reports it done without a
 *    consolidation effect.
 * 2. `close()` returns while a drain tick is still in flight, or leaves a
 *    timer orphan that keeps calling `engine.drainLearningIntents` after the
 *    server is closed.
 *
 * Matched controls on the same fixture prove the job is runnable: the enabled
 * supervisor completes exactly that open job once, and a mid-tick termination
 * waits for the released drain before resolving without any post-close tick.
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
import { createCortexHttpServer, type CortexHttpServer } from "../src/server.ts";

const NOW = Date.UTC(2026, 11, 28, 12);
const PROFILE: LearningProfile = {
  purposes: ["stage", "promote"],
  ttlMs: 60_000,
  privacy: "minimize",
};
const SESSION_ID = "session:p100-29-supervisor";
const EVENT_ID = "evt-p100-29-supervisor";

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  while (cleanups.length > 0) {
    const cleanup = cleanups.pop();
    if (cleanup === undefined) continue;
    try {
      await cleanup();
    } catch {
      /* cleanup must not hide the assertion */
    }
  }
});

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function bounded<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${label} exceeded ${ms}ms`)), ms);
        (timer as { unref?: () => void }).unref?.();
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

async function waitFor(
  predicate: () => boolean,
  timeoutMs: number,
  label: string,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await sleep(20);
  }
  if (!predicate()) throw new Error(`timed out waiting for ${label}`);
}

interface LearningFixture {
  dir: string;
  engine: CortexEngine;
  signer: PrincipalKeypair;
  scopeId: string;
  workOrderId: string;
}

let fixtureSequence = 0;

async function makeLearningFixture(): Promise<LearningFixture> {
  const dir = mkdtempSync(join(tmpdir(), "cortex-p100-29-supervisor-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const engine = new CortexEngine({ dbPath: join(dir, "cortex.db"), now: () => NOW });
  cleanups.push(() => engine.close());
  const scopeId = `scope:p100-29-supervisor-${++fixtureSequence}`;
  const signer = generateKeypair("human:p100-29-supervisor", "human");
  engine.registerPrincipal(signer);
  engine.createScope({ id: scopeId, name: "p100-29 supervisor", kind: "team" }, signer);
  engine.configureLearning(scopeId, PROFILE, signer);
  engine.grantContinuity(scopeId, signer.principalId);
  const staged = engine.appendLearningEvents(
    {
      scopeId,
      sessionId: SESSION_ID,
      consent: true,
      events: [
        {
          eventId: EVENT_ID,
          sequence: 1,
          role: "user",
          content: "Route ordinary parcels through Blue depot.",
          timestamp: NOW,
          final: true,
        },
      ],
    },
    signer,
  );
  const receipt = staged.receipts[0];
  if (receipt === undefined || receipt.revision === undefined) {
    throw new Error("fixture expected a staged learning receipt with revision");
  }
  const promoted = await engine.promoteLearningEvent(
    {
      scopeId,
      sessionId: SESSION_ID,
      eventId: EVENT_ID,
      revision: receipt.revision,
      consent: true,
    },
    signer,
  );
  const order = engine.getWorkOrder(promoted.workOrderId);
  if (
    order === undefined ||
    order.kind !== "learning.consolidate" ||
    order.status !== "open"
  ) {
    throw new Error("fixture expected one open learning.consolidate work order");
  }
  return { dir, engine, signer, scopeId, workOrderId: promoted.workOrderId };
}

function consolidationObservationCount(engine: CortexEngine, scopeId: string): number {
  try {
    const row = engine.db
      .prepare("SELECT result_json FROM p65_consolidated_observations WHERE scope_id = ?")
      .get(scopeId) as { result_json?: string } | undefined;
    if (typeof row?.result_json !== "string" || row.result_json.length === 0) return 0;
    const parsed = JSON.parse(row.result_json) as { observations?: unknown };
    return Array.isArray(parsed.observations) ? parsed.observations.length : 0;
  } catch {
    return 0;
  }
}

type DrainFn = CortexEngine["drainLearningIntents"];

function patchDrain(
  fixture: LearningFixture,
  replacement: DrainFn,
): void {
  (fixture.engine as unknown as { drainLearningIntents: DrainFn }).drainLearningIntents = replacement;
}

async function startServer(
  fixture: LearningFixture,
  extra: { learningWorker?: boolean },
): Promise<{ server: CortexHttpServer; url: string }> {
  const server = createCortexHttpServer(fixture.engine, fixture.signer, {
    host: "127.0.0.1",
    port: 0,
    defaultScopeId: fixture.scopeId,
    dataDir: fixture.dir,
    ...extra,
  });
  const info = await server.listen(0, "127.0.0.1");
  return { server, url: info.url };
}

describe("p100-29 learning supervisor negative — disable and terminate mid-tick", () => {
  test(
    "disabled and omitted opt-in leave the job open; enabled matched control completes it once",
    async () => {
      const fixture = await makeLearningFixture();
      const originalDrain = fixture.engine.drainLearningIntents.bind(fixture.engine);
      let drainCalls = 0;
      patchDrain(fixture, async (scopeId, limit, signer) => {
        drainCalls += 1;
        return await originalDrain(scopeId, limit, signer);
      });

      // Known-bad counterexample: explicit disable must not start the worker.
      const disabled = await startServer(fixture, { learningWorker: false });
      try {
        const health = await fetch(`${disabled.url}/health`);
        expect(health.status).toBe(200);
        await health.text();
        await sleep(1_150);
        expect(drainCalls).toBe(0);
        expect(fixture.engine.getWorkOrder(fixture.workOrderId)?.status).toBe("open");
        expect(consolidationObservationCount(fixture.engine, fixture.scopeId)).toBe(0);
      } finally {
        await bounded(disabled.server.close(), 3_000, "disabled server close");
      }

      // Known-bad counterexample: opt-in default (omitted) must also stay off.
      const omitted = await startServer(fixture, {});
      try {
        const health = await fetch(`${omitted.url}/health`);
        expect(health.status).toBe(200);
        await health.text();
        await sleep(1_150);
        expect(drainCalls).toBe(0);
        expect(fixture.engine.getWorkOrder(fixture.workOrderId)?.status).toBe("open");
        expect(consolidationObservationCount(fixture.engine, fixture.scopeId)).toBe(0);
      } finally {
        await bounded(omitted.server.close(), 3_000, "omitted-option server close");
      }

      // Matched control: the same open job is drainable once opted in.
      const enabled = await startServer(fixture, { learningWorker: true });
      try {
        await waitFor(
          () =>
            fixture.engine.getWorkOrder(fixture.workOrderId)?.status === "done" &&
            consolidationObservationCount(fixture.engine, fixture.scopeId) > 0,
          8_000,
          "enabled supervisor progress",
        );
        expect(drainCalls).toBeGreaterThanOrEqual(1);
        const order = fixture.engine.getWorkOrder(fixture.workOrderId);
        expect(order?.status).toBe("done");
        expect(order?.result?.kind).toBe("learning.consolidate");
        expect(order?.result?.standing).toBe("proposed");
        expect(Number(order?.result?.observations)).toBeGreaterThan(0);
        expect(consolidationObservationCount(fixture.engine, fixture.scopeId)).toBeGreaterThan(0);
      } finally {
        await bounded(enabled.server.close(), 3_000, "enabled server close");
      }
      const callsAfterClose = drainCalls;
      await sleep(500);
      expect(drainCalls).toBe(callsAfterClose);
    },
    20_000,
  );

  test(
    "mid-tick close awaits the in-flight drain, stops scheduling, and reports no false done state",
    async () => {
      const fixture = await makeLearningFixture();
      const originalDrain = fixture.engine.drainLearningIntents.bind(fixture.engine);
      let drainCalls = 0;
      let firstArgs: { scopeId: string; limit: number; signer: string } | undefined;
      let startedFlag = false;
      let markStarted!: () => void;
      const started = new Promise<void>((resolve) => {
        markStarted = resolve;
      });
      let releaseDrain!: () => void;
      const release = new Promise<void>((resolve) => {
        releaseDrain = resolve;
      });
      let markDrainFinished!: () => void;
      const drainFinished = new Promise<void>((resolve) => {
        markDrainFinished = resolve;
      });
      let drainFinishedFlag = false;

      patchDrain(fixture, async (scopeId, limit, signer) => {
        drainCalls += 1;
        if (drainCalls === 1) {
          firstArgs = { scopeId, limit, signer: signer.principalId };
          startedFlag = true;
          markStarted();
          await release;
        }
        try {
          return await originalDrain(scopeId, limit, signer);
        } finally {
          if (drainCalls === 1) {
            drainFinishedFlag = true;
            markDrainFinished();
          }
        }
      });

      const server = createCortexHttpServer(fixture.engine, fixture.signer, {
        host: "127.0.0.1",
        port: 0,
        defaultScopeId: fixture.scopeId,
        dataDir: fixture.dir,
        learningWorker: true,
      });

      let closeSettled = false;
      let closeStarted = false;
      let closePromise: Promise<void> | undefined;
      try {
        // Starts only at listen: constructing the handle must not schedule work.
        await sleep(200);
        expect(drainCalls).toBe(0);
        expect(fixture.engine.getWorkOrder(fixture.workOrderId)?.status).toBe("open");
        expect(consolidationObservationCount(fixture.engine, fixture.scopeId)).toBe(0);

        const info = await server.listen(0, "127.0.0.1");
        const health = await fetch(`${info.url}/health`);
        expect(health.status).toBe(200);
        await health.text();

        await bounded(started, 5_000, "supervisor first drain tick");
        expect(drainCalls).toBe(1);
        expect(firstArgs?.scopeId).toBe(fixture.scopeId);
        expect(Number.isInteger(firstArgs?.limit)).toBe(true);
        expect(firstArgs?.limit).toBeGreaterThanOrEqual(1);
        expect(firstArgs?.limit).toBeLessThanOrEqual(100);
        expect(firstArgs?.signer).toBe(fixture.signer.principalId);

        // Mid-tick blocked before the drain publishes: still open, never done.
        expect(fixture.engine.getWorkOrder(fixture.workOrderId)?.status).toBe("open");
        expect(consolidationObservationCount(fixture.engine, fixture.scopeId)).toBe(0);

        // Known-bad counterexample: an immediate close resolves while the tick
        // is still running and leaves it orphaned after shutdown.
        closeStarted = true;
        closePromise = server.close().finally(() => {
          closeSettled = true;
        });
        await sleep(120);
        expect(closeSettled).toBe(false);
        expect(drainFinishedFlag).toBe(false);
        expect(fixture.engine.getWorkOrder(fixture.workOrderId)?.status).toBe("open");
        expect(consolidationObservationCount(fixture.engine, fixture.scopeId)).toBe(0);

        releaseDrain();
        await bounded(drainFinished, 3_000, "released drain completion");
        await bounded(closePromise, 3_000, "mid-tick server close");
        expect(closeSettled).toBe(true);
        expect(drainFinishedFlag).toBe(true);
        expect(drainCalls).toBe(1);

        // Released tick completed legitimately: done only with a real effect.
        const order = fixture.engine.getWorkOrder(fixture.workOrderId);
        expect(order?.status).toBe("done");
        expect(order?.result?.kind).toBe("learning.consolidate");
        expect(consolidationObservationCount(fixture.engine, fixture.scopeId)).toBeGreaterThan(0);

        // No orphan timer may publish again after close resolved.
        const callsAtClose = drainCalls;
        const statusAtClose = fixture.engine.getWorkOrder(fixture.workOrderId)?.status;
        const observationsAtClose = consolidationObservationCount(fixture.engine, fixture.scopeId);
        await sleep(1_150);
        expect(drainCalls).toBe(callsAtClose);
        expect(fixture.engine.getWorkOrder(fixture.workOrderId)?.status).toBe(statusAtClose);
        expect(consolidationObservationCount(fixture.engine, fixture.scopeId)).toBe(observationsAtClose);
      } finally {
        releaseDrain();
        if (startedFlag) {
          await bounded(drainFinished, 3_000, "drain cleanup").catch(() => undefined);
        }
        if (closePromise !== undefined) {
          if (!closeSettled) {
            await bounded(closePromise, 3_000, "mid-tick close cleanup").catch(() => undefined);
          }
        } else if (!closeStarted) {
          await bounded(server.close(), 3_000, "mid-tick fallback close").catch(() => undefined);
        }
      }
    },
    20_000,
  );
});
