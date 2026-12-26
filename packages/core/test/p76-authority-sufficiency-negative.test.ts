/**
 * Independent negative/failure controls for p76-authority-sufficiency.
 *
 * Consumes only the frozen contract from "../src/p76-authority-sufficiency.ts".
 * Dropping human/policy approval from a topical result that would otherwise be
 * OK must fail closed: status === "missing_authority" with an empty
 * authoritativeIds array. Topical notes, unverified proposals, revoked items
 * and invalid grants must never be promoted into authority.
 */

import { describe, expect, test } from "bun:test";

import {
  P76_AUTHORITY_SUFFICIENCY_SCHEMA,
  evaluateAuthoritySufficiency,
  type AuthorityEvidenceItem,
  type AuthorityStanding,
  type AuthoritySufficiencyResult,
} from "../src/p76-authority-sufficiency.ts";

const TARGET_SCOPE = "scope:authority-negative";
const OTHER_SCOPE = "scope:authority-other";
const CLAIM_KEY = "policy.remote_work";
const CLAIM_VALUE = "allowed";

function evidence(
  id: string,
  standing: AuthorityStanding,
  overrides: Partial<Omit<AuthorityEvidenceItem, "id" | "standing">> = {},
): AuthorityEvidenceItem {
  return {
    id,
    standing,
    scopeId: TARGET_SCOPE,
    claimKey: CLAIM_KEY,
    claimValue: CLAIM_VALUE,
    grantValid: true,
    ...overrides,
  };
}

function evaluate(
  items: readonly AuthorityEvidenceItem[],
): AuthoritySufficiencyResult {
  return evaluateAuthoritySufficiency({
    requiresAuthority: true,
    scopeId: TARGET_SCOPE,
    items,
  });
}

function expectWellFormed(result: AuthoritySufficiencyResult): void {
  expect(result.schema).toBe(P76_AUTHORITY_SUFFICIENCY_SCHEMA);
  expect(Array.isArray(result.authoritativeIds)).toBe(true);
  expect(Array.isArray(result.conflictingValues)).toBe(true);
  expect(Array.isArray(result.topicalOnlyIds)).toBe(true);
  expect(typeof result.reason).toBe("string");
}

function expectMissingAuthority(
  result: AuthoritySufficiencyResult,
  forbiddenIds: readonly string[] = [],
): void {
  expectWellFormed(result);
  expect(result.status).toBe("missing_authority");
  expect(result.status).not.toBe("explicit_authority");
  expect(result.status).not.toBe("conflicting_authority");
  expect(result.authoritativeIds).toEqual([]);
  for (const id of forbiddenIds) {
    expect(result.authoritativeIds).not.toContain(id);
  }
}

describe("p76-authority-sufficiency negative controls", () => {
  test("exposes the canonical schema", () => {
    expect(P76_AUTHORITY_SUFFICIENCY_SCHEMA).toBe(
      "cortex/p76-authority-sufficiency@1",
    );
  });

  test("baseline approval is explicit authority before approval is dropped", () => {
    const result = evaluate([
      evidence("policy-1", "approved_policy"),
      evidence("decision-1", "human_decision"),
      evidence("register-1", "scoped_register"),
    ]);

    expectWellFormed(result);
    expect(result.status).toBe("explicit_authority");
    expect(result.authoritativeIds).toContain("policy-1");
    expect(result.authoritativeIds).toContain("decision-1");
    expect(result.authoritativeIds).toContain("register-1");
  });

  test("topical_note alone never becomes authority", () => {
    const result = evaluate([evidence("topical-1", "topical_note")]);

    expectMissingAuthority(result, ["topical-1"]);
    expect(result.topicalOnlyIds).toContain("topical-1");
  });

  test("unverified_proposal alone never becomes authority", () => {
    const result = evaluate([
      evidence("proposal-1", "unverified_proposal"),
    ]);

    expectMissingAuthority(result, ["proposal-1"]);
  });

  test("revoked alone never becomes authority even with a valid grant", () => {
    const result = evaluate([
      evidence("revoked-1", "revoked", { grantValid: true }),
    ]);

    expectMissingAuthority(result, ["revoked-1"]);
  });

  for (const standing of [
    "approved_policy",
    "human_decision",
    "scoped_register",
  ] as const) {
    test(`${standing} with grantValid:false never becomes authority`, () => {
      const id = `invalid-${standing}`;
      const result = evaluate([
        evidence(id, standing, { grantValid: false }),
      ]);

      expectMissingAuthority(result, [id]);
    });
  }

  test("dropping approval from a mixed topical result fails closed", () => {
    const approvalItems = [
      evidence("policy-1", "approved_policy"),
      evidence("decision-1", "human_decision"),
      evidence("register-1", "scoped_register"),
    ];
    const nonAuthorityItems = [
      evidence("topical-1", "topical_note"),
      evidence("proposal-1", "unverified_proposal"),
      evidence("revoked-1", "revoked"),
      evidence("invalid-policy-1", "approved_policy", { grantValid: false }),
      evidence("invalid-decision-1", "human_decision", {
        grantValid: false,
      }),
      evidence("invalid-register-1", "scoped_register", {
        grantValid: false,
      }),
    ];

    const beforeDrop = evaluate([...approvalItems, ...nonAuthorityItems]);
    expectWellFormed(beforeDrop);
    expect(beforeDrop.status).toBe("explicit_authority");
    expect(beforeDrop.authoritativeIds.length).toBeGreaterThan(0);

    const afterDrop = evaluate(nonAuthorityItems);
    expectMissingAuthority(
      afterDrop,
      nonAuthorityItems.map((item) => item.id),
    );
    expect(afterDrop.authoritativeIds).toHaveLength(0);
  });

  test("approval in another scope does not authorize a topical hit", () => {
    const result = evaluate([
      evidence("other-scope-policy", "approved_policy", {
        scopeId: OTHER_SCOPE,
      }),
      evidence("topical-target", "topical_note"),
    ]);

    expectMissingAuthority(result, [
      "other-scope-policy",
      "topical-target",
    ]);
  });

  test("no evidence at all fails closed as missing authority", () => {
    expectMissingAuthority(evaluate([]));
  });
});
