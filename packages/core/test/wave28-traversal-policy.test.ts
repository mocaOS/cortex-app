/**
 * Wave 28 L5b — MOSAIC per-query exploration policy, Heavy Mode round planner
 * and compact typed edge-list serialization.
 *
 * Pinned behaviours:
 *  - the five hard bounds are literal constants and no policy can exceed them,
 *  - routing picks the *smallest* sufficient profile: confident queries stay
 *    flat (`heavyRounds === 0`, `maxLlmCalls === 0`), only escalations spend
 *    model calls,
 *  - the escalation ladder is precedence-ordered for question shape (explicit
 *    global flag → nested chain → comparison → cue/facets → named-entity →
 *    paraphrase); the facet count is a breadth signal and never outranks a
 *    decomposed chain, a comparison or a structural bridge clause,
 *  - every escalation is provisioned to the *bound*, not to a profile-specific
 *    ceiling: a profile that can see a k=10 answer carries the 14-slot evidence
 *    budget, and every escalation plans at least one evidence-conditioned round
 *    (`round >= 2`, round 1 being the expansion pass); the two-arm comparison is
 *    the one conditional schedule (two rounds when unambiguous, three when the
 *    seed is ambiguous or confidence is below `0.35`),
 *  - `planHeavyRounds` emits `heavy_round:1..N`, and since Wave 34 that is up
 *    to four model calls (`deep_mediated` reaches hop 4); every planned round
 *    of a graph-reading policy carries the typed edge list, including the
 *    paraphrase bridge,
 *  - `serializeTypedSubgraph` has one exact line format, deterministic ordering,
 *    sanitized quotes and a hard character budget,
 *  - `buildHeavyRoundPrompt` fences snippets + the edge list as untrusted data,
 *    echoes previously asked queries and is byte-identical across runs.
 */

import { describe, expect, test } from "bun:test";

import {
  hasPossessiveOrChainedBridge,
  hasRelativeBridgeClause,
} from "../src/confidence-router.ts";
import type { QueryDecomposition } from "../src/decompose.ts";
import {
  buildHeavyRoundPrompt,
  choosePolicy,
  clampTraversalPolicy,
  MAX_EVIDENCE_BUDGET,
  MAX_HEAVY_LLM_CALLS,
  MAX_HEAVY_ROUNDS,
  MAX_POLICY_BEAM,
  MAX_POLICY_DEPTH,
  planHeavyRounds,
  serializeTypedSubgraph,
  type TraversalPolicy,
  type TypedSubgraphEdge,
} from "../src/traversal-policy.ts";

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

function decomposition(
  kind: QueryDecomposition["kind"],
  subQueries: string[] = [],
  anchorEntities: string[] = [],
): QueryDecomposition {
  return { kind, subQueries, anchorEntities };
}

const NESTED_DEEP = decomposition(
  "nested_multihop",
  ["film scored by x", "director of the film", "country of the director"],
  ["Film X"],
);
const NESTED_SHALLOW = decomposition(
  "nested_multihop",
  ["william blair birthplace", "county"],
  ["William Blair"],
);
const COMPARISON = decomposition(
  "comparison",
  ["film a director born", "film b director born"],
  ["Film A", "Film B"],
);
const ANCHORED = decomposition("simple", [], ["Film A"]);
const PLAIN = decomposition("simple", [], []);

/** A policy object with every bound at its hard maximum. */
function maxedPolicy(overrides: Partial<TraversalPolicy> = {}): TraversalPolicy {
  return {
    profile: "deep_mediated",
    seedQueryMode: "named_entity",
    maxDepth: MAX_POLICY_DEPTH,
    beamWidth: 16,
    useConnector: true,
    evidenceBudget: 14,
    heavyRounds: MAX_HEAVY_ROUNDS,
    maxLlmCalls: MAX_HEAVY_LLM_CALLS,
    useSemanticGain: true,
    useCommunityIndex: false,
    reasonCode: "test:maxed",
    ...overrides,
  };
}

/** Every bound a policy promises to respect, asserted in one place. */
function expectBounded(policy: TraversalPolicy): void {
  expect(policy.maxDepth).toBeGreaterThanOrEqual(1);
  expect(policy.maxDepth).toBeLessThanOrEqual(MAX_POLICY_DEPTH);
  expect(policy.beamWidth).toBeLessThanOrEqual(MAX_POLICY_BEAM);
  expect(policy.evidenceBudget).toBeLessThanOrEqual(MAX_EVIDENCE_BUDGET);
  expect(policy.heavyRounds).toBeGreaterThanOrEqual(0);
  expect(policy.heavyRounds).toBeLessThanOrEqual(MAX_HEAVY_ROUNDS);
  expect(policy.maxLlmCalls).toBeGreaterThanOrEqual(0);
  expect(policy.maxLlmCalls).toBeLessThanOrEqual(MAX_HEAVY_LLM_CALLS);
  expect(Number.isInteger(policy.heavyRounds)).toBe(true);
  expect(Number.isInteger(policy.maxLlmCalls)).toBe(true);
  expect(typeof policy.reasonCode).toBe("string");
  expect(policy.reasonCode.length).toBeGreaterThan(0);
}

/**
 * One representative routed policy per profile, produced only through
 * `choosePolicy` — no literal policy objects, so the table below cannot drift
 * from what the router actually returns.
 */
function routedPolicies(): Array<{ label: string; policy: TraversalPolicy }> {
  return [
    { label: "routed_fast", policy: choosePolicy({ query: "Who directed Film A?", confidence: 0.9 }) },
    { label: "escalated:global_synthesis", policy: choosePolicy({ query: "how do these fit together", confidence: 0.2, isGlobal: true }) },
    { label: "escalated:comparative_dual", policy: choosePolicy({ query: "Compare Film A and Film B", confidence: 0.5, decomposition: COMPARISON }) },
    { label: "escalated:deep_mediated", policy: choosePolicy({ query: "nested chain", confidence: 0.5, decomposition: NESTED_DEEP }) },
    { label: "escalated:targeted_bridge", policy: choosePolicy({ query: "Where was Film A shot?", confidence: 0.4, decomposition: ANCHORED }) },
    { label: "escalated:paraphrase_bridge", policy: choosePolicy({ query: "why does sleep help memory", confidence: 0.4 }) },
  ];
}

// ---------------------------------------------------------------------------
// Hard bounds
// ---------------------------------------------------------------------------

describe("wave28 traversal policy: hard bounds", () => {
  test("bound constants are the spec literals", () => {
    // Wave 34: the depth/round/call ceiling rose 3 -> 4 so a 4-hop chain can
    // execute round 4 (round 1 is the expansion pass and consumes a call).
    expect(MAX_POLICY_DEPTH).toBe(4);
    expect(MAX_POLICY_BEAM).toBe(16);
    expect(MAX_HEAVY_ROUNDS).toBe(4);
    expect(MAX_HEAVY_LLM_CALLS).toBe(4);
    expect(MAX_EVIDENCE_BUDGET).toBe(14);
  });

  test("every routed profile respects every hard bound", () => {
    const policies = [
      choosePolicy({ query: "Who directed Film A?", confidence: 0.9 }),
      choosePolicy({ query: "Summarize the themes across all documents", confidence: 0.2 }),
      choosePolicy({ query: "Compare Film A and Film B", confidence: 0.2, decomposition: COMPARISON }),
      choosePolicy({ query: "What is the country of the director of Film X", confidence: 0.5, decomposition: NESTED_DEEP }),
      choosePolicy({ query: "Where was William Blair born", confidence: 0.5, decomposition: NESTED_SHALLOW }),
    ];
    const profiles = new Set<string>();
    for (const policy of policies) {
      expectBounded(policy);
      profiles.add(policy.profile);
    }
    expect([...profiles].sort()).toEqual([
      "comparative_dual",
      "deep_mediated",
      "fast_single",
      "global_synthesis",
      "targeted_bridge",
    ]);
  });

  test("a maxed policy survives planHeavyRounds without exceeding the call cap", () => {
    const plans = planHeavyRounds(maxedPolicy());
    expect(plans.length).toBe(MAX_HEAVY_ROUNDS);
    expect(plans.length).toBeLessThanOrEqual(MAX_HEAVY_LLM_CALLS);
  });
});

// ---------------------------------------------------------------------------
// Escalation provisioning — the bounds, never the profile, are the limit
// ---------------------------------------------------------------------------

describe("wave28 traversal policy: escalation provisioning", () => {
  test("every routed policy sits on its ladders and inside every hard bound", () => {
    for (const { label, policy } of routedPolicies()) {
      expectBounded(policy);
      expect([1, 2, 3, 4]).toContain(policy.maxDepth);
      expect([4, 8, 16]).toContain(policy.beamWidth);
      expect([5, 8, 14]).toContain(policy.evidenceBudget);
      expect(policy.heavyRounds).toBeLessThanOrEqual(policy.maxLlmCalls);
      expect(policy.reasonCode).toBe(label);
    }
  });

  test("the flat route stays minimal: one hop, beam 4, no round, no call", () => {
    const fast = choosePolicy({ query: "Who directed Film A?", confidence: 0.9 });
    expect(fast.maxDepth).toBe(1);
    expect(fast.beamWidth).toBe(4);
    expect(fast.evidenceBudget).toBe(5);
    expect(fast.heavyRounds).toBe(0);
    expect(fast.maxLlmCalls).toBe(0);
    expect(fast.useConnector).toBe(false);
    expect(fast.useSemanticGain).toBe(false);
    expect(fast.useCommunityIndex).toBe(false);
    expect(planHeavyRounds(fast)).toEqual([]);
  });

  test("every escalation carries the full evidence budget, never a truncating rung", () => {
    const escalated = routedPolicies().filter(({ policy }) => policy.profile !== "fast_single");
    expect(escalated.length).toBeGreaterThanOrEqual(5);
    for (const { label, policy } of escalated) {
      // `evidenceBudget` caps facet selection at `min(k, budget)`: anything
      // below 14 truncates a k=10 answer before the selector sees it.
      expect(policy.evidenceBudget).toBe(MAX_EVIDENCE_BUDGET);
      expect(policy.evidenceBudget).toBe(14);
      expect(label.startsWith("escalated:")).toBe(true);
    }
  });

  test("every escalation plans an evidence-conditioned round (round >= 2)", () => {
    for (const { policy } of routedPolicies()) {
      if (policy.profile === "fast_single") continue;
      const plans = planHeavyRounds(policy);
      // Round 1 is the expansion pass: a policy that plans only round 1
      // never reaches an evidence-conditioned round at all.
      expect(plans.length).toBeGreaterThanOrEqual(2);
      expect(plans.filter((plan) => plan.round >= 2).length).toBeGreaterThanOrEqual(1);
      expect(policy.maxLlmCalls).toBeGreaterThanOrEqual(2);
    }
  });

  test("every planned round of a graph-reading policy carries the typed edge list", () => {
    for (const { label, policy } of routedPolicies()) {
      if (policy.profile === "fast_single") continue;
      expect(policy.useConnector || policy.useSemanticGain).toBe(true);
      const plans = planHeavyRounds(policy);
      expect(plans.length).toBeGreaterThan(0);
      for (const plan of plans) {
        expect(plan.includeSubgraphEdges).toBe(true);
        expect(plan.useResidualGate).toBe(true);
        expect(plan.stopOnNoNewEvidence).toBe(true);
      }
      expect(label.startsWith("escalated:")).toBe(true);
    }
  });

  test("deep_mediated and targeted_bridge both read the typed graph", () => {
    const byLabel = new Map(routedPolicies().map(({ label, policy }) => [label, policy] as const));
    const deep = byLabel.get("escalated:deep_mediated") as TraversalPolicy;
    const bridge = byLabel.get("escalated:targeted_bridge") as TraversalPolicy;
    const paraphrase = byLabel.get("escalated:paraphrase_bridge") as TraversalPolicy;

    for (const policy of [deep, bridge, paraphrase]) {
      expect(["deep_mediated", "targeted_bridge"]).toContain(policy.profile);
      expect(policy.useSemanticGain).toBe(true);
      for (const plan of planHeavyRounds(policy)) expect(plan.includeSubgraphEdges).toBe(true);
    }

    // A named bridge walks the connector and spends the full three calls;
    // the paraphrase bridge stays off the connector (an ambiguous seed must
    // not fan out) but still reads the edges of its own evidence.
    expect(deep.useConnector).toBe(true);
    expect(bridge.useConnector).toBe(true);
    expect(paraphrase.useConnector).toBe(false);
    // `deep_mediated` spends the full four (expansion + hop 2/3/4); the named
    // bridge keeps its lean three-round schedule after the Wave 34 ceiling rise.
    expect(deep.heavyRounds).toBe(MAX_HEAVY_ROUNDS);
    expect(bridge.heavyRounds).toBe(3);
    expect(deep.maxLlmCalls).toBe(MAX_HEAVY_LLM_CALLS);
    expect(bridge.maxLlmCalls).toBe(3);
    expect(paraphrase.heavyRounds).toBe(2);
    expect(paraphrase.maxLlmCalls).toBe(2);
  });

  test("deep_mediated walks the widest depth, global_synthesis keeps its three-hop walk", () => {
    for (const { policy } of routedPolicies()) {
      if (policy.profile !== "deep_mediated" && policy.profile !== "global_synthesis") continue;
      // Wave 34: only the mediated chain needs hop 4; corpus synthesis still
      // reads community summaries at three hops and three rounds.
      expect(policy.maxDepth).toBe(
        policy.profile === "deep_mediated" ? MAX_POLICY_DEPTH : 3,
      );
      expect(policy.beamWidth).toBe(MAX_POLICY_BEAM);
      expect(policy.evidenceBudget).toBe(MAX_EVIDENCE_BUDGET);
      expect(policy.useConnector).toBe(true);
      expect(policy.useSemanticGain).toBe(true);
    }
  });
});

// ---------------------------------------------------------------------------
// clampTraversalPolicy
// ---------------------------------------------------------------------------

describe("wave28 traversal policy: clampTraversalPolicy", () => {
  test("a legal policy is returned unchanged", () => {
    const policy = maxedPolicy({ profile: "comparative_dual", useCommunityIndex: false });
    expect(clampTraversalPolicy(policy)).toEqual(policy);
  });

  test("oversized values clamp down to the hard bounds", () => {
    const wild = {
      ...maxedPolicy(),
      maxDepth: 9,
      beamWidth: 40,
      evidenceBudget: 99,
      heavyRounds: 12,
      maxLlmCalls: 7,
    } as unknown as TraversalPolicy;
    const clamped = clampTraversalPolicy(wild);
    expect(clamped.maxDepth).toBe(MAX_POLICY_DEPTH);
    expect(clamped.beamWidth).toBe(16);
    expect(clamped.evidenceBudget).toBe(14);
    expect(clamped.heavyRounds).toBe(MAX_HEAVY_ROUNDS);
    expect(clamped.maxLlmCalls).toBe(MAX_HEAVY_LLM_CALLS);
    // Wave 34 raised every one of those ceilings to 4.
    expect([clamped.maxDepth, clamped.heavyRounds, clamped.maxLlmCalls]).toEqual([4, 4, 4]);
    expectBounded(clamped);
  });

  test("beam width and evidence budget snap down to their ladders", () => {
    const cases: Array<{
      beam: number;
      budget: number;
      depth: number;
      rounds: number;
      calls: number;
      wantBeam: number;
      wantBudget: number;
      wantDepth: number;
      wantRounds: number;
      wantCalls: number;
    }> = [
      { beam: 5, budget: 6, depth: 0, rounds: -2, calls: -1, wantBeam: 4, wantBudget: 5, wantDepth: 1, wantRounds: 0, wantCalls: 0 },
      { beam: 15, budget: 13, depth: 2, rounds: 2, calls: 7, wantBeam: 8, wantBudget: 8, wantDepth: 2, wantRounds: 2, wantCalls: 4 },
      { beam: 0, budget: 1, depth: 3, rounds: 9, calls: 9, wantBeam: 4, wantBudget: 5, wantDepth: 3, wantRounds: 4, wantCalls: 4 },
      { beam: 1000, budget: 1000, depth: 4, rounds: 4, calls: 4, wantBeam: 16, wantBudget: 14, wantDepth: 4, wantRounds: 4, wantCalls: 4 },
    ];
    for (const entry of cases) {
      const clamped = clampTraversalPolicy({
        ...maxedPolicy(),
        maxDepth: entry.depth as TraversalPolicy["maxDepth"],
        beamWidth: entry.beam as TraversalPolicy["beamWidth"],
        evidenceBudget: entry.budget as TraversalPolicy["evidenceBudget"],
        heavyRounds: entry.rounds,
        maxLlmCalls: entry.calls,
      });
      expect(clamped.beamWidth as number).toBe(entry.wantBeam);
      expect(clamped.evidenceBudget as number).toBe(entry.wantBudget);
      expect(clamped.maxDepth as number).toBe(entry.wantDepth);
      expect(clamped.heavyRounds).toBe(entry.wantRounds);
      expect(clamped.maxLlmCalls).toBe(entry.wantCalls);
      expectBounded(clamped);
    }
  });

  test("the input policy is never mutated", () => {
    const input = maxedPolicy({ maxDepth: 9 as TraversalPolicy["maxDepth"] });
    clampTraversalPolicy(input);
    expect(input.maxDepth as number).toBe(9);
  });

  test("malformed non-finite bounds throw the invariant error", () => {
    for (const field of ["maxDepth", "beamWidth", "evidenceBudget", "heavyRounds", "maxLlmCalls"] as const) {
      const broken = { ...maxedPolicy(), [field]: Number.NaN } as TraversalPolicy;
      expect(() => clampTraversalPolicy(broken)).toThrow(/clamp invariant violated/u);
    }
  });

  test("an empty reason code is normalized, not dropped", () => {
    expect(clampTraversalPolicy(maxedPolicy({ reasonCode: "" })).reasonCode).toBe("unknown");
    expect(clampTraversalPolicy(maxedPolicy({ reasonCode: "  " })).reasonCode).toBe("unknown");
  });
});

// ---------------------------------------------------------------------------
// choosePolicy — fast route
// ---------------------------------------------------------------------------

describe("wave28 traversal policy: fast route", () => {
  test("confident queries take the flat single-hop route and spend no model call", () => {
    const policy = choosePolicy({ query: "Who directed Film A?", confidence: 0.9 });
    expect(policy).toEqual({
      profile: "fast_single",
      seedQueryMode: "named_entity",
      maxDepth: 1,
      beamWidth: 4,
      useConnector: false,
      evidenceBudget: 5,
      heavyRounds: 0,
      maxLlmCalls: 0,
      useSemanticGain: false,
      useCommunityIndex: false,
      reasonCode: "routed_fast",
    });
    expect(policy.heavyRounds).toBe(0);
    expect(policy.maxLlmCalls).toBe(0);
    expect(policy.reasonCode).toBe("routed_fast");
  });

  test("the default threshold is 0.55, inclusive", () => {
    expect(choosePolicy({ query: "q", confidence: 0.55 }).profile).toBe("fast_single");
    expect(choosePolicy({ query: "q", confidence: 0.5500001 }).profile).toBe("fast_single");
    expect(choosePolicy({ query: "q", confidence: 0.5499 }).profile).not.toBe("fast_single");
  });

  test("a custom tau moves the boundary", () => {
    expect(choosePolicy({ query: "q", confidence: 0.7, tau: 0.7 }).profile).toBe("fast_single");
    expect(choosePolicy({ query: "q", confidence: 0.69, tau: 0.7 }).profile).not.toBe("fast_single");
    expect(choosePolicy({ query: "q", confidence: 0.9, tau: 0.95 }).profile).not.toBe("fast_single");
  });

  test("the fast route wins over question shape: a confident comparison stays flat", () => {
    const policy = choosePolicy({
      query: "Compare Film A and Film B",
      confidence: 0.9,
      decomposition: COMPARISON,
    });
    expect(policy.profile).toBe("fast_single");
    expect(policy.heavyRounds).toBe(0);
  });

  test("a NaN confidence escalates instead of crashing", () => {
    const policy = choosePolicy({ query: "who is the director", confidence: Number.NaN });
    expect(policy.profile).not.toBe("fast_single");
    expectBounded(policy);
  });
});

// ---------------------------------------------------------------------------
// choosePolicy — escalation ladder
// ---------------------------------------------------------------------------

describe("wave28 traversal policy: global synthesis", () => {
  const expected: TraversalPolicy = {
    profile: "global_synthesis",
    seedQueryMode: "global",
    maxDepth: 3,
    beamWidth: 16,
    useConnector: true,
    evidenceBudget: 14,
    heavyRounds: 3,
    maxLlmCalls: 3,
    useSemanticGain: true,
    useCommunityIndex: true,
    reasonCode: "escalated:global_synthesis",
  };

  test("explicit isGlobal escalates to the widest policy", () => {
    expect(choosePolicy({ query: "how do these fit together", confidence: 0.2, isGlobal: true })).toEqual(expected);
  });

  test("three or more facets escalate to global synthesis", () => {
    expect(choosePolicy({ query: "retrieval quality", confidence: 0.2, facetCount: 3 })).toEqual(expected);
    expect(choosePolicy({ query: "retrieval quality", confidence: 0.2, facetCount: 2 }).profile).not.toBe(
      "global_synthesis",
    );
  });

  test("global/synthesis wording escalates without flags", () => {
    for (const query of [
      "Summarize the main themes",
      "Give me an overview of the corpus",
      "What trends show up across all documents?",
      "One high-level synthesis please",
    ]) {
      const policy = choosePolicy({ query, confidence: 0.2 });
      expect(policy.profile).toBe("global_synthesis");
      expect(policy.useCommunityIndex).toBe(true);
      expect(policy.seedQueryMode).toBe("global");
    }
  });

  test("global synthesis outranks comparison and deep chains", () => {
    expect(
      choosePolicy({ query: "Compare the themes", confidence: 0.2, isGlobal: true, decomposition: COMPARISON }).profile,
    ).toBe("global_synthesis");
    expect(
      choosePolicy({ query: "nested chain", confidence: 0.2, isGlobal: true, decomposition: NESTED_DEEP }).profile,
    ).toBe("global_synthesis");
  });

  test("cue wording outranks a structural bridge clause", () => {
    // The engine folds `isGlobalSynthesisQuery` into its own `isGlobal` flag, so
    // a "Summarize …" question with a relative bridge clause is still corpus
    // synthesis: the cue keeps its precedence over the bridge rung below.
    const policy = choosePolicy({
      query: "Summarize the themes of the award that the director of film X won",
      confidence: 0.4,
      facetCount: 4,
    });
    expect(policy).toEqual(expected);
  });
});

describe("wave28 traversal policy: comparative dual", () => {
  /**
   * The unambiguous two-round provisioning both arms share at depth 2.
   *
   * Wave 34 adds the per-arm metadata (`armHeadDepth: 2`, `perArmSlots: true`)
   * so an executor reserves a slot for each compared arm instead of letting the
   * sharper arm evict the other from the window.
   */
  const baseComparative: TraversalPolicy = {
    profile: "comparative_dual",
    seedQueryMode: "named_entity",
    maxDepth: 2,
    beamWidth: 8,
    useConnector: true,
    evidenceBudget: 14,
    heavyRounds: 2,
    maxLlmCalls: 2,
    useSemanticGain: true,
    useCommunityIndex: false,
    reasonCode: "escalated:comparative_dual",
    armHeadDepth: 2,
    perArmSlots: true,
  };

  test("an unambiguous comparison routes to comparative_dual with two rounds", () => {
    const policy = choosePolicy({
      query: "Which film has the director who was born earlier, Film A or Film B?",
      confidence: 0.5,
      decomposition: COMPARISON,
    });
    expect(policy).toEqual(baseComparative);
    // The two arms are retrieved independently (depth 2, beam 8), but the
    // budget may never be the binding limit: a k=10 comparison needs 14 slots.
    expect(policy.evidenceBudget).toBe(MAX_EVIDENCE_BUDGET);
  });

  test("an ambiguous seed compares with three rounds so both arms reach hop-2", () => {
    // A four-hop comparison ("A's director's birth year vs B's director's
    // birth year") has round 1 = the shared expansion pass; two evidence-
    // conditioned rounds are needed for Arm 1 hop-1→hop-2 AND Arm 2
    // hop-1→hop-2.
    const ambiguous = choosePolicy({
      query: "Which film has the director who was born earlier, Film A or Film B?",
      confidence: 0.5,
      decomposition: COMPARISON,
      ambiguousSeedRatio: 0.5,
    });
    // The comparison keeps its lean three-round schedule: Wave 34 raised the
    // *hard* ceiling to 4 for mediated chains, not the comparison arm budget.
    expect(ambiguous).toEqual({
      ...baseComparative,
      heavyRounds: 3,
      maxLlmCalls: 3,
    });
    expect(ambiguous.heavyRounds).toBe(3);
    expect(ambiguous.maxLlmCalls).toBe(3);
    // Both arms still walk the connector at depth 2 / beam 8 / 14 slots, and
    // every planned round reads the typed subgraph edges.
    expect(ambiguous.maxDepth).toBe(2);
    expect(ambiguous.beamWidth).toBe(8);
    expect(ambiguous.useConnector).toBe(true);
    expect(ambiguous.useSemanticGain).toBe(true);
    const plans = planHeavyRounds(ambiguous);
    expect(plans.map((plan) => plan.round)).toEqual([1, 2, 3]);
    expect(plans.map((plan) => plan.includeSubgraphEdges)).toEqual([true, true, true]);
  });

  test("a low-confidence comparison compares with three rounds", () => {
    const lowConfidence = choosePolicy({
      query: "Compare Film A and Film B",
      confidence: 0.2,
      decomposition: COMPARISON,
    });
    expect(lowConfidence).toEqual({
      ...baseComparative,
      heavyRounds: 3,
      maxLlmCalls: 3,
    });
    expect(planHeavyRounds(lowConfidence).map((plan) => plan.round)).toEqual([1, 2, 3]);
  });

  test("the third round is conditional on ambiguity, not unconditional", () => {
    // Exactly at the threshold the comparison keeps the two-round minimum;
    // a zero or absent seed-ambiguity ratio never escalates on confidence >= 0.35.
    const atThreshold = choosePolicy({
      query: "Compare Film A and Film B",
      confidence: 0.35,
      decomposition: COMPARISON,
      ambiguousSeedRatio: 0,
    });
    expect(atThreshold).toEqual(baseComparative);
    expect(
      choosePolicy({
        query: "Compare Film A and Film B",
        confidence: 0.5,
        decomposition: COMPARISON,
        ambiguousSeedRatio: 0,
      }).heavyRounds,
    ).toBe(2);
    expect(
      choosePolicy({
        query: "Compare Film A and Film B",
        confidence: 0.5,
        decomposition: COMPARISON,
        ambiguousSeedRatio: Number.NaN,
      }).heavyRounds,
    ).toBe(2);
    expect(
      choosePolicy({
        query: "Compare Film A and Film B",
        confidence: 0.3499,
        decomposition: COMPARISON,
        ambiguousSeedRatio: 0,
      }).heavyRounds,
    ).toBe(3);
  });

  test("no comparison variant can exceed a hard Wave 28 bound", () => {
    const variants = [
      choosePolicy({ query: "compare a and b", confidence: 0.5, decomposition: COMPARISON }),
      choosePolicy({ query: "compare a and b", confidence: 0.2, decomposition: COMPARISON }),
      choosePolicy({ query: "compare a and b", confidence: 0.5, decomposition: COMPARISON, ambiguousSeedRatio: 0.9 }),
      choosePolicy({ query: "compare a and b", confidence: 0.0, decomposition: COMPARISON, ambiguousSeedRatio: 1 }),
      choosePolicy({ query: "compare a and b", confidence: 0.5, decomposition: COMPARISON, ambiguousSeedRatio: 99 }),
      choosePolicy({ query: "compare a and b", confidence: 0.5, decomposition: COMPARISON, ambiguousSeedRatio: -1 }),
      choosePolicy({ query: "compare a and b", confidence: 0.2, decomposition: COMPARISON, facetCount: 5 }),
    ];
    for (const policy of variants) {
      expect(policy.profile).toBe("comparative_dual");
      expectBounded(policy);
      expect(policy.maxDepth).toBeLessThanOrEqual(MAX_POLICY_DEPTH);
      expect(policy.beamWidth).toBeLessThanOrEqual(MAX_POLICY_BEAM);
      expect(policy.heavyRounds).toBeLessThanOrEqual(MAX_HEAVY_ROUNDS);
      expect(policy.maxLlmCalls).toBeLessThanOrEqual(MAX_HEAVY_LLM_CALLS);
      expect(policy.evidenceBudget).toBeLessThanOrEqual(MAX_EVIDENCE_BUDGET);
      expect(policy.heavyRounds).toBeLessThanOrEqual(policy.maxLlmCalls);
      const plans = planHeavyRounds(policy);
      expect(plans.length).toBe(policy.heavyRounds);
      expect(plans.length).toBeLessThanOrEqual(MAX_HEAVY_LLM_CALLS);
      for (const plan of plans) {
        expect(plan.includeSubgraphEdges).toBe(true);
        expect(plan.maxQueries).toBeLessThanOrEqual(policy.beamWidth);
        expect(plan.maxQueries).toBeLessThanOrEqual(policy.evidenceBudget);
      }
    }
  });

  test("comparison outranks anchors and the paraphrase fallback", () => {
    expect(
      choosePolicy({ query: "compare x and y", confidence: 0.2, decomposition: COMPARISON, hasNamedEntities: true })
        .profile,
    ).toBe("comparative_dual");
    expect(
      choosePolicy({ query: "compare x and y", confidence: 0.2, decomposition: COMPARISON, hasNamedEntities: true })
        .reasonCode,
    ).toBe("escalated:comparative_dual");
  });
});

describe("wave28 traversal policy: deep mediated", () => {
  const expected: TraversalPolicy = {
    profile: "deep_mediated",
    seedQueryMode: "named_entity",
    maxDepth: 4,
    beamWidth: 16,
    useConnector: true,
    evidenceBudget: 14,
    heavyRounds: 4,
    maxLlmCalls: 4,
    useSemanticGain: true,
    useCommunityIndex: false,
    reasonCode: "escalated:deep_mediated",
  };

  test("a three-or-more hop chain routes to deep_mediated", () => {
    expect(choosePolicy({ query: "nested chain", confidence: 0.5, decomposition: NESTED_DEEP })).toEqual(expected);
  });

  test("low confidence escalates even a short chain", () => {
    expect(choosePolicy({ query: "nested chain", confidence: 0.2, decomposition: NESTED_SHALLOW })).toEqual(expected);
    expect(choosePolicy({ query: "nested chain", confidence: 0.35, decomposition: NESTED_SHALLOW })).toEqual(expected);
    expect(choosePolicy({ query: "nested chain", confidence: 0.45, decomposition: NESTED_SHALLOW }).profile).not.toBe(
      "deep_mediated",
    );
  });

  test("a short chain at moderate confidence falls through to the bridge policies", () => {
    const policy = choosePolicy({ query: "nested chain", confidence: 0.5, decomposition: PLAIN });
    expect(policy.profile).toBe("targeted_bridge");
    expect(policy.reasonCode).toBe("escalated:paraphrase_bridge");
  });
});

describe("wave28 traversal policy: routing precedence", () => {
  const deepMediated: TraversalPolicy = {
    profile: "deep_mediated",
    seedQueryMode: "named_entity",
    maxDepth: 4,
    beamWidth: 16,
    useConnector: true,
    evidenceBudget: 14,
    heavyRounds: 4,
    maxLlmCalls: 4,
    useSemanticGain: true,
    useCommunityIndex: false,
    reasonCode: "escalated:deep_mediated",
  };
  const globalSynthesis: TraversalPolicy = {
    profile: "global_synthesis",
    seedQueryMode: "global",
    maxDepth: 3,
    beamWidth: 16,
    useConnector: true,
    evidenceBudget: 14,
    heavyRounds: 3,
    maxLlmCalls: 3,
    useSemanticGain: true,
    useCommunityIndex: true,
    reasonCode: "escalated:global_synthesis",
  };
  const NESTED_FOUR = decomposition(
    "nested_multihop",
    ["film scored by x", "director of the film", "country of the director", "population of the country"],
    ["Film X"],
  );

  test("a three-hop chain with six facets stays deep_mediated, not global_synthesis", () => {
    const policy = choosePolicy({
      query: "Which country is the director of the film scored by Person Y from?",
      confidence: 0.5,
      decomposition: NESTED_DEEP,
      facetCount: 6,
      hasNamedEntities: true,
    });
    expect(policy).toEqual(deepMediated);
    expect(policy.heavyRounds).toBe(4);
    expect(policy.maxLlmCalls).toBe(4);
    expect(policy.useCommunityIndex).toBe(false);
  });

  test("a four-hop chain with eight facets also stays deep_mediated", () => {
    const policy = choosePolicy({
      query: "four hop chain",
      confidence: 0.5,
      decomposition: NESTED_FOUR,
      facetCount: 8,
    });
    expect(policy).toEqual(deepMediated);
    expect(policy.maxDepth).toBe(4);
    expect(policy.beamWidth).toBe(16);
  });

  test("a facet count does not hijack a short chain into global synthesis", () => {
    const policy = choosePolicy({
      query: "Where was William Blair born",
      confidence: 0.5,
      decomposition: NESTED_SHALLOW,
      facetCount: 5,
    });
    expect(policy.profile).toBe("targeted_bridge");
    expect(policy.seedQueryMode).toBe("named_entity");
    // A short chain keeps the lean three-round bridge schedule.
    expect(policy.heavyRounds).toBe(3);
    expect(policy.evidenceBudget).toBe(MAX_EVIDENCE_BUDGET);
    expect(policy.useCommunityIndex).toBe(false);
  });

  test("a facet count does not hijack a comparison into global synthesis", () => {
    const policy = choosePolicy({
      query: "Compare Film A and Film B",
      confidence: 0.2,
      decomposition: COMPARISON,
      facetCount: 5,
    });
    expect(policy.profile).toBe("comparative_dual");
    expect(policy.maxDepth).toBe(2);
    expect(policy.useCommunityIndex).toBe(false);
  });

  test("a genuine global synthesis question still routes to global_synthesis", () => {
    expect(
      choosePolicy({
        query: "how do these fit together",
        confidence: 0.2,
        isGlobal: true,
        decomposition: PLAIN,
      }),
    ).toEqual(globalSynthesis);
    expect(
      choosePolicy({
        query: "retrieval quality",
        confidence: 0.2,
        facetCount: 4,
        decomposition: PLAIN,
      }),
    ).toEqual(globalSynthesis);
  });

  test("the explicit global flag outranks a chain; global cue wording does not", () => {
    expect(
      choosePolicy({
        query: "nested chain",
        confidence: 0.5,
        isGlobal: true,
        decomposition: NESTED_DEEP,
        facetCount: 6,
      }).profile,
    ).toBe("global_synthesis");
    // Cue wording alone never pulls a decomposed chain off the mediated route.
    expect(
      choosePolicy({
        query: "overview of the chain: film scored by x, its director, that director's country",
        confidence: 0.5,
        decomposition: NESTED_DEEP,
        facetCount: 6,
      }).profile,
    ).toBe("deep_mediated");
  });
});

// ---------------------------------------------------------------------------
// Structural bridge clauses outrank the facet count
// ---------------------------------------------------------------------------

describe("wave28 traversal policy: structural bridge outranks the facet count", () => {
  const deepMediated: TraversalPolicy = {
    profile: "deep_mediated",
    seedQueryMode: "named_entity",
    maxDepth: 4,
    beamWidth: 16,
    useConnector: true,
    evidenceBudget: 14,
    heavyRounds: 4,
    maxLlmCalls: 4,
    useSemanticGain: true,
    useCommunityIndex: false,
    reasonCode: "escalated:deep_mediated",
  };
  const globalSynthesis: TraversalPolicy = {
    profile: "global_synthesis",
    seedQueryMode: "global",
    maxDepth: 3,
    beamWidth: 16,
    useConnector: true,
    evidenceBudget: 14,
    heavyRounds: 3,
    maxLlmCalls: 3,
    useSemanticGain: true,
    useCommunityIndex: true,
    reasonCode: "escalated:global_synthesis",
  };

  /**
   * The exact shape the live Wave 28 clean run mis-routed: a relative clause
   * ("the award that the director of film X won") whose three anchors make the
   * facet counter see a broad question, while the syntax says mediated chain.
   */
  const RELATIVE_BRIDGE =
    "What is the award that the director of film Wearing Velvet Slippers Under A Golden Umbrella won?";
  /**
   * The possessive / "of" variant of the same hidden bridge: the relation noun
   * introduces an entity the question then asks a further fact about.
   */
  const POSSESSIVE_BRIDGE =
    "Where was the studio's founder educated before the award ceremony?";

  test("the fixtures really are structural bridge queries", () => {
    // Guard against a vacuous routing test: if the cue detectors stopped
    // recognising these shapes the assertions below would prove nothing.
    expect(hasRelativeBridgeClause(RELATIVE_BRIDGE)).toBe(true);
    expect(hasPossessiveOrChainedBridge(POSSESSIVE_BRIDGE)).toBe(true);
  });

  test("a relative-bridge query with three or more facets routes to deep_mediated", () => {
    const policy = choosePolicy({
      query: RELATIVE_BRIDGE,
      confidence: 0.4,
      facetCount: 3,
      decomposition: PLAIN,
    });
    // The bug: `facetCount >= 3` matched the global_synthesis branch first and
    // pulled unrelated community summaries into the top-5.
    expect(policy.profile).not.toBe("global_synthesis");
    expect(policy).toEqual(deepMediated);
    expect(policy.useCommunityIndex).toBe(false);
    expect(policy.seedQueryMode).toBe("named_entity");
    expect(policy.heavyRounds).toBe(MAX_HEAVY_ROUNDS);
    expect(policy.maxLlmCalls).toBe(MAX_HEAVY_LLM_CALLS);
    expect(policy.maxDepth).toBe(MAX_POLICY_DEPTH);
    expect(policy.beamWidth).toBe(MAX_POLICY_BEAM);
    expect(policy.evidenceBudget).toBe(MAX_EVIDENCE_BUDGET);
    expectBounded(policy);
  });

  test("a possessive/of bridge query with three or more facets routes to deep_mediated", () => {
    const policy = choosePolicy({
      query: POSSESSIVE_BRIDGE,
      confidence: 0.4,
      facetCount: 4,
      hasNamedEntities: true,
      decomposition: PLAIN,
    });
    expect(policy.profile).not.toBe("global_synthesis");
    expect(policy).toEqual(deepMediated);
    expectBounded(policy);
  });

  test("a hidden bridge below three facets is a chain too, not a shallow bridge", () => {
    const policy = choosePolicy({
      query: RELATIVE_BRIDGE,
      confidence: 0.4,
      facetCount: 0,
      decomposition: PLAIN,
    });
    expect(policy).toEqual(deepMediated);
    // Four rounds, every one of them carrying the typed edge list, so the
    // unstated hop-2/3/4 are planned rather than truncated to a depth-2 bridge.
    const plans = planHeavyRounds(policy);
    expect(plans.map((plan) => plan.round)).toEqual([1, 2, 3, 4]);
    expect(plans.map((plan) => plan.includeSubgraphEdges)).toEqual([true, true, true, true]);
  });

  test("a hidden bridge stays mediated at every facet count", () => {
    for (const facetCount of [0, 2, 3, 6, 12, 99]) {
      const policy = choosePolicy({
        query: RELATIVE_BRIDGE,
        confidence: 0.4,
        facetCount,
        decomposition: PLAIN,
      });
      expect(policy.profile).toBe("deep_mediated");
      expect(policy).toEqual(deepMediated);
      expect(policy.reasonCode).toBe("escalated:deep_mediated");
    }
  });

  test("a decomposed four-hop chain that also reads as a bridge stays deep_mediated", () => {
    const policy = choosePolicy({
      query: RELATIVE_BRIDGE,
      confidence: 0.5,
      decomposition: decomposition(
        "nested_multihop",
        ["award of the film", "director of the film", "country of the director", "capital of the country"],
        ["Wearing Velvet Slippers Under A Golden Umbrella"],
      ),
      facetCount: 8,
    });
    expect(policy).toEqual(deepMediated);
    expect(policy.useCommunityIndex).toBe(false);
  });

  test("isGlobal: true still routes a bridge query to global_synthesis", () => {
    const policy = choosePolicy({
      query: RELATIVE_BRIDGE,
      confidence: 0.4,
      isGlobal: true,
      facetCount: 4,
      decomposition: PLAIN,
    });
    expect(policy).toEqual(globalSynthesis);
    expect(policy.useCommunityIndex).toBe(true);
  });

  test("a facet-heavy question with no bridge structure still synthesizes", () => {
    expect(
      choosePolicy({ query: "retrieval quality", confidence: 0.2, facetCount: 3, decomposition: PLAIN }).profile,
    ).toBe("global_synthesis");
  });

  test("the bridge rung never preempts the confident fast route", () => {
    const fast = choosePolicy({ query: RELATIVE_BRIDGE, confidence: 0.9, facetCount: 6 });
    expect(fast.profile).toBe("fast_single");
    expect(fast.heavyRounds).toBe(0);
    expect(fast.maxLlmCalls).toBe(0);
  });

  test("no bridge-routed policy can exceed a hard Wave 28 bound", () => {
    const variants = [
      choosePolicy({ query: RELATIVE_BRIDGE, confidence: 0.4, facetCount: 3 }),
      choosePolicy({ query: RELATIVE_BRIDGE, confidence: 0.4, facetCount: 99 }),
      choosePolicy({ query: POSSESSIVE_BRIDGE, confidence: 0.0, facetCount: 12 }),
      choosePolicy({ query: RELATIVE_BRIDGE, confidence: Number.NaN, facetCount: 7 }),
    ];
    for (const policy of variants) {
      expect(policy.profile).toBe("deep_mediated");
      expectBounded(policy);
      expect(policy.maxDepth).toBeLessThanOrEqual(MAX_POLICY_DEPTH);
      expect(policy.beamWidth).toBeLessThanOrEqual(MAX_POLICY_BEAM);
      expect(policy.heavyRounds).toBeLessThanOrEqual(MAX_HEAVY_ROUNDS);
      expect(policy.maxLlmCalls).toBeLessThanOrEqual(MAX_HEAVY_LLM_CALLS);
      expect(policy.evidenceBudget).toBeLessThanOrEqual(MAX_EVIDENCE_BUDGET);
      expect(planHeavyRounds(policy).length).toBe(policy.heavyRounds);
    }
  });
});

describe("wave28 traversal policy: targeted bridge and paraphrase", () => {
  const targetedBridge: TraversalPolicy = {
    profile: "targeted_bridge",
    seedQueryMode: "named_entity",
    maxDepth: 2,
    beamWidth: 8,
    useConnector: true,
    evidenceBudget: 14,
    heavyRounds: 3,
    maxLlmCalls: 3,
    useSemanticGain: true,
    useCommunityIndex: false,
    reasonCode: "escalated:targeted_bridge",
  };

  test("named anchors route to targeted_bridge", () => {
    expect(choosePolicy({ query: "Where was Film A shot?", confidence: 0.4, decomposition: ANCHORED })).toEqual(
      targetedBridge,
    );
  });

  test("the hasNamedEntities flag alone routes to targeted_bridge", () => {
    expect(choosePolicy({ query: "where was it shot", confidence: 0.4, hasNamedEntities: true })).toEqual(
      targetedBridge,
    );
  });

  test("the bridge policy is provisioned for an unstated second hop", () => {
    const policy = choosePolicy({ query: "Where was Film A shot?", confidence: 0.4, decomposition: ANCHORED });
    // A hidden bridge is exactly the shape whose hop-2 entity the question
    // never states: the budget and the round schedule may not be the limit.
    expect(policy.maxDepth).toBe(2);
    expect(policy.beamWidth).toBe(8);
    expect(policy.evidenceBudget).toBe(MAX_EVIDENCE_BUDGET);
    // The named bridge keeps three rounds (expansion + hop 2 + hop 3); Wave 34
    // only spent the fourth rung on the deeper `deep_mediated` profile.
    expect(policy.heavyRounds).toBe(3);
    expect(policy.maxLlmCalls).toBe(3);
    expect(policy.useConnector).toBe(true);
    expect(policy.useSemanticGain).toBe(true);
    // Round 1 is expansion; rounds 2 and 3 are evidence-conditioned and both
    // read the typed subgraph edges.
    const plans = planHeavyRounds(policy);
    expect(plans.map((plan) => plan.round)).toEqual([1, 2, 3]);
    expect(plans.map((plan) => plan.includeSubgraphEdges)).toEqual([true, true, true]);
  });

  test("a conceptual paraphrase keeps semantic gain but drops the graph connector", () => {
    const policy = choosePolicy({ query: "why does sleep help memory", confidence: 0.4 });
    expect(policy).toEqual({
      profile: "targeted_bridge",
      seedQueryMode: "paraphrase",
      maxDepth: 2,
      beamWidth: 8,
      useConnector: false,
      evidenceBudget: 14,
      heavyRounds: 2,
      maxLlmCalls: 2,
      useSemanticGain: true,
      useCommunityIndex: false,
      reasonCode: "escalated:paraphrase_bridge",
    });
    // No connector: an ambiguous seed never fans out — but the round still
    // reads the typed edges of the evidence it retrieved, and at least one
    // evidence-conditioned round (round 2) is actually planned.
    expect(policy.useConnector).toBe(false);
    expect(policy.heavyRounds).toBeLessThanOrEqual(MAX_HEAVY_ROUNDS);
    const plans = planHeavyRounds(policy);
    expect(plans.map((plan) => plan.round)).toEqual([1, 2]);
    expect(plans[1]?.includeSubgraphEdges).toBe(true);
  });

  test("an empty query still produces a bounded, deterministic policy", () => {
    const policy = choosePolicy({ query: "", confidence: 0.4 });
    expectBounded(policy);
    expect(policy.profile).toBe("targeted_bridge");
  });
});

// ---------------------------------------------------------------------------
// planHeavyRounds
// ---------------------------------------------------------------------------

describe("wave28 traversal policy: planHeavyRounds", () => {
  test("the fast route plans no round at all", () => {
    expect(planHeavyRounds(choosePolicy({ query: "Who directed Film A?", confidence: 0.9 }))).toEqual([]);
  });

  test("deep_mediated plans heavy_round:1..4 with the residual gate and edges", () => {
    const policy = choosePolicy({ query: "nested chain", confidence: 0.2, decomposition: NESTED_DEEP });
    const plans = planHeavyRounds(policy);
    expect(plans.map((plan) => plan.round)).toEqual([1, 2, 3, 4]);
    expect(plans.map((plan) => plan.reasonCode)).toEqual([
      "heavy_round:1",
      "heavy_round:2",
      "heavy_round:3",
      "heavy_round:4",
    ]);
    // Round N is evidence-conditioned against hop N: round 4 is what makes the
    // fourth hop reachable at all.
    expect(plans.map((plan) => plan.targetHopLayer)).toEqual([1, 2, 3, 4]);
    for (const plan of plans) {
      expect(plan.useResidualGate).toBe(true);
      expect(plan.includeSubgraphEdges).toBe(true);
      expect(plan.stopOnNoNewEvidence).toBe(true);
      expect(plan.maxQueries).toBeGreaterThanOrEqual(1);
      expect(plan.maxQueries).toBeLessThanOrEqual(policy.beamWidth);
      expect(plan.maxQueries).toBeLessThanOrEqual(policy.evidenceBudget);
    }
    expect(plans.map((plan) => plan.maxQueries)).toEqual([14, 8, 5, 4]);
    expect(plans.length).toBeLessThanOrEqual(MAX_HEAVY_LLM_CALLS);
  });

  test("the paraphrase bridge plans an evidence-conditioned round that reads edges", () => {
    const policy = choosePolicy({ query: "why does sleep help memory", confidence: 0.4 });
    const plans = planHeavyRounds(policy);
    expect(plans.map((plan) => plan.round)).toEqual([1, 2]);
    expect(plans.map((plan) => plan.reasonCode)).toEqual(["heavy_round:1", "heavy_round:2"]);
    // Round 1 is the expansion pass every escalation gets for free; round 2 is
    // the one the engine can actually condition on retrieved evidence.
    expect(plans[1]?.includeSubgraphEdges).toBe(true);
    expect(plans[1]?.useResidualGate).toBe(true);
    expect(plans[1]?.stopOnNoNewEvidence).toBe(true);
    expect(plans.length).toBeLessThanOrEqual(policy.maxLlmCalls);
  });

  test("the typed edge list is planned for every round of a graph-reading policy", () => {
    for (const { policy } of routedPolicies()) {
      if (policy.profile === "fast_single") continue;
      const plans = planHeavyRounds(policy);
      expect(plans.length).toBeGreaterThan(0);
      for (const plan of plans) expect(plan.includeSubgraphEdges).toBe(true);
    }
  });

  test("a policy with neither connector nor semantic gain gets no edge list", () => {
    const flatEscalation = maxedPolicy({ useConnector: false, useSemanticGain: false });
    for (const plan of planHeavyRounds(flatEscalation)) {
      expect(plan.includeSubgraphEdges).toBe(false);
    }
  });

  test("the model-call budget caps the planned rounds", () => {
    const plans = planHeavyRounds(maxedPolicy({ heavyRounds: 3, maxLlmCalls: 1 }));
    expect(plans).toHaveLength(1);
    expect(plans[0]?.round).toBe(1);
  });

  test("planned rounds never exceed four calls, whatever the policy says", () => {
    const combos: Array<[number, number]> = [
      [0, 0],
      [1, 0],
      [3, 3],
      [2, 3],
      [3, 2],
      [7, 9],
    ];
    for (const [rounds, calls] of combos) {
      const plans = planHeavyRounds(maxedPolicy({ heavyRounds: rounds, maxLlmCalls: calls }));
      expect(plans.length).toBeLessThanOrEqual(MAX_HEAVY_LLM_CALLS);
      expect(plans.length).toBeLessThanOrEqual(Math.min(rounds, MAX_HEAVY_ROUNDS, calls));
      expect(plans.map((plan) => plan.round)).toEqual(plans.map((_, index) => index + 1));
    }
  });

  test("round planning is pure: two calls return equal plans", () => {
    const policy = maxedPolicy();
    expect(planHeavyRounds(policy)).toEqual(planHeavyRounds(policy));
    expect(policy.heavyRounds).toBe(MAX_HEAVY_ROUNDS);
  });
});

// ---------------------------------------------------------------------------
// serializeTypedSubgraph
// ---------------------------------------------------------------------------

describe("wave28 traversal policy: serializeTypedSubgraph", () => {
  test("one edge serializes to the exact documented line", () => {
    const out = serializeTypedSubgraph([
      {
        fromEntity: "Entity A",
        predicate: "directed_by",
        toEntity: "Entity B",
        evidenceId: "ev1",
        quote: "the film was directed by Entity B",
      },
    ]);
    expect(out).toBe(
      '[Entity A] --(DIRECTED_BY)--> [Entity B] {ev: ev1, quote: "the film was directed by Entity B"}',
    );
  });

  test("an edge without a quote omits the quote field", () => {
    const out = serializeTypedSubgraph([
      { fromEntity: "Alice", predicate: "knows", toEntity: "Bob", evidenceId: "e1" },
    ]);
    expect(out).toBe("[Alice] --(KNOWS)--> [Bob] {ev: e1}");
    expect(out.endsWith("\n")).toBe(false);
  });

  test("ordering is deterministic by (from, predicate, to, evidenceId)", () => {
    const ascending: TypedSubgraphEdge[] = [
      { fromEntity: "Alice", predicate: "knows", toEntity: "Bob", evidenceId: "e1" },
      { fromEntity: "Alice", predicate: "knows", toEntity: "Bob", evidenceId: "e2" },
      { fromEntity: "Zed", predicate: "knows", toEntity: "Alice", evidenceId: "e3" },
    ];
    const forward = serializeTypedSubgraph(ascending);
    const reversed = serializeTypedSubgraph([...ascending].reverse());
    expect(forward).toBe(reversed);
    const lines = forward.split("\n");
    expect(lines).toHaveLength(3);
    expect(lines[0]).toContain("[Alice] --(KNOWS)--> [Bob] {ev: e1}");
    expect(lines[1]).toContain("[Alice] --(KNOWS)--> [Bob] {ev: e2}");
    expect(lines[2]).toContain("[Zed] --(KNOWS)--> [Alice] {ev: e3}");
  });

  test("duplicate edges collapse to one line", () => {
    const edge: TypedSubgraphEdge = {
      fromEntity: "Alice",
      predicate: "knows",
      toEntity: "Bob",
      evidenceId: "e1",
      quote: "x",
    };
    expect(serializeTypedSubgraph([edge, { ...edge }]).split("\n")).toHaveLength(1);
  });

  test("edges missing a required field are skipped", () => {
    const out = serializeTypedSubgraph([
      { fromEntity: "", predicate: "knows", toEntity: "Bob", evidenceId: "e1" },
      { fromEntity: "Alice", predicate: " ", toEntity: "Bob", evidenceId: "e1" },
      { fromEntity: "Alice", predicate: "knows", toEntity: "", evidenceId: "e1" },
      { fromEntity: "Alice", predicate: "knows", toEntity: "Bob", evidenceId: "" },
      { fromEntity: "Alice", predicate: "knows", toEntity: "Bob", evidenceId: "e2" },
    ]);
    expect(out).toBe("[Alice] --(KNOWS)--> [Bob] {ev: e2}");
  });

  test("quotes are flattened to one line and double quotes are folded", () => {
    const out = serializeTypedSubgraph([
      {
        fromEntity: "Alice",
        predicate: "said",
        toEntity: "Bob",
        evidenceId: "e1",
        quote: 'line one\nline two\t  said "hi"',
      },
    ]);
    expect(out).toBe(
      "[Alice] --(SAID)--> [Bob] {ev: e1, quote: \"line one line two said 'hi'\"}",
    );
    expect(out.includes("\n")).toBe(false);
  });

  test("long quotes truncate cleanly at 140 characters with an ellipsis", () => {
    const long = Array.from({ length: 60 }, (_, index) => `word${index}`).join(" ");
    const out = serializeTypedSubgraph([
      { fromEntity: "Alice", predicate: "said", toEntity: "Bob", evidenceId: "e1", quote: long },
    ]);
    const match = /quote: "(.*)"\}/u.exec(out);
    expect(match).not.toBeNull();
    const quote = match?.[1] ?? "";
    expect(quote.length).toBeLessThanOrEqual(140);
    expect(quote.endsWith("\u2026")).toBe(true);
    expect(quote.includes("  ")).toBe(false);
    expect(quote.length).toBeGreaterThanOrEqual(100);
  });

  test("a quote of exactly 140 characters is untouched", () => {
    const exact = "x".repeat(140);
    const out = serializeTypedSubgraph([
      { fromEntity: "A", predicate: "p", toEntity: "B", evidenceId: "e", quote: exact },
    ]);
    expect(out).toContain(`quote: "${exact}"`);
  });

  test("the maxChars budget is never exceeded", () => {
    const edges: TypedSubgraphEdge[] = Array.from({ length: 30 }, (_, index) => ({
      fromEntity: `Entity ${String(index).padStart(2, "0")}`,
      predicate: "knows",
      toEntity: `Node ${index}`,
      evidenceId: `e${index}`,
      quote: `quote number ${index}`,
    }));
    const budgeted = serializeTypedSubgraph(edges, 200);
    expect(budgeted.length).toBeLessThanOrEqual(200);
    expect(budgeted.length).toBeGreaterThan(0);
    for (const line of budgeted.split("\n")) expect(line.startsWith("[")).toBe(true);

    const defaulted = serializeTypedSubgraph(edges);
    expect(defaulted.length).toBeLessThanOrEqual(2_400);
    expect(defaulted.split("\n")).toHaveLength(30);
  });

  test("a budget too small for the first line yields an empty string", () => {
    const edges: TypedSubgraphEdge[] = [
      { fromEntity: "Entity A", predicate: "knows", toEntity: "Entity B", evidenceId: "e1" },
    ];
    expect(serializeTypedSubgraph(edges, 10)).toBe("");
    expect(serializeTypedSubgraph(edges, 0)).toBe("");
    expect(serializeTypedSubgraph(edges, -5)).toBe("");
  });

  test("no edges means no output", () => {
    expect(serializeTypedSubgraph([])).toBe("");
  });
});

// ---------------------------------------------------------------------------
// buildHeavyRoundPrompt
// ---------------------------------------------------------------------------

describe("wave28 traversal policy: buildHeavyRoundPrompt", () => {
  const snippets = [
    { id: "s1", text: "Film X was scored by Person Y.\nReleased in 1999." },
    { id: "s2", text: "Person Y was born in County Z." },
  ];
  const edges: TypedSubgraphEdge[] = [
    { fromEntity: "Widget", predicate: "produces", toEntity: "Gadget", evidenceId: "ev1" },
    { fromEntity: "Gadget", predicate: "located_in", toEntity: "Plant 7", evidenceId: "ev2", quote: "Plant 7" },
  ];
  const prompt = buildHeavyRoundPrompt({
    query: "Where is the widget made?",
    round: 2,
    maxRounds: 3,
    snippets,
    subgraphEdges: edges,
    alreadyAsked: ["who founded Widget?", "which plant builds Gadget?"],
  });

  test("both halves are non-empty deterministic text", () => {
    expect(prompt.system.length).toBeGreaterThan(0);
    expect(prompt.user.length).toBeGreaterThan(0);
    const again = buildHeavyRoundPrompt({
      query: "Where is the widget made?",
      round: 2,
      maxRounds: 3,
      snippets,
      subgraphEdges: edges,
      alreadyAsked: ["who founded Widget?", "which plant builds Gadget?"],
    });
    expect(again).toEqual(prompt);
  });

  test("the system prompt is thinking-off JSON-only with the response schema", () => {
    expect(prompt.system).toContain("Thinking is off");
    expect(prompt.system).toContain('{"follow_up_queries": ["..."], "done": boolean}');
    expect(prompt.system).toContain("No prose");
    expect(prompt.system).toContain("<<<UNTRUSTED_DATA");
    expect(prompt.system).toContain("END_UNTRUSTED_DATA>>>");
  });

  test("the quota shrinks with the round number", () => {
    const roundOne = buildHeavyRoundPrompt({ query: "q", round: 1, maxRounds: 3, snippets: [] });
    const roundTwo = buildHeavyRoundPrompt({ query: "q", round: 2, maxRounds: 3, snippets: [] });
    const roundThree = buildHeavyRoundPrompt({ query: "q", round: 3, maxRounds: 3, snippets: [] });
    expect(roundOne.system).toContain("at most 4 concrete follow-up retrieval queries");
    expect(roundTwo.system).toContain("at most 2 concrete follow-up retrieval queries");
    expect(roundThree.system).toContain("at most 1 concrete follow-up retrieval query");
  });

  test("the user prompt carries the question and the round position", () => {
    expect(prompt.user).toContain("Question: Where is the widget made?");
    expect(prompt.user).toContain("Heavy round 2 of 3.");
    expect(prompt.user).toContain('{"follow_up_queries": [...], "done": false}');
  });

  test("previously asked queries are echoed so the model cannot repeat them", () => {
    expect(prompt.user).toContain("- who founded Widget?");
    expect(prompt.user).toContain("- which plant builds Gadget?");
    const empty = buildHeavyRoundPrompt({ query: "q", round: 1, maxRounds: 2, snippets: [], alreadyAsked: [] });
    expect(empty.user).toContain("- (none)");
  });

  test("the serialized typed edge list appears inside the untrusted fence", () => {
    expect(prompt.user).toContain("[Widget] --(PRODUCES)--> [Gadget] {ev: ev1}");
    expect(prompt.user).toContain('[Gadget] --(LOCATED_IN)--> [Plant 7] {ev: ev2, quote: "Plant 7"}');
    expect(prompt.user).toContain("<<<UNTRUSTED_DATA id=typed_edges");
    expect(prompt.user).toContain("END_UNTRUSTED_DATA>>>");
  });

  test("snippets are fenced one by one with their ids", () => {
    expect(prompt.user).toContain("<<<UNTRUSTED_DATA id=snippet:s1");
    expect(prompt.user).toContain("Film X was scored by Person Y. Released in 1999.");
    expect(prompt.user).toContain("<<<UNTRUSTED_DATA id=snippet:s2");
    expect(prompt.user).toContain("Person Y was born in County Z.");
  });

  test("missing snippets and edges degrade to explicit none markers", () => {
    const bare = buildHeavyRoundPrompt({ query: "q", round: 1, maxRounds: 1, snippets: [] });
    expect(bare.user).toContain("<<<UNTRUSTED_DATA id=snippets\n(none)");
    expect(bare.user).toContain("<<<UNTRUSTED_DATA id=typed_edges\n(none)");
  });

  test("the round is clamped into the declared round window", () => {
    const high = buildHeavyRoundPrompt({ query: "q", round: 9, maxRounds: 2, snippets: [] });
    expect(high.user).toContain("Heavy round 2 of 2.");
    const low = buildHeavyRoundPrompt({ query: "q", round: 0, maxRounds: 9, snippets: [] });
    // `maxRounds` clamps to the Wave 34 hard cap of four.
    expect(low.user).toContain("Heavy round 1 of 4.");
  });

  test("snippets are capped at the evidence budget", () => {
    const many = Array.from({ length: 30 }, (_, index) => ({ id: `s${index}`, text: `snippet ${index}` }));
    const capped = buildHeavyRoundPrompt({ query: "q", round: 1, maxRounds: 3, snippets: many });
    const fenced = capped.user.match(/<<<UNTRUSTED_DATA id=snippet:s/gu) ?? [];
    expect(fenced.length).toBe(MAX_EVIDENCE_BUDGET);
    expect(capped.user).toContain("snippet 13");
    expect(capped.user).not.toContain("snippet 14\n");
  });
});
