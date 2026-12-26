import { describe, expect, test } from "bun:test";

import {
  P74_GOVERNED_CONSOLIDATION_SCHEMA,
  evaluateGovernedObservation,
  type GovernedObservationCandidate,
  type GovernedStandingDecision,
  type ObservationSupportInput,
} from "../src/p74-governed-consolidation.ts";

function expectDecisionShape(
  decision: GovernedStandingDecision,
  claimKey: string,
) {
  expect(decision.schema).toBe(P74_GOVERNED_CONSOLIDATION_SCHEMA);
  expect(decision.claimKey).toBe(claimKey);
  expect(decision.reason.length).toBeGreaterThan(0);
}

describe("governed consolidation independent negative control", () => {
  test("five agents under one owner and one source root stay proposed in team scope", () => {
    const claimKey = "claim:team:weekly-experiment-cadence";
    const scopeId = "scope:team:growth";
    const supports: readonly ObservationSupportInput[] = [
      "agent:growth:1",
      "agent:growth:2",
      "agent:growth:3",
      "agent:growth:4",
      "agent:growth:5",
    ].map((agentPrincipalId, index) => ({
      evidenceId: `ev-team-sybil-${index + 1}`,
      sourceRoot: "root:team:shared-memo",
      ownerPrincipalId: "owner:team:shared-operator",
      agentPrincipalId,
      quote: `Duplicate summary ${index + 1} of the same shared memo.`,
      active: true,
      scopeId,
    }));
    const candidate: GovernedObservationCandidate = {
      scopeId,
      scopeKind: "team",
      claimKey,
      content: "Weekly experiments should run every Tuesday.",
      supports,
    };

    const decision = evaluateGovernedObservation(candidate);

    expectDecisionShape(decision, claimKey);
    expect(decision.standing).toBe("proposed");
    expect(decision.distinctOwners).toBe(1);
    expect(decision.distinctEvidenceRoots).toBe(1);
    expect(decision.sybilCollapsedCount).toBe(4);
    expect(decision.policySatisfied).toBe(false);
  });

  test("org scope with two distinct roots but no human approval stays corroborated", () => {
    const claimKey = "claim:org:retention-policy";
    const scopeId = "scope:org:acme";
    const supports: readonly ObservationSupportInput[] = [
      {
        evidenceId: "ev-org-unapproved-1",
        sourceRoot: "root:org:legal-memo",
        ownerPrincipalId: "owner:org:legal",
        agentPrincipalId: "agent:org:1",
        quote: "Signed contract records are retained for seven years.",
        active: true,
        scopeId,
      },
      {
        evidenceId: "ev-org-unapproved-2",
        sourceRoot: "root:org:finance-memo",
        ownerPrincipalId: "owner:org:finance",
        agentPrincipalId: "agent:org:2",
        quote: "Retention for signed contracts runs seven years.",
        active: true,
        scopeId,
      },
    ];
    const candidate: GovernedObservationCandidate = {
      scopeId,
      scopeKind: "org",
      claimKey,
      content: "Signed contracts are retained for seven years.",
      supports,
      humanApproved: false,
    };

    const decision = evaluateGovernedObservation(candidate);

    expectDecisionShape(decision, claimKey);
    expect(decision.standing).toBe("corroborated");
    expect(decision.distinctOwners).toBe(2);
    expect(decision.distinctEvidenceRoots).toBe(2);
    expect(decision.sybilCollapsedCount).toBe(0);
    expect(decision.policySatisfied).toBe(false);
  });

  test("active supports from another scope are ignored and leave the claim rejected", () => {
    const claimKey = "claim:team:cross-scope-only";
    const scopeId = "scope:team:alpha";
    const supports: readonly ObservationSupportInput[] = [
      {
        evidenceId: "ev-cross-scope-1",
        sourceRoot: "root:other-team:a",
        ownerPrincipalId: "owner:other-team:a",
        agentPrincipalId: "agent:other-team:1",
        quote: "Alpha team uses the Tuesday deploy window.",
        active: true,
        scopeId: "scope:team:beta",
      },
      {
        evidenceId: "ev-cross-scope-2",
        sourceRoot: "root:other-team:b",
        ownerPrincipalId: "owner:other-team:b",
        agentPrincipalId: "agent:other-team:2",
        quote: "Tuesday deployments are standard for the alpha team.",
        active: true,
        scopeId: "scope:team:gamma",
      },
    ];
    const candidate: GovernedObservationCandidate = {
      scopeId,
      scopeKind: "team",
      claimKey,
      content: "Alpha team deploys on Tuesdays.",
      supports,
    };

    const decision = evaluateGovernedObservation(candidate);

    expectDecisionShape(decision, claimKey);
    expect(decision.standing).toBe("rejected");
    expect(decision.distinctOwners).toBe(0);
    expect(decision.distinctEvidenceRoots).toBe(0);
    expect(decision.sybilCollapsedCount).toBe(0);
    expect(decision.policySatisfied).toBe(false);
  });

  test("inactive in-scope supports are ignored and leave the claim rejected", () => {
    const claimKey = "claim:team:inactive-only";
    const scopeId = "scope:team:platform";
    const supports: readonly ObservationSupportInput[] = [
      {
        evidenceId: "ev-inactive-1",
        sourceRoot: "root:team:retired-a",
        ownerPrincipalId: "owner:team:a",
        agentPrincipalId: "agent:team:1",
        quote: "Retired note one about Tuesday deploys.",
        active: false,
        scopeId,
      },
      {
        evidenceId: "ev-inactive-2",
        sourceRoot: "root:team:retired-b",
        ownerPrincipalId: "owner:team:b",
        agentPrincipalId: "agent:team:2",
        quote: "Retired note two about Tuesday deploys.",
        active: false,
        scopeId,
      },
    ];
    const candidate: GovernedObservationCandidate = {
      scopeId,
      scopeKind: "team",
      claimKey,
      content: "Tuesday is the preferred team deployment window.",
      supports,
    };

    const decision = evaluateGovernedObservation(candidate);

    expectDecisionShape(decision, claimKey);
    expect(decision.standing).toBe("rejected");
    expect(decision.distinctOwners).toBe(0);
    expect(decision.distinctEvidenceRoots).toBe(0);
    expect(decision.sybilCollapsedCount).toBe(0);
    expect(decision.policySatisfied).toBe(false);
  });
});
