import { describe, expect, test } from "bun:test";

import { gradeAnswer, maskSessions } from "../src/p89-reader.ts";

const SESSIONS = [
  {
    id: "zq-session-001",
    text: "Turn one cites zq-session-001 and links zq-session-002 twice: zq-session-002.",
  },
  {
    id: "zq-session-002",
    text: "Turn two mentions zq-session-002 once, then zq-session-002 again.",
  },
] as const;

describe("maskSessions", () => {
  test("replaces every original id in ids and text with opaque unique ids and an exact inverse", () => {
    const result = maskSessions(SESSIONS);
    expect(result.visible).toHaveLength(SESSIONS.length);
    expect(result.inverse.size).toBe(SESSIONS.length);
    const seen = new Set<string>();
    for (const [index, original] of SESSIONS.entries()) {
      const visible = result.visible[index];
      expect(visible).toBeDefined();
      if (visible === undefined) continue;
      expect(visible.id.length).toBeGreaterThan(0);
      expect(visible.id).not.toBe(original.id);
      expect(seen.has(visible.id)).toBe(false);
      seen.add(visible.id);
      expect(visible.id.toLowerCase()).not.toContain("zq");
      expect(result.inverse.get(visible.id)).toBe(original.id);
    }
    const rendered = result.visible.map((session) => `${session.id}\n${session.text}`).join("\n");
    for (const original of SESSIONS) {
      expect(rendered).not.toContain(original.id);
    }
    const first = result.visible[0];
    const second = result.visible[1];
    expect(first?.text.split(second?.id ?? "").length).toBe(3);
    expect(first?.text).toContain(first?.id ?? "");
  });

  test("is deterministic and keyed solely by input index", () => {
    const first = maskSessions(SESSIONS);
    const again = maskSessions(SESSIONS);
    const other = maskSessions([
      { id: "unrelated-one", text: "unrelated text" },
      { id: "unrelated-two", text: "other unrelated text" },
    ]);
    for (let index = 0; index < SESSIONS.length; index += 1) {
      expect(first.visible[index]?.id).toBe(again.visible[index]?.id);
      expect(first.visible[index]?.id).toBe(other.visible[index]?.id);
      expect(first.visible[index]?.text).toBe(again.visible[index]?.text);
    }
    expect(other.visible[0]?.id).not.toBe("unrelated-one");
    expect(other.visible[0]?.id).not.toBe(other.visible[1]?.id);
  });
});

const EXPECTED = {
  value: "Chilled parcels route to Green.",
  required: ["src-green-policy", "src-green-receipt"],
};

describe("gradeAnswer", () => {
  test("accepts the exact answer with the exact nonempty citation set in any order", () => {
    expect(
      gradeAnswer(EXPECTED, {
        value: EXPECTED.value,
        citations: ["src-green-policy", "src-green-receipt"],
      }),
    ).toBe(true);
    expect(
      gradeAnswer(EXPECTED, {
        value: EXPECTED.value,
        citations: ["src-green-receipt", "src-green-policy"],
      }),
    ).toBe(true);
  });
});
