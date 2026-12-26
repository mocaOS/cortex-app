/**
 * Independent negative/failure controls for requested-fact coverage.
 *
 * These tests import only the frozen contract from
 * "../src/p76-requested-fact.ts" and verify that:
 *   1. entity-matched spans without the decisive requested property fail as
 *      missing_requested_property with non-empty missingTerms,
 *   2. removing the decisive property from a previously sufficient baseline
 *      causes failure even while subjectMatched remains true,
 *   3. an empty span list fails as empty_spans.
 */

import { describe, expect, test } from "bun:test";

import {
  P76_REQUESTED_FACT_SCHEMA,
  verifyRequestedFactCoverage,
  type FactCoverageResult,
  type RequestedFactSpec,
  type VisibleFactSpan,
} from "../src/p76-requested-fact.ts";

function makeSpec(): RequestedFactSpec {
  return {
    attribute: "cancellation notice",
    requiredTerms: ["northwind", "cancellation notice"],
    polarity: "positive",
    answerType: "string",
  };
}

function checkCoverage(
  spec: RequestedFactSpec,
  spans: readonly VisibleFactSpan[],
): FactCoverageResult {
  return verifyRequestedFactCoverage(spec, spans);
}

describe("p76 requested-fact independent negative controls", () => {
  test("baseline with entity and decisive property is covered positively", () => {
    const spec = makeSpec();
    const spans: VisibleFactSpan[] = [
      {
        id: "span-baseline",
        text: "Northwind Holdings cancellation notice requires thirty days written notice.",
        subjectMatched: true,
      },
    ];

    const result = checkCoverage(spec, spans);

    expect(result.schema).toBe(P76_REQUESTED_FACT_SCHEMA);
    expect(result.satisfied).toBe(true);
    expect(result.reason).toBe("covered_positive");
    expect(result.matchedSpanIds).toContain("span-baseline");
    expect(result.missingTerms).toEqual([]);
  });

  test("entity-matched span with the decisive property removed fails as missing_requested_property", () => {
    const spec = makeSpec();
    const baselineText =
      "Northwind Holdings cancellation notice requires thirty days written notice.";
    const propertyRemovedText =
      "Northwind Holdings is headquartered in Berlin and sells accounting software.";

    // The entity still matches and the decisive property phrase is gone.
    expect(baselineText.toLowerCase()).toContain("northwind");
    expect(propertyRemovedText.toLowerCase()).toContain("northwind");
    expect(propertyRemovedText.toLowerCase()).not.toContain("cancellation");
    expect(propertyRemovedText.toLowerCase()).not.toContain("notice");

    const spans: VisibleFactSpan[] = [
      {
        id: "span-entity-only",
        text: propertyRemovedText,
        subjectMatched: true,
      },
    ];

    const result = checkCoverage(spec, spans);

    expect(result.schema).toBe(P76_REQUESTED_FACT_SCHEMA);
    expect(result.satisfied).toBe(false);
    expect(result.reason).toBe("missing_requested_property");
    expect(result.missingTerms.length).toBeGreaterThan(0);
    expect(result.missingTerms.join(" ").toLowerCase()).toContain(
      "cancellation",
    );
  });

  test("entity-matched entity-only spans never borrow coverage from an unrelated property", () => {
    const spec = makeSpec();
    const spans: VisibleFactSpan[] = [
      {
        id: "span-subject-one",
        text: "Northwind Holdings publishes an annual sustainability report.",
        subjectMatched: true,
      },
      {
        id: "span-subject-two",
        text: "Northwind Holdings operates warehouses in Hamburg.",
        subjectMatched: true,
      },
    ];

    const result = checkCoverage(spec, spans);

    expect(result.schema).toBe(P76_REQUESTED_FACT_SCHEMA);
    expect(result.satisfied).toBe(false);
    expect(result.reason).toBe("missing_requested_property");
    expect(result.missingTerms.length).toBeGreaterThan(0);
  });

  test("empty spans fail closed as empty_spans", () => {
    const spec = makeSpec();
    const spans: VisibleFactSpan[] = [];

    const result = checkCoverage(spec, spans);

    expect(result.schema).toBe(P76_REQUESTED_FACT_SCHEMA);
    expect(result.satisfied).toBe(false);
    expect(result.reason).toBe("empty_spans");
    expect(result.matchedSpanIds).toEqual([]);
    expect(result.explicitNegativeMatched).toBe(false);
  });
});
