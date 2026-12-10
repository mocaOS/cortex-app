/**
 * Wave 34-2 — Leaf Tier D: multi-hop depth, router and decomposer upgrades.
 *
 * Defects pinned here (Forensics F2 + Research R4):
 *
 *  1. the hard 3-hop / 3-round / 3-call ceiling could not express a 4-hop
 *     chain: round 1 is the blind expansion pass and consumes a call, so
 *     `deep_mediated` only executed rounds 2 and 3 and never reached hop 4.
 *     The ceiling is now 4 for the mediated profile only; `targeted_bridge`
 *     keeps three rounds and `fast_single` keeps zero calls.
 *  2. comparative routing hijack: a two-part comparative question with concrete
 *     named targets was claimed by `global_synthesis` because the compound cue
 *     fed `isGlobal` and the global branch was tested before the comparison
 *     branch. Both are fixed, and `comparative_dual` now declares
 *     `armHeadDepth: 2` / `perArmSlots: true` so both arms keep a slot.
 *  3. two-document institutional / alias questions fell through the
 *     `DENSE_SINGLE_HOP_FLOOR = 0.62` fast path, hiding the alias and graph
 *     layer; an optional `aliasExpansionAvailable` signal (plus a structural
 *     single-document relation cue) now vetoes that floor — and only that one.
 *  4. `decompose.followUp()` threw away 6 of the 8 gathered Heavy snippets (it
 *     subtracted the typed edge block from a three-snippet window); the edge
 *     block now has its own 1,200-char budget and five prose snippets survive.
 *  5. the deep pass needs the gold-free structural helpers of Research R4:
 *     `computeSetFragmentation` (WikiSetRisk) and `reserveHopLayerSlots`
 *     (ROPE-style hop-layer reservation).
 */

import { describe, expect, test } from "bun:test";

import {
  assessConfidence,
  hasNamedComparisonTargets,
  isComparativeQuery,
  isGlobalSynthesisQuery,
  routeQuery,
  type FastPassCandidate,
} from "../src/confidence-router.ts";
import { HttpQueryDecomposer } from "../src/decompose.ts";
import {
  computeSetFragmentation,
  reserveHopLayerSlots,
} from "../src/hop-chain.ts";
import {
  MAX_EVIDENCE_BUDGET,
  MAX_HEAVY_LLM_CALLS,
  MAX_HEAVY_ROUNDS,
  MAX_POLICY_BEAM,
  MAX_POLICY_DEPTH,
  choosePolicy,
  clampTraversalPolicy,
  planHeavyRounds,
  type TraversalPolicy,
} from "../src/traversal-policy.ts";

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

/** Four-hop mediated chain the old ceiling could not walk. */
const FOUR_HOP_QUERY =
  "Which country is the director of the film scored by Person Y from, and which " +
  "city of that country hosted the studio that distributed it?";

function nestedChain(hops: number) {
  return {
    kind: "nested_multihop" as const,
    subQueries: [
      "film scored by person y",
      "director of the film",
      "country of the director",
      "city of the country",
    ].slice(0, hops),
    anchorEntities: ["Person Y"],
  };
}

function candidate(
  uri: string,
  chunk: number,
  content: string,
  rerank: number,
  denseScore: number,
): FastPassCandidate {
  return {
    id: `${uri}#p${chunk}`,
    content,
    // The engine builds `calibratedScore = max(rerankScore, denseScore)`.
    calibratedScore: Math.max(rerank, denseScore),
    denseScore,
    sourceUri: uri,
  };
}

/** One document, three chunks, flat dense window — a single-support answer. */
const SINGLE_DOC_WINDOW: FastPassCandidate[] = [
  candidate(
    "gov://aurel-register",
    0,
    "The Aurel Foundation appears in the registration record under its founding name.",
    0.52,
    0.66,
  ),
  candidate(
    "gov://aurel-register",
    1,
    "The record lists the registration entry and the founding name.",
    0.5,
    0.64,
  ),
  candidate(
    "gov://aurel-register",
    2,
    "Registration entries name the founding office of the register.",
    0.48,
    0.63,
  ),
];

/** The same shape spread over two documents — already a two-document answer. */
const TWO_DOC_WINDOW: FastPassCandidate[] = [
  candidate(
    "gov://aurel-register",
    0,
    "The Aurel Foundation appears in the registration record under its founding name.",
    0.52,
    0.66,
  ),
  candidate(
    "gov://node3-board",
    0,
    "The Node-3 governance board lists the Aurel Foundation as a member.",
    0.5,
    0.64,
  ),
  candidate(
    "gov://aurel-register",
    1,
    "Registration entries name the founding office of the register.",
    0.48,
    0.63,
  ),
];

/** Institutional / governance question: two supporting documents expected. */
const GOVERNANCE_QUERY =
  "How is the Aurel Foundation registered against the Node-3 governance board?";

/** Plain single-hop paraphrase with no institutional / alias signal at all. */
const PLAIN_QUERY = "Which techniques keep files readable over decades?";

const TAU = 0.55;

// ---------------------------------------------------------------------------
// 1. Depth / round / call ceiling
// ---------------------------------------------------------------------------

describe("wave34 leaf D: deep_mediated reaches hop 4", () => {
  test("the hard bounds are 4 hops / 4 rounds / 4 calls, beam and budget unchanged", () => {
    expect(MAX_POLICY_DEPTH).toBe(4);
    expect(MAX_HEAVY_ROUNDS).toBe(4);
    expect(MAX_HEAVY_LLM_CALLS).toBe(4);
    expect(MAX_POLICY_BEAM).toBe(16);
    expect(MAX_EVIDENCE_BUDGET).toBe(14);
  });

  test("a three-or-more hop chain is provisioned for hop 4", () => {
    const policy = choosePolicy({
      query: FOUR_HOP_QUERY,
      confidence: 0.4,
      decomposition: nestedChain(4),
    });
    expect(policy.profile).toBe("deep_mediated");
    expect(policy.maxDepth).toBe(4);
    expect(policy.heavyRounds).toBe(4);
    expect(policy.maxLlmCalls).toBe(4);
    expect(policy.useCommunityIndex).toBe(false);
    expect(policy.reasonCode).toBe("escalated:deep_mediated");
  });

  test("planHeavyRounds emits rounds 1..4 and round N targets hop N", () => {
    const policy = choosePolicy({
      query: FOUR_HOP_QUERY,
      confidence: 0.4,
      decomposition: nestedChain(4),
    });
    const plans = planHeavyRounds(policy);
    expect(plans.map((plan) => plan.round)).toEqual([1, 2, 3, 4]);
    expect(plans.map((plan) => plan.reasonCode)).toEqual([
      "heavy_round:1",
      "heavy_round:2",
      "heavy_round:3",
      "heavy_round:4",
    ]);
    // Round 1 is the expansion pass; rounds 2..4 are evidence-conditioned
    // against hops 2..4, so round 4 is the one that resolves the last bridge.
    expect(plans.map((plan) => plan.targetHopLayer)).toEqual([1, 2, 3, 4]);
    expect(plans.map((plan) => plan.maxQueries)).toEqual([14, 8, 5, 4]);
    for (const plan of plans) {
      expect(plan.includeSubgraphEdges).toBe(true);
      expect(plan.useResidualGate).toBe(true);
      expect(plan.stopOnNoNewEvidence).toBe(true);
    }
  });

  test("the fourth rung is the bound, not an unconditional call", () => {
    const deep = choosePolicy({
      query: FOUR_HOP_QUERY,
      confidence: 0.4,
      decomposition: nestedChain(4),
    });
    // A policy whose call budget is three still plans three rounds: the round
    // plan is bounded by the model-call budget, so a thin chain never pays for
    // hop 4 it cannot use.
    const threeCalls = planHeavyRounds(
      clampTraversalPolicy({ ...deep, maxLlmCalls: 3 }),
    );
    expect(threeCalls.map((plan) => plan.round)).toEqual([1, 2, 3]);
    // And no combination can exceed the hard cap.
    const wild = planHeavyRounds(
      clampTraversalPolicy({ ...deep, heavyRounds: 9, maxLlmCalls: 9 }),
    );
    expect(wild).toHaveLength(MAX_HEAVY_LLM_CALLS);
  });

  test("targeted_bridge and fast_single keep their lean schedules", () => {
    const bridge = choosePolicy({
      query: "Where was Film A shot?",
      confidence: 0.4,
      decomposition: { kind: "simple", subQueries: [], anchorEntities: ["Film A"] },
    });
    expect(bridge.profile).toBe("targeted_bridge");
    expect(bridge.maxDepth).toBe(2);
    expect(bridge.heavyRounds).toBe(3);
    expect(bridge.maxLlmCalls).toBe(3);
    expect(planHeavyRounds(bridge).map((plan) => plan.round)).toEqual([1, 2, 3]);

    // Byte-identical fast path: depth 1, beam 4, no round, no call.
    const fast = choosePolicy({ query: "Who directed Film A?", confidence: 0.9 });
    expect(fast).toMatchObject({
      profile: "fast_single",
      maxDepth: 1,
      beamWidth: 4,
      evidenceBudget: 5,
      heavyRounds: 0,
      maxLlmCalls: 0,
      useConnector: false,
      useSemanticGain: false,
      useCommunityIndex: false,
      reasonCode: "routed_fast",
    });
    expect(planHeavyRounds(fast)).toEqual([]);
  });

  test("the deep profile out-provisions the bridge profile on depth and rounds", () => {
    const deep: TraversalPolicy = choosePolicy({
      query: FOUR_HOP_QUERY,
      confidence: 0.4,
      decomposition: nestedChain(4),
    });
    const bridge: TraversalPolicy = choosePolicy({
      query: "Where was Film A shot?",
      confidence: 0.4,
      decomposition: { kind: "simple", subQueries: [], anchorEntities: ["Film A"] },
    });
    expect(deep.maxDepth).toBeGreaterThan(bridge.maxDepth);
    expect(deep.heavyRounds).toBeGreaterThan(bridge.heavyRounds);
    expect(deep.maxLlmCalls).toBeGreaterThan(bridge.maxLlmCalls);
    expect(deep.maxDepth).toBeLessThanOrEqual(MAX_POLICY_DEPTH);
    expect(deep.heavyRounds).toBeLessThanOrEqual(MAX_HEAVY_ROUNDS);
  });
});

// ---------------------------------------------------------------------------
// 2. Comparative routing is not hijacked by global synthesis
// ---------------------------------------------------------------------------

describe("wave34 leaf D: comparative routing", () => {
  /** Exactly the shape F2 §4 caught: two arms plus a second interrogative clause. */
  const COMPARATIVE_MULTI_CLAUSE =
    "How did the two Aurel scanners compare after qualification, and what did the first Node-3 silicon run show?";

  test("explicit comparison phrasing is detected structurally (EN + DE)", () => {
    for (const query of [
      "How did the two Aurel scanners compare after qualification?",
      "Compare the Aurel and Node-3 runs",
      "Which is better than the other, Aurel or Node-3?",
      "What is the difference between the Aurel scanner and the Node-3 run?",
      "Aurel versus Node-3",
      "Aurel vs. Node-3",
      "Contrast the Aurel scanner with the Node-3 run",
      "Wie unterscheiden sich die beiden Aurel Scanner?",
      "Vergleich der Aurel Scanner mit den Node-3 Laeufen",
      "Was ist der Unterschied zwischen Aurel und Node-3?",
    ]) {
      expect(isComparativeQuery(query)).toBe(true);
    }
    for (const query of [
      "Who directed Film A?",
      "What are the main themes across all documents?",
      "Where was the studio's founder born?",
      "",
    ]) {
      expect(isComparativeQuery(query)).toBe(false);
    }
  });

  test("only a comparison with concrete compared targets preempts synthesis", () => {
    expect(hasNamedComparisonTargets(COMPARATIVE_MULTI_CLAUSE)).toBe(true);
    // A broad thematic "compare" names no two retrievable arms.
    expect(hasNamedComparisonTargets("Compare the approaches overall")).toBe(false);
    expect(hasNamedComparisonTargets("Compare the two approaches overall.")).toBe(false);
    // One named subject is not a comparison of two arms.
    expect(hasNamedComparisonTargets("How did Aurel compare with the previous run?")).toBe(false);
  });

  test("the multi-clause comparative question is no longer a global synthesis", () => {
    // Red proof: the compound-question cue alone matches this query.
    expect(/,\s*and\s+what\b/iu.test(COMPARATIVE_MULTI_CLAUSE)).toBe(true);
    expect(isGlobalSynthesisQuery(COMPARATIVE_MULTI_CLAUSE)).toBe(false);
  });

  test("a true thematic overview still routes to global_synthesis", () => {
    for (const query of [
      "Compare the approaches overall",
      "Compare the two approaches overall.",
      "What are the main themes across all documents?",
      "Summarize the timeline of the merger.",
    ]) {
      expect(isGlobalSynthesisQuery(query)).toBe(true);
      const policy = choosePolicy({ query, confidence: 0.2, isGlobal: true });
      expect(policy.profile).toBe("global_synthesis");
      expect(policy.useCommunityIndex).toBe(true);
    }
    // And without the caller flag, the structural cue still claims it.
    expect(
      choosePolicy({
        query: "Summarize the main themes across all documents",
        confidence: 0.2,
      }).profile,
    ).toBe("global_synthesis");
  });

  test("choosePolicy routes the comparative question to comparative_dual", () => {
    const isGlobal = isGlobalSynthesisQuery(COMPARATIVE_MULTI_CLAUSE);
    const policy = choosePolicy({
      query: COMPARATIVE_MULTI_CLAUSE,
      confidence: 0.5,
      isGlobal,
      facetCount: 4,
    });
    expect(policy.profile).toBe("comparative_dual");
    expect(policy.reasonCode).toBe("escalated:comparative_dual");
    expect(policy.useCommunityIndex).toBe(false);
    expect(policy.maxDepth).toBe(2);
    expect(policy.heavyRounds).toBe(2);
    expect(policy.maxLlmCalls).toBe(2);
  });

  test("comparison outranks an explicit global flag when both arms are named", () => {
    const policy = choosePolicy({
      query: COMPARATIVE_MULTI_CLAUSE,
      confidence: 0.5,
      // The router already folds the synthesis cue into `isGlobal`; the flag
      // must not win over a comparison with two concrete targets.
      isGlobal: true,
      isComparison: true,
    });
    expect(policy.profile).toBe("comparative_dual");
    expect(policy.useCommunityIndex).toBe(false);
    // The caller's comparison flag alone, without named targets, still loses
    // to the explicit global flag (a thematic overview).
    expect(
      choosePolicy({
        query: "Compare the two approaches overall.",
        confidence: 0.2,
        isGlobal: true,
        isComparison: true,
      }).profile,
    ).toBe("global_synthesis");
  });

  test("comparative_dual reserves a slot for both arms", () => {
    const policy = choosePolicy({
      query: COMPARATIVE_MULTI_CLAUSE,
      confidence: 0.5,
      isGlobal: true,
    });
    expect(policy.armHeadDepth).toBe(2);
    expect(policy.perArmSlots).toBe(true);
    // Both arms walk their own head hop before either walks outward.
    expect(policy.armHeadDepth as number).toBe(policy.maxDepth);
    expect(policy.maxDepth).toBe(2);
    expect(policy.evidenceBudget).toBe(MAX_EVIDENCE_BUDGET);
    // The metadata survives clamping unchanged and is dropped when illegal.
    expect(clampTraversalPolicy(policy)).toEqual(policy);
    const oneHop = clampTraversalPolicy({ ...policy, maxDepth: 1 });
    expect(oneHop.armHeadDepth).toBeUndefined();
    expect(oneHop.perArmSlots).toBeUndefined();
  });

  test("an ambiguous comparative seed still plans the third arm round", () => {
    const ambiguous = choosePolicy({
      query: COMPARATIVE_MULTI_CLAUSE,
      confidence: 0.5,
      ambiguousSeedRatio: 0.5,
    });
    expect(ambiguous.profile).toBe("comparative_dual");
    expect(ambiguous.heavyRounds).toBe(3);
    expect(ambiguous.maxLlmCalls).toBe(3);
    // Lean by design: the comparison never spends the Wave 34 fourth rung.
    expect(ambiguous.heavyRounds).toBeLessThan(MAX_HEAVY_ROUNDS);
    expect(planHeavyRounds(ambiguous).map((plan) => plan.round)).toEqual([1, 2, 3]);
  });

  test("non-comparative questions are unaffected by the new rung", () => {
    expect(
      choosePolicy({ query: "Where was Film A shot?", confidence: 0.4, decomposition: { kind: "simple", subQueries: [], anchorEntities: ["Film A"] } })
        .profile,
    ).toBe("targeted_bridge");
    expect(
      choosePolicy({ query: "Where was the studio's founder educated before the award ceremony?", confidence: 0.4 })
        .profile,
    ).toBe("deep_mediated");
  });
});

// ---------------------------------------------------------------------------
// 3. Alias / multi-support signal
// ---------------------------------------------------------------------------

describe("wave34 leaf D: alias multi-support signal", () => {
  test("a plain single-hop window keeps the 0.62 fast floor", () => {
    const assessment = assessConfidence({
      query: PLAIN_QUERY,
      fusedTop5: SINGLE_DOC_WINDOW,
    });
    expect(assessment.components.aliasMultiSupport).toBe(false);
    expect(assessment.confidence).toBeGreaterThanOrEqual(0.62);
    expect(routeQuery(assessment).route).toBe("routed_fast");
  });

  test("aliasExpansionAvailable vetoes the floor for a one-document alias hit", () => {
    const plain = assessConfidence({ query: PLAIN_QUERY, fusedTop5: SINGLE_DOC_WINDOW });
    const aliased = assessConfidence({
      query: PLAIN_QUERY,
      fusedTop5: SINGLE_DOC_WINDOW,
      aliasExpansionAvailable: true,
    });
    expect(aliased.components.aliasMultiSupport).toBe(true);
    expect(aliased.confidence).toBeLessThan(plain.confidence);
    expect(aliased.confidence).toBeLessThan(TAU);
    expect(routeQuery(aliased).route).toBe("escalated");
  });

  test("an institutional relation question on one document escalates structurally", () => {
    const assessment = assessConfidence({
      query: GOVERNANCE_QUERY,
      fusedTop5: SINGLE_DOC_WINDOW,
    });
    expect(assessment.components.aliasMultiSupport).toBe(true);
    expect(assessment.confidence).toBeLessThan(TAU);
    const decision = routeQuery(assessment);
    expect(decision.route).toBe("escalated");
    expect(decision.reasonCodes.length).toBeGreaterThan(0);
  });

  test("the same relation question over two documents keeps the fast route", () => {
    const assessment = assessConfidence({
      query: GOVERNANCE_QUERY,
      fusedTop5: TWO_DOC_WINDOW,
    });
    // Two supporting documents are already present, so no alias escalation.
    expect(assessment.components.aliasMultiSupport).toBe(false);
    expect(assessment.confidence).toBeGreaterThanOrEqual(0.62);
    expect(routeQuery(assessment).route).toBe("routed_fast");
  });

  test("the signal is opt-in: absent means byte-identical to the zero-alias router", () => {
    const withoutFlag = assessConfidence({ query: PLAIN_QUERY, fusedTop5: SINGLE_DOC_WINDOW });
    const explicitFalse = assessConfidence({
      query: PLAIN_QUERY,
      fusedTop5: SINGLE_DOC_WINDOW,
      aliasExpansionAvailable: false,
    });
    expect(explicitFalse).toEqual(withoutFlag);
  });
});

// ---------------------------------------------------------------------------
// 4. decompose.followUp snippet budget
// ---------------------------------------------------------------------------

describe("wave34 leaf D: followUp keeps the gathered snippets", () => {
  function stubWire(content: string) {
    const calls: Array<{ system: string; user: string }> = [];
    const fetchImpl = (async (_url: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body)) as {
        messages: Array<{ role: string; content: string }>;
      };
      calls.push({
        system: body.messages[0]?.content ?? "",
        user: body.messages[1]?.content ?? "",
      });
      return new Response(JSON.stringify({ choices: [{ message: { content } }] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as unknown as typeof fetch;
    return { calls, fetchImpl };
  }

  const NESTED_QUESTION =
    "In what county is the birthplace of the director of the film Meridian located?";

  const EDGE_BLOCK = Array.from(
    { length: 40 },
    (_, index) =>
      `[Entity ${index}] --(RELATES_TO)--> [Node ${index}] {ev: e${index}}`,
  ).join("\n");

  test("one typed edge block (own 1,200-char budget) and up to five prose snippets", async () => {
    const wire = stubWire('{"reasoning":"The county is still missing.","follow_up_queries":[]}');
    const decomposer = new HttpQueryDecomposer({
      baseUrl: "http://127.0.0.1:9/v1",
      model: "test-model",
      fetch: wire.fetchImpl,
    });

    const prose = Array.from(
      { length: 6 },
      (_, index) => `Hop passage ${index + 1}\nBridge passage number ${index + 1} names an entity.`,
    );
    await decomposer.followUp(NESTED_QUESTION, [...prose, EDGE_BLOCK]);

    const { system, user } = wire.calls[0]!;
    // Five prose snippets survive; the sixth is the only one dropped.
    for (let index = 1; index <= 5; index += 1) {
      expect(user).toContain(`Bridge passage number ${index} names an entity.`);
    }
    expect(user).not.toContain("Bridge passage number 6 names an entity.");
    // The edge block keeps its own full budget instead of consuming a slot.
    const edgeSection = user.split("Typed graph edges:\n")[1]!.split("\n\nDo not repeat")[0]!;
    expect(edgeSection).toHaveLength(1_200);
    expect(edgeSection.startsWith("[Entity 0] --(RELATES_TO)--> [Node 0]")).toBe(true);
    // The reasoning trace hint covers four hops and asks for the unseen bridge.
    expect(system).toContain("Entity1 -> Entity2 -> Entity3 -> Entity4 -> Answer");
    expect(system).toContain("unseen bridge entity or final target");
    expect(system).toContain("may never appear in the question itself");
  });

  test("each prose snippet is cleanly trimmed at 450 characters", async () => {
    const wire = stubWire('{"reasoning":"Nothing new.","follow_up_queries":[]}');
    const decomposer = new HttpQueryDecomposer({
      baseUrl: "http://127.0.0.1:9/v1",
      model: "test-model",
      fetch: wire.fetchImpl,
    });
    const longPassage = `Long bridge passage ${"z".repeat(600)}`;
    await decomposer.followUp(NESTED_QUESTION, [longPassage]);
    const user = wire.calls[0]!.user;
    expect(user).toContain(longPassage.slice(0, 450));
    expect(user).not.toContain(longPassage.slice(0, 451));
  });

  test("the old two-snippet truncation is gone: a graph-rich round still reads five", async () => {
    const wire = stubWire('{"reasoning":"Nothing new.","follow_up_queries":[]}');
    const decomposer = new HttpQueryDecomposer({
      baseUrl: "http://127.0.0.1:9/v1",
      model: "test-model",
      fetch: wire.fetchImpl,
    });
    // Heavy Mode gathers up to eight snippets and appends the edge list; the
    // old window passed only `3 - 1 = 2` prose snippets to the model.
    const snippets = [
      "hop2\nRound 2 passage names Elena Vasquez.",
      "hop2b\nRound 2 passage names Northwind Pictures.",
      "hop3\nRound 3 passage names the Cook County seat.",
      "hop3b\nRound 3 passage names the Riverton archive.",
      "hop4\nRound 4 passage names the county courthouse.",
      "hop4b\nRound 4 passage names the harbour district.",
      "hop4c\nUnused seventh passage.",
      "hop4d\nUnused eighth passage.",
      "[Meridian] --(DIRECTED_BY)--> [Elena Vasquez]",
    ];
    await decomposer.followUp(NESTED_QUESTION, snippets);
    const user = wire.calls[0]!.user;
    expect(user).toContain("Round 4 passage names the county courthouse.");
    expect(user).toContain("[Meridian] --(DIRECTED_BY)--> [Elena Vasquez]");
    const proseBlocks = (user.match(/Bridge|Round \d/g) ?? []).length;
    expect(proseBlocks).toBeGreaterThanOrEqual(5);
    expect(user).not.toContain("Unused seventh passage.");
  });
});

// ---------------------------------------------------------------------------
// 5. Structural fragmentation + hop-layer slot reservation
// ---------------------------------------------------------------------------

describe("wave34 leaf D: computeSetFragmentation", () => {
  const CHAIN = [
    { from: "d1", to: "d2" },
    { from: "d2", to: "d3" },
    { from: "d3", to: "d4" },
    { from: "d4", to: "d5" },
  ];

  test("a connected 4-hop chain of five documents is not fragmented", () => {
    const result = computeSetFragmentation(["d1", "d2", "d3", "d4", "d5"], CHAIN);
    expect(result).toEqual({ fragmentation: 0, internalEdges: 4, maxSpanningEdges: 4 });
  });

  test("a disconnected set is fully fragmented", () => {
    const result = computeSetFragmentation(["d1", "d2", "d3"], []);
    expect(result).toEqual({ fragmentation: 1, internalEdges: 0, maxSpanningEdges: 2 });
    const isolated = computeSetFragmentation(
      ["d1", "d2", "d3"],
      [
        { from: "d1", to: "d2" },
        { from: "d2", to: "d3" },
        { from: "d3", to: "d4" },
      ],
    );
    // d1->d2 and d2->d3 are internal; d3->d4 leaves the set.
    expect(isolated.internalEdges).toBe(2);
    expect(isolated.maxSpanningEdges).toBe(2);
    expect(isolated.fragmentation).toBe(0);
  });

  test("configured edges are counted once, undirected, self-loops dropped", () => {
    const result = computeSetFragmentation(
      ["a", "b", "c", "d"],
      [
        { from: "a", to: "b" },
        { from: "b", to: "a" },
        { from: "a", to: "b" },
        { from: "c", to: "d" },
        { from: "a", to: "a" },
        { from: "a", to: "zzz" },
      ],
    );
    expect(result.internalEdges).toBe(2);
    expect(result.maxSpanningEdges).toBe(3);
    expect(result.fragmentation).toBeCloseTo(1 - 2 / 3, 12);
  });

  test("a singleton or an empty set cannot be fragmented", () => {
    expect(computeSetFragmentation(["only"], CHAIN)).toEqual({
      fragmentation: 0,
      internalEdges: 0,
      maxSpanningEdges: 0,
    });
    expect(computeSetFragmentation([], CHAIN)).toEqual({
      fragmentation: 0,
      internalEdges: 0,
      maxSpanningEdges: 0,
    });
    // Duplicate ids are one document, not two.
    expect(computeSetFragmentation(["d1", "d1"], CHAIN).maxSpanningEdges).toBe(0);
  });

  test("duplicate edges cannot fake connectivity beyond the spanning bound", () => {
    const result = computeSetFragmentation(
      ["d1", "d2", "d3"],
      [
        { from: "d1", to: "d2" },
        { from: "d1", to: "d2" },
        { from: "d1", to: "d2" },
      ],
    );
    expect(result.internalEdges).toBe(1);
    expect(result.maxSpanningEdges).toBe(2);
    expect(result.fragmentation).toBeCloseTo(0.5, 12);
  });
});

describe("wave34 leaf D: reserveHopLayerSlots", () => {
  interface SlotCandidate {
    id: string;
    hopLayer: number;
    score: number;
  }

  const candidates: SlotCandidate[] = [
    { id: "hop1-a", hopLayer: 1, score: 0.99 },
    { id: "hop1-b", hopLayer: 1, score: 0.95 },
    { id: "hop1-c", hopLayer: 1, score: 0.9 },
    { id: "hop1-d", hopLayer: 1, score: 0.88 },
    { id: "hop2-a", hopLayer: 2, score: 0.5 },
    { id: "hop3-a", hopLayer: 3, score: 0.4 },
    { id: "hop4-a", hopLayer: 4, score: 0.3 },
  ];

  test("one slot per hop layer survives a five-slot window", () => {
    // Red proof: pure global score would take four hop-1 passages and evict
    // hop 3 and hop 4 from the window entirely.
    const byScore = [...candidates]
      .sort((a, b) => b.score - a.score)
      .slice(0, 5)
      .map((entry) => entry.id);
    expect(byScore.filter((id) => id.startsWith("hop1"))).toHaveLength(4);
    expect(byScore).not.toContain("hop4-a");

    const reserved = reserveHopLayerSlots(candidates, 5);
    expect(reserved).toHaveLength(5);
    const ids = reserved.map((entry) => entry.id);
    expect(ids).toContain("hop3-a");
    expect(ids).toContain("hop4-a");
    for (const layer of [1, 2, 3, 4]) {
      expect(reserved.some((entry) => entry.hopLayer === layer)).toBe(true);
    }
    // The remaining slot goes to the best remaining candidate.
    expect(ids).toContain("hop1-b");
    // Output stays in descending score order.
    const scores = reserved.map((entry) => entry.score);
    expect(scores).toEqual([...scores].sort((a, b) => b - a));
  });

  test("four slots reserve exactly the four layer heads", () => {
    const reserved = reserveHopLayerSlots(candidates, 4);
    expect(reserved.map((entry) => entry.id).sort()).toEqual([
      "hop1-a",
      "hop2-a",
      "hop3-a",
      "hop4-a",
    ]);
  });

  test("a present layer is reserved at its own top-scored candidate", () => {
    const twoHopOne = reserveHopLayerSlots(
      [
        { id: "hop2-low", hopLayer: 2, score: 0.2 },
        { id: "hop2-high", hopLayer: 2, score: 0.7 },
        { id: "hop1-a", hopLayer: 1, score: 0.9 },
      ],
      2,
    );
    expect(twoHopOne.map((entry) => entry.id)).toEqual(["hop1-a", "hop2-high"]);
  });

  test("absent layers, out-of-range layers and empty inputs degrade cleanly", () => {
    expect(reserveHopLayerSlots(candidates, 0)).toEqual([]);
    expect(reserveHopLayerSlots(candidates, -3)).toEqual([]);
    expect(reserveHopLayerSlots([], 5)).toEqual([]);
    const twoLayers = reserveHopLayerSlots(
      [
        { id: "hop1-a", hopLayer: 1, score: 0.9 },
        { id: "hop2-a", hopLayer: 2, score: 0.6 },
        { id: "hop2-b", hopLayer: 2, score: 0.55 },
      ],
      3,
    );
    expect(twoLayers.map((entry) => entry.id)).toEqual(["hop1-a", "hop2-a", "hop2-b"]);
    // An out-of-range layer competes for the fill slots only.
    const offLayer = reserveHopLayerSlots(
      [
        { id: "hop1-a", hopLayer: 1, score: 0.1 },
        { id: "wide", hopLayer: 9, score: 0.9 },
      ],
      2,
    );
    expect(offLayer.map((entry) => entry.id)).toEqual(["wide", "hop1-a"]);
  });

  test("selection is deterministic: input order breaks score ties", () => {
    const tied = [
      { id: "first", hopLayer: 2, score: 0.5 },
      { id: "second", hopLayer: 2, score: 0.5 },
      { id: "other", hopLayer: 1, score: 0.5 },
    ];
    expect(reserveHopLayerSlots(tied, 2).map((entry) => entry.id)).toEqual([
      "first",
      "other",
    ]);
    expect(reserveHopLayerSlots(tied, 2)).toEqual(reserveHopLayerSlots(tied, 2));
  });
});
