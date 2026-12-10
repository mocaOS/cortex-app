/**
 * Wave 28-1K — PPR semantic gain (SG²RAG) and evidence-link (EvLink) edge
 * weighting, both under the I11 poisoning cap.
 *
 * Two things are guarded here:
 *
 *  1. The Wave 27 hierarchy (`typedRelation > derivation > synonym >
 *     entityMention > coOccurs`) is untouched — Wave 28 only adds helpers, it
 *     never rewrites an existing weight.
 *  2. A *novel* neighbor earns more PPR mass than a redundant one, a
 *     relation-grounded evidence link earns more than endpoint alignment, and
 *     an `untrusted_external` bridge can never take the top rank even when its
 *     nominal gain is maximal.
 */

import { describe, expect, test } from "bun:test";

import { personalizedPageRank, type PprGraphEdge, type PprGraphNode } from "../src/ppr.ts";
import {
  derivationEdgeWeight,
  evidenceLinkEdgeWeight,
  MAX_TYPED_RELATION_WEIGHT,
  PPR_EDGE_WEIGHTS,
  relationEdgeWeight,
  SEMANTIC_GAIN_WEIGHT_CAP,
  semanticGainEdgeWeight,
  synonymEdgeWeight,
  WAVE28_PPR_EDGE_WEIGHTS,
} from "../src/ppr-weights.ts";

/** Nominal novelty bands the retrieval loop feeds into semantic gain. */
const GAIN = {
  novel: 1.0,
  significant: 0.6,
  minor: 0.25,
  redundant: 0.05,
} as const;

const NODES: PprGraphNode[] = [
  { id: "seed", type: "entity" },
  { id: "novel", type: "entity" },
  { id: "redundant", type: "entity" },
  { id: "bridge", type: "entity" },
];

function rank(edges: PprGraphEdge[]): string[] {
  const result = personalizedPageRank(NODES, edges, new Map([["seed", 1]]));
  return [...result.scores.keys()];
}

describe("Wave 27 weight hierarchy", () => {
  test("edge weights and their ordering are unchanged", () => {
    expect(PPR_EDGE_WEIGHTS.typedRelation).toBe(2.4);
    expect(PPR_EDGE_WEIGHTS.derivation).toBe(2.0);
    expect(PPR_EDGE_WEIGHTS.synonym).toBe(1.5);
    expect(PPR_EDGE_WEIGHTS.entityMention).toBe(1.0);
    expect(PPR_EDGE_WEIGHTS.coOccurs).toBe(0.6);

    expect(PPR_EDGE_WEIGHTS.typedRelation).toBeGreaterThan(PPR_EDGE_WEIGHTS.derivation);
    expect(PPR_EDGE_WEIGHTS.derivation).toBeGreaterThan(PPR_EDGE_WEIGHTS.synonym);
    expect(PPR_EDGE_WEIGHTS.synonym).toBeGreaterThan(PPR_EDGE_WEIGHTS.entityMention);
    expect(PPR_EDGE_WEIGHTS.entityMention).toBeGreaterThan(PPR_EDGE_WEIGHTS.coOccurs);
  });

  test("Wave 28 constants live outside PPR_EDGE_WEIGHTS", () => {
    expect(Object.keys(PPR_EDGE_WEIGHTS)).toEqual([
      "typedRelation",
      "derivation",
      "synonym",
      "coOccurs",
      "entityMention",
    ]);
    expect(Object.keys(WAVE28_PPR_EDGE_WEIGHTS)).toEqual([
      "semanticGainBase",
      "relationGroundedLink",
      "endpointAlignmentLink",
      "untrustedBridgeCap",
    ]);
    expect(PPR_EDGE_WEIGHTS).not.toHaveProperty("semanticGainBase");
  });

  test("typed relation still outranks derivation, synonymy and co-occurrence", () => {
    expect(relationEdgeWeight("FOUNDED", 1)).toBeGreaterThan(derivationEdgeWeight("strict"));
    expect(derivationEdgeWeight("strict")).toBeGreaterThan(synonymEdgeWeight(0.9));
    expect(synonymEdgeWeight(0.9)).toBeGreaterThan(relationEdgeWeight("co_occurs", 50));
  });
});

describe("Wave 28 constants", () => {
  test("express the semantic-gain ceiling relative to the typed relation cap", () => {
    expect(MAX_TYPED_RELATION_WEIGHT).toBeCloseTo(4.32, 10);
    expect(MAX_TYPED_RELATION_WEIGHT).toBeCloseTo(PPR_EDGE_WEIGHTS.typedRelation * 1.8, 10);
    // Same value the Wave 27 relation helper saturates at.
    expect(relationEdgeWeight("FOUNDED", 1e9)).toBeCloseTo(MAX_TYPED_RELATION_WEIGHT, 10);

    expect(SEMANTIC_GAIN_WEIGHT_CAP).toBeCloseTo(6.48, 10);
    expect(SEMANTIC_GAIN_WEIGHT_CAP).toBeCloseTo(MAX_TYPED_RELATION_WEIGHT * 1.5, 10);
  });

  test("document the Wave 28 bases and the I11 bridge cap", () => {
    expect(WAVE28_PPR_EDGE_WEIGHTS.semanticGainBase).toBe(1.8);
    expect(WAVE28_PPR_EDGE_WEIGHTS.relationGroundedLink).toBe(2.1);
    expect(WAVE28_PPR_EDGE_WEIGHTS.endpointAlignmentLink).toBe(1.2);
    expect(WAVE28_PPR_EDGE_WEIGHTS.untrustedBridgeCap).toBe(0.1);
  });
});

describe("semanticGainEdgeWeight", () => {
  test("orders Novel > Significant > Minor > Redundant", () => {
    const novel = semanticGainEdgeWeight(GAIN.novel);
    const significant = semanticGainEdgeWeight(GAIN.significant);
    const minor = semanticGainEdgeWeight(GAIN.minor);
    const redundant = semanticGainEdgeWeight(GAIN.redundant);

    expect(novel).toBeGreaterThan(significant);
    expect(significant).toBeGreaterThan(minor);
    expect(minor).toBeGreaterThan(redundant);
    expect(novel).toBeCloseTo(1.8, 10);
    expect(significant).toBeCloseTo(1.08, 10);
    expect(minor).toBeCloseTo(0.45, 10);
    expect(redundant).toBeCloseTo(0.09, 10);
  });

  test("lifts novel/significant neighbours well above the co-occurrence band", () => {
    expect(semanticGainEdgeWeight(GAIN.novel)).toBeGreaterThan(PPR_EDGE_WEIGHTS.coOccurs);
    expect(semanticGainEdgeWeight(GAIN.significant)).toBeGreaterThan(PPR_EDGE_WEIGHTS.coOccurs);
    // Redundant neighbours are priced as near-worthless, like a weak synonym.
    expect(semanticGainEdgeWeight(GAIN.redundant)).toBeLessThan(
      relationEdgeWeight("co_occurs", 1),
    );
  });

  test("keeps a typed relation edge as the primary signal", () => {
    expect(relationEdgeWeight("FOUNDED", 1)).toBeGreaterThan(
      semanticGainEdgeWeight(GAIN.novel),
    );
    // Even the strongest typed relation still loses to a 1.5x gain ceiling.
    expect(MAX_TYPED_RELATION_WEIGHT).toBeLessThan(SEMANTIC_GAIN_WEIGHT_CAP);
  });

  test("is monotone in gain and never exceeds the hard 1.5x cap", () => {
    let previous = -1;
    for (const gain of [0, 0.05, 0.25, 0.5, 0.6, 0.8, 1, 5, 1_000]) {
      const weight = semanticGainEdgeWeight(gain);
      expect(weight).toBeGreaterThanOrEqual(previous);
      expect(weight).toBeLessThanOrEqual(SEMANTIC_GAIN_WEIGHT_CAP);
      expect(weight).toBeLessThanOrEqual(1.5 * MAX_TYPED_RELATION_WEIGHT);
      previous = weight;
    }
    // Above-unit gains clamp to the same weight as a fully novel neighbour.
    expect(semanticGainEdgeWeight(5)).toBe(semanticGainEdgeWeight(1));
    expect(semanticGainEdgeWeight(1_000)).toBe(semanticGainEdgeWeight(1));
  });

  test("clamps negative and non-finite gains to zero", () => {
    expect(semanticGainEdgeWeight(0)).toBe(0);
    expect(semanticGainEdgeWeight(-1)).toBe(0);
    expect(semanticGainEdgeWeight(-0.25)).toBe(0);
    expect(semanticGainEdgeWeight(Number.NaN)).toBe(0);
    expect(semanticGainEdgeWeight(Number.POSITIVE_INFINITY)).toBe(0);
    expect(semanticGainEdgeWeight(Number.NEGATIVE_INFINITY)).toBe(0);
  });
});

describe("evidenceLinkEdgeWeight", () => {
  test("relation-grounded links outrank endpoint alignment and co-occurrence", () => {
    const grounded = evidenceLinkEdgeWeight("relation_grounded");
    const alignment = evidenceLinkEdgeWeight("endpoint_alignment");
    const coOccurs = relationEdgeWeight("co_occurs", 50);

    expect(grounded).toBeCloseTo(2.1, 10);
    expect(alignment).toBeCloseTo(1.2, 10);
    expect(grounded).toBeGreaterThan(alignment);
    expect(alignment).toBeGreaterThan(coOccurs);
  });

  test("stays below a direct typed relation at full confidence", () => {
    expect(evidenceLinkEdgeWeight("relation_grounded", 1)).toBeLessThan(
      relationEdgeWeight("FOUNDED", 1),
    );
  });

  test("scales by 0.5 + 0.5 * confidence", () => {
    expect(evidenceLinkEdgeWeight("relation_grounded", 1)).toBeCloseTo(2.1, 10);
    expect(evidenceLinkEdgeWeight("relation_grounded", 0.5)).toBeCloseTo(2.1 * 0.75, 10);
    expect(evidenceLinkEdgeWeight("relation_grounded", 0)).toBeCloseTo(2.1 * 0.5, 10);
    expect(evidenceLinkEdgeWeight("endpoint_alignment", 1)).toBeCloseTo(1.2, 10);
    expect(evidenceLinkEdgeWeight("endpoint_alignment", 0.5)).toBeCloseTo(1.2 * 0.75, 10);
    expect(evidenceLinkEdgeWeight("endpoint_alignment", 0)).toBeCloseTo(1.2 * 0.5, 10);
  });

  test("defaults confidence to 1 and clamps out-of-range values", () => {
    expect(evidenceLinkEdgeWeight("relation_grounded")).toBeCloseTo(
      evidenceLinkEdgeWeight("relation_grounded", 1),
      10,
    );
    expect(evidenceLinkEdgeWeight("relation_grounded", 4)).toBeCloseTo(2.1, 10);
    expect(evidenceLinkEdgeWeight("relation_grounded", -2)).toBeCloseTo(2.1 * 0.5, 10);
    expect(evidenceLinkEdgeWeight("relation_grounded", Number.NaN)).toBeCloseTo(
      2.1 * 0.75,
      10,
    );
    expect(evidenceLinkEdgeWeight("relation_grounded", Number.POSITIVE_INFINITY)).toBeCloseTo(
      2.1 * 0.75,
      10,
    );
  });

  test("is monotone non-decreasing in confidence", () => {
    let previous = -1;
    for (const confidence of [0, 0.1, 0.25, 0.5, 0.75, 1]) {
      const weight = evidenceLinkEdgeWeight("relation_grounded", confidence);
      expect(weight).toBeGreaterThanOrEqual(previous);
      previous = weight;
    }
  });
});

describe("I11 poisoning cap for untrusted_external endpoints", () => {
  test("caps semantic gain to 0.1x", () => {
    const verified = semanticGainEdgeWeight(GAIN.novel, "verified_internal");
    const untrusted = semanticGainEdgeWeight(GAIN.novel, "untrusted_external");

    expect(untrusted).toBeCloseTo(0.1 * verified, 10);
    // A maximal-gain external neighbour lands below the co-occurrence band and
    // below any trusted internal neighbour, even a merely `Minor` one.
    expect(untrusted).toBeLessThan(PPR_EDGE_WEIGHTS.coOccurs);
    expect(untrusted).toBeLessThan(semanticGainEdgeWeight(GAIN.minor));

    // Every non-untrusted integrity level keeps the nominal weight.
    for (const integrity of ["trusted_human", "verified_internal", "agent_derived"] as const) {
      expect(semanticGainEdgeWeight(GAIN.novel, integrity)).toBeCloseTo(
        semanticGainEdgeWeight(GAIN.novel),
        10,
      );
    }
    // Omitted integrity is trusted-by-default for weighting purposes.
    expect(semanticGainEdgeWeight(GAIN.novel)).toBeCloseTo(verified, 10);
  });

  test("caps evidence links to 0.1x", () => {
    for (const kind of ["relation_grounded", "endpoint_alignment"] as const) {
      expect(evidenceLinkEdgeWeight(kind, 1, "untrusted_external")).toBeCloseTo(
        0.1 * evidenceLinkEdgeWeight(kind, 1, "verified_internal"),
        10,
      );
      expect(evidenceLinkEdgeWeight(kind, 1, "untrusted_external")).toBeLessThan(
        relationEdgeWeight("co_occurs", 1),
      );
      expect(evidenceLinkEdgeWeight(kind, 1, "trusted_human")).toBeCloseTo(
        evidenceLinkEdgeWeight(kind, 1),
        10,
      );
    }
  });
});

describe("deterministic PPR behaviour", () => {
  test("a Novel semantic-gain neighbour outranks a Redundant one", () => {
    const edges: PprGraphEdge[] = [
      { source: "seed", target: "novel", weight: semanticGainEdgeWeight(GAIN.novel) },
      { source: "seed", target: "redundant", weight: semanticGainEdgeWeight(GAIN.redundant) },
    ];

    const first = personalizedPageRank(NODES, edges, new Map([["seed", 1]]));
    const second = personalizedPageRank(NODES, edges, new Map([["seed", 1]]));

    const novel = first.scores.get("novel") ?? 0;
    const redundant = first.scores.get("redundant") ?? 0;
    expect(novel).toBeGreaterThan(redundant);
    expect(novel / redundant).toBeCloseTo(
      semanticGainEdgeWeight(GAIN.novel) / semanticGainEdgeWeight(GAIN.redundant),
      6,
    );
    // Deterministic: identical ranking and scores across runs.
    expect([...first.scores.entries()]).toEqual([...second.scores.entries()]);
    expect(first.iterations).toBe(second.iterations);
  });

  test("an untrusted_external bridge cannot hijack top rank", () => {
    const untouched: PprGraphEdge[] = [
      { source: "seed", target: "novel", weight: semanticGainEdgeWeight(GAIN.minor) },
      { source: "seed", target: "bridge", weight: semanticGainEdgeWeight(GAIN.novel) },
    ];
    // Without the I11 cap the maximal-gain bridge wins the ranking outright.
    expect(rank(untouched)).toEqual(["seed", "bridge", "novel", "redundant"]);

    const capped: PprGraphEdge[] = [
      { source: "seed", target: "novel", weight: semanticGainEdgeWeight(GAIN.minor) },
      {
        source: "seed",
        target: "bridge",
        weight: semanticGainEdgeWeight(GAIN.novel, "untrusted_external"),
      },
    ];
    const result = personalizedPageRank(NODES, capped, new Map([["seed", 1]]));

    expect([...result.scores.keys()]).toEqual(["seed", "novel", "bridge", "redundant"]);
    expect(result.scores.get("novel") ?? 0).toBeGreaterThan(result.scores.get("bridge") ?? 0);
    expect(result.scores.get("bridge") ?? 0).toBeLessThan(
      result.scores.get("seed") ?? 0,
    );
  });

  test("an untrusted evidence link never outranks a grounded verified one", () => {
    const edges: PprGraphEdge[] = [
      {
        source: "seed",
        target: "novel",
        weight: evidenceLinkEdgeWeight("relation_grounded", 1, "verified_internal"),
      },
      {
        source: "seed",
        target: "bridge",
        weight: evidenceLinkEdgeWeight("relation_grounded", 1, "untrusted_external"),
      },
    ];
    const result = personalizedPageRank(NODES, edges, new Map([["seed", 1]]));

    expect([...result.scores.keys()]).toEqual(["seed", "novel", "bridge", "redundant"]);
    expect((result.scores.get("novel") ?? 0) / (result.scores.get("bridge") ?? 1)).toBeCloseTo(
      10,
      3,
    );
  });
});
