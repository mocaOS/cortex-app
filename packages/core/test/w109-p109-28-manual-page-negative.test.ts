/**
 * Wave 109 p109-28 — Manual page preservation negative control.
 *
 * Invariant: a managed section refresh must NEVER overwrite or take over a
 * manually authored knowledge-page section, and page / question / Markdown
 * projections must agree on ownership, section bytes, withholding and order.
 *
 * Discriminating counterexamples (each paired with a clean control):
 * 1. Question refresh on a manually owned section whose key collides with a
 *    changed question section rejects with question.manual_section and leaves
 *    page, question, beliefs and Markdown untouched. Control: the same changed
 *    question section refreshes cleanly when its page section is managed.
 * 2. A metadata-less/hand-written manual section without a learning_sections
 *    marker fails closed on refresh (question.manual_section) instead of being
 *    mistaken for a managed section. Control: a genuinely managed section
 *    whose marker was lost/interrupted still refreshes.
 * 3. Managed projection overlays/withholds only managed sections; the
 *    manually authored sibling keeps exact beliefId, bytes, quotes, provenance
 *    and order in page, list, question and Markdown, and a parity helper fails
 *    on any deliberate page/question/Markdown drift.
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
  sectionClaimKey,
} from "../src/index.ts";

const T0 = Date.UTC(2026, 11, 28, 12);
const SLUG = "dispatch-routes";
const ORDINARY = "Ordinary parcels route through Blue depot.";
const COLD = "Cold parcels route through Green depot.";
const REVISED = "Ordinary parcels route through Amber depot.";
const CONTRADICTION = "Ordinary parcels route through Red depot.";
const MANUAL = "Manual owner note: loading dock closes at 18:00.";
const MANUAL_OVERRIDE = "Manual override for ordinary dispatch: call the rota lead.";

const dirs: string[] = [];
const engines: CortexEngine[] = [];
type Signer = ReturnType<typeof generateKeypair>;

afterEach(() => {
  for (const engine of engines.splice(0)) {
    try { engine.close(); } catch {}
  }
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function setup() {
  const dir = mkdtempSync(join(tmpdir(), "cortex-w109-p109-28-"));
  dirs.push(dir);
  const clock = { value: T0 };
  const dbPath = join(dir, "cortex.db");
  const engine = new CortexEngine({ dbPath, now: () => clock.value });
  engines.push(engine);
  const human = generateKeypair("human:w109-p109-28", "human");
  engine.registerPrincipal(human);
  const scopeId = engine.createScope(
    { id: "scope:w109-p109-28", name: "w109 p109-28 manual page", kind: "private" },
    human,
  ).id;
  return { engine, human, scopeId, clock, dbPath };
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
    { scopeId, content, sourceUri: `https://docs.example.test/w109-p109-28/${claimKey}/${suffix}` },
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

function sectionOf<T extends { sectionKey: string }>(sections: readonly T[], key: string): T | undefined {
  return sections.find((section) => section.sectionKey === key);
}

function isManaged(engine: CortexEngine, beliefId: string): boolean {
  const metadata = engine.getBelief(beliefId)?.metadata;
  return metadata?.["pageOrigin"] === "managed" || metadata?.["pageManaged"] === true;
}

interface ProjectionParityInput {
  engine: CortexEngine;
  scopeId: string;
  page: ReturnType<typeof loadKnowledgePage>;
  listed: ReturnType<typeof listKnowledgePages>[number] | undefined;
  question: ReturnType<CortexEngine["readQuestion"]>;
  markdown: string;
}

/**
 * Strict projection parity checker: any drift between the page projection,
 * the list projection, the maintained question view and the Markdown
 * rendering returns a non-empty violation list (so tests fail loudly).
 */
function projectionDrift(input: ProjectionParityInput): string[] {
  const { engine, page, listed, question, markdown } = input;
  const violations: string[] = [];

  if (!listed) {
    violations.push("list projection is missing the page");
  } else {
    if (listed.version !== page.version) {
      violations.push(`list version ${listed.version} != page version ${page.version}`);
    }
    if (listed.title !== page.title) {
      violations.push(`list title ${JSON.stringify(listed.title)} != page title ${JSON.stringify(page.title)}`);
    }
    const listedKeys = listed.sections.map((section) => section.sectionKey);
    const pageKeys = page.sections.map((section) => section.sectionKey);
    if (JSON.stringify(listedKeys) !== JSON.stringify(pageKeys)) {
      violations.push(`list section order ${JSON.stringify(listedKeys)} != page ${JSON.stringify(pageKeys)}`);
    }
    for (const section of page.sections) {
      const other = sectionOf(listed.sections, section.sectionKey);
      if (!other) {
        violations.push(`list is missing section '${section.sectionKey}'`);
        continue;
      }
      for (const field of ["heading", "body", "beliefId", "order"] as const) {
        if (other[field] !== section[field]) {
          violations.push(`list section '${section.sectionKey}' ${field} drifts from page`);
        }
      }
      if (JSON.stringify(other.derivedFromIds) !== JSON.stringify(section.derivedFromIds)) {
        violations.push(`list section '${section.sectionKey}' derivedFromIds drifts from page`);
      }
      if (JSON.stringify(other.quotes) !== JSON.stringify(section.quotes)) {
        violations.push(`list section '${section.sectionKey}' quotes drifts from page`);
      }
    }
  }

  // Every active question section that is projected onto the page must agree
  // byte-for-byte when the page section is managed; manual sections are owned
  // by the page and must never be overwritten by the question projection.
  for (const section of page.sections) {
    const q = sectionOf(question.sections, section.sectionKey);
    if (isManaged(engine, section.beliefId)) {
      if (!q) {
        violations.push(`managed page section '${section.sectionKey}' has no question section`);
      } else if (q.status !== "active" || typeof q.text !== "string") {
        violations.push(
          `managed page section '${section.sectionKey}' is served while question status is ${q.status}`,
        );
      } else if (q.text !== section.body) {
        violations.push(
          `managed page section '${section.sectionKey}' body drifts from active question text`,
        );
      }
    }
  }
  for (const q of question.sections) {
    const onPage = sectionOf(page.sections, q.sectionKey);
    if (q.status === "active" && typeof q.text === "string") {
      if (onPage && isManaged(engine, onPage.beliefId) && onPage.body !== q.text) {
        violations.push(`question active text for '${q.sectionKey}' drifts from managed page body`);
      }
      if (!onPage) {
        violations.push(`question active section '${q.sectionKey}' is absent from the page projection`);
      }
    } else if (onPage && isManaged(engine, onPage.beliefId)) {
      violations.push(
        `question section '${q.sectionKey}' is ${q.status} but a managed page section is still served`,
      );
    }
  }

  const expectedMarkdown = renderKnowledgePageMarkdown(page);
  if (markdown !== expectedMarkdown) {
    violations.push("Markdown rendering drifts from the page projection");
  }
  for (const section of page.sections) {
    if (!markdown.includes(`## ${section.heading}`)) {
      violations.push(`Markdown is missing heading for section '${section.sectionKey}'`);
    }
    if (!markdown.includes(section.body)) {
      violations.push(`Markdown is missing body for section '${section.sectionKey}'`);
    }
  }
  return violations;
}

function expectProjectionParity(engine: CortexEngine, scopeId: string): {
  page: ReturnType<typeof loadKnowledgePage>;
  question: ReturnType<CortexEngine["readQuestion"]>;
  markdown: string;
} {
  const page = loadKnowledgePage(engine, scopeId, SLUG);
  const listed = listKnowledgePages(engine, scopeId).find((entry) => entry.slug === SLUG);
  const question = engine.readQuestion(scopeId, SLUG);
  const markdown = renderKnowledgePageMarkdown(page);
  const violations = projectionDrift({ engine, scopeId, page, listed, question, markdown });
  expect(violations).toEqual([]);
  return { page, question, markdown };
}

async function setupPublishedPage(label: string) {
  const ctx = setup();
  const { engine, human, scopeId } = ctx;
  const ordinary = await seedFact(engine, human, scopeId, "route.ordinary", ORDINARY, `${label}-ordinary`);
  const cold = await seedFact(engine, human, scopeId, "route.cold", COLD, `${label}-cold`);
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
  const view = await engine.refreshQuestion(scopeId, SLUG, preview.revision, human);
  expect(sectionOf(view.sections, "ordinary")).toMatchObject({ status: "active", text: ORDINARY });
  expect(sectionOf(view.sections, "cold")).toMatchObject({ status: "active", text: COLD });

  const manualEvidence = await engine.recordEvidence(
    { scopeId, content: MANUAL, sourceUri: `https://docs.example.test/w109-p109-28/${label}/manual` },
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
        sectionKey: "owner-note",
        heading: "Owner note",
        body: MANUAL,
        derivedFromIds: [manualEvidence.id],
        quotes: [{ evidenceId: manualEvidence.id, quote: MANUAL }],
        order: 2,
        origin: "manual",
      },
    ],
    { reason: "manual owner note" },
  );
  const parity = expectProjectionParity(engine, scopeId);
  const manualBefore = sectionOf(parity.page.sections, "owner-note");
  expect(manualBefore?.body).toBe(MANUAL);
  return { ...ctx, ordinary, cold, manualEvidence, manualBefore: manualBefore! };
}

describe("w109 p109-28 manual page preservation negative", () => {
  test("counterexample 1 — refresh rejects a manually authored colliding section without mutation; matched managed refresh succeeds", async () => {
    const { engine, human, scopeId, clock, manualEvidence, manualBefore } = await setupPublishedPage("ce1");
    const overrideEvidence = await engine.recordEvidence(
      { scopeId, content: MANUAL_OVERRIDE, sourceUri: "https://docs.example.test/w109-p109-28/ce1/override" },
      human,
    );

    // A manual edit takes ownership of the 'ordinary' section on the page.
    const overridden = await applyPageDelta(
      engine,
      human,
      scopeId,
      SLUG,
      [
        {
          op: "upsert_section",
          sectionKey: "ordinary",
          heading: "Ordinary",
          body: MANUAL_OVERRIDE,
          derivedFromIds: [overrideEvidence.id],
          quotes: [{ evidenceId: overrideEvidence.id, quote: MANUAL_OVERRIDE }],
          order: 0,
          origin: "manual",
        },
      ],
      { reason: "manual ordinary override" },
    );
    const manualOrdinary = sectionOf(overridden.sections, "ordinary");
    expect(manualOrdinary?.body).toBe(MANUAL_OVERRIDE);
    expect(isManaged(engine, manualOrdinary!.beliefId)).toBe(false);
    expect(sectionOf(overridden.sections, "owner-note")?.beliefId).toBe(manualBefore.beliefId);

    const questionBefore = engine.readQuestion(scopeId, SLUG);
    const pageBefore = loadKnowledgePage(engine, scopeId, SLUG);
    const beliefsBefore = engine.listBeliefs(scopeId, true).map((belief) => belief.id).sort();
    const auditBefore = engine.listAuditEntries(scopeId).length;
    const preview = engine.previewQuestion(scopeId, SLUG);
    expect(preview.changed).toContain("ordinary");

    const rejected = await engine
      .refreshQuestion(scopeId, SLUG, preview.revision, human)
      .then(
        () => undefined,
        (error: unknown) => error,
      );
    expect(rejected).toBeInstanceOf(CortexError);
    expect((rejected as CortexError).code).toBe("question.manual_section");

    // Zero mutation: both manual sections and the question view stay exact.
    const { page, question, markdown } = expectProjectionParity(engine, scopeId);
    expect(page.version).toBe(pageBefore.version);
    expect(page.sections.map((section) => section.beliefId)).toEqual(
      pageBefore.sections.map((section) => section.beliefId),
    );
    expect(sectionOf(page.sections, "ordinary")).toMatchObject({
      body: MANUAL_OVERRIDE,
      beliefId: manualOrdinary!.beliefId,
      derivedFromIds: [overrideEvidence.id],
      order: 0,
    });
    expect(sectionOf(page.sections, "owner-note")).toMatchObject({
      body: MANUAL,
      beliefId: manualBefore.beliefId,
      derivedFromIds: [manualEvidence.id],
      order: 2,
    });
    expect(question).toEqual(questionBefore);
    expect(engine.listBeliefs(scopeId, true).map((belief) => belief.id).sort()).toEqual(beliefsBefore);
    expect(engine.listAuditEntries(scopeId).length).toBe(auditBefore);
    expect(markdown).toContain(MANUAL_OVERRIDE);
    expect(markdown).toContain(MANUAL);
    expect(markdown).toContain(COLD);
    expect(markdown).not.toContain(ORDINARY);

    // Matched clean control: on a fresh published page with the same manual
    // sibling, the same revision to a genuinely managed section refreshes
    // cleanly while every manual section remains byte-identical.
    const controlFx = await setupPublishedPage("ce1-control");
    controlFx.clock.value = T0 + 10;
    const revisedEvidence = await controlFx.engine.recordEvidence(
      {
        scopeId: controlFx.scopeId,
        content: REVISED,
        sourceUri: "https://docs.example.test/w109-p109-28/ce1-control/revised",
      },
      controlFx.human,
    );
    const revised = await controlFx.engine.assertBelief(
      {
        scopeId: controlFx.scopeId,
        operation: "supersede",
        validAt: controlFx.clock.value,
        kind: "fact",
        claimKey: "route.cold",
        content: REVISED,
        derivedFrom: [revisedEvidence.id],
        quotes: [REVISED],
      },
      controlFx.human,
    );
    const controlPreview = controlFx.engine.previewQuestion(controlFx.scopeId, SLUG);
    expect(controlPreview.changed).toEqual(["cold"]);
    const refreshed = await controlFx.engine.refreshQuestion(
      controlFx.scopeId,
      SLUG,
      controlPreview.revision,
      controlFx.human,
    );
    expect(sectionOf(refreshed.sections, "cold")).toMatchObject({
      status: "active",
      text: REVISED,
      supportIds: [revised.id],
    });
    expect(sectionOf(refreshed.sections, "ordinary")).toMatchObject({
      status: "active",
      text: ORDINARY,
    });
    const control = expectProjectionParity(controlFx.engine, controlFx.scopeId);
    expect(sectionOf(control.page.sections, "cold")?.body).toBe(REVISED);
    expect(sectionOf(control.page.sections, "ordinary")?.body).toBe(ORDINARY);
    expect(sectionOf(control.page.sections, "owner-note")).toMatchObject({
      body: MANUAL,
      beliefId: controlFx.manualBefore.beliefId,
      derivedFromIds: controlFx.manualBefore.derivedFromIds,
      quotes: controlFx.manualBefore.quotes,
      order: controlFx.manualBefore.order,
    });
    expect(control.markdown).toContain(REVISED);
    expect(control.markdown).toContain(ORDINARY);
    expect(control.markdown).toContain(MANUAL);
    expect(control.markdown).not.toContain(COLD);
    expect(isManaged(controlFx.engine, sectionOf(control.page.sections, "cold")!.beliefId)).toBe(true);
    expect(isManaged(controlFx.engine, sectionOf(control.page.sections, "owner-note")!.beliefId)).toBe(false);
  });

  test("counterexample 2 — metadata-less manual page section fails closed on refresh instead of being taken over", async () => {
    const { engine, human, scopeId, ordinary, manualBefore } = await setupPublishedPage("ce2");
    const handwrittenEvidence = await engine.recordEvidence(
      {
        scopeId,
        content: MANUAL_OVERRIDE,
        sourceUri: "https://docs.example.test/w109-p109-28/ce2/handwritten",
      },
      human,
    );
    // Delete the publication marker and hand-write a replacement page section
    // carrying section metadata but NO pageOrigin/pageManaged ownership fields.
    engine.writeGateway.run(
      "DELETE FROM learning_sections WHERE scope_id = ? AND slug = ? AND section_key = ?",
      [scopeId, SLUG, "ordinary"],
    );
    const handwritten = await engine.assertBelief(
      {
        scopeId,
        kind: "summary",
        claimKey: sectionClaimKey(SLUG, "ordinary"),
        content: MANUAL_OVERRIDE,
        derivedFrom: [handwrittenEvidence.id],
        quotes: [MANUAL_OVERRIDE],
        metadata: {
          pageSlug: SLUG,
          pageTitle: "Dispatch routes",
          sectionKey: "ordinary",
          heading: "Ordinary",
          pageOrder: 0,
          pageSection: true,
          derivedFromIds: [handwrittenEvidence.id],
          pageQuotes: [{ evidenceId: handwrittenEvidence.id, quote: MANUAL_OVERRIDE }],
        },
      },
      human,
    );
    expect(isManaged(engine, handwritten.id)).toBe(false);

    const pageBefore = loadKnowledgePage(engine, scopeId, SLUG);
    expect(sectionOf(pageBefore.sections, "ordinary")?.beliefId).toBe(handwritten.id);
    expect(sectionOf(pageBefore.sections, "ordinary")?.body).toBe(MANUAL_OVERRIDE);
    const questionBefore = engine.readQuestion(scopeId, SLUG);
    const preview = engine.previewQuestion(scopeId, SLUG);
    expect(preview.changed).toContain("ordinary");

    const rejected = await engine
      .refreshQuestion(scopeId, SLUG, preview.revision, human)
      .then(
        () => undefined,
        (error: unknown) => error,
      );
    expect(rejected).toBeInstanceOf(CortexError);
    expect((rejected as CortexError).code).toBe("question.manual_section");

    const { page, question, markdown } = expectProjectionParity(engine, scopeId);
    expect(sectionOf(page.sections, "ordinary")).toMatchObject({
      body: MANUAL_OVERRIDE,
      beliefId: handwritten.id,
      derivedFromIds: [handwrittenEvidence.id],
    });
    expect(sectionOf(page.sections, "cold")?.body).toBe(COLD);
    expect(sectionOf(page.sections, "owner-note")?.beliefId).toBe(manualBefore.beliefId);
    expect(question).toEqual(questionBefore);
    expect(engine.getBelief(handwritten.id)?.standing).not.toBe("retracted");
    expect(engine.getBelief(handwritten.id)?.standing).not.toBe("superseded");
    expect(markdown).toContain(MANUAL_OVERRIDE);
    expect(markdown).not.toContain(ORDINARY);
    expect(engine.getBelief(ordinary.belief.id)).toBeDefined();

    // Matched clean control: a genuinely managed section whose marker row was
    // lost/interrupted refreshes as managed, not misclassified as manual.
    const fresh = await setupPublishedPage("ce2-control");
    const { engine: e2, human: h2, scopeId: s2, ordinary: ord2, manualBefore: man2 } = fresh;
    fresh.clock.value = T0 + 10;
    e2.writeGateway.run(
      "DELETE FROM learning_sections WHERE scope_id = ? AND slug = ? AND section_key = ?",
      [s2, SLUG, "ordinary"],
    );
    const revisedEvidence = await e2.recordEvidence(
      { scopeId: s2, content: REVISED, sourceUri: "https://docs.example.test/w109-p109-28/ce2-control/revised" },
      h2,
    );
    const revised = await e2.assertBelief(
      {
        scopeId: s2,
        operation: "supersede",
        validAt: fresh.clock.value,
        kind: "fact",
        claimKey: "route.ordinary",
        content: REVISED,
        derivedFrom: [revisedEvidence.id],
        quotes: [REVISED],
      },
      h2,
    );
    const controlPreview = e2.previewQuestion(s2, SLUG);
    expect(controlPreview.changed).toContain("ordinary");
    const refreshed = await e2.refreshQuestion(s2, SLUG, controlPreview.revision, h2);
    expect(sectionOf(refreshed.sections, "ordinary")).toMatchObject({
      status: "active",
      text: REVISED,
      supportIds: [revised.id],
    });
    const control = expectProjectionParity(e2, s2);
    expect(sectionOf(control.page.sections, "ordinary")?.body).toBe(REVISED);
    expect(isManaged(e2, sectionOf(control.page.sections, "ordinary")!.beliefId)).toBe(true);
    expect(sectionOf(control.page.sections, "cold")?.beliefId).toBe(
      sectionOf(loadKnowledgePage(e2, s2, SLUG).sections, "cold")?.beliefId,
    );
    expect(sectionOf(control.page.sections, "owner-note")).toMatchObject({
      body: MANUAL,
      beliefId: man2.beliefId,
    });
    expect(control.markdown).toContain(REVISED);
    expect(control.markdown).toContain(MANUAL);
    expect(control.markdown).not.toContain(ORDINARY);
    expect(e2.getBelief(ord2.belief.id)).toBeDefined();
  });

  test("counterexample 3 — contested managed section is withheld in page/list/markdown while manual sections stay exact; parity drift is rejected", async () => {
    const { engine, human, scopeId, clock, ordinary, manualBefore } = await setupPublishedPage("ce3");
    const pageBefore = loadKnowledgePage(engine, scopeId, SLUG);
    const coldBefore = sectionOf(pageBefore.sections, "cold");
    expect(coldBefore?.body).toBe(COLD);
    expect(sectionOf(pageBefore.sections, "owner-note")?.beliefId).toBe(manualBefore.beliefId);

    clock.value = T0 + 10;
    const conflict = await seedFact(engine, human, scopeId, "route.ordinary", CONTRADICTION, "ce3-conflict");
    const question = engine.readQuestion(scopeId, SLUG);
    expect(sectionOf(question.sections, "ordinary")).toMatchObject({ status: "contested", text: null });
    expect(sectionOf(question.sections, "cold")).toMatchObject({ status: "active", text: COLD });

    const { page, markdown } = expectProjectionParity(engine, scopeId);
    expect(JSON.stringify(page)).not.toContain(ORDINARY);
    expect(sectionOf(page.sections, "ordinary")).toBeUndefined();
    expect(sectionOf(page.sections, "cold")).toMatchObject({
      body: COLD,
      beliefId: coldBefore!.beliefId,
    });
    expect(sectionOf(page.sections, "owner-note")).toMatchObject({
      body: MANUAL,
      beliefId: manualBefore.beliefId,
      derivedFromIds: manualBefore.derivedFromIds,
      quotes: manualBefore.quotes,
      order: manualBefore.order,
    });
    expect(markdown).not.toContain(ORDINARY);
    expect(markdown).toContain(COLD);
    expect(markdown).toContain(MANUAL);

    expect(conflict.belief.claimKey).toBe("route.ordinary");

    // Parity checker discrimination: any deliberate drift in one projection
    // must produce a violation rather than silently passing.
    const listed = listKnowledgePages(engine, scopeId).find((entry) => entry.slug === SLUG);
    const dirtyPage = {
      ...page,
      sections: page.sections.map((section) =>
        section.sectionKey === "owner-note"
          ? { ...section, body: "DRIFTED MANUAL BODY" }
          : section,
      ),
    };
    expect(
      projectionDrift({
        engine,
        scopeId,
        page: dirtyPage,
        listed,
        question,
        markdown,
      }).length,
    ).toBeGreaterThan(0);
    const dirtyQuestion = {
      ...question,
      sections: question.sections.map((section) =>
        section.sectionKey === "cold"
          ? { ...section, text: "DRIFTED QUESTION TEXT" }
          : section,
      ),
    };
    expect(
      projectionDrift({
        engine,
        scopeId,
        page,
        listed,
        question: dirtyQuestion,
        markdown,
      }).length,
    ).toBeGreaterThan(0);
    expect(
      projectionDrift({
        engine,
        scopeId,
        page,
        listed,
        question,
        markdown: `${markdown}\nDRIFTED MARKDOWN\n`,
      }).length,
    ).toBeGreaterThan(0);

    // Matched recovery control: withdrawing the contradiction and refreshing
    // restores the managed section while every manual section remains exact.
    engine.forget({ scopeId, beliefId: conflict.belief.id, reason: "conflict withdrawn" }, human);
    const approver = generateKeypair("human:w109-p109-28-approver", "human");
    engine.registerPrincipal(approver);
    const original = engine.getBelief(ordinary.belief.id);
    expect(original).toBeDefined();
    engine.approveBelief(ordinary.belief.id, original!.payloadHash, approver);
    const recoveryPreview = engine.previewQuestion(scopeId, SLUG);
    expect(recoveryPreview.changed).toContain("ordinary");
    const recovered = await engine.refreshQuestion(scopeId, SLUG, recoveryPreview.revision, human);
    expect(sectionOf(recovered.sections, "ordinary")).toMatchObject({
      status: "active",
      text: ORDINARY,
    });
    const after = expectProjectionParity(engine, scopeId);
    expect(sectionOf(after.page.sections, "ordinary")?.body).toBe(ORDINARY);
    expect(sectionOf(after.page.sections, "cold")?.beliefId).toBe(coldBefore!.beliefId);
    expect(sectionOf(after.page.sections, "owner-note")).toMatchObject({
      body: MANUAL,
      beliefId: manualBefore.beliefId,
      derivedFromIds: manualBefore.derivedFromIds,
      quotes: manualBefore.quotes,
      order: manualBefore.order,
    });
    expect(after.markdown).toContain(ORDINARY);
    expect(after.markdown).toContain(COLD);
    expect(after.markdown).toContain(MANUAL);
    expect(after.markdown).not.toContain(CONTRADICTION);
  });
});
