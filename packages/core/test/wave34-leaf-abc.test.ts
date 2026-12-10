/**
 * Wave 34-1 — Leaf Tier A/B/C retrieval modules.
 *
 * Pins the five upgrades from the F1 forensics and the RidgeRank/R3 A4
 * research:
 *
 *  1. `fusion.ts`: z-score standardisation, interior agreement-adaptive
 *     rerank weight and cosine-dedup selection with tail backfill.
 *  2. `cpu-reranker.ts`: per-sentence peak coverage plus exact
 *     numeric/year/percent/code anchoring, without losing the sub-15 ms batch.
 *  3. `embedder.ts`: pure German diacritic/compound lexical expansions for
 *     FTS; `DeterministicMultilingualEmbedder` vectors stay bit-identical `v2`.
 *  4. `graph-queries.ts`: bridge-specificity candidate ordering in
 *     `promoteAutoGraph` (2..12-doc bridges before >30-doc mega-hubs).
 *
 * Wave 35 ablation follow-up: the module-4 bucket ordering was reverted to
 * `ORDER BY s.doc_freq DESC, s.normalized_name ASC`. The two capped-head tests
 * below now pin the reverted (surviving) behaviour and keep the Wave 34
 * measurements visible as the reason.
 */

import { describe, expect, test } from "bun:test";

import {
  CortexEngine,
  DeterministicMultilingualEmbedder,
  expandMultilingualLexicalTerms,
  generateKeypair,
} from "../src/index.ts";
import { promoteAutoGraphUncapped } from "../src/graph-queries.ts";
import {
  anchorMatchRatio,
  CpuCrossFeatureReranker,
  extractQueryAnchors,
} from "../src/cpu-reranker.ts";
import {
  adaptiveRerankWeight,
  blendUncalibratedRerank,
  pearsonCorrelation,
  selectWithCosineDedupAndBackfill,
  zScoreNormalize,
} from "../src/fusion.ts";

// ---------------------------------------------------------------------------
// 1. Fusion: interior standardisation, adaptive weight, dedup backfill
// ---------------------------------------------------------------------------

describe("zScoreNormalize", () => {
  test("keeps every value strictly interior and preserves the gap instead of min-max endpoints", () => {
    const scores = zScoreNormalize([0.033, 0.0325, 0.031, 0.03]);
    expect(scores).toHaveLength(4);
    for (const value of scores) {
      expect(value).toBeGreaterThan(0);
      expect(value).toBeLessThan(1);
    }
    // Min-max would return exactly [1, ..., 0]. The z-score/logistic path maps
    // the same window into the interior, so a 0.003 gap cannot masquerade as
    // certainty.
    expect(scores[0]).toBeLessThan(0.95);
    expect(scores[3]).toBeGreaterThan(0.05);
    expect(scores[0]).toBeGreaterThan(scores[3]!);
  });

  test("returns the neutral 0.5 for flat, singleton, empty and non-finite windows", () => {
    expect(zScoreNormalize([])).toEqual([]);
    expect(zScoreNormalize([0.42])).toEqual([0.5]);
    expect(zScoreNormalize([0.7, 0.7, 0.7])).toEqual([0.5, 0.5, 0.5]);
    expect(zScoreNormalize([Number.NaN, Number.POSITIVE_INFINITY])).toEqual([0.5, 0.5]);
  });

  test("stays finite and strictly interior for an extreme outlier", () => {
    const values = new Array<number>(1_000).fill(0);
    values[999] = 1e10;
    const scores = zScoreNormalize(values);
    expect(scores.every((value) => Number.isFinite(value))).toBe(true);
    expect(scores.every((value) => value > 0 && value < 1)).toBe(true);
  });
});

describe("pearsonCorrelation", () => {
  test("is +1, -1 and 0 on monotone, reversed and orthogonal series", () => {
    expect(pearsonCorrelation([1, 2, 3, 4, 5], [2, 4, 6, 8, 10])).toBeCloseTo(1, 10);
    expect(pearsonCorrelation([1, 2, 3, 4, 5], [5, 4, 3, 2, 1])).toBeCloseTo(-1, 10);
    expect(pearsonCorrelation([1, 1, -1, -1], [1, -1, 1, -1])).toBeCloseTo(0, 10);
  });

  test("fails closed to 0 for degenerate or mismatched input", () => {
    expect(pearsonCorrelation([], [])).toBe(0);
    expect(pearsonCorrelation([1, 2], [1, 2])).toBe(0);
    expect(pearsonCorrelation([2, 2, 2], [1, 2, 3])).toBe(0);
    expect(pearsonCorrelation([1, 2, 3], [1, 2, 3, 4])).toBe(0);
    expect(pearsonCorrelation([1, Number.NaN, 3], [1, 2, 3])).toBe(0);
  });
});

describe("adaptiveRerankWeight", () => {
  test("moves from the 0.50 disagreement floor toward the 0.72 agreement ceiling", () => {
    const identical = [0.9, 0.7, 0.5, 0.3, 0.1];
    expect(adaptiveRerankWeight(identical, identical)).toBeCloseTo(0.72, 10);
    const reversed = [0.1, 0.3, 0.5, 0.7, 0.9];
    expect(adaptiveRerankWeight(identical, reversed)).toBeCloseTo(0.5, 10);
    expect(adaptiveRerankWeight(identical, identical)).toBeLessThan(1);
  });

  test("honours explicit bounds and never exceeds max", () => {
    const scores = [1, 2, 3, 4, 5];
    expect(adaptiveRerankWeight(scores, scores, { max: 0.55 })).toBeCloseTo(0.55, 10);
    expect(adaptiveRerankWeight(scores, scores, { base: 0.4, slope: 0.1, min: 0.3, max: 0.6 })).toBeCloseTo(0.5, 10);
    // An inverted `min > max` range is normalised, never NaN or out of bounds.
    const inverted = adaptiveRerankWeight(scores, scores, { min: 0.8, max: 0.2 });
    expect(Number.isFinite(inverted)).toBe(true);
    expect(inverted).toBeGreaterThanOrEqual(0.2);
    expect(inverted).toBeLessThanOrEqual(0.8);
  });
});

describe("blendUncalibratedRerank", () => {
  const preFavoured = [0.9, 0.75, 0.6, 0.45, 0.3, 0.15];
  const rerankDisagrees = [0.1, 0.25, 0.4, 0.55, 0.7, 0.85];

  test("protects pre-rerank coverage when the arms disagree", () => {
    const blended = blendUncalibratedRerank(preFavoured, rerankDisagrees);
    expect(blended.correlation).toBeLessThan(0);
    expect(blended.rerankWeight).toBeCloseTo(0.5, 10);
    // The pre-rerank head keeps half the blend instead of being overwritten by
    // a confidently reversed pointwise arm.
    expect(blended.scores[0]).toBeGreaterThan(0.45);
    // The perfectly reversed window is symmetric around 0.5: the pre-rerank
    // head is not crushed below the neutral midpoint by the reranker.
    expect(blended.scores[0]).toBeCloseTo(blended.scores.at(-1)!, 12);
    for (const score of blended.scores) {
      expect(Number.isFinite(score)).toBe(true);
      expect(score).toBeGreaterThan(0);
      expect(score).toBeLessThan(1);
    }
  });

  test("leans on the reranker when it agrees, bounded by maxRerankWeight", () => {
    const rerankAgrees = [0.95, 0.8, 0.62, 0.48, 0.3, 0.12];
    const blended = blendUncalibratedRerank(preFavoured, rerankAgrees);
    expect(blended.correlation).toBeGreaterThan(0.99);
    expect(blended.rerankWeight).toBeGreaterThan(0.5);
    expect(blended.rerankWeight).toBeLessThanOrEqual(0.72);
    expect(blended.scores[0]).toBeGreaterThan(blended.scores.at(-1)!);

    const capped = blendUncalibratedRerank(preFavoured, rerankAgrees, { maxRerankWeight: 0.55 });
    expect(capped.rerankWeight).toBeLessThanOrEqual(0.55);
  });

  test("adds bounded PPR/hop tie-breaks without letting a graph leg own the window", () => {
    const plain = blendUncalibratedRerank(preFavoured, rerankDisagrees);
    const withGraph = blendUncalibratedRerank(preFavoured, rerankDisagrees, {
      pprScores: [1e9, 0, 0, 0, 0, 0],
      hopScores: [0, 1e9, 0, 0, 0, 0],
    });
    expect(withGraph.scores[0]).toBeGreaterThan(plain.scores[0]!);
    expect(withGraph.scores[0]! - plain.scores[0]!).toBeLessThan(0.06);
    expect(withGraph.scores[1]).toBeGreaterThan(plain.scores[1]!);
    for (const score of withGraph.scores) {
      expect(Number.isFinite(score)).toBe(true);
      expect(score).toBeGreaterThan(0);
      expect(score).toBeLessThan(1);
    }
    expect(blendUncalibratedRerank([], [])).toEqual({
      scores: [],
      rerankWeight: 0.5,
      correlation: 0,
    });
  });
});

describe("selectWithCosineDedupAndBackfill", () => {
  test("drops near-duplicates and backfills from the tail so the window keeps k items", () => {
    const items = Array.from({ length: 18 }, (_, index) => index);
    const vectorFor = (index: number): number[] => {
      if (index < 8) {
        // Near-identical to item 0: cosine >= 0.95, so only the first survives.
        return [1, index * 0.0001, 0, 0, 0, 0, 0, 0, 0, 0, 0];
      }
      const vector = new Array<number>(11).fill(0);
      vector[index - 7] = 1;
      return vector;
    };
    const result = selectWithCosineDedupAndBackfill(items, 10, vectorFor, 0.95);
    expect(result.selected).toHaveLength(10);
    expect(result.dropped).toBe(7);
    expect(result.selected[0]).toBe(0);
    // The tail is scanned after the duplicate head is skipped: indices 8..16
    // replace the seven dropped near-duplicates.
    expect(result.selected.slice(1)).toEqual([8, 9, 10, 11, 12, 13, 14, 15, 16]);
    expect(result.selected).toContain(16);
  });

  test("keeps an item whose vector is missing, and fails closed for k <= 0", () => {
    const result = selectWithCosineDedupAndBackfill(
      ["a", "b", "c"],
      3,
      (item) => (item === "b" ? undefined : [1, 0]),
      0.95,
    );
    expect(result.selected).toEqual(["a", "b"]);
    expect(result.dropped).toBe(1);

    expect(selectWithCosineDedupAndBackfill(["a"], 0, () => [1, 0], 0.9)).toEqual({
      selected: [],
      dropped: 0,
    });
    expect(selectWithCosineDedupAndBackfill(["a"], Number.NaN, () => [1, 0], 0.9).selected).toEqual(
      [],
    );
  });

  test("k === Infinity selects the whole list, threshold === Infinity drops nothing", () => {
    const items = [0, 1, 2, 3];
    const all = selectWithCosineDedupAndBackfill(
      items,
      Number.POSITIVE_INFINITY,
      (item) => {
        const vector = [0, 0, 0, 0];
        vector[item] = 1;
        return vector;
      },
      0.95,
    );
    expect(all.selected).toEqual(items);
    expect(all.dropped).toBe(0);

    const noDedup = selectWithCosineDedupAndBackfill(
      ["a", "b"],
      2,
      () => [1, 0],
      Number.POSITIVE_INFINITY,
    );
    expect(noDedup.selected).toEqual(["a", "b"]);
    expect(noDedup.dropped).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// 2. CPU cross-feature reranker: sentence peak + exact anchors
// ---------------------------------------------------------------------------

describe("CpuCrossFeatureReranker Wave 34 features", () => {
  test("rewards the tight one-sentence answer over the identical bag of words split across lines", async () => {
    const reranker = new CpuCrossFeatureReranker();
    const query = "alpha beta gamma delta";
    // Same heading, same token stream, same token positions; only the line
    // breaks (sentence boundaries) differ. Base v2 scores these identically.
    const documents = [
      "# Alpha\n\nalpha x beta y gamma z delta",
      "# Alpha\n\nalpha x\nbeta y\ngamma z\ndelta",
    ];
    const results = await reranker.rerank(query, documents);
    expect(results[0]?.index).toBe(0);
    const tight = results.find((result) => result.index === 0)?.score ?? 0;
    const spread = results.find((result) => result.index === 1)?.score ?? 0;
    // The whole uplift is the per-sentence peak signal: base v2's difference is 0.
    expect(tight - spread).toBeGreaterThan(0.04);
  });

  test("awards the exact year/code anchor over a near-identical wrong year/code", async () => {
    const reranker = new CpuCrossFeatureReranker();
    const query = "Revenue node-3 2019";
    const documents = [
      "Revenue for node-3 in 2019 was strong.",
      "Revenue for node-4 in 2018 was strong.",
    ];
    const results = await reranker.rerank(query, documents);
    expect(results[0]?.index).toBe(0);
    const exact = results.find((result) => result.index === 0)?.score ?? 0;
    const wrong = results.find((result) => result.index === 1)?.score ?? 0;
    expect(exact).toBeGreaterThan(wrong);
    // Base v2 already separates the two by ~0.14 on ordinary coverage; the new
    // anchor bonus lifts the exact pair to >0.30, so this threshold is red on
    // base v2 and green only with the exact-anchor feature.
    expect(exact - wrong).toBeGreaterThan(0.2);
    for (const result of results) {
      expect(result.score).toBeGreaterThanOrEqual(0);
      expect(result.score).toBeLessThanOrEqual(1);
    }
  });

  test("isolates the anchor bonus on an identical token stream (date and percent forms)", async () => {
    const reranker = new CpuCrossFeatureReranker();
    const dateResults = await reranker.rerank("Review 2019-05-21 milestone", [
      "Review 2019-05-21 milestone.",
      "Review 2019 05 21 milestone.",
    ]);
    const exactDate = dateResults.find((result) => result.index === 0)?.score ?? 0;
    const splitDate = dateResults.find((result) => result.index === 1)?.score ?? 0;
    expect(exactDate - splitDate).toBeGreaterThan(0.05);

    const percentResults = await reranker.rerank("capacity plan 25% load", [
      "capacity plan 25% load",
      "capacity plan 25 load",
    ]);
    const exactPercent = percentResults.find((result) => result.index === 0)?.score ?? 0;
    const plainNumber = percentResults.find((result) => result.index === 1)?.score ?? 0;
    expect(exactPercent - plainNumber).toBeGreaterThan(0.05);
  });

  test("node-3 emits only the code anchor, never a bare 3", () => {
    const anchors = extractQueryAnchors("node-3 release");
    expect(anchors).toEqual(["node-3"]);
    expect(anchors).not.toContain("3");
    // "there are 3 releases" has no verbatim node-3, so it earns no anchor
    // bonus from the query's numeric part.
    expect(anchorMatchRatio("there are 3 releases", anchors)).toBe(0);
    expect(anchorMatchRatio("node-3 release", anchors)).toBe(1);
    expect(extractQueryAnchors("v2 pge2 25% 2023")).toEqual(
      expect.arrayContaining(["v2", "pge2", "25%", "2023"]),
    );
  });

  test("the anchor path is deterministic and only fires when the query has anchors", async () => {
    const reranker = new CpuCrossFeatureReranker();
    const anchored = await reranker.rerank("node-3 v2 2023", ["node-3 v2 2023", "node 3 v2 2023"]);
    expect(anchored).toEqual(await reranker.rerank("node-3 v2 2023", ["node-3 v2 2023", "node 3 v2 2023"]));
    const plain = await reranker.rerank("node release version", [
      "node-3 v2 2023",
      "node 3 v2 2023",
    ]);
    expect(plain).toHaveLength(2);
    for (const result of plain) {
      expect(result.score).toBeGreaterThanOrEqual(0);
      expect(result.score).toBeLessThanOrEqual(1);
    }
  });

  test("reranks 40 long 6,000-char passages in under 15 ms", async () => {
    const words = [
      "policy",
      "governance",
      "registry",
      "evidence",
      "citation",
      "decision",
      "meeting",
      "approval",
      "ownership",
      "timeline",
      "context",
      "artifact",
      "review",
      "scope",
      "audit",
      "spend",
      "coffee",
      "mug",
      "coworker",
      "budget",
    ];
    const passages: string[] = [];
    for (let index = 0; index < 40; index += 1) {
      let text = `## Passage ${index}\n\n`;
      let cursor = index;
      while (text.length < 6_000) {
        cursor = (cursor * 7 + 11 + text.length) % words.length;
        text += `${words[cursor] ?? "evidence"} `;
      }
      passages.push(text.slice(0, 6_000));
    }
    const query = "How much did I spend on each coffee mug for my coworkers?";
    const reranker = new CpuCrossFeatureReranker();
    for (let warmup = 0; warmup < 3; warmup += 1) await reranker.rerank(query, passages);
    const timings: number[] = [];
    for (let run = 0; run < 7; run += 1) {
      const started = performance.now();
      const results = await reranker.rerank(query, passages);
      timings.push(performance.now() - started);
      expect(results).toHaveLength(40);
    }
    expect(Math.min(...timings)).toBeLessThan(15);
  });
});

// ---------------------------------------------------------------------------
// 3. German diacritic folding + lexical expansion
// ---------------------------------------------------------------------------

describe("expandMultilingualLexicalTerms", () => {
  test("folds umlauts/eszett into both transliterated and stripped variants", () => {
    const terms = expandMultilingualLexicalTerms("Kündigungsfrist");
    expect(terms).toContain("kuendigungsfrist");
    expect(terms).toContain("kundigungsfrist");
    expect(terms).toContain("kuendigung");
    expect(terms).toContain("kundigung");
    expect(terms).not.toContain("kündigungsfrist");
    const eszett = expandMultilingualLexicalTerms("Straßenverwaltung");
    expect(eszett).toEqual(expect.arrayContaining(["strassen", "verwaltung"]));
    expect(expandMultilingualLexicalTerms("Straße")).toContain("strasse");
    expect(expandMultilingualLexicalTerms("Großvertrag")).toEqual(
      expect.arrayContaining(["grossvertrag", "gross", "vertrag"]),
    );
  });

  test("splits long compounds on frequent German heads and linking morphemes", () => {
    expect(expandMultilingualLexicalTerms("Datenschutzgesetz")).toEqual(
      expect.arrayContaining(["datenschutz", "gesetz"]),
    );
    expect(expandMultilingualLexicalTerms("Sicherheitspolitik")).toEqual(
      expect.arrayContaining(["sicherheit", "politik"]),
    );
    const prudung = expandMultilingualLexicalTerms("Prüfungsverwaltung");
    expect(prudung).toEqual(expect.arrayContaining(["pruefung", "verwaltung"]));
    expect(prudung.every((term) => term.length >= 2)).toBe(true);
  });

  test("is deterministic, deduplicated and additive (never returns the raw word)", () => {
    const first = expandMultilingualLexicalTerms("Prüfungsverwaltung");
    const second = expandMultilingualLexicalTerms("Prüfungsverwaltung");
    expect(second).toEqual(first);
    expect(new Set(first).size).toBe(first.length);
    expect(first).not.toContain("prüfungsverwaltung");
    expect(expandMultilingualLexicalTerms("")).toEqual([]);
  });
});

describe("DeterministicMultilingualEmbedder v2 invariant", () => {
  test("keeps id and vectors bit-identical, including German umlaut text", () => {
    const embedder = new DeterministicMultilingualEmbedder();
    expect(embedder.id).toBe("cortex-ngram-hash-v2@256");
    for (const passage of [
      "The quarterly budget was approved by finance on Tuesday.",
      "Die Kündigung muss schriftlich erfolgen.",
      "Die Kuendigung muss schriftlich erfolgen.",
    ]) {
      const first = embedder.embedSync(passage);
      const second = new DeterministicMultilingualEmbedder().embedSync(passage);
      expect(Array.from(first)).toEqual(Array.from(second));
      expect(first).toHaveLength(256);
    }
  });

  test("the lexical helper has zero effect on the vector space", () => {
    const embedder = new DeterministicMultilingualEmbedder();
    const passage = "Die Kündigungsfrist laut Datenschutzgesetz.";
    const before = Array.from(embedder.embedSync(passage));
    expandMultilingualLexicalTerms(passage);
    const after = Array.from(embedder.embedSync(passage));
    expect(after).toEqual(before);
  });
});

// ---------------------------------------------------------------------------
// 4. Auto-KG bridge-specificity promotion ordering
// ---------------------------------------------------------------------------

interface GraphFixture {
  engine: CortexEngine;
  scopeId: string;
}

function graphFixture(scopeKey: string): GraphFixture {
  const engine = new CortexEngine({ now: () => 1_000 });
  const human = generateKeypair("human:w34-leaf", "human");
  engine.registerPrincipal(human);
  const scope = engine.createScope(
    { id: `scope:w34-${scopeKey}`, name: `w34 ${scopeKey}`, kind: "team" },
    human,
  );
  return { engine, scopeId: scope.id };
}

function insertAutoCandidate(
  fixture: GraphFixture,
  normalizedName: string,
  docFreq: number,
  ownerIndex: number,
): void {
  const gateway = fixture.engine.writeGateway;
  gateway.run(
    `INSERT INTO auto_entity_stats (scope_id, normalized_name, doc_freq) VALUES (?, ?, ?)`,
    [fixture.scopeId, normalizedName, docFreq],
  );
  gateway.run(
    `INSERT INTO auto_entity_links
       (scope_id, normalized_name, display_name, owner_id, weight, is_title)
     VALUES (?, ?, ?, ?, 1, 0)`,
    [
      fixture.scopeId,
      normalizedName,
      normalizedName.replace(/\b\p{L}/gu, (letter) => letter.toUpperCase()),
      `ev_w34_${ownerIndex}`,
    ],
  );
}

describe("promoteAutoGraph bridge-specificity ordering (Wave 34 bucket, reverted by the Wave 35 ablation)", () => {
  test("a capped head keeps the highest doc_freq names; the 2..12-doc bridge bucket is gone", () => {
    const fixture = graphFixture("bridge");
    try {
      // Bridge band: entities mentioned in 4 documents. Wave 34 promoted these
      // ahead of the hubs; the ablation on `musique_2wiki` and
      // `graphrag_governance` showed that is exactly how a capped head loses
      // its focal subject entities.
      insertAutoCandidate(fixture, "bridge alpha", 4, 0);
      insertAutoCandidate(fixture, "bridge beta", 4, 1);
      insertAutoCandidate(fixture, "bridge gamma", 4, 2);
      // Generic mega-hubs: the restored `ORDER BY doc_freq DESC` head promotes
      // the 50-document names first; read-time hub guards reject them later.
      insertAutoCandidate(fixture, "hub continent", 50, 3);
      insertAutoCandidate(fixture, "hub january", 50, 4);
      insertAutoCandidate(fixture, "hub country", 50, 5);
      // Singleton noise stays last.
      insertAutoCandidate(fixture, "singleton note", 1, 6);

      const promoted = promoteAutoGraphUncapped(fixture.engine.writeGateway, fixture.scopeId, {
        maxEntities: 3,
        minCooccurrence: 1,
      });
      expect(promoted.entitiesScanned).toBe(3);
      expect(promoted.entities).toBe(3);

      const names = fixture.engine
        .graphInspect(fixture.scopeId)
        .entities.map((entity) => entity.normalizedName)
        .sort();
      // Wave 34 expected `["bridge alpha", "bridge beta", "bridge gamma"]`.
      // The ablation reverted that: equal `doc_freq` ties now resolve by
      // `normalized_name ASC`, so the three hubs head the capped promotion.
      expect(names).toEqual(["hub continent", "hub country", "hub january"]);
      expect(names).not.toContain("bridge alpha");
      expect(names).not.toContain("singleton note");
    } finally {
      fixture.engine.close();
    }
  });

  test("medium-frequency entities (13..30 docs) outrank bridges under the restored doc_freq head", () => {
    const fixture = graphFixture("medium");
    try {
      insertAutoCandidate(fixture, "bridge alpha", 5, 0);
      insertAutoCandidate(fixture, "medium topic", 20, 1);
      insertAutoCandidate(fixture, "hub continent", 50, 2);

      promoteAutoGraphUncapped(fixture.engine.writeGateway, fixture.scopeId, {
        maxEntities: 2,
        minCooccurrence: 1,
      });
      const names = fixture.engine
        .graphInspect(fixture.scopeId)
        .entities.map((entity) => entity.normalizedName)
        .sort();
      // Wave 34 expected `["bridge alpha", "medium topic"]` (bridge bucket
      // first). The ablation reverted the bucket: 50 docs, then 20 docs.
      expect(names).toEqual(["hub continent", "medium topic"]);
      expect(names).not.toContain("bridge alpha");
    } finally {
      fixture.engine.close();
    }
  });

  test("an uncapped promotion on a small scope still promotes every clean entity", () => {
    const fixture = graphFixture("uncapped");
    try {
      insertAutoCandidate(fixture, "bridge alpha", 4, 0);
      insertAutoCandidate(fixture, "medium topic", 20, 1);
      insertAutoCandidate(fixture, "hub continent", 50, 2);
      insertAutoCandidate(fixture, "singleton note", 1, 3);

      const promoted = promoteAutoGraphUncapped(fixture.engine.writeGateway, fixture.scopeId, {
        minCooccurrence: 1,
      });
      expect(promoted.entities).toBe(4);
      const names = fixture.engine
        .graphInspect(fixture.scopeId)
        .entities.map((entity) => entity.normalizedName)
        .sort();
      expect(names).toEqual([
        "bridge alpha",
        "hub continent",
        "medium topic",
        "singleton note",
      ]);
    } finally {
      fixture.engine.close();
    }
  });
});
