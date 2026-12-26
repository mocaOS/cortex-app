/**
 * Wave 79 — local late-interaction scorer independent positive control.
 *
 * Frozen-contract assertions:
 *  - scoreTokenToPassageMaxSim matches an exact floating-point reference
 *    value within 1e-9;
 *  - rerankFixedPoolLateInteraction lifts a passage-matching document over a
 *    lower-match document while returning an exact permutation with truthful
 *    CPU-only mode flags and no download attempt.
 */

import { describe, expect, test } from "bun:test";

import {
  P79_LATE_INTERACTION_SCHEMA,
  rerankFixedPoolLateInteraction,
  scoreTokenToPassageMaxSim,
  type LateInteractionDoc,
} from "../src/p79-late-interaction.ts";

describe("p79-late-interaction positive control", () => {
  test("scoreTokenToPassageMaxSim matches the exact floating-point reference within 1e-9", () => {
    const queryTokens = ["quantum"] as const;
    const passageTokens = ["barrier", "quantum", "field"] as const;
    const idfMap = { quantum: 2.5 } as const;
    const reference = 2.5;

    const actual = scoreTokenToPassageMaxSim(queryTokens, passageTokens, idfMap);

    expect(Number.isFinite(actual)).toBe(true);
    expect(Math.abs(actual - reference)).toBeLessThanOrEqual(1e-9);
  });

  test("rerankFixedPoolLateInteraction lifts the passage-matching doc and returns an exact permutation", () => {
    const documents: readonly LateInteractionDoc[] = [
      {
        docId: "doc-low",
        title: "Orchard Notes",
        text: "banana orchard harvest seasonal fruit",
        baseScore: 0.5,
      },
      {
        docId: "doc-match",
        title: "Physics Primer",
        text: "quantum tunneling across a barrier",
        baseScore: 0.5,
      },
      {
        docId: "doc-mid",
        title: "General Notes",
        text: "classical mechanics and motion",
        baseScore: 0.5,
      },
    ];

    const result = rerankFixedPoolLateInteraction({
      query: "quantum tunneling",
      documents,
      weightsAvailable: true,
      requestedMode: "cpu_lexical",
    });

    expect(result.schema).toBe(P79_LATE_INTERACTION_SCHEMA);
    expect(result.effectiveMode).toBe("cpu");
    expect(result.weightsWithheld).toBe(false);
    expect(result.downloadAttempted).toBe(false);

    const expectedIds = documents.map((document) => document.docId).sort();
    expect(result.orderedDocIds).toHaveLength(documents.length);
    expect([...result.orderedDocIds].sort()).toEqual(expectedIds);
    expect(new Set(result.orderedDocIds).size).toBe(documents.length);
    expect(result.orderedDocIds[0]).toBe("doc-match");

    expect(result.scores).toHaveLength(documents.length);
    expect(result.scores.map((score) => score.docId).sort()).toEqual(expectedIds);

    const matchScore = result.scores.find((score) => score.docId === "doc-match");
    const lowScore = result.scores.find((score) => score.docId === "doc-low");
    expect(matchScore).toBeDefined();
    expect(lowScore).toBeDefined();
    expect(matchScore!.maxSimScore).toBeGreaterThan(lowScore!.maxSimScore);
    expect(matchScore!.combinedScore).toBeGreaterThan(lowScore!.combinedScore);
    expect(matchScore!.matchedQueryTerms).toBeGreaterThan(lowScore!.matchedQueryTerms);

    expect(result.queryTokensUsed).toBeGreaterThan(0);
    expect(typeof result.poolDigest).toBe("string");
    expect(result.poolDigest.length).toBeGreaterThan(0);
  });
});
