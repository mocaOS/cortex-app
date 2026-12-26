/**
 * Wave 60 §7 — living-brief and compiled-skill invalidation controls.
 *
 * Pinned here:
 *  1. Retracting one source invalidates only the dependent section/rule; the
 *     untouched independent sibling stays readable and byte-identical.
 *  2. Duplicate change events deduplicate to one work order per
 *     `(scopeId, artifactId, targetSectionId, sourceRevisionDigest)`.
 *  3. A paused worker or failed refresh withholds stale sections with a typed
 *     reason and never serves stale text, while keeping independent sections.
 *  4. Erasure arriving mid-refresh discards the in-flight stale delta cleanly
 *     and cancels its order as `cancelled_by_erasure`.
 *  5. The read path succeeds with zero model/worker dependency.
 */

import { describe, expect, test } from "bun:test";

import { generateKeypair } from "../src/crypto.ts";
import { CortexEngine } from "../src/engine.ts";
import type { KnowledgePage, KnowledgePageSection } from "../src/knowledge-pages.ts";
import {
  applyRefreshedSectionDelta,
  briefSectionContentDigest,
  briefSectionTargetId,
  enqueueDeltaRefreshOrders,
  planBriefInvalidationOnChange,
  readLivingBriefSafe,
  updateDeltaRefreshOrderState,
  type RefreshedSectionDelta,
} from "../src/p60-brief-refresh.ts";
import { compileSkillFromGraph, type CompiledSkillArtifact } from "../src/skill-compiler.ts";

const NOW = 1_700_000_000_000;
const REV1 = "rev:commit:1";
const REV2 = "rev:commit:2";

interface Fixture {
  engine: CortexEngine;
  scopeId: string;
  evArch: string;
  evPrice: string;
  bArch: string;
  bPrice: string;
  page: KnowledgePage;
  skill: CompiledSkillArtifact;
}

async function setupFixture(): Promise<Fixture> {
  const engine = new CortexEngine({ now: () => NOW });
  const human = generateKeypair("human:p60-briefs", "human");
  const agent = generateKeypair(
    "agent:p60-briefs-1",
    "agent",
    "machine-p60",
    human.principalId,
  );
  engine.registerPrincipal(human);
  engine.registerPrincipal(agent);
  const scope = engine.createScope({ name: "p60 brief refresh", kind: "private" }, human);

  const evArch = await engine.recordEvidence(
    {
      scopeId: scope.id,
      content: "The engine writes through a single write gateway.",
      sourceUri: "https://docs.example.com/architecture",
    },
    agent,
  );
  const evPrice = await engine.recordEvidence(
    {
      scopeId: scope.id,
      content: "A seat costs $20 per month.",
      sourceUri: "https://docs.example.com/pricing",
    },
    agent,
  );
  const bArch = await engine.assertBelief(
    {
      scopeId: scope.id,
      kind: "fact",
      claimKey: "architecture.gateway",
      content: "The engine writes through a single write gateway.",
      derivedFrom: [evArch.id],
      quotes: ["single write gateway"],
    },
    agent,
  );
  const bPrice = await engine.assertBelief(
    {
      scopeId: scope.id,
      kind: "fact",
      claimKey: "pricing.seat",
      content: "A seat costs $20 per month.",
      derivedFrom: [evPrice.id],
      quotes: ["$20 per month"],
    },
    agent,
  );
  const skill = compileSkillFromGraph(engine, scope.id, {
    name: "Billing Brief Skill",
    description: "Compiled billing knowledge with grounded verbatim provenance.",
    category: "features",
    compiledAt: NOW,
  });
  const page: KnowledgePage = {
    pageId: "pg_p60_billing_brief",
    scopeId: scope.id,
    slug: "billing-brief",
    title: "Billing Brief",
    version: 3,
    updatedAt: NOW,
    sections: [
      {
        sectionKey: "architecture",
        heading: "Architecture",
        body: "The engine writes through one gateway.",
        derivedFromIds: [evArch.id],
        quotes: [{ evidenceId: evArch.id, quote: "single write gateway" }],
        beliefId: bArch.id,
        order: 0,
        proofCount: { distinctEvidenceRoots: 1, distinctPrincipals: 1, distinctSources: 1 },
      },
      {
        sectionKey: "pricing",
        heading: "Pricing",
        body: "A seat costs $20 per month.",
        derivedFromIds: [evPrice.id],
        quotes: [{ evidenceId: evPrice.id, quote: "$20 per month" }],
        beliefId: bPrice.id,
        order: 1,
        proofCount: { distinctEvidenceRoots: 1, distinctPrincipals: 1, distinctSources: 1 },
      },
    ],
  };
  return {
    engine,
    scopeId: scope.id,
    evArch: evArch.id,
    evPrice: evPrice.id,
    bArch: bArch.id,
    bPrice: bPrice.id,
    page,
    skill,
  };
}

function sectionOf(page: KnowledgePage, sectionKey: string): KnowledgePageSection {
  const section = page.sections.find((entry) => entry.sectionKey === sectionKey);
  if (!section) throw new Error(`section '${sectionKey}' missing`);
  return section;
}

describe("p60 living briefs and compiled-skill invalidation", () => {
  test("retracting one source invalidates only its dependent section; sibling stays byte-identical", async () => {
    const fx = await setupFixture();
    const originalArch = sectionOf(fx.page, "architecture");
    const originalPrice = sectionOf(fx.page, "pricing");
    const originalSkillJson = JSON.stringify(fx.skill);
    const originalPageJson = JSON.stringify(fx.page);

    const plan = planBriefInvalidationOnChange({
      scopeId: fx.scopeId,
      changeKind: "retracted",
      changedIds: [fx.evArch],
      sourceRevisionDigest: REV1,
      pages: [fx.page],
      skills: [fx.skill],
    });

    // Inputs are immutable snapshots.
    expect(JSON.stringify(fx.page)).toBe(originalPageJson);
    expect(JSON.stringify(fx.skill)).toBe(originalSkillJson);

    expect(plan.hasChanges).toBe(true);
    expect(plan.affectedSections).toHaveLength(1);
    expect(plan.affectedSections[0]?.sectionKey).toBe("architecture");
    expect(plan.affectedSections[0]?.targetSectionId).toBe(
      briefSectionTargetId(fx.page.slug, "architecture"),
    );
    expect(plan.affectedSections[0]?.affectedIds).toEqual([fx.evArch]);
    expect(plan.affectedSections[0]?.staleReason).toBe("retracted_source");

    expect(plan.affectedSkills).toHaveLength(1);
    expect(plan.affectedSkills[0]?.skillSlug).toBe(fx.skill.slug);
    expect(plan.affectedSkills[0]?.affectedRuleBeliefIds).toEqual([fx.bArch]);
    expect(plan.affectedSkills[0]?.affectedRuleBeliefIds).not.toContain(fx.bPrice);
    expect(plan.affectedSkills[0]?.staleReason).toBe("retracted_source");

    // Untouched independent section is preserved byte-for-byte in the plan.
    const plannedPage = plan.pages[0];
    expect(plannedPage).toBeDefined();
    const plannedArch = plannedPage?.sections.find((s) => s.sectionKey === "architecture");
    const plannedPrice = plannedPage?.sections.find((s) => s.sectionKey === "pricing");
    expect(plannedArch?.status).toBe("stale");
    expect(plannedArch?.staleReason).toBe("retracted_source");
    expect(plannedPrice?.status).toBeUndefined();
    expect(JSON.stringify(plannedPrice)).toBe(JSON.stringify(originalPrice));
    expect(briefSectionContentDigest(plannedPrice as KnowledgePageSection)).toBe(
      briefSectionContentDigest(originalPrice),
    );
    expect(plannedArch?.body).toBe(originalArch.body);
    expect(
      plan.preservedSections.find((entry) => entry.sectionKey === "pricing")?.status,
    ).toBe("fresh");
    expect(plan.preservedSections.some((entry) => entry.sectionKey === "architecture")).toBe(false);

    // Compiled skill marks only the dependent rule stale; markdown stays intact
    // until a worker actually rebuilds it.
    const plannedSkill = plan.skills[0];
    expect(plannedSkill?.freshness).toBe("stale");
    expect(plannedSkill?.staleRuleBeliefIds).toEqual([fx.bArch]);
    expect(plannedSkill?.markdown).toBe(fx.skill.markdown);
    const plannedPricingRule = plannedSkill?.rules.find((rule) => rule.beliefId === fx.bPrice);
    const originalPricingRule = fx.skill.rules.find((rule) => rule.beliefId === fx.bPrice);
    expect(JSON.stringify(plannedPricingRule)).toBe(JSON.stringify(originalPricingRule));
    expect(plannedSkill?.rules.find((rule) => rule.beliefId === fx.bArch)?.status).toBe("stale");

    // Enqueue + paused read: stale dependent section is withheld, sibling stays
    // readable and byte-identical.
    const enqueued = enqueueDeltaRefreshOrders({
      scopeId: fx.scopeId,
      sourceRevisionDigest: REV1,
      plan,
      now: NOW,
    });
    expect(enqueued.enqueued).toHaveLength(2);

    const read = readLivingBriefSafe({
      scopeId: fx.scopeId,
      pages: plan.pages,
      skills: plan.skills,
      orders: enqueued.orders,
      repairPaused: true,
    });
    const safePage = read.pages[0];
    expect(safePage?.status).toBe("partial");
    expect(safePage?.withheldSectionKeys).toEqual(["architecture"]);
    expect(safePage?.sections.map((section) => section.sectionKey)).toEqual(["pricing"]);
    expect(JSON.stringify(safePage?.sections[0])).toBe(JSON.stringify(originalPrice));
    expect(JSON.stringify(safePage?.sections)).not.toContain(originalArch.body);
    expect(read.withheldSections).toHaveLength(1);
    expect(read.withheldSections[0]?.reason).toBe("retracted_source");
    expect(read.withheldSections[0]?.orderState).toBe("pending");
    expect(read.preservedIndependentSectionIds).toContain(
      briefSectionTargetId(fx.page.slug, "pricing"),
    );

    const safeSkill = read.skills[0];
    expect(safeSkill?.freshness).toBe("partial");
    expect(safeSkill?.withheldRuleBeliefIds).toEqual([fx.bArch]);
    expect(safeSkill?.rules.map((rule) => rule.beliefId)).toEqual([fx.bPrice]);
    expect(JSON.stringify(safeSkill?.rules[0])).toBe(JSON.stringify(originalPricingRule));
    expect(safeSkill?.markdown).toBeNull();
    expect(read.withheldSkillRules).toHaveLength(1);
    expect(read.withheldSkillRules[0]?.reason).toBe("retracted_source");
    expect(read.withheldSkillRules[0]?.beliefId).toBe(fx.bArch);
  });

  test("duplicate change events deduplicate to one work order", async () => {
    const fx = await setupFixture();
    const planA = planBriefInvalidationOnChange({
      scopeId: fx.scopeId,
      changeKind: "changed",
      changedIds: [fx.evArch],
      sourceRevisionDigest: REV1,
      pages: [fx.page],
      skills: [fx.skill],
    });
    const planB = planBriefInvalidationOnChange({
      scopeId: fx.scopeId,
      changeKind: "changed",
      changedIds: [fx.evArch],
      sourceRevisionDigest: REV1,
      pages: [fx.page],
      skills: [fx.skill],
    });

    const first = enqueueDeltaRefreshOrders({
      scopeId: fx.scopeId,
      sourceRevisionDigest: REV1,
      plan: planA,
      now: NOW,
    });
    expect(first.enqueued).toHaveLength(2);
    expect(first.orders).toHaveLength(2);
    expect(first.orders.every((order) => order.state === "pending")).toBe(true);

    const second = enqueueDeltaRefreshOrders({
      scopeId: fx.scopeId,
      sourceRevisionDigest: REV1,
      plan: planB,
      existingOrders: first.orders,
      now: NOW + 50,
    });
    expect(second.enqueued).toHaveLength(0);
    expect(second.requeued).toHaveLength(0);
    expect(second.orders).toHaveLength(2);
    expect(second.deduplicated).toHaveLength(2);
    expect(second.deduplicated.every((entry) => entry.reason === "duplicate_pending")).toBe(true);
    expect(second.orders.map((order) => order.orderId)).toEqual(
      first.orders.map((order) => order.orderId),
    );
    expect(second.orders.map((order) => order.dedupKey)).toEqual(
      first.orders.map((order) => order.dedupKey),
    );

    // A rapid edit at a new revision digest is a genuinely new work order,
    // while an exact duplicate target inside one call still collapses.
    const third = enqueueDeltaRefreshOrders({
      scopeId: fx.scopeId,
      sourceRevisionDigest: REV2,
      targets: [
        {
          artifactId: fx.page.pageId,
          artifactKind: "knowledge_page",
          artifactSlug: fx.page.slug,
          targetSectionId: briefSectionTargetId(fx.page.slug, "architecture"),
          staleReason: "stale_pending_refresh",
          affectedIds: [fx.evArch],
        },
        {
          artifactId: fx.page.pageId,
          artifactKind: "knowledge_page",
          artifactSlug: fx.page.slug,
          targetSectionId: briefSectionTargetId(fx.page.slug, "architecture"),
          staleReason: "stale_pending_refresh",
          affectedIds: [fx.evArch],
        },
      ],
      existingOrders: second.orders,
      now: NOW + 100,
    });
    expect(third.enqueued).toHaveLength(1);
    expect(third.deduplicated).toHaveLength(1);
    expect(third.orders).toHaveLength(3);

    // Retrying a failed order reuses its id/state slot instead of duplicating.
    const archOrder = first.orders.find(
      (order) => order.targetSectionId === briefSectionTargetId(fx.page.slug, "architecture"),
    );
    expect(archOrder).toBeDefined();
    const failedOrders = updateDeltaRefreshOrderState(second.orders, archOrder!.orderId, "failed", {
      now: NOW + 150,
      failure: "worker_timeout",
    });
    const retried = enqueueDeltaRefreshOrders({
      scopeId: fx.scopeId,
      sourceRevisionDigest: REV1,
      plan: planA,
      existingOrders: failedOrders,
      retryFailed: true,
      now: NOW + 200,
    });
    expect(retried.enqueued).toHaveLength(0);
    expect(retried.requeued).toHaveLength(1);
    expect(retried.requeued[0]?.orderId).toBe(archOrder!.orderId);
    expect(retried.requeued[0]?.state).toBe("pending");
    expect(retried.orders).toHaveLength(2);
  });

  test("paused worker and failed refresh withhold stale sections and never serve stale text", async () => {
    const fx = await setupFixture();
    const originalArch = sectionOf(fx.page, "architecture");
    const originalPrice = sectionOf(fx.page, "pricing");
    const plan = planBriefInvalidationOnChange({
      scopeId: fx.scopeId,
      changeKind: "changed",
      changedIds: [fx.evArch],
      sourceRevisionDigest: REV1,
      pages: [fx.page],
      skills: [fx.skill],
    });
    const enqueued = enqueueDeltaRefreshOrders({
      scopeId: fx.scopeId,
      sourceRevisionDigest: REV1,
      plan,
      now: NOW,
    });
    const archOrder = enqueued.orders.find(
      (order) => order.targetSectionId === briefSectionTargetId(fx.page.slug, "architecture"),
    );
    expect(archOrder).toBeDefined();

    // Paused with pending order: stale section withheld, fresh sibling served.
    const pausedRead = readLivingBriefSafe({
      scopeId: fx.scopeId,
      pages: plan.pages,
      skills: plan.skills,
      orders: enqueued.orders,
      repairPaused: true,
    });
    expect(pausedRead.repairPaused).toBe(true);
    expect(pausedRead.pages[0]?.sections.map((s) => s.sectionKey)).toEqual(["pricing"]);
    expect(JSON.stringify(pausedRead.pages[0]?.sections[0])).toBe(JSON.stringify(originalPrice));
    expect(JSON.stringify(pausedRead.pages[0])).not.toContain(originalArch.body);
    expect(pausedRead.withheldSections[0]?.reason).toBe("stale_pending_refresh");
    expect(pausedRead.withheldSections[0]?.orderState).toBe("pending");

    // In-flight then failed refresh: still withheld, failed refresh surfaced.
    const inProgress = updateDeltaRefreshOrderState(enqueued.orders, archOrder!.orderId, "in_progress", {
      now: NOW + 10,
    });
    const failed = updateDeltaRefreshOrderState(inProgress, archOrder!.orderId, "failed", {
      now: NOW + 20,
      failure: "llm_timeout",
    });
    const failedRead = readLivingBriefSafe({
      scopeId: fx.scopeId,
      pages: plan.pages,
      skills: plan.skills,
      orders: failed,
      repairPaused: false,
    });
    expect(failedRead.pages[0]?.status).toBe("partial");
    expect(failedRead.pages[0]?.sections.map((s) => s.sectionKey)).toEqual(["pricing"]);
    expect(JSON.stringify(failedRead.pages[0]?.sections[0])).toBe(JSON.stringify(originalPrice));
    expect(JSON.stringify(failedRead.pages[0])).not.toContain(originalArch.body);
    expect(failedRead.withheldSections[0]?.reason).toBe("stale_pending_refresh");
    expect(failedRead.withheldSections[0]?.orderState).toBe("failed");
    expect(failedRead.failedRefreshes.some((entry) => entry.orderId === archOrder!.orderId)).toBe(true);
    expect(failedRead.failedRefreshes[0]?.failure).toBe("llm_timeout");
    expect(failedRead.withheldSkillRules[0]?.reason).toBe("stale_pending_refresh");
    expect(failedRead.pendingRepair.some((entry) => entry.state === "failed")).toBe(true);

    // Paused without any orders still withholds an already-stale section.
    const pausedNoOrders = readLivingBriefSafe({
      scopeId: fx.scopeId,
      pages: plan.pages,
      skills: plan.skills,
      repairPaused: true,
    });
    expect(pausedNoOrders.pages[0]?.sections.map((s) => s.sectionKey)).toEqual(["pricing"]);
    expect(pausedNoOrders.withheldSections[0]?.reason).toBe("stale_pending_refresh");
  });

  test("erasure arriving mid-refresh discards the in-flight stale delta cleanly", async () => {
    const fx = await setupFixture();
    const originalArch = sectionOf(fx.page, "architecture");
    const originalPrice = sectionOf(fx.page, "pricing");
    const plan = planBriefInvalidationOnChange({
      scopeId: fx.scopeId,
      changeKind: "changed",
      changedIds: [fx.evArch],
      sourceRevisionDigest: REV1,
      pages: [fx.page],
      skills: [fx.skill],
    });
    const enqueued = enqueueDeltaRefreshOrders({
      scopeId: fx.scopeId,
      sourceRevisionDigest: REV1,
      plan,
      now: NOW,
    });
    const archOrder = enqueued.orders.find(
      (order) => order.targetSectionId === briefSectionTargetId(fx.page.slug, "architecture"),
    );
    expect(archOrder).toBeDefined();
    const inProgress = updateDeltaRefreshOrderState(enqueued.orders, archOrder!.orderId, "in_progress", {
      now: NOW + 10,
    });

    const staleDelta: RefreshedSectionDelta = {
      scopeId: fx.scopeId,
      pageId: fx.page.pageId,
      pageSlug: fx.page.slug,
      sectionKey: "architecture",
      heading: "Architecture",
      body: "The rebuilt answer still cites the erased source.",
      derivedFromIds: [fx.evArch],
      quotes: [{ evidenceId: fx.evArch, quote: "single write gateway" }],
      order: originalArch.order,
      baseBeliefId: originalArch.beliefId,
      baseSectionDigest: briefSectionContentDigest(originalArch),
      baseSourceRevisionDigest: REV1,
      consultedIds: [fx.evArch],
    };

    const applied = applyRefreshedSectionDelta({
      page: plan.pages[0]!,
      delta: staleDelta,
      sourceRevisionDigest: REV2,
      erasedIds: [fx.evArch],
      orders: inProgress,
      now: NOW + 20,
    });

    expect(applied.applied).toBe(false);
    expect(applied.writtenSections).toHaveLength(0);
    expect(applied.discarded).toHaveLength(1);
    expect(applied.discarded[0]?.reason).toBe("cancelled_by_erasure");
    expect(applied.discarded[0]?.erasedIds).toEqual([fx.evArch]);
    expect(applied.discardedReason).toBe("cancelled_by_erasure");
    expect(applied.cancelledOrderIds).toContain(archOrder!.orderId);
    expect(applied.completedOrderIds).toHaveLength(0);
    expect(applied.untouchedByteIdentical).toBe(true);

    // No stale delta bytes were written; sibling preserved byte-for-byte.
    const resultArch = applied.page.sections.find((s) => s.sectionKey === "architecture");
    const resultPrice = applied.page.sections.find((s) => s.sectionKey === "pricing");
    expect(resultArch?.body).toBe(originalArch.body);
    expect(resultArch?.heading).toBe(originalArch.heading);
    expect(resultArch?.beliefId).toBe(originalArch.beliefId);
    expect(resultArch?.status).toBe("stale");
    expect(resultArch?.staleReason).toBe("retracted_source");
    expect(JSON.stringify(resultPrice)).toBe(JSON.stringify(originalPrice));
    expect(JSON.stringify(applied.page)).not.toContain(staleDelta.body);

    const cancelledOrder = applied.orders.find((order) => order.orderId === archOrder!.orderId);
    expect(cancelledOrder?.state).toBe("cancelled_by_erasure");
    expect(cancelledOrder?.erasureIds).toEqual([fx.evArch]);

    // Safe read after the discarded refresh withholds the erased section.
    const read = readLivingBriefSafe({
      scopeId: fx.scopeId,
      pages: [applied.page],
      skills: plan.skills,
      orders: applied.orders,
      repairPaused: true,
    });
    expect(read.pages[0]?.sections.map((s) => s.sectionKey)).toEqual(["pricing"]);
    expect(JSON.stringify(read.pages[0]?.sections[0])).toBe(JSON.stringify(originalPrice));
    expect(JSON.stringify(read.pages[0])).not.toContain(originalArch.body);
    expect(read.withheldSections[0]?.reason).toBe("retracted_source");
    expect(read.withheldSections[0]?.orderState).toBe("cancelled_by_erasure");
  });

  test("successful refreshed delta replaces only the named section and completes its order", async () => {
    const fx = await setupFixture();
    const originalArch = sectionOf(fx.page, "architecture");
    const originalPrice = sectionOf(fx.page, "pricing");
    const plan = planBriefInvalidationOnChange({
      scopeId: fx.scopeId,
      changeKind: "changed",
      changedIds: [fx.evArch],
      sourceRevisionDigest: REV1,
      pages: [fx.page],
      skills: [fx.skill],
    });
    const enqueued = enqueueDeltaRefreshOrders({
      scopeId: fx.scopeId,
      sourceRevisionDigest: REV1,
      plan,
      now: NOW,
    });
    const archOrder = enqueued.orders.find(
      (order) => order.targetSectionId === briefSectionTargetId(fx.page.slug, "architecture"),
    );
    const inProgress = updateDeltaRefreshOrderState(enqueued.orders, archOrder!.orderId, "in_progress", {
      now: NOW + 10,
    });

    const freshDelta: RefreshedSectionDelta = {
      scopeId: fx.scopeId,
      pageId: fx.page.pageId,
      pageSlug: fx.page.slug,
      sectionKey: "architecture",
      heading: "Architecture",
      body: "The engine writes through one gateway and one audit log.",
      derivedFromIds: ["ev_new_arch"],
      quotes: [{ evidenceId: "ev_new_arch", quote: "one audit log" }],
      order: originalArch.order,
      newBeliefId: "bl_new_arch",
      baseBeliefId: originalArch.beliefId,
      baseSectionDigest: briefSectionContentDigest(originalArch),
      baseSourceRevisionDigest: REV1,
      consultedIds: ["ev_new_arch"],
    };
    const applied = applyRefreshedSectionDelta({
      page: plan.pages[0]!,
      delta: freshDelta,
      sourceRevisionDigest: REV1,
      orders: inProgress,
      now: NOW + 20,
    });

    expect(applied.applied).toBe(true);
    expect(applied.discarded).toHaveLength(0);
    expect(applied.untouchedByteIdentical).toBe(true);
    expect(applied.untouchedSections.map((s) => s.sectionKey)).toEqual(["pricing"]);
    expect(applied.completedOrderIds).toEqual([archOrder!.orderId]);
    expect(applied.orders.find((o) => o.orderId === archOrder!.orderId)?.state).toBe("completed");

    const refreshedArch = applied.page.sections.find((s) => s.sectionKey === "architecture");
    const untouchedPrice = applied.page.sections.find((s) => s.sectionKey === "pricing");
    expect(refreshedArch?.body).toBe(freshDelta.body);
    expect(refreshedArch?.beliefId).toBe("bl_new_arch");
    expect(refreshedArch?.status).toBe("fresh");
    expect(JSON.stringify(untouchedPrice)).toBe(JSON.stringify(originalPrice));
    expect(applied.page.status).toBe("fresh");

    const read = readLivingBriefSafe({
      scopeId: fx.scopeId,
      pages: [applied.page],
      skills: plan.skills,
      orders: applied.orders,
    });
    expect(read.pages[0]?.status).toBe("fresh");
    expect(read.pages[0]?.sections).toHaveLength(2);
    expect(read.pages[0]?.sections.find((s) => s.sectionKey === "pricing")?.body).toBe(
      originalPrice.body,
    );
    expect(read.withheldSections).toHaveLength(0);
  });

  test("zero-LLM read path succeeds with no model or worker configured", async () => {
    const fx = await setupFixture();
    const read = readLivingBriefSafe({
      scopeId: fx.scopeId,
      pages: [fx.page],
      skills: [fx.skill],
      repairPaused: false,
      modelConfigured: false,
      workerAvailable: false,
    });

    expect(read.readPath).toBe("zero_llm");
    expect(read.modelCalls).toBe(0);
    expect(read.workerCalls).toBe(0);
    expect(read.wrote).toBe(false);
    expect(read.withheldSections).toHaveLength(0);
    expect(read.withheldSkillRules).toHaveLength(0);
    expect(read.pages[0]?.status).toBe("fresh");
    expect(read.pages[0]?.sections.map((s) => s.sectionKey)).toEqual(["architecture", "pricing"]);
    expect(JSON.stringify(read.pages[0]?.sections[0])).toBe(
      JSON.stringify(sectionOf(fx.page, "architecture")),
    );
    expect(JSON.stringify(read.pages[0]?.sections[1])).toBe(
      JSON.stringify(sectionOf(fx.page, "pricing")),
    );
    expect(read.skills[0]?.freshness).toBe("fresh");
    expect(read.skills[0]?.markdown).toBe(fx.skill.markdown);
    expect(read.skills[0]?.rules).toHaveLength(2);
    expect(read.preservedIndependentSectionIds).toEqual([
      briefSectionTargetId(fx.page.slug, "architecture"),
      briefSectionTargetId(fx.page.slug, "pricing"),
    ]);
  });
});
