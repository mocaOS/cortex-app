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

describe("p76 requested fact proposal", () => {
  test("exports the schema and extracts property, terms, polarity and answer type", () => {
    expect(P76_REQUESTED_FACT_SCHEMA).toBe("cortex/p76-requested-fact@1");

    const spec = extractRequestedFactSpec(
      "What is the retention period for medical records?",
    );
    expect(spec).toEqual({
      attribute: "retention period",
      requiredTerms: ["retention", "period", "medical", "records"],
      polarity: "either",
      answerType: "number",
    });
    expect(spec.attribute).toBe("retention period");
    expect(spec.requiredTerms).not.toContain("what");
  });

  test("extracts each supported answer type deterministically", () => {
    const cases: Array<[string, FactAnswerType, FactPolarity]> = [
      ["When was the company founded?", "date", "either"],
      ["What is the annual fee?", "currency", "positive"],
      ["How many employees work in the Berlin office?", "number", "either"],
      ["Is contractor access allowed?", "boolean", "positive"],
      ["What is the policy on remote work?", "policy", "either"],
      ["Which vendor supplies the laptops?", "entity", "either"],
      ["What is the project codename?", "string", "either"],
    ];
    for (const [query, answerType, polarity] of cases) {
      const first = extractRequestedFactSpec(query);
      const second = extractRequestedFactSpec(query);
      expect(first.answerType).toBe(answerType);
      expect(first.polarity).toBe(polarity);
      expect(second).toEqual(first);
      expect(first.attribute.length).toBeGreaterThan(0);
      expect(first.requiredTerms.length).toBeGreaterThan(0);
    }
  });

  test("applies who/which and policy answer-type precedence", () => {
    expect(extractRequestedFactSpec("Who owns the policy?").answerType).toBe(
      "entity",
    );
    expect(
      extractRequestedFactSpec("Which charges are not refundable?").answerType,
    ).toBe("entity");
    expect(extractRequestedFactSpec("What is the refund policy?").answerType).toBe(
      "policy",
    );
  });

  test("returns missing_requested_property when every span is subject-rejected", () => {
    const spec = extractRequestedFactSpec(
      "What is the retention period for medical records?",
    );
    const result = verifyRequestedFactCoverage(spec, [
      {
        id: "wrong-subject",
        text: "Medical records have a retention period of 7 years.",
        subjectMatched: false,
      },
    ]);
    expect(result.satisfied).toBe(false);
    expect(result.matchedSpanIds).toEqual([]);
    expect(result.reason).toBe("missing_requested_property");
    expect(result.missingTerms.length).toBeGreaterThan(0);
  });

  test("marks explicit negative queries and affirmative or enabled queries", () => {
    const negativeQueries = [
      "Is contractor access not allowed?",
      "Which features are never enabled?",
      "Can staff access records without approval?",
      "Which fees are prohibited?",
      "Is the legacy feature disabled?",
      "Was the policy revoked?",
      "Does the policy never apply to contractors?",
    ];
    for (const query of negativeQueries) {
      expect(extractRequestedFactSpec(query).polarity).toBe("negative");
    }

    const positiveQueries = [
      "Is contractor access allowed?",
      "Is the feature enabled?",
      "Is the policy approved and active?",
      "Yes, is remote work permitted?",
    ];
    for (const query of positiveQueries) {
      expect(extractRequestedFactSpec(query).polarity).toBe("positive");
    }

    expect(extractRequestedFactSpec("What is the annual fee?").polarity).toBe(
      "positive",
    );
  });

  test("returns empty_spans for an empty visible span list", () => {
    const spec = extractRequestedFactSpec(
      "What is the retention period for medical records?",
    );
    const result = verifyRequestedFactCoverage(spec, []);
    expect(result).toEqual({
      schema: "cortex/p76-requested-fact@1",
      satisfied: false,
      matchedSpanIds: [],
      explicitNegativeMatched: false,
      missingTerms: ["retention", "period", "medical", "records"],
      reason: "empty_spans",
    } satisfies FactCoverageResult);
  });

  test("covers a complete positive numeric answer with the requested property", () => {
    const spec = extractRequestedFactSpec(
      "What is the retention period for medical records?",
    );
    const spans: VisibleFactSpan[] = [
      { id: "intro", text: "Medical records are stored securely." },
      {
        id: "retention",
        text: "Medical records have a retention period of 7 years.",
        subjectMatched: true,
      },
    ];
    const result = verifyRequestedFactCoverage(spec, spans);
    expect(result.schema).toBe(P76_REQUESTED_FACT_SCHEMA);
    expect(result).toEqual({
      schema: "cortex/p76-requested-fact@1",
      satisfied: true,
      matchedSpanIds: ["retention"],
      explicitNegativeMatched: false,
      missingTerms: [],
      reason: "covered_positive",
    });
  });

  test("accepts spelled-out number values and date, currency and entity cues", () => {
    const retention = extractRequestedFactSpec(
      "What is the retention period?",
    );
    expect(
      verifyRequestedFactCoverage(retention, [
        { id: "a", text: "The retention period is seven years." },
      ]).satisfied,
    ).toBe(true);

    const founded = extractRequestedFactSpec("When was the company founded?");
    expect(
      verifyRequestedFactCoverage(founded, [
        { id: "b", text: "The company was founded in 1998." },
      ]),
    ).toMatchObject({
      satisfied: true,
      matchedSpanIds: ["b"],
      reason: "covered_positive",
    });

    const fee = extractRequestedFactSpec("What is the annual fee?");
    expect(
      verifyRequestedFactCoverage(fee, [
        { id: "c", text: "The annual fee is $250." },
      ]).satisfied,
    ).toBe(true);
    expect(
      verifyRequestedFactCoverage(fee, [
        { id: "d", text: "The annual fee is 250 dollars." },
      ]).satisfied,
    ).toBe(true);

    const vendor = extractRequestedFactSpec("Which vendor supplies the laptops?");
    expect(
      verifyRequestedFactCoverage(vendor, [
        {
          id: "e",
          text: "Acme Supplies Ltd is the vendor that supplies the laptops.",
        },
      ]).satisfied,
    ).toBe(true);
  });

  test("checks boolean positive and explicit negative statements", () => {
    const allowed = extractRequestedFactSpec("Is contractor access allowed?");
    expect(allowed.answerType).toBe("boolean");

    const positive = verifyRequestedFactCoverage(allowed, [
      { id: "yes", text: "Contractor access is allowed for visitors." },
    ]);
    expect(positive).toMatchObject({
      satisfied: true,
      matchedSpanIds: ["yes"],
      explicitNegativeMatched: false,
      reason: "covered_positive",
    });

    const negative = verifyRequestedFactCoverage(allowed, [
      { id: "no", text: "Contractor access is prohibited for visitors." },
    ]);
    expect(negative).toEqual({
      schema: "cortex/p76-requested-fact@1",
      satisfied: true,
      matchedSpanIds: ["no"],
      explicitNegativeMatched: true,
      missingTerms: [],
      reason: "covered_explicit_negative",
    });
  });

  test("recognizes each explicit negative statement form as grounded", () => {
    const cases: Array<[string, string]> = [
      ["Is contractor access allowed?", "Contractor access is not allowed."],
      ["Does the vendor offer refunds?", "The vendor does not offer refunds."],
      [
        "Does the policy apply to contractors?",
        "The policy never applies to contractors.",
      ],
      ["Is there a charge?", "There is no charge for alumni."],
      ["Is remote access allowed?", "Remote access is prohibited."],
      ["Was the policy revoked?", "The policy was revoked in 2024."],
      ["Is the legacy feature enabled?", "The legacy feature is disabled."],
    ];
    for (const [query, text] of cases) {
      const spec = extractRequestedFactSpec(query);
      const result = verifyRequestedFactCoverage(spec, [
        { id: "span-1", text, subjectMatched: true },
      ]);
      expect(result.satisfied).toBe(true);
      expect(result.explicitNegativeMatched).toBe(true);
      expect(result.reason).toBe("covered_explicit_negative");
    }
  });

  test("treats positive assertions as insufficient for negative-polarity queries", () => {
    const revoked = extractRequestedFactSpec("Was the policy revoked?");
    const result = verifyRequestedFactCoverage(revoked, [
      { id: "p", text: "The policy was approved." },
    ]);
    expect(result.satisfied).toBe(false);
    expect(result.explicitNegativeMatched).toBe(false);
    expect(result.reason).toBe("missing_value_type");
  });

  test("returns missing_value_type when property is present but answer cue is absent", () => {
    const spec = extractRequestedFactSpec("What is the annual fee?");
    const result = verifyRequestedFactCoverage(spec, [
      { id: "fee", text: "The annual fee is recorded in the handbook." },
    ]);
    expect(result).toEqual({
      schema: "cortex/p76-requested-fact@1",
      satisfied: false,
      matchedSpanIds: [],
      explicitNegativeMatched: false,
      missingTerms: [],
      reason: "missing_value_type",
    });

    const retention = extractRequestedFactSpec(
      "What is the retention period?",
    );
    const noNumber = verifyRequestedFactCoverage(retention, [
      { id: "r", text: "The retention period is documented in the policy." },
    ]);
    expect(noNumber.satisfied).toBe(false);
    expect(noNumber.reason).toBe("missing_value_type");
  });

  test("keeps an entity match but reports missing_requested_property when decisive property terms are absent", () => {
    const spec = extractRequestedFactSpec(
      "What is the retention period for medical records?",
    );
    const result = verifyRequestedFactCoverage(spec, [
      {
        id: "entity-only",
        text: "Medical records are stored in the secure archive.",
        subjectMatched: true,
      },
    ]);
    expect(result.satisfied).toBe(false);
    expect(result.reason).toBe("missing_requested_property");
    expect(result.missingTerms).toEqual(["retention", "period"]);
    expect(result.matchedSpanIds).toEqual([]);
    expect(result.explicitNegativeMatched).toBe(false);
  });

  test("supports hand-built specs and underscores or hyphens in attributes", () => {
    const spec: RequestedFactSpec = {
      attribute: "retention_period",
      requiredTerms: ["retention", "period"],
      polarity: "either",
      answerType: "number",
    };
    expect(
      verifyRequestedFactCoverage(spec, [
        { id: "ok", text: "Retention period: 7 years." },
      ]).satisfied,
    ).toBe(true);

    const policySpec: RequestedFactSpec = {
      attribute: "remote-work-policy",
      requiredTerms: ["remote", "work", "policy"],
      polarity: "either",
      answerType: "policy",
    };
    expect(
      verifyRequestedFactCoverage(policySpec, [
        {
          id: "pol",
          text: "The remote-work-policy permits two days per week.",
        },
      ]).satisfied,
    ).toBe(true);
  });

  test("selects only matching spans and reports explicit negatives when mixed", () => {
    const spec = extractRequestedFactSpec("What is the annual fee?");
    const result = verifyRequestedFactCoverage(spec, [
      { id: "first", text: "Annual fees are reviewed yearly." },
      { id: "second", text: "The annual fee is 25 euros." },
    ]);
    expect(result.satisfied).toBe(true);
    expect(result.matchedSpanIds).toEqual(["second"]);
    expect(result.reason).toBe("covered_positive");

    const mixed = verifyRequestedFactCoverage(spec, [
      { id: "has-no-fee", text: "There is no annual fee." },
      { id: "fee", text: "The annual fee is $25." },
    ]);
    expect(mixed.satisfied).toBe(true);
    expect(mixed.matchedSpanIds).toEqual(["fee"]);
    expect(mixed.explicitNegativeMatched).toBe(false);
    expect(mixed.reason).toBe("covered_positive");
  });

  test("is deterministic across repeated verification runs", () => {
    const spec: RequestedFactSpec = {
      attribute: "policy",
      requiredTerms: ["policy"],
      polarity: "either",
      answerType: "policy",
    };
    const spans: VisibleFactSpan[] = [
      { id: "one", text: "The policy is effective immediately." },
      { id: "two", text: "The policy applies to all staff." },
    ];
    expect(verifyRequestedFactCoverage(spec, spans)).toEqual(
      verifyRequestedFactCoverage(spec, spans),
    );
    expect(verifyRequestedFactCoverage(spec, [{ id: "one", text: "" }])).toEqual({
      schema: "cortex/p76-requested-fact@1",
      satisfied: false,
      matchedSpanIds: [],
      explicitNegativeMatched: false,
      missingTerms: ["policy"],
      reason: "empty_spans",
    });
  });
});
