/**
 * Adaptive retrieval routing and calibrated lexical/neural fusion tests.
 *
 * Pure seams: no engine, database, model, network or environment input.
 */

import { describe, expect, test } from "bun:test";

import {
  DENSE_MIN_BUDGET_MS,
  FLAT_LEXICAL_MARGIN_THRESHOLD,
  LOW_LEXICAL_COVERAGE_THRESHOLD,
  NEURAL_RERANK_MIN_BUDGET_MS,
  decideAdaptiveRetrievalTier,
  detectExactIdentifier,
  detectScripts,
  fuseLexicalAndNeuralCalibrated,
  type AdaptiveRetrievalDecision,
  type LexicalNeuralCandidate,
} from "../src/p66-adaptive-router.ts";

const SAME_SCRIPT = { queryScripts: ["latin"], corpusScripts: ["latin"] } as const;

function decide(
  overrides: Partial<Parameters<typeof decideAdaptiveRetrievalTier>[0]> = {},
): AdaptiveRetrievalDecision {
  return decideAdaptiveRetrievalTier({
    query: "Which storage format preserves readable files across migrations?",
    lexicalTopScores: [0.9, 0.45, 0.3],
    lexicalCoverage: 0.8,
    ...SAME_SCRIPT,
    hasDenseEmbedder: true,
    hasNeuralReranker: true,
    budgetMs: 1_000,
    ...overrides,
  });
}

describe("p66-adaptive-router — signal helpers", () => {
  test("detects Unicode scripts without guessing from letterless text", () => {
    expect(detectScripts("Hello world")).toEqual(["latin"]);
    expect(detectScripts("Привет мир")).toEqual(["cyrillic"]);
    expect(detectScripts("Hello Привет 漢字")).toEqual(["cyrillic", "han", "latin"]);
    expect(detectScripts("漢字かなカナ")).toEqual(["han", "hiragana", "katakana"]);
    expect(detectScripts("2024-11-03 42 %")).toEqual([]);
    expect(detectScripts("")).toEqual([]);
  });

  test("detectExactIdentifier recognizes codes, symbols, dates, versions and paths", () => {
    for (const query of [
      "CG-01",
      "node-3",
      "2024-11-03",
      "2026-12-25",
      "v2.4.1",
      "foo_bar_baz",
      "camelCaseSymbol",
      "deadbeef1234",
      "GET /api/users/42",
      "run()",
      "PGE2",
      "NASA",
      "Node3",
    ]) {
      expect(detectExactIdentifier(query)).toBe(true);
    }
    for (const query of [
      "Which techniques keep files readable over decades?",
      "summarize the main themes across all documents",
      "Wie heißt die Hauptstadt des Landes?",
      "why did the yield recover",
      "",
    ]) {
      expect(detectExactIdentifier(query)).toBe(false);
    }
  });
});

describe("p66-adaptive-router — lexical+graph fast path", () => {
  test("keeps exact-identifier and date queries on the zero-key CPU fast path", () => {
    const decision = decide({
      query: "What is error CG-01 from release v2.4.1 on 2024-11-03?",
      lexicalCoverage: 0.92,
      lexicalTopScores: [0.94, 0.42, 0.31],
    });

    expect(decision.tier).toBe("lexical_graph");
    expect(decision.fastPath).toBe(true);
    expect(decision.useDense).toBe(false);
    expect(decision.useNeuralReranker).toBe(false);
    expect(decision.reasonCodes).toEqual(["lexical_confident"]);
    expect(decision.diagnostics.exactIdentifier).toBe(true);
    expect(decision.diagnostics.lexicalCoverage).toBe(0.92);
    expect(decision.recommendedAlpha).toBe(0.45);
  });

  test("keeps same-script multi-hop and synthesis queries fast when lexical evidence is sharp", () => {
    const multiHop = decide({
      query: "Why did yield recover at Fab 7, and which measurement step exposed the drift?",
      lexicalCoverage: 0.78,
      lexicalTopScores: [0.9, 0.51, 0.34],
    });
    const synthesis = decide({
      query: "Summarize the main themes across all releases of the service",
      lexicalCoverage: 0.72,
      lexicalTopScores: [0.85, 0.4, 0.2],
    });

    for (const decision of [multiHop, synthesis]) {
      expect(decision.tier).toBe("lexical_graph");
      expect(decision.fastPath).toBe(true);
      expect(decision.reasonCodes).toEqual(["lexical_confident"]);
    }
  });

  test("coverage exactly at the threshold is not low grounding", () => {
    const decision = decide({
      lexicalCoverage: LOW_LEXICAL_COVERAGE_THRESHOLD,
      lexicalTopScores: [0.9, 0.5, 0.3],
    });
    expect(decision.reasonCodes).toEqual(["lexical_confident"]);
    expect(decision.fastPath).toBe(true);
  });

  test("a single confident lexical hit is not treated as a flat window", () => {
    const decision = decide({
      lexicalCoverage: 0.9,
      lexicalTopScores: [0.88],
    });
    expect(decision.reasonCodes).toEqual(["lexical_confident"]);
    expect(decision.diagnostics.lexicalTop3Margin).toBe(1);
  });
});

describe("p66-adaptive-router — uncertainty signals activate upgrades", () => {
  test("cross-script mismatch activates dense and neural rerank with named reason", () => {
    const decision = decide({
      query: "Which document describes the retention schedule?",
      queryScripts: ["latin"],
      corpusScripts: ["cyrillic"],
    });

    expect(decision.tier).toBe("dense_neural_rerank");
    expect(decision.fastPath).toBe(false);
    expect(decision.useDense).toBe(true);
    expect(decision.useNeuralReranker).toBe(true);
    expect(decision.reasonCodes).toEqual(["cross_script_detected"]);
    expect(decision.diagnostics.crossScript).toBe(true);
    expect(decision.recommendedAlpha).toBeGreaterThan(0.5);
  });

  test("derives query scripts from text and detects cross-language script tags", () => {
    const derivedScript = decide({
      query: "Какие документы описывают политику хранения?",
      queryScripts: undefined,
      corpusScripts: ["latin"],
    });
    expect(derivedScript.reasonCodes).toContain("cross_script_detected");
    expect(derivedScript.useDense).toBe(true);

    const sameScriptDifferentLanguage = decide({
      queryScripts: ["latin:de"],
      corpusScripts: ["latin:en"],
      query: "Welche Technik erhält Dateien über Jahrzehnte lesbar?",
    });
    expect(sameScriptDifferentLanguage.reasonCodes).toContain("cross_script_detected");
    expect(sameScriptDifferentLanguage.useDense).toBe(true);

    const languageOverlap = decide({
      queryScripts: ["latin:de"],
      corpusScripts: ["latin:en", "latin:de"],
      query: "Welche Technik erhält Dateien über Jahrzehnte lesbar?",
    });
    expect(languageOverlap.reasonCodes).toEqual(["lexical_confident"]);
  });

  test("mixed-script overlap and missing corpus scripts do not create false cross-script alarms", () => {
    const mixed = decide({
      queryScripts: ["han", "hiragana", "katakana"],
      corpusScripts: ["han", "latin"],
      query: "保存形式を説明してください",
    });
    expect(mixed.reasonCodes).toEqual(["lexical_confident"]);
    expect(mixed.diagnostics.crossScript).toBe(false);

    const unknownCorpus = decide({
      queryScripts: ["cyrillic"],
      corpusScripts: undefined,
      query: "Какие документы?",
    });
    expect(unknownCorpus.diagnostics.crossScript).toBe(false);
    expect(unknownCorpus.reasonCodes).toEqual(["lexical_confident"]);
  });

  test("low lexical grounding activates dense retrieval even with a sharp top score", () => {
    const decision = decide({
      query: "Which techniques keep files readable over decades?",
      lexicalCoverage: 0.2,
      lexicalTopScores: [0.85, 0.3, 0.2],
    });

    expect(decision.tier).toBe("dense_neural_rerank");
    expect(decision.useDense).toBe(true);
    expect(decision.useNeuralReranker).toBe(true);
    expect(decision.reasonCodes).toEqual(["low_lexical_grounding"]);
    expect(decision.diagnostics.lexicalTop3Margin).toBeCloseTo((0.85 - 0.2) / 0.85, 10);
    expect(decision.recommendedAlpha).toBeCloseTo(0.6, 10);
  });

  test("coverage just below threshold and invalid coverage both fire low grounding", () => {
    const below = decide({
      lexicalCoverage: LOW_LEXICAL_COVERAGE_THRESHOLD - 0.001,
      lexicalTopScores: [0.9, 0.4, 0.2],
    });
    expect(below.reasonCodes).toContain("low_lexical_grounding");

    const nan = decide({ lexicalCoverage: Number.NaN });
    expect(nan.reasonCodes).toContain("low_lexical_grounding");
    expect(nan.diagnostics.lexicalCoverage).toBe(0);

    const overOne = decide({ lexicalCoverage: 5 });
    expect(overOne.diagnostics.lexicalCoverage).toBe(1);
    expect(overOne.reasonCodes).not.toContain("low_lexical_grounding");
  });

  test("semantic paraphrase cues activate upgrades even when coverage and margin are high", () => {
    const explicit = decide({
      query: "In other words, which retention technique is equivalent?",
      lexicalCoverage: 0.9,
      lexicalTopScores: [0.9, 0.4, 0.3],
    });
    expect(explicit.reasonCodes).toEqual(["semantic_paraphrase_cue"]);
    expect(explicit.useDense).toBe(true);
    expect(explicit.useNeuralReranker).toBe(true);
    expect(explicit.diagnostics.paraphraseCue).toBe(true);
    expect(explicit.recommendedAlpha).toBeCloseTo(0.65, 10);

    const german = decide({
      query: "Bitte formuliere die Frage sinngemäß um",
      lexicalCoverage: 0.8,
      lexicalTopScores: [0.9, 0.4, 0.2],
    });
    expect(german.reasonCodes).toEqual(["semantic_paraphrase_cue"]);
    expect(german.useDense).toBe(true);
  });

  test("flat/ambiguous top-3 lexical margin activates upgrades", () => {
    const flat = decide({
      lexicalCoverage: 0.85,
      lexicalTopScores: [0.72, 0.71, 0.7],
    });
    expect(flat.tier).toBe("dense_neural_rerank");
    expect(flat.reasonCodes).toEqual(["flat_lexical_margin"]);
    expect(flat.diagnostics.lexicalTop3Margin).toBeLessThan(FLAT_LEXICAL_MARGIN_THRESHOLD);

    const twoWayFlat = decide({
      lexicalCoverage: 0.85,
      lexicalTopScores: [0.8, 0.78],
    });
    expect(twoWayFlat.reasonCodes).toEqual(["flat_lexical_margin"]);

    const rawBm25Flat = decide({
      lexicalCoverage: 0.85,
      lexicalTopScores: [10, 9.8, 9.7],
    });
    expect(rawBm25Flat.reasonCodes).toEqual(["flat_lexical_margin"]);

    const rawBm25Sharp = decide({
      lexicalCoverage: 0.85,
      lexicalTopScores: [10, 4, 2],
    });
    expect(rawBm25Sharp.reasonCodes).toEqual(["lexical_confident"]);

    const unsorted = decide({
      lexicalCoverage: 0.85,
      lexicalTopScores: [0.3, 0.9, 0.4],
    });
    expect(unsorted.reasonCodes).toEqual(["lexical_confident"]);
    expect(unsorted.diagnostics.lexicalTop1).toBe(0.9);
  });

  test("empty or zero lexical scores are reported as flat grounding, not confidence", () => {
    const empty = decide({
      lexicalCoverage: 0.8,
      lexicalTopScores: [],
    });
    expect(empty.reasonCodes).toEqual(["flat_lexical_margin"]);
    expect(empty.fastPath).toBe(false);

    const zeros = decide({
      lexicalCoverage: 0.1,
      lexicalTopScores: [0, Number.NaN, -3],
    });
    expect(zeros.reasonCodes).toEqual(["low_lexical_grounding", "flat_lexical_margin"]);
    expect(zeros.diagnostics.lexicalTop1).toBe(0);
  });

  test("all uncertainty signals combine deterministically with typed reasons", () => {
    const decision = decide({
      query: "Paraphrase the retention schedule",
      queryScripts: ["latin"],
      corpusScripts: ["han"],
      lexicalCoverage: 0.1,
      lexicalTopScores: [0.6, 0.59, 0.58],
    });
    expect(decision.reasonCodes).toEqual([
      "cross_script_detected",
      "low_lexical_grounding",
      "flat_lexical_margin",
      "semantic_paraphrase_cue",
    ]);
    expect(decision.recommendedAlpha).toBeLessThanOrEqual(0.9);
    expect(decision.recommendedAlpha).toBeGreaterThanOrEqual(0.35);
    expect(decision.fastPath).toBe(false);
    expect(decision).toEqual(decision);
  });
});

describe("p66-adaptive-router — budget respect and capability fallbacks", () => {
  test("budget capping degrades dense then neural rerank deterministically", () => {
    const base = {
      query: "Which techniques keep files readable over decades?",
      lexicalCoverage: 0.2,
      lexicalTopScores: [0.85, 0.3, 0.2],
      ...SAME_SCRIPT,
      hasDenseEmbedder: true,
      hasNeuralReranker: true,
    } as const;

    const cappedAll = decideAdaptiveRetrievalTier({
      ...base,
      budgetMs: DENSE_MIN_BUDGET_MS - 1,
    });
    expect(cappedAll.tier).toBe("lexical_graph");
    expect(cappedAll.fastPath).toBe(true);
    expect(cappedAll.useDense).toBe(false);
    expect(cappedAll.useNeuralReranker).toBe(false);
    expect(cappedAll.reasonCodes).toEqual(["low_lexical_grounding", "budget_capped"]);

    const denseOnly = decideAdaptiveRetrievalTier({
      ...base,
      budgetMs: DENSE_MIN_BUDGET_MS,
    });
    expect(denseOnly.tier).toBe("dense");
    expect(denseOnly.useDense).toBe(true);
    expect(denseOnly.useNeuralReranker).toBe(false);
    expect(denseOnly.reasonCodes).toEqual(["low_lexical_grounding", "budget_capped"]);

    const both = decideAdaptiveRetrievalTier({
      ...base,
      budgetMs: NEURAL_RERANK_MIN_BUDGET_MS,
    });
    expect(both.tier).toBe("dense_neural_rerank");
    expect(both.useDense).toBe(true);
    expect(both.useNeuralReranker).toBe(true);
    expect(both.reasonCodes).toEqual(["low_lexical_grounding"]);

    const uncapped = decideAdaptiveRetrievalTier({
      ...base,
      budgetMs: Number.POSITIVE_INFINITY,
    });
    expect(uncapped.tier).toBe("dense_neural_rerank");
    expect(uncapped.diagnostics.budgetMs).toBeNull();
  });

  test("budget-derived degradation is monotone as budget shrinks", () => {
    const budgets = [1000, 900, 400, 300, 250, 150, 99, 1, 0];
    const decisions = budgets.map((budgetMs) =>
      decide({
        query: "Which techniques keep files readable over decades?",
        lexicalCoverage: 0.2,
        lexicalTopScores: [0.85, 0.3, 0.2],
        budgetMs,
      }),
    );
    const stage = (decision: AdaptiveRetrievalDecision): number =>
      Number(decision.useDense) * 2 + Number(decision.useNeuralReranker);
    for (let index = 1; index < decisions.length; index += 1) {
      const previous = decisions[index - 1] as AdaptiveRetrievalDecision;
      const current = decisions[index] as AdaptiveRetrievalDecision;
      expect(stage(current)).toBeLessThanOrEqual(stage(previous));
      if (stage(current) < 2 || (stage(current) === 2 && current.tier === "dense")) {
        expect(current.reasonCodes).toContain("budget_capped");
      }
    }
  });

  test("invalid and negative budgets clamp to capped zero while confident queries stay fast", () => {
    const nan = decide({
      query: "Which techniques keep files readable over decades?",
      lexicalCoverage: 0.2,
      lexicalTopScores: [0.85, 0.3, 0.2],
      budgetMs: Number.NaN,
    });
    expect(nan.diagnostics.budgetMs).toBe(0);
    expect(nan.reasonCodes).toContain("budget_capped");

    const negative = decide({
      query: "Which techniques keep files readable over decades?",
      lexicalCoverage: 0.2,
      lexicalTopScores: [0.85, 0.3, 0.2],
      budgetMs: -50,
    });
    expect(negative.diagnostics.budgetMs).toBe(0);
    expect(negative.fastPath).toBe(true);

    const confidentZero = decide({ budgetMs: 0 });
    expect(confidentZero.reasonCodes).toEqual(["lexical_confident"]);
    expect(confidentZero.tier).toBe("lexical_graph");
  });

  test("capability combinations produce the matching tier without false budget caps", () => {
    const input = {
      query: "Which techniques keep files readable over decades?",
      lexicalCoverage: 0.2,
      lexicalTopScores: [0.85, 0.3, 0.2],
      ...SAME_SCRIPT,
      budgetMs: 1_000,
    } as const;

    const neuralOnly = decideAdaptiveRetrievalTier({
      ...input,
      hasDenseEmbedder: false,
      hasNeuralReranker: true,
    });
    expect(neuralOnly.tier).toBe("neural_rerank");
    expect(neuralOnly.useDense).toBe(false);
    expect(neuralOnly.useNeuralReranker).toBe(true);
    expect(neuralOnly.reasonCodes).toEqual(["low_lexical_grounding"]);

    const denseOnly = decideAdaptiveRetrievalTier({
      ...input,
      hasDenseEmbedder: true,
      hasNeuralReranker: false,
    });
    expect(denseOnly.tier).toBe("dense");
    expect(denseOnly.useDense).toBe(true);
    expect(denseOnly.useNeuralReranker).toBe(false);
    expect(denseOnly.reasonCodes).toEqual(["low_lexical_grounding"]);

    const none = decideAdaptiveRetrievalTier({
      ...input,
      hasDenseEmbedder: false,
      hasNeuralReranker: false,
    });
    expect(none.tier).toBe("lexical_graph");
    expect(none.fastPath).toBe(true);
    expect(none.reasonCodes).toEqual(["low_lexical_grounding"]);
    expect(none.reasonCodes).not.toContain("budget_capped");

    const neuralCapped = decideAdaptiveRetrievalTier({
      ...input,
      hasDenseEmbedder: false,
      hasNeuralReranker: true,
      budgetMs: NEURAL_RERANK_MIN_BUDGET_MS - 1,
    });
    expect(neuralCapped.tier).toBe("lexical_graph");
    expect(neuralCapped.reasonCodes).toEqual(["low_lexical_grounding", "budget_capped"]);
  });
});

describe("p66-adaptive-router — calibrated lexical/neural fusion", () => {
  const lexical: LexicalNeuralCandidate[] = [
    { id: "alpha", score: 0.9 },
    { id: "beta", score: 0.55 },
    { id: "gamma", score: 0.3 },
  ];
  const neural: LexicalNeuralCandidate[] = [
    { id: "gamma", score: 0.8 },
    { id: "alpha", score: 0.2 },
    { id: "delta", score: 0.5 },
  ];

  test("returns all union ids with bounded convex scores and arm metadata", () => {
    const fused = fuseLexicalAndNeuralCalibrated(lexical, neural, {
      alpha: 0.6,
      preserveLexicalRank1WhenStrong: false,
    });
    expect(fused.map((row) => row.id).sort()).toEqual([
      "alpha",
      "beta",
      "delta",
      "gamma",
    ]);
    expect(fused.map((row) => row.rank)).toEqual([0, 1, 2, 3]);
    for (const row of fused) {
      expect(row.score).toBeGreaterThanOrEqual(0);
      expect(row.score).toBeLessThanOrEqual(1);
      expect(row.lexicalScore).toBeGreaterThanOrEqual(0);
      expect(row.neuralScore).toBeGreaterThanOrEqual(0);
      expect(row.contributions.lexical).toBeCloseTo((1 - 0.6) * row.lexicalScore, 12);
      expect(row.contributions.neural).toBeCloseTo(0.6 * row.neuralScore, 12);
      expect(row.score).toBeCloseTo(
        row.contributions.lexical + row.contributions.neural,
        12,
      );
    }
    const delta = fused.find((row) => row.id === "delta");
    expect(delta?.lexicalRank).toBeUndefined();
    expect(delta?.lexicalScore).toBe(0);
    expect(delta?.neuralRank).toBe(2);
  });

  test("increasing a candidate's neural score monotonically raises its fused score and rank", () => {
    const fixedLexical: LexicalNeuralCandidate[] = [
      { id: "alpha", score: 0.8 },
      { id: "beta", score: 0.55 },
      { id: "gamma", score: 0.3 },
    ];
    const baseNeural: LexicalNeuralCandidate[] = [
      { id: "alpha", score: 0.2 },
      { id: "beta", score: 0.45 },
      { id: "gamma", score: 0.4 },
    ];
    const boostedNeural: LexicalNeuralCandidate[] = [
      { id: "alpha", score: 0.2 },
      { id: "beta", score: 0.85 },
      { id: "gamma", score: 0.4 },
    ];
    const base = fuseLexicalAndNeuralCalibrated(fixedLexical, baseNeural, {
      alpha: 0.6,
      preserveLexicalRank1WhenStrong: false,
    });
    const boosted = fuseLexicalAndNeuralCalibrated(fixedLexical, boostedNeural, {
      alpha: 0.6,
      preserveLexicalRank1WhenStrong: false,
    });
    const baseBeta = base.find((row) => row.id === "beta");
    const boostedBeta = boosted.find((row) => row.id === "beta");
    expect(baseBeta).toBeDefined();
    expect(boostedBeta).toBeDefined();
    expect(boostedBeta?.score ?? 0).toBeGreaterThan(baseBeta?.score ?? 1);
    expect(boostedBeta?.rank ?? 99).toBeLessThanOrEqual(baseBeta?.rank ?? -1);
    expect(boostedBeta?.neuralScore ?? 0).toBeGreaterThan(baseBeta?.neuralScore ?? 1);
  });

  test("increasing a candidate's lexical score monotonically raises its fused score", () => {
    const fixedNeural: LexicalNeuralCandidate[] = [
      { id: "alpha", score: 0.5 },
      { id: "beta", score: 0.4 },
    ];
    const lowLexical: LexicalNeuralCandidate[] = [
      { id: "alpha", score: 0.7 },
      { id: "beta", score: 0.3 },
    ];
    const highLexical: LexicalNeuralCandidate[] = [
      { id: "alpha", score: 0.95 },
      { id: "beta", score: 0.3 },
    ];
    const low = fuseLexicalAndNeuralCalibrated(lowLexical, fixedNeural, {
      alpha: 0.4,
      preserveLexicalRank1WhenStrong: false,
    });
    const high = fuseLexicalAndNeuralCalibrated(highLexical, fixedNeural, {
      alpha: 0.4,
      preserveLexicalRank1WhenStrong: false,
    });
    const lowAlpha = low.find((row) => row.id === "alpha");
    const highAlpha = high.find((row) => row.id === "alpha");
    expect(highAlpha?.score ?? 0).toBeGreaterThan(lowAlpha?.score ?? 1);
    expect(highAlpha?.lexicalScore ?? 0).toBeGreaterThan(lowAlpha?.lexicalScore ?? 1);
  });

  test("alpha endpoints isolate each calibrated arm and clamp invalid alpha", () => {
    const lexicalOnly = fuseLexicalAndNeuralCalibrated(lexical, neural, {
      alpha: 0,
      calibration: "minmax",
      preserveLexicalRank1WhenStrong: false,
    });
    expect(lexicalOnly[0]?.id).toBe("alpha");
    expect(lexicalOnly[0]?.score).toBeCloseTo(1, 12);
    expect(lexicalOnly.find((row) => row.id === "delta")?.score).toBe(0);
    expect(fuseLexicalAndNeuralCalibrated(lexical, neural, { alpha: -4 })[0]?.id).toBe("alpha");
    expect(
      fuseLexicalAndNeuralCalibrated(lexical, neural, { alpha: Number.NaN })[0]?.id,
    ).toBe("alpha");

    const neuralOnly = fuseLexicalAndNeuralCalibrated(lexical, neural, {
      alpha: 1,
      calibration: "minmax",
      preserveLexicalRank1WhenStrong: false,
    });
    expect(neuralOnly[0]?.id).toBe("gamma");
    expect(neuralOnly[0]?.score).toBeCloseTo(1, 12);
  });

  test("min-max, z-score and auto calibrations stay bounded, ordered and deterministic", () => {
    const rawLexical: LexicalNeuralCandidate[] = [
      { id: "alpha", score: 10 },
      { id: "beta", score: 5 },
      { id: "gamma", score: 1 },
    ];
    const minmax = fuseLexicalAndNeuralCalibrated(rawLexical, [], {
      alpha: 0,
      calibration: "minmax",
    });
    expect(minmax[0]?.lexicalScore).toBe(1);
    expect(minmax[1]?.lexicalScore).toBeCloseTo(4 / 9, 12);
    expect(minmax[2]?.lexicalScore).toBe(0);
    expect(minmax.map((row) => row.id)).toEqual(["alpha", "beta", "gamma"]);

    const zscore = fuseLexicalAndNeuralCalibrated(rawLexical, [], {
      alpha: 0,
      calibration: "zscore",
    });
    expect(zscore.map((row) => row.id)).toEqual(["alpha", "beta", "gamma"]);
    for (const row of zscore) {
      expect(row.lexicalScore).toBeGreaterThan(0);
      expect(row.lexicalScore).toBeLessThan(1);
    }
    const flatZ = fuseLexicalAndNeuralCalibrated(
      [
        { id: "alpha", score: 3 },
        { id: "beta", score: 3 },
      ],
      [],
      { alpha: 0, calibration: "zscore" },
    );
    for (const row of flatZ) expect(row.lexicalScore).toBeCloseTo(0.5, 12);

    const autoRaw = fuseLexicalAndNeuralCalibrated(rawLexical, [], { alpha: 0 });
    expect(autoRaw.map((row) => row.id)).toEqual(["alpha", "beta", "gamma"]);
    expect(autoRaw[0]?.lexicalScore ?? 0).toBeGreaterThanOrEqual(
      autoRaw[1]?.lexicalScore ?? 0,
    );
    expect(autoRaw[1]?.lexicalScore ?? 0).toBeGreaterThanOrEqual(
      autoRaw[2]?.lexicalScore ?? 0,
    );
    for (const row of autoRaw) {
      expect(row.score).toBeGreaterThanOrEqual(0);
      expect(row.score).toBeLessThanOrEqual(1);
    }

    const firstRun = fuseLexicalAndNeuralCalibrated(lexical, neural, { alpha: 0.55 });
    const secondRun = fuseLexicalAndNeuralCalibrated(lexical, neural, { alpha: 0.55 });
    expect(firstRun).toEqual(secondRun);
  });

  test("reports the rank-only RRF score alongside the convex fused score", () => {
    const fused = fuseLexicalAndNeuralCalibrated(
      [
        { id: "alpha", score: 0.9 },
        { id: "beta", score: 0.4 },
      ],
      [
        { id: "beta", score: 0.95 },
        { id: "alpha", score: 0.8 },
      ],
      { alpha: 0.5, rrfK: 60, preserveLexicalRank1WhenStrong: false },
    );
    const alpha = fused.find((row) => row.id === "alpha");
    const beta = fused.find((row) => row.id === "beta");
    expect(alpha?.rrfScore).toBeCloseTo(1 / 61 + 1 / 62, 12);
    expect(beta?.rrfScore).toBeCloseTo(1 / 62 + 1 / 61, 12);

    const customK = fuseLexicalAndNeuralCalibrated(
      [{ id: "solo", score: 1 }],
      [],
      { alpha: 0, rrfK: 9 },
    );
    expect(customK[0]?.rrfScore).toBeCloseTo(1 / 10, 12);
  });

  test("sanitizes duplicates, non-finite scores and does not mutate inputs", () => {
    const lexicalInput: LexicalNeuralCandidate[] = [
      { id: "alpha", score: 0.9, content: "alpha" },
      { id: "alpha", score: 0.1 },
      { id: "beta", score: Number.NaN },
    ];
    const neuralInput: LexicalNeuralCandidate[] = [
      { id: "beta", score: Number.POSITIVE_INFINITY },
      { id: "gamma", score: 0.7 },
    ];
    const lexicalSnapshot = JSON.stringify(lexicalInput);
    const neuralSnapshot = JSON.stringify(neuralInput);

    const fused = fuseLexicalAndNeuralCalibrated(lexicalInput, neuralInput, {
      alpha: 0.5,
      rrfK: Number.NaN,
    });
    expect(JSON.stringify(lexicalInput)).toBe(lexicalSnapshot);
    expect(JSON.stringify(neuralInput)).toBe(neuralSnapshot);
    expect(fused.map((row) => row.id).sort()).toEqual(["alpha", "beta", "gamma"]);
    const alpha = fused.find((row) => row.id === "alpha");
    const beta = fused.find((row) => row.id === "beta");
    expect(alpha?.lexicalRank).toBe(0);
    expect(beta?.lexicalScore).toBe(0);
    expect(alpha?.rrfScore).toBeCloseTo(1 / 61, 12);
  });

  test("handles empty inputs, ties and unknown protected ids deterministically", () => {
    expect(fuseLexicalAndNeuralCalibrated([], [])).toEqual([]);
    const neuralOnly = fuseLexicalAndNeuralCalibrated(
      [],
      [{ id: "alpha", score: 0.8 }],
      { alpha: 0.5 },
    );
    expect(neuralOnly.map((row) => row.id)).toEqual(["alpha"]);
    expect(neuralOnly[0]?.lexicalRank).toBeUndefined();

    const ties = fuseLexicalAndNeuralCalibrated(
      [
        { id: "alpha", score: 5 },
        { id: "beta", score: 5 },
      ],
      [
        { id: "beta", score: 5 },
        { id: "alpha", score: 5 },
      ],
      {
        alpha: 0.5,
        calibration: "minmax",
        preserveLexicalRank1WhenStrong: false,
        protectedChainIds: ["does-not-exist"],
      },
    );
    expect(ties.map((row) => row.id)).toEqual(["alpha", "beta"]);
    expect(ties.every((row) => row.protectedChain === false)).toBe(true);
  });

  test("exact-identifier rank-1 guard preserves a strong lexical head and can be disabled", () => {
    const lexicalInput: LexicalNeuralCandidate[] = [
      { id: "cg-01", score: 0.95, content: "CG-01 error code" },
      { id: "beta", score: 0.35 },
    ];
    const neuralInput: LexicalNeuralCandidate[] = [
      { id: "beta", score: 0.99 },
      { id: "cg-01", score: 0.1 },
    ];
    const guarded = fuseLexicalAndNeuralCalibrated(lexicalInput, neuralInput, {
      alpha: 0.7,
      preserveLexicalRank1WhenStrong: true,
    });
    expect(guarded[0]?.id).toBe("cg-01");
    expect(guarded[0]?.rank1Guarded).toBe(true);
    expect(guarded[1]?.rank1Guarded).toBe(false);
    expect(guarded[1]?.id).toBe("beta");

    const unguarded = fuseLexicalAndNeuralCalibrated(lexicalInput, neuralInput, {
      alpha: 0.7,
      preserveLexicalRank1WhenStrong: false,
    });
    expect(unguarded[0]?.id).toBe("beta");
    expect(unguarded.find((row) => row.id === "cg-01")?.rank1Guarded).toBe(false);
  });

  test("exact-identifier guard fires from content even below the generic strong-score floor", () => {
    const lexicalInput: LexicalNeuralCandidate[] = [
      { id: "document", score: 0.55, content: "CG-01 error code" },
      { id: "other", score: 0.35 },
    ];
    const neuralInput: LexicalNeuralCandidate[] = [
      { id: "other", score: 0.99 },
      { id: "document", score: 0.1 },
    ];
    const guarded = fuseLexicalAndNeuralCalibrated(lexicalInput, neuralInput, {
      alpha: 0.7,
      preserveLexicalRank1WhenStrong: true,
    });
    expect(guarded[0]?.id).toBe("document");
    expect(guarded[0]?.rank1Guarded).toBe(true);
  });

  test("a weak or flat lexical head has no rank-1 guard", () => {
    const lexicalInput: LexicalNeuralCandidate[] = [
      { id: "alpha", score: 0.7 },
      { id: "beta", score: 0.68 },
    ];
    const neuralInput: LexicalNeuralCandidate[] = [
      { id: "beta", score: 0.98 },
      { id: "alpha", score: 0.5 },
    ];
    const fused = fuseLexicalAndNeuralCalibrated(lexicalInput, neuralInput, {
      alpha: 0.5,
      preserveLexicalRank1WhenStrong: true,
    });
    expect(fused[0]?.id).toBe("beta");
    expect(fused.find((row) => row.id === "alpha")?.rank1Guarded).toBe(false);
  });

  test("protected multi-hop chain candidates are never displaced by neural reranking", () => {
    const lexicalInput: LexicalNeuralCandidate[] = [
      { id: "alpha", score: 0.9 },
      { id: "beta", score: 0.8 },
      { id: "gamma", score: 0.4 },
      { id: "delta", score: 0.2 },
    ];
    const neuralInput: LexicalNeuralCandidate[] = [
      { id: "gamma", score: 0.99 },
      { id: "delta", score: 0.95 },
      { id: "beta", score: 0.3 },
      { id: "alpha", score: 0.1 },
    ];

    const unprotected = fuseLexicalAndNeuralCalibrated(lexicalInput, neuralInput, {
      alpha: 0.65,
      preserveLexicalRank1WhenStrong: false,
    });
    const gammaUnprotected = unprotected.find((row) => row.id === "gamma");
    const alphaUnprotected = unprotected.find((row) => row.id === "alpha");
    expect(gammaUnprotected?.rank ?? 99).toBeLessThan(alphaUnprotected?.rank ?? -1);

    const protectedRows = fuseLexicalAndNeuralCalibrated(lexicalInput, neuralInput, {
      alpha: 0.65,
      preserveLexicalRank1WhenStrong: false,
      protectedChainIds: ["alpha", "beta"],
    });
    expect(protectedRows[0]?.id).toBe("alpha");
    expect(protectedRows[1]?.id).toBe("beta");
    expect(protectedRows[0]?.rank).toBe(0);
    expect(protectedRows[1]?.rank).toBe(1);
    expect(protectedRows[0]?.protectedChain).toBe(true);
    expect(protectedRows[1]?.protectedChain).toBe(true);
    expect(protectedRows[2]?.protectedChain).toBe(false);
  });

  test("chain protection accepts a Set, allows neural promotion and keeps lexical chain order", () => {
    const lexicalInput: LexicalNeuralCandidate[] = [
      { id: "alpha", score: 0.9 },
      { id: "beta", score: 0.75 },
      { id: "gamma", score: 0.5 },
      { id: "delta", score: 0.25 },
    ];
    const neuralInput: LexicalNeuralCandidate[] = [
      { id: "gamma", score: 0.99 },
      { id: "beta", score: 0.6 },
      { id: "alpha", score: 0.1 },
      { id: "delta", score: 0.95 },
    ];
    const rows = fuseLexicalAndNeuralCalibrated(lexicalInput, neuralInput, {
      alpha: 0.55,
      preserveLexicalRank1WhenStrong: false,
      protectedChainIds: new Set(["alpha", "beta"]),
    });
    const alpha = rows.find((row) => row.id === "alpha");
    const beta = rows.find((row) => row.id === "beta");
    expect(alpha?.rank ?? 99).toBeLessThanOrEqual(0);
    expect(beta?.rank ?? 99).toBeLessThanOrEqual(1);
    expect((alpha?.rank ?? 0) < (beta?.rank ?? 0)).toBe(true);

    const promoted = fuseLexicalAndNeuralCalibrated(
      [
        { id: "alpha", score: 0.9 },
        { id: "beta", score: 0.7 },
        { id: "gamma", score: 0.4 },
      ],
      [
        { id: "beta", score: 0.99 },
        { id: "gamma", score: 0.3 },
        { id: "alpha", score: 0.2 },
      ],
      {
        alpha: 0.8,
        preserveLexicalRank1WhenStrong: false,
        protectedChainIds: new Set(["beta"]),
      },
    );
    expect(promoted[0]?.id).toBe("beta");
    expect(promoted[0]?.protectedChain).toBe(true);
  });

  test("strong-head rank-1 guard and chain preservation compose without displacing either", () => {
    const lexicalInput: LexicalNeuralCandidate[] = [
      { id: "cg-01", score: 0.96, content: "CG-01 error code" },
      { id: "beta", score: 0.7 },
      { id: "gamma", score: 0.4 },
      { id: "delta", score: 0.2 },
    ];
    const neuralInput: LexicalNeuralCandidate[] = [
      { id: "gamma", score: 0.99 },
      { id: "delta", score: 0.9 },
      { id: "beta", score: 0.6 },
      { id: "cg-01", score: 0.1 },
    ];
    const rows = fuseLexicalAndNeuralCalibrated(lexicalInput, neuralInput, {
      alpha: 0.65,
      preserveLexicalRank1WhenStrong: true,
      protectedChainIds: ["beta"],
    });
    expect(rows.map((row) => row.id)).toEqual(["cg-01", "beta", "gamma", "delta"]);
    expect(rows[0]?.rank1Guarded).toBe(true);
    expect(rows[0]?.protectedChain).toBe(false);
    expect(rows[1]?.protectedChain).toBe(true);
    expect(rows[1]?.rank1Guarded).toBe(false);
  });
});
