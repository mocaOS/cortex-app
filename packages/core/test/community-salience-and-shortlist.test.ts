/**
 * Wave 41 — community salience selection, structural quality diagnostics and
 * binary-shortlisted dense community search.
 *
 * These tests pin three complementary guarantees:
 *
 * - `selectSalientCommunitySubgraph` keeps late-created high-degree hubs under
 *   tight node caps instead of truncating entities by arbitrary ID order;
 * - `evaluateCommunityQuality` separates a clean two-cluster partition (high
 *   modularity, purity 1.0) from a scrambled assignment (near-zero modularity,
 *   low purity);
 * - `searchCommunityIndex`'s dense leg stays exact for its planted top-5 over
 *   300 stored community vectors via the sign-bit Hamming shortlist, while
 *   preserving scope isolation and refusing foreign embedders (OB-13).
 */

import { describe, expect, test } from "bun:test";

import {
  type CommunityGraphEdge,
  type CommunityGraphNode,
  evaluateCommunityQuality,
  selectSalientCommunitySubgraph,
} from "../src/communities.ts";
import { searchCommunityIndex } from "../src/community-index.ts";
import { float32ToBytes, quantizeBinary, uint32ToBytes } from "../src/embedder.ts";
import { EnrichmentStore } from "../src/enrichment-store.ts";
import { openDatabase } from "../src/sqlite.ts";

// ---------------------------------------------------------------------------
// Salience-weighted subgraph selection
// ---------------------------------------------------------------------------

describe("selectSalientCommunitySubgraph", () => {
  test("retains all late-created high-degree hubs instead of early low-degree stubs", () => {
    const nodes: CommunityGraphNode[] = [];
    const edges: CommunityGraphEdge[] = [];

    // 50 low-degree stub entities with early IDs.
    for (let index = 1; index <= 50; index += 1) {
      const entityId = `ent_${String(index).padStart(4, "0")}`;
      const evidenceId = `ev_stub_${String(index).padStart(4, "0")}`;
      nodes.push({ id: entityId, type: "entity", label: entityId });
      nodes.push({ id: evidenceId, type: "evidence" });
      edges.push({ source: entityId, target: evidenceId, weight: 1 });
    }

    // 10 high-degree institutional hub entities with late IDs.
    const hubIds: string[] = [];
    for (let index = 1; index <= 10; index += 1) {
      const entityId = `ent_${9000 + index}`;
      hubIds.push(entityId);
      nodes.push({ id: entityId, type: "entity", label: entityId });
      for (let link = 0; link < 8; link += 1) {
        const evidenceId = `ev_hub_${index}_${link}`;
        nodes.push({ id: evidenceId, type: "evidence" });
        edges.push({ source: entityId, target: evidenceId, weight: 1 });
      }
    }

    const limits = { maxEntityNodes: 15, maxEvidenceNodes: 1000, maxEdges: 10_000 };
    const selected = selectSalientCommunitySubgraph(nodes, edges, limits);

    const selectedEntityIds = selected.nodes
      .filter((node) => node.type === "entity")
      .map((node) => node.id);
    expect(selectedEntityIds).toHaveLength(15);
    for (const hubId of hubIds) {
      expect(selectedEntityIds).toContain(hubId);
    }

    // Naive ID-order truncation would keep only early stubs and drop every hub.
    const idOrdered = nodes
      .filter((node) => node.type === "entity")
      .map((node) => node.id)
      .sort()
      .slice(0, 15);
    expect(idOrdered.filter((id) => id.startsWith("ent_9"))).toEqual([]);

    // Every retained edge touches selected nodes.
    const selectedNodeIds = new Set(selected.nodes.map((node) => node.id));
    for (const edge of selected.edges) {
      expect(selectedNodeIds.has(edge.source)).toBe(true);
      expect(selectedNodeIds.has(edge.target)).toBe(true);
    }

    // Pure and deterministic: a repeat call yields the identical subgraph.
    expect(selectSalientCommunitySubgraph(nodes, edges, limits)).toEqual(selected);
  });
});

// ---------------------------------------------------------------------------
// Structural community-quality diagnostics
// ---------------------------------------------------------------------------

describe("evaluateCommunityQuality", () => {
  const clusterA = ["a1", "a2", "a3", "a4"];
  const clusterB = ["b1", "b2", "b3", "b4"];

  function cliqueMembers(ids: readonly string[]): CommunityGraphEdge[] {
    const out: CommunityGraphEdge[] = [];
    for (let i = 0; i < ids.length; i += 1) {
      for (let j = i + 1; j < ids.length; j += 1) {
        out.push({ source: ids[i] as string, target: ids[j] as string, weight: 1 });
      }
    }
    return out;
  }

  const cleanEdges = [...cliqueMembers(clusterA), ...cliqueMembers(clusterB)];
  const domains = new Map<string, string>([
    ...clusterA.map((id) => [id, "finance"] as const),
    ...clusterB.map((id) => [id, "operations"] as const),
  ]);

  test("scores a cleanly partitioned two-cluster graph high and pure", () => {
    const report = evaluateCommunityQuality(
      [
        { id: "community:a", entityNames: clusterA, evidenceIds: [] },
        { id: "community:b", entityNames: clusterB, evidenceIds: [] },
      ],
      cleanEdges,
      domains,
    );

    expect(report.modularity).toBeCloseTo(0.5, 4);
    expect(report.avgInternalEdgeDensity).toBeCloseTo(1, 4);
    expect(report.crossCommunityEdgeRatio).toBeCloseTo(0, 4);
    expect(report.weightedTopicPurity).toBeCloseTo(1, 4);
  });

  test("scores a scrambled assignment near-zero modularity and low purity", () => {
    const report = evaluateCommunityQuality(
      [
        {
          id: "community:x",
          entityNames: ["a1", "a2", "b1", "b2"],
          evidenceIds: [],
        },
        {
          id: "community:y",
          entityNames: ["a3", "a4", "b3", "b4"],
          evidenceIds: [],
        },
      ],
      cleanEdges,
      domains,
    );

    expect(report.modularity).toBeLessThan(0.05);
    expect(Math.abs(report.modularity)).toBeLessThan(0.2);
    expect(report.crossCommunityEdgeRatio).toBeGreaterThan(0.5);
    expect(report.weightedTopicPurity).toBeCloseTo(0.5, 4);
    expect(report.weightedTopicPurity ?? 1).toBeLessThan(0.75);
  });

  test("omits weightedTopicPurity when no domain labels are supplied", () => {
    const report = evaluateCommunityQuality(
      [
        { id: "community:a", entityNames: clusterA, evidenceIds: [] },
        { id: "community:b", entityNames: clusterB, evidenceIds: [] },
      ],
      cleanEdges,
    );
    expect("weightedTopicPurity" in report).toBe(false);
    expect(report.modularity).toBeCloseTo(0.5, 4);
  });
});

// ---------------------------------------------------------------------------
// Dense community-index shortlist at scale
// ---------------------------------------------------------------------------

const SCOPE_A = "scope:w41-shortlist-a";
const SCOPE_B = "scope:w41-shortlist-b";
const EMBEDDER = "embedder:w41-shortlist";
const OTHER_EMBEDDER = "embedder:w41-other";
const DIM = 64;
const NOW = 41_000;

function normalizeVector(input: Float32Array): Float32Array {
  let norm = 0;
  for (let i = 0; i < input.length; i += 1) norm += (input[i] ?? 0) * (input[i] ?? 0);
  const scale = norm > 0 ? 1 / Math.sqrt(norm) : 0;
  const out = new Float32Array(input.length);
  for (let i = 0; i < input.length; i += 1) out[i] = (input[i] ?? 0) * scale;
  return out;
}

function makeRng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 0x1_0000_0000;
  };
}

/** Returns a unit vector orthogonal to the unit `query` vector. */
function randomOrthogonal(query: Float32Array, rng: () => number): Float32Array {
  const raw = new Float32Array(query.length);
  let dot = 0;
  for (let i = 0; i < query.length; i += 1) {
    const value = rng() * 2 - 1;
    raw[i] = value;
    dot += value * (query[i] ?? 0);
  }
  const projected = new Float32Array(query.length);
  for (let i = 0; i < query.length; i += 1) {
    projected[i] = raw[i]! - dot * (query[i] ?? 0);
  }
  return normalizeVector(projected);
}

describe("searchCommunityIndex — binary-shortlisted dense leg at scale", () => {
  test("returns the exact planted top-5 over 300 normalized vectors and enforces scope/embedder isolation", () => {
    const db = openDatabase(":memory:");
    const store = new EnrichmentStore(db, { now: () => NOW });
    try {
      const query = normalizeVector(new Float32Array(DIM).fill(1));
      const rng = makeRng(0x41c0ffee);
      const visible = new Set<string>();

      const addCommunityWithVector = (input: {
        scopeId?: string;
        communityId: string;
        title: string;
        summary: string;
        evidenceId: string;
        vector: Float32Array;
        embedderId?: string;
      }): void => {
        const scopeId = input.scopeId ?? SCOPE_A;
        store.upsertCommunitySummary({
          scopeId,
          communityId: input.communityId,
          title: input.title,
          summary: input.summary,
          entityNames: [],
          evidenceIds: [input.evidenceId],
          size: 1,
          cohesion: 0.5,
          modelId: "model:w41",
        });
        store.upsertCommunitySummaryVector({
          scopeId,
          communityId: input.communityId,
          embedderId: input.embedderId ?? EMBEDDER,
          dim: input.vector.length,
          binary: uint32ToBytes(quantizeBinary(input.vector)),
          float: float32ToBytes(input.vector),
        });
        visible.add(input.evidenceId);
      };

      const plantedCosines = [0.99, 0.97, 0.95, 0.93, 0.91];
      for (let rank = 0; rank < plantedCosines.length; rank += 1) {
        const target = plantedCosines[rank] as number;
        const orthogonal = randomOrthogonal(query, rng);
        const combined = new Float32Array(DIM);
        const orthScale = Math.sqrt(Math.max(0, 1 - target * target));
        for (let i = 0; i < DIM; i += 1) {
          combined[i] = target * (query[i] ?? 0) + orthScale * (orthogonal[i] ?? 0);
        }
        const vector = normalizeVector(combined);
        addCommunityWithVector({
          communityId: `community:plant-${rank + 1}`,
          title: `Planted ${rank + 1}`,
          summary: `Planted community ${rank + 1}.`,
          evidenceId: `ev_plant_${rank + 1}`,
          vector,
        });
      }

      // 295 orthogonal normalized distractor embeddings: cosine 0 to the query.
      for (let index = 1; index <= 295; index += 1) {
        const suffix = String(index).padStart(3, "0");
        const vector = randomOrthogonal(query, rng);
        addCommunityWithVector({
          communityId: `community:noise-${suffix}`,
          title: `Noise ${suffix}`,
          summary: `Unrelated community ${suffix}.`,
          evidenceId: `ev_noise_${suffix}`,
          vector,
        });
      }

      // Same scope, different embedder: a perfect-cosine vector that must not
      // be compared against an EMBEDDER query (OB-13).
      addCommunityWithVector({
        communityId: "community:foreign-exact",
        title: "Foreign embedder",
        summary: "Foreign embedder exact match.",
        evidenceId: "ev_foreign",
        vector: query,
        embedderId: OTHER_EMBEDDER,
      });

      // Other scope, same embedder: a perfect-cosine vector that must never leak.
      addCommunityWithVector({
        scopeId: SCOPE_B,
        communityId: "community:scope-b-exact",
        title: "Scope B exact",
        summary: "Scope B exact match.",
        evidenceId: "ev_scope_b",
        vector: query,
      });

      const hits = searchCommunityIndex(db, {
        scopeId: SCOPE_A,
        queryTokens: [],
        visibleEvidenceIds: visible,
        embedderId: EMBEDDER,
        queryVector: query,
        topK: 5,
      });

      expect(hits.map((hit) => hit.communityId)).toEqual([
        "community:plant-1",
        "community:plant-2",
        "community:plant-3",
        "community:plant-4",
        "community:plant-5",
      ]);
      for (let rank = 0; rank < plantedCosines.length; rank += 1) {
        expect(hits[rank]!.denseScore).toBeCloseTo(plantedCosines[rank] as number, 3);
        expect(hits[rank]!.score).toBeCloseTo(plantedCosines[rank] as number, 3);
        expect(hits[rank]!.ftsScore).toBe(0);
      }
      expect(hits.map((hit) => hit.communityId)).not.toContain("community:foreign-exact");
      expect(hits.map((hit) => hit.communityId)).not.toContain("community:scope-b-exact");

      // An unknown embedder has no rows in this scope => refusal, no hits.
      const mismatch = searchCommunityIndex(db, {
        scopeId: SCOPE_A,
        queryTokens: [],
        visibleEvidenceIds: visible,
        embedderId: "embedder:w41-unregistered",
        queryVector: query,
        topK: 5,
      });
      expect(mismatch).toEqual([]);

      // Querying the other embedder sees only its own stamped vectors.
      const otherHits = searchCommunityIndex(db, {
        scopeId: SCOPE_A,
        queryTokens: [],
        visibleEvidenceIds: visible,
        embedderId: OTHER_EMBEDDER,
        queryVector: query,
        topK: 5,
      });
      expect(otherHits.map((hit) => hit.communityId)).toEqual(["community:foreign-exact"]);
      expect(otherHits[0]!.denseScore).toBeCloseTo(1, 4);
    } finally {
      db.close();
    }
  });
});
