/**
 * Independent negative/failure controls for subject binding identity and scope.
 *
 * These tests import only the frozen contract from
 * "../src/p76-subject-binding.ts" and verify that:
 *   1. near-name lookalikes ("Project Alpha-2", "Project Alpa") never bind to
 *      the requested subject "Project Alpha" and are reported as rejected,
 *   2. an exact entity placed in a non-permitted scope fails with
 *      "scope_denied" and zero borrowed support.
 */

import { describe, expect, test } from "bun:test";

import {
  P76_SUBJECT_BINDING_SCHEMA,
  bindSubjectMentionsToScope,
  type SubjectBindingResult,
  type SubjectEvidenceCandidate,
} from "../src/p76-subject-binding.ts";

const PERMITTED_SCOPE = "scope:project-alpha-primary";
const OTHER_SCOPE = "scope:project-alpha-other";

function assertNoBorrowedSupport(result: SubjectBindingResult): void {
  expect(result.schema).toBe(P76_SUBJECT_BINDING_SCHEMA);
  expect(result.bound).toBe(false);
  expect(Array.isArray(result.matchedCandidateIds)).toBe(true);
  expect(result.matchedCandidateIds).toEqual([]);
  expect(Array.isArray(result.rejectedNearNameIds)).toBe(true);
  expect(Array.isArray(result.rejectedOutOfScopeIds)).toBe(true);
}

describe("p76 subject-binding independent negative controls", () => {
  test("near-name with suffix Project Alpha-2 is rejected as near_name_mismatch", () => {
    const candidate: SubjectEvidenceCandidate = {
      id: "cand_near_suffix",
      scopeId: PERMITTED_SCOPE,
      text: "Project Alpha-2 budget is approved for Q3.",
      canonicalEntity: "Project Alpha-2",
    };

    const result = bindSubjectMentionsToScope({
      requestedSubject: "Project Alpha",
      permittedScopes: [PERMITTED_SCOPE],
      candidates: [candidate],
    });

    assertNoBorrowedSupport(result);
    expect(result.reason).toBe("near_name_mismatch");
    expect(result.rejectedNearNameIds.length).toBeGreaterThan(0);
    expect(result.rejectedNearNameIds).toContain(candidate.id);
    expect(result.rejectedOutOfScopeIds).toEqual([]);
  });

  test("near-name typo Project Alpa is rejected as near_name_mismatch", () => {
    const candidate: SubjectEvidenceCandidate = {
      id: "cand_near_typo",
      scopeId: PERMITTED_SCOPE,
      text: "Project Alpa status is active in the permitted scope.",
      canonicalEntity: "Project Alpa",
    };

    const result = bindSubjectMentionsToScope({
      requestedSubject: "Project Alpha",
      permittedScopes: [PERMITTED_SCOPE],
      candidates: [candidate],
    });

    assertNoBorrowedSupport(result);
    expect(result.reason).toBe("near_name_mismatch");
    expect(result.rejectedNearNameIds.length).toBeGreaterThan(0);
    expect(result.rejectedNearNameIds).toContain(candidate.id);
    expect(result.rejectedOutOfScopeIds).toEqual([]);
  });

  test("exact entity in a non-permitted scope fails as scope_denied with zero borrowed support", () => {
    const exactOutOfScope: SubjectEvidenceCandidate = {
      id: "cand_exact_out_of_scope",
      scopeId: OTHER_SCOPE,
      text: "Project Alpha budget is approved for Q3.",
      canonicalEntity: "Project Alpha",
      verifiedAliases: ["Alpha Project"],
    };

    const result = bindSubjectMentionsToScope({
      requestedSubject: "Project Alpha",
      permittedScopes: [PERMITTED_SCOPE],
      candidates: [exactOutOfScope],
    });

    assertNoBorrowedSupport(result);
    expect(result.reason).toBe("scope_denied");
    expect(result.rejectedOutOfScopeIds.length).toBeGreaterThan(0);
    expect(result.rejectedOutOfScopeIds).toContain(exactOutOfScope.id);
    expect(result.rejectedNearNameIds).toEqual([]);
  });
});
