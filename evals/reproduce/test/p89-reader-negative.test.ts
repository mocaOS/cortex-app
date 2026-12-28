import { describe, expect, test } from "bun:test";

import { gradeAnswer, maskSessions } from "../src/p89-reader.ts";

describe("maskSessions negative controls", () => {
  test("masks all occurrences longest-first when one id is a prefix of another", () => {
    const result = maskSessions([
      { id: "case-1", text: "first" },
      { id: "case-10", text: "after case-10 then case-1 then case-10" },
    ]);
    expect(result.visible[0]?.id).not.toBe("case-1");
    expect(result.visible[1]?.id).not.toBe("case-10");
    expect(result.visible[1]?.text).toBe(
      `after ${result.visible[1]?.id} then ${result.visible[0]?.id} then ${result.visible[1]?.id}`,
    );
    expect(result.visible[1]?.text).not.toContain("case-");
  });

  test("rejects empty, whitespace-only and duplicate session ids", () => {
    expect(() => maskSessions([{ id: "", text: "empty" }])).toThrow();
    expect(() => maskSessions([{ id: "ok-id", text: "ok" }, { id: "   ", text: "blank" }])).toThrow();
    expect(() =>
      maskSessions([
        { id: "dup-id", text: "first" },
        { id: "other-id", text: "other" },
        { id: "dup-id", text: "second" },
      ]),
    ).toThrow();
  });
});

const EXPECTED = {
  value: "Refrigerated parcels route to Green.",
  required: ["gold-1", "gold-2"],
};

describe("gradeAnswer negative controls", () => {
  test("rejects wrong polarity even when all gold passages are cited", () => {
    expect(
      gradeAnswer(EXPECTED, {
        value: "Refrigerated parcels do not route to Green.",
        citations: ["gold-1", "gold-2"],
      }),
    ).toBe(false);
    expect(
      gradeAnswer(
        { value: "Chilled parcels do not route to Green.", required: ["gold-1"] },
        { value: "Chilled parcels route to Green.", citations: ["gold-1"] },
      ),
    ).toBe(false);
  });

  test("rejects non-exact or paraphrased answers with complete citations", () => {
    for (const value of [
      "refrigerated parcels route to green.",
      "Refrigerated parcels route to Green",
      "Refrigerated parcels route to Green. ",
      "Refrigerated parcels are routed to Green.",
    ]) {
      expect(gradeAnswer(EXPECTED, { value, citations: ["gold-1", "gold-2"] })).toBe(false);
    }
  });

  test("rejects missing, extra, duplicate, wrong or empty citation sets", () => {
    const value = EXPECTED.value;
    for (const citations of [
      ["gold-1"],
      [],
      ["gold-1", "gold-2", "gold-3"],
      ["gold-1", "gold-1", "gold-2"],
      ["gold-1", "gold-2", "gold-2"],
      ["gold-1", "gold-other"],
    ]) {
      expect(gradeAnswer(EXPECTED, { value, citations })).toBe(false);
    }
    expect(gradeAnswer({ value, required: [] }, { value, citations: [] })).toBe(false);
    expect(
      gradeAnswer(
        { value, required: ["gold-1", "gold-1"] },
        { value, citations: ["gold-1"] },
      ),
    ).toBe(false);
  });
});
