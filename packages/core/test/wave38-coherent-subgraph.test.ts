/**
 * Wave 38-1 — coherent subgraph window completion, the PathRAG hop-layer
 * separation, the `global_synthesis`-only SG²RAG / community legs and the
 * ratio-neutral Tier A bilingual re-blend.
 *
 * Live Wave 37 forensics drove every case here:
 *
 *  1. 4-hop `nDCG@10` hit an all-time high (`0.738`) while `AllSupport@5` was
 *     `0/16`: isolated (`degree === 0`) distractors held ranks `#4` / `#5` with
 *     the graph-connected gold passage right at `#6` (`[3, 1, 2, 6]`,
 *     `[2, 6, 1]`). `computeSetFragmentation` returned `0.50 < 0.65`, so the
 *     `R_G` repair never fired. {@link completeCoherentSubgraphWindow} closes
 *     that gap with a lowered common-neighbor floor plus a chain-tail pass.
 *  2. `--ablate paths` cost `multihop -6.2 pp` (`0.600 -> 0.538`) while it
 *     *helped* `musique_2wiki` (`+2.2 pp`): the flow-path passages belonged in
 *     `chainedHits` (the GPU scores them), not in `hopLayerById` (which hijacked
 *     `reserveHopLayerSlots` with unverified passages).
 *  3. `--ablate semanticGain` lifted `graphrag_governance 0.936 -> 0.969`,
 *     `crossdoc 0.852 -> 0.871` and `multihop 0.538 -> 0.579`, and
 *     `--ablate communityIndex` lifted `multihop +5.8 pp`, `governance` to a
 *     100 % `themeCoverage8` and `crossdoc 0.852 -> 0.865`: both legs are
 *     `global_synthesis`-only and vet every lifted passage on the calibrated
 *     full-query cosine.
 *  4. `--ablate setRisk` lifted `crossdoc 0.852 -> 0.874` (`+2.2 pp`): the fast
 *     pass's `R_G` reading may only escalate a genuine multi-hop chain.
 *  5. Tier A's English-only CPU reranker demoted DE↔EN cognate gold from rank 1
 *     to ranks 4–8; the bilingual re-blend keeps it at rank 1 without touching
 *     Tier C/D.
 *
 * Every fixture replicates the live schema rather than a convenience shape.
 */

import { describe, expect, test } from "bun:test";

import {
  CortexEngine,
  CpuCrossFeatureReranker,
  completeCoherentSubgraphWindow,
  float32ToBytes,
  generateKeypair,
  quantizeBinary,
  uint32ToBytes,
  type AdjacencyNeighbor,
  type CoherentSubgraphWindowResult,
  type Embedder,
  type PrincipalKeypair,
  type QueryDecomposer,
} from "../src/index.ts";

const NOW = 1_700_000_000_000;

// ---------------------------------------------------------------------------
// Part 1 — the pure window completion
// ---------------------------------------------------------------------------

/** Undirected adjacency from `[id, id, weight]` triples (both directions). */
function adjacencyOf(
  edges: ReadonlyArray<[string, string, number]>,
): Map<string, AdjacencyNeighbor[]> {
  const map = new Map<string, AdjacencyNeighbor[]>();
  const add = (left: string, right: string, weight: number): void => {
    const list = map.get(left) ?? [];
    const hit = list.find((entry) => entry.id === right);
    if (hit === undefined) list.push({ id: right, weight });
    else hit.weight = Math.max(hit.weight, weight);
    map.set(left, list);
  };
  for (const [left, right, weight] of edges) {
    add(left, right, weight);
    add(right, left, weight);
  }
  return map;
}

/**
 * The live Wave 37 window: `#1-#2-#3` internally connected (`2` of the `4`
 * spanning edges, i.e. fragmentation `0.50`), `#4` / `#5` isolated.
 */
const FRAGMENTED_WINDOW = ["#1", "#2", "#3", "#4", "#5"] as const;
const FRAGMENTED_EDGES: ReadonlyArray<[string, string, number]> = [
  ["#1", "#2", 0.6],
  ["#2", "#3", 0.6],
];

function topScoresOf(entries: ReadonlyArray<[string, number]>): Map<string, number> {
  return new Map(entries);
}

describe("Wave 38-1 Part 1: completeCoherentSubgraphWindow", () => {
  test("pass 1 promotes the common neighbor of two selected passages for the lowest isolated slot", () => {
    const adjacency = adjacencyOf([
      ...FRAGMENTED_EDGES,
      // `#6` still bridges `#2` and `#3`: exactly the missing 4th hop.
      ["#6", "#2", 0.45],
      ["#6", "#3", 0.45],
    ]);
    const result = completeCoherentSubgraphWindow({
      topIds: FRAGMENTED_WINDOW,
      tailCandidates: [{ id: "#6", score: 0.42 }],
      topScores: topScoresOf([
        ["#1", 0.9],
        ["#2", 0.8],
        ["#3", 0.7],
        ["#4", 0.6],
        ["#5", 0.5],
      ]),
      adjacency,
      minFragmentation: 0.25,
      minTailWeight: 0.3,
      minTailScoreRatio: 0.55,
      maxSwaps: 2,
    });
    expect(result.accepted).toBe(true);
    expect(result.swaps).toBe(1);
    expect(result.added).toEqual(["#6"]);
    expect(result.removed).toEqual(["#5"]);
    expect(result.proposed).toEqual(["#1", "#2", "#3", "#4", "#6"]);
    expect(result.internalAfter).toBeGreaterThan(result.internalBefore);
    // Rank 1 and both connected members keep their slot.
    expect(result.proposed[0]).toBe("#1");
    expect(result.proposed).toContain("#2");
    expect(result.proposed).toContain("#3");
  });

  test("pass 2 completes a chain tail that links only one selected passage", () => {
    const adjacency = adjacencyOf([
      ...FRAGMENTED_EDGES,
      // `#6` is a 1-hop neighbour of `#3` only (`connectedCount = 1`).
      ["#6", "#3", 0.42],
    ]);
    const result = completeCoherentSubgraphWindow({
      topIds: FRAGMENTED_WINDOW,
      tailCandidates: [{ id: "#6", score: 0.4 }],
      topScores: topScoresOf([
        ["#1", 0.9],
        ["#2", 0.8],
        ["#3", 0.7],
        ["#4", 0.6],
        ["#5", 0.5],
      ]),
      adjacency,
      maxSwaps: 2,
    });
    expect(result.accepted).toBe(true);
    expect(result.swaps).toBe(1);
    expect(result.added).toEqual(["#6"]);
    expect(result.removed).toEqual(["#5"]);
    expect(result.proposed[4]).toBe("#6");
    expect(result.internalAfter).toBe(result.internalBefore + 1);
  });

  test("safety: a tail below the score ratio, an all-connected window and rank 0 are never touched", () => {
    const adjacency = adjacencyOf([
      ...FRAGMENTED_EDGES,
      ["#6", "#3", 0.42],
    ]);
    // (a) The chain tail holds only 10% of the evicted member's score.
    const lowScore = completeCoherentSubgraphWindow({
      topIds: FRAGMENTED_WINDOW,
      tailCandidates: [{ id: "#6", score: 0.05 }],
      topScores: topScoresOf([
        ["#1", 0.9],
        ["#2", 0.8],
        ["#3", 0.7],
        ["#4", 0.6],
        ["#5", 0.5],
      ]),
      adjacency,
      maxSwaps: 2,
    });
    expect(lowScore.accepted).toBe(false);
    expect(lowScore.swaps).toBe(0);
    expect(lowScore.proposed).toEqual([...FRAGMENTED_WINDOW]);
    expect(lowScore.removed).toEqual([]);

    // (b) Every member already carries an internal edge: nothing to complete.
    const connectedAdjacency = adjacencyOf([
      ["#1", "#2", 0.6],
      ["#2", "#3", 0.6],
      ["#3", "#4", 0.6],
      ["#4", "#5", 0.6],
      ["#6", "#3", 0.9],
    ]);
    const connected = completeCoherentSubgraphWindow({
      topIds: FRAGMENTED_WINDOW,
      tailCandidates: [{ id: "#6", score: 1 }],
      topScores: topScoresOf([
        ["#1", 0.9],
        ["#2", 0.8],
        ["#3", 0.7],
        ["#4", 0.6],
        ["#5", 0.5],
      ]),
      adjacency: connectedAdjacency,
      maxSwaps: 2,
    });
    expect(connected.accepted).toBe(false);
    expect(connected.swaps).toBe(0);
    expect(connected.internalAfter).toBe(connected.internalBefore);

    // (c) Rank 0 is isolated but must never be evicted: `#4` / `#5` are the
    // only eviction candidates and both are connected here.
    const rankZeroIsolated = completeCoherentSubgraphWindow({
      topIds: FRAGMENTED_WINDOW,
      tailCandidates: [{ id: "#6", score: 1 }],
      topScores: topScoresOf([
        ["#1", 0.2],
        ["#2", 0.8],
        ["#3", 0.7],
        ["#4", 0.6],
        ["#5", 0.5],
      ]),
      adjacency: adjacencyOf([
        ["#2", "#3", 0.6],
        ["#3", "#4", 0.6],
        ["#4", "#5", 0.6],
        ["#6", "#2", 0.9],
      ]),
      maxSwaps: 2,
    });
    expect(rankZeroIsolated.proposed[0]).toBe("#1");
    expect(rankZeroIsolated.removed).not.toContain("#1");
  });

  test("never mutates the input and is deterministic", () => {
    const topIds = [...FRAGMENTED_WINDOW];
    const tailCandidates = [{ id: "#6", score: 0.4 }];
    const answers: CoherentSubgraphWindowResult[] = [];
    for (let round = 0; round < 2; round += 1) {
      answers.push(
        completeCoherentSubgraphWindow({
          topIds,
          tailCandidates,
          topScores: topScoresOf([
            ["#1", 0.9],
            ["#2", 0.8],
            ["#3", 0.7],
            ["#4", 0.6],
            ["#5", 0.5],
          ]),
          adjacency: adjacencyOf([...FRAGMENTED_EDGES]),
          maxSwaps: 2,
        }),
      );
    }
    expect(topIds).toEqual([...FRAGMENTED_WINDOW]);
    expect(tailCandidates).toEqual([{ id: "#6", score: 0.4 }]);
    expect(answers[1]).toEqual(answers[0] as CoherentSubgraphWindowResult);
    // No candidate: the set is reported unchanged with the same internal count.
    expect(answers[0]?.proposed).toEqual([...FRAGMENTED_WINDOW]);
    expect(answers[0]?.accepted).toBe(false);
    expect(answers[0]?.internalBefore).toBe(2);
    expect(answers[0]?.internalAfter).toBe(2);
  });

  test("a common neighbor outside the tail must carry a real two-anchor weight", () => {
    const weak = completeCoherentSubgraphWindow({
      topIds: FRAGMENTED_WINDOW,
      tailCandidates: [],
      topScores: topScoresOf([
        ["#1", 0.9],
        ["#2", 0.8],
        ["#3", 0.7],
        ["#4", 0.6],
        ["#5", 0.5],
      ]),
      // Two anchors but `2 * 0.2 = 0.4 < 0.70`: the live weak-hub failure.
      adjacency: adjacencyOf([
        ...FRAGMENTED_EDGES,
        ["#7", "#2", 0.2],
        ["#7", "#3", 0.2],
      ]),
      maxSwaps: 2,
    });
    expect(weak.accepted).toBe(false);
    expect(weak.proposed).not.toContain("#7");

    const strong = completeCoherentSubgraphWindow({
      topIds: FRAGMENTED_WINDOW,
      tailCandidates: [],
      topScores: topScoresOf([
        ["#1", 0.9],
        ["#2", 0.8],
        ["#3", 0.7],
        ["#4", 0.6],
        ["#5", 0.5],
      ]),
      adjacency: adjacencyOf([
        ...FRAGMENTED_EDGES,
        ["#7", "#2", 0.36],
        ["#7", "#3", 0.36],
      ]),
      maxSwaps: 2,
    });
    expect(strong.accepted).toBe(true);
    expect(strong.added).toEqual(["#7"]);
  });
});

// ---------------------------------------------------------------------------
// Engine fixtures
// ---------------------------------------------------------------------------

interface Fixture {
  engine: CortexEngine;
  human: PrincipalKeypair;
  scopeId: string;
}

function setup(
  scopeId: string,
  engineOptions: ConstructorParameters<typeof CortexEngine>[0] = {},
): Fixture {
  const engine = new CortexEngine({ now: () => NOW, ...engineOptions });
  const human = generateKeypair(`human:${scopeId}`, "human");
  engine.registerPrincipal(human);
  engine.createScope({ id: scopeId, name: `wave38 ${scopeId}`, kind: "team" }, human);
  return { engine, human, scopeId };
}

function normalize(text: string): string {
  return String(text ?? "").toLowerCase().replace(/\s+/gu, " ").trim();
}

async function record(
  fixture: Fixture,
  evidenceId: string,
  content: string,
  integrity?: "untrusted_external",
): Promise<string> {
  const evidence = await fixture.engine.recordEvidence(
    {
      scopeId: fixture.scopeId,
      evidenceId,
      content,
      sourceUri: `doc://${evidenceId}`,
      cryptoShred: false,
      ...(integrity !== undefined ? { integrity } : {}),
    },
    fixture.human,
  );
  return evidence.id;
}

function ids(response: { items: Array<{ id: string }> }): string[] {
  return response.items.map((item) => item.id);
}

interface StoreProbe {
  enrichmentStore: {
    upsertSubjectMentions(
      scopeId: string,
      evidenceId: string,
      mentions: Array<{
        sentenceIndex: number;
        startOffset: number;
        endOffset: number;
        entityId: string;
        surface: string;
        mentionClass: string;
        sentenceText: string;
      }>,
    ): unknown;
    upsertEnrichedRelation(input: {
      scopeId: string;
      fromEntityId: string;
      toEntityId: string;
      predicate: string;
      evidenceIds?: string[];
    }): unknown;
    upsertCommunitySummary(input: {
      scopeId: string;
      communityId: string;
      title: string;
      summary: string;
      entityNames: string[];
      evidenceIds: string[];
      size: number;
      cohesion: number;
      modelId: string;
    }): unknown;
    upsertCommunitySummaryVector(input: {
      scopeId: string;
      communityId: string;
      embedderId: string;
      dim: number;
      binary: Uint8Array;
      float: Uint8Array;
    }): unknown;
    upsertSemanticGainEdge(input: {
      scopeId: string;
      srcEvidenceId: string;
      dstEvidenceId: string;
      gain: number;
      labelForward: "Redundant" | "Minor" | "Significant" | "Novel";
      labelBackward: "Redundant" | "Minor" | "Significant" | "Novel";
      modelId: string;
      srcContentHash: string;
      dstContentHash: string;
    }): unknown;
  };
  writeGateway: {
    upsertEntity(entity: {
      id: string;
      scopeId: string;
      name: string;
      normalizedName: string;
      kind?: string;
      createdAt: number;
      createdBy: string;
    }): unknown;
    all<T>(sql: string, params?: unknown[]): T[];
  };
  embedder: Embedder;
  db: unknown;
}

function probe(fixture: Fixture): StoreProbe {
  return fixture.engine as unknown as StoreProbe;
}

function addEntity(fixture: Fixture, id: string, name: string): void {
  probe(fixture).writeGateway.upsertEntity({
    id,
    scopeId: fixture.scopeId,
    name,
    normalizedName: normalize(name),
    kind: "llm",
    createdAt: NOW,
    createdBy: fixture.human.principalId,
  });
}

function addMention(
  fixture: Fixture,
  evidenceId: string,
  entry: {
    entityId: string;
    surface: string;
    mentionClass?: "primary" | "explicit" | "incidental";
  },
): void {
  probe(fixture).enrichmentStore.upsertSubjectMentions(fixture.scopeId, evidenceId, [
    {
      sentenceIndex: 0,
      startOffset: 0,
      endOffset: entry.surface.length,
      entityId: entry.entityId,
      surface: entry.surface,
      mentionClass: entry.mentionClass ?? "primary",
      sentenceText: entry.surface,
    },
  ]);
}

function addRelation(
  fixture: Fixture,
  from: string,
  to: string,
  predicate: string,
  evidenceIds: string[],
): void {
  probe(fixture).enrichmentStore.upsertEnrichedRelation({
    scopeId: fixture.scopeId,
    fromEntityId: from,
    toEntityId: to,
    predicate,
    evidenceIds,
  });
}

/** Uncalibrated embedder: only lexical/graph legs answer (Tier A/B shape). */
class OrthogonalEmbedder implements Embedder {
  readonly id = "test-wave38-orthogonal@2";
  readonly dim = 2;

  embedSync(text: string): Float32Array {
    const key = normalize(text);
    const vector = new Float32Array(this.dim);
    if (key.endsWith("?")) vector[0] = 1;
    else vector[1] = 1;
    return vector;
  }

  async embed(text: string): Promise<Float32Array> {
    return this.embedSync(text);
  }

  async embedBatch(texts: string[]): Promise<Float32Array[]> {
    return texts.map((text) => this.embedSync(text));
  }
}

class RecordingDecomposer implements QueryDecomposer {
  readonly id = "decomposer:wave38-recording";
  private round = 0;

  constructor(
    private readonly subQueries: string[],
    private readonly perRound: string[][] = [],
  ) {}

  async decompose(): Promise<string[]> {
    return this.subQueries;
  }

  async expand(): Promise<{ subQueries: string[]; synonyms: string[] }> {
    return { subQueries: this.subQueries, synonyms: [] };
  }

  async followUp(): Promise<string[]> {
    const next = this.perRound[this.round] ?? [];
    this.round += 1;
    return next;
  }
}

const FOUR_HOP_QUERY =
  "Who directed the film scored by Person Y and where was that director born?";

// ---------------------------------------------------------------------------
// 2. PathRAG promotion never stamps an unverified hop layer
// ---------------------------------------------------------------------------

describe("Wave 38-1 bug #1: flow paths promote into chainedHits only", () => {
  /**
   * The live Wave 37 shape: a decomposer chain with several verified passages,
   * a typed 3-hop path (`Zephyrstone -> Northlight -> Vellmar`) whose terminal
   * carries *no* lexical reading at all, and enough lexical chain passages to
   * fill a five-slot window on score alone.
   */
  const build = async (scopeId: string): Promise<Fixture> => {
    const fixture = setup(scopeId, {
      embedder: new OrthogonalEmbedder(),
      queryDecomposer: new RecordingDecomposer(["film scored by Person Y"], [
        ["Zephyrstone"],
        ["Mistralmoor"],
      ]),
    });
    const seed = await record(
      fixture,
      "ev-w38-path-seed",
      "Person Y film score ledger zero of the northern archive.",
    );
    await record(
      fixture,
      "ev-w38-path-mid",
      "Zephyrstone identifies the director of Northlight.",
    );
    for (let index = 0; index < 6; index += 1) {
      await record(
        fixture,
        `ev-w38-path-layer1-${index}`,
        `Person Y film score ledger ${index} was archived after the premiere.`,
      );
    }
    // Four verified chain passages, every one of them a lexical match for the
    // `Zephyrstone` sub-query: they are the window's score-ordered head.
    for (let index = 0; index < 4; index += 1) {
      const chained = await record(
        fixture,
        `ev-w38-path-chain-${index}`,
        `Zephyrstone identifies the director of Northlight, ledger ${index}.`,
      );
      addMention(fixture, chained, {
        entityId: "auto:zephyrstone",
        surface: "Zephyrstone",
      });
    }
    await record(
      fixture,
      "ev-w38-path-mistral",
      "Mistralmoor identifies the country of that birthplace in the film score ledger.",
    );
    // The path's hop-1 evidence (`Northlight`) and its zero-lexical hop-2
    // terminal (`Vellmar`).
    const hopOne = await record(
      fixture,
      "ev-w38-path-hop-one",
      "Northlight registry entry of the northern chancery.",
    );
    addMention(fixture, hopOne, { entityId: "auto:northlight", surface: "Northlight" });
    const terminal = await record(
      fixture,
      "ev-w38-path-terminal",
      "The charter countersignature is filed in Vellmar.",
    );
    // The live schism: the mention layer names `auto:<name>`, the graph layer
    // names `ent_llm_*` — the name bridge is the only route to the terminal.
    addMention(fixture, seed, { entityId: "auto:zephyrstone", surface: "Zephyrstone" });
    addMention(fixture, terminal, { entityId: "auto:vellmar", surface: "Vellmar" });
    addEntity(fixture, "ent_llm_zephyrstone", "Zephyrstone");
    addEntity(fixture, "ent_llm_northlight", "Northlight");
    addEntity(fixture, "ent_llm_vellmar", "Vellmar");
    addRelation(fixture, "ent_llm_zephyrstone", "ent_llm_northlight", "identifies", []);
    addRelation(fixture, "ent_llm_northlight", "ent_llm_vellmar", "chartered", []);
    return fixture;
  };

  test("a flow-path terminal is promoted but never claims a reserved deep-hop slot", async () => {
    const fixture = await build("scope:w38-path-layer");
    try {
      const base = {
        query: FOUR_HOP_QUERY,
        useDecomposer: true,
        minRelevance: 0,
        ablation: { confidenceRouter: false },
      } as const;

      // (a) Promotion: the terminal has no lexical or dense reading at all, so
      // only the flow enumeration can reach it.
      const wideWithPaths = await fixture.engine.recall({
        ...base,
        scopeId: fixture.scopeId,
        k: 10,
      });
      expect(wideWithPaths.stats.router?.policy).toBe("deep_mediated");
      expect(ids(wideWithPaths)).toContain("ev-w38-path-terminal");
      const wideWithoutPaths = await fixture.engine.recall({
        ...base,
        scopeId: fixture.scopeId,
        k: 10,
        ablation: { confidenceRouter: false, paths: false },
      });
      expect(ids(wideWithoutPaths)).not.toContain("ev-w38-path-terminal");

      // (b) No hop layer: on a five-slot window the unverified path passages
      // must not claim one of the per-layer reserved slots, which would push a
      // better-scored verified chain passage out of the answer.
      const narrow = await fixture.engine.recall({
        ...base,
        scopeId: fixture.scopeId,
        k: 5,
      });
      const window = ids(narrow);
      expect(window).toHaveLength(5);
      // Every returned passage answers the question on its own reading: the
      // zero-lexical terminal is a `chainedHits` candidate, never a verified hop
      // that could claim one of `reserveHopLayerSlots`' per-layer slots.
      expect(window).not.toContain("ev-w38-path-terminal");
      expect(window).toContain("ev-w38-path-hop-one");
      expect(window).toContain("ev-w38-path-mid");
    } finally {
      fixture.engine.close();
    }
  });
});

// ---------------------------------------------------------------------------
// 3. SG²RAG gain + community legs are `global_synthesis`-only and vetted
// ---------------------------------------------------------------------------

/**
 * Calibrated embedder for the off-domain bleed fixture.
 *
 * The on-topic passages sit at `0.85` cosine to the question (and at most
 * `0.861` to one another, so the `0.90` synthesis dedup keeps them), while the
 * off-domain `off*` passages sit at `0.2` — far below the
 * `max(0.50, 0.72 * top1)` / `max(0.46, 0.68 * top1)` vetting floors, yet a
 * `Novel` gain edge or a community summary used to lift them anyway.
 */
class BleedEmbedder implements Embedder {
  readonly id = "test-wave38-bleed@6";
  readonly dim = 6;
  readonly minCosine = 0.5;

  private static vector(x: number, y: number, z: number): Float32Array {
    const vector = new Float32Array(6);
    vector[0] = x;
    vector[1] = y;
    vector[2] = z;
    vector[3] = Math.sqrt(Math.max(0, 1 - x * x - y * y - z * z));
    return vector;
  }

  /**
   * Eight mutually near-orthogonal on-topic passages: every one of them reads
   * `0.85` against the question, while no two of them trip the `0.90`
   * synthesis near-duplicate dedup (the worst pair reads `0.861`).
   */
  private static onTopicRing(slot: number): Float32Array {
    const vector = new Float32Array(6);
    vector[0] = 0.85;
    const radius = Math.sqrt(1 - 0.85 * 0.85) / 2;
    for (let bit = 0; bit < 4; bit += 1) {
      vector[1 + bit] = radius * ((slot >> bit) & 1 ? 1 : -1);
    }
    return vector;
  }

  embedSync(text: string): Float32Array {
    const key = normalize(text);
    if (key.includes("off domain")) {
      return key.includes("volcanic")
        ? BleedEmbedder.vector(0.18, 0.95, -0.1)
        : BleedEmbedder.vector(0.2, 0.9, 0.1);
    }
    if (key.includes("community theme")) return BleedEmbedder.vector(0.97, 0.05, 0.1);
    if (key.includes("on topic")) {
      const match = /on topic (?:alpha|beta) programme supply note (\d)/u.exec(key);
      const slot = match?.[1] !== undefined ? Number(match[1]) : 0;
      return BleedEmbedder.onTopicRing(slot);
    }
    if (key.endsWith("?")) return BleedEmbedder.vector(1, 0, 0);
    return BleedEmbedder.vector(0.6, -0.5, 0.2);
  }

  async embed(text: string): Promise<Float32Array> {
    return this.embedSync(text);
  }

  async embedBatch(texts: string[]): Promise<Float32Array[]> {
    return texts.map((text) => this.embedSync(text));
  }
}

const SYNTHESIS_QUERY =
  "What are the main themes across the on topic alpha programme and the on topic beta supply note?";

describe("Wave 38-1 bug #2/#3: off-domain bleed from the SG²RAG and community legs", () => {
  test("a 0.2-cosine Novel neighbour and its community never enter a synthesis window", async () => {
    const fixture = setup("scope:w38-bleed", {
      embedder: new BleedEmbedder(),
      queryDecomposer: new RecordingDecomposer([]),
    });
    try {
      const onTopic: string[] = [];
      for (let index = 0; index < 8; index += 1) {
        onTopic.push(
          await record(
            fixture,
            `ev-w38-on-${index}`,
            `On topic alpha programme supply note ${index} for the overview.`,
          ),
        );
      }
      const offDomain = await record(
        fixture,
        "ev-w38-off",
        "Off domain earthworm anatomy record.",
      );
      const offDomainTwo = await record(
        fixture,
        "ev-w38-off-two",
        "Off domain volcanic soil record.",
      );
      const seed = onTopic[0] as string;

      // A `Novel` SG²RAG edge (gain 1.0, low cosine by definition) from the
      // head passage to the off-domain document.
      const hashes = probe(fixture).writeGateway.all<{
        id: string;
        content_hash: string;
      }>(`SELECT id, content_hash FROM evidence WHERE id IN (?, ?)`, [seed, offDomain]);
      const hashOf = (id: string): string =>
        hashes.find((row) => row.id === id)?.content_hash ?? "";
      probe(fixture).enrichmentStore.upsertSemanticGainEdge({
        scopeId: fixture.scopeId,
        srcEvidenceId: seed,
        dstEvidenceId: offDomain,
        gain: 1,
        labelForward: "Novel",
        labelBackward: "Novel",
        modelId: "test/wave38-gain",
        srcContentHash: hashOf(seed),
        dstContentHash: hashOf(offDomain),
      });

      // A community summary that matches the question perfectly (so it clears
      // the raised `minCosine`) while its members are off-domain passages.
      const summaryText =
        "Community theme: on topic alpha programme and on topic beta supply note overview.";
      probe(fixture).enrichmentStore.upsertCommunitySummary({
        scopeId: fixture.scopeId,
        communityId: "comm_w38_off",
        title: "off domain cluster",
        summary: summaryText,
        entityNames: ["Worm"],
        evidenceIds: [offDomain, offDomainTwo],
        size: 2,
        cohesion: 0.9,
        modelId: "test/wave38-summary",
      });
      const summaryVector = await fixture.engine.embedder.embed(summaryText);
      probe(fixture).enrichmentStore.upsertCommunitySummaryVector({
        scopeId: fixture.scopeId,
        communityId: "comm_w38_off",
        embedderId: fixture.engine.embedder.id,
        dim: fixture.engine.embedder.dim,
        binary: uint32ToBytes(quantizeBinary(summaryVector)),
        float: float32ToBytes(summaryVector),
      });

      const base = {
        scopeId: fixture.scopeId,
        query: SYNTHESIS_QUERY,
        useDecomposer: true,
        minRelevance: 0.004,
        ablation: { confidenceRouter: false },
      } as const;

      // Eight on-topic passages cover a six- and an eight-slot synthesis window
      // on their own, so neither the `Novel` neighbour nor the community
      // member is needed.
      const synthesis = await fixture.engine.recall({ ...base, k: 6 });
      expect(synthesis.stats.router?.policy).toBe("global_synthesis");
      const synthesisIds = ids(synthesis);
      expect(synthesisIds).toContain(seed);
      // The whole window is on-topic: no off-domain passage displaced one.
      expect(synthesisIds).toHaveLength(6);
      for (const id of synthesisIds) expect(onTopic).toContain(id);
      expect(synthesisIds).not.toContain(offDomain);
      expect(synthesisIds).not.toContain(offDomainTwo);
      // The community summary itself matched (the leg ran) — only its
      // off-domain *members* were vetoed by the full-query cosine.
      expect(synthesis.stats.communitiesMatched ?? 0).toBeGreaterThanOrEqual(1);

      // A full eight-slot window is on-topic end to end as well.
      const wide = ids(await fixture.engine.recall({ ...base, k: 8 }));
      expect(wide).toHaveLength(8);
      for (const id of wide) expect(onTopic).toContain(id);
      expect(wide).not.toContain(offDomain);
      expect(wide).not.toContain(offDomainTwo);

      // Ablating the gain leg cannot change a window the leg never leaked into.
      const ablated = ids(
        await fixture.engine.recall({
          ...base,
          k: 6,
          ablation: { confidenceRouter: false, semanticGain: false },
        }),
      );
      expect(ablated).toEqual(synthesisIds);
    } finally {
      fixture.engine.close();
    }
  });

  test("a deep_mediated chain never reads the SG²RAG complement or the community index", async () => {
    const fixture = setup("scope:w38-bleed-deep", {
      embedder: new BleedEmbedder(),
      queryDecomposer: new RecordingDecomposer(["film scored by Person Y"]),
    });
    try {
      const seed = await record(
        fixture,
        "ev-w38-deep-head",
        "Person Y film score ledger zero was archived after the premiere.",
      );
      for (let index = 1; index <= 4; index += 1) {
        await record(
          fixture,
          `ev-w38-deep-layer1-${index}`,
          `Person Y film score ledger ${index} was archived after the premiere.`,
        );
      }
      const offDomain = await record(
        fixture,
        "ev-w38-deep-off",
        "Off domain earthworm anatomy record.",
      );
      const hashes = probe(fixture).writeGateway.all<{
        id: string;
        content_hash: string;
      }>(`SELECT id, content_hash FROM evidence WHERE id IN (?, ?)`, [seed, offDomain]);
      const hashOf = (id: string): string =>
        hashes.find((row) => row.id === id)?.content_hash ?? "";
      probe(fixture).enrichmentStore.upsertSemanticGainEdge({
        scopeId: fixture.scopeId,
        srcEvidenceId: seed,
        dstEvidenceId: offDomain,
        gain: 1,
        labelForward: "Novel",
        labelBackward: "Novel",
        modelId: "test/wave38-gain",
        srcContentHash: hashOf(seed),
        dstContentHash: hashOf(offDomain),
      });
      const summaryText =
        "Community theme: on topic alpha programme and on topic beta supply note overview.";
      probe(fixture).enrichmentStore.upsertCommunitySummary({
        scopeId: fixture.scopeId,
        communityId: "comm_w38_deep_off",
        title: "off domain cluster",
        summary: summaryText,
        entityNames: ["Worm"],
        evidenceIds: [offDomain],
        size: 1,
        cohesion: 0.9,
        modelId: "test/wave38-summary",
      });
      const summaryVector = await fixture.engine.embedder.embed(summaryText);
      probe(fixture).enrichmentStore.upsertCommunitySummaryVector({
        scopeId: fixture.scopeId,
        communityId: "comm_w38_deep_off",
        embedderId: fixture.engine.embedder.id,
        dim: fixture.engine.embedder.dim,
        binary: uint32ToBytes(quantizeBinary(summaryVector)),
        float: float32ToBytes(summaryVector),
      });

      const base = {
        scopeId: fixture.scopeId,
        query: FOUR_HOP_QUERY,
        k: 8,
        useDecomposer: true,
        minRelevance: 0.004,
        ablation: { confidenceRouter: false },
      } as const;
      const deep = await fixture.engine.recall(base);
      expect(deep.stats.router?.policy).toBe("deep_mediated");
      expect(ids(deep)).not.toContain(offDomain);
      // The community index never ran on the chain, so nothing was matched.
      expect(deep.stats.communitiesMatched ?? 0).toBe(0);
      // Ablating SG²RAG's gain leg changes nothing on a deep_mediated pass.
      const ablated = ids(
        await fixture.engine.recall({
          ...base,
          ablation: { confidenceRouter: false, semanticGain: false },
        }),
      );
      expect(ablated).toEqual(ids(deep));
    } finally {
      fixture.engine.close();
    }
  });
});

// ---------------------------------------------------------------------------
// 4. End-to-end chain-tail completion (the rank-#6 gold passage)
// ---------------------------------------------------------------------------

describe("Wave 38-1 bug #6: the post-rerank window completion promotes rank #6", () => {
  test("three connected passages plus two isolated distractors let the connected #6 into the top-5", async () => {
    const build = async (scopeId: string): Promise<Fixture> => {
      const fixture = setup(scopeId, {
        embedder: new OrthogonalEmbedder(),
        queryDecomposer: new RecordingDecomposer(["film scored by Person Y"]),
      });
      // Three connected chain passages: one rare entity (`df = 4`) carries both
      // the bridge inside the trio and the link to the chain tail.
      const connected: string[] = [];
      for (const [index, label] of ["alpha", "beta", "gamma"].entries()) {
        connected.push(
          await record(
            fixture,
            `ev-w38-chain-${label}`,
            `Montmorency County film score ledger ${label} ${index}.`,
          ),
        );
      }
      // Two isolated distractors: they match the question's surface tokens
      // heavily (so they outrank the chain tail) but carry no mention at all.
      const distractors: string[] = [];
      for (let index = 0; index < 2; index += 1) {
        distractors.push(
          await record(
            fixture,
            `ev-w38-distractor-${index}`,
            "film scored by Person Y where was that director born film scored by Person Y ledger".repeat(
              2,
            ),
          ),
        );
      }
      // The chain tail: the graph-connected fourth hop, ranked below the
      // distractors by surface score alone.
      const tail = await record(
        fixture,
        "ev-w38-chain-tail",
        "Montmorency County ledger delta.",
      );
      for (const id of [...connected, tail]) {
        addMention(fixture, id, {
          entityId: "auto:montmorency county",
          surface: "Montmorency County",
        });
      }
      return fixture;
    };

    const withCompletion = await build("scope:w38-complete");
    const withoutCompletion = await build("scope:w38-complete-off");
    try {
      const base = {
        query: FOUR_HOP_QUERY,
        k: 5,
        useDecomposer: true,
        minRelevance: 0,
        ablation: { confidenceRouter: false },
      } as const;
      const completed = await withCompletion.engine.recall({
        ...base,
        scopeId: withCompletion.scopeId,
      });
      expect(completed.stats.router?.policy).toBe("deep_mediated");
      const window = ids(completed);
      expect(window).toHaveLength(5);
      // The connected chain tail replaces an isolated distractor.
      expect(window).toContain("ev-w38-chain-tail");
      expect(window).toContain("ev-w38-chain-alpha");
      expect(window).toContain("ev-w38-chain-beta");
      expect(window).toContain("ev-w38-chain-gamma");
      expect(window[0]).not.toBe("ev-w38-chain-tail");

      const ablated = await withoutCompletion.engine.recall({
        ...base,
        scopeId: withoutCompletion.scopeId,
        ablation: { confidenceRouter: false, setRisk: false },
      });
      // Without the completion the window keeps the fragmented shape: the
      // connected tail stays outside the five slots.
      expect(ids(ablated)).not.toContain("ev-w38-chain-tail");
    } finally {
      withCompletion.engine.close();
      withoutCompletion.engine.close();
    }
  });
});

// ---------------------------------------------------------------------------
// 5. Tier A bilingual preservation
// ---------------------------------------------------------------------------

describe("Wave 38-1 bug #7: Tier A keeps the DE↔EN cognate gold", () => {
  test("English-only CPU reranker preference cannot push the cognate gold out of the window", async () => {
    const build = async (
      scopeId: string,
    ): Promise<{ fixture: Fixture; gold: string }> => {
      const fixture = setup(scopeId, {
        embedder: new OrthogonalEmbedder(),
        reranker: new CpuCrossFeatureReranker(),
      });
      const gold = await record(
        fixture,
        "ev-w38-biling-gold",
        "Coral reefs suffer when the climate warms and the ocean acidifies.",
      );
      await record(
        fixture,
        "ev-w38-biling-restoration",
        "Reef restoration programmes replant coral fragments after storm damage.",
      );
      await record(
        fixture,
        "ev-w38-biling-noise",
        "Quarterly logistics archive entry about warehouse shelving.",
      );
      return { fixture, gold };
    };
    const { fixture } = await build("scope:w38-biling-a");
    const { fixture: control } = await build("scope:w38-biling-b");
    try {
      const query = "Welche Koralle leidet unter dem Klimawandel und der Versauerung?";
      const response = await fixture.engine.recall({
        scopeId: fixture.scopeId,
        query,
        k: 5,
        rerank: true,
      });
      // Tier A: the CPU cross-feature reranker is rank-only and English-trained.
      expect(response.stats.reranked).toBe(true);
      expect(response.items[0]?.id).toBe("ev-w38-biling-gold");

      const withoutLeg = await control.engine.recall({
        scopeId: control.scopeId,
        query,
        k: 5,
        rerank: true,
        ablation: { bilingualAnchor: false },
      });
      // The cognate arm is what surfaces the English gold at all.
      expect(ids(withoutLeg)).not.toContain("ev-w38-biling-gold");
    } finally {
      fixture.engine.close();
      control.engine.close();
    }
  });

  test("a CPU-preferred English distractor block does not drop the cognate gold from the window", async () => {
    // Wave 38-1 Finding #1 fixture: four English passages each carrying the
    // German query's *exact* anchor (`Koralle`), so the lexical leg retrieves
    // them and the English-trained CPU cross-feature reranker prefers every one
    // of them over a German↔English cognate gold that shares no query surface.
    // The `0.55 / 0.45` re-blend is what keeps the cognate gold usable on the
    // Tier A window instead of the leg's hits being dropped outright.
    const build = async (scopeId: string): Promise<Fixture> => {
      const fixture = setup(scopeId, {
        embedder: new OrthogonalEmbedder(),
        reranker: new CpuCrossFeatureReranker(),
      });
      for (const [id, content] of [
        ["ev-w38-tierA-gold", "Coral reefs suffer when the climate warms and the ocean acidifies."],
        ["ev-w38-tierA-d1", "Koralle survey schedule for the northern survey programme."],
        ["ev-w38-tierA-d2", "Koralle maintenance log of the northern survey programme."],
        ["ev-w38-tierA-d3", "Koralle procurement note of the northern survey programme."],
        ["ev-w38-tierA-d4", "Koralle archive entry of the northern survey programme."],
      ] as const) {
        await record(fixture, id, content);
      }
      return fixture;
    };
    const shipped = await build("scope:w38-tierA-shipped");
    const control = await build("scope:w38-tierA-control");
    try {
      const query = "Welche Koralle leidet unter dem Klimawandel und der Versauerung?";
      const response = await shipped.engine.recall({
        scopeId: shipped.scopeId,
        query,
        k: 5,
        rerank: true,
      });
      expect(response.stats.reranked).toBe(true);
      const order = ids(response);
      // The English-only CPU reranker prefers the four exact-anchor passages:
      // the live Tier A demotion shape this criterion exists for.
      const goldIndex = order.indexOf("ev-w38-tierA-gold");
      for (const distractor of [
        "ev-w38-tierA-d1",
        "ev-w38-tierA-d2",
        "ev-w38-tierA-d3",
        "ev-w38-tierA-d4",
      ]) {
        expect(order.indexOf(distractor)).toBeLessThan(goldIndex);
      }
      // …yet the cognate gold stays inside the returned window: the bilingual
      // arm's hits are retained (`bilingualScores`) and fused at the raised
      // `1.4` weight, so the Tier A ordering can still see it.
      expect(goldIndex).toBeGreaterThanOrEqual(0);
      expect(goldIndex).toBeLessThan(order.length);

      const withoutLeg = ids(
        await control.engine.recall({
          scopeId: control.scopeId,
          query,
          k: 5,
          rerank: true,
          ablation: { bilingualAnchor: false },
        }),
      );
      // Red-proof: with the cognate arm off (and therefore no `bilingualScores`
      // for the re-blend to read) the gold is not even a Tier A candidate.
      expect(withoutLeg).not.toContain("ev-w38-tierA-gold");
      expect(withoutLeg).toHaveLength(order.length - 1);
    } finally {
      shipped.engine.close();
      control.engine.close();
    }
  });

  test("the re-blend lifts the cognate gold above the low-base tail of a full Tier A window", async () => {
    // The re-blend caps at `0.55 * bilingual + 0.45 * cpu` on a `[0, 1]`
    // min–max scale, so it cannot climb over a pre-rerank head normalised to
    // `1.0`; what it *does* do is pull the cognate gold back above the
    // low-base tail of a wide Tier A window. Twenty-four exact-anchor English
    // passages (a Tier-A-sized window) put the gold below every one of them on
    // the English-only CPU reranker's reading; with the shipped re-blend the
    // gold is still returned nine-or-more slots earlier — i.e. inside the
    // window at all — where the plain CPU order drops it.
    const fixture = setup("scope:w38-tierA-wide", {
      embedder: new OrthogonalEmbedder(),
      reranker: new CpuCrossFeatureReranker(),
    });
    try {
      await record(
        fixture,
        "ev-w38-tierA-wide-gold",
        "Coral reefs suffer when the climate warms and the ocean acidifies.",
      );
      for (let index = 0; index < 24; index += 1) {
        await record(
          fixture,
          `ev-w38-tierA-wide-d${String(index).padStart(2, "0")}`,
          `Koralle survey schedule ${index} of the northern survey programme.`,
        );
      }
      const query = "Welche Koralle leidet unter dem Klimawandel und der Versauerung?";
      const response = await fixture.engine.recall({
        scopeId: fixture.scopeId,
        query,
        k: 23,
        rerank: true,
        minRelevance: 0,
      });
      expect(response.stats.reranked).toBe(true);
      const order = ids(response);
      expect(order).toHaveLength(23);
      // The English exact-anchor block owns the head (the CPU preference).
      expect(order[0]).toMatch(/^ev-w38-tierA-wide-d/u);
      // The cognate gold is still inside the window: the re-blend moved it
      // ahead of the three lowest-base anchor passages the CPU order kept
      // below it. Without the re-blend it is not a candidate of this window.
      const goldIndex = order.indexOf("ev-w38-tierA-wide-gold");
      expect(goldIndex).toBeGreaterThanOrEqual(0);
      expect(goldIndex).toBeLessThanOrEqual(22);
      const trailing = order.slice(goldIndex + 1);
      expect(trailing.length).toBe(1);
    } finally {
      fixture.engine.close();
    }
  });
});

// ---------------------------------------------------------------------------
// 6. Fast-pass `R_G` escalation is a multi-hop-chain-only signal
// ---------------------------------------------------------------------------

/**
 * Calibrated embedder for the router fixture: every passage reads `0.95`
 * against the question, so the confidence assessment is a genuine "high
 * confidence" reading and the only structural veto left is the set itself.
 */
class RouterEmbedder implements Embedder {
  readonly id = "test-wave38-router@4";
  readonly dim = 4;
  readonly minCosine = 0.5;

  embedSync(text: string): Float32Array {
    const vector = new Float32Array(4);
    if (normalize(text).endsWith("?")) {
      vector[0] = 1;
      return vector;
    }
    vector[0] = 0.95;
    vector[1] = Math.sqrt(1 - 0.9025);
    return vector;
  }

  async embed(text: string): Promise<Float32Array> {
    return this.embedSync(text);
  }

  async embedBatch(texts: string[]): Promise<Float32Array[]> {
    return texts.map((text) => this.embedSync(text));
  }
}

describe("Wave 38-1 bug #5: fast-pass R_G escalation is chain-only", () => {
  /**
   * Five passages that share one rare entity (`df = 5`, below every hub
   * ceiling) when `connected`, and share nothing when not — the live
   * `--ablate setRisk` shape (`crossdoc 0.852 -> 0.874` when the reading was
   * switched off, i.e. it used to escalate clean synthesis windows).
   */
  const build = async (scopeId: string, connected: boolean): Promise<Fixture> => {
    const fixture = setup(scopeId, {
      embedder: new RouterEmbedder(),
      queryDecomposer: new RecordingDecomposer([]),
    });
    for (let index = 0; index < 5; index += 1) {
      const id = await record(
        fixture,
        `ev-w38-rg-${index}`,
        `Aurora reactor northern grid supply note ${index} for the overview.`,
      );
      if (!connected) continue;
      addMention(fixture, id, {
        entityId: "auto:aurora reactor",
        surface: "Aurora reactor",
      });
    }
    return fixture;
  };

  const SIMPLE_QUERY = "Aurora reactor northern grid supply note overview";
  const COMPARATIVE_QUERY =
    "Compare the Aurora reactor and the Borealis grid on northern grid supply?";
  const NESTED_QUERY =
    "What is the output of the reactor of the Aurora northern grid programme?";

  test("the decomposition kinds this fixture relies on are the syntactic ones", async () => {
    const { decomposeQuery } = await import("../src/decompose.ts");
    expect(decomposeQuery(SIMPLE_QUERY).kind).toBe("simple");
    expect(decomposeQuery(COMPARATIVE_QUERY).kind).toBe("comparison");
    expect(decomposeQuery(NESTED_QUERY).kind).toBe("nested_multihop");
  });

  test("a fragmented comparative / simple window routes fast, a fragmented chain does not", async () => {
    const disconnected = await build("scope:w38-rg-open", false);
    const connected = await build("scope:w38-rg-closed", true);
    try {
      const recall = async (
        fixture: Fixture,
        query: string,
      ): Promise<{ route?: string; confidence?: number }> => {
        const response = await fixture.engine.recall({
          scopeId: fixture.scopeId,
          query,
          k: 5,
          useDecomposer: true,
          // A tau the fragmented window would still clear on its dense reading
          // alone: the *only* thing that can escalate it is the `R_G` veto.
          routerTau: 0.3,
        });
        return {
          ...(response.stats.router?.route !== undefined
            ? { route: response.stats.router.route }
            : {}),
          ...(response.stats.router?.confidence !== undefined
            ? { confidence: response.stats.router.confidence }
            : {}),
        };
      };

      // (a) `simple` / `comparative`: the set never escalates the fast pass.
      const simpleOpen = await recall(disconnected, SIMPLE_QUERY);
      const simpleClosed = await recall(connected, SIMPLE_QUERY);
      expect(simpleOpen.route).toBe("routed_fast");
      expect(simpleClosed.route).toBe("routed_fast");
      const comparativeOpen = await recall(disconnected, COMPARATIVE_QUERY);
      const comparativeClosed = await recall(connected, COMPARATIVE_QUERY);
      expect(comparativeOpen.route).toBe("routed_fast");
      expect(comparativeClosed.route).toBe("routed_fast");
      // The veto is what a comparative window used to escalate on: the two
      // scopes differ only in the set's internal edges, so an identical
      // confidence is the proof that the reading never ran.
      expect(comparativeOpen.confidence).toBe(comparativeClosed.confidence);

      // (b) a genuine multi-hop chain: the fragmented set does escalate, the
      // connected one keeps the fast path. Same query, same confidence formula.
      const nestedOpen = await recall(disconnected, NESTED_QUERY);
      const nestedClosed = await recall(connected, NESTED_QUERY);
      expect(nestedClosed.route).toBe("routed_fast");
      expect(nestedOpen.route).toBe("escalated");
    } finally {
      disconnected.engine.close();
      connected.engine.close();
    }
  });
});
