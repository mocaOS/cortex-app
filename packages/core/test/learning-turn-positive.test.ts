import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CortexEngine, SessionCaptureManager, generateKeypair } from "../src/index.ts";
import { learningSourceUri, toCaptureTurn } from "../src/learning-turn.ts";

const T0 = 1_767_000_000_000;
const dir = mkdtempSync(join(tmpdir(), "cortex-p91-21-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe("p91-21 learning-turn positive control", () => {
  test("toCaptureTurn isolates producer/session identity and preserves tool role", () => {
    const turn = { eventId: "e1", sequence: 1, role: "tool" as const, content: "same wording", timestamp: T0, speakerId: "tool:search", final: true as const };
    const a = toCaptureTurn(turn, "producer/a", "session one");
    const replay = toCaptureTurn(turn, "producer/a", "session one");
    const otherProducer = toCaptureTurn(turn, "producer-b", "session one");
    const otherSession = toCaptureTurn(turn, "producer/a", "session two");
    expect(a).toMatchObject({ turnIndex: 1, role: "tool", content: "same wording", timestamp: T0, harnessId: "producer/a" });
    expect(a.sessionId).not.toBe("session one");
    expect(a.sessionId).toBe(replay.sessionId);
    expect(a.sessionId).not.toBe(otherProducer.sessionId);
    expect(a.sessionId).not.toBe(otherSession.sessionId);
    const uri = learningSourceUri("scope:one/two", "producer/a", "session one", "e1");
    expect(uri).toBe(learningSourceUri("scope:one/two", "producer/a", "session one", "e1"));
    expect(uri).not.toBe(learningSourceUri("scope:one/two", "producer/a", "session one", "e2"));
    expect(uri).toContain(encodeURIComponent("scope:one/two"));
    expect(uri).toContain(encodeURIComponent("producer/a"));
  });

  test("two speakers with identical wording and a tool turn promote separately under one signer", async () => {
    const engine = new CortexEngine({ dbPath: join(dir, "cortex.db"), now: () => T0 + 10 });
    const human = generateKeypair("human:p91-21", "human");
    engine.registerPrincipal(human);
    const scope = engine.createScope({ name: "learning-turn", kind: "private" }, human);
    engine.grantContinuity(scope.id, human.principalId);
    engine.configureLearning(scope.id, { purposes: ["stage", "promote"], ttlMs: 60000, privacy: "reject" }, human);
    const content = "Refrigerated parcels go to Green.";
    const sessionId = "shared-session";
    const appended = engine.appendLearningEvents({ scopeId: scope.id, sessionId, consent: true, events: [
      { eventId: "e1", sequence: 1, role: "user", content, timestamp: T0, speakerId: "human:alice", final: true },
      { eventId: "e2", sequence: 2, role: "user", content, timestamp: T0, speakerId: "human:bob", final: true },
      { eventId: "e3", sequence: 3, role: "tool", content, timestamp: T0 + 1, speakerId: "tool:search", final: true },
    ] }, human);
    expect(appended.cursor).toBe(3);
    expect(appended.receipts.map((r) => r.status)).toEqual(["staged", "staged", "staged"]);
    const stored = new SessionCaptureManager(engine).listTurns(scope.id);
    expect(stored.map((t) => t.role)).toEqual(["user", "user", "tool"]);
    const promoted = [];
    for (const receipt of appended.receipts) {
      if (receipt.revision === undefined) throw new Error("missing revision");
      promoted.push(await engine.promoteLearningEvent({ scopeId: scope.id, sessionId, eventId: receipt.eventId, revision: receipt.revision, consent: true }, human));
    }
    expect(new Set(promoted.map((p) => p.evidenceId)).size).toBe(3);
    expect(promoted.every((p) => p.workOrderId.length > 0 && p.duplicate === false)).toBe(true);
    const evidence = promoted.map((p) => engine.getEvidence(p.evidenceId));
    const [alice, bob, tool] = evidence;
    if (!alice || !bob || !tool) throw new Error("missing promoted evidence");
    expect(alice.metadata).toMatchObject({ instruction: false, untrustedData: true, learning: { role: "user", speakerId: "human:alice" } });
    expect(bob.metadata).toMatchObject({ instruction: false, untrustedData: true, learning: { role: "user", speakerId: "human:bob" } });
    expect(tool.metadata).toMatchObject({ instruction: false, untrustedData: true, learning: { role: "tool", speakerId: "tool:search" } });
    for (const record of evidence) {
      expect(record?.status).toBe("active");
      expect(record?.recordedBy).toBe(human.principalId);
    }
    engine.close();
  });
});
