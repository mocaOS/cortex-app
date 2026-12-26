/**
 * Independent positive control for the p76 subject-binding contract.
 *
 * Verifies that a requested subject resolves to a candidate in a permitted
 * scope both by exact canonical entity match and by verified alias, with no
 * near-name or out-of-scope rejections.
 */

import { describe, expect, test } from "bun:test";

import {
  P76_SUBJECT_BINDING_SCHEMA,
  bindSubjectMentionsToScope,
  type SubjectBindingResult,
  type SubjectEvidenceCandidate,
} from "../src/p76-subject-binding.ts";

describe("p76 subject binding positive control", () => {
  test("schema constant identifies the subject binding contract", () => {
    expect(P76_SUBJECT_BINDING_SCHEMA).toBe("cortex/p76-subject-binding@1");
  });

  test("exact entity in a permitted scope binds as bound_exact", () => {
    const candidates: readonly SubjectEvidenceCandidate[] = [
      {
        id: "cand_exact_acme",
        scopeId: "scope:team:orders",
        text: "Acme Corp reported higher revenue this quarter.",
        canonicalEntity: "Acme Corp",
      },
    ];

    const result: SubjectBindingResult = bindSubjectMentionsToScope({
      requestedSubject: "Acme Corp",
      permittedScopes: ["scope:team:orders"],
      candidates,
    });

    expect(result.schema).toBe(P76_SUBJECT_BINDING_SCHEMA);
    expect(result.bound).toBe(true);
    expect(result.reason).toBe("bound_exact");
    expect(result.matchedCandidateIds).toEqual(["cand_exact_acme"]);
    expect(result.rejectedNearNameIds).toEqual([]);
    expect(result.rejectedOutOfScopeIds).toEqual([]);
  });

  test("verified alias in a permitted scope binds as bound_verified_alias", () => {
    const candidates: readonly SubjectEvidenceCandidate[] = [
      {
        id: "cand_alias_acme",
        scopeId: "scope:team:orders",
        text: "ACME Holdings reported higher revenue this quarter.",
        canonicalEntity: "Acme Corp",
        verifiedAliases: ["ACME Holdings", "ACME"],
      },
    ];

    const result: SubjectBindingResult = bindSubjectMentionsToScope({
      requestedSubject: "ACME Holdings",
      permittedScopes: ["scope:team:orders"],
      candidates,
    });

    expect(result.schema).toBe(P76_SUBJECT_BINDING_SCHEMA);
    expect(result.bound).toBe(true);
    expect(result.reason).toBe("bound_verified_alias");
    expect(result.matchedCandidateIds).toEqual(["cand_alias_acme"]);
    expect(result.rejectedNearNameIds).toEqual([]);
    expect(result.rejectedOutOfScopeIds).toEqual([]);
  });
});
