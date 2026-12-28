/**
 * p101-20 positive consumer test — manual refresh of a maintained question
 * publishes every changed section as one consistent managed page revision and
 * settles only matching authorized open refresh intents for that scope and
 * target.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CortexEngine,
  CortexError,
  generateKeypair,
  loadKnowledgePage,
  type PrincipalKeypair,
  type QuestionView,
} from "../src/index.ts";

const T0 = Date.UTC(2026, 11, 28, 12);
const SLUG = "dispatch-routes";
const ORDINARY_INITIAL = "Ordinary parcels route through Blue depot.";
const COLD_INITIAL = "Cold parcels route through Green depot.";
const FRAGILE_INITIAL = "Fragile parcels route through Amber depot.";

const dirs: string[] = [];
const engines: CortexEngine[] = [];

afterEach(() => {
  for (const engine of engines.splice(0)) engine.close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function openEngine(dbPath: string, clock: { value: number }): CortexEngine {
  const engine = new CortexEngine({ dbPath, now: () => clock.value });
  engines.push(engine);
  return engine;
}

function section(view: QuestionView, key: string): QuestionView["sections"][number] {
  const found = view.sections.find((entry) => entry.sectionKey === key);
  if (!found) throw new Error(`missing question section '${key}'`);
  return found;
}

function pageSection(page: ReturnType<typeof loadKnowledgePage>, key: string) {
  const found = page.sections.find((entry) => entry.sectionKey === key);
  if (!found) throw new Error(`missing page section '${key}'`);
  return found;
}

async function setup() {
  const dir = mkdtempSync(join(tmpdir(), "cortex-live101-publish-positive-"));
  dirs.push(dir);
  const clock = { value: T0 };
  const engine = openEngine(join(dir, "cortex.db"), clock);
  const human = generateKeypair("human:p101-20", "human");
  engine.registerPrincipal(human);
  const scopeId = engine.createScope({ name: "p101 publication", kind: "private" }, human).id;

  const seed = async (claimKey: string, content: string) => {
    const evidence = await engine.recordEvidence(
      { scopeId, content, sourceUri: `https://docs.example.test/p101/${claimKey}` },
      human,
    );
    return engine.assertBelief(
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
  };
  const ordinary = await seed("route.ordinary", ORDINARY_INITIAL);
  const cold = await seed("route.cold", COLD_INITIAL);
  const fragile = await seed("route.fragile", FRAGILE_INITIAL);
  engine.defineQuestion(
    {
      scopeId,
      slug: SLUG,
      title: "Dispatch routes",
      question: "Where do parcels route?",
      sections: [
        { sectionKey: "ordinary", heading: "Ordinary", claimKeys: ["route.ordinary"] },
        { sectionKey: "cold", heading: "Cold", claimKeys: ["route.cold"] },
        { sectionKey: "fragile", heading: "Fragile", claimKeys: ["route.fragile"] },
      ],
    },
    human,
  );
  return { engine, human, scopeId, clock, ordinary, cold, fragile };
}

async function revise(
  engine: CortexEngine,
  human: PrincipalKeypair,
  scopeId: string,
  clock: { value: number },
  claimKey: string,
  content: string,
) {
  const evidence = await engine.recordEvidence(
    {
      scopeId,
      content,
      sourceUri: `https://docs.example.test/p101/${claimKey}/${clock.value}`,
    },
    human,
  );
  return engine.assertBelief(
    {
      scopeId,
      operation: "supersede",
      validAt: clock.value,
      kind: "fact",
      claimKey,
      content,
      derivedFrom: [evidence.id],
      quotes: [content],
    },
    human,
  );
}

describe("p101-20 question publication positive", () => {
  test("multi-section manual refresh publishes one consistent managed page revision and settles matching open refresh intents", async () => {
    const { engine, human, scopeId, clock } = await setup();

    const initialPreview = engine.previewQuestion(scopeId, SLUG);
    expect([...initialPreview.changed].sort()).toEqual(["cold", "fragile", "ordinary"]);
    const initial = await engine.refreshQuestion(scopeId, SLUG, initialPreview.revision, human);
    expect(section(initial, "ordinary")).toMatchObject({
      status: "active",
      text: ORDINARY_INITIAL,
    });
    expect(section(initial, "cold")).toMatchObject({ status: "active", text: COLD_INITIAL });
    expect(section(initial, "fragile")).toMatchObject({ status: "active", text: FRAGILE_INITIAL });

    const pageBefore = loadKnowledgePage(engine, scopeId, SLUG);
    expect(pageBefore.version).toBe(1);
    const ordinaryBefore = pageSection(pageBefore, "ordinary");
    const coldBefore = pageSection(pageBefore, "cold");
    const fragileBefore = pageSection(pageBefore, "fragile");

    clock.value = T0 + 10;
    const revisedOrdinaryText = "Ordinary parcels route through Copper depot.";
    const revisedOrdinary = await revise(
      engine,
      human,
      scopeId,
      clock,
      "route.ordinary",
      revisedOrdinaryText,
    );
    clock.value = T0 + 20;
    const revisedColdText = "Cold parcels route through Silver depot.";
    const revisedCold = await revise(engine, human, scopeId, clock, "route.cold", revisedColdText);

    // Two belief revisions targeting the same question coalesce into one open
    // refresh intent for this scope and slug.
    const openIntents = engine.listWorkOrders(scopeId, {
      kind: "learning.refresh_question",
      status: "open",
    });
    expect(openIntents).toHaveLength(1);
    const pendingIntent = openIntents[0]!;
    expect(pendingIntent.operation["target"]).toBe(SLUG);

    // An unrelated scope with the same kind and target stays untouched.
    const otherScopeId = engine.createScope(
      { name: "p101 publication other", kind: "private" },
      human,
    ).id;
    const otherScopeIntent = engine.enqueueWorkIntent(
      otherScopeId,
      "learning.refresh_question",
      SLUG,
      1,
      human,
    );
    expect(otherScopeIntent.status).toBe("open");

    const preview = engine.previewQuestion(scopeId, SLUG);
    expect([...preview.changed].sort()).toEqual(["cold", "ordinary"]);
    const previewRevisionBeforeRefresh = preview.revision;
    const updated = await engine.refreshQuestion(scopeId, SLUG, preview.revision, human);

    expect(section(updated, "ordinary")).toMatchObject({
      status: "active",
      text: revisedOrdinaryText,
      supportIds: [revisedOrdinary.id],
    });
    expect(section(updated, "cold")).toMatchObject({
      status: "active",
      text: revisedColdText,
      supportIds: [revisedCold.id],
    });
    expect(section(updated, "fragile")).toMatchObject({
      status: "active",
      text: FRAGILE_INITIAL,
    });
    expect(engine.readQuestion(scopeId, SLUG)).toEqual(updated);

    const pageAfter = loadKnowledgePage(engine, scopeId, SLUG);
    expect(pageAfter.version).toBe(pageBefore.version + 1);
    expect(pageAfter.sections.map((entry) => entry.sectionKey)).toEqual([
      "ordinary",
      "cold",
      "fragile",
    ]);
    const ordinaryAfter = pageSection(pageAfter, "ordinary");
    const coldAfter = pageSection(pageAfter, "cold");
    const fragileAfter = pageSection(pageAfter, "fragile");
    expect(ordinaryAfter.body).toBe(revisedOrdinaryText);
    expect(coldAfter.body).toBe(revisedColdText);
    expect(ordinaryAfter.beliefId).not.toBe(ordinaryBefore.beliefId);
    expect(coldAfter.beliefId).not.toBe(coldBefore.beliefId);
    expect(fragileAfter.beliefId).toBe(fragileBefore.beliefId);
    expect(fragileAfter.body).toBe(fragileBefore.body);
    for (const key of ["ordinary", "cold", "fragile"] as const) {
      expect(pageSection(pageAfter, key).body).toBe(section(updated, key).text ?? "");
    }
    expect(engine.verifyAuditChain().ok).toBe(true);

    const settledIntent = engine.getWorkOrder(pendingIntent.id);
    expect(settledIntent?.status).toBe("done");
    const receipt = settledIntent?.result ?? {};
    expect(receipt["kind"]).toBe("learning.refresh_question");
    expect(receipt["slug"]).toBe(SLUG);
    expect(receipt["outcome"]).toBe("updated");
    expect(receipt["revision"]).toBe(updated.revision);
    expect(Array.isArray(receipt["changed"])).toBe(true);
    expect([...(receipt["changed"] as string[])].sort()).toEqual(["cold", "ordinary"]);
    const submitAudits = engine
      .listAuditEntries(scopeId)
      .filter(
        (entry) =>
          entry.entryType === "work_order.submit" && entry.targetId === pendingIntent.id,
      );
    expect(submitAudits).toHaveLength(1);

    expect(engine.getWorkOrder(otherScopeIntent.id)?.status).toBe("open");
    expect(engine.getWorkOrder(otherScopeIntent.id)?.result).toBeUndefined();

    // Background drain has no duplicate work left after manual convergence.
    const drain = await engine.drainLearningIntents(scopeId, 10, human);
    expect(drain.processed).toBe(0);
    expect(drain.completed).toEqual([]);
    expect(drain.failed).toEqual([]);

    // A stale expected revision is rejected without touching the page view.
    const workOrdersBeforeStale = engine.listWorkOrders(scopeId).map((order) => ({
      id: order.id,
      status: order.status,
      result: order.result,
      generation: order.generation,
    }));
    const staleError = await engine
      .refreshQuestion(scopeId, SLUG, previewRevisionBeforeRefresh, human)
      .then(
        () => undefined,
        (error: unknown) => error,
      );
    expect(staleError).toBeInstanceOf(CortexError);
    expect((staleError as CortexError).code).toBe("question.stale_preview");
    expect(loadKnowledgePage(engine, scopeId, SLUG)).toEqual(pageAfter);
    expect(engine.readQuestion(scopeId, SLUG)).toEqual(updated);
    expect(
      engine.listWorkOrders(scopeId).map((order) => ({
        id: order.id,
        status: order.status,
        result: order.result,
        generation: order.generation,
      })),
    ).toEqual(workOrdersBeforeStale);

    // No-op refresh returns the same view without issuing a new content version.
    const noopPreview = engine.previewQuestion(scopeId, SLUG);
    expect(noopPreview.changed).toEqual([]);
    const auditsBeforeNoop = engine.listAuditEntries(scopeId).length;
    const beliefsBeforeNoop = engine.listBeliefs(scopeId, true).length;
    const noopView = await engine.refreshQuestion(scopeId, SLUG, noopPreview.revision, human);
    expect(noopView).toEqual(updated);
    const pageNoop = loadKnowledgePage(engine, scopeId, SLUG);
    expect(pageNoop.version).toBe(pageAfter.version);
    expect(pageNoop.sections.map((entry) => entry.beliefId)).toEqual(
      pageAfter.sections.map((entry) => entry.beliefId),
    );
    expect(engine.listAuditEntries(scopeId)).toHaveLength(auditsBeforeNoop);
    expect(engine.listBeliefs(scopeId, true)).toHaveLength(beliefsBeforeNoop);
  });

  test("manual refresh preserves an in-flight matching intent and an open non-matching target", async () => {
    const { engine, human, scopeId, clock } = await setup();

    const initialPreview = engine.previewQuestion(scopeId, SLUG);
    await engine.refreshQuestion(scopeId, SLUG, initialPreview.revision, human);

    clock.value = T0 + 10;
    const revisedOrdinaryText = "Ordinary parcels route through Copper depot.";
    const revisedOrdinary = await revise(
      engine,
      human,
      scopeId,
      clock,
      "route.ordinary",
      revisedOrdinaryText,
    );

    const openIntents = engine.listWorkOrders(scopeId, {
      kind: "learning.refresh_question",
      status: "open",
    });
    expect(openIntents).toHaveLength(1);
    const inFlight = engine.claimWorkOrder(openIntents[0]!.id, human, 30_000);
    expect(inFlight.status).toBe("claimed");
    expect(inFlight.leaseOwner).toBe(human.principalId);

    const otherTarget = engine.enqueueWorkIntent(
      scopeId,
      "learning.refresh_question",
      "different-question",
      1,
      human,
    );
    expect(otherTarget.status).toBe("open");

    const preview = engine.previewQuestion(scopeId, SLUG);
    expect(preview.changed).toEqual(["ordinary"]);
    const updated = await engine.refreshQuestion(scopeId, SLUG, preview.revision, human);
    expect(section(updated, "ordinary")).toMatchObject({
      status: "active",
      text: revisedOrdinaryText,
      supportIds: [revisedOrdinary.id],
    });
    expect(section(updated, "fragile")).toMatchObject({
      status: "active",
      text: FRAGILE_INITIAL,
    });

    const preservedInFlight = engine.getWorkOrder(inFlight.id);
    expect(preservedInFlight?.status).toBe("claimed");
    expect(preservedInFlight?.leaseOwner).toBe(human.principalId);
    expect(preservedInFlight?.generation).toBe(inFlight.generation);
    expect(preservedInFlight?.attempt).toBe(inFlight.attempt);
    expect(preservedInFlight?.result).toBeUndefined();
    expect(
      engine
        .listAuditEntries(scopeId)
        .filter(
          (entry) => entry.entryType === "work_order.submit" && entry.targetId === inFlight.id,
        ),
    ).toHaveLength(0);

    const preservedOtherTarget = engine.getWorkOrder(otherTarget.id);
    expect(preservedOtherTarget?.status).toBe("open");
    expect(preservedOtherTarget?.leaseOwner).toBeUndefined();
    expect(preservedOtherTarget?.result).toBeUndefined();
    expect(loadKnowledgePage(engine, scopeId, SLUG).sections.map((entry) => entry.sectionKey)).toEqual([
      "ordinary",
      "cold",
      "fragile",
    ]);
  });

  test("manual no-op refresh settles matching open and retry-backoff refresh intents unchanged without a new page version", async () => {
    const { engine, human, scopeId, clock } = await setup();
    const initialPreview = engine.previewQuestion(scopeId, SLUG);
    await engine.refreshQuestion(scopeId, SLUG, initialPreview.revision, human);

    const pageBefore = loadKnowledgePage(engine, scopeId, SLUG);
    const beliefsBefore = engine.listBeliefs(scopeId, true).length;
    const preview = engine.previewQuestion(scopeId, SLUG);
    expect(preview.changed).toEqual([]);

    // Open matching intent: manual no-op completion settles it unchanged.
    const open = engine.enqueueWorkIntent(
      scopeId,
      "learning.refresh_question",
      SLUG,
      10_000,
      human,
    );
    expect(open.status).toBe("open");
    const noopView = await engine.refreshQuestion(
      scopeId,
      SLUG,
      preview.revision,
      human,
    );
    expect(noopView).toEqual(engine.readQuestion(scopeId, SLUG));
    expect(engine.getWorkOrder(open.id)).toMatchObject({
      status: "done",
      result: {
        kind: "learning.refresh_question",
        slug: SLUG,
        outcome: "unchanged",
        revision: noopView.revision,
        changed: [],
      },
    });

    // Retry-backoff open matching intent is made due inside the same manual
    // refresh transaction and also settles to done/unchanged.
    const backoff = engine.enqueueWorkIntent(
      scopeId,
      "learning.refresh_question",
      SLUG,
      20_000,
      human,
    );
    const claimed = engine.claimWorkOrder(backoff.id, human, 5_000);
    const failed = engine.failWorkOrder(
      backoff.id,
      human,
      "transient_manual_refresh",
      true,
      claimed.generation,
    );
    expect(failed.status).toBe("open");
    expect(failed.nextEligibleAt ?? 0).toBeGreaterThan(clock.value);
    expect(
      engine
        .listEligibleWorkOrders(scopeId, 10, ["learning.refresh_question"])
        .map((entry) => entry.id),
    ).not.toContain(backoff.id);

    const afterBackoffRefresh = await engine.refreshQuestion(
      scopeId,
      SLUG,
      preview.revision,
      human,
    );
    expect(afterBackoffRefresh).toEqual(noopView);
    expect(engine.getWorkOrder(backoff.id)).toMatchObject({
      status: "done",
      result: {
        kind: "learning.refresh_question",
        slug: SLUG,
        outcome: "unchanged",
        revision: afterBackoffRefresh.revision,
        changed: [],
      },
    });
    expect(engine.getWorkOrder(backoff.id)?.failureCode).toBeUndefined();

    const pageAfter = loadKnowledgePage(engine, scopeId, SLUG);
    expect(pageAfter.version).toBe(pageBefore.version);
    expect(pageAfter.sections.map((entry) => entry.beliefId)).toEqual(
      pageBefore.sections.map((entry) => entry.beliefId),
    );
    expect(engine.listBeliefs(scopeId, true)).toHaveLength(beliefsBefore);
    const drain = await engine.drainLearningIntents(scopeId, 10, human);
    expect(drain.processed).toBe(0);
    expect(drain.completed).toEqual([]);
    expect(drain.failed).toEqual([]);
  });

  test("define -> read -> clean preview -> manual no-op refresh settles the initial open intent unchanged", async () => {
    const { engine, human, scopeId } = await setup();
    const readView = engine.readQuestion(scopeId, SLUG);
    const preview = engine.previewQuestion(scopeId, SLUG);
    expect(preview.changed).toEqual([]);
    const openOrders = engine.listWorkOrders(scopeId, {
      kind: "learning.refresh_question",
      status: "open",
    });
    expect(openOrders).toHaveLength(1);
    const beliefsBefore = engine.listBeliefs(scopeId, true).length;

    const refreshed = await engine.refreshQuestion(
      scopeId,
      SLUG,
      preview.revision,
      human,
    );
    expect(refreshed).toEqual(readView);
    expect(engine.getWorkOrder(openOrders[0]!.id)).toMatchObject({
      status: "done",
      result: {
        kind: "learning.refresh_question",
        slug: SLUG,
        outcome: "unchanged",
        revision: refreshed.revision,
        changed: [],
      },
    });
    expect(engine.listBeliefs(scopeId, true)).toHaveLength(beliefsBefore);
    const submitAudits = engine
      .listAuditEntries(scopeId)
      .filter(
        (entry) =>
          entry.entryType === "work_order.submit" &&
          entry.targetId === openOrders[0]!.id,
      );
    expect(submitAudits).toHaveLength(1);

    const repeatAudits = engine.listAuditEntries(scopeId).length;
    const repeat = await engine.refreshQuestion(scopeId, SLUG, preview.revision, human);
    expect(repeat).toEqual(refreshed);
    expect(engine.listBeliefs(scopeId, true)).toHaveLength(beliefsBefore);
    expect(engine.listAuditEntries(scopeId)).toHaveLength(repeatAudits);
    const drain = await engine.drainLearningIntents(scopeId, 10, human);
    expect(drain.processed).toBe(0);
    expect(drain.completed).toEqual([]);
    expect(drain.failed).toEqual([]);
  });
});
