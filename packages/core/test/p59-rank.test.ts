/**
 * Wave 59 — p59-rank: bounded complementary-passage & multi-hop chain reranker.
 *
 * Pins the Spec 24 §§2, 6 behaviors:
 *  - hidden 4-hop bridge (hop 2 & hop 3 carry no direct query keywords) lifts
 *    all four supports into top-5 => AllSupport@5 = 1.0;
 *  - single-hop direct query keeps its exact direct match at slot #1;
 *  - a popular unrelated hub key is dampened and excluded from every chain;
 *  - a broken middle link rejects the chain (positive control with the link
 *    restored finds the full chain);
 *  - duplicate snippet suppression yields slots to distinct missing facets;
 *  - deterministic under shuffled input and bounded for pool = 40.
 */

import { describe, expect, test } from "bun:test";

import {
  discoverComplementaryChains,
  selectComplementaryTopK,
  type ChainRerankCandidate,
} from "../src/p59-chain-rerank.ts";

function candidate(
  id: string,
  docId: string,
  baseScore: number,
  text: string,
  extra: Partial<ChainRerankCandidate> = {},
): ChainRerankCandidate {
  return { id, docId, baseScore, text, ...extra };
}

describe("p59-chain-rerank — 4-hop hidden bridge", () => {
  const query =
    "Which auditor approved the Meridian closure and which archive holds the final notice?";

  function hiddenBridgePool(): ChainRerankCandidate[] {
    return [
      // Hop 1 anchor: matches auditor / meridian / closure (start anchor).
      candidate(
        "h1",
        "doc-a",
        0.95,
        "Auditor Sela opened the Meridian closure under case C-731.",
      ),
      // Hop 2: no direct query keywords; bridges C-731 -> DOCK-8842.
      candidate(
        "h2",
        "doc-b",
        0.24,
        "Case C-731 moved to the Northwind board under docket DOCK-8842.",
      ),
      // Hop 3: no direct query keywords; bridges DOCK-8842 -> Orin Vale / vault.
      candidate(
        "h3",
        "doc-c",
        0.18,
        "Docket DOCK-8842 assigned custodian Orin Vale for vault transfer.",
      ),
      // Hop 4 anchor: matches archive / holds / final / notice (end anchor).
      candidate(
        "h4",
        "doc-d",
        0.42,
        "Orin Vale certified archive Vault-55 holds the final notice.",
      ),
      // High-scoring single-hop distractors that share only query keywords.
      candidate(
        "d1",
        "doc-d1",
        0.9,
        "The auditor approved the Meridian closure without further archive review.",
      ),
      candidate(
        "d2",
        "doc-d2",
        0.85,
        "Final notice approval for the Meridian closure archive audit.",
      ),
      candidate(
        "d3",
        "doc-d3",
        0.8,
        "Meridian closure records show archive holds final notice.",
      ),
    ];
  }

  test("all four hidden-bridge supports reach top-5 (AllSupport@5 = 1.0)", () => {
    const supportIds = ["h1", "h2", "h3", "h4"];
    const candidates = hiddenBridgePool();

    const chains = discoverComplementaryChains(candidates, { query });
    const fourHop = chains.chains.find(
      (chain) =>
        chain.depth === 4 &&
        supportIds.every((id) => chain.nodes.includes(id)),
    );
    expect(fourHop).toBeDefined();
    expect(fourHop?.score).toBeGreaterThan(0.25);
    expect(fourHop?.coveredFacets.length).toBeGreaterThan(0);
    // Every consecutive hop is backed by at least one shared bridge key.
    for (const keys of fourHop?.linkKeys ?? []) {
      expect(keys.length).toBeGreaterThan(0);
    }

    const selection = selectComplementaryTopK(candidates, { query, k: 5 });
    const top5 = selection.selected.slice(0, 5).map((entry) => entry.id);
    const supported = supportIds.filter((id) => top5.includes(id)).length;
    const allSupportAt5 = supported / supportIds.length;
    expect(top5).toContain("h1");
    expect(top5).toContain("h2");
    expect(top5).toContain("h3");
    expect(top5).toContain("h4");
    expect(allSupportAt5).toBe(1);
    // Chain completion credits the middle hops.
    expect(selection.chainBonusById.get("h2") ?? 0).toBeGreaterThan(0);
    expect(selection.chainBonusById.get("h3") ?? 0).toBeGreaterThan(0);
  });
});

describe("p59-chain-rerank — single-hop preservation", () => {
  test("top-1 stays the exact direct single-hop match with zero displacement", () => {
    const query = "What is the capital of Meridian province?";
    const candidates: ChainRerankCandidate[] = [
      candidate(
        "direct",
        "doc-direct",
        0.93,
        "The capital of Meridian province is Valen.",
      ),
      // A high-scoring topical distractor plus a linked chain elsewhere.
      candidate(
        "distractor",
        "doc-topical",
        0.86,
        "Meridian province news mentions the capital and Valen history.",
      ),
      candidate(
        "chain-a",
        "doc-chain-a",
        0.6,
        "Meridian province trade register references ledger L-901.",
      ),
      candidate(
        "chain-b",
        "doc-chain-b",
        0.2,
        "Ledger L-901 recorded shipments for the northern corridor.",
      ),
      candidate(
        "chain-c",
        "doc-chain-c",
        0.5,
        "The capital corridor report cites ledger L-901 for Meridian.",
      ),
    ];

    const selection = selectComplementaryTopK(candidates, { query, k: 4 });
    expect(selection.slotOneId).toBe("direct");
    expect(selection.selected[0]?.id).toBe("direct");
    expect(selection.rankedIds[0]).toBe("direct");

    const top1Only = selectComplementaryTopK(candidates, { query, k: 1 });
    expect(top1Only.selected.map((entry) => entry.id)).toEqual(["direct"]);
  });
});

describe("p59-chain-rerank — popular unrelated hub dampening", () => {
  const query =
    "Which archive holds the final notice after the Meridian closure?";

  function hubPool(): ChainRerankCandidate[] {
    const support: ChainRerankCandidate[] = [
      candidate(
        "s1",
        "doc-s1",
        0.92,
        "The Meridian closure opened case C-731 for review. ISO-9001 applies.",
      ),
      candidate(
        "s2",
        "doc-s2",
        0.22,
        "Case C-731 was routed under docket DOCK-8842.",
      ),
      candidate(
        "s3",
        "doc-s3",
        0.16,
        "Docket DOCK-8842 assigned courier Orin Vale for vault transfer.",
      ),
      candidate(
        "s4",
        "doc-s4",
        0.45,
        "Orin Vale certified archive Vault-55 holds the final notice.",
      ),
    ];
    // Hub candidate matches the query and carries the popular ISO-9001 key,
    // but shares no rare bridge key with either side of the real chain.
    const hub = candidate(
      "hub",
      "doc-hub",
      0.9,
      "Meridian closure archive final notice auditor approved ISO-9001 record.",
    );
    const fillers: ChainRerankCandidate[] = [];
    for (let index = 1; index <= 5; index += 1) {
      fillers.push(
        candidate(
          `f${index}`,
          `doc-f${index}`,
          0.1 + index * 0.01,
          `Routine ISO-9001 status bulletin number ${index}.`,
        ),
      );
    }
    return [...support, hub, ...fillers];
  }

  test("hub key is suppressed and the hub passage is excluded from chains", () => {
    const result = discoverComplementaryChains(hubPool(), { query });
    expect(result.hubSuppressedKeys.some((key) => key.includes("iso-9001"))).toBe(
      true,
    );
    expect(result.chains.some((chain) => chain.nodes.includes("hub"))).toBe(false);
    expect(result.boostByCandidateId.has("hub")).toBe(false);
    expect(result.bridgeCandidateIds).toContain("s4");

    // The genuine rare-key chain survives hub suppression.
    const chain = result.chains.find(
      (entry) => entry.depth === 4 && entry.nodes.includes("s1"),
    );
    expect(chain).toBeDefined();
    expect(chain?.nodes).toContain("s2");
    expect(chain?.nodes).toContain("s3");
    expect(chain?.nodes).toContain("s4");
  });
});

describe("p59-chain-rerank — broken middle link rejection", () => {
  const query =
    "Which archive holds the final notice after the Meridian closure?";

  function brokenPool(bridgeMiddle: boolean): ChainRerankCandidate[] {
    return [
      candidate(
        "m1",
        "doc-m1",
        0.94,
        "The Meridian closure opened case C-731 for review.",
      ),
      candidate(
        "m2",
        "doc-m2",
        0.25,
        bridgeMiddle
          ? "Case C-731 was transferred under docket DOCK-8842."
          : "Case C-731 was transferred to the northern board.",
      ),
      candidate(
        "m3",
        "doc-m3",
        0.18,
        "Docket DOCK-8842 assigned courier Orin Vale for Vault-55.",
      ),
      candidate(
        "m4",
        "doc-m4",
        0.44,
        "Orin Vale certified archive Vault-55 holds the final notice.",
      ),
    ];
  }

  test("missing middle link rejects the chain; restored link completes it", () => {
    const broken = discoverComplementaryChains(brokenPool(false), { query });
    expect(broken.chains).toEqual([]);
    expect(broken.boostByCandidateId.has("m4")).toBe(false);
    expect(broken.boostByCandidateId.has("m3")).toBe(false);

    const brokenSelection = selectComplementaryTopK(brokenPool(false), {
      query,
      k: 4,
    });
    expect(brokenSelection.chainBonusById.get("m4") ?? 0).toBe(0);

    const control = discoverComplementaryChains(brokenPool(true), { query });
    const fourHop = control.chains.find(
      (chain) => chain.depth === 4 && chain.nodes.includes("m1"),
    );
    expect(fourHop).toBeDefined();
    expect(fourHop?.nodes).toEqual(["m1", "m2", "m3", "m4"]);
    expect(control.boostByCandidateId.get("m4") ?? 0).toBeGreaterThan(0);
  });
});

describe("p59-chain-rerank — duplicate snippet suppression", () => {
  test("redundant paraphrases yield slots to distinct missing facets", () => {
    const query = "Project Orion owner budget launch date vendor";
    const requiredFacets = ["owner", "budget", "launch date", "vendor"];
    const candidates: ChainRerankCandidate[] = [
      candidate(
        "base-owner",
        "doc-1",
        0.92,
        "Project Orion owner is Dana.",
        { facets: ["owner"] },
      ),
      // Paraphrase duplicate from the same document/fact.
      candidate(
        "dup-owner",
        "doc-1",
        0.88,
        "Dana is the owner of Project Orion.",
        { facets: ["owner"] },
      ),
      candidate(
        "budget",
        "doc-2",
        0.55,
        "Project Orion budget is 4.2 million USD.",
        { facets: ["budget"] },
      ),
      candidate(
        "launch",
        "doc-3",
        0.5,
        "Project Orion launch date is March 3.",
        { facets: ["launch date"] },
      ),
      candidate(
        "vendor",
        "doc-4",
        0.45,
        "Project Orion vendor is Calder Fabrication.",
        { facets: ["vendor"] },
      ),
    ];

    const result = selectComplementaryTopK(candidates, {
      query,
      requiredFacets,
      k: 3,
    });
    const selectedIds = result.selected.map((entry) => entry.id);
    expect(selectedIds[0]).toBe("base-owner");
    expect(selectedIds).toContain("budget");
    expect(selectedIds).toContain("launch");
    expect(selectedIds).not.toContain("dup-owner");
    expect(result.coveredFacets).toEqual(["budget", "launch date", "owner"]);
    expect(result.missingFacets).toEqual(["vendor"]);
    expect(result.coverageFraction).toBeCloseTo(0.75, 6);
  });
});

describe("p59-chain-rerank — determinism and bounds", () => {
  test("shuffled input yields identical chains and selection", () => {
    const query =
      "Which auditor approved the Meridian closure and which archive holds the final notice?";
    const pool: ChainRerankCandidate[] = [
      candidate("a", "doc-a", 0.95, "Auditor Sela opened the Meridian closure under case C-731."),
      candidate("b", "doc-b", 0.24, "Case C-731 moved to the board under docket DOCK-8842."),
      candidate("c", "doc-c", 0.18, "Docket DOCK-8842 assigned custodian Orin Vale for vault transfer."),
      candidate("d", "doc-d", 0.42, "Orin Vale certified archive Vault-55 holds the final notice."),
      candidate("x", "doc-x", 0.7, "Meridian closure archive notice summary."),
    ];
    const shuffled = [...pool].reverse();
    const firstChains = discoverComplementaryChains(pool, { query });
    const secondChains = discoverComplementaryChains(shuffled, { query });
    expect(secondChains.chains.map((chain) => chain.id)).toEqual(
      firstChains.chains.map((chain) => chain.id),
    );
    const firstSelection = selectComplementaryTopK(pool, { query, k: 4 });
    const secondSelection = selectComplementaryTopK(shuffled, { query, k: 4 });
    expect(secondSelection.selectedIds).toEqual(firstSelection.selectedIds);
  });

  test("pool of 40 stays bounded and fast (O(pool^2))", () => {
    const query =
      "Which auditor approved the Meridian closure and which archive holds the final notice?";
    const pool: ChainRerankCandidate[] = [
      candidate("h1", "doc-a", 0.95, "Auditor Sela opened the Meridian closure under case C-731."),
      candidate("h2", "doc-b", 0.24, "Case C-731 moved to the board under docket DOCK-8842."),
      candidate("h3", "doc-c", 0.18, "Docket DOCK-8842 assigned custodian Orin Vale for vault transfer."),
      candidate("h4", "doc-d", 0.42, "Orin Vale certified archive Vault-55 holds the final notice."),
    ];
    for (let index = 0; index < 36; index += 1) {
      pool.push(
        candidate(
          `p${index.toString().padStart(2, "0")}`,
          `doc-p${index}`,
          0.1 + (index % 7) * 0.05,
          `Background note ${index} covering archive policy topic ${index} with code REF-${1000 + index}.`,
        ),
      );
    }
    const started = performance.now();
    const chains = discoverComplementaryChains(pool, { query });
    const selection = selectComplementaryTopK(pool, { query, k: 5 });
    const elapsedMs = performance.now() - started;

    expect(pool.length).toBe(40);
    expect(chains.poolSize).toBe(40);
    expect(chains.chains.length).toBeGreaterThan(0);
    expect(chains.chains.length).toBeLessThanOrEqual(64);
    expect(selection.selected.length).toBe(5);
    // Generous CI-safe ceiling; algorithmic bound is pool^2 with capped depth-4 search.
    expect(elapsedMs).toBeLessThan(50);
  });
});
