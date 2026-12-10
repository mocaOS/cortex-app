/**
 * Wave 28-1C — provenance-conditioned 2-hop passage-chain scoring.
 *
 * Ontology-RAG Lemma 1 (arXiv:2612.05414) scores the second hop again against a
 * bridge-conditioned view of the query; SHREK (arXiv:2611.35414) scores the
 * joint `p1 (+) p2` concatenation at strictly depth 2. These tests pin the
 * contract that makes the lift safe to ship on every tier:
 *
 * - provenance is a hard gate (both endpoints verified, quoted source sentence,
 *   never a bare `co_occurs` relation edge, never a self-loop);
 * - enumeration is deterministic (`priorScore DESC`, then `chainId ASC`) and
 *   capped at `maxChains`;
 * - scoring is one batched reranker call for `2 * M` documents, capped at
 *   `2 * k`, and issues zero calls when there are no chains;
 * - cross-encoder outputs are calibrated as pure probabilities: no
 *   within-batch min-max spread may inflate a batch of irrelevant chains, and
 *   a high-scoring `p1` never leaks its own score onto an unverified `p2`;
 * - a second-hop passage that is demoted in isolation is lifted once its
 *   predecessor's bridging sentence is in the same cross-encoder input, on both
 *   a GPU-style mock and the real `CpuCrossFeatureReranker` (zero sockets);
 * - `applyChainScoreLifts` never lowers a passage whose single-hop score
 *   already beat the chain's combined score.
 */

import { describe, expect, test } from "bun:test";

import { CpuCrossFeatureReranker } from "../src/cpu-reranker.ts";
import {
  applyChainScoreLifts,
  CHAIN_LIFT_WEIGHT,
  enumerateChains,
  formatBridgingContext,
  HOP_CHAIN_DEPTH,
  LEMMA1_BRIDGE_DISCOUNT,
  scoreChains,
  SINGLE_PASSAGE_WEIGHT,
  type ChainBridgeKind,
  type ChainPassage,
  type ChainProvenanceEdge,
  type HopChain,
  type ScoredChain,
} from "../src/hop-chain.ts";
import type { RerankResult, Reranker } from "../src/reranker.ts";

const QUERY = "who approved the lidar redesign and where did the 180k sensor budget go";

const DECISION =
  "Decision 2026-03-04: the lidar redesign was approved by the systems board, " +
  "and 180k of the sensor budget was reallocated to the autonomy team.";
const SUCCESSOR =
  "The reallocated 180k now funds the new sensor program, which ships in the autumn release.";
const BYSTANDER = "The autumn release train was announced in the quarterly newsletter.";

const QUERY_TERMS = ["lidar", "redesign", "approved", "180k", "budget"] as const;

function makePassage(
  id: string,
  content: string,
  singleScore: number,
  title?: string,
): ChainPassage {
  return { id, ...(title === undefined ? {} : { title }), content, singleScore };
}

function makeEdge(
  overrides: Partial<ChainProvenanceEdge> & { srcPassageId: string; dstPassageId: string },
): ChainProvenanceEdge {
  return {
    bridgeKind: "relation_grounded",
    bridgeEntityId: "ent:lidar-redesign",
    bridgeEntityName: "lidar redesign",
    predicate: "approved_by",
    srcSentence: "The lidar redesign was approved by the systems board on 2026-03-04.",
    srcProvenanceOk: true,
    dstProvenanceOk: true,
    ...overrides,
  };
}

interface MockGpuReranker extends Reranker {
  calls: string[][];
}

/**
 * GPU-shaped cross-encoder stub. Scores query-term coverage, then adds the
 * cross-passage evidence bonus **only** when a single input carries both the
 * predecessor's decision sentence and the successor's funded program. That is
 * exactly what a real 2-hop cross-encoder can see and a single-passage one
 * cannot.
 */
function makeMockGpuReranker(): MockGpuReranker {
  const calls: string[][] = [];
  return {
    id: "rerank:mock-gpu",
    mode: "gpu",
    calls,
    async rerank(_query: string, documents: string[]): Promise<RerankResult[]> {
      calls.push([...documents]);
      const results = documents.map((document, index) => {
        const lower = document.toLowerCase();
        let score = 0;
        for (const term of QUERY_TERMS) {
          if (lower.includes(term)) score += 0.1;
        }
        if (lower.includes("approved by the systems board") && lower.includes("new sensor program")) {
          score += 0.55;
        }
        return { index, score: Math.min(1, score) };
      });
      results.sort((a, b) => b.score - a.score || a.index - b.index);
      return results;
    },
  };
}

function buildChain(input: {
  srcPassageId: string;
  dstPassageId: string;
  bridgeEntityId?: string;
  bridgeContext?: string;
  srcExcerpt: string;
  dstExcerpt: string;
  bridgeKind?: ChainBridgeKind;
}): HopChain {
  const entity = input.bridgeEntityId ?? "ent:lidar-redesign";
  const kind = input.bridgeKind ?? "relation_grounded";
  return {
    chainId: `${input.srcPassageId}->${entity}->${input.dstPassageId}`,
    srcPassageId: input.srcPassageId,
    dstPassageId: input.dstPassageId,
    bridgeKind: kind,
    bridgeEntityId: entity,
    bridgeEntityName: "lidar redesign",
    ...(kind === "relation_grounded" ? { predicate: "approved_by" } : {}),
    bridgeContext:
      input.bridgeContext ?? "Lidar decision: the systems board approved the lidar redesign.",
    srcTitle: "Lidar decision",
    srcExcerpt: input.srcExcerpt,
    dstExcerpt: input.dstExcerpt,
    priorScore: 0.5,
  };
}

function makeScored(chain: HopChain, combinedDstScore: number): ScoredChain {
  return {
    chain,
    lemma1Score: combinedDstScore,
    shrekChainScore: combinedDstScore,
    rawChainScore: combinedDstScore,
    combinedDstScore,
    combinedSrcScore: combinedDstScore,
  };
}

describe("hop-chain constants", () => {
  test("depth is strictly 2 with the published bridge discount and lift weights", () => {
    expect(HOP_CHAIN_DEPTH).toBe(2);
    expect(LEMMA1_BRIDGE_DISCOUNT).toBe(0.95);
    expect(CHAIN_LIFT_WEIGHT).toBe(0.6);
    expect(SINGLE_PASSAGE_WEIGHT).toBe(0.4);
    expect(CHAIN_LIFT_WEIGHT + SINGLE_PASSAGE_WEIGHT).toBeCloseTo(1, 10);
  });
});

describe("formatBridgingContext", () => {
  test("builds `title: sentence` and annotates a short sentence that omits the bridge", () => {
    const context = formatBridgingContext(
      "Lidar decision",
      "The systems board approved the change.",
      "lidar redesign",
      "approved_by",
    );
    expect(context.startsWith("Lidar decision: The systems board approved the change.")).toBe(true);
    expect(context).toContain("(lidar redesign / approved_by)");
  });

  test("does not annotate when the sentence already names the bridge entity", () => {
    const context = formatBridgingContext(
      "Lidar decision",
      "The board approved the lidar redesign.",
      "lidar redesign",
      "approved_by",
    );
    expect(context).toBe("Lidar decision: The board approved the lidar redesign.");
    expect(context).not.toContain("(");
  });

  test("caps long context cleanly at ~260 chars on a word boundary", () => {
    const longSentence = Array.from({ length: 60 }, () => "reallocation").join(" ");
    const context = formatBridgingContext("Lidar decision", longSentence);
    expect(context.length).toBeLessThanOrEqual(260);
    expect(context.length).toBeGreaterThan(200);
    expect(context.endsWith(" ")).toBe(false);
    expect(context).toBe(context.trimEnd());
    expect(context.startsWith("Lidar decision: reallocation")).toBe(true);
  });

  test("falls back to the sentence alone when no title is available", () => {
    expect(formatBridgingContext("", "  The board approved it.  ")).toBe(
      "The board approved it.",
    );
    expect(formatBridgingContext("", "", "lidar redesign", "approved_by")).toBe("");
  });
});

describe("enumerateChains provenance gates", () => {
  const passages = new Map<string, ChainPassage>([
    ["p1", makePassage("p1", DECISION, 0.5, "Lidar decision")],
    ["p2", makePassage("p2", SUCCESSOR, 0.1)],
  ]);

  test("drops edges with a failing endpoint provenance quote or empty source sentence", () => {
    const chains = enumerateChains({
      query: QUERY,
      seedPassageIds: ["p1"],
      passages,
      edges: [
        makeEdge({ srcPassageId: "p1", dstPassageId: "p2", srcProvenanceOk: false }),
        makeEdge({ srcPassageId: "p1", dstPassageId: "p2", dstProvenanceOk: false }),
        makeEdge({ srcPassageId: "p1", dstPassageId: "p2", srcSentence: "   " }),
      ],
      maxChains: 10,
    });
    expect(chains).toEqual([]);
  });

  test("never chains a bare co_occurs relation_grounded edge", () => {
    const bare = enumerateChains({
      query: QUERY,
      seedPassageIds: ["p1"],
      passages,
      edges: [
        makeEdge({ srcPassageId: "p1", dstPassageId: "p2", predicate: "co_occurs" }),
        makeEdge({ srcPassageId: "p1", dstPassageId: "p2", predicate: "cooccurs" }),
        makeEdge({ srcPassageId: "p1", dstPassageId: "p2", predicate: "  " }),
        makeEdge({ srcPassageId: "p1", dstPassageId: "p2", predicate: undefined }),
      ],
      maxChains: 10,
    });
    expect(bare).toEqual([]);

    const grounded = enumerateChains({
      query: QUERY,
      seedPassageIds: ["p1"],
      passages,
      edges: [makeEdge({ srcPassageId: "p1", dstPassageId: "p2" })],
      maxChains: 10,
    });
    expect(grounded.length).toBe(1);
  });

  test("both bridge kinds form valid depth-2 chains with deterministic ids", () => {
    for (const kind of ["subject_mention", "relation_grounded"] as const) {
      const chains = enumerateChains({
        query: QUERY,
        seedPassageIds: ["p1"],
        passages,
        edges: [
          makeEdge({
            srcPassageId: "p1",
            dstPassageId: "p2",
            bridgeKind: kind,
            predicate: kind === "relation_grounded" ? "approved_by" : undefined,
          }),
        ],
        maxChains: 4,
      });
      expect(chains.length).toBe(1);
      const chain = chains[0];
      expect(chain?.chainId).toBe("p1->ent:lidar-redesign->p2");
      expect(chain?.bridgeKind).toBe(kind);
      expect(chain?.bridgeContext.startsWith("Lidar decision:")).toBe(true);
      expect(chain?.srcExcerpt.length).toBeGreaterThan(0);
      expect(chain?.dstExcerpt).toBe(SUCCESSOR);
    }
  });

  test("skips self-loops, non-seed sources and missing passages", () => {
    const chains = enumerateChains({
      query: QUERY,
      seedPassageIds: ["p1"],
      passages,
      edges: [
        makeEdge({ srcPassageId: "p1", dstPassageId: "p1" }),
        makeEdge({ srcPassageId: "p2", dstPassageId: "p1" }),
        makeEdge({ srcPassageId: "p1", dstPassageId: "p9" }),
      ],
      maxChains: 10,
    });
    expect(chains).toEqual([]);
  });

  test("deduplicates by passage pair keeping the highest-prior bridge", () => {
    const chains = enumerateChains({
      query: QUERY,
      seedPassageIds: ["p1"],
      passages,
      edges: [
        makeEdge({ srcPassageId: "p1", dstPassageId: "p2", bridgeEntityId: "ent:low", priorWeight: 0.5 }),
        makeEdge({ srcPassageId: "p1", dstPassageId: "p2", bridgeEntityId: "ent:high", priorWeight: 2 }),
      ],
      maxChains: 10,
    });
    expect(chains.length).toBe(1);
    expect(chains[0]?.bridgeEntityId).toBe("ent:high");
  });

  test("prefers relation_grounded over subject_mention and sorts priorScore DESC", () => {
    const multi = new Map<string, ChainPassage>([
      ["p1", makePassage("p1", DECISION, 0.5, "Lidar decision")],
      ["p2", makePassage("p2", SUCCESSOR, 0.2)],
      ["p3", makePassage("p3", BYSTANDER, 0.9)],
    ]);
    const chains = enumerateChains({
      query: QUERY,
      seedPassageIds: ["p1"],
      passages: multi,
      edges: [
        makeEdge({
          srcPassageId: "p1",
          dstPassageId: "p2",
          bridgeEntityId: "ent:weak",
          bridgeKind: "subject_mention",
          predicate: undefined,
        }),
        makeEdge({
          srcPassageId: "p1",
          dstPassageId: "p3",
          bridgeEntityId: "ent:strong",
          bridgeKind: "relation_grounded",
          predicate: "funded_by",
        }),
      ],
      maxChains: 10,
    });
    expect(chains.map((chain) => chain.bridgeEntityId)).toEqual(["ent:strong", "ent:weak"]);
    expect(chains.length).toBe(2);
    expect(chains[0]?.priorScore).toBeGreaterThan(chains[1]?.priorScore ?? 0);
  });

  test("orders equal priors by chainId ASC and repeats deterministically", () => {
    const multi = new Map<string, ChainPassage>([
      ["p1", makePassage("p1", DECISION, 0.4, "Lidar decision")],
      ["p2", makePassage("p2", SUCCESSOR, 0.4)],
      ["p3", makePassage("p3", BYSTANDER, 0.4)],
    ]);
    const edges = [
      makeEdge({ srcPassageId: "p1", dstPassageId: "p3", bridgeEntityId: "ent:a", bridgeKind: "subject_mention", predicate: undefined }),
      makeEdge({ srcPassageId: "p1", dstPassageId: "p2", bridgeEntityId: "ent:a", bridgeKind: "subject_mention", predicate: undefined }),
    ];
    const first = enumerateChains({
      query: QUERY,
      seedPassageIds: ["p1"],
      passages: multi,
      edges,
      maxChains: 10,
    });
    const second = enumerateChains({
      query: QUERY,
      seedPassageIds: ["p1"],
      passages: multi,
      edges: [...edges].reverse(),
      maxChains: 10,
    });
    expect(first.map((chain) => chain.chainId)).toEqual([
      "p1->ent:a->p2",
      "p1->ent:a->p3",
    ]);
    expect(second).toEqual(first);
  });

  test("caps at maxChains and returns empty for zero or missing seeds", () => {
    const chains = enumerateChains({
      query: QUERY,
      seedPassageIds: ["p1"],
      passages,
      edges: [makeEdge({ srcPassageId: "p1", dstPassageId: "p2" })],
      maxChains: 0,
    });
    expect(chains).toEqual([]);

    const seedless = enumerateChains({
      query: QUERY,
      seedPassageIds: [],
      passages,
      edges: [makeEdge({ srcPassageId: "p1", dstPassageId: "p2" })],
      maxChains: 5,
    });
    expect(seedless).toEqual([]);

    const multi = new Map<string, ChainPassage>([["p1", passages.get("p1")!]]);
    for (const id of ["p2", "p3", "p4"]) multi.set(id, makePassage(id, `${SUCCESSOR} ${id}`, 0.1));
    const capped = enumerateChains({
      query: QUERY,
      seedPassageIds: ["p1"],
      passages: multi,
      edges: ["p2", "p3", "p4"].map((dst) =>
        makeEdge({ srcPassageId: "p1", dstPassageId: dst }),
      ),
      maxChains: 2,
    });
    expect(capped.length).toBe(2);
  });

  test("honours maxExcerptChars when excerpting long passages", () => {
    const long = new Map<string, ChainPassage>([
      ["p1", makePassage("p1", `${DECISION} ${"filler sentence ".repeat(400)}`, 0.5, "Lidar decision")],
      ["p2", makePassage("p2", `${SUCCESSOR} ${"filler sentence ".repeat(400)}`, 0.1)],
    ]);
    const chains = enumerateChains({
      query: QUERY,
      seedPassageIds: ["p1"],
      passages: long,
      edges: [makeEdge({ srcPassageId: "p1", dstPassageId: "p2" })],
      maxChains: 4,
      maxExcerptChars: 120,
    });
    expect(chains.length).toBe(1);
    expect(chains[0]?.srcExcerpt.length).toBeLessThanOrEqual(120);
    expect(chains[0]?.dstExcerpt.length).toBeLessThanOrEqual(120);
  });
});

describe("scoreChains leakage and caps", () => {
  test("zero chains means zero reranker calls", async () => {
    const reranker = makeMockGpuReranker();
    const scored = await scoreChains({
      query: QUERY,
      chains: [],
      passages: new Map(),
      singleRerankScores: new Map(),
      reranker,
      k: 5,
    });
    expect(scored).toEqual([]);
    expect(reranker.calls.length).toBe(0);
  });

  test("caps candidates at 2 * k and keeps one batched call of 2 * M docs", async () => {
    const chains = ["p2", "p3", "p4", "p5", "p6"].map((dst) =>
      buildChain({
        srcPassageId: "p1",
        dstPassageId: dst,
        srcExcerpt: DECISION,
        dstExcerpt: SUCCESSOR,
      }),
    );
    const reranker = makeMockGpuReranker();
    const scored = await scoreChains({
      query: QUERY,
      chains,
      passages: new Map(),
      singleRerankScores: new Map(),
      reranker,
      k: 1,
    });
    expect(scored.length).toBe(2);
    expect(reranker.calls.length).toBe(1);
    expect(reranker.calls[0]?.length).toBe(4);
    expect(scored[0]?.chain.dstPassageId).toBe("p2");
  });

  test("sorts deterministically by combinedDstScore DESC then chainId ASC", async () => {
    const chains = [
      buildChain({ srcPassageId: "p1", dstPassageId: "p3", srcExcerpt: DECISION, dstExcerpt: SUCCESSOR }),
      buildChain({ srcPassageId: "p1", dstPassageId: "p2", srcExcerpt: DECISION, dstExcerpt: SUCCESSOR }),
    ];
    const input = {
      query: QUERY,
      chains,
      passages: new Map<string, ChainPassage>(),
      singleRerankScores: new Map([["p1", 0.5]]),
      reranker: makeMockGpuReranker(),
      k: 10,
    };
    const first = await scoreChains(input);
    const second = await scoreChains(input);
    // Identical documents score identically, so chainId ASC decides.
    expect(first.map((entry) => entry.chain.chainId)).toEqual([
      "p1->ent:lidar-redesign->p2",
      "p1->ent:lidar-redesign->p3",
    ]);
    expect(second).toEqual(first);
  });
});

describe("scoreChains anti-leakage (a high-scoring p1 must never lift a junk p2)", () => {
  /**
   * Fixed cross-encoder stub: everything scores `0.08` except documents that
   * carry the gold marker, which score `0.88`. That is the exact shape of the
   * Phase 3 forensics: the same predecessor, two successors, one real second
   * hop and one irrelevant neighbour.
   */
  function makeFixedScoreReranker(): { reranker: Reranker; calls: string[][] } {
    const calls: string[][] = [];
    return {
      calls,
      reranker: {
        id: "rerank:fixed-prob",
        mode: "gpu",
        async rerank(_query: string, documents: string[]): Promise<RerankResult[]> {
          calls.push([...documents]);
          return documents.map((document, index) => ({
            index,
            score: document.toLowerCase().includes("goldsecondhop") ? 0.88 : 0.08,
          }));
        },
      },
    };
  }

  test("an irrelevant neighbour keeps its single-hop score while a real 2nd hop is lifted", async () => {
    const goldDst = `${SUCCESSOR} goldsecondhop`;
    const passages = new Map<string, ChainPassage>([
      ["p1", makePassage("p1", DECISION, 0.98, "Lidar decision")],
      ["p2_junk", makePassage("p2_junk", BYSTANDER, 0.1)],
      ["p2_gold", makePassage("p2_gold", goldDst, 0.1)],
    ]);
    const chains = [
      buildChain({
        srcPassageId: "p1",
        dstPassageId: "p2_junk",
        srcExcerpt: DECISION,
        dstExcerpt: BYSTANDER,
      }),
      buildChain({
        srcPassageId: "p1",
        dstPassageId: "p2_gold",
        srcExcerpt: DECISION,
        dstExcerpt: goldDst,
      }),
    ];

    const { reranker, calls } = makeFixedScoreReranker();
    const singleScores = new Map([
      ["p1", 0.98],
      ["p2_junk", 0.1],
      ["p2_gold", 0.1],
    ]);
    const scored = await scoreChains({
      query: QUERY,
      chains,
      passages,
      singleRerankScores: singleScores,
      reranker,
      k: 5,
    });

    expect(calls.length).toBe(1);
    const junk = scored.find((entry) => entry.chain.dstPassageId === "p2_junk");
    const gold = scored.find((entry) => entry.chain.dstPassageId === "p2_gold");
    expect(junk).toBeDefined();
    expect(gold).toBeDefined();
    if (!junk || !gold) throw new Error("expected both chains to be scored");

    // Negative control: both chain families said 0.08, so the junk neighbour
    // carries no evidence. `p1`'s 0.98 must contribute exactly nothing, and
    // there is no within-batch spread to inflate 0.08 into 0.38+.
    expect(junk.lemma1Score).toBe(0.1);
    expect(junk.shrekChainScore).toBe(0.08);
    expect(junk.rawChainScore).toBe(0.1);
    expect(junk.combinedDstScore).toBe(0.1);
    expect(junk.combinedDstScore).toBeLessThan(0.2);
    expect(junk.combinedSrcScore).toBe(0.98);

    // Positive control: the same predecessor plus a genuinely relevant second
    // hop (0.88) is lifted far above the unchanged single-hop floor.
    expect(gold.shrekChainScore).toBe(0.88);
    expect(gold.combinedDstScore).toBeCloseTo(0.6 * 0.88 + 0.4 * 0.1, 10);
    expect(gold.combinedDstScore).toBeGreaterThan(0.55);
    expect(gold.combinedDstScore).toBeGreaterThan(junk.combinedDstScore + 0.4);

    // The lift map mirrors the same split.
    const lifted = applyChainScoreLifts(singleScores, scored);
    expect(lifted.get("p2_junk")).toBe(0.1);
    expect(lifted.get("p2_gold")).toBeCloseTo(gold.combinedDstScore, 10);
  });
});

describe("scoreChains on a GPU-style cross-encoder", () => {
  function buildFixture() {
    const passages = new Map<string, ChainPassage>([
      ["p1", makePassage("p1", DECISION, 0.5, "Lidar decision")],
      ["p2", makePassage("p2", SUCCESSOR, 0.1)],
      ["p3", makePassage("p3", BYSTANDER, 0.05)],
    ]);
    const edges = [
      makeEdge({ srcPassageId: "p1", dstPassageId: "p2" }),
      makeEdge({
        srcPassageId: "p1",
        dstPassageId: "p3",
        bridgeEntityId: "ent:release-train",
        bridgeEntityName: "autumn release",
        predicate: "announced_in",
        srcSentence: "The systems board approved the release schedule.",
      }),
    ];
    return { passages, edges };
  }

  test("a demoted second hop is lifted once paired with its predecessor sentence", async () => {
    const { passages, edges } = buildFixture();

    // Isolation: the successor alone keeps only its own query-term overlap.
    const isolation = makeMockGpuReranker();
    const isolated = await isolation.rerank(QUERY, [SUCCESSOR]);
    const isolatedScore = isolated[0]?.score ?? 0;
    expect(isolatedScore).toBeCloseTo(0.1, 5);

    const chains = enumerateChains({
      query: QUERY,
      seedPassageIds: ["p1"],
      passages,
      edges,
      maxChains: 10,
    });
    expect(chains.length).toBe(2);

    const reranker = makeMockGpuReranker();
    const scored = await scoreChains({
      query: QUERY,
      chains,
      passages,
      singleRerankScores: new Map([
        ["p1", 0.5],
        ["p2", isolatedScore],
        ["p3", 0.05],
      ]),
      reranker,
      k: 5,
    });

    // One single HTTP-shaped call carrying lemma-1 docs then SHREK joint docs.
    expect(reranker.calls.length).toBe(1);
    const docs = reranker.calls[0] ?? [];
    expect(docs.length).toBe(4);
    expect(docs[0]?.startsWith("[Bridge context — Lidar decision:")).toBe(true);
    expect(docs[0]).toContain(SUCCESSOR);
    expect(docs[2]).toContain("[Bridge: lidar redesign]");
    expect(docs[2]).toContain("approved by the systems board");
    expect(docs[2]).toContain("new sensor program");

    const top = scored[0];
    expect(top).toBeDefined();
    if (!top) throw new Error("expected a scored chain");
    expect(top.chain.dstPassageId).toBe("p2");
    // Lemma 1 bridged `p2` lifts well clear of its 0.1 in-isolation score.
    expect(top.lemma1Score).toBeGreaterThan(0.8);
    expect(top.lemma1Score).toBeGreaterThan(isolatedScore + 0.5);
    expect(top.shrekChainScore).toBeGreaterThan(0.99);
    expect(top.rawChainScore).toBeGreaterThan(0.99);
    // 0.60 * 1.0 + 0.40 * singleDst(0.1) — never `singleSrc` (0.5).
    expect(top.combinedDstScore).toBeCloseTo(0.64, 5);
    expect(top.combinedDstScore).toBeGreaterThan(isolatedScore + 0.5);

    const lifted = applyChainScoreLifts(
      new Map([
        ["p1", 0.5],
        ["p2", isolatedScore],
        ["p3", 0.05],
      ]),
      scored,
    );
    expect(lifted.get("p2")).toBeCloseTo(top.combinedDstScore, 10);
    expect(lifted.get("p3")).toBeGreaterThan(0.05);
    expect(lifted.get("p1")).toBe(0.5);
  });

  test("mode lemma1 and mode shrek each send only their own document family", async () => {
    const { passages, edges } = buildFixture();
    const chains = enumerateChains({
      query: QUERY,
      seedPassageIds: ["p1"],
      passages,
      edges,
      maxChains: 1,
    });
    expect(chains.length).toBe(1);

    const singleScores = new Map([
      ["p1", 0.5],
      ["p2", 0.1],
    ]);

    const lemmaOnly = makeMockGpuReranker();
    const lemmaScored = await scoreChains({
      query: QUERY,
      chains,
      passages,
      singleRerankScores: singleScores,
      reranker: lemmaOnly,
      k: 3,
      mode: "lemma1",
    });
    expect(lemmaOnly.calls[0]?.length).toBe(1);
    expect(lemmaOnly.calls[0]?.[0]?.startsWith("[Bridge context — ")).toBe(true);
    expect(lemmaScored[0]?.shrekChainScore).toBe(0);
    expect(lemmaScored[0]?.lemma1Score).toBeGreaterThan(0.9);

    const shrekOnly = makeMockGpuReranker();
    const shrekScored = await scoreChains({
      query: QUERY,
      chains,
      passages,
      singleRerankScores: singleScores,
      reranker: shrekOnly,
      k: 3,
      mode: "shrek",
    });
    expect(shrekOnly.calls[0]?.length).toBe(1);
    expect(shrekOnly.calls[0]?.[0]).toContain("[Bridge: lidar redesign]");
    expect(shrekOnly.calls[0]?.[0]?.startsWith("[Bridge context — ")).toBe(false);
    expect(shrekScored[0]?.lemma1Score).toBeCloseTo(0.1, 5);
    expect(shrekScored[0]?.shrekChainScore).toBeGreaterThan(0.99);
  });

  test("is fail-open when the reranker throws", async () => {
    const { passages, edges } = buildFixture();
    const chains = enumerateChains({
      query: QUERY,
      seedPassageIds: ["p1"],
      passages,
      edges,
      maxChains: 1,
    });
    const throwing: Reranker = {
      id: "rerank:boom",
      mode: "gpu",
      async rerank(): Promise<RerankResult[]> {
        throw new Error("socket closed");
      },
    };
    const scored = await scoreChains({
      query: QUERY,
      chains,
      passages,
      singleRerankScores: new Map([
        ["p1", 0.5],
        ["p2", 0.1],
      ]),
      reranker: throwing,
      k: 3,
    });
    expect(scored.length).toBe(1);
    const top = scored[0];
    expect(top?.lemma1Score).toBeCloseTo(0.1, 10);
    expect(top?.rawChainScore).toBeCloseTo(0.1, 10);
    // Fail-open: the chain never beats `singleDst`, so no lift and no leakage.
    expect(top?.combinedDstScore).toBeCloseTo(0.1, 10);
  });

  test("chainWeight override trades chain lift against the single-hop floor", async () => {
    const { passages, edges } = buildFixture();
    const chains = enumerateChains({
      query: QUERY,
      seedPassageIds: ["p1"],
      passages,
      edges,
      maxChains: 1,
    });
    const reranker = makeMockGpuReranker();
    const scored = await scoreChains({
      query: QUERY,
      chains,
      passages,
      singleRerankScores: new Map([
        ["p1", 0.5],
        ["p2", 0.1],
      ]),
      reranker,
      k: 3,
      chainWeight: 1,
    });
    const top = scored[0];
    expect(top?.combinedDstScore).toBeCloseTo(top?.rawChainScore ?? 0, 10);
    expect(top?.combinedDstScore).toBeGreaterThan(0.99);
  });
});

describe("scoreChains on the real CPU cross-feature reranker (Tier A/B)", () => {
  test("lifts the hidden second hop with zero sockets", async () => {
    const passages = new Map<string, ChainPassage>([
      [
        "p1",
        makePassage(
          "p1",
          "The systems board approved the lidar redesign and reallocated the sensor budget for 2026.",
          0.42,
          "Lidar decision",
        ),
      ],
      [
        "p2",
        makePassage(
          "p2",
          "A 180k sum now funds the new sensor program and ships in the autumn release.",
          0.02,
        ),
      ],
    ]);
    const chains = enumerateChains({
      query: "lidar redesign budget approval",
      seedPassageIds: ["p1"],
      passages,
      edges: [makeEdge({ srcPassageId: "p1", dstPassageId: "p2" })],
      maxChains: 4,
    });
    expect(chains.length).toBe(1);

    const reranker = new CpuCrossFeatureReranker();
    expect(reranker.mode).toBe("cpu");

    const isolation = await reranker.rerank("lidar redesign budget approval", [passages.get("p2")?.content ?? ""]);
    const isolatedScore = isolation[0]?.score ?? 0;
    expect(isolatedScore).toBeLessThan(0.2);

    const originalFetch = globalThis.fetch;
    let fetchCalls = 0;
    globalThis.fetch = (() => {
      fetchCalls += 1;
      throw new Error("network access in the CPU tier");
    }) as unknown as typeof fetch;
    try {
      const scored = await scoreChains({
        query: "lidar redesign budget approval",
        chains,
        passages,
        singleRerankScores: new Map([
          ["p1", 0.42],
          ["p2", isolatedScore],
        ]),
        reranker,
        k: 3,
      });
      expect(scored.length).toBe(1);
      const top = scored[0];
      expect(top).toBeDefined();
      if (!top) throw new Error("expected a scored chain");
      expect(top.rawChainScore).toBeGreaterThan(isolatedScore);
      expect(top.combinedDstScore).toBeGreaterThan(isolatedScore);
      expect(top.combinedDstScore).toBeLessThanOrEqual(1);

      const lifted = applyChainScoreLifts(new Map([["p2", isolatedScore]]), scored);
      expect(lifted.get("p2")).toBeCloseTo(top.combinedDstScore, 10);
    } finally {
      globalThis.fetch = originalFetch;
    }
    expect(fetchCalls).toBe(0);
  });

  test("falls back to the passages map when chain excerpts are empty", async () => {
    const passages = new Map<string, ChainPassage>([
      [
        "p1",
        makePassage(
          "p1",
          "The lidar redesign was approved by the systems board, and the 180k budget moved.",
          0.42,
          "Lidar decision",
        ),
      ],
      [
        "p2",
        makePassage("p2", "A 180k sum now funds the new sensor program.", 0.02),
      ],
    ]);
    const chain = buildChain({
      srcPassageId: "p1",
      dstPassageId: "p2",
      srcExcerpt: "",
      dstExcerpt: "",
    });
    const reranker = makeMockGpuReranker();
    const scored = await scoreChains({
      query: QUERY,
      chains: [chain],
      passages,
      singleRerankScores: new Map([
        ["p1", 0.5],
        ["p2", 0.1],
      ]),
      reranker,
      k: 3,
    });
    // The joint SHREK document resolves both excerpts from the passages map.
    expect(reranker.calls[0]?.[1]).toContain("approved by the systems board");
    expect(reranker.calls[0]?.[1]).toContain("new sensor program");
    expect(reranker.calls[0]?.[0]).toContain("new sensor program");
    expect(scored[0]?.shrekChainScore).toBeGreaterThan(0.99);
  });
});

describe("applyChainScoreLifts", () => {
  test("never lowers a passage whose single-hop score already beat the chain", () => {
    const chainA = buildChain({
      srcPassageId: "p1",
      dstPassageId: "p2",
      srcExcerpt: DECISION,
      dstExcerpt: SUCCESSOR,
    });
    const chainB = buildChain({
      srcPassageId: "p1",
      dstPassageId: "p3",
      srcExcerpt: DECISION,
      dstExcerpt: BYSTANDER,
    });
    const single = new Map([
      ["p1", 0.5],
      ["p2", 0.9],
      ["p3", 0.05],
    ]);
    const lifted = applyChainScoreLifts(single, [
      makeScored(chainA, 0.2),
      makeScored(chainB, 0.6),
    ]);

    // Non-regression positive control: 0.9 stays 0.9.
    expect(lifted.get("p2")).toBe(0.9);
    expect(lifted.get("p3")).toBe(0.6);
    expect(lifted.get("p1")).toBe(0.5);
    // Pure: the input map is untouched.
    expect(single.get("p3")).toBe(0.05);
    expect(single.size).toBe(lifted.size);
    expect(lifted).not.toBe(single);
  });

  test("adds a destination that only existed as a chain successor", () => {
    const chain = buildChain({
      srcPassageId: "p1",
      dstPassageId: "p9",
      srcExcerpt: DECISION,
      dstExcerpt: SUCCESSOR,
    });
    const lifted = applyChainScoreLifts(new Map([["p1", 0.4]]), [makeScored(chain, 0.7)]);
    expect(lifted.get("p9")).toBe(0.7);
    expect(lifted.get("p1")).toBe(0.4);
  });
});
