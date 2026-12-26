import { describe, expect, test } from "bun:test";

import {
  P76_AUTHORITY_SUFFICIENCY_SCHEMA,
  evaluateAuthoritySufficiency,
  type AuthorityEvidenceItem,
} from "../src/p76-authority-sufficiency.ts";

const SCOPE = "scope:authority";

function makeItem(
  overrides: Partial<AuthorityEvidenceItem> = {},
): AuthorityEvidenceItem {
  return {
    id: "item-1",
    scopeId: SCOPE,
    standing: "approved_policy",
    claimKey: "renewal_notice_days",
    claimValue: "30",
    grantValid: true,
    ...overrides,
  };
}

describe("evaluateAuthoritySufficiency", () => {
  test("returns explicit_authority for a valid scoped register", () => {
    const result = evaluateAuthoritySufficiency({
      requiresAuthority: true,
      scopeId: SCOPE,
      items: [
        makeItem({
          id: "register-1",
          standing: "scoped_register",
          claimKey: "vendor_status",
          claimValue: "approved",
          grantValid: true,
        }),
        makeItem({
          id: "policy-1",
          standing: "approved_policy",
          claimKey: "vendor_status",
          claimValue: "approved",
          grantValid: true,
        }),
      ],
    });

    expect(result.schema).toBe(P76_AUTHORITY_SUFFICIENCY_SCHEMA);
    expect(result.status).toBe("explicit_authority");
    expect(result.authoritativeIds).toEqual(["register-1", "policy-1"]);
    expect(result.conflictingValues).toEqual([]);
    expect(result.topicalOnlyIds).toEqual([]);
    expect(result.reason.length).toBeGreaterThan(0);
  });

  test("human decision with valid grant is authoritative", () => {
    const result = evaluateAuthoritySufficiency({
      requiresAuthority: true,
      scopeId: SCOPE,
      items: [
        makeItem({
          id: "decision-1",
          standing: "human_decision",
          claimKey: "exception_granted",
          claimValue: "yes",
          grantValid: true,
        }),
      ],
    });

    expect(result.status).toBe("explicit_authority");
    expect(result.authoritativeIds).toEqual(["decision-1"]);
  });

  test("topical notes and unverified proposals never satisfy authority", () => {
    const result = evaluateAuthoritySufficiency({
      requiresAuthority: true,
      scopeId: SCOPE,
      items: [
        makeItem({
          id: "note-1",
          standing: "topical_note",
          grantValid: true,
        }),
        makeItem({
          id: "proposal-1",
          standing: "unverified_proposal",
          grantValid: true,
        }),
      ],
    });

    expect(result.status).toBe("missing_authority");
    expect(result.authoritativeIds).toEqual([]);
    expect(result.topicalOnlyIds).toEqual(["note-1"]);
    expect(result.reason).toBe("topical_only_evidence");
  });

  test("an authoritative standing with an invalid grant fails closed", () => {
    const result = evaluateAuthoritySufficiency({
      requiresAuthority: true,
      scopeId: SCOPE,
      items: [
        makeItem({
          id: "policy-invalid",
          standing: "approved_policy",
          grantValid: false,
        }),
      ],
    });

    expect(result.status).toBe("missing_authority");
    expect(result.authoritativeIds).toEqual([]);
    expect(result.topicalOnlyIds).toEqual([]);
    expect(result.reason).toBe("missing_authority");
  });

  test("drops out-of-scope and revoked items entirely", () => {
    const result = evaluateAuthoritySufficiency({
      requiresAuthority: true,
      scopeId: SCOPE,
      items: [
        makeItem({
          id: "other-scope",
          scopeId: "scope:other",
          standing: "approved_policy",
          grantValid: true,
        }),
        makeItem({
          id: "revoked-1",
          standing: "revoked",
          grantValid: true,
        }),
      ],
    });

    expect(result.status).toBe("missing_authority");
    expect(result.authoritativeIds).toEqual([]);
    expect(result.topicalOnlyIds).toEqual([]);
  });

  test("detects conflicting authoritative values for the same claim key", () => {
    const result = evaluateAuthoritySufficiency({
      requiresAuthority: true,
      scopeId: SCOPE,
      items: [
        makeItem({
          id: "policy-b",
          standing: "approved_policy",
          claimKey: "renewal_notice_days",
          claimValue: "60",
          grantValid: true,
        }),
        makeItem({
          id: "decision-a",
          standing: "human_decision",
          claimKey: "renewal_notice_days",
          claimValue: "30",
          grantValid: true,
        }),
        makeItem({
          id: "note-1",
          standing: "topical_note",
          claimKey: "renewal_notice_days",
          claimValue: "45",
        }),
      ],
    });

    expect(result.status).toBe("conflicting_authority");
    expect(result.authoritativeIds).toEqual(["policy-b", "decision-a"]);
    expect(result.conflictingValues).toEqual(["60", "30"]);
    expect(result.topicalOnlyIds).toEqual(["note-1"]);
    expect(result.reason).toBe("conflicting_authoritative_values");
  });

  test("matching exact values do not conflict", () => {
    const result = evaluateAuthoritySufficiency({
      requiresAuthority: true,
      scopeId: SCOPE,
      items: [
        makeItem({
          id: "policy-1",
          claimKey: "vendor_status",
          claimValue: "approved",
        }),
        makeItem({
          id: "register-1",
          standing: "scoped_register",
          claimKey: "vendor_status",
          claimValue: "approved",
        }),
      ],
    });

    expect(result.status).toBe("explicit_authority");
    expect(result.conflictingValues).toEqual([]);
    expect(result.authoritativeIds).toEqual(["policy-1", "register-1"]);
  });

  test("authority not required but absent still reports missing_authority", () => {
    const result = evaluateAuthoritySufficiency({
      requiresAuthority: false,
      scopeId: SCOPE,
      items: [
        makeItem({
          id: "note-1",
          standing: "topical_note",
        }),
      ],
    });

    expect(result.status).toBe("explicit_authority");
    expect(result.reason).toBe("authority_not_required");
    expect(result.authoritativeIds).toEqual([]);
    expect(result.topicalOnlyIds).toEqual(["note-1"]);
  });

  test("authority not required still reports explicit_authority when present", () => {
    const result = evaluateAuthoritySufficiency({
      requiresAuthority: false,
      scopeId: SCOPE,
      items: [makeItem({ id: "policy-1" })],
    });

    expect(result.status).toBe("explicit_authority");
    expect(result.authoritativeIds).toEqual(["policy-1"]);
  });
});
