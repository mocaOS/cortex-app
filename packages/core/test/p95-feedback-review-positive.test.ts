import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CortexEngine, generateKeypair, recordGovernanceFeedback, type BeliefRecord, type PrincipalKeypair } from "../src/index.ts";

const T0 = Date.UTC(2026, 11, 28, 12);
const dirs: string[] = []; const engines: CortexEngine[] = [];
afterEach(() => {
  for (const engine of engines.splice(0)) engine.close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
async function setup(): Promise<{ engine: CortexEngine; signer: PrincipalKeypair; scopeId: string; belief: BeliefRecord }> {
  const dir = mkdtempSync(join(tmpdir(), "cortex-p95-feedback-")); dirs.push(dir);
  const engine = new CortexEngine({ dbPath: join(dir, "cortex.db"), now: () => T0 }); engines.push(engine);
  const signer = generateKeypair("human:p95-feedback", "human");
  engine.registerPrincipal(signer);
  const scopeId = engine.createScope({ name: "p95 feedback", kind: "private" }, signer).id;
  const content = "Ordinary parcels route to Blue.";
  const evidence = await engine.recordEvidence({ scopeId, content, sourceUri: "https://example.test/p95-feedback/1" }, signer);
  const belief = await engine.assertBelief({ scopeId, kind: "fact", claimKey: "dispatch.route.ordinary", content, derivedFrom: [evidence.id], quotes: [content] }, signer);
  return { engine, signer, scopeId, belief };
}
function state(engine: CortexEngine, scopeId: string, beliefId: string) {
  return {
    standing: engine.getBelief(beliefId)?.standing,
    beliefs: engine.listBeliefs(scopeId).length,
    auditIds: engine.listAuditEntries(scopeId).map((entry) => entry.entryHash),
  };
}
describe("p95 governance feedback review positive", () => {
  test("outdated opens one content-free review without changing belief standing", async () => {
    const { engine, signer, scopeId, belief } = await setup();
    const before = state(engine, scopeId, belief.id);
    const result = recordGovernanceFeedback(engine, { scopeId, targetId: belief.id, kind: "outdated", note: "secret-note-marker" }, signer);
    expect(result.recorded).toBe(true);
    expect(result.standingChanged).toBe(false);
    expect(result.reviewOpened).toBe(true);
    expect(typeof result.reviewId).toBe("string");
    expect(result.reviewId?.length).toBeGreaterThan(0);
    const after = state(engine, scopeId, belief.id);
    expect(after.standing).toBe(before.standing);
    expect(after.beliefs).toBe(before.beliefs);
    const added = engine.listAuditEntries(scopeId).filter((entry) => !before.auditIds.includes(entry.entryHash));
    expect(added.length).toBeGreaterThan(0);
    expect(JSON.stringify(added)).not.toContain("secret-note-marker");
    expect(added.filter((entry) => /approv/i.test(entry.entryType))).toEqual([]);
  });
  test("repeated used ratings never elevate standing or open reviews", async () => {
    const { engine, signer, scopeId, belief } = await setup();
    const before = state(engine, scopeId, belief.id);
    for (let i = 0; i < 4; i += 1) {
      const result = recordGovernanceFeedback(engine, { scopeId, targetId: belief.id, kind: "used", note: `like-${i}` }, signer);
      expect(result).toEqual({ recorded: true, standingChanged: false, reviewOpened: false });
      expect(result.reviewId).toBeUndefined();
    }
    for (const kind of ["known", "irrelevant"] as const) {
      const result = recordGovernanceFeedback(engine, { scopeId, targetId: belief.id, kind }, signer);
      expect(result.recorded).toBe(true);
      expect(result.standingChanged).toBe(false);
      expect(result.reviewOpened).toBe(false);
      expect(result.reviewId).toBeUndefined();
    }
    const after = state(engine, scopeId, belief.id);
    expect(after.standing).toBe(before.standing);
    expect(after.beliefs).toBe(before.beliefs);
    expect(after.auditIds.length).toBeGreaterThan(before.auditIds.length);
  });
});