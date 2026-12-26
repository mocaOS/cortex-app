import { describe, expect, test } from "bun:test";
import {
  P79_LATE_INTERACTION_SCHEMA,
  rerankFixedPoolLateInteraction,
  scoreTokenToPassageMaxSim,
  type LateInteractionDoc,
} from "../src/p79-late-interaction.ts";

const docs: LateInteractionDoc[] = [
  { docId: "d1", text: "apples and oranges", baseScore: 0.2 },
  { docId: "d2", text: "apple orchard guide", baseScore: 0.9 },
  { docId: "d3", text: "unrelated text", baseScore: 0.5 },
];

describe("p79-late-interaction", () => {
  test("schema constant is exported", () => {
    expect(P79_LATE_INTERACTION_SCHEMA).toBe("cortex/p79-late-interaction@1");
  });

  test("scoreTokenToPassageMaxSim computes exact match and weighted max", () => {
    expect(scoreTokenToPassageMaxSim(["apple"], ["apple"])).toBe(1);
    expect(scoreTokenToPassageMaxSim(["apple"], ["apples"])).toBe(
      (5 / 6) * 0.7,
    );
    expect(scoreTokenToPassageMaxSim(["xyz"], ["apple"])).toBe(0);
    expect(scoreTokenToPassageMaxSim([], ["apple"])).toBe(0);
    expect(scoreTokenToPassageMaxSim(["apple"], [])).toBe(0);
    const idf = { apple: 3, orange: 1 };
    const expected = 3 * 1 + 1 * 0;
    expect(
      scoreTokenToPassageMaxSim(["apple", "orange"], ["apple"], idf),
    ).toBe(expected);
    expect(
      scoreTokenToPassageMaxSim(["apple", "orange"], ["apple"], idf),
    ).toBeCloseTo(expected, 12);
    const weightedPrefix = 3 * 1 + 1 * (6 / 7) * 0.7;
    expect(
      scoreTokenToPassageMaxSim(["apple", "orange"], ["apple", "oranges"], idf),
    ).toBeCloseTo(weightedPrefix, 12);
  });

  test("prefix requires at least four shared characters", () => {
    expect(scoreTokenToPassageMaxSim(["abc"], ["abcdef"])).toBe(0);
    expect(scoreTokenToPassageMaxSim(["abcd"], ["abcdef"])).toBe(
      (4 / 6) * 0.7,
    );
  });

  test("rerank produces deterministic combined ordering and pool digest", () => {
    const result = rerankFixedPoolLateInteraction({
      query: "apple",
      documents: docs,
      requestedMode: "cpu_lexical",
    });
    expect(result.schema).toBe(P79_LATE_INTERACTION_SCHEMA);
    expect(result.effectiveMode).toBe("cpu");
    expect(result.weightsWithheld).toBe(false);
    expect(result.downloadAttempted).toBe(false);
    expect(result.queryTokensUsed).toBe(1);
    expect(result.poolDigest).toHaveLength(64);
    expect([...result.orderedDocIds].sort()).toEqual(["d1", "d2", "d3"]);
    expect(result.orderedDocIds[0]).toBe("d2");
    expect(result.scores.map((score) => score.docId)).toEqual(result.orderedDocIds);
    const d2 = result.scores.find((score) => score.docId === "d2")!;
    expect(d2.maxSimScore).toBe(1);
    expect(d2.bestPassageIndex).toBe(0);
    expect(d2.matchedQueryTerms).toBe(1);
    expect(d2.combinedScore).toBeCloseTo(0.65 * 1 + 0.35 * 1, 12);
  });

  test("pool digest is independent of document input order", () => {
    const a = rerankFixedPoolLateInteraction({
      query: "apple",
      documents: docs,
    });
    const b = rerankFixedPoolLateInteraction({
      query: "apple",
      documents: [...docs].reverse(),
    });
    expect(a.poolDigest).toBe(b.poolDigest);
  });

  test("bounded query token pooling preserves head and tail terms", () => {
    const middle = Array.from({ length: 60 }, (_, i) => `filler${i}`).join(" ");
    const query = `headterm ${middle} tailterm`;
    const result = rerankFixedPoolLateInteraction({
      query,
      documents: [
        { docId: "tail", text: "tailterm appears here", baseScore: 0 },
        { docId: "head", text: "headterm appears here", baseScore: 0 },
      ],
      maxQueryTokens: 4,
    });
    expect(result.queryTokensUsed).toBe(4);
    expect(result.orderedDocIds).toEqual(["head", "tail"]);
    expect(result.scores.every((score) => score.maxSimScore > 0)).toBe(true);
  });

  test("long documents are split into bounded passages with max passage", () => {
    const longText =
      "noise ".repeat(120) + "needle" + " noise".repeat(120);
    const result = rerankFixedPoolLateInteraction({
      query: "needle",
      documents: [
        { docId: "long", text: longText, baseScore: 0 },
        { docId: "short", text: "nothing", baseScore: 0 },
      ],
      windowChars: 100,
      maxPassagesPerDoc: 24,
    });
    const longScore = result.scores.find((score) => score.docId === "long")!;
    expect(longScore.maxSimScore).toBe(1);
    expect(longScore.bestPassageIndex).toBe(7);
    expect(longScore.bestPassageIndex).toBeLessThan(24);
    expect(result.orderedDocIds[0]).toBe("long");
  });

  test("onnx request without weights withholds weights without download", () => {
    const result = rerankFixedPoolLateInteraction({
      query: "apple",
      documents: docs,
      requestedMode: "onnx_local",
      weightsAvailable: false,
    });
    expect(result.effectiveMode).toBe("unavailable");
    expect(result.weightsWithheld).toBe(true);
    expect(result.downloadAttempted).toBe(false);
    expect(result.queryTokensUsed).toBe(0);
    expect(result.orderedDocIds).toEqual(["d2", "d3", "d1"]);
    expect(result.scores.every((score) => score.maxSimScore === 0)).toBe(true);
  });

  test("onnx request with weights uses truthful onnx label", () => {
    const result = rerankFixedPoolLateInteraction({
      query: "apple",
      documents: docs,
      requestedMode: "onnx_local",
      weightsAvailable: true,
    });
    expect(result.effectiveMode).toBe("onnx");
    expect(result.weightsWithheld).toBe(false);
    expect(result.downloadAttempted).toBe(false);
    expect(result.orderedDocIds[0]).toBe("d2");
  });

  test("empty documents and equal base scores are deterministic", () => {
    const empty = rerankFixedPoolLateInteraction({ query: "x", documents: [] });
    expect(empty.orderedDocIds).toEqual([]);
    expect(empty.scores).toEqual([]);
    expect(empty.poolDigest).toHaveLength(64);
    const tied = rerankFixedPoolLateInteraction({
      query: "x",
      documents: [
        { docId: "b", text: "x", baseScore: 1 },
        { docId: "a", text: "x", baseScore: 1 },
      ],
    });
    expect(tied.orderedDocIds).toEqual(["a", "b"]);
  });
});
