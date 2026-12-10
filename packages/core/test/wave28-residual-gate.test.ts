/**
 * Wave 28-1B — orthogonal vector residual and lexical residual gating
 * (Ontology-RAG, arXiv:2612.05414, Lever L2).
 *
 * What is under test is exactly the invariant the paper's hop-2 drift fix
 * needs: the residual must point *away* from the hop-1 seed direction (cosine
 * strictly reduced) while keeping the orthogonal component that is the new
 * information; the lexical side must shrink the query to the terms hop 1 did
 * not cover, and fall back to the full token set when it covered all of them.
 * Every degenerate case (collinear at damping 1, zero vectors, no seeds) has to
 * come back as a usable unit direction rather than `NaN` or an empty query.
 */

import { describe, expect, test } from "bun:test";

import {
  computeLexicalResidual,
  computeVectorResidual,
  dotProduct,
  extractLexicalTokens,
  fuseResidualRankings,
  l2Normalize,
  residualGate,
  RESIDUAL_DAMPING,
  RESIDUAL_DEFAULT_TOP_K,
  RESIDUAL_MAX_SEEDS,
  type ResidualHit,
} from "../src/residual-gate.ts";

function at(vector: Float32Array, index: number): number {
  return vector[index] ?? 0;
}

function norm(vector: Float32Array): number {
  return Math.sqrt(dotProduct(vector, vector));
}

function cosine(a: Float32Array, b: Float32Array): number {
  return dotProduct(l2Normalize(a), l2Normalize(b));
}

function vec(...values: number[]): Float32Array {
  return new Float32Array(values);
}

function ids(hits: readonly ResidualHit[]): string[] {
  return hits.map((hit) => hit.id);
}

describe("constants", () => {
  test("freeze the calibrated damping, seed cap and top-k", () => {
    expect(RESIDUAL_DAMPING).toBe(0.55);
    expect(RESIDUAL_MAX_SEEDS).toBe(5);
    expect(RESIDUAL_DEFAULT_TOP_K).toBe(8);
  });
});

describe("l2Normalize", () => {
  test("returns a unit vector without mutating the input", () => {
    const input = vec(3, 4);
    const out = l2Normalize(input);
    expect(out).not.toBe(input);
    expect(norm(out)).toBeCloseTo(1, 6);
    expect(at(out, 0)).toBeCloseTo(0.6, 6);
    expect(at(out, 1)).toBeCloseTo(0.8, 6);
    expect(at(input, 0)).toBe(3);
    expect(at(input, 1)).toBe(4);
  });

  test("normalizes negatives and single-component vectors", () => {
    const out = l2Normalize(vec(-5));
    expect(at(out, 0)).toBeCloseTo(-1, 6);
  });

  test("returns a zero vector for the zero vector, never NaN", () => {
    const out = l2Normalize(vec(0, 0, 0));
    expect(out.length).toBe(3);
    for (let i = 0; i < out.length; i += 1) expect(at(out, i)).toBe(0);
  });

  test("returns a zero vector for non-finite components", () => {
    const out = l2Normalize(vec(Number.NaN, 1));
    expect(at(out, 0)).toBe(0);
    expect(at(out, 1)).toBe(0);

    const infinite = l2Normalize(vec(Number.POSITIVE_INFINITY, 1));
    expect(at(infinite, 0)).toBe(0);
    expect(at(infinite, 1)).toBe(0);
  });

  test("handles the empty vector", () => {
    expect(l2Normalize(vec()).length).toBe(0);
  });
});

describe("dotProduct", () => {
  test("is the plain sum of products", () => {
    expect(dotProduct(vec(1, 2, 3), vec(4, 5, 6))).toBeCloseTo(32, 6);
  });

  test("runs over the shorter length for ragged inputs", () => {
    expect(dotProduct(vec(1, 2, 3), vec(4, 5))).toBeCloseTo(14, 6);
    expect(dotProduct(vec(1, 2), vec(4, 5, 6))).toBeCloseTo(14, 6);
    expect(dotProduct(vec(), vec(1, 2))).toBe(0);
  });

  test("orthogonal vectors dot to zero", () => {
    expect(dotProduct(vec(1, 0), vec(0, 1))).toBeCloseTo(0, 6);
  });
});

describe("computeVectorResidual — orthogonal subtraction", () => {
  test("produces a unit-norm residual", () => {
    const q = vec(0.2, 0.9, 0.3, 0.1);
    const v = vec(0.8, 0.1, 0.4, 0.2);
    const r = computeVectorResidual(q, v);
    expect(r.length).toBe(4);
    expect(norm(r)).toBeCloseTo(1, 5);
  });

  test("strictly reduces the cosine with the seed vector", () => {
    const q = vec(0.2, 0.9, 0.3, 0.1);
    const v = vec(0.8, 0.1, 0.4, 0.2);
    const before = cosine(q, v);
    const after = cosine(computeVectorResidual(q, v), v);
    expect(before).toBeGreaterThan(0);
    expect(after).toBeLessThan(before);
    // 0.55 of the projection is removed: cosine must fall by a large margin,
    // not by float noise.
    expect(after).toBeLessThan(before * 0.9);
  });

  test("preserves the orthogonal component of the query", () => {
    // q = 3·e1 + 4·e2, v = e1. After subtracting 0.55 of the e1 projection the
    // residual direction is (0.45·0.6, 0.8) ∝ (0.27, 0.8): the e2 component is
    // untouched, so the ratio y/x must be 0.8 / 0.27.
    const q = vec(3, 4);
    const v = vec(1, 0);
    const r = computeVectorResidual(q, v);
    expect(at(r, 1)).toBeGreaterThan(0);
    expect(at(r, 1) / at(r, 0)).toBeCloseTo(0.8 / 0.27, 4);
    // The retained orthogonal magnitude matches the closed form
    // sqrt(1 − γ(2−γ)cos²) in the unit-normalized frame.
    const cos = 0.6;
    const gamma = RESIDUAL_DAMPING;
    const expectedResidualNorm = Math.sqrt(1 - gamma * (2 - gamma) * cos * cos);
    const raw = vec(0.6 * (1 - gamma), 0.8);
    expect(norm(raw)).toBeCloseTo(expectedResidualNorm, 5);
  });

  test("higher damping removes more of the seed direction", () => {
    const q = vec(1, 1, 0.2);
    const v = vec(1, 0, 0);
    const soft = cosine(computeVectorResidual(q, v, 0.2), v);
    const hard = cosine(computeVectorResidual(q, v, 0.9), v);
    expect(hard).toBeLessThan(soft);
    expect(hard).toBeGreaterThanOrEqual(0);
  });

  test("clamps damping into [0, 1]", () => {
    const q = vec(1, 1, 0.2);
    const v = vec(1, 0, 0);
    const negative = computeVectorResidual(q, v, -3);
    const zero = computeVectorResidual(q, v, 0);
    expect(at(negative, 0)).toBeCloseTo(at(zero, 0), 6);
    expect(at(negative, 1)).toBeCloseTo(at(zero, 1), 6);

    const tooBig = computeVectorResidual(q, v, 4.5);
    const one = computeVectorResidual(q, v, 1);
    expect(at(tooBig, 0)).toBeCloseTo(at(one, 0), 6);
    expect(at(tooBig, 1)).toBeCloseTo(at(one, 1), 6);
  });

  test("damping 0 returns the unit query direction", () => {
    const q = vec(2, -1, 0.5);
    const v = vec(1, 4, -2);
    const r = computeVectorResidual(q, v, 0);
    const qUnit = l2Normalize(q);
    for (let i = 0; i < q.length; i += 1) {
      expect(at(r, i)).toBeCloseTo(at(qUnit, i), 6);
    }
  });

  test("applies the default damping when none is passed", () => {
    const q = vec(1, 1, 0.2);
    const v = vec(1, 0, 0);
    const implicit = computeVectorResidual(q, v);
    const explicit = computeVectorResidual(q, v, RESIDUAL_DAMPING);
    for (let i = 0; i < implicit.length; i += 1) {
      expect(at(implicit, i)).toBeCloseTo(at(explicit, i), 6);
    }
  });
});

describe("computeVectorResidual — degenerate cases", () => {
  test("collinear seed at damping 0.55 stays a clean unit vector", () => {
    const q = vec(1, 2, 3);
    const v = vec(1, 2, 3);
    const r = computeVectorResidual(q, v, 0.55);
    expect(norm(r)).toBeCloseTo(1, 5);
    for (let i = 0; i < r.length; i += 1) expect(Number.isFinite(at(r, i))).toBe(true);
    // Fully collinear at γ < 1 leaves the direction unchanged.
    expect(cosine(r, v)).toBeCloseTo(1, 5);
  });

  test("collinear seed at damping 1.0 falls back to unit q, never NaN", () => {
    const q = vec(1, 2, 3);
    const v = vec(1, 2, 3);
    const r = computeVectorResidual(q, v, 1);
    const qUnit = l2Normalize(q);
    for (let i = 0; i < r.length; i += 1) {
      expect(Number.isFinite(at(r, i))).toBe(true);
      expect(at(r, i)).toBeCloseTo(at(qUnit, i), 6);
    }
    expect(norm(r)).toBeCloseTo(1, 5);
  });

  test("scaled copies of the query are collinear too", () => {
    const q = vec(0.5, -1.5, 2);
    const v = vec(-2, 6, -8); // = -4 · q
    const r = computeVectorResidual(q, v, 1);
    expect(norm(r)).toBeCloseTo(1, 5);
    for (let i = 0; i < r.length; i += 1) expect(Number.isFinite(at(r, i))).toBe(true);
  });

  test("zero query or zero seed vector yields a zero residual", () => {
    const zeroQuery = computeVectorResidual(vec(0, 0), vec(1, 0));
    expect(at(zeroQuery, 0)).toBe(0);
    expect(at(zeroQuery, 1)).toBe(0);

    const zeroSeed = computeVectorResidual(vec(1, 1), vec(0, 0));
    // Nothing to cancel, so the unit query comes back.
    expect(norm(zeroSeed)).toBeCloseTo(1, 5);
  });

  test("non-finite components never produce NaN output", () => {
    const r = computeVectorResidual(vec(Number.NaN, 1), vec(1, 0));
    for (let i = 0; i < r.length; i += 1) expect(Number.isFinite(at(r, i))).toBe(true);

    const badSeed = computeVectorResidual(vec(1, 1), vec(Number.POSITIVE_INFINITY, 0));
    for (let i = 0; i < badSeed.length; i += 1) {
      expect(Number.isFinite(at(badSeed, i))).toBe(true);
    }
  });
});

describe("extractLexicalTokens", () => {
  test("lowercases, NFKC-normalizes and keeps content words in order", () => {
    expect(extractLexicalTokens("Kündigungsfrist und Vertrag")).toEqual([
      "kündigungsfrist",
      "vertrag",
    ]);
    // NFKC folds the decomposed umlaut onto the composed form.
    expect(extractLexicalTokens("Ku\u0308ndigung")).toEqual(["kündigung"]);
  });

  test("drops stopwords and single-character tokens", () => {
    expect(extractLexicalTokens("what is the a x retrieval gate")).toEqual([
      "retrieval",
      "gate",
    ]);
    // German function words go through the same shared list.
    expect(extractLexicalTokens("Was ist der Vertrag für die Verwaltung")).toEqual([
      "vertrag",
      "verwaltung",
    ]);
  });

  test("keeps digits and digit-letter runs", () => {
    expect(extractLexicalTokens("ISO 27001 rev2")).toEqual(["iso", "27001", "rev2"]);
  });

  test("strips punctuation and underscores instead of gluing tokens", () => {
    expect(extractLexicalTokens("alpha_beta, gamma-delta; epsilon_zeta")).toEqual([
      "alpha",
      "beta",
      "gamma",
      "delta",
      "epsilon",
      "zeta",
    ]);
  });

  test("deduplicates in first-occurrence order", () => {
    expect(extractLexicalTokens("vertrag Vertrag kündigung vertrag")).toEqual([
      "vertrag",
      "kündigung",
    ]);
  });

  test("returns an empty list for empty or signal-free text", () => {
    expect(extractLexicalTokens("")).toEqual([]);
    expect(extractLexicalTokens("the and of")).toEqual([]);
    expect(extractLexicalTokens("   \t\n")).toEqual([]);
  });
});

describe("computeLexicalResidual", () => {
  test("removes seed-covered tokens from the query", () => {
    const result = computeLexicalResidual(
      ["kündigung", "frist", "verwaltung"],
      new Set(["kündigung", "frist"]),
    );
    expect(result.usedFallback).toBe(false);
    expect(result.tokens).toEqual(["verwaltung"]);
  });

  test("case-folds both sides before subtracting", () => {
    const result = computeLexicalResidual(["Kündigung", "Frist"], new Set(["kündigung"]));
    expect(result.usedFallback).toBe(false);
    expect(result.tokens).toEqual(["frist"]);
  });

  test("falls back to the full token set when Q_rem is empty", () => {
    const query = ["kündigung", "frist", "verwaltung"];
    const result = computeLexicalResidual(query, new Set(query));
    expect(result.tokens).toEqual(query);
    expect(result.usedFallback).toBe(true);
  });

  test("falls back when the seed covers every term in another case", () => {
    const result = computeLexicalResidual(["Vertrag", "Frist"], new Set(["vertrag", "FRIST"]));
    expect(result.usedFallback).toBe(true);
    expect(result.tokens).toEqual(["vertrag", "frist"]);
  });

  test("no query tokens means no residual and no fallback", () => {
    const result = computeLexicalResidual([], new Set(["vertrag"]));
    expect(result.tokens).toEqual([]);
    expect(result.usedFallback).toBe(false);
  });

  test("an empty seed set keeps the whole query", () => {
    const result = computeLexicalResidual(["vertrag", "frist"], new Set());
    expect(result.tokens).toEqual(["vertrag", "frist"]);
    expect(result.usedFallback).toBe(false);
  });

  test("keeps the original query order and dedupes the query itself", () => {
    const result = computeLexicalResidual(
      ["frist", "vertrag", "frist", "zahlung"],
      new Set(["vertrag"]),
    );
    expect(result.tokens).toEqual(["frist", "zahlung"]);
  });
});

describe("residualGate", () => {
  test("empty seeds is an explicit fail-open no-op with the full tokens", () => {
    const out = residualGate({
      queryVector: vec(1, 0, 0),
      queryTokens: ["kündigung", "frist"],
      seeds: [],
    });
    expect(out.isNoOp).toBe(true);
    expect(out.seedResiduals).toEqual([]);
    expect(out.combinedVector).toBeUndefined();
    expect(out.residualTokens).toEqual(["kündigung", "frist"]);
    expect(out.usedFullTokensFallback).toBe(true);
    expect(out.visitedIds.size).toBe(0);
  });

  test("empty seeds always yields a fresh visited set", () => {
    const a = residualGate({ queryTokens: ["x"], seeds: [] });
    const b = residualGate({ queryTokens: ["x"], seeds: [] });
    expect(a.visitedIds).not.toBe(b.visitedIds);
  });

  test("computes one residual per dimensionally compatible seed", () => {
    const out = residualGate({
      queryVector: vec(1, 1, 0),
      queryTokens: ["kündigung", "frist"],
      seeds: [
        { id: "p1", vector: vec(1, 0, 0), tokens: ["kündigung"] },
        { id: "p2", vector: vec(0, 1, 0) },
      ],
    });
    expect(out.isNoOp).toBe(false);
    expect(out.seedResiduals.map((entry) => entry.seedId)).toEqual(["p1", "p2"]);
    for (const entry of out.seedResiduals) {
      expect(norm(entry.vector)).toBeCloseTo(1, 5);
    }
    const p1 = out.seedResiduals[0];
    expect(p1?.dotProduct).toBeCloseTo(1 / Math.SQRT2, 5);
    expect(out.combinedVector).toBeDefined();
    expect(norm(out.combinedVector ?? vec())).toBeCloseTo(1, 5);
  });

  test("skips seeds whose vector dimension differs from the query", () => {
    const out = residualGate({
      queryVector: vec(1, 0),
      queryTokens: ["vertrag"],
      seeds: [
        { id: "ok", vector: vec(1, 0) },
        { id: "wrong-dim", vector: vec(1, 0, 0) },
        { id: "no-vector" },
      ],
    });
    expect(out.seedResiduals.map((entry) => entry.seedId)).toEqual(["ok"]);
  });

  test("caps seeds at maxSeeds in ranking order", () => {
    const seeds = ["s1", "s2", "s3", "s4"].map((id) => ({ id, vector: vec(1, 0) }));
    const out = residualGate({
      queryVector: vec(1, 0),
      queryTokens: ["vertrag"],
      seeds,
      maxSeeds: 2,
    });
    expect(out.seedResiduals.map((entry) => entry.seedId)).toEqual(["s1", "s2"]);
  });

  test("defaults the cap to RESIDUAL_MAX_SEEDS", () => {
    const seeds = Array.from({ length: RESIDUAL_MAX_SEEDS + 3 }, (_, index) => ({
      id: `s${index}`,
      vector: vec(1, 0),
    }));
    const out = residualGate({ queryVector: vec(1, 0), queryTokens: ["vertrag"], seeds });
    expect(out.seedResiduals.length).toBe(RESIDUAL_MAX_SEEDS);
  });

  test("passes damping through to the residual", () => {
    const seed = { id: "s1", vector: vec(1, 0) };
    const soft = residualGate({
      queryVector: vec(1, 1),
      queryTokens: ["vertrag"],
      seeds: [seed],
      damping: 0.1,
    });
    const hard = residualGate({
      queryVector: vec(1, 1),
      queryTokens: ["vertrag"],
      seeds: [seed],
      damping: 0.9,
    });
    const softX = at(soft.seedResiduals[0]?.vector ?? vec(), 0);
    const hardX = at(hard.seedResiduals[0]?.vector ?? vec(), 0);
    expect(hardX).toBeLessThan(softX);
  });

  test("builds the lexical residual from seed tokens and seed text", () => {
    const out = residualGate({
      queryTokens: ["kündigung", "frist", "verwaltung"],
      seeds: [
        { id: "p1", text: "Die Kündigung und die Frist", tokens: ["vertrag"] },
        { id: "p2", text: "Verwaltung" },
      ],
    });
    // Every query term was covered by the seed set → full-token fallback.
    expect(out.usedFullTokensFallback).toBe(true);
    expect(out.residualTokens).toEqual(["kündigung", "frist", "verwaltung"]);

    const partial = residualGate({
      queryTokens: ["kündigung", "frist", "verwaltung"],
      seeds: [{ id: "p1", text: "Die Kündigung und die Frist" }],
    });
    expect(partial.usedFullTokensFallback).toBe(false);
    expect(partial.residualTokens).toEqual(["verwaltung"]);
  });

  test("lexical-only pass is not a no-op when a residual token remains", () => {
    const out = residualGate({
      queryTokens: ["kündigung", "verwaltung"],
      seeds: [{ id: "p1", tokens: ["kündigung"] }],
    });
    expect(out.seedResiduals).toEqual([]);
    expect(out.combinedVector).toBeUndefined();
    expect(out.isNoOp).toBe(false);
    expect(out.residualTokens).toEqual(["verwaltung"]);
  });

  test("visited ids are passed through when given and empty otherwise", () => {
    const visited = new Set(["p1", "p2"]);
    const out = residualGate({ queryTokens: ["vertrag"], seeds: [{ id: "p1" }], visitedIds: visited });
    expect(out.visitedIds).toBe(visited);

    const fallback = residualGate({ queryTokens: ["vertrag"], seeds: [{ id: "p1" }] });
    expect(fallback.visitedIds.size).toBe(0);
  });

  test("is deterministic across repeated calls", () => {
    const build = () =>
      residualGate({
        queryVector: vec(0.3, 0.7, -0.2),
        queryTokens: ["kündigung", "frist", "verwaltung"],
        seeds: [
          { id: "p1", vector: vec(1, 0, 0), text: "Kündigung" },
          { id: "p2", vector: vec(0, 1, 0), text: "Frist" },
        ],
      });
    const first = build();
    const second = build();
    expect(first.seedResiduals.map((entry) => entry.seedId)).toEqual(
      second.seedResiduals.map((entry) => entry.seedId),
    );
    const firstCombined = first.combinedVector ?? vec();
    const secondCombined = second.combinedVector ?? vec();
    expect(firstCombined.length).toBe(secondCombined.length);
    for (let i = 0; i < firstCombined.length; i += 1) {
      expect(at(firstCombined, i)).toBe(at(secondCombined, i));
    }
    expect(first.residualTokens).toEqual(second.residualTokens);
    expect(first.visitedIds.size).toBe(0);
  });
});

describe("fuseResidualRankings", () => {
  test("fuses multiple per-seed lists with RRF and sorts by score desc", () => {
    const fused = fuseResidualRankings([
      [
        { id: "a", score: 0.9 },
        { id: "b", score: 0.8 },
      ],
      [{ id: "b", score: 0.7 }],
    ]);
    // b appears twice, so it must outrank a.
    expect(ids(fused)).toEqual(["b", "a"]);
    expect(fused[0]?.score).toBeCloseTo(1 / 32 + 1 / 31, 9);
    expect(fused[1]?.score).toBeCloseTo(1 / 31, 9);
  });

  test("uses the default rrfK of 30", () => {
    const fused = fuseResidualRankings([[{ id: "a", score: 1 }]]);
    expect(fused[0]?.score).toBeCloseTo(1 / 31, 9);
  });

  test("honours a custom rrfK", () => {
    const fused = fuseResidualRankings([[{ id: "a", score: 1 }]], { rrfK: 9 });
    expect(fused[0]?.score).toBeCloseTo(1 / 10, 9);
  });

  test("excludes visited ids entirely", () => {
    const fused = fuseResidualRankings(
      [
        [
          { id: "seen", score: 10 },
          { id: "fresh", score: 1 },
        ],
        [{ id: "seen", score: 10 }],
      ],
      { visitedIds: new Set(["seen"]) },
    );
    expect(ids(fused)).toEqual(["fresh"]);
  });

  test("enforces topK and defaults to RESIDUAL_DEFAULT_TOP_K", () => {
    const list: ResidualHit[] = Array.from({ length: 12 }, (_, index) => ({
      id: `d${String(index).padStart(2, "0")}`,
      score: 1,
    }));
    expect(fuseResidualRankings([list]).length).toBe(RESIDUAL_DEFAULT_TOP_K);
    expect(fuseResidualRankings([list], { topK: 3 }).length).toBe(3);
    expect(fuseResidualRankings([list], { topK: 0 })).toEqual([]);
  });

  test("breaks exact ties deterministically by id ascending", () => {
    const fused = fuseResidualRankings([
      [{ id: "zulu", score: 1 }],
      [{ id: "alpha", score: 1 }],
      [{ id: "mike", score: 1 }],
    ]);
    expect(ids(fused)).toEqual(["alpha", "mike", "zulu"]);
  });

  test("counts a duplicate within one list only once", () => {
    const fused = fuseResidualRankings([
      [
        { id: "a", score: 1 },
        { id: "a", score: 0.5 },
      ],
    ]);
    expect(ids(fused)).toEqual(["a"]);
    expect(fused[0]?.score).toBeCloseTo(1 / 31, 9);
  });

  test("skips malformed hits without throwing", () => {
    const fused = fuseResidualRankings([
      [
        { id: "", score: 1 },
        { id: "ok", score: 1 },
      ],
    ]);
    expect(ids(fused)).toEqual(["ok"]);
  });

  test("returns an empty ranking for empty or fully-visited input", () => {
    expect(fuseResidualRankings([])).toEqual([]);
    expect(fuseResidualRankings([[], []])).toEqual([]);
    expect(
      fuseResidualRankings([[{ id: "p1", score: 1 }]], { visitedIds: new Set(["p1"]) }),
    ).toEqual([]);
  });
});
