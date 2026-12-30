import { describe, expect, test } from "bun:test";
import { scoreLexicalCharCandidateLeg } from "../src/internal/retrieval-leg-seam.ts";

function corpus(docs: Array<{ id: string; weights: Array<[string, number]>; norm: number }>): {
  charDocs: string[];
  charPostings: Map<string, { docs: Int32Array; weights: Float64Array }>;
  charNorms: Float64Array;
  charOverlayDocs?: Array<{ id: string; weights: Map<string, number>; norm: number }>;
} {
  const charDocs = docs.map((doc) => doc.id);
  const charNorms = Float64Array.from(docs.map((doc) => doc.norm));
  const charPostings = new Map<string, { docs: Int32Array; weights: Float64Array }>();
  for (const [gram] of docs.flatMap((doc) => doc.weights)) {
    const postingDocs: number[] = [];
    const postingWeights: number[] = [];
    docs.forEach((doc, index) => {
      const found = doc.weights.find(([key]) => key === gram);
      if (found) {
        postingDocs.push(index);
        postingWeights.push(found[1]);
      }
    });
    charPostings.set(gram, {
      docs: Int32Array.from(postingDocs),
      weights: Float64Array.from(postingWeights),
    });
  }
  return { charDocs, charPostings, charNorms };
}

describe("w109 lane 3 retrieval leg seam", () => {
  test("scores, filters, clamps and breaks ties by id ascending", () => {
    const c = corpus([
      { id: "b", weights: [["aa", 0.6], ["bb", 0.8]], norm: 1 },
      { id: "a", weights: [["aa", 0.6], ["bb", 0.8]], norm: 1 },
      { id: "z", weights: [["aa", 0.9]], norm: 0 },
      { id: "excluded", weights: [["aa", 1]], norm: 1 },
    ]);
    c.charOverlayDocs = [{ id: "overlay", weights: new Map([["aa", 2]]), norm: 1 }];
    const query = { weights: new Map([["aa", 1]]), norm: 1 };
    const hits = scoreLexicalCharCandidateLeg(c, query, 2, new Set(["a", "b", "overlay"]));
    expect(hits.map((hit) => hit.id)).toEqual(["overlay", "a"]);
    expect(hits[0]!.score).toBe(1);
    expect(hits[1]!.score).toBeCloseTo(0.6, 12);
    expect(c.charDocs).toEqual(["b", "a", "z", "excluded"]);
    expect(scoreLexicalCharCandidateLeg(c, { weights: new Map(), norm: 1 }, 5)).toEqual([]);
    expect(scoreLexicalCharCandidateLeg(c, { weights: new Map([["aa", 1]]), norm: 0 }, 5)).toEqual([]);
  });

  test("negative controls: excluded ids, zero norms and zero dot products never appear", () => {
    const c = corpus([
      { id: "zero-norm", weights: [["aa", 1]], norm: 0 },
      { id: "orthogonal", weights: [["bb", 1]], norm: 1 },
      { id: "allowed", weights: [["aa", 1]], norm: 1 },
      { id: "denied", weights: [["aa", 1]], norm: 1 },
    ]);
    const hits = scoreLexicalCharCandidateLeg(
      c,
      { weights: new Map([["aa", 1]]), norm: 1 },
      10,
      new Set(["zero-norm", "orthogonal", "allowed"]),
    );
    expect(hits.map((hit) => hit.id)).toEqual(["allowed"]);
    for (const hit of hits) {
      expect(hit.score).toBeGreaterThanOrEqual(0);
      expect(hit.score).toBeLessThanOrEqual(1);
    }
  });
});
