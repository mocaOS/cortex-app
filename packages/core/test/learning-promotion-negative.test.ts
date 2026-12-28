import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CortexEngine, CortexError, generateKeypair, type LearningProfile } from "../src/index.ts";

const dirs: string[] = [];
const engines: CortexEngine[] = [];

function setup(ttlMs = 60_000) {
  const dir = mkdtempSync(join(tmpdir(), "cortex-p91-31-"));
  dirs.push(dir);
  const clock = { now: Date.UTC(2026, 11, 28, 12) };
  const engine = new CortexEngine({ dbPath: join(dir, "cortex.db"), now: () => clock.now });
  engines.push(engine);
  const signer = generateKeypair("human:p91-31", "human");
  engine.registerPrincipal(signer);
  const scopeId = engine.createScope({ id: "scope:p91-31", name: "p91", kind: "team" }, signer).id;
  engine.grantContinuity(scopeId, signer.principalId);
  const profile: LearningProfile = { purposes: ["stage", "promote"], ttlMs, privacy: "reject" };
  engine.configureLearning(scopeId, profile, signer);
  const stage = (eventId: string) =>
    engine.appendLearningEvents({
      scopeId,
      sessionId: "sess-1",
      consent: true,
      events: [{ eventId, sequence: 1, role: "user", content: `note ${eventId}`, timestamp: clock.now, final: true }],
    }, signer);
  return { engine, signer, scopeId, clock, stage };
}

afterEach(() => {
  for (const engine of engines.splice(0)) engine.close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("p91 learning promotion negative", () => {
  test("expired staging cannot be promoted", async () => {
    const { engine, signer, scopeId, clock, stage } = setup();
    const receipt = stage("evt-expiry").receipts[0];
    expect(receipt?.status).toBe("staged");
    const revision = receipt?.revision ?? "";
    expect(revision.length).toBeGreaterThan(0);
    clock.now += 60_001;
    await expect(
      engine.promoteLearningEvent(
        { scopeId, sessionId: "sess-1", eventId: "evt-expiry", revision, consent: true },
        signer,
      ),
    ).rejects.toThrow(CortexError);
  });

  test("authorized replay returns identical promotion refs", async () => {
    const { engine, signer, scopeId, stage } = setup();
    const revision = stage("evt-live").receipts[0]?.revision ?? "";
    const input = { scopeId, sessionId: "sess-1", eventId: "evt-live", revision, consent: true };
    const first = await engine.promoteLearningEvent(input, signer);
    expect(first.duplicate).toBe(false);
    expect(first.evidenceId.length).toBeGreaterThan(0);
    expect(first.workOrderId.length).toBeGreaterThan(0);
    const replay = await engine.promoteLearningEvent(input, signer);
    expect(replay).toEqual({ evidenceId: first.evidenceId, workOrderId: first.workOrderId, duplicate: true });
  });
});
