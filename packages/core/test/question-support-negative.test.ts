import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs"; import { tmpdir } from "node:os"; import { join } from "node:path";
import { CortexEngine, CortexError, generateKeypair, resolveQuestionSupport, type PrincipalKeypair } from "../src/index.ts";
const NOW = Date.UTC(2026, 11, 28, 12), dirs: string[] = [], engines: CortexEngine[] = [];
afterEach(() => { for (const e of engines.splice(0)) e.close(); for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });
function setup() {
  const dir = mkdtempSync(join(tmpdir(), "cortex-p92-26-")); dirs.push(dir);
  const engine = new CortexEngine({ dbPath: join(dir, "cortex.db"), now: () => NOW }); engines.push(engine);
  const human = generateKeypair("human:p92-26", "human"); engine.registerPrincipal(human);
  return { engine, human, scopeId: engine.createScope({ name: "p92-26", kind: "private" }, human).id };
}
async function seed(engine: CortexEngine, signer: PrincipalKeypair, scopeId: string, claimKey: string, content: string, opts: { validAt?: number; kind?: "fact" | "summary"; metadata?: Record<string, unknown> } = {}) {
  const evidence = await engine.recordEvidence({ scopeId, content, sourceUri: `https://example.org/${scopeId}/${claimKey}/${content.replace(/[^a-z0-9]+/giu, "-")}` }, signer);
  const belief = await engine.assertBelief({ scopeId, kind: opts.kind ?? "fact", claimKey, content, derivedFrom: [evidence.id], quotes: [{ evidenceId: evidence.id, quote: content }] as unknown as string[], ...(opts.validAt !== undefined ? { validAt: opts.validAt } : {}), ...(opts.metadata ? { metadata: opts.metadata } : {}) }, signer);
  return { evidence, belief, content };
}
const question = (scopeId: string, sections: Array<{ sectionKey: string; claimKeys: string[] }>) => ({ scopeId, slug: "routes", title: "Routes", question: "Where do parcels route?", sections: sections.map((entry) => ({ ...entry, heading: entry.sectionKey })) });
const section = (view: ReturnType<CortexEngine["readQuestion"]>, key: string) => view.sections.find((entry) => entry.sectionKey === key);
const snapshot = (engine: CortexEngine) => { const count = (table: string) => Number((engine.db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n?: number } | null)?.n ?? 0); return { evidence: count("evidence"), beliefs: count("beliefs"), derivations: count("derivations"), audit: count("audit_log") }; };

describe("p92-26 question support standing", () => {
  test("guarded refresh yields exact accepted support; missing claimKeys withhold; reads do not write", async () => {
    const { engine, human, scopeId } = setup();
    const ordinary = await seed(engine, human, scopeId, "routes.ordinary", "Ordinary parcels route through Blue depot.");
    const cold = await seed(engine, human, scopeId, "routes.cold", "Cold parcels route through Ice depot.");
    engine.defineQuestion(question(scopeId, [{ sectionKey: "ordinary", claimKeys: ["routes.ordinary"] }, { sectionKey: "mixed", claimKeys: ["routes.ordinary", "routes.cold"] }, { sectionKey: "pending", claimKeys: ["routes.pending"] }]), human);
    const preview = engine.previewQuestion(scopeId, "routes"), refreshed = await engine.refreshQuestion(scopeId, "routes", preview.revision, human);
    await expect(engine.refreshQuestion(scopeId, "routes", `${preview.revision}:stale`, human)).rejects.toThrow(CortexError);
    const view = engine.readQuestion(scopeId, "routes"); expect(view.revision).toBe(refreshed.revision);
    expect(section(view, "ordinary")).toMatchObject({ status: "active", supportIds: [ordinary.belief.id] }); expect(section(view, "ordinary")?.text).toContain(ordinary.content);
    expect([...(section(view, "mixed")?.supportIds ?? [])].sort()).toEqual([cold.belief.id, ordinary.belief.id].sort());
    expect(section(view, "pending")).toMatchObject({ text: null }); expect(section(view, "pending")?.status).not.toBe("active");
    expect(resolveQuestionSupport(engine, scopeId, ordinary.belief.id, NOW)).toEqual({ beliefId: ordinary.belief.id, text: ordinary.content, quotes: [{ evidenceId: ordinary.evidence.id, quote: ordinary.content }] });
    const before = snapshot(engine); engine.previewQuestion(scopeId, "routes"); engine.readQuestion(scopeId, "routes"); resolveQuestionSupport(engine, scopeId, ordinary.belief.id, NOW); expect(snapshot(engine)).toEqual(before);
    const pending = await seed(engine, human, scopeId, "routes.pending", "Pending parcels await routing.");
    const next = engine.previewQuestion(scopeId, "routes"); expect(next.changed).toContain("pending");
    const updated = await engine.refreshQuestion(scopeId, "routes", next.revision, human);
    expect(section(updated, "pending")).toMatchObject({ status: "active" }); expect(section(updated, "pending")?.supportIds).toContain(pending.belief.id);
  });
  test("withdrawal withholds dependent section, preserves independent section, rejects sibling quote borrowing", async () => {
    const { engine, human, scopeId } = setup();
    const ordinary = await seed(engine, human, scopeId, "routes.ordinary", "Ordinary parcels route through Blue depot.");
    const cold = await seed(engine, human, scopeId, "routes.cold", "Cold parcels route through Ice depot.");
    const sharedQuote = "Shared route phrase";
    const e1 = await engine.recordEvidence({ scopeId, content: sharedQuote, sourceUri: "https://example.org/shared-a" }, human);
    const e2 = await engine.recordEvidence({ scopeId, content: `${sharedQuote} duplicate source`, sourceUri: "https://example.org/shared-b" }, human);
    const sharedBelief = await engine.assertBelief({ scopeId, kind: "fact", claimKey: "routes.shared", content: sharedQuote, derivedFrom: [e1.id, e2.id], quotes: [{ evidenceId: e1.id, quote: sharedQuote }] as unknown as string[] }, human);
    engine.defineQuestion(question(scopeId, [{ sectionKey: "ordinary", claimKeys: ["routes.ordinary"] }, { sectionKey: "cold", claimKeys: ["routes.cold"] }, { sectionKey: "shared", claimKeys: ["routes.shared"] }]), human);
    const preview = engine.previewQuestion(scopeId, "routes"); await engine.refreshQuestion(scopeId, "routes", preview.revision, human);
    const before = engine.readQuestion(scopeId, "routes"), coldBefore = section(before, "cold"); expect(coldBefore?.status).toBe("active");
    expect(resolveQuestionSupport(engine, scopeId, sharedBelief.id, NOW)?.quotes).toEqual([{ evidenceId: e1.id, quote: sharedQuote }]);
    engine.forget({ evidenceId: ordinary.evidence.id, reason: "p92 withdrawal" }, human); expect(resolveQuestionSupport(engine, scopeId, ordinary.belief.id, NOW)).toBeNull();
    const withdrew = engine.readQuestion(scopeId, "routes");
    expect(section(withdrew, "ordinary")).toMatchObject({ status: "withheld_pending_repair", text: null }); expect(section(withdrew, "cold")).toEqual(coldBefore);
    engine.forget({ evidenceId: e1.id, reason: "p92 sibling withdrawal" }, human);
    expect(resolveQuestionSupport(engine, scopeId, sharedBelief.id, NOW)).toBeNull(); expect(section(engine.readQuestion(scopeId, "routes"), "shared")?.text).toBeNull();
    const next = engine.previewQuestion(scopeId, "routes");
    await expect(engine.refreshQuestion(scopeId, "routes", `${before.revision}:stale`, human)).rejects.toThrow(CortexError);
    const refreshed = await engine.refreshQuestion(scopeId, "routes", next.revision, human);
    expect(section(refreshed, "cold")).toEqual(coldBefore); expect(section(refreshed, "ordinary")?.text).toBeNull(); expect(section(refreshed, "shared")?.text).toBeNull();
  });
  test("scope, time, page, chain and unaccepted standing fail closed; model flags and wrong approvals cannot grant", async () => {
    const { engine, human, scopeId } = setup();
    const otherScope = engine.createScope({ name: "p92-26-other", kind: "private" }, human).id;
    const valid = await seed(engine, human, scopeId, "routes.ordinary", "Ordinary parcels route through Blue depot.");
    expect(resolveQuestionSupport(engine, otherScope, valid.belief.id, NOW)).toBeNull();
    const future = await seed(engine, human, scopeId, "routes.future", "Future parcels route next month.", { validAt: NOW + 10_000 });
    expect(resolveQuestionSupport(engine, scopeId, future.belief.id, NOW)).toBeNull();
    expect(resolveQuestionSupport(engine, scopeId, future.belief.id, NOW + 20_000)).toEqual({ beliefId: future.belief.id, text: future.content, quotes: [{ evidenceId: future.evidence.id, quote: future.content }] });
    const page = await seed(engine, human, scopeId, "page:routes#ordinary", "Page section body.", { kind: "summary", metadata: { pageSlug: "routes", sectionKey: "ordinary" } });
    const chain = await seed(engine, human, scopeId, "routes.chain", "Chained route claim.");
    const indirect = await engine.assertBelief({ scopeId, kind: "fact", claimKey: "routes.indirect", content: "Indirect route claim.", derivedFrom: [chain.belief.id] }, human);
    expect(resolveQuestionSupport(engine, scopeId, page.belief.id, NOW)).toBeNull(); expect(resolveQuestionSupport(engine, scopeId, indirect.id, NOW)).toBeNull();
    const rival = await seed(engine, human, scopeId, "routes.ordinary", "Ordinary parcels route through Red depot.", { metadata: { approvedByHuman: true, modelApproved: true } });
    const model = generateKeypair("agent:p92-26", "agent", "machine-p92-26", human.principalId); engine.registerPrincipal(model);
    expect(engine.getBelief(rival.belief.id)?.standing).toBe("contested"); expect(resolveQuestionSupport(engine, scopeId, rival.belief.id, NOW)).toBeNull();
    expect(() => engine.approveBelief(rival.belief.id, "0".repeat(64), human)).toThrow(CortexError); expect(() => engine.approveBelief(rival.belief.id, rival.belief.payloadHash, model)).toThrow(CortexError);
    expect(engine.getBelief(rival.belief.id)?.standing).toBe("contested");
    engine.defineQuestion(question(scopeId, [{ sectionKey: "conflict", claimKeys: ["routes.ordinary"] }]), human);
    const view = await engine.refreshQuestion(scopeId, "routes", engine.previewQuestion(scopeId, "routes").revision, human);
    expect(section(view, "conflict")).toMatchObject({ status: "contested", text: null });
  });
});
