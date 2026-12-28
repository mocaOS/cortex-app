/**
 * Independent negative control for the proposed p101 question-reconstruction
 * oracle.
 *
 * Lane 7 Repair — Forget sole parent and restart before refresh. A maintained
 * section is published from one parent evidence record, that sole parent is
 * forgotten, the store is closed and reopened, and the question is read
 * before refreshQuestion runs. The known-bad stale projection still serves
 * the pre-forget active text and support id; independent reconstruction from
 * surviving roots requires withheld_pending_repair with null text and no
 * forgotten support id. The matched control keeps an unrelated sibling
 * section byte-identical and accepts exact expected sections only.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { CortexEngine, generateKeypair } from "@mocaos/cortex-core";

import {
  checkExpectedSection,
  runQuestionSequences,
} from "../src/p101-questions.ts";

interface ExpectedSection {
  text: string | null;
  supportIds: string[];
  status: string;
}

const PARENT_TEXT = "Atlas maintenance is Monday, 12 January 2026.";
const SIBLING_TEXT = "Payroll closes on Tuesday.";
const NOW = 1_767_000_000_000;
const dirs: string[] = [];
const engines: CortexEngine[] = [];

afterEach(() => {
  for (const engine of engines.splice(0)) {
    try {
      engine.close();
    } catch {
      /* already closed by the scenario */
    }
  }
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function copySection(section: ExpectedSection): ExpectedSection {
  return {
    text: section.text,
    supportIds: [...section.supportIds],
    status: section.status,
  };
}

describe("p101 question reconstruction negative controls", () => {
  test("tiny sequence run returns bounded counts and string diagnostics", async () => {
    const result = await runQuestionSequences(1, 2);
    expect(result.sequences).toBe(1);
    expect(Number.isInteger(result.revisions)).toBe(true);
    expect(result.revisions).toBeGreaterThan(0);
    expect(Array.isArray(result.errors)).toBe(true);
    for (const error of result.errors) expect(typeof error).toBe("string");
  }, 60_000);

  test("forgotten sole parent is rejected as stale before refresh after reopen", async () => {
    const dir = mkdtempSync(join(tmpdir(), "p101-questions-negative-"));
    dirs.push(dir);
    const dbPath = join(dir, "cortex.db");
    const signer = generateKeypair("human:p101-negative", "human");
    const engine = new CortexEngine({ dbPath, now: () => NOW });
    engines.push(engine);
    engine.registerPrincipal(signer);
    const scopeId = engine.createScope(
      { id: "scope:p101-negative", name: "p101 negative", kind: "private" },
      signer,
    ).id;

    const parentEvidence = await engine.recordEvidence(
      {
        scopeId,
        content: PARENT_TEXT,
        sourceUri: "https://p101.example/repair-parent",
      },
      signer,
    );
    const parentBelief = await engine.assertBelief(
      {
        scopeId,
        kind: "fact",
        claimKey: "maintenance#schedule",
        content: PARENT_TEXT,
        derivedFrom: [parentEvidence.id],
        quotes: [PARENT_TEXT],
      },
      signer,
    );
    const siblingEvidence = await engine.recordEvidence(
      {
        scopeId,
        content: SIBLING_TEXT,
        sourceUri: "https://p101.example/sibling",
      },
      signer,
    );
    const siblingBelief = await engine.assertBelief(
      {
        scopeId,
        kind: "fact",
        claimKey: "payroll#close",
        content: SIBLING_TEXT,
        derivedFrom: [siblingEvidence.id],
        quotes: [SIBLING_TEXT],
      },
      signer,
    );

    engine.defineQuestion(
      {
        scopeId,
        slug: "operations",
        title: "Operations",
        question: "What is scheduled and when does payroll close?",
        sections: [
          {
            sectionKey: "repair",
            heading: "Maintenance",
            claimKeys: ["maintenance#schedule"],
          },
          {
            sectionKey: "sibling",
            heading: "Payroll",
            claimKeys: ["payroll#close"],
          },
        ],
      },
      signer,
    );
    const preview = engine.previewQuestion(scopeId, "operations");
    const initial = await engine.refreshQuestion(
      scopeId,
      "operations",
      preview.revision,
      signer,
    );
    const initialRepair = initial.sections.find(
      (section) => section.sectionKey === "repair",
    )!;
    const initialSibling = initial.sections.find(
      (section) => section.sectionKey === "sibling",
    )!;
    expect(initialRepair).toMatchObject({
      status: "active",
      text: PARENT_TEXT,
    });
    expect(initialRepair.supportIds).toEqual([parentBelief.id]);
    expect(initialSibling).toMatchObject({
      status: "active",
      text: SIBLING_TEXT,
    });
    expect(initialSibling.supportIds).toEqual([siblingBelief.id]);

    const expectedBeforeRepair: ExpectedSection = {
      status: "active",
      text: PARENT_TEXT,
      supportIds: [parentBelief.id],
    };
    const expectedSibling: ExpectedSection = {
      status: "active",
      text: SIBLING_TEXT,
      supportIds: [siblingBelief.id],
    };
    const staleRepair = copySection(initialRepair);
    expect(checkExpectedSection(staleRepair, expectedBeforeRepair)).toBe(true);
    expect(checkExpectedSection(copySection(initialSibling), expectedSibling)).toBe(
      true,
    );

    engine.forget(
      {
        scopeId,
        evidenceId: parentEvidence.id,
        reason: "sole parent corrected while the store was stopped",
      },
      signer,
    );
    engine.close();

    const reopened = new CortexEngine({ dbPath, now: () => NOW });
    engines.push(reopened);
    const reopenedPreview = reopened.previewQuestion(scopeId, "operations");
    expect(reopenedPreview.changed).toContain("repair");
    expect(reopenedPreview.changed).not.toContain("sibling");

    // Read before any refreshQuestion call: this is the restart-before-refresh
    // boundary. Independent reconstruction from surviving roots has no active
    // repair section, while the sibling remains independently supported.
    const beforeRefresh = reopened.readQuestion(scopeId, "operations");
    const repairAfter = beforeRefresh.sections.find(
      (section) => section.sectionKey === "repair",
    )!;
    const siblingAfter = beforeRefresh.sections.find(
      (section) => section.sectionKey === "sibling",
    )!;
    const expectedAfterRepair: ExpectedSection = {
      status: "withheld_pending_repair",
      text: null,
      supportIds: [],
    };

    // Known-bad pre-forget snapshot must be rejected against the reconstructed
    // post-forget expectation; the matched control and surviving sibling pass.
    expect(checkExpectedSection(staleRepair, expectedAfterRepair)).toBe(false);
    expect(checkExpectedSection(repairAfter, expectedAfterRepair)).toBe(true);
    expect(checkExpectedSection(siblingAfter, expectedSibling)).toBe(true);
    expect(
      checkExpectedSection(
        copySection(initialRepair),
        expectedAfterRepair,
      ),
    ).toBe(false);
  }, 60_000);

  test("mismatch rejects stale text, standing and forgotten support ids", () => {
    const expected: ExpectedSection = {
      status: "withheld_pending_repair",
      text: null,
      supportIds: [],
    };
    const staleSection: ExpectedSection = {
      status: "active",
      text: PARENT_TEXT,
      supportIds: ["belief:sole-parent"],
    };
    expect(checkExpectedSection(staleSection, expected)).toBe(false);

    const mismatches: ExpectedSection[] = [
      { status: "withheld_pending_repair", text: PARENT_TEXT, supportIds: [] },
      { status: "active", text: null, supportIds: [] },
      {
        status: "withheld_pending_repair",
        text: null,
        supportIds: ["belief:sole-parent"],
      },
    ];
    for (const section of mismatches) {
      expect(checkExpectedSection(section, expected)).toBe(false);
    }
  });

  test("sibling bytes and support ids remain exact through a repair", () => {
    const sibling: ExpectedSection = {
      status: "active",
      text: SIBLING_TEXT,
      supportIds: ["belief:sibling"],
    };
    expect(checkExpectedSection(copySection(sibling), sibling)).toBe(true);
    expect(
      checkExpectedSection({ ...sibling, text: `${SIBLING_TEXT} ` }, sibling),
    ).toBe(false);
    expect(
      checkExpectedSection({ ...sibling, supportIds: [] }, sibling),
    ).toBe(false);
    expect(
      checkExpectedSection(
        { ...sibling, supportIds: ["belief:sibling", "belief:extra"] },
        sibling,
      ),
    ).toBe(false);
    expect(
      checkExpectedSection(
        { ...sibling, status: "withheld_pending_repair", text: null },
        sibling,
      ),
    ).toBe(false);
  });
});
