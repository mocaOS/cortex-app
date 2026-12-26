/**
 * Independent positive control for the p76 requested-fact contract.
 *
 * Verifies that the requested-fact verifier accepts a complete positive
 * statement (matching property plus required value type) as covered_positive
 * and accepts an explicit negative statement as covered_explicit_negative.
 */

import { describe, expect, test } from "bun:test";

import {
  P76_REQUESTED_FACT_SCHEMA,
  extractRequestedFactSpec,
  verifyRequestedFactCoverage,
  type FactAnswerType,
  type FactCoverageResult,
  type FactPolarity,
  type RequestedFactSpec,
  type VisibleFactSpan,
} from "../src/p76-requested-fact.ts";

const ALLOWED_POLARITIES: readonly FactPolarity[] = [
  "positive",
  "negative",
  "either",
];
const ALLOWED_ANSWER_TYPES: readonly FactAnswerType[] = [
  "boolean",
  "number",
  "date",
  "currency",
  "entity",
  "policy",
  "string",
];

const REFUND_SPEC: RequestedFactSpec = {
  attribute: "automatic refunds",
  requiredTerms: ["automatic", "refunds"],
  polarity: "either",
  answerType: "boolean",
};

describe("p76 requested fact positive control", () => {
  test("schema constant identifies the requested-fact contract", () => {
    expect(P76_REQUESTED_FACT_SCHEMA).toBe("cortex/p76-requested-fact@1");
  });

  test("extractRequestedFactSpec produces a well-formed spec for a yes/no refund query", () => {
    const spec: RequestedFactSpec = extractRequestedFactSpec(
      "Does Service A support automatic refunds?",
    );

    expect(typeof spec.attribute).toBe("string");
    expect(spec.attribute.length).toBeGreaterThan(0);
    expect(Array.isArray(spec.requiredTerms)).toBe(true);
    expect(ALLOWED_POLARITIES).toContain(spec.polarity);
    expect(ALLOWED_ANSWER_TYPES).toContain(spec.answerType);
  });

  test("complete positive statement covers matching property and required value type", () => {
    const visibleSpans: readonly VisibleFactSpan[] = [
      {
        id: "span_positive_refunds",
        text: "Service A supports automatic refunds.",
        subjectMatched: true,
      },
    ];

    const result: FactCoverageResult = verifyRequestedFactCoverage(
      REFUND_SPEC,
      visibleSpans,
    );

    expect(result.schema).toBe(P76_REQUESTED_FACT_SCHEMA);
    expect(result.satisfied).toBe(true);
    expect(result.reason).toBe("covered_positive");
    expect(result.explicitNegativeMatched).toBe(false);
    expect(result.matchedSpanIds).toEqual(["span_positive_refunds"]);
    expect(result.missingTerms).toEqual([]);
  });

  test("explicit negative statement covers the requested fact as covered_explicit_negative", () => {
    const visibleSpans: readonly VisibleFactSpan[] = [
      {
        id: "span_negative_refunds",
        text: "Service A does not support automatic refunds",
        subjectMatched: true,
      },
    ];

    const result: FactCoverageResult = verifyRequestedFactCoverage(
      REFUND_SPEC,
      visibleSpans,
    );

    expect(result.schema).toBe(P76_REQUESTED_FACT_SCHEMA);
    expect(result.satisfied).toBe(true);
    expect(result.reason).toBe("covered_explicit_negative");
    expect(result.explicitNegativeMatched).toBe(true);
    expect(result.matchedSpanIds).toEqual(["span_negative_refunds"]);
    expect(result.missingTerms).toEqual([]);
  });
});
