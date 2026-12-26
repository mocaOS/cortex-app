/**
 * Structure-aware segmentation, fielded MaxP scoring, and bounded
 * co-occurrence expansion: positive and adversarial unit tests.
 */

import { describe, expect, test } from "bun:test";

import {
  DEFAULT_MAXP_WEIGHTS,
  expandRecallCandidatesWithCooccurrence,
  scoreDocumentMaxP,
  segmentMaxPDocumentPassages,
  segmentStructuredPassages,
  verifyPassageLocators,
  verifyStructuredPassageLocators,
  type CooccurrenceCorpusIndex,
  type MaxPDocumentPassage,
  type MaxPCorpusStats,
  type StructuredPassage,
} from "../src/p66-structure-maxp.ts";

function deepJson(value: unknown): string {
  return JSON.stringify(value);
}

describe("segmentStructuredPassages", () => {
  const markdown = [
    "# Clinical Report",
    "",
    "## Methods",
    "",
    "First sentence here. Second sentence follows!",
    "",
    "```ts",
    "const a = 1;",
    "",
    "# not a heading inside code",
    "const b = 2;",
    "```",
    "",
    "### Assay",
    "",
    "Deep assay sentence.",
    "",
    "## Results",
    "",
    "Final sentence.",
  ].join("\n");

  test("splits along headings, paragraphs, sentences, and code blocks with exact locators", () => {
    const passages = segmentStructuredPassages(markdown, {
      title: "Clinical Report",
      maxChars: 45,
      overlapChars: 0,
    });
    expect(passages.length).toBeGreaterThan(4);
    for (const passage of passages) {
      expect(passage.title).toBe("Clinical Report");
      expect(passage.text).toBe(markdown.slice(passage.startOffset, passage.endOffset));
    }
    const verification = verifyStructuredPassageLocators(markdown, passages);
    expect(verification).toEqual({ valid: true, errors: [] });
    expect(verifyPassageLocators(markdown, passages).valid).toBe(true);

    // Heading path hierarchy and the code-block interior heading ignored.
    const methodsHeading = passages.find((passage) =>
      passage.text.includes("## Methods"),
    );
    expect(methodsHeading?.headingPath).toEqual(["Clinical Report", "Methods"]);
    const assay = passages.find((passage) => passage.text.includes("Deep assay sentence."));
    expect(assay?.headingPath).toEqual(["Clinical Report", "Methods", "Assay"]);
    const results = passages.find((passage) => passage.text.includes("Final sentence."));
    expect(results?.headingPath).toEqual(["Clinical Report", "Results"]);

    // The fenced code block (including the blank line and "# not a heading") is atomic.
    const codePassages = passages.filter((passage) => passage.text.includes("const a = 1;"));
    expect(codePassages.length).toBe(1);
    const codePassage = codePassages[0]!;
    expect(codePassage.kind).toBe("code");
    expect(codePassage.text).toContain("# not a heading inside code");
    expect(codePassage.text).toContain("const b = 2;");
    expect(codePassage.text.startsWith("```ts")).toBe(true);
    expect(codePassage.text.endsWith("```")).toBe(true);
    expect(codePassage.headingPath).toEqual(["Clinical Report", "Methods"]);

    // Every passage boundary is on whitespace or a document edge (no word cut).
    for (const passage of passages) {
      if (passage.startOffset > 0) {
        expect(/\s/u.test(markdown[passage.startOffset - 1]!)).toBe(true);
      }
      if (passage.endOffset < markdown.length) {
        expect(/\s/u.test(markdown[passage.endOffset]!)).toBe(true);
      }
    }
  });

  test("carries bounded whole-unit overlap within a section with exact slice text", () => {
    const text = "Alpha one. Beta two. Gamma three. Delta four. Epsilon five.";
    const passages = segmentStructuredPassages(text, { maxChars: 30, overlapChars: 12 });
    expect(passages.length).toBeGreaterThan(1);
    expect(passages.some((passage, index) =>
      index > 0 && passage.startOffset < passages[index - 1]!.endOffset,
    )).toBe(true);
    for (const passage of passages) {
      expect(passage.text).toBe(text.slice(passage.startOffset, passage.endOffset));
      expect(passage.text.length).toBeLessThanOrEqual(30);
    }
    for (const sentence of ["Alpha one.", "Beta two.", "Gamma three.", "Delta four.", "Epsilon five."]) {
      expect(passages.some((passage) => passage.text.includes(sentence))).toBe(true);
    }
    expect(verifyStructuredPassageLocators(text, passages).valid).toBe(true);
  });

  test("never splits an oversized sentence or fenced code block", () => {
    const longSentence =
      "This single sentence deliberately exceeds the tiny character budget while staying one complete grammatical unit.";
    const sentencePassages = segmentStructuredPassages(longSentence, { maxChars: 20 });
    expect(sentencePassages.length).toBe(1);
    expect(sentencePassages[0]!.text).toBe(longSentence);
    expect(sentencePassages[0]!.text.length).toBeGreaterThan(20);

    const longCode = [
      "# Section",
      "",
      "```python",
      "def very_long_function_name():",
      "    value = 1",
      "    return value + 2",
      "```",
    ].join("\n");
    const codePassages = segmentStructuredPassages(longCode, { maxChars: 25 });
    const code = codePassages.find((passage) => passage.kind === "code");
    expect(code).toBeDefined();
    expect(code!.text).toContain("def very_long_function_name():");
    expect(code!.text).toContain("return value + 2");
    expect(code!.text.length).toBeGreaterThan(25);
    expect(code!.headingPath).toEqual(["Section"]);
    expect(verifyStructuredPassageLocators(longCode, codePassages).valid).toBe(true);
  });

  test("accepts explicit headings (strings and offsets) and handles empty input", () => {
    const text = "Overview\n\nFirst body sentence.\n\nDetails\n\nSecond body sentence.";
    const passages = segmentStructuredPassages(text, {
      headings: [{ text: "Overview", level: 1 }, { text: "Details", level: 2 }],
      maxChars: 40,
    });
    const first = passages.find((passage) => passage.text.includes("First body sentence."));
    const second = passages.find((passage) => passage.text.includes("Second body sentence."));
    expect(first?.headingPath).toEqual(["Overview"]);
    expect(second?.headingPath).toEqual(["Overview", "Details"]);
    expect(verifyStructuredPassageLocators(text, passages).valid).toBe(true);

    const detailsOffset = text.indexOf("Details");
    const offsetPassages = segmentStructuredPassages(text, {
      headings: [{ text: "Details", level: 1, startOffset: detailsOffset }],
      maxChars: 100,
    });
    const offsetSecond = offsetPassages.find((passage) =>
      passage.text.includes("Second body sentence."),
    );
    expect(offsetSecond?.headingPath).toEqual(["Details"]);

    expect(segmentStructuredPassages("", { title: "Empty" })).toEqual([]);
    expect(segmentStructuredPassages("   \n\n  ", { maxChars: 10 })).toEqual([]);
  });

  test("verifier rejects tampered offsets, text, and heading paths", () => {
    const text = "One. Two. Three.";
    const passages = segmentStructuredPassages(text, { maxChars: 12 });
    const broken: StructuredPassage = { ...passages[0]!, endOffset: passages[0]!.endOffset + 1 };
    const result = verifyStructuredPassageLocators(text, [broken]);
    expect(result.valid).toBe(false);
    expect(result.errors.length).toBeGreaterThan(0);

    const badHeading = { ...passages[0]!, headingPath: [123 as unknown as string] };
    expect(verifyStructuredPassageLocators(text, [badHeading]).valid).toBe(false);
  });
});

describe("scoreDocumentMaxP", () => {
  const filler =
    "ordinary unrelated background prose about scheduling and inventory records ".repeat(4);
  const pad = Array.from({ length: 6 }, (_, index) => `Padding paragraph ${index} ${filler}`);

  const relevantBuried = [
    `Padding 0 ${filler}`,
    ...pad.slice(1, 3),
    "Targeted kinase inhibition reduced amyloid plaque deposition markedly in tissue.",
    ...pad.slice(3),
  ];
  const dilutedDistractor = [
    `Kinase signaling review ${filler}`,
    `Kinase activity was measured. Amyloid levels were noted. Plaque counts were collected. ${filler}`,
    ...pad.slice(0, 4),
  ];
  const corpusStats: MaxPCorpusStats = {
    documentCount: 100,
    averageBodyLength: 250,
    averagePassageLength: 80,
    averageTitleLength: 4,
    averageHeadingLength: 4,
    documentFrequency: new Map([
      ["kinas", 10],
      ["amyloid", 8],
      ["plaqu", 6],
    ]),
  };
  const query = ["kinase", "amyloid", "plaque"];
  const asPassages = (texts: readonly string[]): MaxPDocumentPassage[] =>
    texts.map((text) => ({ text, headingPath: ["Report"] }));

  test("MaxP rescues a relevant passage buried deep in a long document", () => {
    const passedStats = JSON.stringify({
      documentCount: corpusStats.documentCount,
      averageBodyLength: corpusStats.averageBodyLength,
      averagePassageLength: corpusStats.averagePassageLength,
      averageTitleLength: corpusStats.averageTitleLength,
      averageHeadingLength: corpusStats.averageHeadingLength,
      documentFrequency: [...corpusStats.documentFrequency as Map<string, number>],
    });
    const queryCopy = [...query];

    const relevant = scoreDocumentMaxP(query, asPassages(relevantBuried), corpusStats);
    const distractor = scoreDocumentMaxP(query, asPassages(dilutedDistractor), corpusStats);

    // Buried passage is selected, not a shallow padding passage.
    expect(relevant.bestPassageIndex).toBe(3);
    expect(relevant.passageCount).toBe(7);
    expect(relevant.passageScores[3]).toBeGreaterThan(relevant.passageScores[0]!);
    expect(relevant.matchedTerms.length).toBe(3);
    expect(relevant.bestPassageScore).toBeGreaterThan(relevant.docScore);

    // Without MaxP the long relevant document loses on length-diluted doc BM25...
    const docOnlyRelevant = scoreDocumentMaxP(query, asPassages(relevantBuried), corpusStats, {
      bestPassage: 0,
      beta: 1,
    });
    const docOnlyDistractor = scoreDocumentMaxP(query, asPassages(dilutedDistractor), corpusStats, {
      bestPassage: 0,
      beta: 1,
    });
    expect(docOnlyDistractor.score).toBeGreaterThan(docOnlyRelevant.score);
    expect(docOnlyRelevant.score).toBeCloseTo(docOnlyRelevant.docScore, 10);

    // ...while MaxP flips the ranking to the document with concentrated evidence.
    expect(relevant.score).toBeGreaterThan(distractor.score);
    expect(relevant.score).toBeCloseTo(
      relevant.bestPassageScore + relevant.beta * relevant.docScore,
      10,
    );

    // Inputs are untouched and results are deterministic.
    expect(query).toEqual(queryCopy);
    expect(
      JSON.stringify({
        documentCount: corpusStats.documentCount,
        averageBodyLength: corpusStats.averageBodyLength,
        averagePassageLength: corpusStats.averagePassageLength,
        averageTitleLength: corpusStats.averageTitleLength,
        averageHeadingLength: corpusStats.averageHeadingLength,
        documentFrequency: [...corpusStats.documentFrequency as Map<string, number>],
      }),
    ).toBe(passedStats);
    expect(
      deepJson(scoreDocumentMaxP(query, asPassages(relevantBuried), corpusStats)),
    ).toBe(deepJson(relevant));
  });

  test("fields title, heading, and body with independent BM25+ weights", () => {
    const stats: MaxPCorpusStats = {
      documentCount: 20,
      averageTitleLength: 2,
      averageHeadingLength: 3,
      averageBodyLength: 10,
      averagePassageLength: 10,
      documentFrequency: new Map([["kinas", 4]]),
    };
    const titleHit = scoreDocumentMaxP(["kinase"], [{ text: "unrelated body words", title: "Kinase" }], stats);
    const bodyHit = scoreDocumentMaxP(["kinase"], [{ text: "unrelated title kinase", title: "Other" }], stats);
    const headingHit = scoreDocumentMaxP(
      ["kinase"],
      [{ text: "plain body tokens", headingPath: ["Methods", "Kinase assay"] }],
      stats,
    );
    expect(titleHit.fieldScores.title).toBeGreaterThan(0);
    expect(titleHit.fieldScores.body).toBe(0);
    expect(bodyHit.fieldScores.body).toBeGreaterThan(0);
    expect(titleHit.score).toBeGreaterThan(bodyHit.score);
    expect(headingHit.fieldScores.heading).toBeGreaterThan(0);
    expect(headingHit.score).toBeGreaterThan(bodyHit.score);

    // Direct IDF map takes precedence; zero IDF suppresses the term.
    const zeroIdf = scoreDocumentMaxP(
      ["kinase"],
      [{ text: "kinase", title: "Kinase" }],
      { documentCount: 10, idf: new Map([["kinas", 0]]) },
    );
    expect(zeroIdf.score).toBe(0);
    expect(zeroIdf.matchedTerms).toEqual(["kinas"]);

    // Weight aliases and sanitised non-finite values.
    const aliased = scoreDocumentMaxP(
      ["kinase"],
      [{ text: "kinase", title: "Kinase" }],
      stats,
      { titleWeight: 2, headingWeight: 1, bodyWeight: 1, beta: 0.5, k1: Number.NaN },
    );
    expect(aliased.weights.title).toBe(2);
    expect(aliased.weights.k1).toBe(DEFAULT_MAXP_WEIGHTS.k1);
    expect(aliased.fieldScores.title).toBeGreaterThan(0);
  });

  test("short exact documents do not regress against padded distractors", () => {
    const stats: MaxPCorpusStats = {
      documentCount: 50,
      averageBodyLength: 120,
      averagePassageLength: 40,
      averageTitleLength: 4,
      averageHeadingLength: 4,
      documentFrequency: new Map([
        ["inhibitor", 8],
        ["daily", 5],
        ["padded", 20],
      ]),
    };
    const shortExact: MaxPDocumentPassage[] = [
      {
        title: "Dosing Guide",
        headingPath: ["Protocol"],
        text: "Give the inhibitor once daily after breakfast.",
      },
    ];
    const longPadded: MaxPDocumentPassage[] = [
      { title: "Review", headingPath: ["Background"], text: `inhibitor ${"padded ".repeat(80)}` },
      { title: "Review", headingPath: ["Background"], text: "inhibitor ".repeat(20) },
    ];
    const shortScore = scoreDocumentMaxP(["inhibitor", "daily"], shortExact, stats);
    const longScore = scoreDocumentMaxP([
      "inhibitor",
      "daily",
    ], longPadded, stats);
    expect(shortScore.score).toBeGreaterThan(longScore.score);
    expect(shortScore.bestPassageIndex).toBe(0);
    expect(shortScore.matchedTerms.length).toBe(2);
  });

  test("handles empty, unmatched, and malformed inputs without throwing", () => {
    const noPassages = scoreDocumentMaxP(["kinase"], [], {});
    expect(noPassages.score).toBe(0);
    expect(noPassages.bestPassageIndex).toBe(-1);
    expect(noPassages.passageCount).toBe(0);

    const noMatch = scoreDocumentMaxP(["zebrafish"], [{ text: "kinase pathway" }], {});
    expect(noMatch.score).toBe(0);
    expect(noMatch.bestPassageIndex).toBe(0);
    expect(noMatch.matchedTerms).toEqual([]);

    const emptyQuery = scoreDocumentMaxP([], [{ text: "kinase" }], {});
    expect(emptyQuery.score).toBe(0);

    const malformed = scoreDocumentMaxP(
      new Map([["kinase", Number.NaN], ["amyloid", 2]]),
      [{ text: "amyloid words" }],
      {
        documentCount: Number.NaN,
        averagePassageLength: Number.NaN,
        documentFrequency: { amyloid: Number.NaN, kinase: 1 },
      },
      { title: Number.NaN, beta: -5 },
    );
    expect(Number.isFinite(malformed.score)).toBe(true);
    expect(malformed.score).toBeGreaterThanOrEqual(0);
    expect(malformed.beta).toBeCloseTo(DEFAULT_MAXP_WEIGHTS.beta, 10);
  });
});

describe("expandRecallCandidatesWithCooccurrence", () => {
  const docs = [
    { id: "d1", terms: ["dyspnea", "orthopnea", "paroxysmal", "patient", "commonterm"] },
    { id: "d2", terms: ["dyspnea", "nocturnal", "orthopnea", "patient"] },
    { id: "d3", terms: ["dyspnea", "nocturnal", "rarespasm", "patient"] },
    { id: "d4", terms: ["dyspnea", "paroxysmal", "commonterm", "patient"] },
    { id: "d5", terms: ["dyspnea", "commonterm", "patient"] },
  ];
  const index: CooccurrenceCorpusIndex = {
    documentCount: 5,
    documents: docs,
  };
  const options = {
    maxExpansionTerms: 4,
    minDocFreq: 2,
    maxDocFreqRatio: 0.5,
  };

  test("expands sparse domain queries with bounded, filtered co-occurrence terms", () => {
    const snapshot = deepJson(docs);
    const query = ["dyspnea"];
    const result = expandRecallCandidatesWithCooccurrence(query, index, options);
    expect(result.suppressed).toBe(false);
    expect(result.applied).toBe(true);
    expect(result.queryTerms).toEqual(["dyspnea"]);
    expect(result.expansionTerms.length).toBe(3);
    expect(result.expansionTerms.length).toBeLessThanOrEqual(options.maxExpansionTerms);
    expect(result.expansionTerms).not.toContain("dyspnea");
    expect(result.expansionTerms).not.toContain("rarespasm"); // docFreq 1 < minDocFreq
    expect(result.expansionTerms).not.toContain("commonterm"); // df ratio 1 > 0.5

    const surfaces = result.expandedTerms.map((candidate) => candidate.surface);
    expect(surfaces).toContain("orthopnea");
    expect(surfaces).toContain("nocturnal");
    expect(surfaces).toContain("paroxysmal");

    for (const candidate of result.expandedTerms) {
      expect(candidate.score).toBeGreaterThan(0);
      expect(candidate.score).toBeLessThanOrEqual(1);
      expect(candidate.weight).toBeGreaterThan(0);
      expect(candidate.weight).toBeLessThanOrEqual(0.35);
      expect(candidate.documentFrequency).toBeGreaterThanOrEqual(2);
      expect(candidate.docFreqRatio).toBeLessThanOrEqual(0.5);
      expect(candidate.anchors).toContain("dyspnea");
    }
    // Sorted descending and deterministic.
    for (let index = 1; index < result.expandedTerms.length; index += 1) {
      expect(result.expandedTerms[index - 1]!.rawScore).toBeGreaterThanOrEqual(
        result.expandedTerms[index]!.rawScore,
      );
    }
    expect(result.candidates).toEqual(result.expandedTerms);
    expect(result.expandedQueryTerms).toEqual(["dyspnea", ...result.expansionTerms]);
    expect(deepJson(docs)).toBe(snapshot);
    expect(expandRecallCandidatesWithCooccurrence(query, index, options)).toEqual(result);
  });

  test("supports postings-only indexes and explicit co-occurrence maps", () => {
    const postingsIndex: CooccurrenceCorpusIndex = {
      documentCount: 8,
      postings: new Map<string, readonly string[]>([
        ["dyspnea", ["d1", "d2", "d3", "d4"]],
        ["orthopnea", ["d1", "d2", "d3"]],
        ["nocturnal", ["d1", "d2"]],
        ["commonterm", ["d1", "d2", "d3", "d4"]],
      ]),
    };
    const postingsResult = expandRecallCandidatesWithCooccurrence(["dyspnea"], postingsIndex, {
      maxExpansionTerms: 5,
      minDocFreq: 2,
      maxDocFreqRatio: 0.45,
    });
    expect(postingsResult.applied).toBe(true);
    const postingsSurfaces = postingsResult.expandedTerms.map((candidate) => candidate.surface);
    expect(postingsSurfaces).not.toContain("commonterm");
    expect(postingsSurfaces.length).toBeGreaterThanOrEqual(2);
    expect(postingsSurfaces).toContain("nocturnal");

    const explicitIndex: CooccurrenceCorpusIndex = {
      documentCount: 100,
      cooccurrence: {
        dyspnea: { orthopnea: 7, rareterm: 1, genericterm: 50 },
      },
      documentFrequency: {
        dyspnea: 10,
        orthopnea: 6,
        rareterm: 1,
        genericterm: 40,
      },
    };
    const explicitResult = expandRecallCandidatesWithCooccurrence(["dyspnea"], explicitIndex, {
      minDocFreq: 2,
      maxDocFreqRatio: 0.35,
    });
    expect(explicitResult.expansionTerms).toEqual(["orthopnea"]);
    expect(explicitResult.expandedTerms[0]!.surface).toBe("orthopnea");
  });

  test("co-occurrence window limits distant spurious neighbors", () => {
    const farDoc = {
      id: "d1",
      terms: [
        "dyspnea",
        "nearby",
        "alpha",
        "beta",
        "gamma",
        "delta",
        "epsilon",
        "zeta",
        "eta",
        "theta",
        "faraway",
      ],
    };
    const result = expandRecallCandidatesWithCooccurrence(["dyspnea"], {
      documentCount: 5,
      documents: [farDoc],
    }, {
      minDocFreq: 1,
      maxDocFreqRatio: 0.5,
      maxExpansionTerms: 10,
      windowSize: 2,
      minTermLength: 3,
    });
    const surfaces = result.expandedTerms.map((candidate) => candidate.surface);
    expect(surfaces).toContain("nearby");
    expect(surfaces).not.toContain("faraway");
  });

  test("suppresses exact-claim queries while still expanding sparse medical queries", () => {
    const quoted = expandRecallCandidatesWithCooccurrence(['"exact released dose"'], index, options);
    expect(quoted.suppressed).toBe(true);
    expect(quoted.suppressedReason).toBe("quoted_phrase");
    expect(quoted.expandedTerms).toEqual([]);
    expect(quoted.applied).toBe(false);

    const quantity = expandRecallCandidatesWithCooccurrence(["4", "mg"], index, options);
    expect(quantity.suppressed).toBe(true);
    expect(quantity.suppressedReason).toBe("numeric_quantity");
    expect(quantity.expandedTerms).toEqual([]);

    const version = expandRecallCandidatesWithCooccurrence(["v2.1.5"], index, options);
    expect(version.suppressed).toBe(true);
    expect(version.suppressedReason).toBe("version_literal");

    const identifier = expandRecallCandidatesWithCooccurrence(["p66-structure-maxp"], index, options);
    expect(identifier.suppressed).toBe(true);
    expect(identifier.suppressedReason).toBe("single_exact_identifier");

    const medical = expandRecallCandidatesWithCooccurrence(["dyspnea"], index, options);
    expect(medical.isExactClaimQuery).toBe(false);
    expect(medical.suppressed).toBe(false);
    expect(medical.applied).toBe(true);
  });

  test("bounded options, stopword/noise guards, array indexes, and malformed inputs", () => {
    const bounded = expandRecallCandidatesWithCooccurrence(["dyspnea"], docs, {
      maxExpansionTerms: 1000,
      minDocFreq: 0,
      maxDocFreqRatio: 5,
      windowSize: 1000,
      minTermLength: 0,
      maxExpansionWeightRatio: 9,
    });
    expect(bounded.options.maxExpansionTerms).toBe(64);
    expect(bounded.options.minDocFreq).toBe(1);
    expect(bounded.options.maxDocFreqRatio).toBe(1);
    expect(bounded.options.windowSize).toBe(128);
    expect(bounded.options.minTermLength).toBe(2);
    expect(bounded.options.maxExpansionWeightRatio).toBe(1);
    expect(bounded.expandedTerms.length).toBeLessThanOrEqual(5);

    const zeroMax = expandRecallCandidatesWithCooccurrence(["dyspnea"], index, {
      maxExpansionTerms: 0,
    });
    expect(zeroMax.applied).toBe(false);
    expect(zeroMax.expandedTerms).toEqual([]);

    const stopwords = expandRecallCandidatesWithCooccurrence(["the", "and"], index, options);
    expect(stopwords.applied).toBe(false);
    expect(stopwords.anchors).toEqual([]);
    expect(stopwords.expandedTerms).toEqual([]);

    const noisyDocs = [
      { id: "n1", terms: ["dyspnea", "123", "table", "nearby", "nearby"] },
      { id: "n2", terms: ["dyspnea", "123", "table", "nearby"] },
    ];
    const noisy = expandRecallCandidatesWithCooccurrence(
      ["dyspnea"],
      { documentCount: 5, documents: noisyDocs },
      {
        minDocFreq: 1,
        maxDocFreqRatio: 0.9,
        maxExpansionTerms: 20,
      },
    );
    const noisySurfaces = noisy.expandedTerms.map((candidate) => candidate.surface);
    expect(noisySurfaces).toContain("nearby");
    expect(noisySurfaces).not.toContain("123");
    expect(noisySurfaces).not.toContain("table");
    for (const candidate of noisy.expandedTerms) {
      expect(/\p{L}/u.test(candidate.term)).toBe(true);
      expect(candidate.term).not.toBe("the");
    }

    const emptyResult = expandRecallCandidatesWithCooccurrence([], {});
    expect(emptyResult.applied).toBe(false);
    expect(emptyResult.suppressed).toBe(false);
    expect(emptyResult.documentCount).toBe(1);
  });
});

describe("segmentMaxPDocumentPassages", () => {
  test("splits title and sentences with title context", () => {
    const passages = segmentMaxPDocumentPassages(
      "Lung fibrosis\nMetformin reverses fibrosis. AMPK activation is required.",
    );
    expect(passages.length).toBe(2);
    expect(passages[0]?.title).toBe("Lung fibrosis");
    expect(passages[0]?.text).toContain("Metformin");
    expect(passages[1]?.text).toContain("AMPK");
  });

  test("caps passage count and handles empty input", () => {
    expect(segmentMaxPDocumentPassages("")).toEqual([]);
    const passages = segmentMaxPDocumentPassages(
      "Title\nOne. Two. Three. Four.",
      { maxPassages: 2 },
    );
    expect(passages.length).toBeLessThanOrEqual(2);
  });
});
