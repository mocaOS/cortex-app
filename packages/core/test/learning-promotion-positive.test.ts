import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CortexEngine, CortexError, generateKeypair, type PrincipalKeypair } from "../src/index.ts";
import { promoteLearningEvent, type LearningPromotionInput } from "../src/learning-promotion.ts";
const T0 = Date.UTC(2026, 11, 28, 12);
const dirs: string[] = []; const engines: CortexEngine[] = [];
afterEach(() => { for (const e of engines.splice(0)) e.close(); for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });
function setup() {
  const dir = mkdtempSync(join(tmpdir(), "cortex-p91-promotion-")); dirs.push(dir);
  const clock = { value: T0 };
  const engine = new CortexEngine({ dbPath: join(dir, "cortex.db"), now: () => clock.value });
  engines.push(engine);
  const signer = generateKeypair("human:p91-promotion", "human");
  engine.registerPrincipal(signer);
  const scopeId = engine.createScope({ name: "p91 promotion", kind: "private" }, signer).id;
  const configured = engine.configureLearning(scopeId, { purposes: ["stage", "promote"], ttlMs: 60_000, privacy: "reject" }, signer);
  expect(configured.changed).toBe(true);
  engine.grantContinuity(scopeId, signer.principalId);
  return { engine, signer, scopeId, clock };
}
function stage(engine: CortexEngine, scopeId: string, signer: PrincipalKeypair, eventId: string, sequence: number, timestamp: number): LearningPromotionInput {
  const { receipts } = engine.appendLearningEvents({ scopeId, sessionId: "session:p91", consent: true, events: [{ eventId, sequence, role: "user", content: "Route ordinary parcels through Blue depot.", timestamp, final: true }] }, signer);
  const receipt = receipts[0];
  expect(receipt).toMatchObject({ eventId, status: "staged" });
  if (!receipt?.revision) throw new Error("staged receipt requires revision");
  return { scopeId, sessionId: "session:p91", eventId, revision: receipt.revision, consent: true };
}
async function denied(promise: Promise<unknown>): Promise<void> {
  const error = await promise.then(() => undefined, (caught: unknown) => caught);
  expect(error).toBeInstanceOf(CortexError);
}
describe("p91 learning promotion positive", () => {
  test("authorized promotion creates one evidence root; replay reuses ids; expired staging refuses", async () => {
    const { engine, signer, scopeId, clock } = setup();
    const first = stage(engine, scopeId, signer, "event-1", 1, T0);
    const second = stage(engine, scopeId, signer, "event-2", 2, T0);
    expect(engine.listEvidence(scopeId)).toHaveLength(0);
    const promoted = await promoteLearningEvent(engine, first, signer);
    const evidence = engine.getEvidence(promoted.evidenceId);
    expect(promoted.duplicate).toBe(false);
    expect(evidence?.scopeId).toBe(scopeId);
    expect(engine.listEvidence(scopeId)).toHaveLength(1);
    expect(engine.getWorkOrder(promoted.workOrderId)).toMatchObject({ scopeId, kind: "learning.consolidate", status: "open", operation: { target: promoted.evidenceId, revision: evidence?.seq } });
    const replay = await promoteLearningEvent(engine, first, signer);
    expect(replay).toMatchObject({ evidenceId: promoted.evidenceId, workOrderId: promoted.workOrderId, duplicate: true });
    expect(engine.listEvidence(scopeId)).toHaveLength(1);
    expect(engine.listWorkOrders(scopeId, { kind: "learning.consolidate" })).toHaveLength(1);
    clock.value = T0 + 60_001;
    await denied(promoteLearningEvent(engine, second, signer));
    expect(engine.listEvidence(scopeId)).toHaveLength(1);
  });
  test("forgotten evidence cannot be re-promoted", async () => {
    const { engine, signer, scopeId } = setup();
    const input = stage(engine, scopeId, signer, "event-forget", 1, T0);
    const promoted = await promoteLearningEvent(engine, input, signer);
    expect(promoted.duplicate).toBe(false);
    engine.forget({ scopeId, evidenceId: promoted.evidenceId, reason: "user deletion" }, signer);
    expect(engine.listEvidence(scopeId)).toHaveLength(0);
    await denied(promoteLearningEvent(engine, input, signer));
    expect(engine.listEvidence(scopeId)).toHaveLength(0);
    expect(engine.listWorkOrders(scopeId, { kind: "learning.consolidate" })).toHaveLength(1);
    const rawEvidence = engine.db.prepare("SELECT content FROM evidence WHERE id = ?").get(promoted.evidenceId) as { content: string | null } | null;
    expect(rawEvidence?.content).toBeNull();
    const keys = engine.db.prepare("SELECT COUNT(*) AS n FROM encryption_keys WHERE evidence_id = ?").get(promoted.evidenceId) as { n: number };
    expect(Number(keys.n)).toBe(0);
    const rawTurns = engine.db.prepare("SELECT content, tool_calls_json, saved FROM session_capture_turns WHERE scope_id = ?").all(scopeId) as Array<{ content: string | null; tool_calls_json: string | null; saved: number }>;
    for (const turn of rawTurns) {
      expect(turn.content).toBeNull();
      expect(turn.tool_calls_json).toBeNull();
      expect(turn.saved).toBe(0);
    }
  });
  test("concurrent same-event promotions converge on one evidence and work order idempotently", async () => {
    const { engine, signer, scopeId } = setup();
    const input = stage(engine, scopeId, signer, "event-concurrent", 1, T0);
    const results = await Promise.all([
      engine.promoteLearningEvent(input, signer),
      engine.promoteLearningEvent(input, signer),
    ]);
    expect(results[0]?.evidenceId).toBe(results[1]?.evidenceId);
    expect(results[0]?.workOrderId).toBe(results[1]?.workOrderId);
    expect(results.filter((result) => result.duplicate)).toHaveLength(1);
    expect(engine.listEvidence(scopeId)).toHaveLength(1);
    expect(engine.listWorkOrders(scopeId, { kind: "learning.consolidate" })).toHaveLength(1);
  });
});
