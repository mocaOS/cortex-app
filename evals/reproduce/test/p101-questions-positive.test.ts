/**
 * Independent positive consumer control for evals/reproduce/src/p101-questions.ts.
 *
 * The evaluator must replay bounded question histories and expose an exact
 * section checker. On repair, forgetting a sole parent must not remove an
 * independently supported sibling section: its exact text, support identity
 * and byte-verified quote survive refresh, rebuild and store reopen.
 */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "bun:test";
import { CortexEngine, generateKeypair, resolveQuestionSupport } from "@mocaos/cortex-core";
import { checkExpectedSection, runQuestionSequences } from "../src/p101-questions.ts";

const T0 = Date.UTC(2026, 11, 28, 12);
const ORDINARY = "Ordinary parcels route through Blue depot.";
const COLD = "Cold parcels route through Green depot.";

interface SectionSnapshot {
  status: string;
  text: string | null;
  supportIds: string[];
}

function sectionOf(
  view: { sections: ReadonlyArray<SectionSnapshot & { sectionKey: string }> },
  key: string,
): SectionSnapshot {
  const found = view.sections.find((section) => section.sectionKey === key);
  if (!found) throw new Error(`missing section ${key}`);
  return { status: found.status, text: found.text, supportIds: [...found.supportIds] };
}

describe("p101 question repair positive control", () => {
  test("tiny sequence run reports positive revisions and no errors", async () => {
    const sandbox = mkdtempSync(join(tmpdir(), "p101-questions-positive-"));
    const priorTmp = process.env.TMPDIR;
    process.env.TMPDIR = sandbox;
    try {
      const first = await runQuestionSequences(1, 2);
      expect(first.sequences).toBe(1);
      expect(Number.isInteger(first.revisions)).toBe(true);
      expect(first.revisions).toBeGreaterThan(0);
      expect(Array.isArray(first.errors)).toBe(true);
      expect(first.errors).toEqual([]);

      const again = await runQuestionSequences(1, 2);
      expect(again.sequences).toBe(1);
      expect(again.revisions).toBe(first.revisions);
      expect(again.errors).toEqual([]);
    } finally {
      if (priorTmp === undefined) delete process.env.TMPDIR;
      else process.env.TMPDIR = priorTmp;
      rmSync(sandbox, { recursive: true, force: true });
    }
  });

  test("checkExpectedSection accepts exact independently supported sections and rejects mismatches", () => {
    const sibling: SectionSnapshot = {
      text: ORDINARY,
      supportIds: ["belief-ordinary-1"],
      status: "active",
    };
    expect(checkExpectedSection({ ...sibling, supportIds: [...sibling.supportIds] }, sibling)).toBe(true);
    expect(checkExpectedSection({ ...sibling, text: COLD }, sibling)).toBe(false);
    expect(checkExpectedSection({ ...sibling, text: null }, sibling)).toBe(false);
    expect(checkExpectedSection({ ...sibling, status: "contested" }, sibling)).toBe(false);
    expect(checkExpectedSection({ ...sibling, supportIds: [] }, sibling)).toBe(false);
    expect(checkExpectedSection({ ...sibling, supportIds: ["belief-ordinary-1", "belief-extra"] }, sibling)).toBe(false);
    expect(checkExpectedSection({ text: ORDINARY, supportIds: ["belief-cold"], status: "active" }, sibling)).toBe(false);

    const withdrawn: SectionSnapshot = { text: null, supportIds: [], status: "withheld_pending_repair" };
    expect(checkExpectedSection({ text: null, supportIds: [], status: "withheld_pending_repair" }, withdrawn)).toBe(true);
    expect(checkExpectedSection({ text: COLD, supportIds: [], status: "withheld_pending_repair" }, withdrawn)).toBe(false);
    expect(checkExpectedSection({ text: null, supportIds: [], status: "active" }, withdrawn)).toBe(false);
  });

  test("rebuild and reopen preserve the independently supported sibling section", async () => {
    const dir = mkdtempSync(join(tmpdir(), "p101-questions-rebuild-"));
    const dbPath = join(dir, "cortex.db");
    let engine: CortexEngine | undefined;
    let reopened: CortexEngine | undefined;
    try {
      engine = new CortexEngine({ dbPath, now: () => T0 });
      const human = generateKeypair("human:p101-questions-positive", "human");
      engine.registerPrincipal(human);
      const scopeId = engine.createScope({ name: "p101 questions positive", kind: "private" }, human).id;
      const seed = async (claimKey: string, content: string) => {
        const evidence = await engine!.recordEvidence(
          { scopeId, content, sourceUri: `cortex://p101/${claimKey}` },
          human,
        );
        const belief = await engine!.assertBelief(
          { scopeId, kind: "fact", claimKey, content, derivedFrom: [evidence.id], quotes: [content] },
          human,
        );
        return { evidence, belief };
      };
      const cold = await seed("dispatch.route.cold", COLD);
      const sibling = await seed("dispatch.route.ordinary", ORDINARY);
      engine.defineQuestion({
        scopeId,
        slug: "routes",
        title: "Dispatch routes",
        question: "Where do ordinary and cold parcels route?",
        sections: [
          { sectionKey: "ordinary", heading: "Ordinary", claimKeys: ["dispatch.route.ordinary"] },
          { sectionKey: "cold", heading: "Cold", claimKeys: ["dispatch.route.cold"] },
        ],
      }, human);
      const initialPreview = engine.previewQuestion(scopeId, "routes");
      const initial = await engine.refreshQuestion(scopeId, "routes", initialPreview.revision, human);
      const expectedOrdinary: SectionSnapshot = {
        text: ORDINARY,
        supportIds: [sibling.belief.id],
        status: "active",
      };
      const expectedCold: SectionSnapshot = {
        text: null,
        supportIds: [],
        status: "withheld_pending_repair",
      };
      expect(checkExpectedSection(sectionOf(initial, "ordinary"), expectedOrdinary)).toBe(true);
      expect(checkExpectedSection(sectionOf(initial, "cold"), {
        text: COLD,
        supportIds: [cold.belief.id],
        status: "active",
      })).toBe(true);
      const supportBefore = resolveQuestionSupport(engine, scopeId, sibling.belief.id, T0);
      expect(supportBefore).toEqual({
        beliefId: sibling.belief.id,
        text: ORDINARY,
        quotes: [{ evidenceId: sibling.evidence.id, quote: ORDINARY }],
      });

      engine.forget({ scopeId, evidenceId: cold.evidence.id, reason: "sole parent withdrawn" }, human);
      const withdrawn = engine.readQuestion(scopeId, "routes");
      expect(checkExpectedSection(sectionOf(withdrawn, "cold"), expectedCold)).toBe(true);
      expect(checkExpectedSection(sectionOf(withdrawn, "ordinary"), expectedOrdinary)).toBe(true);

      await engine.rebuildFromEvidence(scopeId, human);
      engine.close();
      engine = undefined;
      reopened = new CortexEngine({ dbPath, now: () => T0 });
      const afterRebuild = reopened.readQuestion(scopeId, "routes");
      expect(checkExpectedSection(sectionOf(afterRebuild, "ordinary"), expectedOrdinary)).toBe(true);
      expect(checkExpectedSection(sectionOf(afterRebuild, "cold"), expectedCold)).toBe(true);
      expect(checkExpectedSection(sectionOf(afterRebuild, "ordinary"), {
        ...expectedOrdinary,
        supportIds: [cold.belief.id],
      })).toBe(false);
      expect(resolveQuestionSupport(reopened, scopeId, sibling.belief.id, T0)).toEqual(supportBefore);
      expect(JSON.stringify(afterRebuild)).not.toContain(COLD);
    } finally {
      try { engine?.close(); } catch { /* dispose best effort */ }
      try { reopened?.close(); } catch { /* dispose best effort */ }
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
