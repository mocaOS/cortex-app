import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CortexEngine, CortexError, createKnowledgePage, generateKeypair, validateQuestionDefinition, type QuestionDefinition } from "../src/index.ts";

const T0 = 1_767_000_000_000, dir = mkdtempSync(join(tmpdir(), "cortex-p92-definition-"));
const engine = new CortexEngine({ dbPath: join(dir, "cortex.db"), now: () => T0 });
const human = generateKeypair("human:p92-definition", "human"), outsider = generateKeypair("human:p92-outsider", "human"), agent = generateKeypair("agent:p92-definition", "agent", "machine-p92");
engine.registerPrincipal(human); engine.registerPrincipal(agent);
const scopeId = engine.createScope({ name: "p92 definition", kind: "private" }, human).id;
afterAll(() => { engine.close(); rmSync(dir, { recursive: true, force: true }); });
async function rejects(fn: () => unknown): Promise<void> {
  try { await fn(); } catch (err) { expect(err).toBeInstanceOf(CortexError); return; }
  throw new Error("expected CortexError");
}
function definition(slug: string, claimKeys: string[] = ["dispatch.routes.ordinary"]): QuestionDefinition {
  return { scopeId, slug, title: "Dispatch routes", question: "Where do parcels go?", sections: [{ sectionKey: "ordinary", heading: "Ordinary", claimKeys }] };
}
describe("p92 question definition positive readback", () => {
  test("reads back an unchanged definition with accepted support and no graph writes", async () => {
    const content = "Ordinary parcels route through Blue depot.";
    const evidence = await engine.recordEvidence({ scopeId, content, sourceUri: "https://routes.example.com/ordinary" }, human);
    const belief = await engine.assertBelief({ scopeId, kind: "fact", claimKey: "dispatch.routes.ordinary", content, derivedFrom: [evidence.id], quotes: [content] }, human);
    expect(belief.standing).toBe("accepted");
    const def: QuestionDefinition = { scopeId, slug: "routes", title: "Dispatch routes", question: "Where do parcels go?", sections: [
      { sectionKey: "ordinary", heading: "Ordinary", claimKeys: ["dispatch.routes.ordinary"] },
      { sectionKey: "cold", heading: "Cold", claimKeys: ["dispatch.routes.cold"] },
    ] };
    const audits = engine.listAuditEntries(scopeId).length, first = await engine.defineQuestion(def, human);
    expect(first.revision.length).toBeGreaterThan(0); expect(engine.listAuditEntries(scopeId).length).toBeGreaterThan(audits);
    const beliefs = engine.listBeliefs(scopeId).length, auditsAfter = engine.listAuditEntries(scopeId).length;
    const view = engine.readQuestion(scopeId, "routes");
    expect([view.scopeId, view.slug, view.revision]).toEqual([scopeId, "routes", first.revision]);
    expect(view.sections.map((section) => section.sectionKey)).toEqual(["ordinary", "cold"]);
    const ordinary = view.sections.find((section) => section.sectionKey === "ordinary"), cold = view.sections.find((section) => section.sectionKey === "cold");
    expect(ordinary?.status).toBe("active"); expect(ordinary?.text).toBe(content);
    expect(ordinary?.supportIds.length).toBeGreaterThan(0);
    expect(cold).toMatchObject({ status: "unknown", text: null, supportIds: [] });
    const preview = engine.previewQuestion(scopeId, "routes");
    expect(preview).toEqual({ revision: first.revision, changed: [] });
    const initialIntents = engine.listWorkOrders(scopeId, { kind: "learning.refresh_question" });
    expect(initialIntents).toHaveLength(1);
    expect(initialIntents[0]).toMatchObject({ status: "open" });
    const firstRefresh = await engine.refreshQuestion(scopeId, "routes", preview.revision, human);
    expect(firstRefresh).toEqual(view);
    expect(initialIntents[0] && engine.getWorkOrder(initialIntents[0].id)).toMatchObject({
      status: "done",
      result: {
        kind: "learning.refresh_question",
        slug: "routes",
        outcome: "unchanged",
        revision: firstRefresh.revision,
        changed: [],
      },
    });
    expect(engine.listBeliefs(scopeId).length).toBe(beliefs);
    const auditsAfterRefresh = engine.listAuditEntries(scopeId).length;
    expect(auditsAfterRefresh).toBeGreaterThan(auditsAfter);
    expect(await engine.refreshQuestion(scopeId, "routes", preview.revision, human)).toEqual(view);
    expect(engine.listBeliefs(scopeId).length).toBe(beliefs);
    expect(engine.listAuditEntries(scopeId).length).toBe(auditsAfterRefresh);
    const replay = await engine.defineQuestion({ ...def, sections: def.sections.map((section) => ({ ...section, claimKeys: [...section.claimKeys] })) }, human);
    expect(replay.revision).toBe(first.revision);
    expect(engine.listAuditEntries(scopeId).length).toBe(auditsAfterRefresh);
    expect(engine.readQuestion(scopeId, "routes")).toEqual(view);
  });
  test("rejects nested page references, duplicate definitions, non-humans and manual slug takeover", async () => {
    const duplicateClaim = { ...definition("dupes"), sections: [{ sectionKey: "ordinary", heading: "Ordinary", claimKeys: ["a.b", "a.b"] }] };
    for (const input of [{ ...definition("bounds"), extra: true }, definition("Bad Slug"), duplicateClaim, definition("nested", ["page:routes#ordinary"])])
      expect(() => validateQuestionDefinition(input)).toThrow(CortexError);
    await rejects(() => engine.defineQuestion(definition("nested", ["page:routes#ordinary"]), human));
    await rejects(() => engine.defineQuestion(definition("signer-check"), outsider));
    await rejects(() => engine.defineQuestion(definition("signer-check"), agent));
    const dup = await engine.defineQuestion(definition("dup-check"), human);
    await rejects(() => engine.defineQuestion({ ...definition("dup-check"), title: "Changed title" }, human));
    expect(engine.readQuestion(scopeId, "dup-check").revision).toBe(dup.revision);
    const content = "Manual route notes.";
    const evidence = await engine.recordEvidence({ scopeId, content, sourceUri: "https://routes.example.com/manual" }, human);
    await createKnowledgePage(engine, human, { scopeId, slug: "manual", title: "Manual", sections: [{ sectionKey: "overview", heading: "Overview", body: content, derivedFromIds: [evidence.id], quotes: [{ evidenceId: evidence.id, quote: content }] }] });
    await rejects(() => engine.defineQuestion(definition("manual", ["dispatch.routes.ordinary"]), human));
  });
});
