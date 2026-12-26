/**
 * Single-authority recall finalizer — positive and adversarial controls.
 *
 * Pins contested belief preservation on fast fallback, strict all-in serialized
 * budget accounting (metadata envelope + fence, atomic quote survival),
 * untouched-default packed-sufficiency reachability, evidence-only exclusion,
 * and exact `items` / `fencedContext` / `explanation` / `stats` agreement.
 */

import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";

import { estimateTokensCount } from "../src/excerpt.ts";
import type { DefaultPackedSufficiencyVerdict } from "../src/p59-default-sufficiency.ts";
import {
  RECALL_DATA_FENCE_CLOSE,
  RECALL_DATA_FENCE_OPEN,
  countAllInFencedContextTokens,
  countAllInItemTokens,
  finalizeRecallResponse,
  mergeGovernedBeliefsIntoFastFallback,
  renderFencedRecallContext,
  renderRecallContextLine,
  shouldApplyDefaultPackedSufficiency,
} from "../src/p63-recall-finalizer.ts";
import type { RecallItem, RecallResponse, RecallStats } from "../src/types.ts";

const NOW = 1_700_000_000_000;
const REFUND_QUERY = "What is the refund policy?";
const REFUND_CONTENT = "The refund policy allows returns within 30 days.";
const REFUND_BELIEF_CONTENT = "Customers may request a refund within 30 days.";

function makeEvidence(
  id: string,
  content: string,
  extra: Partial<RecallItem> = {},
): RecallItem {
  return {
    id,
    type: "evidence",
    scopeId: "scope-test",
    score: 1,
    content,
    instruction: false,
    contentHash: `hash-${id}`,
    integrity: "verified_internal",
    recordedAt: NOW,
    sourceUri: "upload://policy.md",
    ...extra,
  };
}

function makeBelief(
  id: string,
  content: string,
  extra: Partial<RecallItem> = {},
): RecallItem {
  return {
    id,
    type: "belief",
    scopeId: "scope-test",
    score: 0.9,
    content,
    instruction: false,
    contentHash: `hash-${id}`,
    integrity: "agent_derived",
    recordedAt: NOW,
    kind: "fact",
    claimKey: `claim:${id}`,
    standing: "proposed",
    ...extra,
  };
}

function makeStats(
  query: string,
  k: number,
  overrides: Partial<RecallStats> = {},
): RecallStats {
  return {
    scopeId: "scope-test",
    query,
    k,
    fts: { candidates: 0, bestScore: 0 },
    vector: { candidates: 0, bestScore: 0 },
    ppr: { candidates: 0, bestScore: 0 },
    fusedCandidates: 0,
    returned: 0,
    abstained: false,
    elapsedMs: 12,
    ...overrides,
  };
}

function makeResponse(
  query: string,
  items: readonly RecallItem[],
  overrides: Partial<RecallResponse> = {},
): RecallResponse {
  return {
    status: "ok",
    items: [...items],
    watchDeltas: [],
    fencedContext: renderFencedRecallContext(items),
    stats: makeStats(query, 8, {
      fusedCandidates: items.length,
      returned: items.length,
      usedTokens: 1,
    }),
    instruction: false,
    ...overrides,
  };
}

function makeDefaultVerdict(
  sufficient: boolean,
  outcome: "sufficient" | "abstain" | "partial_support",
  reasonCode: DefaultPackedSufficiencyVerdict["reasonCode"],
): DefaultPackedSufficiencyVerdict {
  return {
    sufficient,
    outcome,
    reasonCode,
    diagnostic: {
      rule: "default_packed_sufficiency",
      applied: true,
      profile: "hash_cpu",
      outcome,
      reasonCode,
      itemCount: 1,
      language: "en",
      crossLingual: false,
      conflictVisible: false,
      asOfApplied: false,
      entityAnchors: 0,
      entityAnchorsMatched: 0,
      requestedTargets: 0,
      requestedTargetsMatched: 0,
      endpointsTotal: 0,
      endpointsGrounded: 0,
      checks: {
        validity: "skipped",
        identity: "passed",
        property: "passed",
        bridge: "not_required",
      },
    },
  };
}

describe("fence rendering and all-in token accounting", () => {
  test("renders evidence and belief metadata envelopes inside the canonical fence", () => {
    const evidence = makeEvidence("ev-1", "Refunds are allowed.");
    const belief = makeBelief("b-1", "Refunds are allowed for 30 days.", {
      standing: "contested",
    });
    expect(renderRecallContextLine(evidence)).toBe(
      "[evidence ev-1 trust=verified_internal] Refunds are allowed.",
    );
    expect(renderRecallContextLine(belief)).toBe(
      "[belief b-1 standing=contested] Refunds are allowed for 30 days.",
    );
    expect(renderFencedRecallContext([evidence, belief])).toBe(
      `${RECALL_DATA_FENCE_OPEN}\n[evidence ev-1 trust=verified_internal] Refunds are allowed.\n[belief b-1 standing=contested] Refunds are allowed for 30 days.\n${RECALL_DATA_FENCE_CLOSE}`,
    );
    expect(renderFencedRecallContext([])).toBe(
      `${RECALL_DATA_FENCE_OPEN}\n${RECALL_DATA_FENCE_CLOSE}`,
    );
  });

  test("countAllInItemTokens includes the metadata envelope and exact fence", () => {
    const bare = makeEvidence("e", "tiny");
    const metadataHeavy = makeEvidence(
      `evidence-${"x".repeat(160)}`,
      "tiny",
    );
    expect(countAllInItemTokens(bare)).toBeGreaterThan(
      estimateTokensCount(bare.content),
    );
    expect(countAllInItemTokens(metadataHeavy)).toBeGreaterThan(
      countAllInItemTokens(bare),
    );
    expect(countAllInItemTokens([bare, metadataHeavy])).toBe(
      estimateTokensCount(renderFencedRecallContext([bare, metadataHeavy])),
    );
    expect(countAllInItemTokens([])).toBe(0);
    expect(countAllInFencedContextTokens(renderFencedRecallContext([]))).toBeGreaterThan(0);
  });
});

describe("shouldApplyDefaultPackedSufficiency", () => {
  test("activates for untouched default requests including undefined minRelevance", () => {
    expect(shouldApplyDefaultPackedSufficiency({ minRelevance: undefined })).toBe(true);
    expect(shouldApplyDefaultPackedSufficiency({})).toBe(true);
    expect(shouldApplyDefaultPackedSufficiency({ minRelevance: 0 })).toBe(true);
    expect(shouldApplyDefaultPackedSufficiency({ minRelevance: 0.01 })).toBe(true);
    expect(shouldApplyDefaultPackedSufficiency({ minRelevance: 0.02 })).toBe(true);
    expect(
      shouldApplyDefaultPackedSufficiency({
        minRelevance: undefined,
        explicitThreshold: 0.01,
      }),
    ).toBe(true);
    expect(
      shouldApplyDefaultPackedSufficiency({
        minRelevance: undefined,
        explicitThreshold: false,
      }),
    ).toBe(true);
  });

  test("respects explicit caller threshold overrides and ablations", () => {
    expect(shouldApplyDefaultPackedSufficiency({ minRelevance: 0.2 })).toBe(false);
    expect(shouldApplyDefaultPackedSufficiency({ minRelevance: 0.5 })).toBe(false);
    expect(
      shouldApplyDefaultPackedSufficiency({
        minRelevance: undefined,
        explicitThreshold: true,
      }),
    ).toBe(false);
    expect(
      shouldApplyDefaultPackedSufficiency({
        minRelevance: 0.02,
        explicitThreshold: true,
      }),
    ).toBe(true);
    expect(
      shouldApplyDefaultPackedSufficiency({
        minRelevance: 0.25,
        explicitThreshold: true,
      }),
    ).toBe(false);
    expect(
      shouldApplyDefaultPackedSufficiency({
        minRelevance: undefined,
        explicitThreshold: 0.25,
      }),
    ).toBe(false);
    expect(
      shouldApplyDefaultPackedSufficiency({
        minRelevance: 0.5,
        explicitThreshold: 0.01,
      }),
    ).toBe(false);
    expect(
      shouldApplyDefaultPackedSufficiency({
        minRelevance: undefined,
        enabled: false,
      }),
    ).toBe(false);
  });
});

describe("mergeGovernedBeliefsIntoFastFallback", () => {
  test("preserves contested beliefs first without displacing evidence", () => {
    const evidence = makeEvidence("ev-refund", REFUND_CONTENT, { score: 0.99 });
    const plain = makeBelief("b-plain", "Refund requests need a receipt.");
    const contestedStanding = makeBelief("b-standing", REFUND_BELIEF_CONTENT, {
      standing: "contested",
    });
    const contestedAlternatives = makeBelief(
      "b-alternatives",
      "Refund eligibility varies by region.",
      {
        standing: "corroborated",
        contestedAlternatives: [
          {
            beliefId: "b-alt-1",
            content: "Refunds are always granted.",
            standing: "contested",
            authorPrincipalId: "human:reviewer",
          },
        ],
      },
    );
    const duplicateEvidence = makeEvidence("ev-refund", REFUND_CONTENT);

    const merged = mergeGovernedBeliefsIntoFastFallback({
      items: [evidence],
      escalatedItems: [
        plain,
        duplicateEvidence,
        contestedAlternatives,
        contestedStanding,
      ],
      k: 8,
      maxTokens: 2000,
    });

    expect(merged.items.map((item) => item.id)).toEqual([
      "ev-refund",
      "b-alternatives",
      "b-standing",
      "b-plain",
    ]);
    expect(merged.items[0]).toEqual(evidence);
    expect(merged.addedIds).toEqual([
      "b-alternatives",
      "b-standing",
      "b-plain",
    ]);
    expect(merged.usedTokens).toBe(countAllInItemTokens(merged.items));
    expect(merged.fencedContext).toBe(renderFencedRecallContext(merged.items));
    expect(merged.changed).toBe(true);
  });

  test("excludes every belief when evidenceOnly is true", () => {
    const evidence = makeEvidence("ev-refund", REFUND_CONTENT);
    const baseBelief = makeBelief("b-base", "A base belief row.");
    const escalatedBelief = makeBelief("b-escalated", REFUND_BELIEF_CONTENT, {
      standing: "contested",
    });
    const merged = mergeGovernedBeliefsIntoFastFallback({
      items: [evidence, baseBelief],
      escalatedItems: [escalatedBelief],
      evidenceOnly: true,
      k: 8,
      maxTokens: 2000,
    });
    expect(merged.items.map((item) => item.id)).toEqual(["ev-refund"]);
    expect(merged.addedIds).toEqual([]);
    expect(merged.omittedBeliefIds).toContain("b-escalated");
    expect(merged.fencedContext).not.toContain("[belief");
  });

  test("respects k and skips over-budget beliefs atomically", () => {
    const evidence = makeEvidence("ev-refund", REFUND_CONTENT);
    const contested = makeBelief("b-contested", REFUND_BELIEF_CONTENT, {
      standing: "contested",
    });
    const plain = makeBelief("b-plain", "Refund requests need a receipt.");

    const twoItemBudget = countAllInItemTokens([evidence, contested]);
    const merged = mergeGovernedBeliefsIntoFastFallback({
      items: [evidence],
      escalatedItems: [plain, contested],
      k: 8,
      maxTokens: twoItemBudget,
    });
    expect(merged.items.map((item) => item.id)).toEqual([
      "ev-refund",
      "b-contested",
    ]);
    expect(merged.omittedBeliefIds).toEqual(["b-plain"]);
    expect(merged.usedTokens).toBe(twoItemBudget);
    expect(merged.usedTokens).toBeLessThanOrEqual(twoItemBudget);

    const capped = mergeGovernedBeliefsIntoFastFallback({
      items: [evidence],
      escalatedItems: [plain, contested],
      k: 2,
      maxTokens: 2000,
    });
    expect(capped.items.map((item) => item.id)).toEqual([
      "ev-refund",
      "b-contested",
    ]);
    expect(capped.omittedBeliefIds).toEqual(["b-plain"]);
  });

  test("enforces strict all-in budget on the base window without slicing or belief displacement", () => {
    const first = makeEvidence("ev-first", REFUND_CONTENT);
    const second = makeEvidence("ev-second", "A second evidence passage.");
    const contested = makeBelief("b-contested", REFUND_BELIEF_CONTENT, {
      standing: "contested",
    });
    const firstOnlyTokens = countAllInItemTokens([first]);
    const bothTokens = countAllInItemTokens([first, second]);
    expect(bothTokens).toBeGreaterThan(firstOnlyTokens);

    const merged = mergeGovernedBeliefsIntoFastFallback({
      items: [first, second],
      escalatedItems: [contested],
      k: 8,
      maxTokens: firstOnlyTokens,
    });
    expect(merged.items).toEqual([first]);
    expect(merged.addedIds).toEqual([]);
    expect(merged.omittedBeliefIds).toEqual(["b-contested"]);
    expect(merged.usedTokens).toBe(firstOnlyTokens);
    expect(merged.usedTokens).toBeLessThanOrEqual(firstOnlyTokens);
    expect(merged.fencedContext).toBe(renderFencedRecallContext([first]));
    expect(merged.items[0]?.content).toBe(first.content);
  });

  test("does not merge when useFastFallback is false and does not mutate inputs", () => {
    const evidence = makeEvidence("ev-refund", REFUND_CONTENT);
    const belief = makeBelief("b-contested", REFUND_BELIEF_CONTENT, {
      standing: "contested",
    });
    const base = [evidence];
    const escalated = [belief];
    const merged = mergeGovernedBeliefsIntoFastFallback({
      items: base,
      escalatedItems: escalated,
      useFastFallback: false,
      k: 8,
      maxTokens: 2000,
    });
    expect(merged.items.map((item) => item.id)).toEqual(["ev-refund"]);
    expect(merged.changed).toBe(false);
    expect(base).toEqual([evidence]);
    expect(escalated).toEqual([belief]);
  });
});

describe("finalizeRecallResponse single authority", () => {
  test("preserves contested beliefs on fast fallback before sufficiency and conflict detection", () => {
    const evidence = makeEvidence("ev-refund", REFUND_CONTENT, { score: 0.99 });
    const plain = makeBelief("b-plain", "Refund requests need a receipt.");
    const contested = makeBelief("b-contested", REFUND_BELIEF_CONTENT, {
      standing: "contested",
    });
    const staleResponse = makeResponse(REFUND_QUERY, [evidence], {
      fencedContext: "STALE FAST FENCE",
      stats: makeStats(REFUND_QUERY, 8, {
        returned: 1,
        usedTokens: 999,
      }),
    });

    const response = finalizeRecallResponse({
      query: REFUND_QUERY,
      response: staleResponse,
      escalatedItems: [plain, contested],
      useFastFallback: true,
      k: 8,
      maxTokens: 2000,
    });

    expect(response.status).toBe("ok");
    expect(response.items.map((item) => item.id)).toEqual([
      "ev-refund",
      "b-contested",
      "b-plain",
    ]);
    expect(response.fencedContext).toBe(
      renderFencedRecallContext(response.items),
    );
    expect(response.fencedContext).not.toContain("STALE FAST FENCE");
    expect(response.stats.returned).toBe(response.items.length);
    expect(response.stats.abstained).toBe(false);
    expect(response.stats.usedTokens).toBe(countAllInItemTokens(response.items));
    expect(response.stats.sufficiency).toBe(response.explanation?.sufficiency);
    expect(response.explanation?.sufficiency?.itemCount).toBe(
      response.items.length,
    );
    expect(response.explanation?.sufficiency?.conflictVisible).toBe(true);
    expect(response.explanation?.sufficiency?.outcome).toBe("sufficient");
    expect(response.stats.defaultSufficiency).toBe(
      response.explanation?.defaultSufficiency,
    );
    expect(response.defaultSufficiency).toBe(response.stats.defaultSufficiency);
    expect(response.defaultSufficiency?.itemCount).toBe(response.items.length);

    // Input response and arrays remain untouched.
    expect(staleResponse.items.map((item) => item.id)).toEqual(["ev-refund"]);
    expect(staleResponse.fencedContext).toBe("STALE FAST FENCE");
    expect(staleResponse.stats.returned).toBe(1);
  });

  test("evidenceOnly true excludes escalated and base beliefs everywhere", () => {
    const evidence = makeEvidence("ev-refund", REFUND_CONTENT);
    const baseBelief = makeBelief("b-base", "A base belief row.");
    const escalatedContested = makeBelief(
      "b-escalated",
      REFUND_BELIEF_CONTENT,
      { standing: "contested" },
    );
    const response = finalizeRecallResponse({
      query: REFUND_QUERY,
      items: [evidence, baseBelief],
      escalatedItems: [escalatedContested],
      evidenceOnly: true,
      useFastFallback: true,
      k: 8,
      maxTokens: 2000,
      minRelevance: 0.5,
    });
    expect(response.items.map((item) => item.id)).toEqual(["ev-refund"]);
    expect(response.fencedContext).toBe(
      renderFencedRecallContext(response.items),
    );
    expect(response.fencedContext).not.toContain("[belief");
    expect(response.stats.returned).toBe(1);
    expect(response.explanation?.sufficiency?.itemCount).toBe(1);
  });

  test("enforces atomic all-in maxTokens including metadata envelope and fence", () => {
    const evidence = makeEvidence("ev-refund", REFUND_CONTENT);
    const metadataHeavyBelief = makeBelief(
      `b-${"m".repeat(180)}`,
      "Returns are allowed within 30 days.",
      { standing: "contested" },
    );
    const bothAllIn = countAllInItemTokens([
      evidence,
      metadataHeavyBelief,
    ]);
    const evidenceOnlyAllIn = countAllInItemTokens([evidence]);
    const contentOnly =
      estimateTokensCount(evidence.content) +
      estimateTokensCount(metadataHeavyBelief.content);

    expect(bothAllIn - 1).toBeGreaterThan(contentOnly);
    expect(bothAllIn - 1).toBeGreaterThanOrEqual(evidenceOnlyAllIn);

    const merged = mergeGovernedBeliefsIntoFastFallback({
      items: [evidence],
      escalatedItems: [metadataHeavyBelief],
      k: 8,
      maxTokens: bothAllIn - 1,
    });
    expect(merged.items.map((item) => item.id)).toEqual(["ev-refund"]);
    expect(merged.omittedBeliefIds).toEqual([metadataHeavyBelief.id]);
    expect(merged.usedTokens).toBe(evidenceOnlyAllIn);

    const response = finalizeRecallResponse({
      query: REFUND_QUERY,
      items: [evidence, metadataHeavyBelief],
      k: 8,
      maxTokens: bothAllIn - 1,
      defaultPackedSufficiency: false,
    });
    expect(response.items.map((item) => item.id)).toEqual(["ev-refund"]);
    expect(response.items[0]?.content).toBe(REFUND_CONTENT);
    expect(response.fencedContext).not.toContain(metadataHeavyBelief.id);
    expect(response.fencedContext).toBe(
      renderFencedRecallContext(response.items),
    );
    expect(response.stats.usedTokens).toBe(evidenceOnlyAllIn);
    expect(response.stats.usedTokens).toBeLessThanOrEqual(bothAllIn - 1);
    expect(response.stats.returned).toBe(1);
    expect(response.stats.abstained).toBe(false);
    expect(response.explanation?.sufficiency?.itemCount).toBe(1);
  });

  test("never slices a decisive quote when the whole envelope exceeds maxTokens", () => {
    const decisive = makeEvidence(
      "ev-decisive",
      "Decisive quote: returns are accepted within thirty calendar days of purchase.",
    );
    const exactTokens = countAllInItemTokens([decisive]);

    const fits = finalizeRecallResponse({
      query: "How long is the return window?",
      items: [decisive],
      k: 8,
      maxTokens: exactTokens,
      defaultPackedSufficiency: false,
    });
    expect(fits.status).toBe("ok");
    expect(fits.items).toEqual([decisive]);
    expect(fits.items[0]?.content).toBe(decisive.content);
    expect(fits.stats.usedTokens).toBe(exactTokens);

    const tooSmall = finalizeRecallResponse({
      query: "How long is the return window?",
      items: [decisive],
      k: 8,
      maxTokens: exactTokens - 1,
      defaultPackedSufficiency: false,
    });
    expect(tooSmall.status).toBe("nothing_known");
    expect(tooSmall.items).toEqual([]);
    expect(tooSmall.fencedContext).toBe(renderFencedRecallContext([]));
    expect(tooSmall.fencedContext).not.toContain("Decisive quote");
    expect(tooSmall.stats.returned).toBe(0);
    expect(tooSmall.stats.usedTokens).toBe(0);
    expect(tooSmall.stats.abstained).toBe(true);
    expect(tooSmall.explanation?.sufficiency?.itemCount).toBe(0);
    expect(tooSmall.explanation?.sufficiency?.outcome).toBe("insufficient");
  });

  test("default packed sufficiency runs on untouched minRelevance undefined", () => {
    const evidence = makeEvidence("ev-refund", REFUND_CONTENT);
    const response = finalizeRecallResponse({
      query: REFUND_QUERY,
      items: [evidence],
      k: 8,
      maxTokens: 2000,
    });
    expect(response.status).toBe("ok");
    expect(response.defaultSufficiency).toBeDefined();
    expect(response.defaultSufficiency?.outcome).toBe("sufficient");
    expect(response.explanation?.defaultSufficiency).toBe(
      response.defaultSufficiency,
    );
    expect(response.stats.defaultSufficiency).toBe(
      response.defaultSufficiency,
    );
    expect(response.defaultSufficiency?.itemCount).toBe(1);

    const explicitOverride = finalizeRecallResponse({
      query: REFUND_QUERY,
      items: [evidence],
      k: 8,
      maxTokens: 2000,
      minRelevance: 0.5,
    });
    expect(explicitOverride.status).toBe("ok");
    expect(explicitOverride.defaultSufficiency).toBeUndefined();
    expect(explicitOverride.explanation?.defaultSufficiency).toBeUndefined();
    expect(explicitOverride.stats.defaultSufficiency).toBeUndefined();
  });

  test("default packed sufficiency demotion stays consistent across items, fence, explanation and stats", () => {
    const evidence = makeEvidence(
      "ev-workshop",
      "The workshop has a large hall.",
    );
    const response = finalizeRecallResponse({
      query: "How many seats are available?",
      items: [evidence],
      k: 8,
      maxTokens: 2000,
    });
    expect(response.status).toBe("nothing_known");
    expect(response.defaultSufficiency?.outcome).toBe("abstain");
    expect(response.defaultSufficiency?.reasonCode).toBe(
      "insufficient_premise_support",
    );
    expect(response.items).toEqual([evidence]);
    expect(response.fencedContext).toBe(
      renderFencedRecallContext(response.items),
    );
    expect(response.stats.returned).toBe(response.items.length);
    expect(response.stats.usedTokens).toBe(
      countAllInItemTokens(response.items),
    );
    expect(response.stats.sufficiency).toBe(response.explanation?.sufficiency);
    expect(response.stats.sufficiency?.outcome).toBe("insufficient");
    expect(response.explanation?.sufficiency?.itemCount).toBe(
      response.items.length,
    );
    expect(response.abstentionReason).toBe("insufficient_premise_support");
  });

  test("full default demotion clears items and all derived fields together", () => {
    const evidence = makeEvidence("ev-refund", REFUND_CONTENT);
    const verdict = makeDefaultVerdict(
      false,
      "abstain",
      "missing_bridge_hop",
    );
    const response = finalizeRecallResponse({
      query: REFUND_QUERY,
      response: makeResponse(REFUND_QUERY, [evidence], {
        fencedContext: "STALE",
      }),
      defaultSufficiencyVerdict: verdict,
      k: 8,
      maxTokens: 2000,
    });
    expect(response.status).toBe("nothing_known");
    expect(response.items).toEqual([]);
    expect(response.fencedContext).toBe(renderFencedRecallContext([]));
    expect(response.fencedContext).not.toContain("STALE");
    expect(response.stats.returned).toBe(0);
    expect(response.stats.usedTokens).toBe(0);
    expect(response.stats.abstained).toBe(true);
    expect(response.stats.sufficiency).toBe(response.explanation?.sufficiency);
    expect(response.explanation?.sufficiency?.itemCount).toBe(0);
    expect(response.explanation?.sufficiency?.outcome).toBe("insufficient");
    expect(response.defaultSufficiency).toBe(response.stats.defaultSufficiency);
    expect(response.defaultSufficiency?.itemCount).toBe(0);
    expect(response.abstentionReason).toBe("missing_bridge_hop");
  });

  test("default packed sufficiency respects ablation flags", () => {
    const evidence = makeEvidence("ev-refund", REFUND_CONTENT);
    const response = finalizeRecallResponse({
      query: REFUND_QUERY,
      items: [evidence],
      k: 8,
      maxTokens: 2000,
      ablation: { defaultPackedSufficiency: false },
    });
    expect(response.defaultSufficiency).toBeUndefined();
    expect(response.explanation?.defaultSufficiency).toBeUndefined();
    expect(response.stats.defaultSufficiency).toBeUndefined();
  });

  test("packed sufficiency demotion clears stale fence and stats consistently", () => {
    const wrongEntity = makeEvidence(
      "ev-orion",
      "Orion SLA is 99.9 percent uptime.",
    );
    const response = finalizeRecallResponse({
      query: "What is the SLA for Aurora?",
      response: makeResponse("What is the SLA for Aurora?", [wrongEntity], {
        fencedContext: "STALE FENCE WITH ORION",
      }),
      k: 8,
      maxTokens: 2000,
    });
    expect(response.status).toBe("nothing_known");
    expect(response.items).toEqual([]);
    expect(response.fencedContext).toBe(renderFencedRecallContext([]));
    expect(response.fencedContext).not.toContain("Orion");
    expect(response.stats.returned).toBe(0);
    expect(response.stats.usedTokens).toBe(0);
    expect(response.stats.abstained).toBe(true);
    expect(response.stats.sufficiency).toBe(response.explanation?.sufficiency);
    expect(response.stats.sufficiency?.reason).toBe("missing_entity_anchor");
    expect(response.stats.sufficiency?.itemCount).toBe(0);
    expect(response.abstentionReason).toBe("missing_entity_anchor");
  });

  test("resolves request-level knobs and preserves response template metadata", () => {
    const evidence = makeEvidence("ev-refund", REFUND_CONTENT);
    const belief = makeBelief("b-contested", REFUND_BELIEF_CONTENT, {
      standing: "contested",
    });
    const template = makeResponse(REFUND_QUERY, [evidence], {
      scopesQueried: ["scope-test"],
      stats: makeStats(REFUND_QUERY, 8, {
        elapsedMs: 42,
        fusedCandidates: 7,
      }),
    });
    const response = finalizeRecallResponse({
      response: template,
      request: {
        query: REFUND_QUERY,
        k: 1,
        maxTokens: 2000,
        evidenceOnly: true,
        minRelevance: 0.5,
      },
      escalatedItems: [belief],
      useFastFallback: true,
    });
    expect(response.items.map((item) => item.id)).toEqual(["ev-refund"]);
    expect(response.stats.k).toBe(1);
    expect(response.stats.query).toBe(REFUND_QUERY);
    expect(response.stats.elapsedMs).toBe(42);
    expect(response.stats.fusedCandidates).toBe(7);
    expect(response.scopesQueried).toEqual(["scope-test"]);
    expect(response.defaultSufficiency).toBeUndefined();
    expect(response.fencedContext).toBe(
      renderFencedRecallContext(response.items),
    );
  });

  test("k caps returned items and stats agree with the fenced prefix", () => {
    const evidence = makeEvidence("ev-refund", REFUND_CONTENT);
    const b1 = makeBelief("b-1", REFUND_BELIEF_CONTENT, {
      standing: "contested",
    });
    const b2 = makeBelief("b-2", "Refund requests need a receipt.");
    const response = finalizeRecallResponse({
      query: REFUND_QUERY,
      items: [evidence],
      escalatedItems: [b2, b1],
      useFastFallback: true,
      k: 2,
      maxTokens: 2000,
      minRelevance: 0.5,
    });
    expect(response.items.map((item) => item.id)).toEqual([
      "ev-refund",
      "b-1",
    ]);
    expect(response.stats.k).toBe(2);
    expect(response.stats.returned).toBe(2);
    expect(response.fencedContext).toBe(
      renderFencedRecallContext(response.items),
    );
    expect(response.stats.usedTokens).toBe(countAllInItemTokens(response.items));
    expect(response.explanation?.sufficiency?.itemCount).toBe(2);
  });
});

describe("module hygiene", () => {
  test("source has no environment reads, new CORTEX_* variables or benchmark names", () => {
    const source = readFileSync(
      new URL("../src/p63-recall-finalizer.ts", import.meta.url),
      "utf8",
    );
    expect(source).not.toContain("process.env");
    expect(source).not.toContain("Bun.env");
    expect(source).not.toMatch(/CORTEX_[A-Z0-9_]+/u);
    const forbiddenNames = [
      "LongMemEval",
      "BEIR",
      "NFCorpus",
      "SciFact",
      "MuSiQue",
      "HippoRAG",
      "CHASE",
      "BM25",
      "BGE",
      "OpenAI",
      "Anthropic",
      "Claude",
    ];
    for (const name of forbiddenNames) {
      expect(source).not.toContain(name);
    }
  });
});
