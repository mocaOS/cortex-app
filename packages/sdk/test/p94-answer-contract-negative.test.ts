import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ANSWER_SCHEMA, validateCortexAnswer, type AnswerSourceRef, type CortexAnswer } from "../src/answer-contract.ts";

const quote = "Refrigerated parcels go to Green.";
const altQuote = "Parcels go to Blue.";
const source: AnswerSourceRef = {
  ref: "s1", scopeId: "dispatch", evidenceId: "e2", revision: "r2", quote,
  locator: { unit: "utf8_byte", start: 0, end: Buffer.byteLength(quote, "utf8") },
};
const supported: CortexAnswer = {
  schema: ANSWER_SCHEMA, instruction: false, outcome: "supported", stop: "covered",
  claims: [{ text: quote, support: ["s1"] }],
  sources: [source], missing: [], calls: { recall: 1, composition: 0 },
};

test("accepts valid supported, partial and contested answers", () => {
  expect(ANSWER_SCHEMA).toBe("cortex/answer@1");
  expect(validateCortexAnswer(supported)).toEqual({ ok: true, errors: [] });
  const partial: CortexAnswer = {
    ...supported, outcome: "partial",
    claims: [{ text: "Refrigerated parcels route to a depot.", support: ["s1"] }],
    missing: ["exact destination for frozen goods"],
  };
  expect(validateCortexAnswer(partial).ok).toBe(true);
  const alt: AnswerSourceRef = {
    ...source, ref: "s2", evidenceId: "e3", quote: altQuote,
    locator: { unit: "utf8_byte", start: 0, end: Buffer.byteLength(altQuote, "utf8") },
  };
  const contested: CortexAnswer = {
    ...supported, outcome: "contested", stop: "contested", sources: [source, alt],
    claims: [{ text: quote, support: ["s1"] }],
    alternatives: [{ text: quote, support: ["s1"] }, { text: altQuote, support: ["s2"] }],
  };
  expect(validateCortexAnswer(contested).ok).toBe(true);
});

test("rejects instruction, fabricated refs, bad byte locators and incomplete exact totals", () => {
  const bad: unknown[] = [
    { ...supported, instruction: true },
    { ...supported, schema: "cortex/answer@2" },
    { ...supported, claims: [{ text: "Uncited claim.", support: ["s9"] }] },
    { ...supported, sources: [{ ...source, ref: "s2" }] },
    { ...supported, sources: [{ ...source, quote: "café", locator: { unit: "utf8_byte", start: 0, end: 4 } }],
      claims: [{ text: "café", support: ["s1"] }] },
    { ...supported, outcome: "partial", claims: [{ text: "Exactly 3 parcels are affected.", support: ["s1"] }],
      missing: ["remaining parcels"] },
    { ...supported, outcome: "contested", stop: "contested",
      alternatives: [{ text: altQuote, support: ["s1"] }] },
  ];
  for (const answer of bad) {
    const result = validateCortexAnswer(answer);
    expect(result.ok).toBe(false);
    expect(result.errors.length).toBeGreaterThan(0);
  }
});

test("serialized answer round-trips through a temp file and validates", () => {
  const dir = mkdtempSync(join(tmpdir(), "cortex-answer-"));
  try {
    const file = join(dir, "answer.json");
    writeFileSync(file, JSON.stringify(supported));
    expect(validateCortexAnswer(JSON.parse(readFileSync(file, "utf8")))).toEqual({ ok: true, errors: [] });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
