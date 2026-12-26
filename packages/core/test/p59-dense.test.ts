/**
 * Wave 59 — document-window scoring, cross-lingual balance protection and
 * calibrated dense/lexical/graph fusion (Spec 24 §§2, 6).
 *
 * The controls pin the two verified weaknesses the helpers target:
 *
 * - a strong neural cross-lingual dense hit survives a noisy lexical/PPR
 *   distractor while a monolingual exact lexical hit still beats a dense
 *   near-miss;
 * - multiple passage hits in a multi-paragraph document map to one ranked
 *   source with a parent-window boost and no double counting;
 * - cross-embedder comparison is refused (OB-13) and a missing neural embedder
 *   degrades cleanly to the zero-key hash fallback;
 * - every tie break is deterministic.
 */

import { describe, expect, test } from "bun:test";

import {
  aggregateDocumentWindowScores,
  assertCompatibleEmbedderStamp,
  CROSS_LINGUAL_NEURAL_ARM_WEIGHTS,
  detectDominantScript,
  EmbedderStampError,
  fuseCalibratedArms,
  HASH_ARM_WEIGHTS,
  isCrossScriptPair,
  measureLexicalOverlap,
  NEURAL_ARM_WEIGHTS,
  scorePassageWithDocumentWindow,
  ZERO_KEY_EMBEDDER_DIM,
  ZERO_KEY_EMBEDDER_ID,
  type CalibratedArmCandidate,
  type EmbedderStamp,
} from "../src/p59-dense-fusion.ts";

const NEURAL_STAMP: EmbedderStamp = { embedderId: "onnx:bge-m3@1024", dim: 1024 };
const HASH_STAMP: EmbedderStamp = {
  embedderId: ZERO_KEY_EMBEDDER_ID,
  dim: ZERO_KEY_EMBEDDER_DIM,
};

type TextCandidate = CalibratedArmCandidate & { content: string };

// ---------------------------------------------------------------------------
// Parent-document window scoring
// ---------------------------------------------------------------------------

describe("scorePassageWithDocumentWindow", () => {
  test("follows max(passage, window) blended with docBest by docPriorWeight", () => {
    const scored = scorePassageWithDocumentWindow({
      passageId: "p1",
      documentId: "doc-1",
      passageScore: 0.4,
      windowScores: [0.5, 0.65],
      docBest: 0.9,
      docPriorWeight: 0.2,
    });
    expect(scored.exactScore).toBeCloseTo(0.4, 10);
    expect(scored.windowScore).toBeCloseTo(0.65, 10);
    expect(scored.docBest).toBeCloseTo(0.9, 10);
    expect(scored.score).toBeCloseTo(0.65 * 0.8 + 0.9 * 0.2, 10);

    const noPrior = scorePassageWithDocumentWindow({
      passageScore: 0.4,
      windowScore: 0.65,
      documentBest: 0.9,
      docPriorWeight: 0,
    });
    expect(noPrior.score).toBeCloseTo(0.65, 10);

    const fullPrior = scorePassageWithDocumentWindow({
      passageScore: 0.4,
      windowScores: [0.65],
      docBest: 0.9,
      docPriorWeight: 1,
    });
    expect(fullPrior.score).toBeCloseTo(0.9, 10);

    const sanitized = scorePassageWithDocumentWindow({
      passageScore: Number.NaN,
      windowScores: [-1, Number.POSITIVE_INFINITY],
      docBest: 0.3,
    });
    expect(sanitized.exactScore).toBe(0);
    expect(sanitized.windowScore).toBe(0);
    expect(sanitized.docBest).toBeCloseTo(0.3, 10);
    expect(sanitized.score).toBeCloseTo(0.3 * 0.2, 10);
  });

  test("multi-paragraph document windows boost siblings and apply document prior", () => {
    const result = aggregateDocumentWindowScores(
      [
        { id: "a1", documentId: "doc-a", windowId: "para-1", score: 0.4 },
        { id: "a2", documentId: "doc-a", windowId: "para-1", score: 0.7 },
        { id: "a3", documentId: "doc-a", windowId: "para-2", score: 0.45 },
        { id: "b1", documentId: "doc-b", windowId: "para-1", score: 0.62 },
      ],
      { docPriorWeight: 0.2 },
    );
    const byId = new Map(result.passages.map((entry) => [entry.id, entry]));

    // a1 is lifted from 0.40 to 0.70 by its para-1 sibling a2.
    expect(byId.get("a1")?.windowScore).toBeCloseTo(0.7, 10);
    expect(byId.get("a1")?.score).toBeCloseTo(0.7, 10);
    // a3 sits alone in para-2, so only the 0.70 document best lifts it.
    expect(byId.get("a3")?.windowScore).toBeCloseTo(0.45, 10);
    expect(byId.get("a3")?.score).toBeCloseTo(0.45 * 0.8 + 0.7 * 0.2, 10);
    expect(byId.get("b1")?.score).toBeCloseTo(0.62, 10);

    expect(result.documents.map((source) => source.documentId)).toEqual(["doc-a", "doc-b"]);
    expect(result.documents[0]?.score).toBeCloseTo(0.7, 10);
    // a1 and a2 tie at 0.70; the higher exact score (a2) represents the doc.
    expect(result.documents[0]?.bestPassageId).toBe("a2");
    expect(result.collapsedPassages).toBe(2);
  });

  test("multiple passage hits map to one ranked source without double counting", () => {
    const passages = [
      { id: "a1", documentId: "doc-a", score: 0.95 },
      { id: "a2", documentId: "doc-a", score: 0.6 },
      { id: "a3", documentId: "doc-a", score: 0.58 },
      { id: "a4", documentId: "doc-a", score: 0.55 },
      { id: "b1", documentId: "doc-b", score: 0.82 },
      { id: "c1", documentId: "doc-c", score: 0.78 },
    ];
    const result = aggregateDocumentWindowScores(passages);
    expect(result.documents.map((source) => source.documentId)).toEqual([
      "doc-a",
      "doc-b",
      "doc-c",
    ]);
    const docA = result.documents[0];
    expect(docA?.passageHits).toBe(4);
    expect(docA?.passageIds).toEqual(["a1"]);
    expect(docA?.score).toBeCloseTo(0.95, 10);
    expect(docA?.score ?? 0).toBeLessThan(0.95 * 4);
    expect(result.collapsedPassages).toBe(3);

    const withMoreNoise = aggregateDocumentWindowScores([
      ...passages,
      { id: "a5", documentId: "doc-a", score: 0.5 },
      { id: "a6", documentId: "doc-a", score: 0.49 },
    ]);
    expect(withMoreNoise.documents.map((source) => source.documentId)).toEqual([
      "doc-a",
      "doc-b",
      "doc-c",
    ]);
    expect(withMoreNoise.documents[0]?.score).toBeCloseTo(0.95, 10);
    expect(withMoreNoise.documents[0]?.passageHits).toBe(6);

    const capped = aggregateDocumentWindowScores(passages, {
      maxPassagesPerDocument: 2,
      maxDocuments: 2,
    });
    expect(capped.documents.map((source) => source.documentId)).toEqual(["doc-a", "doc-b"]);
    expect(capped.documents[0]?.passageIds).toEqual(["a1", "a2"]);
  });
});

// ---------------------------------------------------------------------------
// General retrieval signal helpers
// ---------------------------------------------------------------------------

describe("general retrieval signals", () => {
  test("lexical overlap and cross-script helpers are language-general", () => {
    expect(
      measureLexicalOverlap("lactose enzyme", ["the lactose enzyme hydrolyzes lactose"]),
    ).toBeCloseTo(1, 10);
    expect(
      measureLexicalOverlap("Küstenriffe überleben", ["Coral reefs survive bleaching"]),
    ).toBe(0);
    expect(detectDominantScript("Коралловые рифы")).toBe("cyrillic");
    expect(isCrossScriptPair("Коралловые рифы", "Coral reefs")).toBe(true);
    expect(isCrossScriptPair("Küstenriffe", "Coral reefs")).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Cross-lingual & profile-aware fusion
// ---------------------------------------------------------------------------

describe("fuseCalibratedArms — cross-lingual balance protection", () => {
  test("strong neural dense hit survives a noisy PPR/lexical distractor", () => {
    const candidates: TextCandidate[] = [
      {
        id: "gold-en",
        content: "Coral reefs with heat-tolerant symbionts recover after bleaching.",
        denseScore: 0.83,
        lexicalScore: 0,
        pprScore: 0.05,
      },
      {
        id: "distractor-en",
        content: "Coral reef tourism supports coastal income and hotels.",
        denseScore: 0.36,
        lexicalScore: 1,
        pprScore: 1,
      },
    ];
    const result = fuseCalibratedArms<TextCandidate>({
      embedder: NEURAL_STAMP,
      query: "Welche Küstenriffe überleben warme Ozeane?",
      contentOf: (candidate) => candidate.content,
      candidates,
      graphSeedConfidence: 0.15,
    });

    expect(result.profile.embedderClass).toBe("neural");
    expect(result.profile.zeroKeyFallback).toBe(false);
    expect(result.profile.lexicalOverlap).toBeCloseTo(0, 10);
    expect(result.profile.crossLingualProtection).toBe(true);
    expect(result.profile.weights.dense).toBeGreaterThan(NEURAL_ARM_WEIGHTS.dense);
    expect(result.profile.weights.dense).toBeGreaterThan(0.85);
    expect(result.profile.weights.lexical).toBeLessThanOrEqual(
      CROSS_LINGUAL_NEURAL_ARM_WEIGHTS.lexical + 0.01,
    );
    expect(result.ranked.map((row) => row.id)).toEqual(["gold-en", "distractor-en"]);
    expect(result.ranked[0]?.score ?? 0).toBeGreaterThan(result.ranked[1]?.score ?? 1);
  });

  test("cross-script signal protects strong neural dense hits", () => {
    const candidates: TextCandidate[] = [
      {
        id: "gold",
        content: "Coral reefs tolerate ocean warming through symbiotic algae.",
        denseScore: 0.78,
        lexicalScore: 0,
        pprScore: 0.1,
      },
      {
        id: "distractor",
        content: "Coral reef tourism supports coastal income.",
        denseScore: 0.35,
        lexicalScore: 1,
        pprScore: 1,
      },
    ];
    const result = fuseCalibratedArms<TextCandidate>({
      embedder: NEURAL_STAMP,
      query: "Какие коралловые рифы устойчивы к нагреванию?",
      contentOf: (candidate) => candidate.content,
      candidates,
      graphSeedConfidence: 0.2,
    });
    expect(result.profile.crossScript).toBe(true);
    expect(result.profile.crossLingualProtection).toBe(true);
    expect(result.ranked[0]?.id).toBe("gold");

    // A cross-script query may still share a few proper nouns (0.30 overlap)
    // and remain protected; a same-script query at 0.30 is not sparse.
    const sharedAnchor = fuseCalibratedArms({
      embedder: NEURAL_STAMP,
      lexicalOverlap: 0.3,
      crossScript: true,
      graphSeedConfidence: 0.2,
      candidates: [
        { id: "gold", denseScore: 0.78, lexicalScore: 0.2, pprScore: 0.1 },
        { id: "distractor", denseScore: 0.35, lexicalScore: 1, pprScore: 1 },
      ],
    });
    expect(sharedAnchor.profile.crossLingualProtection).toBe(true);
    expect(sharedAnchor.ranked[0]?.id).toBe("gold");
  });

  test("monolingual hard-negative: dense near-miss does not override exact lexical hit", () => {
    const candidates: TextCandidate[] = [
      {
        id: "exact-lexical",
        content: "Lactase enzyme hydrolyzes lactose in the duodenum.",
        denseScore: 0.55,
        lexicalScore: 1,
        pprScore: 0.1,
      },
      {
        id: "dense-near-miss",
        content: "Maltase enzyme hydrolyzes maltose in the small intestine.",
        denseScore: 0.95,
        lexicalScore: 0,
        pprScore: 0,
      },
    ];
    const result = fuseCalibratedArms<TextCandidate>({
      embedder: NEURAL_STAMP,
      query: "Which enzyme hydrolyzes lactose in the duodenum?",
      contentOf: (candidate) => candidate.content,
      candidates,
      graphSeedConfidence: 0.2,
    });
    expect(result.profile.crossLingualProtection).toBe(false);
    expect(result.profile.lexicalOverlap).toBeGreaterThan(0.5);
    expect(result.ranked.map((row) => row.id)).toEqual([
      "exact-lexical",
      "dense-near-miss",
    ]);
    expect(result.profile.weights.lexical).toBeGreaterThan(0.3);
  });

  test("graph seed confidence scales graph weight without breaking dense dominance", () => {
    const base = {
      embedder: NEURAL_STAMP,
      lexicalOverlap: 0,
      candidates: [{ id: "a", denseScore: 0.8, pprScore: 0.5 }],
    };
    const low = fuseCalibratedArms({ ...base, graphSeedConfidence: 0.1 });
    const high = fuseCalibratedArms({ ...base, graphSeedConfidence: 0.9 });
    expect(low.profile.crossLingualProtection).toBe(true);
    expect(high.profile.crossLingualProtection).toBe(true);
    expect(high.profile.weights.graph).toBeGreaterThan(low.profile.weights.graph);
    expect(high.profile.weights.dense).toBeGreaterThan(0.8);
    expect(low.profile.weights.dense).toBeGreaterThan(high.profile.weights.dense);
  });
});

// ---------------------------------------------------------------------------
// Embedder stamp enforcement (OB-13) and zero-key fallback
// ---------------------------------------------------------------------------

describe("assertCompatibleEmbedderStamp — OB-13", () => {
  test("refuses cross-embedder and cross-dimension comparisons", () => {
    const same = assertCompatibleEmbedderStamp(NEURAL_STAMP, {
      embedderId: "onnx:bge-m3@1024",
      dim: 1024,
    });
    expect(same).toMatchObject({
      embedderId: "onnx:bge-m3@1024",
      dim: 1024,
      class: "neural",
      calibrated: true,
      zeroKeyFallback: false,
    });

    let mismatch: unknown;
    try {
      assertCompatibleEmbedderStamp(NEURAL_STAMP, HASH_STAMP);
    } catch (error) {
      mismatch = error;
    }
    expect(mismatch).toBeInstanceOf(EmbedderStampError);
    expect((mismatch as EmbedderStampError).code).toBe("embedder_mismatch");

    let dimMismatch: unknown;
    try {
      assertCompatibleEmbedderStamp(NEURAL_STAMP, {
        embedderId: NEURAL_STAMP.embedderId,
        dim: 768,
      });
    } catch (error) {
      dimMismatch = error;
    }
    expect(dimMismatch).toBeInstanceOf(EmbedderStampError);
    expect((dimMismatch as EmbedderStampError).code).toBe("dim_mismatch");

    // The fusion entry point refuses a mismatched stored-vector stamp too.
    expect(() =>
      fuseCalibratedArms({
        embedder: NEURAL_STAMP,
        vectorStamp: HASH_STAMP,
        candidates: [{ id: "x", denseScore: 0.8 }],
      }),
    ).toThrow(EmbedderStampError);
  });

  test("degrades cleanly to zero-key hash fallback when no neural embedder is configured", () => {
    const fallback = assertCompatibleEmbedderStamp(undefined);
    expect(fallback).toMatchObject({
      embedderId: ZERO_KEY_EMBEDDER_ID,
      dim: ZERO_KEY_EMBEDDER_DIM,
      class: "hash",
      calibrated: false,
      zeroKeyFallback: true,
    });
    expect(assertCompatibleEmbedderStamp(null, NEURAL_STAMP)).toEqual(fallback);
    expect(assertCompatibleEmbedderStamp(HASH_STAMP)).toMatchObject({
      class: "hash",
      zeroKeyFallback: true,
    });

    const result = fuseCalibratedArms({
      candidates: [
        { id: "lexical-hit", denseScore: 0.2, lexicalScore: 0.9 },
        { id: "hash-near-miss", denseScore: 0.95, lexicalScore: 0 },
      ],
    });
    expect(result.profile.zeroKeyFallback).toBe(true);
    expect(result.profile.embedderClass).toBe("hash");
    expect(result.profile.weights.dense).toBeCloseTo(HASH_ARM_WEIGHTS.dense, 12);
    expect(result.profile.weights.lexical).toBeCloseTo(HASH_ARM_WEIGHTS.lexical, 12);
    expect(result.profile.weights.graph).toBeCloseTo(HASH_ARM_WEIGHTS.graph, 12);
    expect(result.profile.weights.lexical).toBeGreaterThan(result.profile.weights.dense);
    expect(result.profile.crossLingualProtection).toBe(false);
    expect(result.ranked[0]?.id).toBe("lexical-hit");
  });

  test("invalid stamps fail closed with a typed error", () => {
    expect(() =>
      assertCompatibleEmbedderStamp({ embedderId: "", dim: 128 }),
    ).toThrow(EmbedderStampError);
    expect(() =>
      assertCompatibleEmbedderStamp({ embedderId: "onnx:test@8", dim: 0 }),
    ).toThrow(EmbedderStampError);
  });
});

// ---------------------------------------------------------------------------
// Deterministic tie-breaking
// ---------------------------------------------------------------------------

describe("deterministic tie-breaking", () => {
  test("fusion ties break by id and duplicate ids merge by per-arm max", () => {
    const inputA: CalibratedArmCandidate[] = [
      { id: "b", denseScore: 0.7, lexicalScore: 0.2 },
      { id: "a", denseScore: 0.7, lexicalScore: 0.2 },
    ];
    const forward = fuseCalibratedArms({ candidates: inputA, embedder: undefined });
    const reversed = fuseCalibratedArms({
      candidates: [...inputA].reverse(),
      embedder: undefined,
    });
    expect(forward.ranked.map((row) => row.id)).toEqual(["a", "b"]);
    expect(reversed.ranked.map((row) => row.id)).toEqual(["a", "b"]);
    expect(forward.ranked).toEqual(reversed.ranked);
    expect(forward.ranked.map((row) => row.rank)).toEqual([0, 1]);
    expect(forward.ranked[0]?.score).toBeCloseTo(forward.ranked[1]?.score ?? 0, 12);

    const merged = fuseCalibratedArms({
      embedder: { embedderId: "onnx:test@8", dim: 8 },
      graphSeedConfidence: 0.5,
      candidates: [
        { id: "dup", denseScore: 0.8 },
        { id: "dup", lexicalScore: 0.9 },
      ],
    });
    expect(merged.ranked).toHaveLength(1);
    expect(merged.ranked[0]?.denseScore).toBeCloseTo(0.8, 12);
    expect(merged.ranked[0]?.lexicalScore).toBeCloseTo(0.9, 12);
    expect(merged.ranked[0]?.score).toBeCloseTo(
      merged.profile.weights.dense * 0.8 + merged.profile.weights.lexical * 0.9,
      12,
    );
  });

  test("document aggregation ties break by document id then passage id", () => {
    const result = aggregateDocumentWindowScores([
      { id: "p2", documentId: "doc-b", score: 0.5 },
      { id: "p1", documentId: "doc-a", score: 0.5 },
    ]);
    expect(result.documents.map((source) => source.documentId)).toEqual(["doc-a", "doc-b"]);

    const sameDocTie = aggregateDocumentWindowScores(
      [
        { id: "z", documentId: "doc-x", score: 0.5 },
        { id: "a", documentId: "doc-x", score: 0.5 },
      ],
      { maxPassagesPerDocument: 2 },
    );
    expect(sameDocTie.documents[0]?.bestPassageId).toBe("a");
    expect(sameDocTie.documents[0]?.passageIds).toEqual(["a", "z"]);
  });
});
