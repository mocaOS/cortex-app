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
} from "../src/index.ts";

const T0 = Date.UTC(2026, 11, 28, 12);
const REFRESH_KIND = "learning.refresh_question";
const SLUG = "dispatch-routes";
const ORDINARY_OLD = "Ordinary parcels route through Blue depot.";
const ORDINARY_MID = "Ordinary parcels route through Amber depot.";
const ORDINARY_LATEST = "Ordinary parcels route through Violet depot.";
const COLD = "Cold parcels route through Green depot.";

const dirs: string[] = [];
const engines: CortexEngine[] = [];

afterEach(() => {
  for (const engine of engines.splice(0)) {
    try {
      engine.close();
    } catch {
      // Already closed by a test.
    }
  }
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

async function seedClaim(
  engine: CortexEngine,
  scopeId: string,
  signer: PrincipalKeypair,
  claimKey: string,
  content: string,
  sourceUri: string,
) {
  const evidence = await engine.recordEvidence({ scopeId, content, sourceUri }, signer);
  return engine.assertBelief(
    { scopeId, kind: "fact", claimKey, content, derivedFrom: [evidence.id], quotes: [content] },
    signer,
  );
}

describe("p101-19 question work change during claim", () => {
  test("successor after a concurrent revision is coalesced and drains the latest selection", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cortex-live101-intents-positive-"));
    dirs.push(dir);
    const clock = { value: T0 };
    const engine = new CortexEngine({ dbPath: join(dir, "core.sqlite"), now: () => clock.value });
    engines.push(engine);
    const human = generateKeypair("human:p101-19", "human");
    engine.registerPrincipal(human);
    const scopeId = engine.createScope({ name: "p101-19 question work", kind: "private" }, human).id;

    const cold = await seedClaim(
      engine,
      scopeId,
      human,
      "dispatch.route.cold",
      COLD,
      "https://docs.example.test/dispatch.route.cold",
    );
    await seedClaim(
      engine,
      scopeId,
      human,
      "dispatch.route.ordinary",
      ORDINARY_OLD,
      "https://docs.example.test/dispatch.route.ordinary",
    );
    const definition: QuestionDefinition = {
      scopeId,
      slug: SLUG,
      title: "Dispatch routes",
      question: "Which depots handle each parcel class?",
      sections: [
        { sectionKey: "ordinary", heading: "Ordinary", claimKeys: ["dispatch.route.ordinary"] },
        { sectionKey: "cold", heading: "Cold", claimKeys: ["dispatch.route.cold"] },
      ],
    };
    const defined = engine.defineQuestion(definition, human);
    expect(defined.revision.length).toBeGreaterThan(0);

    const afterDefineAudits = engine.listAuditEntries(scopeId);
    expect(afterDefineAudits.some((entry) => entry.entryType === "question.define")).toBe(true);
    const initialOrders = engine.listWorkOrders(scopeId, { kind: REFRESH_KIND });
    expect(initialOrders).toHaveLength(1);
    const initial = initialOrders[0]!;
    expect(initial).toMatchObject({
      scopeId,
      kind: REFRESH_KIND,
      status: "open",
      operation: { target: SLUG },
    });
    expect(initial.inputRevision).toBe(String(initial.operation["revision"]));
    // The refresh revision must bind the current audit sequence at definition time.
    const initialCreate = afterDefineAudits.find(
      (entry) => entry.entryType === "work_order.create" && entry.targetId === initial.id,
    );
    expect(initialCreate).toBeDefined();
    const precedingAudit = afterDefineAudits.find((entry) => entry.seq === initialCreate!.seq - 1);
    expect(precedingAudit).toBeDefined();
    expect(initial.operation["revision"]).toBe(precedingAudit!.seq);

    // Repeating the identical definition must not manufacture a duplicate job.
    const replayedDefinition = engine.defineQuestion(definition, human);
    expect(replayedDefinition.revision).toBe(defined.revision);
    expect(engine.listWorkOrders(scopeId, { kind: REFRESH_KIND }).map((order) => order.id)).toEqual([
      initial.id,
    ]);

    // A worker claims revision 0's refresh and has not yet published it.
    const claimedInitial = engine.claimWorkOrder(initial.id, human, 60_000);
    expect(claimedInitial).toMatchObject({ status: "claimed", generation: 1, attempt: 1 });
    expect(claimedInitial.operation).toEqual(initial.operation);

    // Concurrent revision while the refresh is in flight: a distinct successor
    // is scheduled without rewriting the claimed order.
    clock.value += 100;
    const midEvidence = await engine.recordEvidence(
      {
        scopeId,
        content: ORDINARY_MID,
        sourceUri: "https://docs.example.test/dispatch.route.ordinary.mid",
      },
      human,
    );
    const mid = await engine.assertBelief(
      {
        scopeId,
        operation: "supersede",
        validAt: clock.value,
        kind: "fact",
        claimKey: "dispatch.route.ordinary",
        content: ORDINARY_MID,
        derivedFrom: [midEvidence.id],
        quotes: [ORDINARY_MID],
      },
      human,
    );
    const midAudit = engine
      .listAuditEntries(scopeId)
      .filter((entry) => entry.entryType === "belief.assert" && entry.targetId === mid.id)
      .at(-1);
    expect(midAudit).toBeDefined();
    const afterMidChange = engine.listWorkOrders(scopeId, { kind: REFRESH_KIND });
    expect(afterMidChange).toHaveLength(2);
    const successor = afterMidChange.find((order) => order.id !== initial.id);
    expect(successor).toBeDefined();
    expect(successor).toMatchObject({
      status: "open",
      operation: { target: SLUG, revision: midAudit!.seq },
      inputRevision: String(midAudit!.seq),
    });
    expect(successor!.id).not.toBe(initial.id);
    expect(successor!.operation["revision"]).toBeGreaterThan(initial.operation["revision"] as number);
    expect(engine.getWorkOrder(initial.id)).toMatchObject({
      status: "claimed",
      generation: 1,
      operation: initial.operation,
    });

    // New work while the successor is still open coalesces the successor in place
    // to the latest revision instead of creating a third order.
    clock.value += 100;
    const latestEvidence = await engine.recordEvidence(
      {
        scopeId,
        content: ORDINARY_LATEST,
        sourceUri: "https://docs.example.test/dispatch.route.ordinary.latest",
      },
      human,
    );
    const latest = await engine.assertBelief(
      {
        scopeId,
        operation: "supersede",
        validAt: clock.value,
        kind: "fact",
        claimKey: "dispatch.route.ordinary",
        content: ORDINARY_LATEST,
        derivedFrom: [latestEvidence.id],
        quotes: [ORDINARY_LATEST],
      },
      human,
    );
    const latestAudit = engine
      .listAuditEntries(scopeId)
      .filter((entry) => entry.entryType === "belief.assert" && entry.targetId === latest.id)
      .at(-1);
    expect(latestAudit).toBeDefined();
    const afterLatestChange = engine.listWorkOrders(scopeId, { kind: REFRESH_KIND });
    expect(afterLatestChange).toHaveLength(2);
    const coalesced = afterLatestChange.find((order) => order.id === successor!.id);
    expect(coalesced).toMatchObject({
      status: "open",
      operation: { target: SLUG, revision: latestAudit!.seq },
      inputRevision: String(latestAudit!.seq),
    });
    expect(
      afterLatestChange.some((order) => order.id !== initial.id && order.id !== successor!.id),
    ).toBe(false);
    expect(engine.getWorkOrder(initial.id)).toMatchObject({
      status: "claimed",
      generation: 1,
      operation: initial.operation,
    });

    // Draining processes the coalesced successor and publishes the latest revision.
    const drain = await engine.drainLearningIntents(scopeId, 10, human);
    expect(drain.failed).toEqual([]);
    expect(drain.processed).toBe(1);
    expect(drain.completed).toEqual([successor!.id]);
    expect(drain.refreshed).toEqual([{ slug: SLUG, outcome: "updated" }]);

    const view = engine.readQuestion(scopeId, SLUG);
    expect(view.sections.find((section) => section.sectionKey === "ordinary")).toMatchObject({
      status: "active",
      text: ORDINARY_LATEST,
      supportIds: [latest.id],
    });
    expect(view.sections.find((section) => section.sectionKey === "cold")).toMatchObject({
      status: "active",
      text: COLD,
      supportIds: [cold.id],
    });
    const completed = engine.getWorkOrder(successor!.id)!;
    expect(completed.status).toBe("done");
    expect(completed.generation).toBe(1);
    expect(completed.result).toMatchObject({
      kind: REFRESH_KIND,
      slug: SLUG,
      outcome: "updated",
      revision: view.revision,
    });
    expect(completed.result?.["changed"]).toContain("ordinary");

    const page = loadKnowledgePage(engine, scopeId, SLUG);
    expect(page.sections.find((section) => section.sectionKey === "ordinary")?.body).toBe(
      ORDINARY_LATEST,
    );
    expect(page.sections.find((section) => section.sectionKey === "cold")?.body).toBe(COLD);

    // The in-flight original claim keeps its snapshot, generation and fencing.
    expect(engine.getWorkOrder(initial.id)).toMatchObject({
      status: "claimed",
      generation: 1,
      operation: initial.operation,
    });

    // Identical replay and an idle drain produce no additional effect or version.
    const pageVersion = page.version;
    const auditsAfterDrain = engine.listAuditEntries(scopeId);
    const storedResult = { ...(completed.result ?? {}) };
    const replayedSubmission = engine.submitWorkOrder(
      successor!.id,
      human,
      storedResult,
      completed.generation,
    );
    expect(replayedSubmission.status).toBe("done");
    expect(replayedSubmission.result).toEqual(storedResult);
    expect(engine.listAuditEntries(scopeId)).toHaveLength(auditsAfterDrain.length);

    const idleDrain = await engine.drainLearningIntents(scopeId, 10, human);
    expect(idleDrain.failed).toEqual([]);
    expect(idleDrain.processed).toBe(0);
    expect(idleDrain.completed).toEqual([]);
    expect(engine.readQuestion(scopeId, SLUG)).toEqual(view);
    expect(loadKnowledgePage(engine, scopeId, SLUG).version).toBe(pageVersion);
    expect(engine.listWorkOrders(scopeId, { kind: REFRESH_KIND }).map((order) => order.id)).toEqual([
      initial.id,
      successor!.id,
    ]);
  });
});
