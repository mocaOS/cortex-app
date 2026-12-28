import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CortexEngine, CortexError, SessionCaptureManager, generateKeypair } from "../src/index.ts";
import { requireLearningPurpose } from "../src/learning-admission.ts";
const NOW = 1_770_000_000_000;
const dirs: string[] = [];
afterAll(() => { for (const dir of dirs) rmSync(dir, { recursive: true, force: true }); });
const changes = (e: CortexEngine) => Number((e.db.prepare("SELECT total_changes() AS n").get() as { n: number | bigint }).n);
const ev = (content: string, eventId = "ev-1") => ({ eventId, sequence: 1, role: "user" as const, content, timestamp: NOW, final: true });
const profile = (purposes: Array<"stage" | "promote" | "outcome" | "share" | "inference">) => ({ purposes, ttlMs: 60000, privacy: "reject" as const });
const errorText = (e: unknown) => JSON.stringify({ message: (e as Error).message, details: (e as CortexError).details });
function setup() {
  const dir = mkdtempSync(join(tmpdir(), "cortex-p91-26-"));
  dirs.push(dir);
  const engine = new CortexEngine({ dbPath: join(dir, "cortex.db"), now: () => NOW });
  const human = generateKeypair("human:p91-26", "human"); engine.registerPrincipal(human);
  return { engine, human, scopeId: engine.createScope({ id: "scope:p91-26", name: "p91-26", kind: "private" }, human).id };
}
test("learning consent fails closed on identity, purpose, denial and revocation", async () => {
  const { engine, human, scopeId } = setup();
  try {
    engine.configureLearning(scopeId, profile(["stage"]), human); engine.grantContinuity(scopeId, human.principalId);
    const base = changes(engine);
    expect(requireLearningPurpose(engine, scopeId, human, "stage", true).purposes).toContain("stage");
    expect(changes(engine)).toBe(base);
    for (const bad of [false, undefined, null, 1, "true", {}, []]) {
      expect(() => requireLearningPurpose(engine, scopeId, human, "stage", bad)).toThrow(CortexError);
      let badError: unknown;
      try { engine.appendLearningEvents({ scopeId, sessionId: "s1", consent: bad as true, events: [ev("bad consent secret")] }, human); } catch (caught) { badError = caught; }
      expect(badError).toBeInstanceOf(CortexError);
      expect(errorText(badError)).not.toContain("bad consent secret");
    }
    expect(changes(engine)).toBe(base);
    expect(() => requireLearningPurpose(engine, scopeId, human, "promote", true)).toThrow(CortexError);
    const ghost = generateKeypair("human:p91-26-ghost", "human"); engine.grantContinuity(scopeId, ghost.principalId);
    expect(() => requireLearningPurpose(engine, scopeId, ghost, "stage", true)).toThrow(CortexError);
    const outsider = generateKeypair("human:p91-26-outsider", "human"); engine.registerPrincipal(outsider);
    expect(() => requireLearningPurpose(engine, scopeId, outsider, "stage", true)).toThrow(CortexError);
    engine.grantContinuity(scopeId, outsider.principalId);
    expect(requireLearningPurpose(engine, scopeId, outsider, "stage", true).purposes).toContain("stage");
    const capture = new SessionCaptureManager(engine, { signer: human }); capture.revokeConsent(scopeId);
    const deniedAt = changes(engine);
    expect(() => requireLearningPurpose(engine, scopeId, human, "stage", true)).toThrow(CortexError);
    expect(changes(engine)).toBe(deniedAt);
    capture.grantConsent(scopeId);
    engine.configureLearning(scopeId, profile(["stage", "promote"]), human);
    const secret = "blue route secret turn";
    const staged = engine.appendLearningEvents({ scopeId, sessionId: "s1", consent: true, events: [ev(secret)] }, human);
    expect(staged.cursor).toBe(1);
    expect(staged.receipts[0]?.status).toBe("staged");
    expect(typeof staged.receipts[0]?.revision).toBe("string");
    engine.revokeContinuity(scopeId, human.principalId);
    const revokedAt = changes(engine);
    expect(() => requireLearningPurpose(engine, scopeId, human, "promote", true)).toThrow(CortexError);
    let error: unknown;
    try { await engine.promoteLearningEvent({ scopeId, sessionId: "s1", eventId: "ev-1", revision: staged.receipts[0]?.revision as string, consent: true }, human); } catch (caught) { error = caught; }
    expect(error).toBeInstanceOf(CortexError);
    expect(errorText(error)).not.toContain(secret);
    expect(changes(engine)).toBe(revokedAt);
    expect(engine.listEvidence(scopeId)).toHaveLength(0);
    expect(engine.listWorkOrders(scopeId)).toHaveLength(0);
  } finally { engine.close(); }
});
