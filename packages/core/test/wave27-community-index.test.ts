/**
 * Wave 27F — LightRAG / LazyGraphRAG dual-level community summary retrieval.
 *
 * These tests pin the behaviours that make the high-level (community) pass
 * safe to fuse with the chunk-level evidence legs:
 *
 * - each leg can stand alone (lexical-only, dense-only) and they blend when
 *   both fire, with min-max normalisation keeping BM25 on the same scale as a
 *   cosine;
 * - in-scope provenance wins: a community whose entire support was retracted
 *   is dropped, and a survivor carries only visible evidence ids;
 * - cross-scope rows, foreign embedders and wrong-width vectors never leak;
 * - degenerate lexical input (empty tokens, FTS operators, punctuation-only)
 *   and missing additive tables degrade to "no hits", never a throw;
 * - lifting is round-robin: three plausible communities each contribute their
 *   best chunk instead of the top community eating the whole evidence budget.
 */

import { describe, expect, test } from "bun:test";

import {
  type CommunitySearchHit,
  liftCommunityEvidenceRoundRobin,
  searchCommunityIndex,
} from "../src/community-index.ts";
import { float32ToBytes, quantizeBinary, uint32ToBytes } from "../src/embedder.ts";
import { EnrichmentStore } from "../src/enrichment-store.ts";
import { openDatabase, type DatabaseHandle } from "../src/sqlite.ts";

const SCOPE_A = "scope:w27f-a";
const SCOPE_B = "scope:w27f-b";
const EMBEDDER = "embedder:w27f";
const OTHER_EMBEDDER = "embedder:w27f-other";
const NOW = 7_000;

interface Fixture {
  db: DatabaseHandle;
  store: EnrichmentStore;
}

function setup(): Fixture {
  const db = openDatabase(":memory:");
  const store = new EnrichmentStore(db, { now: () => NOW });
  return { db, store };
}

function addCommunity(
  fixture: Fixture,
  input: {
    communityId: string;
    title: string;
    summary: string;
    evidenceIds: string[];
    size?: number;
    scopeId?: string;
    entityNames?: string[];
  },
): void {
  fixture.store.upsertCommunitySummary({
    scopeId: input.scopeId ?? SCOPE_A,
    communityId: input.communityId,
    title: input.title,
    summary: input.summary,
    entityNames: input.entityNames ?? [],
    evidenceIds: input.evidenceIds,
    size: input.size ?? input.evidenceIds.length,
    cohesion: 0.5,
    modelId: "model:w27f",
  });
}

function addVector(
  fixture: Fixture,
  input: {
    communityId: string;
    vector: Float32Array;
    scopeId?: string;
    embedderId?: string;
    dim?: number;
  },
): void {
  const vector = input.vector;
  fixture.store.upsertCommunitySummaryVector({
    scopeId: input.scopeId ?? SCOPE_A,
    communityId: input.communityId,
    embedderId: input.embedderId ?? EMBEDDER,
    dim: input.dim ?? vector.length,
    binary: uint32ToBytes(quantizeBinary(vector)),
    float: float32ToBytes(vector),
  });
}

/** Unit vectors around the `[1, 0, 0, 0]` query axis, with known cosines. */
function axisVector(cosine: number): Float32Array {
  const orthogonal = Math.sqrt(Math.max(0, 1 - cosine * cosine));
  return new Float32Array([cosine, orthogonal, 0, 0]);
}

const QUERY_VECTOR = new Float32Array([1, 0, 0, 0]);

function ids(hits: readonly CommunitySearchHit[]): string[] {
  return hits.map((hit) => hit.communityId);
}

// ---------------------------------------------------------------------------
// Lexical (FTS) leg
// ---------------------------------------------------------------------------

describe("searchCommunityIndex — lexical leg", () => {
  test("returns lexical hits only, with positive FTS scores and filtered provenance", () => {
    const fixture = setup();
    try {
      addCommunity(fixture, {
        communityId: "community:liquidity",
        title: "Treasury liquidity reserve",
        summary: "Short note on the treasury reserve.",
        evidenceIds: ["ev_a1", "ev_a2"],
        size: 5,
      });
      addCommunity(fixture, {
        communityId: "community:duration",
        title: "Treasury bond duration",
        summary:
          "A considerably longer note about treasury bond duration, yield curves, roll-down and the reinvestment ladder the desk maintains across the year.",
        evidenceIds: ["ev_b1"],
        size: 9,
      });
      addCommunity(fixture, {
        communityId: "community:gallery",
        title: "Gallery opening",
        summary: "Unrelated community about an exhibition.",
        evidenceIds: ["ev_c1"],
      });

      const hits = searchCommunityIndex(fixture.db, {
        scopeId: SCOPE_A,
        queryTokens: ["treasury"],
        visibleEvidenceIds: new Set(["ev_a1", "ev_a2", "ev_b1", "ev_c1"]),
      });

      expect(hits.map((hit) => hit.communityId).sort()).toEqual([
        "community:duration",
        "community:liquidity",
      ]);
      for (const hit of hits) {
        expect(hit.denseScore).toBe(0);
        expect(hit.score).toBeGreaterThanOrEqual(0);
        expect(hit.score).toBeLessThanOrEqual(0.75);
        expect(hit.ftsScore).toBeGreaterThan(0);
        expect(hit.title.length).toBeGreaterThan(0);
        expect(hit.summary.length).toBeGreaterThan(0);
      }
      // Min-max over exactly two lexical hits: best => 1, worst => 0.
      expect(hits[0]!.score).toBeCloseTo(0.75, 10);
      expect(hits[1]!.score).toBe(0);
      expect(hits[0]!.ftsScore).toBeGreaterThan(hits[1]!.ftsScore);
      expect(ids(hits)).not.toContain("community:gallery");
    } finally {
      fixture.db.close();
    }
  });

  test("breaks equal-score ties by size DESC then communityId ASC", () => {
    const fixture = setup();
    try {
      const shared = {
        title: "Shared treasury theme",
        summary: "Identical content so BM25 cannot separate these two rows.",
      };
      addCommunity(fixture, {
        ...shared,
        communityId: "community:small",
        evidenceIds: ["ev_s"],
        size: 4,
      });
      addCommunity(fixture, {
        ...shared,
        communityId: "community:large",
        evidenceIds: ["ev_l"],
        size: 9,
      });

      const hits = searchCommunityIndex(fixture.db, {
        scopeId: SCOPE_A,
        queryTokens: ["treasury"],
        visibleEvidenceIds: new Set(["ev_s", "ev_l"]),
      });

      expect(hits).toHaveLength(2);
      expect(hits[0]!.communityId).toBe("community:large");
      expect(hits[1]!.communityId).toBe("community:small");
      // Equal raw BM25 => zero span => both pinned to the positive constant (1).
      expect(hits[0]!.score).toBeCloseTo(0.75, 10);
      expect(hits[1]!.score).toBeCloseTo(0.75, 10);
    } finally {
      fixture.db.close();
    }
  });

  test("honours topK", () => {
    const fixture = setup();
    try {
      for (const suffix of ["a", "b", "c"]) {
        addCommunity(fixture, {
          communityId: `community:${suffix}`,
          title: `Treasury cluster ${suffix}`,
          summary: `Treasury note ${suffix} ${suffix}${suffix}`,
          evidenceIds: [`ev_${suffix}`],
        });
      }
      const visible = new Set(["ev_a", "ev_b", "ev_c"]);

      const one = searchCommunityIndex(fixture.db, {
        scopeId: SCOPE_A,
        queryTokens: ["treasury"],
        visibleEvidenceIds: visible,
        topK: 1,
      });
      expect(one).toHaveLength(1);

      const all = searchCommunityIndex(fixture.db, {
        scopeId: SCOPE_A,
        queryTokens: ["treasury"],
        visibleEvidenceIds: visible,
      });
      expect(all).toHaveLength(3);
      // topK = 0 is an explicit "no hits", not "the default".
      expect(
        searchCommunityIndex(fixture.db, {
          scopeId: SCOPE_A,
          queryTokens: ["treasury"],
          visibleEvidenceIds: visible,
          topK: 0,
        }),
      ).toEqual([]);
    } finally {
      fixture.db.close();
    }
  });
});

// ---------------------------------------------------------------------------
// Dense leg
// ---------------------------------------------------------------------------

describe("searchCommunityIndex — dense leg", () => {
  test("ranks by cosine only when no tokens are supplied, and drops sub-threshold vectors", () => {
    const fixture = setup();
    try {
      addCommunity(fixture, {
        communityId: "community:strong",
        title: "Alpha",
        summary: "Summary alpha.",
        evidenceIds: ["ev_1"],
      });
      addCommunity(fixture, {
        communityId: "community:weak",
        title: "Beta",
        summary: "Summary beta.",
        evidenceIds: ["ev_2"],
      });
      addVector(fixture, { communityId: "community:strong", vector: QUERY_VECTOR });
      addVector(fixture, { communityId: "community:weak", vector: axisVector(0.28) });

      const created = searchCommunityIndex(fixture.db, {
        scopeId: SCOPE_A,
        queryTokens: [],
        visibleEvidenceIds: new Set(["ev_1", "ev_2"]),
        embedderId: EMBEDDER,
        queryVector: QUERY_VECTOR,
      });

      expect(created).toHaveLength(1);
      expect(created[0]!.communityId).toBe("community:strong");
      expect(created[0]!.denseScore).toBeCloseTo(1, 5);
      expect(created[0]!.ftsScore).toBe(0);
      expect(created[0]!.score).toBeCloseTo(1, 5);

      // Lowering the floor admits the weak vector at its own cosine.
      const relaxed = searchCommunityIndex(fixture.db, {
        scopeId: SCOPE_A,
        queryTokens: [],
        visibleEvidenceIds: new Set(["ev_1", "ev_2"]),
        embedderId: EMBEDDER,
        queryVector: QUERY_VECTOR,
        minCosine: 0.1,
      });
      expect(relaxed.map((hit) => hit.communityId)).toEqual([
        "community:strong",
        "community:weak",
      ]);
      expect(relaxed[1]!.score).toBeCloseTo(0.28, 4);
      expect(relaxed[1]!.score).toBeLessThan(0.35);
    } finally {
      fixture.db.close();
    }
  });

  test("never compares vectors from another embedder or another width", () => {
    const fixture = setup();
    try {
      addCommunity(fixture, {
        communityId: "community:foreign",
        title: "Foreign",
        summary: "Summary foreign.",
        evidenceIds: ["ev_f"],
      });
      addVector(fixture, {
        communityId: "community:foreign",
        vector: QUERY_VECTOR,
        embedderId: OTHER_EMBEDDER,
      });
      const visible = new Set(["ev_f"]);

      // Same id, other embedder => different vector space => no hit.
      expect(
        searchCommunityIndex(fixture.db, {
          scopeId: SCOPE_A,
          queryTokens: [],
          visibleEvidenceIds: visible,
          embedderId: EMBEDDER,
          queryVector: QUERY_VECTOR,
        }),
      ).toEqual([]);

      // Same embedder, query vector of an unindexed width => no hit.
      const wide = new Float32Array(8);
      wide[0] = 1;
      expect(
        searchCommunityIndex(fixture.db, {
          scopeId: SCOPE_A,
          queryTokens: [],
          visibleEvidenceIds: visible,
          embedderId: EMBEDDER,
          queryVector: wide,
        }),
      ).toEqual([]);

      // Missing embedderId disables the dense leg entirely.
      expect(
        searchCommunityIndex(fixture.db, {
          scopeId: SCOPE_A,
          queryTokens: [],
          visibleEvidenceIds: visible,
          queryVector: QUERY_VECTOR,
        }),
      ).toEqual([]);
    } finally {
      fixture.db.close();
    }
  });
});

// ---------------------------------------------------------------------------
// Hybrid
// ---------------------------------------------------------------------------

describe("searchCommunityIndex — hybrid", () => {
  test("blends a calibrated cosine with normalised BM25 and beats either single leg", () => {
    const fixture = setup();
    try {
      addCommunity(fixture, {
        communityId: "community:hybrid",
        title: "Treasury strategy",
        summary: "Treasury strategy note.",
        evidenceIds: ["ev_h"],
      });
      addCommunity(fixture, {
        communityId: "community:dense",
        title: "Gallery opening",
        summary: "Gallery opening note.",
        evidenceIds: ["ev_d"],
      });
      addCommunity(fixture, {
        communityId: "community:blind",
        title: "Garden party",
        summary: "Neither leg should touch this one.",
        evidenceIds: ["ev_g"],
      });
      addVector(fixture, { communityId: "community:hybrid", vector: axisVector(0.9) });
      addVector(fixture, { communityId: "community:dense", vector: axisVector(0.5) });

      const hits = searchCommunityIndex(fixture.db, {
        scopeId: SCOPE_A,
        queryTokens: ["treasury"],
        visibleEvidenceIds: new Set(["ev_h", "ev_d", "ev_g"]),
        embedderId: EMBEDDER,
        queryVector: QUERY_VECTOR,
      });

      expect(ids(hits)).toEqual(["community:hybrid", "community:dense"]);
      // Single surviving lexical hit => ftsNorm = 1.
      expect(hits[0]!.denseScore).toBeCloseTo(0.9, 4);
      expect(hits[0]!.ftsScore).toBeGreaterThan(0);
      expect(hits[0]!.score).toBeCloseTo(0.6 * 0.9 + 0.4 * 1, 4);
      // Dense-only: no lexical leg => score is the cosine, not 0.75 * 0.
      expect(hits[1]!.denseScore).toBeCloseTo(0.5, 4);
      expect(hits[1]!.ftsScore).toBe(0);
      expect(hits[1]!.score).toBeCloseTo(0.5, 5);
      // Hybrid beats both single-leg shapes.
      expect(hits[0]!.score).toBeGreaterThan(hits[0]!.denseScore);
      expect(hits[0]!.score).toBeGreaterThan(0.75);
    } finally {
      fixture.db.close();
    }
  });
});

// ---------------------------------------------------------------------------
// Scope + provenance guards
// ---------------------------------------------------------------------------

describe("searchCommunityIndex — scope and provenance", () => {
  test("keeps scopes isolated", () => {
    const fixture = setup();
    try {
      addCommunity(fixture, {
        communityId: "community:aisle",
        title: "Treasury aisle",
        summary: "Scope A treasury aisle.",
        evidenceIds: ["ev_a"],
      });
      addCommunity(fixture, {
        communityId: "community:aisle",
        title: "Treasury aisle",
        summary: "Scope B treasury aisle.",
        evidenceIds: ["ev_b"],
        scopeId: SCOPE_B,
      });

      const hits = searchCommunityIndex(fixture.db, {
        scopeId: SCOPE_A,
        queryTokens: ["treasury"],
        visibleEvidenceIds: new Set(["ev_a"]),
      });

      expect(hits).toHaveLength(1);
      expect(hits[0]!.summary).toBe("Scope A treasury aisle.");
      expect(hits[0]!.evidenceIds).toEqual(["ev_a"]);
    } finally {
      fixture.db.close();
    }
  });

  test("drops a community whose entire provenance is retracted", () => {
    const fixture = setup();
    try {
      addCommunity(fixture, {
        communityId: "community:forgotten",
        title: "Treasury secret",
        summary: "Treasury secret note.",
        evidenceIds: ["ev_retracted"],
      });
      addCommunity(fixture, {
        communityId: "community:shared",
        title: "Treasury shared",
        summary: "Treasury shared note.",
        evidenceIds: ["ev_retracted", "ev_live", "ev_live"],
      });

      const hits = searchCommunityIndex(fixture.db, {
        scopeId: SCOPE_A,
        queryTokens: ["treasury"],
        visibleEvidenceIds: new Set(["ev_live"]),
      });

      expect(ids(hits)).toEqual(["community:shared"]);
      // Strict filter: the retracted id is gone and duplicates collapse.
      expect(hits[0]!.evidenceIds).toEqual(["ev_live"]);
    } finally {
      fixture.db.close();
    }
  });

  test("drops an all-retracted community even when its vector is a perfect match", () => {
    const fixture = setup();
    try {
      addCommunity(fixture, {
        communityId: "community:forgotten",
        title: "Forgotten",
        summary: "Forgotten summary.",
        evidenceIds: ["ev_retracted", "ev_also_retracted"],
      });
      addVector(fixture, { communityId: "community:forgotten", vector: QUERY_VECTOR });

      expect(
        searchCommunityIndex(fixture.db, {
          scopeId: SCOPE_A,
          queryTokens: [],
          visibleEvidenceIds: new Set(["ev_live"]),
          embedderId: EMBEDDER,
          queryVector: QUERY_VECTOR,
        }),
      ).toEqual([]);
    } finally {
      fixture.db.close();
    }
  });

  test("an empty visible set yields no hits", () => {
    const fixture = setup();
    try {
      addCommunity(fixture, {
        communityId: "community:any",
        title: "Treasury any",
        summary: "Treasury any.",
        evidenceIds: ["ev_a"],
      });
      expect(
        searchCommunityIndex(fixture.db, {
          scopeId: SCOPE_A,
          queryTokens: ["treasury"],
          visibleEvidenceIds: new Set(),
        }),
      ).toEqual([]);
    } finally {
      fixture.db.close();
    }
  });

  test("ignores a dangling FTS row with no summary behind it", () => {
    const fixture = setup();
    try {
      addCommunity(fixture, {
        communityId: "community:orphan",
        title: "Treasury orphan",
        summary: "Treasury orphan.",
        evidenceIds: ["ev_a"],
      });
      fixture.db
        .prepare("DELETE FROM community_summaries WHERE scope_id = ? AND community_id = ?")
        .run(SCOPE_A, "community:orphan");

      expect(
        searchCommunityIndex(fixture.db, {
          scopeId: SCOPE_A,
          queryTokens: ["treasury"],
          visibleEvidenceIds: new Set(["ev_a"]),
        }),
      ).toEqual([]);
    } finally {
      fixture.db.close();
    }
  });
});

// ---------------------------------------------------------------------------
// Degenerate input / missing tables
// ---------------------------------------------------------------------------

describe("searchCommunityIndex — robustness", () => {
  test("empty tokens and no vector return no hits", () => {
    const fixture = setup();
    try {
      addCommunity(fixture, {
        communityId: "community:any",
        title: "Treasury any",
        summary: "Treasury any.",
        evidenceIds: ["ev_a"],
      });
      expect(
        searchCommunityIndex(fixture.db, {
          scopeId: SCOPE_A,
          queryTokens: [],
          visibleEvidenceIds: new Set(["ev_a"]),
        }),
      ).toEqual([]);
      expect(
        searchCommunityIndex(fixture.db, {
          scopeId: "",
          queryTokens: ["treasury"],
          visibleEvidenceIds: new Set(["ev_a"]),
        }),
      ).toEqual([]);
    } finally {
      fixture.db.close();
    }
  });

  test("survives FTS operators, quotes and punctuation-only tokens", () => {
    const fixture = setup();
    try {
      addCommunity(fixture, {
        communityId: "community:problem",
        title: "The problem of scope",
        summary: "A note about the problem of scope.",
        evidenceIds: ["ev_p"],
      });
      const hits = searchCommunityIndex(fixture.db, {
        scopeId: SCOPE_A,
        queryTokens: ['"problem"', "NEAR", "***", "(", "OR", "a:b^c"],
        visibleEvidenceIds: new Set(["ev_p"]),
      });
      expect(ids(hits)).toEqual(["community:problem"]);
      expect(hits[0]!.evidenceIds).toEqual(["ev_p"]);
    } finally {
      fixture.db.close();
    }
  });

  test("a missing FTS table and a missing vector table each degrade to no hits", () => {
    const fixture = setup();
    try {
      addCommunity(fixture, {
        communityId: "community:any",
        title: "Treasury any",
        summary: "Treasury any.",
        evidenceIds: ["ev_a"],
      });
      addVector(fixture, { communityId: "community:any", vector: QUERY_VECTOR });

      fixture.db.exec("DROP TABLE community_summaries_fts");
      expect(
        searchCommunityIndex(fixture.db, {
          scopeId: SCOPE_A,
          queryTokens: ["treasury"],
          visibleEvidenceIds: new Set(["ev_a"]),
        }),
      ).toEqual([]);

      fixture.db.exec("DROP TABLE community_summary_vectors");
      expect(
        searchCommunityIndex(fixture.db, {
          scopeId: SCOPE_A,
          queryTokens: [],
          visibleEvidenceIds: new Set(["ev_a"]),
          embedderId: EMBEDDER,
          queryVector: QUERY_VECTOR,
        }),
      ).toEqual([]);
    } finally {
      fixture.db.close();
    }
  });
});

// ---------------------------------------------------------------------------
// Round-robin evidence lift
// ---------------------------------------------------------------------------

function communityHit(
  communityId: string,
  score: number,
  evidenceIds: string[],
): CommunitySearchHit {
  return {
    communityId,
    title: communityId,
    summary: `${communityId} summary`,
    score,
    ftsScore: 0,
    denseScore: score,
    evidenceIds,
    size: evidenceIds.length,
  };
}

describe("liftCommunityEvidenceRoundRobin", () => {
  test("round 0 draws one chunk from each of three communities, not three from #1", () => {
    const communities = [
      communityHit("community:one", 0.9, ["e1-a", "e1-b", "e1-c"]),
      communityHit("community:two", 0.6, ["e2-a", "e2-b", "e2-c"]),
      communityHit("community:three", 0.3, ["e3-a", "e3-b", "e3-c"]),
    ];

    const lifts = liftCommunityEvidenceRoundRobin(communities);

    expect(lifts).toHaveLength(9);
    const roundZero = lifts.filter((lift) => lift.round === 0);
    expect(roundZero.map((lift) => lift.communityId)).toEqual([
      "community:one",
      "community:two",
      "community:three",
    ]);
    expect(roundZero.map((lift) => lift.evidenceId)).toEqual(["e1-a", "e2-a", "e3-a"]);
    // Round 1 and 2 follow the same rotation with the decay applied.
    expect(
      lifts.filter((lift) => lift.round === 1).map((lift) => lift.evidenceId),
    ).toEqual(["e1-b", "e2-b", "e3-b"]);
    expect(
      lifts.filter((lift) => lift.round === 2).map((lift) => lift.evidenceId),
    ).toEqual(["e1-c", "e2-c", "e3-c"]);

    // Damped scores: score * decay^round, finite and monotonically decaying per community.
    const first = lifts.find((lift) => lift.evidenceId === "e1-a");
    const second = lifts.find((lift) => lift.evidenceId === "e1-b");
    const third = lifts.find((lift) => lift.evidenceId === "e1-c");
    expect(first?.score).toBeCloseTo(0.9, 10);
    expect(second?.score).toBeCloseTo(0.9 * 0.85, 10);
    expect(third?.score).toBeCloseTo(0.9 * 0.85 * 0.85, 10);
    // Sorted by score DESC, round ASC, evidenceId ASC.
    for (let index = 1; index < lifts.length; index += 1) {
      expect(lifts[index - 1]!.score).toBeGreaterThanOrEqual(lifts[index]!.score);
    }
    expect(new Set(lifts.map((lift) => lift.evidenceId)).size).toBe(9);
  });

  test("caps the lift at maxEvidence while keeping the rotation intact", () => {
    const communities = [
      communityHit("community:one", 0.9, ["e1-a", "e1-b", "e1-c"]),
      communityHit("community:two", 0.6, ["e2-a", "e2-b", "e2-c"]),
      communityHit("community:three", 0.3, ["e3-a", "e3-b", "e3-c"]),
    ];

    const lifts = liftCommunityEvidenceRoundRobin(communities, { maxEvidence: 4 });

    expect(lifts).toHaveLength(4);
    // Collected in rotation order (e1-a, e2-a, e3-a, e1-b), then ranked by
    // score: the damped round-1 lift still outranks the weaker communities.
    expect(lifts.map((lift) => lift.evidenceId)).toEqual([
      "e1-a", // 0.90   round 0
      "e1-b", // 0.765  round 1
      "e2-a", // 0.60   round 0
      "e3-a", // 0.30   round 0
    ]);
    expect(lifts[1]!.round).toBe(1);
  });

  test("deduplicates evidence across communities, first community wins", () => {
    const communities = [
      communityHit("community:one", 0.9, ["shared", "e1-b"]),
      communityHit("community:two", 0.6, ["shared", "e2-b"]),
    ];

    const lifts = liftCommunityEvidenceRoundRobin(communities);

    expect(lifts.filter((lift) => lift.evidenceId === "shared")).toHaveLength(1);
    expect(lifts.find((lift) => lift.evidenceId === "shared")?.communityId).toBe(
      "community:one",
    );
    expect(lifts.map((lift) => lift.evidenceId).sort()).toEqual([
      "e1-b",
      "e2-b",
      "shared",
    ]);
  });

  test("preserves both communities' declared order within each community", () => {
    const communities = [communityHit("community:one", 0.8, ["e3", "e1", "e2"])];

    const lifts = liftCommunityEvidenceRoundRobin(communities);

    expect(lifts.map((lift) => [lift.evidenceId, lift.round])).toEqual([
      ["e3", 0],
      ["e1", 1],
      ["e2", 2],
    ]);
  });

  test("skips communities with no evidence and ignores empty input", () => {
    const lifts = liftCommunityEvidenceRoundRobin([
      communityHit("community:empty", 0.9, []),
      communityHit("community:full", 0.5, ["e1"]),
    ]);
    expect(lifts.map((lift) => lift.evidenceId)).toEqual(["e1"]);

    expect(liftCommunityEvidenceRoundRobin([])).toEqual([]);
    expect(
      liftCommunityEvidenceRoundRobin([communityHit("community:one", 0.9, ["e1"])], {
        maxEvidence: 0,
      }),
    ).toEqual([]);
    expect(
      liftCommunityEvidenceRoundRobin([communityHit("community:one", 0.9, ["e1"])], {
        maxPerCommunity: 0,
      }),
    ).toEqual([]);
  });

  test("respects a custom round decay", () => {
    const lifts = liftCommunityEvidenceRoundRobin(
      [communityHit("community:one", 1, ["e1", "e2"])],
      { roundDecay: 0.5 },
    );
    expect(lifts[0]!.score).toBeCloseTo(1, 10);
    expect(lifts[1]!.score).toBeCloseTo(0.5, 10);
  });
});
