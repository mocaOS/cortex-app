import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CortexEngine,
  generateKeypair,
  loadKnowledgePage,
  type BeliefRecord,
  type EvidenceRecord,
  type PrincipalKeypair,
  type QuestionView,
  type WorkOrder,
} from "../src/index.ts";

const T0 = Date.UTC(2026, 11, 28, 12);
const ORDINARY = "Ordinary parcels route through Blue depot.";
const COLD_BASE = "Cold parcels route through Green depot.";
const COLD_EXCEPTION = "Cold exception parcels route through Amber depot.";
const CONTACT = "Dispatch desk answers on extension 4100.";
const BILLING = "Invoices are issued on the first business day of each month.";

const dirs: string[] = [];
const engines: CortexEngine[] = [];

afterEach(() => {
  for (const engine of engines.splice(0)) {
    try {
      engine.close();
    } catch {
      // Already closed by the test.
    }
  }
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function openEngine(label: string): CortexEngine {
  const dir = mkdtempSync(join(tmpdir(), `cortex-live101-${label}-`));
  dirs.push(dir);
  const engine = new CortexEngine({ dbPath: join(dir, "cortex.db"), now: () => T0 });
  engines.push(engine);
  return engine;
}

type SeededClaim = { evidence: EvidenceRecord; belief: BeliefRecord };

async function seedClaim(
  engine: CortexEngine,
  scopeId: string,
  signer: PrincipalKeypair,
  claimKey: string,
  content: string,
  tag: string,
): Promise<SeededClaim> {
  const evidence = await engine.recordEvidence(
    {
      scopeId,
      content,
      sourceUri: `cortex://live101-membership/${tag}/${claimKey}`,
    },
    signer,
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
    signer,
  );
  return { evidence, belief };
}

function sectionOf(view: QuestionView, sectionKey: string): QuestionView["sections"][number] {
  const found = view.sections.find((section) => section.sectionKey === sectionKey);
  if (!found) throw new Error(`missing section ${sectionKey}`);
  return found;
}

function refreshOrdersFor(engine: CortexEngine, scopeId: string, slug: string): WorkOrder[] {
  return engine
    .listWorkOrders(scopeId, { kind: "learning.refresh_question" })
    .filter((order) => order.operation["target"] === slug);
}

function pendingRefreshOrdersFor(engine: CortexEngine, scopeId: string, slug: string): WorkOrder[] {
  return refreshOrdersFor(engine, scopeId, slug).filter(
    (order) => order.status === "open" || order.status === "claimed",
  );
}

function latestAuditSeq(engine: CortexEngine, scopeId: string, entryType: string): number {
  const entries = engine
    .listAuditEntries(scopeId)
    .filter((entry) => entry.entryType === entryType);
  if (entries.length === 0) throw new Error(`missing audit entry ${entryType}`);
  return Math.max(...entries.map((entry) => entry.seq));
}

function totalChanges(engine: CortexEngine): number {
  const row = engine.db.prepare("SELECT total_changes() AS n").get() as { n: number | bigint };
  return Number(row.n);
}

type World = {
  scopeId: string;
  ordinary: SeededClaim;
  coldBase: SeededClaim;
  coldException: SeededClaim;
  contact: SeededClaim;
  billing: SeededClaim;
  routes: QuestionView;
  billingView: QuestionView;
};

async function seedWorld(
  engine: CortexEngine,
  human: PrincipalKeypair,
  tag: string,
): Promise<World> {
  const scopeId = engine.createScope({ name: `live101 membership ${tag}`, kind: "private" }, human).id;
  const ordinary = await seedClaim(engine, scopeId, human, "dispatch.route.ordinary", ORDINARY, tag);
  const coldBase = await seedClaim(engine, scopeId, human, "dispatch.route.cold", COLD_BASE, tag);
  const coldException = await seedClaim(
    engine,
    scopeId,
    human,
    "dispatch.route.cold.exception",
    COLD_EXCEPTION,
    tag,
  );
  const contact = await seedClaim(engine, scopeId, human, "dispatch.contact.phone", CONTACT, tag);
  const billing = await seedClaim(engine, scopeId, human, "billing.cycle", BILLING, tag);

  engine.defineQuestion(
    {
      scopeId,
      slug: "routes",
      title: "Dispatch routes",
      question: "Where do parcels route and who answers the dispatch desk?",
      sections: [
        { sectionKey: "ordinary", heading: "Ordinary", claimKeys: ["dispatch.route.ordinary"] },
        {
          sectionKey: "cold",
          heading: "Cold",
          claimKeys: ["dispatch.route.cold", "dispatch.route.cold.exception"],
        },
        { sectionKey: "contact", heading: "Contact", claimKeys: ["dispatch.contact.phone"] },
      ],
    },
    human,
  );
  const routesRevision = engine.previewQuestion(scopeId, "routes").revision;
  const routes = await engine.refreshQuestion(scopeId, "routes", routesRevision, human);
  // The definition-scheduled initial refresh intent is settled once by the
  // manual publication and leaves no pending refresh work.
  const routesOrders = refreshOrdersFor(engine, scopeId, "routes");
  expect(routesOrders).toHaveLength(1);
  expect(routesOrders[0]?.status).toBe("done");

  engine.defineQuestion(
    {
      scopeId,
      slug: "billing",
      title: "Billing",
      question: "When are invoices issued?",
      sections: [{ sectionKey: "cycle", heading: "Cycle", claimKeys: ["billing.cycle"] }],
    },
    human,
  );
  const billingRevision = engine.previewQuestion(scopeId, "billing").revision;
  const billingView = await engine.refreshQuestion(scopeId, "billing", billingRevision, human);
  const billingOrders = refreshOrdersFor(engine, scopeId, "billing");
  expect(billingOrders).toHaveLength(1);
  expect(billingOrders[0]?.status).toBe("done");

  return { scopeId, ordinary, coldBase, coldException, contact, billing, routes, billingView };
}

describe("live101 membership positive", () => {
  test("batch forget invalidates one coalesced selector per question before drain, matches single forget, preserves siblings, and schedules a successor when claimed", async () => {
    const engine = openEngine("batch");
    const human = generateKeypair("human:live101-membership", "human");
    engine.registerPrincipal(human);

    const single = await seedWorld(engine, human, "single");
    const batch = await seedWorld(engine, human, "batch");

    // Initial publication is active for every section and leaves no refresh
    // work pending for either world.
    expect(sectionOf(single.routes, "ordinary")).toMatchObject({ status: "active", text: ORDINARY });
    expect(sectionOf(single.routes, "cold").status).toBe("active");
    expect(sectionOf(single.routes, "contact")).toMatchObject({ status: "active", text: CONTACT });
    expect(pendingRefreshOrdersFor(engine, single.scopeId, "routes")).toEqual([]);
    expect(pendingRefreshOrdersFor(engine, batch.scopeId, "routes")).toEqual([]);
    expect(pendingRefreshOrdersFor(engine, batch.scopeId, "billing")).toEqual([]);

    // Single-forget control: one open intent at the forget audit revision,
    // affected section withheld without stale text, siblings untouched.
    const singleContactBefore = sectionOf(single.routes, "contact");
    const singleForget = engine.forget(
      { scopeId: single.scopeId, evidenceId: single.ordinary.evidence.id, reason: "single membership control" },
      human,
    );
    expect(singleForget.retractedEvidenceIds).toContain(single.ordinary.evidence.id);
    const singleOrders = pendingRefreshOrdersFor(engine, single.scopeId, "routes");
    expect(singleOrders).toHaveLength(1);
    const singleRevision = latestAuditSeq(engine, single.scopeId, "forget");
    expect(singleOrders[0]).toMatchObject({
      kind: "learning.refresh_question",
      status: "open",
      operation: { target: "routes", revision: singleRevision },
    });
    expect(singleOrders[0]?.inputRevision).toBe(String(singleRevision));
    const singleAfter = engine.readQuestion(single.scopeId, "routes");
    expect(sectionOf(singleAfter, "ordinary")).toMatchObject({
      status: "withheld_pending_repair",
      text: null,
    });
    expect(sectionOf(singleAfter, "contact")).toEqual(singleContactBefore);
    expect(sectionOf(singleAfter, "cold").status).toBe("active");
    expect(JSON.stringify(singleAfter)).not.toContain(ORDINARY);
    expect(engine.readQuestion(single.scopeId, "billing")).toEqual(single.billingView);
    expect(pendingRefreshOrdersFor(engine, single.scopeId, "billing")).toEqual([]);

    // Batch forget of two selected claims in one question: one coalesced open
    // intent at the last forget audit revision, not one per claim or section.
    const batchContactBefore = sectionOf(batch.routes, "contact");
    const billingPreviewBefore = engine.previewQuestion(batch.scopeId, "billing");
    const batchResult = engine.forgetEvidenceBatch(
      {
        scopeId: batch.scopeId,
        evidenceIds: [batch.ordinary.evidence.id, batch.coldBase.evidence.id],
        reason: "batch membership change",
      },
      human,
    );
    expect(batchResult.failedEvidenceIds).toEqual([]);
    expect([...batchResult.retractedEvidenceIds].sort()).toEqual(
      [batch.ordinary.evidence.id, batch.coldBase.evidence.id].sort(),
    );
    expect(batchResult.retractedBeliefIds).toContain(batch.ordinary.belief.id);
    expect(batchResult.retractedBeliefIds).toContain(batch.coldBase.belief.id);
    expect(batchResult.retractedBeliefIds).not.toContain(batch.contact.belief.id);
    expect(batchResult.retractedBeliefIds).not.toContain(batch.billing.belief.id);
    expect(engine.getBelief(batch.contact.belief.id)?.standing).toBe("accepted");
    expect(engine.getBelief(batch.coldException.belief.id)?.standing).toBe("accepted");
    expect(engine.getBelief(batch.billing.belief.id)?.standing).toBe("accepted");

    const batchOrders = pendingRefreshOrdersFor(engine, batch.scopeId, "routes");
    expect(batchOrders).toHaveLength(1);
    const batchRevision = latestAuditSeq(engine, batch.scopeId, "forget");
    expect(batchOrders[0]).toMatchObject({
      kind: "learning.refresh_question",
      status: "open",
      operation: { target: "routes", revision: batchRevision },
    });
    expect(batchOrders[0]?.inputRevision).toBe(String(batchRevision));
    const singleShape = {
      kind: singleOrders[0]?.kind,
      status: singleOrders[0]?.status,
      target: singleOrders[0]?.operation["target"],
      revisionOffset: Number(singleOrders[0]?.operation["revision"]) - singleRevision,
    };
    const batchShape = {
      kind: batchOrders[0]?.kind,
      status: batchOrders[0]?.status,
      target: batchOrders[0]?.operation["target"],
      revisionOffset: Number(batchOrders[0]?.operation["revision"]) - batchRevision,
    };
    expect(batchShape).toEqual(singleShape);

    // Before the worker runs, neither affected section serves stale text; the
    // contact sibling and the unrelated billing projection stay unchanged.
    const batchAfter = engine.readQuestion(batch.scopeId, "routes");
    expect(sectionOf(batchAfter, "ordinary")).toMatchObject({
      status: "withheld_pending_repair",
      text: null,
    });
    expect(sectionOf(batchAfter, "cold")).toMatchObject({
      status: "withheld_pending_repair",
      text: null,
    });
    expect(sectionOf(batchAfter, "contact")).toEqual(batchContactBefore);
    const serializedBatchAfter = JSON.stringify(batchAfter);
    expect(serializedBatchAfter).not.toContain(ORDINARY);
    expect(serializedBatchAfter).not.toContain(COLD_BASE);
    expect(serializedBatchAfter).not.toContain(COLD_EXCEPTION);
    expect([...engine.previewQuestion(batch.scopeId, "routes").changed].sort()).toEqual([
      "cold",
      "ordinary",
    ]);
    expect(engine.readQuestion(batch.scopeId, "billing")).toEqual(batch.billingView);
    expect(engine.previewQuestion(batch.scopeId, "billing")).toEqual(billingPreviewBefore);
    expect(pendingRefreshOrdersFor(engine, batch.scopeId, "billing")).toEqual([]);
    const managedPage = loadKnowledgePage(engine, batch.scopeId, "routes");
    expect(managedPage.sections.map((section) => section.sectionKey)).toEqual(["contact"]);
    expect(managedPage.sections[0]?.body).toBe(CONTACT);
    expect(JSON.stringify(managedPage)).not.toContain(ORDINARY);
    expect(JSON.stringify(managedPage)).not.toContain(COLD_BASE);
    expect(JSON.stringify(managedPage)).not.toContain(COLD_EXCEPTION);

    // Repeating the batch over already-retracted evidence is a no-op with no
    // extra work-order, audit or database writes.
    const ordersBeforeNoop = refreshOrdersFor(engine, batch.scopeId, "routes");
    const auditsBeforeNoop = JSON.stringify(engine.listAuditEntries(batch.scopeId));
    const changesBeforeNoop = totalChanges(engine);
    const noopResult = engine.forgetEvidenceBatch(
      {
        scopeId: batch.scopeId,
        evidenceIds: [batch.ordinary.evidence.id, batch.coldBase.evidence.id],
        reason: "repeat batch membership change",
      },
      human,
    );
    expect([...noopResult.failedEvidenceIds].sort()).toEqual(
      [batch.ordinary.evidence.id, batch.coldBase.evidence.id].sort(),
    );
    expect(noopResult.retractedEvidenceIds).toEqual([]);
    expect(totalChanges(engine)).toBe(changesBeforeNoop);
    expect(JSON.stringify(engine.listAuditEntries(batch.scopeId))).toBe(auditsBeforeNoop);
    expect(refreshOrdersFor(engine, batch.scopeId, "routes")).toEqual(ordersBeforeNoop);

    // A batch change while the target's pending intent is claimed creates one
    // new successor at the newer revision without mutating the claimed lease.
    const openBefore = batchOrders[0] as WorkOrder;
    const claimed = engine.claimWorkOrder(openBefore.id, human, 30_000);
    expect(claimed).toMatchObject({ status: "claimed", leaseOwner: human.principalId });
    const claimedSnapshot = engine.getWorkOrder(openBefore.id);
    expect(claimedSnapshot?.status).toBe("claimed");

    const secondResult = engine.forgetEvidenceBatch(
      {
        scopeId: batch.scopeId,
        evidenceIds: [batch.coldException.evidence.id],
        reason: "second batch membership change",
      },
      human,
    );
    expect(secondResult.failedEvidenceIds).toEqual([]);
    expect(secondResult.retractedBeliefIds).toContain(batch.coldException.belief.id);
    const secondRevision = latestAuditSeq(engine, batch.scopeId, "forget");
    const ordersAfterSecond = pendingRefreshOrdersFor(engine, batch.scopeId, "routes");
    expect(ordersAfterSecond).toHaveLength(2);
    expect(engine.getWorkOrder(openBefore.id)).toEqual(claimedSnapshot);
    const successor = ordersAfterSecond.find((order) => order.id !== openBefore.id);
    expect(successor).toBeDefined();
    expect(successor).toMatchObject({
      kind: "learning.refresh_question",
      status: "open",
      operation: { target: "routes", revision: secondRevision },
    });
    expect(successor?.inputRevision).toBe(String(secondRevision));
    expect(Number(successor?.operation["revision"])).toBeGreaterThan(
      Number(openBefore.operation["revision"]),
    );

    const afterSecond = engine.readQuestion(batch.scopeId, "routes");
    expect(sectionOf(afterSecond, "contact")).toEqual(batchContactBefore);
    expect(sectionOf(afterSecond, "ordinary")).toMatchObject({
      status: "withheld_pending_repair",
      text: null,
    });
    expect(sectionOf(afterSecond, "cold")).toMatchObject({
      status: "withheld_pending_repair",
      text: null,
    });
    const serializedAfterSecond = JSON.stringify(afterSecond);
    expect(serializedAfterSecond).not.toContain(ORDINARY);
    expect(serializedAfterSecond).not.toContain(COLD_BASE);
    expect(serializedAfterSecond).not.toContain(COLD_EXCEPTION);

    // Draining the successor converges on the same clean view while the older
    // claimed order remains untouched.
    const drained = await engine.drainLearningIntents(batch.scopeId, 10, human);
    expect(drained.completed).toContain(successor!.id);
    expect(engine.getWorkOrder(successor!.id)?.status).toBe("done");
    expect(engine.getWorkOrder(openBefore.id)).toEqual(claimedSnapshot);
    const settled = engine.readQuestion(batch.scopeId, "routes");
    expect(sectionOf(settled, "contact")).toMatchObject({ status: "active", text: CONTACT });
    expect(sectionOf(settled, "ordinary").status).not.toBe("active");
    expect(sectionOf(settled, "ordinary").text).toBeNull();
    expect(sectionOf(settled, "cold").status).not.toBe("active");
    expect(sectionOf(settled, "cold").text).toBeNull();
    expect(JSON.stringify(settled)).not.toContain(ORDINARY);
    expect(JSON.stringify(settled)).not.toContain(COLD_BASE);
    expect(JSON.stringify(settled)).not.toContain(COLD_EXCEPTION);
    expect(engine.verifyAuditChain().ok).toBe(true);
  });

  test("new member and approval changes invalidate selectors before drain and converge without stale text", async () => {
    const engine = openEngine("new-member");
    const human = generateKeypair("human:live101-member", "human");
    const approver = generateKeypair("human:live101-approver", "human");
    engine.registerPrincipal(human);
    engine.registerPrincipal(approver);
    const scopeId = engine.createScope({ name: "live101 membership new member", kind: "private" }, human).id;

    const ordinary = await seedClaim(engine, scopeId, human, "dispatch.route.ordinary", ORDINARY, "member");
    const coldBase = await seedClaim(engine, scopeId, human, "dispatch.route.cold", COLD_BASE, "member");
    engine.defineQuestion(
      {
        scopeId,
        slug: "routes",
        title: "Dispatch routes",
        question: "Where do parcels route?",
        sections: [
          { sectionKey: "ordinary", heading: "Ordinary", claimKeys: ["dispatch.route.ordinary"] },
          {
            sectionKey: "cold",
            heading: "Cold",
            claimKeys: ["dispatch.route.cold", "dispatch.route.cold.exception"],
          },
        ],
      },
      human,
    );
    const initial = await engine.refreshQuestion(
      scopeId,
      "routes",
      engine.previewQuestion(scopeId, "routes").revision,
      human,
    );
    expect(sectionOf(initial, "ordinary")).toMatchObject({ status: "active", text: ORDINARY });
    expect(sectionOf(initial, "cold")).toMatchObject({ status: "unknown", text: null });
    expect(pendingRefreshOrdersFor(engine, scopeId, "routes")).toEqual([]);

    // A new live member that completes a declared selector makes the section
    // dirty and enqueues its refresh before any worker drains it.
    const coldException = await seedClaim(
      engine,
      scopeId,
      human,
      "dispatch.route.cold.exception",
      COLD_EXCEPTION,
      "member",
    );
    const assertRevision = latestAuditSeq(engine, scopeId, "belief.assert");
    const memberOrders = pendingRefreshOrdersFor(engine, scopeId, "routes");
    expect(memberOrders).toHaveLength(1);
    expect(memberOrders[0]).toMatchObject({
      kind: "learning.refresh_question",
      status: "open",
      operation: { target: "routes", revision: assertRevision },
    });
    expect(memberOrders[0]?.inputRevision).toBe(String(assertRevision));

    const beforeMemberDrain = engine.readQuestion(scopeId, "routes");
    expect(sectionOf(beforeMemberDrain, "ordinary")).toEqual(sectionOf(initial, "ordinary"));
    const coldBeforeDrain = sectionOf(beforeMemberDrain, "cold");
    expect(coldBeforeDrain.status).toBe("withheld_pending_repair");
    expect(coldBeforeDrain.text).toBeNull();
    expect([...coldBeforeDrain.supportIds].sort()).toEqual(
      [coldBase.belief.id, coldException.belief.id].sort(),
    );
    expect(JSON.stringify(beforeMemberDrain)).not.toContain(COLD_BASE);
    expect(JSON.stringify(beforeMemberDrain)).not.toContain(COLD_EXCEPTION);
    expect(engine.previewQuestion(scopeId, "routes").changed).toEqual(["cold"]);

    const memberDrain = await engine.drainLearningIntents(scopeId, 10, human);
    expect(memberDrain.completed).toContain(memberOrders[0]!.id);
    expect(engine.getWorkOrder(memberOrders[0]!.id)?.status).toBe("done");
    const afterMemberDrain = engine.readQuestion(scopeId, "routes");
    const settledCold = sectionOf(afterMemberDrain, "cold");
    expect(settledCold.status).toBe("active");
    expect(settledCold.text).toContain(COLD_BASE);
    expect(settledCold.text).toContain(COLD_EXCEPTION);
    const settledColdText = settledCold.text ?? "";
    expect(sectionOf(afterMemberDrain, "ordinary")).toEqual(sectionOf(initial, "ordinary"));
    const memberPage = loadKnowledgePage(engine, scopeId, "routes");
    expect(memberPage.sections.find((entry) => entry.sectionKey === "cold")?.body).toBe(settledColdText);
    expect(memberPage.sections.find((entry) => entry.sectionKey === "ordinary")?.body).toBe(ORDINARY);

    // An approval change is also a selector-changing write and invalidates the
    // matching question before drain; the subsequent drain is a no-op refresh.
    const coldBelief = engine.getBelief(coldBase.belief.id);
    if (!coldBelief) throw new Error("missing cold belief");
    const approval = engine.approveBelief(coldBelief.id, coldBelief.payloadHash, approver);
    expect(approval.belief.standing).toBe("accepted");
    const approvalRevision = latestAuditSeq(engine, scopeId, "belief.approve");
    const afterApprovalOrders = refreshOrdersFor(engine, scopeId, "routes");
    expect(afterApprovalOrders).toHaveLength(3);
    const approvalIntent = afterApprovalOrders.find((order) => order.status === "open");
    expect(approvalIntent).toBeDefined();
    expect(approvalIntent).toMatchObject({
      kind: "learning.refresh_question",
      operation: { target: "routes", revision: approvalRevision },
    });
    const beforeApprovalDrain = engine.readQuestion(scopeId, "routes");
    expect(sectionOf(beforeApprovalDrain, "cold")).toMatchObject({
      status: "active",
      text: settledCold.text,
    });
    expect(sectionOf(beforeApprovalDrain, "ordinary")).toEqual(sectionOf(initial, "ordinary"));
    expect(engine.verifyAuditChain().ok).toBe(true);

    const approvalDrain = await engine.drainLearningIntents(scopeId, 10, human);
    expect(approvalDrain.completed).toContain(approvalIntent!.id);
    expect(approvalDrain.refreshed).toEqual([{ slug: "routes", outcome: "unchanged" }]);
    expect(engine.getWorkOrder(approvalIntent!.id)?.status).toBe("done");
    expect(engine.readQuestion(scopeId, "routes")).toEqual(beforeApprovalDrain);
  });
});
