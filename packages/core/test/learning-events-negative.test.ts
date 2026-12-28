import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CortexEngine, generateKeypair } from "../src/index.ts";
import { appendLearningEvents, ensureLearningEvents, getLearningEvent } from "../src/learning-events.ts";
const T0 = 1_700_000_000_000;
const dirs: string[] = [];
afterAll(() => { for (const dir of dirs) rmSync(dir, { recursive: true, force: true }); });
describe("p91-27 learning delivery negative", () => {
  test("identical retry after reopen duplicates; same-ID mutation requires revision without overwrite", () => {
    const dir = mkdtempSync(join(tmpdir(), "cortex-p91-27-")), dbPath = join(dir, "cortex.db"), clock = { value: T0 };
    dirs.push(dir);
    let engine = new CortexEngine({ dbPath, now: () => clock.value });
    try {
      const human = generateKeypair("human:p91-27", "human");
      engine.registerPrincipal(human);
      const scopeId = engine.createScope({ name: "p91-27 delivery", kind: "private" }, human).id;
      engine.grantContinuity(scopeId, human.principalId);
      engine.configureLearning(scopeId, { purposes: ["stage", "promote"], ttlMs: 60_000, privacy: "minimize" }, human);
      ensureLearningEvents(engine);
      const sessionId = "sess-p91-27", otherSession = "sess-p91-27-control";
      const event = { eventId: "evt-1", sequence: 1, role: "user" as const, content: "Refrigerated parcels route to Green after 18:00.", timestamp: T0, speakerId: "speaker:dispatch-1", final: true as const };
      const batch = { scopeId, sessionId, consent: true as const, events: [event] };
      const first = appendLearningEvents(engine, batch, human);
      expect(first.cursor).toBe(1);
      expect(first.receipts[0]?.status).toBe("staged");
      const revision = first.receipts[0]?.revision;
      expect(revision).toMatch(/^[0-9a-f]{64}$/);
      const stored = getLearningEvent(engine, scopeId, human.principalId, sessionId, event.eventId);
      expect(stored).toMatchObject({
        scope_id: scopeId, producer: human.principalId, session_id: sessionId, event_id: event.eventId,
        sequence: 1, revision, role: "user", speaker_id: "speaker:dispatch-1", expires_at: T0 + 60_000,
      });
      expect(typeof stored?.capture_key).toBe("string");
      const originalKey = stored?.capture_key;
      // Counterfactual: changed text is admissible under a fresh event ID.
      const control = appendLearningEvents(engine, { scopeId, sessionId: otherSession, consent: true, events: [{ ...event, content: "Ordinary parcels route to Blue." }] }, human);
      expect(control.receipts[0]?.status).toBe("staged");
      expect(control.receipts[0]?.revision).not.toBe(revision);
      // Restart: exact retry replays the original acknowledgment.
      engine.close();
      engine = new CortexEngine({ dbPath, now: () => clock.value });
      ensureLearningEvents(engine);
      const replay = appendLearningEvents(engine, batch, human);
      expect(replay.cursor).toBe(1);
      expect(replay.receipts[0]).toMatchObject({ eventId: event.eventId, status: "duplicate", revision });
      // Same event ID with changed payload conflicts and leaves stored reference intact.
      const mutated = appendLearningEvents(engine, { scopeId, sessionId, consent: true, events: [{ ...event, content: "Ordinary parcels route to Blue." }] }, human);
      expect(mutated.cursor).toBe(1);
      expect(mutated.receipts[0]?.status).toBe("revision_required");
      const after = getLearningEvent(engine, scopeId, human.principalId, sessionId, event.eventId);
      expect(after).toMatchObject({ sequence: 1, revision, capture_key: originalKey, role: "user", speaker_id: "speaker:dispatch-1" });
      expect(after).not.toHaveProperty("content");
      expect(appendLearningEvents(engine, batch, human).receipts[0]).toMatchObject({ status: "duplicate", revision });
    } finally { try { engine.close(); } catch {} rmSync(dir, { recursive: true, force: true }); }
  });
});
