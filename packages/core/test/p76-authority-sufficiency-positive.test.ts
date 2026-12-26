import { describe, expect, test } from "bun:test";

import {
  P76_AUTHORITY_SUFFICIENCY_SCHEMA,
  evaluateAuthoritySufficiency,
  type AuthorityEvidenceItem,
  type AuthorityStanding,
  type AuthoritySufficiencyResult,
} from "../src/p76-authority-sufficiency.ts";

function expectWellFormedResult(result: AuthoritySufficiencyResult) {
  expect(result.schema).toBe(P76_AUTHORITY_SUFFICIENCY_SCHEMA);
  expect(result.schema).toBe("cortex/p76-authority-sufficiency@1");
  expect(typeof result.reason).toBe("string");
  expect(result.reason.length).toBeGreaterThan(0);
  expect(Array.isArray(result.authoritativeIds)).toBe(true);
  expect(Array.isArray(result.conflictingValues)).toBe(true);
  expect(Array.isArray(result.topicalOnlyIds)).toBe(true);
}

describe("authority sufficiency independent positive control", () => {
  test("complete scoped register with a valid grant yields explicit authority", () => {
    const scopeId = "scope:positive-authority";
    const standing: AuthorityStanding = "scoped_register";
    const register: AuthorityEvidenceItem = {
      id: "register-scoped-1",
      scopeId,
      standing,
      claimKey: "claim:deploy-window",
      claimValue: "Tuesday 09:00 UTC",
      grantValid: true,
    };
    const topicalNote: AuthorityEvidenceItem = {
      id: "note-topical-1",
      scopeId,
      standing: "topical_note",
      claimKey: "claim:deploy-window",
      claimValue: "Tuesday 09:00 UTC",
      grantValid: false,
    };

    const result: AuthoritySufficiencyResult = evaluateAuthoritySufficiency({
      requiresAuthority: true,
      scopeId,
      items: [register, topicalNote],
    });

    expectWellFormedResult(result);
    expect(result.status).toBe("explicit_authority");
    expect(result.authoritativeIds).toContain(register.id);
    expect(result.authoritativeIds).not.toContain(topicalNote.id);
    expect(result.conflictingValues).toEqual([]);
    expect(result.topicalOnlyIds).toContain(topicalNote.id);
  });

  test("two competing active policies yield conflicting authority and preserve both values", () => {
    const scopeId = "scope:positive-authority";
    const policyStanding: AuthorityStanding = "approved_policy";
    const firstPolicy: AuthorityEvidenceItem = {
      id: "policy-a",
      scopeId,
      standing: policyStanding,
      claimKey: "claim:deploy-window",
      claimValue: "Tuesday 09:00 UTC",
      grantValid: true,
    };
    const secondPolicy: AuthorityEvidenceItem = {
      id: "policy-b",
      scopeId,
      standing: policyStanding,
      claimKey: "claim:deploy-window",
      claimValue: "Thursday 14:00 UTC",
      grantValid: true,
    };

    const result: AuthoritySufficiencyResult = evaluateAuthoritySufficiency({
      requiresAuthority: true,
      scopeId,
      items: [firstPolicy, secondPolicy],
    });

    expectWellFormedResult(result);
    expect(result.status).toBe("conflicting_authority");
    expect(result.conflictingValues).toHaveLength(2);
    expect([...result.conflictingValues].sort()).toEqual(
      [firstPolicy.claimValue, secondPolicy.claimValue].sort(),
    );
    expect(result.conflictingValues).toContain(firstPolicy.claimValue);
    expect(result.conflictingValues).toContain(secondPolicy.claimValue);
  });
});
