/**
 * Wave 52 p52-candidates — scoped candidate admission, bounded follow-ups,
 * exact lookup, focused search, conflicting support, telemetry, cancellation
 * and one ablation switch per stage.
 */

import { describe, expect, test } from "bun:test";

import {
  DEFAULT_RESOLUTION_FETCH_ABLATION,
  MAX_EXACT_LOOKUP_EVENTS,
  MAX_FOCUSED_SEARCH_TERMS,
  MAX_SCOPED_CANDIDATES,
  RESOLUTION_BUDGET_REASONS,
  RESOLUTION_FETCH_ABLATION_KEYS,
  RESOLUTION_FETCH_TELEMETRY_SCHEMA,
  ablationEnabled,
  buildResolutionTelemetry,
  checkResolutionStop,
  evaluateConflictingSupport,
  followScopedReferences,
  runExactLookup,
  runFocusedSearch,
  selectScopedCandidates,
  type ExactLookupEvent,
  type ExactLookupInput,
  type FocusedSearchInput,
  type FocusedVisibleEvidence,
  type ReferenceFollowupInput,
  type ScopedCandidateInput,
  type ScopedCandidateInputRecord,
  type ScopedReferenceHit,
  type ScopedReferenceSource,
  type SupportPosition,
} from "../src/p52-candidates.ts";
import { referenceKey, scopedIdentityKey, type ReferenceQuery } from "../src/p52-refs.ts";
import {
  RESOLUTION_FIXED_CLOCK,
  WORKSHOP_DECISION_FIXTURE,
  makeSourceRefForBelief,
} from "./resolution-contract-fixtures.ts";
import type { SourceRef } from "../src/types.ts";

const C = RESOLUTION_FIXED_CLOCK;
const F = WORKSHOP_DECISION_FIXTURE;
const PROJECT_A = "project:alpha";
const PROJECT_B = "project:beta";
const ALPHA_SCOPE = F.scopes.alphaRegister;
const HANDBOOK_SCOPE = F.scopes.handbook;
const BETA_SCOPE = F.scopes.betaRegister;
const EXTRA_SCOPE = "scope:alpha-extra";
const SUBJECT = "project:alpha";
const SETTING = "workshop-reservation";
const AS_OF_VALID = C.queryValidInside;
const AS_OF_RECORDED = C.queryValidInside;

function candidateInput(
  overrides: Partial<ScopedCandidateInput> = {},
): ScopedCandidateInput {
  return {
    projectId: PROJECT_A,
    authorizedScopes: [ALPHA_SCOPE, HANDBOOK_SCOPE, BETA_SCOPE, EXTRA_SCOPE],
    subject: SUBJECT,
    setting: SETTING,
    asOfValid: AS_OF_VALID,
    asOfRecorded: AS_OF_RECORDED,
    candidates: [],
    ...overrides,
  };
}

function makeCandidate(
  overrides: Partial<ScopedCandidateInputRecord> = {},
): ScopedCandidateInputRecord {
  return {
    projectId: PROJECT_A,
    scopeId: ALPHA_SCOPE,
    evidenceId: "ev-grant-alpha-4h",
    content: F.evidence["ev-grant-alpha-4h"]!.content,
    live: true,
    authorized: true,
    owned: true,
    filterMatched: true,
    stage: "merged_search",
    score: 0.9,
    subject: SUBJECT,
    setting: SETTING,
    validAt: C.grantValidFrom,
    invalidAt: C.grantValidTo,
    recordedAt: C.grantRecorded,
    ...overrides,
  };
}

function makeRefSource(
  overrides: Partial<ScopedReferenceSource> = {},
): ScopedReferenceSource {
  return {
    projectId: PROJECT_A,
    scopeId: ALPHA_SCOPE,
    evidenceId: "ev-ref-source",
    text: "Policy REF-101 applies.",
    live: true,
    authorized: true,
    owned: true,
    filterMatched: true,
    ...overrides,
  };
}

function codeQuery(normalized = "ref-101"): ReferenceQuery {
  return {
    family: "code",
    normalized,
    key: referenceKey("code", normalized),
  };
}

function makeRefHit(
  query: ReferenceQuery,
  overrides: Partial<ScopedReferenceHit> = {},
): ScopedReferenceHit {
  return {
    family: query.family,
    normalized: query.normalized,
    projectId: PROJECT_A,
    scopeId: ALPHA_SCOPE,
    evidenceId: "ev-ref-hit",
    subject: SUBJECT,
    setting: SETTING,
    validAt: C.handbookValidFrom,
    recordedAt: C.handbookRecorded,
    contentHash: "hash-ref-hit",
    quote: "Policy REF-101 applies.",
    live: true,
    authorized: true,
    owned: true,
    filterMatched: true,
    ...overrides,
  };
}

function followInput(
  overrides: Partial<ReferenceFollowupInput> = {},
): ReferenceFollowupInput {
  return {
    projectId: PROJECT_A,
    authorizedScopes: [ALPHA_SCOPE, HANDBOOK_SCOPE, BETA_SCOPE, EXTRA_SCOPE],
    subject: SUBJECT,
    setting: SETTING,
    asOfValid: AS_OF_VALID,
    asOfRecorded: AS_OF_RECORDED,
    sources: [makeRefSource()],
    ...overrides,
  };
}

function makeExactEvent(
  overrides: Partial<ExactLookupEvent> = {},
): ExactLookupEvent {
  return {
    projectId: PROJECT_A,
    scopeId: ALPHA_SCOPE,
    evidenceId: "ev-grant-alpha-4h",
    subject: SUBJECT,
    setting: SETTING,
    reference: "grant:project-alpha:2026-01-12:4h",
    role: "grant",
    value: "4",
    unit: "hours",
    validAt: C.grantValidFrom,
    invalidAt: C.grantValidTo,
    recordedAt: C.grantRecorded,
    live: true,
    authorized: true,
    owned: true,
    filterMatched: true,
    contentHash: F.evidence["ev-grant-alpha-4h"]!.contentHash,
    quote: "four-hour workshop reservation (4 hours)",
    beliefId: "belief-grant-alpha-4h",
    ...overrides,
  };
}

function exactInput(
  overrides: Partial<ExactLookupInput> = {},
): ExactLookupInput {
  return {
    projectId: PROJECT_A,
    authorizedScopes: [ALPHA_SCOPE, HANDBOOK_SCOPE, BETA_SCOPE, EXTRA_SCOPE],
    subject: SUBJECT,
    setting: SETTING,
    asOfValid: AS_OF_VALID,
    asOfRecorded: AS_OF_RECORDED,
    ...overrides,
  };
}

function focusedEvidence(
  evidenceId: string,
  overrides: Partial<FocusedVisibleEvidence> = {},
): FocusedVisibleEvidence {
  const evidence = F.evidence[evidenceId]!;
  return {
    projectId: PROJECT_A,
    scopeId: evidence.scopeId,
    evidenceId: evidence.id,
    text: evidence.content,
    live: true,
    authorized: true,
    owned: true,
    filterMatched: true,
    ...overrides,
  };
}

function focusedInput(
  overrides: Partial<FocusedSearchInput> = {},
): FocusedSearchInput {
  return {
    projectId: PROJECT_A,
    authorizedScopes: [ALPHA_SCOPE, HANDBOOK_SCOPE, BETA_SCOPE, EXTRA_SCOPE],
    subject: SUBJECT,
    setting: SETTING,
    asOfValid: AS_OF_VALID,
    asOfRecorded: AS_OF_RECORDED,
    missingFacet: "quote",
    visibleEvidence: [focusedEvidence("ev-handbook-default-2h")],
    ...overrides,
  };
}

function positionFor(
  beliefId: string,
  overrides: Partial<SupportPosition> = {},
): SupportPosition {
  const belief = F.beliefs[beliefId]!;
  const statement = belief.statement;
  return {
    id: `position-${beliefId}`,
    role: statement.role,
    ...(statement.value !== undefined ? { value: statement.value } : {}),
    ...(statement.unit !== undefined ? { unit: statement.unit } : {}),
    basis: makeSourceRefForBelief(F, beliefId),
    authorityTier: 1,
    active: true,
    live: true,
    authorized: true,
    owned: true,
    filterMatched: true,
    tokens: 10,
    ...overrides,
  };
}

describe("p52 scoped candidate admission", () => {
  test("requires explicit live, authorized, owned and filter flags, scope and clocks", () => {
    const rejectedIds = [
      "ev-invisible",
      "ev-erased",
      "ev-missing-live",
      "ev-false-live",
      "ev-missing-authorized",
      "ev-missing-owned",
      "ev-missing-filter",
      "ev-unauthorized-scope",
      "ev-foreign-project",
      "ev-filtered",
      "ev-expired",
      "ev-future",
      "ev-late-recorded",
      "ev-wrong-subject",
      "ev-wrong-setting",
      "ev-invalid-interval",
    ];
    const candidates: ScopedCandidateInputRecord[] = [
      makeCandidate({ evidenceId: "ev-valid", score: 0.8 }),
      makeCandidate({ evidenceId: "ev-invisible", visible: false, content: "secret-invisible" }),
      makeCandidate({ evidenceId: "ev-erased", erased: true, content: "secret-erased" }),
      { ...makeCandidate({ evidenceId: "ev-missing-live" }), live: undefined } as unknown as ScopedCandidateInputRecord,
      makeCandidate({ evidenceId: "ev-false-live", live: false }),
      { ...makeCandidate({ evidenceId: "ev-missing-authorized" }), authorized: undefined } as unknown as ScopedCandidateInputRecord,
      { ...makeCandidate({ evidenceId: "ev-missing-owned" }), owned: undefined } as unknown as ScopedCandidateInputRecord,
      { ...makeCandidate({ evidenceId: "ev-missing-filter" }), filterMatched: undefined } as unknown as ScopedCandidateInputRecord,
      makeCandidate({
        evidenceId: "ev-unauthorized-scope",
        scopeId: "scope:hidden",
        content: "secret-scope",
      }),
      makeCandidate({
        evidenceId: "ev-foreign-project",
        projectId: PROJECT_B,
        scopeId: BETA_SCOPE,
        content: "secret-project",
      }),
      makeCandidate({ evidenceId: "ev-filtered", content: "secret-filtered" }),
      makeCandidate({
        evidenceId: "ev-expired",
        invalidAt: AS_OF_VALID,
        content: "secret-expired",
      }),
      makeCandidate({
        evidenceId: "ev-future",
        validAt: AS_OF_VALID + 1,
        invalidAt: AS_OF_VALID + 10,
        content: "secret-future",
      }),
      makeCandidate({
        evidenceId: "ev-late-recorded",
        recordedAt: AS_OF_RECORDED + 1,
        content: "secret-late",
      }),
      makeCandidate({ evidenceId: "ev-wrong-subject", subject: "project:beta", content: "secret-subject" }),
      makeCandidate({ evidenceId: "ev-wrong-setting", setting: "other-setting", content: "secret-setting" }),
      makeCandidate({
        evidenceId: "ev-invalid-interval",
        validAt: AS_OF_VALID,
        invalidAt: AS_OF_VALID,
        content: "secret-interval",
      }),
    ];
    const result = selectScopedCandidates(
      candidateInput({
        // The allowed set includes every rejected id except the filter miss: a
        // filter id never grants scope, ownership, liveness or clock validity.
        allowedEvidenceIds: [
          "ev-valid",
          ...rejectedIds.filter((id) => id !== "ev-filtered"),
        ],
        candidates,
      }),
    );

    expect(result.validRequest).toBe(true);
    expect(result.poolOverflow).toBe(false);
    expect(result.candidates.map((candidate) => candidate.evidenceId)).toEqual([
      "ev-valid",
    ]);
    expect("live" in (result.candidates[0] ?? {})).toBe(false);
    expect("rejected" in result).toBe(false);
    const serialized = JSON.stringify(result);
    for (const id of rejectedIds) {
      if (id === "ev-foreign-project") {
        // Only the selected candidate's own fields appear.
        expect(serialized).not.toContain("secret-project");
      }
      expect(serialized).not.toContain(`"${id}"`);
    }
    expect(serialized).not.toContain("secret-");
    expect(serialized).not.toContain("rejected");
    expect("rejected" in result).toBe(false);
  });

  test("deduplicates by scoped identity and keeps duplicate ids across scopes distinct but not across projects", () => {
    const candidates: ScopedCandidateInputRecord[] = [
      makeCandidate({ evidenceId: "ev-shared", scopeId: ALPHA_SCOPE, content: "scope-a-first" }),
      makeCandidate({ evidenceId: "ev-shared", scopeId: ALPHA_SCOPE, content: "scope-a-duplicate" }),
      makeCandidate({ evidenceId: "ev-shared", scopeId: EXTRA_SCOPE, content: "scope-b" }),
      makeCandidate({
        evidenceId: "ev-shared",
        projectId: PROJECT_B,
        scopeId: ALPHA_SCOPE,
        content: "foreign-same-scope",
      }),
      makeCandidate({
        evidenceId: "ev-shared",
        projectId: PROJECT_B,
        scopeId: BETA_SCOPE,
        content: "foreign-beta",
      }),
      makeCandidate({ evidenceId: "ev-other", scopeId: ALPHA_SCOPE, content: "other" }),
    ];
    const result = selectScopedCandidates(candidateInput({ candidates }));

    expect(result.candidates.map((candidate) => [candidate.scopeId, candidate.evidenceId, candidate.content])).toEqual([
      [ALPHA_SCOPE, "ev-shared", "scope-a-first"],
      [EXTRA_SCOPE, "ev-shared", "scope-b"],
      [ALPHA_SCOPE, "ev-other", "other"],
    ]);
    expect(JSON.stringify(result)).not.toContain("duplicate");
    expect(JSON.stringify(result)).not.toContain("foreign-");
    expect(
      scopedIdentityKey({ scopeId: ALPHA_SCOPE, evidenceId: "ev-shared" }),
    ).not.toBe(scopedIdentityKey({ scopeId: EXTRA_SCOPE, evidenceId: "ev-shared" }));
  });

  test("caps the pool at 40 unique items and never raises the cap", () => {
    const candidates = Array.from({ length: MAX_SCOPED_CANDIDATES + 5 }, (_value, index) =>
      makeCandidate({
        evidenceId: `ev-pool-${index}`,
        scopeId: index % 2 === 0 ? ALPHA_SCOPE : EXTRA_SCOPE,
        content: `content-${index}`,
      }),
    );
    const result = selectScopedCandidates(candidateInput({ candidates }));
    expect(result.candidates).toHaveLength(MAX_SCOPED_CANDIDATES);
    expect(result.poolOverflow).toBe(true);
    expect(result.candidates.at(-1)?.evidenceId).toBe("ev-pool-39");
    expect(JSON.stringify(result)).not.toContain("ev-pool-40");
    expect(JSON.stringify(result)).not.toContain("content-44");

    const narrowed = selectScopedCandidates(
      candidateInput({ candidates, maxPool: 2 }),
    );
    expect(narrowed.candidates.map((candidate) => candidate.evidenceId)).toEqual([
      "ev-pool-0",
      "ev-pool-1",
    ]);
    expect(narrowed.poolOverflow).toBe(true);

    const raised = selectScopedCandidates(
      candidateInput({ candidates, maxPool: 99 }),
    );
    expect(raised.candidates).toHaveLength(MAX_SCOPED_CANDIDATES);
    expect(raised.poolOverflow).toBe(true);

    const invalid = selectScopedCandidates(
      candidateInput({ asOfValid: Number.NaN, candidates: [makeCandidate()] }),
    );
    expect(invalid).toEqual({
      validRequest: false,
      candidates: [],
      poolOverflow: false,
    });
  });
});

describe("p52 bound reference follow-up", () => {
  test("makes one batched lookup over visible references and dedupes by scoped identity", () => {
    const calls: ReferenceQuery[][] = [];
    const source = makeRefSource({ text: "Policy REF-101 and REF-101 repeated; REF-202." });
    const result = followScopedReferences(
      followInput({ sources: [source] }),
      (queries) => {
        calls.push(queries.map((query) => ({ ...query })));
        if (calls.length > 1) throw new Error("recursive follow-up");
        return [
          makeRefHit(queries[0]!, { evidenceId: "ev-hit-a", quote: "visible quote A" }),
          makeRefHit(queries[0]!, { evidenceId: "ev-hit-a", quote: "duplicate quote" }),
          makeRefHit(queries[0]!, {
            evidenceId: "ev-hit-a",
            scopeId: EXTRA_SCOPE,
            quote: "visible quote B",
          }),
          makeRefHit(queries[1]!, {
            evidenceId: "ev-hit-202",
            quote: "hit 202 contains REF-999 for recursion",
          }),
        ];
      },
    );

    expect(calls).toHaveLength(1);
    expect(calls[0]?.map((query) => query.key)).toEqual([
      "code:ref-101",
      "code:ref-202",
    ]);
    expect(result.validRequest).toBe(true);
    expect(result.lookupCalled).toBe(true);
    expect(result.queries).toHaveLength(2);
    expect(result.references[0]?.origins).toEqual([
      { projectId: PROJECT_A, scopeId: ALPHA_SCOPE, evidenceId: "ev-ref-source" },
    ]);
    expect(result.references[0]?.hits).toHaveLength(2);
    expect(result.references[0]?.hits.map((hit) => hit.scopeId)).toEqual([
      ALPHA_SCOPE,
      EXTRA_SCOPE,
    ]);
    expect(result.references[0]?.hits[0]?.quote).toBe("visible quote A");
    expect(result.hits).toHaveLength(3);
    expect(result.hits.map((hit) => hit.evidenceId)).toEqual([
      "ev-hit-a",
      "ev-hit-a",
      "ev-hit-202",
    ]);
    expect(result.needsClarification).toBe(false);
    expect(result.queryOverflow).toBe(false);
    // No recursive query for a reference mentioned inside a hit quote.
    expect(result.queries.some((query) => query.normalized === "ref-999")).toBe(false);
    // No excluded-hit diagnostics/counts in the safe result.
    expect("rejected" in result).toBe(false);
    expect("collisions" in result).toBe(false);
    expect(JSON.stringify(result)).not.toContain("duplicate quote");
    expect(JSON.stringify(result)).toContain("hit 202 contains REF-999");
  });

  test("restricts inputs by explicit access flags, scope, filter and project", () => {
    const calls: ReferenceQuery[][] = [];
    const sources: ScopedReferenceSource[] = [
      makeRefSource({ text: "REF-999", visible: false }),
      makeRefSource({ text: "REF-998", erased: true }),
      makeRefSource({ text: "REF-997", live: false }),
      makeRefSource({ text: "REF-996", authorized: false }),
      makeRefSource({ text: "REF-995", owned: false }),
      makeRefSource({ text: "REF-994", filterMatched: false }),
      makeRefSource({ text: "REF-993", scopeId: "scope:hidden" }),
      makeRefSource({
        projectId: PROJECT_B,
        scopeId: BETA_SCOPE,
        text: "REF-992",
        evidenceId: "ev-foreign-source",
      }),
      makeRefSource({ text: "REF-991", evidenceId: "ev-filtered-source" }),
      makeRefSource({ text: "REF-101", evidenceId: "ev-visible-source" }),
    ];
    const result = followScopedReferences(
      followInput({
        // Filters narrow (ev-filtered-source is excluded); they never authorize.
        allowedEvidenceIds: [
          "ev-ref-source",
          "ev-visible-source",
          "ev-foreign-source",
        ],
        sources,
      }),
      (queries) => {
        calls.push(queries.map((query) => ({ ...query })));
        return [];
      },
    );

    expect(calls).toHaveLength(1);
    expect(calls[0]?.map((query) => query.normalized)).toEqual(["ref-101"]);
    expect(result.references[0]?.origins).toEqual([
      { projectId: PROJECT_A, scopeId: ALPHA_SCOPE, evidenceId: "ev-visible-source" },
    ]);

    let uncalledLookups = 0;
    const hiddenOnly = followScopedReferences(
      followInput({ sources: sources.slice(0, 8) }),
      () => {
        uncalledLookups += 1;
        return [];
      },
    );
    expect(uncalledLookups).toBe(0);
    expect(hiddenOnly.lookupCalled).toBe(false);
    expect(hiddenOnly.queries).toEqual([]);
  });

  test("rechecks every follow-up hit before scoped selection and hides excluded diagnostics", () => {
    const query = codeQuery();
    const hits: ScopedReferenceHit[] = [
      makeRefHit(query, { evidenceId: "ev-valid-hit", quote: "valid quote" }),
      makeRefHit(query, { evidenceId: "ev-hidden", visible: false, quote: "secret-hidden" }),
      makeRefHit(query, { evidenceId: "ev-erased", erased: true, quote: "secret-erased" }),
      makeRefHit(query, { evidenceId: "ev-live", live: false, quote: "secret-live" }),
      makeRefHit(query, { evidenceId: "ev-auth", authorized: false, quote: "secret-auth" }),
      makeRefHit(query, { evidenceId: "ev-owned", owned: false, quote: "secret-owned" }),
      makeRefHit(query, { evidenceId: "ev-filterflag", filterMatched: false, quote: "secret-filterflag" }),
      makeRefHit(query, { evidenceId: "ev-scope", scopeId: "scope:hidden", quote: "secret-scope" }),
      makeRefHit(query, { evidenceId: "ev-subject", subject: "project:beta", quote: "secret-subject" }),
      makeRefHit(query, { evidenceId: "ev-setting", setting: "other-setting", quote: "secret-setting" }),
      makeRefHit(query, { evidenceId: "ev-expired", invalidAt: AS_OF_VALID, quote: "secret-expired" }),
      makeRefHit(query, { evidenceId: "ev-future", validAt: AS_OF_VALID + 1, quote: "secret-future" }),
      makeRefHit(query, { evidenceId: "ev-late", recordedAt: AS_OF_RECORDED + 1, quote: "secret-late" }),
      makeRefHit(query, { evidenceId: "ev-interval", validAt: AS_OF_VALID, invalidAt: AS_OF_VALID - 1, quote: "secret-interval" }),
      makeRefHit(query, { evidenceId: "ev-filtered", quote: "secret-filtered" }),
      makeRefHit(query, { evidenceId: "ev-valid-hit", quote: "duplicate quote" }),
    ];
    const rejectedIds = [
      "ev-hidden",
      "ev-erased",
      "ev-live",
      "ev-auth",
      "ev-owned",
      "ev-filterflag",
      "ev-scope",
      "ev-subject",
      "ev-setting",
      "ev-expired",
      "ev-future",
      "ev-late",
      "ev-interval",
      "ev-filtered",
    ];
    const result = followScopedReferences(
      followInput({
        // Every rejected id except the filter miss is allowed: authorization
        // still comes from the explicit flags/scope/ownership/clocks.
        allowedEvidenceIds: [
          "ev-ref-source",
          "ev-valid-hit",
          ...rejectedIds.filter((id) => id !== "ev-filtered"),
        ],
      }),
      () => hits,
    );

    expect(result.references[0]?.hits.map((hit) => hit.evidenceId)).toEqual([
      "ev-valid-hit",
    ]);
    const serialized = JSON.stringify(result);
    expect(serialized).not.toContain("secret-");
    expect(serialized).not.toContain("duplicate quote");
    for (const id of rejectedIds) expect(serialized).not.toContain(`"${id}"`);
    for (const reason of [
      "expired",
      "hidden_scope",
      "other_project",
      "filtered_out",
      "erased",
      "duplicate",
    ]) {
      expect(serialized).not.toContain(`"${reason}"`);
    }

    // Foreign-only hit is excluded without leaking its identity/content.
    const foreignOnly = followScopedReferences(followInput(), () => [
      makeRefHit(query, {
        evidenceId: "ev-foreign-secret",
        projectId: PROJECT_B,
        scopeId: BETA_SCOPE,
        quote: "foreign-secret-quote",
      }),
    ]);
    expect(foreignOnly.references[0]?.hits).toEqual([]);
    expect(foreignOnly.needsClarification).toBe(false);
    expect(JSON.stringify(foreignOnly)).not.toContain("foreign-secret");
    expect(JSON.stringify(foreignOnly)).not.toContain(PROJECT_B);
  });

  test("rejects cross-project reuse with clarification and no leaked count", () => {
    const query = codeQuery();
    const result = followScopedReferences(followInput(), () => [
      makeRefHit(query, { evidenceId: "ev-target", quote: "target quote" }),
      makeRefHit(query, {
        evidenceId: "ev-foreign-secret",
        projectId: PROJECT_B,
        scopeId: BETA_SCOPE,
        quote: "foreign-secret-quote",
      }),
    ]);
    expect(result.needsClarification).toBe(true);
    expect(result.references[0]?.collision).toBe(true);
    expect(result.references[0]?.hits).toEqual([]);
    expect(result.hits).toEqual([]);
    expect("collisions" in result).toBe(false);
    const serialized = JSON.stringify(result);
    expect(serialized).not.toContain("foreign-secret");
    expect(serialized).not.toContain(PROJECT_B);
    expect(serialized).not.toContain("projectCount");
    expect(serialized).not.toContain("target quote");

    const sourceCollision = followScopedReferences(
      followInput({
        sources: [
          makeRefSource({ text: "REF-101", evidenceId: "ev-a" }),
          makeRefSource({
            text: "REF-101",
            projectId: PROJECT_B,
            scopeId: BETA_SCOPE,
            evidenceId: "ev-b",
          }),
        ],
      }),
      () => [],
    );
    expect(sourceCollision.needsClarification).toBe(true);
    expect(sourceCollision.lookupCalled).toBe(false);
    expect(JSON.stringify(sourceCollision)).not.toContain("ev-b");
  });

  test("caps at four distinct references, clamps caller narrowing and reports overflow as a boolean", () => {
    const calls: ReferenceQuery[][] = [];
    const result = followScopedReferences(
      followInput({
        sources: [
          makeRefSource({
            evidenceId: "ev-many",
            text: "REF-101 REF-102 REF-103 REF-104 REF-105 REF-106",
          }),
        ],
      }),
      (queries) => {
        calls.push(queries.map((query) => ({ ...query })));
        return [];
      },
    );
    expect(calls).toHaveLength(1);
    expect(calls[0]).toHaveLength(4);
    expect(result.queries.map((query) => query.normalized)).toEqual([
      "ref-101",
      "ref-102",
      "ref-103",
      "ref-104",
    ]);
    expect(result.queryOverflow).toBe(true);
    expect(result.references).toHaveLength(4);

    const narrowed = followScopedReferences(
      followInput({
        maxReferences: 2,
        sources: [
          makeRefSource({
            evidenceId: "ev-many",
            text: "REF-101 REF-102 REF-103",
          }),
        ],
      }),
      () => [],
    );
    expect(narrowed.queries.map((query) => query.normalized)).toEqual([
      "ref-101",
      "ref-102",
    ]);
    expect(narrowed.queryOverflow).toBe(true);

    const raised = followScopedReferences(
      followInput({
        maxReferences: 99,
        sources: [
          makeRefSource({
            evidenceId: "ev-many",
            text: "REF-101 REF-102 REF-103 REF-104 REF-105",
          }),
        ],
      }),
      () => [],
    );
    expect(raised.queries).toHaveLength(4);

    const explicit = followScopedReferences(
      followInput({
        sources: [
          makeRefSource({
            evidenceId: "ev-explicit",
            ref: "policy://remote-work",
            text: "",
          }),
        ],
      }),
      (queries) => {
        calls.push(queries.map((query) => ({ ...query })));
        return [];
      },
    );
    expect(explicit.queries[0]?.family).toBe("reference");
    expect(explicit.queries[0]?.normalized).toBe("policy://remote-work");
  });

  test("stops on cancellation/deadline and honors the referenceFollowup and cancellation ablations", () => {
    let called = 0;
    const signal = { cancelled: true };
    const cancelled = followScopedReferences(
      followInput({ signal }),
      () => {
        called += 1;
        return [];
      },
    );
    expect(called).toBe(0);
    expect(cancelled.lookupCalled).toBe(false);
    expect(cancelled.stopped).toBe(true);
    expect(cancelled.cancelled).toBe(true);

    const ablated = followScopedReferences(
      followInput({
        signal,
        ablation: { cancellation: false },
      }),
      (queries) => {
        called += 1;
        return [makeRefHit(queries[0]!)];
      },
    );
    expect(called).toBe(1);
    expect(ablated.stopped).toBe(false);
    expect(ablated.hits).toHaveLength(1);

    const midFlightSignal = { cancelled: false };
    const midFlight = followScopedReferences(
      followInput({ signal: midFlightSignal }),
      (queries) => {
        midFlightSignal.cancelled = true;
        return [makeRefHit(queries[0]!)];
      },
    );
    expect(midFlight.lookupCalled).toBe(true);
    expect(midFlight.stopped).toBe(true);
    expect(midFlight.cancelled).toBe(true);
    expect(midFlight.hits).toEqual([]);
    expect(midFlight.references).toEqual([]);

    let now = 0;
    const deadlineSignal = { deadlineAt: 100, now: () => now };
    const deadlineStopped = followScopedReferences(
      followInput({ signal: deadlineSignal }),
      (queries) => {
        now = 100;
        return [makeRefHit(queries[0]!)];
      },
    );
    expect(deadlineStopped.stopped).toBe(true);
    expect(deadlineStopped.deadlineExceeded).toBe(true);
    expect(deadlineStopped.hits).toEqual([]);

    const disabled = followScopedReferences(
      followInput({ ablation: { referenceFollowup: false } }),
      () => {
        throw new Error("follow-up disabled");
      },
    );
    expect(disabled.lookupCalled).toBe(false);
    expect(disabled.queries).toEqual([]);
    expect(disabled.hits).toEqual([]);
  });
});

describe("p52 exact register lookup", () => {
  test("admits matching scoped events, dedupes by scoped identity and keeps the lookup separate from ranking", () => {
    const queries: unknown[] = [];
    const events: ExactLookupEvent[] = [
      makeExactEvent({ evidenceId: "ev-valid", quote: "valid event quote" }),
      makeExactEvent({
        evidenceId: "ev-default",
        scopeId: HANDBOOK_SCOPE,
        role: "default",
        value: "2",
        reference: "handbook:default",
        quote: "default event quote",
        beliefId: "belief-default-2h",
      }),
      makeExactEvent({ evidenceId: "ev-valid", quote: "duplicate event quote" }),
      makeExactEvent({ evidenceId: "ev-hidden", visible: false, quote: "secret-hidden" }),
      makeExactEvent({ evidenceId: "ev-erased", erased: true, quote: "secret-erased" }),
      makeExactEvent({ evidenceId: "ev-live", live: false, quote: "secret-live" }),
      makeExactEvent({ evidenceId: "ev-auth", authorized: false, quote: "secret-auth" }),
      makeExactEvent({ evidenceId: "ev-owned", owned: false, quote: "secret-owned" }),
      makeExactEvent({ evidenceId: "ev-filterflag", filterMatched: false, quote: "secret-filterflag" }),
      makeExactEvent({ evidenceId: "ev-scope", scopeId: "scope:hidden", quote: "secret-scope" }),
      makeExactEvent({ evidenceId: "ev-foreign", projectId: PROJECT_B, scopeId: BETA_SCOPE, quote: "secret-foreign" }),
      makeExactEvent({ evidenceId: "ev-filtered", quote: "secret-filtered" }),
      makeExactEvent({ evidenceId: "ev-subject", subject: "project:beta", quote: "secret-subject" }),
      makeExactEvent({ evidenceId: "ev-setting", setting: "other-setting", quote: "secret-setting" }),
      makeExactEvent({ evidenceId: "ev-expired", invalidAt: AS_OF_VALID, quote: "secret-expired" }),
      makeExactEvent({ evidenceId: "ev-future", validAt: AS_OF_VALID + 1, quote: "secret-future" }),
      makeExactEvent({ evidenceId: "ev-late", recordedAt: AS_OF_RECORDED + 1, quote: "secret-late" }),
      makeExactEvent({
        evidenceId: "ev-interval",
        validAt: AS_OF_VALID,
        invalidAt: AS_OF_VALID,
        quote: "secret-interval",
      }),
    ];
    const rejectedIds = [
      "ev-hidden",
      "ev-erased",
      "ev-live",
      "ev-auth",
      "ev-owned",
      "ev-filterflag",
      "ev-scope",
      "ev-foreign",
      "ev-filtered",
      "ev-subject",
      "ev-setting",
      "ev-expired",
      "ev-future",
      "ev-late",
      "ev-interval",
    ];
    const result = runExactLookup(
      exactInput({
        allowedEvidenceIds: [
          "ev-valid",
          "ev-default",
          ...rejectedIds.filter((id) => id !== "ev-filtered"),
        ],
      }),
      (query) => {
        queries.push(query);
        return { events };
      },
    );

    expect(queries).toHaveLength(1);
    expect(queries[0]).toEqual({
      projectId: PROJECT_A,
      subject: SUBJECT,
      setting: SETTING,
      asOfValid: AS_OF_VALID,
      asOfRecorded: AS_OF_RECORDED,
    });
    expect(result.validRequest).toBe(true);
    expect(result.called).toBe(true);
    expect(result.overflow).toBe(false);
    expect(result.events.map((event) => event.evidenceId)).toEqual([
      "ev-valid",
      "ev-default",
    ]);
    expect("score" in (result.events[0] ?? {})).toBe(false);
    const serialized = JSON.stringify(result);
    expect(serialized).not.toContain("secret-");
    expect(serialized).not.toContain("duplicate event quote");
    for (const id of rejectedIds) expect(serialized).not.toContain(`"${id}"`);
    for (const reason of ["expired", "hidden", "other_project", "filtered_out"]) {
      expect(serialized).not.toContain(`"${reason}"`);
    }
  });

  test("caps matching events at 32 plus one overflow sentinel and stops", () => {
    const makeEvents = (count: number): ExactLookupEvent[] =>
      Array.from({ length: count }, (_value, index) =>
        makeExactEvent({
          evidenceId: `ev-exact-${index}`,
          reference: `grant:${index}`,
          quote: `quote-${index}`,
        }),
      );

    const exactly32 = runExactLookup(exactInput(), () => ({
      events: makeEvents(MAX_EXACT_LOOKUP_EVENTS),
    }));
    expect(exactly32.events).toHaveLength(MAX_EXACT_LOOKUP_EVENTS);
    expect(exactly32.overflow).toBe(false);

    const overflowed = runExactLookup(exactInput(), () => ({
      events: makeEvents(MAX_EXACT_LOOKUP_EVENTS + 1),
    }));
    expect(overflowed.events).toHaveLength(MAX_EXACT_LOOKUP_EVENTS);
    expect(overflowed.overflow).toBe(true);
    expect(overflowed.events.some((event) => event.evidenceId === "ev-exact-32")).toBe(false);

    const duplicateDoesNotOverflow = runExactLookup(exactInput(), () => ({
      events: [
        ...makeEvents(MAX_EXACT_LOOKUP_EVENTS),
        makeExactEvent({ evidenceId: "ev-exact-0", quote: "duplicate" }),
      ],
    }));
    expect(duplicateDoesNotOverflow.events).toHaveLength(MAX_EXACT_LOOKUP_EVENTS);
    expect(duplicateDoesNotOverflow.overflow).toBe(false);

    const sentinel = runExactLookup(exactInput(), () => ({
      events: makeEvents(1),
      overflowSentinel: true,
    }));
    expect(sentinel.overflow).toBe(true);
    expect(sentinel.events).toHaveLength(1);
  });

  test("stops on cancellation/deadline and honors exactLookup and cancellation ablations", () => {
    let called = 0;
    const signal = { cancelled: true };
    const cancelled = runExactLookup(exactInput({ signal }), () => {
      called += 1;
      return { events: [makeExactEvent()] };
    });
    expect(called).toBe(0);
    expect(cancelled.called).toBe(false);
    expect(cancelled.stopped).toBe(true);
    expect(cancelled.events).toEqual([]);

    const midFlightSignal = { cancelled: false };
    const midFlight = runExactLookup(
      exactInput({ signal: midFlightSignal }),
      () => {
        midFlightSignal.cancelled = true;
        return { events: [makeExactEvent()] };
      },
    );
    expect(midFlight.called).toBe(true);
    expect(midFlight.stopped).toBe(true);
    expect(midFlight.events).toEqual([]);

    let now = 0;
    const deadlineSignal = { deadlineAt: 50, now: () => now };
    const deadlineStopped = runExactLookup(
      exactInput({ signal: deadlineSignal }),
      () => {
        now = 50;
        return { events: [makeExactEvent()] };
      },
    );
    expect(deadlineStopped.deadlineExceeded).toBe(true);
    expect(deadlineStopped.events).toEqual([]);

    const ablatedCancellation = runExactLookup(
      exactInput({ signal, ablation: { cancellation: false } }),
      () => {
        called += 1;
        return { events: [makeExactEvent()] };
      },
    );
    expect(called).toBe(1);
    expect(ablatedCancellation.stopped).toBe(false);
    expect(ablatedCancellation.events).toHaveLength(1);

    const disabled = runExactLookup(
      exactInput({ ablation: { exactLookup: false } }),
      () => {
        throw new Error("exact lookup disabled");
      },
    );
    expect(disabled.called).toBe(false);
    expect(disabled.events).toEqual([]);
    expect(disabled.overflow).toBe(false);
  });
});

describe("p52 focused search", () => {
  test("calls once with terms from visible evidence only and strictly admits hits", () => {
    const queries: unknown[] = [];
    const visible = focusedEvidence("ev-handbook-default-2h");
    const hiddenEvidence = focusedEvidence("ev-grant-alpha-4h", {
      text: "SecretTerm forbiddenterm REF-999",
      scopeId: "scope:hidden",
    });
    const hiddenFlag = focusedEvidence("ev-request-alpha-6h", {
      text: "Flaggedterm forbidden",
      live: false,
    });
    const result = runFocusedSearch(
      focusedInput({
        allowedEvidenceIds: [
          "ev-handbook-default-2h",
          "ev-grant-alpha-4h",
          "ev-request-alpha-6h",
          "ev-focused-hit",
          "ev-focused-hidden",
        ],
        visibleEvidence: [visible, hiddenEvidence, hiddenFlag],
      }),
      (query) => {
        queries.push(query);
        if (queries.length > 1) throw new Error("second focused search");
        return [
          makeCandidate({
            evidenceId: "ev-focused-hit",
            scopeId: ALPHA_SCOPE,
            content: "Focused policy hit",
            stage: "merged_search",
          }),
          makeCandidate({
            evidenceId: "ev-focused-hidden",
            scopeId: "scope:hidden",
            content: "secret-focused",
          }),
          makeCandidate({
            evidenceId: "ev-focused-hit",
            scopeId: ALPHA_SCOPE,
            content: "duplicate focused hit",
          }),
        ];
      },
    );

    expect(queries).toHaveLength(1);
    const sent = queries[0] as { terms: string[]; missingFacet: string; subject: string };
    expect(sent.missingFacet).toBe("quote");
    expect(sent.subject).toBe(SUBJECT);
    expect(sent.terms.length).toBeLessThanOrEqual(MAX_FOCUSED_SEARCH_TERMS);
    expect(sent.terms).toContain("workshop");
    expect(sent.terms).toContain("reservations");
    expect(sent.terms).toContain("hours");
    expect(sent.terms).not.toContain("secretterm");
    expect(sent.terms).not.toContain("forbiddenterm");
    expect(sent.terms).not.toContain("flaggedterm");
    expect(result.validRequest).toBe(true);
    expect(result.called).toBe(true);
    expect(result.hits.map((hit) => [hit.evidenceId, hit.stage])).toEqual([
      ["ev-focused-hit", "focused_search"],
    ]);
    const serialized = JSON.stringify(result);
    expect(serialized).not.toContain("secret-focused");
    expect(serialized).not.toContain("duplicate focused hit");
    expect(serialized).not.toContain("ev-focused-hidden");
    expect(serialized).not.toContain("forbiddenterm");
  });

  test("skips the call without a missing facet, visible terms, or when ablated", () => {
    let called = 0;
    const seam = () => {
      called += 1;
      return [];
    };
    expect(runFocusedSearch(focusedInput({ missingFacet: "  " }), seam).called).toBe(false);
    expect(runFocusedSearch(focusedInput({ visibleEvidence: [] }), seam).called).toBe(false);
    expect(
      runFocusedSearch(
        focusedInput({
          visibleEvidence: [
            focusedEvidence("ev-handbook-default-2h", { scopeId: "scope:hidden" }),
          ],
        }),
        seam,
      ).called,
    ).toBe(false);
    const ablated = runFocusedSearch(
      focusedInput({ ablation: { focusedSearch: false } }),
      () => {
        throw new Error("focused search disabled");
      },
    );
    expect(ablated.called).toBe(false);
    expect(ablated.terms).toEqual([]);
    expect(called).toBe(0);
  });

  test("stops on cancellation/deadline and honors the cancellation ablation", () => {
    let called = 0;
    const signal = { cancelled: true };
    const cancelled = runFocusedSearch(focusedInput({ signal }), () => {
      called += 1;
      return [];
    });
    expect(called).toBe(0);
    expect(cancelled.called).toBe(false);
    expect(cancelled.stopped).toBe(true);

    const midSignal = { cancelled: false };
    const mid = runFocusedSearch(focusedInput({ signal: midSignal }), () => {
      midSignal.cancelled = true;
      return [makeCandidate({ evidenceId: "ev-focused-mid" })];
    });
    expect(mid.called).toBe(true);
    expect(mid.stopped).toBe(true);
    expect(mid.hits).toEqual([]);

    let now = 0;
    const deadline = runFocusedSearch(
      focusedInput({ signal: { deadlineAt: 10, now: () => now } }),
      () => {
        now = 10;
        return [makeCandidate({ evidenceId: "ev-focused-deadline" })];
      },
    );
    expect(deadline.deadlineExceeded).toBe(true);
    expect(deadline.hits).toEqual([]);

    const ablated = runFocusedSearch(
      focusedInput({ signal, ablation: { cancellation: false } }),
      () => {
        called += 1;
        return [makeCandidate({ evidenceId: "ev-focused-ok" })];
      },
    );
    expect(called).toBe(1);
    expect(ablated.stopped).toBe(false);
    expect(ablated.hits).toHaveLength(1);
  });
});

describe("p52 conflicting support", () => {
  test("keeps equally authoritative incompatible outcomes contested with both positions", () => {
    const grant4 = positionFor("belief-grant-alpha-4h");
    const grant5 = positionFor("belief-grant-alpha-5h-conflict");
    const shadowedDefault = positionFor("belief-default-2h", { authorityTier: 0 });
    const inactive = positionFor("belief-grant-alpha-6h-private", {
      active: false,
      id: "inactive-position",
    });
    const result = evaluateConflictingSupport({
      positions: [grant4, grant5, shadowedDefault, inactive],
      maxTokens: 100,
    });

    // Matches frozen scenario `conflicting-grants`: contested/conflict, two alternatives, no value.
    expect(result.validRequest).toBe(true);
    expect(result.kind).toBe("contested");
    expect(result.state).toBe("contested");
    expect(result.reason).toBe("conflict");
    expect(result.visible).toHaveLength(2);
    expect(result.visible.map((position) => position.value)).toEqual(["4", "5"]);
    expect(result.missing).toEqual([]);
    expect(result.usedTokens).toBe(20);
    expect(result.visible.some((position) => position.id === "inactive-position")).toBe(false);
    expect(JSON.stringify(result)).not.toContain("inactive-position");
  });

  test("downgrades to partial/budget (or unknown/budget) when the budget hides one side", () => {
    const grant4 = positionFor("belief-grant-alpha-4h");
    const grant5 = positionFor("belief-grant-alpha-5h-conflict");
    const partial = evaluateConflictingSupport({
      positions: [grant4, grant5],
      maxTokens: 12,
    });
    // Matches frozen scenario `conflicting-grants-budget-downgrade`.
    expect(partial.kind).toBe("budget_downgrade");
    expect(partial.state).toBe("partial");
    expect(partial.reason).toBe("budget");
    expect(partial.visible).toHaveLength(1);
    expect(partial.visible[0]?.value).toBe("4");
    expect(partial.missing).toEqual(["quote"]);
    expect(partial.usedTokens).toBe(10);

    const none = evaluateConflictingSupport({
      positions: [grant4, grant5],
      maxTokens: 5,
    });
    expect(none.kind).toBe("budget_downgrade");
    expect(none.state).toBe("unknown");
    expect(none.reason).toBe("budget");
    expect(none.visible).toEqual([]);
    expect(none.missing).toEqual(["quote"]);
    expect(none.usedTokens).toBe(0);

    const unaffordableSecond = evaluateConflictingSupport({
      positions: [
        positionFor("belief-grant-alpha-4h", { tokens: 8 }),
        positionFor("belief-grant-alpha-5h-conflict", { tokens: 20 }),
      ],
      maxTokens: 10,
    });
    expect(unaffordableSecond.visible.map((position) => position.value)).toEqual(["4"]);
    expect(unaffordableSecond.state).toBe("partial");

    const customCost = evaluateConflictingSupport({
      positions: [grant4, grant5],
      maxTokens: 10,
      costOf: (position) => (position.unit === "hours" ? 5 : 0),
    });
    expect(customCost.kind).toBe("contested");
    expect(customCost.visible).toHaveLength(2);
  });

  test("treats compatible top-tier outcomes as single and filters hidden/inactive positions", () => {
    const grant4a = positionFor("belief-grant-alpha-4h");
    const grant4b = positionFor("belief-grant-alpha-4h", {
      id: "position-grant-4-other",
      basis: { ...grant4a.basis, evidenceId: "ev-grant-alpha-4h-copy" },
    });
    const hidden = positionFor("belief-grant-alpha-5h-conflict", {
      id: "hidden-position",
      live: false,
    });
    const result = evaluateConflictingSupport({
      positions: [grant4a, grant4b, hidden],
      maxTokens: 100,
    });
    expect(result.kind).toBe("single");
    expect(result.state).toBeUndefined();
    expect(result.reason).toBeUndefined();
    expect(result.visible).toHaveLength(2);
    expect(result.missing).toEqual([]);
    expect(JSON.stringify(result)).not.toContain("hidden-position");
    expect(JSON.stringify(result)).not.toContain("ev-grant-alpha-5h-conflict");
  });

  test("supplies the conflictSupport switch, cancellation and validation controls", () => {
    const grant4 = positionFor("belief-grant-alpha-4h");
    const grant5 = positionFor("belief-grant-alpha-5h-conflict");
    const ablated = evaluateConflictingSupport({
      positions: [grant4, grant5],
      maxTokens: 100,
      ablation: { conflictSupport: false },
    });
    expect(ablated.kind).toBe("single");
    expect(ablated.state).toBeUndefined();
    expect(ablated.visible.map((position) => position.value)).toEqual(["4"]);

    const stopped = evaluateConflictingSupport({
      positions: [grant4, grant5],
      maxTokens: 100,
      signal: { cancelled: true },
    });
    expect(stopped.stopped).toBe(true);
    expect(stopped.cancelled).toBe(true);
    expect(stopped.visible).toEqual([]);

    const ignored = evaluateConflictingSupport({
      positions: [grant4, grant5],
      maxTokens: 100,
      signal: { cancelled: true },
      ablation: { cancellation: false },
    });
    expect(ignored.stopped).toBe(false);
    expect(ignored.kind).toBe("contested");

    const invalid = evaluateConflictingSupport({
      positions: [grant4],
      maxTokens: Number.NaN,
    });
    expect(invalid.validRequest).toBe(false);
    expect(invalid.visible).toEqual([]);
  });
});

describe("p52 telemetry, stop signal and ablation switches", () => {
  test("builds content-free telemetry with counts, stage contributions, elapsed and budget exhaustion", () => {
    const telemetry = buildResolutionTelemetry({
      stages: [
        { stage: "merged_search", count: 7 },
        { stage: "focused_search", count: 2 },
        { stage: "reference_followup", count: 3 },
        { stage: "exact_lookup", count: 4 },
        { stage: "pack", count: 2 },
      ],
      counts: {
        candidatesSelected: 7,
        focusedSearchHits: 2,
        referenceHits: 3,
        exactEvents: 4,
        packedItems: 2,
      },
      k: 5,
      maxTokens: 4096,
      exhaustedReasons: ["pool_cap", "max_tokens", "pool_cap"],
      startedAtMs: 1000,
      endedAtMs: 1250,
      stop: { stopped: true, cancelled: true, deadlineExceeded: false, nowMs: 1250 },
      // Unknown content-looking keys must never be copied into telemetry.
      ...({ query: "secret-query", quote: "secret-quote", content: "secret-content" } as object),
    });

    expect(telemetry).toBeDefined();
    expect(telemetry?.schema).toBe(RESOLUTION_FETCH_TELEMETRY_SCHEMA);
    expect(telemetry?.stages).toEqual([
      { stage: "merged_search", count: 7 },
      { stage: "focused_search", count: 2 },
      { stage: "reference_followup", count: 3 },
      { stage: "exact_lookup", count: 4 },
      { stage: "pack", count: 2 },
    ]);
    expect(telemetry?.counts).toEqual({
      candidatesSelected: 7,
      focusedSearchHits: 2,
      referenceHits: 3,
      exactEvents: 4,
      packedItems: 2,
    });
    expect(telemetry?.elapsedMs).toBe(250);
    expect(telemetry?.budget).toEqual({
      k: 5,
      maxTokens: 4096,
      exhausted: true,
      reasons: ["pool_cap", "max_tokens", "cancelled"],
    });
    expect(telemetry?.cancelled).toBe(true);
    expect(telemetry?.deadlineExceeded).toBe(false);
    expect(telemetry?.contentFree).toBe(true);
    const serialized = JSON.stringify(telemetry);
    expect(serialized).not.toContain("secret");
    for (const reason of RESOLUTION_BUDGET_REASONS) {
      if (
        reason === "pool_cap" ||
        reason === "max_tokens" ||
        reason === "cancelled" ||
        reason === "k"
      ) {
        continue;
      }
      expect(serialized).not.toContain(`"${reason}"`);
    }

    const quiet = buildResolutionTelemetry({
      stages: [],
      counts: {
        candidatesSelected: 0,
        focusedSearchHits: 0,
        referenceHits: 0,
        exactEvents: 0,
        packedItems: 0,
      },
      k: 5,
      maxTokens: 100,
      startedAtMs: 10,
      endedAtMs: 5,
    });
    expect(quiet?.elapsedMs).toBe(0);
    expect(quiet?.budget.exhausted).toBe(false);
    expect(quiet?.budget.reasons).toEqual([]);

    const disabled = buildResolutionTelemetry({
      stages: [{ stage: "merged_search", count: 1 }],
      counts: {
        candidatesSelected: 1,
        focusedSearchHits: 0,
        referenceHits: 0,
        exactEvents: 0,
        packedItems: 1,
      },
      k: 1,
      maxTokens: 10,
      startedAtMs: 0,
      endedAtMs: 1,
      ablation: { telemetry: false },
    });
    expect(disabled).toBeUndefined();
  });

  test("exposes one switch per §4.2 ablation and a single deadline check", () => {
    expect([...RESOLUTION_FETCH_ABLATION_KEYS]).toEqual([
      "referenceFollowup",
      "exactLookup",
      "focusedSearch",
      "globalPacking",
      "conflictSupport",
      "telemetry",
      "cancellation",
    ]);
    expect(Object.isFrozen(DEFAULT_RESOLUTION_FETCH_ABLATION)).toBe(true);
    for (const key of RESOLUTION_FETCH_ABLATION_KEYS) {
      expect(DEFAULT_RESOLUTION_FETCH_ABLATION[key]).toBe(true);
      expect(ablationEnabled(undefined, key)).toBe(true);
      expect(ablationEnabled({}, key)).toBe(true);
      expect(ablationEnabled({ [key]: false }, key)).toBe(false);
    }

    let now = 99;
    const signal = { deadlineAt: 100, now: () => now };
    expect(checkResolutionStop(signal).stopped).toBe(false);
    now = 100;
    const atDeadline = checkResolutionStop(signal);
    expect(atDeadline.stopped).toBe(true);
    expect(atDeadline.deadlineExceeded).toBe(true);
    expect(atDeadline.nowMs).toBe(100);
    expect(checkResolutionStop(signal, { cancellation: false }).stopped).toBe(false);
    expect(checkResolutionStop({ cancelled: true }).cancelled).toBe(true);

    // One shared signal propagates the same deadline through later stages.
    let sharedNow = 0;
    const shared = { deadlineAt: 100, now: () => sharedNow };
    const firstStage = followScopedReferences(
      followInput({ signal: shared }),
      (queries) => [makeRefHit(queries[0]!)],
    );
    expect(firstStage.stopped).toBe(false);
    expect(firstStage.hits).toHaveLength(1);
    sharedNow = 90;
    const secondStage = runExactLookup(
      exactInput({ signal: shared }),
      () => ({ events: [makeExactEvent()] }),
    );
    expect(secondStage.stopped).toBe(false);
    expect(secondStage.events).toHaveLength(1);
    sharedNow = 100;
    let laterCalls = 0;
    const thirdStage = runFocusedSearch(focusedInput({ signal: shared }), () => {
      laterCalls += 1;
      return [];
    });
    expect(thirdStage.stopped).toBe(true);
    expect(thirdStage.deadlineExceeded).toBe(true);
    expect(thirdStage.called).toBe(false);
    expect(laterCalls).toBe(0);
  });
});
