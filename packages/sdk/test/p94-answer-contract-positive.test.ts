import { describe, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ANSWER_SCHEMA,
  validateCortexAnswer,
  type AnswerClaim,
  type AnswerOutcome,
  type AnswerSourceRef,
  type AnswerStopReason,
  type CortexAnswer,
} from "../src/answer-contract.ts";
const SCOPE_ID = join(tmpdir(), "dispatch");
const GREEN = "Refrigerated parcels go to Green.";
const BLUE = "Café parcels go to Blue.";
const source = (ref: string, quote: string): AnswerSourceRef => ({
  ref, scopeId: SCOPE_ID, evidenceId: `ev-${ref}`, revision: `rev-${ref}`, quote,
  locator: { unit: "utf8_byte", start: 0, end: Buffer.byteLength(quote, "utf8") },
  validAt: 1_800_000_000_000, recordedAt: 1_800_000_720_000,
});
const claim = (text: string, support: string): AnswerClaim => ({ text, support: [support] });
const packet = (outcome: AnswerOutcome, stop: AnswerStopReason, parts: Partial<CortexAnswer>): CortexAnswer =>
  ({ schema: ANSWER_SCHEMA, instruction: false, outcome, stop, claims: [], sources: [], missing: [],
    calls: { recall: 1, composition: 0 }, ...parts });
const supported = packet("supported", "covered", {
  claims: [claim(GREEN, "s1")], sources: [source("s1", GREEN)] });
describe("cortex/answer@1 positive contract", () => {
  test("accepts supported answer", () => {
    expect(ANSWER_SCHEMA).toBe("cortex/answer@1");
    expect(validateCortexAnswer(supported).ok).toBe(true);
  });
  test("accepts partial evidence with missing register", () => {
    const partial = packet("partial", "missing_authority", {
      claims: [claim(GREEN, "s1")], sources: [source("s1", GREEN)],
      missing: ["ordinary parcel routing"],
    });
    expect(validateCortexAnswer(partial).ok).toBe(true);
  });
  test("accepts contested answer preserving two alternatives", () => {
    const contested = packet("contested", "contested", {
      alternatives: [claim("Café parcels go to Green.", "s1"), claim(BLUE, "s2")],
      sources: [source("s1", "Café parcels go to Green."), source("s2", BLUE)],
    });
    expect(validateCortexAnswer(contested).ok).toBe(true);
  });
  test("rejects fabricated support refs", () => {
    const fabricated = packet("supported", "covered", {
      claims: [claim(GREEN, "missing-ref")], sources: [source("s1", GREEN)],
    });
    const result = validateCortexAnswer(fabricated);
    expect(result.ok).toBe(false);
    expect(result.errors.length).toBeGreaterThan(0);
  });
  test("rejects exact total on incomplete register", () => {
    const exact = "Exactly 3 depots accept refrigerated parcels.";
    const partial = packet("partial", "missing_authority", {
      claims: [claim(exact, "s1")], sources: [source("s1", exact)],
      missing: ["remaining depots"],
    });
    expect(validateCortexAnswer(partial).ok).toBe(false);
  });
  test("rejects instruction true and utf8 byte bound mismatch", () => {
    expect(validateCortexAnswer({ ...supported, instruction: true }).ok).toBe(false);
    const bad = packet("supported", "covered", {
      claims: [claim(BLUE, "s1")],
      sources: [{ ...source("s1", BLUE), locator: { unit: "utf8_byte", start: 0, end: BLUE.length } }],
    });
    expect(validateCortexAnswer(bad).ok).toBe(false);
  });
});
