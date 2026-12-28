import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CortexEngine, generateKeypair } from "../src/index.ts";
import { ensureLearningEvents, getLearningEvent } from "../src/learning-events.ts";
const T0 = 1_790_000_000_000;
const dirs: string[] = [];
const engines: CortexEngine[] = [];
afterEach(() => {
  for (const engine of engines.splice(0)) { try { engine.close(); } catch {} }
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
describe("p91 delivery learning events", () => {
  test("identical replay after reopen is duplicate and same-ID mutation requires revision", () => {
    const dir = mkdtempSync(join(tmpdir(), "cortex-p91-events-"));
    dirs.push(dir);
    const dbPath = join(dir, "cortex.db");
    const clock = { now: T0 };
    const human = generateKeypair("human:p91-delivery", "human");
    const open = () => {
      const next = new CortexEngine({ dbPath, now: () => clock.now }); engines.push(next); return next;
    };
    let engine = open();
    ensureLearningEvents(engine);
    engine.registerPrincipal(human);
    const scope = engine.createScope({ name: "p91 delivery", kind: "private" }, human);
    const configured = engine.configureLearning(scope.id, { purposes: ["stage", "promote"], ttlMs: 60_000, privacy: "minimize" }, human);
    expect([configured.changed, typeof configured.revision]).toEqual([true, "string"]);
    engine.grantContinuity(scope.id, human.principalId);
    const event1 = { eventId: "evt-1", sequence: 1, role: "user" as const, content: "Blue depot handles ordinary parcels.", timestamp: T0, speakerId: "speaker:alice", final: true as const };
    const event2 = { eventId: "evt-2", sequence: 2, role: "assistant" as const, content: "Green depot is under consideration.", timestamp: T0 + 1_000, final: true as const };
    const batch = { scopeId: scope.id, sessionId: "sess-p91", consent: true as const, events: [event1, event2] };
    const first = engine.appendLearningEvents(batch, human);
    expect(first.cursor).toBe(2);
    expect(first.receipts.map((r) => `${r.eventId}:${r.status}`)).toEqual(["evt-1:staged", "evt-2:staged"]);
    const [r1, r2] = first.receipts;
    expect([r1?.revision, r2?.revision].every((rev) => typeof rev === "string" && /^[0-9a-f]{64}$/.test(rev))).toBe(true);
    expect(r1?.revision).not.toBe(r2?.revision);
    expect([engine.listEvidence(scope.id).length, engine.listWorkOrders(scope.id).length]).toEqual([0, 0]);
    engine.close();
    clock.now = T0 + 5_000;
    engine = open();
    const replay = engine.appendLearningEvents(batch, human);
    expect(replay.cursor).toBe(2);
    expect(replay.receipts.map((r) => [r.eventId, r.status, r.revision])).toEqual([
      ["evt-1", "duplicate", r1?.revision], ["evt-2", "duplicate", r2?.revision],
    ]);
    const row = getLearningEvent(engine, scope.id, human.principalId, "sess-p91", "evt-1");
    expect(row).toMatchObject({ scope_id: scope.id, producer: human.principalId, session_id: "sess-p91", event_id: "evt-1",
      sequence: 1, revision: r1?.revision, role: "user", speaker_id: "speaker:alice", expires_at: T0 + 60_000 });
    expect(typeof row?.capture_key).toBe("string");
    expect(JSON.stringify(row)).not.toContain("Blue depot");
    const columns = engine.writeGateway.all<{ name: string }>("PRAGMA table_info(learning_events)").map((c) => c.name);
    expect(columns).toEqual(expect.arrayContaining(["scope_id", "producer", "session_id", "event_id", "sequence", "revision", "role", "speaker_id", "capture_key", "expires_at"]));
    expect(columns.filter((name) => /content|raw|text/.test(name))).toEqual([]);
    const mutated = { ...batch, events: [{ ...event1, content: "Blue depot handles all parcels." }] };
    const conflict = engine.appendLearningEvents(mutated, human);
    expect(conflict.cursor).toBe(2);
    expect(conflict.receipts.map((r) => `${r.eventId}:${r.status}`)).toEqual(["evt-1:revision_required"]);
    const unchanged = getLearningEvent(engine, scope.id, human.principalId, "sess-p91", "evt-1");
    expect([unchanged?.revision, unchanged?.sequence]).toEqual([r1?.revision, 1]);
  });
});
