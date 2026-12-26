/**
 * Wave 61 (p61-shortlist) — bounded two-stage candidate shortlisting, exact
 * rescore control, and batched/deduplicated reranker execution.
 *
 * Pins:
 *  - scope-before-top-k filtering with zero cross-scope leakage (OB-12 / OB-17);
 *  - high Recall@10 and measurable work/time savings at 5,000 x 256-d across
 *    4 scopes, plus exact fallback below `exactThreshold`;
 *  - deterministic `(score DESC, id ASC)` tie-breaking independent of insertion
 *    order, including at the stage-1 shortlist boundary;
 *  - deduplicating, max-batch-bounded, abort-aware rerank execution that
 *    restores exact original candidate alignment.
 */

import { describe, expect, test } from "bun:test";

import { CpuCrossFeatureReranker } from "../src/cpu-reranker.ts";
import {
  DEFAULT_EXACT_SCAN_THRESHOLD,
  batchRerankCandidates,
  buildScopedVectorIndex,
  exactScopedVectorSearch,
  measureShortlistRecallVsExact,
  scopedVectorHitKey,
  twoStageScopedVectorSearch,
  type BatchRerankCandidate,
  type ScopedVectorRecord,
  type TwoStageScopedVectorSearchQuery,
} from "../src/p61-shortlist-batch.ts";
import type { Reranker, RerankResult } from "../src/reranker.ts";
import { CortexError } from "../src/types.ts";

const DIM = 256;
const SCOPES = ["scope:alpha", "scope:beta", "scope:gamma", "scope:delta"] as const;
const RECORDS_PER_SCOPE = 1_250;
const TOTAL_RECORDS = SCOPES.length * RECORDS_PER_SCOPE;

function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

function gaussianFactory(rng: () => number): () => number {
  let spare: number | undefined;
  return () => {
    if (spare !== undefined) {
      const value = spare;
      spare = undefined;
      return value;
    }
    let u = 0;
    let v = 0;
    while (u === 0) u = rng();
    while (v === 0) v = rng();
    const magnitude = Math.sqrt(-2 * Math.log(u));
    const angle = 2 * Math.PI * v;
    spare = magnitude * Math.sin(angle);
    return magnitude * Math.cos(angle);
  };
}

function makeVector(
  dim: number,
  gauss: () => number,
  base: Float32Array | undefined,
  baseWeight: number,
  noiseWeight: number,
): Float32Array {
  const out = new Float32Array(dim);
  for (let i = 0; i < dim; i += 1) {
    const signal = base === undefined ? 0 : (base[i] as number) * baseWeight;
    out[i] = signal + gauss() * noiseWeight;
  }
  return out;
}

interface SyntheticDataset {
  index: ReturnType<typeof buildScopedVectorIndex>;
  records: ScopedVectorRecord[];
  query: Float32Array;
  queries: Float32Array[];
  plantedIds: string[];
  betaPlantedId: string;
}

function buildSyntheticDataset(): SyntheticDataset {
  const rng = mulberry32(0x61c0ffee);
  const gauss = gaussianFactory(rng);
  const clusterCount = 8;
  const centroids: Float32Array[] = [];
  for (let cluster = 0; cluster < clusterCount; cluster += 1) {
    centroids.push(makeVector(DIM, gauss, undefined, 1, 1));
  }

  // Query sits near cluster 0; 10 planted records across all four scopes are
  // tiny perturbations of the query so the exact top-10 is unambiguous.
  const query = makeVector(DIM, gauss, centroids[0], 0.75, 0.2);
  const plantedByScope = [3, 3, 2, 2];
  const plantedIds: string[] = [];
  let betaPlantedId = "";

  const records: ScopedVectorRecord[] = [];
  for (let scopeIndex = 0; scopeIndex < SCOPES.length; scopeIndex += 1) {
    const scopeId = SCOPES[scopeIndex] as string;
    const plantCount = plantedByScope[scopeIndex] as number;
    for (let local = 0; local < RECORDS_PER_SCOPE; local += 1) {
      if (local < plantCount) {
        const id = `planted-${scopeIndex}-${local}`;
        plantedIds.push(id);
        if (scopeIndex === 1 && local === 0) betaPlantedId = id;
        records.push({
          id,
          scopeId,
          itemType: local % 2 === 0 ? "evidence" : "belief",
          vector: makeVector(DIM, gauss, query, 1, 0.03),
        });
        continue;
      }
      const cluster = local % clusterCount;
      records.push({
        id: `vec-${scopeIndex}-${String(local).padStart(4, "0")}`,
        scopeId,
        itemType: local % 2 === 0 ? "evidence" : "belief",
        vector: makeVector(DIM, gauss, centroids[cluster], 0.7, 0.4),
      });
    }
  }

  const queries: Float32Array[] = [query];
  for (let cluster = 1; cluster < 6; cluster += 1) {
    queries.push(makeVector(DIM, gauss, centroids[cluster], 0.75, 0.2));
  }

  return {
    index: buildScopedVectorIndex(records),
    records,
    query,
    queries,
    plantedIds,
    betaPlantedId,
  };
}

const dataset = buildSyntheticDataset();

class RecordingReranker implements Reranker {
  readonly id = "test:recording";
  readonly mode = "cpu" as const;
  readonly calls: string[][] = [];
  private readonly scoreOf: (query: string, passage: string) => number;
  private readonly onCall?: (callIndex: number, documents: string[]) => void;

  constructor(
    scoreOf: (query: string, passage: string) => number,
    onCall?: (callIndex: number, documents: string[]) => void,
  ) {
    this.scoreOf = scoreOf;
    this.onCall = onCall;
  }

  async rerank(query: string, documents: string[]): Promise<RerankResult[]> {
    const callIndex = this.calls.length;
    this.calls.push([...documents]);
    this.onCall?.(callIndex, documents);
    const results = documents.map((passage, index) => ({
      index,
      score: this.scoreOf(query, passage),
    }));
    results.sort((a, b) => b.score - a.score || a.index - b.index);
    return results;
  }
}

// ---------------------------------------------------------------------------
// Two-stage scoped vector search
// ---------------------------------------------------------------------------

describe("twoStageScopedVectorSearch — scope before top-k", () => {
  test("authorized scope filtering happens before top-k with zero cross-scope leakage", () => {
    const query = new Float32Array([1, 0, 0, 0]);
    const alphaVector = new Float32Array([0.2, 1, 0, 0]);
    const records: ScopedVectorRecord[] = [];
    for (let i = 0; i < 12; i += 1) {
      records.push({
        id: `alpha-${String(i).padStart(2, "0")}`,
        scopeId: "scope:alpha",
        vector: alphaVector,
      });
    }
    for (let i = 0; i < 20; i += 1) {
      records.push({
        id: `beta-${String(i).padStart(2, "0")}`,
        scopeId: "scope:beta",
        vector: query,
      });
    }
    const index = buildScopedVectorIndex(records);

    // Beta holds 20 perfect (score 1.0) matches, but filtering alpha first must
    // still fill top-10 from alpha instead of letting beta crowd it out.
    const alphaOnly = twoStageScopedVectorSearch(index, {
      authorizedScopes: ["scope:alpha", "scope:beta"],
      scopeIds: ["scope:alpha"],
      vector: query,
      topK: 10,
    });
    expect(alphaOnly.usedExactFallback).toBe(true);
    expect(alphaOnly.scanned).toBe(12);
    expect(alphaOnly.hits).toHaveLength(10);
    expect(alphaOnly.hits.every((hit) => hit.scopeId === "scope:alpha")).toBe(true);
    expect(alphaOnly.targetScopes).toEqual(["scope:alpha"]);

    // Wildcard clips strictly to the caller's authorized allowlist.
    const clippedWildcard = twoStageScopedVectorSearch(index, {
      authorizedScopes: ["scope:alpha"],
      scopeIds: "*",
      vector: query,
      topK: 5,
    });
    expect(clippedWildcard.scanned).toBe(12);
    expect(clippedWildcard.hits).toHaveLength(5);
    expect(clippedWildcard.hits.every((hit) => hit.scopeId === "scope:alpha")).toBe(true);

    // Explicit unauthorized scope fails closed before any hit is produced.
    let thrown: unknown;
    try {
      twoStageScopedVectorSearch(index, {
        authorizedScopes: ["scope:alpha"],
        scopeIds: ["scope:beta"],
        vector: query,
        topK: 5,
      });
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(CortexError);
    expect((thrown as CortexError).code).toBe("scope_forbidden");

    // No authorized scope => empty result, never a leak.
    const none = twoStageScopedVectorSearch(index, {
      authorizedScopes: [],
      vector: query,
      topK: 5,
    });
    expect(none.hits).toEqual([]);
    expect(none.scanned).toBe(0);
  });

  test("5,000-vector multi-scope index leaks nothing from unauthorized scopes", () => {
    expect(dataset.index.size).toBe(TOTAL_RECORDS);
    expect(dataset.index.scopeCount).toBe(4);

    const betaRecord = dataset.records.find(
      (record) => record.id === dataset.betaPlantedId,
    );
    expect(betaRecord).toBeDefined();
    const queryNearBeta = new Float32Array(betaRecord!.vector);

    // The best match lives in scope:beta, but alpha-only search must never
    // scan or return it.
    const alphaOnly = twoStageScopedVectorSearch(dataset.index, {
      authorizedScopes: [...SCOPES],
      scopeIds: ["scope:alpha"],
      vector: queryNearBeta,
      topK: 10,
    });
    expect(alphaOnly.usedExactFallback).toBe(false);
    expect(alphaOnly.scanned).toBe(RECORDS_PER_SCOPE);
    expect(alphaOnly.hits).toHaveLength(10);
    expect(alphaOnly.hits.every((hit) => hit.scopeId === "scope:alpha")).toBe(true);
    expect(alphaOnly.hits.some((hit) => hit.id === dataset.betaPlantedId)).toBe(false);

    // Authorized subset keeps only those scopes even on a wildcard request.
    const subset = twoStageScopedVectorSearch(dataset.index, {
      authorizedScopes: ["scope:alpha", "scope:gamma"],
      scopeIds: "*",
      vector: queryNearBeta,
      topK: 10,
    });
    expect(subset.scanned).toBe(RECORDS_PER_SCOPE * 2);
    expect(subset.hits).toHaveLength(10);
    expect(
      subset.hits.every(
        (hit) => hit.scopeId === "scope:alpha" || hit.scopeId === "scope:gamma",
      ),
    ).toBe(true);
    expect(subset.hits.some((hit) => hit.scopeId === "scope:beta")).toBe(false);

    // The same query over all authorized scopes does surface beta.
    const allScopes = twoStageScopedVectorSearch(dataset.index, {
      authorizedScopes: [...SCOPES],
      scopeIds: "*",
      vector: queryNearBeta,
      topK: 10,
    });
    expect(allScopes.scanned).toBe(TOTAL_RECORDS);
    expect(allScopes.hits.some((hit) => hit.scopeId === "scope:beta")).toBe(true);
  });

  test("itemType filter applies before top-k", () => {
    const query = new Float32Array([1, 0, 0, 0]);
    const records: ScopedVectorRecord[] = [];
    for (let i = 0; i < 10; i += 1) {
      records.push({
        id: `belief-${i}`,
        scopeId: "scope:alpha",
        itemType: "belief",
        vector: query,
      });
    }
    const index = buildScopedVectorIndex(records);
    const result = twoStageScopedVectorSearch(index, {
      authorizedScopes: ["scope:alpha"],
      vector: query,
      topK: 4,
      itemType: "evidence",
    });
    expect(result.scanned).toBe(0);
    expect(result.hits).toEqual([]);

    const beliefResult = twoStageScopedVectorSearch(index, {
      authorizedScopes: ["scope:alpha"],
      vector: query,
      topK: 4,
      itemType: "belief",
    });
    expect(beliefResult.scanned).toBe(10);
    expect(beliefResult.hits).toHaveLength(4);
    expect(beliefResult.hits.every((hit) => hit.itemType === "belief")).toBe(true);
  });
});

describe("twoStageScopedVectorSearch — recall, speedup and exact fallback", () => {
  test("exact fallback below exactThreshold yields zero approximation loss", () => {
    const rng = mulberry32(42);
    const records: ScopedVectorRecord[] = [];
    for (let i = 0; i < 40; i += 1) {
      const vector = new Float32Array(DIM);
      for (let d = 0; d < DIM; d += 1) vector[d] = rng() * 2 - 1;
      records.push({ id: `small-${String(i).padStart(3, "0")}`, scopeId: "scope:small", vector });
    }
    const query = new Float32Array(DIM);
    for (let d = 0; d < DIM; d += 1) query[d] = rng() * 2 - 1;
    const index = buildScopedVectorIndex(records);

    expect(40).toBeLessThanOrEqual(DEFAULT_EXACT_SCAN_THRESHOLD);
    const twoStage = twoStageScopedVectorSearch(index, {
      authorizedScopes: ["scope:small"],
      scopeIds: "*",
      vector: query,
      topK: 10,
    });
    const exact = exactScopedVectorSearch(index, {
      authorizedScopes: ["scope:small"],
      scopeIds: "*",
      vector: query,
      topK: 10,
    });

    expect(twoStage.usedExactFallback).toBe(true);
    expect(twoStage.exactScored).toBe(40);
    expect(twoStage.hits.every((hit) => hit.rescoreSource === "exact_scan")).toBe(true);
    expect(twoStage.hits.every((hit) => hit.hammingDistance === null)).toBe(true);
    expect(twoStage.hits.map(scopedVectorHitKey)).toEqual(exact.hits.map(scopedVectorHitKey));
    expect(twoStage.hits.map((hit) => hit.score)).toEqual(exact.hits.map((hit) => hit.score));

    const audit = measureShortlistRecallVsExact(index, {
      authorizedScopes: ["scope:small"],
      scopeIds: "*",
      vector: query,
      topK: 10,
    });
    expect(audit.usedExactFallback).toBe(true);
    expect(audit.recallAtK).toBe(1);
    expect(audit.missedSupport).toBe(0);
    expect(audit.maxRankDrift).toBe(0);
    expect(audit.missedKeys).toEqual([]);
    expect(audit.shortlistExactScored).toBe(40);
    expect(audit.exactScored).toBe(40);

    // A tighter threshold forces the binary shortlist path on the same scope.
    const forcedShortlist = twoStageScopedVectorSearch(index, {
      authorizedScopes: ["scope:small"],
      scopeIds: "*",
      vector: query,
      topK: 10,
      exactThreshold: 4,
      shortlistCap: 16,
    });
    expect(forcedShortlist.usedExactFallback).toBe(false);
    expect(forcedShortlist.exactScored).toBe(16);
    expect(
      forcedShortlist.hits.every((hit) => hit.rescoreSource === "binary_shortlist"),
    ).toBe(true);
    expect(forcedShortlist.hits.every((hit) => hit.hammingDistance !== null)).toBe(true);
  });

  test("5,000 x 256-d across 4 scopes: high Recall@10 with measurable speedup", () => {
    const query: TwoStageScopedVectorSearchQuery = {
      authorizedScopes: [...SCOPES],
      scopeIds: "*",
      vector: dataset.query,
      topK: 10,
    };
    const audit = measureShortlistRecallVsExact(dataset.index, query);

    expect(audit.usedExactFallback).toBe(false);
    expect(audit.exactScored).toBe(TOTAL_RECORDS);
    expect(audit.shortlistExactScored).toBeLessThanOrEqual(120);
    expect(audit.shortlistExactScored).toBeLessThan(audit.exactScored / 10);
    expect(audit.recallAtK).toBeGreaterThanOrEqual(0.9);
    expect(audit.missedSupport).toBeLessThanOrEqual(0.1);
    expect(audit.maxRankDrift).toBeLessThanOrEqual(2);
    expect(audit.missedKeys.length).toBeLessThanOrEqual(1);

    // Deterministic repeatability of the two-stage result.
    const first = twoStageScopedVectorSearch(dataset.index, query);
    const second = twoStageScopedVectorSearch(dataset.index, query);
    expect(first.hits.map(scopedVectorHitKey)).toEqual(
      second.hits.map(scopedVectorHitKey),
    );
    expect(first.hits.map((hit) => hit.score)).toEqual(
      second.hits.map((hit) => hit.score),
    );
    expect(first.hits).toHaveLength(10);
    expect(first.exactScored).toBeLessThanOrEqual(120);

    // Warm both paths, then compare cumulative work and wall time over six
    // queries. Two-stage exact-scoring 120 candidates vs 5,000 is a deterministic
    // work saving; the wall-time assertion confirms it is measurable end-to-end.
    twoStageScopedVectorSearch(dataset.index, query);
    exactScopedVectorSearch(dataset.index, query);

    let shortlistWallMs = 0;
    let exactWallMs = 0;
    let shortlistExactScored = 0;
    let exactScored = 0;
    for (const queryVector of dataset.queries) {
      const auditQuery: TwoStageScopedVectorSearchQuery = {
        authorizedScopes: [...SCOPES],
        scopeIds: "*",
        vector: queryVector,
        topK: 10,
      };
      const twoStageRun = twoStageScopedVectorSearch(dataset.index, auditQuery);
      const exactRun = exactScopedVectorSearch(dataset.index, auditQuery);
      expect(twoStageRun.usedExactFallback).toBe(false);
      expect(twoStageRun.exactScored).toBeLessThanOrEqual(120);
      shortlistWallMs += twoStageRun.totalMs;
      exactWallMs += exactRun.totalMs;
      shortlistExactScored += twoStageRun.exactScored;
      exactScored += exactRun.exactScored;
    }
    expect(shortlistExactScored).toBeLessThanOrEqual(120 * dataset.queries.length);
    expect(shortlistExactScored).toBeLessThan(exactScored / 10);
    expect(shortlistWallMs).toBeLessThan(exactWallMs);

    // Forced tiny shortlist exposes real missed support and rank drift.
    const tiny = measureShortlistRecallVsExact(dataset.index, query, {
      k: 10,
      shortlistCap: 5,
    });
    expect(tiny.usedExactFallback).toBe(false);
    expect(tiny.shortlistExactScored).toBeLessThanOrEqual(5);
    expect(tiny.recallAtK).toBeLessThanOrEqual(0.5);
    expect(tiny.missedSupport).toBeGreaterThanOrEqual(0.5);
    expect(tiny.missedKeys.length).toBeGreaterThan(0);
    expect(tiny.maxRankDrift).toBeGreaterThan(0);
  });
});

describe("twoStageScopedVectorSearch — deterministic tie stability", () => {
  test("equal scores break by id ASC regardless of insertion order", () => {
    const query = new Float32Array([1, 0, 0, 0]);
    const ids = ["doc-c", "doc-a", "doc-d", "doc-b"];
    const forward = buildScopedVectorIndex(
      ids.map((id) => ({ id, scopeId: "scope:a", vector: query })),
    );
    const reversed = buildScopedVectorIndex(
      [...ids].reverse().map((id) => ({ id, scopeId: "scope:a", vector: query })),
    );
    for (const index of [forward, reversed]) {
      const result = twoStageScopedVectorSearch(index, {
        authorizedScopes: ["scope:a"],
        vector: query,
        topK: 4,
      });
      expect(result.usedExactFallback).toBe(true);
      expect(result.hits.map((hit) => hit.id)).toEqual(["doc-a", "doc-b", "doc-c", "doc-d"]);
      expect(result.hits.map((hit) => hit.score)).toEqual([1, 1, 1, 1]);
    }
  });

  test("tie-breaking is stable at the stage-1 shortlist cap boundary", () => {
    const vector = new Float32Array(DIM).fill(1);
    const total = 600;
    const records: ScopedVectorRecord[] = [];
    for (let i = total - 1; i >= 0; i -= 1) {
      records.push({
        id: `tie-${String(i).padStart(3, "0")}`,
        scopeId: "scope:a",
        vector,
      });
    }
    const index = buildScopedVectorIndex(records);
    const query: TwoStageScopedVectorSearchQuery = {
      authorizedScopes: ["scope:a"],
      vector,
      topK: 5,
      shortlistCap: 64,
      exactThreshold: 0,
    };
    const result = twoStageScopedVectorSearch(index, query);
    expect(result.usedExactFallback).toBe(false);
    expect(result.exactScored).toBe(64);
    expect(result.hits.map((hit) => hit.id)).toEqual([
      "tie-000",
      "tie-001",
      "tie-002",
      "tie-003",
      "tie-004",
    ]);
    expect(result.hits.every((hit) => hit.score === 1)).toBe(true);
    expect(result.hits.every((hit) => hit.hammingDistance === 0)).toBe(true);

    // A second, forward-ordered index yields the identical bounded result.
    const forwardIndex = buildScopedVectorIndex(
      records.map((record) => ({ ...record })),
    );
    const forwardResult = twoStageScopedVectorSearch(forwardIndex, query);
    expect(forwardResult.hits.map((hit) => hit.id)).toEqual(
      result.hits.map((hit) => hit.id),
    );

    const audit = measureShortlistRecallVsExact(index, query);
    expect(audit.recallAtK).toBe(1);
    expect(audit.maxRankDrift).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// Batched, deduplicated reranker wrapper
// ---------------------------------------------------------------------------

describe("batchRerankCandidates", () => {
  const candidates: BatchRerankCandidate[] = [
    { id: "c0", passage: "alpha policy" },
    { id: "c1", passage: "beta policy" },
    { id: "c2", passage: "alpha policy" },
    { id: "c3", passage: "gamma policy" },
    { id: "c4", passage: "beta policy" },
    { id: "c5", passage: "delta policy" },
    { id: "c6", passage: "alpha policy" },
    { id: "c7", passage: "epsilon policy" },
  ];

  test("deduplicates passages, respects maxBatchSize, restores alignment and reports batches/wallMs", async () => {
    const reranker = new RecordingReranker(
      (_query, passage) => passage.charCodeAt(0) % 3,
    );
    const clockValues = [100, 112.5];
    let clockIndex = 0;
    const now = (): number => {
      const value = clockValues[clockIndex] ?? 112.5;
      clockIndex += 1;
      return value;
    };

    const outcome = await batchRerankCandidates(
      reranker,
      "what is the policy?",
      candidates,
      { maxBatchSize: 2, now },
    );

    // 5 unique passages (alpha, beta, gamma, delta, epsilon) -> [2, 2, 1].
    expect(outcome.uniquePairs).toBe(5);
    expect(outcome.deduplicatedCount).toBe(3);
    expect(outcome.batchCount).toBe(3);
    expect(outcome.batchSizes).toEqual([2, 2, 1]);
    expect(outcome.missingScores).toBe(0);
    expect(outcome.wallMs).toBe(12.5);

    expect(reranker.calls).toHaveLength(3);
    expect(reranker.calls.every((call) => call.length <= 2)).toBe(true);
    const sentPassages = reranker.calls.flat();
    expect(sentPassages).toHaveLength(5);
    expect(new Set(sentPassages).size).toBe(5);
    expect([...sentPassages].sort()).toEqual(
      [...new Set(candidates.map((candidate) => candidate.passage))].sort(),
    );

    // Exact original candidate alignment and score sharing.
    expect(outcome.results).toHaveLength(candidates.length);
    expect(outcome.results.map((result) => result.index)).toEqual(
      candidates.map((_, index) => index),
    );
    expect(outcome.results.map((result) => result.id)).toEqual(
      candidates.map((candidate) => candidate.id as string),
    );
    expect(outcome.results.map((result) => result.deduplicated)).toEqual([
      false,
      false,
      true,
      false,
      true,
      false,
      true,
      false,
    ]);
    for (let i = 0; i < candidates.length; i += 1) {
      const candidate = candidates[i] as BatchRerankCandidate;
      const expected = candidate.passage.charCodeAt(0) % 3;
      expect(outcome.results[i]?.score).toBe(expected);
    }
    expect(outcome.results[2]?.score).toBe(outcome.results[0]?.score);
    expect(outcome.results[4]?.score).toBe(outcome.results[1]?.score);
    expect(outcome.results[6]?.score).toBe(outcome.results[0]?.score);

    // Deterministic ranked view: score DESC, original index ASC.
    const scores = outcome.results.map((result) => result.score);
    const expectedRankedIndices = outcome.results
      .map((result) => result.index)
      .sort((a, b) => (scores[b] as number) - (scores[a] as number) || a - b);
    expect(outcome.ranked.map((result) => result.index)).toEqual(
      expectedRankedIndices,
    );
  });

  test("deduplicates on the (queryHash, passageHash) pair", async () => {
    const reranker = new RecordingReranker((_query, passage) => passage.length);
    const outcome = await batchRerankCandidates(
      reranker,
      "query",
      [
        { id: "h0", passage: "first text", queryHash: "q1", passageHash: "p1" },
        { id: "h1", passage: "second text", queryHash: "q1", passageHash: "p1" },
        { id: "h2", passage: "first text", queryHash: "q2", passageHash: "p1" },
      ],
      { maxBatchSize: 8 },
    );
    expect(outcome.uniquePairs).toBe(2);
    expect(outcome.deduplicatedCount).toBe(1);
    expect(outcome.batchCount).toBe(1);
    expect(outcome.results[1]?.deduplicated).toBe(true);
    expect(outcome.results[1]?.score).toBe(outcome.results[0]?.score);
    expect(outcome.results[2]?.deduplicated).toBe(false);
    expect(reranker.calls).toEqual([["first text", "first text"]]);
  });

  test("honors a pre-aborted AbortSignal without calling the reranker", async () => {
    const controller = new AbortController();
    controller.abort();
    const reranker = new RecordingReranker(() => 1);
    let thrown: unknown;
    try {
      await batchRerankCandidates(reranker, "q", candidates, {
        maxBatchSize: 2,
        signal: controller.signal,
      });
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(Error);
    expect((thrown as Error).name).toBe("AbortError");
    expect(reranker.calls).toHaveLength(0);
  });

  test("aborts between batches and during an in-flight reranker call", async () => {
    const controller = new AbortController();
    const midBatchReranker = new RecordingReranker(
      (_query, passage) => passage.length,
      (callIndex) => {
        if (callIndex === 0) controller.abort();
      },
    );
    let midThrown: unknown;
    try {
      await batchRerankCandidates(midBatchReranker, "q", candidates, {
        maxBatchSize: 2,
        signal: controller.signal,
      });
    } catch (error) {
      midThrown = error;
    }
    expect((midThrown as Error).name).toBe("AbortError");
    expect(midBatchReranker.calls).toHaveLength(1);

    // In-flight call that never settles rejects promptly on abort.
    const inFlightController = new AbortController();
    let inFlightCalls = 0;
    const neverSettling: Reranker = {
      id: "test:never-settling",
      rerank: () => {
        inFlightCalls += 1;
        return new Promise<RerankResult[]>(() => {});
      },
    };
    const pending = batchRerankCandidates(
      neverSettling,
      "q",
      [{ id: "a", passage: "one" }, { id: "b", passage: "two" }],
      { maxBatchSize: 1, signal: inFlightController.signal },
    );
    inFlightController.abort();
    let inFlightThrown: unknown;
    try {
      await pending;
    } catch (error) {
      inFlightThrown = error;
    }
    expect((inFlightThrown as Error).name).toBe("AbortError");
    expect(inFlightCalls).toBe(1);
  });

  test("works with the real CPU cross-feature reranker and preserves duplicate scores", async () => {
    const reranker = new CpuCrossFeatureReranker();
    const input: BatchRerankCandidate[] = [
      { id: "p1", passage: "Owner must rotate keys every 90 days for production." },
      { id: "p2", passage: "Unrelated café note about lunch." },
      { id: "p3", passage: "Owner must rotate keys every 90 days for production." },
      { id: "p4", passage: "Production keys rotate every 90 days under owner policy." },
    ];
    const outcome = await batchRerankCandidates(
      reranker,
      "key rotation policy production",
      input,
      { maxBatchSize: 2 },
    );
    expect(outcome.batchCount).toBe(2);
    expect(outcome.batchSizes).toEqual([2, 1]);
    expect(outcome.uniquePairs).toBe(3);
    expect(outcome.results).toHaveLength(input.length);
    expect(outcome.results.map((result) => result.index)).toEqual([0, 1, 2, 3]);
    expect(outcome.results[2]?.score).toBe(outcome.results[0]?.score);
    expect(outcome.results[2]?.deduplicated).toBe(true);
    expect(outcome.wallMs).toBeGreaterThanOrEqual(0);
  });
});
