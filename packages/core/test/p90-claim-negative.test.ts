import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CortexEngine, CortexError, DEFAULT_PRIVATE_SCOPE_ID, generateKeypair } from "../src/index.ts";
const NOW = 1_700_000_000_000;
const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
const tempDb = () => { const dir = mkdtempSync(join(tmpdir(), "cortex-p90-26-")); dirs.push(dir); return join(dir, "cortex.sqlite"); };
const keys = () => ({ human: generateKeypair("human:alice", "human"), agent: generateKeypair("agent:bot", "agent", "machine-1", "human:alice") });
function openEngine(dbPath: string, clock: { now: number }, signers = keys()) {
  const engine = new CortexEngine({ dbPath, now: () => clock.now });
  for (const signer of [signers.human, signers.agent]) engine.registerPrincipal(signer);
  return { engine, ...signers };
}
const newOrder = (engine: CortexEngine, human: ReturnType<typeof keys>["human"]) =>
  engine.createWorkOrder({ scopeId: DEFAULT_PRIVATE_SCOPE_ID, kind: "rebuild_summary", operation: { evidenceId: "ev_1" } }, human);
function claimCode(fn: () => unknown): string {
  try { fn(); } catch (err) { return err instanceof CortexError ? err.code : String(err); }
  throw new Error("expected claim rejection");
}
describe("spec 27 section 90 claim fencing", () => {
  test("exactly one concurrent claimant wins a fresh order", async () => {
    const clock = { now: NOW };
    const { engine, human, agent } = openEngine(tempDb(), clock);
    const order = newOrder(engine, human);
    const attempt = (signer: typeof human) => Promise.resolve()
      .then(() => engine.claimWorkOrder(order.id, signer, 1_000))
      .then(() => "claimed", (err) => (err instanceof CortexError ? err.code : String(err)));
    const outcomes = await Promise.all([attempt(human), attempt(agent)]);
    expect(outcomes.filter((o) => o === "claimed")).toHaveLength(1);
    expect(outcomes.filter((o) => o === "work_order.already_claimed")).toHaveLength(1);
    const stored = engine.getWorkOrder(order.id);
    expect([stored?.status, stored?.generation, stored?.attempt]).toEqual(["claimed", 1, 1]);
    engine.close();
  });
  test("pre-expiry claim rejects while TTL equality counts as expired", () => {
    const clock = { now: NOW };
    const { engine, human, agent } = openEngine(tempDb(), clock);
    const order = newOrder(engine, human);
    const first = engine.claimWorkOrder(order.id, human, 1_000);
    expect([first.generation, first.attempt, first.leaseExpiresAt]).toEqual([1, 1, NOW + 1_000]);
    clock.now = NOW + 999;
    expect(claimCode(() => engine.claimWorkOrder(order.id, agent, 1_000))).toBe("work_order.already_claimed");
    const held = engine.getWorkOrder(order.id);
    expect([held?.generation, held?.leaseOwner]).toEqual([1, human.principalId]);
    clock.now = NOW + 1_000;
    const reclaimed = engine.claimWorkOrder(order.id, agent, 1_000);
    expect([reclaimed.status, reclaimed.leaseOwner]).toEqual(["claimed", agent.principalId]);
    expect([reclaimed.generation, reclaimed.attempt, reclaimed.leaseExpiresAt]).toEqual([2, 2, NOW + 2_000]);
    engine.close();
  });
  test("expired claim is reclaimable after close and reopen", () => {
    const clock = { now: NOW };
    const dbPath = tempDb();
    const signers = keys();
    const opened = openEngine(dbPath, clock, signers);
    const order = newOrder(opened.engine, signers.human);
    opened.engine.claimWorkOrder(order.id, signers.human, 1_000);
    opened.engine.close();
    clock.now = NOW + 1_001;
    const reopened = new CortexEngine({ dbPath, now: () => clock.now });
    const reclaimed = reopened.claimWorkOrder(order.id, signers.agent, 5_000);
    expect([reclaimed.status, reclaimed.leaseOwner, reclaimed.generation, reclaimed.attempt])
      .toEqual(["claimed", signers.agent.principalId, 2, 2]);
    reopened.close();
  });
});
