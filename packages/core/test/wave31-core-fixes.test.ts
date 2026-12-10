/**
 * Wave 31 Slice C review fixes — FTS-only `task` across every index-rebuild
 * path, and a `listKnowledgePages()` that cannot be taken down by one orphan.
 *
 * Two confirmed findings from the independent 31C review, pinned here:
 *
 *  1. **`task` is FTS-only on every path, not just `assertBelief()`.** A
 *     `"task"` belief keeps zero `vectors` rows after the assertion, after
 *     `rebuildFromEvidence()` (which clears and rebuilds `belief_fts` /
 *     `vectors`), and after `exportSyncBundle()` → `importSyncBundle()` into a
 *     fresh engine — while staying lexically recallable in all three states.
 *     `"instruction"` is embedded normally in all three states, so the skip is
 *     kind-specific rather than a blanket belief-vector regression.
 *  2. **`listKnowledgePages()` survives an orphan `page:` belief.** A manually
 *     asserted `kind: "summary"`, `claimKey: "page:<slug>"` belief without the
 *     `metadata.pageSlug` the loader filters on is not a page; it must be
 *     skipped so the real pages in the same scope still list cleanly instead of
 *     the whole call throwing `page.not_found`.
 */

import { describe, expect, test } from "bun:test";

import {
  CortexEngine,
  createKnowledgePage,
  generateKeypair,
  listKnowledgePages,
  type PrincipalKeypair,
} from "../src/index.ts";

const NOW = 1_700_000_000_000;
const SCOPE = "scope:w31c-fixes";

interface Fixture {
  engine: CortexEngine;
  human: PrincipalKeypair;
  scopeId: string;
}

function setup(scopeId = SCOPE): Fixture {
  const engine = new CortexEngine({ now: () => NOW });
  const human = generateKeypair("human:w31c-fixes", "human");
  engine.registerPrincipal(human);
  const scope = engine.createScope({ id: scopeId, name: "wave31c fixes", kind: "team" }, human);
  return { engine, human, scopeId: scope.id };
}

/** Dense belief vectors owned by one belief — the FTS-only contract's probe. */
function vectorCount(engine: CortexEngine, beliefId: string): number {
  const row = engine.db
    .prepare("SELECT COUNT(*) AS n FROM vectors WHERE owner_id = ? AND owner_type = 'belief'")
    .get<{ n: number }>(beliefId);
  return Number(row?.n ?? 0);
}

/** The belief is returned by lexical (FTS) recall in this engine. */
async function expectFtsRecallable(
  engine: CortexEngine,
  scopeId: string,
  query: string,
  beliefId: string,
): Promise<void> {
  const recalled = await engine.recall({ scopeId, query, k: 8 });
  expect(recalled.items.some((item) => item.id === beliefId)).toBe(true);
}

// ---------------------------------------------------------------------------
// 1. `task` stays FTS-only across assert / rebuild / sync import
// ---------------------------------------------------------------------------

describe("task beliefs stay FTS-only on every index path", () => {
  test("assert, rebuildFromEvidence and importSyncBundle never give a task a vector", async () => {
    const { engine, human, scopeId } = setup();
    const dest = new CortexEngine({ now: () => NOW });
    try {
      const parent = await engine.recordEvidence(
        {
          scopeId,
          content: "Standup notes: rotate the staging zzqtoken credentials before Friday.",
          sourceUri: "evidence://w31c-task-1",
        },
        human,
      );
      const task = await engine.assertBelief(
        {
          scopeId,
          kind: "task",
          claimKey: "w31c.task.rotate",
          content: "Rotate the staging zzqtoken credentials before Friday standup.",
          derivedFrom: [parent.id],
        },
        human,
      );
      const instruction = await engine.assertBelief(
        {
          scopeId,
          kind: "instruction",
          claimKey: "w31c.instruction.style",
          content: "Answer with zzqstyle terse bullet points and cite the source.",
          derivedFrom: [parent.id],
        },
        human,
      );
      expect(task.kind).toBe("task");
      expect(instruction.kind).toBe("instruction");

      // ---- state 1: freshly asserted ----
      expect(vectorCount(engine, task.id)).toBe(0);
      expect(vectorCount(engine, instruction.id)).toBe(1);
      await expectFtsRecallable(engine, scopeId, "zzqtoken", task.id);
      await expectFtsRecallable(engine, scopeId, "zzqstyle", instruction.id);

      // ---- state 2: after a full rebuild of the scope's indices ----
      const rebuilt = await engine.rebuildFromEvidence(scopeId, human);
      expect(rebuilt.beliefsIndexed).toBeGreaterThan(0);
      expect(vectorCount(engine, task.id)).toBe(0);
      expect(vectorCount(engine, instruction.id)).toBe(1);
      await expectFtsRecallable(engine, scopeId, "zzqtoken", task.id);
      await expectFtsRecallable(engine, scopeId, "zzqstyle", instruction.id);

      // ---- state 3: after export → import into a fresh engine ----
      const bundle = engine.exportSyncBundle(scopeId, 0, human);
      dest.registerPrincipal(human);
      const imported = await dest.importSyncBundle(bundle);
      expect(imported.beliefsImported).toBeGreaterThan(0);
      expect(dest.getBelief(task.id)?.kind).toBe("task");
      expect(vectorCount(dest, task.id)).toBe(0);
      expect(vectorCount(dest, instruction.id)).toBe(1);
      await expectFtsRecallable(dest, scopeId, "zzqtoken", task.id);
      await expectFtsRecallable(dest, scopeId, "zzqstyle", instruction.id);
    } finally {
      engine.close();
      dest.close();
    }
  });
});

// ---------------------------------------------------------------------------
// 2. `listKnowledgePages` resilience
// ---------------------------------------------------------------------------

describe("listKnowledgePages resilience", () => {
  test("lists real pages while skipping orphan page: beliefs", async () => {
    const { engine, human, scopeId } = setup();
    try {
      const evidence = await engine.recordEvidence(
        {
          scopeId,
          content: "The delta service owns billing. Billing settles nightly at 02:00 UTC.",
          sourceUri: "evidence://w31c-pages-1",
        },
        human,
      );
      await createKnowledgePage(engine, human, {
        scopeId,
        slug: "billing",
        title: "Billing",
        sections: [
          {
            sectionKey: "overview",
            heading: "Overview",
            body: "Billing settles nightly in the 02:00 UTC window.",
            derivedFromIds: [evidence.id],
            quotes: [{ evidenceId: evidence.id, quote: "settles nightly" }],
          },
        ],
      });

      // An orphan: the claim key looks like a page, the metadata the loader
      // filters on is absent. Before the fix this made `listKnowledgePages()`
      // throw `page.not_found` for the whole scope.
      await engine.assertBelief(
        {
          scopeId,
          kind: "summary",
          claimKey: "page:stray-no-metadata",
          content: "A hand-written page claim without any pageSlug metadata.",
          derivedFrom: [evidence.id],
        },
        human,
      );
      // A second orphan: the claim key and the metadata disagree, so neither
      // slug can be trusted.
      await engine.assertBelief(
        {
          scopeId,
          kind: "summary",
          claimKey: "page:stray-mismatch",
          content: "A hand-written page claim whose metadata names another slug.",
          derivedFrom: [evidence.id],
          metadata: { pageSlug: "stray-mismatch-target", sectionKey: "stray" },
        },
        human,
      );

      const pages = listKnowledgePages(engine, scopeId);
      expect(pages.map((page) => page.slug)).toEqual(["billing"]);
      const billing = pages[0];
      expect(billing).toBeDefined();
      expect(billing!.title).toBe("Billing");
      expect(billing!.sections.map((section) => section.sectionKey)).toEqual(["overview"]);
      expect(billing!.sections[0]?.heading).toBe("Overview");
      expect(billing!.sections[0]?.quotes).toEqual([
        { evidenceId: evidence.id, quote: "settles nightly" },
      ]);
    } finally {
      engine.close();
    }
  });
});
