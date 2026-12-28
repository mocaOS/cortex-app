/** Wave 95 negative controls: live-engine pre-action revalidation sees revocation at edit time with zero writes. */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CortexEngine, checkActionWithLiveEngine, generateKeypair, type HandoffActionEnvelope } from "../src/index.ts";
const NOW = 1_800_000_000_000; const cleanups: Array<{ engine: CortexEngine; dir: string }> = [];
afterEach(() => { for (const { engine, dir } of cleanups.splice(0)) { engine.close(); rmSync(dir, { recursive: true, force: true }); } });
const writes = (e: CortexEngine): number => Number((e.db.prepare("SELECT total_changes() AS n").get() as { n: number | bigint }).n);
async function setup() {
  const dir = mkdtempSync(join(tmpdir(), "cortex-p95-27-")); const engine = new CortexEngine({ dbPath: join(dir, "cortex.db"), now: () => NOW });
  cleanups.push({ engine, dir });
  const owner = generateKeypair("human:p95-27", "human"); const recipient = generateKeypair("agent:p95-27", "agent");
  for (const principal of [owner, recipient]) engine.registerPrincipal(principal); const scopeId = engine.createScope({ id: "scope:p95-27", name: "p95-27", kind: "private" }, owner).id;
  engine.grantContinuity(scopeId, recipient.principalId);
  return { engine, owner, recipient, scopeId };
}
type Seeded = { evidenceId: string; beliefId: string; seenRevision: string };
async function seed(engine: CortexEngine, signer: ReturnType<typeof generateKeypair>, scopeId: string, claimKey: string, content: string): Promise<Seeded> {
  const evidence = await engine.recordEvidence({ scopeId, content, sourceUri: `cortex://p95-27/${claimKey}` }, signer);
  const belief = await engine.assertBelief({ scopeId, kind: "fact", claimKey, content, derivedFrom: [evidence.id], quotes: [content] }, signer);
  return { evidenceId: evidence.id, beliefId: belief.id, seenRevision: `belief:${belief.id}:${belief.seq}:${belief.contentHash}` }; }
const dep = (item: Seeded, scopeId: string) => ({ decisionId: item.beliefId, scopeId, evidenceIds: [item.evidenceId], beliefIds: [item.beliefId], seenRevision: item.seenRevision });
const find = (result: { decisions: Array<{ decisionId: string; status: string }> }, id: string) => result.decisions.find((d) => d.decisionId === id)?.status;
const envelopeOf = (handoffId: string, taskKey: string, scopeId: string, recipientPrincipalId: string, dependencies: HandoffActionEnvelope["dependencies"]): HandoffActionEnvelope => ({ handoffId, taskKey, scopeId, recipientPrincipalId, dependencies });
describe("p95 pre-action guard negative", () => {
  test("revocation between recall and edit invalidates only the affected decision", async () => {
    const { engine, owner, recipient, scopeId } = await setup();
    const ordinary = await seed(engine, owner, scopeId, "p95.ordinary", "Ordinary parcels route to Blue depot.");
    const exception = await seed(engine, owner, scopeId, "p95.exception", "Refrigerated parcels route to Green depot.");
    const envelope = envelopeOf("handoff-p95-27", "task:p95-27-edit", scopeId, recipient.principalId, [dep(ordinary, scopeId), dep(exception, scopeId)]);
    const initialWrites = writes(engine); const before = checkActionWithLiveEngine(engine, envelope, recipient.principalId);
    expect(before.action).toBe("proceed"); expect(before.validDecisionIds).toEqual([ordinary.beliefId, exception.beliefId]);
    expect(before.wroteToStorage).toBe(false); expect(writes(engine)).toBe(initialWrites);
    engine.forget({ scopeId, evidenceId: exception.evidenceId, reason: "exception revoked between recall and edit" }, owner);
    const afterForget = writes(engine); const after = checkActionWithLiveEngine(engine, envelope, recipient.principalId);
    expect(after.action).toBe("refresh_affected"); expect(after.canActImmediately).toBe(false); expect(after.wroteToStorage).toBe(false);
    expect(after.staleDecisionIds).toEqual([exception.beliefId]); expect(after.validDecisionIds).toEqual([ordinary.beliefId]);
    expect(find(after, exception.beliefId)).toBe("support_withdrawn"); expect(find(after, ordinary.beliefId)).toBe("valid"); expect(writes(engine)).toBe(afterForget);
  });
  test("revision change between recall and edit leaves the unaffected sibling valid", async () => {
    const { engine, owner, recipient, scopeId } = await setup();
    const stable = await seed(engine, owner, scopeId, "p95.stable", "Stable route remains current.");
    const revised = await seed(engine, owner, scopeId, "p95.revised", "Revised route changes between recall and edit.");
    const revisedDep = { decisionId: revised.beliefId, scopeId, evidenceIds: [revised.evidenceId], beliefIds: [], seenRevision: revised.seenRevision };
    const envelope = envelopeOf("handoff-p95-27-rev", "task:p95-27-rev", scopeId, recipient.principalId, [dep(stable, scopeId), revisedDep]);
    expect(checkActionWithLiveEngine(engine, envelope, recipient.principalId).action).toBe("proceed");
    engine.forget({ scopeId, beliefId: revised.beliefId, reason: "revision changed between recall and edit" }, owner);
    const afterRevision = writes(engine); const result = checkActionWithLiveEngine(engine, envelope, recipient.principalId);
    expect(result.action).toBe("refresh_affected"); expect(result.wroteToStorage).toBe(false);
    expect(result.staleDecisionIds).toEqual([revised.beliefId]); expect(result.validDecisionIds).toEqual([stable.beliefId]);
    expect(find(result, revised.beliefId)).toBe("stale_revision"); expect(writes(engine)).toBe(afterRevision);
  });
  test("grant revocation between recall and edit withholds with zero writes", async () => {
    const { engine, owner, recipient, scopeId } = await setup();
    const only = await seed(engine, owner, scopeId, "p95.grant", "Only decision under the revoked grant.");
    const envelope = envelopeOf("handoff-p95-27-grant", "task:p95-27-grant", scopeId, recipient.principalId, [dep(only, scopeId)]);
    expect(checkActionWithLiveEngine(engine, envelope, recipient.principalId).action).toBe("proceed");
    engine.revokeContinuity(scopeId, recipient.principalId);
    const afterRevoke = writes(engine); const result = checkActionWithLiveEngine(engine, envelope, recipient.principalId);
    expect(result.action).toBe("withhold"); expect(result.canActImmediately).toBe(false); expect(result.wroteToStorage).toBe(false);
    expect(result.deniedDecisionIds).toEqual([only.beliefId]); expect(result.validDecisionIds).toEqual([]);
    expect(find(result, only.beliefId)).toBe("scope_denied"); expect(writes(engine)).toBe(afterRevoke);
  });
});
