import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CortexEngine, generateKeypair, resolveQuestionSupport } from "../src/index.ts";
const dir = mkdtempSync(join(tmpdir(), "p92-question-read-"));
const engine = new CortexEngine({ dbPath: join(dir, "cortex.db"), now: () => 1_770_000_000_000 });
const human = generateKeypair("human:p92-question-read", "human");
engine.registerPrincipal(human);
afterAll(() => { engine.close(); rmSync(dir, { recursive: true, force: true }); });
const CYCLE = "Invoices are issued on the first business day of each month.", CURRENCY = "Monetary totals are stored as integer cents.";
const REFUND = "Refunds are issued within fourteen days of approval.", SHIPPING = "Shipping cutoff is noon local time.";
function totalChanges(): number { return Number((engine.db.prepare("SELECT total_changes() AS n").get() as { n: number | bigint }).n); }
async function seed(slug: string) {
  const scope = engine.createScope({ name: slug, kind: "private" }, human);
  const record = async (claimKey: string, content: string) => {
    const evidence = await engine.recordEvidence({ scopeId: scope.id, content, sourceUri: `cortex://p92/${claimKey}` }, human);
    const belief = await engine.assertBelief({ scopeId: scope.id, kind: "fact", claimKey, content, derivedFrom: [evidence.id], quotes: [content] }, human);
    return belief.id; };
  const cycleId = await record("billing#cycle", CYCLE), currencyId = await record("billing#currency", CURRENCY);
  const refundId = await record("refunds#window", REFUND), shippingId = await record("shipping#cutoff", SHIPPING);
  const defined = engine.defineQuestion({
    scopeId: scope.id, slug, title: "Billing Handbook", question: "What are billing and refund timelines?",
    sections: [{ sectionKey: "billing", heading: "Billing", claimKeys: ["billing#cycle", "billing#currency"] },
      { sectionKey: "refunds", heading: "Refunds", claimKeys: ["refunds#window"] }] }, human);
  const preview = engine.previewQuestion(scope.id, slug);
  return { scopeId: scope.id, slug, definedRevision: defined.revision, preview, cycleId, currencyId, refundId, shippingId };
}
describe("p92 question read positive controls", () => {
  test("fresh named brief selects declared claim keys and serves active sections zero-write", async () => {
    const fx = await seed("p92-fresh");
    expect(fx.definedRevision.length).toBeGreaterThan(0); expect(fx.preview.revision.length).toBeGreaterThan(0);
    expect([...fx.preview.changed].sort()).toEqual(["billing", "refunds"]);
    const refreshed = await engine.refreshQuestion(fx.scopeId, fx.slug, fx.preview.revision, human);
    const before = totalChanges();
    const view = engine.readQuestion(fx.scopeId, fx.slug);
    expect(totalChanges() - before).toBe(0);
    expect([view.scopeId, view.slug, view.revision]).toEqual([fx.scopeId, fx.slug, refreshed.revision]);
    expect(view.sections.map((s) => s.sectionKey).sort()).toEqual(["billing", "refunds"]);
    const billing = view.sections.find((s) => s.sectionKey === "billing")!;
    const refunds = view.sections.find((s) => s.sectionKey === "refunds")!;
    expect([billing.status, refunds.status]).toEqual(["active", "active"]);
    expect(billing.text).toContain(CYCLE); expect(billing.text).toContain(CURRENCY);
    expect([...billing.supportIds].sort()).toEqual([fx.cycleId, fx.currencyId].sort());
    expect(refunds.text).toBe(REFUND); expect(refunds.supportIds).toEqual([fx.refundId]);
    expect(JSON.stringify(view)).not.toContain(SHIPPING);
  });
  test("paused repair immediately withholds affected section while active sibling stays served", async () => {
    const fx = await seed("p92-paused");
    const refreshed = await engine.refreshQuestion(fx.scopeId, fx.slug, fx.preview.revision, human);
    expect(refreshed.sections.map((s) => s.status)).toEqual(["active", "active"]);
    engine.pauseRepair(); expect(engine.isRepairPaused()).toBe(true);
    engine.forget({ scopeId: fx.scopeId, beliefId: fx.cycleId, reason: "cycle corrected" }, human);
    const before = totalChanges();
    const view = engine.readQuestion(fx.scopeId, fx.slug);
    expect(totalChanges() - before).toBe(0);
    const billing = view.sections.find((s) => s.sectionKey === "billing")!;
    const refunds = view.sections.find((s) => s.sectionKey === "refunds")!;
    expect(billing.status).toBe("withheld_pending_repair"); expect(billing.text).toBeNull();
    expect(refunds.status).toBe("active"); expect(refunds.text).toBe(REFUND);
    expect(refunds.supportIds).toEqual([fx.refundId]);
    expect(JSON.stringify(view)).not.toContain(CYCLE); expect(JSON.stringify(view)).not.toContain(CURRENCY);
  });
  test("archived evidence remains active support across archive, refresh and read", async () => {
    const scope = engine.createScope({ name: "p92-archive", kind: "private" }, human);
    const content = "Ordinary parcels route through Blue.";
    const evidence = await engine.recordEvidence({ scopeId: scope.id, content, sourceUri: "cortex://p92/archive" }, human);
    const belief = await engine.assertBelief({ scopeId: scope.id, kind: "fact", claimKey: "archive#claim", content, derivedFrom: [evidence.id], quotes: [content] }, human);
    engine.defineQuestion({
      scopeId: scope.id, slug: "archive-question", title: "Archive", question: "Where do parcels route?",
      sections: [{ sectionKey: "claim", heading: "Claim", claimKeys: ["archive#claim"] }],
    }, human);
    const initial = engine.previewQuestion(scope.id, "archive-question");
    const first = await engine.refreshQuestion(scope.id, "archive-question", initial.revision, human);
    expect(first.sections.find((s) => s.sectionKey === "claim")).toMatchObject({ status: "active", text: content });
    const archived = await engine.archiveEvidence({ scopeId: scope.id, evidenceId: evidence.id, reason: "citation anchor" }, human);
    expect(archived.archived).toBe(1);
    expect(resolveQuestionSupport(engine, scope.id, belief.id, engine.now())).not.toBeNull();
    const afterArchive = engine.previewQuestion(scope.id, "archive-question");
    const refreshed = await engine.refreshQuestion(scope.id, "archive-question", afterArchive.revision, human);
    expect(refreshed.sections.find((s) => s.sectionKey === "claim")).toMatchObject({ status: "active", text: content, supportIds: [belief.id] });
    const view = engine.readQuestion(scope.id, "archive-question");
    expect(view.sections.find((s) => s.sectionKey === "claim")).toMatchObject({ status: "active", text: content, supportIds: [belief.id] });
  });
});
