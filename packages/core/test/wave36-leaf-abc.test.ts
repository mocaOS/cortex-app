/**
 * Wave 36-1 — Leaf Tier A/B/C: MILCO / LexEcho zero-model bilingual anchor.
 *
 * Tier A and Tier B run without a dense multilingual encoder, so a German
 * query over an English passage has no lexical bridge for cognates, proper
 * nouns, acronyms, technical codes or years. This suite pins the two modules
 * that supply it:
 *
 *  1. `bilingual-anchor.ts` — deterministic surface folding, language-invariant
 *     anchor extraction, cognate character-shingle scoring.
 *  2. `fusion.ts` — additive `fuseRankSpaceRrf`, the Hindsight rank-space arm
 *     boost whose crossover (`r < w * s`) is independent of `k`.
 *
 * The negative-control, determinism and purity tests below are the point: a
 * recall module that answers every query is worthless, so the suite proves it
 * stays silent on unrelated passages and never reads the environment, the
 * clock or the RNG.
 */

import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";

import {
  extractBilingualAnchors,
  foldMultilingualSurface,
  MAX_BILINGUAL_SCAN_CHARS,
  scoreBilingualCandidates,
  type BilingualCandidateScore,
} from "../src/bilingual-anchor.ts";
import {
  blendPostRerank,
  fuseRankSpaceRrf,
  minMaxNormalize,
  normalizeRerankScores,
} from "../src/fusion.ts";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const CORPUS = [
  {
    id: "penicillin",
    content: "Penicillin, the first antibiotic, was discovered in 1928 by Alexander Fleming.",
  },
  {
    id: "rust",
    content: "Rust ownership and the borrow checker prevent data races at compile time.",
  },
  {
    id: "iso",
    content: "The ISO-27001 standard requires an incident response plan and an audit trail.",
  },
  {
    id: "iso9001",
    content: "ISO-9001 certification covers quality management for manufacturers.",
  },
  {
    id: "node3",
    content: "Node-3 failed over to the replica after the leader lost its lease.",
  },
  {
    id: "coral",
    content: "Protecting coral reefs from climate change demands rapid emission cuts.",
  },
  {
    id: "spec",
    content: "The system protocol document describes the handshake sequence.",
  },
] as const;

function ids(rows: readonly BilingualCandidateScore[]): string[] {
  return rows.map((row) => row.id);
}

function scoreOf(rows: readonly BilingualCandidateScore[], id: string): number {
  const row = rows.find((entry) => entry.id === id);
  if (row === undefined) throw new Error(`missing candidate ${id}`);
  return row.score;
}

function overlapOf(rows: readonly BilingualCandidateScore[], id: string): number {
  const row = rows.find((entry) => entry.id === id);
  if (row === undefined) throw new Error(`missing candidate ${id}`);
  return row.anchorOverlap;
}

/** Filler ids so an item can be placed at an exact 1-based rank in a leg. */
function rankLeg(rank: number, id: string, tag: string): Array<{ id: string }> {
  const items: Array<{ id: string }> = [];
  for (let index = 1; index < rank; index += 1) items.push({ id: `${tag}-filler-${index}` });
  items.push({ id });
  return items;
}

function fusedScore(rows: ReturnType<typeof fuseRankSpaceRrf>, id: string): number {
  const row = rows.find((entry) => entry.id === id);
  if (row === undefined) throw new Error(`missing fused row ${id}`);
  return row.score;
}

// ---------------------------------------------------------------------------
// 1. Surface folding
// ---------------------------------------------------------------------------

describe("foldMultilingualSurface", () => {
  test("lowercases and folds German umlauts and eszett canonically", () => {
    expect(foldMultilingualSurface("Müller")).toBe("muller");
    expect(foldMultilingualSurface("Straße")).toBe("strasse");
    expect(foldMultilingualSurface("Kündigung")).toBe("kundigung");
    expect(foldMultilingualSurface("Öl")).toBe("ol");
  });

  test("strips combining diacritics after NFD", () => {
    expect(foldMultilingualSurface("Café")).toBe("cafe");
    expect(foldMultilingualSurface("naïve")).toBe("naive");
    expect(foldMultilingualSurface("Architektur – Größe")).toBe("architektur grosse");
  });

  test("replaces punctuation with a single space instead of gluing tokens", () => {
    expect(foldMultilingualSurface("ISO-27001: Node-3 — failed!")).toBe(
      "iso 27001 node 3 failed",
    );
    expect(foldMultilingualSurface("  a,,,b ;; c  ")).toBe("a b c");
  });

  test("is safe on empty and punctuation-only input", () => {
    expect(foldMultilingualSurface("")).toBe("");
    expect(foldMultilingualSurface("— … !!!")).toBe("");
  });

  test("is idempotent", () => {
    const once = foldMultilingualSurface("Größe: 3,5 m Übergröße");
    expect(foldMultilingualSurface(once)).toBe(once);
  });
});

// ---------------------------------------------------------------------------
// 2. Language-invariant anchor extraction
// ---------------------------------------------------------------------------

describe("extractBilingualAnchors — anchors", () => {
  test("keeps a German question's content nouns and years, drops the lead words", () => {
    const { anchors } = extractBilingualAnchors("Welches Antibiotikum wurde 1928 entdeckt?");
    expect(anchors).toContain("antibiotikum");
    expect(anchors).toContain("1928");
    expect(anchors).not.toContain("welches");
    expect(anchors).not.toContain("wurde");
    expect(anchors).not.toContain("entdeckt");
  });

  test("excludes sentence-initial English and German function words", () => {
    const leads = [
      "The",
      "What",
      "Who",
      "Which",
      "When",
      "Where",
      "How",
      "Why",
      "Was",
      "Wer",
      "Wie",
      "Wo",
      "Wann",
      "Welche",
      "Welcher",
      "Welches",
      "Der",
      "Die",
      "Das",
      "Ein",
      "Eine",
    ];
    for (const lead of leads) {
      const { anchors } = extractBilingualAnchors(`${lead} Korallenriff`);
      expect(anchors).toContain("korallenriff");
      expect(anchors).not.toContain(lead.toLowerCase());
    }
  });

  test("keeps acronyms, technical codes and numerals language-invariant", () => {
    const { anchors } = extractBilingualAnchors(
      "WHO and AB12 and Node-3 and 3,5 and NASA and 1994.",
    );
    expect(anchors).toEqual(["who", "ab12", "node3", "3.5", "nasa", "1994"]);
  });

  test("keeps proper nouns wherever they appear", () => {
    const { anchors } = extractBilingualAnchors("Wer hat Klara Voss gegründet?");
    expect(anchors).toEqual(["klara", "voss"]);
  });

  test("deduplicates anchors deterministically in first-appearance order", () => {
    const { anchors } = extractBilingualAnchors("Voss, Klara Voss — Klara Voss.");
    expect(anchors).toEqual(["voss", "klara"]);
  });

  test("returns nothing for text without anchors", () => {
    expect(extractBilingualAnchors("the quick brown fox").anchors).toEqual([]);
    expect(extractBilingualAnchors("").anchors).toEqual([]);
  });
});

describe("extractBilingualAnchors — content tokens and shingles", () => {
  test("folds content tokens and drops EN/DE stopwords and short tokens", () => {
    const { contentTokens } = extractBilingualAnchors(
      "The antibiotic was not discovered in the laboratory",
    );
    expect(contentTokens).toEqual(["antibiotic", "discovered", "laboratory"]);
    expect(contentTokens).not.toContain("the");
    expect(contentTokens).not.toContain("was");
  });

  test("builds 3-grams, 4-grams and `^`-prefixed cognate stem markers", () => {
    const { shingles } = extractBilingualAnchors("Koralle");
    expect(shingles).toBeInstanceOf(Set);
    // 3-gram and 4-gram of the surface token.
    expect(shingles.has("kor")).toBe(true);
    expect(shingles.has("kora")).toBe(true);
    // Cognate prefix marker and the `k→c` folded variant of the same stem.
    expect(shingles.has("^kor")).toBe(true);
    expect(shingles.has("^cor")).toBe(true);
    expect(shingles.has("cora")).toBe(true);
  });

  test("Antibiotikum covers the English antibiotic character shingles", () => {
    const { shingles } = extractBilingualAnchors("Antibiotikum");
    for (const gram of ["anti", "ntib", "tibi", "ibio", "biot", "ioti", "otic", "^ant"]) {
      expect(shingles.has(gram)).toBe(true);
    }
  });

  test("suffix folds reach method / architecture / document", () => {
    const methode = extractBilingualAnchors("Methode").shingles;
    expect(methode.has("meth")).toBe(true);
    expect(methode.has("thod")).toBe(true);

    const architektur = extractBilingualAnchors("Architektur").shingles;
    expect(architektur.has("arch")).toBe(true);
    expect(architektur.has("chit")).toBe(true);

    const dokumentation = extractBilingualAnchors("Dokumentation").shingles;
    expect(dokumentation.has("docu")).toBe(true);
    expect(dokumentation.has("ocum")).toBe(true);
  });

  test("is deterministic across repeated calls", () => {
    const first = extractBilingualAnchors("Korallenriffe und Klimawandel: ISO-27001, 1994.");
    const second = extractBilingualAnchors("Korallenriffe und Klimawandel: ISO-27001, 1994.");
    expect(second.anchors).toEqual(first.anchors);
    expect(second.contentTokens).toEqual(first.contentTokens);
    expect([...second.shingles].sort()).toEqual([...first.shingles].sort());
  });

  test("scans only the first MAX_BILINGUAL_SCAN_CHARS characters", () => {
    const head = "Korallenriffe Klimawandel ISO-27001";
    const filler = Array.from({ length: 2_000 }, (_, index) => `distractor${index}`).join(" ");
    const document = `${head} ${filler} Antibiotikum Penicillin 1928`;
    expect(document.length).toBeGreaterThan(MAX_BILINGUAL_SCAN_CHARS);

    const capped = extractBilingualAnchors(document);
    const prefix = extractBilingualAnchors(document.slice(0, MAX_BILINGUAL_SCAN_CHARS));
    expect(capped.anchors).toEqual(prefix.anchors);
    expect(capped.contentTokens).toEqual(prefix.contentTokens);
    expect([...capped.shingles].sort()).toEqual([...prefix.shingles].sort());

    // Inside the window the handles are present; past the cap they are not.
    expect(capped.anchors).toContain("iso27001");
    expect(capped.anchors).not.toContain("1928");
    expect(capped.contentTokens).not.toContain("antibiotikum");
  });

  test("a megabyte document is scanned in bounded time and size", () => {
    const huge = Array.from({ length: 140_000 }, (_, index) => `token${index}`).join(" ");
    expect(huge.length).toBeGreaterThan(1_000_000);

    const started = performance.now();
    const extraction = extractBilingualAnchors(huge);
    const elapsed = performance.now() - started;

    // The cap keeps the token/shingle volume flat regardless of document size.
    expect(extraction.contentTokens.length).toBeLessThan(2_000);
    expect(extraction.shingles.size).toBeLessThan(4_000);
    expect(elapsed).toBeLessThan(2_000);
  });
});

// ---------------------------------------------------------------------------
// 3. Cross-lingual candidate scoring
// ---------------------------------------------------------------------------

describe("scoreBilingualCandidates — German query over English corpus", () => {
  test("Antibiotikum/1928 retrieves the antibiotic passage and nothing else", () => {
    const rows = scoreBilingualCandidates(
      "Welches Antibiotikum wurde 1928 entdeckt?",
      CORPUS,
    );
    expect(ids(rows)).toEqual(["penicillin"]);
    expect(scoreOf(rows, "penicillin")).toBeGreaterThan(0.6);
    // The year is exact (1.0), the cognate noun is graded below identity.
    expect(overlapOf(rows, "penicillin")).toBeGreaterThan(0.9);
    expect(overlapOf(rows, "penicillin")).toBeLessThan(1);
  });

  test("Korallenriffe/Klimawandel retrieves coral-reef passage and nothing else", () => {
    const rows = scoreBilingualCandidates(
      "Wie schützt man Korallenriffe vor Klimawandel?",
      CORPUS,
    );
    expect(ids(rows)).toEqual(["coral"]);
    expect(scoreOf(rows, "coral")).toBeGreaterThan(0.5);
    expect(overlapOf(rows, "coral")).toBeGreaterThan(0.75);
    expect(overlapOf(rows, "coral")).toBeLessThan(1);
  });

  test("an ISO-27001 code anchor retrieves the ISO passage, not ISO-9001", () => {
    const rows = scoreBilingualCandidates("ISO-27001", CORPUS);
    expect(ids(rows)).toEqual(["iso"]);
    expect(ids(rows)).not.toContain("iso9001");
  });

  test("an exact code anchor outranks a cognate noun from another standard", () => {
    const rows = scoreBilingualCandidates("ISO-27001 Zertifizierung", CORPUS);
    expect(rows).toHaveLength(2);
    expect(ids(rows)).toEqual(["iso", "iso9001"]);
    expect(overlapOf(rows, "iso")).toBeGreaterThan(overlapOf(rows, "iso9001"));
  });

  test("a Node-3 code anchor retrieves the node passage", () => {
    const rows = scoreBilingualCandidates("Warum ist Node-3 ausgefallen?", CORPUS);
    expect(rows[0]?.id).toBe("node3");
    expect(overlapOf(rows, "node3")).toBeCloseTo(1, 6);
    expect(ids(rows)).not.toContain("rust");
  });

  test("a digit-bearing anchor never matches a neighbouring code", () => {
    // `Node-3`, `Node-30` and `Node-31` share the stem and almost every
    // character shingle; only the exact code may claim the anchor.
    const rows = scoreBilingualCandidates(
      "Warum ist Node-3 ausgefallen?",
      [
        { id: "n3", content: "Node-3 failed over to the replica." },
        { id: "n30", content: "Node-30 failed over to the replica." },
        { id: "n31", content: "Node-31 failed over to the replica." },
      ],
      { minScore: 0 },
    );
    expect(rows[0]?.id).toBe("n3");
    expect(overlapOf(rows, "n3")).toBeCloseTo(1, 6);
    expect(overlapOf(rows, "n30")).toBe(0);
    expect(overlapOf(rows, "n31")).toBe(0);
    expect(scoreOf(rows, "n3")).toBeGreaterThan(scoreOf(rows, "n30"));
    expect(scoreOf(rows, "n3")).toBeGreaterThan(scoreOf(rows, "n31"));
  });

  test("an ISO code anchor does not reach a digit run inside another number", () => {
    const rows = scoreBilingualCandidates(
      "ISO-27001",
      [
        { id: "iso", content: "The ISO-27001 standard requires an incident response plan." },
        { id: "serial", content: "The serial 270011 was logged by the operator." },
      ],
      { minScore: 0 },
    );
    expect(overlapOf(rows, "iso")).toBeCloseTo(1, 6);
    expect(overlapOf(rows, "serial")).toBe(0);
    expect(scoreOf(rows, "iso")).toBeGreaterThan(scoreOf(rows, "serial"));
  });

  test("an exact proper noun strictly outranks a stem-prefix neighbour", () => {
    const rows = scoreBilingualCandidates(
      "Klara Voss gegründet",
      [
        { id: "exact", content: "The institute was founded by Klara Voss in 1994." },
        { id: "vossen", content: "The institute was founded by Klara Vossen in 1994." },
      ],
      { minScore: 0 },
    );
    expect(rows[0]?.id).toBe("exact");
    expect(overlapOf(rows, "exact")).toBeCloseTo(1, 6);
    // 0.85, not 1.0: a stem-prefix cognate is graded *below* identity.
    expect(overlapOf(rows, "vossen")).toBeLessThan(1);
    expect(overlapOf(rows, "vossen")).toBeGreaterThan(0.8);
    expect(scoreOf(rows, "exact")).toBeGreaterThan(scoreOf(rows, "vossen"));
  });

  test("a year anchor pairs German question with English passage", () => {
    const rows = scoreBilingualCandidates("1928", CORPUS);
    expect(ids(rows)).toEqual(["penicillin"]);
  });

  test("proper-noun anchors bridge the language gap", () => {
    const rows = scoreBilingualCandidates(
      "Wer hat Klara Voss gegründet?",
      [
        { id: "lab", content: "The institute was founded by Klara Voss in 1994." },
        { id: "other", content: "A cooperative was founded by Marta Klein in 1994." },
      ],
    );
    expect(ids(rows)).toEqual(["lab"]);
  });
});

describe("scoreBilingualCandidates — negative controls", () => {
  test("unrelated passages score below the default floor and are dropped", () => {
    const rows = scoreBilingualCandidates(
      "Wie schützt man Korallenriffe vor Klimawandel?",
      [
        { id: "rust", content: "Rust ownership prevents data races." },
        { id: "ledger", content: "The ledger balances every quarter." },
        { id: "coral", content: "Protecting coral reefs from climate change." },
      ],
    );
    expect(ids(rows)).toEqual(["coral"]);
    expect(ids(rows)).not.toContain("rust");
    expect(ids(rows)).not.toContain("ledger");
  });

  test("a raised floor removes a weak cognate match", () => {
    const partial = [{ id: "weak", content: "Korallengebilde im Meer." }];
    expect(scoreBilingualCandidates("Korallenriffe", partial).length).toBe(1);
    expect(scoreBilingualCandidates("Korallenriffe", partial, { minScore: 0.95 })).toEqual([]);
  });

  test("a lower floor keeps every scored candidate without reordering determinism", () => {
    const rows = scoreBilingualCandidates(
      "Korallenriffe",
      [
        { id: "a", content: "Korallenriffe sind gefährdet." },
        { id: "b", content: "Rust ownership prevents data races." },
      ],
      { minScore: 0 },
    );
    expect(ids(rows)).toEqual(["a", "b"]);
    expect(scoreOf(rows, "b")).toBe(0);
  });

  test("empty query, empty corpus and punctuation-only query are safe", () => {
    expect(scoreBilingualCandidates("", CORPUS)).toEqual([]);
    expect(scoreBilingualCandidates("   ", CORPUS)).toEqual([]);
    expect(scoreBilingualCandidates("— … !!!", CORPUS)).toEqual([]);
    expect(scoreBilingualCandidates("Korallenriffe", [])).toEqual([]);
  });

  test("deterministic tie-breaking: equal scores sort by id ascending", () => {
    const rows = scoreBilingualCandidates("Korallenriffe", [
      { id: "b", content: "Korallenriffe sind gefährdet." },
      { id: "a", content: "Korallenriffe sind gefährdet." },
    ]);
    expect(ids(rows)).toEqual(["a", "b"]);
    expect(scoreOf(rows, "a")).toBe(scoreOf(rows, "b"));
  });

  test("repeated calls return byte-identical rankings", () => {
    const first = scoreBilingualCandidates("Welches Antibiotikum wurde 1928 entdeckt?", CORPUS);
    const second = scoreBilingualCandidates("Welches Antibiotikum wurde 1928 entdeckt?", CORPUS);
    expect(second).toEqual(first);
  });
});

describe("scoreBilingualCandidates — scoring shape", () => {
  test("an anchor-free query is scored by shingle coverage only", () => {
    const rows = scoreBilingualCandidates("coral reefs climate", CORPUS);
    expect(rows[0]?.id).toBe("coral");
    for (const row of rows) expect(row.score).toBe(row.shingleSim);
    expect(rows[0]?.anchorOverlap).toBe(0);
  });

  test("anchorWeight/shingleWeight compose the documented weighted sum", () => {
    const query = "Antibiotikum 1928";
    const candidates = [{ id: "p", content: "Penicillin antibiotic discovered 1928" }];
    const anchored = scoreBilingualCandidates(query, candidates, {
      anchorWeight: 1,
      shingleWeight: 0,
    });
    const shingled = scoreBilingualCandidates(query, candidates, {
      anchorWeight: 0,
      shingleWeight: 1,
    });
    expect(anchored[0]?.score).toBeCloseTo(anchored[0]?.anchorOverlap ?? Number.NaN, 12);
    expect(shingled[0]?.score).toBeCloseTo(shingled[0]?.shingleSim ?? Number.NaN, 12);
  });

  test("invalid weights fall back to the defaults instead of poisoning scores", () => {
    const candidates = [{ id: "p", content: "Penicillin antibiotic discovered 1928" }];
    const fallback = scoreBilingualCandidates("Antibiotikum 1928", candidates);
    for (const invalid of [Number.NaN, Number.POSITIVE_INFINITY, -3]) {
      const rows = scoreBilingualCandidates("Antibiotikum 1928", candidates, {
        anchorWeight: invalid,
        shingleWeight: invalid,
      });
      expect(rows).toEqual(fallback);
    }
  });

  test("maxResults truncates and non-positive bounds return nothing", () => {
    const rows = scoreBilingualCandidates("Korallenriffe", CORPUS, { minScore: 0, maxResults: 2 });
    expect(rows).toHaveLength(2);
    expect(scoreBilingualCandidates("Korallenriffe", CORPUS, { maxResults: 0 })).toEqual([]);
  });

  test("a long passage is not penalised for extra unrelated tokens", () => {
    const coral = "Protecting coral reefs from climate change demands rapid emission cuts.";
    const filler = Array.from(
      { length: 120 },
      (_, index) => `noise${index} distractor${index} prose${index}`,
    ).join(" ");
    const rows = scoreBilingualCandidates(
      "Wie schützt man Korallenriffe vor Klimawandel?",
      [
        { id: "long", content: `${coral} ${filler}` },
        { id: "short", content: coral },
        { id: "rust", content: "Rust ownership prevents data races." },
      ],
    );
    expect(ids(rows).sort()).toEqual(["long", "short"]);
    expect(scoreOf(rows, "long")).toBeCloseTo(scoreOf(rows, "short"), 12);
    expect(scoreOf(rows, "long")).toBeGreaterThan(0.4);
  });

  test("scores are bounded to [0, 1] and finite", () => {
    const rows = scoreBilingualCandidates(
      "Welches Antibiotikum wurde 1928 entdeckt?",
      CORPUS,
      { minScore: 0 },
    );
    for (const row of rows) {
      expect(Number.isFinite(row.score)).toBe(true);
      expect(row.score).toBeGreaterThanOrEqual(0);
      expect(row.score).toBeLessThanOrEqual(1);
      expect(row.anchorOverlap).toBeGreaterThanOrEqual(0);
      expect(row.anchorOverlap).toBeLessThanOrEqual(1);
      expect(row.shingleSim).toBeGreaterThanOrEqual(0);
      expect(row.shingleSim).toBeLessThanOrEqual(1);
    }
  });
});

// ---------------------------------------------------------------------------
// 4. Hindsight rank-space RRF
// ---------------------------------------------------------------------------

describe("fuseRankSpaceRrf — formula", () => {
  test("an unweighted leg is the plain `1 / (k + rank)`", () => {
    const rows = fuseRankSpaceRrf([{ items: [{ id: "first" }, { id: "second" }] }], { k: 60 });
    expect(fusedScore(rows, "first")).toBeCloseTo(1 / 61, 12);
    expect(fusedScore(rows, "second")).toBeCloseTo(1 / 62, 12);
    expect(rows.map((row) => row.matchedLegs)).toEqual([1, 1]);
  });

  test("a weighted leg divides the rank, not the score: `1 / (k + rank / w)`", () => {
    const rows = fuseRankSpaceRrf([{ items: [{ id: "x" }], weight: 2 }], { k: 60 });
    expect(fusedScore(rows, "x")).toBeCloseTo(1 / 60.5, 12);
    const zeroK = fuseRankSpaceRrf([{ items: rankLeg(3, "x", "z") }], { k: 0 });
    expect(fusedScore(zeroK, "x")).toBeCloseTo(1 / 3, 12);
  });

  test("k defaults to 60 and invalid k falls back to the default", () => {
    for (const k of [undefined, Number.NaN, Number.POSITIVE_INFINITY, -4]) {
      const rows = fuseRankSpaceRrf([{ items: [{ id: "x" }] }], { k });
      expect(fusedScore(rows, "x")).toBeCloseTo(1 / 61, 12);
    }
  });
});

describe("fuseRankSpaceRrf — k-invariance of the boost crossover", () => {
  /**
   * The invariant under test: for a boosted rank `r` at weight `w` and an
   * unboosted rank `s`, `1/(k + r/w) > 1/(k + s)` reduces to `r < w * s`.
   * Because both contributions carry the same `k`, the crossover cannot move
   * with `k` — that is exactly what score-space weighting gets wrong.
   */
  const CASES: ReadonlyArray<{ r: number; s: number; expected: "win" | "tie" | "lose" }> = [
    { r: 1, s: 1, expected: "win" },
    { r: 2, s: 1, expected: "tie" },
    { r: 3, s: 1, expected: "lose" },
    { r: 1, s: 2, expected: "win" },
    { r: 3, s: 2, expected: "win" },
    { r: 4, s: 2, expected: "tie" },
    { r: 5, s: 2, expected: "lose" },
    { r: 7, s: 4, expected: "win" },
    { r: 9, s: 4, expected: "lose" },
  ];

  for (const k of [10, 60, 200]) {
    test(`w=2 crossover is r < 2s at k=${k}`, () => {
      for (const { r, s, expected } of CASES) {
        const rows = fuseRankSpaceRrf(
          [
            { items: rankLeg(r, "boosted", "a"), weight: 2 },
            { items: rankLeg(s, "plain", "b") },
          ],
          { k },
        );
        const boosted = fusedScore(rows, "boosted");
        const plain = fusedScore(rows, "plain");
        if (expected === "win") expect(boosted).toBeGreaterThan(plain);
        if (expected === "lose") expect(boosted).toBeLessThan(plain);
        if (expected === "tie") expect(boosted).toBeCloseTo(plain, 15);
        // The exact terms never depend on the comparison, only on its own rank.
        expect(boosted).toBeCloseTo(1 / (k + r / 2), 12);
        expect(plain).toBeCloseTo(1 / (k + s), 12);
      }
    });
  }

  test("score-space weighting does not have this property (rank 61 beats rank 1)", () => {
    const k = 60;
    // Score-space `w / (k + rank)`: a weight-2 arm at rank 61 overtakes rank 1.
    expect(2 / (k + 61)).toBeGreaterThan(1 / (k + 1));
    // Rank-space `1 / (k + rank / w)`: the same pair loses, at every k.
    for (const testK of [10, 60, 200]) {
      const rows = fuseRankSpaceRrf(
        [
          { items: rankLeg(61, "boosted", "a"), weight: 2 },
          { items: rankLeg(1, "plain", "b") },
        ],
        { k: testK },
      );
      expect(fusedScore(rows, "boosted")).toBeLessThan(fusedScore(rows, "plain"));
      expect(fusedScore(rows, "boosted")).toBeCloseTo(1 / (testK + 61 / 2), 12);
    }
  });

  test("deep boosted ranks keep their exact k-shifted value", () => {
    for (const k of [10, 60, 200]) {
      const rows = fuseRankSpaceRrf([{ items: rankLeg(121, "deep", "d"), weight: 2 }], { k });
      expect(fusedScore(rows, "deep")).toBeCloseTo(1 / (k + 60.5), 12);
    }
  });
});

describe("fuseRankSpaceRrf — legs, duplicates and hygiene", () => {
  test("a repeated id inside one leg keeps its best rank and counts once", () => {
    const rows = fuseRankSpaceRrf(
      [{ items: [{ id: "a" }, { id: "b" }, { id: "a" }] }],
      { k: 60 },
    );
    expect(rows.map((row) => row.id)).toEqual(["a", "b"]);
    expect(fusedScore(rows, "a")).toBeCloseTo(1 / 61, 12);
    expect(rows.every((row) => row.matchedLegs === 1)).toBe(true);
  });

  test("non-positive, NaN and infinite weights skip the whole leg", () => {
    const rows = fuseRankSpaceRrf(
      [
        { items: [{ id: "x" }], weight: 0 },
        { items: [{ id: "x" }], weight: -2 },
        { items: [{ id: "x" }], weight: Number.NaN },
        { items: [{ id: "x" }], weight: Number.POSITIVE_INFINITY },
        { items: [{ id: "x" }] },
      ],
      { k: 60 },
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]?.matchedLegs).toBe(1);
    expect(rows[0]?.score).toBeCloseTo(1 / 61, 12);
  });

  test("matchedLegs accumulates across legs and breaks exact ties", () => {
    const rows = fuseRankSpaceRrf(
      [{ items: [{ id: "multi" }] }, { items: [{ id: "multi" }] }, { items: [{ id: "single" }] }],
      { k: 60 },
    );
    expect(rows[0]?.id).toBe("multi");
    expect(rows[0]?.matchedLegs).toBe(2);
    expect(rows[0]?.score).toBeCloseTo(2 / 61, 12);
    expect(rows[1]?.matchedLegs).toBe(1);
  });

  test("equal scores and equal leg counts tie-break by id ascending", () => {
    // Mirror-image legs give `a` and `b` exactly the same total (1/61 + 1/62);
    // the only remaining ordering evidence is the id.
    const rows = fuseRankSpaceRrf(
      [{ items: [{ id: "b" }, { id: "a" }] }, { items: [{ id: "a" }, { id: "b" }] }],
      { k: 60 },
    );
    expect(rows.map((row) => row.id)).toEqual(["a", "b"]);
    expect(rows[0]?.score).toBe(rows[1]?.score);
    expect(rows[0]?.matchedLegs).toBe(rows[1]?.matchedLegs);

    for (let index = 1; index < rows.length; index += 1) {
      const previous = rows[index - 1]!;
      const current = rows[index]!;
      expect(previous.score).toBeGreaterThanOrEqual(current.score);
      if (previous.score === current.score) {
        expect(previous.matchedLegs).toBeGreaterThanOrEqual(current.matchedLegs);
        if (previous.matchedLegs === current.matchedLegs) {
          expect(previous.id < current.id).toBe(true);
        }
      }
    }
  });

  test("minScore filters and defaults to keeping everything", () => {
    const legs = [{ items: [{ id: "top" }, { id: "bottom" }] }];
    expect(fuseRankSpaceRrf(legs, { k: 60 })).toHaveLength(2);
    expect(fuseRankSpaceRrf(legs, { k: 60, minScore: 1 / 61.5 }).map((row) => row.id)).toEqual([
      "top",
    ]);
    expect(fuseRankSpaceRrf(legs, { k: 60, minScore: Number.NaN })).toHaveLength(2);
  });

  test("empty input and empty legs are safe", () => {
    expect(fuseRankSpaceRrf([])).toEqual([]);
    expect(fuseRankSpaceRrf([{ items: [] }])).toEqual([]);
  });

  test("is deterministic and does not mutate its inputs", () => {
    const legs = [
      { items: [{ id: "a" }, { id: "b" }], weight: 1.5 },
      { items: [{ id: "c" }] },
    ];
    const snapshot = JSON.stringify(legs);
    const first = fuseRankSpaceRrf(legs, { k: 60 });
    const second = fuseRankSpaceRrf(legs, { k: 60 });
    expect(second).toEqual(first);
    expect(JSON.stringify(legs)).toBe(snapshot);
  });
});

describe("fusion.ts — additive only", () => {
  test("the pre-existing ranking helpers still behave as before", () => {
    expect(minMaxNormalize(new Map<string, number>())).toEqual(new Map<string, number>());
    expect([...minMaxNormalize(new Map([["a", 1], ["b", 3]])).entries()]).toEqual([
      ["a", 0],
      ["b", 1],
    ]);
    expect(normalizeRerankScores([{ index: 0, score: 0.5 }]).get(0)).toBeCloseTo(0.65, 12);
    const ordered = blendPostRerank({
      window: [
        { id: "w0", score: 0.2 },
        { id: "w1", score: 0.9 },
      ],
      rerankResults: [
        { index: 0, score: 0.9 },
        { index: 1, score: 0.1 },
      ],
      pprRankById: new Map<string, number>(),
      hopDiscoveryRank: new Map<string, number>(),
    });
    expect(ordered.map((candidate) => candidate.id)).toEqual(["w0", "w1"]);
  });
});

// ---------------------------------------------------------------------------
// 5. Purity
// ---------------------------------------------------------------------------

describe("purity — no environment, clock, RNG or suite gating", () => {
  const modules = ["bilingual-anchor.ts", "fusion.ts"];

  test("no module reads process.env, the clock or randomness", () => {
    for (const moduleName of modules) {
      const source = readFileSync(new URL(`../src/${moduleName}`, import.meta.url), "utf8");
      expect(source).not.toContain("process.env");
      expect(source).not.toContain("Date.now");
      expect(source).not.toContain("Math.random");
      expect(source).not.toContain("CORTEX_");
    }
  });

  test("no module gates on a dataset or suite name", () => {
    for (const moduleName of modules) {
      const source = readFileSync(new URL(`../src/${moduleName}`, import.meta.url), "utf8");
      const code = source
        .replace(/\/\*[\s\S]*?\*\//gu, "")
        .replace(/\/\/.*$/gmu, "");
      for (const gated of ["suite", "dataset", "benchmark", "conformance", "golden"]) {
        expect(code.toLowerCase()).not.toContain(gated);
      }
    }
  });

  test("no lookup dictionary of pinned cognate pairs", () => {
    const source = readFileSync(
      new URL("../src/bilingual-anchor.ts", import.meta.url),
      "utf8",
    );
    const code = source
      .replace(/\/\*[\s\S]*?\*\//gu, "")
      .replace(/\/\/.*$/gmu, "")
      .toLowerCase();
    for (const fixture of ["koralle", "coral", "antibiotikum", "klima", "protokoll"]) {
      expect(code).not.toContain(fixture);
    }
  });

  test("behaviour is identical under a stray CORTEX_* variable", () => {
    const query = "Wie schützt man Korallenriffe vor Klimawandel?";
    const beforeAnchors = extractBilingualAnchors(query);
    const beforeScores = scoreBilingualCandidates(query, CORPUS);

    const key = "CORTEX_W36_LEAF_ABC_PROBE";
    const had = Object.prototype.hasOwnProperty.call(process.env, key);
    const previous = process.env[key];
    process.env[key] = "1";
    try {
      const afterAnchors = extractBilingualAnchors(query);
      expect(afterAnchors.anchors).toEqual(beforeAnchors.anchors);
      expect(afterAnchors.contentTokens).toEqual(beforeAnchors.contentTokens);
      expect([...afterAnchors.shingles].sort()).toEqual([...beforeAnchors.shingles].sort());
      expect(scoreBilingualCandidates(query, CORPUS)).toEqual(beforeScores);
    } finally {
      if (had) process.env[key] = previous;
      else delete process.env[key];
    }
  });
});
