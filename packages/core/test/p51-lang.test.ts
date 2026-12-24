/**
 * Wave 51 (p51-lang) — bilingual recall controls at pure seams.
 *
 * Three product obligations from §3 of the trustworthy-answers spec:
 *
 *  1. Short German/English paraphrases keep their cross-lingual matches and
 *     reject unrelated passages through the deterministic bilingual anchor /
 *     shingle scorer.
 *  2. Cross-language "false friends" (Gift/gift, Handy/handy, Chef/chef) do
 *     not become supported answers on low-confidence evidence, while the same
 *     word in its own language still matches.
 *  3. An entity match whose passage states a different property than the query
 *     asks for is refused as `insufficient_premise_support`, while a matching
 *     property is accepted — in English, German and across the language pair.
 *
 * Everything here runs on pure functions with plain local values: no engine,
 * database, model, clock, network or environment input.
 */

import { describe, expect, test } from "bun:test";

import {
  evaluateAbstentionGate,
  type AbstentionCandidate,
  type AbstentionGateInput,
} from "../src/abstention-gate.ts";
import { scoreBilingualCandidates } from "../src/bilingual-anchor.ts";

const CORAL_EN =
  "Protecting coral reefs from climate change demands rapid emission cuts.";
const RUST_UNRELATED =
  "Rust ownership and the borrow checker prevent data races at compile time.";

interface GateOptions {
  dense?: number;
  rerank?: number;
  ftsHit?: boolean;
  ftsTotalCandidates?: number;
}

function evaluateOne(
  query: string,
  content: string,
  options: GateOptions = {},
): ReturnType<typeof evaluateAbstentionGate> {
  const dense = options.dense ?? 0.52;
  const ftsHit = options.ftsHit ?? true;
  const candidate: AbstentionCandidate = {
    id: "cand-1",
    content,
    score: dense,
    denseScore: dense,
    rerankScore: options.rerank ?? 0.15,
    ftsHit,
  };
  const input: AbstentionGateInput = {
    query,
    candidates: [candidate],
    calibratedEmbedder: true,
    minCosine: 0.5,
    neuralReranked: true,
    ftsTotalCandidates: options.ftsTotalCandidates ?? (ftsHit ? 1 : 0),
  };
  return evaluateAbstentionGate(input);
}

describe("p51-lang — short bilingual paraphrases", () => {
  test("German short query reaches the English coral passage and drops unrelated text", () => {
    const rows = scoreBilingualCandidates("Korallenriff", [
      { id: "coral", content: CORAL_EN },
      { id: "rust", content: RUST_UNRELATED },
    ]);
    expect(rows.map((row) => row.id)).toEqual(["coral"]);
    expect(rows[0]?.score ?? 0).toBeGreaterThan(0.5);
    expect(rows[0]?.anchorOverlap ?? 0).toBeGreaterThan(0.7);
  });

  test("German short climate query reaches the English coral passage", () => {
    const rows = scoreBilingualCandidates("Klimawandel", [
      { id: "coral", content: CORAL_EN },
      { id: "rust", content: RUST_UNRELATED },
    ]);
    expect(rows.map((row) => row.id)).toEqual(["coral"]);
    expect(rows[0]?.score ?? 0).toBeGreaterThan(0.4);
    expect(rows[0]?.anchorOverlap ?? 0).toBeGreaterThan(0.7);
  });

  test("English short query reaches the German method passage", () => {
    const rows = scoreBilingualCandidates("method", [
      {
        id: "de-method",
        content: "Die Methode dokumentiert jeden signierten Schreibvorgang.",
      },
      { id: "rust", content: RUST_UNRELATED },
    ]);
    expect(rows.map((row) => row.id)).toEqual(["de-method"]);
    expect(rows[0]?.score ?? 0).toBeGreaterThan(0.7);
  });

  test("two-word paraphrase ranks the matching workshop passage above a sibling language", () => {
    const rows = scoreBilingualCandidates("Werkstatt Reservierung", [
      {
        id: "de-workshop",
        content: "Die Werkstattreservierung ist auf zwei Stunden begrenzt.",
      },
      {
        id: "en-workshop",
        content: "The workshop reservation is limited to two hours.",
      },
      { id: "rust", content: RUST_UNRELATED },
    ]);
    expect(rows[0]?.id).toBe("de-workshop");
    expect(rows[0]?.score ?? 0).toBeGreaterThan(0.5);
    expect(rows.map((row) => row.id)).not.toContain("rust");
  });

  test("negative control: short query over unrelated passages returns nothing", () => {
    expect(
      scoreBilingualCandidates("Korallenriff", [
        { id: "rust", content: RUST_UNRELATED },
        { id: "ledger", content: "The ledger balances every quarter." },
      ]),
    ).toEqual([]);
    expect(scoreBilingualCandidates("   ", [{ id: "coral", content: CORAL_EN }])).toEqual([]);
  });
});

describe("p51-lang — bilingual false friends", () => {
  const falseFriendCases: Array<{
    name: string;
    query: string;
    content: string;
    options: GateOptions;
  }> = [
    {
      name: "German Gift (poison) against English gift certificate",
      query: "Was ist das Gift?",
      content: "The gift certificate expires on 31 December.",
      options: { ftsHit: true },
    },
    {
      name: "English gift against German Gift (poison)",
      query: "What is the gift?",
      content: "Das Gift ist für Menschen tödlich.",
      options: { ftsHit: true },
    },
    {
      name: "German Handy (mobile phone) against English handy toolbox",
      query: "Wo ist mein Handy?",
      content: "The handy toolbox sits in the shed.",
      options: { ftsHit: false },
    },
    {
      name: "German Chef (boss) against English chef",
      query: "Wer ist der Chef?",
      content: "The chef prepares lunch at noon.",
      options: { ftsHit: false },
    },
  ];

  for (const item of falseFriendCases) {
    test(`${item.name} is refused on low-confidence evidence`, () => {
      const verdict = evaluateOne(item.query, item.content, item.options);
      expect(verdict.diagnostics.crossLingualDetected).toBe(true);
      expect(verdict.abstain).toBe(true);
      expect(verdict.reason).toBeDefined();
    });
  }

  test("same-language gift is not refused as a false friend", () => {
    const verdict = evaluateOne(
      "Was ist das Gift?",
      "Das Gift ist für Menschen tödlich.",
      { dense: 0.58, rerank: 0.25 },
    );
    expect(verdict.diagnostics.crossLingualDetected).toBe(false);
    expect(verdict.abstain).toBe(false);
  });

  test("same-language English gift certificate is not refused", () => {
    const verdict = evaluateOne(
      "What is the gift?",
      "The gift certificate expires on 31 December.",
      { dense: 0.58, rerank: 0.25 },
    );
    expect(verdict.diagnostics.crossLingualDetected).toBe(false);
    expect(verdict.abstain).toBe(false);
  });

  test("positive control: a genuine cross-lingual cognate and numeral still passes", () => {
    const verdict = evaluateOne(
      "Welches Antibiotikum wurde 1928 entdeckt?",
      "Penicillin, the first antibiotic, was discovered in 1928 by Alexander Fleming.",
      { ftsHit: false },
    );
    expect(verdict.diagnostics.crossLingualDetected).toBe(true);
    expect(verdict.abstain).toBe(false);
  });
});

describe("p51-lang — unsupported property substitutions", () => {
  const unsupportedCases: Array<{
    name: string;
    query: string;
    content: string;
    options: GateOptions;
  }> = [
    {
      name: "English workshop budget vs location",
      query: "What is the budget for the workshop?",
      content: "The workshop is located in Building B.",
      options: { ftsHit: true },
    },
    {
      name: "German workshop budget vs location",
      query: "Was ist das Budget für die Werkstatt?",
      content: "Die Werkstatt befindet sich in Gebäude B.",
      options: { ftsHit: true },
    },
    {
      name: "cross-lingual workshop budget vs location",
      query: "Wie hoch ist das Budget für die Werkstatt?",
      content: "The workshop is located in Building B.",
      options: { ftsHit: false },
    },
  ];

  for (const item of unsupportedCases) {
    test(`${item.name} refuses as insufficient_premise_support`, () => {
      const verdict = evaluateOne(item.query, item.content, item.options);
      expect(verdict.abstain).toBe(true);
      expect(verdict.reason).toBe("insufficient_premise_support");
    });
  }

  test("English positive control: the asked location property is supported", () => {
    const verdict = evaluateOne(
      "Where is the workshop located?",
      "The workshop is located in Building B.",
      { dense: 0.58, rerank: 0.25 },
    );
    expect(verdict.abstain).toBe(false);
  });

  test("German positive control: the asked location property is supported", () => {
    const verdict = evaluateOne(
      "Wo befindet sich die Werkstatt?",
      "Die Werkstatt befindet sich in Gebäude B.",
      { dense: 0.58, rerank: 0.25 },
    );
    expect(verdict.abstain).toBe(false);
  });

  test("English positive control: the asked reservation duration is supported", () => {
    const verdict = evaluateOne(
      "What is the reservation duration for the workshop?",
      "The workshop reservation duration is two hours.",
      { dense: 0.58, rerank: 0.25 },
    );
    expect(verdict.abstain).toBe(false);
  });

  test("German positive control: the asked reservation duration is supported", () => {
    const verdict = evaluateOne(
      "Was ist die Reservierungsdauer für die Werkstatt?",
      "Die Reservierungsdauer der Werkstatt beträgt zwei Stunden.",
      { dense: 0.58, rerank: 0.25 },
    );
    expect(verdict.abstain).toBe(false);
  });

  test("cross-lingual positive control: the asked budget property is supported", () => {
    const verdict = evaluateOne(
      "Wie hoch ist das Budget für das Projekt?",
      "The project budget is 4000 EUR.",
      { dense: 0.66, rerank: 0.25, ftsHit: true },
    );
    expect(verdict.diagnostics.crossLingualDetected).toBe(true);
    expect(verdict.abstain).toBe(false);
  });
});
