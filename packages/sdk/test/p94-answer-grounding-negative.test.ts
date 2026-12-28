import { describe, expect, test } from "bun:test";
import { verifyAnswerGrounding } from "../src/answer-grounding.ts";

const enc = new TextEncoder();
const TEXT = "Règle: Blue. Ordinary: Green.";
const Q_GREEN = "Ordinary: Green.";
const Q_BLUE = "Règle: Blue.";

function byteSpan(quote: string) {
  const start = enc.encode(TEXT.slice(0, TEXT.indexOf(quote))).length;
  return { unit: "utf8_byte" as const, start, end: start + enc.encode(quote).length };
}
function src(ref: string, evidenceId: string, quote: string) {
  return { ref, scopeId: "dispatch", evidenceId, revision: "r2", quote, locator: byteSpan(quote),
    validAt: "2026-12-28T18:00:00Z", recordedAt: "2026-12-28T18:12:00Z" };
}
function parents(): Map<string, { scopeId: string; revision: string; content: string }> {
  return new Map([
    ["dispatch::e2", { scopeId: "dispatch", revision: "r2", content: TEXT }],
    ["dispatch::e3", { scopeId: "dispatch", revision: "r2", content: TEXT }],
  ]);
}
function makeAnswer() {
  return { schema: "cortex/answer@1" as const, instruction: false, outcome: "supported" as const,
    stop: "covered" as const,
    claims: [{ text: "Green routes refrigerated parcels.", support: ["s1"] },
      { text: "Blue routes ordinary parcels.", support: ["s2"] }],
    sources: [src("s1", "e2", Q_GREEN), src("s2", "e3", Q_BLUE)],
    missing: [], calls: { recall: 1, composition: 0 } };
}
const withSource0 = (base: ReturnType<typeof makeAnswer>, patch: Record<string, unknown>) =>
  ({ ...base, sources: [{ ...base.sources[0]!, ...patch }, base.sources[1]!] });
const withClaim0 = (base: ReturnType<typeof makeAnswer>, support: string[]) =>
  ({ ...base, claims: [{ ...base.claims[0]!, support }, base.claims[1]!] });

describe("p94 answer grounding negative controls", () => {
  test("accepts multi-claim exact UTF-8 byte spans", () => {
    expect(verifyAnswerGrounding(makeAnswer(), parents())).toEqual({ ok: true, errors: [] });
  });

  test("rejects wrong parent with identical text", () => {
    const swapped = new Map(parents());
    swapped.delete("dispatch::e2");
    swapped.set("other::e2", { scopeId: "other", revision: "r2", content: TEXT });
    expect(verifyAnswerGrounding(makeAnswer(), swapped).ok).toBe(false);
    const mislabeled = parents();
    mislabeled.set("dispatch::e2", { scopeId: "other", revision: "r2", content: TEXT });
    expect(verifyAnswerGrounding(makeAnswer(), mislabeled).ok).toBe(false);
  });

  test("rejects out-of-range offset, stale revision and altered quote", () => {
    const base = makeAnswer();
    const overflow = withSource0(base, { locator: { ...base.sources[0]!.locator, end: enc.encode(TEXT).length + 1 } });
    expect(verifyAnswerGrounding(overflow, parents()).ok).toBe(false);
    expect(verifyAnswerGrounding(withSource0(base, { revision: "r1" }), parents()).ok).toBe(false);
    expect(verifyAnswerGrounding(withSource0(base, { quote: Q_BLUE }), parents()).ok).toBe(false);
  });

  test("rejects claims with unverified support references", () => {
    const base = makeAnswer();
    const result = verifyAnswerGrounding(withClaim0(base, ["s1", "s9"]), parents());
    expect(result.ok).toBe(false);
    expect(result.errors.length).toBeGreaterThan(0);
    expect(verifyAnswerGrounding(withClaim0(base, []), parents()).ok).toBe(false);
  });
});
