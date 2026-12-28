import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CortexEngine, generateKeypair, type PrincipalKeypair } from "../src/index.ts";
import { inspectQuestion, loadQuestionDefinition } from "../src/question-preview.ts";
type QuestionDefinition = { scopeId: string; slug: string; title: string; question: string; sections: { sectionKey: string; heading: string; claimKeys: string[] }[] };
type QuestionView = { scopeId: string; slug: string; revision: string; sections: { sectionKey: string; status: "active" | "withheld_pending_repair" | "contested" | "unknown"; text: string | null; supportIds: string[] }[] };
type QuestionPreview = { revision: string; changed: string[] };
type QuestionEngine = CortexEngine & {
  defineQuestion(def: QuestionDefinition, signer: PrincipalKeypair): { revision: string };
  readQuestion(scopeId: string, slug: string): QuestionView; previewQuestion(scopeId: string, slug: string): QuestionPreview;
  refreshQuestion(scopeId: string, slug: string, expectedRevision: string, signer: PrincipalKeypair): Promise<QuestionView>;
};
const dir = mkdtempSync(join(tmpdir(), "p92-29-")), T0 = 1_800_000_000_000;
const engine = new CortexEngine({ dbPath: join(dir, "cortex.db"), now: () => T0 }) as QuestionEngine;
const human = generateKeypair("human:p92-29", "human"), second = generateKeypair("human:p92-29-second", "human");
engine.registerPrincipal(human); engine.registerPrincipal(second);
const scopeId = engine.createScope({ name: "p92-29 routes", kind: "private" }, human).id;
let uriSeq = 0;
async function claim(signer: PrincipalKeypair, claimKey: string, content: string) {
  const evidence = await engine.recordEvidence({ scopeId, content, sourceUri: `https://example.test/p92-29/${++uriSeq}` }, signer);
  return engine.assertBelief({ scopeId, kind: "fact", claimKey, content, derivedFrom: [evidence.id], quotes: [content] }, signer);
}
const ordinaryText = "Ordinary parcels route to Blue.", coldText = "Refrigerated parcels route to Green from 18:00.", slug = "routes";
const def: QuestionDefinition = { scopeId, slug, title: "Dispatch routes", question: "Where should parcels route?", sections: [
  { sectionKey: "ordinary", heading: "Ordinary parcels", claimKeys: ["dispatch.route.ordinary"] },
  { sectionKey: "cold", heading: "Refrigerated parcels", claimKeys: ["dispatch.route.cold", "dispatch.route.cold.exception"] },
] };
const sectionOf = (view: QuestionView, key: string) => view.sections.find((section) => section.sectionKey === key);
const fp = (inspect: ReturnType<typeof inspectQuestion>, key: string) => inspect.members[key]?.fingerprint ?? "";
afterAll(() => { engine.close(); rmSync(dir, { recursive: true, force: true }); });
describe("p92-29 question preview membership", () => {
  test("unrelated update preserves siblings; relevant membership dirties only its section", async () => {
    await claim(human, "dispatch.route.ordinary", ordinaryText);
    await claim(human, "dispatch.route.cold", "Refrigerated parcels route to Green.");
    expect(engine.defineQuestion(def, human).revision.length).toBeGreaterThan(0);
    expect(loadQuestionDefinition(engine, scopeId, slug)).toEqual(def);
    const first = await engine.refreshQuestion(scopeId, slug, engine.previewQuestion(scopeId, slug).revision, human);
    const baseOrdinary = sectionOf(first, "ordinary");
    expect(baseOrdinary?.status).toBe("active"); expect(baseOrdinary?.text).toBe(ordinaryText);
    const baseline = inspectQuestion(engine, scopeId, slug), fpOrdinary = fp(baseline, "ordinary"), fpCold = fp(baseline, "cold");
    expect(fpOrdinary.length).toBeGreaterThan(0);
    await claim(second, "dispatch.route.depot", "Depot maintenance is scheduled for Friday.");
    const afterUnrelated = inspectQuestion(engine, scopeId, slug);
    expect(afterUnrelated.changed).toEqual(baseline.changed);
    expect(afterUnrelated.changed).not.toContain("ordinary");
    expect(fp(afterUnrelated, "ordinary")).toBe(fpOrdinary); expect(fp(afterUnrelated, "cold")).toBe(fpCold);
    expect(sectionOf(engine.readQuestion(scopeId, slug), "ordinary")).toEqual(baseOrdinary!);
    const before = inspectQuestion(engine, scopeId, slug);
    const exception = await claim(second, "dispatch.route.cold.exception", coldText);
    const preview = engine.previewQuestion(scopeId, slug), after = inspectQuestion(engine, scopeId, slug);
    expect(after.changed).toContain("cold"); expect(after.changed).not.toContain("ordinary");
    expect(after.members["cold"]?.status).toBe("ready");
    expect(after.members["cold"]?.beliefIds).toContain(exception.id);
    expect(fp(after, "ordinary")).toBe(fpOrdinary); expect(fp(after, "cold")).not.toBe(fpCold);
    expect(after.revision).not.toBe(before.revision); expect(preview.revision).toBe(after.revision);
    expect(sectionOf(engine.readQuestion(scopeId, slug), "ordinary")).toEqual(baseOrdinary!);
    await expect(engine.refreshQuestion(scopeId, slug, before.revision, human)).rejects.toThrow();
    const refreshed = await engine.refreshQuestion(scopeId, slug, preview.revision, human);
    expect(sectionOf(refreshed, "ordinary")).toEqual(baseOrdinary!);
    const cold = sectionOf(refreshed, "cold");
    expect(cold?.status).toBe("active"); expect(typeof cold?.text).toBe("string"); expect((cold?.text ?? "").length).toBeGreaterThan(0);
    expect(inspectQuestion(engine, scopeId, slug).changed).toEqual([]);
  });
});
