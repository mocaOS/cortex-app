import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CortexEngine, generateKeypair } from "../src/index.ts";

const dirs: string[] = [];
const engines: CortexEngine[] = [];
type Signer = ReturnType<typeof generateKeypair>;
type View = { revision: string; sections: Array<{ sectionKey: string; status: string; text: string | null; supportIds: string[] }> };

function setup() {
  const dir = mkdtempSync(join(tmpdir(), "cortex-p92-31-")); dirs.push(dir);
  const engine = new CortexEngine({ dbPath: join(dir, "cortex.db"), now: () => 1_767_000_000_000 }); engines.push(engine);
  const signer = generateKeypair("human:p92-31", "human"); engine.registerPrincipal(signer);
  const scopeId = engine.createScope({ id: "scope:p92-31", name: "p92-31", kind: "private" }, signer).id;
  return { engine, signer, scopeId };
}
afterEach(() => {
  for (const engine of engines.splice(0)) engine.close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
function section(view: View, key: string): View["sections"][number] {
  const found = view.sections.find((entry) => entry.sectionKey === key);
  if (!found) throw new Error(`missing section ${key}`);
  return found;
}
async function seed(engine: CortexEngine, signer: Signer, scopeId: string, claimKey: string, content: string) {
  const evidence = await engine.recordEvidence({ scopeId, content, sourceUri: `https://dispatch.example/${claimKey}` }, signer);
  const belief = await engine.assertBelief({ scopeId, kind: "fact", claimKey, content, derivedFrom: [evidence.id], quotes: [content] }, signer);
  return { evidenceId: evidence.id, beliefId: belief.id };
}
async function define(engine: CortexEngine, signer: Signer, scopeId: string, sections: Array<{ sectionKey: string; heading: string; claimKeys: string[] }>) {
  const def = { scopeId, slug: "routes", title: "Dispatch routes", question: "Where should tonight's parcels be routed?", sections };
  expect((await engine.defineQuestion(def, signer)).revision.length).toBeGreaterThan(0);
  return engine.refreshQuestion(scopeId, "routes", engine.previewQuestion(scopeId, "routes").revision, signer);
}
describe("p92 question read negative", () => {
  test("revoked support is withheld immediately while worker stopped; selection preserves active sibling", async () => {
    const { engine, signer, scopeId } = setup();
    const blue = await seed(engine, signer, scopeId, "dispatch.route.ordinary", "Ordinary parcels route to Blue depot.");
    const green = await seed(engine, signer, scopeId, "dispatch.route.cold", "Refrigerated parcels route to Green depot.");
    const night = await seed(engine, signer, scopeId, "dispatch.route.escalation", "Unroutable parcels escalate to the night dispatcher.");
    const view = await define(engine, signer, scopeId, [
      { sectionKey: "routes", heading: "Routes", claimKeys: ["dispatch.route.ordinary", "dispatch.route.cold"] },
      { sectionKey: "escalation", heading: "Escalation", claimKeys: ["dispatch.route.escalation"] },
    ]);
    const routes = section(view, "routes");
    const escalation = section(view, "escalation");
    expect(routes.status).toBe("active"); expect(routes.text).not.toBeNull();
    expect([...routes.supportIds].sort()).toEqual([blue.beliefId, green.beliefId].sort());
    expect(escalation.status).toBe("active"); expect(escalation.supportIds).toEqual([night.beliefId]);
    engine.forget({ scopeId, evidenceId: green.evidenceId, reason: "cold source revoked while worker stopped" }, signer);
    const dirty = engine.previewQuestion(scopeId, "routes");
    expect(dirty.changed).toEqual(["routes"]);
    const withheld = engine.readQuestion(scopeId, "routes");
    const routesAfter = section(withheld, "routes");
    expect(routesAfter.status).toBe("withheld_pending_repair"); expect(routesAfter.text).toBeNull();
    expect(routesAfter.supportIds).not.toContain(green.beliefId);
    expect(section(withheld, "escalation")).toEqual(escalation);
    expect(withheld.revision).toBe(view.revision);
    expect(engine.readQuestion(scopeId, "routes")).toEqual(withheld);
    expect(engine.previewQuestion(scopeId, "routes")).toEqual(dirty);
  });
});
