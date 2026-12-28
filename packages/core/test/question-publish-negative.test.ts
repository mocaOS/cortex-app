import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CortexEngine, CortexError, applyPageDelta, generateKeypair, loadKnowledgePage } from "../src/index.ts";

const cleanup: Array<{ engine: CortexEngine; dir: string }> = [];
afterAll(() => { for (const { engine, dir } of cleanup) { engine.close(); rmSync(dir, { recursive: true, force: true }); } });
const CONTENT = "Refrigerated parcels go to Green.";
const CLAIM = "dispatch.ordinary";

async function setup() {
  const dir = mkdtempSync(join(tmpdir(), "cortex-p92-30-"));
  const engine = new CortexEngine({ dbPath: join(dir, "cortex.db"), now: () => 1_767_000_000_000 });
  cleanup.push({ engine, dir });
  const human = generateKeypair("human:p92-30", "human");
  engine.registerPrincipal(human);
  const scope = engine.createScope({ name: "p92-30 routes", kind: "private" }, human);
  const evidence = await engine.recordEvidence({ scopeId: scope.id, content: CONTENT, sourceUri: "doc://routes", sourceClass: "test" }, human);
  const belief = await engine.assertBelief({ scopeId: scope.id, kind: "fact", claimKey: CLAIM, content: CONTENT, derivedFrom: [evidence.id], quotes: [CONTENT] }, human);
  const definition = {
    scopeId: scope.id, slug: "routes", title: "Dispatch routes", question: "Where do ordinary parcels go?",
    sections: [{ sectionKey: "ordinary", heading: "Ordinary", claimKeys: [CLAIM] }],
  };
  return { engine, human, scopeId: scope.id, evidence, belief, defined: engine.defineQuestion(definition, human) };
}

describe("p92-30 question publication negative", () => {
  test("stale preview rejects after manual edit without overwriting manual text", async () => {
    const { engine, human, scopeId, evidence, belief, defined } = await setup();
    expect(typeof defined.revision).toBe("string");
    const preview = engine.previewQuestion(scopeId, "routes");
    expect(preview.changed).toContain("ordinary");
    const published = await engine.refreshQuestion(scopeId, "routes", preview.revision, human);
    const section = published.sections.find((entry) => entry.sectionKey === "ordinary");
    expect(section).toMatchObject({ status: "active", text: CONTENT });
    expect(section?.supportIds).toContain(belief.id);
    await applyPageDelta(engine, human, scopeId, "routes", [{
      op: "upsert_section", sectionKey: "ordinary", heading: "Ordinary", body: "Manual note",
      derivedFromIds: [evidence.id], quotes: [{ evidenceId: evidence.id, quote: CONTENT }],
    }]);
    const edited = engine.previewQuestion(scopeId, "routes");
    expect(edited.revision).not.toBe(preview.revision);
    const rejected = await engine.refreshQuestion(scopeId, "routes", preview.revision, human).catch((error: unknown) => error);
    expect(rejected).toBeInstanceOf(CortexError);
    const page = loadKnowledgePage(engine, scopeId, "routes");
    expect(page.sections.find((entry) => entry.sectionKey === "ordinary")?.body).toBe("Manual note");
  });

  test("no-change preview and refresh are idempotent and reads stay write-free", async () => {
    const { engine, human, scopeId, belief } = await setup();
    const preview = engine.previewQuestion(scopeId, "routes");
    const first = await engine.refreshQuestion(scopeId, "routes", preview.revision, human);
    expect(engine.readQuestion(scopeId, "routes")).toEqual(first);
    const beliefs = engine.listBeliefs(scopeId).length;
    const version = loadKnowledgePage(engine, scopeId, "routes").version;
    const section = engine.readQuestion(scopeId, "routes").sections.find((entry) => entry.sectionKey === "ordinary");
    expect(section?.supportIds).toContain(belief.id);
    const steady = engine.previewQuestion(scopeId, "routes");
    expect(steady.changed).toEqual([]);
    expect(await engine.refreshQuestion(scopeId, "routes", steady.revision, human)).toEqual(first);
    expect(engine.listBeliefs(scopeId)).toHaveLength(beliefs);
    expect(loadKnowledgePage(engine, scopeId, "routes").version).toBe(version);
  });
});
