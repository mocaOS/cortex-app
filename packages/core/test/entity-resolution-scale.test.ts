/**
 * Wave 41 slice J — entity-resolution scaling.
 *
 * Pins three things:
 *
 *  - equivalence: on a small corpus every exact merge, LSH auto-merge and
 *    ambiguous pair is unchanged from the three-channel contract, with zero
 *    false merges on hard non-duplicates;
 *  - the reusable `EntityBlockingIndex` (build once, query many, incremental
 *    `add`) is deterministic and drives `resolveEntityCandidates` /
 *    `resolveEntityCandidatesWithIndex` with one index build;
 *  - the sign-bit vector shortlist replaces the O(n²) Float32 cosine scan:
 *    6,000 entities with 64-d embeddings resolve in well under two seconds,
 *    cross-window duplicates are found with 100% precision, and two runs are
 *    byte-identical.
 */

import { describe, expect, test } from "bun:test";

import {
  DEFAULT_VECTOR_SHORTLIST_SIZE,
  EntityBlockingIndex,
  buildEntityBlockingIndex,
  isFuzzyEligible,
  resolveEntityCandidates,
  resolveEntityCandidatesWithIndex,
  type AmbiguousPair,
  type EntityCandidate,
  type ExactMatch,
  type LshAutoMerge,
} from "../src/entity-resolution.ts";

// ---------------------------------------------------------------------------
// 1. Exact equivalence on a small corpus
// ---------------------------------------------------------------------------

describe("entity resolution — exact equivalence on canonical corpus", () => {
  const existing: EntityCandidate[] = [
    {
      id: "acme-org",
      name: "Acme Holdings",
      kind: "organization",
      identityProperties: { domain: "ACME.example" },
    },
    // Cyrillic "В" folds to Latin "b" under normalizeValueText.
    { id: "beta-homoglyph", name: "Вeta Corp", kind: "organization" },
    {
      id: "moca",
      name: "Museum of Crypto Art",
      kind: "organization",
      embedding: [0.95, 0.05, 0.02, 0],
    },
    { id: "alpha-v1", name: "v1", kind: "project" },
    { id: "apple-inc", name: "Apple Inc.", kind: "organization" },
    { id: "mercury-place", name: "Mercury", kind: "place" },
    { id: "mercury-person", name: "Mercury", kind: "person" },
    { id: "orion-planet", name: "Orion", kind: "planet" },
    { id: "plural", name: "International Museum of Crypto Arts", kind: "organization" },
    { id: "typo", name: "International Museum of Crypto Arte", kind: "organization" },
  ];

  const incoming: EntityCandidate[] = [
    {
      id: "acme-domain",
      name: "Acme",
      kind: "company",
      identityProperties: { domain: "https://www.ACME.example/" },
    },
    { id: "beta-exact", name: "Beta Corp", kind: "organization" },
    {
      id: "moca-acronym",
      name: "MOCA",
      kind: "organization",
      embedding: [0.9, 0.1, 0, 0],
    },
    { id: "moca-plural", name: "Museum of Crypto Arts", kind: "museum" },
    { id: "alpha-v2", name: "v2", kind: "project" },
    { id: "apple-records", name: "Apple Records", kind: "organization" },
    { id: "mercury-person-in", name: "Mercury", kind: "person" },
    { id: "orion-person", name: "Orion", kind: "person" },
    { id: "international-in", name: "International Museum of Crypto Art", kind: "organization" },
  ];

  const result = resolveEntityCandidates(incoming, existing);

  test("exact matches pin identity, homoglyph and alias-equivalent decisions", () => {
    const byIncoming = new Map<string, ExactMatch>();
    for (const match of result.exactMatches) byIncoming.set(match.incomingId, match);

    expect([...byIncoming.keys()].sort()).toEqual(["acme-domain", "beta-exact"]);
    expect(byIncoming.get("acme-domain")).toMatchObject({
      existingId: "acme-org",
      channel: "identity_property",
      identityKey: "domain",
    });
    // Cross-script homoglyph "Вeta Corp" folds to "beta corp" and exact-matches.
    expect(byIncoming.get("beta-exact")).toMatchObject({
      existingId: "beta-homoglyph",
      channel: "exact_name",
      matchedValue: "beta corp",
    });
  });

  test("only the single unambiguous LSH winner auto-merges", () => {
    expect(result.lshAutoMerges).toHaveLength(1);
    const merge = result.lshAutoMerges[0] as LshAutoMerge;
    expect(merge.incomingId).toBe("moca-plural");
    expect(merge.existingId).toBe("moca");
    expect(merge.jaccard).toBeGreaterThanOrEqual(0.9);
  });

  test("ambiguous pairs escalate exact collisions, kind collisions and ties", () => {
    const pairs: AmbiguousPair[] = result.ambiguousPairs;
    const keyed = (incomingId: string, existingId: string) =>
      pairs.find(
        (pair) => pair.incomingId === incomingId && pair.existingId === existingId,
      );

    // Embedding-only duplicate: surfaced, never auto-merged.
    const moca = keyed("moca-acronym", "moca");
    expect(moca?.reasons).toEqual(["embedding_similarity"]);
    expect(moca?.strongEmbedding).toBe(true);
    expect(moca?.cosine).toBeGreaterThan(0.88);

    // Same normalized name on two existing entities (place + person): both
    // escalated, with kind_incompatible on the mismatched one only.
    const mercuryPlace = keyed("mercury-person-in", "mercury-place");
    const mercuryPerson = keyed("mercury-person-in", "mercury-person");
    expect(mercuryPlace?.reasons).toEqual(["ambiguous_exact_name", "kind_incompatible"]);
    expect(mercuryPerson?.reasons).toEqual(["ambiguous_exact_name"]);

    // Single exact-name kind collision (planet vs person) is escalated.
    const orion = keyed("orion-person", "orion-planet");
    expect(orion?.reasons).toEqual(["ambiguous_exact_name", "kind_incompatible"]);

    // Two fuzzy winners above 0.9 tie and both escalate.
    for (const existingId of ["plural", "typo"]) {
      const tie = keyed("international-in", existingId);
      expect(tie?.reasons).toEqual(["multiple_lsh_winners"]);
      expect(tie?.jaccard).toBeGreaterThanOrEqual(0.9);
    }

    expect(pairs).toHaveLength(6);
  });

  test("hard non-duplicates stay novel with zero false merges", () => {
    expect(result.novelEntities.sort()).toEqual(["alpha-v2", "apple-records"]);
    const mergedExisting = new Set([
      ...result.exactMatches.map((match) => match.existingId),
      ...result.lshAutoMerges.map((merge) => merge.existingId),
    ]);
    expect(mergedExisting.has("alpha-v1")).toBe(false);
    expect(mergedExisting.has("apple-inc")).toBe(false);

    // "v1"/"v2" never satisfy the entropy gate; Apple Inc. / Apple Records
    // stay distinct names with distinct embeddings.
    expect(isFuzzyEligible("v1")).toBe(false);
    expect(isFuzzyEligible("v2")).toBe(false);

    const accounted = new Set<string>([
      ...result.exactMatches.map((match) => match.incomingId),
      ...result.lshAutoMerges.map((merge) => merge.incomingId),
      ...result.ambiguousPairs.map((pair) => pair.incomingId),
      ...result.novelEntities,
    ]);
    expect(accounted.size).toBe(incoming.length);
    expect(result.stats.indexRebuilds).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// 2. Reusable blocking index + incremental add
// ---------------------------------------------------------------------------

describe("EntityBlockingIndex", () => {
  test("builds once, answers every channel, and supports incremental add", () => {
    const existing: EntityCandidate[] = [
      {
        id: "acme-org",
        name: "Acme Holdings",
        kind: "organization",
        identityProperties: { domain: "acme.example" },
      },
      {
        id: "moca",
        name: "Museum of Crypto Art",
        kind: "organization",
        embedding: [1, 0, 0, 0],
      },
    ];
    const index = buildEntityBlockingIndex(existing, { vectorShortlistSize: 8 });
    expect(index).toBeInstanceOf(EntityBlockingIndex);
    expect(index.size).toBe(2);
    expect(index.fuzzyEligibleExisting).toBe(2);

    // Adding an already-indexed id is a no-op.
    expect(index.add(existing[0] as EntityCandidate)).toBe(false);
    expect(index.size).toBe(2);

    const added: EntityCandidate = {
      id: "beta-org",
      name: "Beta Laboratories",
      kind: "organization",
      identityProperties: { domain: "beta.example" },
      aliases: ["Beta Labs"],
      embedding: [-1, -1, 0, 0],
    };
    expect(index.add(added)).toBe(true);
    expect(index.size).toBe(3);
    expect(index.has("beta-org")).toBe(true);

    expect(
      index.lookupIdentityHits({
        id: "probe",
        name: "Probe",
        identityProperties: { domain: "https://www.BETA.example/" },
      }),
    ).toEqual([{ existingId: "beta-org", key: "domain", value: "betaexample" }]);
    expect(
      index.lookupNameHits({ id: "probe", name: "BETA  LABS" }, "probe"),
    ).toEqual(new Map([["beta-org", ["beta labs"]]]));
    expect(
      index.lookupFuzzyCandidates("museum of crypto art", "probe").sharedBands.has("moca"),
    ).toBe(true);
    const shortlist = index.lookupEmbeddingShortlist([-1, -1, 0.2, 0], "probe");
    expect(shortlist[0]?.id).toBe("beta-org");
    expect(shortlist.length).toBeLessThanOrEqual(8);
  });

  test("resolveEntityCandidatesWithIndex reuses the index without rebuilding", () => {
    const existing: EntityCandidate[] = [
      {
        id: "acme-org",
        name: "Acme Holdings",
        kind: "organization",
        identityProperties: { domain: "acme.example" },
      },
    ];
    const index = buildEntityBlockingIndex(existing);
    const incoming: EntityCandidate[] = [
      {
        id: "acme",
        name: "Acme",
        kind: "company",
        identityProperties: { domain: "acme.example" },
      },
    ];

    const viaIndex = resolveEntityCandidatesWithIndex(incoming, index);
    const viaConvenience = resolveEntityCandidates(incoming, existing);
    expect(viaIndex.stats.indexRebuilds).toBe(0);
    expect(viaConvenience.stats.indexRebuilds).toBe(1);
    expect(viaIndex.exactMatches).toEqual(viaConvenience.exactMatches);
    expect(viaIndex.ambiguousPairs).toEqual(viaConvenience.ambiguousPairs);
    expect(viaIndex.novelEntities).toEqual(viaConvenience.novelEntities);

    // A newly accepted canonical entity enters the existing index and is found
    // by the next resolution batch with no rebuild.
    expect(index.add({ id: "beta-org", name: "Beta Holdings", kind: "organization" })).toBe(true);
    const next = resolveEntityCandidatesWithIndex(
      [{ id: "beta", name: "BETA HOLDINGS.", kind: "company" }],
      index,
    );
    expect(next.stats.indexRebuilds).toBe(0);
    expect(next.exactMatches[0]).toMatchObject({
      incomingId: "beta",
      existingId: "beta-org",
      channel: "exact_name",
    });
  });

  test("vector shortlist bounds cosine evaluations by K", () => {
    const existing: EntityCandidate[] = [];
    for (let index = 0; index < 80; index += 1) {
      const embedding = new Float32Array(64);
      embedding[index % 64] = 1;
      embedding[(index * 7 + 3) % 64] = 0.5;
      existing.push({
        id: `existing-${index}`,
        name: `Unique Laboratories ${index}`,
        kind: "organization",
        embedding,
      });
    }
    const query = new Float32Array(64);
    query.fill(0.25);

    const result = resolveEntityCandidates(
      [{ id: "incoming", name: "Completely Different Consortium", embedding: query }],
      existing,
      { vectorShortlistSize: 6 },
    );
    expect(result.stats.indexRebuilds).toBe(1);
    expect(result.stats.cosineEvaluations).toBeLessThanOrEqual(6);
    expect(result.stats.embeddingComparisons).toBe(result.stats.cosineEvaluations);

    const defaultLimit = resolveEntityCandidates(
      [{ id: "incoming", name: "Completely Different Consortium", embedding: query }],
      existing,
    );
    expect(defaultLimit.stats.cosineEvaluations).toBeLessThanOrEqual(
      DEFAULT_VECTOR_SHORTLIST_SIZE,
    );
  });
});

// ---------------------------------------------------------------------------
// 3. Scale & complexity: 6,000 entities with 64-d embeddings
// ---------------------------------------------------------------------------

describe("entity resolution — 6,000 entity scale test", () => {
  const TOTAL = 6_000;
  const SPLIT = 3_000;
  const DIM = 64;
  const TOKEN_ALPHABET = "abcdefghijklmnopqrstuvwxyz";
  const TOKEN_SPACE = 26 ** 5;

  // A bijective 5-letter token per index (multiplier coprime with 26^5), so
  // names share only the " Holdings" suffix and never degenerate into pairs
  // of near-identical generated words.
  const nameFor = (index: number): string => {
    let code = (index * 10007 + 12345) % TOKEN_SPACE;
    let token = "";
    for (let position = 0; position < 5; position += 1) {
      token += TOKEN_ALPHABET[code % 26];
      code = Math.floor(code / 26);
    }
    return `${token} Holdings`;
  };

  /** Deterministic ±1/√64-style signs; cosine is dot/64 exactly. */
  const embeddingFor = (index: number): Float32Array => {
    const vector = new Float32Array(DIM);
    let state = (Math.imul(index + 1, 0x9e3779b1) ^ 0x85ebca6b) >>> 0;
    if (state === 0) state = 1;
    for (let dimension = 0; dimension < DIM; dimension += 1) {
      state ^= (state << 13) >>> 0;
      state ^= state >>> 17;
      state ^= (state << 5) >>> 0;
      vector[dimension] = (state & 1) === 0 ? 1 : -1;
    }
    return vector;
  };

  const buildCorpus = (): { existing: EntityCandidate[]; incoming: EntityCandidate[] } => {
    const existing: EntityCandidate[] = [];
    for (let index = 0; index < SPLIT; index += 1) {
      existing.push({
        id: `entity-${index}`,
        name: nameFor(index),
        kind: "organization",
        embedding: embeddingFor(index),
      });
    }
    const incoming: EntityCandidate[] = [];
    for (let index = SPLIT; index < TOTAL; index += 1) {
      incoming.push({
        id: `entity-${index}`,
        name: nameFor(index),
        kind: "organization",
        embedding: embeddingFor(index),
      });
    }

    // --- Cross-window duplicates spanning entity #5 and entity #5,995 ------
    // #5 (existing) ↔ #5995 (incoming): different names, identical embedding →
    // only the semantic channel can see it.
    (incoming[5995 - SPLIT] as EntityCandidate).embedding = embeddingFor(5);
    // #100 (existing) ↔ #5700 (incoming): plural fuzzy duplicate → LSH merge.
    (existing[100] as EntityCandidate).name = "Museum of Crypto Art";
    (incoming[5700 - SPLIT] as EntityCandidate).name = "Museum of Crypto Arts";
    (incoming[5700 - SPLIT] as EntityCandidate).kind = "museum";
    // #150 (existing) ↔ #5555 (incoming): normalized identity property.
    (existing[150] as EntityCandidate).identityProperties = {
      domain: "acme-scale.example",
    };
    (incoming[5555 - SPLIT] as EntityCandidate).identityProperties = {
      domain: "https://www.ACME-SCALE.example/",
    };

    // --- Hard non-duplicates ----------------------------------------------
    (existing[20] as EntityCandidate).name = "v1";
    (existing[20] as EntityCandidate).kind = "project";
    (incoming[3020 - SPLIT] as EntityCandidate).name = "v2";
    (incoming[3020 - SPLIT] as EntityCandidate).kind = "project";
    (existing[30] as EntityCandidate).name = "Apple Inc.";
    (incoming[3030 - SPLIT] as EntityCandidate).name = "Apple Records";
    // Same name, incompatible kinds (place vs person): escalate, never merge.
    (existing[50] as EntityCandidate).name = "Mercury";
    (existing[50] as EntityCandidate).kind = "place";
    (incoming[3050 - SPLIT] as EntityCandidate).name = "Mercury";
    (incoming[3050 - SPLIT] as EntityCandidate).kind = "person";

    return { existing, incoming };
  };

  test("resolves 6,000 entities in < 2000 ms, finds cross-window duplicates precisely, and is byte-deterministic", () => {
    const { existing, incoming } = buildCorpus();

    const startedFirst = performance.now();
    const first = resolveEntityCandidates(incoming, existing);
    const firstElapsedMs = performance.now() - startedFirst;

    expect(firstElapsedMs).toBeLessThan(2000);
    expect(first.stats.incomingCount).toBe(SPLIT);
    expect(first.stats.existingCount).toBe(SPLIT);
    expect(first.stats.indexRebuilds).toBe(1);
    // The sign-bit shortlist keeps exact cosine calls bounded by K per incoming
    // entity instead of SPLIT × SPLIT = 9,000,000 full cosine scans.
    expect(first.stats.cosineEvaluations).toBeLessThanOrEqual(
      SPLIT * DEFAULT_VECTOR_SHORTLIST_SIZE,
    );
    expect(first.stats.cosineEvaluations).toBeLessThan(SPLIT * SPLIT / 50);

    // --- Exact cross-window duplicate discovery ---------------------------
    expect(first.exactMatches).toHaveLength(1);
    expect(first.exactMatches[0]).toMatchObject({
      incomingId: "entity-5555",
      existingId: "entity-150",
      channel: "identity_property",
      identityKey: "domain",
    });

    expect(first.lshAutoMerges).toHaveLength(1);
    expect(first.lshAutoMerges[0]).toMatchObject({
      incomingId: "entity-5700",
      existingId: "entity-100",
    });
    expect(first.lshAutoMerges[0]?.jaccard).toBeGreaterThanOrEqual(0.9);

    // Ambiguous pairs: the semantic cross-window duplicate #5 ↔ #5995 plus the
    // Mercury kind collision. Nothing else, 100% precision.
    const ambiguousPairs = first.ambiguousPairs
      .map((pair) => ({
        incomingId: pair.incomingId,
        existingId: pair.existingId,
        reasons: pair.reasons,
        strong: pair.strongEmbedding === true,
      }))
      .sort((left, right) =>
        left.incomingId < right.incomingId
          ? -1
          : left.incomingId > right.incomingId
            ? 1
            : 0,
      );
    expect(ambiguousPairs).toEqual([
      {
        incomingId: "entity-3050",
        existingId: "entity-50",
        reasons: ["ambiguous_exact_name", "kind_incompatible"],
        strong: false,
      },
      {
        incomingId: "entity-5995",
        existingId: "entity-5",
        reasons: ["embedding_similarity"],
        strong: true,
      },
    ]);
    const semantic = first.ambiguousPairs.find(
      (pair) => pair.incomingId === "entity-5995",
    );
    expect(semantic?.cosine).toBeGreaterThanOrEqual(0.999);
    expect(semantic?.existingId).toBe("entity-5");

    // --- Zero false merges on hard non-duplicates -------------------------
    const mergedIncoming = new Set([
      ...first.exactMatches.map((match) => match.incomingId),
      ...first.lshAutoMerges.map((merge) => merge.incomingId),
    ]);
    const mergedExisting = new Set([
      ...first.exactMatches.map((match) => match.existingId),
      ...first.lshAutoMerges.map((merge) => merge.existingId),
    ]);
    expect(mergedIncoming.has("entity-3020")).toBe(false); // v2 vs v1
    expect(mergedIncoming.has("entity-3030")).toBe(false); // Apple Records vs Inc.
    expect(mergedIncoming.has("entity-3050")).toBe(false); // Mercury kind collision
    expect(mergedExisting.has("entity-20")).toBe(false);
    expect(mergedExisting.has("entity-30")).toBe(false);
    expect(mergedExisting.has("entity-50")).toBe(false);
    expect(first.novelEntities).toContain("entity-3020");
    expect(first.novelEntities).toContain("entity-3030");
    expect(first.novelEntities).toHaveLength(SPLIT - 4);
    expect(first.stats.exactMatches).toBe(1);
    expect(first.stats.lshAutoMerges).toBe(1);
    expect(first.stats.ambiguousPairs).toBe(2);

    // --- Byte-identical across two consecutive runs -----------------------
    const startedSecond = performance.now();
    const second = resolveEntityCandidates(incoming, existing);
    const secondElapsedMs = performance.now() - startedSecond;
    expect(secondElapsedMs).toBeLessThan(2000);
    expect(JSON.stringify(second)).toBe(JSON.stringify(first));
  });
});
