/**
 * Wave 79 — exact code-identifier preservation and transfer-suite custody.
 */

import { describe, expect, test } from "bun:test";

import {
  P79_CODE_IDENTIFIER_SCHEMA,
  auditTransferSuiteCustody,
  extractExactCodeIdentifiers,
  scoreExactCodeIdentifierPreservation,
} from "../src/p79-code-identifier-ranking.ts";

describe("extractExactCodeIdentifiers", () => {
  test("extracts qualified symbols, versioned paths, snake_case, camelCase and HTTP codes", () => {
    const text =
      "Use foo.bar::Baz with snake_case_id, camelCaseFn and pkg/v2.4.1/orders.ts (HTTP_409_ERROR).";
    const identifiers = extractExactCodeIdentifiers(text);
    expect(identifiers).toContain("foo.bar::Baz");
    expect(identifiers).toContain("snake_case_id");
    expect(identifiers).toContain("camelCaseFn");
    expect(identifiers).toContain("pkg/v2.4.1/orders.ts");
    expect(identifiers).toContain("HTTP_409_ERROR");
    expect(identifiers).toEqual([
      "foo.bar::Baz",
      "snake_case_id",
      "camelCaseFn",
      "pkg/v2.4.1/orders.ts",
      "HTTP_409_ERROR",
    ]);
  });

  test("preserves exact punctuation and casing and deduplicates in first-appearance order", () => {
    const identifiers = extractExactCodeIdentifiers(
      "camelCaseFn foo.bar::Baz camelCaseFn FooBar pkg/v2.4.1/orders.ts foo.bar::baz",
    );
    expect(identifiers).toEqual([
      "camelCaseFn",
      "foo.bar::Baz",
      "FooBar",
      "pkg/v2.4.1/orders.ts",
      "foo.bar::baz",
    ]);
    expect(new Set(identifiers).size).toBe(identifiers.length);
  });

  test("extracts versioned paths with optional directory prefixes and leading slash", () => {
    expect(extractExactCodeIdentifiers("see /v2.0/users.json and api/v2.4/orders.py")).toEqual([
      "/v2.0/users.json",
      "api/v2.4/orders.py",
    ]);
  });

  test("ignores ordinary prose words and dotted abbreviations", () => {
    expect(extractExactCodeIdentifiers("Use state-of-the-art tools, e.g. this one.")).toEqual([]);
  });

  test("handles empty and nullish input", () => {
    expect(extractExactCodeIdentifiers("")).toEqual([]);
    expect(extractExactCodeIdentifiers(undefined as unknown as string)).toEqual([]);
  });
});

describe("scoreExactCodeIdentifierPreservation", () => {
  test("returns full match ratio when every query identifier appears verbatim", () => {
    const query = "Compare foo.bar::Baz in pkg/v2.4.1/orders.ts with snake_case_id and camelCaseFn";
    const doc =
      "The patch touches pkg/v2.4.1/orders.ts, calls foo.bar::Baz, and renames camelCaseFn and snake_case_id.";
    const result = scoreExactCodeIdentifierPreservation(query, doc);
    expect(result.schema).toBe(P79_CODE_IDENTIFIER_SCHEMA);
    expect(result.queryIdentifiers).toContain("foo.bar::Baz");
    expect(result.matchedIdentifiers).toEqual(result.queryIdentifiers);
    expect(result.exactMatchRatio).toBe(1);
    expect(result.versionedPathsMatched).toEqual(["pkg/v2.4.1/orders.ts"]);
  });

  test("computes partial ratio and only lists matched versioned paths", () => {
    const query = "Keep foo.bar::Baz and pkg/v2.4.1/orders.ts and HTTP_409_ERROR";
    const doc = "Only pkg/v2.4.1/orders.ts survived the refactor.";
    const result = scoreExactCodeIdentifierPreservation(query, doc);
    expect(result.queryIdentifiers).toHaveLength(3);
    expect(result.matchedIdentifiers).toEqual(["pkg/v2.4.1/orders.ts"]);
    expect(result.exactMatchRatio).toBeCloseTo(1 / 3, 10);
    expect(result.versionedPathsMatched).toEqual(["pkg/v2.4.1/orders.ts"]);
  });

  test("requires case-sensitive verbatim punctuation and boundaries", () => {
    const caseMismatch = scoreExactCodeIdentifierPreservation("camelCaseFn", "camelcasefn");
    expect(caseMismatch.matchedIdentifiers).toEqual([]);
    expect(caseMismatch.exactMatchRatio).toBe(0);

    const boundaryMismatch = scoreExactCodeIdentifierPreservation(
      "camelCaseFn",
      "precamelCaseFn camelCaseFnExtra",
    );
    expect(boundaryMismatch.matchedIdentifiers).toEqual([]);

    const punctuationMismatch = scoreExactCodeIdentifierPreservation(
      "foo.bar::Baz",
      "foo.bar:Baz foo-bar::Baz",
    );
    expect(punctuationMismatch.matchedIdentifiers).toEqual([]);

    const versionMismatch = scoreExactCodeIdentifierPreservation(
      "pkg/v2.4.1/orders.ts",
      "pkg/v2.4.10/orders.ts pkg/v2.4.1/orders.tsx",
    );
    expect(versionMismatch.matchedIdentifiers).toEqual([]);
    expect(versionMismatch.versionedPathsMatched).toEqual([]);
  });

  test("matches identifiers surrounded by prose punctuation and backticks", () => {
    const result = scoreExactCodeIdentifierPreservation(
      "foo.bar::Baz",
      "Call `foo.bar::Baz`, then foo.bar::Baz. Done.",
    );
    expect(result.matchedIdentifiers).toEqual(["foo.bar::Baz"]);
    expect(result.exactMatchRatio).toBe(1);
  });

  test("returns vacuous full ratio when query has no code identifiers", () => {
    const result = scoreExactCodeIdentifierPreservation(
      "when should the router finish",
      "unrelated document",
    );
    expect(result.queryIdentifiers).toEqual([]);
    expect(result.matchedIdentifiers).toEqual([]);
    expect(result.exactMatchRatio).toBe(1);
    expect(result.versionedPathsMatched).toEqual([]);
  });
});

describe("auditTransferSuiteCustody", () => {
  const base = {
    suiteId: "transfer-suite-79",
    devSuiteIds: ["dev-suite-a", "dev-suite-b"],
    benchmarkSpecificRoutingDetected: false,
    independentCustodyDigest: "sha256:independent-custody",
  };

  test("validates fresh suite identity with independent custody", () => {
    const audit = auditTransferSuiteCustody(base);
    expect(audit.schema).toBe(P79_CODE_IDENTIFIER_SCHEMA);
    expect(audit.valid).toBe(true);
    expect(audit.devReuseDetected).toBe(false);
    expect(audit.benchmarkRoutingDetected).toBe(false);
    expect(audit.reasons).toEqual([]);
  });

  test("rejects reuse of a development suite", () => {
    const audit = auditTransferSuiteCustody({ ...base, devSuiteIds: ["transfer-suite-79"] });
    expect(audit.valid).toBe(false);
    expect(audit.devReuseDetected).toBe(true);
    expect(audit.benchmarkRoutingDetected).toBe(false);
    expect(audit.reasons).toContain("dev_suite_reused");
  });

  test("rejects benchmark-specific routing", () => {
    const audit = auditTransferSuiteCustody({
      ...base,
      benchmarkSpecificRoutingDetected: true,
    });
    expect(audit.valid).toBe(false);
    expect(audit.devReuseDetected).toBe(false);
    expect(audit.benchmarkRoutingDetected).toBe(true);
    expect(audit.reasons).toContain("benchmark_specific_routing");
  });

  test("rejects null, empty or whitespace-only custody digest", () => {
    for (const digest of [null, "", "   \t\n"] as const) {
      const audit = auditTransferSuiteCustody({
        ...base,
        independentCustodyDigest: digest,
      });
      expect(audit.valid).toBe(false);
      expect(audit.reasons).toContain("missing_independent_custody_digest");
    }
  });

  test("reports all reasons when multiple custody conditions fail", () => {
    const audit = auditTransferSuiteCustody({
      suiteId: "dev-suite-a",
      devSuiteIds: ["dev-suite-a"],
      benchmarkSpecificRoutingDetected: true,
      independentCustodyDigest: null,
    });
    expect(audit.valid).toBe(false);
    expect(audit.devReuseDetected).toBe(true);
    expect(audit.benchmarkRoutingDetected).toBe(true);
    expect(audit.reasons).toEqual([
      "dev_suite_reused",
      "benchmark_specific_routing",
      "missing_independent_custody_digest",
    ]);
  });
});
