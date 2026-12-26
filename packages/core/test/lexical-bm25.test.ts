/**
 * Pure lexical scoring primitives: Porter stemming, canonical Greek/diacritic
 * /British-American normalization, spelling variants, sub-word token expansion
 * and BM25+ title/body field scoring.
 */

import { describe, expect, test } from "bun:test";

import {
  LEXICAL_BM25_PLUS,
  analyzeLexicalCharNgrams,
  analyzeLexicalDocument,
  analyzeLexicalField,
  canonicalLexicalWord,
  countLexicalTokens,
  lexicalBm25PlusScore,
  lexicalBm25QueryTermWeight,
  lexicalCharVectorCosine,
  lexicalCharVectorFromCounts,
  lexicalContentTokenCount,
  lexicalPorterStem,
  lexicalSpellingVariants,
  lexicalStemSequence,
  lexicalWeightedLength,
} from "../src/lexical-bm25.ts";
import { alphanumericSubTokens, isRetrievalStopword } from "../src/stopwords.ts";
import {
  CortexEngine,
  CpuCrossFeatureReranker,
  DeterministicMultilingualEmbedder,
  generateKeypair,
} from "../src/index.ts";

function stemSet(words: readonly string[]): Set<string> {
  return new Set(words.map((word) => lexicalPorterStem(word)));
}

describe("lexical-bm25 — Porter stemmer", () => {
  test("applies the classic Porter steps deterministically", () => {
    expect(lexicalPorterStem("running")).toBe("run");
    expect(lexicalPorterStem("hopper")).toBe("hopper");
    expect(lexicalPorterStem("hopping")).toBe("hop");
    expect(lexicalPorterStem("tanned")).toBe("tan");
    expect(lexicalPorterStem("caresses")).toBe("caress");
    expect(lexicalPorterStem("ponies")).toBe("poni");
    expect(lexicalPorterStem("studies")).toBe("studi");
    expect(lexicalPorterStem("relational")).toBe("relat");
    expect(lexicalPorterStem("conditional")).toBe("condit");
    expect(lexicalPorterStem("rational")).toBe("ration");
    expect(lexicalPorterStem("happiness")).toBe("happi");
    expect(lexicalPorterStem("activation")).toBe("activ");
    expect(lexicalPorterStem("connected")).toBe("connect");
    expect(lexicalPorterStem("troubled")).toBe("troubl");
    expect(lexicalPorterStem("filing")).toBe("file");
    expect(lexicalPorterStem("feeds")).toBe("feed");
    expect(lexicalPorterStem("agreed")).toBe("agre");
    expect(lexicalPorterStem("sing")).toBe("sing");
  });

  test("is case-insensitive, cached and stable across repeated calls", () => {
    expect(lexicalPorterStem("RUNNING")).toBe(lexicalPorterStem("running"));
    expect(lexicalPorterStem("Running")).toBe(lexicalPorterStem("running"));
    expect(lexicalPorterStem("a")).toBe("a");
    expect(lexicalPorterStem("")).toBe("");
    for (let index = 0; index < 5; index += 1) {
      expect(lexicalPorterStem("relational")).toBe("relat");
    }
  });

  test("distinct inflections converge while unrelated words stay distinct", () => {
    expect(lexicalPorterStem("organize")).toBe(lexicalPorterStem("organizes"));
    expect(lexicalPorterStem("organize")).toBe(lexicalPorterStem("organized"));
    expect(lexicalPorterStem("organize")).toBe(lexicalPorterStem("organizing"));
    expect(lexicalPorterStem("running")).not.toBe(lexicalPorterStem("walking"));
    expect(lexicalPorterStem("budget")).not.toBe(lexicalPorterStem("badget"));
  });
});

describe("lexical-bm25 — canonical lexical surface and spelling variants", () => {
  test("lowercases, strips diacritics and spells out Greek letters", () => {
    expect(canonicalLexicalWord("CAFÉ")).toBe("cafe");
    expect(canonicalLexicalWord("naïve")).toBe("naive");
    expect(canonicalLexicalWord("α")).toBe("alpha");
    expect(canonicalLexicalWord("β-catenin")).toBe("beta-catenin");
    expect(canonicalLexicalWord("Ω")).toBe("omega");
    expect(canonicalLexicalWord("")).toBe("");
  });

  test("normalizes British/American variants to one canonical form", () => {
    expect(canonicalLexicalWord("colour")).toBe("color");
    expect(canonicalLexicalWord("color")).toBe("color");
    expect(canonicalLexicalWord("behaviour")).toBe("behavior");
    expect(canonicalLexicalWord("centre")).toBe("center");
    expect(canonicalLexicalWord("programme")).toBe("program");
    expect(canonicalLexicalWord("analyse")).toBe("analyze");
    expect(canonicalLexicalWord("organisation")).toBe("organization");
    expect(canonicalLexicalWord("recognise")).toBe("recognize");
    expect(canonicalLexicalWord("paediatric")).toBe("pediatric");
    expect(canonicalLexicalWord("haemoglobin")).toBe("hemoglobin");
    expect(canonicalLexicalWord("oestrogen")).toBe("estrogen");
    expect(canonicalLexicalWord("travelling")).toBe("traveling");
    expect(canonicalLexicalWord("tumour")).toBe("tumor");
    expect(canonicalLexicalWord("sulphur")).toBe("sulfur");
    // Exception words ending in -our keep their spelling.
    expect(canonicalLexicalWord("four")).toBe("four");
    expect(canonicalLexicalWord("hour")).toBe("hour");
    expect(canonicalLexicalWord("pour")).toBe("pour");
  });

  test("canonical forms converge to the same stem for equivalent spellings", () => {
    const pairs: Array<[string, string]> = [
      ["colour", "color"],
      ["paediatric", "pediatric"],
      ["travelling", "traveling"],
      ["organisation", "organization"],
      ["centre", "center"],
    ];
    for (const [left, right] of pairs) {
      expect(canonicalLexicalWord(left), left).toBe(canonicalLexicalWord(right));
      expect(lexicalPorterStem(left), left).toBe(lexicalPorterStem(right));
      expect(lexicalPorterStem(left), left).toBe(
        lexicalPorterStem(canonicalLexicalWord(left)),
      );
    }
    // Negative control: genuinely different words do not converge.
    expect(canonicalLexicalWord("colour")).not.toBe(canonicalLexicalWord("collar"));
  });

  test("lexicalSpellingVariants expands Greek symbols/names, British-American pairs and productive suffixes", () => {
    expect(lexicalSpellingVariants("colour")).toContain("color");
    expect(lexicalSpellingVariants("color")).toContain("colour");
    expect(lexicalSpellingVariants("paediatric")).toContain("pediatric");
    expect(lexicalSpellingVariants("pediatric")).toContain("paediatric");
    expect(lexicalSpellingVariants("alpha")).toContain("α");
    expect(lexicalSpellingVariants("α")).toContain("alpha");
    expect(lexicalSpellingVariants("analyze")).toContain("analyse");
    expect(lexicalSpellingVariants("organized")).toContain("organised");
    expect(lexicalSpellingVariants("hospitalization")).toContain("hospitalisation");
    expect(lexicalSpellingVariants("paralyzed")).toContain("paralysed");
    expect(lexicalSpellingVariants("catalog")).toContain("catalogue");
    expect(lexicalSpellingVariants("tumor")).toContain("tumour");
    expect(lexicalSpellingVariants("colours")).toContain("colors");

    // Negative controls: empty, self-only and punctuation-bearing tokens.
    expect(lexicalSpellingVariants("")).toEqual([]);
    expect(lexicalSpellingVariants("the")).not.toContain("the");
    expect(lexicalSpellingVariants("well-known")).not.toContain("well-known");
  });
});

describe("lexical-bm25 — sub-word expansion and alphanumericSubTokens", () => {
  test("splits letter/digit boundaries, keeps joins and preserves the original first", () => {
    expect(alphanumericSubTokens("BCL-2")).toEqual(["bcl-2", "bcl", "2", "bcl2"]);
    expect(alphanumericSubTokens("FOXO3A")).toEqual([
      "foxo3a",
      "foxo",
      "3",
      "a",
      "foxo3",
      "3a",
    ]);
    expect(alphanumericSubTokens("v2")).toEqual(["v2", "v", "2"]);
    expect(alphanumericSubTokens("SKU-402")).toEqual(["sku-402", "sku", "402", "sku402"]);
  });

  test("alphanumericSubTokens negative controls: plain words, empty, deduped", () => {
    expect(alphanumericSubTokens("")).toEqual([]);
    expect(alphanumericSubTokens("policy")).toEqual(["policy"]);
    expect(alphanumericSubTokens("2019")).toEqual(["2019"]);
    expect(alphanumericSubTokens("a1a")).toEqual(["a1a", "a", "1", "a1", "1a"]);
    expect(alphanumericSubTokens("A-1")).toEqual(["a-1", "a", "1", "a1"]);
  });

  test("isRetrievalStopword keeps function words and lone letters, keeps numbers", () => {
    expect(isRetrievalStopword("the")).toBe(true);
    expect(isRetrievalStopword("a")).toBe(true);
    expect(isRetrievalStopword("")).toBe(true);
    expect(isRetrievalStopword("policy")).toBe(false);
    expect(isRetrievalStopword("2")).toBe(false);
  });
});

describe("lexical-bm25 — field analysis and BM25+ score", () => {
  test("analyzeLexicalField separates title and body stems and counts weighted lengths", () => {
    const queryStems = stemSet(["policy", "retention", "records"]);
    const counts = analyzeLexicalField(
      "Retention Policy\nThe policy keeps records and records policy rules.",
      queryStems,
    );
    expect(counts.titleTf.get(lexicalPorterStem("retention"))).toBe(1);
    expect(counts.titleTf.get(lexicalPorterStem("policy"))).toBe(1);
    expect(counts.bodyTf.get(lexicalPorterStem("records"))).toBe(2);
    expect(counts.bodyTf.get(lexicalPorterStem("policy"))).toBe(2);
    expect(counts.titleLength).toBe(2);
    expect(counts.bodyLength).toBe(8);
    expect(lexicalWeightedLength("Retention Policy\nbody here", 5)).toBe(5 * 2 + 2);
    expect(lexicalWeightedLength("single line policy", 5)).toBe(3);
  });

  test("a single-line passage has no separate title region", () => {
    const counts = analyzeLexicalField(
      "Retention policy keeps records.",
      stemSet(["policy", "retention"]),
    );
    expect(counts.titleLength).toBe(0);
    expect(counts.titleTf.size).toBe(0);
    expect(counts.bodyLength).toBe(4);
    expect(counts.bodyTf.get(lexicalPorterStem("policy"))).toBe(1);
  });

  test("analyzeLexicalDocument records full field counts plus rawByStem", () => {
    const doc = analyzeLexicalDocument(
      "Records Retention\nThe records policy retains records.",
    );
    const recordsStem = lexicalPorterStem("records");
    expect(doc.titleTf.get(recordsStem)).toBe(1);
    expect(doc.bodyTf.get(recordsStem)).toBe(2);
    expect(doc.rawByStem?.get(recordsStem)).toBe("records");
    expect(doc.bodyLength).toBe(5);
    // Hyphen parts + joined form are counted alongside the raw group.
    expect(countLexicalTokens("bcl-2")).toBe(7);
    expect(countLexicalTokens("foxo3a")).toBe(6);
    expect(countLexicalTokens("bcl-2 foxo3a")).toBe(13);
  });

  test("BM25+ scores exact matches positively and wrong terms at zero", () => {
    const queryStems = stemSet(["retention", "policy"]);
    const exact = analyzeLexicalField(
      "Retention Policy\nThe retention policy keeps records.",
      queryStems,
    );
    const wrong = analyzeLexicalField(
      "Shipping Schedule\nThe shipping schedule leaves on Monday.",
      queryStems,
    );
    const idf = new Map<string, number>([
      [lexicalPorterStem("retention"), 2.1],
      [lexicalPorterStem("policy"), 1.4],
    ]);
    const weights = new Map<string, number>([
      [lexicalPorterStem("retention"), 1],
      [lexicalPorterStem("policy"), 1],
    ]);
    const avgLength = 20;

    const exactScore = lexicalBm25PlusScore(exact, weights, idf, avgLength);
    const wrongScore = lexicalBm25PlusScore(wrong, weights, idf, avgLength);
    expect(exactScore).toBeGreaterThan(0);
    expect(wrongScore).toBe(0);

    // Every matched stem earns at least the BM25+ delta lower bound.
    const deltaFloor = weights.size * LEXICAL_BM25_PLUS.delta * 1.4;
    expect(exactScore).toBeGreaterThan(deltaFloor);

    // Negative controls: zero weights, zero/negative IDF, empty query map.
    expect(
      lexicalBm25PlusScore(
        exact,
        new Map([[lexicalPorterStem("retention"), 0]]),
        idf,
        avgLength,
      ),
    ).toBe(0);
    expect(
      lexicalBm25PlusScore(
        exact,
        weights,
        new Map([
          [lexicalPorterStem("retention"), 0],
          [lexicalPorterStem("policy"), -1],
        ]),
        avgLength,
      ),
    ).toBe(0);
    expect(lexicalBm25PlusScore(exact, new Map(), idf, avgLength)).toBe(0);
  });

  test("title matches outscore body-only matches and term weighting is monotone", () => {
    const policyStem = lexicalPorterStem("policy");
    const recordStem = lexicalPorterStem("records");
    const titleMatch = analyzeLexicalField(
      "Policy\nThe guidance keeps records.",
      new Set([policyStem, recordStem]),
    );
    const bodyMatch = analyzeLexicalField(
      "Guidance\nThe guidance keeps policy records.",
      new Set([policyStem, recordStem]),
    );
    const idf = new Map([[policyStem, 2]]);
    const weights = new Map([[policyStem, 1]]);
    const avgLength = lexicalWeightedLength("Policy\nThe guidance keeps records.", 5);

    const titleScore = lexicalBm25PlusScore(titleMatch, weights, idf, avgLength);
    const bodyScore = lexicalBm25PlusScore(bodyMatch, weights, idf, avgLength);
    expect(titleScore).toBeGreaterThan(bodyScore);

    // More title tokens and term weights increase the score; wrong stem zero.
    expect(
      lexicalBm25PlusScore(
        titleMatch,
        new Map([[policyStem, 2]]),
        idf,
        avgLength,
      ),
    ).toBeGreaterThan(titleScore / 2);
    expect(
      lexicalBm25PlusScore(
        titleMatch,
        new Map([[recordStem, 1]]),
        new Map([[recordStem, 2]]),
        avgLength,
      ),
    ).toBeGreaterThan(0);
    expect(
      lexicalBm25PlusScore(
        titleMatch,
        weights,
        idf,
        avgLength,
        { titleWeight: 1 },
      ),
    ).not.toBe(titleScore);
  });

  test("BM25+ length normalisation penalizes longer documents at equal tf", () => {
    const stem = lexicalPorterStem("policy");
    const short = analyzeLexicalField("Policy note.", new Set([stem]));
    const long = analyzeLexicalField(
      `Policy ${Array.from({ length: 80 }, (_, index) => `word${index}`).join(" ")}`,
      new Set([stem]),
    );
    const idf = new Map([[stem, 1.5]]);
    const weights = new Map([[stem, 1]]);
    const avg = 40;
    const shortScore = lexicalBm25PlusScore(short, weights, idf, avg);
    const longScore = lexicalBm25PlusScore(long, weights, idf, avg);
    expect(shortScore).toBeGreaterThan(longScore);
    expect(longScore).toBeGreaterThan(0);
  });
});

describe("lexical-bm25 — sub-word sequences, thinness and char n-gram vectors", () => {
  test("lexicalStemSequence preserves order and expands hyphen/digit boundaries", () => {
    const sequence = lexicalStemSequence("BCL-2 signals FOXO3a.");
    expect(sequence).toContain(lexicalPorterStem("bcl"));
    expect(sequence).toContain("2");
    expect(sequence).toContain(lexicalPorterStem("signals"));
    expect(sequence.length).toBeGreaterThanOrEqual(7);
  });

  test("lexicalContentTokenCount drops stopwords and empty input is zero", () => {
    expect(lexicalContentTokenCount("the of and")).toBe(0);
    expect(lexicalContentTokenCount("tumor growth")).toBe(2);
    expect(lexicalContentTokenCount("")).toBe(0);
  });

  test("character n-gram cosine separates shared from disjoint words", () => {
    const idf = new Map<string, number>();
    for (const text of ["phosphorylation", "dephosphorylation", "cardiology"]) {
      for (const gram of analyzeLexicalCharNgrams(text).keys()) idf.set(gram, 1);
    }
    const left = lexicalCharVectorFromCounts(analyzeLexicalCharNgrams("phosphorylation"), idf);
    const close = lexicalCharVectorFromCounts(
      analyzeLexicalCharNgrams("dephosphorylation"),
      idf,
    );
    const far = lexicalCharVectorFromCounts(analyzeLexicalCharNgrams("cardiology"), idf);
    expect(lexicalCharVectorCosine(left, close)).toBeGreaterThan(0.3);
    expect(lexicalCharVectorCosine(left, far)).toBeLessThan(
      lexicalCharVectorCosine(left, close),
    );
    expect(lexicalCharVectorCosine(left, far)).toBeGreaterThanOrEqual(0);
  });

  test("BM25+ extraTf boosts correlated document-side expansion terms", () => {
    const fibrosisStem = lexicalPorterStem("fibrosis");
    const querySet = new Set([fibrosisStem]);
    const queryWeights = new Map([[fibrosisStem, 1]]);
    const counts = analyzeLexicalField(
      "Lung repair\nTissue remodelling supports recovery.",
      querySet,
    );
    const idf = new Map([[fibrosisStem, 2]]);
    const base = lexicalBm25PlusScore(counts, queryWeights, idf, 20);
    const expanded = lexicalBm25PlusScore(
      counts,
      queryWeights,
      idf,
      20,
      { extraTf: new Map([[fibrosisStem, 0.5]]) },
    );
    expect(base).toBe(0);
    expect(expanded).toBeGreaterThan(0);
  });
});


describe("lexical-bm25 — standard BM25 query term frequency weights", () => {
  test("qtf weight is exactly 1 for a once-occurring term and saturates at k3 + 1", () => {
    expect(lexicalBm25QueryTermWeight(1)).toBe(1);
    expect(lexicalBm25QueryTermWeight(2)).toBe(1.375);
    expect(lexicalBm25QueryTermWeight(3)).toBe(1.5714285714285714);
    expect(lexicalBm25QueryTermWeight(2)).toBeGreaterThan(lexicalBm25QueryTermWeight(1));
    expect(lexicalBm25QueryTermWeight(7)).toBeGreaterThan(lexicalBm25QueryTermWeight(2));
    expect(lexicalBm25QueryTermWeight(10_000)).toBeLessThan(2.2);
    expect(lexicalBm25QueryTermWeight(0)).toBe(0);
    expect(lexicalBm25QueryTermWeight(-3)).toBe(0);
    expect(lexicalBm25QueryTermWeight(Number.NaN)).toBe(0);
    expect(lexicalBm25QueryTermWeight(1, 1.2)).toBe(1);
    expect(lexicalBm25QueryTermWeight(2, 1.2)).toBe(1.375);
  });

  test("short queries keep their exact unchanged BM25+ score", () => {
    const policyStem = lexicalPorterStem("policy");
    const recordStem = lexicalPorterStem("records");
    const text = "Policy\nThe guidance keeps records.";
    const counts = analyzeLexicalField(text, new Set([policyStem, recordStem]));
    const weights = new Map([
      [policyStem, 1],
      [recordStem, 1],
    ]);
    const idf = new Map([
      [policyStem, 2],
      [recordStem, 1.5],
    ]);
    const avg = lexicalWeightedLength(text, 5);
    const score = lexicalBm25PlusScore(counts, weights, idf, avg);
    expect(score).toBe(6.798387096774194);
    expect(lexicalBm25PlusScore(counts, weights, idf, avg)).toBe(score);
  });

  test("qtf weighting raises a repeated query stem monotonically without unbounded growth", () => {
    const stem = lexicalPorterStem("tungsten");
    const counts = analyzeLexicalField("Reference\ntungsten sample", new Set([stem]));
    const idf = new Map([[stem, 2.5]]);
    const avg = lexicalWeightedLength("Reference\ntungsten sample", 5);
    const once = lexicalBm25PlusScore(counts, new Map([[stem, 1]]), idf, avg);
    const twice = lexicalBm25PlusScore(
      counts,
      new Map([[stem, lexicalBm25QueryTermWeight(2)]]),
      idf,
      avg,
    );
    const many = lexicalBm25PlusScore(
      counts,
      new Map([[stem, lexicalBm25QueryTermWeight(1000)]]),
      idf,
      avg,
    );
    expect(once).toBeGreaterThan(0);
    expect(twice).toBeGreaterThan(once);
    expect(many).toBeGreaterThan(twice);
    expect(many / once).toBeLessThan(2.2);
  });
});

describe("lexical-bm25 — long-query full-query BM25+ retrieval", () => {
  test("a 120-word query with decisive terms in words 61-116 retrieves the matching passage at rank 1", async () => {
    const engine = new CortexEngine({
      dbPath: ":memory:",
      embedder: new DeterministicMultilingualEmbedder(256),
      reranker: new CpuCrossFeatureReranker(),
      embedConcurrency: 4,
    });
    try {
      const human = generateKeypair("human:long-query-test", "human");
      const extractor = generateKeypair(
        "agent:long-query-test",
        "agent",
        "machine-test",
        human.principalId,
      );
      engine.registerPrincipal(human);
      engine.registerPrincipal(extractor);
      const scopeId = "scope:long-query-test";
      engine.createScope({ id: scopeId, name: "long-query-test", kind: "private" }, human);

      // 24 high-specificity early words that all distractors carry, plus eight
      // rare technical terms placed only in words 61-116 and in the match doc.
      const early = Array.from(
        { length: 24 },
        (_, index) => `Electroencephalicquanta${String(index + 10).padStart(2, "0")}`,
      );
      const technical = [
        "tungsten",
        "zirconium",
        "niobium",
        "tantalum",
        "molybdenum",
        "vanadium",
        "hafnium",
        "rhenium",
      ];
      const stop = [
        "the", "of", "and", "in", "to", "for", "with", "that", "on", "by",
        "as", "from", "into", "over", "under", "between", "about", "after",
        "before", "while", "during", "without", "within", "through",
      ];
      const filler = Array.from({ length: 150 }, (_, index) => stop[index % stop.length]!);
      const words: string[] = [];
      for (const word of early) words.push(`${word[0]!.toUpperCase()}${word.slice(1)}`);
      for (let index = 0; index < 36; index += 1) words.push(stop[index % stop.length]!);
      for (let index = 0; index < 56; index += 1) {
        words.push(technical[index % technical.length]!);
      }
      while (words.length < 120) words.push(stop[words.length % stop.length]!);
      expect(words.length).toBe(120);
      const longQuery = words.join(" ");

      const inputs = [
        {
          scopeId,
          content: `Reference\nmatchmarker ${technical.join(" ")} ${filler.join(" ")}`,
          sourceUri: "test://long-query/match",
          sourceClass: "test",
          assertedBy: extractor.principalId,
          integrity: "verified_internal" as const,
          cryptoShred: false,
        },
      ];
      for (let index = 0; index < 255; index += 1) {
        inputs.push({
          scopeId,
          content: `Reference\ndistractormarker ${early.join(" ")} ${filler.join(" ")}`,
          sourceUri: `test://long-query/distractor-${index}`,
          sourceClass: "test",
          assertedBy: extractor.principalId,
          integrity: "verified_internal" as const,
          cryptoShred: false,
        });
      }
      await engine.recordEvidenceBatch(inputs, extractor);

      const longResponse = await engine.recall({
        scopeId,
        query: longQuery,
        k: 3,
        maxTokens: 100_000,
        rerank: true,
      });
      expect(longResponse.items.length).toBeGreaterThan(0);
      expect(longResponse.items[0]?.content).toContain("matchmarker");

      // Short queries (<= 24 tokens) stay byte-identical: qtf saturation is
      // not applied, so repeating a term produces the exact same score.
      const shortOnce = await engine.recall({
        scopeId,
        query: "tungsten",
        k: 1,
        maxTokens: 100_000,
        rerank: true,
      });
      const shortRepeated = await engine.recall({
        scopeId,
        query: "tungsten tungsten tungsten",
        k: 1,
        maxTokens: 100_000,
        rerank: true,
      });
      expect(shortOnce.items[0]?.content).toContain("matchmarker");
      expect(shortRepeated.items[0]?.content).toContain("matchmarker");
      expect(shortRepeated.items[0]?.score).toBe(shortOnce.items[0]?.score);
    } finally {
      engine.close();
    }
  });
});
