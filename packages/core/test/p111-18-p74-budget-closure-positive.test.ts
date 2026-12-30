/**
 * Independent positive control for Wave 111 lane 2 p74 budget closure.
 *
 * Direct-input calls to finalizeAnyRecallResponse carry pre-existing
 * explanation, qfsrDecision, adaptiveRouting and neighbor passages. Under a
 * tight combined exact-fit budget the finalizer must keep decisive content
 * and side diagnostics when allowed, omit an oversized optional item whole,
 * fit measureCombinedAgentVisibleTokens within maxTokens, and produce a
 * verifyFinalizedResponseConsistency audit with zero budget_exceeded issues.
 */

import { describe, expect, test } from "bun:test";

import {
  appendNeighborContextToFence,
  buildRecallNeighbor,
  formatNeighborContextLines,
} from "../src/neighbor-passages.ts";
import {
  measureCombinedAgentVisibleTokens,
  measurePinnedTokens,
  renderFencedRecallContext,
} from "../src/p63-recall-finalizer.ts";
import {
  finalizeAnyRecallResponse,
  verifyFinalizedResponseConsistency,
} from "../src/p74-unified-finalizer.ts";
import { P76_QFSR_SCHEMA, type QfsrDecision } from "../src/p76-qfsr-router.ts";
import type {
  RecallAdaptiveRoutingStats,
  RecallExplanation,
  RecallItem,
  RecallResponse,
  RecallStats,
} from "../src/types.ts";

const NOW = 1_780_000_000_000;
const SCOPE_ID = "scope:p111-18-budget-closure";
const QUERY = "Where are refrigerated parcels dispatched on weekdays?";
const DECISIVE_ID = "ev-p111-18-decisive";
const OPTIONAL_ID = "ev-p111-18-optional";
const NEIGHBOR_BEFORE_ID = "ev-p111-18-neighbor-before";
const NEIGHBOR_AFTER_ID = "ev-p111-18-neighbor-after";
const SOURCE_URI = "cortex://p111-18/dispatch-handbook.md";

const DECISIVE_CONTENT =
  "Refrigerated parcels are dispatched through the blue depot every weekday.";
const NEIGHBOR_BEFORE_CONTENT =
  "Cold-chain parcels arriving late wait in the blue depot staging bay.";
const NEIGHBOR_AFTER_CONTENT =
  "Dispatch staff confirm the routing manifest before the morning departure.";
const OPTIONAL_CONTENT = `Optional background archive context retained only when spare budget remains. ${"Unrelated archive detail. ".repeat(400)}`;

function makeAdaptiveRouting(): RecallAdaptiveRoutingStats {
  return {
    hasNeuralReranker: false,
    rerankerMode: "none",
    budgetMs: 250,
    tier: "lexical_graph",
    fastPath: true,
    useDense: false,
    useNeuralReranker: false,
    reasonCodes: ["lexical_confident"],
  };
}

function makeQfsrDecision(): QfsrDecision {
  return {
    schema: P76_QFSR_SCHEMA,
    route: "answer",
    recallStatus: "ok",
    abstentionReason: null,
    strictEmpty: false,
    clarificationQuestion: null,
    clarificationOptions: [],
    conflictPreserved: false,
    conflictUnderpacked: false,
    missingFacets: [],
    proofTokenCost: 128,
  };
}

function makeExplanation(): RecallExplanation {
  return {
    sufficiency: {
      rule: "packed_sufficiency",
      applied: true,
      outcome: "sufficient",
      crossLingual: false,
      conflictVisible: false,
      anchorsFound: 2,
      anchorsMatched: 2,
      propertyTerms: 1,
      propertyTermsMatched: 1,
      itemCount: 2,
    },
    qfsrDecision: makeQfsrDecision(),
    adaptiveRouting: makeAdaptiveRouting(),
  };
}

function makeStats(returned: number): RecallStats {
  return {
    scopeId: SCOPE_ID,
    query: QUERY,
    k: 8,
    fts: { candidates: returned, bestScore: returned > 0 ? 1 : 0 },
    vector: { candidates: 0, bestScore: 0 },
    ppr: { candidates: 0, bestScore: 0 },
    fusedCandidates: returned,
    returned,
    abstained: returned === 0,
    elapsedMs: 4,
  };
}

function makeDecisiveItem(): RecallItem {
  const before = buildRecallNeighbor({
    record: {
      id: NEIGHBOR_BEFORE_ID,
      scopeId: SCOPE_ID,
      sourceUri: SOURCE_URI,
      content: NEIGHBOR_BEFORE_CONTENT,
      contentHash: "hash-p111-18-neighbor-before",
      integrity: "verified_internal",
      recordedAt: NOW,
      metadata: {
        chunkIndex: 0,
        startLine: 4,
        endLine: 6,
        section: "Dispatch",
      },
    },
    parent: { id: DECISIVE_ID, score: 1 },
    direction: "previous",
    offset: -1,
    chunkIndex: 0,
  });
  const after = buildRecallNeighbor({
    record: {
      id: NEIGHBOR_AFTER_ID,
      scopeId: SCOPE_ID,
      sourceUri: SOURCE_URI,
      content: NEIGHBOR_AFTER_CONTENT,
      contentHash: "hash-p111-18-neighbor-after",
      integrity: "verified_internal",
      recordedAt: NOW,
      metadata: {
        chunkIndex: 2,
        startLine: 12,
        endLine: 14,
        section: "Dispatch",
      },
    },
    parent: { id: DECISIVE_ID, score: 1 },
    direction: "next",
    offset: 1,
    chunkIndex: 2,
  });
  if (before === undefined || after === undefined) {
    throw new Error("p111-18 neighbor fixture failed to build");
  }
  return {
    id: DECISIVE_ID,
    type: "evidence",
    scopeId: SCOPE_ID,
    score: 1,
    content: DECISIVE_CONTENT,
    instruction: false,
    contentHash: "hash-p111-18-decisive",
    integrity: "verified_internal",
    recordedAt: NOW,
    sourceUri: SOURCE_URI,
    neighbors: [before, after],
  };
}

function makeOptionalItem(): RecallItem {
  return {
    id: OPTIONAL_ID,
    type: "evidence",
    scopeId: SCOPE_ID,
    score: 0.2,
    content: OPTIONAL_CONTENT,
    instruction: false,
    contentHash: "hash-p111-18-optional",
    integrity: "verified_internal",
    recordedAt: NOW,
    sourceUri: "cortex://p111-18/archive.md",
  };
}

function makeInput(items: RecallItem[]): RecallResponse {
  const neighborLines = items.flatMap((item) => formatNeighborContextLines(item));
  const fencedContext = appendNeighborContextToFence(
    renderFencedRecallContext(items),
    neighborLines,
  );
  return {
    status: "ok",
    items: [...items],
    watchDeltas: [],
    fencedContext,
    explanation: makeExplanation(),
    stats: makeStats(items.length),
    instruction: false,
  };
}

/**
 * Independent accounting using the exported combined-visible token counter
 * over every delivered agent-visible channel.
 */
function combinedVisibleTokens(response: RecallResponse): number {
  return measureCombinedAgentVisibleTokens({
    fence: response.fencedContext,
    items: response.items,
    livingBlocks: response.livingBlocks,
    watchDeltas: response.watchDeltas,
    explanation: response.explanation,
    includeAlternatives: true,
  });
}

describe("p111-18 p74 budget closure positive", () => {
  test("tight exact-fit budget keeps decisive content, neighbors, qfsrDecision and adaptiveRouting", () => {
    const reference = finalizeAnyRecallResponse(makeInput([makeDecisiveItem()]), {
      route: "single_scope",
      maxTokens: 100_000,
    });
    expect(reference.audit.ok).toBe(true);
    expect(reference.response.items.map((item) => item.id)).toEqual([DECISIVE_ID]);
    expect(combinedVisibleTokens(reference.response)).toBeGreaterThan(
      measurePinnedTokens(reference.response.fencedContext),
    );
    const exactFit = combinedVisibleTokens(reference.response);

    const input = makeInput([makeDecisiveItem(), makeOptionalItem()]);
    const { response: finalized, audit } = finalizeAnyRecallResponse(input, {
      route: "single_scope",
      maxTokens: exactFit,
    });

    expect(audit.ok).toBe(true);
    expect(
      audit.issues.filter((issue) => issue.code === "budget_exceeded"),
    ).toEqual([]);
    expect(combinedVisibleTokens(finalized)).toBeLessThanOrEqual(exactFit);
    expect(measurePinnedTokens(finalized.fencedContext)).toBeLessThanOrEqual(
      exactFit,
    );

    expect(finalized.items.map((item) => item.id)).toEqual([DECISIVE_ID]);
    expect(finalized.items.some((item) => item.id === OPTIONAL_ID)).toBe(false);
    expect(finalized.fencedContext).toContain(DECISIVE_CONTENT);
    expect(finalized.fencedContext).not.toContain(OPTIONAL_CONTENT);
    expect(finalized.fencedContext).toContain(
      `[neighbor_context ${NEIGHBOR_BEFORE_ID} of=${DECISIVE_ID}`,
    );
    expect(finalized.fencedContext).toContain(
      `[neighbor_context ${NEIGHBOR_AFTER_ID} of=${DECISIVE_ID}`,
    );
    expect(finalized.fencedContext).toContain(NEIGHBOR_BEFORE_CONTENT);
    expect(finalized.fencedContext).toContain(NEIGHBOR_AFTER_CONTENT);
    expect(finalized.items[0]?.neighbors?.map((neighbor) => neighbor.id)).toEqual([
      NEIGHBOR_BEFORE_ID,
      NEIGHBOR_AFTER_ID,
    ]);

    expect(finalized.explanation?.adaptiveRouting).toEqual(makeAdaptiveRouting());
    expect(finalized.explanation?.qfsrDecision).toEqual(makeQfsrDecision());

    const verify = verifyFinalizedResponseConsistency(finalized, {
      route: "single_scope",
      maxTokens: exactFit,
    });
    expect(
      verify.issues.filter((issue) => issue.code === "budget_exceeded"),
    ).toEqual([]);
    expect(verify.ok).toBe(true);
    expect(verify.issues).toEqual([]);
    expect(verify.itemCount).toBe(1);
  });

  test("one token above exact fit remains clean and preserves adaptiveRouting", () => {
    const reference = finalizeAnyRecallResponse(makeInput([makeDecisiveItem()]), {
      route: "single_scope",
      maxTokens: 100_000,
    });
    const exactFit = combinedVisibleTokens(reference.response);
    const budget = exactFit + 1;

    const { response: finalized, audit } = finalizeAnyRecallResponse(
      makeInput([makeDecisiveItem(), makeOptionalItem()]),
      { route: "single_scope", maxTokens: budget },
    );

    expect(audit.ok).toBe(true);
    expect(combinedVisibleTokens(finalized)).toBeLessThanOrEqual(budget);
    expect(finalized.items.map((item) => item.id)).toEqual([DECISIVE_ID]);
    expect(finalized.fencedContext).toContain(DECISIVE_CONTENT);
    expect(finalized.explanation?.adaptiveRouting).toEqual(makeAdaptiveRouting());
    expect(finalized.explanation?.qfsrDecision).toEqual(makeQfsrDecision());

    const verify = verifyFinalizedResponseConsistency(finalized, {
      route: "single_scope",
      maxTokens: budget,
    });
    expect(
      verify.issues.filter((issue) => issue.code === "budget_exceeded"),
    ).toEqual([]);
    expect(verify.ok).toBe(true);
    expect(verify.issues).toEqual([]);
  });
});
