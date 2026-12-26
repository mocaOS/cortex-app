import { describe, expect, test } from "bun:test";

import {
  P74_GOVERNED_CONSOLIDATION_SCHEMA,
  evaluateGovernedObservation,
  type GovernedObservationCandidate,
  type GovernedStandingDecision,
  type ObservationSupportInput,
} from "../src/p74-governed-consolidation.ts";

function expectAcceptedDecision(decision: GovernedStandingDecision, claimKey: string) {
  expect(decision.schema).toBe(P74_GOVERNED_CONSOLIDATION_SCHEMA);
  expect(decision.claimKey).toBe(claimKey);
  expect(decision.standing).toBe("accepted");
  expect(decision.policySatisfied).toBe(true);
  expect(decision.reason.length).toBeGreaterThan(0);
}

describe("governed consolidation independent positive control", () => {
  test("private scope with one active support auto-accepts", () => {
    const claimKey = "claim:private:prefers-morning-focus";
    const support: ObservationSupportInput = {
      evidenceId: "ev-private-1",
      sourceRoot: "root-private-1",
      ownerPrincipalId: "owner-private-1",
      agentPrincipalId: "agent-private-1",
      quote: "Morning focus works best before the first meeting.",
      active: true,
      scopeId: "scope:private:owner-private-1",
    };
    const candidate: GovernedObservationCandidate = {
      scopeId: support.scopeId,
      scopeKind: "private",
      claimKey,
      content: "Morning focus is preferred before the first meeting.",
      supports: [support],
    };

    const decision = evaluateGovernedObservation(candidate);

    expectAcceptedDecision(decision, claimKey);
    expect(decision.distinctOwners).toBe(1);
    expect(decision.distinctEvidenceRoots).toBe(1);
    expect(decision.sybilCollapsedCount).toBe(0);
  });

  test("team scope with two distinct owners and roots reaches accepted", () => {
    const claimKey = "claim:team:deploy-window";
    const scopeId = "scope:team:platform";
    const supports: readonly ObservationSupportInput[] = [
      {
        evidenceId: "ev-team-1",
        sourceRoot: "root-team-a",
        ownerPrincipalId: "owner-team-a",
        agentPrincipalId: "agent-team-1",
        quote: "Deployments succeed during the Tuesday window.",
        active: true,
        scopeId,
      },
      {
        evidenceId: "ev-team-2",
        sourceRoot: "root-team-b",
        ownerPrincipalId: "owner-team-b",
        agentPrincipalId: "agent-team-2",
        quote: "The Tuesday deploy window has the lowest rollback rate.",
        active: true,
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

    expectAcceptedDecision(decision, claimKey);
    expect(decision.distinctOwners).toBe(2);
    expect(decision.distinctEvidenceRoots).toBe(2);
    expect(decision.sybilCollapsedCount).toBe(0);
  });

  test("org scope with two distinct roots and human approval reaches accepted", () => {
    const claimKey = "claim:org:retention-policy";
    const scopeId = "scope:org:acme";
    const supports: readonly ObservationSupportInput[] = [
      {
        evidenceId: "ev-org-1",
        sourceRoot: "root-org-a",
        ownerPrincipalId: "owner-org-a",
        agentPrincipalId: "agent-org-1",
        quote: "Retention runs for seven years for signed contracts.",
        active: true,
        scopeId,
      },
      {
        evidenceId: "ev-org-2",
        sourceRoot: "root-org-b",
        ownerPrincipalId: "owner-org-b",
        agentPrincipalId: "agent-org-2",
        quote: "Signed contract records are retained for seven years.",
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
      humanApproved: true,
    };

    const decision = evaluateGovernedObservation(candidate);

    expectAcceptedDecision(decision, claimKey);
    expect(decision.distinctOwners).toBe(2);
    expect(decision.distinctEvidenceRoots).toBe(2);
    expect(decision.sybilCollapsedCount).toBe(0);
  });
});
