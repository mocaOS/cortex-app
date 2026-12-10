/**
 * Wave 30 slice L — entity resolution ahead of the LLM.
 *
 * The tests pin three things:
 *
 *  - the Shannon-entropy gate actually blocks the garbage merges (`"v1"`,
 *    `"v2"`, `"A1"`, `"aaaaaa"`, `"111111"`) that make naive fuzzy matching
 *    poisonous on a knowledge graph;
 *  - MinHash/LSH is *deterministic* (identical signatures on repeat calls,
 *    across processes) and its exact Jaccard decider separates a plural/typo
 *    variant from a genuinely different entity;
 *  - the three blocking channels run in order: identity > exact name/alias >
 *    entropy-gated fuzzy + embeddings, with every unsettled pair escalated to
 *    `ambiguousPairs` rather than silently merged.
 */

import { describe, expect, test } from "bun:test";

import {
  DEFAULT_AMBIGUOUS_COSINE_FLOOR,
  LSH_BAND_COUNT,
  LSH_ROWS_PER_BAND,
  MINHASH_PERMUTATIONS,
  characterShingles,
  cosineSimilarity,
  entityNameFeatures,
  isFuzzyEligible,
  jaccardSimilarity,
  kindsCompatible,
  lshBands,
  minHashSignature,
  resolveEntityCandidates,
  shannonEntropy,
  type EntityCandidate,
} from "../src/entity-resolution.ts";

// ---------------------------------------------------------------------------
// 1. Shannon entropy + eligibility gate
// ---------------------------------------------------------------------------

describe("shannonEntropy", () => {
  test("is exact base-2 entropy over normalized characters", () => {
    expect(shannonEntropy("")).toBe(0);
    expect(shannonEntropy("aaaa")).toBe(0);
    expect(shannonEntropy("ab")).toBeCloseTo(1, 12);
    expect(shannonEntropy("abcd")).toBeCloseTo(2, 12);
    // -(0.75·log2 0.75 + 0.25·log2 0.25)
    expect(shannonEntropy("aaab")).toBeCloseTo(0.8112781244591328, 12);
  });

  test("normalizes first: case, punctuation and homoglyph digits", () => {
    expect(shannonEntropy("AAAAAAAA")).toBe(0);
    expect(shannonEntropy("A-A-A-A")).toBe(0);
    // "1" folds to "l", so six ones are six identical characters.
    expect(shannonEntropy("111111")).toBe(0);
    // "PostgreSQL!" and "postgresql" are the same distribution.
    expect(shannonEntropy("PostgreSQL!")).toBeCloseTo(shannonEntropy("postgresql"), 12);
  });
});

describe("isFuzzyEligible", () => {
  test("rejects short codes and low-variety strings", () => {
    for (const name of ["v1", "v2", "A1", "AA", "aaaaaa", "111111", "aaaaab", ""]) {
      expect(isFuzzyEligible(name)).toBe(false);
    }
  });

  test("accepts distinctive names and multi-token names", () => {
    expect(isFuzzyEligible("Museum of Crypto Art")).toBe(true);
    expect(isFuzzyEligible("PostgreSQL")).toBe(true);
    expect(isFuzzyEligible("Acme Corp")).toBe(true);
    // Long but single-variety strings still fail on entropy.
    expect(isFuzzyEligible("aaaaaaaaaaaa")).toBe(false);
    expect(isFuzzyEligible("abababababab")).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// 2. Deterministic MinHash + LSH
// ---------------------------------------------------------------------------

describe("characterShingles / entityNameFeatures", () => {
  test("3-character shingles over normalized compacted text", () => {
    const shingles = characterShingles("Museum of Crypto Art");
    expect(shingles.length).toBe(15);
    expect(shingles).toContain("mus");
    expect(shingles).toContain("art");
    expect(new Set(shingles).size).toBe(shingles.length);
    expect(characterShingles("")).toEqual([]);
    expect(characterShingles("ab")).toEqual(["ab"]);
  });

  test("word tokens are added only for multi-word names", () => {
    expect(entityNameFeatures("PostgreSQL").some((f) => f.startsWith("w:"))).toBe(false);
    const features = entityNameFeatures("Museum of Crypto Art");
    expect(features).toContain("w:museum");
    expect(features).toContain("w:crypto");
    // Short function words are already covered by their character shingles.
    expect(features).not.toContain("w:of");
  });
});

describe("minHashSignature / lshBands", () => {
  test("signature is 32 unsigned 32-bit values and repeats exactly", () => {
    const first = minHashSignature("Museum of Crypto Art");
    const second = minHashSignature("Museum of Crypto Art");
    expect(first.length).toBe(MINHASH_PERMUTATIONS);
    expect(second).toEqual(first);
    for (const value of first) {
      expect(Number.isInteger(value)).toBe(true);
      expect(value).toBeGreaterThanOrEqual(0);
      expect(value).toBeLessThanOrEqual(0xffffffff);
    }
  });

  test("signature is constant across processes (pinned prefix)", () => {
    // A literal pin: any change to the hash family is a deliberate change.
    expect(minHashSignature("Museum of Crypto Art").slice(0, 4)).toEqual(
      PINNED_SIGNATURE_PREFIX.slice(0, 4),
    );
  });

  test("lshBands returns 4 band keys of 8 hashes, deterministically", () => {
    const signature = minHashSignature("Museum of Crypto Arts");
    const bands = lshBands(signature);
    expect(bands.length).toBe(LSH_BAND_COUNT);
    expect(LSH_ROWS_PER_BAND).toBe(8);
    expect(bands).toEqual(lshBands(signature));
    expect(bands[0]?.startsWith("b0:")).toBe(true);
    expect(bands[3]?.startsWith("b3:")).toBe(true);
    expect(() => lshBands([1, 2, 3])).toThrow();
  });
});

describe("jaccardSimilarity", () => {
  test("catches plural/typo variants at Jaccard >= 0.9", () => {
    const similarity = jaccardSimilarity("Museum of Crypto Arts", "Museum of Crypto Art");
    expect(similarity).toBeGreaterThanOrEqual(0.9);
    expect(similarity).toBeCloseTo(0.944444, 5);
    // The LSH bands agree as well, which is what makes blocking cheap.
    const bandsA = lshBands(minHashSignature("Museum of Crypto Arts"));
    const bandsB = lshBands(minHashSignature("Museum of Crypto Art"));
    expect(bandsA.filter((band) => bandsB.includes(band)).length).toBeGreaterThanOrEqual(1);
  });

  test("keeps genuinely different entities apart", () => {
    expect(jaccardSimilarity("Project Alpha", "Project Beta")).toBeLessThan(0.65);
    expect(jaccardSimilarity("Project Alpha", "Project Beta")).toBeLessThan(0.5);
  });

  test("reordered words stay similar through token features", () => {
    expect(jaccardSimilarity("Acme Holdings Group", "Group Holdings Acme")).toBeGreaterThan(0.3);
  });
});

describe("cosineSimilarity", () => {
  test("is bounded, dimension-safe and zero-safe", () => {
    expect(cosineSimilarity([1, 0], [1, 0])).toBeCloseTo(1, 12);
    expect(cosineSimilarity([1, 0], [0, 1])).toBeCloseTo(0, 12);
    expect(cosineSimilarity([1, 0], [1, 0, 0])).toBe(0);
    expect(cosineSimilarity([0, 0], [1, 0])).toBe(0);
    expect(cosineSimilarity([1, 0], [-1, 0])).toBeCloseTo(-1, 12);
  });

  test("never returns NaN for non-finite or empty vectors", () => {
    expect(cosineSimilarity([], [])).toBe(0);
    expect(cosineSimilarity([Number.NaN, 0], [1, 0])).toBe(0);
    expect(cosineSimilarity([1, 0], [Number.NaN, 0])).toBe(0);
    expect(cosineSimilarity([Number.POSITIVE_INFINITY, 0], [1, 0])).toBe(0);
    expect(cosineSimilarity([1, 0], [Number.POSITIVE_INFINITY, 0])).toBe(0);
    for (const value of [
      cosineSimilarity([Number.NaN, 0], [1, 0]),
      cosineSimilarity([Number.NEGATIVE_INFINITY, 0], [1, 0]),
    ]) {
      expect(Number.isFinite(value)).toBe(true);
    }
  });
});

describe("kindsCompatible", () => {
  test("unknown kinds are claims, not absences", () => {
    expect(kindsCompatible("planet", "person")).toBe(false);
    expect(kindsCompatible("planet", "planet")).toBe(true);
    expect(kindsCompatible("organization", "planet")).toBe(false);
    expect(kindsCompatible("planet", undefined)).toBe(true);
    expect(kindsCompatible("", "planet")).toBe(true);
    // Generic placeholders carry no type claim.
    expect(kindsCompatible("entity", "planet")).toBe(true);
  });

  test("synonym groups stay compatible and different groups do not", () => {
    expect(kindsCompatible("organization", "company")).toBe(true);
    expect(kindsCompatible("organization", "person")).toBe(false);
    expect(kindsCompatible("museums", "museum")).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// 3. Three-way blocking
// ---------------------------------------------------------------------------

describe("resolveEntityCandidates — identity property channel", () => {
  test("merges Acme and Acme Corp on a normalized domain", () => {
    const existing: EntityCandidate[] = [
      {
        id: "acme-corp",
        name: "Acme Corp",
        kind: "organization",
        identityProperties: { domain: "ACME.example" },
      },
    ];
    const incoming: EntityCandidate[] = [
      {
        id: "acme",
        name: "Acme",
        kind: "company",
        identityProperties: { domain: "https://www.acme.example/" },
      },
    ];

    const result = resolveEntityCandidates(incoming, existing);
    expect(result.exactMatches).toHaveLength(1);
    const match = result.exactMatches[0];
    expect(match?.incomingId).toBe("acme");
    expect(match?.existingId).toBe("acme-corp");
    expect(match?.channel).toBe("identity_property");
    expect(match?.identityKey).toBe("domain");
    expect(result.lshAutoMerges).toEqual([]);
    expect(result.ambiguousPairs).toEqual([]);
    expect(result.novelEntities).toEqual([]);
    expect(result.stats.identityComparisons).toBe(1);
  });

  test("incompatible kinds escalate instead of merging on identity", () => {
    const existing: EntityCandidate[] = [
      { id: "acme-org", name: "Acme Corp", kind: "organization", identityProperties: { domain: "acme.example" } },
    ];
    const incoming: EntityCandidate[] = [
      { id: "acme-person", name: "Acme", kind: "person", identityProperties: { domain: "acme.example" } },
    ];

    const result = resolveEntityCandidates(incoming, existing);
    expect(result.exactMatches).toEqual([]);
    expect(result.ambiguousPairs).toHaveLength(1);
    expect(result.ambiguousPairs[0]?.reasons).toContain("kind_incompatible");
  });

  test("identity extras share one ambiguous budget across compatible and incompatible hits", () => {
    const existing: EntityCandidate[] = [
      { id: "acme-org-0", name: "Acme 0", kind: "organization", identityProperties: { domain: "acme.example" } },
      { id: "acme-org-1", name: "Acme 1", kind: "organization", identityProperties: { domain: "acme.example" } },
      { id: "acme-person-0", name: "Acme Person 0", kind: "person", identityProperties: { domain: "acme.example" } },
      { id: "acme-person-1", name: "Acme Person 1", kind: "person", identityProperties: { domain: "acme.example" } },
    ];
    const incoming: EntityCandidate[] = [
      { id: "acme", name: "Acme", kind: "organization", identityProperties: { domain: "ACME.example" } },
    ];

    // Default cap 3 over the five hits: one exact winner + three extras total.
    const result = resolveEntityCandidates(incoming, existing);
    expect(result.exactMatches).toHaveLength(1);
    expect(result.exactMatches[0]?.existingId).toBe("acme-org-0");
    expect(result.ambiguousPairs.map((pair) => pair.existingId)).toEqual([
      "acme-org-1",
      "acme-person-0",
      "acme-person-1",
    ]);
    expect(result.ambiguousPairs[0]?.reasons).toEqual(["ambiguous_identity_property"]);
    expect(result.ambiguousPairs[1]?.reasons).toContain("kind_incompatible");

    const tight = resolveEntityCandidates(incoming, existing, { maxAmbiguousPerIncoming: 2 });
    expect(tight.exactMatches).toHaveLength(1);
    expect(tight.ambiguousPairs.map((pair) => pair.existingId)).toEqual([
      "acme-org-1",
      "acme-person-0",
    ]);

    const none = resolveEntityCandidates(incoming, existing, { maxAmbiguousPerIncoming: -1 });
    expect(none.exactMatches).toHaveLength(1);
    expect(none.ambiguousPairs).toEqual([]);

    const nan = resolveEntityCandidates(incoming, existing, {
      maxAmbiguousPerIncoming: Number.NaN,
    });
    expect(nan.ambiguousPairs).toHaveLength(3);
  });
});

describe("resolveEntityCandidates — exact name / alias channel", () => {
  test("matches a normalized name regardless of case and punctuation", () => {
    const existing: EntityCandidate[] = [{ id: "acme-corp", name: "Acme Corp", kind: "organization" }];
    const incoming: EntityCandidate[] = [{ id: "acme", name: "ACME CORP.", kind: "company" }];

    const result = resolveEntityCandidates(incoming, existing);
    expect(result.exactMatches).toHaveLength(1);
    expect(result.exactMatches[0]?.channel).toBe("exact_name");
    expect(result.exactMatches[0]?.matchedValue).toBe("acme corp");
    expect(result.novelEntities).toEqual([]);
  });

  test("matches an alias, including a punctuation-only difference", () => {
    const existing: EntityCandidate[] = [
      { id: "pg", name: "PostgreSQL", aliases: ["Postgres", "PG-15"], kind: "software" },
    ];
    const incoming: EntityCandidate[] = [{ id: "incoming-pg", name: "PG 15" }];

    const result = resolveEntityCandidates(incoming, existing);
    expect(result.exactMatches).toHaveLength(1);
    expect(result.exactMatches[0]?.existingId).toBe("pg");
    // `normalizeValueText` folds the homoglyph digit `1` → `l`, so the matched
    // key is `pg ls` for both `"PG 15"` and the `"PG-15"` alias.
    expect(result.exactMatches[0]?.matchedValue).toBe("pg ls");
  });

  test("ambiguous multi-kind exact collision escalates to ambiguousPairs", () => {
    const existing: EntityCandidate[] = [
      { id: "mercury-place", name: "Mercury", kind: "place" },
      { id: "mercury-person", name: "Mercury", kind: "person" },
    ];
    const incoming: EntityCandidate[] = [{ id: "mercury-in", name: "Mercury", kind: "person" }];

    const result = resolveEntityCandidates(incoming, existing);
    expect(result.exactMatches).toEqual([]);
    expect(result.lshAutoMerges).toEqual([]);
    expect(result.ambiguousPairs).toHaveLength(2);
    const flagged = result.ambiguousPairs.find((pair) => pair.existingId === "mercury-place");
    expect(flagged?.reasons).toContain("ambiguous_exact_name");
    expect(flagged?.reasons).toContain("kind_incompatible");
    // The compatible one is *also* escalated: no silent pick.
    expect(result.ambiguousPairs.find((pair) => pair.existingId === "mercury-person")?.reasons).toEqual([
      "ambiguous_exact_name",
    ]);
  });

  test("unknown kinds escalate instead of merging: Mercury planet vs person", () => {
    // Neither "planet" nor "person" crosses here as a synonym; an unrecognized
    // kind is a claim, so the pair must never be treated as compatible.
    expect(kindsCompatible("planet", "person")).toBe(false);

    const existing: EntityCandidate[] = [
      { id: "mercury-planet", name: "Mercury", kind: "planet" },
    ];
    const incoming: EntityCandidate[] = [{ id: "mercury-person", name: "Mercury", kind: "person" }];

    const result = resolveEntityCandidates(incoming, existing);
    expect(result.exactMatches).toEqual([]);
    expect(result.lshAutoMerges).toEqual([]);
    expect(result.ambiguousPairs).toHaveLength(1);
    expect(result.ambiguousPairs[0]?.existingId).toBe("mercury-planet");
    expect(result.ambiguousPairs[0]?.reasons).toContain("kind_incompatible");
    expect(result.novelEntities).toEqual([]);
  });
});

describe("resolveEntityCandidates — entropy-gated fuzzy channel", () => {
  test("auto-merges a plural variant above Jaccard 0.9", () => {
    const existing: EntityCandidate[] = [
      { id: "moca", name: "Museum of Crypto Art", kind: "organization" },
    ];
    const incoming: EntityCandidate[] = [
      { id: "moca-plural", name: "Museum of Crypto Arts", kind: "museum" },
    ];

    const result = resolveEntityCandidates(incoming, existing);
    expect(result.exactMatches).toEqual([]);
    expect(result.lshAutoMerges).toHaveLength(1);
    const merge = result.lshAutoMerges[0];
    expect(merge?.existingId).toBe("moca");
    expect(merge?.jaccard).toBeGreaterThanOrEqual(0.9);
    expect(merge?.sharedBands).toBeGreaterThanOrEqual(1);
    expect(result.novelEntities).toEqual([]);
    expect(result.stats.fuzzyEligibleExisting).toBe(1);
    expect(result.stats.jaccardComparisons).toBe(1);
  });

  test("does not collide Project Alpha with Project Beta", () => {
    const existing: EntityCandidate[] = [{ id: "alpha", name: "Project Alpha", kind: "project" }];
    const incoming: EntityCandidate[] = [{ id: "beta", name: "Project Beta", kind: "project" }];

    const result = resolveEntityCandidates(incoming, existing);
    expect(result.exactMatches).toEqual([]);
    expect(result.lshAutoMerges).toEqual([]);
    expect(result.ambiguousPairs).toEqual([]);
    expect(result.novelEntities).toEqual(["beta"]);
  });

  test("entropy gate blocks near-identical garbage names", () => {
    const existing: EntityCandidate[] = [
      { id: "code-a", name: "111111", kind: "project" },
      { id: "code-b", name: "aaaaaa", kind: "project" },
      { id: "code-c", name: "v1", kind: "project" },
    ];
    const incoming: EntityCandidate[] = [
      { id: "code-a2", name: "111112", kind: "project" },
      { id: "code-b2", name: "aaaaab", kind: "project" },
      { id: "code-c2", name: "v2", kind: "project" },
    ];

    const result = resolveEntityCandidates(incoming, existing);
    expect(result.exactMatches).toEqual([]);
    expect(result.lshAutoMerges).toEqual([]);
    expect(result.ambiguousPairs).toEqual([]);
    expect(result.novelEntities.sort()).toEqual(["code-a2", "code-b2", "code-c2"]);
    expect(result.stats.fuzzyEligibleExisting).toBe(0);
    expect(result.stats.lshComparisons).toBe(0);
  });

  test("kind incompatibility escalates a fuzzy winner as kind_incompatible", () => {
    const existing: EntityCandidate[] = [
      { id: "moca-org", name: "Museum of Crypto Art", kind: "organization" },
    ];
    const incoming: EntityCandidate[] = [
      { id: "moca-person", name: "Museum of Crypto Arts", kind: "person" },
    ];

    const result = resolveEntityCandidates(incoming, existing);
    // 0.944 Jaccard would auto-merge same-type entities; different types never.
    expect(result.lshAutoMerges).toEqual([]);
    expect(result.ambiguousPairs).toHaveLength(1);
    expect(result.ambiguousPairs[0]?.existingId).toBe("moca-org");
    expect(result.ambiguousPairs[0]?.reasons).toContain("kind_incompatible");
    expect(result.ambiguousPairs[0]?.jaccard).toBeGreaterThanOrEqual(0.9);
    expect(result.novelEntities).toEqual([]);
  });

  test("kind incompatibility escalates a moderate-Jaccard pair", () => {
    const existing: EntityCandidate[] = [
      { id: "acme-labs", name: "Acme Research Laboratories", kind: "organization" },
    ];
    const incoming: EntityCandidate[] = [
      { id: "acme-lab-planet", name: "Acme Research Laboratory", kind: "planet" },
    ];

    const result = resolveEntityCandidates(incoming, existing);
    expect(result.lshAutoMerges).toEqual([]);
    expect(result.ambiguousPairs).toHaveLength(1);
    expect(result.ambiguousPairs[0]?.reasons).toContain("kind_incompatible");
    expect(result.ambiguousPairs[0]?.reasons).toContain("moderate_jaccard");
    expect(result.ambiguousPairs[0]?.jaccard).toBeLessThan(0.9);
  });

  test("one unambiguous winner still auto-merges", () => {
    const existing: EntityCandidate[] = [
      { id: "moca", name: "Museum of Crypto Art", kind: "organization" },
      { id: "unrelated", name: "National Gallery of Digital Sculpture", kind: "organization" },
    ];
    const incoming: EntityCandidate[] = [
      { id: "moca-plural", name: "Museum of Crypto Arts", kind: "organization" },
    ];

    const result = resolveEntityCandidates(incoming, existing);
    expect(result.lshAutoMerges).toHaveLength(1);
    expect(result.lshAutoMerges[0]?.existingId).toBe("moca");
    expect(result.ambiguousPairs).toEqual([]);
  });

  test("two winners above 0.9 escalate as multiple_lsh_winners", () => {
    const existing: EntityCandidate[] = [
      { id: "plural", name: "International Museum of Crypto Arts", kind: "organization" },
      { id: "typo", name: "International Museum of Crypto Arte", kind: "organization" },
    ];
    const incoming: EntityCandidate[] = [
      { id: "incoming", name: "International Museum of Crypto Art", kind: "organization" },
    ];

    const result = resolveEntityCandidates(incoming, existing);
    // Both score ≈ 0.969; input order must not pick the winner.
    expect(result.lshAutoMerges).toEqual([]);
    expect(result.ambiguousPairs).toHaveLength(2);
    for (const pair of result.ambiguousPairs) {
      expect(pair.reasons).toEqual(["multiple_lsh_winners"]);
      expect(pair.jaccard).toBeGreaterThanOrEqual(0.9);
    }
    expect(result.ambiguousPairs.map((pair) => pair.existingId)).toEqual(["plural", "typo"]);
    expect(result.novelEntities).toEqual([]);
  });
});

describe("resolveEntityCandidates — optional embedding channel", () => {
  test("catches MOCA ↔ Museum of Crypto Art as ambiguous, never auto", () => {
    const existing: EntityCandidate[] = [
      {
        id: "moca",
        name: "Museum of Crypto Art",
        kind: "organization",
        embedding: [0.95, 0.05, 0.02, 0],
      },
    ];
    const incoming: EntityCandidate[] = [
      { id: "moca-acronym", name: "MOCA", kind: "organization", embedding: [0.9, 0.1, 0, 0] },
    ];

    // "MOCA" is only 4 characters, so the entropy gate keeps it out of the
    // lexical channel; the embedding is the only signal that can see it.
    expect(isFuzzyEligible("MOCA")).toBe(false);

    const result = resolveEntityCandidates(incoming, existing);
    expect(result.exactMatches).toEqual([]);
    expect(result.lshAutoMerges).toEqual([]);
    expect(result.ambiguousPairs).toHaveLength(1);
    const pair = result.ambiguousPairs[0];
    expect(pair?.existingId).toBe("moca");
    expect(pair?.cosine).toBeGreaterThan(DEFAULT_AMBIGUOUS_COSINE_FLOOR);
    expect(pair?.reasons).toContain("embedding_similarity");
    expect(pair?.strongEmbedding).toBe(true);
    expect(result.novelEntities).toEqual([]);
  });

  test("cosine 0.80 (below the 0.88 strong threshold) is still escalated", () => {
    const existing: EntityCandidate[] = [
      { id: "moca", name: "Museum of Crypto Art", kind: "organization", embedding: [1, 0, 0, 0] },
    ];
    const incoming: EntityCandidate[] = [
      { id: "moca-acronym", name: "MOCA", kind: "organization", embedding: [0.8, 0.6, 0, 0] },
    ];

    const result = resolveEntityCandidates(incoming, existing);
    expect(result.lshAutoMerges).toEqual([]);
    expect(result.ambiguousPairs).toHaveLength(1);
    const pair = result.ambiguousPairs[0];
    expect(pair?.cosine).toBeCloseTo(0.8, 6);
    expect(pair?.reasons).toContain("embedding_similarity");
    // Between the floor (0.76) and the strong threshold (0.88): surfaced, but
    // not flagged as a strong semantic signal.
    expect(pair?.strongEmbedding).toBeUndefined();
    expect(result.novelEntities).toEqual([]);
  });

  test("a weak embedding signal stays novel", () => {
    const existing: EntityCandidate[] = [
      { id: "other", name: "Museum of Crypto Art", embedding: [0.9, 0.1, 0, 0] },
    ];
    const incoming: EntityCandidate[] = [
      { id: "noise", name: "MOCA", embedding: [0, 0.9, 0.1, 0] },
    ];

    const result = resolveEntityCandidates(incoming, existing, {
      embeddingCosineThreshold: 0.88,
      ambiguousCosineFloor: 0.76,
    });
    expect(result.ambiguousPairs).toEqual([]);
    expect(result.novelEntities).toEqual(["noise"]);
  });

  test("cosine 0.50 stays novel", () => {
    const existing: EntityCandidate[] = [
      { id: "moca", name: "Museum of Crypto Art", embedding: [1, 0, 0, 0] },
    ];
    const incoming: EntityCandidate[] = [
      { id: "moca-weak", name: "MOCA", embedding: [0.5, 0.8660254037844386, 0, 0] },
    ];

    const result = resolveEntityCandidates(incoming, existing);
    expect(result.ambiguousPairs).toEqual([]);
    expect(result.lshAutoMerges).toEqual([]);
    expect(result.novelEntities).toEqual(["moca-weak"]);
  });

  test("incompatible kinds escalate an embedding pair as kind_incompatible", () => {
    const existing: EntityCandidate[] = [
      { id: "moca-org", name: "Museum of Crypto Art", kind: "organization", embedding: [1, 0, 0, 0] },
    ];
    const incoming: EntityCandidate[] = [
      { id: "moca-person", name: "MOCA", kind: "person", embedding: [0.9, 0.1, 0, 0] },
    ];

    const result = resolveEntityCandidates(incoming, existing);
    expect(result.lshAutoMerges).toEqual([]);
    expect(result.ambiguousPairs).toHaveLength(1);
    expect(result.ambiguousPairs[0]?.reasons).toContain("kind_incompatible");
    expect(result.ambiguousPairs[0]?.reasons).toContain("embedding_similarity");
  });

  test("empty, mismatched and non-finite embeddings never invent a match", () => {
    const existing: EntityCandidate[] = [
      { id: "moca", name: "Museum of Crypto Art", embedding: [1, 0, 0, 0] },
    ];

    const emptyIncoming: EntityCandidate[] = [
      { id: "empty", name: "MOCA", embedding: [] },
    ];
    const empty = resolveEntityCandidates(emptyIncoming, existing);
    expect(empty.stats.embeddingComparisons).toBe(0);
    expect(empty.ambiguousPairs).toEqual([]);
    expect(empty.novelEntities).toEqual(["empty"]);

    const mismatchedIncoming: EntityCandidate[] = [
      { id: "mismatched", name: "MOCA", embedding: [1, 0] },
    ];
    const mismatched = resolveEntityCandidates(mismatchedIncoming, existing);
    expect(mismatched.stats.embeddingComparisons).toBe(1);
    expect(mismatched.ambiguousPairs).toEqual([]);
    expect(mismatched.novelEntities).toEqual(["mismatched"]);

    const nanIncoming: EntityCandidate[] = [
      { id: "nan", name: "MOCA", embedding: [Number.NaN, 0, 0, 0] },
    ];
    const nan = resolveEntityCandidates(nanIncoming, existing);
    expect(nan.ambiguousPairs).toEqual([]);
    expect(nan.novelEntities).toEqual(["nan"]);

    const infiniteIncoming: EntityCandidate[] = [
      { id: "infinite", name: "MOCA", embedding: [Number.POSITIVE_INFINITY, 0, 0, 0] },
    ];
    const infinite = resolveEntityCandidates(infiniteIncoming, existing);
    expect(infinite.ambiguousPairs).toEqual([]);
    expect(infinite.novelEntities).toEqual(["infinite"]);

    // Same protection on the stored side.
    const storedNonFinite: EntityCandidate[] = [
      { id: "weird", name: "Museum of Crypto Art", embedding: [Number.NaN, 0, 0, 0] },
    ];
    const weird = resolveEntityCandidates(
      [{ id: "incoming", name: "MOCA", embedding: [1, 0, 0, 0] }],
      storedNonFinite,
    );
    expect(weird.ambiguousPairs).toEqual([]);
    expect(weird.novelEntities).toEqual(["incoming"]);
  });
});

describe("resolveEntityCandidates — contract", () => {
  test("is deterministic across repeated runs", () => {
    const existing: EntityCandidate[] = [
      { id: "acme-corp", name: "Acme Corp", kind: "organization", identityProperties: { domain: "acme.example" } },
      { id: "moca", name: "Museum of Crypto Art", kind: "organization", embedding: [0.95, 0.05, 0.02, 0] },
      { id: "alpha", name: "Project Alpha", kind: "project" },
    ];
    const incoming: EntityCandidate[] = [
      { id: "acme", name: "Acme", kind: "company", identityProperties: { domain: "acme.example" } },
      { id: "moca-plural", name: "Museum of Crypto Arts", kind: "museum" },
      { id: "moca-acronym", name: "MOCA", kind: "organization", embedding: [0.9, 0.1, 0, 0] },
      { id: "beta", name: "Project Beta", kind: "project" },
    ];

    const first = resolveEntityCandidates(incoming, existing);
    const second = resolveEntityCandidates(incoming, existing);
    expect(second).toEqual(first);
    expect(first.exactMatches).toHaveLength(1);
    expect(first.lshAutoMerges).toHaveLength(1);
    expect(first.ambiguousPairs).toHaveLength(1);
    expect(first.novelEntities).toEqual(["beta"]);
    expect(first.stats.incomingCount).toBe(4);
    expect(first.stats.existingCount).toBe(3);
  });

  test("caps ambiguous pairs per incoming entity, best first", () => {
    const existing: EntityCandidate[] = [
      { id: "m0", name: "Museum of Crypto Art", kind: "organization", embedding: [1, 0, 0, 0] },
      { id: "m1", name: "Museum of Crypto Arts", kind: "organization", embedding: [0.98, 0.1, 0, 0] },
      { id: "m2", name: "Museums of Crypto Art", kind: "organization", embedding: [0.96, 0.2, 0, 0] },
      { id: "m3", name: "Museum of Digital Art", kind: "organization", embedding: [0.94, 0.3, 0, 0] },
    ];
    const incoming: EntityCandidate[] = [
      { id: "incoming", name: "MOCA", kind: "organization", embedding: [1, 0, 0, 0] },
    ];

    const result = resolveEntityCandidates(incoming, existing, { maxAmbiguousPerIncoming: 2 });
    expect(result.ambiguousPairs).toHaveLength(2);
    const scores = result.ambiguousPairs.map((pair) => pair.score);
    expect(scores[0]).toBeGreaterThanOrEqual(scores[1] ?? 0);
  });

  test("empty sides produce empty plans", () => {
    const result = resolveEntityCandidates([], []);
    expect(result.exactMatches).toEqual([]);
    expect(result.lshAutoMerges).toEqual([]);
    expect(result.ambiguousPairs).toEqual([]);
    expect(result.novelEntities).toEqual([]);
    expect(result.stats.incomingCount).toBe(0);
  });
});

describe("resolveEntityCandidates — output accounting with maxAmbiguousPerIncoming: 0", () => {
  test("single exact-name kind collision falls back to novel", () => {
    const existing: EntityCandidate[] = [
      { id: "mercury-planet", name: "Mercury", kind: "planet" },
    ];
    const incoming: EntityCandidate[] = [{ id: "mercury-person", name: "Mercury", kind: "person" }];

    // Default: the incompatible single hit is adjudicated.
    const open = resolveEntityCandidates(incoming, existing);
    expect(open.ambiguousPairs).toHaveLength(1);
    expect(open.novelEntities).toEqual([]);

    const result = resolveEntityCandidates(incoming, existing, { maxAmbiguousPerIncoming: 0 });
    expect(result.exactMatches).toEqual([]);
    expect(result.lshAutoMerges).toEqual([]);
    expect(result.ambiguousPairs).toEqual([]);
    // Never silently dropped: the entity lands in the novel bucket instead.
    expect(result.novelEntities).toEqual(["mercury-person"]);
  });

  test("multi-name collision falls back to novel", () => {
    const existing: EntityCandidate[] = [
      { id: "mercury-place", name: "Mercury", kind: "place" },
      { id: "mercury-person", name: "Mercury", kind: "person" },
    ];
    const incoming: EntityCandidate[] = [{ id: "mercury-in", name: "Mercury", kind: "person" }];

    const open = resolveEntityCandidates(incoming, existing);
    expect(open.ambiguousPairs).toHaveLength(2);
    expect(open.novelEntities).toEqual([]);

    const result = resolveEntityCandidates(incoming, existing, { maxAmbiguousPerIncoming: 0 });
    expect(result.exactMatches).toEqual([]);
    expect(result.lshAutoMerges).toEqual([]);
    expect(result.ambiguousPairs).toEqual([]);
    expect(result.novelEntities).toEqual(["mercury-in"]);
  });

  test("identity collision with no compatible winner falls back to novel", () => {
    const existing: EntityCandidate[] = [
      {
        id: "acme-org",
        name: "Acme Corp",
        kind: "organization",
        identityProperties: { domain: "acme.example" },
      },
    ];
    const incoming: EntityCandidate[] = [
      {
        id: "acme-person",
        name: "Acme",
        kind: "person",
        identityProperties: { domain: "acme.example" },
      },
    ];

    const open = resolveEntityCandidates(incoming, existing);
    expect(open.exactMatches).toEqual([]);
    expect(open.ambiguousPairs).toHaveLength(1);
    expect(open.novelEntities).toEqual([]);

    const result = resolveEntityCandidates(incoming, existing, { maxAmbiguousPerIncoming: 0 });
    expect(result.exactMatches).toEqual([]);
    expect(result.lshAutoMerges).toEqual([]);
    expect(result.ambiguousPairs).toEqual([]);
    expect(result.novelEntities).toEqual(["acme-person"]);
  });

  test("every incoming entity still lands in exactly one bucket", () => {
    const existing: EntityCandidate[] = [
      { id: "mercury-planet", name: "Mercury", kind: "planet" },
      { id: "moca", name: "Museum of Crypto Art", kind: "organization" },
      { id: "acme-org", name: "Acme Corp", kind: "organization", identityProperties: { domain: "acme.example" } },
    ];
    const incoming: EntityCandidate[] = [
      { id: "mercury-person", name: "Mercury", kind: "person" },
      { id: "moca-plural", name: "Museum of Crypto Arts", kind: "organization" },
      { id: "acme-person", name: "Acme", kind: "person", identityProperties: { domain: "acme.example" } },
      { id: "beta", name: "Project Beta", kind: "project" },
    ];

    const result = resolveEntityCandidates(incoming, existing, { maxAmbiguousPerIncoming: 0 });
    expect(result.ambiguousPairs).toEqual([]);
    const accounted = new Set<string>([
      ...result.exactMatches.map((match) => match.incomingId),
      ...result.lshAutoMerges.map((merge) => merge.incomingId),
      ...result.novelEntities,
    ]);
    expect(result.lshAutoMerges).toHaveLength(1);
    expect(accounted.size).toBe(incoming.length);
    expect(result.novelEntities.sort()).toEqual(["acme-person", "beta", "mercury-person"]);
  });
});

describe("resolveEntityCandidates — performance", () => {
  test("blocks 1,000 existing entities against 50 incoming in < 100 ms", () => {
    const syllables = ["ka", "lo", "mi", "nu", "pe", "ra", "si", "to", "vu", "ze"];
    // Base-10 positional encoding → 10,000 distinct 4-syllable words from 1,000
    // indices, so the fixture never degenerates into repeated names that would
    // turn blocking into a cross product.
    const word = (index: number): string =>
      [
        syllables[index % 10],
        syllables[Math.floor(index / 10) % 10],
        syllables[Math.floor(index / 100) % 10],
        syllables[Math.floor(index / 1000) % 10],
      ].join("");

    const existing: EntityCandidate[] = [];
    for (let index = 0; index < 1000; index += 1) {
      existing.push({
        id: `existing-${index}`,
        name: `${word(index)} Holdings`,
        kind: "organization",
        identityProperties: { slug: `holdings-${index}` },
      });
    }
    const incoming: EntityCandidate[] = [];
    for (let index = 0; index < 50; index += 1) {
      incoming.push({
        id: `incoming-${index}`,
        name: `${word(index * 17 + 5)} Consortium`,
        kind: "organization",
      });
    }

    const startedAt = performance.now();
    const result = resolveEntityCandidates(incoming, existing);
    const elapsedMs = performance.now() - startedAt;

    expect(elapsedMs).toBeLessThan(100);
    expect(result.stats.existingCount).toBe(1000);
    expect(result.stats.incomingCount).toBe(50);
    expect(result.stats.fuzzyEligibleExisting).toBe(1000);
    // Blocking keeps the framing honest: no full 50 × 1,000 cross product.
    expect(result.stats.jaccardComparisons).toBeLessThan(1000);
    expect(result.novelEntities).toHaveLength(50);
  });
});

// ---------------------------------------------------------------------------
// Pinned hash family (see the "constant across processes" test above)
// ---------------------------------------------------------------------------

const PINNED_SIGNATURE_PREFIX = [74358132, 279833267, 70139240, 176822926];
