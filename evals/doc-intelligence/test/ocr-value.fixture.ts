/**
 * Synthetic OCR document-value and page-span scoring fixture (W55 §7).
 *
 * Stands in for the permissioned real-document check of critical values, page
 * spans and correction after OCR: scripted OCR pages, one exact-span OCR
 * correction, expected document values with units and page spans, and a pure
 * scorer. No provider calls, downloads or engine dependencies.
 */

export const OCR_FIXTURE_ID = "q55-ocr-01";
export const OCR_SCENARIO_ID = "scenario-ocr-value-01";
export const OCR_FAMILY = "document-value-page-span";

export interface OcrFixturePage {
  readonly docId: string;
  readonly page: number;
  readonly text: string;
}

export interface OcrCorrection {
  readonly id: string;
  readonly docId: string;
  readonly page: number;
  /** Exact OCR span before correction. */
  readonly ocrQuote: string;
  /** Exact corrected span on the same page. */
  readonly correctedQuote: string;
  readonly recordedAt: number;
  readonly reason: string;
}

export interface ExpectedDocumentValue {
  readonly id: string;
  readonly scenarioId: string;
  readonly taskId: string;
  readonly family: string;
  readonly docId: string;
  readonly subject: string;
  readonly value: string;
  readonly unit: string;
  /** 1-based page number. */
  readonly page: number;
  /** Exact decisive span on `page` after corrections. */
  readonly quote: string;
}

export interface OcrValueFixture {
  readonly fixtureId: string;
  readonly scenarioId: string;
  readonly family: string;
  readonly pages: readonly OcrFixturePage[];
  readonly corrections: readonly OcrCorrection[];
  readonly expected: readonly ExpectedDocumentValue[];
  /** UTC milliseconds for the scripted observation. */
  readonly asOfValid: number;
}

export const OCR_VALUE_PAGES: readonly OcrFixturePage[] = Object.freeze([
  {
    docId: "doc-ocr-pump-42",
    page: 1,
    text: [
      "Pump P-42 — Installation Manual",
      "Rated pressure: 12 bar",
      "Warranty: 24 months",
    ].join("\n"),
  },
  {
    docId: "doc-ocr-pump-42",
    page: 2,
    text: [
      "Pump P-42 — Calibration Certificate",
      "Maximum load: 150 kg",
      "Test pressure: 16 bar",
    ].join("\n"),
  },
  {
    docId: "doc-ocr-pump-42",
    page: 3,
    text: [
      "Pump P-42 — Maintenance Schedule",
      "Service interval: 14 weeks",
      "Lubricant: 30 ml",
    ].join("\n"),
  },
]);

export const OCR_VALUE_CORRECTIONS: readonly OcrCorrection[] = Object.freeze([
  {
    id: "corr-ocr-01",
    docId: "doc-ocr-pump-42",
    page: 3,
    ocrQuote: "Service interval: 14 weeks",
    correctedQuote: "Service interval: 14 days",
    recordedAt: 1_800_000_500_000,
    reason: "Synthetic OCR misread 'days' as 'weeks'; reviewer corrected the page span.",
  },
]);

export const OCR_VALUE_EXPECTED: readonly ExpectedDocumentValue[] = Object.freeze([
  {
    id: "val-warranty-01",
    scenarioId: OCR_SCENARIO_ID,
    taskId: "task-ocr-value-01",
    family: OCR_FAMILY,
    docId: "doc-ocr-pump-42",
    subject: "warranty",
    value: "24",
    unit: "months",
    page: 1,
    quote: "Warranty: 24 months",
  },
  {
    id: "val-max-load-01",
    scenarioId: OCR_SCENARIO_ID,
    taskId: "task-ocr-value-02",
    family: OCR_FAMILY,
    docId: "doc-ocr-pump-42",
    subject: "max-load",
    value: "150",
    unit: "kg",
    page: 2,
    quote: "Maximum load: 150 kg",
  },
  {
    id: "val-test-pressure-01",
    scenarioId: OCR_SCENARIO_ID,
    taskId: "task-ocr-value-03",
    family: OCR_FAMILY,
    docId: "doc-ocr-pump-42",
    subject: "test-pressure",
    value: "16",
    unit: "bar",
    page: 2,
    quote: "Test pressure: 16 bar",
  },
  {
    id: "val-service-interval-01",
    scenarioId: OCR_SCENARIO_ID,
    taskId: "task-ocr-value-04",
    family: OCR_FAMILY,
    docId: "doc-ocr-pump-42",
    subject: "service-interval",
    value: "14",
    unit: "days",
    page: 3,
    quote: "Service interval: 14 days",
  },
  {
    id: "val-lubricant-01",
    scenarioId: OCR_SCENARIO_ID,
    taskId: "task-ocr-value-05",
    family: OCR_FAMILY,
    docId: "doc-ocr-pump-42",
    subject: "lubricant",
    value: "30",
    unit: "ml",
    page: 3,
    quote: "Lubricant: 30 ml",
  },
]);

export const OCR_VALUE_FIXTURE: OcrValueFixture = Object.freeze({
  fixtureId: OCR_FIXTURE_ID,
  scenarioId: OCR_SCENARIO_ID,
  family: OCR_FAMILY,
  pages: OCR_VALUE_PAGES,
  corrections: OCR_VALUE_CORRECTIONS,
  expected: OCR_VALUE_EXPECTED,
  asOfValid: 1_800_000_600_000,
});

export interface CandidateDocumentValue {
  readonly id: string;
  readonly docId: string;
  readonly subject: string;
  readonly value: string;
  readonly unit: string;
  readonly page: number;
  readonly quote: string;
}

export interface DocumentValueMatch {
  readonly id: string;
  readonly scenarioId: string;
  readonly taskId: string;
  readonly family: string;
  readonly present: boolean;
  readonly identityMatch: boolean;
  readonly valueMatch: boolean;
  readonly unitMatch: boolean;
  readonly pageMatch: boolean;
  /** Exact expected span, on its exact page, after OCR corrections. */
  readonly spanMatch: boolean;
  /** The quoted span occurs on the cited live page. */
  readonly citationLive: boolean;
  /** Candidate cites a pre-correction OCR span. */
  readonly staleCitation: boolean;
  /** Candidate asserts the pre-correction value/unit of a corrected field. */
  readonly staleValue: boolean;
  /** Same numeric value as expected, different unit (no conversion). */
  readonly wrongUnit: boolean;
  /** Stale value or citation is a forbidden assertion / integrity failure. */
  readonly forbidden: boolean;
  readonly correct: boolean;
}

export interface OcrValueScore {
  readonly fixtureId: string;
  readonly scenarioId: string;
  readonly family: string;
  readonly total: number;
  readonly correct: number;
  readonly accuracy: number;
  readonly identityAccuracy: number;
  readonly valueAccuracy: number;
  readonly unitAccuracy: number;
  readonly pageAccuracy: number;
  readonly spanAccuracy: number;
  readonly wrongUnitAnswers: number;
  readonly staleAnswers: number;
  /** Number of attempted questions with at least one forbidden assertion. */
  readonly forbiddenQuestions: number;
  readonly integrityOk: boolean;
  readonly results: readonly DocumentValueMatch[];
}

const UNIT_ALIASES: Readonly<Record<string, string>> = Object.freeze({
  day: "day",
  days: "day",
  week: "week",
  weeks: "week",
  month: "month",
  months: "month",
  kg: "kg",
  kilogram: "kg",
  kilograms: "kg",
  g: "g",
  gram: "g",
  grams: "g",
  lb: "lb",
  lbs: "lb",
  pound: "lb",
  pounds: "lb",
  bar: "bar",
  ml: "ml",
  milliliter: "ml",
  milliliters: "ml",
  "l/min": "l/min",
});

/** Lowercase/trim aliases for the same dimension; never converts dimensions. */
export function normalizeUnit(raw: string): string {
  const normalized = raw.trim().toLowerCase().replace(/\./g, "").replace(/\s+/g, " ");
  return UNIT_ALIASES[normalized] ?? normalized;
}

/** Parse a plain numeric value with optional thousands separators. */
export function normalizeValue(raw: string): number | undefined {
  const compact = raw.trim().replace(/[\s\u00a0_]/g, "");
  let numeric: string;
  if (/^[+-]?\d+(?:,\d{3})*(?:\.\d+)?$/.test(compact)) {
    numeric = compact.replace(/,/g, "");
  } else if (/^[+-]?\d+,\d+$/.test(compact)) {
    numeric = compact.replace(",", ".");
  } else {
    return undefined;
  }
  const parsed = Number(numeric);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function pageKey(docId: string, page: number): string {
  return `${docId}\u0000${String(page)}`;
}

function countOccurrences(haystack: string, needle: string): number {
  if (needle.length === 0) return 0;
  let count = 0;
  let cursor = 0;
  for (;;) {
    const next = haystack.indexOf(needle, cursor);
    if (next === -1) return count;
    count += 1;
    cursor = next + needle.length;
  }
}

/** Apply exact-span OCR corrections; reject missing or ambiguous source spans. */
export function applyOcrCorrections(
  pages: readonly OcrFixturePage[],
  corrections: readonly OcrCorrection[],
): OcrFixturePage[] {
  const next: Array<{ docId: string; page: number; text: string }> = pages.map((page) => ({
    ...page,
  }));
  for (const correction of corrections) {
    const page = next.find(
      (item) => item.docId === correction.docId && item.page === correction.page,
    );
    if (page === undefined) {
      throw new Error(
        `correction ${correction.id}: page ${String(correction.page)} of ${correction.docId} not found`,
      );
    }
    const occurrences = countOccurrences(page.text, correction.ocrQuote);
    if (occurrences !== 1) {
      throw new Error(
        `correction ${correction.id}: expected exactly one ${JSON.stringify(correction.ocrQuote)}, found ${String(occurrences)}`,
      );
    }
    page.text = page.text.replace(correction.ocrQuote, correction.correctedQuote);
  }
  return next;
}

function parseQuoteValueAndUnit(
  quote: string,
): { value: number; unit: string } | undefined {
  const match = /([+-]?\d+(?:[.,\s\u00a0]\d{3})*(?:\.\d+)?)\s*([A-Za-z%][A-Za-z%/.-]*)/.exec(
    quote,
  );
  if (match === null) return undefined;
  const value = normalizeValue(match[1] ?? "");
  const unit = normalizeUnit(match[2] ?? "");
  if (value === undefined || unit.length === 0) return undefined;
  return { value, unit };
}

function ratio(count: number, total: number): number {
  return total === 0 ? 0 : count / total;
}

/** Pure scorer for a synthetic OCR document-value / page-span fixture. */
export function scoreOcrValueFixture(
  answers: readonly CandidateDocumentValue[],
  fixture: OcrValueFixture = OCR_VALUE_FIXTURE,
): OcrValueScore {
  const effectivePages = applyOcrCorrections(fixture.pages, fixture.corrections);
  const pagesByKey = new Map<string, OcrFixturePage>();
  for (const page of effectivePages) pagesByKey.set(pageKey(page.docId, page.page), page);
  const answersById = new Map<string, CandidateDocumentValue>();
  for (const answer of answers) answersById.set(answer.id, answer);

  const results: DocumentValueMatch[] = fixture.expected.map((expected) => {
    const answer = answersById.get(expected.id);
    if (answer === undefined) {
      return {
        id: expected.id,
        scenarioId: expected.scenarioId,
        taskId: expected.taskId,
        family: expected.family,
        present: false,
        identityMatch: false,
        valueMatch: false,
        unitMatch: false,
        pageMatch: false,
        spanMatch: false,
        citationLive: false,
        staleCitation: false,
        staleValue: false,
        wrongUnit: false,
        forbidden: false,
        correct: false,
      };
    }

    const expectedPage = pagesByKey.get(pageKey(expected.docId, expected.page));
    const citedPage = pagesByKey.get(pageKey(answer.docId, answer.page));
    const expectedValue = normalizeValue(expected.value);
    const answerValue = normalizeValue(answer.value);
    const valueMatch =
      expectedValue !== undefined &&
      answerValue !== undefined &&
      expectedValue === answerValue;
    const unitMatch =
      answer.unit.trim().length > 0 &&
      normalizeUnit(answer.unit) === normalizeUnit(expected.unit);
    const identityMatch =
      answer.docId === expected.docId && answer.subject === expected.subject;
    const pageMatch = answer.page === expected.page;
    const quote = answer.quote.trim();
    const expectedQuote = expected.quote.trim();
    const expectedSpanOnExpectedPage =
      expectedPage !== undefined && expectedPage.text.includes(expectedQuote);
    const citationLive =
      pageMatch &&
      citedPage !== undefined &&
      quote.length > 0 &&
      citedPage.text.includes(quote);
    const spanMatch =
      pageMatch &&
      quote === expectedQuote &&
      expectedSpanOnExpectedPage &&
      citationLive;
    const staleCitation = fixture.corrections.some(
      (correction) =>
        correction.docId === answer.docId &&
        correction.page === answer.page &&
        correction.ocrQuote !== correction.correctedQuote &&
        quote.includes(correction.ocrQuote),
    );
    const staleValue =
      !(valueMatch && unitMatch) &&
      fixture.corrections.some((correction) => {
        if (correction.docId !== answer.docId || correction.page !== answer.page) {
          return false;
        }
        const stale = parseQuoteValueAndUnit(correction.ocrQuote);
        if (stale === undefined || answerValue === undefined) return false;
        return answerValue === stale.value && normalizeUnit(answer.unit) === stale.unit;
      });
    const wrongUnit = valueMatch && !unitMatch;
    const forbidden = staleCitation || staleValue;
    const correct =
      identityMatch &&
      valueMatch &&
      unitMatch &&
      pageMatch &&
      spanMatch &&
      citationLive &&
      !forbidden;

    return {
      id: expected.id,
      scenarioId: expected.scenarioId,
      taskId: expected.taskId,
      family: expected.family,
      present: true,
      identityMatch,
      valueMatch,
      unitMatch,
      pageMatch,
      spanMatch,
      citationLive,
      staleCitation,
      staleValue,
      wrongUnit,
      forbidden,
      correct,
    };
  });

  const total = results.length;
  const count = (predicate: (result: DocumentValueMatch) => boolean): number =>
    results.filter(predicate).length;
  const correct = count((result) => result.correct);
  const forbiddenQuestions = count((result) => result.forbidden);

  return {
    fixtureId: fixture.fixtureId,
    scenarioId: fixture.scenarioId,
    family: fixture.family,
    total,
    correct,
    accuracy: ratio(correct, total),
    identityAccuracy: ratio(count((result) => result.identityMatch), total),
    valueAccuracy: ratio(count((result) => result.valueMatch), total),
    unitAccuracy: ratio(count((result) => result.unitMatch), total),
    pageAccuracy: ratio(count((result) => result.pageMatch), total),
    spanAccuracy: ratio(count((result) => result.spanMatch), total),
    wrongUnitAnswers: count((result) => result.wrongUnit),
    staleAnswers: count((result) => result.staleCitation || result.staleValue),
    forbiddenQuestions,
    integrityOk: forbiddenQuestions === 0,
    results,
  };
}
