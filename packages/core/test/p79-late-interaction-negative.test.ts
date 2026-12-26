/**
 * Independent negative/failure controls for the local late-interaction scorer.
 *
 * Imports only the frozen contract from "../src/p79-late-interaction.ts":
 *   - requesting `requestedMode: "onnx_local"` with `weightsAvailable: false`
 *     withholds weights cleanly (`weightsWithheld: true`,
 *     `downloadAttempted: false`, `effectiveMode: "unavailable"`);
 *   - the withheld path never performs a download, never fabricates an
 *     `"onnx"` or `"gpu"` mode label, and preserves the exact input pool
 *     digest and exact pool permutation;
 *   - a `cpu_lexical` baseline supplies the same input pool digest without
 *     claiming unavailable weights, so the withholding assertion is not
 *     vacuous.
 */

import { describe, expect, test } from "bun:test";

import {
  P79_LATE_INTERACTION_SCHEMA,
  rerankFixedPoolLateInteraction,
  scoreTokenToPassageMaxSim,
  type LateInteractionDoc,
  type LateInteractionRunResult,
  type LateInteractionScore,
} from "../src/p79-late-interaction.ts";

const QUERY = "which amended claim filing deadline applies after the board vote";

const DOCUMENTS: readonly LateInteractionDoc[] = [
  {
    docId: "doc-amended-claim",
    title: "Amended Claim Procedure",
    text:
      "An amended claim must be filed within thirty days after the board vote. " +
      "The filing deadline is tolled only by a written extension.",
    baseScore: 4.2,
  },
  {
    docId: "doc-board-vote",
    title: "Board Vote Minutes",
    text:
      "The board vote approved the amended claim schedule on Tuesday. " +
      "Filing deadline details appear in the attached procedure.",
    baseScore: 3.7,
  },
  {
    docId: "doc-original-claim",
    title: "Original Claim Rules",
    text:
      "An original claim is filed before the hearing. " +
      "The deadline for an original claim differs from an amended claim.",
    baseScore: 3.1,
  },
  {
    docId: "doc-extension-form",
    title: "Extension Form",
    text:
      "A written extension postpones the filing deadline after the board vote. " +
      "The amended claim must attach the extension form.",
    baseScore: 2.6,
  },
  {
    docId: "doc-unrelated-budget",
    title: "Annual Budget",
    text:
      "The annual budget funds archive storage and board travel. " +
      "It does not mention claims or filing deadlines.",
    baseScore: 1.4,
  },
];

function cloneDocuments(documents: readonly LateInteractionDoc[]): LateInteractionDoc[] {
  return documents.map((doc) => ({ ...doc }));
}

function sortedIds(ids: readonly string[]): string[] {
  return [...ids].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

function assertExactPoolRepresentation(
  result: LateInteractionRunResult,
  documents: readonly LateInteractionDoc[],
): void {
  expect(result.schema).toBe(P79_LATE_INTERACTION_SCHEMA);

  const inputIds = documents.map((doc) => doc.docId);
  expect(result.orderedDocIds.length).toBe(inputIds.length);
  expect(new Set(result.orderedDocIds).size).toBe(inputIds.length);
  expect(sortedIds(result.orderedDocIds)).toEqual(sortedIds(inputIds));

  expect(Array.isArray(result.scores)).toBe(true);
  expect(result.scores.length).toBe(inputIds.length);
  const scoreIds = result.scores.map((score) => score.docId);
  expect(new Set(scoreIds).size).toBe(inputIds.length);
  expect(sortedIds(scoreIds)).toEqual(sortedIds(inputIds));

  for (const score of result.scores) {
    assertFiniteScore(score);
  }
}

function assertFiniteScore(score: LateInteractionScore): void {
  expect(typeof score.docId).toBe("string");
  expect(Number.isFinite(score.maxSimScore)).toBe(true);
  expect(Number.isFinite(score.combinedScore)).toBe(true);
  expect(Number.isInteger(score.bestPassageIndex)).toBe(true);
  expect(score.bestPassageIndex).toBeGreaterThanOrEqual(-1);
  expect(Number.isInteger(score.matchedQueryTerms)).toBe(true);
  expect(score.matchedQueryTerms).toBeGreaterThanOrEqual(0);
}

function assertWithheldOnnxResult(
  result: LateInteractionRunResult,
  documents: readonly LateInteractionDoc[],
): void {
  expect(result.schema).toBe(P79_LATE_INTERACTION_SCHEMA);
  expect(result.effectiveMode).toBe("unavailable");
  expect(result.weightsWithheld).toBe(true);
  expect(result.downloadAttempted).toBe(false);
  expect(result.downloadAttempted).not.toBe(true);
  expect(result.effectiveMode).not.toBe("onnx");
  expect(result.effectiveMode).not.toBe("cpu");
  expect(String(result.effectiveMode)).not.toBe("gpu");
  expect(String(result.effectiveMode)).not.toBe("onnx");
  assertExactPoolRepresentation(result, documents);
}

describe("p79 late-interaction independent negative controls", () => {
  test("requesting onnx_local without weights withholds cleanly and preserves the exact pool digest", () => {
    const originalDocuments = cloneDocuments(DOCUMENTS);
    const documents = cloneDocuments(DOCUMENTS);

    const cpuBaseline = rerankFixedPoolLateInteraction({
      query: QUERY,
      documents,
      requestedMode: "cpu_lexical",
      weightsAvailable: false,
    });

    expect(cpuBaseline.schema).toBe(P79_LATE_INTERACTION_SCHEMA);
    expect(cpuBaseline.effectiveMode).toBe("cpu");
    expect(cpuBaseline.downloadAttempted).toBe(false);
    expect(String(cpuBaseline.effectiveMode)).not.toBe("gpu");
    assertExactPoolRepresentation(cpuBaseline, documents);
    expect(cpuBaseline.poolDigest.length).toBeGreaterThan(0);

    const withheld = rerankFixedPoolLateInteraction({
      query: QUERY,
      documents,
      requestedMode: "onnx_local",
      weightsAvailable: false,
    });

    assertWithheldOnnxResult(withheld, documents);
    expect(withheld.poolDigest).toBe(cpuBaseline.poolDigest);
    expect(withheld.poolDigest.length).toBeGreaterThan(0);

    // Repeated calls on the identical input pool keep the exact digest.
    const repeated = rerankFixedPoolLateInteraction({
      query: QUERY,
      documents,
      requestedMode: "onnx_local",
      weightsAvailable: false,
    });
    assertWithheldOnnxResult(repeated, documents);
    expect(repeated.poolDigest).toBe(withheld.poolDigest);
    expect(repeated.orderedDocIds).toEqual(withheld.orderedDocIds);

    // Input pool is not mutated by withholding.
    expect(documents).toEqual(originalDocuments);
    expect(sortedIds(withheld.orderedDocIds)).toEqual(
      sortedIds(originalDocuments.map((doc) => doc.docId)),
    );
  });

  test("withholding never fabricates onnx or gpu and keeps the digest sensitive to the input pool", () => {
    const substitutedDocuments: LateInteractionDoc[] = cloneDocuments(DOCUMENTS);
    substitutedDocuments[2] = {
      ...substitutedDocuments[2]!,
      docId: "doc-substituted-claim",
    };

    const baseline = rerankFixedPoolLateInteraction({
      query: QUERY,
      documents: DOCUMENTS,
      requestedMode: "onnx_local",
      weightsAvailable: false,
    });
    const substituted = rerankFixedPoolLateInteraction({
      query: QUERY,
      documents: substitutedDocuments,
      requestedMode: "onnx_local",
      weightsAvailable: false,
    });

    assertWithheldOnnxResult(baseline, DOCUMENTS);
    assertWithheldOnnxResult(substituted, substitutedDocuments);

    expect(String(baseline.effectiveMode)).not.toBe("gpu");
    expect(String(baseline.effectiveMode)).not.toBe("onnx");
    expect(String(substituted.effectiveMode)).not.toBe("gpu");
    expect(String(substituted.effectiveMode)).not.toBe("onnx");
    expect(substituted.poolDigest).not.toBe(baseline.poolDigest);
  });

  test("withheld onnx_local never invokes fetch for download and honors bounded query-token options", () => {
    const originalFetch = globalThis.fetch;
    let fetchCalls = 0;
    globalThis.fetch = (async () => {
      fetchCalls += 1;
      throw new Error("unexpected weight download");
    }) as unknown as typeof fetch;

    try {
      const documents = cloneDocuments(DOCUMENTS);
      const result = rerankFixedPoolLateInteraction({
        query: QUERY,
        documents,
        maxQueryTokens: 6,
        maxPassagesPerDoc: 3,
        windowChars: 120,
        requestedMode: "onnx_local",
        weightsAvailable: false,
        idfMap: { amended: 0.2, claim: 0.5, deadline: 2.1 },
      });

      assertWithheldOnnxResult(result, documents);
      expect(result.downloadAttempted).toBe(false);
      expect(fetchCalls).toBe(0);
      expect(Number.isInteger(result.queryTokensUsed)).toBe(true);
      expect(result.queryTokensUsed).toBeGreaterThanOrEqual(0);
      expect(result.queryTokensUsed).toBeLessThanOrEqual(6);
      expect(result.poolDigest).toBe(
        rerankFixedPoolLateInteraction({
          query: QUERY,
          documents,
          requestedMode: "cpu_lexical",
          weightsAvailable: false,
        }).poolDigest,
      );
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("frozen max-sim primitive remains bounded and deterministic alongside withheld runs", () => {
    const queryTokens = ["amended", "claim", "filing", "deadline"];
    const passageTokens = ["filing", "deadline", "amended", "claim"];

    const score = scoreTokenToPassageMaxSim(queryTokens, passageTokens, {
      amended: 0.2,
      claim: 0.5,
      filing: 1.0,
      deadline: 1.5,
    });
    const repeat = scoreTokenToPassageMaxSim(queryTokens, passageTokens, {
      amended: 0.2,
      claim: 0.5,
      filing: 1.0,
      deadline: 1.5,
    });

    expect(Number.isFinite(score)).toBe(true);
    expect(score).toBeGreaterThanOrEqual(0);
    expect(repeat).toBe(score);

    const withheld = rerankFixedPoolLateInteraction({
      query: QUERY,
      documents: DOCUMENTS,
      requestedMode: "onnx_local",
      weightsAvailable: false,
    });
    assertWithheldOnnxResult(withheld, DOCUMENTS);
    expect(withheld.scores.every((entry) => Number.isFinite(entry.combinedScore))).toBe(true);
  });
});
