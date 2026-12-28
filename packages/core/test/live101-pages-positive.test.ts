import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CortexEngine,
  applyPageDelta,
  generateKeypair,
  listKnowledgePages,
  loadKnowledgePage,
  renderKnowledgePageMarkdown,
} from "../src/index.ts";

const T0 = Date.UTC(2026, 11, 28, 12);
const dirs: string[] = [];
const engines: CortexEngine[] = [];

afterEach(() => {
  for (const engine of engines.splice(0)) {
    try { engine.close(); } catch {}
  }
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const SLUG = "dispatch-routes";
const ORDINARY_TEXT = "Ordinary parcels route through Blue depot.";
const COLD_TEXT = "Cold parcels route through Green depot.";
const MANUAL_TEXT = "Owner note: escalations follow the dispatch rota.";

async function setup() {
  const dir = mkdtempSync(join(tmpdir(), "cortex-live101-pages-positive-"));
  dirs.push(dir);
  const clock = { value: T0 };
  const engine = new CortexEngine({ dbPath: join(dir, "cortex.db"), now: () => clock.value });
  engines.push(engine);
  const human = generateKeypair("human:live101-pages-positive", "human");
  engine.registerPrincipal(human);
  const scope = engine.createScope({ name: "live101 pages positive", kind: "private" }, human);
  const scopeId = scope.id;

  const seed = async (claimKey: string, content: string, sourceUri: string) => {
    const evidence = await engine.recordEvidence({ scopeId, content, sourceUri }, human);
    const belief = await engine.assertBelief(
      {
        scopeId,
        kind: "fact",
        claimKey,
        content,
        derivedFrom: [evidence.id],
        quotes: [content],
      },
      human,
    );
    return { evidence, belief };
  };

  const ordinary = await seed("route.ordinary", ORDINARY_TEXT, "https://docs.example.test/routes/ordinary");
  const cold = await seed("route.cold", COLD_TEXT, "https://docs.example.test/routes/cold");
  const manualEvidence = await engine.recordEvidence(
    { scopeId, content: MANUAL_TEXT, sourceUri: "https://docs.example.test/routes/owner-note" },
    human,
  );

  engine.defineQuestion(
    {
      scopeId,
      slug: SLUG,
      title: "Dispatch routes",
      question: "Where do parcels route?",
      sections: [
        { sectionKey: "ordinary", heading: "Ordinary", claimKeys: ["route.ordinary"] },
        { sectionKey: "cold", heading: "Cold", claimKeys: ["route.cold"] },
      ],
    },
    human,
  );
  const initialPreview = engine.previewQuestion(scopeId, SLUG);
  const first = await engine.refreshQuestion(scopeId, SLUG, initialPreview.revision, human);

  const withManual = await applyPageDelta(
    engine,
    human,
    scopeId,
    SLUG,
    [
      {
        op: "upsert_section",
        sectionKey: "owner-note",
        heading: "Owner note",
        body: MANUAL_TEXT,
        derivedFromIds: [manualEvidence.id],
        quotes: [{ evidenceId: manualEvidence.id, quote: MANUAL_TEXT }],
        order: 2,
        origin: "manual",
      },
    ],
    { reason: "manual owner note" },
  );

  return {
    engine,
    human,
    scopeId,
    clock,
    ordinary,
    cold,
    manualEvidence,
    first,
    withManual,
  };
}

function sectionOf<T extends { sectionKey: string }>(sections: readonly T[], key: string): T | undefined {
  return sections.find((section) => section.sectionKey === key);
}

describe("live101 pages positive", () => {
  test("page, list, markdown, question and recall expose one refreshed revision while the manual section stays intact", async () => {
    const { engine, human, scopeId, clock, ordinary, cold, manualEvidence } = await setup();

    const initialPage = loadKnowledgePage(engine, scopeId, SLUG);
    const initialQuestion = engine.readQuestion(scopeId, SLUG);
    const initialOrdinary = sectionOf(initialQuestion.sections, "ordinary");
    const initialCold = sectionOf(initialQuestion.sections, "cold");
    expect(initialOrdinary).toMatchObject({ status: "active", text: ORDINARY_TEXT, supportIds: [ordinary.belief.id] });
    expect(initialCold).toMatchObject({ status: "active", text: COLD_TEXT, supportIds: [cold.belief.id] });
    const manualBefore = sectionOf(initialPage.sections, "owner-note");
    expect(manualBefore?.body).toBe(MANUAL_TEXT);
    expect(manualBefore?.derivedFromIds).toEqual([manualEvidence.id]);
    expect(initialPage.sections.map((section) => section.sectionKey)).toEqual(["ordinary", "cold", "owner-note"]);

    const listedBefore = listKnowledgePages(engine, scopeId).find((page) => page.slug === SLUG);
    expect(listedBefore?.sections.map((section) => section.sectionKey)).toEqual(["ordinary", "cold", "owner-note"]);
    expect(listedBefore?.sections.map((section) => section.body)).toEqual(initialPage.sections.map((section) => section.body));
    const markdownBefore = renderKnowledgePageMarkdown(initialPage);
    expect(markdownBefore).toContain(ORDINARY_TEXT);
    expect(markdownBefore).toContain(COLD_TEXT);
    expect(markdownBefore).toContain(MANUAL_TEXT);

    const recalledBefore = await engine.recall({
      scopeId,
      query: "Ordinary parcels route through Blue depot",
      k: 10,
      fullContent: true,
    });
    expect(recalledBefore.status).toBe("ok");
    expect(recalledBefore.items.some((item) => item.content.includes(ORDINARY_TEXT))).toBe(true);

    // A real revision through question refresh updates the one managed section.
    clock.value = T0 + 10;
    const revisedText = "Ordinary parcels route through Amber depot.";
    const revisedEvidence = await engine.recordEvidence(
      { scopeId, content: revisedText, sourceUri: "https://docs.example.test/routes/ordinary-v2" },
      human,
    );
    const revisedBelief = await engine.assertBelief(
      {
        scopeId,
        operation: "supersede",
        validAt: clock.value,
        kind: "fact",
        claimKey: "route.ordinary",
        content: revisedText,
        derivedFrom: [revisedEvidence.id],
        quotes: [revisedText],
      },
      human,
    );
    const preview = engine.previewQuestion(scopeId, SLUG);
    expect(preview.changed).toContain("ordinary");
    const refreshed = await engine.refreshQuestion(scopeId, SLUG, preview.revision, human);
    expect(sectionOf(refreshed.sections, "ordinary")).toMatchObject({
      status: "active",
      text: revisedText,
      supportIds: [revisedBelief.id],
    });
    expect(sectionOf(refreshed.sections, "cold")).toMatchObject({
      status: "active",
      text: COLD_TEXT,
      supportIds: [cold.belief.id],
    });

    const page = loadKnowledgePage(engine, scopeId, SLUG);
    expect(page.version).toBeGreaterThan(initialPage.version);
    expect(sectionOf(page.sections, "ordinary")?.body).toBe(revisedText);
    expect(sectionOf(page.sections, "cold")?.body).toBe(COLD_TEXT);
    const manualAfter = sectionOf(page.sections, "owner-note");
    expect(manualAfter?.body).toBe(MANUAL_TEXT);
    expect(manualAfter?.beliefId).toBe(manualBefore?.beliefId);
    expect(manualAfter?.derivedFromIds).toEqual([manualEvidence.id]);

    const listedAfter = listKnowledgePages(engine, scopeId).find((entry) => entry.slug === SLUG);
    expect(sectionOf(listedAfter?.sections ?? [], "ordinary")?.body).toBe(revisedText);
    expect(sectionOf(listedAfter?.sections ?? [], "cold")?.body).toBe(COLD_TEXT);
    expect(sectionOf(listedAfter?.sections ?? [], "owner-note")?.beliefId).toBe(manualBefore?.beliefId);

    const markdown = renderKnowledgePageMarkdown(page);
    expect(markdown).not.toContain(ORDINARY_TEXT);
    expect(markdown).toContain(revisedText);
    expect(markdown).toContain(COLD_TEXT);
    expect(markdown).toContain(MANUAL_TEXT);

    const recalledAfter = await engine.recall({
      scopeId,
      query: "Ordinary parcels route through Amber depot",
      k: 10,
      fullContent: true,
    });
    expect(recalledAfter.status).toBe("ok");
    expect(recalledAfter.items.some((item) => item.content.includes(revisedText))).toBe(true);
  });

  test("a new contradiction withholds stale managed text from load, list and markdown before repair while sibling and manual sections survive", async () => {
    const { engine, human, scopeId, clock, ordinary, cold, manualEvidence } = await setup();
    const pageBefore = loadKnowledgePage(engine, scopeId, SLUG);
    const manualBefore = sectionOf(pageBefore.sections, "owner-note");
    const coldBefore = sectionOf(pageBefore.sections, "cold");
    expect(manualBefore?.body).toBe(MANUAL_TEXT);
    expect(coldBefore?.body).toBe(COLD_TEXT);

    // New contradiction on the ordinary claim key without any refresh/repair yet.
    clock.value = T0 + 10;
    const conflictText = "Ordinary parcels route through Red depot.";
    const conflictEvidence = await engine.recordEvidence(
      { scopeId, content: conflictText, sourceUri: "https://docs.example.test/routes/ordinary-conflict" },
      human,
    );
    await engine.assertBelief(
      {
        scopeId,
        kind: "fact",
        claimKey: "route.ordinary",
        content: conflictText,
        derivedFrom: [conflictEvidence.id],
        quotes: [conflictText],
      },
      human,
    );

    const question = engine.readQuestion(scopeId, SLUG);
    expect(sectionOf(question.sections, "ordinary")).toMatchObject({ status: "contested", text: null });
    expect(sectionOf(question.sections, "cold")).toMatchObject({
      status: "active",
      text: COLD_TEXT,
      supportIds: [cold.belief.id],
    });

    const page = loadKnowledgePage(engine, scopeId, SLUG);
    expect(JSON.stringify(page)).not.toContain(ORDINARY_TEXT);
    expect(JSON.stringify(page)).not.toContain("Blue depot");
    expect(sectionOf(page.sections, "cold")?.body).toBe(COLD_TEXT);
    expect(sectionOf(page.sections, "cold")?.beliefId).toBe(coldBefore?.beliefId);
    expect(sectionOf(page.sections, "owner-note")?.body).toBe(MANUAL_TEXT);
    expect(sectionOf(page.sections, "owner-note")?.beliefId).toBe(manualBefore?.beliefId);
    expect(sectionOf(page.sections, "owner-note")?.derivedFromIds).toEqual([manualEvidence.id]);

    const listed = listKnowledgePages(engine, scopeId).find((entry) => entry.slug === SLUG);
    expect(listed).toBeDefined();
    expect(JSON.stringify(listed)).not.toContain(ORDINARY_TEXT);
    expect(sectionOf(listed?.sections ?? [], "cold")?.body).toBe(COLD_TEXT);
    expect(sectionOf(listed?.sections ?? [], "owner-note")?.body).toBe(MANUAL_TEXT);
    expect(sectionOf(listed?.sections ?? [], "owner-note")?.beliefId).toBe(manualBefore?.beliefId);

    const markdown = renderKnowledgePageMarkdown(page);
    expect(markdown).not.toContain(ORDINARY_TEXT);
    expect(markdown).not.toContain("Blue depot");
    expect(markdown).toContain(COLD_TEXT);
    expect(markdown).toContain(MANUAL_TEXT);

    const recalled = await engine.recall({
      scopeId,
      query: "Cold parcels route through Green depot",
      k: 10,
      fullContent: true,
    });
    expect(recalled.status).toBe("ok");
    expect(recalled.items.some((item) => item.content.includes(COLD_TEXT))).toBe(true);

    // A real question refresh settles the contested section to contested, and
    // the public page projection still withholds the stale managed text.
    const preview = engine.previewQuestion(scopeId, SLUG);
    expect(preview.changed).toContain("ordinary");
    const refreshed = await engine.refreshQuestion(scopeId, SLUG, preview.revision, human);
    expect(sectionOf(refreshed.sections, "ordinary")).toMatchObject({ status: "contested", text: null });
    expect(sectionOf(refreshed.sections, "cold")).toMatchObject({ status: "active", text: COLD_TEXT });

    const pageAfter = loadKnowledgePage(engine, scopeId, SLUG);
    expect(JSON.stringify(pageAfter)).not.toContain(ORDINARY_TEXT);
    expect(sectionOf(pageAfter.sections, "cold")?.body).toBe(COLD_TEXT);
    expect(sectionOf(pageAfter.sections, "owner-note")?.body).toBe(MANUAL_TEXT);
    expect(sectionOf(pageAfter.sections, "owner-note")?.beliefId).toBe(manualBefore?.beliefId);
    const markdownAfter = renderKnowledgePageMarkdown(pageAfter);
    expect(markdownAfter).not.toContain(ORDINARY_TEXT);
    expect(markdownAfter).toContain(COLD_TEXT);
    expect(markdownAfter).toContain(MANUAL_TEXT);

    // Sanity: the seed claim belief is still a real live object in the graph.
    expect(engine.getBelief(ordinary.belief.id)).toBeDefined();
  });

  test("recall keeps active managed page section beliefs zero-write", async () => {
    const { engine, scopeId } = await setup();
    const page = loadKnowledgePage(engine, scopeId, SLUG);
    const ordinaryPage = sectionOf(page.sections, "ordinary");
    const coldPage = sectionOf(page.sections, "cold");
    expect(ordinaryPage).toBeDefined();
    expect(coldPage).toBeDefined();
    const totalChanges = () =>
      Number((engine.db.prepare("SELECT total_changes() AS n").get() as { n: number | bigint }).n);
    const before = totalChanges();

    const ordinaryRecall = await engine.recall({
      scopeId,
      query: ORDINARY_TEXT,
      k: 20,
      fullContent: true,
    });
    expect(ordinaryRecall.status).toBe("ok");
    expect(
      ordinaryRecall.items.some(
        (item) =>
          item.type === "belief" &&
          item.id === ordinaryPage!.beliefId &&
          item.claimKey === `page:${SLUG}#ordinary`,
      ),
    ).toBe(true);
    expect(ordinaryRecall.fencedContext).toContain(ordinaryPage!.beliefId);

    const coldRecall = await engine.recall({
      scopeId,
      query: COLD_TEXT,
      k: 20,
      fullContent: true,
    });
    expect(coldRecall.status).toBe("ok");
    expect(
      coldRecall.items.some(
        (item) =>
          item.type === "belief" &&
          item.id === coldPage!.beliefId &&
          item.claimKey === `page:${SLUG}#cold`,
      ),
    ).toBe(true);
    expect(coldRecall.fencedContext).toContain(coldPage!.beliefId);
    expect(totalChanges()).toBe(before);
  });
});
