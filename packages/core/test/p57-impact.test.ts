/**
 * Wave 57 §4 — generic impact preview/confirmation guards.
 *
 * Pinned contracts:
 *  1. Omitted target/subject/setting/value/unit/expectedRevision fail closed
 *     with typed error codes; no request falls back to demo subject, setting,
 *     value or unit strings.
 *  2. Generic summaries surface exact scope, affected beliefs/pages/skills,
 *     surviving independent neighbor support, paused-repair stale flags and
 *     local-only versus acknowledged remote-replica status.
 *  3. Stale revision submission fails with zero writes; cancellation leaves
 *     records and audits untouched; racing permission revocation blocks
 *     confirmation before commit.
 *  4. A non-demo coding-policy revocation preserves neighboring independent
 *     support on the real engine.
 *  5. Inspector generic controls render the full approval signer, full payload
 *     hash, coverage proof status and surviving support without demo defaults.
 */

import { afterEach, describe, expect, test } from "bun:test";

import {
  CortexEngine,
  DECISION_STATEMENT_SCHEMA,
  decisionContent,
  generateKeypair,
  type PrincipalKeypair,
} from "../src/index.ts";
import {
  acknowledgedReceiptsFromRows,
  buildGenericImpactSummary,
  cancelGenericImpactForEngine,
  checkConfirmPreconditions,
  confirmGenericImpactForEngine,
  currentImpactRevisionForEngine,
  previewGenericImpactForEngine,
  staleFlagIdsFromRows,
  syncEffectsToRecords,
  validateGenericImpactConfirmRequest,
  validateGenericImpactPreviewRequest,
} from "../src/p57-impact-guard.ts";
import {
  buildGenericImpactConfirmPayload,
  buildGenericImpactFormViewModel,
  buildGenericImpactPreviewPayload,
  validateGenericImpactForm,
} from "../../../apps/inspector/src/p57-impact-controls.ts";

const CLOCK = Date.UTC(2026, 11, 24, 12, 0, 0);
const SCOPE = "scope:repo:atlas";
const SUBJECT = "policy:duration-export";
const SETTING = "exporter-duration-unit";
const OLD_EVIDENCE_ID = "ev:atlas-legacy-exception";
const OLD_BELIEF_ID = "belief:atlas-legacy-exception";
const OLD_CONTENT =
  "Compatibility exception: src/legacy/export.ts may emit seconds until Friday.";
const NEIGHBOR_CONTENT =
  "Default exporter emits durations in milliseconds for src/core/export.ts.";

const engines: CortexEngine[] = [];
afterEach(() => {
  while (engines.length > 0) {
    try {
      engines.pop()?.close();
    } catch {
      /* already closed */
    }
  }
});

function deepFreeze<T>(value: T): T {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value as Record<string, unknown>)) deepFreeze(child);
  }
  return value;
}

interface CodingFixture {
  engine: CortexEngine;
  clock: { value: number };
  agent: PrincipalKeypair;
  reviewer: PrincipalKeypair;
  reader: PrincipalKeypair;
  oldEvidenceId: string;
  oldBeliefId: string;
  neighborEvidenceId: string;
  neighborSectionId: string;
  neighborBridgeId: string;
  summaryBeliefId: string;
  revision: string;
}

async function seedCodingFixture(): Promise<CodingFixture> {
  const clock = { value: CLOCK };
  const engine = new CortexEngine({ now: () => clock.value, repairPaused: true });
  engines.push(engine);
  const agent = generateKeypair("agent:atlas-bot", "agent");
  const reviewer = generateKeypair("curator:atlas-maintainer", "curator");
  const reader = generateKeypair("human:atlas-reader", "human");
  for (const principal of [agent, reviewer, reader]) engine.registerPrincipal(principal);
  engine.createScope({ id: SCOPE, name: "Atlas repository", kind: "team" }, reviewer);

  const oldEvidence = await engine.recordEvidence(
    {
      scopeId: SCOPE,
      content: OLD_CONTENT,
      sourceUri: "repo://atlas/decisions/legacy-exporter",
      sourceClass: "coding_policy",
      evidenceId: OLD_EVIDENCE_ID,
      cryptoShred: false,
      validAt: 0,
      recordedAt: CLOCK,
      integrity: "verified_internal",
      metadata: {
        role: "grant",
        subject: SUBJECT,
        setting: SETTING,
        target: "exception:legacy-exporter",
      },
    },
    reviewer,
  );
  const neighborEvidence = await engine.recordEvidence(
    {
      scopeId: SCOPE,
      content: NEIGHBOR_CONTENT,
      sourceUri: "repo://atlas/docs/export-units",
      sourceClass: "coding_policy",
      evidenceId: "ev:atlas-default-ms",
      cryptoShred: false,
      validAt: 0,
      recordedAt: CLOCK,
      integrity: "verified_internal",
      metadata: { role: "default", subject: "*", setting: SETTING },
    },
    reviewer,
  );

  const oldStatement = {
    schema: DECISION_STATEMENT_SCHEMA,
    reference: "exception:legacy-exporter",
    role: "grant" as const,
    subject: SUBJECT,
    setting: SETTING,
    value: "seconds",
    unit: "duration",
    validAt: 0,
  };
  const oldBelief = await engine.assertBelief(
    {
      scopeId: SCOPE,
      kind: "fact",
      claimKey: `${SUBJECT}#${SETTING}`,
      content: decisionContent(oldStatement),
      derivedFrom: [oldEvidence.id],
      quotes: [OLD_CONTENT],
      validAt: 0,
      beliefId: OLD_BELIEF_ID,
      metadata: {
        role: "grant",
        subject: SUBJECT,
        setting: SETTING,
        target: "exception:legacy-exporter",
      },
    },
    agent,
  );
  engine.approveBelief(oldBelief.id, oldBelief.payloadHash, reviewer);

  const summaryBelief = await engine.assertBelief(
    {
      scopeId: SCOPE,
      kind: "summary",
      claimKey: "derived:atlas-duration-summary",
      content: "Legacy exporter may emit seconds under the compatibility exception.",
      derivedFrom: [oldEvidence.id, oldBelief.id],
      beliefId: "bl_atlas_duration_summary",
    },
    agent,
  );

  // Independently supported neighboring derivation in a non-demo coding domain.
  const neighborBridge = await engine.assertBelief(
    {
      scopeId: SCOPE,
      kind: "fact",
      claimKey: "derived:atlas-neighbor-support",
      content:
        "Default exporter unit stays milliseconds while the legacy exception is bounded by policy.",
      derivedFrom: [oldEvidence.id, neighborEvidence.id],
      beliefId: "bl_atlas_neighbor_bridge",
    },
    agent,
  );

  await engine.assertBelief(
    {
      scopeId: SCOPE,
      kind: "summary",
      claimKey: "page:atlas-exporter#legacy-exception",
      content: "Legacy exporter exception emits seconds.",
      derivedFrom: [oldEvidence.id],
      validAt: 0,
      beliefId: "belief:atlas-page-legacy",
      metadata: {
        pageSlug: "atlas-exporter",
        pageTitle: "Atlas exporter",
        sectionKey: "legacy-exception",
        heading: "Legacy exception",
        pageOrder: 0,
        pageSection: true,
        derivedFromIds: [oldEvidence.id],
      },
    },
    agent,
  );
  await engine.assertBelief(
    {
      scopeId: SCOPE,
      kind: "summary",
      claimKey: "page:atlas-exporter#default-unit",
      content: "Default exporter unit is milliseconds.",
      derivedFrom: [neighborEvidence.id],
      validAt: 0,
      beliefId: "belief:atlas-page-neighbor",
      metadata: {
        pageSlug: "atlas-exporter",
        pageTitle: "Atlas exporter",
        sectionKey: "default-unit",
        heading: "Default unit",
        pageOrder: 1,
        pageSection: true,
        derivedFromIds: [neighborEvidence.id],
        independentlySupported: true,
      },
    },
    agent,
  );

  engine.createHandoff(
    {
      scopeId: SCOPE,
      toPrincipal: reader.principalId,
      beliefIds: [summaryBelief.id],
      handoffId: "handoff:atlas-resume",
      note: "Resume the exporter change",
    },
    agent,
  );

  return {
    engine,
    clock,
    agent,
    reviewer,
    reader,
    oldEvidenceId: oldEvidence.id,
    oldBeliefId: oldBelief.id,
    neighborEvidenceId: neighborEvidence.id,
    neighborSectionId: "page:atlas-exporter#default-unit",
    neighborBridgeId: "derived:atlas-neighbor-support",
    summaryBeliefId: "derived:atlas-duration-summary",
    revision: currentImpactRevisionForEngine(engine, SCOPE),
  };
}

function baseCorrectionRequest(revision: string, overrides: Record<string, unknown> = {}) {
  return {
    scopeId: SCOPE,
    mutationKind: "correction",
    targetId: OLD_EVIDENCE_ID,
    subject: SUBJECT,
    setting: SETTING,
    value: "milliseconds",
    unit: "duration",
    expectedRevision: revision,
    actorId: "curator:atlas-maintainer",
    ...overrides,
  };
}

describe("p57 generic impact request validation", () => {
  test("accepts explicit generic coordinates and rejects every omitted required field with typed codes", () => {
    const revision = "scope:repo:atlas@42";
    const valid = validateGenericImpactPreviewRequest(
      baseCorrectionRequest(revision),
      { currentRevision: revision },
    );
    expect(valid.ok).toBe(true);
    if (!valid.ok) throw new Error("expected valid generic preview");
    expect(valid.request.scopeId).toBe(SCOPE);
    expect(valid.request.mutationKind).toBe("correction");
    expect(valid.request.targetId).toBe(OLD_EVIDENCE_ID);
    expect(valid.request.subject).toBe(SUBJECT);
    expect(valid.request.setting).toBe(SETTING);
    expect(valid.request.value).toBe("milliseconds");
    expect(valid.request.unit).toBe("duration");
    expect(valid.request.expectedRevision).toBe(revision);
    const serialized = JSON.stringify(valid.request);
    expect(serialized).not.toContain("workshop:main-hall");
    expect(serialized).not.toContain("reservation-duration");
    expect(valid.request.value).not.toBe("3");
    expect(valid.request.unit).not.toBe("hours");

    const omit = (field: string) => {
      const clone: Record<string, unknown> = { ...baseCorrectionRequest(revision) };
      delete clone[field];
      return validateGenericImpactPreviewRequest(clone, { currentRevision: revision });
    };

    const missingTarget = omit("targetId");
    expect(missingTarget.ok).toBe(false);
    if (!missingTarget.ok) {
      expect(missingTarget.code).toBe("missing_target");
      expect(missingTarget.errors.some((entry) => entry.code === "missing_target")).toBe(true);
    }

    const missingSubject = omit("subject");
    expect(missingSubject.ok).toBe(false);
    if (!missingSubject.ok) expect(missingSubject.code).toBe("missing_subject");

    const missingSetting = omit("setting");
    expect(missingSetting.ok).toBe(false);
    if (!missingSetting.ok) expect(missingSetting.code).toBe("missing_setting");

    const missingValue = omit("value");
    expect(missingValue.ok).toBe(false);
    if (!missingValue.ok) expect(missingValue.code).toBe("missing_value");

    const missingUnit = omit("unit");
    expect(missingUnit.ok).toBe(false);
    if (!missingUnit.ok) {
      expect(missingUnit.code).toBe("missing_value");
      expect(missingUnit.fields).toContain("unit");
    }

    const missingRevision = omit("expectedRevision");
    expect(missingRevision.ok).toBe(false);
    if (!missingRevision.ok) expect(missingRevision.code).toBe("missing_expected_revision");

    const conflict = validateGenericImpactPreviewRequest(baseCorrectionRequest(revision), {
      currentRevision: "scope:repo:atlas@43",
    });
    expect(conflict.ok).toBe(false);
    if (!conflict.ok) expect(conflict.code).toBe("revision_conflict");
  });

  test("confirmation requires explicit coordinates/previewId/expectedRevision and rejects revision conflict", () => {
    const revision = "scope:repo:atlas@42";
    const confirmValid = validateGenericImpactConfirmRequest(
      {
        ...baseCorrectionRequest(revision),
        previewId: "preview:correction:atlas:1",
      },
      { previewRevision: revision },
    );
    expect(confirmValid.ok).toBe(true);
    if (!confirmValid.ok) throw new Error("expected valid generic confirmation");
    expect(confirmValid.request.previewId).toBe("preview:correction:atlas:1");

    const missingTarget = validateGenericImpactConfirmRequest({
      ...baseCorrectionRequest(revision),
      previewId: "preview:correction:atlas:1",
      targetId: undefined,
    });
    expect(missingTarget.ok).toBe(false);
    if (!missingTarget.ok) expect(missingTarget.code).toBe("missing_target");

    const missingValue = validateGenericImpactConfirmRequest({
      ...baseCorrectionRequest(revision),
      previewId: "preview:correction:atlas:1",
      value: undefined,
    });
    expect(missingValue.ok).toBe(false);
    if (!missingValue.ok) expect(missingValue.code).toBe("missing_value");

    const missingRevision = validateGenericImpactConfirmRequest({
      ...baseCorrectionRequest(revision),
      previewId: "preview:correction:atlas:1",
      expectedRevision: undefined,
    });
    expect(missingRevision.ok).toBe(false);
    if (!missingRevision.ok) expect(missingRevision.code).toBe("missing_expected_revision");

    const noPreview = validateGenericImpactConfirmRequest(baseCorrectionRequest(revision));
    expect(noPreview.ok).toBe(false);
    if (!noPreview.ok) expect(noPreview.code).toBe("missing_preview_id");

    const conflict = validateGenericImpactConfirmRequest(
      {
        ...baseCorrectionRequest(revision),
        previewId: "preview:correction:atlas:1",
      },
      { previewRevision: "scope:repo:atlas@41" },
    );
    expect(conflict.ok).toBe(false);
    if (!conflict.ok) expect(conflict.code).toBe("revision_conflict");
  });

  test("revocation and retraction are generic and do not require demo value/unit fallbacks", () => {
    const revision = "scope:repo:atlas@9";
    const revocation = validateGenericImpactPreviewRequest({
      scopeId: SCOPE,
      mutationKind: "revocation",
      targetId: OLD_EVIDENCE_ID,
      subject: SUBJECT,
      setting: SETTING,
      expectedRevision: revision,
    });
    expect(revocation.ok).toBe(true);
    if (revocation.ok) {
      expect(revocation.request.mutationKind).toBe("revocation");
      expect(revocation.request.value).toBeUndefined();
      expect(revocation.request.unit).toBeUndefined();
    }

    const retraction = validateGenericImpactPreviewRequest({
      scopeId: SCOPE,
      mutationKind: "retraction",
      targetId: OLD_BELIEF_ID,
      subject: SUBJECT,
      setting: SETTING,
      expectedRevision: revision,
    });
    expect(retraction.ok).toBe(true);
    if (retraction.ok) {
      expect(retraction.request.requestedMutationKind).toBe("retraction");
      expect(retraction.request.mutationKind).toBe("revocation");
      expect(retraction.request.retraction).toBe(true);
    }
  });
});

describe("p57 generic impact summary", () => {
  test("surfaces exact scope, affected beliefs/pages/skills, surviving support, stale flags and acknowledged peer receipts", () => {
    const payloadHash = "a".repeat(64);
    const auditHash = "b".repeat(64);
    const projection = deepFreeze({
      scopeId: "scope:repo:atlas",
      revision: "scope:repo:atlas@12",
      mutationKind: "revocation",
      subject: SUBJECT,
      setting: SETTING,
      affected: {
        derivations: [
          { id: "derived:atlas-duration-summary", kind: "derivation", description: "old summary" },
        ],
        pageFreshness: [
          {
            id: "page:atlas-exporter#legacy-exception",
            kind: "page_section",
            description: "Legacy exception",
          },
        ],
        skillChecks: [
          { id: "skill:atlas-lint@1.0.0", kind: "compiled_skill", description: "lint skill" },
        ],
        handoffs: [{ id: "handoff:atlas-resume", kind: "handoff" }],
        syncCopies: [],
      },
      preserved: [
        {
          id: "page:atlas-exporter#default-unit",
          kind: "page_section",
          independentlySupported: true,
          description: "Default unit",
        },
      ],
      repairPaused: true,
      stalePendingRepair: ["derived:atlas-duration-summary"],
      effects: {
        localVerified: { changedIds: ["ev:atlas-replacement"], deletedLocal: false },
        acknowledgedCopies: [
          {
            replicaId: "replica-b",
            status: "acknowledged",
            receiptId: "receipt:replica-b:1",
          },
        ],
        unknownOfflineCopies: [{ replicaId: "replica-c", status: "unknown_offline" }],
        remoteErasureClaimed: false,
        localCertificateScope: "local_store_only",
      },
      approval: {
        approverId: "curator:atlas-maintainer",
        approverKind: "curator",
        payloadHash,
        auditHash,
        approvedAt: CLOCK,
      },
    });

    const summary = buildGenericImpactSummary(projection);
    expect(summary.scopeId).toBe("scope:repo:atlas");
    expect(summary.revision).toBe("scope:repo:atlas@12");
    expect(summary.affectedBeliefs).toContain("derived:atlas-duration-summary");
    expect(summary.affectedPages).toContain("page:atlas-exporter#legacy-exception");
    expect(summary.affectedSkills).toContain("skill:atlas-lint@1.0.0");
    expect(summary.affectedHandoffs).toContain("handoff:atlas-resume");
    expect(summary.survivingSupport).toContain("page:atlas-exporter#default-unit");
    expect(summary.independentlySurvivingSupport).toContain("page:atlas-exporter#default-unit");
    expect(summary.repairPaused).toBe(true);
    expect(summary.pausedRepairStaleFlags).toContain("derived:atlas-duration-summary");
    expect(summary.stalePendingRepairDetails[0]).toMatchObject({
      artifactId: "derived:atlas-duration-summary",
      reason: "stale_pending_repair",
      repairPaused: true,
    });
    expect(summary.remoteReplicaStatus.status).toBe("acknowledged_peer_receipts");
    expect(summary.remoteReplicaStatus.localStoreOnly).toBe(false);
    expect(summary.acknowledgedPeerReceipts[0]).toMatchObject({
      replicaId: "replica-b",
      receiptId: "receipt:replica-b:1",
    });
    expect(summary.unknownOfflinePeers).toEqual(["replica-c"]);
    expect(summary.remoteErasureClaimed).toBe(false);
    expect(summary.localCertificateScope).toBe("local_store_only");
    expect(summary.approval).toMatchObject({
      present: true,
      signerPrincipalId: "curator:atlas-maintainer",
      signerKind: "curator",
      payloadHash,
      auditHash,
    });
  });

  test("reports local_store_only when no acknowledged peer receipt exists and reads pure projection retained support", () => {
    const projection = deepFreeze({
      scopeId: "scope:repo:atlas",
      revision: "scope:repo:atlas@5",
      mutation: {
        kind: "revocation",
        directWithdrawnIds: ["evidence:legacy"],
        withdrawnIds: ["belief:old", "evidence:legacy"],
      },
      sections: {
        retained: [
          {
            pageSlug: "atlas-exporter",
            sectionKey: "default-unit",
            beliefId: "belief:neighbor",
            status: "retained",
            reason: "independent_support",
          },
        ],
        withdrawn: [
          {
            pageSlug: "atlas-exporter",
            sectionKey: "legacy-exception",
            beliefId: "belief:old",
            status: "withdrawn",
            reason: "support_withdrawn",
          },
        ],
      },
      skills: {
        retained: [
          {
            slug: "atlas-lint",
            beliefId: "belief:neighbor",
            claimKey: "policy#unit",
            status: "retained",
            reason: "independent_support",
          },
        ],
        withdrawn: [
          {
            slug: "atlas-lint",
            beliefId: "belief:old",
            claimKey: "policy#unit-old",
            status: "withdrawn",
            reason: "support_withdrawn",
          },
        ],
        artifacts: [{ slug: "atlas-lint", stale: true, retainedRules: 1, withdrawnRules: 1 }],
      },
      copies: { verifiedLocal: [], acknowledged: [], unknown: [], offline: [] },
      deletion: {
        localCertificatePresent: false,
        localCertificateApplies: false,
        localErasureVerified: false,
        remoteErasureClaimed: false,
      },
      repairPaused: true,
      withheldSnippets: [
        { id: "derived:atlas-duration-summary", reason: "stale_pending_repair" },
      ],
    });

    const summary = buildGenericImpactSummary(projection);
    expect(summary.scopeId).toBe("scope:repo:atlas");
    expect(summary.affectedBeliefs).toContain("belief:old");
    expect(summary.affectedPages).toContain("atlas-exporter#legacy-exception");
    expect(summary.affectedSkills).toContain("atlas-lint:belief:old");
    expect(summary.survivingSupport).toContain("atlas-exporter#default-unit");
    expect(summary.independentlySurvivingSupport).toContain("atlas-exporter#default-unit");
    expect(summary.pausedRepairStaleFlags).toContain("derived:atlas-duration-summary");
    expect(summary.remoteReplicaStatus.status).toBe("local_store_only");
    expect(summary.remoteReplicaStatus.localStoreOnly).toBe(true);
    expect(summary.remoteReplicaStatus.acknowledgedPeers).toEqual([]);
    expect(summary.localCertificateScope).toBe("local_store_only");
    expect(summary.remoteErasureClaimed).toBe(false);
  });
});

describe("p57 real-engine lifecycle", () => {
  test("stale revision submit fails cleanly with zero writes", async () => {
    const fixture = await seedCodingFixture();
    const { engine } = fixture;
    const revision = fixture.revision;
    const previewResult = previewGenericImpactForEngine(
      engine,
      {
        scopeId: SCOPE,
        mutationKind: "archiving",
        targetId: fixture.oldEvidenceId,
        subject: SUBJECT,
        setting: SETTING,
        expectedRevision: revision,
        actorId: fixture.reviewer.principalId,
        producerId: fixture.agent.principalId,
      },
      fixture.reviewer,
    );
    expect(previewResult.ok).toBe(true);
    if (!previewResult.ok) throw new Error(previewResult.message);

    // Concurrent unrelated write makes the preview stale.
    await engine.recordEvidence(
      {
        scopeId: SCOPE,
        content: "Unrelated follow-up note for src/docs/readme.md.",
        evidenceId: "ev:atlas-unrelated-note",
        cryptoShred: false,
      },
      fixture.agent,
    );
    const staleRevision = currentImpactRevisionForEngine(engine, SCOPE);
    expect(staleRevision).not.toBe(revision);

    const precheck = checkConfirmPreconditions({
      expectedRevision: revision,
      currentRevision: staleRevision,
      actorPrincipalId: fixture.reviewer.principalId,
      authorizedPrincipalIds: [fixture.reviewer.principalId],
    });
    expect(precheck.ok).toBe(false);
    if (!precheck.ok) expect(precheck.code).toBe("revision_conflict");

    const auditsBefore = engine.listAuditEntries(SCOPE).length;
    const confirmInput = {
      previewId: previewResult.preview.previewId,
      scopeId: SCOPE,
      mutationKind: "archiving",
      targetId: fixture.oldEvidenceId,
      subject: SUBJECT,
      setting: SETTING,
      expectedRevision: revision,
      actorId: fixture.reviewer.principalId,
    };
    const blocked = confirmGenericImpactForEngine(engine, confirmInput, fixture.reviewer, {
      preview: previewResult.preview,
      previewRevision: previewResult.preview.revision,
      previewDigest: previewResult.preview.digest,
      authorizedPrincipalIds: [fixture.reviewer.principalId],
      actorPrincipalId: fixture.reviewer.principalId,
    });
    expect(blocked.ok).toBe(false);
    if (!blocked.ok) {
      expect(blocked.code).toBe("revision_conflict");
      expect(blocked.wrote).toBe(false);
    }
    expect(engine.listAuditEntries(SCOPE).length).toBe(auditsBefore);

    // The engine itself also rejects the stale preview cleanly.
    const engineConfirm = engine.confirmImpact(previewResult.preview.previewId, fixture.reviewer);
    expect(engineConfirm.ok).toBe(false);
    if (!engineConfirm.ok) expect(engineConfirm.code).toBe("impact.preview_stale");
    expect(engine.listAuditEntries(SCOPE).length).toBe(auditsBefore);
  });

  test("cancel leaves state untouched and blocks later confirm", async () => {
    const fixture = await seedCodingFixture();
    const { engine } = fixture;
    const revision = fixture.revision;
    const previewResult = previewGenericImpactForEngine(
      engine,
      {
        scopeId: SCOPE,
        mutationKind: "archiving",
        targetId: fixture.oldEvidenceId,
        subject: SUBJECT,
        setting: SETTING,
        expectedRevision: revision,
        actorId: fixture.reviewer.principalId,
        producerId: fixture.agent.principalId,
      },
      fixture.reviewer,
    );
    expect(previewResult.ok).toBe(true);
    if (!previewResult.ok) throw new Error(previewResult.message);

    const auditsBefore = engine.listAuditEntries(SCOPE).length;
    const evidenceBefore = engine.listEvidence(SCOPE, true, true).length;
    const beliefsBefore = engine.listBeliefs(SCOPE, true).length;
    const revisionBefore = currentImpactRevisionForEngine(engine, SCOPE);

    const cancelled = cancelGenericImpactForEngine(
      engine,
      previewResult.preview.previewId,
      fixture.reviewer.principalId,
    );
    expect(cancelled).toMatchObject({
      ok: true,
      wrote: false,
      statusKey: "status.cancelled",
    });
    expect(engine.listAuditEntries(SCOPE).length).toBe(auditsBefore);
    expect(engine.listEvidence(SCOPE, true, true).length).toBe(evidenceBefore);
    expect(engine.listBeliefs(SCOPE, true).length).toBe(beliefsBefore);
    expect(currentImpactRevisionForEngine(engine, SCOPE)).toBe(revisionBefore);

    const afterCancel = confirmGenericImpactForEngine(
      engine,
      {
        previewId: previewResult.preview.previewId,
        scopeId: SCOPE,
        mutationKind: "archiving",
        targetId: fixture.oldEvidenceId,
        subject: SUBJECT,
        setting: SETTING,
        expectedRevision: revision,
        actorId: fixture.reviewer.principalId,
      },
      fixture.reviewer,
      {
        preview: previewResult.preview,
        previewRevision: previewResult.preview.revision,
        previewDigest: previewResult.preview.digest,
        authorizedPrincipalIds: [fixture.reviewer.principalId],
        actorPrincipalId: fixture.reviewer.principalId,
      },
    );
    expect(afterCancel.ok).toBe(false);
    if (!afterCancel.ok) {
      expect(afterCancel.code).toBe("impact.preview_cancelled");
      expect(afterCancel.wrote).toBe(false);
    }
    expect(engine.listAuditEntries(SCOPE).length).toBe(auditsBefore);
    expect(engine.listEvidence(SCOPE, true, true).length).toBe(evidenceBefore);
    expect(engine.listBeliefs(SCOPE, true).length).toBe(beliefsBefore);
  });

  test("racing permission revocation blocks confirm before commit", async () => {
    const fixture = await seedCodingFixture();
    const { engine } = fixture;
    const revision = fixture.revision;
    const previewResult = previewGenericImpactForEngine(
      engine,
      {
        scopeId: SCOPE,
        mutationKind: "archiving",
        targetId: fixture.oldEvidenceId,
        subject: SUBJECT,
        setting: SETTING,
        expectedRevision: revision,
        actorId: fixture.reviewer.principalId,
        producerId: fixture.agent.principalId,
      },
      fixture.reviewer,
    );
    expect(previewResult.ok).toBe(true);
    if (!previewResult.ok) throw new Error(previewResult.message);

    const allowed = checkConfirmPreconditions({
      expectedRevision: revision,
      currentRevision: revision,
      actorPrincipalId: fixture.reviewer.principalId,
      authorizedPrincipalIds: [fixture.reviewer.principalId, fixture.reader.principalId],
    });
    expect(allowed.ok).toBe(true);

    const revoked = checkConfirmPreconditions({
      expectedRevision: revision,
      currentRevision: revision,
      actorPrincipalId: fixture.reviewer.principalId,
      authorizedPrincipalIds: [fixture.reader.principalId],
    });
    expect(revoked.ok).toBe(false);
    if (!revoked.ok) {
      expect(revoked.code).toBe("permission_revoked");
      expect(revoked.reason).toBe("actor_not_authorized");
    }

    const auditsBefore = engine.listAuditEntries(SCOPE).length;
    const blocked = confirmGenericImpactForEngine(
      engine,
      {
        previewId: previewResult.preview.previewId,
        scopeId: SCOPE,
        mutationKind: "archiving",
        targetId: fixture.oldEvidenceId,
        subject: SUBJECT,
        setting: SETTING,
        expectedRevision: revision,
        actorId: fixture.reviewer.principalId,
      },
      fixture.reviewer,
      {
        preview: previewResult.preview,
        previewRevision: previewResult.preview.revision,
        previewDigest: previewResult.preview.digest,
        authorizedPrincipalIds: [fixture.reader.principalId],
        actorPrincipalId: fixture.reviewer.principalId,
      },
    );
    expect(blocked.ok).toBe(false);
    if (!blocked.ok) {
      expect(blocked.code).toBe("permission_revoked");
      expect(blocked.wrote).toBe(false);
    }
    expect(engine.listAuditEntries(SCOPE).length).toBe(auditsBefore);

    // The engine also fails closed for a racing authorization flag.
    const engineBlocked = engine.confirmImpact(
      {
        previewId: previewResult.preview.previewId,
        actorId: fixture.reviewer.principalId,
        authorization: { authorized: false },
      },
      fixture.reviewer,
    );
    expect(engineBlocked.ok).toBe(false);
    if (!engineBlocked.ok) expect(engineBlocked.code).toBe("impact.preview_forbidden");
    expect(engine.listAuditEntries(SCOPE).length).toBe(auditsBefore);
  });

  test("non-demo coding policy revocation preserves neighboring independent support", async () => {
    const fixture = await seedCodingFixture();
    const { engine } = fixture;
    const revision = fixture.revision;
    const request = {
      scopeId: SCOPE,
      mutationKind: "revocation",
      targetId: fixture.oldEvidenceId,
      subject: SUBJECT,
      setting: SETTING,
      expectedRevision: revision,
      actorId: fixture.reviewer.principalId,
      producerId: fixture.agent.principalId,
      validAt: CLOCK + 1000,
    };
    const validation = validateGenericImpactPreviewRequest(request, {
      currentRevision: revision,
    });
    expect(validation.ok).toBe(true);
    if (!validation.ok) throw new Error(validation.message);
    const normalizedJson = JSON.stringify(validation.request);
    expect(normalizedJson).not.toContain("workshop:main-hall");
    expect(normalizedJson).not.toContain("reservation-duration");
    expect(validation.request.subject).toBe(SUBJECT);
    expect(validation.request.setting).toBe(SETTING);

    const previewResult = previewGenericImpactForEngine(engine, request, fixture.reviewer);
    expect(previewResult.ok).toBe(true);
    if (!previewResult.ok) throw new Error(previewResult.message);
    const preview = previewResult.preview;

    expect(preview.scopeId).toBe(SCOPE);
    expect(preview.mutationKind).toBe("revocation");
    expect(preview.subject).toBe(SUBJECT);
    expect(preview.setting).toBe(SETTING);
    expect(
      preview.preserved.some(
        (artifact) =>
          artifact.id === fixture.neighborSectionId &&
          artifact.independentlySupported === true,
      ),
    ).toBe(true);
    expect(
      preview.preserved.some(
        (artifact) =>
          artifact.id === fixture.neighborBridgeId &&
          artifact.independentlySupported === true,
      ),
    ).toBe(true);
    expect(
      preview.affected.pageFreshness.some((artifact) =>
        artifact.id.includes("legacy-exception"),
      ),
    ).toBe(true);
    expect(
      preview.affected.derivations.some(
        (artifact) => artifact.id === fixture.summaryBeliefId,
      ),
    ).toBe(true);

    const summary = previewResult.summary;
    expect(summary.scopeId).toBe(SCOPE);
    expect(summary.affectedBeliefs.length).toBeGreaterThan(0);
    expect(summary.affectedPages).toContain("page:atlas-exporter#legacy-exception");
    expect(summary.affectedPages).not.toContain(fixture.neighborSectionId);
    expect(summary.survivingSupport).toContain(fixture.neighborSectionId);
    expect(summary.survivingSupport).toContain(fixture.neighborBridgeId);
    expect(summary.independentlySurvivingSupport).toContain(fixture.neighborSectionId);
    expect(summary.independentlySurvivingSupport).toContain(fixture.neighborBridgeId);
    const summaryJson = JSON.stringify(summary);
    expect(summaryJson).not.toContain("workshop:main-hall");
    expect(summaryJson).not.toContain("reservation-duration");

    const confirmInput = {
      previewId: preview.previewId,
      scopeId: SCOPE,
      mutationKind: "revocation",
      targetId: fixture.oldEvidenceId,
      subject: SUBJECT,
      setting: SETTING,
      expectedRevision: revision,
      actorId: fixture.reviewer.principalId,
      producerId: fixture.agent.principalId,
    };
    const confirmed = confirmGenericImpactForEngine(
      engine,
      confirmInput,
      fixture.reviewer,
      {
        preview,
        previewRevision: preview.revision,
        previewDigest: preview.digest,
        authorizedPrincipalIds: [fixture.reviewer.principalId],
        actorPrincipalId: fixture.reviewer.principalId,
      },
    );
    expect(confirmed.ok).toBe(true);
    if (!confirmed.ok) throw new Error(`${confirmed.code}: ${confirmed.message}`);
    expect(confirmed.wrote).toBe(true);
    expect(confirmed.summary.survivingSupport).toContain(fixture.neighborSectionId);
    expect(confirmed.summary.survivingSupport).toContain(fixture.neighborBridgeId);

    // Neighboring independent support stays live after the commit.
    expect(engine.getEvidence(fixture.neighborEvidenceId)?.status).toBe("active");
    expect(engine.getBelief("belief:atlas-page-neighbor")?.standing).not.toBe("retracted");
    expect(engine.getBelief("belief:atlas-page-neighbor")?.standing).not.toBe("superseded");
    expect(engine.getBelief("bl_atlas_neighbor_bridge")?.standing).not.toBe("retracted");
  });
});

describe("p57 Inspector generic impact controls", () => {
  const projection = deepFreeze({
    scopeId: SCOPE,
    revision: "scope:repo:atlas@9",
    mutationKind: "correction",
    subject: SUBJECT,
    setting: SETTING,
    affected: {
      derivations: [{ id: "derived:atlas-duration-summary", kind: "derivation" }],
      pageFreshness: [
        { id: "page:atlas-exporter#legacy-exception", kind: "page_section" },
      ],
      skillChecks: [],
      handoffs: [],
      syncCopies: [],
    },
    preserved: [
      {
        id: "page:atlas-exporter#default-unit",
        kind: "page_section",
        independentlySupported: true,
      },
    ],
    repairPaused: true,
    stalePendingRepair: ["derived:atlas-duration-summary"],
    effects: {
      localVerified: { changedIds: ["ev:atlas-replacement"], deletedLocal: false },
      acknowledgedCopies: [],
      unknownOfflineCopies: [],
      remoteErasureClaimed: false,
      localCertificateScope: "local_store_only",
    },
    approval: {
      approverId: "curator:atlas-maintainer",
      approverKind: "curator",
      payloadHash: "c".repeat(64),
      auditHash: "d".repeat(64),
      approvedAt: CLOCK,
    },
  });

  test("form validation fails closed and maps retraction to generic revocation", () => {
    const missingTarget = validateGenericImpactForm({
      scopeId: SCOPE,
      mutationKind: "correction",
      subject: SUBJECT,
      setting: SETTING,
      value: "milliseconds",
      unit: "duration",
      expectedRevision: "scope:repo:atlas@9",
    });
    expect(missingTarget.ok).toBe(false);
    if (!missingTarget.ok) expect(missingTarget.code).toBe("missing_target");

    const missingSubject = validateGenericImpactForm({
      scopeId: SCOPE,
      mutationKind: "correction",
      targetId: OLD_EVIDENCE_ID,
      setting: SETTING,
      value: "milliseconds",
      unit: "duration",
      expectedRevision: "scope:repo:atlas@9",
    });
    expect(missingSubject.ok).toBe(false);
    if (!missingSubject.ok) expect(missingSubject.code).toBe("missing_subject");

    const missingValue = validateGenericImpactForm({
      scopeId: SCOPE,
      mutationKind: "correction",
      targetId: OLD_EVIDENCE_ID,
      subject: SUBJECT,
      setting: SETTING,
      unit: "duration",
      expectedRevision: "scope:repo:atlas@9",
    });
    expect(missingValue.ok).toBe(false);
    if (!missingValue.ok) expect(missingValue.code).toBe("missing_value");

    const missingRevision = validateGenericImpactForm({
      scopeId: SCOPE,
      mutationKind: "correction",
      targetId: OLD_EVIDENCE_ID,
      subject: SUBJECT,
      setting: SETTING,
      value: "milliseconds",
      unit: "duration",
    });
    expect(missingRevision.ok).toBe(false);
    if (!missingRevision.ok) expect(missingRevision.code).toBe("missing_expected_revision");

    const retraction = validateGenericImpactForm({
      scopeId: SCOPE,
      mutationKind: "retraction",
      targetId: OLD_BELIEF_ID,
      subject: SUBJECT,
      setting: SETTING,
      expectedRevision: "scope:repo:atlas@9",
      actorId: "curator:atlas-maintainer",
    });
    expect(retraction.ok).toBe(true);
    if (!retraction.ok) throw new Error(retraction.message);
    expect(retraction.formMutationKind).toBe("retraction");
    expect(retraction.mutationKind).toBe("revocation");
  });

  test("view model displays full approval signer, full payload hash, coverage proof, surviving support and stale flags", () => {
    const form = {
      scopeId: SCOPE,
      mutationKind: "correction",
      targetId: OLD_EVIDENCE_ID,
      subject: SUBJECT,
      setting: SETTING,
      value: "milliseconds",
      unit: "duration",
      expectedRevision: "scope:repo:atlas@9",
      actorId: "curator:atlas-maintainer",
    };
    const view = buildGenericImpactFormViewModel(
      {
        form,
        projection,
        coverageProof: {
          status: "verified",
          method: "register",
          revision: "register:atlas@1",
        },
        authorizedPrincipalIds: ["curator:atlas-maintainer"],
      },
      undefined,
      {
        mode: "preview",
        currentRevision: "scope:repo:atlas@9",
      },
    );
    expect(view.formValid).toBe(true);
    expect(view.approvalSigner).toBe("curator:atlas-maintainer");
    expect(view.approvalSignerKind).toBe("curator");
    expect(view.payloadHash).toBe("c".repeat(64));
    expect(view.payloadHash.length).toBe(64);
    expect(view.coverageProofStatus).toBe("verified");
    expect(view.coverageProof.verified).toBe(true);
    expect(view.coverageProof.method).toBe("register");
    expect(view.survivingSupport).toContain("page:atlas-exporter#default-unit");
    expect(view.pausedRepairStaleFlags).toContain("derived:atlas-duration-summary");
    expect(view.remoteReplicaMode).toBe("local_store_only");

    const lines = view.lines.join("\n");
    expect(lines).toContain("curator:atlas-maintainer");
    expect(lines).toContain("c".repeat(64));
    expect(lines).toContain("Coverage proof: verified register register:atlas@1");
    expect(lines).toContain("page:atlas-exporter#default-unit");
    const serialized = JSON.stringify(view);
    expect(serialized).not.toContain("workshop:main-hall");
    expect(serialized).not.toContain("reservation-duration");
    expect(view.value).toBe("milliseconds");
    expect(view.unit).toBe("duration");
    expect(view.value).not.toBe("3");
    expect(view.unit).not.toBe("hours");

    const previewPayload = buildGenericImpactPreviewPayload(form);
    expect(previewPayload.scopeId).toBe(SCOPE);
    expect(previewPayload.targetId).toBe(OLD_EVIDENCE_ID);
    expect(previewPayload.subject).toBe(SUBJECT);
    expect(previewPayload.setting).toBe(SETTING);
    expect(previewPayload.expectedRevision).toBe("scope:repo:atlas@9");
    const confirmPayload = buildGenericImpactConfirmPayload(
      { ...form, previewId: "preview:correction:atlas:1" },
      { previewId: "preview:correction:atlas:1", revision: "scope:repo:atlas@9" },
    );
    expect(confirmPayload.previewId).toBe("preview:correction:atlas:1");
    expect(confirmPayload.expectedRevision).toBe("scope:repo:atlas@9");
  });
});

describe("p57 convenience helpers", () => {
  test("stale/sync helper adapters preserve engine rows as plain records", () => {
    const ids = staleFlagIdsFromRows([
      {
        scopeId: SCOPE,
        artifactId: "derived:old",
        kind: "derivation",
        version: "v1",
        digest: "e".repeat(64),
        reliesOn: [],
        independentlySupported: false,
        staleReason: "stale_pending_repair",
        staleSinceRevision: "scope:repo:atlas@9",
        updatedAt: CLOCK,
      },
    ]);
    expect(ids).toEqual(["derived:old"]);
    const receipts = acknowledgedReceiptsFromRows([
      {
        receiptId: "receipt:replica-b:1",
        tombstoneId: "tombstone:1",
        scopeId: SCOPE,
        valueHash: "f".repeat(64),
        replicaId: "replica-b",
        seq: 1,
        appliedAt: CLOCK,
        signedBy: "human:atlas-reader",
        signature: "",
      },
    ]);
    expect(receipts[0]).toMatchObject({
      receiptId: "receipt:replica-b:1",
      replicaId: "replica-b",
    });
    const effects = syncEffectsToRecords([
      { replicaId: "replica-b", status: "acknowledged", receiptId: "receipt:replica-b:1" },
    ]);
    expect(effects[0]).toMatchObject({
      replicaId: "replica-b",
      status: "acknowledged",
    });
  });
});
