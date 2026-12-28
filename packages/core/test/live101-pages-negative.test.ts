/**
 * p101-25 negative consumer test — ownership.
 *
 * Disposable rendering (a page/question projection or Markdown export) cannot
 * supply independent support. After a real question refresh, a new contradiction
 * must fence the affected managed section from load/list/markdown before repair
 * while the independently supported sibling and a manual section remain exact.
 * The matched recovery control withdraws the contradiction, refreshes the same
 * question and observes the original managed section restored. A second case
 * proves page-to-page sources are rejected while an independent evidence parent
 * succeeds.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CortexEngine,
  CortexError,
  applyPageDelta,
  generateKeypair,
  listKnowledgePages,
  loadKnowledgePage,
  renderKnowledgePageMarkdown,
  resolveQuestionSupport,
  sectionClaimKey,
} from "../src/index.ts";

const T0 = Date.UTC(2026, 11, 28, 12);
const SLUG = "dispatch-routes";
const ORDINARY = "Ordinary parcels route through Blue depot.";
const COLD = "Cold parcels route through Green depot.";
const CONTRADICTION = "Ordinary parcels route through Amber depot.";
const MANUAL = "Manual depot note: the loading dock closes at 18:00.";

const dirs: string[] = [];
const engines: CortexEngine[] = [];
type Signer = ReturnType<typeof generateKeypair>;

afterEach(() => {
  for (const engine of engines.splice(0)) engine.close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function setup() {
  const dir = mkdtempSync(join(tmpdir(), "cortex-p101-25-"));
  dirs.push(dir);
  const clock = { value: T0 };
  const engine = new CortexEngine({ dbPath: join(dir, "cortex.db"), now: () => clock.value });
  engines.push(engine);
  const human = generateKeypair("human:p101-25", "human");
  engine.registerPrincipal(human);
  const scopeId = engine.createScope(
    { id: "scope:p101-25", name: "p101-25 ownership", kind: "private" },
    human,
  ).id;
  return { engine, human, scopeId, clock };
}

async function seedFact(
  engine: CortexEngine,
  human: Signer,
  scopeId: string,
  claimKey: string,
  content: string,
  suffix: string,
) {
  const evidence = await engine.recordEvidence(
    {
      scopeId,
      content,
      sourceUri: `https://docs.example.test/p101-25/${claimKey}/${suffix}`,
    },
    human,
  );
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
}

function bodyOf(
  page: ReturnType<typeof loadKnowledgePage>,
  sectionKey: string,
): string | undefined {
  return page.sections.find((section) => section.sectionKey === sectionKey)?.body;
}

async function refreshedManagedPage(label: string) {
  const { engine, human, scopeId, clock } = setup();
  const ordinary = await seedFact(engine, human, scopeId, "route.ordinary", ORDINARY, "initial");
  const cold = await seedFact(engine, human, scopeId, "route.cold", COLD, "initial");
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
  const preview = engine.previewQuestion(scopeId, SLUG);
  expect([...preview.changed].sort()).toEqual(["cold", "ordinary"]);
  const refreshed = await engine.refreshQuestion(scopeId, SLUG, preview.revision, human);
  expect(refreshed.sections.find((section) => section.sectionKey === "ordinary")).toMatchObject({
    status: "active",
    text: ORDINARY,
  });
  expect(refreshed.sections.find((section) => section.sectionKey === "cold")).toMatchObject({
    status: "active",
    text: COLD,
  });

  const manualEvidence = await engine.recordEvidence(
    {
      scopeId,
      content: MANUAL,
      sourceUri: `https://docs.example.test/p101-25/${label}/manual`,
    },
    human,
  );
  await applyPageDelta(
    engine,
    human,
    scopeId,
    SLUG,
    [
      {
        op: "upsert_section",
        sectionKey: "notes",
        heading: "Notes",
        body: MANUAL,
        derivedFromIds: [manualEvidence.id],
        quotes: [{ evidenceId: manualEvidence.id, quote: MANUAL }],
        origin: "manual",
      },
    ],
    { reason: "manual note" },
  );
  return { engine, human, scopeId, clock, ordinary, cold, manualEvidence };
}

describe("p101-25 ownership negative", () => {
  test("disposable pre-repair rendering cannot keep stale managed text in load, list or markdown", async () => {
    const { engine, human, scopeId, ordinary, cold } = await refreshedManagedPage("stale");
    const initialPage = loadKnowledgePage(engine, scopeId, SLUG);
    const coldBefore = initialPage.sections.find((section) => section.sectionKey === "cold");
    const notesBefore = initialPage.sections.find((section) => section.sectionKey === "notes");
    expect(coldBefore?.body).toBe(COLD);
    expect(notesBefore?.body).toBe(MANUAL);
    expect(bodyOf(initialPage, "ordinary")).toBe(ORDINARY);

    // The pre-contradiction Markdown is a disposable rendering. It is kept as
    // the known-bad stale export that no read model may continue to serve.
    const staleMarkdown = renderKnowledgePageMarkdown(initialPage);
    expect(staleMarkdown).toContain(ORDINARY);
    expect(staleMarkdown).toContain(COLD);
    expect(staleMarkdown).toContain(MANUAL);

    // New contradiction on the ordinary claim; no question refresh is run yet.
    const conflict = await seedFact(
      engine,
      human,
      scopeId,
      "route.ordinary",
      CONTRADICTION,
      "conflict",
    );
    const view = engine.readQuestion(scopeId, SLUG);
    expect(view.sections.find((section) => section.sectionKey === "ordinary")).toMatchObject({
      status: "contested",
      text: null,
    });
    expect(view.sections.find((section) => section.sectionKey === "cold")).toMatchObject({
      status: "active",
      text: COLD,
    });
    expect(JSON.stringify(view)).not.toContain(ORDINARY);

    // Public load, list and Markdown are disposable projections: none may serve
    // stale managed text before repair, and the sibling/manual bytes stay exact.
    const projected = loadKnowledgePage(engine, scopeId, SLUG);
    expect(JSON.stringify(projected)).not.toContain(ORDINARY);
    expect(bodyOf(projected, "cold")).toBe(COLD);
    expect(bodyOf(projected, "notes")).toBe(MANUAL);
    expect(projected.sections.find((section) => section.sectionKey === "cold")?.beliefId).toBe(
      coldBefore?.beliefId,
    );
    expect(projected.sections.find((section) => section.sectionKey === "notes")?.beliefId).toBe(
      notesBefore?.beliefId,
    );

    const listed = listKnowledgePages(engine, scopeId);
    const listedPage = listed.find((page) => page.slug === SLUG);
    expect(listedPage).toBeDefined();
    expect(JSON.stringify(listedPage)).not.toContain(ORDINARY);
    expect(bodyOf(listedPage!, "cold")).toBe(COLD);
    expect(bodyOf(listedPage!, "notes")).toBe(MANUAL);

    const freshMarkdown = renderKnowledgePageMarkdown(projected);
    expect(freshMarkdown).not.toContain(ORDINARY);
    expect(freshMarkdown).toContain(COLD);
    expect(freshMarkdown).toContain(MANUAL);
    expect(freshMarkdown).toBe(renderKnowledgePageMarkdown(listedPage!));
    expect(freshMarkdown).not.toBe(staleMarkdown);

    // Real refresh withholds the managed section through the internal
    // publication loader, so the stale managed belief is no longer live.
    const conflictPreview = engine.previewQuestion(scopeId, SLUG);
    expect(conflictPreview.changed).toContain("ordinary");
    const withheld = await engine.refreshQuestion(scopeId, SLUG, conflictPreview.revision, human);
    expect(withheld.sections.find((section) => section.sectionKey === "ordinary")).toMatchObject({
      status: "contested",
      text: null,
    });
    expect(withheld.sections.find((section) => section.sectionKey === "cold")).toMatchObject({
      status: "active",
      text: COLD,
    });
    const liveManagedOrdinary = engine
      .listBeliefs(scopeId, true)
      .filter(
        (belief) =>
          belief.claimKey === sectionClaimKey(SLUG, "ordinary") &&
          belief.standing !== "retracted" &&
          belief.standing !== "superseded" &&
          belief.expiredAt === undefined,
      );
    expect(liveManagedOrdinary).toHaveLength(0);
    const withheldPage = loadKnowledgePage(engine, scopeId, SLUG);
    expect(JSON.stringify(withheldPage)).not.toContain(ORDINARY);
    expect(bodyOf(withheldPage, "cold")).toBe(COLD);
    expect(bodyOf(withheldPage, "notes")).toBe(MANUAL);

    // Matched recovery control: withdraw the contradiction, re-approve the
    // original independently supported belief, refresh the same question and
    // restore the original managed section with its exact sibling and manual.
    engine.forget({ scopeId, beliefId: conflict.belief.id, reason: "conflict withdrawn" }, human);
    const approver = generateKeypair("human:p101-25-approver", "human");
    engine.registerPrincipal(approver);
    const original = engine.getBelief(ordinary.belief.id);
    expect(original).toBeDefined();
    engine.approveBelief(ordinary.belief.id, original!.payloadHash, approver);
    const recoveryPreview = engine.previewQuestion(scopeId, SLUG);
    expect(recoveryPreview.changed).toContain("ordinary");
    const recovered = await engine.refreshQuestion(scopeId, SLUG, recoveryPreview.revision, human);
    expect(recovered.sections.find((section) => section.sectionKey === "ordinary")).toMatchObject({
      status: "active",
      text: ORDINARY,
      supportIds: [ordinary.belief.id],
    });
    expect(recovered.sections.find((section) => section.sectionKey === "cold")).toMatchObject({
      status: "active",
      text: COLD,
      supportIds: [cold.belief.id],
    });
    const recoveredPage = loadKnowledgePage(engine, scopeId, SLUG);
    expect(bodyOf(recoveredPage, "ordinary")).toBe(ORDINARY);
    expect(recoveredPage.sections.find((section) => section.sectionKey === "cold")?.beliefId).toBe(
      coldBefore?.beliefId,
    );
    expect(recoveredPage.sections.find((section) => section.sectionKey === "notes")?.beliefId).toBe(
      notesBefore?.beliefId,
    );
    expect(renderKnowledgePageMarkdown(recoveredPage)).toContain(ORDINARY);
  });

  test("recall withholds stale managed page section beliefs before repair while active siblings stay recallable", async () => {
    const { engine, human, scopeId } = await refreshedManagedPage("recall");
    const pageBefore = loadKnowledgePage(engine, scopeId, SLUG);
    const ordinaryManaged = pageBefore.sections.find((section) => section.sectionKey === "ordinary");
    const coldManaged = pageBefore.sections.find((section) => section.sectionKey === "cold");
    expect(ordinaryManaged?.beliefId).toBeDefined();
    expect(coldManaged?.beliefId).toBeDefined();

    // Contradict ordinary without a refresh: the managed page section belief
    // stays accepted in the graph but the question section is now contested.
    await seedFact(engine, human, scopeId, "route.ordinary", CONTRADICTION, "recall-conflict");
    expect(engine.readQuestion(scopeId, SLUG).sections.find((section) => section.sectionKey === "ordinary"))
      .toMatchObject({ status: "contested", text: null });

    const totalChanges = () =>
      Number((engine.db.prepare("SELECT total_changes() AS n").get() as { n: number | bigint }).n);
    const before = totalChanges();
    const staleRecall = await engine.recall({
      scopeId,
      query: ORDINARY,
      k: 20,
      fullContent: true,
    });
    const coldRecall = await engine.recall({
      scopeId,
      query: COLD,
      k: 20,
      fullContent: true,
    });
    expect(totalChanges()).toBe(before);

    expect(staleRecall.items.some((item) => item.id === ordinaryManaged!.beliefId)).toBe(false);
    expect(
      staleRecall.items.some(
        (item) => item.claimKey === sectionClaimKey(SLUG, "ordinary"),
      ),
    ).toBe(false);
    expect(staleRecall.fencedContext).not.toContain(ordinaryManaged!.beliefId);

    expect(
      coldRecall.items.some(
        (item) =>
          item.type === "belief" &&
          item.id === coldManaged!.beliefId &&
          item.claimKey === sectionClaimKey(SLUG, "cold"),
      ),
    ).toBe(true);
    expect(coldRecall.fencedContext).toContain(coldManaged!.beliefId);
  });

  test("sibling-only recall withholds stale managed livingBlocks text before repair while cold sibling stays active", async () => {
    const { engine, human, scopeId } = await refreshedManagedPage("living-recall");
    const pageBefore = loadKnowledgePage(engine, scopeId, SLUG);
    const ordinaryManaged = pageBefore.sections.find((section) => section.sectionKey === "ordinary");
    expect(ordinaryManaged?.beliefId).toBeDefined();
    engine.refreshLivingPage(scopeId, SLUG);

    // Contradict ordinary without refreshing the question or living page.
    await seedFact(engine, human, scopeId, "route.ordinary", CONTRADICTION, "living-recall-conflict");
    expect(engine.readQuestion(scopeId, SLUG).sections.find((section) => section.sectionKey === "ordinary"))
      .toMatchObject({ status: "contested", text: null });

    const totalChanges = () =>
      Number((engine.db.prepare("SELECT total_changes() AS n").get() as { n: number | bigint }).n);
    const before = totalChanges();
    const siblingRecall = await engine.recall({
      scopeId,
      query: COLD,
      k: 20,
      fullContent: true,
    });
    expect(totalChanges()).toBe(before);
    expect(siblingRecall.items.some((item) => item.id === ordinaryManaged!.beliefId)).toBe(false);
    expect(
      siblingRecall.items.some((item) => item.claimKey === sectionClaimKey(SLUG, "ordinary")),
    ).toBe(false);
    const activeBlocks = siblingRecall.livingBlocks?.activeBlocks ?? [];
    expect(activeBlocks.some((block) => (block.text ?? "").includes(COLD))).toBe(true);
    expect(activeBlocks.some((block) => (block.text ?? "").includes(ORDINARY))).toBe(false);
    expect(JSON.stringify(activeBlocks)).not.toContain(ORDINARY);
    expect(
      (siblingRecall.livingBlocks?.withheldBlocks ?? []).some(
        (block) => block.text === null && block.status === "withheld_pending_repair",
      ),
    ).toBe(true);
  });

  test("a managed page section or question rendering cannot serve as independent support", async () => {
    const { engine, human, scopeId, ordinary } = await refreshedManagedPage("source");
    const page = loadKnowledgePage(engine, scopeId, SLUG);
    const managed = page.sections.find((section) => section.sectionKey === "ordinary");
    expect(managed).toBeDefined();
    expect(managed?.beliefId).toBeDefined();

    // The page section belief is a derived rendering, not an eligible quote
    // root for question support.
    expect(
      resolveQuestionSupport(engine, scopeId, managed!.beliefId, engine.now()),
    ).toBeNull();

    // A page-to-page source is rejected atomically; matched control uses the
    // underlying independently recorded evidence.
    const rejectedDelta = await applyPageDelta(
      engine,
      human,
      scopeId,
      SLUG,
      [
        {
          op: "upsert_section",
          sectionKey: "from-render",
          heading: "From Render",
          body: ORDINARY,
          derivedFromIds: [managed!.beliefId],
          quotes: [],
        },
      ],
      { reason: "attempt to derive from disposable page rendering" },
    ).then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(rejectedDelta).toBeInstanceOf(CortexError);
    expect((rejectedDelta as CortexError).code).toBe("page.cyclic_or_nested_page");
    expect(bodyOf(loadKnowledgePage(engine, scopeId, SLUG), "from-render")).toBeUndefined();

    const acceptedDelta = await applyPageDelta(
      engine,
      human,
      scopeId,
      SLUG,
      [
        {
          op: "upsert_section",
          sectionKey: "from-render",
          heading: "From Render",
          body: ORDINARY,
          derivedFromIds: [ordinary.evidence.id],
          quotes: [{ evidenceId: ordinary.evidence.id, quote: ORDINARY }],
        },
      ],
      { reason: "independent evidence control" },
    );
    expect(bodyOf(acceptedDelta, "from-render")).toBe(ORDINARY);

    // Defining a question whose claim key points at the page rendering is
    // rejected; the matched control points at the independent fact key.
    let pageClaimError: unknown;
    try {
      engine.defineQuestion(
        {
          scopeId,
          slug: "routes-copy",
          title: "Routes copy",
          question: "Where do ordinary parcels route?",
          sections: [
            {
              sectionKey: "ordinary",
              heading: "Ordinary",
              claimKeys: [sectionClaimKey(SLUG, "ordinary")],
            },
          ],
        },
        human,
      );
    } catch (error) {
      pageClaimError = error;
    }
    expect(pageClaimError).toBeInstanceOf(CortexError);
    expect((pageClaimError as CortexError).code).toBe("question.invalid_definition");

    const definedControl = engine.defineQuestion(
      {
        scopeId,
        slug: "routes-copy",
        title: "Routes copy",
        question: "Where do ordinary parcels route?",
        sections: [
          {
            sectionKey: "ordinary",
            heading: "Ordinary",
            claimKeys: ["route.ordinary"],
          },
        ],
      },
      human,
    );
    expect(typeof definedControl.revision).toBe("string");
    // An unrefreshed question rendering is disposable and does not synthesize a
    // page before the authoritative managed belief exists.
    let missingPage: unknown;
    try {
      loadKnowledgePage(engine, scopeId, "routes-copy");
    } catch (error) {
      missingPage = error;
    }
    expect(missingPage).toBeInstanceOf(CortexError);
    expect((missingPage as CortexError).code).toBe("page.not_found");
  });
});
