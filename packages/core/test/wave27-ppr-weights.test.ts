/**
 * Wave 27-1I — HippoRAG-2 edge weighting and balanced phrase/passage seeding.
 *
 * The hierarchy under test is the one HippoRAG-2 argues for: curated/typed
 * relations beat derived structure, which beats embedding synonymy, which
 * beats plain co-occurrence. The seeding tests guard the second half of the
 * idea — a long tail of retrieved passages must not outvote a couple of
 * specific entity/fact seeds in the PPR reset distribution.
 */

import { describe, expect, test } from "bun:test";

import {
  computeBalancedPprSeeds,
  derivationEdgeWeight,
  isCoOccurrencePredicate,
  PPR_EDGE_WEIGHTS,
  relationEdgeWeight,
  synonymEdgeWeight,
} from "../src/ppr-weights.ts";

function sum(values: Iterable<number>): number {
  let total = 0;
  for (const value of values) total += value;
  return total;
}

function passageSeeds(count: number, weight = 1): Map<string, number> {
  const seeds = new Map<string, number>();
  for (let i = 0; i < count; i += 1) seeds.set(`passage:${i}`, weight);
  return seeds;
}

describe("PPR_EDGE_WEIGHTS", () => {
  test("encodes the documented strength hierarchy", () => {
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
});

describe("isCoOccurrencePredicate", () => {
  test("treats missing, empty and whitespace predicates as co-occurrence", () => {
    expect(isCoOccurrencePredicate(undefined)).toBe(true);
    expect(isCoOccurrencePredicate(null)).toBe(true);
    expect(isCoOccurrencePredicate("")).toBe(true);
    expect(isCoOccurrencePredicate("   ")).toBe(true);
    expect(isCoOccurrencePredicate("\t\n")).toBe(true);
  });

  test("recognises both co-occurrence spellings case-insensitively", () => {
    expect(isCoOccurrencePredicate("co_occurs")).toBe(true);
    expect(isCoOccurrencePredicate("cooccurs")).toBe(true);
    expect(isCoOccurrencePredicate("CO_OCCURS")).toBe(true);
    expect(isCoOccurrencePredicate(" CoOccurs ")).toBe(true);
  });

  test("leaves typed and curated predicates alone", () => {
    for (const predicate of ["FOUNDED", "CREATED_BY", "PART_OF", "works_at", "co_occur"]) {
      expect(isCoOccurrencePredicate(predicate)).toBe(false);
    }
  });
});

describe("relationEdgeWeight", () => {
  test("strict ordering: typed relation > derivation > synonymy > co-occurrence", () => {
    const typed = relationEdgeWeight("FOUNDED");
    const derived = derivationEdgeWeight("strict");
    const synonym = synonymEdgeWeight(0.9);
    const coOccurs = relationEdgeWeight("co_occurs");

    expect(typed).toBeGreaterThan(derived);
    expect(derived).toBeGreaterThan(synonym);
    expect(synonym).toBeGreaterThan(coOccurs);
  });

  test("a 50-mention co-occurrence pair still loses to a single typed relation", () => {
    const hotCoOccurs = relationEdgeWeight("co_occurs", 50);
    const typedOnce = relationEdgeWeight("FOUNDED", 1);

    expect(hotCoOccurs).toBeLessThan(typedOnce);
    // Co-occurrence is hard-capped: 0.6 * 1.6.
    expect(hotCoOccurs).toBeCloseTo(PPR_EDGE_WEIGHTS.coOccurs * 1.6, 10);
    expect(hotCoOccurs).toBeLessThan(1);
  });

  test("co-occurrence weights stay capped and non-decreasing across base weights", () => {
    let previous = 0;
    for (const base of [1, 2, 5, 10, 50, 500, 100_000]) {
      const weight = relationEdgeWeight("co_occurs", base);
      expect(weight).toBeGreaterThanOrEqual(previous);
      expect(weight).toBeLessThanOrEqual(PPR_EDGE_WEIGHTS.coOccurs * 1.6);
      previous = weight;
    }
    // Growth is real below the cap, then flat at the cap.
    expect(relationEdgeWeight("co_occurs", 10)).toBeGreaterThan(
      relationEdgeWeight("co_occurs", 1),
    );
    expect(relationEdgeWeight("co_occurs", 100_000)).toBe(
      relationEdgeWeight("co_occurs", 50),
    );
  });

  test("typed relation weights grow with evidence but cap out", () => {
    expect(relationEdgeWeight("FOUNDED")).toBeCloseTo(
      PPR_EDGE_WEIGHTS.typedRelation * (1 + 0.25 * Math.log1p(1)),
      10,
    );
    expect(relationEdgeWeight("FOUNDED", 50)).toBeGreaterThan(
      relationEdgeWeight("FOUNDED", 1),
    );
    expect(relationEdgeWeight("FOUNDED", 1_000_000)).toBeCloseTo(
      PPR_EDGE_WEIGHTS.typedRelation * 1.8,
      10,
    );
    expect(relationEdgeWeight("FOUNDED", 1e9)).toBeCloseTo(
      PPR_EDGE_WEIGHTS.typedRelation * 1.8,
      10,
    );
  });

  test("missing or invalid base weights fall back to 1", () => {
    const expected = relationEdgeWeight("FOUNDED", 1);
    expect(relationEdgeWeight("FOUNDED", undefined)).toBeCloseTo(expected, 10);
    expect(relationEdgeWeight("FOUNDED", null)).toBeCloseTo(expected, 10);
    expect(relationEdgeWeight("FOUNDED", Number.NaN)).toBeCloseTo(expected, 10);
    expect(relationEdgeWeight("FOUNDED", Number.POSITIVE_INFINITY)).toBeCloseTo(expected, 10);
    expect(relationEdgeWeight("FOUNDED", 0)).toBeCloseTo(expected, 10);
    expect(relationEdgeWeight("FOUNDED", -3)).toBeCloseTo(expected, 10);
  });

  test("missing predicates are treated as weak co-occurrence", () => {
    expect(relationEdgeWeight(undefined, 1)).toBeCloseTo(relationEdgeWeight("co_occurs", 1), 10);
    expect(relationEdgeWeight(null, 1)).toBeLessThan(relationEdgeWeight("PART_OF", 1));
    expect(relationEdgeWeight("", 1)).toBe(
      relationEdgeWeight("co_occurs", 1),
    );
  });
});

describe("synonymEdgeWeight", () => {
  test("scales cosine similarity into the synonym band", () => {
    expect(synonymEdgeWeight(0.85)).toBeCloseTo(1.275, 10);
    expect(synonymEdgeWeight(0.95)).toBeCloseTo(1.425, 10);
  });

  test("is clearly stronger than co-occurrence but below direct typed relations", () => {
    expect(synonymEdgeWeight(0.9)).toBeGreaterThan(relationEdgeWeight("co_occurs", 50));
    expect(synonymEdgeWeight(0.9)).toBeLessThan(relationEdgeWeight("FOUNDED", 1));
  });

  test("clamps low, negative and non-finite cosines to the floor", () => {
    const floor = PPR_EDGE_WEIGHTS.synonym * 0.5;
    expect(synonymEdgeWeight(0.2)).toBeCloseTo(floor, 10);
    expect(synonymEdgeWeight(0)).toBeCloseTo(floor, 10);
    expect(synonymEdgeWeight(-1)).toBeCloseTo(floor, 10);
    expect(synonymEdgeWeight(Number.NaN)).toBeCloseTo(floor, 10);
    expect(synonymEdgeWeight(Number.POSITIVE_INFINITY)).toBeCloseTo(floor, 10);
  });

  test("clamps above-unit cosines to the ceiling", () => {
    expect(synonymEdgeWeight(1.2)).toBeCloseTo(PPR_EDGE_WEIGHTS.synonym, 10);
    expect(synonymEdgeWeight(1)).toBeCloseTo(PPR_EDGE_WEIGHTS.synonym, 10);
  });
});

describe("derivationEdgeWeight", () => {
  test("strict derivations keep full derivation weight", () => {
    expect(derivationEdgeWeight("strict")).toBe(PPR_EDGE_WEIGHTS.derivation);
    expect(derivationEdgeWeight()).toBe(PPR_EDGE_WEIGHTS.derivation);
    expect(derivationEdgeWeight(null)).toBe(PPR_EDGE_WEIGHTS.derivation);
    expect(derivationEdgeWeight("unexpected")).toBe(PPR_EDGE_WEIGHTS.derivation);
  });

  test("weak derivations are discounted to 60%", () => {
    expect(derivationEdgeWeight("weak")).toBeCloseTo(PPR_EDGE_WEIGHTS.derivation * 0.6, 10);
    expect(derivationEdgeWeight("weak")).toBeLessThan(derivationEdgeWeight("strict"));
  });
});

describe("computeBalancedPprSeeds", () => {
  test("normalizes the mixed distribution to sum 1", () => {
    const seeds = computeBalancedPprSeeds({
      entitySeeds: new Map([
        ["artist:1", 1],
        ["style:abstract", 0.4],
      ]),
      tripleEntitySeeds: new Map([["artist:1", 0.5]]),
      passageSeeds: passageSeeds(10, 0.7),
    });

    expect(seeds.size).toBe(12);
    expect(sum(seeds.values())).toBeCloseTo(1, 10);
  });

  test("keeps 50 passages from drowning out 2 specific entity seeds", () => {
    const seeds = computeBalancedPprSeeds({
      entitySeeds: new Map([
        ["artist:colborn", 1],
        ["museum:moca", 1],
      ]),
      passageSeeds: passageSeeds(50, 1),
    });

    const phraseTotal = (seeds.get("artist:colborn") ?? 0) + (seeds.get("museum:moca") ?? 0);
    let passageTotal = 0;
    for (let i = 0; i < 50; i += 1) passageTotal += seeds.get(`passage:${i}`) ?? 0;

    expect(sum(seeds.values())).toBeCloseTo(1, 10);
    // Default balance factor 0.05: passages own 5% of the reset mass.
    expect(passageTotal).toBeCloseTo(0.05, 10);
    expect(phraseTotal).toBeCloseTo(0.95, 10);
    // Every entity seed outweighs every individual passage seed.
    for (let i = 0; i < 50; i += 1) {
      expect(seeds.get("artist:colborn") ?? 0).toBeGreaterThan(seeds.get(`passage:${i}`) ?? 0);
      expect(seeds.get("museum:moca") ?? 0).toBeGreaterThan(seeds.get(`passage:${i}`) ?? 0);
    }
  });

  test("boosts triple-linked entity seeds above plain entity-vector seeds", () => {
    const seeds = computeBalancedPprSeeds({
      entitySeeds: new Map([
        ["artist:plain", 1],
        ["artist:triple", 1],
      ]),
      tripleEntitySeeds: new Map([["artist:triple", 1]]),
      passageSeeds: new Map(),
    });

    const plain = seeds.get("artist:plain") ?? 0;
    const triple = seeds.get("artist:triple") ?? 0;
    expect(triple).toBeGreaterThan(plain);
    // 1.4x boost before normalization => 2.4 : 1.0.
    expect(triple / plain).toBeCloseTo(2.4, 10);
    expect(sum(seeds.values())).toBeCloseTo(1, 10);
  });

  test("respects an explicit tripleSeedBoost, including a neutral 1.0", () => {
    const neutral = computeBalancedPprSeeds({
      entitySeeds: new Map([
        ["artist:plain", 1],
        ["artist:triple", 1],
      ]),
      tripleEntitySeeds: new Map([["artist:triple", 1]]),
      tripleSeedBoost: 1,
      passageSeeds: new Map(),
    });
    // 1 (direct) + 1 (triple) = 2 versus 1: no boost beyond the direct seed.
    expect(neutral.get("artist:triple")).toBeCloseTo(2 / 3, 10);
    expect(neutral.get("artist:plain")).toBeCloseTo(1 / 3, 10);

    const doubled = computeBalancedPprSeeds({
      entitySeeds: new Map([["artist:triple", 1]]),
      tripleEntitySeeds: new Map([["artist:triple", 1]]),
      tripleSeedBoost: 2,
      passageSeeds: new Map(),
    });
    // 1 + 2*2 = 5, normalized to a single entry => 1.
    expect(doubled.get("artist:triple")).toBeCloseTo(1, 10);
  });

  test("an empty passage map degrades to the normalized phrase distribution", () => {
    const seeds = computeBalancedPprSeeds({
      entitySeeds: new Map([
        ["artist:1", 2],
        ["artist:2", 1],
      ]),
      passageSeeds: new Map(),
    });

    expect(seeds.size).toBe(2);
    expect(seeds.get("artist:1")).toBeCloseTo(2 / 3, 10);
    expect(seeds.get("artist:2")).toBeCloseTo(1 / 3, 10);
    expect(sum(seeds.values())).toBeCloseTo(1, 10);
  });

  test("an empty phrase map degrades to the normalized passage distribution", () => {
    const seeds = computeBalancedPprSeeds({
      entitySeeds: new Map(),
      passageSeeds: new Map([
        ["passage:a", 3],
        ["passage:b", 1],
      ]),
    });

    expect(seeds.size).toBe(2);
    expect(seeds.get("passage:a")).toBeCloseTo(0.75, 10);
    expect(seeds.get("passage:b")).toBeCloseTo(0.25, 10);
    expect(sum(seeds.values())).toBeCloseTo(1, 10);
  });

  test("returns an empty map when no positive seeds exist", () => {
    expect(
      computeBalancedPprSeeds({ entitySeeds: new Map(), passageSeeds: new Map() }).size,
    ).toBe(0);
    expect(
      computeBalancedPprSeeds({
        entitySeeds: new Map([
          ["artist:1", 0],
          ["artist:2", -1],
          ["artist:3", Number.NaN],
        ]),
        passageSeeds: new Map([["passage:a", 0]]),
      }).size,
    ).toBe(0);
  });

  test("ignores non-finite and non-positive entries while keeping valid ones", () => {
    const seeds = computeBalancedPprSeeds({
      entitySeeds: new Map([
        ["artist:good", 1],
        ["artist:zero", 0],
        ["artist:negative", -4],
        ["artist:nan", Number.NaN],
        ["artist:infinite", Number.POSITIVE_INFINITY],
      ]),
      passageSeeds: new Map([["passage:good", 1]]),
    });

    expect(seeds.size).toBe(2);
    expect(seeds.has("artist:zero")).toBe(false);
    expect(seeds.has("artist:negative")).toBe(false);
    expect(seeds.has("artist:nan")).toBe(false);
    expect(seeds.has("artist:infinite")).toBe(false);
    expect(seeds.get("artist:good")).toBeCloseTo(0.95, 10);
    expect(seeds.get("passage:good")).toBeCloseTo(0.05, 10);
  });

  test("clamps extreme passage weight factors to [0.01, 0.95]", () => {
    const tiny = computeBalancedPprSeeds({
      entitySeeds: new Map([["artist:1", 1]]),
      passageSeeds: new Map([["passage:a", 1]]),
      passageWeightFactor: 0,
    });
    expect(tiny.get("passage:a")).toBeCloseTo(0.01, 10);
    expect(tiny.get("artist:1")).toBeCloseTo(0.99, 10);

    const huge = computeBalancedPprSeeds({
      entitySeeds: new Map([["artist:1", 1]]),
      passageSeeds: new Map([["passage:a", 1]]),
      passageWeightFactor: 5,
    });
    expect(huge.get("passage:a")).toBeCloseTo(0.95, 10);
    expect(huge.get("artist:1")).toBeCloseTo(0.05, 10);

    const nonFinite = computeBalancedPprSeeds({
      entitySeeds: new Map([["artist:1", 1]]),
      passageSeeds: new Map([["passage:a", 1]]),
      passageWeightFactor: Number.NaN,
    });
    // Non-finite factors fall back to the 0.05 default.
    expect(nonFinite.get("passage:a")).toBeCloseTo(0.05, 10);
  });

  test("is deterministic across calls and preserves insertion order", () => {
    const build = () =>
      computeBalancedPprSeeds({
        entitySeeds: new Map([
          ["artist:b", 0.3],
          ["artist:a", 1],
        ]),
        tripleEntitySeeds: new Map([["artist:c", 0.6]]),
        passageSeeds: new Map([
          ["passage:z", 1],
          ["passage:y", 0.2],
        ]),
      });

    const first = build();
    const second = build();
    expect([...first.keys()]).toEqual([...second.keys()]);
    expect([...first.values()]).toEqual([...second.values()]);
    expect([...first.keys()]).toEqual([
      "artist:b",
      "artist:a",
      "artist:c",
      "passage:z",
      "passage:y",
    ]);
  });

  test("merges duplicate entity ids across curated and triple seeds before normalizing", () => {
    const seeds = computeBalancedPprSeeds({
      entitySeeds: new Map([["artist:1", 1]]),
      tripleEntitySeeds: new Map([["artist:1", 0.2 ** 0.5]]),
      passageSeeds: new Map(),
    });
    expect(seeds.size).toBe(1);
    expect(seeds.get("artist:1")).toBeCloseTo(1, 10);
  });
});
