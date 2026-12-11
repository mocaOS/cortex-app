/**
 * Wave 28 — Lever L5a, zero-oracle deterministic confidence router.
 *
 * Pins the exact Ontology-RAG Eq. (9) + Wave 28 linear form: the components are
 * computed from the fused window alone, the score is bounded and deterministic,
 * and the routing decision names a concrete cause every time it escalates. The
 * fixtures cover the two cases the lever exists for — a crisp single-hop hit
 * that must route fast, and a confident Hop-1 fragment of a hidden-bridge chain
 * that must not — plus the global-synthesis, ambiguous-seed, disabled-router
 * and empty-window edges. No network, no model, no oracle labels.
 */

import { describe, expect, test } from "bun:test";

import {
  assessConfidence,
  DEFAULT_ROUTER_TAU,
  type FastPassCandidate,
  hasPossessiveOrChainedBridge,
  hasRelativeBridgeClause,
  isDeclarativeStatement,
  isGlobalSynthesisQuery,
  queryContentTokens,
  ROUTER_TAU_GRID,
  routeQuery,
} from "../src/confidence-router.ts";
import { decomposeQuery, type QueryDecomposition } from "../src/decompose.ts";

/** Fused candidate with explicit document identity. */
function candidate(
  uri: string,
  content: string,
  calibratedScore: number,
  chunk = 0,
  denseScore?: number,
): FastPassCandidate {
  const base: FastPassCandidate = { id: `${uri}#${chunk}`, sourceUri: uri, content, calibratedScore };
  return denseScore === undefined ? base : { ...base, denseScore };
}

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const CRISP_QUERY = "Colborn Bell founder Museum Crypto Art";

const CRISP_WINDOW: FastPassCandidate[] = [
  candidate("doc://bio", "Colborn Bell is the founder of the Museum of Crypto Art (MOCA) in New York.", 0.92),
  candidate("doc://notes", "The board met the founder after the museum tour.", 0.51),
  candidate("doc://press", "Crypto art prices moved sideways all quarter.", 0.4),
  candidate("doc://index", "Museum membership renewals and art handling.", 0.33),
  candidate("doc://log", "Bell rang twice at the front desk.", 0.28),
];

/**
 * MuSiQue-style hidden bridge: the question asks for a spouse through a
 * director, and Hop-1 only surfaced the film the director names. The reranker
 * is confident about Hop-1 — which is exactly why a high `calTop1` alone must
 * never route this fast.
 */
const BRIDGE_QUERY = "What is the spouse of the director of the film scored by Ines Halvorsen?";

const BRIDGE_WINDOW: FastPassCandidate[] = [
  candidate("doc://ines", "Ines Halvorsen directed Cinderlight in 2011, her debut feature.", 0.85),
  candidate("doc://festival", "Cinderlight opened the Bergen festival to warm reviews.", 0.42),
  candidate("doc://interview", "She spoke about the shoot and the weather.", 0.3),
];

const GLOBAL_QUERY = "What are the main themes across all documents in the corpus?";

const GLOBAL_WINDOW: FastPassCandidate[] = [
  candidate("doc://themes", "This document surveys the corpus and its main themes.", 0.8),
  candidate("doc://corpus", "The corpus collects interviews with the directors.", 0.6),
  candidate("doc://notes", "Meeting notes about the corpus.", 0.5),
];

/** Same window, with and without an ambiguous seed surface. */
const SEED_QUERY = "Cinderlight studio Bergen production office";
const SEED_WINDOW: FastPassCandidate[] = [
  candidate("doc://studio", "The Cinderlight studio keeps a production office in Bergen.", 0.7),
  candidate("doc://a", "Production notes from the studio.", 0.5),
  candidate("doc://b", "Bergen office lease.", 0.45),
  candidate("doc://c", "Cinderlight hiring.", 0.4),
];
const AMBIGUOUS_SEEDS = [
  { surface: "cinderlight", candidateCount: 3 },
  { surface: "studio", candidateCount: 2 },
  { surface: "bergen", candidateCount: 3 },
  { surface: "production", candidateCount: 2 },
  { surface: "office", candidateCount: 1 },
];

// ---------------------------------------------------------------------------
// Phase 3 live-telemetry calibration fixtures
// ---------------------------------------------------------------------------

/**
 * Cross-lingual hit: a German question whose answer is an English document.
 * Lexical overlap is structurally zero (`cov2 = cov5 = 0`) while the
 * multilingual dense leg is confident (`denseScore = 0.83`, top1/top5 spread
 * `0.056` -> scaled margin `0.14`). This is the case that escalated 100% of the
 * time before the dense signal was wired in.
 */
const CROSS_LINGUAL_QUERY = "Welches Baujahr hat der Wagen von Doktor Halvorsen?";

const CROSS_LINGUAL_WINDOW: FastPassCandidate[] = [
  candidate("doc://registration", "The physician's vehicle was registered in 1974.", 0.83, 0, 0.83),
  candidate("doc://paint", "Registration papers list the original paint colour.", 0.74, 1, 0.79),
  candidate("doc://restoration", "A vintage workshop restored the bodywork.", 0.69, 2, 0.774),
];

/** First-person episodic memory: single-session recall, not corpus synthesis. */
const MEMORY_QUERY = "What did I buy across all the shops last May?";

const MEMORY_WINDOW: FastPassCandidate[] = [
  candidate("doc://receipt", "You bought a bicycle at the shop last May.", 0.92),
  candidate("doc://ledger", "The shop receipt for May lists a bicycle lamp.", 0.55),
  candidate("doc://note", "Buy a helmet with the bicycle.", 0.3),
];

/**
 * Two-part compound synthesis question: the zero-LLM decomposer leaves it
 * `"simple"`, so only the multi-clause cue can keep it off the fast path.
 */
const COMPOUND_QUERY = "Why did yield recover at Fab 7, and which measurement step exposed the drift?";

const COMPOUND_WINDOW: FastPassCandidate[] = [
  candidate("doc://fab7", "Fab 7 yield recovered after the etch step was recalibrated.", 0.81),
  candidate("doc://metrology", "The drift appeared in the metrology measurements.", 0.52),
  candidate("doc://lot", "Fab 7 runs a reduced yield lot.", 0.4),
];

/**
 * Declarative scientific claim: single-document verification. The fast pass is
 * only *moderately* grounded (thin top-2 lexical coverage, a flat reranker
 * window, a dense cosine just above the semantic-coverage gate), which is
 * exactly the `c_conf = 0.45–0.54` band that used to escalate into the graph
 * path and cost 4.5 pt on SciFact.
 */
const DECLARATIVE_CLAIM = "Aspirin reduces myocardial infarction mortality in older adults.";

const DECLARATIVE_WINDOW: FastPassCandidate[] = [
  candidate("doc://cohort", "Aspirin was given to older patients in the cohort.", 0.45, 0, 0.6),
  candidate("doc://outcomes", "The cohort recorded mortality at one year.", 0.38, 1, 0.55),
  candidate("doc://study", "Infarction risk was discussed at the meeting.", 0.33, 2, 0.5),
  candidate("doc://cohort", "Adults in the trial were followed for a year.", 0.3, 3, 0.47),
  candidate("doc://study", "Methods and statistics for the study.", 0.28, 4, 0.45),
];

/**
 * First-person episodic recall with a single moderate dense hit: one remembered
 * episode, so it must route fast instead of paying for the multi-hop pass. This
 * window's raw linear score is 0.46 — below tau, in the band that used to
 * escalate — so only the single-episode floor routes it fast.
 */
const EPISODIC_QUERY = "How much did I spend on my friend's gift in March?";

const EPISODIC_WINDOW: FastPassCandidate[] = [
  candidate("doc://receipt", "You spent forty euros on a gift in March.", 0.5, 0, 0.55),
  candidate("doc://receipt", "The March receipt lists a purchase.", 0.4, 1, 0.47),
  candidate("doc://note", "Buy a card before the birthday.", 0.3, 2, 0.45),
];

/**
 * Relative-clause nested bridge: "the country that Clara Peeters is a citizen
 * of" is a second hop, yet the zero-LLM decomposer leaves it `"simple"` because
 * its weak nested markers do not fire. The general syntactic cue must catch it
 * so the question escalates instead of routing on a confident Hop-1 fragment.
 */
const RELATIVE_BRIDGE_QUERY =
  "How many refugees emigrated to the country that Clara Peeters is a citizen of?";

const RELATIVE_BRIDGE_WINDOW: FastPassCandidate[] = [
  candidate("doc://clara", "Clara Peeters is a citizen of Belgium.", 0.82),
  candidate("doc://refugees", "Belgium accepted refugees who emigrated from the region.", 0.46),
  candidate("doc://office", "The migration office in Brussels processed the files.", 0.31),
];

/**
 * Phase 4 telemetry: a declarative scientific claim whose scope words are bare
 * quantifiers ("multiple-step medicine preparations"), not a request to
 * aggregate documents. It must stay a single-document statement instead of
 * tripping the global-synthesis detector and paying for the graph pass.
 */
const QUANTIFIER_CLAIM =
  "Errors in peripheral IV drug administration are most common during bolus administration and multiple-step medicine preparations.";

const QUANTIFIER_WINDOW: FastPassCandidate[] = [
  candidate("doc://iv", "Peripheral IV drug administration errors cluster during bolus dosing and multi-step medicine preparation.", 0.8, 0, 0.8),
  candidate("doc://errors", "Most administration errors occur at bolus administration.", 0.55, 1, 0.62),
  candidate("doc://procedure", "Medicine preparation follows a multi-step protocol.", 0.4, 2, 0.5),
  candidate("doc://ward", "Ward staff reviewed the IV line policy.", 0.32, 3, 0.44),
  candidate("doc://log", "Shift handover notes for the ward.", 0.25, 4, 0.4),
];

/**
 * Phase 4 telemetry: a short single-document paraphrase question the zero-LLM
 * decomposer tentatively splits on its "who" clause, while one passage answers
 * it whole (`denseTop1 = 0.84` against `denseRank2 = 0.68`, a `0.16` margin).
 * The lexical legs are structurally empty, so only the dense signal carries the
 * answer; the tentative nested flag must not add the `-0.30` penalty.
 */
const PARAPHRASE_QUERY = "What disagreement arose about who owns the artwork?";

const PARAPHRASE_WINDOW: FastPassCandidate[] = [
  candidate("doc://moca", "A quarrel over the title of the painting divided the museum board.", 0.9, 0, 0.84),
  candidate("doc://board", "The minutes note the insured value of the painting.", 0.55, 1, 0.68),
  candidate("doc://press", "Press coverage of the quarrel at the gallery.", 0.4, 2, 0.5),
  candidate("doc://notes", "Acquisition notes and loan paperwork.", 0.3, 3, 0.42),
  candidate("doc://log", "Gallery hours and visitor numbers.", 0.2, 4, 0.4),
];

/**
 * The same crisp window, but a decomposition that names three micro-queries.
 * Three hops is a genuine chain regardless of how confident one passage looks,
 * so the density override must not fire and the question must escalate.
 */
const THREE_HOP_DECOMPOSITION: QueryDecomposition = {
  kind: "nested_multihop",
  subQueries: ["who owns the artwork", "the quarrel over the painting", "which museum acquired the artwork"],
  anchorEntities: [],
};

// ---------------------------------------------------------------------------
// Wave 28 F9 live-telemetry fixtures
// ---------------------------------------------------------------------------

/**
 * Fused candidate in the shape the engine actually emits for a calibrated
 * multilingual embedder: the cosine is itself a relevance scale, so the router
 * never sees a `calibratedScore` below it (`engine.ts` builds
 * `calibratedScore = max(rerankScore, denseScore)`).
 */
function denseCandidate(
  uri: string,
  content: string,
  rerank: number,
  chunk: number,
  denseScore: number,
): FastPassCandidate {
  return candidate(uri, content, Math.max(rerank, denseScore), chunk, denseScore);
}

const PRESERVATION_EN =
  "Digital preservation relies on redundant storage, checksums and periodic format migration.";
const PRESERVATION_DE =
  "Die digitale Bewahrung digitaler Kunst scheitert häufig an veralteten Dateiformaten.";
const PRESERVATION_NEAR =
  "A periodic festival showed how storage vendors migrate formats between product lines.";

/**
 * The Wave 28 eval regression `q:xl:preservation:paraphrase`: an English
 * paraphrase of the fact, in a slice that also ships the German statement of the
 * *same* fact and an English near-miss. Lexical overlap with the query is
 * structurally zero (no shared token answers it) and the bilingual sibling keeps
 * the dense spread at 0.03, so the linear form alone reads
 * `0.45·0.66 + 0.30·0.66 + 0.25·0.075 = 0.51375` — below tau — and escalated a
 * single-hop query into Heavy Mode, where the sub-query expansion replaced the
 * answer Hop-1 already had (0.631 -> 0.000).
 */
const XL_PARAPHRASE_QUERY = "Which techniques keep files readable over decades?";

const XL_PARAPHRASE_WINDOW: FastPassCandidate[] = [
  denseCandidate("xl:preservation:en", PRESERVATION_EN, 0.44, 0, 0.66),
  denseCandidate("xl:preservation:de", PRESERVATION_DE, 0.4, 1, 0.64),
  denseCandidate("xl:preservation:near", PRESERVATION_NEAR, 0.33, 2, 0.63),
];

/**
 * The soft dense gate: `denseTop1 = 0.56` is under the `0.58` hard gate, so the
 * floor may only fire when the reranker independently trusts the same passage
 * (`calTop1 >= 0.70`). The unconfirmed twin differs in that number alone.
 */
const XL_PARAPHRASE_SOFT_WINDOW: FastPassCandidate[] = [
  denseCandidate("xl:preservation:en", PRESERVATION_EN, 0.72, 0, 0.56),
  denseCandidate("xl:preservation:de", PRESERVATION_DE, 0.5, 1, 0.5),
  denseCandidate("xl:preservation:near", PRESERVATION_NEAR, 0.4, 2, 0.48),
];

const XL_PARAPHRASE_SOFT_UNCONFIRMED_WINDOW: FastPassCandidate[] = [
  denseCandidate("xl:preservation:en", PRESERVATION_EN, 0.6, 0, 0.56),
  denseCandidate("xl:preservation:de", PRESERVATION_DE, 0.5, 1, 0.5),
  denseCandidate("xl:preservation:near", PRESERVATION_NEAR, 0.4, 2, 0.48),
];

/** The same paraphrase question with a dense leg that is only a faint match. */
const XL_PARAPHRASE_WEAK_WINDOW: FastPassCandidate[] = [
  denseCandidate("xl:preservation:en", PRESERVATION_EN, 0.3, 0, 0.35),
  denseCandidate("xl:preservation:de", PRESERVATION_DE, 0.28, 1, 0.34),
  denseCandidate("xl:preservation:near", PRESERVATION_NEAR, 0.2, 2, 0.3),
];

/**
 * The MuSiQue-style hidden bridge of {@link BRIDGE_QUERY} again, now with a
 * confident dense hit on the Hop-1 passage. A real chain escalates however good
 * one passage looks.
 */
const DENSE_BRIDGE_WINDOW: FastPassCandidate[] = [
  denseCandidate("doc://ines", "Ines Halvorsen directed Cinderlight in 2011, her debut feature.", 0.7, 0, 0.86),
  denseCandidate("doc://festival", "Cinderlight opened the Bergen festival to warm reviews.", 0.5, 1, 0.72),
  denseCandidate("doc://interview", "She spoke about the shoot and the weather.", 0.4, 2, 0.55),
];

/**
 * A relative-clause bridge with a confident dense hit: the decomposer leaves the
 * question `"simple"`, so only the syntactic bridge cue can recognise the outer
 * hop.
 */
const DENSE_RELATIVE_BRIDGE_WINDOW: FastPassCandidate[] = [
  denseCandidate("doc://clara", "Clara Peeters is a citizen of Belgium.", 0.8, 0, 0.9),
  denseCandidate("doc://refugees", "Belgium accepted refugees who emigrated from the region.", 0.5, 1, 0.74),
  denseCandidate("doc://office", "The migration office in Brussels processed the files.", 0.4, 2, 0.6),
];

/**
 * Multi-target comparison: two named arms, two retrieval passes, and a dense leg
 * that is confident about each arm separately — exactly the shape a flat-window
 * floor must not rescue.
 */
const COMPARISON_QUERY =
  "Are both the Museum of Crypto Art and the Ethereum Foundation located in the same city?";

const DENSE_COMPARISON_WINDOW: FastPassCandidate[] = [
  denseCandidate("doc://moca", "The Museum of Crypto Art is a virtual institution in New York.", 0.7, 0, 0.88),
  denseCandidate("doc://eth", "The Ethereum Foundation is based in Zug.", 0.68, 1, 0.87),
  denseCandidate("doc://join", "Both organizations fund digital art.", 0.5, 2, 0.7),
];

/** Corpus-synthesis question whose top passages are all confidently on-topic. */
const DENSE_GLOBAL_WINDOW: FastPassCandidate[] = [
  denseCandidate("doc://themes", "This document surveys the corpus and its main themes.", 0.7, 0, 0.9),
  denseCandidate("doc://corpus", "The corpus collects interviews with the directors.", 0.6, 1, 0.8),
  denseCandidate("doc://notes", "Meeting notes about the corpus.", 0.5, 2, 0.7),
];

/** A three-arm decomposition of the paraphrase question: a chain, not one hop. */
const XL_PARAPHRASE_CHAIN: QueryDecomposition = {
  kind: "nested_multihop",
  subQueries: [
    "digital preservation storage",
    "checksums verification",
    "format migration schedule",
  ],
  anchorEntities: [],
};

// ---------------------------------------------------------------------------
// Wave 28 routing-gap fixtures: possessive / chained 2-hop + temporal evolution
// ---------------------------------------------------------------------------

/**
 * Possessive 2-hop question. Hop-1 retrieves exactly the passage a flat pass
 * finds: the named entity's own biography. The answer, however, is a fact about
 * the *related* entity (where the father was born), which no surfaced passage
 * states — so one confident dense hit is a fragment, not the answer.
 */
const POSSESSIVE_BRIDGE_QUERY = "Where was Halvorsen's father born?";

/** Hop-1-only window with a confident dense hit (`0.72`) and a `0.12` spread. */
const CHAIN_HOP1_WINDOW: FastPassCandidate[] = [
  denseCandidate("doc://hop1", "Halvorsen is the founder of the Cinderlight studio in Bergen.", 0.7, 0, 0.72),
  denseCandidate("doc://hop1b", "Halvorsen founded Cinderlight in 2011.", 0.5, 1, 0.6),
  denseCandidate("doc://office", "The Bergen studio opened a second office.", 0.4, 2, 0.52),
];

/**
 * The same Hop-1 window with a hit crisp enough to satisfy *every* numeric
 * condition of the crisp single-document override (`denseTop1 = 0.86`, dense
 * top1/top2 spread `0.16`, three content tokens, two sub-queries). Without a
 * structural cue that override routes the chain fast at `c_conf ≈ 0.839`; only
 * {@link hasPossessiveOrChainedBridge} keeps it off the fast path.
 */
const CHAIN_CRISP_WINDOW: FastPassCandidate[] = [
  denseCandidate("doc://hop1", "Halvorsen is the founder of the Cinderlight studio in Bergen.", 0.8, 0, 0.86),
  denseCandidate("doc://hop1b", "Halvorsen founded Cinderlight in 2011.", 0.55, 1, 0.7),
  denseCandidate("doc://office", "The Bergen studio opened a second office.", 0.4, 2, 0.55),
];

/**
 * Single-hop controls. Each contains a possessive or an "of" relation that does
 * *not* chain a second entity, and each must keep routing fast:
 * "MOCA's charter" names the document the question is about, "Halvorsen's
 * spouse" is the answer itself, and "my coworkers' mugs" is first-person recall.
 */
const MOCA_FOUND_QUERY = "Who founded MOCA?";

const MOCA_FOUND_WINDOW: FastPassCandidate[] = [
  candidate("doc://moca", "MOCA was founded by Colborn Bell in 2020.", 0.9),
  candidate("doc://bio", "Colborn Bell is the founder of the Museum of Crypto Art.", 0.62),
  candidate("doc://press", "The museum opened with a crypto art show.", 0.44),
];

const CHARTER_QUERY = "What does MOCA's charter say about the board?";

const CHARTER_WINDOW: FastPassCandidate[] = [
  denseCandidate("doc://charter", "MOCA's charter says the board must approve every acquisition.", 0.8, 0, 0.84),
  denseCandidate("doc://board", "The board approves acquisitions under the charter.", 0.55, 1, 0.62),
  denseCandidate("doc://notes", "Board minutes quote the charter on acquisitions.", 0.4, 2, 0.5),
];

const COWORKERS_QUERY = "How much did I spend on my coworkers' mugs?";

const COWORKERS_WINDOW: FastPassCandidate[] = [
  denseCandidate("doc://receipt", "You spent thirty euros on mugs for your coworkers in April.", 0.6, 0, 0.66),
  denseCandidate("doc://ledger", "The April receipt lists four mugs.", 0.45, 1, 0.55),
  denseCandidate("doc://note", "Buy a card for the office.", 0.3, 2, 0.4),
];

/**
 * Temporal-evolution synthesis: the answer spans several documents / stages
 * ("the first battery pack …", "later packs …", "the current design …"), and
 * each surfaced passage states only one of them. No single passage answers it,
 * so the cue must widen the scope to the global pass.
 */
const EVOLUTION_QUERY = "How did the battery thermal architecture evolve over time across stages?";

const EVOLUTION_WINDOW: FastPassCandidate[] = [
  denseCandidate("doc://stage1", "The first battery pack cooled the cells with a single coolant plate.", 0.6, 0, 0.7),
  denseCandidate("doc://stage2", "Later packs added a serpentine channel between the modules.", 0.55, 1, 0.66),
  denseCandidate("doc://stage3", "The current design uses a cell-to-pack thermal mat.", 0.5, 2, 0.62),
];

// ---------------------------------------------------------------------------
// Wave 28 clean-run gaps: general relative, singular-relation and participial
// bridge syntax
// ---------------------------------------------------------------------------

/**
 * Three general English multi-hop shapes the clean Wave 28 run left on the fast
 * path. Each is pure syntax — no corpus name, no suite name, no query id — and
 * each names a second hop a flat retrieval pass cannot answer:
 *
 * - a relative clause over a role noun outside the closed entity-type list
 *   ("the artist who painted Head I"), reached through "the father of …";
 * - a *singular* kinship relation ("the wife of X") whose tail asks a further
 *   fact ("born", "die", "located"), which the plural-only vocabulary missed;
 * - an appositive / participial modifier inside a question ("named after the
 *   legendary King featured in …"), which carries the second entity without any
 *   relative pronoun at all.
 */
const ARTIST_BRIDGE_QUERY = "Who is the father of the artist who painted Head I?";

const ARTIST_HOP1_WINDOW: FastPassCandidate[] = [
  denseCandidate("doc://artist", "The artist painted Head I in 1958 and exhibited it in New York.", 0.8, 0, 0.86),
  denseCandidate("doc://painter", "The painter of Head I was born in Berlin.", 0.5, 1, 0.7),
  denseCandidate("doc://museum", "The museum bought Head I for its permanent collection.", 0.4, 2, 0.55),
];

const WIFE_BRIDGE_QUERY = "Where was the wife of Douglas Leiterman born?";

const WIFE_HOP1_WINDOW: FastPassCandidate[] = [
  denseCandidate("doc://leiterman", "Douglas Leiterman was a Canadian television producer.", 0.8, 0, 0.86),
  denseCandidate("doc://cbc", "Leiterman worked for the CBC through the 1960s.", 0.5, 1, 0.7),
  denseCandidate("doc://office", "The production office moved to Toronto.", 0.4, 2, 0.55),
];

const PARTICIPIAL_BRIDGE_QUERY =
  "The volcano, named after the legendary King featured in Historia Regum Britanniae, last erupted when?";

const PARTICIPIAL_HOP1_WINDOW: FastPassCandidate[] = [
  denseCandidate("doc://volcano", "The volcano last erupted in 1902 and has been dormant since.", 0.8, 0, 0.86),
  denseCandidate("doc://king", "The legendary King appears in Historia Regum Britanniae.", 0.5, 1, 0.7),
  denseCandidate("doc://chapter", "The chronicle describes the King's reign.", 0.4, 2, 0.55),
];


// ---------------------------------------------------------------------------
// Constants and structural detectors
// ---------------------------------------------------------------------------

describe("router constants", () => {
  test("default tau is the calibrated 0.55 and the sweep grid is frozen", () => {
    expect(DEFAULT_ROUTER_TAU).toBe(0.55);
    expect([...ROUTER_TAU_GRID]).toEqual([0.45, 0.5, 0.55, 0.6, 0.65]);
  });
});

describe("isGlobalSynthesisQuery", () => {
  test("detects cross-document and sensemaking phrasing", () => {
    const global = [
      GLOBAL_QUERY,
      "Summarize the timeline of the merger.",
      "Give me an overview of the interviews.",
      "Compare the two approaches overall.",
      "What factors drove the adoption across teams?",
      "How do all the workshops differ?",
      "Which patterns recur in every session?",
      "What is the evolution of the policy?",
      "Synthesis of the collected findings.",
      "Several documents mention the same incident combined.",
      "What are the key differences between the two eras?",
      "Überblick über alle Dokumente",
      "Fasse die Ergebnisse zusammen",
    ];
    for (const query of global) expect(isGlobalSynthesisQuery(query)).toBe(true);
  });

  test("leaves crisp single-fact questions alone", () => {
    const crisp = [
      CRISP_QUERY,
      "Who is Colborn Bell?",
      "Ines Halvorsen directed Cinderlight",
      "Which year did the Cinderlight studio move to Bergen?",
      "",
      "   ",
    ];
    for (const query of crisp) expect(isGlobalSynthesisQuery(query)).toBe(false);
  });
});

describe("queryContentTokens", () => {
  test("drops function words, folds inflections and de-duplicates", () => {
    expect(queryContentTokens("What are the main themes of the documents?")).toEqual([
      "main",
      "them",
      "document",
    ]);
    // "inhibits" and "inhibition" collapse onto the same stem.
    expect(queryContentTokens("inhibits inhibition inhibitors")).toEqual([
      "inhibit",
      "inhibitor",
    ]);
    expect(queryContentTokens("the of and what is it")).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// Confidence assessment
// ---------------------------------------------------------------------------

describe("assessConfidence", () => {
  test("a crisp single-hop hit scores high on every coverage arm", () => {
    const assessment = assessConfidence({ query: CRISP_QUERY, fusedTop5: CRISP_WINDOW });
    const c = assessment.components;

    expect(c.queryTokenCount).toBe(6);
    expect(c.cov2).toBe(1);
    expect(c.cov5).toBe(1);
    expect(c.docDiversity5).toBe(1);
    expect(c.lengthFactor).toBe(1);
    expect(c.covScore).toBe(1);
    expect(c.calTop1).toBe(0.92);
    expect(c.marginTop1Top5).toBeCloseTo(0.64, 10);
    expect(c.isMultihopOrGlobal).toBe(false);
    expect(c.ambiguousSeedRatio).toBe(0);
    // 0.45*1 + 0.30*0.92 + 0.25*0.64 = 0.886
    expect(assessment.confidence).toBeCloseTo(0.886, 10);
    expect(assessment.confidence).toBeGreaterThanOrEqual(0.65);
  });

  test("a confident Hop-1 fragment of a hidden bridge stays below tau", () => {
    const assessment = assessConfidence({ query: BRIDGE_QUERY, fusedTop5: BRIDGE_WINDOW });
    const c = assessment.components;

    // Only the Hop-1 entity is covered: the outer spouse/director hop is missing.
    expect(c.cov2).toBeCloseTo(2 / 6, 10);
    expect(c.cov5).toBeCloseTo(2 / 6, 10);
    expect(c.calTop1).toBe(0.85);
    expect(c.isMultihopOrGlobal).toBe(true);
    // 0.45*0.46667 + 0.30*0.85 + 0.25*0.55 - 0.30 = 0.3025
    expect(assessment.confidence).toBeCloseTo(0.3025, 10);
    expect(assessment.confidence).toBeLessThan(0.55);
  });

  test("the global-synthesis cue alone is enough to keep a covered window below tau", () => {
    const assessment = assessConfidence({ query: GLOBAL_QUERY, fusedTop5: GLOBAL_WINDOW });

    expect(isGlobalSynthesisQuery(GLOBAL_QUERY)).toBe(true);
    // Coverage is perfect, so only the structural penalty separates this from
    // a fast route: 0.45 + 0.24 + 0.075 - 0.30 = 0.465.
    expect(assessment.components.cov5).toBe(1);
    expect(assessment.components.isMultihopOrGlobal).toBe(true);
    expect(assessment.confidence).toBeCloseTo(0.465, 10);
    expect(assessment.confidence).toBeLessThan(0.55);
  });

  test("an ambiguous seed surface subtracts exactly 0.20 at ratio 0.8", () => {
    const clean = assessConfidence({ query: SEED_QUERY, fusedTop5: SEED_WINDOW });
    const ambiguous = assessConfidence({
      query: SEED_QUERY,
      fusedTop5: SEED_WINDOW,
      seedStats: AMBIGUOUS_SEEDS,
    });

    expect(clean.components.ambiguousSeedRatio).toBe(0);
    expect(ambiguous.components.ambiguousSeedRatio).toBe(0.8);
    // 0.25 * 0.8 = 0.20 penalty, and nothing else changed.
    expect(clean.confidence - ambiguous.confidence).toBeCloseTo(0.2, 10);
    expect(clean.confidence).toBeGreaterThanOrEqual(DEFAULT_ROUTER_TAU);
    expect(ambiguous.confidence).toBeLessThan(DEFAULT_ROUTER_TAU);
  });

  test("an empty fused window scores exactly zero", () => {
    const assessment = assessConfidence({ query: CRISP_QUERY, fusedTop5: [] });

    expect(assessment.confidence).toBe(0);
    expect(assessment.components.cov2).toBe(0);
    expect(assessment.components.cov5).toBe(0);
    expect(assessment.components.docDiversity5).toBe(0);
    expect(assessment.components.calTop1).toBe(0);
    expect(assessment.components.marginTop1Top5).toBe(0);
    // The query itself still has content tokens; nothing was retrieved.
    expect(assessment.components.queryTokenCount).toBe(6);
  });

  test("length damping is proportional: 1 token 0.4, 2 tokens 0.5, 4+ tokens 1.0", () => {
    const factor = (query: string): number =>
      assessConfidence({ query, fusedTop5: CRISP_WINDOW }).components.lengthFactor;

    expect(factor("Cinderlight")).toBe(0.4);
    expect(factor("Cinderlight Bergen")).toBe(0.5);
    expect(factor("Cinderlight Bergen studio")).toBe(0.75);
    expect(factor("Cinderlight Bergen studio office")).toBe(1);
    expect(factor("Cinderlight Bergen studio office lease")).toBe(1);
    expect(factor("what is the of and")).toBe(0);
  });

  test("chunks of one source document are one vote, not five", () => {
    const chunks = [0, 1, 2, 3, 4].map((chunk) =>
      candidate("doc://same", "Cinderlight Bergen studio office lease", 0.8, chunk),
    );
    const sameDoc = assessConfidence({ query: SEED_QUERY, fusedTop5: chunks });
    // Fragment suffixes collapse onto one document root: 1 distinct / min(5,5).
    expect(sameDoc.components.docDiversity5).toBe(0.2);

    const twoDistinct = [0, 1].map((chunk) =>
      candidate(chunk === 0 ? "doc://a" : "doc://b", "Cinderlight Bergen studio office lease", 0.8, chunk),
    );
    // Two documents over a two-candidate window is full diversity, not 2/5.
    expect(
      assessConfidence({ query: SEED_QUERY, fusedTop5: twoDistinct }).components.docDiversity5,
    ).toBe(1);

    const fragments = [
      candidate("doc://a#p1", "Cinderlight Bergen studio office lease", 0.8),
      candidate("doc://a#p2", "Cinderlight Bergen studio office lease", 0.7),
    ];
    const withFragments = assessConfidence({ query: SEED_QUERY, fusedTop5: fragments });
    expect(withFragments.components.docDiversity5).toBe(0.5);
  });

  test("facetCoverage uses the facet budget when given and cov5 otherwise", () => {
    const implicit = assessConfidence({ query: CRISP_QUERY, fusedTop5: CRISP_WINDOW });
    expect(implicit.components.facetCoverage).toBe(implicit.components.cov5);

    const explicit = assessConfidence({
      query: CRISP_QUERY,
      fusedTop5: CRISP_WINDOW,
      facetCount: 4,
      coveredFacetCount: 2,
    });
    expect(explicit.components.facetCoverage).toBe(0.5);

    const noneCovered = assessConfidence({
      query: CRISP_QUERY,
      fusedTop5: CRISP_WINDOW,
      facetCount: 3,
    });
    expect(noneCovered.components.facetCoverage).toBe(0);
  });

  test("clamps scores, seed ratios and facet fractions to [0, 1]", () => {
    const assessment = assessConfidence({
      query: SEED_QUERY,
      fusedTop5: [
        candidate("doc://hot", "Cinderlight studio Bergen production office", 1.4),
        candidate("doc://cold", "Cinderlight studio Bergen production office", -0.2),
      ],
      seedStats: [
        { surface: "cinderlight", candidateCount: Number.NaN },
        { surface: "office", candidateCount: 3 },
      ],
      facetCount: 4,
      coveredFacetCount: 9,
    });

    expect(assessment.components.calTop1).toBe(1);
    expect(assessment.components.marginTop1Top5).toBe(1);
    expect(assessment.components.ambiguousSeedRatio).toBe(0.5);
    expect(assessment.components.facetCoverage).toBe(1);
    expect(assessment.confidence).toBeGreaterThanOrEqual(0);
    expect(assessment.confidence).toBeLessThanOrEqual(1);
  });

  test("honours an explicit decomposition and an explicit global flag", () => {
    // The chained role-of bridge ("the spouse of the director of …") is a
    // structural cue of its own, so a caller-supplied `"simple"` decomposition
    // can no longer make this chain look single-hop.
    expect(hasPossessiveOrChainedBridge(BRIDGE_QUERY)).toBe(true);
    const bridgedAnyway = assessConfidence({
      query: BRIDGE_QUERY,
      fusedTop5: BRIDGE_WINDOW,
      decomposition: { kind: "simple", subQueries: [], anchorEntities: [] },
    });
    expect(bridgedAnyway.components.isMultihopOrGlobal).toBe(true);
    expect(bridgedAnyway.confidence).toBeLessThan(DEFAULT_ROUTER_TAU);

    // Without any structural cue the same window scores above tau, so the
    // escalation above is driven by the cue, not by the reranker score.
    const withoutCue = assessConfidence({
      query: "Ines Halvorsen Cinderlight debut feature",
      fusedTop5: BRIDGE_WINDOW,
      decomposition: { kind: "simple", subQueries: [], anchorEntities: [] },
    });
    expect(withoutCue.components.isMultihopOrGlobal).toBe(false);
    // 0.45*1 + 0.30*0.85 + 0.25*0.55 = 0.8425
    expect(withoutCue.confidence).toBeCloseTo(0.8425, 10);

    const forcedGlobal = assessConfidence({
      query: CRISP_QUERY,
      fusedTop5: CRISP_WINDOW,
      isGlobal: true,
    });
    expect(forcedGlobal.components.isMultihopOrGlobal).toBe(true);
    expect(forcedGlobal.confidence).toBeCloseTo(0.886 - 0.3, 10);
  });
});

// ---------------------------------------------------------------------------
// Phase 3 live-telemetry calibration
// ---------------------------------------------------------------------------

describe("phase 3 calibration", () => {
  test("a cross-lingual hit with zero lexical overlap routes fast on the dense signal", () => {
    const assessment = assessConfidence({
      query: CROSS_LINGUAL_QUERY,
      fusedTop5: CROSS_LINGUAL_WINDOW,
    });

    // No lexical bridge between the German question and the English documents.
    expect(assessment.components.cov2).toBe(0);
    expect(assessment.components.cov5).toBe(0);
    expect(assessment.components.covScore).toBeCloseTo(0.2, 10);
    expect(assessment.components.isMultihopOrGlobal).toBe(false);

    // The calibrated dense cosine supplies the semantic coverage instead:
    // 0.45*0.83 + 0.30*0.83 + 0.25*0.14 = 0.6575.
    expect(assessment.confidence).toBeGreaterThanOrEqual(0.65);
    expect(assessment.confidence).toBeCloseTo(0.6575, 10);

    const decision = routeQuery(assessment);
    expect(decision.route).toBe("routed_fast");
    expect(decision.reasonCodes).toEqual(["routed_fast"]);
  });

  test("first-person memory and declarative statements stay single-hop and route fast", () => {
    // Personal episodic recall is not global synthesis even though it says
    // "across all"; a plain scientific statement is not synthesis either.
    expect(isGlobalSynthesisQuery(MEMORY_QUERY)).toBe(false);
    expect(isGlobalSynthesisQuery("Aspirin reduces mortality.")).toBe(false);

    const assessment = assessConfidence({ query: MEMORY_QUERY, fusedTop5: MEMORY_WINDOW });
    expect(assessment.components.isMultihopOrGlobal).toBe(false);
    expect(assessment.confidence).toBeGreaterThanOrEqual(DEFAULT_ROUTER_TAU);

    const decision = routeQuery(assessment);
    expect(decision.route).toBe("routed_fast");
    expect(decision.reasonCodes).toEqual(["routed_fast"]);
  });

  test("a compound two-part synthesis question escalates via the multi-clause cue", () => {
    // The decomposer alone leaves this `"simple"`; the compound cue is what
    // recognises that the answer needs both arms.
    expect(isGlobalSynthesisQuery(COMPOUND_QUERY)).toBe(true);

    const assessment = assessConfidence({ query: COMPOUND_QUERY, fusedTop5: COMPOUND_WINDOW });
    expect(assessment.components.isMultihopOrGlobal).toBe(true);
    expect(assessment.confidence).toBeLessThan(DEFAULT_ROUTER_TAU);

    const decision = routeQuery(assessment);
    expect(decision.route).toBe("escalated");
    expect(decision.reasonCodes).toContain("multihop_or_global_cue");
  });

  test("a declarative claim with moderate scores takes the single-episode floor and routes fast", () => {
    expect(isDeclarativeStatement(DECLARATIVE_CLAIM)).toBe(true);
    expect(isGlobalSynthesisQuery(DECLARATIVE_CLAIM)).toBe(false);
    expect(hasRelativeBridgeClause(DECLARATIVE_CLAIM)).toBe(false);

    const assessment = assessConfidence({ query: DECLARATIVE_CLAIM, fusedTop5: DECLARATIVE_WINDOW });
    const c = assessment.components;

    // Moderate, not confident: thin top-2 coverage, a flat rerank window and a
    // dense cosine just above the coverage gate.
    expect(c.isMultihopOrGlobal).toBe(false);
    expect(c.calTop1).toBe(0.45);
    expect(c.cov2).toBeCloseTo(3 / 7, 10);
    expect(c.cov2).toBeGreaterThanOrEqual(0.25);
    expect(c.cov2).toBeLessThan(0.5);
    // Without the floor the linear form lands at 0.49875 — below tau, in the
    // exact band that used to escalate — so the calibrated 0.68 single-episode
    // floor is what routes it fast.
    expect(assessment.confidence).toBeCloseTo(0.68, 10);
    expect(assessment.confidence).toBeGreaterThanOrEqual(DEFAULT_ROUTER_TAU);

    const decision = routeQuery(assessment);
    expect(decision.route).toBe("routed_fast");
    expect(decision.reasonCodes).toEqual(["routed_fast"]);
  });

  test("a first-person episodic question with one moderate dense hit routes fast", () => {
    const assessment = assessConfidence({ query: EPISODIC_QUERY, fusedTop5: EPISODIC_WINDOW });

    expect(assessment.components.isMultihopOrGlobal).toBe(false);
    // The raw linear score is 0.46; the single-episode floor lifts it to 0.68.
    expect(assessment.confidence).toBeCloseTo(0.68, 10);
    expect(assessment.confidence).toBeGreaterThanOrEqual(DEFAULT_ROUTER_TAU);

    const decision = routeQuery(assessment);
    expect(decision.route).toBe("routed_fast");
    expect(decision.reasonCodes).toEqual(["routed_fast"]);
  });

  test("a relative-clause nested bridge is multi-hop and escalates even when the decomposer says simple", () => {
    // The decomposer leaves this `"simple"` and the global-synthesis detector
    // says no; only the relative-clause bridge cue can recognise the outer hop.
    expect(isGlobalSynthesisQuery(RELATIVE_BRIDGE_QUERY)).toBe(false);
    expect(hasRelativeBridgeClause(RELATIVE_BRIDGE_QUERY)).toBe(true);

    const assessment = assessConfidence({
      query: RELATIVE_BRIDGE_QUERY,
      fusedTop5: RELATIVE_BRIDGE_WINDOW,
    });
    expect(assessment.components.isMultihopOrGlobal).toBe(true);
    expect(assessment.confidence).toBeLessThan(DEFAULT_ROUTER_TAU);

    const decision = routeQuery(assessment);
    expect(decision.route).toBe("escalated");
    expect(decision.reasonCodes).toContain("multihop_or_global_cue");
  });
});

// ---------------------------------------------------------------------------
// Phase 4 live-telemetry calibration
// ---------------------------------------------------------------------------

describe("phase 4 calibration", () => {
  test("a declarative claim with a quantifier compound is single-document and routes fast", () => {
    // "multiple-step" is a bare quantifier inside a scientific statement, not
    // an aggregation request, so it must not trip the global-synthesis cue.
    expect(isGlobalSynthesisQuery(QUANTIFIER_CLAIM)).toBe(false);
    expect(isDeclarativeStatement(QUANTIFIER_CLAIM)).toBe(true);
    // The same guard covers the other bare quantifiers: only documents count.
    expect(isGlobalSynthesisQuery("Several patients recovered within a week.")).toBe(false);
    expect(isGlobalSynthesisQuery("Several documents mention the same incident combined.")).toBe(true);

    const assessment = assessConfidence({ query: QUANTIFIER_CLAIM, fusedTop5: QUANTIFIER_WINDOW });
    expect(assessment.components.isMultihopOrGlobal).toBe(false);

    const decision = routeQuery(assessment);
    expect(decision.route).toBe("routed_fast");
    expect(decision.reasonCodes).toEqual(["routed_fast"]);
  });

  test("a crisp single-document dense hit keeps a wh-complement question fast, but a 3-hop chain still escalates", () => {
    // Wave 40C: a bare `who` after an indirect-question preposition ("about who
    // owns …") with zero anchors is a wh-complement, not a relative-clause hop,
    // so the decomposer now correctly leaves it `"simple"`; the crisp dense hit
    // still routes fast.
    expect(decomposeQuery(PARAPHRASE_QUERY).kind).toBe("simple");
    expect(PARAPHRASE_WINDOW[0]?.denseScore).toBe(0.84);
    expect(PARAPHRASE_WINDOW[1]?.denseScore).toBe(0.68);

    const crisp = assessConfidence({ query: PARAPHRASE_QUERY, fusedTop5: PARAPHRASE_WINDOW });
    // Lexical overlap is structurally empty; the dense margin carries it.
    expect(crisp.components.cov2).toBe(0);
    expect(crisp.components.isMultihopOrGlobal).toBe(false);
    expect(crisp.confidence).toBeGreaterThanOrEqual(DEFAULT_ROUTER_TAU);
    expect(routeQuery(crisp).route).toBe("routed_fast");

    const chain = assessConfidence({
      query: PARAPHRASE_QUERY,
      fusedTop5: PARAPHRASE_WINDOW,
      decomposition: THREE_HOP_DECOMPOSITION,
    });
    expect(THREE_HOP_DECOMPOSITION.subQueries.length).toBe(3);
    expect(chain.components.isMultihopOrGlobal).toBe(true);
    expect(chain.confidence).toBeLessThan(DEFAULT_ROUTER_TAU);

    const decision = routeQuery(chain);
    expect(decision.route).toBe("escalated");
    expect(decision.reasonCodes).toContain("multihop_or_global_cue");
  });

  test("a genuine two-sub-query nested chain still takes the crisp dense floor", () => {
    // Positive coverage of `CRISP_DENSE_MAX_SUBQUERIES = 2`: a question the
    // decomposer genuinely splits into two micro-queries ("archive record" /
    // "which year") is still answerable by one crisp passage when no relative
    // clause or possessive bridge names a second hop.
    const query = "What did the archive record in which year?";
    const decomposition = decomposeQuery(query);
    expect(decomposition.kind).toBe("nested_multihop");
    expect(decomposition.subQueries.length).toBe(2);
    expect(hasRelativeBridgeClause(query)).toBe(false);
    expect(hasPossessiveOrChainedBridge(query)).toBe(false);

    const assessment = assessConfidence({ query, fusedTop5: PARAPHRASE_WINDOW });
    expect(assessment.components.isMultihopOrGlobal).toBe(false);
    expect(assessment.confidence).toBeGreaterThanOrEqual(DEFAULT_ROUTER_TAU);
    expect(routeQuery(assessment).route).toBe("routed_fast");
  });
});

// ---------------------------------------------------------------------------
// Wave 28 F9 live-telemetry calibration
// ---------------------------------------------------------------------------

describe("wave 28 F9 calibration", () => {
  test("a cross-lingual paraphrase with zero lexical overlap and a close bilingual sibling stays fast", () => {
    // Nothing structural names a second hop: no comparison arms, no nested
    // relation chain, no synthesis cue, no relative-clause bridge.
    expect(decomposeQuery(XL_PARAPHRASE_QUERY).kind).toBe("simple");
    expect(isGlobalSynthesisQuery(XL_PARAPHRASE_QUERY)).toBe(false);
    expect(hasRelativeBridgeClause(XL_PARAPHRASE_QUERY)).toBe(false);

    const assessment = assessConfidence({
      query: XL_PARAPHRASE_QUERY,
      fusedTop5: XL_PARAPHRASE_WINDOW,
    });
    const c = assessment.components;

    // No lexical bridge to the passage that answers the question …
    expect(c.cov2).toBe(0);
    expect(c.cov5).toBe(0);
    // … and the German statement of the same fact sits at rank 2, so the dense
    // spread is 0.03 and the rerank window is flat.
    expect(XL_PARAPHRASE_WINDOW[0]?.denseScore).toBe(0.66);
    expect(XL_PARAPHRASE_WINDOW[1]?.denseScore).toBe(0.64);
    expect(c.marginTop1Top5).toBeCloseTo(0.03, 10);
    expect(c.isMultihopOrGlobal).toBe(false);

    // The linear form alone — 0.45·effectiveCov + 0.30·calTop1 + 0.25·effectiveMargin
    // with the dense margin scaled by 2.5 — is 0.51375: below tau, the exact
    // escalation that took the Wave 28 metric from 0.631 to 0.000. The dense
    // single-hop floor is what keeps it fast.
    const linearForm =
      0.45 * Math.max(c.covScore, 0.66) +
      0.3 * c.calTop1 +
      0.25 * Math.max(c.marginTop1Top5, (0.66 - 0.63) * 2.5);
    expect(linearForm).toBeCloseTo(0.513_75, 10);
    expect(linearForm).toBeLessThan(DEFAULT_ROUTER_TAU);
    expect(assessment.confidence).toBeCloseTo(0.62, 10);
    expect(assessment.confidence).toBeGreaterThanOrEqual(DEFAULT_ROUTER_TAU);

    const decision = routeQuery(assessment);
    expect(decision.route).toBe("routed_fast");
    expect(decision.reasonCodes).toEqual(["routed_fast"]);
  });

  test("the soft dense gate fires only when the reranker confirms the same passage", () => {
    // denseTop1 = 0.56 is under the 0.58 hard gate, but the reranker trusts the
    // same passage at 0.72 (> the 0.70 confirmation bar).
    const confirmed = assessConfidence({
      query: XL_PARAPHRASE_QUERY,
      fusedTop5: XL_PARAPHRASE_SOFT_WINDOW,
    });
    expect(confirmed.components.calTop1).toBe(0.72);
    expect(confirmed.confidence).toBeCloseTo(0.62, 10);
    expect(routeQuery(confirmed).route).toBe("routed_fast");

    // Wave 39C: the same *non-overlapping* window with an unconfirmed rerank
    // (0.60) and a `0.06` dense margin is now the paraphrase single-hop shape
    // itself — the dense head, not the reranker, is the grounding signal when
    // `cov2 = 0`. It takes the same floor instead of escalating into
    // sub-query drift.
    const unconfirmed = assessConfidence({
      query: XL_PARAPHRASE_QUERY,
      fusedTop5: XL_PARAPHRASE_SOFT_UNCONFIRMED_WINDOW,
    });
    expect(unconfirmed.components.cov2).toBe(0);
    expect(unconfirmed.confidence).toBeCloseTo(0.62, 10);
    expect(routeQuery(unconfirmed).route).toBe("routed_fast");

    // A faint dense window is still not grounded: the paraphrase floor needs a
    // real head (`denseTop1 >= 0.48`), and `0.35` is a Hop-1 fragment.
    const faint = assessConfidence({
      query: XL_PARAPHRASE_QUERY,
      fusedTop5: XL_PARAPHRASE_WEAK_WINDOW,
    });
    expect(faint.confidence).toBeLessThan(DEFAULT_ROUTER_TAU);
    expect(routeQuery(faint).route).toBe("escalated");
  });

  test("an ambiguous seed surface cancels the dense single-hop floor", () => {
    const clean = assessConfidence({ query: XL_PARAPHRASE_QUERY, fusedTop5: XL_PARAPHRASE_WINDOW });
    const ambiguous = assessConfidence({
      query: XL_PARAPHRASE_QUERY,
      fusedTop5: XL_PARAPHRASE_WINDOW,
      seedStats: [
        { surface: "archives", candidateCount: 3 },
        { surface: "files", candidateCount: 1 },
      ],
    });

    expect(clean.components.ambiguousSeedRatio).toBe(0);
    expect(ambiguous.components.ambiguousSeedRatio).toBe(0.5);
    // 0.45·0.66 + 0.30·0.66 + 0.25·0.075 − 0.25·0.5 = 0.38875.
    expect(ambiguous.confidence).toBeCloseTo(0.388_75, 10);
    expect(routeQuery(ambiguous).route).toBe("escalated");
    expect(routeQuery(ambiguous).reasonCodes).toContain("ambiguous_seeds");
  });

  test("a 2-hop nested bridge with a confident dense hit still escalates", () => {
    expect(decomposeQuery(BRIDGE_QUERY).kind).toBe("nested_multihop");
    expect(DENSE_BRIDGE_WINDOW[0]?.denseScore).toBeGreaterThanOrEqual(0.58);

    const assessment = assessConfidence({ query: BRIDGE_QUERY, fusedTop5: DENSE_BRIDGE_WINDOW });
    expect(assessment.components.isMultihopOrGlobal).toBe(true);
    expect(assessment.confidence).toBeLessThan(DEFAULT_ROUTER_TAU);

    const decision = routeQuery(assessment);
    expect(decision.route).toBe("escalated");
    expect(decision.reasonCodes).toContain("multihop_or_global_cue");
  });

  test("a relative-clause bridge and a 3-way chain still escalate on the flat paraphrase window", () => {
    // The decomposer leaves this `"simple"`, so the syntactic cue carries it.
    expect(decomposeQuery(RELATIVE_BRIDGE_QUERY).kind).toBe("simple");
    expect(hasRelativeBridgeClause(RELATIVE_BRIDGE_QUERY)).toBe(true);

    const bridged = assessConfidence({
      query: RELATIVE_BRIDGE_QUERY,
      fusedTop5: DENSE_RELATIVE_BRIDGE_WINDOW,
    });
    expect(bridged.components.isMultihopOrGlobal).toBe(true);
    expect(bridged.confidence).toBeLessThan(DEFAULT_ROUTER_TAU);
    expect(routeQuery(bridged).reasonCodes).toContain("multihop_or_global_cue");

    // The same flat window the floor just rescued becomes a chain once the
    // decomposer names three micro-queries.
    const chained = assessConfidence({
      query: XL_PARAPHRASE_QUERY,
      fusedTop5: XL_PARAPHRASE_WINDOW,
      decomposition: XL_PARAPHRASE_CHAIN,
    });
    expect(chained.components.isMultihopOrGlobal).toBe(true);
    expect(chained.confidence).toBeLessThan(DEFAULT_ROUTER_TAU);
    expect(routeQuery(chained).route).toBe("escalated");
    expect(routeQuery(chained).reasonCodes).toContain("multihop_or_global_cue");
  });

  test("global synthesis and multi-target comparison questions still escalate", () => {
    expect(isGlobalSynthesisQuery(GLOBAL_QUERY)).toBe(true);
    expect(decomposeQuery(GLOBAL_QUERY).kind).toBe("simple");
    const global = assessConfidence({ query: GLOBAL_QUERY, fusedTop5: DENSE_GLOBAL_WINDOW });
    expect(global.components.isMultihopOrGlobal).toBe(true);
    expect(global.confidence).toBeLessThan(DEFAULT_ROUTER_TAU);
    expect(routeQuery(global).reasonCodes).toContain("multihop_or_global_cue");

    // Two named arms: the decomposer splits them, and each arm's passage is
    // confidently on-topic, which must not read as one answered question.
    expect(decomposeQuery(COMPARISON_QUERY).kind).toBe("comparison");
    const comparison = assessConfidence({
      query: COMPARISON_QUERY,
      fusedTop5: DENSE_COMPARISON_WINDOW,
    });
    expect(comparison.components.isMultihopOrGlobal).toBe(true);
    expect(comparison.confidence).toBeLessThan(DEFAULT_ROUTER_TAU);
    expect(routeQuery(comparison).route).toBe("escalated");
    expect(routeQuery(comparison).reasonCodes).toContain("multihop_or_global_cue");
  });

  test("a weak dense hit stays a plausible Hop-1 fragment and escalates", () => {
    const assessment = assessConfidence({
      query: XL_PARAPHRASE_QUERY,
      fusedTop5: XL_PARAPHRASE_WEAK_WINDOW,
    });

    expect(XL_PARAPHRASE_WEAK_WINDOW[0]?.denseScore).toBe(0.35);
    expect(assessment.components.cov2).toBe(0);
    expect(assessment.confidence).toBeLessThan(DEFAULT_ROUTER_TAU);

    const decision = routeQuery(assessment);
    expect(decision.route).toBe("escalated");
    expect(decision.reasonCodes.length).toBeGreaterThan(0);
  });
});

// ---------------------------------------------------------------------------
// Wave 28 routing-gap calibration: possessive / chained bridges + evolution
// ---------------------------------------------------------------------------

describe("wave 28 possessive and chained bridge cues", () => {
  test("detects possessive and role-of chains, and only those", () => {
    const chained = [
      POSSESSIVE_BRIDGE_QUERY,
      "Where was Halvorsen’s father born?",
      "Who is the mother of Halvorsen's spouse?",
      "Who is Halvorsen's spouse's mother?",
      "When did the founder of Cinderlight die?",
      "Who is the spouse of the founder of Cinderlight?",
      "Which university did the director of Cinderlight attend?",
      "What is the birthplace of the director of Cinderlight?",
      "Where is Halvorsen's founder from?",
      "What company did Halvorsen's creator found?",
      "What is the capital of the country where Halvorsen was born?",
    ];
    for (const query of chained) expect(hasPossessiveOrChainedBridge(query)).toBe(true);

    // Possessive / "of" forms that name the answer or the document, not a
    // second entity, stay single-hop.
    const singleHop = [
      MOCA_FOUND_QUERY,
      CHARTER_QUERY,
      XL_PARAPHRASE_QUERY,
      COWORKERS_QUERY,
      "Who is Halvorsen's spouse?",
      "Who is the CEO of Cinderlight?",
      "What is the headquarters of Cinderlight?",
      "What did the director of the film say about the budget?",
      "What is the capital of France?",
      "What did MOCA's founder say about the crypto market?",
      MEMORY_QUERY,
      EPISODIC_QUERY,
      DECLARATIVE_CLAIM,
      CRISP_QUERY,
      SEED_QUERY,
    ];
    for (const query of singleHop) expect(hasPossessiveOrChainedBridge(query)).toBe(false);
  });

  test("a possessive 2-hop question escalates at denseTop1 = 0.72", () => {
    // The decomposer already walks the possessive chain, but the dense leg is
    // confident about Hop-1 only.
    expect(decomposeQuery(POSSESSIVE_BRIDGE_QUERY).kind).toBe("nested_multihop");
    expect(CHAIN_HOP1_WINDOW[0]?.denseScore).toBe(0.72);
    expect(hasPossessiveOrChainedBridge(POSSESSIVE_BRIDGE_QUERY)).toBe(true);

    const assessment = assessConfidence({
      query: POSSESSIVE_BRIDGE_QUERY,
      fusedTop5: CHAIN_HOP1_WINDOW,
    });
    expect(assessment.components.isMultihopOrGlobal).toBe(true);
    // 0.45*0.35 + 0.30*0.72 + 0.25*0.20 − 0.30 = 0.1235: only the named entity's
    // own passage is covered (cov2 = cov5 = 1/3), the outer "born" hop is not,
    // so the dense arms never substitute for coverage.
    expect(assessment.confidence).toBeCloseTo(0.1235, 10);
    expect(assessment.confidence).toBeLessThan(DEFAULT_ROUTER_TAU);

    const decision = routeQuery(assessment);
    expect(decision.route).toBe("escalated");
    expect(decision.reasonCodes).toContain("multihop_or_global_cue");
  });

  test("every possessive / chained 2-hop shape escalates on a confident Hop-1 window", () => {
    const chained = [
      POSSESSIVE_BRIDGE_QUERY,
      "Who is the mother of Halvorsen's spouse?",
      "Who is Halvorsen's spouse's mother?",
      "When did the founder of Cinderlight die?",
      "Who is the spouse of the founder of Cinderlight?",
      "Which university did the director of Cinderlight attend?",
      "What is the birthplace of the director of Cinderlight?",
      "Where is Halvorsen's founder from?",
      "What company did Halvorsen's creator found?",
      "What is the capital of the country where Halvorsen was born?",
    ];
    for (const query of chained) {
      for (const window of [CHAIN_HOP1_WINDOW, CHAIN_CRISP_WINDOW]) {
        const decision = routeQuery(assessConfidence({ query, fusedTop5: window }));
        expect(decision.route).toBe("escalated");
        expect(decision.reasonCodes).toContain("multihop_or_global_cue");
        expect(decision.confidence).toBeLessThan(decision.tau);
      }
    }
  });

  test("the crisp single-document override cannot rescue a chained question", () => {
    // Every *numeric* condition of the crisp override is met on this window …
    expect(CHAIN_CRISP_WINDOW[0]?.denseScore).toBe(0.86);
    expect(
      (CHAIN_CRISP_WINDOW[0]?.denseScore ?? 0) - (CHAIN_CRISP_WINDOW[1]?.denseScore ?? 0),
    ).toBeCloseTo(0.16, 10);
    expect(queryContentTokens(POSSESSIVE_BRIDGE_QUERY).length).toBeLessThanOrEqual(12);
    expect(decomposeQuery(POSSESSIVE_BRIDGE_QUERY).subQueries.length).toBeLessThanOrEqual(2);

    // … yet the chain cue keeps the −0.30 penalty and the question escalates:
    // 0.45·0.35 + 0.30·0.86 + 0.25·0.31 − 0.30 = 0.193. Without the cue the
    // crisp override fires, the dense arms replace the lexical ones and the same
    // window routes fast at 0.45·0.86 + 0.30·0.86 + 0.25·0.775 ≈ 0.839.
    const assessment = assessConfidence({
      query: POSSESSIVE_BRIDGE_QUERY,
      fusedTop5: CHAIN_CRISP_WINDOW,
    });
    expect(assessment.components.isMultihopOrGlobal).toBe(true);
    expect(assessment.confidence).toBeCloseTo(0.193, 10);
    expect(assessment.confidence).toBeLessThan(DEFAULT_ROUTER_TAU);

    const decision = routeQuery(assessment);
    expect(decision.route).toBe("escalated");
    expect(decision.reasonCodes).toContain("multihop_or_global_cue");
  });

  test("simple single-hop questions with a possessive or an of-relation stay fast", () => {
    const fast: ReadonlyArray<readonly [string, FastPassCandidate[]]> = [
      [MOCA_FOUND_QUERY, MOCA_FOUND_WINDOW],
      [CHARTER_QUERY, CHARTER_WINDOW],
      [XL_PARAPHRASE_QUERY, XL_PARAPHRASE_WINDOW],
      [COWORKERS_QUERY, COWORKERS_WINDOW],
      [DECLARATIVE_CLAIM, DECLARATIVE_WINDOW],
      [MEMORY_QUERY, MEMORY_WINDOW],
    ];
    for (const [query, window] of fast) {
      expect(hasPossessiveOrChainedBridge(query)).toBe(false);
      expect(isGlobalSynthesisQuery(query)).toBe(false);
      const decision = routeQuery(assessConfidence({ query, fusedTop5: window }));
      expect(decision.route).toBe("routed_fast");
      expect(decision.reasonCodes).toEqual(["routed_fast"]);
    }
  });
});

describe("wave 28 general relative, singular-relation and participial bridges", () => {
  test("detects the three general multi-hop syntax shapes the clean run missed", () => {
    // The shapes that returned `false` for both detectors before this cue. The
    // role-of link on its own is a single relation, so the nested relative
    // clause is what carries the second hop of the first shape; the singular
    // relation and the participial modifier each carry their own.
    expect(hasRelativeBridgeClause(ARTIST_BRIDGE_QUERY)).toBe(true);
    expect(hasPossessiveOrChainedBridge(ARTIST_BRIDGE_QUERY)).toBe(false);
    expect(hasPossessiveOrChainedBridge(WIFE_BRIDGE_QUERY)).toBe(true);
    expect(hasRelativeBridgeClause(PARTICIPIAL_BRIDGE_QUERY)).toBe(true);

    // The singular relation chains exactly like the kinship forms already in
    // the vocabulary, for every trailing further-fact cue.
    for (const query of [
      WIFE_BRIDGE_QUERY,
      "When did the wife of Douglas Leiterman die?",
      "Where is the wife of Douglas Leiterman located?",
    ]) {
      expect(hasPossessiveOrChainedBridge(query)).toBe(true);
    }

    // …and so does a relative clause over any role noun, not just the closed
    // entity-type list: "the artist / painter / engineer who …".
    for (const query of [
      ARTIST_BRIDGE_QUERY,
      "Who is the father of the painter who exhibited Head I?",
      "Who is the mother of the engineer who built the bridge?",
      "Who is the spouse of the scientist who discovered the isotope?",
    ]) {
      expect(hasRelativeBridgeClause(query)).toBe(true);
    }

    // Participial / appositive bridges are recognised by the same cue, for the
    // whole closed phrase list and inside any question.
    for (const query of [
      PARTICIPIAL_BRIDGE_QUERY,
      "Which novel, written by the author featured in the archive, sold best?",
      "Which building, designed by the architect named after the founder, was restored?",
      "Which island, located in the strait owned by the company, was fortified?",
    ]) {
      expect(hasRelativeBridgeClause(query)).toBe(true);
    }
  });

  test("the singular relation and the role nouns still leave the relation-as-answer forms single-hop", () => {
    for (const query of [
      // The relation *is* the answer, so there is no second hop.
      "Who is the wife of Douglas Leiterman?",
      "Who is the father of the artist?",
      "Who is the architect of Cinderlight?",
      "What is the capital of France?",
      "What did the director of the film say about the budget?",
    ]) {
      expect(hasPossessiveOrChainedBridge(query)).toBe(false);
      expect(hasRelativeBridgeClause(query)).toBe(false);
    }

    // A role noun in a possessive still chains when a further fact follows.
    expect(hasPossessiveOrChainedBridge("Where was Cinderlight's architect born?")).toBe(true);
    expect(hasPossessiveOrChainedBridge("Who was the painter's teacher?")).toBe(false);
  });

  test("declarative claims and first-person memory never trip the new shapes", () => {
    for (const statement of [
      "The study founded by researchers showed that the drug works.",
      "The artist who painted Head I died in 1970.",
      "The volcano named after the legendary King last erupted in 1902.",
      "Aspirin reduces mortality.",
    ]) {
      expect(isDeclarativeStatement(statement)).toBe(true);
      expect(hasRelativeBridgeClause(statement)).toBe(false);
      expect(hasPossessiveOrChainedBridge(statement)).toBe(false);
    }

    // Personal recall is single-episode even with a participial modifier.
    for (const memory of [
      "How much did I spend on my coworkers' mugs?",
      "How much did I pay for the print painted by my friend?",
    ]) {
      expect(hasRelativeBridgeClause(memory)).toBe(false);
      expect(hasPossessiveOrChainedBridge(memory)).toBe(false);
    }
  });

  test("every new bridge shape escalates a confident Hop-1 window", () => {
    const bridged: ReadonlyArray<readonly [string, FastPassCandidate[], number]> = [
      [ARTIST_BRIDGE_QUERY, ARTIST_HOP1_WINDOW, 0.3955],
      [WIFE_BRIDGE_QUERY, WIFE_HOP1_WINDOW, 0.3055],
      [PARTICIPIAL_BRIDGE_QUERY, PARTICIPIAL_HOP1_WINDOW, 0.4135],
    ];
    for (const [query, window, expected] of bridged) {
      // Every *numeric* condition of the crisp single-document override is met
      // on these windows: a short question, one crisp dense hit (0.86 against
      // 0.70, a 0.16 margin) and a caller-supplied `"simple"` decomposition.
      expect(queryContentTokens(query).length).toBeLessThanOrEqual(12);
      expect(window[0]?.denseScore).toBe(0.86);
      expect((window[0]?.denseScore ?? 0) - (window[1]?.denseScore ?? 0)).toBeCloseTo(0.16, 10);

      const assessment = assessConfidence({
        query,
        fusedTop5: window,
        // Red proof: even when the caller asserts a single-hop decomposition,
        // the syntactic cue alone must keep the −0.30 penalty. Without it the
        // crisp override fires and the same window routes fast at 0.83875.
        decomposition: { kind: "simple", subQueries: [], anchorEntities: [] },
      });
      expect(assessment.components.isMultihopOrGlobal).toBe(true);
      expect(assessment.confidence).toBeCloseTo(expected, 10);
      expect(assessment.confidence).toBeLessThan(DEFAULT_ROUTER_TAU);

      const decision = routeQuery(assessment);
      expect(decision.route).toBe("escalated");
      expect(decision.reasonCodes).toContain("multihop_or_global_cue");
    }
  });

  test("the single-hop controls still return no bridge and route fast", () => {
    // Exactly the guardrail set: a one-hop question, the document-naming
    // possessive, the cross-lingual paraphrase, the relation-as-answer forms
    // and the first-person recall must keep returning `false` for both cues.
    const singleHop = [
      MOCA_FOUND_QUERY,
      CHARTER_QUERY,
      XL_PARAPHRASE_QUERY,
      "Who is Halvorsen's spouse?",
      "Who is the CEO of Cinderlight?",
      "What is the headquarters of Cinderlight?",
      COWORKERS_QUERY,
    ];
    for (const query of singleHop) {
      expect(hasRelativeBridgeClause(query)).toBe(false);
      expect(hasPossessiveOrChainedBridge(query)).toBe(false);
    }

    const fast: ReadonlyArray<readonly [string, FastPassCandidate[]]> = [
      [MOCA_FOUND_QUERY, MOCA_FOUND_WINDOW],
      [CHARTER_QUERY, CHARTER_WINDOW],
      [XL_PARAPHRASE_QUERY, XL_PARAPHRASE_WINDOW],
      [COWORKERS_QUERY, COWORKERS_WINDOW],
    ];
    for (const [query, window] of fast) {
      const decision = routeQuery(assessConfidence({ query, fusedTop5: window }));
      expect(decision.route).toBe("routed_fast");
      expect(decision.reasonCodes).toEqual(["routed_fast"]);
    }

    // Declarative claims stay single-document verification and route fast on
    // the single-episode floor, exactly as before this cue.
    expect(hasRelativeBridgeClause(DECLARATIVE_CLAIM)).toBe(false);
    const declarative = routeQuery(
      assessConfidence({ query: DECLARATIVE_CLAIM, fusedTop5: DECLARATIVE_WINDOW }),
    );
    expect(declarative.route).toBe("routed_fast");
    expect(declarative.reasonCodes).toEqual(["routed_fast"]);
  });
});

describe("wave 28 temporal-evolution synthesis cues", () => {
  test("detects multi-document temporal evolution as corpus synthesis", () => {
    const evolution = [
      EVOLUTION_QUERY,
      "How did the battery thermal architecture evolve over time?",
      "What stages did the rollout go through?",
      "What stages did the programme go through?",
      "How did the pricing trajectory change?",
      "How did the platform evolve across releases?",
      "What is the chronology of the recalls?",
      "What is the progression of the policy over time?",
    ];
    for (const query of evolution) expect(isGlobalSynthesisQuery(query)).toBe(true);

    // The same guard as every other synthesis cue: first-person memory and
    // declarative claims never widen to the corpus. A scientific claim that
    // merely *mentions* an evolution stays single-document, because the
    // temporal cues live in the question-form cue list only.
    for (const query of [
      MEMORY_QUERY,
      EPISODIC_QUERY,
      DECLARATIVE_CLAIM,
      QUANTIFIER_CLAIM,
      "The evolution of the species was gradual.",
      "The progression of the disease was rapid.",
    ]) {
      expect(isGlobalSynthesisQuery(query)).toBe(false);
    }
    expect(isDeclarativeStatement("The evolution of the species was gradual.")).toBe(true);
  });

  test("a temporal-evolution question escalates into the global pass", () => {
    expect(isGlobalSynthesisQuery(EVOLUTION_QUERY)).toBe(true);
    // Each surfaced passage states one stage only, so one confident hit is not
    // the answer even with a dense cosine of 0.70.
    expect(EVOLUTION_WINDOW[0]?.denseScore).toBe(0.7);

    const assessment = assessConfidence({ query: EVOLUTION_QUERY, fusedTop5: EVOLUTION_WINDOW });
    expect(assessment.components.isMultihopOrGlobal).toBe(true);
    expect(assessment.confidence).toBeLessThan(DEFAULT_ROUTER_TAU);

    const decision = routeQuery(assessment);
    expect(decision.route).toBe("escalated");
    expect(decision.reasonCodes).toContain("multihop_or_global_cue");
  });

  test("crisp single-fact questions are still not temporal synthesis", () => {
    for (const query of [
      XL_PARAPHRASE_QUERY,
      MOCA_FOUND_QUERY,
      CHARTER_QUERY,
      COWORKERS_QUERY,
      CRISP_QUERY,
      "Ines Halvorsen directed Cinderlight",
      "Which year did the Cinderlight studio move to Bergen?",
      DECLARATIVE_CLAIM,
      "Aspirin reduces mortality.",
    ]) {
      expect(isGlobalSynthesisQuery(query)).toBe(false);
    }
  });
});

// ---------------------------------------------------------------------------
// Routing
// ---------------------------------------------------------------------------

describe("routeQuery", () => {
  test("routes a crisp hit fast with the routed_fast reason", () => {
    const decision = routeQuery(assessConfidence({ query: CRISP_QUERY, fusedTop5: CRISP_WINDOW }));

    expect(decision.route).toBe("routed_fast");
    expect(decision.reasonCodes).toEqual(["routed_fast"]);
    expect(decision.tau).toBe(DEFAULT_ROUTER_TAU);
    expect(decision.confidence).toBeCloseTo(0.886, 10);
  });

  test("escalates a hidden bridge and names the multi-hop cue", () => {
    const decision = routeQuery(assessConfidence({ query: BRIDGE_QUERY, fusedTop5: BRIDGE_WINDOW }));

    expect(decision.route).toBe("escalated");
    expect(decision.reasonCodes).toContain("multihop_or_global_cue");
    expect(decision.reasonCodes).toContain("low_token_coverage");
    expect(decision.confidence).toBeLessThan(decision.tau);
  });

  test("escalates a global synthesis question", () => {
    const decision = routeQuery(assessConfidence({ query: GLOBAL_QUERY, fusedTop5: GLOBAL_WINDOW }));

    expect(decision.route).toBe("escalated");
    expect(decision.reasonCodes).toContain("multihop_or_global_cue");
  });

  test("escalates on ambiguous seeds and says so", () => {
    const clean = routeQuery(assessConfidence({ query: SEED_QUERY, fusedTop5: SEED_WINDOW }));
    const ambiguous = routeQuery(
      assessConfidence({ query: SEED_QUERY, fusedTop5: SEED_WINDOW, seedStats: AMBIGUOUS_SEEDS }),
    );

    expect(clean.route).toBe("routed_fast");
    expect(ambiguous.route).toBe("escalated");
    expect(ambiguous.reasonCodes).toEqual(["ambiguous_seeds"]);
    expect(ambiguous.confidence).toBeCloseTo(clean.confidence - 0.2, 10);
  });

  test("escalates an empty window with coverage, trust and margin causes", () => {
    const decision = routeQuery(assessConfidence({ query: CRISP_QUERY, fusedTop5: [] }));

    expect(decision.route).toBe("escalated");
    expect(decision.confidence).toBe(0);
    expect(decision.reasonCodes).toEqual([
      "low_token_coverage",
      "low_top1_confidence",
      "flat_margin",
    ]);
  });

  test("names low trust and a flat margin on a weak, tied window", () => {
    const decision = routeQuery(
      assessConfidence({
        query: SEED_QUERY,
        fusedTop5: [
          candidate("doc://a", "Cinderlight released a statement.", 0.4),
          candidate("doc://b", "Studio schedules were reshuffled.", 0.39),
        ],
      }),
    );

    expect(decision.route).toBe("escalated");
    expect(decision.reasonCodes).toContain("low_top1_confidence");
    expect(decision.reasonCodes).toContain("flat_margin");
  });

  test("tau = 0 disables escalation", () => {
    const assessment = assessConfidence({ query: BRIDGE_QUERY, fusedTop5: BRIDGE_WINDOW });
    const decision = routeQuery(assessment, 0);

    expect(decision.route).toBe("routed_fast");
    expect(decision.reasonCodes).toEqual(["router_disabled"]);
    expect(decision.tau).toBe(0);
    expect(decision.confidence).toBe(assessment.confidence);
  });

  test("a raised tau moves a fast hit across the boundary", () => {
    const assessment = assessConfidence({ query: SEED_QUERY, fusedTop5: SEED_WINDOW });
    expect(routeQuery(assessment, 0.65).route).toBe("routed_fast");
    expect(routeQuery(assessment, 0.75).route).toBe("escalated");
    expect(routeQuery(assessment, 0.75).reasonCodes.length).toBeGreaterThan(0);
  });
});

// ---------------------------------------------------------------------------
// Determinism and zero-oracle / zero-network invariants
// ---------------------------------------------------------------------------

describe("determinism and zero fetch", () => {
  test("identical input yields byte-identical assessments and decisions", () => {
    const input = { query: BRIDGE_QUERY, fusedTop5: BRIDGE_WINDOW, seedStats: AMBIGUOUS_SEEDS };
    const first = assessConfidence(input);
    const second = assessConfidence(input);

    expect(JSON.stringify(second)).toBe(JSON.stringify(first));
    expect(JSON.stringify(routeQuery(second))).toBe(JSON.stringify(routeQuery(first)));
    expect(queryContentTokens(BRIDGE_QUERY)).toEqual(queryContentTokens(BRIDGE_QUERY));
  });

  test("never touches the network or a global clock during assessment or routing", () => {
    const originalFetch = globalThis.fetch;
    let fetchCalls = 0;
    const originalDateNow = Date.now;
    let clockReads = 0;
    try {
      globalThis.fetch = (() => {
        fetchCalls += 1;
        throw new Error("confidence router must not fetch");
      }) as unknown as typeof fetch;
      Date.now = (() => {
        clockReads += 1;
        return 0;
      }) as typeof Date.now;

      for (const [query, window] of [
        [CRISP_QUERY, CRISP_WINDOW],
        [BRIDGE_QUERY, BRIDGE_WINDOW],
        [GLOBAL_QUERY, GLOBAL_WINDOW],
        [SEED_QUERY, SEED_WINDOW],
      ] as const) {
        const decision = routeQuery(assessConfidence({ query, fusedTop5: window }));
        expect(decision.route.length).toBeGreaterThan(0);
      }
    } finally {
      globalThis.fetch = originalFetch;
      Date.now = originalDateNow;
    }

    expect(fetchCalls).toBe(0);
    expect(clockReads).toBe(0);
  });
});
