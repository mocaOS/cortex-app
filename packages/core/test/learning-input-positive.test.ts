import { describe, expect, test } from "bun:test";
import { CortexError, validateLearningBatch, type LearningBatch } from "../src/index.ts";

function turn(sequence: number, final = true) {
  return {
    eventId: `evt-${sequence}`, sequence, role: sequence === 1 ? "user" : "assistant",
    content: `turn ${sequence}`, timestamp: 1_767_000_000_000 + sequence, final,
  };
}
function batch(events: unknown[]) {
  return { scopeId: "scope:dispatch", sessionId: "session:1", consent: true, events };
}
function prefix(b: LearningBatch, from = 1): number {
  let expected = from;
  for (const e of b.events) {
    if (!e.final) break;
    if (e.sequence < expected) continue;
    if (e.sequence !== expected) break;
    expected += 1;
  }
  return expected - from;
}

describe("p91-20 learning batch input ordering", () => {
  test("contiguous final turns normalize strictly and admit the full prefix", () => {
    const validated = validateLearningBatch(batch([
      { ...turn(1), speakerId: "speaker:a" },
      { ...turn(2), role: "assistant" },
      { ...turn(3), role: "tool" },
      { ...turn(4), role: "unknown" },
    ]));
    expect(validated).toMatchObject({ scopeId: "scope:dispatch", sessionId: "session:1", consent: true });
    expect(validated.events.map((e) => [e.eventId, e.sequence, e.role, e.final])).toEqual([
      ["evt-1", 1, "user", true],
      ["evt-2", 2, "assistant", true],
      ["evt-3", 3, "tool", true],
      ["evt-4", 4, "unknown", true],
    ]);
    expect(validated.events[0]?.speakerId).toBe("speaker:a");
    expect(validated.events[1]?.speakerId).toBeUndefined();
    expect(prefix(validated)).toBe(4);
  });

  test("gap stays visible and partial stream stops before missing or nonfinal turn", () => {
    const gapped = validateLearningBatch(batch([turn(1), turn(2), turn(4)]));
    expect(gapped.events.map((e) => e.sequence)).toEqual([1, 2, 4]);
    expect(prefix(gapped)).toBe(2);
    const closed = validateLearningBatch(batch([turn(1), turn(2), turn(3), turn(4)]));
    expect(prefix(closed, 3)).toBe(2);
    const partial = validateLearningBatch(batch([turn(1), { ...turn(2), final: false }, turn(3)]));
    expect(partial.events[1]?.final).toBe(false);
    expect(prefix(partial)).toBe(1);
  });

  test("invalid envelope is rejected atomically with CortexError", () => {
    const oversized = Array.from({ length: 33 }, (_, i) => turn(i + 1));
    expect(() => validateLearningBatch(batch(oversized))).toThrow(CortexError);
    expect(() => validateLearningBatch(batch([{ ...turn(1), content: "x".repeat(65_537) }]))).toThrow(CortexError);
    const invalid = batch([turn(1), { ...turn(2), authority: "human" }]);
    const snapshot = JSON.stringify(invalid);
    expect(() => validateLearningBatch(invalid)).toThrow(CortexError);
    expect(JSON.stringify(invalid)).toBe(snapshot);
    expect(() => validateLearningBatch(batch([turn(1), { ...turn(2), payload: {} }]))).toThrow(CortexError);
    expect(() => validateLearningBatch(batch([turn(1), { ...turn(2), sequence: 0 }]))).toThrow(CortexError);
    expect(() => validateLearningBatch(batch([turn(1), { ...turn(2), timestamp: -1 }]))).toThrow(CortexError);
  });
});
