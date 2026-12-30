import { describe, expect, test } from "bun:test";

import { buildRecallNeighbor } from "../src/neighbor-passages.ts";
import {
  RECALL_DATA_FENCE_CLOSE,
  RECALL_DATA_FENCE_OPEN,
  measurePinnedTokens as tok,
  renderFencedRecallContext,
} from "../src/p63-recall-finalizer.ts";
import {
  finalizeAnyRecallResponse,
  verifyFinalizedResponseConsistency,
} from "../src/p74-unified-finalizer.ts";
import { scopeRecallSideFields } from "../src/recall-side-fields.ts";
import type {
  RecallItem,
  RecallRequest,
  RecallResponse,
  RecallStats,
  WatchDelta,
} from "../src/types.ts";

const NOW = 1_780_000_000_000;
const SCOPE_ID = "scope:p104-19-packed-budget";
const QUERY = "Where are refrigerated parcels dispatched and routed?";
const PRIMARY_ID = "ev-p104-19-primary";
const CONTESTED_ID = "b-p104-19-contested";
const OPTIONAL_ID = "ev-p104-19-optional";
const NEIGHBOR_ID = "ev-p104-19-primary-next";
const BLOCK_ID = "page:dispatch#routing";
const WATCH_ID = "watch-p104-19-routing";

const PRIMARY_CONTENT =
  "Refrigerated parcels are dispatched through the blue depot every weekday.";
const BELIEF_CONTENT =
  "Refrigerated parcels route through the blue depot under the weekday dispatch rule.";
const ALTERNATIVE_CONTENT =
  "Refrigerated parcels route through the green depot under the winter exception.";
const NEIGHBOR_CONTENT =
  "Cold-chain parcels arriving after noon wait in the blue depot staging bay.";
const OPTIONAL_CONTENT =
  `Optional background context, retained only when spare budget remains. ${"Unrelated archive detail. ".repeat(400)}`;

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
    elapsedMs: 7,
  };
}

function makePrimary(): RecallItem {
  const neighbor = buildRecallNeighbor({
    record: {
      id: NEIGHBOR_ID,
      scopeId: SCOPE_ID,
      sourceUri: "cortex://p104-19/dispatch-handbook.md",
      content: NEIGHBOR_CONTENT,
      contentHash: "hash-neighbor-p104-19",
      integrity: "verified_internal",
      recordedAt: NOW,
      metadata: {
        chunkIndex: 1,
        startLine: 12,
        endLine: 14,
        pageNumber: 2,
        section: "Routing",
      },
    },
    parent: { id: PRIMARY_ID, score: 1 },
    direction: "next",
    offset: 1,
    chunkIndex: 1,
  });
  if (neighbor === undefined) throw new Error("neighbor fixture failed to build");
  return {
    id: PRIMARY_ID,
    type: "evidence",
    scopeId: SCOPE_ID,
    score: 1,
    content: PRIMARY_CONTENT,
    instruction: false,
    contentHash: "hash-primary-p104-19",
    integrity: "verified_internal",
    recordedAt: NOW,
    sourceUri: "cortex://p104-19/dispatch-handbook.md",
    citations: [
      {
        evidenceId: PRIMARY_ID,
        contentHash: "hash-primary-p104-19",
        quote: PRIMARY_CONTENT,
        quoteStatus: "verified",
        sourceUri: "cortex://p104-19/dispatch-handbook.md",
        locator: {
          kind: "lines",
          sourceUri: "cortex://p104-19/dispatch-handbook.md",
          startLine: 8,
          endLine: 10,
          section: "Routing",
        },
      },
    ],
    neighbors: [neighbor],
  };
}

function makeContestedBelief(): RecallItem {
  return {
    id: CONTESTED_ID,
    type: "belief",
    scopeId: SCOPE_ID,
    score: 0.95,
    content: BELIEF_CONTENT,
    instruction: false,
    contentHash: "hash-belief-p104-19",
    integrity: "agent_derived",
    recordedAt: NOW,
    kind: "fact",
    claimKey: "dispatch.refrigerated.route",
    standing: "contested",
    contestedAlternatives: [
      {
        beliefId: "b-p104-19-alternative",
        content: ALTERNATIVE_CONTENT,
        standing: "contested",
        authorPrincipalId: "human:p104-19-reviewer",
      },
    ],
  };
}

function makeOptional(): RecallItem {
  return {
    id: OPTIONAL_ID,
    type: "evidence",
    scopeId: SCOPE_ID,
    score: 0.2,
    content: OPTIONAL_CONTENT,
    instruction: false,
    contentHash: "hash-optional-p104-19",
    integrity: "verified_internal",
    recordedAt: NOW,
    sourceUri: "cortex://p104-19/archive.md",
  };
}

function makeLivingBlocks() {
  return {
    schema: "cortex/p74-living-recall@1" as const,
    activeBlocks: [
      {
        blockId: BLOCK_ID,
        scopeId: SCOPE_ID,
        slug: "dispatch",
        heading: "Routing",
        status: "active" as const,
        text: "Refrigerated parcels route through the blue depot on weekdays.",
        supportIds: [PRIMARY_ID],
        invalidatedSupportIds: [],
        repairPaused: false,
        overlayApplied: false,
      },
    ],
    withheldBlocks: [],
    blockedBlocks: [],
    wroteToStorage: false as const,
  };
}

function makeWatchDeltas(): WatchDelta[] {
  return [
    {
      watchId: WATCH_ID,
      scopeId: SCOPE_ID,
      eventType: "belief.asserted",
      targetId: PRIMARY_ID,
      summary: "Refrigerated parcel routing was updated.",
      seq: 1,
      createdAt: NOW,
    },
  ];
}

function makeInput(items: RecallItem[]): RecallResponse {
  return {
    status: "ok",
    items: [...items],
    watchDeltas: makeWatchDeltas(),
    fencedContext: renderFencedRecallContext(items),
    livingBlocks: makeLivingBlocks(),
    stats: makeStats(items.length),
    instruction: false,
  };
}

function scopedRequest(
  maxTokens: number,
  sourceContextTokens: number,
): RecallRequest {
  return {
    scopeId: SCOPE_ID,
    query: QUERY,
    k: 8,
    maxTokens,
    sourceContextTokens,
  } as unknown as RecallRequest;
}

function sideVisibleTokens(response: RecallResponse): number {
  let total = 0;
  if (response.livingBlocks !== undefined) {
    total += tok(JSON.stringify(response.livingBlocks) ?? "");
  }
  if (Array.isArray(response.watchDeltas) && response.watchDeltas.length > 0) {
    total += tok(JSON.stringify(response.watchDeltas) ?? "");
  }
  return total;
}

function combinedAgentVisibleTokens(response: RecallResponse): number {
  const fence = response.fencedContext ?? "";
  let total = fence.length > 0 ? tok(fence) : 0;
  for (const item of response.items) {
    for (const alternative of item.contestedAlternatives ?? []) {
      if (!fence.includes(alternative.content)) {
        const line = `[alternative ${alternative.beliefId} standing=${alternative.standing}] ${alternative.content}`;
        total += tok(line);
      }
    }
  }
  total += sideVisibleTokens(response);
  if (response.explanation !== undefined) {
    total += tok(JSON.stringify(response.explanation) ?? "");
  }
  return total;
}

function runAtCombinedBudget(budget: number, sideSublimit: number): RecallResponse {
  const input = makeInput([makePrimary(), makeContestedBelief(), makeOptional()]);
  const { response, audit } = finalizeAnyRecallResponse(input, {
    route: "single_scope",
    maxTokens: budget,
  });

  expect(audit.ok).toBe(true);
  expect(audit.issues).toEqual([]);
  expect(response.status).toBe("ok");
  expect(response.items.map((item) => item.id)).toEqual([
    PRIMARY_ID,
    CONTESTED_ID,
  ]);
  expect(response.items.some((item) => item.id === OPTIONAL_ID)).toBe(false);
  expect(response.fencedContext.split(RECALL_DATA_FENCE_OPEN)).toHaveLength(2);
  expect(response.fencedContext.split(RECALL_DATA_FENCE_CLOSE)).toHaveLength(2);
  expect(response.fencedContext).toContain(
    `[evidence ${PRIMARY_ID} trust=verified_internal] ${PRIMARY_CONTENT}`,
  );
  expect(response.fencedContext).toContain(
    `[belief ${CONTESTED_ID} standing=contested] ${BELIEF_CONTENT}`,
  );
  expect(response.fencedContext).toContain(
    `[neighbor_context ${NEIGHBOR_ID} of=${PRIMARY_ID}`,
  );
  expect(response.fencedContext).not.toContain(OPTIONAL_CONTENT);

  const keptBelief = response.items.find((item) => item.id === CONTESTED_ID);
  expect(keptBelief?.contestedAlternatives).toEqual([
    {
      beliefId: "b-p104-19-alternative",
      content: ALTERNATIVE_CONTENT,
      standing: "contested",
      authorPrincipalId: "human:p104-19-reviewer",
    },
  ]);
  const keptPrimary = response.items.find((item) => item.id === PRIMARY_ID);
  expect(keptPrimary?.neighbors?.map((neighbor) => neighbor.id)).toEqual([
    NEIGHBOR_ID,
  ]);
  expect(keptPrimary?.neighbors?.[0]?.locatorVerified).toBe(true);
  expect(response.livingBlocks?.activeBlocks.map((block) => block.blockId)).toEqual([
    BLOCK_ID,
  ]);
  expect(response.watchDeltas.map((delta) => delta.watchId)).toEqual([WATCH_ID]);

  expect(tok(response.fencedContext)).toBeLessThanOrEqual(budget);
  expect(sideVisibleTokens(response)).toBeLessThanOrEqual(sideSublimit);
  expect(combinedAgentVisibleTokens(response)).toBeLessThanOrEqual(budget);

  const verify = verifyFinalizedResponseConsistency(response, {
    route: "single_scope",
    maxTokens: budget,
  });
  expect(verify.ok).toBe(true);
  expect(verify.issues).toEqual([]);
  expect(verify.itemCount).toBe(2);
  return response;
}

describe("p104-19 packing positive control: combined agent-visible token budget", () => {
  const decisive = finalizeAnyRecallResponse(
    makeInput([makePrimary(), makeContestedBelief()]),
    { route: "single_scope", maxTokens: 4000 },
  );
  const decisiveResponse = decisive.response;
  const sideSublimit = sideVisibleTokens(decisiveResponse);
  const exactFitBudget = combinedAgentVisibleTokens(decisiveResponse);

  test("fixture baseline measures a positive combined budget and a smaller side sublimit", () => {
    expect(decisive.audit.ok).toBe(true);
    expect(decisiveResponse.items.map((item) => item.id)).toEqual([
      PRIMARY_ID,
      CONTESTED_ID,
    ]);
    expect(exactFitBudget).toBeGreaterThan(0);
    expect(sideSublimit).toBeGreaterThan(0);
    expect(sideSublimit).toBeLessThan(exactFitBudget);
  });

  test("exact-fit combined budget retains the complete decisive group and respects the source sublimit", () => {
    runAtCombinedBudget(exactFitBudget, sideSublimit);

    const scoped = scopeRecallSideFields(
      {
        ...decisiveResponse,
        livingBlocks: makeLivingBlocks(),
        watchDeltas: makeWatchDeltas(),
        stats: {
          ...decisiveResponse.stats,
          usedTokens: tok(decisiveResponse.fencedContext),
        },
      },
      scopedRequest(exactFitBudget, sideSublimit),
    );
    expect(scoped.livingBlocks?.activeBlocks.map((block) => block.blockId)).toEqual([
      BLOCK_ID,
    ]);
    expect(scoped.watchDeltas.map((delta) => delta.watchId)).toEqual([WATCH_ID]);
    expect(sideVisibleTokens(scoped)).toBeLessThanOrEqual(sideSublimit);
    expect(tok(scoped.fencedContext) + sideVisibleTokens(scoped)).toBeLessThanOrEqual(
      exactFitBudget,
    );
  });

  test("combined budget + 1 still retains the complete decisive group without dropping a unit", () => {
    runAtCombinedBudget(exactFitBudget + 1, sideSublimit);
  });

  test("exact-fit - 1 withholds the contested decisive group whole under the pinned byte tokenizer", () => {
    const input = makeInput([makePrimary(), makeContestedBelief(), makeOptional()]);
    const { response, audit } = finalizeAnyRecallResponse(input, {
      route: "single_scope",
      maxTokens: exactFitBudget - 1,
    });
    expect(audit.ok).toBe(true);
    expect(response.items.map((item) => item.id)).toEqual([PRIMARY_ID]);
    expect(response.items.some((item) => item.id === CONTESTED_ID)).toBe(false);
    expect(response.fencedContext).not.toContain(CONTESTED_ID);
    expect(combinedAgentVisibleTokens(response)).toBeLessThanOrEqual(
      exactFitBudget - 1,
    );
    const packing = (response as unknown as { packing?: { omissions?: Array<{ kind: string; ids: string[]; missingFacet?: string }> } }).packing;
    expect(packing?.omissions?.some((entry) => entry.ids.includes(CONTESTED_ID))).toBe(
      true,
    );
  });
});
