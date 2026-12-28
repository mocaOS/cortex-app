import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CortexEngine, generateKeypair, learningSourceUri, segmentSessionTurns, toCaptureTurn } from "../src/index.ts";

const T0 = 1_767_000_000_000;
const dirs: string[] = [];
afterAll(() => { for (const dir of dirs) rmSync(dir, { recursive: true, force: true }); });
type LearningTurn = Parameters<typeof toCaptureTurn>[0];
const makeTurn = (eventId: string, sequence: number, role: "user" | "tool", content: string, speakerId: string): LearningTurn => ({ eventId, sequence, role, content, timestamp: T0 + sequence, speakerId, final: true });
const mapped = (role: "user" | "tool", eventId: string, sequence: number, content: string, producer = "producer-a", sessionId = "session-1") => toCaptureTurn(makeTurn(eventId, sequence, role, content, role === "tool" ? "tool:router" : "person:alice"), producer, sessionId);
describe("p91-29 provenance negative: tool echo cannot become user preference", () => {
  test("toCaptureTurn keeps tool role and scope-isolates replay identity", () => {
    const pref = "I prefer Green for refrigerated parcels.";
    const user = mapped("user", "ev-u", 1, pref);
    const echo = mapped("tool", "ev-t", 2, '{"tool":"route"}');
    expect(user.sessionId).toBe(echo.sessionId); expect(user.sessionId).not.toBe("session-1");
    expect(echo.role).toBe("tool"); expect(echo.turnIndex).toBe(2); expect(echo.timestamp).toBe(T0 + 2);
    expect(echo.harnessId).toBe("producer-a"); expect(echo.harnessId).not.toBe("tool:router");
    expect(echo.taskKey).toBe(user.taskKey);
    expect(mapped("user", "ev-u", 1, pref, "producer-b").sessionId).not.toBe(user.sessionId);
    expect(mapped("user", "ev-u", 1, pref, "producer-a", "session-2").sessionId).not.toBe(user.sessionId);
    expect(mapped("user", "ev-u", 1, pref, "a", "b/c").sessionId).not.toBe(mapped("user", "ev-u", 1, pref, "a/b", "c").sessionId);
    expect(segmentSessionTurns([user, echo]).assignments[1]?.boundaryReason).toBe("continuation");
  });
  test("learningSourceUri deterministically encodes each segment", () => {
    const uri = learningSourceUri("scope/one", "producer/a", "session:1", "ev/1");
    expect(uri).toBe(learningSourceUri("scope/one", "producer/a", "session:1", "ev/1"));
    for (const s of ["scope/one", "producer/a", "session:1", "ev/1"]) expect(uri).toContain(encodeURIComponent(s));
    const variants: Array<[string, string, string, string]> = [["scope/two", "producer/a", "session:1", "ev/1"], ["scope/one", "producer/b", "session:1", "ev/1"], ["scope/one", "producer/a", "session:2", "ev/1"], ["scope/one", "producer/a", "session:1", "ev/2"], ["scope/one", "a", "b/c", "ev/1"]];
    for (const [scopeId, producer, sessionId, eventId] of variants) expect(learningSourceUri(scopeId, producer, sessionId, eventId)).not.toBe(uri);
  });
  test("public capture/promote keeps tool echo untrusted and speakers separate from signer", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cortex-p91-29-")); dirs.push(dir);
    const engine = new CortexEngine({ dbPath: join(dir, "learning.db"), now: () => T0 });
    const signer = generateKeypair("human:p91-29", "human"); engine.registerPrincipal(signer);
    const scopeId = engine.createScope({ name: "p91-29 provenance", kind: "private" }, signer).id;
    engine.configureLearning(scopeId, { purposes: ["stage", "promote"], ttlMs: 60_000, privacy: "minimize" }, signer);
    engine.grantContinuity(scopeId, signer.principalId);
    const sessionId = "session-provenance", content = "I prefer Green for refrigerated parcels.";
    const events = [makeTurn("ev-alice", 1, "user", content, "person:alice"), makeTurn("ev-bob", 2, "user", content, "person:bob"), makeTurn("ev-tool", 3, "tool", content, "tool:router")];
    const appended = engine.appendLearningEvents({ scopeId, sessionId, consent: true, events }, signer);
    expect(appended.cursor).toBe(3); expect(appended.receipts.map((r) => r.status)).toEqual(["staged", "staged", "staged"]);
    const seen: Array<{ id: string; role: unknown; speaker: unknown }> = [];
    for (const [index, receipt] of appended.receipts.entries()) {
      const revision = receipt.revision; expect(typeof revision).toBe("string"); if (typeof revision !== "string") continue;
      const out = await engine.promoteLearningEvent({ scopeId, sessionId, eventId: receipt.eventId, revision, consent: true }, signer);
      expect(out.duplicate).toBe(false);
      const evidence = engine.getEvidence(out.evidenceId); expect(evidence).toBeDefined(); if (!evidence) continue;
      const meta = evidence.metadata as Record<string, unknown> | undefined;
      const learning = meta?.learning as { role?: unknown; speakerId?: unknown } | undefined;
      const expected = events[index]!;
      expect(evidence.integrity).toBe("untrusted_external"); expect(meta?.instruction).toBe(false); expect(meta?.untrustedData).toBe(true);
      expect(learning?.role).toBe(expected.role); expect(learning?.speakerId).toBe(expected.speakerId);
      expect(evidence.recordedBy).toBe(signer.principalId); expect(evidence.assertedBy).toBe(signer.principalId);
      expect(evidence.sourceUri).toBe(learningSourceUri(scopeId, signer.principalId, sessionId, receipt.eventId));
      seen.push({ id: evidence.id, role: learning?.role, speaker: learning?.speakerId });
    }
    expect(new Set(seen.map((x) => x.id)).size).toBe(3);
    expect(seen.find((x) => x.role === "tool")?.speaker).toBe("tool:router");
    expect(seen.filter((x) => x.role === "user").map((x) => x.speaker).sort()).toEqual(["person:alice", "person:bob"]);
  });
});
