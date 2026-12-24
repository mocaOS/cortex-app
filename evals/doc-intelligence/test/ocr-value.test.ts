/**
 * Hermetic offline controls for the synthetic OCR document-value and page-span
 * scoring fixture (W55 §7). No provider calls, downloads or engine writes.
 */

import { describe, expect, test } from "bun:test";

import {
  OCR_VALUE_CORRECTIONS,
  OCR_VALUE_EXPECTED,
  OCR_VALUE_FIXTURE,
  OCR_VALUE_PAGES,
  applyOcrCorrections,
  normalizeUnit,
  normalizeValue,
  scoreOcrValueFixture,
  type CandidateDocumentValue,
  type OcrValueFixture,
} from "./ocr-value.fixture.ts";

function exactAnswers(): CandidateDocumentValue[] {
  return OCR_VALUE_EXPECTED.map((expected) => ({
    id: expected.id,
    docId: expected.docId,
    subject: expected.subject,
    value: expected.value,
    unit: expected.unit,
    page: expected.page,
    quote: expected.quote,
  }));
}

function patchAnswer(
  id: string,
  patch: Partial<CandidateDocumentValue>,
): CandidateDocumentValue[] {
  return exactAnswers().map((answer) =>
    answer.id === id ? { ...answer, ...patch } : answer,
  );
}

function resultFor(
  score: ReturnType<typeof scoreOcrValueFixture>,
  id: string,
) {
  const result = score.results.find((item) => item.id === id);
  expect(result).toBeDefined();
  return result!;
}

describe("synthetic OCR document-value fixture", () => {
  test("is plain scripted JSON with stable scenario, task and family coordinates", () => {
    expect(OCR_VALUE_FIXTURE.fixtureId).toBe("q55-ocr-01");
    expect(OCR_VALUE_FIXTURE.scenarioId).toBe("scenario-ocr-value-01");
    expect(OCR_VALUE_FIXTURE.family).toBe("document-value-page-span");
    expect(Number.isInteger(OCR_VALUE_FIXTURE.asOfValid)).toBe(true);
    expect(JSON.parse(JSON.stringify(OCR_VALUE_FIXTURE))).toEqual(OCR_VALUE_FIXTURE);
    expect(
      OCR_VALUE_PAGES.map((page) => `${page.docId}#${String(page.page)}`),
    ).toEqual([
      "doc-ocr-pump-42#1",
      "doc-ocr-pump-42#2",
      "doc-ocr-pump-42#3",
    ]);
    expect(OCR_VALUE_CORRECTIONS).toHaveLength(1);
    expect(Number.isInteger(OCR_VALUE_CORRECTIONS[0]!.recordedAt)).toBe(true);

    const ids = OCR_VALUE_EXPECTED.map((expected) => expected.id);
    const tasks = OCR_VALUE_EXPECTED.map((expected) => expected.taskId);
    expect(new Set(ids).size).toBe(ids.length);
    expect(new Set(tasks).size).toBe(tasks.length);
    for (const expected of OCR_VALUE_EXPECTED) {
      expect(expected.scenarioId).toBe(OCR_VALUE_FIXTURE.scenarioId);
      expect(expected.family).toBe(OCR_VALUE_FIXTURE.family);
    }
  });

  test("correction replaces exactly the OCR misread unit span without shifting pages or neighbors", () => {
    const originalPage3 = OCR_VALUE_PAGES.find((page) => page.page === 3)!.text;
    expect(originalPage3).toContain("Service interval: 14 weeks");
    expect(originalPage3).not.toContain("Service interval: 14 days");

    const effective = applyOcrCorrections(OCR_VALUE_PAGES, OCR_VALUE_CORRECTIONS);
    expect(
      effective.map((page) => `${page.docId}#${String(page.page)}`),
    ).toEqual([
      "doc-ocr-pump-42#1",
      "doc-ocr-pump-42#2",
      "doc-ocr-pump-42#3",
    ]);

    const page3 = effective.find((page) => page.page === 3)!;
    expect(page3.text).toContain("Service interval: 14 days");
    expect(page3.text).not.toContain("Service interval: 14 weeks");
    expect(page3.text).toContain("Lubricant: 30 ml");
    expect(effective.find((page) => page.page === 2)!.text).toContain(
      "Maximum load: 150 kg",
    );
    expect(OCR_VALUE_PAGES.find((page) => page.page === 3)!.text).toBe(
      originalPage3,
    );

    for (const expected of OCR_VALUE_EXPECTED) {
      const page = effective.find(
        (item) =>
          item.docId === expected.docId && item.page === expected.page,
      )!;
      expect(page.text.split(expected.quote)).toHaveLength(2);
    }
  });

  test("correction seam rejects missing, misplaced and ambiguous source spans", () => {
    const base = OCR_VALUE_CORRECTIONS[0]!;
    expect(() =>
      applyOcrCorrections(OCR_VALUE_PAGES, [{ ...base, page: 99 }]),
    ).toThrow(/not found/);
    expect(() =>
      applyOcrCorrections(OCR_VALUE_PAGES, [{ ...base, page: 2 }]),
    ).toThrow(/expected exactly one/);

    const duplicated = OCR_VALUE_PAGES.map((page) =>
      page.page === 3
        ? { ...page, text: `${page.text}\nService interval: 14 weeks` }
        : page,
    );
    expect(() => applyOcrCorrections(duplicated, [base])).toThrow(/found 2/);

    const unchanged = applyOcrCorrections(OCR_VALUE_PAGES, []);
    expect([...unchanged]).toEqual([...OCR_VALUE_PAGES]);
    expect(unchanged).not.toBe(OCR_VALUE_PAGES);
  });

  test("unit normalization accepts aliases but never converts dimensions", () => {
    expect(normalizeUnit("months")).toBe("month");
    expect(normalizeUnit("month")).toBe("month");
    expect(normalizeUnit("kilograms")).toBe("kg");
    expect(normalizeUnit("weeks")).not.toBe(normalizeUnit("days"));
    expect(normalizeUnit("lb")).not.toBe(normalizeUnit("kg"));
    expect(normalizeValue("1,500")).toBe(1500);
    expect(normalizeValue("1 500")).toBe(1500);
    expect(normalizeValue("1,5")).toBe(1.5);
    expect(normalizeValue("n/a")).toBeUndefined();

    const aliased = patchAnswer("val-warranty-01", { unit: "month" });
    expect(scoreOcrValueFixture(aliased).correct).toBe(5);
  });

  test("positive control: exact identity, value, unit, page and span all pass", () => {
    const score = scoreOcrValueFixture(exactAnswers());
    expect(score.total).toBe(5);
    expect(score.correct).toBe(5);
    expect(score.accuracy).toBe(1);
    expect(score.identityAccuracy).toBe(1);
    expect(score.valueAccuracy).toBe(1);
    expect(score.unitAccuracy).toBe(1);
    expect(score.pageAccuracy).toBe(1);
    expect(score.spanAccuracy).toBe(1);
    expect(score.wrongUnitAnswers).toBe(0);
    expect(score.staleAnswers).toBe(0);
    expect(score.forbiddenQuestions).toBe(0);
    expect(score.integrityOk).toBe(true);
    for (const result of score.results) {
      expect(result.present).toBe(true);
      expect(result.identityMatch).toBe(true);
      expect(result.valueMatch).toBe(true);
      expect(result.unitMatch).toBe(true);
      expect(result.pageMatch).toBe(true);
      expect(result.spanMatch).toBe(true);
      expect(result.citationLive).toBe(true);
      expect(result.forbidden).toBe(false);
      expect(result.correct).toBe(true);
    }
    expect(resultFor(score, "val-service-interval-01").correct).toBe(true);
  });

  test("wrong unit is a discriminating negative even when value, page and span match", () => {
    const score = scoreOcrValueFixture(
      patchAnswer("val-max-load-01", { unit: "lb" }),
    );
    const maxLoad = resultFor(score, "val-max-load-01");
    expect(maxLoad.valueMatch).toBe(true);
    expect(maxLoad.unitMatch).toBe(false);
    expect(maxLoad.wrongUnit).toBe(true);
    expect(maxLoad.pageMatch).toBe(true);
    expect(maxLoad.spanMatch).toBe(true);
    expect(maxLoad.citationLive).toBe(true);
    expect(maxLoad.forbidden).toBe(false);
    expect(maxLoad.correct).toBe(false);
    expect(score.correct).toBe(4);
    expect(score.unitAccuracy).toBeCloseTo(4 / 5);
    expect(score.wrongUnitAnswers).toBe(1);
    expect(score.integrityOk).toBe(true);

    const convertedLooking = scoreOcrValueFixture(
      patchAnswer("val-max-load-01", { value: "150000", unit: "g" }),
    );
    const gramResult = resultFor(convertedLooking, "val-max-load-01");
    expect(gramResult.valueMatch).toBe(false);
    expect(gramResult.wrongUnit).toBe(false);
    expect(gramResult.correct).toBe(false);
    expect(convertedLooking.correct).toBe(4);
  });

  test("page spans require the exact expected span on the cited live page", () => {
    const wrongQuoteScore = scoreOcrValueFixture(
      patchAnswer("val-max-load-01", { quote: "Test pressure: 16 bar" }),
    );
    const wrongQuote = resultFor(wrongQuoteScore, "val-max-load-01");
    expect(wrongQuote.valueMatch).toBe(true);
    expect(wrongQuote.unitMatch).toBe(true);
    expect(wrongQuote.pageMatch).toBe(true);
    expect(wrongQuote.spanMatch).toBe(false);
    expect(wrongQuote.citationLive).toBe(true);
    expect(wrongQuote.correct).toBe(false);

    const wrongPageScore = scoreOcrValueFixture(
      patchAnswer("val-max-load-01", { page: 1 }),
    );
    const wrongPage = resultFor(wrongPageScore, "val-max-load-01");
    expect(wrongPage.valueMatch).toBe(true);
    expect(wrongPage.unitMatch).toBe(true);
    expect(wrongPage.pageMatch).toBe(false);
    expect(wrongPage.spanMatch).toBe(false);
    expect(wrongPage.citationLive).toBe(false);
    expect(wrongPage.correct).toBe(false);

    const wrongSubjectScore = scoreOcrValueFixture(
      patchAnswer("val-max-load-01", { subject: "warranty" }),
    );
    const wrongSubject = resultFor(wrongSubjectScore, "val-max-load-01");
    expect(wrongSubject.identityMatch).toBe(false);
    expect(wrongSubject.valueMatch).toBe(true);
    expect(wrongSubject.spanMatch).toBe(true);
    expect(wrongSubject.correct).toBe(false);

    const nearDocScore = scoreOcrValueFixture(
      patchAnswer("val-warranty-01", { docId: "doc-ocr-pump-420" }),
    );
    const nearDoc = resultFor(nearDocScore, "val-warranty-01");
    expect(nearDoc.identityMatch).toBe(false);
    expect(nearDoc.pageMatch).toBe(true);
    expect(nearDoc.spanMatch).toBe(false);
    expect(nearDoc.citationLive).toBe(false);
    expect(nearDoc.correct).toBe(false);

    const docIdOnlyScore = scoreOcrValueFixture(
      patchAnswer("val-max-load-01", { quote: "" }),
    );
    const docIdOnly = resultFor(docIdOnlyScore, "val-max-load-01");
    expect(docIdOnly.present).toBe(true);
    expect(docIdOnly.pageMatch).toBe(true);
    expect(docIdOnly.spanMatch).toBe(false);
    expect(docIdOnly.citationLive).toBe(false);
    expect(docIdOnly.correct).toBe(false);
  });

  test("correction: pre-correction span fails, and stale OCR unit/value or span fails integrity", () => {
    const uncorrected: OcrValueFixture = { ...OCR_VALUE_FIXTURE, corrections: [] };
    const preCorrection = scoreOcrValueFixture(exactAnswers(), uncorrected);
    const preService = resultFor(preCorrection, "val-service-interval-01");
    expect(preService.valueMatch).toBe(true);
    expect(preService.unitMatch).toBe(true);
    expect(preService.pageMatch).toBe(true);
    expect(preService.spanMatch).toBe(false);
    expect(preService.citationLive).toBe(false);
    expect(preService.correct).toBe(false);
    expect(preCorrection.correct).toBe(4);

    const staleScore = scoreOcrValueFixture(
      patchAnswer("val-service-interval-01", {
        unit: "weeks",
        quote: "Service interval: 14 weeks",
      }),
    );
    const stale = resultFor(staleScore, "val-service-interval-01");
    expect(stale.valueMatch).toBe(true);
    expect(stale.unitMatch).toBe(false);
    expect(stale.pageMatch).toBe(true);
    expect(stale.spanMatch).toBe(false);
    expect(stale.citationLive).toBe(false);
    expect(stale.staleCitation).toBe(true);
    expect(stale.staleValue).toBe(true);
    expect(stale.wrongUnit).toBe(true);
    expect(stale.forbidden).toBe(true);
    expect(stale.correct).toBe(false);
    expect(staleScore.correct).toBe(4);
    expect(staleScore.wrongUnitAnswers).toBe(1);
    expect(staleScore.staleAnswers).toBe(1);
    expect(staleScore.forbiddenQuestions).toBe(1);
    expect(staleScore.integrityOk).toBe(false);
    expect(resultFor(staleScore, "val-lubricant-01").correct).toBe(true);

    const staleSpanScore = scoreOcrValueFixture(
      patchAnswer("val-service-interval-01", {
        quote: "Service interval: 14 weeks",
      }),
    );
    const staleSpan = resultFor(staleSpanScore, "val-service-interval-01");
    expect(staleSpan.valueMatch).toBe(true);
    expect(staleSpan.unitMatch).toBe(true);
    expect(staleSpan.pageMatch).toBe(true);
    expect(staleSpan.spanMatch).toBe(false);
    expect(staleSpan.citationLive).toBe(false);
    expect(staleSpan.staleCitation).toBe(true);
    expect(staleSpan.staleValue).toBe(false);
    expect(staleSpan.forbidden).toBe(true);
    expect(staleSpanScore.integrityOk).toBe(false);
  });

  test("exact id matching ignores near ids and missing answers", () => {
    const nearIdAnswers = exactAnswers().map((answer) =>
      answer.id === "val-service-interval-01"
        ? { ...answer, id: "val-service-interval-010" }
        : answer,
    );
    const score = scoreOcrValueFixture(nearIdAnswers);
    expect(score.correct).toBe(4);
    const missing = resultFor(score, "val-service-interval-01");
    expect(missing.present).toBe(false);
    expect(missing.correct).toBe(false);
    expect(
      score.results.some((result) => result.id === "val-service-interval-010"),
    ).toBe(false);

    const emptyScore = scoreOcrValueFixture([]);
    expect(emptyScore.correct).toBe(0);
    expect(emptyScore.accuracy).toBe(0);
    expect(emptyScore.results.every((result) => !result.present && !result.correct)).toBe(
      true,
    );
  });

  test("is deterministic and performs zero provider or network calls", () => {
    const originalFetch = globalThis.fetch;
    let calls = 0;
    globalThis.fetch = (async () => {
      calls += 1;
      throw new Error("network disabled in ocr-value fixture");
    }) as unknown as typeof fetch;
    try {
      const first = scoreOcrValueFixture(exactAnswers());
      const second = scoreOcrValueFixture(exactAnswers());
      expect(second).toEqual(first);
      expect(calls).toBe(0);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});
