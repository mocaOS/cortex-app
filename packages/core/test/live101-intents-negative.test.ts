/**
 * p101-27 negative consumer test — question work must bind a refresh to its
 * selection revision: an older claimed refresh cannot overwrite a newer
 * selection, and coalescing a pending refresh cannot revert to an older range.
 * Matched controls run the same defineQuestion + drain boundary.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CortexEngine,
  generateKeypair,
  loadKnowledgePage,
  type PrincipalKeypair,
  type QuestionDefinition,
  type WorkOrder,
} from "../src/index.ts";

const T0 = Date.UTC(2026, 11, 28, 12);
const SLUG = "dispatch-routes";
const BLUE = "Ordinary parcels route through Blue depot.";
const TEAL = "Ordinary parcels route through Teal depot.";
const AMBER = "Ordinary parcels route through Amber depot.";
const GREEN = "Cold parcels route through Green depot.";
const dirs: string[] = [];
const engines: CortexEngine[] = [];

afterEach(() => {
  for (const engine of engines.splice(0)) {
    try {
      engine.close();
    } catch {
      /* already closed */
    }
  }
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function setup() {
  const dir = mkdtempSync(join(tmpdir(), "cortex-live101-intents-negative-"));
  dirs.push(dir);
  const clock = { value: T0 };
  const engine = new CortexEngine({ dbPath: join(dir, "cortex.db"), now: () => clock.value });
  engines.push(engine);
  const signer = generateKeypair("human:p101-27", "human");
  engine.registerPrincipal(signer);
  const scopeId = engine.createScope({ name: "p101-27 question work", kind: "private" }, signer).id;
  return { engine, signer, scopeId, clock };
}

async function seed(
  engine: CortexEngine,
  signer: PrincipalKeypair,
  scopeId: string,
  claimKey: string,
  content: string,
  suffix: string,
) {
  const evidence = await engine.recordEvidence(
    { scopeId, content, sourceUri: `https://live101.example/p101-27/${suffix}` },
    signer,
  );
  const belief = await engine.assertBelief(
    { scopeId, kind: "fact", claimKey, content, derivedFrom: [evidence.id], quotes: [content] },
    signer,
  );
  return { evidence, belief };
}

async function supersede(
  engine: CortexEngine,
  signer: PrincipalKeypair,
  scopeId: string,
  claimKey: string,
  content: string,
  suffix: string,
  validAt: number,
) {
  const evidence = await engine.recordEvidence(
    { scopeId, content, sourceUri: `https://live101.example/p101-27/${suffix}` },
    signer,
  );
  const belief = await engine.assertBelief(
    {
      scopeId,
      operation: "supersede",
      validAt,
      kind: "fact",
      claimKey,
      content,
      derivedFrom: [evidence.id],
      quotes: [content],
    },
    signer,
  );
  return { evidence, belief };
}

function definition(scopeId: string, slug: string): QuestionDefinition {
  return {
    scopeId,
    slug,
    title: "Dispatch routes",
    question: "Where do parcels route?",
    sections: [
      { sectionKey: "ordinary", heading: "Ordinary parcels", claimKeys: ["routes.ordinary"] },
      { sectionKey: "cold", heading: "Cold parcels", claimKeys: ["routes.cold"] },
    ],
  };
}

function refreshOrders(engine: CortexEngine, scopeId: string, slug: string): WorkOrder[] {
  return engine
    .listWorkOrders(scopeId, { kind: "learning.refresh_question" })
    .filter((order) => order.operation["target"] === slug);
}

function openRefreshOrders(engine: CortexEngine, scopeId: string, slug: string): WorkOrder[] {
  return refreshOrders(engine, scopeId, slug).filter((order) => order.status === "open");
}

function sectionOf(view: ReturnType<CortexEngine["readQuestion"]>, key: string) {
  const section = view.sections.find((entry) => entry.sectionKey === key);
  if (!section) throw new Error(`missing section ${key}`);
  return section;
}

function pageSection(page: ReturnType<typeof loadKnowledgePage>, key: string) {
  const section = page.sections.find((entry) => entry.sectionKey === key);
  if (!section) throw new Error(`missing page section ${key}`);
  return section;
}

function latestAssertAudit(engine: CortexEngine, scopeId: string, targetId: string) {
  const entries = engine
    .listAuditEntries(scopeId)
    .filter((entry) => entry.entryType === "belief.assert" && entry.targetId === targetId);
  const audit = entries[entries.length - 1];
  if (!audit) throw new Error(`missing belief.assert audit for ${targetId}`);
  return audit;
}

/**
 * Intervene at the first WriteGateway async transaction after a question
 * refresh order is claimed. Drain prepares its read-only preview outside this
 * transaction, so this is the boundary between preparing an older selection
 * and committing it under the claimed lease/generation fence.
 */
function interceptFirstClaimedRefreshTransaction(
  engine: CortexEngine,
  scopeId: string,
  slug: string,
  intervene: () => Promise<void>,
): { fired: () => boolean; error: () => unknown; restore: () => void } {
  const gateway = engine.writeGateway;
  const original = gateway.transactionAsync.bind(gateway);
  const hasClaimedRefresh = (): boolean =>
    engine
      .listWorkOrders(scopeId, { kind: "learning.refresh_question" })
      .some((order) => order.status === "claimed" && order.operation["target"] === slug);
  let fired = false;
  let failure: unknown;
  gateway.transactionAsync = (async <T>(fn: () => Promise<T>): Promise<T> => {
    if (!fired && hasClaimedRefresh()) {
      fired = true;
      try {
        await intervene();
      } catch (error) {
        failure = error;
        throw error;
      }
    }
    return original(fn);
  }) as unknown as typeof gateway.transactionAsync;
  return {
    fired: () => fired,
    error: () => failure,
    restore: () => {
      gateway.transactionAsync = original as unknown as typeof gateway.transactionAsync;
    },
  };
}

describe("live 101 intents negative — older refresh cannot overwrite newer selection", () => {
  test("matched control: defineQuestion enqueues one current-audit refresh, identical replay is a no-op, drain materializes and newer selection preserves the sibling", async () => {
    const { engine, signer, scopeId, clock } = setup();
    const ordinary = await seed(engine, signer, scopeId, "routes.ordinary", BLUE, "control-blue");
    const cold = await seed(engine, signer, scopeId, "routes.cold", GREEN, "control-green");
    const def = definition(scopeId, SLUG);

    const defined = engine.defineQuestion(def, signer);
    const defineAudit = engine
      .listAuditEntries(scopeId)
      .filter((entry) => entry.entryType === "question.define" && entry.targetId === SLUG)
      .slice(-1)[0];
    if (!defineAudit) throw new Error("missing question.define audit entry");

    const queued = refreshOrders(engine, scopeId, SLUG);
    expect(queued).toHaveLength(1);
    expect(queued[0]).toMatchObject({
      kind: "learning.refresh_question",
      status: "open",
      operation: { target: SLUG, revision: defineAudit.seq },
      inputRevision: String(defineAudit.seq),
    });

    const auditsBeforeReplay = engine.listAuditEntries(scopeId).length;
    const replay = engine.defineQuestion(def, signer);
    expect(replay.revision).toBe(defined.revision);
    expect(engine.listAuditEntries(scopeId).length).toBe(auditsBeforeReplay);
    expect(refreshOrders(engine, scopeId, SLUG).map((order) => order.id)).toEqual([queued[0]!.id]);
    expect(refreshOrders(engine, scopeId, SLUG)[0]).toEqual(queued[0]);

    const drained = await engine.drainLearningIntents(scopeId, 10, signer);
    expect(drained.failed).toEqual([]);
    expect(drained.processed).toBe(1);
    expect(drained.completed).toEqual([queued[0]!.id]);
    expect(drained.refreshed).toContainEqual({ slug: SLUG, outcome: "updated" });

    const view = engine.readQuestion(scopeId, SLUG);
    expect(sectionOf(view, "ordinary")).toMatchObject({
      status: "active",
      text: BLUE,
      supportIds: [ordinary.belief.id],
    });
    expect(sectionOf(view, "cold")).toMatchObject({
      status: "active",
      text: GREEN,
      supportIds: [cold.belief.id],
    });
    const page = loadKnowledgePage(engine, scopeId, SLUG);
    const coldBefore = pageSection(page, "cold");
    expect(coldBefore.body).toBe(GREEN);
    expect(pageSection(page, "ordinary").body).toBe(BLUE);

    clock.value = T0 + 10;
    const amber = await supersede(engine, signer, scopeId, "routes.ordinary", AMBER, "control-amber", clock.value);
    const nextOrders = openRefreshOrders(engine, scopeId, SLUG);
    expect(nextOrders).toHaveLength(1);
    const updated = await engine.drainLearningIntents(scopeId, 10, signer);
    expect(updated.failed).toEqual([]);
    expect(updated.processed).toBe(1);
    expect(updated.completed).toEqual([nextOrders[0]!.id]);
    expect(updated.refreshed).toContainEqual({ slug: SLUG, outcome: "updated" });

    const viewAfter = engine.readQuestion(scopeId, SLUG);
    expect(sectionOf(viewAfter, "ordinary")).toMatchObject({
      status: "active",
      text: AMBER,
      supportIds: [amber.belief.id],
    });
    expect(sectionOf(viewAfter, "cold")).toMatchObject({
      status: "active",
      text: GREEN,
      supportIds: [cold.belief.id],
    });
    const pageAfter = loadKnowledgePage(engine, scopeId, SLUG);
    expect(pageSection(pageAfter, "ordinary").body).toBe(AMBER);
    expect(pageSection(pageAfter, "cold").body).toBe(GREEN);
    expect(pageSection(pageAfter, "cold").beliefId).toBe(coldBefore.beliefId);
  });

  test("negative: an older claimed refresh cannot overwrite a newer selection published by its successor", async () => {
    const { engine, signer, scopeId, clock } = setup();
    await seed(engine, signer, scopeId, "routes.ordinary", BLUE, "race-blue");
    await seed(engine, signer, scopeId, "routes.cold", GREEN, "race-green");
    engine.defineQuestion(definition(scopeId, SLUG), signer);
    const initial = await engine.drainLearningIntents(scopeId, 10, signer);
    expect(initial.failed).toEqual([]);
    expect(initial.processed).toBe(1);
    const coldViewBefore = sectionOf(engine.readQuestion(scopeId, SLUG), "cold");
    const coldPageBefore = pageSection(loadKnowledgePage(engine, scopeId, SLUG), "cold");

    clock.value = T0 + 10;
    const teal = await supersede(engine, signer, scopeId, "routes.ordinary", TEAL, "race-teal", clock.value);
    const tealAudit = latestAssertAudit(engine, scopeId, teal.belief.id);
    const pendingOldOrders = openRefreshOrders(engine, scopeId, SLUG);
    expect(pendingOldOrders).toHaveLength(1);
    const oldOrder = pendingOldOrders[0]!;
    expect(oldOrder.operation["revision"]).toBe(tealAudit.seq);
    expect(oldOrder.inputRevision).toBe(String(tealAudit.seq));

    let newerDrain: Awaited<ReturnType<CortexEngine["drainLearningIntents"]>> | undefined;
    let successorId = "";
    let amberBeliefId = "";
    let newerSelectionPublished = false;
    let coldUnchangedAfterNewer = false;
    const hook = interceptFirstClaimedRefreshTransaction(engine, scopeId, SLUG, async () => {
      clock.value = T0 + 20;
      const amber = await supersede(engine, signer, scopeId, "routes.ordinary", AMBER, "race-amber", clock.value);
      amberBeliefId = amber.belief.id;
      const successors = openRefreshOrders(engine, scopeId, SLUG).filter((order) => order.id !== oldOrder.id);
      if (successors.length !== 1) throw new Error(`expected one open successor, got ${successors.length}`);
      successorId = successors[0]!.id;
      newerDrain = await engine.drainLearningIntents(scopeId, 10, signer);
      const afterNewerView = engine.readQuestion(scopeId, SLUG);
      newerSelectionPublished = sectionOf(afterNewerView, "ordinary").text === AMBER;
      coldUnchangedAfterNewer =
        sectionOf(afterNewerView, "cold").text === GREEN && sectionOf(afterNewerView, "cold").supportIds.length > 0;
    });

    try {
      await engine.drainLearningIntents(scopeId, 10, signer);
    } finally {
      hook.restore();
    }
    expect(hook.fired()).toBe(true);
    expect(hook.error()).toBeUndefined();
    expect(newerDrain?.failed).toEqual([]);
    expect(newerDrain?.processed).toBe(1);
    expect(newerDrain?.completed).toEqual([successorId]);
    expect(newerDrain?.refreshed).toContainEqual({ slug: SLUG, outcome: "updated" });
    expect(newerSelectionPublished).toBe(true);
    expect(coldUnchangedAfterNewer).toBe(true);

    const viewAfter = engine.readQuestion(scopeId, SLUG);
    expect(sectionOf(viewAfter, "ordinary")).toMatchObject({
      status: "active",
      text: AMBER,
      supportIds: [amberBeliefId],
    });
    expect(sectionOf(viewAfter, "ordinary").supportIds).not.toContain(teal.belief.id);
    expect(sectionOf(viewAfter, "cold")).toEqual(coldViewBefore);
    const pageAfter = loadKnowledgePage(engine, scopeId, SLUG);
    expect(pageSection(pageAfter, "ordinary").body).toBe(AMBER);
    expect(pageSection(pageAfter, "cold").body).toBe(GREEN);
    expect(pageSection(pageAfter, "cold").beliefId).toBe(coldPageBefore.beliefId);
    expect(pageAfter.sections.map((section) => section.body)).not.toContain(TEAL);

    // Replaying any retryable older order after the newer selection has settled
    // must still keep the newer projection and the unchanged sibling.
    clock.value += 10_000;
    await engine.drainLearningIntents(scopeId, 10, signer);
    const settledView = engine.readQuestion(scopeId, SLUG);
    expect(sectionOf(settledView, "ordinary")).toMatchObject({
      status: "active",
      text: AMBER,
      supportIds: [amberBeliefId],
    });
    const settledPage = loadKnowledgePage(engine, scopeId, SLUG);
    expect(pageSection(settledPage, "ordinary").body).toBe(AMBER);
    expect(pageSection(settledPage, "cold").body).toBe(GREEN);
    expect(pageSection(settledPage, "cold").beliefId).toBe(coldPageBefore.beliefId);
  });

  test("negative: coalescing a pending refresh range never reverts to an older selection", async () => {
    const { engine, signer, scopeId, clock } = setup();
    await seed(engine, signer, scopeId, "routes.ordinary", BLUE, "coalesce-blue");
    const cold = await seed(engine, signer, scopeId, "routes.cold", GREEN, "coalesce-green");
    engine.defineQuestion(definition(scopeId, SLUG), signer);
    const initial = openRefreshOrders(engine, scopeId, SLUG);
    expect(initial).toHaveLength(1);
    const orderId = initial[0]!.id;
    const initialRevision = Number(initial[0]!.operation["revision"]);

    clock.value = T0 + 10;
    const teal = await supersede(engine, signer, scopeId, "routes.ordinary", TEAL, "coalesce-teal", clock.value);
    const tealAudit = latestAssertAudit(engine, scopeId, teal.belief.id);
    const afterTeal = refreshOrders(engine, scopeId, SLUG);
    expect(afterTeal).toHaveLength(1);
    expect(afterTeal[0]).toMatchObject({
      id: orderId,
      status: "open",
      operation: { target: SLUG, revision: tealAudit.seq },
      inputRevision: String(tealAudit.seq),
    });
    expect(tealAudit.seq).toBeGreaterThan(initialRevision);

    clock.value = T0 + 20;
    const amber = await supersede(engine, signer, scopeId, "routes.ordinary", AMBER, "coalesce-amber", clock.value);
    const amberAudit = latestAssertAudit(engine, scopeId, amber.belief.id);
    const afterAmber = refreshOrders(engine, scopeId, SLUG);
    expect(afterAmber).toHaveLength(1);
    expect(afterAmber[0]).toMatchObject({
      id: orderId,
      status: "open",
      operation: { target: SLUG, revision: amberAudit.seq },
      inputRevision: String(amberAudit.seq),
    });
    expect(amberAudit.seq).toBeGreaterThan(tealAudit.seq);

    const drained = await engine.drainLearningIntents(scopeId, 10, signer);
    expect(drained.failed).toEqual([]);
    expect(drained.processed).toBe(1);
    expect(drained.completed).toEqual([orderId]);
    expect(drained.refreshed).toContainEqual({ slug: SLUG, outcome: "updated" });

    const view = engine.readQuestion(scopeId, SLUG);
    expect(sectionOf(view, "ordinary")).toMatchObject({
      status: "active",
      text: AMBER,
      supportIds: [amber.belief.id],
    });
    expect(sectionOf(view, "ordinary").supportIds).not.toContain(teal.belief.id);
    expect(sectionOf(view, "cold")).toMatchObject({
      status: "active",
      text: GREEN,
      supportIds: [cold.belief.id],
    });
    const page = loadKnowledgePage(engine, scopeId, SLUG);
    expect(pageSection(page, "ordinary").body).toBe(AMBER);
    expect(pageSection(page, "cold").body).toBe(GREEN);
    expect(page.sections.map((section) => section.body)).not.toContain(TEAL);
  });

  test("matched control: no eligible support manufactures no refresh and repeated definition is a no-op", async () => {
    const { engine, signer, scopeId } = setup();
    const def = definition(scopeId, "empty-routes");
    const first = engine.defineQuestion(def, signer);
    expect(refreshOrders(engine, scopeId, "empty-routes")).toHaveLength(0);
    const auditsBeforeReplay = engine.listAuditEntries(scopeId).length;
    const replay = engine.defineQuestion(def, signer);
    expect(replay.revision).toBe(first.revision);
    expect(engine.listAuditEntries(scopeId).length).toBe(auditsBeforeReplay);
    expect(refreshOrders(engine, scopeId, "empty-routes")).toHaveLength(0);

    const drained = await engine.drainLearningIntents(scopeId, 10, signer);
    expect(drained.failed).toEqual([]);
    expect(drained.processed).toBe(0);
    expect(drained.completed).toEqual([]);
  });
});
