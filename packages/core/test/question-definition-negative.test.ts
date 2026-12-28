import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CortexEngine, CortexError, createKnowledgePage, defineQuestion, generateKeypair, validateQuestionDefinition, type QuestionDefinition } from "../src/index.ts";
const dirs: string[] = [];
afterAll(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
const changes = (engine: CortexEngine): number => Number((engine.db.prepare("SELECT total_changes() AS n").get() as { n: number | bigint }).n);
const definition = (scopeId: string, slug: string): QuestionDefinition => ({
  scopeId, slug, title: "Route dispatch", question: "Where should parcels route tonight?",
  sections: [{ sectionKey: "ordinary", heading: "Ordinary parcels", claimKeys: ["route.ordinary"] }],
});
function setup() {
  const dir = mkdtempSync(join(tmpdir(), "cortex-p92-28-")); dirs.push(dir);
  const engine = new CortexEngine({ dbPath: join(dir, "cortex.db"), now: () => 1_780_000_000_000 });
  const human = generateKeypair("human:p92-28", "human"); engine.registerPrincipal(human);
  return { engine, human, scopeId: engine.createScope({ name: "p92-28 routes", kind: "private" }, human).id };
}
async function rejectionOf(run: () => unknown): Promise<unknown> {
  try { await run(); } catch (error) { return error; }
  return undefined;
}
test("validateQuestionDefinition rejects bounds, extra fields, slugs, duplicates and page keys", () => {
  const valid = definition("scope:v", "routes");
  expect(validateQuestionDefinition(valid)).toEqual(valid);
  const section = valid.sections[0]!;
  const many = (n: number, prefix: string) => Array.from({ length: n }, (_, i) => `${prefix}${i}`);
  const bad: unknown[] = [
    null, [], { ...valid, extra: true }, { ...valid, slug: "Routes / ordinary" },
    { ...valid, sections: [] }, { ...valid, sections: many(17, "s").map((key) => ({ sectionKey: key, heading: "H", claimKeys: [`k${key}`] })) },
    { ...valid, sections: [section, section] }, { ...valid, sections: [{ ...section, extra: true }] },
    { ...valid, sections: [{ ...section, claimKeys: [] }] }, { ...valid, sections: [{ ...section, claimKeys: many(17, "claim:") }] },
    { ...valid, sections: [{ ...section, claimKeys: ["route.ordinary", "route.ordinary"] }] },
    { ...valid, sections: [{ ...section, claimKeys: ["page:routes#ordinary"] }] },
    { ...valid, sections: [{ ...section, claimKeys: ["page:other"] }] },
  ];
  for (const input of bad) expect(() => validateQuestionDefinition(input)).toThrow();
});
test("defineQuestion rejects manual slugs, page support and duplicate changes without writes", async () => {
  const { engine, human, scopeId } = setup();
  try {
    const content = "Ordinary parcels go to the Blue depot.";
    const evidence = await engine.recordEvidence({ scopeId, content, sourceUri: "https://docs.example/routes" }, human);
    await engine.assertBelief({ scopeId, kind: "fact", claimKey: "route.ordinary", content, derivedFrom: [evidence.id], quotes: [content] }, human);
    await createKnowledgePage(engine, human, { scopeId, slug: "routes", title: "Manual routes", sections: [
      { sectionKey: "ordinary", heading: "Ordinary", body: content, derivedFromIds: [evidence.id], quotes: [{ evidenceId: evidence.id, quote: content }] },
    ] });
    const manualAt = changes(engine);
    expect(await rejectionOf(() => defineQuestion(engine, definition(scopeId, "routes"), human))).toBeInstanceOf(CortexError);
    expect(changes(engine)).toBe(manualAt);
    const def = definition(scopeId, "routing");
    const first = await defineQuestion(engine, def, human);
    expect(typeof first.revision).toBe("string");
    const definedAt = changes(engine);
    const replay = await defineQuestion(engine, def, human);
    expect(replay.revision).toBe(first.revision); expect(changes(engine)).toBe(definedAt);
    const changed: QuestionDefinition = { ...def, title: "Changed title" };
    expect(await rejectionOf(() => defineQuestion(engine, changed, human))).toBeInstanceOf(CortexError);
    expect(changes(engine)).toBe(definedAt);
    const nested: QuestionDefinition = { ...definition(scopeId, "other"), sections: [{ sectionKey: "ordinary", heading: "Ordinary", claimKeys: ["page:other#ordinary"] }] };
    expect(await rejectionOf(() => defineQuestion(engine, nested, human))).toBeInstanceOf(CortexError);
    expect(changes(engine)).toBe(definedAt);
  } finally { engine.close(); }
});
