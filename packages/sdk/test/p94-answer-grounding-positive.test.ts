import { describe, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { verifyAnswerGrounding } from "../src/answer-grounding.ts";

const SCOPE = "dispatch", REV = "r2";
const P1 = "Café note: Refrigerated parcels go to Green.", P2 = "Ordinary parcels go to Blue.";
const Q1 = P1.slice("Café note: ".length), Q2 = P2;
const START = Buffer.byteLength("Café note: ", "utf8");
const END = START + Buffer.byteLength(Q1, "utf8");
const key = (id: string) => `${SCOPE}::${id}`;
const src = (ref: string, id: string, quote: string, start: number, end: number) => ({
  ref, scopeId: SCOPE, evidenceId: id, revision: REV, quote,
  locator: { unit: "utf8_byte" as const, start, end },
  validAt: "2026-12-28T18:00:00Z", recordedAt: "2026-12-28T18:12:00Z",
  sourceUri: join(tmpdir(), `${id}.txt`),
});
const answer = {
  schema: "cortex/answer@1", instruction: false, outcome: "supported", stop: "covered",
  claims: [{ text: Q1, support: ["s1"] }, { text: Q2, support: ["s2"] }],
  sources: [src("s1", "e2", Q1, START, END), src("s2", "e3", Q2, 0, Buffer.byteLength(P2, "utf8"))],
  missing: [], calls: { recall: 1, composition: 0 },
} satisfies Parameters<typeof verifyAnswerGrounding>[0];
const parents = new Map([
  [key("e2"), { scopeId: SCOPE, revision: REV, content: P1 }],
  [key("e3"), { scopeId: SCOPE, revision: REV, content: P2 }],
]);
const withSource = (index: number, patch: Partial<(typeof answer.sources)[number]>): typeof answer => ({
  ...answer,
  sources: answer.sources.map((s, i) => (i === index ? { ...s, ...patch } : s)) as typeof answer.sources,
});

describe("answer grounding positive control", () => {
  test("verifies multiple claims against exact UTF-8 byte spans", () => {
    expect(verifyAnswerGrounding(answer, parents)).toEqual({ ok: true, errors: [] });
  });
  test("rejects wrong parent with identical text", () => {
    const wrongKey = new Map(parents);
    wrongKey.delete(key("e2"));
    wrongKey.set("warehouse::e2", { scopeId: "warehouse", revision: REV, content: P1 });
    expect(verifyAnswerGrounding(answer, wrongKey).ok).toBe(false);
    const wrongEntry = new Map(parents);
    wrongEntry.set(key("e2"), { scopeId: "warehouse", revision: REV, content: P1 });
    expect(verifyAnswerGrounding(answer, wrongEntry).ok).toBe(false);
  });
  test("rejects stale revision, bad offsets, quote mutation and unknown support", () => {
    const outOfRange = withSource(0, {
      locator: { unit: "utf8_byte", start: START, end: Buffer.byteLength(P1, "utf8") + 1 },
    });
    const unknown = {
      ...answer,
      claims: answer.claims.map((c, i) => (i === 0 ? { ...c, support: ["missing"] } : c)),
    };
    for (const bad of [
      withSource(0, { revision: "r1" }),
      outOfRange,
      withSource(0, { quote: "Refrigerated parcels go to Red." }),
      unknown,
    ]) {
      const result = verifyAnswerGrounding(bad, parents);
      expect(result.ok).toBe(false);
      expect(result.errors.length).toBeGreaterThan(0);
    }
  });
});
