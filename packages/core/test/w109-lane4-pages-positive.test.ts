import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  listKnowledgePages,
  loadKnowledgePage,
  parsePortableArchive,
  renderKnowledgePageMarkdown,
  serializePortableArchive,
  validatePortableArchive,
  verifyPortableArchiveDigest,
  type KnowledgePage,
  type QuestionView,
} from "../src/index.ts";
import { createLocalCortex, type LocalCortexClient } from "@mocaos/cortex-client";

const T0 = Date.UTC(2026, 11, 29, 12);
const SCOPE_ID = "scope:p109-20-pages";
const SLUG = "dispatch-routes";
const ORDINARY_INITIAL = "Ordinary parcels route through Blue depot.";
const ORDINARY_REVISED = "Ordinary parcels route through Amber depot.";
const COLD_TEXT = "Cold parcels route through Green depot.";
const MANUAL_TEXT = "Owner note: escalations follow the dispatch rota.";

const dirs: string[] = [];
const clients: LocalCortexClient[] = [];

afterEach(() => {
  for (const client of clients.splice(0)) {
    try { client.close(); } catch {}
  }
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function openClient(dir: string, clock: { value: number }): LocalCortexClient {
  const client = createLocalCortex({
    dbPath: join(dir, "cortex.db"),
    identityPath: join(dir, "identity.json"),
    principalId: "human:p109-20-pages",
    principalKind: "human",
    now: () => clock.value,
  });
  clients.push(client);
  return client;
}

function sectionOf<T extends { sectionKey: string }>(sections: readonly T[], key: string): T | undefined {
  return sections.find((section) => section.sectionKey === key);
}

interface RecallSectionProjection {
  queryKey: string;
  pageBeliefItems: Array<{ claimKey: string; content: string; id: string }>;
  fencedHasPageBelief: boolean;
}

interface Projection {
  pageJson: string;
  listPageJson: string;
  questionJson: string;
  sdkPageJson: string;
  sdkQuestionJson: string;
  markdown: string;
  recallJson: string;
  pageVersion: number;
  questionRevision: string;
}

async function recallProjection(client: LocalCortexClient, page: KnowledgePage): Promise<RecallSectionProjection[]> {
  const out: RecallSectionProjection[] = [];
  for (const section of page.sections) {
    const response = await client.recall({
      scopeId: SCOPE_ID,
      query: section.body,
      k: 20,
      fullContent: true,
    });
    expect(response.status).toBe("ok");
    const pageBeliefItems = (response.items as Array<{
      type?: string;
      claimKey?: string;
      content: string;
      id: string;
    }>)
      .filter(
        (item) =>
          item.type === "belief" && item.claimKey === `page:${SLUG}#${section.sectionKey}`,
      )
      .map((item) => ({ claimKey: item.claimKey ?? "", content: item.content, id: item.id }))
      .sort((left, right) => (left.id < right.id ? -1 : left.id > right.id ? 1 : 0));
    out.push({
      queryKey: section.sectionKey,
      pageBeliefItems,
      fencedHasPageBelief: response.fencedContext.includes(section.beliefId),
    });
  }
  return out;
}

async function takeProjection(client: LocalCortexClient): Promise<{
  projection: Projection;
  page: KnowledgePage;
  question: QuestionView;
  markdown: string;
}> {
  const engine = client.engine;
  const page = loadKnowledgePage(engine, SCOPE_ID, SLUG);
  const listed = listKnowledgePages(engine, SCOPE_ID).find((entry) => entry.slug === SLUG);
  expect(listed).toBeDefined();
  const question = engine.readQuestion(SCOPE_ID, SLUG);
  const sdkPage = await client.getPage(SLUG, SCOPE_ID);
  const sdkQuestion = await client.readQuestion(SCOPE_ID, SLUG);
  const markdown = renderKnowledgePageMarkdown(page);
  const recall = await recallProjection(client, page);

  const projection: Projection = {
    pageJson: JSON.stringify(page),
    listPageJson: JSON.stringify(listed),
    questionJson: JSON.stringify(question),
    sdkPageJson: JSON.stringify(sdkPage),
    sdkQuestionJson: JSON.stringify(sdkQuestion),
    markdown,
    recallJson: JSON.stringify(recall),
    pageVersion: page.version,
    questionRevision: question.revision,
  };
  return { projection, page, question, markdown };
}

function expectSameProjection(actual: Projection, baseline: Projection, label: string): void {
  expect(actual.pageJson, `${label}: page`).toBe(baseline.pageJson);
  expect(actual.listPageJson, `${label}: list page`).toBe(baseline.listPageJson);
  expect(actual.questionJson, `${label}: question`).toBe(baseline.questionJson);
  expect(actual.sdkPageJson, `${label}: SDK page`).toBe(baseline.sdkPageJson);
  expect(actual.sdkQuestionJson, `${label}: SDK question`).toBe(baseline.sdkQuestionJson);
  expect(actual.markdown, `${label}: markdown`).toBe(baseline.markdown);
  expect(actual.recallJson, `${label}: recall`).toBe(baseline.recallJson);
  expect(actual.pageVersion, `${label}: page version`).toBe(baseline.pageVersion);
  expect(actual.questionRevision, `${label}: question revision`).toBe(baseline.questionRevision);
}

async function buildFixture() {
  const dir = mkdtempSync(join(tmpdir(), "cortex-p109-20-pages-"));
  dirs.push(dir);
  const clock = { value: T0 };
  const client = openClient(dir, clock);
  const engine = client.engine;

  const scope = await client.createScope({ id: SCOPE_ID, name: "p109-20 pages", kind: "private" });
  expect(scope.id).toBe(SCOPE_ID);

  const seed = async (claimKey: string, content: string, sourceUri: string) => {
    const evidence = await client.record({ scopeId: SCOPE_ID, content, sourceUri });
    const belief = await client.assert({
      scopeId: SCOPE_ID,
      kind: "fact",
      claimKey,
      content,
      derivedFrom: [evidence.id],
      quotes: [content],
    });
    return { evidence, belief };
  };

  const ordinary = await seed("route.ordinary", ORDINARY_INITIAL, "https://docs.example.test/p109/routes/ordinary");
  const cold = await seed("route.cold", COLD_TEXT, "https://docs.example.test/p109/routes/cold");

  await client.defineQuestion(
    {
      scopeId: SCOPE_ID,
      slug: SLUG,
      title: "Dispatch routes",
      question: "Where do parcels route?",
      sections: [
        { sectionKey: "ordinary", heading: "Ordinary", claimKeys: ["route.ordinary"] },
        { sectionKey: "cold", heading: "Cold", claimKeys: ["route.cold"] },
      ],
    },
    client.identity,
  );
  const firstPreview = await client.previewQuestion(SCOPE_ID, SLUG);
  expect([...firstPreview.changed].sort()).toEqual(["cold", "ordinary"]);
  const first = await client.refreshQuestion(SCOPE_ID, SLUG, firstPreview.revision);
  expect(sectionOf(first.sections, "ordinary")).toMatchObject({
    status: "active",
    text: ORDINARY_INITIAL,
    supportIds: [ordinary.belief.id],
  });
  expect(sectionOf(first.sections, "cold")).toMatchObject({
    status: "active",
    text: COLD_TEXT,
    supportIds: [cold.belief.id],
  });

  const manualEvidence = await client.record({
    scopeId: SCOPE_ID,
    content: MANUAL_TEXT,
    sourceUri: "https://docs.example.test/p109/routes/owner-note",
  });
  const manualPatch = await client.patchPage(SLUG, {
    scopeId: SCOPE_ID,
    ops: [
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
    reason: "manual owner note",
  });
  const manualBefore = sectionOf(manualPatch.page.sections, "owner-note");
  expect(manualBefore).toBeDefined();
  expect(manualBefore?.body).toBe(MANUAL_TEXT);
  expect(manualBefore?.beliefId).toBeTruthy();

  // A real question revision updates only the managed ordinary section.
  clock.value = T0 + 10;
  const revisedEvidence = await engine.recordEvidence(
    {
      scopeId: SCOPE_ID,
      content: ORDINARY_REVISED,
      sourceUri: "https://docs.example.test/p109/routes/ordinary-v2",
    },
    client.identity,
  );
  const revisedBelief = await engine.assertBelief(
    {
      scopeId: SCOPE_ID,
      operation: "supersede",
      validAt: clock.value,
      kind: "fact",
      claimKey: "route.ordinary",
      content: ORDINARY_REVISED,
      derivedFrom: [revisedEvidence.id],
      quotes: [ORDINARY_REVISED],
    },
    client.identity,
  );
  const revisionPreview = await client.previewQuestion(SCOPE_ID, SLUG);
  expect(revisionPreview.changed).toEqual(["ordinary"]);
  const revisedView = await client.refreshQuestion(SCOPE_ID, SLUG, revisionPreview.revision);
  expect(sectionOf(revisedView.sections, "ordinary")).toMatchObject({
    status: "active",
    text: ORDINARY_REVISED,
    supportIds: [revisedBelief.id],
  });
  expect(sectionOf(revisedView.sections, "cold")).toMatchObject({
    status: "active",
    text: COLD_TEXT,
    supportIds: [cold.belief.id],
  });

  const page = loadKnowledgePage(engine, SCOPE_ID, SLUG);
  const manualAfter = sectionOf(page.sections, "owner-note");
  expect(manualAfter?.body).toBe(MANUAL_TEXT);
  expect(manualAfter?.beliefId).toBe(manualBefore?.beliefId);
  expect(manualAfter?.derivedFromIds).toEqual([manualEvidence.id]);
  expect(sectionOf(page.sections, "ordinary")?.body).toBe(ORDINARY_REVISED);
  expect(sectionOf(page.sections, "cold")?.body).toBe(COLD_TEXT);

  return {
    dir,
    clock,
    client,
    ordinary,
    cold,
    manualEvidence,
    manualBeliefId: manualBefore!.beliefId,
    manualVersion: manualPatch.page.version,
  };
}

describe("Wave 109 lane 4 pages positive — one revision across all projections", () => {
  test("page, question, recall, SDK and Markdown stay byte-identical after read, export, reopen and rebuild", async () => {
    const { dir, clock, client, manualBeliefId, manualVersion } = await buildFixture();

    const baselineRead = await takeProjection(client);
    const baseline = baselineRead.projection;
    const { page, question, markdown } = baselineRead;
    expect(page.version).toBeGreaterThan(manualVersion);
    expect(question.revision.length).toBeGreaterThan(0);

    // Cross-projection identity on the baseline read.
    expect(JSON.stringify(page)).toBe(baseline.pageJson);
    expect(JSON.stringify(loadKnowledgePage(client.engine, SCOPE_ID, SLUG))).toBe(baseline.pageJson);
    expect(page.sections.map((section) => section.sectionKey)).toEqual(["ordinary", "cold", "owner-note"]);
    for (const section of page.sections) {
      expect(markdown).toContain(section.heading);
      expect(markdown).toContain(section.body);
    }
    expect(markdown).toContain(ORDINARY_REVISED);
    expect(markdown).toContain(COLD_TEXT);
    expect(markdown).toContain(MANUAL_TEXT);
    expect(markdown).not.toContain(ORDINARY_INITIAL);
    expect(markdown).toContain(`\`${SLUG}\` · v${page.version} · updated `);

    const ordinaryQuestion = sectionOf(question.sections, "ordinary");
    const coldQuestion = sectionOf(question.sections, "cold");
    expect(ordinaryQuestion).toMatchObject({ status: "active", text: ORDINARY_REVISED });
    expect(coldQuestion).toMatchObject({ status: "active", text: COLD_TEXT });
    expect(sectionOf(question.sections, "owner-note")).toBeUndefined();
    expect(sectionOf(page.sections, "owner-note")?.beliefId).toBe(manualBeliefId);
    for (const section of page.sections) {
      if (section.sectionKey === "owner-note") continue;
      const q = sectionOf(question.sections, section.sectionKey);
      expect(q?.status).toBe("active");
      expect(q?.text).toBe(section.body);
    }

    for (const recall of JSON.parse(baseline.recallJson) as RecallSectionProjection[]) {
      const pageSection = sectionOf(page.sections, recall.queryKey);
      expect(pageSection).toBeDefined();
      expect(recall.pageBeliefItems.some((item) =>
        item.id === pageSection!.beliefId && item.content === pageSection!.body
      )).toBe(true);
    }
    const staleOrdinaryRecall = await client.recall({
      scopeId: SCOPE_ID,
      query: ORDINARY_INITIAL,
      k: 20,
      fullContent: true,
    });
    expect(staleOrdinaryRecall.status).toBe("ok");
    expect(
      staleOrdinaryRecall.items.filter(
        (item) =>
          item.type === "belief" &&
          item.claimKey === `page:${SLUG}#ordinary` &&
          item.content === ORDINARY_INITIAL,
      ),
    ).toEqual([]);

    // ---- export: sealed archive carries the exact same page revision ----
    const archive = client.engine.exportPortableScopeArchive(SCOPE_ID);
    expect(verifyPortableArchiveDigest(archive).ok).toBe(true);
    expect(validatePortableArchive(archive).ok).toBe(true);
    const serialized = serializePortableArchive(archive);
    const archivePath = join(dir, "p109-20-pages-archive.json");
    writeFileSync(archivePath, serialized);
    expect(readFileSync(archivePath, "utf8")).toBe(serialized);
    const parsed = parsePortableArchive(serialized);
    const parsedBeliefs = Array.isArray(parsed["beliefs"])
      ? parsed["beliefs"] as Array<Record<string, unknown>>
      : [];
    for (const section of page.sections) {
      const row = parsedBeliefs.find((belief) => belief["id"] === section.beliefId);
      expect(row, `archive belief ${section.sectionKey}`).toBeDefined();
      expect(row?.["content"]).toBe(section.body);
      const metadata = row?.["metadata"] as Record<string, unknown> | undefined;
      expect(metadata?.["pageSlug"]).toBe(SLUG);
      expect(metadata?.["sectionKey"]).toBe(section.sectionKey);
    }
    const afterExport = await takeProjection(client);
    expectSameProjection(afterExport.projection, baseline, "after export");

    // ---- reopen: a fresh client on the same durable database reads the same revision ----
    client.close();
    const reopened = openClient(dir, clock);
    const afterReopen = await takeProjection(reopened);
    expectSameProjection(afterReopen.projection, baseline, "after reopen");
    expect(sectionOf(afterReopen.page.sections, "owner-note")?.beliefId).toBe(manualBeliefId);

    // ---- rebuild: reindexing from retained evidence preserves every projection ----
    const rebuild = await reopened.rebuild(SCOPE_ID);
    expect(typeof rebuild.auditHash).toBe("string");
    expect(rebuild.auditHash.length).toBeGreaterThan(0);
    const afterRebuild = await takeProjection(reopened);
    expectSameProjection(afterRebuild.projection, baseline, "after rebuild");

    // Reopen once more after rebuild to prove the rebuilt store is durable.
    reopened.close();
    const finalClient = openClient(dir, clock);
    const afterFinalReopen = await takeProjection(finalClient);
    expectSameProjection(afterFinalReopen.projection, baseline, "after rebuild and reopen");
  });
});
