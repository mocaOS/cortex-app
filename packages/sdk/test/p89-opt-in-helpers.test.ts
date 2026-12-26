/**
 * Embedded SDK pass-through tests for opt-in lossless sufficiency verification
 * and opt-in offline hybrid ONNX RRF reranking via `@mocaos/cortex-client`.
 */
import { describe, expect, test } from "bun:test";
import {
  HybridRrfReranker,
  buildLosslessEvidenceWindows,
  classifySufficiencyQueryIntent,
  createLocalCortex,
  createOfflineHybridRrfReranker,
  type OptionalSufficiencyVerifier,
  type Reranker,
} from "../src/index.ts";

describe("SDK opt-in sufficiency verifier and hybrid ONNX RRF reranker exports", () => {
  test("createLocalCortex passes opt-in sufficiencyVerifier cleanly through recall()", async () => {
    const cortex = createLocalCortex({ dbPath: ":memory:", identityPath: false });
    try {
      await cortex.record({
        content: "On June 14 the ops team moved the weekly backup window to Sunday 03:00 UTC.",
        sourceUri: "note://ops-backups",
      });

      const defaultResp = await cortex.recall({ query: "When is the weekly backup window?" });
      expect(defaultResp.status).toBe("ok");
      expect(defaultResp.items.length).toBeGreaterThan(0);

      const longItem = { ...defaultResp.items[0]!, content: "A".repeat(7500) };
      const windows = buildLosslessEvidenceWindows([longItem], { windowChars: 3000, overlapChars: 300 });
      expect(windows.length).toBeGreaterThan(1);
      expect(classifySufficiencyQueryIntent("Can you recommend a sushi spot for tonight?")).toBe(
        "open_advice_or_preference",
      );

      let verifierCalls = 0;
      const abstainingVerifier: OptionalSufficiencyVerifier = {
        minAbstainConfidence: 0.75,
        judge: async () => {
          verifierCalls += 1;
          return { route: "abstain", confidence: 0.92, reason: "requested detail missing" };
        },
      };

      const verifiedResp = await cortex.recall({
        query: "When is the weekly backup window?",
        sufficiencyVerifier: abstainingVerifier,
      });
      expect(verifierCalls).toBe(1);
      expect(verifiedResp.status).toBe("nothing_known");
      expect(verifiedResp.items).toEqual([]);
    } finally {
      cortex.close();
    }
  });

  test("createLocalCortex wires HybridRrfReranker / createOfflineHybridRrfReranker cleanly", async () => {
    const offlineReranker = createOfflineHybridRrfReranker({
      mode: "rrf50",
      deadlineMs: 250,
    });
    expect(offlineReranker).toBeInstanceOf(HybridRrfReranker);
    expect(offlineReranker.id).toContain("rrf50");

    const mockLeg: Reranker = {
      id: "mock-onnx",
      rerank: async (_query, documents) =>
        documents.map((_, index) => ({ index, score: documents.length - index })),
    };
    const mockReranker = new HybridRrfReranker({
      mode: "rrf50",
      rerankers: [mockLeg],
    });
    const cortex = createLocalCortex({
      dbPath: ":memory:",
      identityPath: false,
      reranker: mockReranker,
    });
    try {
      await cortex.record({
        content: "Treasury standard T-40 mandates integer basis-point cents.",
        sourceUri: "note://t40",
      });
      await cortex.record({
        content: "Cafeteria menu lists tomato soup on Tuesdays.",
        sourceUri: "note://cafe",
      });
      const resp = await cortex.recall({
        query: "What does Treasury standard T-40 mandate?",
        rerank: true,
        k: 5,
      });
      expect(resp.status).toBe("ok");
      expect(resp.stats.reranked).toBe(true);
      expect(resp.items[0]?.content).toContain("T-40");
    } finally {
      cortex.close();
    }
  });
});
