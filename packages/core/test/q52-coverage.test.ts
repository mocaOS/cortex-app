/**
 * Wave 52 §4.1 — fail-closed register coverage predicate tests.
 *
 * Positive controls prove complete register and signed-snapshot coverage,
 * including the half-open validity boundary and the 32-event cap. Discriminating
 * negative controls cover stale revisions, overflow, partial sync, truncation,
 * excluded sources, filtered required records, unresolved gaps, changes since
 * the snapshot, authorization and scope restrictions, with fixed UTC instants.
 */

import { describe, expect, test } from "bun:test";

import {
  MAX_REGISTER_DECISION_EVENTS,
  evaluateRegisterCoverage,
  isRegisterCoverageComplete,
  type CoverageFailureReason,
  type CoverageInput,
  type CoverageLookup,
  type CoverageQuery,
  type RegisterProof,
  type RequiredCoverageSource,
  type SnapshotProof,
} from "../src/q52-coverage.ts";

const VALID_FROM = Date.UTC(2026, 11, 23, 0, 0, 0);
const VALID_TO = Date.UTC(2026, 11, 24, 0, 0, 0);
const AS_OF_VALID = Date.UTC(2026, 11, 23, 10, 0, 0);
const AS_OF_RECORDED = Date.UTC(2026, 11, 23, 10, 5, 0);

const baseQuery: CoverageQuery = {
  subject: "project-a",
  setting: "workshop-reservation",
  asOfValid: AS_OF_VALID,
  asOfRecorded: AS_OF_RECORDED,
  allowedScopes: ["scope-policy", "scope-project-a"],
};

const registerProof: RegisterProof = {
  method: "register",
  sourceId: "local-register",
  scopeId: "scope-policy",
  configured: true,
  revision: "reg-rev-7",
  expectedRevision: "reg-rev-7",
};

const snapshotProof: SnapshotProof = {
  method: "snapshot",
  sourceId: "signed-snapshot",
  scopeId: "scope-policy",
  signed: true,
  authorized: true,
  revision: "reg-rev-7",
  expectedRevision: "reg-rev-7",
  coveredFrom: VALID_FROM,
  coveredTo: VALID_TO,
};

function source(overrides: Partial<RequiredCoverageSource> = {}): RequiredCoverageSource {
  return {
    sourceId: "feed-policy",
    scopeId: "scope-policy",
    configured: true,
    included: true,
    feedState: "current",
    revision: "feed-rev-7",
    expectedRevision: "feed-rev-7",
    ...overrides,
  };
}

function lookup(overrides: Partial<CoverageLookup> = {}): CoverageLookup {
  return {
    subject: "project-a",
    setting: "workshop-reservation",
    asOfValid: AS_OF_VALID,
    asOfRecorded: AS_OF_RECORDED,
    revision: "reg-rev-7",
    matchingEvents: 4,
    overflowSentinel: false,
    truncated: false,
    cancelled: false,
    exhaustive: true,
    filteredRequiredSourceIds: [],
    unresolvedGaps: [],
    changedSinceSnapshot: false,
    ...overrides,
  };
}

function registerInput(overrides: Partial<CoverageInput> = {}): CoverageInput {
  return {
    query: baseQuery,
    proof: registerProof,
    requiredSources: [source()],
    lookup: lookup(),
    ...overrides,
  };
}

function snapshotInput(overrides: Partial<CoverageInput> = {}): CoverageInput {
  return {
    ...registerInput(),
    proof: snapshotProof,
    ...overrides,
  };
}

function expectFailure(input: CoverageInput, reason: CoverageFailureReason) {
  const result = evaluateRegisterCoverage(input);
  expect(result).toEqual({ complete: false, proof: null, reason });
  expect(isRegisterCoverageComplete(input)).toBe(false);
  return result;
}

function deepFreeze<T>(value: T): T {
  if (typeof value === "object" && value !== null) {
    for (const key of Object.keys(value)) {
      deepFreeze((value as Record<string, unknown>)[key]);
    }
    Object.freeze(value);
  }
  return value;
}

describe("complete register and snapshot proofs", () => {
  test("complete local register returns the proving source and revision", () => {
    const input = registerInput();
    const result = evaluateRegisterCoverage(input);
    expect(result).toEqual({
      complete: true,
      proof: { method: "register", sourceId: "local-register", revision: "reg-rev-7" },
      reason: null,
    });
    expect(isRegisterCoverageComplete(input)).toBe(true);
  });

  test("a complete register with zero matching events proves no exception", () => {
    expect(evaluateRegisterCoverage(registerInput({ lookup: lookup({ matchingEvents: 0 }) }))).toEqual({
      complete: true,
      proof: { method: "register", sourceId: "local-register", revision: "reg-rev-7" },
      reason: null,
    });
  });

  test("complete signed snapshot records the snapshot source and revision", () => {
    const result = evaluateRegisterCoverage(snapshotInput());
    expect(result).toEqual({
      complete: true,
      proof: { method: "snapshot", sourceId: "signed-snapshot", revision: "reg-rev-7" },
      reason: null,
    });
  });

  test("snapshot coverage is half-open and includes its coveredFrom instant", () => {
    const input = snapshotInput({
      query: { ...baseQuery, asOfValid: VALID_FROM },
      lookup: lookup({ asOfValid: VALID_FROM }),
    });
    expect(evaluateRegisterCoverage(input).complete).toBe(true);
  });

  test("exactly the 32-event cap without an overflow sentinel is complete", () => {
    const input = registerInput({
      lookup: lookup({ matchingEvents: MAX_REGISTER_DECISION_EVENTS }),
    });
    expect(evaluateRegisterCoverage(input).complete).toBe(true);
  });

  test("per-feed revisions may differ from the register revision when each matches its expectation", () => {
    const input = registerInput({
      requiredSources: [source({ sourceId: "feed-policy", revision: "feed-policy-rev-3", expectedRevision: "feed-policy-rev-3" }), source({ sourceId: "feed-hr", scopeId: "scope-project-a", revision: "feed-hr-rev-9", expectedRevision: "feed-hr-rev-9" })],
    });
    expect(evaluateRegisterCoverage(input).complete).toBe(true);
  });

  test("predicate is deterministic and does not mutate frozen input", () => {
    const input = deepFreeze(registerInput());
    const before = JSON.stringify(input);
    const first = evaluateRegisterCoverage(input);
    const second = evaluateRegisterCoverage(input);
    expect(first).toEqual(second);
    expect(JSON.stringify(input)).toBe(before);
  });
});

describe("stale revisions", () => {
  test("register proof revision different from expected revision is stale", () => {
    expectFailure(
      registerInput({
        proof: { ...registerProof, expectedRevision: "reg-rev-8" },
        lookup: lookup({ revision: "reg-rev-7" }),
      }),
      "stale_revision",
    );
  });

  test("lookup revision different from the proof revision is stale", () => {
    expectFailure(registerInput({ lookup: lookup({ revision: "reg-rev-6" }) }), "stale_revision");
  });

  test("feed observed revision different from expected revision is stale", () => {
    expectFailure(
      registerInput({
        requiredSources: [source({ revision: "feed-rev-6", expectedRevision: "feed-rev-7" })],
      }),
      "stale_revision",
    );
  });

  test("stale signed snapshot revision is rejected", () => {
    expectFailure(
      snapshotInput({ proof: { ...snapshotProof, expectedRevision: "reg-rev-8" } }),
      "stale_revision",
    );
  });

  test("changes since the snapshot invalidate snapshot coverage", () => {
    expectFailure(
      snapshotInput({ lookup: lookup({ changedSinceSnapshot: true }) }),
      "changed_since_snapshot",
    );
  });
});

describe("overflow, truncation and cancellation", () => {
  test("33 matching events exceed the cap", () => {
    expectFailure(
      registerInput({
        lookup: lookup({ matchingEvents: MAX_REGISTER_DECISION_EVENTS + 1 }),
      }),
      "overflow",
    );
  });

  test("overflow sentinel at 32 events is still overflow", () => {
    expectFailure(
      registerInput({
        lookup: lookup({
          matchingEvents: MAX_REGISTER_DECISION_EVENTS,
          overflowSentinel: true,
        }),
      }),
      "overflow",
    );
  });

  test("an overflow sentinel with fewer events is fail-closed overflow", () => {
    expectFailure(
      registerInput({
        lookup: lookup({ matchingEvents: 3, overflowSentinel: true }),
      }),
      "overflow",
    );
  });

  test("truncated register lookup cannot prove coverage", () => {
    expectFailure(registerInput({ lookup: lookup({ truncated: true }) }), "truncated");
  });

  test("cancelled lookup cannot prove coverage", () => {
    expectFailure(registerInput({ lookup: lookup({ cancelled: true }) }), "cancelled");
  });

  test("non-exhaustive lookup cannot prove coverage", () => {
    expectFailure(registerInput({ lookup: lookup({ exhaustive: false }) }), "not_exhaustive");
  });
});

describe("partial sync, missing feeds and unresolved gaps", () => {
  test("partially synced feed invalidates coverage", () => {
    expectFailure(
      registerInput({ requiredSources: [source({ feedState: "partial" })] }),
      "partial_sync",
    );
  });

  test("interrupted feed sync invalidates coverage", () => {
    expectFailure(
      registerInput({ requiredSources: [source({ feedState: "interrupted" })] }),
      "partial_sync",
    );
  });

  test("missing feed invalidates coverage", () => {
    expectFailure(
      registerInput({ requiredSources: [source({ feedState: "missing" })] }),
      "missing_source",
    );
  });

  test("an empty required-source list cannot prove completeness", () => {
    expectFailure(registerInput({ requiredSources: [] }), "missing_source");
  });

  test("unresolved gaps invalidate coverage", () => {
    expectFailure(
      registerInput({ lookup: lookup({ unresolvedGaps: ["gap-2026-12-23"] }) }),
      "unresolved_gap",
    );
  });
});

describe("excluded sources and filtered required records", () => {
  test("unconfigured source is excluded from coverage", () => {
    expectFailure(
      registerInput({ requiredSources: [source({ configured: false })] }),
      "excluded_source",
    );
  });

  test("source excluded from the allowed lookup invalidates coverage", () => {
    expectFailure(
      registerInput({ requiredSources: [source({ included: false })] }),
      "excluded_source",
    );
  });

  test("filtering out a required record invalidates coverage", () => {
    expectFailure(
      registerInput({ lookup: lookup({ filteredRequiredSourceIds: ["feed-policy"] }) }),
      "filtered_required_record",
    );
  });
});

describe("scope restrictions", () => {
  test("required source outside allowed scopes invalidates coverage", () => {
    expectFailure(
      registerInput({
        requiredSources: [source({ sourceId: "scope-secret-feed", scopeId: "scope-hidden" })],
      }),
      "scope_restricted",
    );
  });

  test("proof source outside allowed scopes invalidates coverage", () => {
    expectFailure(
      registerInput({ proof: { ...registerProof, scopeId: "scope-hidden" } }),
      "scope_restricted",
    );
    expectFailure(
      snapshotInput({ proof: { ...snapshotProof, scopeId: "scope-hidden" } }),
      "scope_restricted",
    );
  });

  test("empty allowed scopes restrict coverage", () => {
    expectFailure(
      registerInput({ query: { ...baseQuery, allowedScopes: [] } }),
      "scope_restricted",
    );
  });

  test("failure results do not disclose inaccessible source or scope IDs", () => {
    const result = expectFailure(
      registerInput({
        requiredSources: [
          source({ sourceId: "secret-source-id", scopeId: "secret-scope-id" }),
        ],
      }),
      "scope_restricted",
    );
    expect(JSON.stringify(result)).not.toContain("secret-source-id");
    expect(JSON.stringify(result)).not.toContain("secret-scope-id");
  });
});

describe("snapshot authorization and covered interval", () => {
  test("unsigned snapshot is unauthorized", () => {
    expectFailure(
      snapshotInput({ proof: { ...snapshotProof, signed: false } }),
      "unauthorized_snapshot",
    );
  });

  test("snapshot without current authorization is unauthorized", () => {
    expectFailure(
      snapshotInput({ proof: { ...snapshotProof, authorized: false } }),
      "unauthorized_snapshot",
    );
  });

  test("valid time before the snapshot interval is outside coverage", () => {
    expectFailure(
      snapshotInput({
        query: { ...baseQuery, asOfValid: VALID_FROM - 1 },
        lookup: lookup({ asOfValid: VALID_FROM - 1 }),
      }),
      "outside_covered_interval",
    );
  });

  test("exact coveredTo boundary is outside half-open coverage", () => {
    expectFailure(
      snapshotInput({
        query: { ...baseQuery, asOfValid: VALID_TO },
        lookup: lookup({ asOfValid: VALID_TO }),
      }),
      "outside_covered_interval",
    );
  });

  test("unconfigured register proof fails closed", () => {
    expectFailure(
      registerInput({ proof: { ...registerProof, configured: false } }),
      "unconfigured_register",
    );
  });
});

describe("lookup coordinate consistency and malformed inputs", () => {
  test("subject mismatch between query and lookup fails", () => {
    expectFailure(registerInput({ lookup: lookup({ subject: "project-b" }) }), "lookup_mismatch");
  });

  test("setting mismatch between query and lookup fails", () => {
    expectFailure(
      registerInput({ lookup: lookup({ setting: "equipment-reservation" }) }),
      "lookup_mismatch",
    );
  });

  test("valid-time mismatch between query and lookup fails", () => {
    expectFailure(
      registerInput({ lookup: lookup({ asOfValid: AS_OF_VALID + 1 }) }),
      "lookup_mismatch",
    );
  });

  test("recorded-time mismatch between query and lookup fails", () => {
    expectFailure(
      registerInput({ lookup: lookup({ asOfRecorded: AS_OF_RECORDED + 1 }) }),
      "lookup_mismatch",
    );
  });

  test("malformed or missing fields fail closed as invalid_input", () => {
    expectFailure(
      { ...registerInput(), query: undefined } as unknown as CoverageInput,
      "invalid_input",
    );
    expectFailure(
      { ...registerInput(), proof: undefined } as unknown as CoverageInput,
      "invalid_input",
    );
    expectFailure(
      registerInput({ lookup: lookup({ matchingEvents: Number.NaN }) }),
      "invalid_input",
    );
    expectFailure(
      registerInput({ lookup: lookup({ matchingEvents: -1 }) }),
      "invalid_input",
    );
    expectFailure(
      registerInput({ lookup: lookup({ matchingEvents: 3.5 }) }),
      "invalid_input",
    );
    expectFailure(
      registerInput({
        requiredSources: [source(), source()],
      }),
      "invalid_input",
    );
    expectFailure(
      registerInput({
        requiredSources: [{ ...source(), feedState: "archived" } as unknown as RequiredCoverageSource],
      }),
      "invalid_input",
    );
    expectFailure(
      snapshotInput({
        proof: { ...snapshotProof, coveredFrom: VALID_TO, coveredTo: VALID_FROM },
      } as unknown as CoverageInput),
      "invalid_input",
    );
  });
});
