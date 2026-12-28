import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CortexEngine, generateKeypair, resolveQuestionSupport } from "../src/index.ts";

const T0 = Date.UTC(2026, 11, 28, 12);
const ORDINARY = "Ordinary parcels route through Blue depot.";
const COLD = "Cold parcels route through Green depot.";
const FRAGILE_A = "Fragile parcels route through Red depot.";
const FRAGILE_B = "Fragile parcels route through Yellow depot.";

function byKey<T extends { sectionKey: string }>(view: { sections: readonly T[] }, key: string): T {
  const found = view.sections.find((section) => section.sectionKey === key);
  if (!found) throw new Error(`missing section ${key}`);
  return found;
}

describe("question support positive control", () => {
  test("accepted support survives guarded refresh while withdrawal and wrong approval withhold", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cortex-p92-question-"));
    const engine = new CortexEngine({ dbPath: join(dir, "cortex.db"), now: () => T0 });
    try {
      const author = generateKeypair("human:p92-author", "human");
      const approver = generateKeypair("human:p92-approver", "human");
      engine.registerPrincipal(author); engine.registerPrincipal(approver);
      const scopeId = engine.createScope({ name: "p92 question support", kind: "private" }, author).id;
      const evOrdinary = await engine.recordEvidence({ scopeId, content: ORDINARY }, author);
      const evCold = await engine.recordEvidence({ scopeId, content: COLD }, author);
      const evFragileA = await engine.recordEvidence({ scopeId, content: FRAGILE_A }, author);
      const evFragileB = await engine.recordEvidence({ scopeId, content: FRAGILE_B }, author);
      const assert = (claimKey: string, content: string, evidenceId: string) =>
        engine.assertBelief({ scopeId, kind: "fact", claimKey, content, derivedFrom: [evidenceId], quotes: [content] }, author);
      const ordinaryBelief = await assert("dispatch.route.ordinary", ORDINARY, evOrdinary.id);
      const coldBelief = await assert("dispatch.route.cold", COLD, evCold.id);
      const fragileA = await assert("dispatch.route.fragile", FRAGILE_A, evFragileA.id);
      const fragileB = await assert("dispatch.route.fragile", FRAGILE_B, evFragileB.id);
      expect([engine.getBelief(fragileA.id)?.standing, fragileB.standing]).toEqual(["contested", "contested"]);
      expect(() => engine.approveBelief(fragileA.id, "0".repeat(64), approver)).toThrow();
      expect(engine.getBelief(fragileA.id)?.standing).toBe("contested");
      expect(resolveQuestionSupport(engine, scopeId, fragileA.id, T0)).toBeNull();
      const definition = {
        scopeId, slug: "routes", title: "Dispatch routes", question: "Which depot handles each parcel class?",
        sections: [
          { sectionKey: "ordinary", heading: "Ordinary", claimKeys: ["dispatch.route.ordinary"] },
          { sectionKey: "cold", heading: "Cold", claimKeys: ["dispatch.route.cold"] },
          { sectionKey: "fragile", heading: "Fragile", claimKeys: ["dispatch.route.fragile"] },
        ],
      };
      const defined = engine.defineQuestion(definition, author);
      expect(defined.revision.length).toBeGreaterThan(0);
      const preview = engine.previewQuestion(scopeId, "routes");
      expect(Array.isArray(preview.changed)).toBe(true);
      await expect(engine.refreshQuestion(scopeId, "routes", "stale", author)).rejects.toThrow();
      const refreshed = await engine.refreshQuestion(scopeId, "routes", preview.revision, author);
      const beliefsBeforeRead = engine.listBeliefs(scopeId, true).length;
      const view = engine.readQuestion(scopeId, "routes");
      expect(view.revision).toBe(refreshed.revision);
      const ordinary = byKey(view, "ordinary");
      expect(ordinary).toMatchObject({ status: "active", text: ORDINARY });
      expect(ordinary.supportIds).toEqual([ordinaryBelief.id]);
      expect(byKey(view, "cold")).toMatchObject({ status: "active", text: COLD });
      expect(byKey(view, "fragile")).toMatchObject({ status: "contested", text: null });
      const supported = resolveQuestionSupport(engine, scopeId, ordinaryBelief.id, T0);
      expect(supported).toEqual({ beliefId: ordinaryBelief.id, text: ORDINARY, quotes: [{ evidenceId: evOrdinary.id, quote: ORDINARY }] });
      expect(engine.listBeliefs(scopeId, true).length).toBe(beliefsBeforeRead);
      engine.forget({ scopeId, evidenceId: evCold.id, reason: "source withdrawn" }, author);
      expect(engine.getBelief(coldBelief.id)?.standing).toBe("retracted");
      expect(resolveQuestionSupport(engine, scopeId, coldBelief.id, T0)).toBeNull();
      const afterWithdrawal = engine.readQuestion(scopeId, "routes");
      expect(byKey(afterWithdrawal, "cold")).toMatchObject({ status: "withheld_pending_repair", text: null });
      expect(byKey(afterWithdrawal, "ordinary")).toEqual(ordinary);
      expect(byKey(afterWithdrawal, "fragile").status).toBe("contested");
      expect(resolveQuestionSupport(engine, scopeId, ordinaryBelief.id, T0)).toEqual(supported);
      const repairPreview = engine.previewQuestion(scopeId, "routes");
      await engine.refreshQuestion(scopeId, "routes", repairPreview.revision, author);
      const repaired = engine.readQuestion(scopeId, "routes");
      expect(byKey(repaired, "cold").text).toBeNull();
      expect(byKey(repaired, "cold").status).not.toBe("active");
      expect(byKey(repaired, "ordinary")).toEqual(ordinary);
    } finally {
      engine.close(); rmSync(dir, { recursive: true, force: true });
    }
  });
});
