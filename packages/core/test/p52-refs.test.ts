/**
 * Wave 52 (W52 §4.2) — bounded reference selection around join keys.
 *
 * Pure proofs at the selector seam: join-key extraction, scoped deduplication,
 * visible-input and hit restrictions, pinned clock boundaries, cross-project
 * collision rejection and the hard four-reference cap.
 */

import { describe, expect, test } from "bun:test";

import {
  MAX_REFERENCE_HITS,
  MAX_REFERENCE_LOOKUPS,
  referenceKey,
  scopedIdentityKey,
  selectReferences,
  type ReferenceLookupHit,
  type ReferenceQuery,
  type ReferenceSelectionInput,
  type ReferenceSource,
} from "../src/p52-refs.ts";

const PROJECT_A = "project-a";
const SCOPE_A = "scope:project-a:policy";
const SUBJECT = "subject:alice";
const SETTING = "remote-work";
const AS_OF_VALID = Date.UTC(2026, 0, 10, 12, 0, 0);
const AS_OF_RECORDED = Date.UTC(2026, 0, 10, 12, 5, 0);

function baseInput(
  overrides: Partial<ReferenceSelectionInput> = {},
): ReferenceSelectionInput {
  return {
    projectId: PROJECT_A,
    authorizedScopes: [SCOPE_A],
    subject: SUBJECT,
    setting: SETTING,
    asOfValid: AS_OF_VALID,
    asOfRecorded: AS_OF_RECORDED,
    sources: [],
    ...overrides,
  };
}

function makeSource(overrides: Partial<ReferenceSource> = {}): ReferenceSource {
  return {
    projectId: PROJECT_A,
    scopeId: SCOPE_A,
    evidenceId: "ev-1",
    text: "Policy REF-101 applies.",
    ...overrides,
  };
}

function makeHit(
  query: ReferenceQuery,
  overrides: Partial<ReferenceLookupHit> = {},
): ReferenceLookupHit {
  return {
    family: query.family,
    normalized: query.normalized,
    projectId: PROJECT_A,
    scopeId: SCOPE_A,
    evidenceId: "hit-1",
    subject: SUBJECT,
    setting: SETTING,
    validAt: AS_OF_VALID - 1_000,
    recordedAt: AS_OF_RECORDED - 1_000,
    contentHash: "hash-1",
    quote: "Policy REF-101",
    ...overrides,
  };
}

describe("Wave 52 p52-refs — bounded reference selection", () => {
  test("selects distinct visible join-key references and makes one batched lookup", () => {
    const source = makeSource({
      text:
        "Policy REF-101 and REF-201 apply on 2026-02-03. " +
        "REF-101 repeats with ISO-27001.",
    });
    const calls: ReferenceQuery[][] = [];
    const result = selectReferences(baseInput({ sources: [source] }), (queries) => {
      calls.push(queries.map((query) => ({ ...query })));
      return [makeHit(queries[0]!, { quote: "Policy REF-101 applies." })];
    });

    expect(calls).toHaveLength(1);
    expect(calls[0]?.map((query) => query.normalized)).toEqual([
      "ref-101",
      "ref-201",
      "2026-02-03",
      "iso-27001",
    ]);
    expect(result.validRequest).toBe(true);
    expect(result.lookupCalled).toBe(true);
    expect(result.queries.map((query) => query.key)).toEqual([
      "code:ref-101",
      "code:ref-201",
      "date:2026-02-03",
      "code:iso-27001",
    ]);
    expect(result.references).toHaveLength(4);
    expect(result.references[0]?.origins).toEqual([
      { projectId: PROJECT_A, scopeId: SCOPE_A, evidenceId: "ev-1" },
    ]);
    expect(result.references[0]?.hits).toHaveLength(1);
    expect(result.references[0]?.hits[0]?.quote).toBe("Policy REF-101 applies.");
    expect(result.references[1]?.hits).toEqual([]);
    expect(result.needsClarification).toBe(false);
    // Plain JSON-serializable result.
    expect(JSON.parse(JSON.stringify(result))).toEqual(result);
  });

  test("keeps explicit stable references and whole join keys distinct", () => {
    const sources = [
      makeSource({ evidenceId: "ev-ref", ref: "policy://remote-work", text: "" }),
      makeSource({ evidenceId: "ev-code", ref: "DOC-42", text: "See DOC-42." }),
    ];
    const calls: ReferenceQuery[][] = [];
    selectReferences(baseInput({ sources }), (queries) => {
      calls.push(queries.map((query) => ({ ...query })));
      return [];
    });

    expect(calls).toHaveLength(1);
    expect(calls[0]?.map((query) => query.key)).toEqual([
      "reference:policy://remote-work",
      "code:doc-42",
    ]);
    expect(calls[0]?.[0]?.family).toBe("reference");
  });

  test("deduplicates repeated references and origins by scoped identity", () => {
    const duplicateSource = makeSource({ text: "REF-101 REF-101 REF-202" });
    const secondChunk = makeSource({
      evidenceId: "ev-2",
      text: "Again REF-101.",
    });
    const calls: ReferenceQuery[][] = [];
    const result = selectReferences(
      baseInput({ sources: [duplicateSource, duplicateSource, secondChunk] }),
      (queries) => {
        calls.push(queries.map((query) => ({ ...query })));
        return [];
      },
    );

    expect(calls).toHaveLength(1);
    expect(result.queries.map((query) => query.normalized)).toEqual([
      "ref-101",
      "ref-202",
    ]);
    const first = result.references[0];
    expect(first?.origins).toEqual([
      { projectId: PROJECT_A, scopeId: SCOPE_A, evidenceId: "ev-1" },
      { projectId: PROJECT_A, scopeId: SCOPE_A, evidenceId: "ev-2" },
    ]);
  });

  test("enforces the four-reference cap and never raises it", () => {
    const text = "REF-101 REF-102 REF-103 REF-104 REF-105 REF-106";
    const source = makeSource({ text });

    const calls: ReferenceQuery[][] = [];
    const result = selectReferences(baseInput({ sources: [source] }), (queries) => {
      calls.push(queries.map((query) => ({ ...query })));
      return [];
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]).toHaveLength(MAX_REFERENCE_LOOKUPS);
    expect(result.queries.map((query) => query.normalized)).toEqual([
      "ref-101",
      "ref-102",
      "ref-103",
      "ref-104",
    ]);
    expect(result.references).toHaveLength(4);
    expect(result.references.map((reference) => reference.hits)).toEqual([
      [],
      [],
      [],
      [],
    ]);
    expect(result.skippedReferences).toBe(2);
    expect(result.queries.some((query) => query.normalized === "ref-105")).toBe(false);
    expect(result.queries.some((query) => query.normalized === "ref-106")).toBe(false);

    const narrowed = selectReferences(
      baseInput({ sources: [source], maxReferences: 2 }),
      () => [],
    );
    expect(narrowed.queries.map((query) => query.normalized)).toEqual([
      "ref-101",
      "ref-102",
    ]);

    const attemptedRaise = selectReferences(
      baseInput({ sources: [source], maxReferences: 99 }),
      () => [],
    );
    expect(attemptedRaise.queries).toHaveLength(MAX_REFERENCE_LOOKUPS);
  });

  test("restricts selection to visible, authorized, filtered project inputs", () => {
    const sources = [
      makeSource({ evidenceId: "ev-hidden", visible: false, text: "REF-101" }),
      makeSource({ evidenceId: "ev-erased", erased: true, text: "REF-102" }),
      makeSource({
        evidenceId: "ev-scope",
        scopeId: "scope:other",
        text: "REF-103",
      }),
      makeSource({
        evidenceId: "ev-project",
        projectId: "project-b",
        scopeId: "scope:b",
        text: "REF-104",
      }),
      makeSource({ evidenceId: "ev-filtered", text: "REF-105" }),
      makeSource({ evidenceId: "ev-allowed", text: "REF-106" }),
    ];
    const calls: ReferenceQuery[][] = [];
    const result = selectReferences(
      baseInput({
        authorizedScopes: [SCOPE_A, "scope:other", "scope:b"],
        allowedEvidenceIds: ["ev-allowed"],
        sources,
      }),
      (queries) => {
        calls.push(queries.map((query) => ({ ...query })));
        return [];
      },
    );

    expect(calls).toHaveLength(1);
    expect(calls[0]?.map((query) => query.normalized)).toEqual(["ref-106"]);
    expect(result.queries).toHaveLength(1);
  });

  test("does not call the lookup seam when no visible reference exists", () => {
    let called = 0;
    const result = selectReferences(
      baseInput({
        sources: [
          makeSource({ visible: false, text: "REF-101" }),
          makeSource({ evidenceId: "ev-empty", text: "ordinary prose with no key" }),
        ],
      }),
      () => {
        called += 1;
        return [];
      },
    );
    expect(called).toBe(0);
    expect(result.lookupCalled).toBe(false);
    expect(result.queries).toEqual([]);
    expect(result.references).toEqual([]);
  });

  test("validates visibility, ownership, filters, subject, setting and clocks on hits", () => {
    const source = makeSource({ evidenceId: "ev-source", text: "REF-101" });
    const query: ReferenceQuery = {
      family: "code",
      normalized: "ref-101",
      key: referenceKey("code", "ref-101"),
    };
    const hits: ReferenceLookupHit[] = [
      makeHit(query, {
        evidenceId: "ev-valid",
        validAt: AS_OF_VALID,
        recordedAt: AS_OF_RECORDED,
        invalidAt: AS_OF_VALID + 1,
        quote: "visible quote",
      }),
      makeHit(query, {
        evidenceId: "ev-expired",
        invalidAt: AS_OF_VALID,
        quote: "secret-expired",
      }),
      makeHit(query, {
        evidenceId: "ev-future",
        validAt: AS_OF_VALID + 1,
        quote: "secret-future",
      }),
      makeHit(query, {
        evidenceId: "ev-late-recorded",
        recordedAt: AS_OF_RECORDED + 1,
        quote: "secret-late",
      }),
      makeHit(query, { evidenceId: "ev-setting", setting: "office", quote: "secret-setting" }),
      makeHit(query, { evidenceId: "ev-subject", subject: "subject:bob", quote: "secret-subject" }),
      makeHit(query, {
        evidenceId: "ev-scope",
        scopeId: "scope:hidden",
        quote: "secret-scope",
      }),
      makeHit(query, { evidenceId: "ev-invisible", visible: false, quote: "secret-invisible" }),
      makeHit(query, { evidenceId: "ev-erased", erased: true, quote: "secret-erased" }),
      makeHit(query, { evidenceId: "ev-filtered", quote: "secret-filtered" }),
      makeHit(query, {
        evidenceId: "ev-invalid-interval",
        validAt: AS_OF_VALID - 20,
        invalidAt: AS_OF_VALID - 30,
        quote: "secret-interval",
      }),
    ];
    const result = selectReferences(
      baseInput({
        allowedEvidenceIds: [
          "ev-source",
          "ev-valid",
          "ev-expired",
          "ev-future",
          "ev-late-recorded",
          "ev-setting",
          "ev-subject",
          "ev-scope",
          "ev-invisible",
          "ev-erased",
          "ev-invalid-interval",
        ],
        sources: [source],
      }),
      () => hits,
    );

    const selected = result.references[0];
    expect(selected?.hits).toHaveLength(1);
    expect(selected?.hits[0]?.evidenceId).toBe("ev-valid");
    expect(selected?.hits[0]?.quote).toBe("visible quote");
    expect(selected?.hits[0]?.invalidAt).toBe(AS_OF_VALID + 1);
    expect(result.lookupCalled).toBe(true);
    expect(result.collisions).toEqual([]);
    expect(result.needsClarification).toBe(false);

    const counts = new Map(
      result.rejected.map((entry) => [entry.reason, entry.count]),
    );
    expect(counts.get("expired")).toBe(1);
    expect(counts.get("not_yet_valid")).toBe(1);
    expect(counts.get("not_yet_recorded")).toBe(1);
    expect(counts.get("setting_mismatch")).toBe(1);
    expect(counts.get("subject_mismatch")).toBe(1);
    expect(counts.get("hidden_scope")).toBe(1);
    expect(counts.get("hidden")).toBe(1);
    expect(counts.get("erased")).toBe(1);
    expect(counts.get("filtered_out")).toBe(1);
    expect(counts.get("invalid_interval")).toBe(1);

    // Hidden or rejected record quotes/ids are not echoed into diagnostics.
    const serialized = JSON.stringify(result);
    expect(serialized).not.toContain("secret-");
    expect(serialized).not.toContain("ev-erased");
  });

  test("deduplicates hits by scoped identity, keeping scopes distinct", () => {
    const source = makeSource({ evidenceId: "ev-source", text: "REF-101" });
    const query: ReferenceQuery = {
      family: "code",
      normalized: "ref-101",
      key: referenceKey("code", "ref-101"),
    };
    const hits: ReferenceLookupHit[] = [
      makeHit(query, { evidenceId: "ev-1", scopeId: SCOPE_A, quote: "first" }),
      makeHit(query, { evidenceId: "ev-1", scopeId: SCOPE_A, quote: "duplicate" }),
      makeHit(query, {
        evidenceId: "ev-1",
        scopeId: "scope:project-a:personal",
        quote: "other scope",
      }),
    ];
    const result = selectReferences(
      baseInput({
        authorizedScopes: [SCOPE_A, "scope:project-a:personal"],
        sources: [source],
      }),
      () => hits,
    );

    expect(result.references[0]?.hits).toHaveLength(2);
    expect(result.references[0]?.hits.map((hit) => hit.scopeId)).toEqual([
      SCOPE_A,
      "scope:project-a:personal",
    ]);
    expect(result.references[0]?.hits[0]?.quote).toBe("first");
    expect(result.rejected).toEqual([
      {
        referenceKey: referenceKey("code", "ref-101"),
        reason: "duplicate",
        count: 1,
      },
    ]);
    expect(scopedIdentityKey({ scopeId: "scope", evidenceId: "ev" })).not.toBe(
      scopedIdentityKey({ scopeId: "other", evidenceId: "ev" }),
    );
  });

  test("rejects references colliding across visible source projects", () => {
    const sources = [
      makeSource({ evidenceId: "ev-a", text: "REF-101 REF-201" }),
      makeSource({
        evidenceId: "ev-b",
        projectId: "project-b",
        scopeId: "scope:b",
        text: "REF-101",
      }),
    ];
    let called = 0;
    const result = selectReferences(
      baseInput({
        authorizedScopes: [SCOPE_A, "scope:b"],
        sources,
      }),
      () => {
        called += 1;
        return [];
      },
    );

    // The colliding reference is dropped before lookup; the clean reference
    // still uses the single bounded batch.
    expect(called).toBe(1);
    expect(result.lookupCalled).toBe(true);
    expect(result.queries.map((query) => query.normalized)).toEqual(["ref-201"]);
    expect(result.collisions).toEqual([
      {
        family: "code",
        normalized: "ref-101",
        key: "code:ref-101",
        stage: "source_inputs",
        projectCount: 2,
      },
    ]);
    expect(result.needsClarification).toBe(true);
    expect(JSON.stringify(result)).not.toContain("ev-b");

    // The other project's source is invisible when its scope is unauthorized.
    let visibleCalls = 0;
    const visibleOnly = selectReferences(
      baseInput({ sources }),
      (queries) => {
        visibleCalls += 1;
        return [makeHit(queries[0]!)];
      },
    );
    expect(visibleCalls).toBe(1);
    expect(visibleOnly.collisions).toEqual([]);
    expect(visibleOnly.references[0]?.hits).toHaveLength(1);
  });

  test("rejects lookup collisions across projects and excludes foreign-only hits", () => {
    const source = makeSource({ evidenceId: "ev-source", text: "REF-101" });
    const query: ReferenceQuery = {
      family: "code",
      normalized: "ref-101",
      key: referenceKey("code", "ref-101"),
    };
    const collide = selectReferences(baseInput({ sources: [source] }), () => [
      makeHit(query, { evidenceId: "ev-a", quote: "project a quote" }),
      makeHit(query, {
        evidenceId: "ev-b",
        projectId: "project-b",
        scopeId: "scope:b",
        quote: "foreign-secret",
      }),
    ]);

    expect(collide.lookupCalled).toBe(true);
    expect(collide.references[0]?.collision).toBe(true);
    expect(collide.references[0]?.hits).toEqual([]);
    expect(collide.collisions).toEqual([
      {
        family: "code",
        normalized: "ref-101",
        key: "code:ref-101",
        stage: "lookup",
        projectCount: 2,
      },
    ]);
    expect(collide.needsClarification).toBe(true);
    const collideJson = JSON.stringify(collide);
    expect(collideJson).not.toContain("ev-b");
    expect(collideJson).not.toContain("foreign-secret");
    expect(collideJson).not.toContain("project-b");

    const foreignOnly = selectReferences(baseInput({ sources: [source] }), () => [
      makeHit(query, {
        evidenceId: "ev-foreign",
        projectId: "project-b",
        scopeId: "scope:b",
        quote: "foreign-only-secret",
      }),
    ]);
    expect(foreignOnly.references[0]?.collision).toBe(false);
    expect(foreignOnly.references[0]?.hits).toEqual([]);
    expect(foreignOnly.collisions).toEqual([]);
    expect(foreignOnly.needsClarification).toBe(false);
    expect(foreignOnly.rejected).toEqual([
      {
        referenceKey: referenceKey("code", "ref-101"),
        reason: "other_project",
        count: 1,
      },
    ]);
    expect(JSON.stringify(foreignOnly)).not.toContain("foreign-only-secret");
  });

  test("caps admitted hits and drops unknown lookup fields", () => {
    const source = makeSource({ evidenceId: "ev-source", text: "REF-101" });
    const query: ReferenceQuery = {
      family: "code",
      normalized: "ref-101",
      key: referenceKey("code", "ref-101"),
    };
    const hits = Array.from({ length: MAX_REFERENCE_HITS + 5 }, (_value, index) =>
      makeHit(query, {
        evidenceId: `hit-${index}`,
        quote: `quote-${index}`,
        ...(index === 0 ? { extraSecret: "drop-me" } : {}),
      } as Partial<ReferenceLookupHit>),
    );
    const result = selectReferences(baseInput({ sources: [source] }), () => hits);

    expect(result.references[0]?.hits).toHaveLength(MAX_REFERENCE_HITS);
    expect(result.hitsCapped).toBe(5);
    expect(result.references[0]?.hits[0]?.evidenceId).toBe("hit-0");
    expect("extraSecret" in (result.references[0]?.hits[0] ?? {})).toBe(false);
    expect(JSON.stringify(result)).not.toContain("drop-me");
  });

  test("rejects an invalid request before any lookup", () => {
    let called = 0;
    const lookup = () => {
      called += 1;
      return [];
    };
    const invalidClock = selectReferences(
      baseInput({
        asOfValid: Number.NaN,
        sources: [makeSource()],
      }),
      lookup,
    );
    expect(invalidClock.validRequest).toBe(false);
    expect(invalidClock.queries).toEqual([]);
    expect(invalidClock.lookupCalled).toBe(false);
    expect(called).toBe(0);

    const invalidProject = selectReferences(
      baseInput({ projectId: "   ", sources: [makeSource()] }),
      lookup,
    );
    expect(invalidProject.validRequest).toBe(false);
    expect(called).toBe(0);
  });
});
