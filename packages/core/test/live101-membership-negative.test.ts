/**
 * p101 membership negative consumer controls.
 *
 * Exercises the public CortexEngine question, forget and approval surfaces
 * against a real SQLite store. The negative cases use unrelated edits,
 * duplicate no-op batch forgets and in-flight refreshes to show that sibling
 * sections and unrelated selectors keep their exact bytes while the affected
 * question selector is invalidated once with the scope audit revision.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CortexEngine, generateKeypair, type PrincipalKeypair } from "../src/index.ts";

const T0 = Date.UTC(2026, 11, 28, 12);
const ORDINARY_TEXT = "Ordinary parcels route through Blue depot.";
const ORDINARY_RULE_TEXT = "Ordinary parcels also use the north dock at night.";
const COLD_TEXT = "Cold parcels route through Ice depot.";
const EXCEPTION_TEXT = "Exception parcels route through Amber depot.";
const UNRELATED_TEXT = "Depot gate closes at noon.";
const FLEET_DEPOT_TEXT = "Fleet vans park at South bay.";
const FLEET_KEEP_TEXT = "Fleet keeps its maintenance log.";
const cleanups: Array<() => void> = [];
let uriSeq = 0;

afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});

function setup(kind: "private" | "org" = "private") {
  const dir = mkdtempSync(join(tmpdir(), "cortex-live101-membership-"));
  const engine = new CortexEngine({ dbPath: join(dir, "cortex.db"), now: () => T0 });
  cleanups.push(() => {
    try {
      engine.close();
    } catch {
      /* already closed */
    }
    rmSync(dir, { recursive: true, force: true });
  });
  const human = generateKeypair("human:live101-membership", "human");
  const approver = generateKeypair("human:live101-membership-approver", "human");
  engine.registerPrincipal(human);
  engine.registerPrincipal(approver);
  const scopeId = engine.createScope({ name: "live101 membership", kind }, human).id;
  return { engine, human, approver, scopeId };
}

async function seed(
  engine: CortexEngine,
  signer: PrincipalKeypair,
  scopeId: string,
  claimKey: string,
  content: string,
) {
  const evidence = await engine.recordEvidence({
    scopeId,
    content,
    sourceUri: `https://ops.example.test/${++uriSeq}`,
  }, signer);
  const belief = await engine.assertBelief({
    scopeId,
    kind: "fact",
    claimKey,
    content,
    derivedFrom: [evidence.id],
    quotes: [content],
  }, signer);
  return { evidence, belief, content };
}

function questionDefinition(
  scopeId: string,
  slug: string,
  title: string,
  question: string,
  sections: Array<{ sectionKey: string; heading?: string; claimKeys: string[] }>,
) {
  return {
    scopeId,
    slug,
    title,
    question,
    sections: sections.map((entry) => ({
      sectionKey: entry.sectionKey,
      heading: entry.heading ?? entry.sectionKey,
      claimKeys: entry.claimKeys,
    })),
  };
}

async function publishQuestion(
  engine: CortexEngine,
  signer: PrincipalKeypair,
  scopeId: string,
  slug: string,
) {
  const preview = engine.previewQuestion(scopeId, slug);
  await engine.refreshQuestion(scopeId, slug, preview.revision, signer);
  await engine.drainLearningIntents(scopeId, 20, signer);
  return engine.readQuestion(scopeId, slug);
}

function section(view: ReturnType<CortexEngine["readQuestion"]>, key: string) {
  const found = view.sections.find((entry) => entry.sectionKey === key);
  if (!found) throw new Error(`missing section ${key}`);
  return found;
}

function managedSection(engine: CortexEngine, scopeId: string, slug: string, sectionKey: string) {
  const claimKey = `page:${slug}#${sectionKey}`;
  const rows = engine.listBeliefs(scopeId, true).filter((belief) => belief.claimKey === claimKey);
  if (rows.length !== 1) {
    throw new Error(`expected one managed section for ${slug}#${sectionKey}, got ${rows.length}`);
  }
  return rows[0]!;
}

function managedSectionBytes(
  engine: CortexEngine,
  scopeId: string,
  slug: string,
  sectionKey: string,
) {
  const belief = managedSection(engine, scopeId, slug, sectionKey);
  return {
    id: belief.id,
    claimKey: belief.claimKey,
    content: belief.content,
    contentHash: belief.contentHash,
    standing: belief.standing,
    seq: belief.seq,
    metadata: JSON.parse(JSON.stringify(belief.metadata ?? null)) as unknown,
  };
}

function evidenceBytes(engine: CortexEngine, evidenceId: string) {
  const evidence = engine.getEvidence(evidenceId);
  if (!evidence) throw new Error(`missing evidence ${evidenceId}`);
  return {
    id: evidence.id,
    content: evidence.content,
    contentHash: evidence.contentHash,
    status: evidence.status,
    seq: evidence.seq,
  };
}

function selectorRows(engine: CortexEngine, scopeId: string) {
  return engine.writeGateway.all<{
    scope_id: string;
    claim_key: string;
    slug: string;
    section_key: string;
  }>(
    `SELECT scope_id, claim_key, slug, section_key
       FROM learning_selectors
      WHERE scope_id = ?
      ORDER BY claim_key, slug, section_key`,
    [scopeId],
  );
}

interface RefreshOrderView {
  id: string;
  kind: string;
  status: string;
  target: string;
  revision: number;
  inputRevision?: string;
  leaseOwner?: string;
  leaseExpiresAt?: number;
  generation?: number;
  attempt?: number;
  createdBy: string;
  createdAt: number;
  updatedAt: number;
}

function questionOrders(
  engine: CortexEngine,
  scopeId: string,
  slug?: string,
): RefreshOrderView[] {
  return engine
    .listWorkOrders(scopeId, { kind: "learning.refresh_question" })
    .filter((order) => slug === undefined || order.operation["target"] === slug)
    .map((order) => ({
      id: order.id,
      kind: order.kind,
      status: order.status,
      target: String(order.operation["target"] ?? ""),
      revision: Number(order.operation["revision"] ?? -1),
      ...(order.inputRevision !== undefined ? { inputRevision: order.inputRevision } : {}),
      ...(order.leaseOwner !== undefined ? { leaseOwner: order.leaseOwner } : {}),
      ...(order.leaseExpiresAt !== undefined ? { leaseExpiresAt: order.leaseExpiresAt } : {}),
      ...(order.generation !== undefined ? { generation: order.generation } : {}),
      ...(order.attempt !== undefined ? { attempt: order.attempt } : {}),
      createdBy: order.createdBy,
      createdAt: order.createdAt,
      updatedAt: order.updatedAt,
    }));
}

function activeQuestionOrders(engine: CortexEngine, scopeId: string, slug?: string) {
  return questionOrders(engine, scopeId, slug).filter(
    (order) => order.status === "open" || order.status === "claimed",
  );
}

function workOrdersSnapshot(engine: CortexEngine, scopeId: string): string {
  return JSON.stringify(engine.listWorkOrders(scopeId));
}

function workOrderCreateAuditCount(engine: CortexEngine, scopeId: string): number {
  return engine.listAuditEntries(scopeId).filter((entry) => entry.entryType === "work_order.create").length;
}

function totalChanges(engine: CortexEngine): number {
  const row = engine.db.prepare("SELECT total_changes() AS n").get() as { n: number | bigint } | null;
  return Number(row?.n ?? 0);
}

describe("live 101 membership negative controls", () => {
  test("unrelated edit preserves sibling bytes, selectors and revision; selected batch forget invalidates before drain", async () => {
    const { engine, human, scopeId } = setup();
    const ordinary = await seed(engine, human, scopeId, "routes.ordinary", ORDINARY_TEXT);
    const cold = await seed(engine, human, scopeId, "routes.cold", COLD_TEXT);
    engine.defineQuestion(
      questionDefinition(scopeId, "routes", "Routes", "Where do parcels route?", [
        { sectionKey: "ordinary", heading: "Ordinary", claimKeys: ["routes.ordinary"] },
        { sectionKey: "cold", heading: "Cold", claimKeys: ["routes.cold"] },
      ]),
      human,
    );
    const published = await publishQuestion(engine, human, scopeId, "routes");
    expect(section(published, "ordinary").status).toBe("active");
    expect(section(published, "cold")).toMatchObject({ status: "active", text: COLD_TEXT });

    const previewBefore = engine.previewQuestion(scopeId, "routes");
    expect(previewBefore.changed).toEqual([]);
    const routesBefore = engine.readQuestion(scopeId, "routes");
    const coldSectionBefore = section(routesBefore, "cold");
    const siblingBytesBefore = managedSectionBytes(engine, scopeId, "routes", "cold");
    const coldEvidenceBefore = evidenceBytes(engine, cold.evidence.id);
    const selectorsBefore = selectorRows(engine, scopeId);
    const workOrdersBefore = workOrdersSnapshot(engine, scopeId);
    const workOrderAuditsBefore = workOrderCreateAuditCount(engine, scopeId);

    // Known-bad over-invalidation counterexample: editing an unselected claim
    // must not dirty the question, rewrite its sibling or emit refresh work.
    const unrelated = await seed(engine, human, scopeId, "routes.depot", UNRELATED_TEXT);
    expect(engine.previewQuestion(scopeId, "routes")).toEqual(previewBefore);
    expect(engine.readQuestion(scopeId, "routes")).toEqual(routesBefore);
    expect(section(engine.readQuestion(scopeId, "routes"), "cold")).toEqual(coldSectionBefore);
    expect(managedSectionBytes(engine, scopeId, "routes", "cold")).toEqual(siblingBytesBefore);
    expect(evidenceBytes(engine, cold.evidence.id)).toEqual(coldEvidenceBefore);
    expect(selectorRows(engine, scopeId)).toEqual(selectorsBefore);
    expect(workOrdersSnapshot(engine, scopeId)).toBe(workOrdersBefore);
    expect(workOrderCreateAuditCount(engine, scopeId)).toBe(workOrderAuditsBefore);

    // Matched control: forget the evidence solely supporting the selected
    // claim through the batch path; the question invalidates before drain,
    // the affected section is withheld and the sibling bytes stay identical.
    const result = engine.forgetEvidenceBatch(
      { scopeId, evidenceIds: [ordinary.evidence.id], reason: "ordinary route withdrawn" },
      human,
    );
    expect(result.retractedEvidenceIds).toContain(ordinary.evidence.id);
    expect(result.retractedBeliefIds).toContain(ordinary.belief.id);
    const forgetAudit = [...engine.listAuditEntries(scopeId)]
      .reverse()
      .find((entry) => entry.entryType === "forget" && result.retractedEvidenceIds.includes(entry.targetId ?? ""));
    expect(forgetAudit).toBeDefined();
    const forgetSeq = forgetAudit!.seq;

    const active = activeQuestionOrders(engine, scopeId, "routes");
    expect(active).toHaveLength(1);
    expect(active[0]).toMatchObject({
      kind: "learning.refresh_question",
      status: "open",
      target: "routes",
      revision: forgetSeq,
      inputRevision: String(forgetSeq),
    });

    const beforeDrain = engine.readQuestion(scopeId, "routes");
    expect(section(beforeDrain, "ordinary")).toMatchObject({
      status: "withheld_pending_repair",
      text: null,
    });
    expect(JSON.stringify(beforeDrain)).not.toContain(ORDINARY_TEXT);
    expect(section(beforeDrain, "cold")).toEqual(coldSectionBefore);
    expect(managedSectionBytes(engine, scopeId, "routes", "cold")).toEqual(siblingBytesBefore);
    expect(evidenceBytes(engine, cold.evidence.id)).toEqual(coldEvidenceBefore);
    expect(selectorRows(engine, scopeId)).toEqual(selectorsBefore);
    expect(engine.getBelief(unrelated.belief.id)?.standing).toBe("accepted");

    await engine.drainLearningIntents(scopeId, 20, human);
    expect(activeQuestionOrders(engine, scopeId, "routes")).toEqual([]);
    const afterDrain = engine.readQuestion(scopeId, "routes");
    expect(section(afterDrain, "ordinary").text).toBeNull();
    expect(section(afterDrain, "ordinary").status).not.toBe("active");
    expect(JSON.stringify(afterDrain)).not.toContain(ORDINARY_TEXT);
    expect(section(afterDrain, "cold")).toEqual(coldSectionBefore);
    expect(managedSectionBytes(engine, scopeId, "routes", "cold")).toEqual(siblingBytesBefore);
    expect(selectorRows(engine, scopeId)).toEqual(selectorsBefore);
  });

  async function forgetEffect(mode: "single" | "batch") {
    const fx = setup();
    const ordinary = await seed(fx.engine, fx.human, fx.scopeId, "routes.ordinary", ORDINARY_TEXT);
    const cold = await seed(fx.engine, fx.human, fx.scopeId, "routes.cold", COLD_TEXT);
    fx.engine.defineQuestion(
      questionDefinition(fx.scopeId, "routes", "Routes", "Where do parcels route?", [
        { sectionKey: "ordinary", heading: "Ordinary", claimKeys: ["routes.ordinary"] },
        { sectionKey: "cold", heading: "Cold", claimKeys: ["routes.cold"] },
      ]),
      fx.human,
    );
    await publishQuestion(fx.engine, fx.human, fx.scopeId, "routes");
    const viewBefore = fx.engine.readQuestion(fx.scopeId, "routes");
    const coldBefore = section(viewBefore, "cold");
    const siblingBefore = managedSectionBytes(fx.engine, fx.scopeId, "routes", "cold");
    const coldEvidenceBefore = evidenceBytes(fx.engine, cold.evidence.id);
    const selectorsBefore = selectorRows(fx.engine, fx.scopeId);
    const activeBefore = activeQuestionOrders(fx.engine, fx.scopeId);

    if (mode === "single") {
      fx.engine.forget(
        { scopeId: fx.scopeId, evidenceId: ordinary.evidence.id, reason: "ordinary route withdrawn" },
        fx.human,
      );
    } else {
      fx.engine.forgetEvidenceBatch(
        { scopeId: fx.scopeId, evidenceIds: [ordinary.evidence.id], reason: "ordinary route withdrawn" },
        fx.human,
      );
    }

    const forgetAudit = [...fx.engine.listAuditEntries(fx.scopeId)]
      .reverse()
      .find((entry) => entry.entryType === "forget");
    const viewAfter = fx.engine.readQuestion(fx.scopeId, "routes");
    return {
      engine: fx.engine,
      human: fx.human,
      scopeId: fx.scopeId,
      ordinary,
      cold,
      viewBefore,
      viewAfter,
      coldBefore,
      siblingBefore,
      coldEvidenceBefore,
      selectorsBefore,
      activeBefore,
      lastForgetSeq: forgetAudit?.seq ?? -1,
      activeAfter: activeQuestionOrders(fx.engine, fx.scopeId),
      siblingAfter: managedSectionBytes(fx.engine, fx.scopeId, "routes", "cold"),
      coldEvidenceAfter: evidenceBytes(fx.engine, cold.evidence.id),
      selectorsAfter: selectorRows(fx.engine, fx.scopeId),
      previewAfter: fx.engine.previewQuestion(fx.scopeId, "routes"),
    };
  }

  test("batch forget matches single forget invalidation, preserves sibling bytes and makes duplicate no-op write-free", async () => {
    const single = await forgetEffect("single");
    const batch = await forgetEffect("batch");

    for (const effect of [single, batch]) {
      expect(section(effect.viewBefore, "ordinary").status).toBe("active");
      expect(effect.activeBefore).toEqual([]);
      expect(effect.activeAfter).toHaveLength(1);
      const order = effect.activeAfter[0]!;
      expect(order).toMatchObject({
        kind: "learning.refresh_question",
        status: "open",
        target: "routes",
        revision: effect.lastForgetSeq,
        inputRevision: String(effect.lastForgetSeq),
      });
      const ordinaryAfter = section(effect.viewAfter, "ordinary");
      expect(ordinaryAfter).toMatchObject({ status: "withheld_pending_repair", text: null });
      expect(JSON.stringify(effect.viewAfter)).not.toContain(ORDINARY_TEXT);
      expect(section(effect.viewAfter, "cold")).toEqual(effect.coldBefore);
      expect(effect.siblingAfter).toEqual(effect.siblingBefore);
      expect(effect.coldEvidenceAfter).toEqual(effect.coldEvidenceBefore);
      expect(effect.selectorsAfter).toEqual(effect.selectorsBefore);
      expect(effect.previewAfter.changed).toContain("ordinary");
      expect(effect.previewAfter.changed).not.toContain("cold");
    }

    expect(section(batch.viewAfter, "ordinary")).toEqual(section(single.viewAfter, "ordinary"));
    const normalizeCold = (effect: typeof single) => {
      const coldSection = section(effect.viewAfter, "cold");
      return {
        ...coldSection,
        supportIds: coldSection.supportIds.map((id) =>
          id === effect.cold.belief.id ? "cold-claim" : id,
        ),
      };
    };
    expect(normalizeCold(batch)).toEqual(normalizeCold(single));
    expect(batch.lastForgetSeq).toBe(single.lastForgetSeq);
    expect(batch.siblingAfter.content).toBe(single.siblingAfter.content);

    // No-op duplicate batch forget: all targets already retracted, so zero
    // writes to audit, work orders, tombstones or selectors.
    const totalBefore = totalChanges(batch.engine);
    const auditCountBefore = batch.engine.listAuditEntries(batch.scopeId).length;
    const orderCountBefore = batch.engine.listWorkOrders(batch.scopeId).length;
    const tombstoneCountBefore = batch.engine.writeGateway.listTombstones(batch.scopeId).length;
    const selectorsBefore = selectorRows(batch.engine, batch.scopeId);
    const duplicate = batch.engine.forgetEvidenceBatch(
      { scopeId: batch.scopeId, evidenceIds: [batch.ordinary.evidence.id], reason: "ordinary route withdrawn" },
      batch.human,
    );
    expect(duplicate.failedEvidenceIds).toEqual([batch.ordinary.evidence.id]);
    expect(duplicate.retractedEvidenceIds).toEqual([]);
    expect(duplicate.retractedBeliefIds).toEqual([]);
    expect(totalChanges(batch.engine)).toBe(totalBefore);
    expect(batch.engine.listAuditEntries(batch.scopeId).length).toBe(auditCountBefore);
    expect(batch.engine.listWorkOrders(batch.scopeId).length).toBe(orderCountBefore);
    expect(batch.engine.writeGateway.listTombstones(batch.scopeId).length).toBe(tombstoneCountBefore);
    expect(selectorRows(batch.engine, batch.scopeId)).toEqual(selectorsBefore);
  });

  test("claimed refresh target gets one successor at last batch audit seq while sibling and unrelated question stay intact", async () => {
    const { engine, human, scopeId } = setup();
    const ordinary = await seed(engine, human, scopeId, "routes.ordinary", ORDINARY_TEXT);
    const ordinaryRule = await seed(engine, human, scopeId, "routes.ordinary.rule", ORDINARY_RULE_TEXT);
    const cold = await seed(engine, human, scopeId, "routes.cold", COLD_TEXT);
    await seed(engine, human, scopeId, "fleet.depot", FLEET_DEPOT_TEXT);
    await seed(engine, human, scopeId, "fleet.keep", FLEET_KEEP_TEXT);
    engine.defineQuestion(
      questionDefinition(scopeId, "routes", "Routes", "Where do parcels route?", [
        { sectionKey: "ordinary", heading: "Ordinary", claimKeys: ["routes.ordinary", "routes.ordinary.rule"] },
        { sectionKey: "cold", heading: "Cold", claimKeys: ["routes.cold"] },
      ]),
      human,
    );
    engine.defineQuestion(
      questionDefinition(scopeId, "fleet", "Fleet", "Where do fleet vans park?", [
        { sectionKey: "parking", heading: "Parking", claimKeys: ["fleet.depot"] },
        { sectionKey: "log", heading: "Log", claimKeys: ["fleet.keep"] },
      ]),
      human,
    );
    await publishQuestion(engine, human, scopeId, "routes");
    await publishQuestion(engine, human, scopeId, "fleet");

    const routesBefore = engine.readQuestion(scopeId, "routes");
    const fleetBefore = engine.readQuestion(scopeId, "fleet");
    const coldBefore = section(routesBefore, "cold");
    const coldBytesBefore = managedSectionBytes(engine, scopeId, "routes", "cold");
    const coldEvidenceBefore = evidenceBytes(engine, cold.evidence.id);
    const fleetParkingBefore = managedSectionBytes(engine, scopeId, "fleet", "parking");
    const fleetLogBefore = managedSectionBytes(engine, scopeId, "fleet", "log");
    const selectorsBefore = selectorRows(engine, scopeId);
    expect(activeQuestionOrders(engine, scopeId)).toEqual([]);

    const maxSeqBefore = Math.max(0, ...engine.listAuditEntries(scopeId).map((entry) => entry.seq));
    const prior = engine.enqueueWorkIntent(
      scopeId,
      "learning.refresh_question",
      "routes",
      maxSeqBefore + 1,
      human,
    );
    const claimed = engine.claimWorkOrder(prior.id, human, 60_000);
    expect(claimed.status).toBe("claimed");
    const claimedBefore = JSON.parse(JSON.stringify(engine.getWorkOrder(prior.id))) as unknown;

    const result = engine.forgetEvidenceBatch(
      {
        scopeId,
        evidenceIds: [ordinary.evidence.id, ordinaryRule.evidence.id],
        reason: "ordinary routes withdrawn",
      },
      human,
    );
    expect([...result.retractedEvidenceIds].sort()).toEqual(
      [ordinary.evidence.id, ordinaryRule.evidence.id].sort(),
    );
    const forgetSeqs = engine
      .listAuditEntries(scopeId)
      .filter(
        (entry) =>
          entry.entryType === "forget" && result.retractedEvidenceIds.includes(entry.targetId ?? ""),
      )
      .map((entry) => entry.seq);
    expect(forgetSeqs.length).toBeGreaterThanOrEqual(2);
    const lastForgetSeq = Math.max(...forgetSeqs);

    const openRoutes = activeQuestionOrders(engine, scopeId, "routes").filter(
      (order) => order.status === "open",
    );
    expect(openRoutes).toHaveLength(1);
    const successor = openRoutes[0]!;
    expect(successor).toMatchObject({
      kind: "learning.refresh_question",
      status: "open",
      target: "routes",
      revision: lastForgetSeq,
      inputRevision: String(lastForgetSeq),
    });
    expect(successor.revision).toBeGreaterThan(Number(claimed.operation["revision"]));
    expect(successor.id).not.toBe(prior.id);
    expect(JSON.parse(JSON.stringify(engine.getWorkOrder(prior.id)))).toEqual(claimedBefore);
    expect(activeQuestionOrders(engine, scopeId, "routes")).toHaveLength(2);
    expect(activeQuestionOrders(engine, scopeId, "fleet")).toEqual([]);

    const routesAfter = engine.readQuestion(scopeId, "routes");
    expect(section(routesAfter, "ordinary")).toMatchObject({
      status: "withheld_pending_repair",
      text: null,
    });
    expect(JSON.stringify(routesAfter)).not.toContain(ORDINARY_TEXT);
    expect(JSON.stringify(routesAfter)).not.toContain(ORDINARY_RULE_TEXT);
    expect(section(routesAfter, "cold")).toEqual(coldBefore);
    expect(managedSectionBytes(engine, scopeId, "routes", "cold")).toEqual(coldBytesBefore);
    expect(evidenceBytes(engine, cold.evidence.id)).toEqual(coldEvidenceBefore);
    expect(engine.readQuestion(scopeId, "fleet")).toEqual(fleetBefore);
    expect(managedSectionBytes(engine, scopeId, "fleet", "parking")).toEqual(fleetParkingBefore);
    expect(managedSectionBytes(engine, scopeId, "fleet", "log")).toEqual(fleetLogBefore);
    expect(selectorRows(engine, scopeId)).toEqual(selectorsBefore);
  });

  test("unrelated approval preserves sibling bytes and emits no refresh intent; selected approval invalidates", async () => {
    const { engine, human, approver, scopeId } = setup("org");
    const ordinary = await seed(engine, human, scopeId, "routes.ordinary", ORDINARY_TEXT);
    const cold = await seed(engine, human, scopeId, "routes.cold", COLD_TEXT);
    const exception = await seed(engine, human, scopeId, "routes.exception", EXCEPTION_TEXT);
    const unrelated = await seed(engine, human, scopeId, "routes.depot", UNRELATED_TEXT);
    engine.approveBelief(ordinary.belief.id, ordinary.belief.payloadHash, approver);
    engine.approveBelief(cold.belief.id, cold.belief.payloadHash, approver);
    expect(engine.getBelief(ordinary.belief.id)?.standing).toBe("accepted");
    expect(engine.getBelief(cold.belief.id)?.standing).toBe("accepted");

    engine.defineQuestion(
      questionDefinition(scopeId, "routes", "Routes", "Where do parcels route?", [
        { sectionKey: "ordinary", heading: "Ordinary", claimKeys: ["routes.ordinary"] },
        { sectionKey: "cold", heading: "Cold", claimKeys: ["routes.cold"] },
        { sectionKey: "exception", heading: "Exception", claimKeys: ["routes.exception"] },
      ]),
      human,
    );
    await publishQuestion(engine, human, scopeId, "routes");
    const previewBefore = engine.previewQuestion(scopeId, "routes");
    expect(previewBefore.changed).toEqual([]);
    const routesBefore = engine.readQuestion(scopeId, "routes");
    const coldBytesBefore = managedSectionBytes(engine, scopeId, "routes", "cold");
    const coldEvidenceBefore = evidenceBytes(engine, cold.evidence.id);
    const selectorsBefore = selectorRows(engine, scopeId);
    const activeBefore = activeQuestionOrders(engine, scopeId, "routes");
    const workOrderAuditsBefore = workOrderCreateAuditCount(engine, scopeId);
    expect(activeBefore).toEqual([]);

    // Negative: approving an unselected claim must not dirty the question,
    // rewrite its sibling section or schedule refresh work.
    engine.approveBelief(unrelated.belief.id, unrelated.belief.payloadHash, approver);
    expect(engine.getBelief(unrelated.belief.id)?.standing).toBe("accepted");
    expect(engine.previewQuestion(scopeId, "routes")).toEqual(previewBefore);
    expect(engine.readQuestion(scopeId, "routes")).toEqual(routesBefore);
    expect(managedSectionBytes(engine, scopeId, "routes", "cold")).toEqual(coldBytesBefore);
    expect(evidenceBytes(engine, cold.evidence.id)).toEqual(coldEvidenceBefore);
    expect(selectorRows(engine, scopeId)).toEqual(selectorsBefore);
    expect(activeQuestionOrders(engine, scopeId, "routes")).toEqual(activeBefore);
    expect(workOrderCreateAuditCount(engine, scopeId)).toBe(workOrderAuditsBefore);

    // Matched control: approving a selected claim invalidates the question
    // selector using the approval audit revision before any worker runs.
    engine.approveBelief(exception.belief.id, exception.belief.payloadHash, approver);
    expect(engine.getBelief(exception.belief.id)?.standing).toBe("accepted");
    const approvalAudit = [...engine.listAuditEntries(scopeId)]
      .reverse()
      .find((entry) => entry.entryType === "belief.approve" && entry.targetId === exception.belief.id);
    expect(approvalAudit).toBeDefined();
    const approvalSeq = approvalAudit!.seq;
    const previewAfter = engine.previewQuestion(scopeId, "routes");
    expect(previewAfter.changed).toContain("exception");
    expect(previewAfter.changed).not.toContain("cold");
    expect(previewAfter.revision).not.toBe(previewBefore.revision);
    expect(activeQuestionOrders(engine, scopeId, "routes")).toHaveLength(1);
    expect(activeQuestionOrders(engine, scopeId, "routes")[0]).toMatchObject({
      kind: "learning.refresh_question",
      status: "open",
      target: "routes",
      revision: approvalSeq,
      inputRevision: String(approvalSeq),
    });

    const routesAfter = engine.readQuestion(scopeId, "routes");
    expect(section(routesAfter, "cold")).toEqual(section(routesBefore, "cold"));
    expect(JSON.stringify(routesAfter)).not.toContain(EXCEPTION_TEXT);
    expect(managedSectionBytes(engine, scopeId, "routes", "cold")).toEqual(coldBytesBefore);
    expect(evidenceBytes(engine, cold.evidence.id)).toEqual(coldEvidenceBefore);
    expect(selectorRows(engine, scopeId)).toEqual(selectorsBefore);
  });
});
