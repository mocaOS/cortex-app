import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs"; import { tmpdir } from "node:os"; import { join } from "node:path";
import { CortexEngine, CortexError, applyPageDelta, generateKeypair, loadKnowledgePage } from "../src/index.ts";
const T0 = Date.UTC(2026, 11, 28, 12), dirs: string[] = [], engines: CortexEngine[] = [];
afterEach(() => { for (const e of engines.splice(0)) e.close(); for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });
const pageSection = (page: ReturnType<typeof loadKnowledgePage>, key: string) => page.sections.find((entry) => entry.sectionKey === key)!;
const section = (view: { sections: Array<{ sectionKey: string }> }, key: string) =>
  view.sections.find((entry) => entry.sectionKey === key) as unknown as { status: string; text: string | null; supportIds: string[] };
async function rejectsCortex(promise: Promise<unknown>): Promise<void> {
  expect(await promise.then(() => undefined, (caught: unknown) => caught)).toBeInstanceOf(CortexError);
}
async function setup() {
  const dir = mkdtempSync(join(tmpdir(), "p92-publish-")); dirs.push(dir);
  const clock = { value: T0 }, engine = new CortexEngine({ dbPath: join(dir, "cortex.db"), now: () => clock.value }); engines.push(engine);
  const human = generateKeypair("human:p92-publish", "human"); engine.registerPrincipal(human);
  const scopeId = engine.createScope({ name: "p92 publish", kind: "private" }, human).id;
  const seed = async (claimKey: string, content: string) => {
    const evidence = await engine.recordEvidence({ scopeId, content, sourceUri: `https://docs.example.test/${claimKey}` }, human);
    return engine.assertBelief({ scopeId, kind: "fact", claimKey, content, derivedFrom: [evidence.id], quotes: [content] }, human);
  };
  const ordinary = await seed("route.ordinary", "Ordinary parcels route through Blue depot.");
  const cold = await seed("route.cold", "Cold parcels route through Green depot.");
  engine.defineQuestion({ scopeId, slug: "dispatch-routes", title: "Dispatch routes", question: "Where do parcels route?", sections: [
    { sectionKey: "ordinary", heading: "Ordinary", claimKeys: ["route.ordinary"] }, { sectionKey: "cold", heading: "Cold", claimKeys: ["route.cold"] },
  ] }, human);
  return { engine, human, scopeId, clock, ordinary, cold };
}
describe("p92-22 question publication", () => {
  test("updates one section with stable neighbors, no-op idempotency and stale preview guard", async () => {
    const { engine, human, scopeId, clock, ordinary, cold } = await setup(), slug = "dispatch-routes";
    const firstPreview = engine.previewQuestion(scopeId, slug);
    expect([...firstPreview.changed].sort()).toEqual(["cold", "ordinary"]);
    const first = await engine.refreshQuestion(scopeId, slug, firstPreview.revision, human);
    expect(section(first, "ordinary")).toMatchObject({ status: "active", text: ordinary.content, supportIds: [ordinary.id] });
    expect(section(first, "cold")).toMatchObject({ status: "active", text: cold.content, supportIds: [cold.id] });
    const page = loadKnowledgePage(engine, scopeId, slug);
    const ordinaryBefore = pageSection(page, "ordinary"), coldBefore = pageSection(page, "cold");
    const beliefsBefore = engine.listBeliefs(scopeId, true).length, auditBefore = engine.listAuditEntries(scopeId).length;
    const stale = engine.previewQuestion(scopeId, slug);
    expect(stale).toEqual({ revision: first.revision, changed: [] });
    expect(engine.readQuestion(scopeId, slug)).toEqual(first);
    expect(engine.listBeliefs(scopeId, true).length).toBe(beliefsBefore); expect(engine.listAuditEntries(scopeId).length).toBe(auditBefore);
    const unchanged = await engine.refreshQuestion(scopeId, slug, stale.revision, human);
    expect(unchanged).toEqual(first);
    const pageNoop = loadKnowledgePage(engine, scopeId, slug);
    expect(pageNoop.version).toBe(page.version);
    expect(pageNoop.sections.map((s) => s.beliefId)).toEqual(page.sections.map((s) => s.beliefId));
    clock.value = T0 + 10;
    const revisedText = "Ordinary parcels route through Amber depot.";
    const revisedEvidence = await engine.recordEvidence({ scopeId, content: revisedText, sourceUri: "https://docs.example.test/route.ordinary.v2" }, human);
    const revised = await engine.assertBelief({ scopeId, operation: "supersede", validAt: clock.value, kind: "fact", claimKey: "route.ordinary", content: revisedText, derivedFrom: [revisedEvidence.id], quotes: [revisedText] }, human);
    const preview = engine.previewQuestion(scopeId, slug);
    expect(preview.changed).toEqual(["ordinary"]);
    const updated = await engine.refreshQuestion(scopeId, slug, preview.revision, human);
    expect(section(updated, "ordinary")).toMatchObject({ status: "active", text: revisedText, supportIds: [revised.id] });
    expect(section(updated, "cold")).toMatchObject({ status: "active", text: cold.content, supportIds: [cold.id] });
    const pageAfter = loadKnowledgePage(engine, scopeId, slug), coldAfter = pageSection(pageAfter, "cold"), ordinaryAfter = pageSection(pageAfter, "ordinary");
    expect(coldAfter.beliefId).toBe(coldBefore.beliefId); expect(coldAfter.body).toBe(coldBefore.body);
    expect(ordinaryAfter.beliefId).not.toBe(ordinaryBefore.beliefId); expect(ordinaryAfter.body).toBe(revisedText);
    expect(engine.readQuestion(scopeId, slug)).toEqual(updated);
    await rejectsCortex(engine.refreshQuestion(scopeId, slug, stale.revision, human));
    expect(engine.readQuestion(scopeId, slug)).toEqual(updated);
  });
  test("intentional remove_section excludes removed section and sibling repair refreshes cleanly", async () => {
    const { engine, human, scopeId, clock } = await setup(), slug = "dispatch-routes";
    const firstPreview = engine.previewQuestion(scopeId, slug);
    await engine.refreshQuestion(scopeId, slug, firstPreview.revision, human);
    await applyPageDelta(engine, human, scopeId, slug, [
      { op: "remove_section", sectionKey: "ordinary", reason: "manual removal" },
    ], { reason: "manual removal" });
    const removedPreview = engine.previewQuestion(scopeId, slug);
    expect(removedPreview.changed).not.toContain("ordinary");
    const removedView = engine.readQuestion(scopeId, slug).sections.find((entry) => entry.sectionKey === "ordinary");
    expect(removedView).toMatchObject({ status: "unknown", text: null, supportIds: [] });
    clock.value = T0 + 10;
    const revisedCold = "Cold parcels route through Amber depot.";
    const revisedEvidence = await engine.recordEvidence({ scopeId, content: revisedCold, sourceUri: "https://docs.example.test/route.cold.v2" }, human);
    const revised = await engine.assertBelief({ scopeId, operation: "supersede", validAt: clock.value, kind: "fact", claimKey: "route.cold", content: revisedCold, derivedFrom: [revisedEvidence.id], quotes: [revisedCold] }, human);
    const preview = engine.previewQuestion(scopeId, slug);
    expect(preview.changed).toEqual(["cold"]);
    const updated = await engine.refreshQuestion(scopeId, slug, preview.revision, human);
    expect(section(updated, "cold")).toMatchObject({ status: "active", text: revisedCold, supportIds: [revised.id] });
    expect(section(updated, "ordinary")).toMatchObject({ status: "unknown", text: null, supportIds: [] });
    const page = loadKnowledgePage(engine, scopeId, slug);
    expect(page.sections.map((entry) => entry.sectionKey)).toEqual(["cold"]);
    expect(pageSection(page, "cold").body).toBe(revisedCold);
  });
  test("automated withholding leaves no tombstone and recovers the same body after conflict clears", async () => {
    const { engine, human, scopeId, clock } = await setup(), slug = "dispatch-routes";
    const initialPreview = engine.previewQuestion(scopeId, slug);
    const initial = await engine.refreshQuestion(scopeId, slug, initialPreview.revision, human);
    expect(section(initial, "ordinary")).toMatchObject({ status: "active", text: "Ordinary parcels route through Blue depot." });
    clock.value = T0 + 10;
    const conflictText = "Ordinary parcels route through Red depot.";
    const conflictEvidence = await engine.recordEvidence({ scopeId, content: conflictText, sourceUri: "https://docs.example.test/route.ordinary.conflict" }, human);
    const conflict = await engine.assertBelief({ scopeId, kind: "fact", claimKey: "route.ordinary", content: conflictText, derivedFrom: [conflictEvidence.id], quotes: [conflictText] }, human);
    const tombstonesBefore = engine.writeGateway.listTombstones(scopeId).length;
    const conflictPreview = engine.previewQuestion(scopeId, slug);
    expect(conflictPreview.changed).toContain("ordinary");
    const withheld = await engine.refreshQuestion(scopeId, slug, conflictPreview.revision, human);
    expect(section(withheld, "ordinary")).toMatchObject({ status: "contested", text: null });
    expect(section(withheld, "cold")).toMatchObject({ status: "active", text: "Cold parcels route through Green depot." });
    expect(engine.writeGateway.listTombstones(scopeId).length).toBe(tombstonesBefore);
    engine.forget({ scopeId, beliefId: conflict.id, reason: "conflict withdrawn" }, human);
    const approver = generateKeypair("human:p92-approver", "human");
    engine.registerPrincipal(approver);
    const original = engine.listBeliefs(scopeId).find((belief) => belief.claimKey === "route.ordinary")!;
    engine.approveBelief(original.id, original.payloadHash, approver);
    const recoveryPreview = engine.previewQuestion(scopeId, slug);
    expect(recoveryPreview.changed).toEqual(["ordinary"]);
    const recovered = await engine.refreshQuestion(scopeId, slug, recoveryPreview.revision, human);
    expect(section(recovered, "ordinary")).toMatchObject({ status: "active", text: original.content, supportIds: [original.id] });
    expect(section(recovered, "cold")).toMatchObject({ status: "active", text: "Cold parcels route through Green depot." });
    expect(engine.readQuestion(scopeId, slug)).toEqual(recovered);
    expect(engine.verifyAuditChain().ok).toBe(true);
  });
  test("intentionally removed section freezes preview revision while support changes", async () => {
    const { engine, human, scopeId, clock } = await setup(), slug = "dispatch-routes";
    const firstPreview = engine.previewQuestion(scopeId, slug);
    await engine.refreshQuestion(scopeId, slug, firstPreview.revision, human);
    await applyPageDelta(engine, human, scopeId, slug, [
      { op: "remove_section", sectionKey: "ordinary", reason: "manual removal" },
    ], { reason: "manual removal" });
    const baseline = engine.previewQuestion(scopeId, slug);
    expect(baseline.changed).toEqual([]);
    clock.value = T0 + 10;
    const revisedText = "Ordinary parcels route through Amber depot.";
    const revisedEvidence = await engine.recordEvidence({ scopeId, content: revisedText, sourceUri: "https://docs.example.test/route.ordinary.removed.v2" }, human);
    await engine.assertBelief({ scopeId, operation: "supersede", validAt: clock.value, kind: "fact", claimKey: "route.ordinary", content: revisedText, derivedFrom: [revisedEvidence.id], quotes: [revisedText] }, human);
    const after = engine.previewQuestion(scopeId, slug);
    expect(after.changed).toEqual([]);
    expect(after.revision).toBe(baseline.revision);
    expect(engine.readQuestion(scopeId, slug).sections.find((entry) => entry.sectionKey === "ordinary"))
      .toMatchObject({ status: "unknown", text: null, supportIds: [] });
  });
});
