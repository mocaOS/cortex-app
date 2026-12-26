import { describe, expect, test } from "bun:test";
import {
  CortexEngine,
  HybridRrfReranker,
  createOfflineHybridRrfReranker,
  fuseHybridRrfScores,
  generateKeypair,
  type Reranker,
} from "../src/index.ts";

describe("Wave 86: opt-in hybrid lexical + offline local ONNX RRF reranker", () => {
  test("fuseHybridRrfScores preserves exact candidate pool permutation and tail ordering", () => {
    const fused = fuseHybridRrfScores({
      documentCount: 6,
      topN: 4,
      rrfK: 20,
      neuralScoreLists: [
        [
          { index: 2, score: 0.99 },
          { index: 0, score: 0.85 },
          { index: 3, score: 0.40 },
          { index: 1, score: 0.10 },
        ],
      ],
    });
    expect(fused.length).toBe(6);
    expect(new Set(fused.map((r) => r.index))).toEqual(new Set([0, 1, 2, 3, 4, 5]));
    // Index 0 (base rank 0, neural rank 1) and index 2 (base rank 2, neural rank 0) lead
    expect(fused[0]!.index).toBe(0);
    expect(fused[1]!.index).toBe(2);
    // Tail indices 4 and 5 stay strictly after head in exact original order
    expect(fused[4]!.index).toBe(4);
    expect(fused[5]!.index).toBe(5);
    expect(fused[3]!.score).toBeGreaterThan(fused[4]!.score);
    expect(fused[4]!.score).toBeGreaterThan(fused[5]!.score);
  });

  test("tri_rrf fuses base Tier A rank with two neural legs deterministically", () => {
    const fused = fuseHybridRrfScores({
      documentCount: 4,
      topN: 4,
      rrfK: 20,
      neuralScoreLists: [
        [
          { index: 3, score: 0.95 },
          { index: 1, score: 0.7 },
          { index: 0, score: 0.5 },
          { index: 2, score: 0.1 },
        ],
        [
          { index: 3, score: 0.92 },
          { index: 0, score: 0.6 },
          { index: 1, score: 0.3 },
          { index: 2, score: 0.2 },
        ],
      ],
    });
    // Index 3 ranked #1 on BOTH neural legs -> beats index 0 despite base rank 3
    expect(fused[0]!.index).toBe(3);
  });

  test("HybridRrfReranker degrades truthfully to Tier A lexical order on timeout or leg failure", async () => {
    const slowLeg: Reranker = {
      id: "slow-test",
      mode: "onnx",
      rerank: () => new Promise((resolve) => setTimeout(() => resolve([]), 500)),
    };
    const timedOutRr = new HybridRrfReranker({
      mode: "rrf50",
      rerankers: [slowLeg],
      deadlineMs: 25,
    });
    const out1 = await timedOutRr.rerank("query", ["doc0", "doc1", "doc2"]);
    expect(out1.map((r) => r.index)).toEqual([0, 1, 2]);
    expect(timedOutRr.effectiveMode).toBe("cpu");
    expect(timedOutRr.lastTelemetry?.timedOut).toBe(true);

    const failingLeg: Reranker = {
      id: "fail-test",
      mode: "onnx",
      rerank: async () => {
        throw new Error("offline_cache_missing");
      },
    };
    const failedRr = new HybridRrfReranker({
      mode: "rrf50",
      rerankers: [failingLeg],
      deadlineMs: 500,
    });
    const out2 = await failedRr.rerank("query", ["doc0", "doc1"]);
    expect(out2.map((r) => r.index)).toEqual([0, 1]);
    expect(failedRr.effectiveMode).toBe("cpu");
    expect(failedRr.lastTelemetry?.fallbackReason).toContain("offline_cache_missing");
  });

  test("plugs cleanly into CortexEngine({ reranker }) and preserves offline factory configuration", async () => {
    const mockNeural: Reranker = {
      id: "mock-onnx",
      mode: "onnx",
      rerank: async (_q, docs) =>
        docs.map((text, index) => ({
          index,
          score: text.includes("decisive clinical proof") ? 0.99 : 0.1,
        })),
    };
    const hybrid = new HybridRrfReranker({
      mode: "rrf50",
      rerankers: [mockNeural],
      rrfK: 20,
      topN: 10,
    });
    const engine = new CortexEngine({ dbPath: ":memory:", reranker: hybrid });
    const signer = generateKeypair("human:w86", "human");
    engine.registerPrincipal(signer);
    engine.createScope({ id: "scope:w86", name: "w86", kind: "team" }, signer);
    await engine.recordEvidenceBatch(
      [
        {
          scopeId: "scope:w86",
          content: "Aspirin COX-1 general overview repeated Aspirin COX-1 summary.",
          sourceUri: "doc://1",
          sourceClass: "human_document",
          integrity: "trusted_human",
        },
        {
          scopeId: "scope:w86",
          content: "Aspirin COX-1 decisive clinical proof confirms irreversible platelet inhibition.",
          sourceUri: "doc://2",
          sourceClass: "human_document",
          integrity: "trusted_human",
        },
      ],
      signer,
    );
    const res = await engine.recall({
      scopeId: "scope:w86",
      query: "Does Aspirin inhibit COX-1 platelets?",
      k: 5,
      rerank: true,
    });
    expect(res.status).toBe("ok");
    expect(res.items.length).toBe(2);
    expect(hybrid.effectiveMode).toBe("onnx");
    engine.close();

    // Factory constructs without network access or implicit downloads
    const rrf50 = createOfflineHybridRrfReranker({ mode: "rrf50" });
    const tri = createOfflineHybridRrfReranker({ mode: "tri_rrf" });
    expect(rrf50.id).toBe("hybrid-rrf:rrf50");
    expect(rrf50.topN).toBe(40);
    expect(tri.id).toBe("hybrid-rrf:tri_rrf");
    expect(tri.topN).toBe(30);
  });
});
