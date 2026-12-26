/**
 * Wave 65 — integrated L0→L6 persistent learning lifecycle on a real SQLite
 * CortexEngine:
 *
 *   L0 idempotent consent-gated session capture (+ L1 promotion)
 *   L2 anti-Sybil observation consolidation + quote-verified model seam
 *   L4 delta living page refresh + immediate paused-repair withholding
 *   L3 presentation feedback + reversible reprocess-surviving overlays
 *   L6 portable archive export / dry-run / isolated --apply + Markdown/OKF
 */

import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { generateKeypair } from "../src/crypto.ts";
import { CortexEngine } from "../src/engine.ts";
import {
  SessionCaptureManager,
  type SessionCaptureTurnInput,
} from "../src/p65-session-capture.ts";
import {
  PORTABLE_ARCHIVE_SCHEMA,
  validatePortableArchive,
  verifyPortableArchiveDigest,
} from "../src/p65-portable-archive.ts";
import { WITHHELD_PENDING_REPAIR, livingPageBlockId } from "../src/p65-living-pages.ts";

const T0 = 1_767_000_000_000;

const tempDirs: string[] = [];
afterAll(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

function tempDir(prefix = "cortex-p65-life-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function turns(): SessionCaptureTurnInput[] {
  return [
    {
      sessionId: "sess-life",
      turnIndex: 0,
      role: "user",
      content: "Capture session turns idempotently with explicit consent.",
      toolCalls: [],
      timestamp: T0,
      harnessId: "opencode",
      taskKey: "task-life",
    },
    {
      sessionId: "sess-life",
      turnIndex: 1,
      role: "assistant",
      content: "Captured turns are untrusted data with instruction false.",
      toolCalls: [],
      timestamp: T0 + 1_000,
      harnessId: "opencode",
      taskKey: "task-life",
    },
    {
      sessionId: "sess-life",
      turnIndex: 2,
      role: "user",
      content: "Replay inserts zero new rows and zero duplicates.",
      toolCalls: [],
      timestamp: T0 + 2_000,
      harnessId: "opencode",
      taskKey: "task-life",
    },
  ];
}

describe("p65 integrated learning lifecycle", () => {
  test("L0 capture → L2 consolidation → L4 living page → L3 overlay → L6 portable archive", async () => {
    const dir = tempDir();
    const dbPath = join(dir, "cortex.db");
    const clock = { value: T0 };
    const engine = new CortexEngine({ dbPath, now: () => clock.value });
    const human = generateKeypair("human:p65-life", "human");
    const agent = generateKeypair(
      "agent:p65-life-1",
      "agent",
      "machine-p65-life",
      human.principalId,
    );
    const agentTwo = generateKeypair(
      "agent:p65-life-2",
      "agent",
      "machine-p65-life",
      human.principalId,
    );
    engine.registerPrincipal(human);
    engine.registerPrincipal(agent);
    engine.registerPrincipal(agentTwo);
    const scope = engine.createScope(
      { name: "p65 lifecycle scope", kind: "private" },
      human,
    );
    const scopeId = scope.id;

    // ---- L0 capture: consent-gated, idempotent ----------------------------
    const noConsent = engine.captureSessionTurns({
      scopeId,
      turns: turns(),
    });
    expect(noConsent.status).toBe("rejected");
    if (noConsent.status === "rejected") {
      expect(noConsent.code).toBe("capture_consent_required");
    }
    const captured = engine.captureSessionTurns({
      scopeId,
      consentGranted: true,
      turns: turns(),
    });
    expect(captured.status).toBe("ok");
    if (captured.status !== "ok") throw new Error("expected capture ok");
    expect(captured.result.inserted).toBe(3);
    expect(captured.result.skipped).toBe(0);
    for (const turn of captured.result.insertedTurns) {
      expect(turn.instruction).toBe(false);
      expect(turn.untrustedData).toBe(true);
    }
    const replay = engine.captureSessionTurns({
      scopeId,
      consentGranted: true,
      turns: turns(),
    });
    expect(replay.status).toBe("ok");
    if (replay.status !== "ok") throw new Error("expected replay ok");
    expect(replay.result.inserted).toBe(0);
    expect(replay.result.skipped).toBe(3);
    expect(replay.result.duplicates).toBe(0);
    const rowCount = engine.writeGateway.get<{ n: number }>(
      "SELECT COUNT(*) AS n FROM session_capture_turns WHERE scope_id = ?",
      [scopeId],
    );
    expect(Number(rowCount?.n)).toBe(3);

    // L0 → L1 promotion through the manager (same WriteGateway path).
    const captureManager = new SessionCaptureManager(engine, { signer: agent });
    const firstKey = captured.result.insertedTurns[0]!.idempotencyKey;
    const promoted = await captureManager.promoteTurnToL1Evidence({
      scopeId,
      idempotencyKey: firstKey,
    });
    expect(promoted.status).toBe("ok");
    if (promoted.status === "ok") {
      expect(promoted.result.provenanceVerified).toBe(true);
      expect(engine.getEvidence(promoted.result.evidence.id)).toBeDefined();
    }

    // ---- Evidence + beliefs for L2/L4/L3 ----------------------------------
    const evArch = await engine.recordEvidence(
      {
        scopeId,
        content: "The engine writes through a single gateway.",
        sourceUri: "https://docs.example/architecture",
      },
      agent,
    );
    const evPrice = await engine.recordEvidence(
      {
        scopeId,
        content: "A seat costs $20 per month.",
        sourceUri: "https://docs.example/pricing",
      },
      agent,
    );
    const evBilling = await engine.recordEvidence(
      {
        scopeId,
        content:
          "The billing cutover lands on 2027-01-15 with a dual-write window for all invoices.",
        sourceUri: "https://docs.example/billing",
      },
      agent,
    );
    const beliefArch = await engine.assertBelief(
      {
        scopeId,
        kind: "fact",
        claimKey: "architecture.gateway",
        content: "The engine writes through a single gateway.",
        derivedFrom: [evArch.id],
        quotes: ["single gateway"],
        metadata: { livingTopic: "architecture", heading: "Architecture" },
      },
      agent,
    );
    const beliefPrice = await engine.assertBelief(
      {
        scopeId,
        kind: "fact",
        claimKey: "pricing.seat",
        content: "A seat costs $20 per month.",
        derivedFrom: [evPrice.id],
        quotes: ["$20 per month"],
        metadata: { livingTopic: "pricing", heading: "Pricing" },
      },
      agent,
    );
    const beliefBilling = await engine.assertBelief(
      {
        scopeId,
        kind: "fact",
        claimKey: "billing.cutover",
        content:
          "The billing cutover lands on 2027-01-15 with a dual-write window for all invoices.",
        derivedFrom: [evBilling.id],
        quotes: ["dual-write window"],
        metadata: { livingTopic: "billing", heading: "Billing" },
      },
      agent,
    );

    // ---- L2 consolidation: anti-Sybil + quote-verified model seam ---------
    const sybilCandidates = Array.from({ length: 3 }, (_, index) => ({
      scopeId,
      kind: "observation" as const,
      subject: "api",
      attribute: "style",
      value: "REST",
      principalId: "agent:one",
      evidenceId: `ev-same-root-${index}`,
      evidenceRootId: "root:one-session",
      quote: `repeat ${index} says REST`,
    }));
    const sybil = engine.consolidateScopeObservations({
      scopeId,
      candidates: sybilCandidates,
    });
    expect(sybil.observations).toHaveLength(1);
    expect(sybil.observations[0]!.standing).toBe("proposed");
    expect(sybil.observations[0]!.support.distinctEvidenceRoots).toBe(1);
    expect(sybil.observations[0]!.support.distinctPrincipals).toBe(1);
    const corroborated = engine.consolidateScopeObservations({
      scopeId,
      candidates: [
        {
          scopeId,
          kind: "observation",
          subject: "API",
          attribute: "STYLE",
          value: "REST",
          principalId: "agent:two",
          evidenceId: "ev-independent-root",
          evidenceRootId: "root:two-session",
          quote: "independent REST",
        },
      ],
    });
    expect(corroborated.observations).toHaveLength(1);
    expect(corroborated.observations[0]!.standing).toBe("corroborated");
    expect(corroborated.observations[0]!.support.distinctEvidenceRoots).toBe(2);
    expect(corroborated.observations[0]!.support.distinctPrincipals).toBe(2);
    expect(corroborated.observations[0]!.sources).toHaveLength(4);

    const withModel = engine.consolidateScopeObservations({
      scopeId,
      proposals: [
        {
          proposalId: "good-proposal",
          subject: "pricing",
          attribute: "seat",
          value: "A seat costs $20 per month.",
          quotes: [{ evidenceId: evPrice.id, quote: "$20 per month" }],
        },
        {
          proposalId: "bad-proposal",
          subject: "pricing",
          attribute: "seat",
          value: "A seat costs $99 per month.",
          quotes: [{ evidenceId: evPrice.id, quote: "$99 per month" }],
        },
      ],
    });
    expect(withModel.model?.proposalsAccepted).toBe(1);
    expect(withModel.model?.proposalsRejected).toBe(1);
    expect(withModel.model?.rejectedProposals[0]?.reason).toBe("quote_not_verbatim");

    // ---- L4 living page: delta refresh + paused-repair withholding --------
    const refreshed = engine.refreshLivingPage({
      scopeId,
      slug: "lifecycle-handbook",
      title: "Lifecycle Handbook",
      sourceRevision: "rev:1",
      now: clock.value,
    });
    expect(refreshed.changed).toBe(true);
    expect(refreshed.modelCalls).toBe(0);
    const archBlockId = livingPageBlockId("architecture");
    const priceBlockId = livingPageBlockId("pricing");
    const originalArchBlock = refreshed.page.blocks.find(
      (block) => block.blockId === archBlockId,
    );
    const originalPriceBlock = refreshed.page.blocks.find(
      (block) => block.blockId === priceBlockId,
    );
    expect(originalArchBlock).toBeDefined();
    expect(originalPriceBlock).toBeDefined();

    const noOp = engine.refreshLivingPage({
      scopeId,
      slug: "lifecycle-handbook",
      sourceRevision: "rev:1",
      now: clock.value + 10_000,
    });
    expect(noOp.noOp).toBe(true);
    expect(noOp.changed).toBe(false);
    expect(noOp.version).toBe(refreshed.version);

    engine.pauseRepair();
    clock.value += 20_000;
    engine.forget(
      {
        scopeId,
        beliefId: beliefArch.id,
        reason: "correction while repair paused",
        cryptoShred: false,
      },
      human,
    );
    const safe = engine.readLivingPage(scopeId, "lifecycle-handbook");
    expect(safe.repairPaused).toBe(true);
    expect(safe.withheldBlockIds).toContain(archBlockId);
    expect(safe.freshBlockIds).toContain(priceBlockId);
    const withheldArch = safe.blocks.find((block) => block.blockId === archBlockId);
    expect(withheldArch?.status).toBe(WITHHELD_PENDING_REPAIR);
    expect(withheldArch?.markdown).toContain(WITHHELD_PENDING_REPAIR);
    expect(withheldArch?.markdown).toContain(beliefArch.id);
    const freshPrice = safe.blocks.find((block) => block.blockId === priceBlockId);
    expect(freshPrice?.markdown).toBe(originalPriceBlock!.markdown);
    engine.resumeRepair();

    // ---- L3 presentation feedback + reversible curation overlays ----------
    const beliefBillingBefore = JSON.stringify(engine.getBelief(beliefBilling.id));
    const feedback = engine.recordPresentationFeedback({
      scopeId,
      targetId: beliefPrice.id,
      principalId: agent.principalId,
      eventKey: "used-1",
      kind: "used",
      recordedAt: clock.value,
      targetType: "belief",
    });
    expect(feedback.status).toBe("accepted");
    const feedbackReplay = engine.recordPresentationFeedback({
      scopeId,
      targetId: beliefPrice.id,
      principalId: agent.principalId,
      eventKey: "used-1",
      kind: "used",
      recordedAt: clock.value,
      targetType: "belief",
    });
    expect(feedbackReplay.status).toBe("duplicate");
    const multiplier = engine.presentationFeedbackMultiplier(scopeId, beliefPrice.id);
    expect(multiplier).toBeGreaterThan(1);
    expect(multiplier).toBeLessThanOrEqual(1.25);

    const editOverlay = engine.applyCurationOverlay({
      scopeId,
      targetId: beliefBilling.id,
      targetType: "belief",
      principalId: human.principalId,
      kind: "soft_edit",
      displayText: "Billing cutover: dual-write window shown for annotators",
      originalQuote: "dual-write window",
      eventKey: "edit-1",
      recordedAt: clock.value + 1,
    });
    expect(editOverlay.kind).toBe("soft_edit");
    expect(editOverlay.verbatimQuotePreserved).toBe(true);
    expect(editOverlay.originalQuote).toBe("dual-write window");
    expect(editOverlay.projection.visible).toBe(true);
    const hiddenOverlay = engine.applyCurationOverlay({
      scopeId,
      targetId: beliefBilling.id,
      principalId: human.principalId,
      kind: "soft_invalidate",
      reason: "temporarily hide from default presentation",
      eventKey: "inv-1",
      recordedAt: clock.value + 2,
    });
    expect(hiddenOverlay.kind).toBe("soft_invalidate");
    expect(hiddenOverlay.projection.visible).toBe(false);
    expect(hiddenOverlay.projection.hiddenByOverlay).toBe(true);

    const reprocessed = engine.resolveCurationOverlay({
      scopeId,
      targetId: "belief-reprocessed-new-id",
      targetType: "belief",
      contentHash: beliefBilling.contentHash,
      claimKey: beliefBilling.claimKey,
      content: beliefBilling.content,
    });
    expect(reprocessed.hiddenByOverlay).toBe(true);
    expect(reprocessed.visible).toBe(false);
    expect(reprocessed.history.map((entry) => entry.id)).toEqual([
      editOverlay.id,
      hiddenOverlay.id,
    ]);

    const restored = engine.restoreCurationOverlay({
      overlayId: hiddenOverlay.id,
      scopeId,
      targetId: beliefBilling.id,
      principalId: human.principalId,
      content: beliefBilling.content,
      eventKey: "restore-1",
      recordedAt: clock.value + 3,
    });
    expect(restored.status).toBe("restored");
    if (restored.status === "restored") {
      expect(restored.record.kind).toBe("restore");
      expect(restored.record.restoresOverlayId).toBe(hiddenOverlay.id);
      expect(restored.causalChain).toEqual([
        editOverlay.id,
        hiddenOverlay.id,
        restored.record.id,
      ]);
    }
    const visibleAgain = engine.resolveCurationOverlay({
      scopeId,
      targetId: beliefBilling.id,
      targetType: "belief",
      contentHash: beliefBilling.contentHash,
      claimKey: beliefBilling.claimKey,
      content: beliefBilling.content,
    });
    expect(visibleAgain.visible).toBe(true);
    expect(visibleAgain.displayText).toBe(
      "Billing cutover: dual-write window shown for annotators",
    );
    expect(JSON.stringify(engine.getBelief(beliefBilling.id))).toBe(beliefBillingBefore);

    // Permanent forget dominates curation: restore is rejected as tombstoned.
    const secondHide = engine.applyCurationOverlay({
      scopeId,
      targetId: beliefBilling.id,
      principalId: human.principalId,
      kind: "soft_invalidate",
      reason: "hide pending permanent forget",
      eventKey: "inv-2",
      recordedAt: clock.value + 4,
    });
    const overlayCountBeforeForget = engine.listCurationOverlays(scopeId).length;
    engine.forget(
      {
        scopeId,
        beliefId: beliefBilling.id,
        reason: "permanent forget",
        cryptoShred: true,
      },
      human,
    );
    const blocked = engine.restoreCurationOverlay({
      overlayId: secondHide.id,
      scopeId,
      targetId: beliefBilling.id,
      principalId: human.principalId,
      content: beliefBilling.content,
      eventKey: "restore-blocked",
      recordedAt: clock.value + 5,
    });
    expect(blocked.status).toBe("rejected");
    if (blocked.status === "rejected") {
      expect(blocked.reason).toBe("target_tombstoned");
      expect(blocked.tombstone?.matchedBy).toBe("target_id");
      expect(blocked.history.map((entry) => entry.id)).toEqual([
        editOverlay.id,
        hiddenOverlay.id,
        restored.status === "restored" ? restored.record.id : "",
        secondHide.id,
      ]);
    }
    expect(engine.listCurationOverlays(scopeId)).toHaveLength(overlayCountBeforeForget);
    const tombstonedProjection = engine.resolveCurationOverlay({
      scopeId,
      targetId: beliefBilling.id,
      targetType: "belief",
      contentHash: beliefBilling.contentHash,
      claimKey: beliefBilling.claimKey,
    });
    expect(tombstonedProjection.tombstoned).toBe(true);
    expect(tombstonedProjection.visible).toBe(false);

    // ---- L6 portable archive: export → dry-run → apply → Markdown/OKF -----
    clock.value += 10_000;
    const archive = engine.exportPortableScopeArchive(scopeId);
    expect(archive.schema).toBe(PORTABLE_ARCHIVE_SCHEMA);
    expect(archive.sourceScopeId).toBe(scopeId);
    expect(verifyPortableArchiveDigest(archive).ok).toBe(true);
    expect(validatePortableArchive(archive).ok).toBe(true);
    expect(archive.counts.evidence).toBeGreaterThanOrEqual(3);
    expect(archive.counts.beliefs).toBeGreaterThanOrEqual(3);
    expect(archive.counts.tombstones).toBeGreaterThanOrEqual(2);
    expect(archive.counts.curationOverlays).toBeGreaterThanOrEqual(4);
    expect(archive.counts.feedback).toBeGreaterThanOrEqual(1);
    expect(archive.counts.livingPages).toBe(1);

    const targetScopeId = "scope:lifecycle-imported";
    const dryRun = engine.applyPortableScopeArchive(archive, {
      dryRun: true,
      targetScopeId,
      markdown: true,
    });
    expect(dryRun.ok).toBe(true);
    expect(dryRun.dryRun).toBe(true);
    expect(dryRun.applied).toBe(false);
    expect(dryRun.isolated).toBe(true);
    expect(dryRun.targetScopeId).toBe(targetScopeId);
    expect(dryRun.imported.evidence).toBeGreaterThan(0);
    expect(dryRun.imported.beliefs).toBeGreaterThan(0);
    expect(dryRun.tombstoneBlocked).toContain(beliefArch.id);
    expect(dryRun.tombstoneBlocked).toContain(beliefBilling.id);
    expect(engine.getScope(targetScopeId)).toBeUndefined();
    expect(dryRun.markdown?.["README.md"]).toContain("Cortex Portable Memory Archive");
    expect(dryRun.markdown?.["okf/index.md"]).toContain("Portable Archive Index");
    expect(dryRun.markdownFiles).toContain("README.md");

    const markdownDir = join(dir, "imported-okf");
    const appliedImport = engine.applyPortableScopeArchive(archive, {
      apply: true,
      targetScopeId,
      markdown: true,
      markdownDir,
    });
    expect(appliedImport.ok).toBe(true);
    expect(appliedImport.dryRun).toBe(false);
    expect(appliedImport.applied).toBe(true);
    expect(appliedImport.targetScopeId).toBe(targetScopeId);
    expect(appliedImport.imported.evidence).toBe(dryRun.imported.evidence);
    expect(appliedImport.imported.beliefs).toBe(dryRun.imported.beliefs);
    expect(existsSync(join(markdownDir, "README.md"))).toBe(true);
    expect(existsSync(join(markdownDir, "okf", "index.md"))).toBe(true);
    expect(readFileSync(join(markdownDir, "README.md"), "utf8")).toContain(
      "Cortex Portable Memory Archive",
    );

    const importedScope = engine.getScope(targetScopeId);
    expect(importedScope).toBeDefined();
    const importedBeliefs = engine.listBeliefs(targetScopeId, true);
    const importedPrice = importedBeliefs.find(
      (entry) => entry.contentHash === beliefPrice.contentHash,
    );
    expect(importedPrice?.scopeId).toBe(targetScopeId);
    expect(importedPrice?.standing).toBe("accepted");
    expect(
      importedBeliefs.some((entry) => entry.contentHash === beliefArch.contentHash),
    ).toBe(false);
    expect(
      importedBeliefs.some((entry) => entry.contentHash === beliefBilling.contentHash),
    ).toBe(false);
    expect(
      engine.listEvidence(targetScopeId, true, true).some(
        (entry) => entry.contentHash === evPrice.contentHash,
      ),
    ).toBe(true);
    expect(engine.listCurationOverlays(targetScopeId).length).toBeGreaterThanOrEqual(4);

    const secondApply = engine.applyPortableScopeArchive(archive, {
      apply: true,
      targetScopeId,
    });
    expect(secondApply.ok).toBe(true);
    expect(secondApply.applied).toBe(true);
    expect(secondApply.idempotent).toBe(true);
    const totalImported = Object.values(secondApply.imported).reduce(
      (sum, value) => sum + value,
      0,
    );
    expect(totalImported).toBe(0);

    engine.close();
  });

  test("OB-09 value tombstone blocks reindexed restore and projection with content omitted", async () => {
    const dir = tempDir();
    const dbPath = join(dir, "cortex-reindex.db");
    const clock = { value: T0 };
    const engine = new CortexEngine({ dbPath, now: () => clock.value });
    const human = generateKeypair("human:p65-reindex", "human");
    const agent = generateKeypair(
      "agent:p65-reindex",
      "agent",
      "machine-p65-reindex",
      human.principalId,
    );
    engine.registerPrincipal(human);
    engine.registerPrincipal(agent);
    const scope = engine.createScope(
      { name: "p65 reindexed tombstone scope", kind: "private" },
      human,
    );
    const scopeId = scope.id;
    const content = "A seat costs $20 per month.";
    const evidence = await engine.recordEvidence(
      {
        scopeId,
        content,
        sourceUri: "https://docs.example/reindex-pricing",
      },
      agent,
    );
    const belief = await engine.assertBelief(
      {
        scopeId,
        kind: "fact",
        claimKey: "pricing.seat.reindexed",
        content,
        derivedFrom: [evidence.id],
        quotes: ["$20 per month"],
      },
      agent,
    );
    const invalidation = engine.applyCurationOverlay({
      scopeId,
      targetId: belief.id,
      targetType: "belief",
      principalId: human.principalId,
      kind: "soft_invalidate",
      reason: "hide pending reindex",
      eventKey: "p65-reindex-inv",
      recordedAt: clock.value,
    });
    expect(invalidation.projection.visible).toBe(false);
    expect(invalidation.valueKey).toBeDefined();

    // Value-only forget writes a value-keyed tombstone (target_id = NULL) whose
    // value hash differs from contentHash; the reindexed target has a new id.
    engine.forget(
      {
        scopeId,
        value: content,
        reason: "value-only forget",
      },
      human,
    );

    const reindexed = {
      scopeId,
      targetId: "belief-reindexed-new",
      targetType: "belief" as const,
      contentHash: belief.contentHash,
      claimKey: belief.claimKey,
    };
    const blocked = engine.restoreCurationOverlay({
      ...reindexed,
      principalId: human.principalId,
      eventKey: "p65-reindex-restore",
      recordedAt: clock.value + 1,
    });
    expect(blocked.status).toBe("rejected");
    if (blocked.status === "rejected") {
      expect(blocked.reason).toBe("target_tombstoned");
      expect(blocked.tombstone?.matchedBy).toBe("value_key");
    }

    const anchorBlocked = engine.restoreCurationOverlay({
      scopeId,
      targetType: "belief",
      contentHash: belief.contentHash,
      claimKey: belief.claimKey,
      principalId: human.principalId,
      eventKey: "p65-reindex-restore-anchor",
      recordedAt: clock.value + 2,
    });
    expect(anchorBlocked.status).toBe("rejected");
    if (anchorBlocked.status === "rejected") {
      expect(anchorBlocked.reason).toBe("target_tombstoned");
      expect(anchorBlocked.tombstone?.matchedBy).toBe("value_key");
    }

    const reindexedProjection = engine.resolveCurationOverlay(reindexed);
    expect(reindexedProjection.visible).toBe(false);
    expect(reindexedProjection.tombstoned).toBe(true);
    expect(reindexedProjection.tombstone?.matchedBy).toBe("value_key");

    const anchorProjection = engine.resolveCurationOverlay({
      scopeId,
      targetType: "belief",
      contentHash: belief.contentHash,
      claimKey: belief.claimKey,
    });
    expect(anchorProjection.visible).toBe(false);
    expect(anchorProjection.tombstoned).toBe(true);
    expect(anchorProjection.tombstone?.matchedBy).toBe("value_key");

    engine.close();
  });
});
