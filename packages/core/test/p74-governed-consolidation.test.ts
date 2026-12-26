import { describe, expect, test } from "bun:test";

import {
  P74_GOVERNED_CONSOLIDATION_SCHEMA,
  evaluateGovernedObservation,
  type GovernedObservationCandidate,
  type ObservationSupportInput,
} from "../src/p74-governed-consolidation.ts";

function support(
  overrides: Partial<ObservationSupportInput> = {},
): ObservationSupportInput {
  return {
    evidenceId: "ev-1",
    sourceRoot: "root-1",
    ownerPrincipalId: "owner-1",
    agentPrincipalId: "agent-1",
    quote: "verbatim quote",
    active: true,
    scopeId: "scope-a",
    ...overrides,
  };
}

function candidate(
  overrides: Partial<GovernedObservationCandidate> = {},
): GovernedObservationCandidate {
  return {
    scopeId: "scope-a",
    scopeKind: "private",
    claimKey: "claim-1",
    content: "consolidated claim",
    supports: [],
    ...overrides,
  };
}

describe("evaluateGovernedObservation — support filtering", () => {
  test("rejects when no active in-scope support with a quote remains", () => {
    const decision = evaluateGovernedObservation(
      candidate({
        supports: [
          support({ active: false }),
          support({ scopeId: "other-scope" }),
          support({ quote: "   " }),
        ],
      }),
    );
    expect(decision.schema).toBe(P74_GOVERNED_CONSOLIDATION_SCHEMA);
    expect(decision.standing).toBe("rejected");
    expect(decision.policySatisfied).toBe(false);
    expect(decision.reason).toBe("no_active_in_scope_support");
    expect(decision.distinctOwners).toBe(0);
    expect(decision.distinctEvidenceRoots).toBe(0);
    expect(decision.sybilCollapsedCount).toBe(0);
  });

  test("ignores inactive, cross-scope and empty-quote supports in counts", () => {
    const decision = evaluateGovernedObservation(
      candidate({
        supports: [
          support({ ownerPrincipalId: "owner-1", sourceRoot: "root-1" }),
          support({ ownerPrincipalId: "owner-2", active: false }),
          support({ ownerPrincipalId: "owner-3", scopeId: "scope-b" }),
          support({ ownerPrincipalId: "owner-4", quote: "\n\t" }),
        ],
      }),
    );
    expect(decision.standing).toBe("accepted");
    expect(decision.distinctOwners).toBe(1);
    expect(decision.distinctEvidenceRoots).toBe(1);
    expect(decision.sybilCollapsedCount).toBe(0);
  });
});

describe("evaluateGovernedObservation — OB-07 counting", () => {
  test("collapses extra agents under one owner into sybilCollapsedCount", () => {
    const decision = evaluateGovernedObservation(
      candidate({
        scopeKind: "team",
        supports: [
          support({ agentPrincipalId: "agent-1", sourceRoot: "root-1" }),
          support({ agentPrincipalId: "agent-2", sourceRoot: "root-1" }),
          support({ agentPrincipalId: "agent-3", sourceRoot: "root-1" }),
        ],
      }),
    );
    expect(decision.distinctOwners).toBe(1);
    expect(decision.distinctEvidenceRoots).toBe(1);
    expect(decision.sybilCollapsedCount).toBe(2);
    expect(decision.standing).toBe("proposed");
    expect(decision.policySatisfied).toBe(false);
  });

  test("maps blank owner and root keys to their shared keys and counts joint pairs", () => {
    const decision = evaluateGovernedObservation(
      candidate({
        scopeKind: "team",
        supports: [
          support({ ownerPrincipalId: "owner-1", sourceRoot: "root-1" }),
          support({ ownerPrincipalId: "owner-2", sourceRoot: "root-2" }),
          support({ ownerPrincipalId: "  ", sourceRoot: "root-2" }),
        ],
      }),
    );
    expect(decision.distinctOwners).toBe(3);
    expect(decision.distinctEvidenceRoots).toBe(2);
    expect(decision.sybilCollapsedCount).toBe(0);
  });
});

describe("evaluateGovernedObservation — scope policy parity", () => {
  test("private scope auto-accepts a single valid support by default", () => {
    const decision = evaluateGovernedObservation(
      candidate({
        scopeKind: "private",
        supports: [support()],
      }),
    );
    expect(decision.standing).toBe("accepted");
    expect(decision.policySatisfied).toBe(true);
  });

  test("private scope honors explicit thresholds and human approval policy", () => {
    const belowThreshold = evaluateGovernedObservation(
      candidate({
        scopeKind: "private",
        supports: [support()],
      }),
      { minDistinctPrincipals: 2 },
    );
    expect(belowThreshold.standing).toBe("proposed");
    expect(belowThreshold.policySatisfied).toBe(false);

    const needsHuman = evaluateGovernedObservation(
      candidate({
        scopeKind: "private",
        supports: [support()],
      }),
      { requireHumanApproval: true },
    );
    expect(needsHuman.standing).toBe("corroborated");
    expect(needsHuman.policySatisfied).toBe(false);
    expect(needsHuman.reason).toBe("human_approval_required");

    const approved = evaluateGovernedObservation(
      candidate({
        scopeKind: "private",
        supports: [support()],
        humanApproved: true,
      }),
      { requireHumanApproval: true },
    );
    expect(approved.standing).toBe("accepted");
    expect(approved.policySatisfied).toBe(true);
  });

  test("team scope requires corroboration by default and accepts when met", () => {
    const single = evaluateGovernedObservation(
      candidate({ scopeKind: "team", supports: [support()] }),
    );
    expect(single.standing).toBe("proposed");
    expect(single.policySatisfied).toBe(false);

    const corroborated = evaluateGovernedObservation(
      candidate({
        scopeKind: "team",
        supports: [
          support({ ownerPrincipalId: "owner-1", sourceRoot: "root-1" }),
          support({ ownerPrincipalId: "owner-2", sourceRoot: "root-2" }),
        ],
      }),
    );
    expect(corroborated.standing).toBe("accepted");
    expect(corroborated.policySatisfied).toBe(true);
  });

  test("team scope with requireHumanApproval yields corroborated without approval", () => {
    const decision = evaluateGovernedObservation(
      candidate({
        scopeKind: "team",
        supports: [
          support({ ownerPrincipalId: "owner-1", sourceRoot: "root-1" }),
          support({ ownerPrincipalId: "owner-2", sourceRoot: "root-2" }),
        ],
      }),
      { requireHumanApproval: true },
    );
    expect(decision.standing).toBe("corroborated");
    expect(decision.policySatisfied).toBe(false);
    expect(decision.reason).toBe("human_approval_required");
  });

  test("org scope requires human approval by default", () => {
    const supports = [
      support({ ownerPrincipalId: "owner-1", sourceRoot: "root-1" }),
      support({ ownerPrincipalId: "owner-2", sourceRoot: "root-2" }),
    ];

    const unapproved = evaluateGovernedObservation(
      candidate({ scopeKind: "org", supports }),
    );
    expect(unapproved.standing).toBe("corroborated");
    expect(unapproved.policySatisfied).toBe(false);
    expect(unapproved.reason).toBe("human_approval_required");

    const approved = evaluateGovernedObservation(
      candidate({ scopeKind: "org", supports, humanApproved: true }),
    );
    expect(approved.standing).toBe("accepted");
    expect(approved.policySatisfied).toBe(true);

    const belowThreshold = evaluateGovernedObservation(
      candidate({
        scopeKind: "org",
        supports: [support()],
        humanApproved: true,
      }),
    );
    expect(belowThreshold.standing).toBe("proposed");
    expect(belowThreshold.policySatisfied).toBe(false);
  });

  test("requires both owner and root axes, never waives org approval and validates policy/candidate", () => {
    const twoOwnersOneRoot = evaluateGovernedObservation(
      candidate({
        scopeKind: "team",
        supports: [
          support({ ownerPrincipalId: "owner-1", sourceRoot: "root-1" }),
          support({ ownerPrincipalId: "owner-2", sourceRoot: "root-1" }),
        ],
      }),
    );
    expect(twoOwnersOneRoot.standing).toBe("proposed");
    expect(twoOwnersOneRoot.distinctOwners).toBe(2);
    expect(twoOwnersOneRoot.distinctEvidenceRoots).toBe(1);

    const oneOwnerTwoRoots = evaluateGovernedObservation(
      candidate({
        scopeKind: "team",
        supports: [
          support({ ownerPrincipalId: "owner-1", sourceRoot: "root-1" }),
          support({ ownerPrincipalId: "owner-1", sourceRoot: "root-2" }),
        ],
      }),
    );
    expect(oneOwnerTwoRoots.standing).toBe("proposed");
    expect(oneOwnerTwoRoots.distinctOwners).toBe(1);
    expect(oneOwnerTwoRoots.distinctEvidenceRoots).toBe(2);

    const orgUnapproved = evaluateGovernedObservation(
      candidate({
        scopeKind: "org",
        supports: [
          support({ ownerPrincipalId: "owner-1", sourceRoot: "root-1" }),
          support({ ownerPrincipalId: "owner-2", sourceRoot: "root-2" }),
        ],
        humanApproved: false,
      }),
      { requireHumanApproval: false },
    );
    expect(orgUnapproved.standing).toBe("corroborated");
    expect(orgUnapproved.policySatisfied).toBe(false);

    const invalid = evaluateGovernedObservation(
      candidate({ scopeId: "  ", supports: [support()] }),
    );
    expect(invalid.standing).toBe("rejected");
    expect(invalid.distinctOwners).toBe(0);

    const zeroThreshold = evaluateGovernedObservation(
      candidate({ scopeKind: "team", supports: [support()] }),
      { minDistinctPrincipals: 0, minDistinctEvidenceRoots: 0 },
    );
    expect(zeroThreshold.standing).toBe("accepted");

    const nonFinitePolicy = evaluateGovernedObservation(
      candidate({ scopeKind: "team", supports: [support()] }),
      { minDistinctPrincipals: Number.NaN, minDistinctEvidenceRoots: Number.POSITIVE_INFINITY },
    );
    expect(nonFinitePolicy.standing).toBe("proposed");
  });

  test("explicit thresholds override scope defaults", () => {
    const decision = evaluateGovernedObservation(
      candidate({
        scopeKind: "team",
        supports: [
          support({ ownerPrincipalId: "owner-1", sourceRoot: "root-1" }),
          support({ ownerPrincipalId: "owner-2", sourceRoot: "root-2" }),
        ],
      }),
      { minDistinctPrincipals: 3, minDistinctEvidenceRoots: 3 },
    );
    expect(decision.standing).toBe("proposed");
    expect(decision.policySatisfied).toBe(false);
  });
});
