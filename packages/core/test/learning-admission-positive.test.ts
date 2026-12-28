import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CortexEngine, CortexError, SessionCaptureManager, generateKeypair } from "../src/index.ts";
import { requireLearningPurpose } from "../src/learning-admission.ts";
type Purpose = "stage" | "promote" | "outcome" | "share" | "inference";
const T0 = 1_767_000_000_000, dir = mkdtempSync(join(tmpdir(), "p91-admission-")), clock = { value: T0 };
const engine = new CortexEngine({ dbPath: join(dir, "cortex.db"), now: () => clock.value });
const human = generateKeypair("human:p91-admission", "human"), outsider = generateKeypair("human:p91-outsider", "human"), unregistered = generateKeypair("human:p91-unregistered", "human");
engine.registerPrincipal(human); engine.registerPrincipal(outsider); let scopeCount = 0;
function newScope(purposes: Purpose[] = ["stage", "promote"]): string {
  const scopeId = engine.createScope({ name: `p91-admission-${++scopeCount}`, kind: "private" }, human).id;
  expect(engine.configureLearning(scopeId, { purposes, ttlMs: 60_000, privacy: "minimize" }, human).changed).toBe(true);
  engine.grantContinuity(scopeId, human.principalId);
  return scopeId;
}
const event = (eventId: string, content: string) => ({ eventId, sequence: 1, role: "user" as const, content, timestamp: T0, final: true });
function rejection(fn: () => unknown): CortexError {
  try { fn(); } catch (err) { expect(err).toBeInstanceOf(CortexError); return err as CortexError; }
  throw new Error("expected CortexError");
}
afterAll(() => { engine.close(); rmSync(dir, { recursive: true, force: true }); });
describe("p91-18 learning admission consent", () => {
  test("consented allowed purpose returns effective profile and admits reference promotion", async () => {
    const scopeId = newScope();
    const effective = requireLearningPurpose(engine, scopeId, human, "stage", true);
    expect(effective.purposes).toContain("stage"); expect(effective.purposes).toContain("promote");
    expect(effective.ttlMs).toBe(60_000); expect(effective.privacy).toBe("minimize");
    const body = { scopeId, sessionId: "sess-p91", consent: true, events: [event("evt-1", "route refrigerated parcels to Green")] };
    const first = engine.appendLearningEvents(body, human);
    expect(first.cursor).toBe(1); expect(first.receipts[0]?.status).toBe("staged");
    const revision = first.receipts[0]?.revision as string; expect(typeof revision).toBe("string");
    const replay = engine.appendLearningEvents(body, human);
    expect([replay.receipts[0]?.status, replay.receipts[0]?.revision]).toEqual(["duplicate", revision]);
    const promoted = await engine.promoteLearningEvent({ scopeId, sessionId: "sess-p91", eventId: "evt-1", revision, consent: true }, human);
    expect(promoted.duplicate).toBe(false); expect(promoted.evidenceId.length).toBeGreaterThan(0);
    expect(engine.listEvidence(scopeId)).toHaveLength(1);
    expect(engine.listWorkOrders(scopeId).some((order) => order.id === promoted.workOrderId)).toBe(true);
    expect(requireLearningPurpose(engine, scopeId, human, "promote", true).purposes).toContain("promote");
  });
  test("revoke before promotion denies purpose and promotion; zero evidence and jobs", async () => {
    const scopeId = newScope();
    const content = "SECRET_P91_BODY keep private";
    const batch = engine.appendLearningEvents({ scopeId, sessionId: "sess-revoke", consent: true, events: [event("evt-1", content)] }, human);
    expect(batch.receipts[0]?.status).toBe("staged"); const revision = batch.receipts[0]?.revision as string;
    engine.revokeContinuity(scopeId, human.principalId);
    expect(rejection(() => requireLearningPurpose(engine, scopeId, human, "promote", true)).message).not.toContain(content);
    const fail = await engine.promoteLearningEvent({ scopeId, sessionId: "sess-revoke", eventId: "evt-1", revision, consent: true }, human).catch((err: unknown) => err);
    expect(fail).toBeInstanceOf(CortexError); expect(String((fail as CortexError).message)).not.toContain(content);
    expect(engine.listEvidence(scopeId)).toHaveLength(0);
    expect(engine.listWorkOrders(scopeId)).toHaveLength(0);
  });
  test("missing consent, purpose, grant, registration or explicit capture denial throws before storage", () => {
    const scopeId = newScope(["stage"]);
    for (const consent of [undefined, null, false, "true", 1]) rejection(() => requireLearningPurpose(engine, scopeId, human, "stage", consent));
    expect(() => engine.appendLearningEvents({ scopeId, sessionId: "sess-no", consent: false, events: [event("evt-x", "body")] }, human)).toThrow(CortexError);
    rejection(() => requireLearningPurpose(engine, scopeId, human, "promote", true));
    rejection(() => requireLearningPurpose(engine, scopeId, outsider, "stage", true));
    rejection(() => requireLearningPurpose(engine, scopeId, unregistered, "stage", true));
    new SessionCaptureManager(engine, { signer: human }).revokeConsent(scopeId);
    rejection(() => requireLearningPurpose(engine, scopeId, human, "stage", true));
    expect(engine.listEvidence(scopeId)).toHaveLength(0); expect(engine.listWorkOrders(scopeId)).toHaveLength(0);
  });
});
