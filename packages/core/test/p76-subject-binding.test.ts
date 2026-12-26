import { describe, expect, test } from "bun:test";

import {
  P76_SUBJECT_BINDING_SCHEMA,
  bindSubjectMentionsToScope,
  type SubjectBindingResult,
  type SubjectEvidenceCandidate,
} from "../src/p76-subject-binding.ts";

const SCOPE = "scope:subject-binding";
const OTHER_SCOPE = "scope:subject-binding-other";

function candidate(
  id: string,
  overrides: Partial<SubjectEvidenceCandidate> = {},
): SubjectEvidenceCandidate {
  return {
    id,
    scopeId: SCOPE,
    text: "Canonical evidence passage.",
    ...overrides,
  };
}

describe("p76 subject binding proposal", () => {
  test("exports schema and binds an exact canonical entity match", () => {
    expect(P76_SUBJECT_BINDING_SCHEMA).toBe("cortex/p76-subject-binding@1");

    const result = bindSubjectMentionsToScope({
      requestedSubject: "Project Alpha",
      permittedScopes: [SCOPE],
      candidates: [
        candidate("c-1", {
          canonicalEntity: "  project   ALPHA ",
          text: "The annual report for the initiative.",
        }),
      ],
    });

    const expected: SubjectBindingResult = {
      schema: P76_SUBJECT_BINDING_SCHEMA,
      bound: true,
      matchedCandidateIds: ["c-1"],
      rejectedNearNameIds: [],
      rejectedOutOfScopeIds: [],
      reason: "bound_exact",
    };
    expect(result).toEqual(expected);
  });

  test("binds an exact word-boundary match in candidate text", () => {
    const result = bindSubjectMentionsToScope({
      requestedSubject: "retention policy",
      permittedScopes: [SCOPE],
      candidates: [
        candidate("c-text", {
          text: "Archive notes confirm the Retention Policy applies for seven years.",
        }),
        candidate("c-other", {
          text: "A different handbook chapter.",
        }),
      ],
    });

    expect(result.bound).toBe(true);
    expect(result.reason).toBe("bound_exact");
    expect(result.matchedCandidateIds).toEqual(["c-text"]);
    expect(result.rejectedNearNameIds).toEqual([]);
  });

  test("binds a multi-word proper name containing lowercase connectors as bound_exact", () => {
    const result = bindSubjectMentionsToScope({
      requestedSubject: "Bank of America",
      permittedScopes: [SCOPE],
      candidates: [
        candidate("c-bank", {
          text: "Bank of America raised funds for the project.",
        }),
      ],
    });

    expect(result.bound).toBe(true);
    expect(result.reason).toBe("bound_exact");
    expect(result.matchedCandidateIds).toEqual(["c-bank"]);
  });

  test("classifies out-of-scope candidates as scope_denied when permittedScopes is empty", () => {
    const result = bindSubjectMentionsToScope({
      requestedSubject: "Alpha",
      permittedScopes: [],
      candidates: [
        candidate("c-empty-scope", {
          scopeId: OTHER_SCOPE,
          text: "An unrelated passage in another scope.",
        }),
      ],
    });

    expect(result.bound).toBe(false);
    expect(result.matchedCandidateIds).toEqual([]);
    expect(result.rejectedOutOfScopeIds).toEqual(["c-empty-scope"]);
    expect(result.reason).toBe("scope_denied");
  });

  test("binds a verified alias case-insensitively and trimmed", () => {
    const result = bindSubjectMentionsToScope({
      requestedSubject: "  Acme Corp  ",
      permittedScopes: [SCOPE],
      candidates: [
        candidate("c-alias", {
          canonicalEntity: "Acme Holdings Ltd",
          verifiedAliases: ["  ACME CORP ", "acme company"],
          text: "Registered entity details.",
        }),
      ],
    });

    expect(result.bound).toBe(true);
    expect(result.reason).toBe("bound_verified_alias");
    expect(result.matchedCandidateIds).toEqual(["c-alias"]);
    expect(result.rejectedNearNameIds).toEqual([]);
  });

  test("prefers bound_exact over bound_verified_alias when both match", () => {
    const result = bindSubjectMentionsToScope({
      requestedSubject: "Acme",
      permittedScopes: [SCOPE],
      candidates: [
        candidate("c-alias", {
          canonicalEntity: "Unrelated Legal Name",
          verifiedAliases: ["Acme"],
          text: "Alias source.",
        }),
        candidate("c-exact", {
          canonicalEntity: "Acme",
          text: "Exact source.",
        }),
      ],
    });

    expect(result.bound).toBe(true);
    expect(result.reason).toBe("bound_exact");
    expect(result.matchedCandidateIds).toEqual(["c-alias", "c-exact"]);
  });

  test("partitions out-of-scope candidates before matching and never binds them", () => {
    const result = bindSubjectMentionsToScope({
      requestedSubject: "Alpha",
      permittedScopes: [SCOPE],
      candidates: [
        candidate("c-out-exact", {
          scopeId: OTHER_SCOPE,
          canonicalEntity: "Alpha",
          text: "Out-of-scope exact entity.",
        }),
        candidate("c-out-alias", {
          scopeId: OTHER_SCOPE,
          canonicalEntity: "Beta",
          verifiedAliases: ["alpha"],
          text: "Out-of-scope verified alias.",
        }),
      ],
    });

    expect(result.bound).toBe(false);
    expect(result.matchedCandidateIds).toEqual([]);
    expect(result.rejectedNearNameIds).toEqual([]);
    expect(result.rejectedOutOfScopeIds).toEqual(["c-out-exact", "c-out-alias"]);
    expect(result.reason).toBe("scope_denied");
  });

  test("binds in-scope exact matches while still recording rejected out-of-scope matches", () => {
    const result = bindSubjectMentionsToScope({
      requestedSubject: "Alpha",
      permittedScopes: [SCOPE],
      candidates: [
        candidate("c-out", {
          scopeId: OTHER_SCOPE,
          canonicalEntity: "Alpha",
          text: "Borrowed support elsewhere.",
        }),
        candidate("c-in", {
          canonicalEntity: "Alpha",
          text: "Permitted support.",
        }),
      ],
    });

    expect(result.bound).toBe(true);
    expect(result.reason).toBe("bound_exact");
    expect(result.matchedCandidateIds).toEqual(["c-in"]);
    expect(result.rejectedOutOfScopeIds).toEqual(["c-out"]);
  });

  test("rejects prefix and suffix variants as near-name mismatches", () => {
    const result = bindSubjectMentionsToScope({
      requestedSubject: "alpha",
      permittedScopes: [SCOPE],
      candidates: [
        candidate("c-suffix-number", {
          canonicalEntity: "alpha-2",
          text: "Numbered sibling variant.",
        }),
        candidate("c-suffix-region", {
          canonicalEntity: "alpha-west",
          text: "Regional sibling variant.",
        }),
        candidate("c-typo", {
          canonicalEntity: "alpa",
          text: "One-edit spelling variant.",
        }),
      ],
    });

    expect(result.bound).toBe(false);
    expect(result.matchedCandidateIds).toEqual([]);
    expect(result.rejectedNearNameIds).toEqual([
      "c-suffix-number",
      "c-suffix-region",
      "c-typo",
    ]);
    expect(result.reason).toBe("near_name_mismatch");
  });

  test("rejects a shared token with a differing qualifier as a near-name mismatch", () => {
    const result = bindSubjectMentionsToScope({
      requestedSubject: "alpha west",
      permittedScopes: [SCOPE],
      candidates: [
        candidate("c-qualifier", {
          canonicalEntity: "alpha east",
          text: "Shares the leading token but differs in qualifier.",
        }),
      ],
    });

    expect(result.bound).toBe(false);
    expect(result.matchedCandidateIds).toEqual([]);
    expect(result.rejectedNearNameIds).toEqual(["c-qualifier"]);
    expect(result.reason).toBe("near_name_mismatch");
  });

  test("does not treat an identifier continuation as an exact boundary match", () => {
    const result = bindSubjectMentionsToScope({
      requestedSubject: "alpha",
      permittedScopes: [SCOPE],
      candidates: [
        candidate("c-ident", {
          canonicalEntity: "alpha-2",
          text: "Identifier continuation.",
        }),
      ],
    });

    expect(result.bound).toBe(false);
    expect(result.matchedCandidateIds).toEqual([]);
    expect(result.reason).toBe("near_name_mismatch");
  });

  test("detects near-name variants from candidate text when no canonical entity exists", () => {
    const result = bindSubjectMentionsToScope({
      requestedSubject: "Alpha",
      permittedScopes: [SCOPE],
      candidates: [
        candidate("c-text-near", {
          text: "The alpa rollout summary was filed separately.",
        }),
      ],
    });

    expect(result.bound).toBe(false);
    expect(result.rejectedNearNameIds).toEqual(["c-text-near"]);
    expect(result.reason).toBe("near_name_mismatch");
  });

  test("applies reason priority: near-name mismatch before scope denied", () => {
    const result = bindSubjectMentionsToScope({
      requestedSubject: "alpha",
      permittedScopes: [SCOPE],
      candidates: [
        candidate("c-out", {
          scopeId: OTHER_SCOPE,
          canonicalEntity: "alpha",
          text: "Out-of-scope exact match.",
        }),
        candidate("c-near", {
          canonicalEntity: "alpha-west",
          text: "Permitted near-name variant.",
        }),
      ],
    });

    expect(result.bound).toBe(false);
    expect(result.matchedCandidateIds).toEqual([]);
    expect(result.rejectedNearNameIds).toEqual(["c-near"]);
    expect(result.rejectedOutOfScopeIds).toEqual(["c-out"]);
    expect(result.reason).toBe("near_name_mismatch");
  });

  test("returns subject_missing when candidates are empty, unrelated or the subject is blank", () => {
    const empty = bindSubjectMentionsToScope({
      requestedSubject: "alpha",
      permittedScopes: [SCOPE],
      candidates: [],
    });
    expect(empty).toEqual({
      schema: P76_SUBJECT_BINDING_SCHEMA,
      bound: false,
      matchedCandidateIds: [],
      rejectedNearNameIds: [],
      rejectedOutOfScopeIds: [],
      reason: "subject_missing",
    });

    const unrelated = bindSubjectMentionsToScope({
      requestedSubject: "alpha",
      permittedScopes: [SCOPE],
      candidates: [candidate("c-unrelated", { canonicalEntity: "Beta", text: "Beta notes." })],
    });
    expect(unrelated.bound).toBe(false);
    expect(unrelated.matchedCandidateIds).toEqual([]);
    expect(unrelated.rejectedNearNameIds).toEqual([]);
    expect(unrelated.reason).toBe("subject_missing");

    const blank = bindSubjectMentionsToScope({
      requestedSubject: "   ",
      permittedScopes: [SCOPE],
      candidates: [candidate("c-any", { canonicalEntity: "Alpha", text: "Alpha notes." })],
    });
    expect(blank.bound).toBe(false);
    expect(blank.matchedCandidateIds).toEqual([]);
    expect(blank.reason).toBe("subject_missing");
  });

  test("deduplicates repeated candidate ids per bucket", () => {
    const result = bindSubjectMentionsToScope({
      requestedSubject: "Alpha",
      permittedScopes: [SCOPE],
      candidates: [
        candidate("c-dup", { canonicalEntity: "Alpha", text: "First mention." }),
        candidate("c-dup", { canonicalEntity: "Alpha", text: "Second mention." }),
        candidate("c-near-dup", { canonicalEntity: "alpha-2", text: "Near variant." }),
        candidate("c-near-dup", { canonicalEntity: "alpha-west", text: "Near variant." }),
        candidate("c-out-dup", {
          scopeId: OTHER_SCOPE,
          canonicalEntity: "Alpha",
          text: "Out of scope.",
        }),
        candidate("c-out-dup", {
          scopeId: OTHER_SCOPE,
          canonicalEntity: "Alpha",
          text: "Out of scope again.",
        }),
      ],
    });

    expect(result.matchedCandidateIds).toEqual(["c-dup"]);
    expect(result.rejectedNearNameIds).toEqual(["c-near-dup"]);
    expect(result.rejectedOutOfScopeIds).toEqual(["c-out-dup"]);
  });
});
