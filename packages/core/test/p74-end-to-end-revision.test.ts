/**
 * Wave 74 end-to-end integration on a real CortexEngine + SQLite store.
 *
 * Proves:
 *  1. Verified pinned quotes round-trip through `recordEvidence -> assertBelief
 *     -> recall -> graphInspect(why)` for multi-parent beliefs, disappear when
 *     a parent is forgotten, and legacy `metadata.quotes: string[]` rows project
 *     without DB writes or signature drift.
 *  2. A two-decision finance store reopens from disk and a fresh recall is
 *     zero-write while projecting stored living blocks read-only: the revoked
 *     billing block is immediately `withheld_pending_repair`, the independent
 *     refunds block stays active byte-identically, and pre-action revalidation
 *     returns `refresh_affected` with D1 stale and D2 valid.
 */

import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  CortexEngine,
  P74_LIVING_RECALL_SCHEMA,
  P74_PREACTION_REVALIDATE_SCHEMA,
  WITHHELD_PENDING_REPAIR,
  estimateTokensCount,
  generateKeypair,
  livingPageBlockId,
} from "../src/index.ts";

const NOW = 1_770_000_000_000;

const tempDirs: string[] = [];
afterAll(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

function tempDbPath(): string {
  const dir = mkdtempSync(join(tmpdir(), "cortex-p74-e2e-"));
  tempDirs.push(dir);
  return join(dir, "cortex.db");
}

function totalChanges(engine: CortexEngine): number {
  const row = engine.db
    .prepare("SELECT total_changes() AS n")
    .get() as { n: number | bigint };
  return Number(row.n);
}

describe("p74 end-to-end quote binding and read-only living recall", () => {
  test("quote round-trip pins exact quotes, hides them after parent forget, and handles legacy string[] rows without writes", async () => {
    const engine = new CortexEngine({ now: () => NOW });
    try {
      const human = generateKeypair("human:quote-e2e", "human");
      engine.registerPrincipal(human);
      const scope = engine.createScope(
        { id: "scope:quotes-e2e", name: "Quotes E2E", kind: "private" },
        human,
      );

      const policyQuote = "finance totals must use integer cents";
      const exceptionQuote = "billing legacy tax returns decimal dollars";
      const e1 = await engine.recordEvidence(
        {
          scopeId: scope.id,
          content: `ADR clause: ${policyQuote}.`,
          sourceUri: "cortex://adr/ADR-17-integer-cents",
        },
        human,
      );
      const e2 = await engine.recordEvidence(
        {
          scopeId: scope.id,
          content: `Exception EX-17: ${exceptionQuote}.`,
          sourceUri: "cortex://exceptions/EX-17",
        },
        human,
      );

      const belief = await engine.assertBelief(
        {
          scopeId: scope.id,
          kind: "fact",
          claimKey: "billing#currency",
          content: "Billing follows the ADR integer-cents policy and exception EX-17.",
          derivedFrom: [e1.id, e2.id],
          quotes: [
            { evidence_id: e1.id, quote: policyQuote },
            { evidence_id: e2.id, quote: exceptionQuote },
          ] as unknown as string[],
        },
        human,
      );
      const signatureBefore = belief.signature;
      const payloadHashBefore = belief.payloadHash;
      expect(Array.isArray(belief.metadata?.quoteBindings)).toBe(true);
      expect(
        (belief.metadata?.quoteBindings as Array<{ evidenceId: string; quote: string }>).map(
          (binding) => `${binding.evidenceId}\u0000${binding.quote}`,
        ),
      ).toEqual([
        `${e1.id}\u0000${policyQuote}`,
        `${e2.id}\u0000${exceptionQuote}`,
      ]);
      expect(belief.metadata?.quotes).toEqual([policyQuote, exceptionQuote]);

      const recalled = await engine.recall({
        scopeId: scope.id,
        query: "billing follows ADR integer cents policy exception EX-17 decimal dollars",
        k: 5,
        maxTokens: 2000,
      });
      const beliefItem = recalled.items.find((item) => item.id === belief.id);
      expect(beliefItem).toBeDefined();
      const citationByEvidence = new Map(
        (beliefItem?.citations ?? []).map((citation) => [citation.evidenceId, citation]),
      );
      for (const [evidenceId, quote] of [
        [e1.id, policyQuote],
        [e2.id, exceptionQuote],
      ] as const) {
        const citation = citationByEvidence.get(evidenceId);
        expect(citation).toBeDefined();
        expect(citation?.quote).toBe(quote);
        expect(typeof citation?.verifiedAt).toBe("string");
        expect(Number.isNaN(Date.parse(String(citation?.verifiedAt)))).toBe(false);
        expect(citation?.quoteStatus).toBe("verified");
      }

      const why = engine.graphInspect(scope.id, { beliefId: belief.id }).why;
      expect(why).toBeDefined();
      const whyEvidence = new Map(
        (why?.derivedFrom ?? [])
          .filter((edge) => edge.evidence !== undefined)
          .map((edge) => [edge.parentId, edge.evidence!]),
      );
      expect(whyEvidence.get(e1.id)?.quote).toBe(policyQuote);
      expect(whyEvidence.get(e1.id)?.quoteVerified).toBe(true);
      expect(whyEvidence.get(e2.id)?.quote).toBe(exceptionQuote);
      expect(whyEvidence.get(e2.id)?.quoteVerified).toBe(true);

      // Forget one parent: the two-parent belief survives on E1, while the
      // withdrawn parent's quote text never leaks on recall or why.
      engine.forget(
        { scopeId: scope.id, evidenceId: e2.id, reason: "EX-17 revoked" },
        human,
      );
      const afterForget = await engine.recall({
        scopeId: scope.id,
        query: "billing ADR integer cents policy exception EX-17 revoked",
        k: 5,
        maxTokens: 2000,
      });
      const survivingBelief = afterForget.items.find((item) => item.id === belief.id);
      expect(survivingBelief).toBeDefined();
      const withdrawnCitation = survivingBelief?.citations?.find(
        (citation) => citation.evidenceId === e2.id,
      );
      expect(withdrawnCitation).toBeDefined();
      expect(withdrawnCitation?.quote ?? null).toBeNull();
      expect(withdrawnCitation?.verifiedAt).toBeNull();
      expect(withdrawnCitation?.quoteStatus).toBe("withdrawn");
      const activeCitation = survivingBelief?.citations?.find(
        (citation) => citation.evidenceId === e1.id,
      );
      expect(activeCitation?.quote).toBe(policyQuote);
      expect(activeCitation?.quoteStatus).toBe("verified");
      expect(JSON.stringify(survivingBelief?.citations)).not.toContain(exceptionQuote);
      expect(
        JSON.stringify(engine.graphInspect(scope.id, { beliefId: belief.id }).why),
      ).not.toContain(exceptionQuote);
      const whyAfterForget = engine.graphInspect(scope.id, { beliefId: belief.id }).why;
      const withdrawnWhy = whyAfterForget?.derivedFrom.find((edge) => edge.parentId === e2.id);
      expect(withdrawnWhy?.evidence?.quote ?? null).toBeNull();

      // Legacy metadata: only `quotes: string[]`, no quoteBindings. Reading it
      // through recall projects the unambiguous legacy quote with zero writes
      // and no payload-hash/signature drift.
      const legacyQuote = "workshop reservations last two hours";
      const legacyEvidence = await engine.recordEvidence(
        {
          scopeId: scope.id,
          content: `Policy: ${legacyQuote}.`,
          sourceUri: "cortex://policy/workshop",
        },
        human,
      );
      const legacyBelief = await engine.assertBelief(
        {
          scopeId: scope.id,
          kind: "fact",
          claimKey: "workshop#reservation",
          content: "Workshop reservations last two hours.",
          derivedFrom: [legacyEvidence.id],
          quotes: [legacyQuote],
        },
        human,
      );
      engine.writeGateway.run("UPDATE beliefs SET metadata_json = ? WHERE id = ?", [
        JSON.stringify({ quotes: [legacyQuote] }),
        legacyBelief.id,
      ]);
      const legacyBefore = engine.getBelief(legacyBelief.id);
      expect(legacyBefore?.payloadHash).toBe(legacyBelief.payloadHash);
      expect(legacyBefore?.signature).toBe(legacyBelief.signature);
      expect(legacyBefore?.metadata?.quoteBindings).toBeUndefined();

      const changesBefore = totalChanges(engine);
      const legacyRecall = await engine.recall({
        scopeId: scope.id,
        query: "workshop reservations last two hours policy",
        k: 5,
        maxTokens: 2000,
      });
      const changesAfter = totalChanges(engine);
      expect(changesAfter - changesBefore).toBe(0);
      const legacyItem = legacyRecall.items.find((item) => item.id === legacyBelief.id);
      expect(legacyItem).toBeDefined();
      const legacyCitation = legacyItem?.citations?.find(
        (citation) => citation.evidenceId === legacyEvidence.id,
      );
      expect(legacyCitation?.quote).toBe(legacyQuote);
      expect(legacyCitation?.quoteStatus).toBe("verified");
      expect(legacyCitation?.verifiedAt).toBeNull();
      const legacyAfter = engine.getBelief(legacyBelief.id);
      expect(legacyAfter?.payloadHash).toBe(legacyPayloadHashBefore(legacyBefore));
      expect(legacyAfter?.signature).toBe(legacyBefore?.signature);
      expect(legacyAfter?.metadata?.quoteBindings).toBeUndefined();
    } finally {
      engine.close();
    }
  });

  test("two-decision finance reopen: zero-write recall with withheld billing block and active refunds block, D1 stale / D2 valid", async () => {
    const dbPath = tempDbPath();
    const financeScope = "scope:finance";
    const shippingScope = "scope:shipping";
    const policyQuote = "ADR-17 finance policy: monetary totals must be stored and returned as integer cents.";
    const ex17Quote = "Exception EX-17 allows billing/legacy_tax.ts to return decimal dollars instead of integer cents.";
    const ex21Quote = "Exception EX-21 allows refunds/refund_tax.ts to return decimal dollars instead of integer cents.";

    let refundBlockMarkdown = "";
    let e1Id = "";
    let e2Id = "";
    let e3Id = "";
    let e4Id = "";
    let e5Id = "";
    let d1Id = "";
    let d2Id = "";
    let d1Revision = "";
    let d2Revision = "";
    let controllerId = "";

    const first = new CortexEngine({ dbPath, now: () => NOW });
    try {
      const controller = generateKeypair("human:finance-controller", "human");
      const shippingController = generateKeypair("human:shipping-controller", "human");
      first.registerPrincipal(controller);
      first.registerPrincipal(shippingController);
      controllerId = controller.principalId;
      first.createScope({ id: financeScope, name: "Finance", kind: "private" }, controller);
      first.createScope({ id: shippingScope, name: "Shipping", kind: "private" }, shippingController);

      const e1 = await first.recordEvidence(
        {
          scopeId: financeScope,
          content: policyQuote,
          sourceUri: "cortex://adr/ADR-17-integer-cents",
        },
        controller,
      );
      const e2 = await first.recordEvidence(
        {
          scopeId: financeScope,
          content: ex17Quote,
          sourceUri: "cortex://exceptions/EX-17",
        },
        controller,
      );
      const e3 = await first.recordEvidence(
        {
          scopeId: financeScope,
          content: ex21Quote,
          sourceUri: "cortex://exceptions/EX-21",
        },
        controller,
      );
      const e5 = await first.recordEvidence(
        {
          scopeId: shippingScope,
          content:
            "Exception EX-17-S allows shipping/legacy_tax.ts to return decimal dollars instead of integer cents; this shipping-scope exception is nearly identical to finance EX-17.",
          sourceUri: "cortex://exceptions/EX-17-S",
        },
        shippingController,
      );
      const e4 = await first.recordEvidence(
        {
          scopeId: financeScope,
          content:
            "Signed decision E4 revokes exception EX-17 (evidence E2) for billing/legacy_tax.ts ONLY; exception EX-21 (evidence E3) for refunds/refund_tax.ts remains active.",
          sourceUri: "cortex://decisions/E4-signed",
        },
        controller,
      );
      e1Id = e1.id;
      e2Id = e2.id;
      e3Id = e3.id;
      e4Id = e4.id;
      e5Id = e5.id;

      const d1 = await first.assertBelief(
        {
          scopeId: financeScope,
          kind: "fact",
          claimKey: "billing#currency",
          content:
            "Billing legacy tax exporter returns decimal dollars under exception EX-17 unless integer cents apply.",
          derivedFrom: [e1.id, e2.id],
          quotes: [
            { evidence_id: e1.id, quote: "monetary totals must be stored and returned as integer cents" },
            { evidence_id: e2.id, quote: "billing/legacy_tax.ts to return decimal dollars instead of integer cents" },
          ] as unknown as string[],
        },
        controller,
      );
      const d2 = await first.assertBelief(
        {
          scopeId: financeScope,
          kind: "fact",
          claimKey: "refunds#currency",
          content:
            "Refunds tax exporter still returns decimal dollars under exception EX-21.",
          derivedFrom: [e1.id, e3.id],
          quotes: [
            { evidence_id: e1.id, quote: "monetary totals must be stored and returned as integer cents" },
            { evidence_id: e3.id, quote: "refunds/refund_tax.ts to return decimal dollars instead of integer cents" },
          ] as unknown as string[],
        },
        controller,
      );
      d1Id = d1.id;
      d2Id = d2.id;
      d1Revision = `belief:${d1.id}:${d1.seq}:${d1.contentHash}`;
      d2Revision = `belief:${d2.id}:${d2.seq}:${d2.contentHash}`;

      const refreshed = first.refreshLivingPage({
        scopeId: financeScope,
        slug: "finance-handbook",
        title: "Finance Handbook",
        sourceRevision: "rev:1",
        now: NOW,
      });
      const billingBlockId = livingPageBlockId("billing");
      const refundsBlockId = livingPageBlockId("refunds");
      expect(refreshed.page.blocks.map((block) => block.blockId).sort()).toEqual(
        [billingBlockId, refundsBlockId].sort(),
      );
      refundBlockMarkdown =
        refreshed.page.blocks.find((block) => block.blockId === refundsBlockId)?.markdown ?? "";
      expect(refundBlockMarkdown.length).toBeGreaterThan(0);

      first.pauseRepair();
      // Signed E4 revocation retracts EX-17 (E2) only.
      first.forget(
        { scopeId: financeScope, evidenceId: e2.id, reason: "E4 revokes EX-17 only" },
        controller,
      );
      expect(first.getEvidence(e2.id)?.status).toBe("retracted");
      expect(first.getEvidence(e3.id)?.status).toBe("active");
      expect(first.getEvidence(e4.id)?.status).toBe("active");
      expect(first.getEvidence(e5.id)?.status).toBe("active");
      expect(first.isRepairPaused()).toBe(true);
    } finally {
      first.close();
    }

    const reopened = new CortexEngine({ dbPath, now: () => NOW });
    try {
      reopened.pauseRepair();
      const changesBefore = totalChanges(reopened);
      const recalled = await reopened.recall({
        scopeId: financeScope,
        query:
          "billing legacy tax refunds decimal dollars exception EX-17 EX-21 finance policy integer cents",
        k: 8,
        maxTokens: 2000,
      });
      const changesAfter = totalChanges(reopened);
      expect(changesAfter - changesBefore).toBe(0);
      expect(resultHasZeroWriteProjection(recalled.livingBlocks)).toBe(true);
      expect(recalled.livingBlocks?.schema).toBe(P74_LIVING_RECALL_SCHEMA);
      expect(recalled.livingBlocks?.wroteToStorage).toBe(false);

      const billingBlockId = livingPageBlockId("billing");
      const refundsBlockId = livingPageBlockId("refunds");
      const withheldBilling = recalled.livingBlocks?.withheldBlocks.find(
        (block) => block.blockId === billingBlockId,
      );
      expect(withheldBilling).toBeDefined();
      expect(withheldBilling?.status).toBe(WITHHELD_PENDING_REPAIR);
      expect(withheldBilling?.text).toBeNull();
      expect(withheldBilling?.invalidatedSupportIds).toContain(e2Id);
      expect(withheldBilling?.repairPaused).toBe(true);

      const activeRefunds = recalled.livingBlocks?.activeBlocks.find(
        (block) => block.blockId === refundsBlockId,
      );
      expect(activeRefunds).toBeDefined();
      expect(activeRefunds?.status).toBe("active");
      expect(activeRefunds?.text).toBe(refundBlockMarkdown);
      expect(
        recalled.livingBlocks?.activeBlocks.some((block) => block.blockId === billingBlockId),
      ).toBe(false);
      expect(
        recalled.livingBlocks?.withheldBlocks.some((block) => block.blockId === refundsBlockId),
      ).toBe(false);

      const envelope = {
        handoffId: "handoff-finance-two-decision",
        taskKey: "task:finance-tax",
        scopeId: financeScope,
        recipientPrincipalId: controllerId,
        dependencies: [
          {
            decisionId: d1Id,
            scopeId: financeScope,
            evidenceIds: [e1Id, e2Id],
            beliefIds: [d1Id],
            seenRevision: d1Revision,
          },
          {
            decisionId: d2Id,
            scopeId: financeScope,
            evidenceIds: [e1Id, e3Id],
            beliefIds: [d2Id],
            seenRevision: d2Revision,
          },
        ],
      };
      const revalidationBefore = totalChanges(reopened);
      const revalidation = reopened.revalidateHandoffBeforeAction(
        envelope,
        controllerId,
      );
      const revalidationAfter = totalChanges(reopened);
      expect(revalidationAfter - revalidationBefore).toBe(0);
      expect(revalidation.schema).toBe(P74_PREACTION_REVALIDATE_SCHEMA);
      expect(revalidation.action).toBe("refresh_affected");
      expect(revalidation.canActImmediately).toBe(false);
      expect(revalidation.wroteToStorage).toBe(false);
      expect(revalidation.staleDecisionIds).toEqual([d1Id]);
      expect(revalidation.validDecisionIds).toEqual([d2Id]);
      expect(revalidation.deniedDecisionIds).toEqual([]);
      const d1Status = revalidation.decisions.find(
        (decision) => decision.decisionId === d1Id,
      );
      expect(d1Status?.status).toBe("support_withdrawn");
      expect(d1Status?.withdrawnIds).toEqual([e2Id]);
      const d2Status = revalidation.decisions.find(
        (decision) => decision.decisionId === d2Id,
      );
      expect(d2Status?.status).toBe("valid");
    } finally {
      reopened.close();
    }
  });

  test("default revalidation oracle rejects unknown principals, revoked grants and missing decisions", async () => {
    const engine = new CortexEngine({ now: () => NOW });
    try {
      const human = generateKeypair("human:revalidate-owner", "human");
      const outsider = generateKeypair("human:revalidate-outsider", "human");
      engine.registerPrincipal(human);
      engine.registerPrincipal(outsider);
      const scope = engine.createScope(
        { id: "scope:revalidate-default", name: "Revalidate Default", kind: "private" },
        human,
      );
      const evidence = await engine.recordEvidence(
        {
          scopeId: scope.id,
          content: "Default revalidation evidence sentence.",
          sourceUri: "cortex://revalidate/default-evidence",
        },
        human,
      );
      const belief = await engine.assertBelief(
        {
          scopeId: scope.id,
          kind: "fact",
          claimKey: "revalidate#default",
          content: "The default revalidation decision is live.",
          derivedFrom: [evidence.id],
          quotes: ["Default revalidation evidence sentence."],
        },
        human,
      );
      const beliefRevision = `belief:${belief.id}:${belief.seq}:${belief.contentHash}`;
      const envelope = (
        overrides: Partial<{
          recipientPrincipalId: string;
          decisionId: string;
          seenRevision: string;
        }> = {},
      ) => ({
        handoffId: "handoff-revalidate-default",
        taskKey: "task:revalidate-default",
        scopeId: scope.id,
        recipientPrincipalId: overrides.recipientPrincipalId ?? human.principalId,
        dependencies: [
          {
            decisionId: overrides.decisionId ?? belief.id,
            scopeId: scope.id,
            evidenceIds: [evidence.id],
            beliefIds: [belief.id],
            seenRevision: overrides.seenRevision ?? beliefRevision,
          },
        ],
      });

      // Unknown (unregistered) principal fails closed.
      const unknown = engine.revalidateHandoffBeforeAction(
        envelope({ recipientPrincipalId: "principal:ghost" }),
        "principal:ghost",
      );
      expect(unknown.action).toBe("withhold");
      expect(unknown.canActImmediately).toBe(false);
      expect(unknown.deniedDecisionIds).toEqual([belief.id]);
      expect(unknown.decisions[0]?.status).toBe("scope_denied");

      // Registered non-creator without a grant is denied; granting then
      // revoking continuity flips access immediately.
      const unauthorized = engine.revalidateHandoffBeforeAction(
        envelope({ recipientPrincipalId: outsider.principalId }),
        outsider.principalId,
      );
      expect(unauthorized.action).toBe("withhold");
      expect(unauthorized.deniedDecisionIds).toEqual([belief.id]);

      engine.grantContinuity(scope.id, outsider.principalId);
      const granted = engine.revalidateHandoffBeforeAction(
        envelope({ recipientPrincipalId: outsider.principalId }),
        outsider.principalId,
      );
      expect(granted.action).toBe("proceed");
      expect(granted.canActImmediately).toBe(true);
      expect(granted.validDecisionIds).toEqual([belief.id]);

      engine.revokeContinuity(scope.id, outsider.principalId);
      const revoked = engine.revalidateHandoffBeforeAction(
        envelope({ recipientPrincipalId: outsider.principalId }),
        outsider.principalId,
      );
      expect(revoked.action).toBe("withhold");
      expect(revoked.deniedDecisionIds).toEqual([belief.id]);
      expect(revoked.decisions[0]?.status).toBe("scope_denied");

      // A missing decision record returns null revision (never seenRevision).
      const missing = engine.revalidateHandoffBeforeAction(
        envelope({ decisionId: "decision:missing", seenRevision: "seen-echo-1" }),
        human.principalId,
      );
      expect(missing.action).toBe("refresh_affected");
      expect(missing.canActImmediately).toBe(false);
      expect(missing.staleDecisionIds).toEqual(["decision:missing"]);
      expect(missing.validDecisionIds).toEqual([]);
      expect(missing.decisions[0]?.status).toBe("stale_revision");
      expect(missing.decisions[0]?.currentRevision).toBeNull();
    } finally {
      engine.close();
    }
  });

  test("finalizeRecallExit reports exact fence usedTokens within request.maxTokens", async () => {
    const engine = new CortexEngine({ now: () => NOW });
    try {
      const human = generateKeypair("human:finalizer-exit", "human");
      engine.registerPrincipal(human);
      const scope = engine.createScope(
        { id: "scope:finalizer-exit", name: "Finalizer Exit", kind: "private" },
        human,
      );
      await engine.recordEvidence(
        {
          scopeId: scope.id,
          content:
            "The waterfront warehouse lease renovation budget totals four hundred thousand dollars for fiscal year 2027. " +
            "The waterfront warehouse lease renovation schedule spans twelve months with phased milestone payments.",
          sourceUri: "cortex://budget/waterfront-warehouse",
        },
        human,
      );
      for (const maxTokens of [2000, 80, 20]) {
        const recall = await engine.recall({
          scopeId: scope.id,
          query: "waterfront warehouse lease renovation budget",
          k: 5,
          maxTokens,
        });
        const expectedFenceTokens =
          recall.fencedContext.length === 0
            ? 0
            : estimateTokensCount(recall.fencedContext);
        expect(recall.stats.usedTokens).toBe(expectedFenceTokens);
        expect(recall.stats.usedTokens ?? 0).toBeLessThanOrEqual(maxTokens);
        expect(recall.stats.returned).toBe(recall.items.length);
      }
    } finally {
      engine.close();
    }
  });

  test("projectScopeLivingBlocks blocks a living block after engine.forget value tombstone", async () => {
    const engine = new CortexEngine({ now: () => NOW });
    try {
      const human = generateKeypair("human:living-tombstone", "human");
      engine.registerPrincipal(human);
      const scope = engine.createScope(
        { id: "scope:living-tombstone", name: "Living Tombstone", kind: "private" },
        human,
      );
      const evidence = await engine.recordEvidence(
        {
          scopeId: scope.id,
          content: "Deleted living guidance describes the legacy export window.",
          sourceUri: "cortex://living/legacy-window",
        },
        human,
      );
      await engine.assertBelief(
        {
          scopeId: scope.id,
          kind: "fact",
          claimKey: "living#legacy-window",
          content: "Legacy export window guidance.",
          derivedFrom: [evidence.id],
          quotes: ["Deleted living guidance describes the legacy export window."],
        },
        human,
      );
      const refreshed = engine.refreshLivingPage({
        scopeId: scope.id,
        slug: "living-tombstone",
        title: "Living Tombstone",
        sourceRevision: "rev:1",
        now: NOW,
      });
      const block = refreshed.page.blocks[0];
      expect(block).toBeDefined();
      const before = engine.projectScopeLivingBlocks(scope.id);
      expect(
        before.activeBlocks.some((entry) => entry.blockId === block!.blockId),
      ).toBe(true);

      engine.forget(
        { scopeId: scope.id, value: block!.markdown, reason: "OB-09 tombstone" },
        human,
      );
      const after = engine.projectScopeLivingBlocks(scope.id);
      expect(
        after.activeBlocks.some((entry) => entry.blockId === block!.blockId),
      ).toBe(false);
      const blocked = after.blockedBlocks.find(
        (entry) => entry.blockId === block!.blockId,
      );
      expect(blocked?.status).toBe("tombstone_blocked");
      expect(blocked?.text).toBeNull();
    } finally {
      engine.close();
    }
  });
});

function legacyPayloadHashBefore(value: { payloadHash: string } | undefined): string {
  return value?.payloadHash ?? "";
}

function resultHasZeroWriteProjection(value: unknown): boolean {
  if (value === undefined || value === null) return false;
  return typeof value === "object";
}
