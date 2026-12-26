import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  CortexEngine,
  DECISION_STATEMENT_SCHEMA,
  RESOLUTION_AUTHORITY_POLICY_SCHEMA,
  createKnowledgePage,
  currentImpactRevisionForEngine,
  decisionContent,
  generateKeypair,
  validateImpactPreviewWire,
  type PrincipalKeypair,
  type ResolutionAuthorityPolicy,
} from "../../core/src/index.ts";
import { createCortexHttpServer } from "../../cli/src/server.ts";
import {
  ReplicaSyncCoordinator,
  bundleContentHash,
  bundleWatermark,
  type DeletionReceipt,
  type PeerBundle,
  type SyncPullOutcome,
  type SyncPushOutcome,
  type SyncTransport,
} from "../../sync/src/index.ts";
import type { SyncBundle } from "../../core/src/index.ts";
import { CortexHttpClient, createLocalCortex } from "../../sdk/src/index.ts";

const CLOCK = 1_767_607_800_000;
const CORRECTION = 1_767_970_800_000;
const WINDOW_END = 1_768_003_200_000;
const SCOPE = "scope:workshop:trailhead";
const SUBJECT = "project:trailhead";
const SETTING = "workshop-reservation";

const tempDirs: string[] = [];
const engines: CortexEngine[] = [];

function tempDb(): string {
  const dir = mkdtempSync(join(tmpdir(), "cortex-a16-"));
  tempDirs.push(dir);
  return join(dir, "cortex.db");
}

afterEach(() => {
  for (const engine of engines.splice(0)) {
    try {
      engine.close();
    } catch {
      /* already closed */
    }
  }
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

interface Fixture {
  dbPath: string;
  scopeId: string;
  author: PrincipalKeypair;
  reviewer: PrincipalKeypair;
  reader: PrincipalKeypair;
  handbookEvidenceId: string;
  projectorEvidenceId: string;
  oldEvidenceId: string;
  oldBeliefId: string;
  summaryBeliefId: string;
  handoffId: string;
  setClock: (value: number) => void;
}

async function seedFixture(dbPath: string, repairPaused = false): Promise<{ engine: CortexEngine; fixture: Fixture }> {
  let clock = CLOCK;
  const setClock = (value: number) => {
    clock = value;
  };
  const engine = new CortexEngine({ dbPath, now: () => clock, repairPaused });
  engines.push(engine);
  const author = generateKeypair("agent:workshop-author", "agent");
  const reviewer = generateKeypair("curator:workshop-lead", "curator");
  const reader = generateKeypair("human:workshop-reader", "human");
  for (const principal of [author, reviewer, reader]) engine.registerPrincipal(principal);

  const policy: ResolutionAuthorityPolicy = {
    schema: RESOLUTION_AUTHORITY_POLICY_SCHEMA,
    revision: "workshop-policy@1",
    effectiveFrom: 0,
    issuedAt: CLOCK,
    settings: [
      {
        setting: SETTING,
        defaultSourceScopes: [SCOPE],
        registerSourceScopes: [SCOPE],
        decisionScopes: [SCOPE],
        decisionMakerPrincipalIds: [reviewer.principalId],
      },
    ],
  };
  engine.createScope(
    {
      id: SCOPE,
      name: "Trailhead",
      kind: "team",
      resolutionPolicies: [policy],
      resolutionRegisters: [
        {
          sourceId: "register-trailhead",
          settings: [SETTING],
          subjects: [SUBJECT],
          method: "register",
          revision: "workshop-register:trailhead@1",
          authorized: true,
          configured: true,
        },
      ],
    },
    reviewer,
  );

  const handbookContent = "The Main Hall workshop may be reserved for up to 2 hours.";
  const handbook = await engine.recordEvidence(
    {
      scopeId: SCOPE,
      content: handbookContent,
      sourceUri: "workshop://handbook/workshop",
      sourceClass: "handbook",
      evidenceId: "ev:handbook-v1",
      cryptoShred: false,
      validAt: 0,
      recordedAt: CLOCK,
      integrity: "verified_internal",
      metadata: { role: "default", subject: "*", setting: SETTING },
    },
    reviewer,
  );
  const defaultStatement = {
    schema: DECISION_STATEMENT_SCHEMA,
    reference: "handbook:v1#workshop",
    role: "default" as const,
    subject: "*",
    setting: SETTING,
    value: "2",
    unit: "hours",
    validAt: 0,
  };
  const defaultBelief = await engine.assertBelief(
    {
      scopeId: SCOPE,
      kind: "fact",
      claimKey: `*#${SETTING}`,
      content: decisionContent(defaultStatement),
      derivedFrom: [handbook.id],
      quotes: [handbookContent],
      validAt: 0,
      beliefId: "belief-handbook-default",
      metadata: { role: "default", subject: "*", setting: SETTING },
    },
    author,
  );
  engine.approveBelief(defaultBelief.id, defaultBelief.payloadHash, reviewer);
  expect(engine.getBelief(defaultBelief.id)?.standing).toBe("accepted");

  const projectorContent = "A project may borrow the projector for up to 24 hours.";
  const projector = await engine.recordEvidence(
    {
      scopeId: SCOPE,
      content: projectorContent,
      sourceUri: "workshop://handbook/projector",
      sourceClass: "handbook",
      evidenceId: "ev:handbook-projector-v1",
      cryptoShred: false,
      validAt: 0,
      recordedAt: CLOCK,
      integrity: "verified_internal",
      metadata: { role: "default", subject: "equipment:projector", setting: "loan-window" },
    },
    reviewer,
  );
  const oldContent =
    "The Main Hall workshop is approved for the Trailhead project for up to 4 hours through Friday.";
  const oldEvidence = await engine.recordEvidence(
    {
      scopeId: SCOPE,
      content: oldContent,
      sourceUri: "workshop://register/trailhead/grant-4h",
      sourceClass: "grant",
      evidenceId: "ev:grant-trailhead-4h",
      cryptoShred: false,
      validAt: CLOCK,
      recordedAt: CLOCK,
      integrity: "verified_internal",
      metadata: { role: "grant", subject: SUBJECT, setting: SETTING, target: "grant:trailhead" },
    },
    reviewer,
  );
  const oldStatement = {
    schema: DECISION_STATEMENT_SCHEMA,
    reference: "grant:trailhead",
    role: "grant" as const,
    subject: SUBJECT,
    setting: SETTING,
    value: "4",
    unit: "hours",
    validAt: CLOCK,
    invalidAt: WINDOW_END,
  };
  const oldBelief = await engine.assertBelief(
    {
      scopeId: SCOPE,
      kind: "fact",
      claimKey: `${SUBJECT}#${SETTING}`,
      content: decisionContent(oldStatement),
      derivedFrom: [oldEvidence.id],
      quotes: [oldContent],
      validAt: CLOCK,
      invalidAt: WINDOW_END,
      beliefId: "belief-grant-trailhead@1",
      metadata: { role: "grant", subject: SUBJECT, setting: SETTING, target: "grant:trailhead" },
    },
    author,
  );
  engine.approveBelief(oldBelief.id, oldBelief.payloadHash, reviewer);

  const summaryBelief = await engine.assertBelief(
    {
      scopeId: SCOPE,
      kind: "summary",
      claimKey: "derived:trailhead-summary",
      content: "Trailhead may reserve the workshop for 4 hours through Friday.",
      derivedFrom: [oldEvidence.id, oldBelief.id],
      beliefId: "bl_summary_trailhead",
      metadata: { quotes: ["4 hours"] },
    },
    author,
  );
  await createKnowledgePage(engine, author, {
    scopeId: SCOPE,
    slug: "trailhead-operations",
    title: "Trailhead operations",
    sections: [
      {
        sectionKey: "reservation",
        heading: "Workshop reservation",
        body: "Trailhead workshop reservation: 4 hours.",
        derivedFromIds: [oldBelief.id],
        quotes: [],
      },
      {
        sectionKey: "projector-loan",
        heading: "Projector loan",
        body: projectorContent,
        derivedFromIds: [projector.id],
        quotes: [{ evidenceId: projector.id, quote: projectorContent }],
      },
    ],
  });
  const handoff = engine.createHandoff(
    {
      scopeId: SCOPE,
      toPrincipal: reader.principalId,
      beliefIds: [summaryBelief.id],
      handoffId: "handoff:trailhead-reader",
      note: "Resume the workshop booking",
    },
    author,
  );

  return {
    engine,
    fixture: {
      dbPath,
      scopeId: SCOPE,
      author,
      reviewer,
      reader,
      handbookEvidenceId: handbook.id,
      projectorEvidenceId: projector.id,
      oldEvidenceId: oldEvidence.id,
      oldBeliefId: oldBelief.id,
      summaryBeliefId: summaryBelief.id,
      handoffId: handoff.id,
      setClock,
    },
  };
}

describe("W53 a16 real-engine impact preview, submit, freshness and sync", () => {
  test("correction preview is read-only, preserves independent projector, commits in audit order and first-reads after reopen", async () => {
    const dbPath = tempDb();
    let { engine, fixture } = await seedFixture(dbPath, true);
    // Warm the recall cache before correction.
    await engine.recall({ scopeId: SCOPE, query: "workshop reservation 4 hours", k: 5 });
    fixture.setClock(CORRECTION);
    const auditBefore = engine.listAuditEntries(SCOPE).length;
    const writesBefore = engine.db.busyMetrics?.().totalWrites ?? 0;
    const preview = engine.previewImpact({
      scopeId: SCOPE,
      mutationKind: "correction",
      target: fixture.oldEvidenceId,
      subject: SUBJECT,
      setting: SETTING,
      value: "3",
      unit: "hours",
      expectedRevision: currentImpactRevisionForEngine(engine, SCOPE),
      validAt: CORRECTION,
      invalidAt: WINDOW_END,
      actorId: fixture.reviewer.principalId,
      producerId: fixture.author.principalId,
      repairPaused: true,
    });
    expect(validateImpactPreviewWire(preview)).toEqual([]);
    expect(preview.schema).toBe("cortex/impact-preview@1");
    expect(preview.readOnly).toBe(true);
    expect(preview.instruction).toBe(false);
    expect(engine.listAuditEntries(SCOPE).length).toBe(auditBefore);
    expect(engine.db.busyMetrics?.().totalWrites ?? 0).toBe(writesBefore);
    expect(preview.preserved.some((artifact) => artifact.id === "section:projector-loan" && artifact.independentlySupported)).toBe(true);
    expect(preview.affected.derivations.some((artifact) => artifact.id === "derived:trailhead-summary")).toBe(true);
    expect(preview.affected.pageFreshness.some((artifact) => artifact.id === "page:trailhead-operations#reservation")).toBe(true);
    expect(preview.affected.handoffs.some((artifact) => artifact.id === "handoff:trailhead-reader")).toBe(true);
    expect(preview.confirmation).toMatchObject({
      labelKey: "mutation.correction.label",
      confirmKey: "mutation.correction.confirm",
      requiresApproval: true,
    });

    const cancelledPreview = engine.previewImpact({
      scopeId: SCOPE,
      mutationKind: "archiving",
      target: "ev:request-trailhead",
      subject: SUBJECT,
      setting: SETTING,
      expectedRevision: currentImpactRevisionForEngine(engine, SCOPE),
      actorId: fixture.reviewer.principalId,
    });
    const cancelAudit = engine.listAuditEntries(SCOPE).length;
    const cancelResult = engine.cancelImpactPreview(cancelledPreview.previewId, fixture.reviewer.principalId);
    expect(cancelResult).toMatchObject({ ok: true, wrote: false, statusKey: "status.cancelled" });
    expect(engine.listAuditEntries(SCOPE).length).toBe(cancelAudit);
    const afterCancel = engine.confirmImpact(
      {
        previewId: cancelledPreview.previewId,
        scopeId: SCOPE,
        mutationKind: "archiving",
        targetId: "ev:request-trailhead",
        subject: SUBJECT,
        setting: SETTING,
        expectedRevision: cancelledPreview.revision,
        actorId: fixture.reviewer.principalId,
      },
      fixture.reviewer,
    );
    expect(afterCancel.ok).toBe(false);
    if (!afterCancel.ok) expect(afterCancel.code).toBe("impact.preview_cancelled");

    const confirmed = engine.confirmImpact(
      {
        previewId: preview.previewId,
        scopeId: SCOPE,
        mutationKind: "correction",
        targetId: fixture.oldEvidenceId,
        subject: SUBJECT,
        setting: SETTING,
        value: "3",
        unit: "hours",
        expectedRevision: preview.revision,
        actorId: fixture.reviewer.principalId,
      },
      fixture.reviewer,
    );
    expect(confirmed.ok).toBe(true);
    if (!confirmed.ok) throw new Error(`confirm failed ${confirmed.code}`);
    expect(confirmed.wrote).toBe(true);
    const audits = engine.listAuditEntries(SCOPE).slice(-4).map((entry) => entry.entryType);
    expect(audits).toEqual(["evidence.record", "belief.retract", "belief.assert", "belief.approve"]);
    const double = engine.confirmImpact(
      {
        previewId: preview.previewId,
        scopeId: SCOPE,
        mutationKind: "correction",
        targetId: fixture.oldEvidenceId,
        subject: SUBJECT,
        setting: SETTING,
        value: "3",
        unit: "hours",
        expectedRevision: preview.revision,
        actorId: fixture.reviewer.principalId,
      },
      fixture.reviewer,
    );
    expect(double.ok).toBe(false);
    if (!double.ok) expect(double.code).toBe("impact.preview_already_submitted");
    const verified = engine.verifyAuditChain();
    expect(verified.ok).toBe(true);

    const resolution = await engine.recall({
      scopeId: SCOPE,
      query: "How long can I reserve the workshop?",
      asOfValid: CORRECTION + 1000,
      asOfRecorded: CORRECTION + 1000,
      resolution: { subject: SUBJECT, setting: SETTING },
    });
    expect(resolution.resolution?.state).toBe("supported");
    expect(resolution.resolution?.reason).toBe("authorized_grant");
    expect(resolution.resolution?.conclusion).toMatchObject({ value: "3", unit: "hours" });
    expect(JSON.stringify(resolution.items)).not.toContain("4 hours through Friday");

    // Close and reopen SQLite with repair still paused; first read is zero-write.
    engine.close();
    const reopened = new CortexEngine({ dbPath, now: () => CORRECTION + 1000, repairPaused: true });
    engines.push(reopened);
    const auditReopen = reopened.listAuditEntries(SCOPE).length;
    const writesReopen = reopened.db.busyMetrics?.().totalWrites ?? 0;
    const firstRead = reopened.firstReadImpact({
      scopeId: SCOPE,
      subject: SUBJECT,
      setting: SETTING,
      asOfValid: CORRECTION + 1000,
      asOfRecorded: CORRECTION + 1000,
      repairPaused: true,
      warmCache: true,
    });
    expect(firstRead.wrote).toBe(false);
    expect(firstRead.resolutionValid).toBe(true);
    expect(firstRead.resolution?.conclusion).toMatchObject({ value: "3", unit: "hours" });
    expect(firstRead.visibleSnippets.some((snippet) => snippet.id === "section:projector-loan")).toBe(true);
    expect(firstRead.preservedIndependentIds).toContain("section:projector-loan");
    expect(firstRead.withheldSnippets.some((snippet) => snippet.id === "derived:trailhead-summary" && snippet.reason === "stale_pending_repair")).toBe(true);
    expect(firstRead.visibleSnippets.some((snippet) => /\b4 hours\b/u.test(snippet.text))).toBe(false);
    expect(firstRead.visibleSnippets.some((snippet) => /\b24 hours\b/u.test(snippet.text))).toBe(true);
    expect(reopened.listAuditEntries(SCOPE).length).toBe(auditReopen);
    expect(reopened.db.busyMetrics?.().totalWrites ?? 0).toBe(writesReopen);
  });

  test("stale submit, authorization-first on stale preview, and UI approved:true fail closed", async () => {
    const dbPath = tempDb();
    const { engine, fixture } = await seedFixture(dbPath, true);
    fixture.setClock(CORRECTION);
    const preview = engine.previewImpact({
      scopeId: SCOPE,
      mutationKind: "correction",
      target: fixture.oldEvidenceId,
      subject: SUBJECT,
      setting: SETTING,
      value: "3",
      unit: "hours",
      expectedRevision: currentImpactRevisionForEngine(engine, SCOPE),
      validAt: CORRECTION,
      invalidAt: WINDOW_END,
      actorId: fixture.reviewer.principalId,
      producerId: fixture.author.principalId,
      approved: true,
    });
    expect(validateImpactPreviewWire(preview)).toEqual([]);
    // A concurrent write makes the preview stale.
    await engine.recordEvidence(
      { scopeId: SCOPE, content: "An unrelated later note.", evidenceId: "ev:unrelated-later", cryptoShred: false },
      fixture.author,
    );
    const auditBefore = engine.listAuditEntries(SCOPE).length;
    const stale = engine.confirmImpact(
      {
        previewId: preview.previewId,
        scopeId: SCOPE,
        mutationKind: "correction",
        targetId: fixture.oldEvidenceId,
        subject: SUBJECT,
        setting: SETTING,
        value: "3",
        unit: "hours",
        expectedRevision: preview.revision,
        actorId: fixture.reviewer.principalId,
      },
      fixture.reviewer,
    );
    expect(stale.ok).toBe(false);
    if (!stale.ok) expect(stale.code).toBe("impact.preview_stale");
    expect(engine.listAuditEntries(SCOPE).length).toBe(auditBefore);

    // Unauthorized (or changed actor) on a STALE preview must be forbidden, not stale.
    const unauthorized = engine.confirmImpact({
      previewId: preview.previewId,
      actorId: fixture.reader.principalId,
    });
    expect(unauthorized.ok).toBe(false);
    if (!unauthorized.ok) expect(unauthorized.code).toBe("impact.preview_forbidden");
    const revoked = engine.confirmImpact({
      previewId: preview.previewId,
      actorId: fixture.reviewer.principalId,
      authorization: { authorized: false },
    });
    expect(revoked.ok).toBe(false);
    if (!revoked.ok) expect(revoked.code).toBe("impact.preview_forbidden");

    // approved:true alone without a real signed approval fails closed.
    const noSignerPreview = engine.previewImpact({
      scopeId: SCOPE,
      mutationKind: "forget",
      target: fixture.oldEvidenceId,
      subject: SUBJECT,
      setting: SETTING,
      expectedRevision: currentImpactRevisionForEngine(engine, SCOPE),
      actorId: fixture.reviewer.principalId,
      producerId: fixture.author.principalId,
      approved: true,
    });
    // remove every human/curator private signer from consideration by passing an agent only engine
    const agentEngine = new CortexEngine({ dbPath: tempDb(), now: () => CORRECTION, repairPaused: true });
    engines.push(agentEngine);
    const agent = generateKeypair("agent:only", "agent");
    agentEngine.registerPrincipal(agent);
    agentEngine.createScope({ id: SCOPE, name: "Trailhead", kind: "team" }, agent);
    const ev = await agentEngine.recordEvidence(
      { scopeId: SCOPE, content: "Erasable note with four hours.", evidenceId: "ev:erase-me", cryptoShred: false },
      agent,
    );
    const forgetPreview = agentEngine.previewImpact({
      scopeId: SCOPE,
      mutationKind: "forget",
      evidenceId: ev.id,
      subject: "subject:only",
      setting: "setting:only",
      expectedRevision: currentImpactRevisionForEngine(agentEngine, SCOPE),
      actorId: agent.principalId,
      producerId: agent.principalId,
      approved: true,
    });
    const auditsBeforeForget = agentEngine.listAuditEntries(SCOPE).length;
    const forgetConfirm = agentEngine.confirmImpact(
      {
        previewId: forgetPreview.previewId,
        scopeId: SCOPE,
        mutationKind: "forget",
        targetId: ev.id,
        subject: "subject:only",
        setting: "setting:only",
        expectedRevision: forgetPreview.revision,
        actorId: agent.principalId,
      },
      agent,
    );
    expect(forgetConfirm.ok).toBe(false);
    if (!forgetConfirm.ok) expect(["impact.preview_forbidden", "approval.self"]).toContain(forgetConfirm.code);
    expect(agentEngine.listAuditEntries(SCOPE).length).toBe(auditsBeforeForget);
    expect(noSignerPreview.previewId).toContain("forget");
  });

  test("expiry, archiving, revocation and forget previews/commits work on real engine and HTTP daemon", async () => {
    const dbPath = tempDb();
    const { engine, fixture } = await seedFixture(dbPath, true);
    fixture.setClock(CORRECTION);
    const server = createCortexHttpServer(engine, fixture.author, { curatorSigner: fixture.reviewer });
    try {
      const previewRes = await server.handle(
        new Request(`http://localhost/v1/impact/preview?scope=${encodeURIComponent(SCOPE)}`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            mutationKind: "archiving",
            target: fixture.oldEvidenceId,
            subject: SUBJECT,
            setting: SETTING,
            expectedRevision: currentImpactRevisionForEngine(engine, SCOPE),
            actorId: fixture.reviewer.principalId,
          }),
        }),
      );
      expect(previewRes.status).toBe(200);
      const previewBody = (await previewRes.json()) as Record<string, any>;
      expect(validateImpactPreviewWire(previewBody.preview)).toEqual([]);
      expect(previewBody.preview.mutationKind).toBe("archiving");
      expect(previewBody.preview.confirmation.requiresApproval).toBe(false);
      const confirmRes = await server.handle(
        new Request(`http://localhost/v1/impact/confirm?scope=${encodeURIComponent(SCOPE)}`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            previewId: previewBody.preview.previewId,
            scopeId: SCOPE,
            mutationKind: "archiving",
            targetId: fixture.oldEvidenceId,
            subject: SUBJECT,
            setting: SETTING,
            expectedRevision: previewBody.preview.revision,
            actorId: fixture.reviewer.principalId,
          }),
        }),
      );
      expect(confirmRes.status).toBe(200);
      const confirmBody = (await confirmRes.json()) as Record<string, any>;
      expect(confirmBody.ok).toBe(true);
      expect(engine.getEvidence(fixture.oldEvidenceId)?.status as string).toBe("archived");

      // Revocation through engine
      const revokePreview = engine.previewImpact({
        scopeId: SCOPE,
        mutationKind: "revocation",
        target: fixture.oldEvidenceId,
        subject: SUBJECT,
        setting: SETTING,
        expectedRevision: currentImpactRevisionForEngine(engine, SCOPE),
        validAt: CORRECTION,
        actorId: fixture.reviewer.principalId,
        producerId: fixture.author.principalId,
      });
      expect(validateImpactPreviewWire(revokePreview)).toEqual([]);
      const revoke = engine.confirmImpact(
        {
          previewId: revokePreview.previewId,
          scopeId: SCOPE,
          mutationKind: "revocation",
          targetId: fixture.oldEvidenceId,
          subject: SUBJECT,
          setting: SETTING,
          expectedRevision: revokePreview.revision,
          actorId: fixture.reviewer.principalId,
          producerId: fixture.author.principalId,
        },
        fixture.reviewer,
      );
      expect(revoke.ok).toBe(true);
      const afterRevoke = await engine.recall({
        scopeId: SCOPE,
        query: "workshop reservation",
        asOfValid: CORRECTION + 1000,
        asOfRecorded: CORRECTION + 1000,
        resolution: { subject: SUBJECT, setting: SETTING },
      });
      expect(afterRevoke.resolution?.state).toBe("supported");
      expect(afterRevoke.resolution?.reason).toBe("applicable_default");
      expect(afterRevoke.resolution?.conclusion?.value).toBe("2");
    } finally {
      await server.close();
    }
  });

  test("sync offline peer reports unknownOfflineCopies and transitions to acknowledgedCopies on real receipt", async () => {
    const scope = "scope:workshop:sync";
    let clock = CLOCK;
    const engineA = new CortexEngine({ now: () => clock });
    const engineB = new CortexEngine({ now: () => clock });
    engines.push(engineA, engineB);
    const signerA = generateKeypair("human:alice", "human");
    const signerB = generateKeypair("human:bob", "human");
    const reviewerA = generateKeypair("curator:sync-reviewer", "curator");
    engineA.registerPrincipal(signerA);
    engineA.registerPrincipal(reviewerA);
    engineB.registerPrincipal(signerB);
    engineA.createScope({ id: scope, name: "Sync", kind: "team" }, signerA);
    engineB.createScope({ id: scope, name: "Sync", kind: "team" }, signerB);
    const peers = new Map<string, { version: number; bundle: SyncBundle }>();
    const visibleReceipts: DeletionReceipt[] = [];
    const offline = new Set<string>();
    const seenVersions = new Map<string, Map<string, number>>();
    const seenReceipts = new Map<string, Set<string>>();
    let version = 0;
    class MemoryTransport implements SyncTransport {
      readonly kind = "memory";
      readonly name: string;
      readonly region = "eu-central-1";
      readonly scopeId = scope;
      readonly supportsReceipts = true;
      private readonly hub = { peers, offline };
      constructor(readonly replicaId: string) {
        this.name = `memory:${replicaId}`;
      }
      async push(bundle: SyncBundle): Promise<SyncPushOutcome> {
        if (offline.has(this.replicaId)) throw new Error("sync.offline");
        version += 1;
        peers.set(this.replicaId, { version, bundle: JSON.parse(JSON.stringify(bundle)) });
        return { seq: bundleWatermark(bundle), hash: bundleContentHash(bundle) };
      }
      async pull(): Promise<SyncPullOutcome> {
        if (offline.has(this.replicaId)) throw new Error("sync.offline");
        const bundles: PeerBundle[] = [];
        const seen = seenVersions.get(this.replicaId) ?? new Map<string, number>();
        seenVersions.set(this.replicaId, seen);
        let watermark = 0;
        for (const [peerId, entry] of peers) {
          if (peerId === this.replicaId) continue;
          watermark = Math.max(watermark, bundleWatermark(entry.bundle));
          if (entry.version <= (seen.get(peerId) ?? 0)) continue;
          seen.set(peerId, entry.version);
          bundles.push({
            peerReplicaId: peerId,
            seq: bundleWatermark(entry.bundle),
            bundle: JSON.parse(JSON.stringify(entry.bundle)),
          });
        }
        const seenIds = seenReceipts.get(this.replicaId) ?? new Set<string>();
        seenReceipts.set(this.replicaId, seenIds);
        const receipts: DeletionReceipt[] = [];
        for (const receipt of visibleReceipts) {
          if (receipt.replicaId === this.replicaId) continue;
          if (seenIds.has(receipt.receiptId)) continue;
          seenIds.add(receipt.receiptId);
          receipts.push(JSON.parse(JSON.stringify(receipt)));
        }
        return { bundles, receipts, watermark };
      }
      async publishReceipt(receipt: DeletionReceipt): Promise<boolean> {
        if (offline.has(this.replicaId)) throw new Error("sync.offline");
        if (!visibleReceipts.some((entry) => entry.receiptId === receipt.receiptId)) {
          visibleReceipts.push(JSON.parse(JSON.stringify(receipt)));
        }
        return true;
      }
    }
    const coordinatorA = new ReplicaSyncCoordinator({
      engine: engineA,
      replicaId: "replica-a",
      scopeId: scope,
      signer: signerA,
      transports: [new MemoryTransport("replica-a")],
      residency: { allowedRegions: ["eu-central-1"], requireSignedReceipts: true },
      peerPrincipals: [signerB],
      now: () => clock,
    });
    const coordinatorB = new ReplicaSyncCoordinator({
      engine: engineB,
      replicaId: "replica-b",
      scopeId: scope,
      signer: signerB,
      transports: [new MemoryTransport("replica-b")],
      residency: { allowedRegions: ["eu-central-1"], requireSignedReceipts: true },
      peerPrincipals: [signerA],
      now: () => clock,
    });
    const record = await engineA.recordEvidence(
      { scopeId: scope, content: "Workshop secret for project alpha: four hours.", cryptoShred: true, evidenceId: "ev:sync-secret" },
      signerA,
    );
    expect((await coordinatorA.run("push"))[0]?.errors).toEqual([]);
    expect((await coordinatorB.run("pull"))[0]?.errors).toEqual([]);
    expect(engineB.getEvidence(record.id)?.content).toContain("four hours");

    // B is offline; A previews a forget with local-only erasure claims.
    offline.add("replica-b");
    expect((await coordinatorA.run("push"))[0]?.errors).toEqual([]);
    const preview = engineA.previewImpact({
      scopeId: scope,
      mutationKind: "forget",
      evidenceId: record.id,
      subject: "project:alpha",
      setting: "workshop",
      expectedRevision: currentImpactRevisionForEngine(engineA, scope),
      actorId: reviewerA.principalId,
      producerId: signerA.principalId,
    });
    expect(validateImpactPreviewWire(preview)).toEqual([]);
    expect(preview.effects.remoteErasureClaimed).toBe(false);
    expect(preview.effects.localCertificateScope).toBe("local_store_only");
    expect(preview.effects.unknownOfflineCopies.map((copy) => copy.replicaId)).toContain("replica-b");
    expect(preview.effects.acknowledgedCopies).toEqual([]);
    expect(preview.affected.syncCopies.length).toBeGreaterThan(0);

    const confirmed = engineA.confirmImpact(
      {
        previewId: preview.previewId,
        scopeId: scope,
        mutationKind: "forget",
        targetId: record.id,
        subject: "project:alpha",
        setting: "workshop",
        expectedRevision: preview.revision,
        actorId: reviewerA.principalId,
        producerId: signerA.principalId,
      },
      reviewerA,
    );
    expect(confirmed.ok).toBe(true);
    if (!confirmed.ok) throw new Error(confirmed.code);
    // Offline B misses the tombstone; preview still reports unknown_offline.
    expect((await coordinatorA.run("push"))[0]?.errors).toEqual([]);
    expect((await coordinatorB.run("pull"))[0]?.errors.some((line) => line.includes("sync.offline"))).toBe(true);
    const previewOffline2 = engineA.previewImpact({
      scopeId: scope,
      mutationKind: "forget",
      evidenceId: record.id,
      subject: "project:alpha",
      setting: "workshop",
      expectedRevision: currentImpactRevisionForEngine(engineA, scope),
      actorId: signerA.principalId,
      producerId: signerA.principalId,
    });
    expect(previewOffline2.effects.unknownOfflineCopies.map((copy) => copy.replicaId)).toContain("replica-b");
    expect(previewOffline2.effects.acknowledgedCopies).toEqual([]);

    // Reconnect: B pulls the tombstone and publishes its signed receipt; A pulls and verifies it.
    offline.delete("replica-b");
    const reconnect = await coordinatorB.run("pull");
    expect(reconnect[0]?.tombstonesApplied).toBeGreaterThan(0);
    expect(reconnect[0]?.receiptsPublished).toBeGreaterThan(0);
    expect(engineB.getEvidence(record.id)?.status).toBe("retracted");
    const ackPull = await coordinatorA.run("pull");
    expect(ackPull[0]?.receiptsReceived).toBeGreaterThan(0);
    const previewAck = engineA.previewImpact({
      scopeId: scope,
      mutationKind: "forget",
      evidenceId: record.id,
      subject: "project:alpha",
      setting: "workshop",
      expectedRevision: currentImpactRevisionForEngine(engineA, scope),
      actorId: signerA.principalId,
      producerId: signerA.principalId,
    });
    expect(previewAck.effects.acknowledgedCopies.length).toBeGreaterThan(0);
    const acked = previewAck.effects.acknowledgedCopies.find((copy) => copy.replicaId === "replica-b");
    expect(acked?.receiptId).toBeTruthy();
    expect(acked?.status).toBe("acknowledged");
    expect(previewAck.effects.unknownOfflineCopies.some((copy) => copy.replicaId === "replica-b")).toBe(false);
    expect(previewAck.effects.remoteErasureClaimed).toBe(false);
    expect(previewAck.effects.localCertificateScope).toBe("local_store_only");
  });

  test("shared SDK local and HTTP wiring exposes preview, cancel, confirm and first-read", async () => {
    const dbPath = tempDb();
    const { engine, fixture } = await seedFixture(dbPath, true);
    fixture.setClock(CORRECTION);
    const server = createCortexHttpServer(engine, fixture.author, { curatorSigner: fixture.reviewer });
    try {
      const http = new CortexHttpClient({
        baseUrl: "http://localhost",
        fetch: (url, init) => server.handle(new Request(url, init)),
        maxRetries: 0,
      });
      const preview = await http.previewImpact({
        scopeId: SCOPE,
        mutationKind: "correction",
        target: fixture.oldEvidenceId,
        subject: SUBJECT,
        setting: SETTING,
        value: "3",
        unit: "hours",
        expectedRevision: currentImpactRevisionForEngine(engine, SCOPE),
        validAt: CORRECTION,
        invalidAt: WINDOW_END,
        actorId: fixture.reviewer.principalId,
        producerId: fixture.author.principalId,
      });
      expect(validateImpactPreviewWire(preview)).toEqual([]);
      const cancelled = await http.cancelImpactPreview(preview.previewId, fixture.reviewer.principalId);
      expect(cancelled).toMatchObject({ ok: true, wrote: false, statusKey: "status.cancelled" });
      let error: unknown;
      try {
        await http.confirmImpact({
          previewId: preview.previewId,
          scopeId: SCOPE,
          mutationKind: "correction",
          targetId: fixture.oldEvidenceId,
          subject: SUBJECT,
          setting: SETTING,
          value: "3",
          unit: "hours",
          expectedRevision: preview.revision,
          actorId: fixture.reviewer.principalId,
        });
      } catch (caught) {
        error = caught;
      }
      expect((error as { status?: number }).status).toBe(409);
      expect((error as { code?: string }).code).toBe("impact.preview_cancelled");

      const preview2 = await http.previewImpact({
        scopeId: SCOPE,
        mutationKind: "correction",
        target: fixture.oldEvidenceId,
        subject: SUBJECT,
        setting: SETTING,
        value: "3",
        unit: "hours",
        expectedRevision: currentImpactRevisionForEngine(engine, SCOPE),
        validAt: CORRECTION,
        invalidAt: WINDOW_END,
        actorId: fixture.reviewer.principalId,
        producerId: fixture.author.principalId,
      });
      const confirmed = await http.confirmImpact({
        previewId: preview2.previewId,
        scopeId: SCOPE,
        mutationKind: "correction",
        targetId: fixture.oldEvidenceId,
        subject: SUBJECT,
        setting: SETTING,
        value: "3",
        unit: "hours",
        expectedRevision: preview2.revision,
        actorId: fixture.reviewer.principalId,
      });
      expect(confirmed.ok).toBe(true);
      expect(confirmed.wrote).toBe(true);

      const local = createLocalCortex({
        identityPath: false,
        dbPath: tempDb(),
        principalId: "agent:sdk-local",
        curatorSigner: generateKeypair("curator:sdk-local", "curator"),
        repairPaused: true,
      });
      try {
        await local.createScope({ id: "scope:sdk", name: "SDK", kind: "team" });
        const record = await local.record({
          scopeId: "scope:sdk",
          content: "An SDK erasable request for 4 hours.",
          cryptoShred: false,
        });
        const localPreview = await local.previewImpact({
          scopeId: "scope:sdk",
          mutationKind: "archiving",
          target: record.id,
          subject: "subject:sdk",
          setting: "setting:sdk",
          expectedRevision: currentImpactRevisionForEngine(local.engine, "scope:sdk"),
          actorId: local.identity.principalId,
          producerId: local.identity.principalId,
        });
        expect(validateImpactPreviewWire(localPreview)).toEqual([]);
        const localConfirm = await local.confirmImpact({
          previewId: localPreview.previewId,
          actorId: local.identity.principalId,
          scopeId: "scope:sdk",
          mutationKind: "archiving",
          targetId: record.id,
          subject: "subject:sdk",
          setting: "setting:sdk",
          expectedRevision: localPreview.revision,
        });
        expect(localConfirm.ok).toBe(true);
        const firstRead = await local.firstReadImpact({
          scopeId: "scope:sdk",
          subject: "subject:sdk",
          setting: "setting:sdk",
          repairPaused: true,
        });
        expect(firstRead.wrote).toBe(false);
      } finally {
        local.close();
      }
    } finally {
      await server.close();
    }
  });

  test("expiry and forget through HTTP with approval and local-only erasure semantics", async () => {
    const dbPath = tempDb();
    const { engine, fixture } = await seedFixture(dbPath, true);
    fixture.setClock(CORRECTION);
    const server = createCortexHttpServer(engine, fixture.author, { curatorSigner: fixture.reviewer });
    try {
      // Expiry (no approval)
      const expiryRes = await server.handle(
        new Request(`http://localhost/v1/impact/preview?scope=${encodeURIComponent(SCOPE)}`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            mutationKind: "expiry",
            target: fixture.oldBeliefId,
            subject: SUBJECT,
            setting: SETTING,
            expectedRevision: currentImpactRevisionForEngine(engine, SCOPE),
            invalidAt: WINDOW_END,
            actorId: fixture.reviewer.principalId,
          }),
        }),
      );
      const expiryBody = (await expiryRes.json()) as Record<string, any>;
      expect(validateImpactPreviewWire(expiryBody.preview)).toEqual([]);
      expect(expiryBody.preview.approval).toBeUndefined();
      const expiryConfirm = await server.handle(
        new Request(`http://localhost/v1/impact/confirm?scope=${encodeURIComponent(SCOPE)}`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            previewId: expiryBody.preview.previewId,
            scopeId: SCOPE,
            mutationKind: "expiry",
            targetId: fixture.oldBeliefId,
            subject: SUBJECT,
            setting: SETTING,
            expectedRevision: expiryBody.preview.revision,
            actorId: fixture.reviewer.principalId,
          }),
        }),
      );
      expect(expiryConfirm.status).toBe(200);

      // Forget (approval bound through governed signed belief.approve)
      const forgetRes = await server.handle(
        new Request(`http://localhost/v1/impact/preview?scope=${encodeURIComponent(SCOPE)}`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            mutationKind: "forget",
            evidenceId: fixture.oldEvidenceId,
            subject: SUBJECT,
            setting: SETTING,
            expectedRevision: currentImpactRevisionForEngine(engine, SCOPE),
            actorId: fixture.reviewer.principalId,
          }),
        }),
      );
      const forgetBody = (await forgetRes.json()) as Record<string, any>;
      expect(validateImpactPreviewWire(forgetBody.preview)).toEqual([]);
      expect(forgetBody.preview.effects.localVerified.deletedLocal).toBe(true);
      expect(forgetBody.preview.effects.localVerified.certificate).toBeTruthy();
      expect(forgetBody.preview.effects.remoteErasureClaimed).toBe(false);
      expect(forgetBody.preview.effects.localCertificateScope).toBe("local_store_only");
      const forgetConfirm = await server.handle(
        new Request(`http://localhost/v1/impact/confirm?scope=${encodeURIComponent(SCOPE)}`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            previewId: forgetBody.preview.previewId,
            scopeId: SCOPE,
            mutationKind: "forget",
            targetId: fixture.oldEvidenceId,
            subject: SUBJECT,
            setting: SETTING,
            expectedRevision: forgetBody.preview.revision,
            actorId: fixture.reviewer.principalId,
          }),
        }),
      );
      expect(forgetConfirm.status).toBe(200);
      expect(engine.getEvidence(fixture.oldEvidenceId)?.status).toBe("retracted");
    } finally {
      await server.close();
    }
  });
});
