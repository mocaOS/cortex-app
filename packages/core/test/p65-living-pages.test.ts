/**
 * Wave 65 — living knowledge pages and deterministic procedural cards.
 *
 * Pinned contracts:
 *  1. Stable `block:<topicHash>` block IDs and deterministic Markdown rendering
 *     with zero model calls.
 *  2. Delta refresh preserves untouched blocks byte-for-byte (same version and
 *     timestamp), including when another block changes.
 *  3. Identical refreshes are true no-ops; snapshot cutoffs exclude newer
 *     observations and `seenWatermark` advances monotonically.
 *  4. Single-flight refresh tokens and the coordinator prevent concurrent
 *     triggers from racing or duplicating work, with TTL expiry and cleanup.
 *  5. Empty pages (and pages whose only observations are unverified/filtered)
 *     render deterministic empty Markdown.
 *  6. Under paused repair, an invalidated supporting evidence/belief
 *     immediately replaces only its dependent block with a typed
 *     `withheld_pending_repair` notice referencing the invalidated revision,
 *     while independently supported blocks stay byte-identical.
 *  7. Repeated verified successful workflows compile into versioned procedural
 *     cards with cited commands/decisions; insufficient, failed, unverified or
 *     uncited workflows never compile.
 *  8. Procedural cards inherit full transitive derivation withdrawal, both
 *     from explicit derivation edges and live retracted engine evidence.
 */

import { describe, expect, test } from "bun:test";

import { generateKeypair } from "../src/crypto.ts";
import { CortexEngine } from "../src/engine.ts";
import {
  collectLivingPageObservations,
  compileDeterministicProcedure,
  isProceduralCardWithdrawn,
  livingPageBlockId,
  livingPageBlockTopicHash,
  LivingPageRefreshSingleFlight,
  normalizeLivingTopic,
  readLivingPageSafe,
  readProceduralCardSafe,
  refreshLivingPageDelta,
  WITHHELD_PENDING_REPAIR,
  type LivingPageObservation,
  type LivingPageSnapshot,
  type ProcedureWorkflowRun,
} from "../src/p65-living-pages.ts";
import { CortexError, type PrincipalKeypair } from "../src/types.ts";

const NOW = 1_700_000_000_000;
const LATER = NOW + 60_000;
const REV1 = "rev:commit:1";
const REV2 = "rev:commit:2";
const REV3 = "rev:commit:3";

const archObs: LivingPageObservation = {
  id: "bl_arch",
  topic: "architecture",
  heading: "Architecture",
  content: "The engine writes through one gateway.",
  kind: "fact",
  derivedFromIds: ["ev_arch"],
  quotes: [{ evidenceId: "ev_arch", quote: "single gateway" }],
  standing: "accepted",
  recordedAt: NOW,
  seq: 1,
};

const priceObs: LivingPageObservation = {
  id: "bl_price",
  topic: "pricing",
  heading: "Pricing",
  content: "A seat costs $20 per month.",
  kind: "fact",
  derivedFromIds: ["ev_price"],
  quotes: [{ evidenceId: "ev_price", quote: "$20 per month" }],
  standing: "corroborated",
  recordedAt: NOW,
  seq: 2,
};

function blockByTopic(page: LivingPageSnapshot, topic: string) {
  const block = page.blocks.find((entry) => entry.topic === normalizeLivingTopic(topic));
  if (!block) throw new Error(`block for topic '${topic}' missing`);
  return block;
}

function baseRefresh(overrides: Record<string, unknown> = {}) {
  return refreshLivingPageDelta({
    scopeId: "scope:p65",
    slug: "billing-living",
    title: "Billing Living Page",
    observations: [archObs, priceObs],
    sourceRevision: REV1,
    now: NOW,
    ...overrides,
  });
}

function deployRun(
  runId: string,
  seq: number,
  recordedAt: number,
  overrides: Partial<ProcedureWorkflowRun> = {},
): ProcedureWorkflowRun {
  return {
    runId,
    workflowKey: "deploy-service",
    title: "Deploy Service",
    outcome: "success",
    verified: true,
    derivedFromIds: [`ev_${runId.replace(/[^a-z0-9]+/giu, "_")}`],
    steps: [
      {
        id: "bl_step_build",
        order: 1,
        command: "bun run build",
        description: "Build the package",
        derivedFromIds: ["ev_build"],
        quotes: [{ evidenceId: "ev_build", quote: "bun run build" }],
      },
      {
        id: "bl_step_decide",
        order: 2,
        decision: "Promote to production after a green build",
        derivedFromIds: ["ev_decide"],
      },
    ],
    recordedAt,
    seq,
    ...overrides,
  };
}

function baseCompile(overrides: Record<string, unknown> = {}) {
  return compileDeterministicProcedure({
    scopeId: "scope:p65",
    workflowKey: "deploy-service",
    title: "Deploy Service",
    workflows: [
      deployRun("run:wf-1", 1, NOW),
      deployRun("run:wf-2", 2, LATER),
    ],
    sourceRevision: REV1,
    now: LATER,
    ...overrides,
  });
}

async function setupEngineFixture(): Promise<{
  engine: CortexEngine;
  scopeId: string;
  agent: PrincipalKeypair;
  human: PrincipalKeypair;
  evArch: string;
  evPrice: string;
  bArch: string;
  bPrice: string;
}> {
  const engine = new CortexEngine({ now: () => NOW });
  const human = generateKeypair("human:p65-living", "human");
  const agent = generateKeypair("agent:p65-living-1", "agent", "machine-p65", human.principalId);
  engine.registerPrincipal(human);
  engine.registerPrincipal(agent);
  const scope = engine.createScope({ name: "p65 living pages", kind: "private" }, human);
  const evArch = await engine.recordEvidence(
    {
      scopeId: scope.id,
      content: "The engine writes through a single gateway.",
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
      content: "The engine writes through a single gateway.",
      derivedFrom: [evArch.id],
      quotes: ["single gateway"],
      metadata: { livingTopic: "architecture", heading: "Architecture" },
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
      metadata: { livingTopic: "pricing", heading: "Pricing" },
    },
    agent,
  );
  return {
    engine,
    scopeId: scope.id,
    agent,
    human,
    evArch: evArch.id,
    evPrice: evPrice.id,
    bArch: bArch.id,
    bPrice: bPrice.id,
  };
}

describe("stable block IDs and deterministic page rendering", () => {
  test("block IDs are stable block:<topicHash> and invariant to case/whitespace", () => {
    const id = livingPageBlockId("Architecture");
    expect(id).toMatch(/^block:[0-9a-f]{16}$/);
    expect(livingPageBlockId("  architecture  ")).toBe(id);
    expect(livingPageBlockId("pricing")).not.toBe(id);
    expect(id).toBe(`block:${livingPageBlockTopicHash("ARCHITECTURE")}`);
    expect(normalizeLivingTopic("  Arch  ITecture ")).toBe("arch itecture");
    expect(() => livingPageBlockId("   ")).toThrow(CortexError);
  });

  test("renders deterministic Markdown, order-independent, with zero model calls", () => {
    const first = baseRefresh();
    expect(first.modelCalls).toBe(0);
    expect(first.wrote).toBe(false);
    expect(first.llm).toBe("none");
    expect(first.changed).toBe(true);
    expect(first.noOp).toBe(false);
    expect(first.version).toBe(1);
    expect(first.empty).toBe(false);

    const archBlock = blockByTopic(first.page, "architecture");
    const priceBlock = blockByTopic(first.page, "pricing");
    expect(archBlock.blockId).toBe(livingPageBlockId("architecture"));
    expect(archBlock.markdown).toContain(`<!-- ${archBlock.blockId} -->`);
    expect(archBlock.supportIds).toEqual(["bl_arch", "ev_arch"]);
    expect(archBlock.citations).toEqual([{ evidenceId: "ev_arch", quote: "single gateway" }]);
    expect(archBlock.markdown).toContain("The engine writes through one gateway.");
    expect(archBlock.markdown).toContain('single gateway');
    expect(first.markdown).toContain(archBlock.markdown);
    expect(first.markdown).toContain(priceBlock.markdown);

    const reordered = baseRefresh({ observations: [priceObs, archObs] });
    expect(reordered.markdown).toBe(first.markdown);
    expect(JSON.stringify(reordered.page.blocks)).toBe(JSON.stringify(first.page.blocks));
    expect(reordered.page.pageDigest).toBe(first.page.pageDigest);
  });

  test("only accepted/corroborated verified live observations are rendered", () => {
    const result = baseRefresh({
      observations: [
        archObs,
        { ...priceObs, verified: false },
        { ...priceObs, id: "bl_inactive", active: false },
        { ...priceObs, id: "bl_contested", standing: "contested" },
        { ...priceObs, id: "bl_empty", content: "   " },
      ],
    });
    expect(result.rejectedUnverifiedIds).toEqual(["bl_price"]);
    expect(result.rejectedInactiveIds).toEqual(["bl_inactive"]);
    expect(result.rejectedStandingIds).toEqual(["bl_contested"]);
    expect(result.rejectedEmptyIds).toEqual(["bl_empty"]);
    expect(result.page.blocks.map((block) => block.topic)).toEqual(["architecture"]);
  });
});

describe("delta refresh, byte-identical untouched blocks and no-op", () => {
  test("changing one block preserves untouched blocks byte-for-byte", () => {
    const first = baseRefresh();
    const originalArch = blockByTopic(first.page, "architecture");
    const originalPrice = blockByTopic(first.page, "pricing");
    const originalArchJson = JSON.stringify(originalArch);
    const originalPriceJson = JSON.stringify(originalPrice);
    const originalPageJson = JSON.stringify(first.page);

    const updatedPrice: LivingPageObservation = {
      ...priceObs,
      content: "A seat costs $25 per month.",
      derivedFromIds: ["ev_price", "ev_price_2"],
      quotes: [{ evidenceId: "ev_price_2", quote: "$25 per month" }],
      recordedAt: LATER,
      seq: 3,
    };
    const delta = refreshLivingPageDelta({
      scopeId: "scope:p65",
      slug: "billing-living",
      title: "Billing Living Page",
      previous: first.page,
      observations: [priceObs, archObs, updatedPrice],
      sourceRevision: REV2,
      now: LATER,
    });

    // Inputs are immutable.
    expect(JSON.stringify(first.page)).toBe(originalPageJson);

    expect(delta.changed).toBe(true);
    expect(delta.noOp).toBe(false);
    expect(delta.version).toBe(2);
    expect(delta.changedBlockIds).toEqual([livingPageBlockId("pricing")]);
    expect(delta.addedBlockIds).toEqual([]);
    expect(delta.removedBlockIds).toEqual([]);
    expect(delta.preservedBlockIds).toEqual([livingPageBlockId("architecture")]);
    expect(delta.singleFlight.acquired).toBe(true);
    expect(delta.singleFlight.refreshToken).toMatch(/^rt_[0-9a-f]{24}$/);

    const nextArch = blockByTopic(delta.page, "architecture");
    const nextPrice = blockByTopic(delta.page, "pricing");
    expect(JSON.stringify(nextArch)).toBe(originalArchJson);
    expect(nextArch.version).toBe(1);
    expect(nextArch.updatedAt).toBe(NOW);
    expect(nextPrice.version).toBe(2);
    expect(nextPrice.updatedAt).toBe(LATER);
    expect(nextPrice.markdown).toContain("$25 per month");
    expect(JSON.stringify(nextPrice)).not.toBe(originalPriceJson);
    expect(delta.markdown).toContain(originalArch.markdown);
    expect(delta.markdown).toContain(nextPrice.markdown);
    expect(delta.markdown).not.toContain(originalPrice.markdown);
  });

  test("identical delta refresh is a true no-op regardless of later clock", () => {
    const first = baseRefresh();
    const noop = baseRefresh({ previous: first.page, now: LATER + 99_000 });
    expect(noop.noOp).toBe(true);
    expect(noop.changed).toBe(false);
    expect(noop.version).toBe(1);
    expect(noop.watermarkAdvanced).toBe(false);
    expect(noop.addedBlockIds).toEqual([]);
    expect(noop.changedBlockIds).toEqual([]);
    expect(noop.removedBlockIds).toEqual([]);
    expect(noop.preservedBlockIds).toEqual(
      first.page.blocks.map((block) => block.blockId).sort(),
    );
    expect(noop.singleFlight.acquired).toBe(false);
    expect(noop.singleFlight.reason).toBe("no_op");
    expect(noop.singleFlight.refreshToken).toBeUndefined();
    expect(noop.markdown).toBe(first.markdown);
    expect(JSON.stringify(noop.page)).toBe(JSON.stringify(first.page));
    expect(noop.page).toBe(first.page);
  });

  test("snapshot cutoff excludes newer observations and seenWatermark is monotonic", () => {
    const first = baseRefresh();
    const laterObs: LivingPageObservation = {
      id: "bl_sla",
      topic: "sla",
      heading: "SLA",
      content: "Availability is 99.9% per month.",
      derivedFromIds: ["ev_sla"],
      recordedAt: LATER,
      seq: 10,
      standing: "accepted",
    };

    const atCutoff = refreshLivingPageDelta({
      scopeId: "scope:p65",
      slug: "billing-living",
      previous: first.page,
      observations: [archObs, priceObs, laterObs],
      snapshotCutoff: NOW,
      sourceRevision: REV1,
      now: LATER,
    });
    expect(atCutoff.excludedBeforeCutoff).toBe(1);
    expect(atCutoff.changed).toBe(false);
    expect(atCutoff.noOp).toBe(true);
    expect(atCutoff.version).toBe(1);
    expect(atCutoff.watermarkAdvanced).toBe(false);
    expect(atCutoff.page.snapshotCutoff).toEqual({ recordedAt: NOW });
    expect(atCutoff.seenWatermark.seq).toBe(2);
    expect(atCutoff.seenWatermark.recordedAt).toBe(NOW);
    expect(atCutoff.page.blocks.map((block) => block.blockId).sort()).toEqual(
      first.page.blocks.map((block) => block.blockId).sort(),
    );

    const pastCutoff = refreshLivingPageDelta({
      scopeId: "scope:p65",
      slug: "billing-living",
      previous: atCutoff.page,
      observations: [archObs, priceObs, laterObs],
      snapshotCutoff: LATER,
      sourceRevision: REV2,
      now: LATER,
    });
    expect(pastCutoff.excludedBeforeCutoff).toBe(0);
    expect(pastCutoff.changed).toBe(true);
    expect(pastCutoff.version).toBe(2);
    expect(pastCutoff.watermarkAdvanced).toBe(true);
    expect(pastCutoff.addedBlockIds).toEqual([livingPageBlockId("sla")]);
    expect(pastCutoff.preservedBlockIds).toEqual(
      [livingPageBlockId("architecture"), livingPageBlockId("pricing")].sort(),
    );
    expect(pastCutoff.seenWatermark.seq).toBe(10);
    expect(pastCutoff.seenWatermark.recordedAt).toBe(LATER);

    // Removing the newer observation never regresses the seen watermark.
    const regressed = refreshLivingPageDelta({
      scopeId: "scope:p65",
      slug: "billing-living",
      previous: pastCutoff.page,
      observations: [archObs],
      snapshotCutoff: LATER,
      sourceRevision: REV3,
      now: LATER + 1000,
    });
    expect(regressed.removedBlockIds).toEqual(
      [livingPageBlockId("pricing"), livingPageBlockId("sla")].sort(),
    );
    expect(regressed.seenWatermark.seq).toBe(10);
    expect(regressed.seenWatermark.recordedAt).toBe(LATER);
  });
});

describe("empty page handling", () => {
  test("empty page renders deterministic empty Markdown and no-ops on repeat", () => {
    const empty = refreshLivingPageDelta({
      scopeId: "scope:p65",
      slug: "empty-page",
      title: "Empty Page",
      observations: [],
      now: NOW,
    });
    expect(empty.empty).toBe(true);
    expect(empty.page.blocks).toEqual([]);
    expect(empty.version).toBe(1);
    expect(empty.changed).toBe(true);
    expect(empty.noOp).toBe(false);
    expect(empty.markdown).toBe("# Empty Page\n\n> `empty-page` · v1 · 0 blocks\n\n_No verified blocks yet._\n");
    expect(empty.modelCalls).toBe(0);

    const again = refreshLivingPageDelta({
      scopeId: "scope:p65",
      slug: "empty-page",
      title: "Empty Page",
      previous: empty.page,
      observations: [],
      now: LATER,
    });
    expect(again.empty).toBe(true);
    expect(again.noOp).toBe(true);
    expect(again.changed).toBe(false);
    expect(again.version).toBe(1);
    expect(again.markdown).toBe(empty.markdown);
    expect(JSON.stringify(again.page)).toBe(JSON.stringify(empty.page));

    const filtered = refreshLivingPageDelta({
      scopeId: "scope:p65",
      slug: "empty-page",
      title: "Empty Page",
      previous: empty.page,
      observations: [{ ...archObs, verified: false }],
      now: LATER,
    });
    expect(filtered.empty).toBe(true);
    expect(filtered.noOp).toBe(true);
    expect(filtered.rejectedUnverifiedIds).toEqual(["bl_arch"]);
    expect(filtered.markdown).toBe(empty.markdown);
  });

  test("validates inputs and previous page identity", () => {
    expect(() =>
      refreshLivingPageDelta({
        scopeId: "  ",
        slug: "billing-living",
        observations: [],
      }),
    ).toThrow(CortexError);
    expect(() =>
      refreshLivingPageDelta({
        scopeId: "scope:p65",
        slug: "Bad Slug",
        observations: [],
      }),
    ).toThrow(CortexError);
    const first = baseRefresh();
    expect(() =>
      refreshLivingPageDelta({
        scopeId: "scope:other",
        slug: "billing-living",
        previous: first.page,
        observations: [archObs],
      }),
    ).toThrow(CortexError);
  });
});

describe("single-flight refresh concurrency", () => {
  test("active refresh token makes duplicate triggers skip without mutation", () => {
    const first = baseRefresh();
    const token = first.singleFlight.refreshToken;
    expect(token).toBeDefined();
    // Concurrent trigger for the same snapshot payload sees the same token.
    const duplicate = baseRefresh({ activeRefreshToken: token });
    expect(duplicate.skippedInFlight).toBe(true);
    expect(duplicate.duplicateTrigger).toBe(true);
    expect(duplicate.changed).toBe(false);
    expect(duplicate.noOp).toBe(true);
    expect(duplicate.version).toBe(1);
    expect(duplicate.singleFlight.acquired).toBe(false);
    expect(duplicate.singleFlight.reason).toBe("in_flight");
    expect(duplicate.singleFlight.activeToken).toBe(token);
    expect(duplicate.markdown).toBe(first.markdown);
    expect(JSON.stringify(duplicate.page)).toBe(JSON.stringify(first.page));
    expect(duplicate.changedBlockIds).toEqual([]);
    expect(duplicate.addedBlockIds).toEqual([]);

    // A second distinct trigger while the first is in flight also skips and
    // keeps the persisted page byte-identical.
    const updatedPrice: LivingPageObservation = {
      ...priceObs,
      content: "A seat costs $30 per month.",
      recordedAt: LATER,
      seq: 3,
    };
    const concurrent = refreshLivingPageDelta({
      scopeId: "scope:p65",
      slug: "billing-living",
      previous: first.page,
      observations: [archObs, updatedPrice],
      sourceRevision: REV2,
      now: LATER,
      activeRefreshToken: token,
    });
    expect(concurrent.skippedInFlight).toBe(true);
    expect(concurrent.duplicateTrigger).toBe(false);
    expect(concurrent.changed).toBe(false);
    expect(concurrent.page).toBe(first.page);
    expect(concurrent.markdown).toBe(first.markdown);
  });

  test("coordinator executes one concurrent trigger, skips duplicates, expires TTL and reopens", async () => {
    const gate = new LivingPageRefreshSingleFlight();
    const key = "scope:p65:billing-living";
    const first = baseRefresh();
    const updatedPrice: LivingPageObservation = {
      ...priceObs,
      content: "A seat costs $40 per month.",
      recordedAt: LATER,
      seq: 3,
    };
    let release!: () => void;
    const hold = new Promise<void>((resolve) => {
      release = resolve;
    });
    let executedRefresh: ReturnType<typeof refreshLivingPageDelta> | undefined;

    const firstRun = gate.runExclusive(
      key,
      "rt_first",
      async () => {
        const result = refreshLivingPageDelta({
          scopeId: "scope:p65",
          slug: "billing-living",
          previous: first.page,
          observations: [archObs, updatedPrice],
          sourceRevision: REV2,
          now: LATER,
        });
        executedRefresh = result;
        await hold;
        return result;
      },
      { now: NOW, ttlMs: 5_000 },
    );

    // runExclusive acquires synchronously before awaiting the work body.
    expect(gate.activeToken(key, NOW)).toBe("rt_first");
    const duplicateLease = gate.acquire(key, "rt_duplicate", { now: NOW + 1 });
    expect(duplicateLease.acquired).toBe(false);
    expect(duplicateLease.activeToken).toBe("rt_first");

    const skipped = refreshLivingPageDelta({
      scopeId: "scope:p65",
      slug: "billing-living",
      previous: first.page,
      observations: [archObs, updatedPrice],
      sourceRevision: REV2,
      now: LATER,
      activeRefreshToken: duplicateLease.activeToken,
    });
    expect(skipped.skippedInFlight).toBe(true);
    expect(skipped.duplicateTrigger).toBe(false);
    expect(skipped.changed).toBe(false);
    expect(skipped.page).toBe(first.page);

    const secondRun = await gate.runExclusive(
      key,
      "rt_second",
      () => {
        throw new Error("duplicate trigger must not execute work");
      },
      { now: NOW + 2 },
    );
    expect(secondRun.executed).toBe(false);
    expect(secondRun.activeToken).toBe("rt_first");
    expect(executedRefresh).toBeDefined();
    expect(executedRefresh?.changed).toBe(true);

    release();
    const firstOutcome = await firstRun;
    expect(firstOutcome.executed).toBe(true);
    expect(firstOutcome.result?.version).toBe(2);
    expect(gate.activeToken(key, NOW + 10)).toBeUndefined();

    const after = await gate.runExclusive(
      key,
      "rt_after",
      () =>
        refreshLivingPageDelta({
          scopeId: "scope:p65",
          slug: "billing-living",
          previous: first.page,
          observations: [archObs, updatedPrice],
          sourceRevision: REV2,
          now: LATER,
        }),
      { now: NOW + 11 },
    );
    expect(after.executed).toBe(true);
    expect(after.result?.version).toBe(2);
    expect(after.result?.changedBlockIds).toEqual([livingPageBlockId("pricing")]);

    // TTL expiry uses logical time and cleans the expired lease.
    const ttlGate = new LivingPageRefreshSingleFlight();
    expect(ttlGate.acquire("k", "t1", { now: 0, ttlMs: 100 }).acquired).toBe(true);
    expect(ttlGate.activeToken("k", 50)).toBe("t1");
    expect(ttlGate.acquire("k", "t2", { now: 99 }).acquired).toBe(false);
    expect(ttlGate.acquire("k", "t2", { now: 100 }).acquired).toBe(true);
    expect(ttlGate.complete("k", "t1")).toBe(false);
    expect(ttlGate.complete("k", "t2")).toBe(true);
    expect(ttlGate.activeToken("k", 101)).toBeUndefined();
    expect(ttlGate.activeKeys(101)).toEqual([]);
  });

  test("deterministic refresh token changes with base version and cutoff", () => {
    const a = baseRefresh();
    const b = refreshLivingPageDelta({
      scopeId: "scope:p65",
      slug: "billing-living",
      previous: a.page,
      observations: [
        archObs,
        { ...priceObs, content: "A seat costs $25 per month.", recordedAt: LATER, seq: 3 },
      ],
      sourceRevision: REV2,
      now: LATER,
    });
    expect(a.singleFlight.triggerToken).toMatch(/^rt_[0-9a-f]{24}$/);
    expect(b.singleFlight.triggerToken).not.toBe(a.singleFlight.triggerToken);
    const repeat = baseRefresh();
    expect(repeat.singleFlight.triggerToken).toBe(a.singleFlight.triggerToken);
  });
});

describe("correction-aware withholding under paused repair", () => {
  test("invalidated block is replaced by withheld_pending_repair notice; independent block stays byte-identical", () => {
    const first = baseRefresh();
    const archBlock = blockByTopic(first.page, "architecture");
    const priceBlock = blockByTopic(first.page, "pricing");

    const safe = readLivingPageSafe({
      page: first.page,
      invalidations: [{ id: "ev_arch", kind: "withdrawn", revision: REV2 }],
      repairPaused: true,
    });
    expect(safe.status).toBe("partial");
    expect(safe.repairPaused).toBe(true);
    expect(safe.modelCalls).toBe(0);
    expect(safe.workerCalls).toBe(0);
    expect(safe.wrote).toBe(false);
    expect(safe.readPath).toBe("zero_llm");
    expect(safe.withheldBlockIds).toEqual([archBlock.blockId]);
    expect(safe.freshBlockIds).toEqual([priceBlock.blockId]);
    expect(safe.independentlyServedBlockIds).toEqual([priceBlock.blockId]);
    expect(safe.pendingRepairBlockIds).toEqual([archBlock.blockId]);

    const withheld = safe.blocks.find((block) => block.blockId === archBlock.blockId);
    expect(withheld?.status).toBe(WITHHELD_PENDING_REPAIR);
    if (withheld?.status !== WITHHELD_PENDING_REPAIR) throw new Error("expected withheld block");
    expect(withheld.kind).toBe(WITHHELD_PENDING_REPAIR);
    expect(withheld.reason).toBe(WITHHELD_PENDING_REPAIR);
    expect(withheld.invalidatedRevision).toBe(REV2);
    expect(withheld.affectedIds).toEqual(["ev_arch"]);
    expect(withheld.invalidationKinds).toEqual(["withdrawn"]);
    expect(withheld.repairPaused).toBe(true);
    expect(withheld.notice.type).toBe(WITHHELD_PENDING_REPAIR);
    expect(withheld.notice.invalidatedRevision).toBe(REV2);
    expect(withheld.markdown).toContain(WITHHELD_PENDING_REPAIR);
    expect(withheld.markdown).toContain(REV2);
    expect(withheld.markdown).toContain("ev_arch");
    expect(withheld.markdown).not.toContain(archObs.content);
    expect(withheld.markdown).not.toContain("single gateway");

    const safePrice = safe.blocks.find((block) => block.blockId === priceBlock.blockId);
    expect(JSON.stringify(safePrice)).toBe(JSON.stringify(priceBlock));
    expect(safe.markdown).toContain(withheld.markdown);
    expect(safe.markdown).toContain(priceBlock.markdown);
    expect(safe.markdown).not.toContain(archBlock.markdown);
    expect(safe.markdown).not.toContain(archObs.content);
    expect(safe.withheldNotices).toHaveLength(1);
    expect(safe.withheldNotices[0]?.affectedIds).toEqual(["ev_arch"]);
  });

  test("supports belief-id invalidations, superseded/tombstoned kinds and plain invalidatedIds", () => {
    const first = baseRefresh();
    const priceId = livingPageBlockId("pricing");

    const byBelief = readLivingPageSafe({
      page: first.page,
      invalidations: [{ id: "bl_arch", kind: "superseded", revision: "rev:sup:2" }],
      repairPaused: true,
    });
    expect(byBelief.status).toBe("partial");
    expect(byBelief.withheldNotices[0]?.invalidationKinds).toEqual(["superseded"]);
    expect(byBelief.withheldNotices[0]?.invalidatedRevision).toBe("rev:sup:2");

    const plain = readLivingPageSafe({
      page: first.page,
      invalidatedIds: ["ev_price"],
      invalidatedRevision: REV3,
      repairPaused: true,
    });
    expect(plain.withheldBlockIds).toEqual([priceId]);
    expect(plain.withheldNotices[0]?.invalidationKinds).toEqual(["withdrawn"]);
    expect(plain.withheldNotices[0]?.invalidatedRevision).toBe(REV3);
    expect(plain.freshBlockIds).toEqual([livingPageBlockId("architecture")]);

    const both = readLivingPageSafe({
      page: first.page,
      invalidations: [
        { id: "bl_arch", kind: "superseded", revision: "rev:sup:2" },
        { id: "ev_price", kind: "tombstoned", revision: "rev:tomb:3" },
      ],
      repairPaused: true,
    });
    expect(both.status).toBe("withheld");
    expect(both.freshBlockIds).toEqual([]);
    expect(both.withheldBlockIds).toEqual(
      [livingPageBlockId("architecture"), priceId].sort(),
    );
    expect(both.blocks.every((block) => block.status === WITHHELD_PENDING_REPAIR)).toBe(true);
  });

  test("fresh read is byte-identical and empty page stays empty", () => {
    const first = baseRefresh();
    const fresh = readLivingPageSafe({ page: first.page, repairPaused: true });
    expect(fresh.status).toBe("fresh");
    expect(fresh.markdown).toBe(first.page.markdown);
    expect(fresh.withheldBlockIds).toEqual([]);
    expect(fresh.withheldNotices).toEqual([]);
    expect(JSON.stringify(fresh.blocks)).toBe(JSON.stringify(first.page.blocks));

    const empty = refreshLivingPageDelta({
      scopeId: "scope:p65",
      slug: "empty-page",
      title: "Empty Page",
      observations: [],
      now: NOW,
    });
    const safeEmpty = readLivingPageSafe({
      page: empty.page,
      invalidatedIds: ["ev_missing"],
      repairPaused: true,
    });
    expect(safeEmpty.status).toBe("empty");
    expect(safeEmpty.blocks).toEqual([]);
    expect(safeEmpty.markdown).toBe(empty.page.markdown);
    expect(safeEmpty.withheldNotices).toEqual([]);
  });

  test("engine-backed retraction immediately withholds only the dependent block", async () => {
    const fx = await setupEngineFixture();
    const observations = collectLivingPageObservations(fx.engine, fx.scopeId);
    expect(observations.length).toBe(2);
    const refreshed = refreshLivingPageDelta({
      scopeId: fx.scopeId,
      slug: "billing-living",
      title: "Billing Living Page",
      observations,
      sourceRevision: REV1,
      now: NOW,
    });
    const archBlock = blockByTopic(refreshed.page, "architecture");
    const priceBlock = blockByTopic(refreshed.page, "pricing");
    expect(archBlock.supportIds).toContain(fx.evArch);
    expect(archBlock.supportIds).toContain(fx.bArch);
    expect(archBlock.citations).toContainEqual({
      evidenceId: fx.evArch,
      quote: "single gateway",
    });

    fx.engine.forget({ evidenceId: fx.evArch, reason: "correction" }, fx.agent);
    const safe = readLivingPageSafe({
      page: refreshed.page,
      engine: fx.engine,
      repairPaused: true,
    });
    expect(safe.status).toBe("partial");
    expect(safe.withheldBlockIds).toEqual([archBlock.blockId]);
    expect(safe.freshBlockIds).toEqual([priceBlock.blockId]);
    const withheld = safe.blocks.find((block) => block.blockId === archBlock.blockId);
    if (withheld?.status !== WITHHELD_PENDING_REPAIR) throw new Error("expected withheld block");
    expect(withheld.affectedIds).toContain(fx.evArch);
    expect(withheld.invalidatedRevision.length).toBeGreaterThan(0);
    expect(withheld.markdown).toContain(WITHHELD_PENDING_REPAIR);
    expect(withheld.markdown).not.toContain(archBlock.markdown);
    const safePrice = safe.blocks.find((block) => block.blockId === priceBlock.blockId);
    expect(JSON.stringify(safePrice)).toBe(JSON.stringify(priceBlock));
  });
});

describe("deterministic procedural skill synthesis", () => {
  test("compiles repeated verified successful workflows into versioned cards with citations", () => {
    const compiled = baseCompile();
    expect(compiled.compiled).toBe(true);
    expect(compiled.card).not.toBeNull();
    expect(compiled.modelCalls).toBe(0);
    expect(compiled.wrote).toBe(false);
    expect(compiled.version).toBe(1);
    expect(compiled.changed).toBe(true);
    expect(compiled.noOp).toBe(false);
    expect(compiled.witnessRunIds).toEqual(["run:wf-1", "run:wf-2"]);

    const card = compiled.card;
    if (card === null) throw new Error("expected card");
    expect(card.procedureId).toMatch(/^procedure:[0-9a-f]{16}$/);
    expect(card.version).toBe(1);
    expect(card.steps).toHaveLength(2);
    expect(card.steps[0]?.command).toBe("bun run build");
    expect(card.steps[0]?.occurrences).toBe(2);
    expect(card.steps[0]?.runIds).toEqual(["run:wf-1", "run:wf-2"]);
    expect(card.steps[0]?.supportIds).toContain("ev_build");
    expect(card.steps[0]?.quotes).toEqual([{ evidenceId: "ev_build", quote: "bun run build" }]);
    expect(card.steps[1]?.decision).toBe("Promote to production after a green build");
    expect(card.commands).toEqual(["bun run build"]);
    expect(card.decisions).toEqual(["Promote to production after a green build"]);
    expect(card.supportIds).toContain("ev_run_wf_1");
    expect(card.supportIds).toContain("ev_run_wf_2");
    expect(card.supportIds).toContain("bl_step_build");
    expect(card.supportIds).toContain("bl_step_decide");
    expect(card.derivation.supportIds).toEqual(card.supportIds);
    expect(card.derivation.stepIds).toEqual(card.steps.map((step) => step.stepId));
    expect(card.markdown).toContain("# Deploy Service");
    expect(card.markdown).toContain("`bun run build`");
    expect(card.markdown).toContain("Promote to production after a green build");
    expect(card.markdown).toContain("run:wf-1");
    expect(card.markdown).toContain("ev_build");

    // Deterministic across input order.
    const reordered = baseCompile({
      workflows: [deployRun("run:wf-2", 2, LATER), deployRun("run:wf-1", 1, NOW)],
    });
    expect(reordered.card?.markdown).toBe(card.markdown);
    expect(reordered.card?.contentDigest).toBe(card.contentDigest);

    // Identical recompile is a no-op preserving card bytes and version.
    const noop = baseCompile({ previous: card });
    expect(noop.noOp).toBe(true);
    expect(noop.changed).toBe(false);
    expect(noop.version).toBe(1);
    expect(noop.card).toBe(card);
    expect(noop.card?.markdown).toBe(card.markdown);
  });

  test("changing a workflow version bumps the card and keeps the old card immutable", () => {
    const compiled = baseCompile();
    const card1 = compiled.card;
    if (card1 === null) throw new Error("expected card");
    const card1Json = JSON.stringify(card1);
    const run3 = deployRun("run:wf-3", 3, LATER + 1000, {
      steps: [
        {
          id: "bl_step_build",
          order: 1,
          command: "bun run build",
          description: "Build the package",
          derivedFromIds: ["ev_build"],
        },
        {
          id: "bl_step_decide",
          order: 2,
          decision: "Promote to production after a green build",
          derivedFromIds: ["ev_decide"],
        },
        {
          id: "bl_step_smoke",
          order: 3,
          command: "bun run smoke",
          derivedFromIds: ["ev_smoke"],
        },
      ],
    });
    const card2Result = baseCompile({
      previous: card1,
      workflows: [
        deployRun("run:wf-1", 1, NOW),
        deployRun("run:wf-2", 2, LATER),
        run3,
      ],
      minStepOccurrences: 1,
      sourceRevision: REV2,
      now: LATER + 1000,
    });
    expect(card2Result.compiled).toBe(true);
    expect(card2Result.changed).toBe(true);
    expect(card2Result.noOp).toBe(false);
    expect(card2Result.version).toBe(2);
    expect(card2Result.card?.procedureId).toBe(card1.procedureId);
    expect(card2Result.card?.version).toBe(2);
    expect(card2Result.card?.witnessRunIds).toEqual(["run:wf-1", "run:wf-2", "run:wf-3"]);
    expect(card2Result.card?.commands).toContain("bun run smoke");
    expect(card2Result.card?.steps.find((step) => step.command === "bun run smoke")?.occurrences).toBe(1);
    expect(JSON.stringify(card1)).toBe(card1Json);
    expect(card1.version).toBe(1);
    expect(card2Result.card?.markdown).not.toBe(card1.markdown);
  });

  test("adversarial workflows: insufficient repeats, failures, unverified, uncited and non-repeated steps", () => {
    const single = compileDeterministicProcedure({
      scopeId: "scope:p65",
      workflowKey: "deploy-service",
      workflows: [deployRun("run:only", 1, NOW)],
      sourceRevision: REV1,
      now: NOW,
    });
    expect(single.compiled).toBe(false);
    expect(single.reason).toBe("insufficient_verified_successes");
    expect(single.card).toBeNull();
    expect(single.version).toBe(0);

    const filtered = compileDeterministicProcedure({
      scopeId: "scope:p65",
      workflowKey: "deploy-service",
      workflows: [
        deployRun("run:ok", 1, NOW),
        deployRun("run:failed", 2, NOW, { outcome: "failure" }),
        deployRun("run:unverified", 3, NOW, { verified: false }),
        deployRun("run:inactive", 4, NOW, { active: false }),
        deployRun("run:proposed", 5, NOW, { standing: "proposed" }),
      ],
      sourceRevision: REV1,
      now: NOW,
    });
    expect(filtered.compiled).toBe(false);
    expect(filtered.reason).toBe("insufficient_verified_successes");
    const reasons = Object.fromEntries(
      filtered.rejectedWorkflows.map((entry) => [entry.runId, entry.reason]),
    );
    expect(reasons["run:failed"]).toBe("failure_outcome");
    expect(reasons["run:unverified"]).toBe("unverified");
    expect(reasons["run:inactive"]).toBe("inactive");
    expect(reasons["run:proposed"]).toBe("disallowed_standing");

    const uncitedRun = (runId: string, seq: number): ProcedureWorkflowRun => ({
      runId,
      workflowKey: "deploy-uncited",
      outcome: "success",
      verified: true,
      steps: [{ order: 1, command: "make deploy" }],
      recordedAt: NOW,
      seq,
    });
    const uncited = compileDeterministicProcedure({
      scopeId: "scope:p65",
      workflowKey: "deploy-uncited",
      workflows: [uncitedRun("run:u1", 1), uncitedRun("run:u2", 2)],
      sourceRevision: REV1,
      now: NOW,
    });
    expect(uncited.compiled).toBe(false);
    expect(uncited.rejectedWorkflows.map((entry) => entry.reason)).toEqual([
      "no_cited_steps",
      "no_cited_steps",
    ]);

    const citedUncited = compileDeterministicProcedure({
      scopeId: "scope:p65",
      workflowKey: "deploy-uncited",
      workflows: [
        {
          runId: "run:u1",
          workflowKey: "deploy-uncited",
          outcome: "success",
          derivedFromIds: ["ev_run_u1"],
          steps: [{ order: 1, command: "make deploy" }],
          recordedAt: NOW,
          seq: 1,
        },
        {
          runId: "run:u2",
          workflowKey: "deploy-uncited",
          outcome: "success",
          derivedFromIds: ["ev_run_u2"],
          steps: [{ order: 1, command: "make deploy" }],
          recordedAt: NOW,
          seq: 2,
        },
      ],
      requireStepCitations: false,
      sourceRevision: REV1,
      now: NOW,
    });
    expect(citedUncited.compiled).toBe(true);
    expect(citedUncited.card?.steps[0]?.command).toBe("make deploy");
    expect(citedUncited.card?.supportIds).toEqual([
      "ev_run_u1",
      "ev_run_u2",
      "run:u1",
      "run:u2",
    ]);

    const divergent = compileDeterministicProcedure({
      scopeId: "scope:p65",
      workflowKey: "deploy-divergent",
      workflows: [
        {
          runId: "run:d1",
          workflowKey: "deploy-divergent",
          outcome: "success",
          steps: [{ id: "bl_d1", order: 1, command: "make alpha" }],
          recordedAt: NOW,
          seq: 1,
        },
        {
          runId: "run:d2",
          workflowKey: "deploy-divergent",
          outcome: "success",
          steps: [{ id: "bl_d2", order: 1, command: "make beta" }],
          recordedAt: NOW,
          seq: 2,
        },
      ],
      sourceRevision: REV1,
      now: NOW,
    });
    expect(divergent.compiled).toBe(false);
    expect(divergent.reason).toBe("no_repeated_cited_steps");
  });

  test("step consensus honors minStepOccurrences across three runs", () => {
    const makeRun = (runId: string, seq: number, commands: string[]): ProcedureWorkflowRun => ({
      runId,
      workflowKey: "rotate-key",
      outcome: "success",
      derivedFromIds: [`ev_${runId}`],
      steps: commands.map((command, index) => ({
        id: `bl_${runId}_${index}`,
        order: index + 1,
        command,
      })),
      recordedAt: NOW + seq,
      seq,
    });
    const runs = [
      makeRun("run:r1", 1, ["open vault", "write key", "announce"]),
      makeRun("run:r2", 2, ["open vault", "write key"]),
      makeRun("run:r3", 3, ["open vault", "notify"]),
    ];
    const consensus = compileDeterministicProcedure({
      scopeId: "scope:p65",
      workflowKey: "rotate-key",
      workflows: runs,
      sourceRevision: REV1,
      now: LATER,
    });
    expect(consensus.compiled).toBe(true);
    expect(consensus.card?.steps.map((step) => step.command)).toEqual(["open vault", "write key"]);
    expect(consensus.card?.steps.map((step) => step.occurrences)).toEqual([3, 2]);
    const strict = compileDeterministicProcedure({
      scopeId: "scope:p65",
      workflowKey: "rotate-key",
      workflows: runs,
      minStepOccurrences: 3,
      sourceRevision: REV1,
      now: LATER,
    });
    expect(strict.card?.steps.map((step) => step.command)).toEqual(["open vault"]);
  });
});

describe("procedural card derivation withdrawal", () => {
  test("withdraws card when transitive derivation parent evidence is retracted", () => {
    const edges = [
      { id: "bl_step_build", parents: ["bl_workflow_parent"] },
      { id: "bl_workflow_parent", parents: ["ev_parent"] },
    ];
    const compiled = baseCompile({ derivationEdges: edges });
    const card = compiled.card;
    if (card === null) throw new Error("expected card");
    expect(card.supportIds).toContain("bl_workflow_parent");
    expect(card.supportIds).toContain("ev_parent");
    expect(isProceduralCardWithdrawn(card, ["ev_parent"])).toBe(true);
    expect(isProceduralCardWithdrawn(card, ["ev_unrelated"])).toBe(false);

    const active = readProceduralCardSafe({ card, repairPaused: true });
    expect(active.status).toBe("active");
    expect(active.withdrawn).toBe(false);
    expect(active.card).toBe(card);
    expect(active.markdown).toBe(card.markdown);
    expect(active.modelCalls).toBe(0);
    expect(active.wrote).toBe(false);

    const safe = readProceduralCardSafe({
      card,
      invalidations: [{ id: "ev_parent", kind: "retracted", revision: "rev:ev-parent:2" }],
      repairPaused: true,
    });
    expect(safe.status).toBe(WITHHELD_PENDING_REPAIR);
    expect(safe.withdrawn).toBe(true);
    expect(safe.card).toBeNull();
    expect(safe.affectedIds).toEqual(["ev_parent"]);
    if (safe.notice === undefined) throw new Error("expected withdrawal notice");
    expect(safe.notice.type).toBe(WITHHELD_PENDING_REPAIR);
    expect(safe.notice.invalidatedRevision).toBe("rev:ev-parent:2");
    expect(safe.notice.affectedIds).toEqual(["ev_parent"]);
    expect(safe.notice.invalidationKinds).toEqual(["retracted"]);
    expect(safe.notice.repairPaused).toBe(true);
    expect(safe.markdown).toContain(WITHHELD_PENDING_REPAIR);
    expect(safe.markdown).toContain("rev:ev-parent:2");
    expect(safe.markdown).toContain("ev_parent");
    expect(safe.markdown).not.toContain("bun run build");

    // Compiling with the invalidated ancestor rejects the tainted run.
    const recompiled = baseCompile({
      derivationEdges: edges,
      invalidatedIds: ["ev_parent"],
      invalidatedRevision: "rev:ev-parent:2",
    });
    expect(recompiled.compiled).toBe(false);
    expect(recompiled.reason).toBe("insufficient_verified_successes");
    expect(recompiled.withdrawnSupportIds).toEqual(["ev_parent"]);
    expect(recompiled.rejectedWorkflows.every((entry) => entry.reason === "withdrawn_parent_evidence")).toBe(true);
  });

  test("live engine retraction of parent evidence withdraws compiled card and blocks recompile", async () => {
    const fx = await setupEngineFixture();
    const parentBelief = await fx.engine.assertBelief(
      {
        scopeId: fx.scopeId,
        kind: "procedure",
        claimKey: "deploy.child-workflow",
        content: "Deploy service after the single gateway build passes.",
        derivedFrom: [fx.evArch],
        quotes: ["single gateway"],
        metadata: { livingTopic: "deploy" },
      },
      fx.agent,
    );
    const makeEngineRun = (runId: string, seq: number): ProcedureWorkflowRun => ({
      runId,
      workflowKey: "deploy-service",
      outcome: "success",
      verified: true,
      derivedFromIds: [parentBelief.id],
      steps: [
        {
          id: "bl_step_build",
          order: 1,
          command: "bun run build",
          derivedFromIds: [parentBelief.id],
        },
        {
          id: "bl_step_decide",
          order: 2,
          decision: "Promote after gateway build succeeds",
          derivedFromIds: [parentBelief.id],
        },
      ],
      recordedAt: NOW,
      seq,
    });
    const compiled = compileDeterministicProcedure({
      scopeId: fx.scopeId,
      workflowKey: "deploy-service",
      workflows: [makeEngineRun("run:e1", 1), makeEngineRun("run:e2", 2)],
      sourceRevision: REV1,
      engine: fx.engine,
      now: NOW,
    });
    expect(compiled.compiled).toBe(true);
    const card = compiled.card;
    if (card === null) throw new Error("expected card");
    expect(card.supportIds).toContain(parentBelief.id);
    expect(card.supportIds).toContain(fx.evArch);

    // Retracting the parent evidence cascades to the belief; the card inherits
    // full derivation withdrawal on the immediate read.
    fx.engine.forget({ evidenceId: fx.evArch, reason: "parent correction" }, fx.agent);
    const safe = readProceduralCardSafe({
      card,
      engine: fx.engine,
      repairPaused: true,
    });
    expect(safe.status).toBe(WITHHELD_PENDING_REPAIR);
    expect(safe.withdrawn).toBe(true);
    expect(safe.card).toBeNull();
    expect(safe.affectedIds).toContain(fx.evArch);
    expect(safe.markdown).toContain(WITHHELD_PENDING_REPAIR);
    expect(safe.markdown).not.toContain("bun run build");

    const recompiled = compileDeterministicProcedure({
      scopeId: fx.scopeId,
      workflowKey: "deploy-service",
      workflows: [makeEngineRun("run:e1", 1), makeEngineRun("run:e2", 2)],
      sourceRevision: REV2,
      engine: fx.engine,
      now: LATER,
    });
    expect(recompiled.compiled).toBe(false);
    expect(recompiled.reason).toBe("insufficient_verified_successes");
    expect(recompiled.withdrawnSupportIds).toContain(fx.evArch);
  });

  test("readLivingPageSafe withholds accompanying procedural cards under the same invalidations", () => {
    const page = baseRefresh().page;
    const compiled = baseCompile({
      derivationEdges: [{ id: "bl_step_build", parents: ["ev_arch"] }],
    });
    const card = compiled.card;
    if (card === null) throw new Error("expected card");
    const safe = readLivingPageSafe({
      page,
      procedures: [card],
      invalidations: [{ id: "ev_arch", kind: "withdrawn", revision: REV2 }],
      repairPaused: true,
    });
    expect(safe.withheldBlockIds).toEqual([livingPageBlockId("architecture")]);
    expect(safe.procedures).toHaveLength(1);
    expect(safe.procedures[0]?.withdrawn).toBe(true);
    expect(safe.withheldProcedures).toHaveLength(1);
    expect(safe.withheldProcedures[0]?.invalidatedRevision).toBe(REV2);
  });
});
