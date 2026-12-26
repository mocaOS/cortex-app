/**
 * Wave 81 — procedure efficacy and retirement end-to-end lifecycle.
 *
 * Pins:
 *  - consented outcomes persist a minimal record through WriteGateway with no
 *    retained raw transcript anywhere in JSON or SQLite rows;
 *  - refused, revoked and out-of-scope consent decisions perform zero SQLite
 *    writes (total_changes() delta === 0), next to a positive write control;
 *  - a file-backed lifecycle persists outcomes and retirement events across
 *    close/reopen, reads stay zero-write, and reviewed reactivation restores
 *    active status without stale resurrection.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  CortexEngine,
  applyProcedureRetirementTriggers,
  auditSuccessorEfficacyInheritance,
  bindExposureToProcedureVersion,
  deduplicateCorrelatedOutcomes,
  estimateClusteredBenefitAndHarm,
  evaluatePairedCardOnVsCardOff,
  evaluateProcedureEligibility,
  evaluateProcedurePromotionShadow,
  generateKeypair,
  recordMinimalConsentedOutcome,
  verifyPostRestartRetirementPersistence,
  type ClusteredOutcomeUnit,
  type MinimalOutcomeRecord,
  type OutcomeConsentDecision,
  type OutcomeObservation,
  type PairedCounterfactualWorld,
  type RetirementTriggerEvent,
} from "../src/index.ts";

const NOW = 1_700_000_000_000;
const RAW_TRANSCRIPT =
  "SECRET_RAW_TRANSCRIPT: private caller transcript mentioning invoice 991 and internal host billing-01";

const tempDirs: string[] = [];

function tempDbPath(): string {
  const dir = mkdtempSync(join(tmpdir(), "cortex-p81-e2e-"));
  tempDirs.push(dir);
  return join(dir, "p81-lifecycle.sqlite");
}

function totalChanges(engine: CortexEngine): number {
  const row = engine.writeGateway.get<{ n: number | bigint }>(
    "SELECT total_changes() AS n",
  );
  return Number(row?.n ?? 0);
}

function p81TableNames(engine: CortexEngine): string[] {
  return engine.writeGateway
    .all<{ name: string }>(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'p81_%' ORDER BY name ASC",
    )
    .map((row) => row.name);
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("p81 procedure lifecycle end-to-end", () => {
  test("consented outcome persists minimal record without retaining rawTranscript", () => {
    const dbPath = tempDbPath();
    const engine = new CortexEngine({ dbPath, now: () => NOW });
    try {
      const signer = generateKeypair("human:p81-e2e", "human");
      engine.registerPrincipal(signer);
      const scope = engine.createScope({ name: "p81 e2e scope", kind: "private" }, signer);

      const input = {
        policy: {
          allowedScopeIds: [scope.id],
          consentGranted: true,
        },
        scopeId: scope.id,
        procedureId: "proc:billing-export",
        version: 1,
        outcome: "success" as const,
        rawTranscript: RAW_TRANSCRIPT,
        nowMs: NOW + 1,
      };

      const decision = engine.recordProcedureOutcome(input, signer);
      const pureDecision = recordMinimalConsentedOutcome(input);
      expect(decision).toEqual(pureDecision);
      expect(decision.allowed).toBe(true);
      expect(decision.transcriptRetained).toBe(false);
      expect(decision.reason).toBe("recorded_minimal_consented");
      expect(decision.record).not.toBeNull();

      const record = decision.record as MinimalOutcomeRecord;
      expect(record.transcriptRetained).toBe(false);
      expect(record.outcome).toBe("success");
      expect(record.version).toBe(1);
      expect(JSON.stringify(decision)).not.toContain(RAW_TRANSCRIPT);
      expect(JSON.stringify(decision)).not.toContain("rawTranscript");

      const rows = engine.writeGateway.all<Record<string, unknown>>(
        "SELECT * FROM p81_procedure_outcomes",
      );
      expect(rows).toHaveLength(1);
      expect(JSON.stringify(rows)).not.toContain(RAW_TRANSCRIPT);
      expect(String(rows[0]?.record_json ?? "")).not.toContain("rawTranscript");
      expect(String(rows[0]?.record_json ?? "")).not.toContain(RAW_TRANSCRIPT);
      expect(rows[0]?.scope_id).toBe(scope.id);
      expect(rows[0]?.procedure_id).toBe("proc:billing-export");
      expect(rows[0]?.event_key).toBe(record.eventKey);

      const listed = engine.listProcedureOutcomes("proc:billing-export", scope.id);
      expect(listed).toEqual([record]);
      expect(engine.listProcedureOutcomes("proc:billing-export", "scope:other")).toEqual([]);

      const audit = engine
        .listAuditEntries(scope.id)
        .filter((entry) => entry.entryType === "procedure.outcome");
      expect(audit).toHaveLength(1);
      expect(JSON.stringify(audit)).not.toContain(RAW_TRANSCRIPT);
      expect(audit[0]?.metadata).toEqual({
        eventKey: record.eventKey,
        scopeId: scope.id,
        procedureId: "proc:billing-export",
        version: 1,
        outcome: "success",
        transcriptRetained: false,
        recordedAtMs: NOW + 1,
      });

      const duplicate = engine.recordProcedureOutcome(input, signer);
      expect(duplicate).toEqual(decision);
      expect(
        engine.writeGateway.all("SELECT * FROM p81_procedure_outcomes"),
      ).toHaveLength(1);
    } finally {
      engine.close();
    }
  });

  test("refused, revoked and out-of-scope consent perform zero SQLite writes", () => {
    const engine = new CortexEngine({ now: () => NOW });
    try {
      const signer = generateKeypair("human:p81-consent", "human");
      engine.registerPrincipal(signer);
      const scope = engine.createScope({ name: "p81 consent scope", kind: "private" }, signer);

      const baseDecision = (
        policy: Parameters<typeof engine.recordProcedureOutcome>[0]["policy"],
      ): OutcomeConsentDecision =>
        engine.recordProcedureOutcome(
          {
            policy,
            scopeId: scope.id,
            procedureId: "proc:consent",
            version: 2,
            outcome: "failure",
            rawTranscript: RAW_TRANSCRIPT,
            nowMs: NOW + 10,
          },
          signer,
        );

      const before = totalChanges(engine);

      const refused = baseDecision({
        allowedScopeIds: [scope.id],
        consentGranted: false,
      });
      expect(refused.allowed).toBe(false);
      expect(refused.record).toBeNull();
      expect(refused.reason).toBe("consent_refused");
      expect(totalChanges(engine) - before).toBe(0);

      const revoked = baseDecision({
        allowedScopeIds: [scope.id],
        consentGranted: true,
        consentRevoked: true,
      });
      expect(revoked.allowed).toBe(false);
      expect(revoked.record).toBeNull();
      expect(revoked.reason).toBe("consent_revoked");
      expect(totalChanges(engine) - before).toBe(0);

      const outOfScope = baseDecision({
        allowedScopeIds: ["scope:elsewhere"],
        consentGranted: true,
      });
      expect(outOfScope.allowed).toBe(false);
      expect(outOfScope.record).toBeNull();
      expect(outOfScope.reason).toBe("scope_not_allowed");
      expect(totalChanges(engine) - before).toBe(0);
      expect(p81TableNames(engine)).toEqual([]);

      const allowed = baseDecision({
        allowedScopeIds: [scope.id],
        consentGranted: true,
      });
      expect(allowed.allowed).toBe(true);
      expect(allowed.record).not.toBeNull();
      expect(totalChanges(engine) - before).toBeGreaterThan(0);
      expect(engine.listProcedureOutcomes("proc:consent", scope.id)).toHaveLength(1);

      const afterWrite = totalChanges(engine);
      const deniedAfter = baseDecision({
        allowedScopeIds: [scope.id],
        consentGranted: true,
        consentRevoked: true,
      });
      expect(deniedAfter.allowed).toBe(false);
      expect(totalChanges(engine) - afterWrite).toBe(0);
      expect(engine.listProcedureOutcomes("proc:consent", scope.id)).toHaveLength(1);
    } finally {
      engine.close();
    }
  });

  test("reads on a fresh database stay zero-write and never create p81 tables", () => {
    const engine = new CortexEngine({ now: () => NOW });
    try {
      const before = totalChanges(engine);
      expect(engine.listProcedureOutcomes("proc:absent")).toEqual([]);
      expect(engine.listProcedureRetirementEvents("proc:absent")).toEqual([]);
      const persistence = engine.getProcedureRestartPersistence("proc:absent");
      expect(persistence.activeAfterRestart).toBe(true);
      expect(persistence.staleResurrectionBlocked).toBe(false);
      expect(persistence.reason).toBe("no_retirement_trigger_observed");
      expect(totalChanges(engine)).toBe(before);
      expect(p81TableNames(engine)).toEqual([]);
    } finally {
      engine.close();
    }
  });

  test("full lifecycle: outcomes, evaluation, source-drift retirement, restart and reviewed reactivation", () => {
    const dbPath = tempDbPath();
    const signer = generateKeypair("human:p81-lifecycle", "human");
    const procedureId = "proc:billing-export";
    const siblingId = "proc:sibling-check";

    let recordedOutcomes: MinimalOutcomeRecord[] = [];
    const first = new CortexEngine({ dbPath, now: () => NOW });
    try {
      first.registerPrincipal(signer);
      const scope = first.createScope({ name: "p81 lifecycle scope", kind: "private" }, signer);
      const policy = {
        allowedScopeIds: [scope.id],
        consentGranted: true,
      };
      const outcomes = ["success", "success", "failure", "success", "harm", "success"] as const;
      recordedOutcomes = outcomes.map((outcome, index) => {
        const decision = first.recordProcedureOutcome(
          {
            policy,
            scopeId: scope.id,
            procedureId,
            version: 1,
            outcome,
            rawTranscript: index === 0 ? RAW_TRANSCRIPT : undefined,
            nowMs: NOW + index,
          },
          signer,
        );
        expect(decision.allowed).toBe(true);
        if (!decision.record) throw new Error("expected persisted outcome");
        return decision.record;
      });
      const siblingDecision = first.recordProcedureOutcome(
        {
          policy,
          scopeId: scope.id,
          procedureId: siblingId,
          version: 1,
          outcome: "success",
          nowMs: NOW + 50,
        },
        signer,
      );
      expect(siblingDecision.allowed).toBe(true);

      // Independence clustering collapses repeated correlated observations.
      const observations: OutcomeObservation[] = [
        {
          observationId: "obs-1",
          agentId: "agent-1",
          ownerClusterId: "owner-a",
          rootId: "root-1",
          sessionId: "session-1",
          taskFamily: "billing-export",
          outcome: "success",
        },
        {
          observationId: "obs-2",
          agentId: "agent-2",
          ownerClusterId: "owner-a",
          rootId: "root-1",
          sessionId: "session-2",
          taskFamily: "billing-export",
          outcome: "success",
        },
        {
          observationId: "obs-3",
          agentId: "agent-3",
          ownerClusterId: "owner-b",
          rootId: "root-2",
          sessionId: "session-3",
          taskFamily: "billing-export",
          outcome: "success",
        },
        {
          observationId: "obs-4",
          agentId: "agent-4",
          ownerClusterId: "owner-b",
          rootId: "root-2",
          sessionId: "session-4",
          taskFamily: "billing-export",
          outcome: "failure",
        },
      ];
      const independence = deduplicateCorrelatedOutcomes(observations);
      expect(independence.meetsIndependenceFloor).toBe(true);
      expect(independence.deduplicatedClusterCount).toBe(4);
      expect(independence.independentOriginCount).toBe(2);
      expect(independence.correlatedInflationBlocked).toBe(true);

      // Counterfactual card-on/card-off paired evaluation.
      const pairs: PairedCounterfactualWorld[] = [0, 1, 2, 3, 4, 5].map((index) => ({
        worldId: `world-${index}`,
        procedureVersion: 1,
        cardOnToolDigest: "tool-digest:v1",
        cardOffToolDigest: "tool-digest:v1",
        cardOnInitialStateDigest: "state-digest:v1",
        cardOffInitialStateDigest: "state-digest:v1",
        cardOnDifficulty: 0.5,
        cardOffDifficulty: 0.5,
        cardOnSuccess: true,
        cardOffSuccess: index < 2,
      }));
      const counterfactual = evaluatePairedCardOnVsCardOff(pairs);
      expect(counterfactual.valid).toBe(true);
      expect(counterfactual.evaluatedPairs).toBe(6);
      expect(counterfactual.incrementalSuccessLift).toBeCloseTo(4 / 6, 10);
      expect(counterfactual.reasons).toEqual([]);

      // Clustered benefit/harm gate with positive lower bound.
      const units: ClusteredOutcomeUnit[] = [
        0.4, 0.45, 0.5, 0.55, 0.6, 0.65,
      ].map((pairedLift, index) => ({
        clusterId: `cluster-${index}`,
        domain: index % 2 === 0 ? "billing" : "operations",
        role: "billing-exporter",
        pairedLift,
        adverseAction: false,
        excessiveCost: false,
        overCorrection: false,
      }));
      const harmReport = estimateClusteredBenefitAndHarm(units, {
        seed: 42,
        resamples: 2000,
      });
      expect(harmReport.safeToRecommend).toBe(true);
      expect(harmReport.harmGateFailed).toBe(false);
      expect(harmReport.harmCount).toBe(0);
      expect(harmReport.benefitCi95[0]).toBeGreaterThan(0);

      // Applicability eligibility and version-bound exposures.
      const contract = {
        procedureId,
        scopeId: scope.id,
        requiredRole: "billing-exporter",
        taskKind: "billing-export",
        toolSchemaDigest: "tool-digest:v1",
        sourceVersions: [{ sourceId: "source:invoice-schema", revisionHash: "rev-1" }],
        independentSupportRoots: independence.independentOriginCount,
      };
      const eligible = evaluateProcedureEligibility(contract, {
        scopeId: scope.id,
        role: "billing-exporter",
        taskKind: "billing-export",
        toolSchemaDigest: "tool-digest:v1",
        activeSourceVersions: { "source:invoice-schema": "rev-1" },
      });
      expect(eligible.eligible).toBe(true);
      expect(eligible.reasons).toEqual([]);
      const drifted = evaluateProcedureEligibility(contract, {
        scopeId: scope.id,
        role: "billing-exporter",
        taskKind: "billing-export",
        toolSchemaDigest: "tool-digest:v1",
        activeSourceVersions: { "source:invoice-schema": "rev-2" },
      });
      expect(drifted.eligible).toBe(false);
      expect(drifted.reasons).toContain("source_version_drift");

      const revision = {
        procedureId,
        version: 1,
        contentDigest: "sha256:procedure-v1",
        parentVersion: null,
        supportBasisIds: ["root-1", "root-2"],
      };
      const exposures = [
        bindExposureToProcedureVersion({
          exposureId: "exposure-current",
          revision,
          outcome: "success",
        }),
        bindExposureToProcedureVersion({
          exposureId: "exposure-obsolete",
          revision: { ...revision, version: 0, contentDigest: "sha256:procedure-v0" },
          outcome: "success",
        }),
      ];
      const lineage = auditSuccessorEfficacyInheritance(exposures, revision);
      expect(lineage.currentVersionExposureCount).toBe(1);
      expect(lineage.obsoleteExposureCount).toBe(1);
      expect(lineage.inheritedFromObsoleteBlocked).toBe(true);
      expect(lineage.currentSuccessRate).toBe(1);

      const promotion = evaluateProcedurePromotionShadow({
        procedureId,
        scopeId: scope.id,
        approvalScopeId: scope.id,
        usageFrequency: 128,
        independentRootCount: independence.independentOriginCount,
        benefitLowerCi95: harmReport.benefitCi95[0],
        harmGateFailed: harmReport.harmGateFailed,
        integrityEventObserved: false,
        currentlyApplicable: eligible.eligible,
        humanPolicyApproved: true,
      });
      expect(promotion.status).toBe("proposed_for_promotion");
      expect(promotion.eligibleForPromotion).toBe(true);
      expect(promotion.frequencyOnlyBlocked).toBe(false);
      expect(promotion.crossScopeTrustBlocked).toBe(false);

      // Source-drift retirement lands immediately and idempotently.
      const retirementEvent: RetirementTriggerEvent = {
        eventId: "retirement:source-drift:1",
        procedureId,
        sourceId: "source:invoice-schema",
        kind: "source_drift",
        recordedAtMs: NOW + 100,
      };
      expect(first.recordProcedureRetirementEvent(retirementEvent, signer)).toEqual({
        recorded: true,
        eventId: retirementEvent.eventId,
      });
      expect(first.recordProcedureRetirementEvent(retirementEvent, signer)).toEqual({
        recorded: false,
        eventId: retirementEvent.eventId,
      });
      expect(first.listProcedureRetirementEvents(procedureId)).toEqual([retirementEvent]);

      const transition = applyProcedureRetirementTriggers(
        [
          {
            procedureId,
            scopeId: scope.id,
            status: "active",
            supportSourceIds: ["source:invoice-schema"],
          },
          {
            procedureId: siblingId,
            scopeId: scope.id,
            status: "active",
            supportSourceIds: ["root-1"],
          },
        ],
        [retirementEvent],
      );
      expect(transition.retiredProcedureIds).toEqual([procedureId]);
      expect(transition.retainedSiblingIds).toEqual([siblingId]);
      expect(transition.requiresReviewedReactivation).toBe(true);
    } finally {
      first.close();
    }

    // Reopen a fresh engine on the same file: retirement persists across restart.
    const reopened = new CortexEngine({ dbPath, now: () => NOW });
    try {
      const readBaseline = totalChanges(reopened);
      const outcomesAfterRestart = reopened.listProcedureOutcomes(procedureId);
      const eventsAfterRestart = reopened.listProcedureRetirementEvents(procedureId);
      const persistence = reopened.getProcedureRestartPersistence(procedureId);
      const siblingPersistence = reopened.getProcedureRestartPersistence(siblingId);
      const expectedPersistence = verifyPostRestartRetirementPersistence(
        eventsAfterRestart,
        procedureId,
      );

      expect(outcomesAfterRestart).toEqual(recordedOutcomes);
      expect(JSON.stringify(outcomesAfterRestart)).not.toContain(RAW_TRANSCRIPT);
      expect(JSON.stringify(outcomesAfterRestart)).not.toContain("rawTranscript");
      expect(eventsAfterRestart).toHaveLength(1);
      expect(persistence).toEqual(expectedPersistence);
      expect(persistence.schema).toBe("cortex/p81-procedure-retirement@1");
      expect(persistence.procedureId).toBe(procedureId);
      expect(persistence.activeAfterRestart).toBe(false);
      expect(persistence.staleResurrectionBlocked).toBe(true);
      expect(persistence.reason).toBe("retired_awaiting_reviewed_reactivation");
      expect(siblingPersistence.activeAfterRestart).toBe(true);
      expect(siblingPersistence.staleResurrectionBlocked).toBe(false);
      expect(siblingPersistence.reason).toBe("no_retirement_trigger_observed");
      expect(totalChanges(reopened) - readBaseline).toBe(0);

      const reactivationEvent: RetirementTriggerEvent = {
        eventId: "reactivation:reviewed:1",
        procedureId,
        kind: "source_drift",
        recordedAtMs: NOW + 200,
        reviewedReactivationEvidenceId: "evidence:reviewed-reactivation-1",
      };
      expect(reopened.recordProcedureRetirementEvent(reactivationEvent, signer)).toEqual({
        recorded: true,
        eventId: reactivationEvent.eventId,
      });
    } finally {
      reopened.close();
    }

    const finalEngine = new CortexEngine({ dbPath, now: () => NOW });
    try {
      const readBaseline = totalChanges(finalEngine);
      const eventsAfterReactivation = finalEngine.listProcedureRetirementEvents(procedureId);
      const persistence = finalEngine.getProcedureRestartPersistence(procedureId);
      const outcomes = finalEngine.listProcedureOutcomes(procedureId);
      expect(outcomes).toEqual(recordedOutcomes);
      expect(eventsAfterReactivation).toHaveLength(2);
      expect(persistence.activeAfterRestart).toBe(true);
      expect(persistence.staleResurrectionBlocked).toBe(false);
      expect(persistence.reason).toBe("reactivated_after_review");
      expect(totalChanges(finalEngine) - readBaseline).toBe(0);
    } finally {
      finalEngine.close();
    }
  });
});
