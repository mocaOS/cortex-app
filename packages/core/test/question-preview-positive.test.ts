import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CortexEngine, CortexError, generateKeypair, inspectQuestion, loadQuestionDefinition, type QuestionDefinition } from "../src/index.ts";
const T0 = 1_790_000_000_000, dirs: string[] = [], engines: CortexEngine[] = [];
afterEach(() => { for (const engine of engines.splice(0)) engine.close(); for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
async function addClaim(engine: CortexEngine, scopeId: string, signer: ReturnType<typeof generateKeypair>, claimKey: string, content: string): Promise<string> {
  const evidence = await engine.recordEvidence({ scopeId, content, sourceUri: `https://ops.example.com/${claimKey}` }, signer);
  const belief = await engine.assertBelief({ scopeId, kind: "fact", claimKey, content, derivedFrom: [evidence.id], quotes: [content] }, signer);
  return belief.id;
}
describe("p92-21 question membership preview", () => {
  test("new eligible key dirties the complete list behind the preview revision", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cortex-p92-21-"));
    dirs.push(dir);
    const engine = new CortexEngine({ dbPath: join(dir, "cortex.db"), now: () => T0 });
    engines.push(engine);
    const human = generateKeypair("human:p92-21", "human");
    engine.registerPrincipal(human);
    const scopeId = engine.createScope({ name: "p92-21 dispatch", kind: "private" }, human).id;
    const ordinary = await addClaim(engine, scopeId, human, "dispatch.route.ordinary", "Blue depot handles ordinary parcels.");
    const contact = await addClaim(engine, scopeId, human, "dispatch.contact.phone", "Dispatch desk answers on extension 4100.");
    const definition: QuestionDefinition = {
      scopeId, slug: "routes", title: "Dispatch routes", question: "Which routes are dispatchable?",
      sections: [
        { sectionKey: "routes", heading: "Dispatch routes", claimKeys: ["dispatch.route.ordinary", "dispatch.route.cold"] },
        { sectionKey: "contact", heading: "Dispatch contact", claimKeys: ["dispatch.contact.phone"] },
      ],
    };
    await engine.defineQuestion(definition, human);
    expect(loadQuestionDefinition(engine, scopeId, "routes")).toEqual(definition);
    const beliefsBefore = engine.listBeliefs(scopeId).length, auditBefore = engine.listAuditEntries(scopeId).length;
    const missingPreview = engine.previewQuestion(scopeId, "routes"), missingInspect = inspectQuestion(engine, scopeId, "routes");
    expect(missingPreview.changed).toContain("routes");
    expect(missingInspect.members["routes"]?.status).toBe("unknown");
    expect(missingInspect.definition).toEqual(definition);
    expect([engine.listBeliefs(scopeId).length, engine.listAuditEntries(scopeId).length]).toEqual([beliefsBefore, auditBefore]);
    const initial = await engine.refreshQuestion(scopeId, "routes", missingPreview.revision, human);
    const initialRoutes = initial.sections.find((section) => section.sectionKey === "routes");
    expect([initialRoutes?.status, initialRoutes?.text]).toEqual(["unknown", null]);
    const cold = await addClaim(engine, scopeId, human, "dispatch.route.cold", "Cold depot handles refrigerated routes.");
    const changedInspect = inspectQuestion(engine, scopeId, "routes");
    expect(changedInspect.members["routes"]?.fingerprint).not.toBe(missingInspect.members["routes"]?.fingerprint);
    const preview = engine.previewQuestion(scopeId, "routes");
    expect(preview.changed).toContain("routes");
    expect(preview.revision).not.toBe(initial.revision);
    const beforeStale = engine.readQuestion(scopeId, "routes");
    const stale = await engine.refreshQuestion(scopeId, "routes", initial.revision, human).catch((err: unknown) => err);
    expect(stale).toBeInstanceOf(CortexError);
    expect(engine.readQuestion(scopeId, "routes")).toEqual(beforeStale);
    const refreshed = await engine.refreshQuestion(scopeId, "routes", preview.revision, human);
    const routes = refreshed.sections.find((section) => section.sectionKey === "routes");
    expect(routes?.status).toBe("active");
    expect(typeof routes?.text).toBe("string");
    expect([...(routes?.supportIds ?? [])].sort()).toEqual([ordinary, cold].sort());
    expect(refreshed.sections.find((section) => section.sectionKey === "contact")?.supportIds).toEqual([contact]);
    const unrelated = await addClaim(engine, scopeId, human, "dispatch.fuel.card", "Fuel cards are kept at the depot.");
    expect(inspectQuestion(engine, scopeId, "routes").members["routes"]?.fingerprint).toBe(changedInspect.members["routes"]?.fingerprint);
    expect(engine.previewQuestion(scopeId, "routes").changed).toEqual([]);
    expect(engine.readQuestion(scopeId, "routes").sections).toEqual(refreshed.sections);
    expect(engine.readQuestion(scopeId, "routes").sections.flatMap((section) => section.supportIds)).not.toContain(unrelated);
  });
});
