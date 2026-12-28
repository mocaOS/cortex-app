import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CortexEngine, generateKeypair } from "../src/index.ts";
import { verifyDerivedErasureClosure } from "../src/p97-derived-erasure.ts";

const FORBIDDEN = "FORGOTTEN theater schedule: doors open at 18:00 for the blue stage.";
const SIBLING = "Independent policy: ordinary parcels route through Blue depot nightly.";
const dirs: string[] = [], engines: CortexEngine[] = [];
afterEach(() => {
  for (const engine of engines.splice(0)) { try { engine.close(); } catch {} }
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
function totalChanges(engine: CortexEngine): number {
  return Number((engine.db.prepare("SELECT total_changes() AS n").get() as { n: number | bigint }).n);
}
async function setup(slug: string) {
  const dir = mkdtempSync(join(tmpdir(), "cortex-p97-erasure-")); dirs.push(dir);
  const engine = new CortexEngine({ dbPath: join(dir, "cortex.db"), now: () => 1_790_000_000_000 });
  engines.push(engine);
  const human = generateKeypair("human:p97-erasure", "human"); engine.registerPrincipal(human);
  const scopeId = engine.createScope({ name: slug, kind: "private" }, human).id;
  const seed = async (claimKey: string, content: string) => {
    const evidence = await engine.recordEvidence({ scopeId, content, sourceUri: `cortex://p97/${claimKey}` }, human);
    const belief = await engine.assertBelief({ scopeId, kind: "fact", claimKey, content,
      derivedFrom: [evidence.id], quotes: [content], metadata: { livingTopic: "dispatch", heading: claimKey } }, human);
    return { evidence, belief };
  };
  const forgotten = await seed("theater.schedule", FORBIDDEN);
  const sibling = await seed("route.ordinary", SIBLING);
  engine.defineQuestion({ scopeId, slug, title: "Dispatch", question: "What are the schedules and routes?",
    sections: [{ sectionKey: "schedule", heading: "Schedule", claimKeys: ["theater.schedule"] },
      { sectionKey: "ordinary", heading: "Ordinary", claimKeys: ["route.ordinary"] }] }, human);
  await engine.refreshQuestion(scopeId, slug, engine.previewQuestion(scopeId, slug).revision, human);
  engine.refreshLivingPage(scopeId, "dispatch-routes");
  engine.forget({ evidenceId: forgotten.evidence.id, reason: "erasure request" }, human);
  await engine.rebuildFromEvidence(scopeId, human);
  return { engine, human, scopeId, slug, forgotten, sibling };
}
describe("p97 derived payload erasure closure positive controls", () => {
  test("forget plus rebuild closes audited surfaces while unrelated sibling survives", async () => {
    const { engine, scopeId, slug, forgotten } = await setup("p97-erasure-clean");
    const result = verifyDerivedErasureClosure(engine, scopeId, forgotten.evidence.id, FORBIDDEN);
    expect(result.ok).toBe(true); expect(result.leaks).toEqual([]);
    expect(result.survivingSiblingCount).toBeGreaterThanOrEqual(1);
    const view = engine.readQuestion(scopeId, slug);
    const ordinary = view.sections.find((section) => section.sectionKey === "ordinary");
    expect(ordinary?.status).toBe("active"); expect(ordinary?.text).toContain(SIBLING);
    expect(JSON.stringify(view)).not.toContain(FORBIDDEN);
    expect(JSON.stringify(engine.refreshLivingPage(scopeId, "dispatch-routes"))).not.toContain(FORBIDDEN);
  });
  test("inspection is zero-write and forgotten plaintext stays gone after another reindex", async () => {
    const { engine, human, scopeId, forgotten, sibling } = await setup("p97-erasure-reindex");
    const before = totalChanges(engine);
    const result = verifyDerivedErasureClosure(engine, scopeId, forgotten.evidence.id, FORBIDDEN);
    expect(totalChanges(engine) - before).toBe(0); expect(result.ok).toBe(true);
    await engine.rebuildFromEvidence(scopeId, human);
    const again = verifyDerivedErasureClosure(engine, scopeId, forgotten.evidence.id, FORBIDDEN);
    expect([again.ok, again.leaks.length]).toEqual([true, 0]);
    expect(engine.getEvidence(sibling.evidence.id)).toBeDefined();
    expect(engine.listEvidence(scopeId).some((row) => row.content?.includes(FORBIDDEN))).toBe(false);
  });
  test("crypto-shredded evidence quote is scrubbed from persisted living page", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cortex-p97-erasure-quote-")); dirs.push(dir);
    const engine = new CortexEngine({ dbPath: join(dir, "cortex.db"), now: () => 1_790_000_000_000 });
    engines.push(engine);
    const human = generateKeypair("human:p97-erasure-quote", "human"); engine.registerPrincipal(human);
    const scopeId = engine.createScope({ name: "p97-erasure-quote", kind: "private" }, human).id;
    const forbidden = "FORGOTTEN-7QX Renate Hütter invoice 4711";
    const evidence = await engine.recordEvidence({
      scopeId, content: forbidden, sourceUri: "cortex://p97/invoice-4711",
    }, human);
    await engine.assertBelief({
      scopeId, kind: "fact", claimKey: "invoice.summary", content: "Invoice summary 4711",
      derivedFrom: [evidence.id], quotes: [forbidden],
      metadata: { livingTopic: "dispatch", heading: "invoice" },
    }, human);
    engine.refreshLivingPage(scopeId, "invoice-page");
    const stored = engine.db.prepare("SELECT page_json FROM p65_living_pages WHERE scope_id = ?").get(
      scopeId,
    ) as { page_json: string } | undefined;
    expect(stored?.page_json ?? "").toContain(forbidden);
    engine.forget({ evidenceId: evidence.id, reason: "erasure request" }, human);
    const closure = verifyDerivedErasureClosure(engine, scopeId, evidence.id, forbidden);
    expect(closure).toEqual({ ok: true, leaks: [], survivingSiblingCount: 0 });
  });
});
