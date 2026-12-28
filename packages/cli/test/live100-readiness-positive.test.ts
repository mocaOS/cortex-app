/**
 * p100-23 positive consumer — learning readiness reports healthy only after
 * actual learning progress has been observed in both selected scopes.
 *
 * Independent fixture: a disposable real SQLite store, two private scopes, real
 * consented learning event promotion and real bounded drain in each scope. No
 * readiness helper writes are seeded by hand.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "bun:test";
import {
  CortexEngine,
  DEFAULT_PRIVATE_SCOPE_ID,
  generateKeypair,
  type PrincipalKeypair,
} from "@mocaos/cortex-core";
import {
  createCortexHttpServer,
  type CortexHttpServer,
} from "../src/index.ts";
import { readLearningReadiness } from "../src/p97-learning-readiness.ts";

type Json = Record<string, any>;

const A = "scope:live100-readiness-positive-a";
const B = "scope:live100-readiness-positive-b";
const CONTENT_A = "Route ordinary parcels through the Blue depot.";
const CONTENT_B = "Route refrigerated parcels through the Green depot.";

function jsonResponse(text: string): Json {
  return text.trim().length > 0 ? (JSON.parse(text) as Json) : {};
}

describe("live100 readiness positive — healthy after actual progress across both scopes", () => {
  test("both scopes become ready only after real drain progress in each and stay content-free", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cortex-live100-readiness-positive-"));
    const baseNow = Date.UTC(2026, 11, 28, 12);
    let clock = baseNow;
    const engine = new CortexEngine({ dbPath: join(dir, "cortex.db"), now: () => clock });
    let server: CortexHttpServer | undefined;

    try {
      const signer: PrincipalKeypair = generateKeypair("human:live100-readiness-positive", "human");
      engine.registerPrincipal(signer);
      for (const scopeId of [A, B]) {
        engine.createScope({ id: scopeId, name: scopeId, kind: "private" }, signer);
        engine.configureLearning(
          scopeId,
          { purposes: ["stage", "promote"], ttlMs: 60_000, privacy: "reject" },
          signer,
        );
        engine.grantContinuity(scopeId, signer.principalId);
      }

      const actualProgress = async (
        scopeId: string,
        suffix: string,
        content: string,
      ): Promise<void> => {
        const sessionId = `session:live100-readiness-${suffix}`;
        const eventId = `event:live100-readiness-${suffix}`;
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
                timestamp: clock,
                final: true,
              },
            ],
          },
          signer,
        );
        const receipt = staged.receipts[0];
        expect(receipt?.status).toBe("staged");
        if (!receipt || typeof receipt.revision !== "string") {
          throw new Error("staged learning event did not produce a revision");
        }
        const promoted = await engine.promoteLearningEvent(
          { scopeId, sessionId, eventId, revision: receipt.revision, consent: true },
          signer,
        );
        const drained = await engine.drainLearningIntents(scopeId, 10, signer);
        expect(drained.failed).toEqual([]);
        expect(drained.processed).toBe(1);
        expect(engine.getWorkOrder(promoted.workOrderId)?.status).toBe("done");
      };

      server = createCortexHttpServer(engine, signer, {
        host: "127.0.0.1",
        defaultScopeId: DEFAULT_PRIVATE_SCOPE_ID,
        dataDir: dir,
      });
      const get = async (path: string): Promise<{ status: number; body: Json; text: string }> => {
        const response = await server!.handle(
          new Request(`http://127.0.0.1${path}`, { method: "GET" }),
        );
        const text = await response.text();
        return { status: response.status, body: jsonResponse(text), text };
      };
      const totalChanges = (): number =>
        Number(
          (engine.db.prepare("SELECT total_changes() AS n").get() as { n: number | bigint }).n,
        );

      // Only scope A has made real progress so far.
      await actualProgress(A, "a", CONTENT_A);
      const aOnly = readLearningReadiness({ db: engine.db, scopeIds: [A], nowMs: clock });
      expect(aOnly).toMatchObject({
        ready: true,
        state: "ready",
        terminalFailures: 0,
        dirtySections: 0,
        oldestQueuedAgeMs: null,
        nextRetryAtMs: null,
        reasons: [],
      });
      expect(typeof aOnly.lastSuccessfulDrainMs).toBe("number");

      // Explicit scope clipping still works, while an unprogressed B stays unknown.
      const bBefore = readLearningReadiness({ db: engine.db, scopeIds: [B], nowMs: clock });
      expect(bBefore.ready).toBe(false);
      expect(bBefore.state).toBe("unknown");
      const combinedBefore = readLearningReadiness({
        db: engine.db,
        scopeIds: [A, B],
        nowMs: clock,
      });
      expect(combinedBefore.ready).toBe(false);
      expect(combinedBefore.state).toBe("unknown");

      // Warm the public liveness cache while B is still unknown; a fresh A must
      // not make the combined answer ready.
      const healthBefore = await get("/health");
      expect(healthBefore.status).toBe(200);
      expect(healthBefore.body["learningReadiness"]).toMatchObject({
        ready: false,
        state: "unknown",
      });

      // Scope B now also makes real progress through an external engine commit.
      clock = baseNow + 2_000;
      await actualProgress(B, "b", CONTENT_B);

      const combined = readLearningReadiness({
        db: engine.db,
        scopeIds: [A, B],
        nowMs: clock,
      });
      expect(combined).toMatchObject({
        ready: true,
        state: "ready",
        terminalFailures: 0,
        dirtySections: 0,
        oldestQueuedAgeMs: null,
        nextRetryAtMs: null,
        reasons: [],
      });
      expect(typeof combined.lastSuccessfulDrainMs).toBe("number");
      expect(combined.lastSuccessfulDrainMs).not.toBeNull();
      expect(clock - (combined.lastSuccessfulDrainMs as number)).toBeLessThanOrEqual(30_000);

      // Both per-scope projections and the combined projection agree.
      const aReady = readLearningReadiness({ db: engine.db, scopeIds: [A], nowMs: clock });
      const bReady = readLearningReadiness({ db: engine.db, scopeIds: [B], nowMs: clock });
      expect(aReady).toMatchObject({ ready: true, state: "ready" });
      expect(bReady).toMatchObject({ ready: true, state: "ready" });

      // The readiness read itself performs zero writes.
      const baseline = totalChanges();
      readLearningReadiness({ db: engine.db, scopeIds: [A, B], nowMs: clock });
      expect(totalChanges()).toBe(baseline);

      // Health and jobs reflect the committed progress (no stale cache) and the
      // reactor stays read-only on a warm probe.
      const healthBaseline = totalChanges();
      const healthAfter = await get("/health");
      expect(totalChanges()).toBe(healthBaseline);
      expect(healthAfter.status).toBe(200);
      expect(healthAfter.body["learningReadiness"]).toMatchObject({
        ready: true,
        state: "ready",
        reasons: [],
        terminalFailures: 0,
        dirtySections: 0,
      });
      const jobsAfter = await get("/v1/jobs?kind=work");
      expect(jobsAfter.status).toBe(200);
      expect(jobsAfter.body["learningReadiness"]).toMatchObject({
        ready: true,
        state: "ready",
        reasons: [],
      });

      // Content-free projection: no evidence text, temp path or internal reason text.
      const serialized = JSON.stringify(combined);
      expect(serialized).not.toContain(CONTENT_A);
      expect(serialized).not.toContain(CONTENT_B);
      expect(serialized).not.toContain(tmpdir());
      const healthSerialized = JSON.stringify(healthAfter.body["learningReadiness"]);
      expect(healthSerialized).not.toContain(CONTENT_A);
      expect(healthSerialized).not.toContain(CONTENT_B);
      expect(healthSerialized).not.toContain(tmpdir());
    } finally {
      if (server !== undefined) await server.close().catch(() => undefined);
      engine.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
