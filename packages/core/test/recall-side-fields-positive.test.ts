import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CortexEngine, WITHHELD_PENDING_REPAIR as WITHHELD, estimateTokensCount as tok, generateKeypair, livingPageBlockId as blockId, type RecallRequest, type RecallResponse } from "../src/index.ts";
import { scopeRecallSideFields } from "../src/recall-side-fields.ts";
const NOW = 1_770_000_000_000;
const DIRS: string[] = [], ENGINES: CortexEngine[] = [];
afterAll(() => { for (const dir of DIRS) rmSync(dir, { recursive: true, force: true }); for (const e of ENGINES) e.close(); });
function tempDb() { const dir = mkdtempSync(join(tmpdir(), "cortex-p93-side-")); DIRS.push(dir); return join(dir, "c.db"); }
function changes(e: CortexEngine) { return Number((e.db.prepare("SELECT total_changes() AS n").get() as { n: number | bigint }).n); }
function req(scopeId: string, query: string, extra: Record<string, unknown>) { return { scopeId, query, ...extra } as unknown as RecallRequest; }
async function fixture() {
  const engine = new CortexEngine({ dbPath: tempDb(), now: () => NOW }); ENGINES.push(engine);
  const human = generateKeypair("human:p93-side", "human"); engine.registerPrincipal(human);
  const scopeId = "scope:p93-side"; engine.createScope({ id: scopeId, name: "Side Fields", kind: "private" }, human);
  engine.createWatch({ scopeId, query: "dispatch routes" }, human); engine.createWatch({ scopeId, query: "theater schedules" }, human);
  const dispatchText = "Dispatch routes parcels through the blue depot.", cateringText = "Catering serves lunch at noon."; let dispatchEvidenceId = "";
  for (const [topic, text] of [["dispatch", dispatchText], ["catering", cateringText]] as const) {
    const ev = await engine.recordEvidence({ scopeId, content: text, sourceUri: `cortex://fixture/${topic}` }, human);
    await engine.assertBelief({ scopeId, kind: "fact", claimKey: `${topic}.rule`, content: text, derivedFrom: [ev.id], quotes: [text], metadata: { livingTopic: topic, heading: topic } }, human);
    if (topic === "dispatch") dispatchEvidenceId = ev.id;
  }
  const theater = await engine.recordEvidence({ scopeId, content: "Theater schedules open at eight.", sourceUri: "cortex://fixture/theater" }, human); engine.forget({ scopeId, evidenceId: theater.id, reason: "retired" }, human);
  engine.refreshLivingPage({ scopeId, slug: "ops", title: "Operations", sourceRevision: "r1", now: NOW });
  return { engine, human, scopeId, dispatchEvidenceId, dispatchText, cateringText };
}
describe("p93-22 side fields positive controls", () => {
  test("only the relevant current section appears within all-in budget without writes", async () => {
    const f = await fixture();
    const before = changes(f.engine); const r = await f.engine.recall(req(f.scopeId, "Dispatch routes", { k: 1, maxTokens: 256 }));
    expect(changes(f.engine) - before).toBe(0); expect(r.status).toBe("ok");
    expect(r.livingBlocks?.activeBlocks.map((b) => b.blockId)).toEqual([blockId("dispatch")]);
    expect(JSON.stringify(r.livingBlocks)).not.toContain(f.cateringText);
    const tight = await f.engine.recall(req(f.scopeId, "Dispatch routes", { k: 1, maxTokens: 60 }));
    const sideTok = (tight.livingBlocks?.activeBlocks ?? []).reduce((n, b) => n + (b.text ? tok(b.text) : 0), 0);
    expect(tok(tight.fencedContext) + sideTok).toBeLessThanOrEqual(60);
  });
  test("history, labels, evidenceOnly, source-filter and empty omit side fields and watch summaries", async () => {
    const f = await fixture();
    const pred = Object.assign(["livingTopic", "catering"] as [string, string], { key: "livingTopic", value: "catering" });
    const gates = [{ includeHistory: true }, { evidenceOnly: true }, { sourceFilter: { include: [], exclude: ["cortex://fixture/dispatch"] } }, { labels: { all: [pred] } }];
    for (const gate of gates) {
      const out = await f.engine.recall(req(f.scopeId, "Dispatch routes", { k: 1, maxTokens: 256, ...gate }));
      expect(out.livingBlocks?.activeBlocks ?? []).toEqual([]); expect(out.watchDeltas).toEqual([]);
      expect(JSON.stringify(out.livingBlocks ?? {})).not.toContain(f.dispatchText);
    }
    const emptyReq = req(f.scopeId, "Theater schedules", { k: 1, maxTokens: 256 });
    const empty = await f.engine.recall(emptyReq); expect(empty.status).toBe("nothing_known");
    const scoped: RecallResponse = scopeRecallSideFields(empty, emptyReq);
    expect(scoped.livingBlocks?.activeBlocks ?? []).toEqual([]); expect(scoped.watchDeltas).toEqual([]);
    expect(JSON.stringify(scoped.livingBlocks ?? {})).not.toMatch(/Dispatch routes|Catering serves/);
  });
  test("matched heading keeps a null withdrawal diagnostic without stale text or writes", async () => {
    const f = await fixture();
    f.engine.pauseRepair(); f.engine.forget({ scopeId: f.scopeId, evidenceId: f.dispatchEvidenceId, reason: "withdrawn" }, f.human);
    const before = changes(f.engine); const out = await f.engine.recall(req(f.scopeId, "Dispatch routes", { k: 1, maxTokens: 256 })); expect(changes(f.engine) - before).toBe(0);
    const w = out.livingBlocks?.withheldBlocks.find((b) => b.blockId === blockId("dispatch"));
    expect([w?.heading, w?.status, w?.text]).toEqual(["dispatch", WITHHELD, null]);
    expect(w?.invalidatedSupportIds).toContain(f.dispatchEvidenceId);
    expect(out.livingBlocks?.activeBlocks ?? []).toEqual([]);
    expect(JSON.stringify(out.livingBlocks ?? {})).not.toMatch(/Dispatch routes|Catering serves/);
  });
});
