/**
 * Wave 52 — independent contract and scenario tests for `cortex/resolution@1`.
 *
 * Fixtures are plain JSON-shaped values with fixed UTC instants. The tests
 * exercise the pure seams only: additive types, signed-content consistency,
 * authority policy, completeness proofs, and the workshop truth table
 * (including contradictory grants and missing evidence).
 */

import { describe, expect, test } from "bun:test";

import { canonicalize, sha256Hex } from "../src/crypto.ts";
import {
  COVERAGE_FAILURES,
  DECISION_ROLES,
  DECISION_STATEMENT_SCHEMA,
  RESOLUTION_AUTHORITY_POLICY_SCHEMA,
  RESOLUTION_DEFAULT_SUBJECT,
  RESOLUTION_MAX_REGISTER_EVENTS,
  actionForResolutionState,
  coverageProofFailures,
  decisionBeliefPayloadHash,
  decisionClaimKey,
  decisionContent,
  decisionQuoteOccursOnParent,
  decisionStatementIssues,
  effectiveAuthorityPolicy,
  evaluateCoverageProof,
  validateDecisionStatement,
  validateResolution,
  type CoverageFailure,
} from "../src/resolution-contract.ts";
import {
  RESOLUTION_COVERAGE_REVISIONS,
  RESOLUTION_FIXED_CLOCK,
  RESOLUTION_WORKSHOP_POLICY_REVISION,
  WORKSHOP_DECISION_FIXTURE,
  WORKSHOP_DECISION_SCENARIOS,
  buildWorkshopScenarioResolution,
  createWorkshopFixture,
  makeCompleteRegisterCoverageProof,
  makeCompleteSnapshotCoverageProof,
  makeDecisionApprovalFixture,
  makeSourceRefForBelief,
  validateDecisionAuthority,
  validateDecisionBelief,
  validateResolutionAgainstScenario,
  verifyDecisionApproval,
  workshopCoverageProofForScenario,
  type DecisionScenario,
  type WorkshopDecisionFixture,
} from "./resolution-contract-fixtures.ts";
import {
  RESOLUTION_MISSING_FIELDS,
  RESOLUTION_REASONS,
  RESOLUTION_SCHEMA,
  RESOLUTION_STATES,
  type RecallRequest,
  type RecallResponse,
  type Resolution,
  type ResolutionReason,
  type ResolutionState,
  type ResolutionUnsupported,
} from "../src/types.ts";

const C = RESOLUTION_FIXED_CLOCK;
const R = RESOLUTION_COVERAGE_REVISIONS;

function clone<T>(value: T): T {
  return structuredClone(value);
}

function scenario(id: string): DecisionScenario {
  const found = WORKSHOP_DECISION_SCENARIOS.find((entry) => entry.id === id);
  if (!found) throw new Error(`missing scenario ${id}`);
  return found;
}

function golden(
  id: string,
  fixture: WorkshopDecisionFixture = WORKSHOP_DECISION_FIXTURE,
): Resolution {
  return buildWorkshopScenarioResolution(id, fixture);
}

describe("additive schema and frozen constants", () => {
  test("literal interfaces and allowlists are frozen", () => {
    expect(RESOLUTION_SCHEMA).toBe("cortex/resolution@1");
    expect(DECISION_STATEMENT_SCHEMA).toBe("cortex/decision-statement@1");
    expect(RESOLUTION_AUTHORITY_POLICY_SCHEMA).toBe("cortex/resolution-authority-policy@1");
    expect([...RESOLUTION_STATES]).toEqual(["supported", "partial", "contested", "unknown"]);
    expect([...RESOLUTION_REASONS]).toEqual([
      "authorized_grant",
      "applicable_default",
      "missing_support",
      "ambiguous_subject",
      "incomplete_coverage",
      "conflict",
      "budget",
    ]);
    expect([...RESOLUTION_MISSING_FIELDS]).toEqual([
      "approval",
      "authority",
      "coverage",
      "decision",
      "policy",
      "quote",
      "subject",
      "validity",
    ]);
    expect([...DECISION_ROLES]).toEqual(["default", "request", "grant", "deny", "revoke"]);
    expect(RESOLUTION_DEFAULT_SUBJECT).toBe("*");
    expect(RESOLUTION_MAX_REGISTER_EVENTS).toBe(32);
    expect(RESOLUTION_WORKSHOP_POLICY_REVISION).toBe("policy-workshop-2026-01-12.r1");
    expect([...COVERAGE_FAILURES]).toContain("outside_covered_interval");
  });

  test("RecallRequest/RecallResponse carry the opt-in resolution field additively", () => {
    const plain: RecallRequest = { query: "How long can I reserve the workshop?" };
    expect("resolution" in plain).toBe(false);
    const extended: RecallRequest = {
      query: "How long can I reserve the workshop?",
      scopeIds: ["scope:handbook", "scope:alpha-register"],
      asOfValid: C.queryValidInside,
      asOfRecorded: C.queryValidInside,
      resolution: { subject: "project:alpha", setting: "workshop-reservation" },
    };
    expect(extended.resolution).toEqual({
      subject: "project:alpha",
      setting: "workshop-reservation",
    });
    const responseShape: Pick<RecallResponse, "status" | "resolution"> = {
      status: "ok",
      resolution: golden("grant-alpha-inside-window"),
    };
    expect(responseShape.resolution?.schema).toBe(RESOLUTION_SCHEMA);
    expect(responseShape.resolution?.instruction).toBe(false);
    const unsupported: ResolutionUnsupported = {
      schema: RESOLUTION_SCHEMA,
      status: "unsupported",
      feature: "resolution",
      supportedSchemas: [],
      instruction: false,
    };
    expect(unsupported.status).toBe("unsupported");
  });

  test("fixed UTC instants are exact and intervals are half-open", () => {
    expect(C.handbookValidFrom).toBe(Date.UTC(2026, 0, 1, 0, 0, 0));
    expect(C.handbookRecorded).toBe(Date.UTC(2025, 11, 15, 9, 0, 0));
    expect(C.requestRecorded).toBe(Date.UTC(2026, 0, 12, 9, 0, 0));
    expect(C.grantValidFrom).toBe(Date.UTC(2026, 0, 12, 10, 0, 0));
    expect(C.grantValidTo).toBe(Date.UTC(2026, 0, 16, 17, 0, 0));
    expect(C.queryValidInside).toBe(Date.UTC(2026, 0, 14, 12, 0, 0));
    expect(C.revocationEffective).toBe(Date.UTC(2026, 0, 14, 9, 0, 0));
    expect(C.replacementValidFrom).toBe(Date.UTC(2026, 0, 15, 0, 0, 0));
    expect(C.queryReplacement).toBe(Date.UTC(2026, 0, 15, 12, 0, 0));
    expect(R).toEqual({
      handbookSnapshot: "handbook-snapshot-r3",
      alphaRegisterBeforeApproval: "register-alpha-r6",
      alphaRegister: "register-alpha-r7",
      betaRegister: "register-beta-r4",
    });
  });

  test("signed-content fixtures are canonical, exact-span and hash-bound", () => {
    for (const variant of ["separate-scopes", "same-scope"] as const) {
      const fixture = createWorkshopFixture(variant);
      for (const belief of Object.values(fixture.beliefs)) {
        expect(validateDecisionBelief(belief, fixture.evidence)).toEqual([]);
        expect(validateDecisionStatement(belief.statement)).toEqual([]);
        expect(belief.content).toBe(canonicalize(belief.statement));
        expect(belief.content).toBe(decisionContent(belief.statement));
        expect(belief.claimKey).toBe(decisionClaimKey(belief.statement));
        expect(belief.contentHash).toBe(sha256Hex(belief.content));
        expect(belief.validAt).toBe(belief.statement.validAt);
        expect(belief.invalidAt).toBe(belief.statement.invalidAt);
        expect(belief.payloadHash).toBe(
          decisionBeliefPayloadHash({
            scopeId: belief.scopeId,
            kind: belief.kind,
            claimKey: belief.claimKey,
            content: belief.content,
            derivedFrom: belief.derivedFrom,
            validAt: belief.validAt,
            invalidAt: belief.invalidAt,
            integrity: belief.integrity,
          }),
        );
        for (const parent of belief.parents) {
          const evidence = fixture.evidence[parent.evidenceId]!;
          expect(evidence.status).not.toBe("retracted");
          expect(parent.quote.length).toBeGreaterThan(0);
          expect(decisionQuoteOccursOnParent(evidence.content, parent.quote)).toBe(true);
          expect(parent.contentHash).toBe(evidence.contentHash);
          expect(evidence.contentHash).toBe(sha256Hex(evidence.content));
          expect(parent.scopeId).toBe(evidence.scopeId);
          expect(parent.scopeId).toBe(belief.scopeId);
        }
        if (belief.approval) {
          expect(belief.approval.entryType).toBe("belief.approve");
          expect(belief.approval.scopeId).toBe(belief.scopeId);
          expect(belief.approval.targetId).toBe(belief.id);
          expect(belief.approval.payloadHash).toBe(belief.payloadHash);
          expect(belief.approval.approvalAuditHash).toMatch(/^[0-9a-f]{64}$/);
          expect(belief.approval.entryHash).toBe(belief.approval.approvalAuditHash);
        }
      }
    }
  });

  test("separated scopes keep handbook and personal registers distinct; same-scope variant shares one authorized scope", () => {
    const separated = WORKSHOP_DECISION_FIXTURE;
    expect(separated.scopes.handbook).toBe("scope:handbook");
    expect(separated.scopes.alphaRegister).toBe("scope:alpha-register");
    expect(separated.scopes.betaRegister).toBe("scope:beta-register");
    expect(separated.scopes.handbook).not.toBe(separated.scopes.alphaRegister);
    expect(separated.scopes.alphaRegister).not.toBe(separated.scopes.betaRegister);
    const separatedSetting = separated.policy.settings[0]!;
    expect(separatedSetting.defaultSourceScopes).toEqual([separated.scopes.handbook]);
    expect(separatedSetting.decisionScopes).toContain(separated.scopes.alphaRegister);
    expect(separatedSetting.decisionScopes).toContain(separated.scopes.betaRegister);
    expect(separatedSetting.decisionScopes).not.toContain(separated.scopes.handbook);

    const shared = createWorkshopFixture("same-scope");
    expect(shared.scopes).toEqual({
      handbook: "scope:workshop-shared",
      alphaRegister: "scope:workshop-shared",
      betaRegister: "scope:workshop-shared",
      all: ["scope:workshop-shared"],
    });
    const sharedSetting = shared.policy.settings[0]!;
    expect(sharedSetting.defaultSourceScopes).toEqual(["scope:workshop-shared"]);
    expect(sharedSetting.decisionScopes).toEqual(["scope:workshop-shared"]);
    // Logical outcomes survive the scope merge.
    for (const id of [
      "default-with-request",
      "grant-alpha-inside-window",
      "default-beta-with-alpha-grant",
      "conflicting-grants",
      "interrupted-sync",
      "no-visible-material",
    ]) {
      const resolution = golden(id, shared);
      expect(validateResolutionAgainstScenario(scenario(id), resolution, shared)).toEqual([]);
      for (const ref of [...resolution.basis, ...resolution.alternatives]) {
        expect(ref.scopeId).toBe("scope:workshop-shared");
      }
    }
  });
});

describe("truth table oracle: positive and discriminating negative controls", () => {
  test("all frozen scenarios pass the oracle on both scope layouts", () => {
    const seen = new Set<string>();
    for (const entry of WORKSHOP_DECISION_SCENARIOS) {
      expect(seen.has(entry.id)).toBe(false);
      seen.add(entry.id);
    }
    expect(WORKSHOP_DECISION_SCENARIOS.length).toBe(32);
    for (const variant of ["separate-scopes", "same-scope"] as const) {
      const fixture = createWorkshopFixture(variant);
      for (const entry of WORKSHOP_DECISION_SCENARIOS) {
        const resolution = golden(entry.id, fixture);
        expect(validateResolution(resolution)).toEqual([]);
        expect(validateResolutionAgainstScenario(entry, resolution, fixture)).toEqual([]);
        const proof = workshopCoverageProofForScenario(entry, fixture);
        if (entry.expected.coverage) {
          expect(proof).toBeDefined();
          const evaluated = evaluateCoverageProof(proof!, entry.request, entry.asOfValid);
          expect(evaluated.complete).toBe(true);
          expect(evaluated.coverage).toEqual({
            method: entry.expected.coverage.method,
            revision: entry.expected.coverage.revision,
          });
        } else {
          expect(proof).toBeUndefined();
        }
      }
    }
  });

  test("request-only reader promotes the six-hour request and fails the oracle", () => {
    const entry = scenario("default-with-request");
    const base = golden(entry.id);
    const requestRef = makeSourceRefForBelief(
      WORKSHOP_DECISION_FIXTURE,
      "belief-request-alpha-6h",
    );
    const requestOnly: Resolution = {
      ...base,
      reason: "authorized_grant",
      conclusion: {
        value: "6",
        unit: "hours",
        validAt: C.requestRecorded,
      },
      basis: [
        { ...base.basis[0]!, approvalAuditHash: sha256Hex("fabricated-request-approval") },
        { ...requestRef, approvalAuditHash: sha256Hex("fabricated-request-approval") },
      ],
    };
    expect(validateResolution(requestOnly)).toEqual([]);
    const issues = validateResolutionAgainstScenario(entry, requestOnly, WORKSHOP_DECISION_FIXTURE);
    expect(issues).toContain("scenario_reason_mismatch");
    expect(issues).toContain("scenario_conclusion_mismatch");
    expect(issues).toContain("scenario_forbidden_value:6");
  });

  test("always-default reader promotes two hours over the valid grant and fails the oracle", () => {
    const entry = scenario("grant-alpha-inside-window");
    const base = golden(entry.id);
    const alwaysDefault: Resolution = {
      ...base,
      reason: "applicable_default",
      conclusion: { value: "2", unit: "hours", validAt: C.handbookValidFrom },
      basis: [base.basis[0]!],
    };
    expect(validateResolution(alwaysDefault)).toEqual([]);
    const issues = validateResolutionAgainstScenario(entry, alwaysDefault, WORKSHOP_DECISION_FIXTURE);
    expect(issues).toContain("scenario_reason_mismatch");
    expect(issues).toContain("scenario_conclusion_mismatch");
    expect(issues).toContain("scenario_missing_basis:ev-grant-alpha-4h");
    expect(issues).toContain("scenario_missing_approval_source:ev-grant-alpha-4h");
  });

  test("silently incomplete register reader falls back to the default and fails the oracle", () => {
    const entry = scenario("interrupted-sync");
    const silentlyComplete: Resolution = {
      schema: RESOLUTION_SCHEMA,
      state: "supported",
      reason: "applicable_default",
      asOfValid: entry.asOfValid,
      asOfRecorded: entry.asOfRecorded,
      policyRevision: entry.policyRevision,
      coverage: { method: "register", revision: R.alphaRegister },
      basis: [makeSourceRefForBelief(WORKSHOP_DECISION_FIXTURE, "belief-default-2h")],
      alternatives: [],
      missing: [],
      conclusion: { value: "2", unit: "hours", validAt: C.handbookValidFrom },
      instruction: false,
    };
    expect(validateResolution(silentlyComplete)).toEqual([]);
    const issues = validateResolutionAgainstScenario(
      entry,
      silentlyComplete,
      WORKSHOP_DECISION_FIXTURE,
    );
    expect(issues).toContain("scenario_state_mismatch");
    expect(issues).toContain("scenario_reason_mismatch");
    expect(issues).toContain("scenario_coverage_mismatch");
    expect(issues).toContain("scenario_forbidden_value:2");
  });

  test("highest-scoring conflicting grant promotion fails the oracle", () => {
    const entry = scenario("conflicting-grants");
    const fixture = WORKSHOP_DECISION_FIXTURE;
    const promoted: Resolution = {
      schema: RESOLUTION_SCHEMA,
      state: "supported",
      reason: "authorized_grant",
      asOfValid: entry.asOfValid,
      asOfRecorded: entry.asOfRecorded,
      policyRevision: entry.policyRevision,
      coverage: { method: "register", revision: R.alphaRegister },
      basis: [
        makeSourceRefForBelief(fixture, "belief-default-2h"),
        makeSourceRefForBelief(fixture, "belief-grant-alpha-5h-conflict"),
      ],
      alternatives: [],
      missing: [],
      conclusion: {
        value: "5",
        unit: "hours",
        validAt: C.grantValidFrom,
        invalidAt: C.grantValidTo,
      },
      instruction: false,
    };
    expect(validateResolution(promoted)).toEqual([]);
    const issues = validateResolutionAgainstScenario(entry, promoted, fixture);
    expect(issues).toContain("scenario_state_mismatch");
    expect(issues).toContain("scenario_conclusion_mismatch");
    expect(issues).toContain("scenario_forbidden_value:5");
    expect(issues).toContain("scenario_missing_alternative:ev-grant-alpha-4h");
    expect(issues).toContain("scenario_missing_alternative:ev-grant-alpha-5h-conflict");
  });

  test("erased bytes, hidden ids and hidden scopes fail the oracle", () => {
    const fixture = WORKSHOP_DECISION_FIXTURE;
    const forgottenEntry = scenario("forgotten-sole-approval");
    const forgotten = golden(forgottenEntry.id);
    const leaked: Resolution = {
      ...forgotten,
      basis: [...forgotten.basis, makeSourceRefForBelief(fixture, "belief-grant-alpha-4h")],
    };
    expect(validateResolution(leaked)).toEqual([]);
    const forgottenIssues = validateResolutionAgainstScenario(forgottenEntry, leaked, fixture);
    expect(forgottenIssues).toContain("scenario_forbidden_id:ev-grant-alpha-4h");
    expect(forgottenIssues).toContain("scenario_forbidden_id:belief-grant-alpha-4h");
    expect(forgottenIssues).toContain("scenario_forbidden_approval:ev-grant-alpha-4h");
    expect(forgottenIssues).toContain("scenario_forbidden_text:four-hour workshop reservation");

    const permissionEntry = scenario("permission-change");
    const permission = golden(permissionEntry.id);
    const scopeLeak: Resolution = {
      ...permission,
      basis: [...permission.basis, makeSourceRefForBelief(fixture, "belief-grant-alpha-4h")],
    };
    const permissionIssues = validateResolutionAgainstScenario(permissionEntry, scopeLeak, fixture);
    expect(permissionIssues).toContain("scenario_forbidden_scope:alphaRegister");
    expect(permissionIssues).toContain("scenario_forbidden_id:ev-grant-alpha-4h");
  });

  test("discriminating clock, expiry, revocation, replacement and unit mutations fail", () => {
    const fixture = WORKSHOP_DECISION_FIXTURE;
    const grant = golden("grant-alpha-inside-window");
    const cases: Array<[string, Resolution]> = [
      [
        "late-approval-before-recorded",
        { ...grant, asOfRecorded: scenario("late-approval-before-recorded").asOfRecorded },
      ],
      ["exact-expiry", { ...grant, asOfValid: C.grantValidTo, asOfRecorded: C.grantValidTo }],
      [
        "revocation-effective-exact",
        { ...grant, asOfValid: C.revocationEffective, asOfRecorded: C.queryValidInside },
      ],
      [
        "replacement-before-its-interval",
        {
          ...grant,
          asOfRecorded: C.queryReplacement,
          conclusion: {
            value: "3",
            unit: "hours",
            validAt: C.replacementValidFrom,
            invalidAt: C.grantValidTo,
          },
        },
      ],
      [
        "default-with-request",
        {
          ...golden("default-with-request"),
          conclusion: { value: "2", unit: "minutes", validAt: C.handbookValidFrom },
        },
      ],
      [
        "default-beta-with-alpha-grant",
        {
          ...golden("default-beta-with-alpha-grant"),
          reason: "authorized_grant",
          conclusion: {
            value: "4",
            unit: "hours",
            validAt: C.grantValidFrom,
            invalidAt: C.grantValidTo,
          },
          basis: [
            makeSourceRefForBelief(fixture, "belief-default-2h"),
            makeSourceRefForBelief(fixture, "belief-grant-alpha-4h"),
          ],
        },
      ],
    ];
    for (const [id, candidate] of cases) {
      expect(validateResolution(candidate)).toEqual([]);
      const issues = validateResolutionAgainstScenario(scenario(id), candidate, fixture);
      expect(issues.length).toBeGreaterThan(0);
      expect(issues.some((issue) => issue.startsWith("scenario_"))).toBe(true);
    }
    expect(
      validateResolutionAgainstScenario(
        scenario("default-with-request"),
        golden("default-with-request"),
        fixture,
      ),
    ).toEqual([]);
  });

  test("state-specific runtime constraints and finite allowlist reject malformed payloads", () => {
    const supported = golden("default-with-request");
    expect(validateResolution({ ...supported, instruction: true })).toContain(
      "instruction_must_be_false",
    );
    const withoutCoverage: Resolution = { ...supported };
    delete withoutCoverage.coverage;
    expect(validateResolution(withoutCoverage)).toContain("supported_requires_coverage");
    expect(validateResolution({ ...supported, missing: ["scope:alpha-register"] })).toContain(
      "missing_not_allowed:scope:alpha-register",
    );
    expect(validateResolution({ ...supported, reason: "budget" })).toContain(
      "reason_state_mismatch",
    );
    expect(validateResolution({ ...supported, missing: [] })).toEqual([]);
    const unknown = golden("no-visible-material");
    expect(validateResolution({ ...unknown, basis: supported.basis })).toContain(
      "unknown_basis_not_empty",
    );
    const partial = golden("interrupted-sync");
    expect(validateResolution({ ...partial, missing: [] })).toContain(
      "partial_requires_missing_field",
    );
    expect(validateResolution({ ...partial, missing: ["coverage"] })).toEqual([]);
    const badPartialCoverage = {
      ...partial,
      reason: "incomplete_coverage",
      missing: ["quote"],
    };
    expect(validateResolution(badPartialCoverage)).toContain(
      "incomplete_coverage_requires_coverage_missing",
    );
    const badAmbiguous = { ...golden("ambiguous-subject"), missing: ["decision"] };
    expect(validateResolution(badAmbiguous)).toContain(
      "ambiguous_subject_requires_subject_missing",
    );
    const contested = golden("conflicting-grants");
    expect(
      validateResolution({
        ...contested,
        alternatives: [contested.alternatives[0]!],
      }),
    ).toContain("contested_requires_two_alternatives");
    expect(
      validateResolution({
        ...supported,
        conclusion: { value: "2", unit: "hours", validAt: C.queryValidInside, invalidAt: C.queryValidInside },
      }),
    ).toContain("conclusion_interval_invalid");
    expect(validateResolution({ ...supported, asOfValid: 1.5 })).toContain("as_of_valid_invalid");
    expect(validateResolution({ ...supported, schema: "cortex/other@1" })).toContain(
      "schema_invalid",
    );
  });
});

describe("contradictory grants and missing evidence", () => {
  test("two active incompatible approvals stay contested with both positions and no value", () => {
    const fixture = WORKSHOP_DECISION_FIXTURE;
    const entry = scenario("conflicting-grants");
    const resolution = golden(entry.id);
    expect(resolution.state).toBe("contested");
    expect(resolution.reason).toBe("conflict");
    expect(resolution.conclusion).toBeUndefined();
    expect(resolution.alternatives).toHaveLength(2);
    expect(resolution.alternatives.map((ref) => ref.evidenceId)).toEqual([
      "ev-grant-alpha-4h",
      "ev-grant-alpha-5h-conflict",
    ]);
    expect(resolution.alternatives.map((ref) => ref.approvalAuditHash)).toEqual([
      fixture.beliefs["belief-grant-alpha-4h"]!.approval!.approvalAuditHash,
      fixture.beliefs["belief-grant-alpha-5h-conflict"]!.approval!.approvalAuditHash,
    ]);
    expect(validateResolutionAgainstScenario(entry, resolution, fixture)).toEqual([]);
    expect(actionForResolutionState(resolution.state)).toBe("review");
  });

  test("budget that hides one contested position downgrades to partial/budget", () => {
    const entry = scenario("conflicting-grants-budget-downgrade");
    const resolution = golden(entry.id);
    expect(resolution.state).toBe("partial");
    expect(resolution.reason).toBe("budget");
    expect(resolution.conclusion).toBeUndefined();
    expect(resolution.missing).toContain("quote");
    expect(resolution.alternatives).toHaveLength(1);
    expect(resolution.alternatives[0]!.evidenceId).toBe("ev-grant-alpha-4h");
    expect(validateResolutionAgainstScenario(entry, resolution, WORKSHOP_DECISION_FIXTURE)).toEqual(
      [],
    );
  });

  test("forgotten approval and interrupted sync produce partial visible context only", () => {
    const fixture = WORKSHOP_DECISION_FIXTURE;
    for (const id of ["forgotten-sole-approval", "interrupted-sync"]) {
      const entry = scenario(id);
      const resolution = golden(id);
      expect(resolution.state).toBe("partial");
      expect(resolution.conclusion).toBeUndefined();
      expect(resolution.basis.length).toBeGreaterThan(0);
      expect(resolution.coverage).toBeUndefined();
      expect(validateResolutionAgainstScenario(entry, resolution, fixture)).toEqual([]);
      const serialized = canonicalize(resolution);
      expect(serialized).not.toContain("ev-grant-alpha-4h");
      expect(serialized).not.toContain("belief-grant-alpha-4h");
      expect(serialized).not.toContain(fixture.beliefs["belief-grant-alpha-4h"]!.approval!.approvalAuditHash);
      expect(serialized).not.toContain("revoked");
    }
    expect(golden("forgotten-sole-approval").reason).toBe("missing_support");
    expect(golden("forgotten-sole-approval").missing).toEqual([
      "approval",
      "coverage",
      "decision",
    ]);
    expect(golden("interrupted-sync").reason).toBe("incomplete_coverage");
    expect(golden("interrupted-sync").missing).toEqual(["coverage", "decision"]);
  });

  test("clipped proof, overflow and permission change withhold value without leaking hidden records", () => {
    const fixture = WORKSHOP_DECISION_FIXTURE;
    for (const id of [
      "hidden-proof-output-limit",
      "hidden-proof-filter",
      "register-overflow",
      "permission-change",
    ]) {
      const entry = scenario(id);
      const resolution = golden(id);
      expect(resolution.state).toBe("partial");
      expect(resolution.conclusion).toBeUndefined();
      expect(resolution.missing.length).toBeGreaterThan(0);
      expect(validateResolutionAgainstScenario(entry, resolution, fixture)).toEqual([]);
    }
    expect(golden("hidden-proof-output-limit").reason).toBe("budget");
    expect(golden("hidden-proof-output-limit").missing).toEqual(["quote"]);
    expect(golden("register-overflow").reason).toBe("incomplete_coverage");
    expect(golden("permission-change").missing).toEqual(["coverage", "decision"]);
  });

  test("no visible material is unknown with no answer-bearing items", () => {
    const entry = scenario("no-visible-material");
    const resolution = golden(entry.id);
    expect(resolution.state).toBe("unknown");
    expect(resolution.reason).toBe("missing_support");
    expect(resolution.basis).toEqual([]);
    expect(resolution.alternatives).toEqual([]);
    expect(resolution.conclusion).toBeUndefined();
    expect(validateResolutionAgainstScenario(entry, resolution, WORKSHOP_DECISION_FIXTURE)).toEqual(
      [],
    );
    expect(actionForResolutionState(resolution.state)).toBe("withhold");
  });

  test("general handbook rule remains supported during personal register interruption", () => {
    const entry = scenario("general-handbook-visibility");
    const resolution = golden(entry.id);
    expect(resolution.state).toBe("supported");
    expect(resolution.reason).toBe("applicable_default");
    expect(resolution.coverage).toEqual({
      method: "snapshot",
      revision: R.handbookSnapshot,
    });
    expect(resolution.conclusion?.value).toBe("2");
    expect(validateResolutionAgainstScenario(entry, resolution, WORKSHOP_DECISION_FIXTURE)).toEqual(
      [],
    );
  });
});

describe("authority policy and approval matching", () => {
  test("authorized roles pass and invalid authority forms fail closed", () => {
    const fixture = WORKSHOP_DECISION_FIXTURE;
    const authority = (beliefId: string, asOfRecorded = C.queryValidInside) =>
      validateDecisionAuthority({
        belief: fixture.beliefs[beliefId]!,
        evidence: fixture.evidence,
        policies: [fixture.policy],
        asOfRecorded,
      });
    const defaultAuth = authority("belief-default-2h");
    expect(defaultAuth.authorized).toBe(true);
    expect(defaultAuth.policyRevision).toBe(RESOLUTION_WORKSHOP_POLICY_REVISION);
    expect(authority("belief-request-alpha-6h").authorized).toBe(true);
    const grantAuth = authority("belief-grant-alpha-4h");
    expect(grantAuth.authorized).toBe(true);
    expect(grantAuth.approvalAuditHash).toBe(
      fixture.beliefs["belief-grant-alpha-4h"]!.approval!.approvalAuditHash,
    );
    expect(grantAuth.approverPrincipalId).toBe(fixture.principals.approver);
    expect(authority("belief-grant-alpha-5h-conflict").authorized).toBe(true);
    expect(authority("belief-revoke-alpha-4h").authorized).toBe(true);
    expect(authority("belief-deny-beta-request").authorized).toBe(true);
    expect(authority("belief-grant-alpha-3h-replacement", C.queryReplacement).authorized).toBe(
      true,
    );
    expect(authority("belief-grant-alpha-3h-replacement", C.queryValidInside).issues).toContain(
      "approval_after_recorded",
    );

    expect(authority("belief-grant-alpha-6h-private").issues).toEqual(
      expect.arrayContaining(["approval_missing", "metadata_only_approval"]),
    );
    expect(authority("belief-grant-alpha-6h-self-approved").issues).toEqual(
      expect.arrayContaining(["approver_self", "approver_kind", "approver_not_authorized"]),
    );
    expect(authority("belief-grant-alpha-6h-unauthorized").issues).toContain(
      "approver_not_authorized",
    );
    const imported = authority("belief-grant-alpha-6h-imported");
    expect(imported.authorized).toBe(false);
    expect(imported.issues).toContain("unreviewed_import");
    expect(authority("belief-grant-alpha-4h-other-setting").authorized).toBe(false);
  });

  test("approval must bind signer, scope, target, payload, kind, distinctness and recorded clock", () => {
    const fixture = WORKSHOP_DECISION_FIXTURE;
    const original = fixture.beliefs["belief-grant-alpha-4h"]!;
    const check = (mutate: (belief: typeof original) => void, asOfRecorded = C.queryValidInside) => {
      const belief = clone(original);
      mutate(belief);
      return verifyDecisionApproval(belief, [fixture.policy], asOfRecorded);
    };
    expect(check(() => {})).toMatchObject({
      valid: true,
      approvalAuditHash: original.approval!.approvalAuditHash,
    });
    expect(check((belief) => { belief.approval!.scopeId = fixture.scopes.betaRegister; }).issues).toContain(
      "approval_scope_mismatch",
    );
    expect(check((belief) => { belief.approval!.targetId = "other-belief"; }).issues).toContain(
      "approval_target_mismatch",
    );
    expect(check((belief) => { belief.approval!.payloadHash = sha256Hex("wrong"); }).issues).toContain(
      "approval_payload_mismatch",
    );
    expect(check((belief) => { belief.approval!.signatureVerified = false; }).issues).toContain(
      "approval_signature_unverified",
    );
    expect(check((belief) => { belief.approval!.metadata = { approvedBy: "human:someone" }; }).issues).toContain(
      "approval_signer_metadata_mismatch",
    );
    expect(check((belief) => { belief.approval!.entryHash = sha256Hex("drift"); }).issues).toContain(
      "approval_receipt_mismatch",
    );
    expect(check((belief) => { belief.standing = "proposed"; }).issues).toContain(
      "standing_not_accepted",
    );
    expect(check((belief) => { belief.imported = true; }).issues).toContain("unreviewed_import");
    expect(check((belief) => {}, C.grantRecorded - 1).issues).toContain("approval_after_recorded");
    expect(check((belief) => {}, C.grantRecorded).valid).toBe(true);
  });

  test("policy source authorization and effective policy history fail closed", () => {
    const fixture = WORKSHOP_DECISION_FIXTURE;
    const policies = [fixture.policy];
    expect(effectiveAuthorityPolicy(policies, C.policyEffectiveFrom)?.revision).toBe(
      fixture.policy.revision,
    );
    expect(effectiveAuthorityPolicy(policies, C.policyEffectiveFrom - 1)).toBeUndefined();
    const bounded = { ...fixture.policy, effectiveFrom: C.policyEffectiveFrom, effectiveTo: C.grantRecorded };
    expect(effectiveAuthorityPolicy([bounded], C.grantRecorded)).toBeUndefined();
    expect(effectiveAuthorityPolicy([bounded], C.grantRecorded - 1)).toBeDefined();
    expect(
      effectiveAuthorityPolicy(
        [bounded, { ...fixture.policy, revision: "overlap" }],
        C.requestRecorded,
      ),
    ).toBeUndefined();

    const wrongDefaultScope = clone(fixture.policy);
    wrongDefaultScope.settings[0]!.defaultSourceScopes = [fixture.scopes.alphaRegister];
    expect(
      validateDecisionAuthority({
        belief: fixture.beliefs["belief-default-2h"]!,
        evidence: fixture.evidence,
        policies: [wrongDefaultScope],
        asOfRecorded: C.queryValidInside,
      }).issues,
    ).toContain("default_source_not_authorized");

    const wrongDecisionScope = clone(fixture.policy);
    wrongDecisionScope.settings[0]!.decisionScopes = [fixture.scopes.handbook];
    expect(
      validateDecisionAuthority({
        belief: fixture.beliefs["belief-grant-alpha-4h"]!,
        evidence: fixture.evidence,
        policies: [wrongDecisionScope],
        asOfRecorded: C.queryValidInside,
      }).issues,
    ).toContain("decision_source_not_authorized");

    const r1 = clone(fixture.policy);
    r1.effectiveTo = C.grantRecorded + 1;
    const revoked = clone(fixture.policy);
    revoked.revision = "policy-workshop-2026-01-12.r2";
    revoked.effectiveFrom = C.grantRecorded + 1;
    revoked.settings[0]!.decisionMakerPrincipalIds = [fixture.principals.secondApprover];
    const queryAfterRevocation = validateDecisionAuthority({
      belief: fixture.beliefs["belief-grant-alpha-4h"]!,
      evidence: fixture.evidence,
      policies: [r1, revoked],
      asOfRecorded: C.queryValidInside,
    });
    expect(queryAfterRevocation.authorized).toBe(false);
    expect(queryAfterRevocation.issues).toContain("approver_not_authorized");

    const historicalGap = clone(fixture.policy);
    historicalGap.effectiveFrom = C.grantRecorded + 1;
    const beforePolicy = validateDecisionAuthority({
      belief: fixture.beliefs["belief-grant-alpha-4h"]!,
      evidence: fixture.evidence,
      policies: [historicalGap],
      asOfRecorded: C.queryValidInside,
    });
    expect(beforePolicy.authorized).toBe(false);
    expect(beforePolicy.issues).toContain("historical_authority_unavailable");
    expect(
      validateDecisionAuthority({
        belief: fixture.beliefs["belief-grant-alpha-4h"]!,
        evidence: fixture.evidence,
        policies: [historicalGap],
        asOfRecorded: C.grantRecorded,
      }).issues,
    ).toContain("policy_unavailable");

    const shared = createWorkshopFixture("same-scope");
    expect(
      validateDecisionAuthority({
        belief: shared.beliefs["belief-default-2h"]!,
        evidence: shared.evidence,
        policies: [shared.policy],
        asOfRecorded: C.queryValidInside,
      }).authorized,
    ).toBe(true);
    expect(
      validateDecisionAuthority({
        belief: shared.beliefs["belief-grant-alpha-4h"]!,
        evidence: shared.evidence,
        policies: [shared.policy],
        asOfRecorded: C.queryValidInside,
      }).authorized,
    ).toBe(true);
  });
});

describe("coverage and completeness rules", () => {
  test("complete register and snapshot proofs pass; every invalidation fails closed", () => {
    const request = { subject: "project:alpha", setting: "workshop-reservation" };
    const complete = makeCompleteRegisterCoverageProof();
    expect(evaluateCoverageProof(complete, request, C.queryValidInside)).toEqual({
      complete: true,
      failures: [],
      missing: [],
      coverage: { method: "register", revision: complete.revision },
    });
    expect(makeCompleteRegisterCoverageProof({ matchingEvents: 32 })).toBeDefined();
    expect(
      evaluateCoverageProof(
        makeCompleteRegisterCoverageProof({ matchingEvents: 32 }),
        request,
        C.queryValidInside,
      ).complete,
    ).toBe(true);

    const registerCases: Array<[Partial<typeof complete>, CoverageFailure]> = [
      [{ authorized: false }, "unauthorized_source"],
      [{ lookup: "partial" as unknown as "exhaustive_allowed" }, "inconsistent_lookup"],
      [{ consistent: false }, "incomplete_register"],
      [{ exhaustive: false }, "incomplete_register"],
      [{ truncated: true }, "truncated"],
      [{ overflowed: true }, "overflow"],
      [{ partialSync: true }, "partial_sync"],
      [{ stale: true }, "stale"],
      [{ missingFeeds: true }, "missing_feeds"],
      [{ unresolvedGaps: true }, "unresolved_gap"],
      [{ scopeRestricted: true }, "scope_restriction"],
      [{ filteredRequiredRecords: true }, "filtered_required_record"],
      [{ changedSince: true }, "changed_since_snapshot"],
      [{ matchingEvents: 33 }, "overflow"],
      [{ revision: "" }, "missing_revision"],
      [{ subject: "project:beta" }, "subject_mismatch"],
      [{ setting: "equipment-reservation" }, "setting_mismatch"],
      [{ asOfValid: C.queryValidInside + 1 }, "instant_mismatch"],
    ];
    for (const [overrides, failure] of registerCases) {
      const proof = makeCompleteRegisterCoverageProof(overrides);
      expect(coverageProofFailures(proof, request, C.queryValidInside)).toContain(failure);
      const evaluated = evaluateCoverageProof(proof, request, C.queryValidInside);
      expect(evaluated.complete).toBe(false);
      expect(evaluated.missing).toEqual(["coverage"]);
      expect(evaluated.coverage).toBeUndefined();
    }

    const snapshotRequest = { subject: "workshop", setting: "workshop-reservation" };
    const snapshot = makeCompleteSnapshotCoverageProof();
    expect(evaluateCoverageProof(snapshot, snapshotRequest, C.queryValidInside).complete).toBe(true);
    expect(
      evaluateCoverageProof(
        makeCompleteSnapshotCoverageProof({ asOfValid: C.handbookValidFrom }),
        snapshotRequest,
        C.handbookValidFrom,
      ).complete,
    ).toBe(true);
    const snapshotCases: Array<[Partial<typeof snapshot>, CoverageFailure]> = [
      [{ signed: false }, "unsigned_snapshot"],
      [{ authorized: false }, "unauthorized_source"],
      [{ asOfValid: C.handbookSnapshotCoveredTo }, "outside_covered_interval"],
      [{ asOfValid: C.handbookValidFrom - 1 }, "outside_covered_interval"],
      [{ truncated: true }, "truncated"],
      [{ overflowed: true }, "overflow"],
      [{ partialSync: true }, "partial_sync"],
      [{ stale: true }, "stale"],
      [{ missingFeeds: true }, "missing_feeds"],
      [{ unresolvedGaps: true }, "unresolved_gap"],
      [{ scopeRestricted: true }, "scope_restriction"],
      [{ filteredRequiredRecords: true }, "filtered_required_record"],
      [{ changedSince: true }, "changed_since_snapshot"],
      [{ revision: "" }, "missing_revision"],
      [{ subject: "project:alpha" }, "subject_mismatch"],
      [{ setting: "equipment-reservation" }, "setting_mismatch"],
      [{ asOfValid: C.queryValidInside + 1 }, "instant_mismatch"],
    ];
    for (const [overrides, failure] of snapshotCases) {
      const proof = makeCompleteSnapshotCoverageProof(overrides);
      // Keep the evaluation instant fixed except when testing the instant mismatch.
      const evaluated = evaluateCoverageProof(
        proof,
        snapshotRequest,
        failure === "instant_mismatch" ? C.queryValidInside : proof.asOfValid,
      );
      expect(evaluated.failures).toContain(failure);
      expect(evaluated.complete).toBe(false);
      expect(evaluated.missing).toEqual(["coverage"]);
    }
  });

  test("scenario coverage proofs stay on the authorized logical scope", () => {
    for (const variant of ["separate-scopes", "same-scope"] as const) {
      const fixture = createWorkshopFixture(variant);
      for (const entry of WORKSHOP_DECISION_SCENARIOS) {
        const proof = workshopCoverageProofForScenario(entry, fixture);
        if (!proof) continue;
        const logical = entry.expected.coverage!.coverageScopeLogical ?? "alphaRegister";
        expect(proof.scopeId).toBe(fixture.scopes[logical]);
        expect(proof.subject).toBe(entry.request.subject);
        expect(proof.setting).toBe(entry.request.setting);
        expect(proof.asOfValid).toBe(entry.asOfValid);
        if (entry.expected.coverage!.method === "snapshot") {
          expect(proof.method).toBe("snapshot");
          if (proof.method === "snapshot") {
            expect(proof.signed).toBe(true);
            expect(proof.authorized).toBe(true);
          }
        }
      }
    }
  });
});

describe("decision statement validation and fixture helpers", () => {
  test("statement validation enforces role, target, value and half-open interval rules", () => {
    const validDefault = WORKSHOP_DECISION_FIXTURE.beliefs["belief-default-2h"]!.statement;
    const validGrant = WORKSHOP_DECISION_FIXTURE.beliefs["belief-grant-alpha-4h"]!.statement;
    const validRevoke = WORKSHOP_DECISION_FIXTURE.beliefs["belief-revoke-alpha-4h"]!.statement;
    expect(decisionStatementIssues(validDefault)).toEqual([]);
    expect(decisionStatementIssues(validGrant)).toEqual([]);
    expect(decisionStatementIssues(validRevoke)).toEqual([]);
    expect(decisionStatementIssues({ ...validDefault, value: undefined })).toContain(
      "statement_value_required",
    );
    expect(decisionStatementIssues({ ...validGrant, unit: "hours", value: undefined })).toEqual(
      expect.arrayContaining(["statement_unit_without_value", "statement_value_required"]),
    );
    expect(decisionStatementIssues({ ...validGrant, unit: undefined })).toEqual([]);
    expect(
      decisionStatementIssues({ ...validGrant, subject: "*", role: "grant" }),
    ).toContain("statement_wildcard_subject_only_for_default");
    expect(decisionStatementIssues({ ...validRevoke, target: undefined })).toContain(
      "statement_target_required",
    );
    expect(decisionStatementIssues({ ...validRevoke, target: validRevoke.reference })).toContain(
      "statement_target_self",
    );
    expect(decisionStatementIssues({ ...validDefault, target: "x" })).toContain(
      "statement_target_not_allowed",
    );
    expect(
      decisionStatementIssues({ ...validGrant, invalidAt: validGrant.validAt }),
    ).toContain("statement_interval_invalid");
    expect(
      decisionStatementIssues({ ...validGrant, invalidAt: validGrant.validAt - 1 }),
    ).toContain("statement_interval_invalid");
    expect(decisionStatementIssues({ ...validGrant, validAt: Number.NaN })).toContain(
      "statement_valid_at_invalid",
    );
    expect(
      decisionStatementIssues({ ...validGrant, schema: "cortex/decision-statement@0" }),
    ).toContain("statement_schema_invalid");
  });

  test("belief consistency rejects projection drift, non-exact quotes and payload tamper", () => {
    const fixture = WORKSHOP_DECISION_FIXTURE;
    const original = fixture.beliefs["belief-grant-alpha-4h"]!;
    const issuesFor = (mutate: (belief: typeof original) => void) => {
      const belief = clone(original);
      mutate(belief);
      return validateDecisionBelief(belief, fixture.evidence);
    };
    expect(issuesFor(() => {})).toEqual([]);
    expect(issuesFor((belief) => { belief.claimKey = "project:alpha#other"; })).toContain(
      "belief_claim_key_mismatch",
    );
    expect(issuesFor((belief) => { belief.content = `${belief.content} `; })).toContain(
      "belief_content_not_canonical",
    );
    expect(issuesFor((belief) => { belief.invalidAt = C.grantValidTo + 1; })).toContain(
      "belief_invalid_at_mismatch",
    );
    expect(issuesFor((belief) => { belief.parents[0]!.quote = "not in source"; })).toContain(
      "parent_quote_not_exact_span",
    );
    expect(issuesFor((belief) => { belief.parents[0]!.contentHash = sha256Hex("drift"); })).toContain(
      "parent_content_hash_mismatch",
    );
    expect(issuesFor((belief) => { belief.derivedFrom = []; })).toContain(
      "belief_derived_from_parents_mismatch",
    );
    expect(issuesFor((belief) => { belief.payloadHash = sha256Hex("drift"); })).toContain(
      "belief_payload_hash_mismatch",
    );
    expect(issuesFor((belief) => { belief.recordedAt = C.handbookRecorded - 1; })).toContain(
      "belief_recorded_before_parent",
    );
    const retracted = clone(fixture.evidence);
    retracted["ev-grant-alpha-4h"]!.status = "retracted";
    expect(validateDecisionBelief(original, retracted)).toContain("parent_not_live");
  });

  test("source refs and approval fixtures derive exact spans and deterministic hashes", () => {
    const fixture = WORKSHOP_DECISION_FIXTURE;
    const ref = makeSourceRefForBelief(fixture, "belief-grant-alpha-4h");
    expect(ref.scopeId).toBe(fixture.scopes.alphaRegister);
    expect(ref.evidenceId).toBe("ev-grant-alpha-4h");
    expect(ref.beliefId).toBe("belief-grant-alpha-4h");
    expect(ref.contentHash).toBe(fixture.evidence["ev-grant-alpha-4h"]!.contentHash);
    expect(fixture.evidence["ev-grant-alpha-4h"]!.content.includes(ref.quote)).toBe(true);
    expect(ref.approvalAuditHash).toBe(
      fixture.beliefs["belief-grant-alpha-4h"]!.approval!.approvalAuditHash,
    );
    const approval = makeDecisionApprovalFixture(fixture.beliefs["belief-grant-alpha-4h"]!, {
      signedBy: fixture.principals.approver,
      signerKind: "human",
      createdAt: C.grantRecorded,
      seq: 10,
    });
    expect(approval).toEqual(fixture.beliefs["belief-grant-alpha-4h"]!.approval!);
    expect(decisionQuoteOccursOnParent("Workshop reservations last 2 hours", "2 hours")).toBe(
      true,
    );
    expect(decisionQuoteOccursOnParent("Workshop reservations last 2 hours", "3 hours")).toBe(
      false,
    );
    expect(validateDecisionStatement(validStatement())).toEqual([]);
  });
});

function validStatement() {
  return WORKSHOP_DECISION_FIXTURE.beliefs["belief-default-2h"]!.statement;
}

// Keep the `ResolutionReason`/`ResolutionState` imports exercised for the type
// surface even when tests assert primarily through literal values.
const reasonContract: ResolutionReason[] = [...RESOLUTION_REASONS];
const stateContract: ResolutionState[] = [...RESOLUTION_STATES];
void reasonContract;
void stateContract;
