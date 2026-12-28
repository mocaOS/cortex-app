import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CortexEngine, P74_PREACTION_REVALIDATE_SCHEMA, checkActionWithLiveEngine, generateKeypair, type HandoffActionEnvelope } from "../src/index.ts";
const NOW = 1_770_000_000_000;
const tempDir = mkdtempSync(join(tmpdir(), "cortex-p95-preaction-"));
afterAll(() => rmSync(tempDir, { recursive: true, force: true }));
const changes = (e: CortexEngine): number => Number((e.db.prepare("SELECT total_changes() AS n").get() as { n: number | bigint }).n);
const rev = (d: { id: string; seq: number; contentHash: string }): string => `belief:${d.id}:${d.seq}:${d.contentHash}`;
async function seed(e: CortexEngine, tag: string) {
  const owner = generateKeypair(`human:${tag}`, "human"); e.registerPrincipal(owner);
  const scope = e.createScope({ id: `scope:${tag}`, name: tag, kind: "private" }, owner);
  const make = async (label: string, subject: string) => {
    const ev = await e.recordEvidence({ scopeId: scope.id, content: `${subject} requires integer cents.`, sourceUri: `cortex://${tag}/${label}` }, owner);
    const belief = await e.assertBelief({ scopeId: scope.id, kind: "fact", claimKey: `${label}#policy`, content: `${subject} uses integer cents.`, derivedFrom: [ev.id], quotes: [`${subject} requires integer cents.`] }, owner);
    return { ev, belief };
  };
  return { owner, scope, items: [await make("billing", "Billing policy"), await make("refunds", "Refunds policy")] as const };
}
describe("p95 positive pre-action live engine guard", () => {
  test("revoke between recall and edit withholds both dependencies without writes", async () => {
    const e = new CortexEngine({ dbPath: join(tempDir, "revoke.db"), now: () => NOW });
    try {
      const { scope, items } = await seed(e, "p95-revoke");
      const worker = generateKeypair("human:p95-worker", "human"); e.registerPrincipal(worker);
      e.grantContinuity(scope.id, worker.principalId);
      const envelope: HandoffActionEnvelope = {
        handoffId: "handoff:p95-revoke", taskKey: "task:p95-revoke", scopeId: scope.id,
        recipientPrincipalId: worker.principalId,
        dependencies: items.map(({ ev, belief }) => ({ decisionId: belief.id, scopeId: scope.id, evidenceIds: [ev.id], beliefIds: [belief.id], seenRevision: rev(belief) })),
      };
      const beforeRecall = changes(e);
      const recalled = checkActionWithLiveEngine(e, envelope, worker.principalId);
      expect([recalled.action, recalled.canActImmediately, recalled.wroteToStorage]).toEqual(["proceed", true, false]);
      expect(recalled.validDecisionIds).toEqual(items.map(({ belief }) => belief.id));
      expect(changes(e) - beforeRecall).toBe(0);
      e.revokeContinuity(scope.id, worker.principalId); const beforeAction = changes(e);
      const revoked = checkActionWithLiveEngine(e, envelope, worker.principalId);
      expect(revoked.schema).toBe(P74_PREACTION_REVALIDATE_SCHEMA);
      expect([revoked.action, revoked.canActImmediately, revoked.wroteToStorage]).toEqual(["withhold", false, false]);
      expect(revoked.deniedDecisionIds).toEqual(items.map(({ belief }) => belief.id));
      expect(revoked.decisions.every((d) => d.status === "scope_denied")).toBe(true); expect(changes(e) - beforeAction).toBe(0);
    } finally { e.close(); }
  });
  test("revision change refreshes only affected dependency; sibling stays valid with zero writes", async () => {
    const e = new CortexEngine({ dbPath: join(tempDir, "revision.db"), now: () => NOW });
    try {
      const { owner, scope, items } = await seed(e, "p95-revision"); const [first, second] = items;
      const envelope: HandoffActionEnvelope = {
        handoffId: "handoff:p95-revision", taskKey: "task:p95-revision", scopeId: scope.id,
        recipientPrincipalId: owner.principalId,
        dependencies: [
          { decisionId: first.belief.id, scopeId: scope.id, evidenceIds: [first.ev.id], beliefIds: [first.belief.id], seenRevision: "belief:seen-before-edit" },
          { decisionId: second.belief.id, scopeId: scope.id, evidenceIds: [second.ev.id], beliefIds: [second.belief.id], seenRevision: rev(second.belief) },
        ],
      };
      const before = changes(e); const result = checkActionWithLiveEngine(e, envelope, owner.principalId);
      expect(result.schema).toBe(P74_PREACTION_REVALIDATE_SCHEMA);
      expect([result.action, result.canActImmediately, result.wroteToStorage]).toEqual(["refresh_affected", false, false]);
      expect(result.staleDecisionIds).toEqual([first.belief.id]); expect(result.validDecisionIds).toEqual([second.belief.id]);
      expect(result.decisions.find((d) => d.decisionId === first.belief.id)).toMatchObject({ status: "stale_revision", currentRevision: rev(first.belief) });
      expect(result.decisions.find((d) => d.decisionId === second.belief.id)?.status).toBe("valid"); expect(changes(e) - before).toBe(0);
    } finally { e.close(); }
  });
});
