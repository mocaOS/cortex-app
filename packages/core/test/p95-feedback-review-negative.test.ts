/** p95-28 negative checks: repeated feedback ratings never elevate standing. */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CortexEngine, generateKeypair, recordGovernanceFeedback } from "../src/index.ts";
const cleanups: Array<{ engine: CortexEngine; dir: string }> = [];
afterEach(() => {
  for (const { engine, dir } of cleanups.splice(0)) { engine.close(); rmSync(dir, { recursive: true, force: true }); }
});
async function setup() {
  const dir = mkdtempSync(join(tmpdir(), "cortex-p95-feedback-"));
  const engine = new CortexEngine({ dbPath: join(dir, "cortex.db"), now: () => 1_800_000_000_000 });
  cleanups.push({ engine, dir });
  const human = generateKeypair("human:curator", "human");
  engine.registerPrincipal(human);
  const scopeId = "scope:p95-feedback";
  engine.createScope({ id: scopeId, name: "feedback", kind: "team" }, human);
  const content = "Ordinary parcels route to Blue.";
  const evidence = await engine.recordEvidence({ scopeId, content, sourceUri: "cortex://p95/feedback", sourceClass: "note" }, human);
  const belief = await engine.assertBelief(
    { scopeId, kind: "fact", claimKey: "route.ordinary", content, derivedFrom: [evidence.id], quotes: [content] }, human,
  );
  return { engine, human, scopeId, belief };
}
function approvalCount(engine: CortexEngine, scopeId: string): number {
  return engine.listAuditEntries(scopeId).filter((entry) => /approv/i.test(entry.entryType)).length;
}
describe("p95-28 governance feedback negative", () => {
  test("repeated used ratings never elevate standing or create approvals", async () => {
    const { engine, human, scopeId, belief } = await setup();
    expect(belief.standing).toBe("proposed");
    const approvalsBefore = approvalCount(engine, scopeId);
    for (let i = 0; i < 5; i += 1) {
      const result = recordGovernanceFeedback(engine, { scopeId, targetId: belief.id, kind: "used" }, human);
      expect(result).toMatchObject({ recorded: true, standingChanged: false, reviewOpened: false });
      expect(result.reviewId).toBeUndefined();
    }
    const after = engine.getBelief(belief.id);
    expect(after?.standing).toBe("proposed");
    expect(after?.payloadHash).toBe(belief.payloadHash);
    expect(engine.listBeliefs(scopeId)).toHaveLength(1);
    expect(approvalCount(engine, scopeId)).toBe(approvalsBefore);
  });
  test("known and irrelevant never open review or change standing", async () => {
    const { engine, human, scopeId, belief } = await setup();
    for (const kind of ["known", "irrelevant"] as const) {
      const result = recordGovernanceFeedback(engine, { scopeId, targetId: belief.id, kind }, human);
      expect(result).toMatchObject({ recorded: true, standingChanged: false, reviewOpened: false });
      expect(result.reviewId).toBeUndefined();
      expect(engine.getBelief(belief.id)?.standing).toBe("proposed");
    }
  });
  test("outdated opens one review without altering standing or approvals", async () => {
    const { engine, human, scopeId, belief } = await setup();
    const approvalsBefore = approvalCount(engine, scopeId);
    const result = recordGovernanceFeedback(engine, { scopeId, targetId: belief.id, kind: "outdated", note: "route replaced" }, human);
    expect(result).toMatchObject({ recorded: true, standingChanged: false, reviewOpened: true });
    expect((result.reviewId ?? "").length).toBeGreaterThan(0);
    expect(engine.getBelief(belief.id)?.standing).toBe("proposed");
    expect(engine.listBeliefs(scopeId)).toHaveLength(1);
    expect(approvalCount(engine, scopeId)).toBe(approvalsBefore);
  });
});
