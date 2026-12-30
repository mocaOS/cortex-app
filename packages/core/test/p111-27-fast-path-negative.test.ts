/**
 * Wave 111 lane 3 negative controls: prefix-safe p74 fast-path.
 *
 * Counterexamples:
 *  1. An over-budget whole-batch envelope must never be admitted by a fast path
 *     (including post-fit QFSR explanation re-attachment on a tight budget).
 *  2. Mutating a candidate item array during trimItemContentToBudget must not
 *     hit a stale array-identity derivedCache; the trimmed content, emitted
 *     explanation and combined token count must agree with a fresh derivation.
 *  3. A non-monotonic explanation payload (prefix fits, next prefix exceeds the
 *     budget, final whole batch fits again) must still obey the strict combined
 *     budget and the exact sequential first-failure prefix semantics.
 */

import { describe, expect, test } from "bun:test";

import { sha256Hex } from "../src/crypto.ts";
import { measureCombinedAgentVisibleTokens } from "../src/p63-recall-finalizer.ts";
import {
  finalizeAnyRecallResponse,
  verifyFinalizedResponseConsistency,
} from "../src/p74-unified-finalizer.ts";
import {
  P76_QFSR_SCHEMA,
  type QfsrDecision,
} from "../src/p76-qfsr-router.ts";
import type { RecallItem, RecallResponse, RecallStats } from "../src/types.ts";

const NOW = 1_700_000_000_000;

function makeEvidence(
  id: string,
  content: string,
  scopeId = "scope:a",
  extra: Partial<RecallItem> = {},
): RecallItem {
  return {
    id,
    type: "evidence",
    scopeId,
    score: 1,
    content,
    instruction: false,
    contentHash: `hash-${id}`,
    integrity: "verified_internal",
    recordedAt: NOW,
    sourceUri: "upload://p111-27.md",
    ...extra,
  };
}

function makeStats(query: string, count: number): RecallStats {
  return {
    scopeId: "scope:a",
    query,
    k: 8,
    fts: { candidates: count, bestScore: count > 0 ? 1 : 0 },
    vector: { candidates: 0, bestScore: 0 },
    ppr: { candidates: 0, bestScore: 0 },
    fusedCandidates: count,
    returned: count,
    abstained: count === 0,
    elapsedMs: 1,
  };
}

function makeResponse(
  items: RecallItem[],
  query: string,
  extra: Partial<RecallResponse> = {},
): RecallResponse {
  return {
    status: items.length === 0 ? "nothing_known" : "ok",
    items: [...items],
    watchDeltas: [],
    fencedContext: "",
    stats: makeStats(query, items.length),
    explanation: {},
    instruction: false,
    ...extra,
  };
}

/** Independent authoritative combined agent-visible token accounting. */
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

function budgetExceededIssues(
  audit: ReturnType<typeof finalizeAnyRecallResponse>["audit"],
) {
  return audit.issues.filter((issue) => issue.code === "budget_exceeded");
}

// ---------------------------------------------------------------------------
// Counterexample 1: over-budget whole-batch never admitted by the fast path
// ---------------------------------------------------------------------------

const NOTICE_QUERY = "Where must renewal notice be sent?";

function makeLargeQfsrDecision(): QfsrDecision {
  return {
    schema: P76_QFSR_SCHEMA,
    route: "answer",
    recallStatus: "ok",
    abstentionReason: null,
    strictEmpty: false,
    clarificationQuestion:
      "Clarify registered-address notice delivery: " +
      "registered-address ".repeat(200),
    clarificationOptions: [
      { branchId: "branch-registered-address", label: "registered address" },
    ],
    conflictPreserved: false,
    conflictUnderpacked: false,
    missingFacets: [],
    proofTokenCost: 12,
  };
}

function makeNoticeInput(): RecallResponse {
  const items = [
    makeEvidence(
      "ev-p111-27-notice-1",
      "Notice must be sent to the registered address on file.",
    ),
    makeEvidence(
      "ev-p111-27-notice-2",
      "Renewal notices use the registered address.",
    ),
  ];
  return makeResponse(items, NOTICE_QUERY, {
    explanation: { qfsrDecision: makeLargeQfsrDecision() },
  });
}

describe("p111-27 negative: over-budget whole-batch admission", () => {
  test("fast path never returns an over-budget whole-batch envelope", () => {
    const tightMaxTokens = 300;
    const { response, audit } = finalizeAnyRecallResponse(makeNoticeInput(), {
      route: "single_scope",
      maxTokens: tightMaxTokens,
    });

    const combined = combinedVisibleTokens(response);
    expect(combined).toBeLessThanOrEqual(tightMaxTokens);
    expect(budgetExceededIssues(audit)).toEqual([]);
    expect(audit.ok).toBe(true);

    const verify = verifyFinalizedResponseConsistency(response, {
      route: "single_scope",
      maxTokens: tightMaxTokens,
    });
    expect(budgetExceededIssues(verify)).toEqual([]);
    expect(verify.ok).toBe(true);
  });

  test("matched recovery control: exact-fit whole batch is admitted cleanly", () => {
    const full = finalizeAnyRecallResponse(makeNoticeInput(), {
      route: "single_scope",
      maxTokens: 100_000,
    });
    expect(full.audit.ok).toBe(true);
    expect(full.response.items).toHaveLength(2);
    const exactFit = combinedVisibleTokens(full.response);
    expect(exactFit).toBeGreaterThan(300);

    const recovered = finalizeAnyRecallResponse(makeNoticeInput(), {
      route: "single_scope",
      maxTokens: exactFit,
    });
    expect(combinedVisibleTokens(recovered.response)).toBeLessThanOrEqual(
      exactFit,
    );
    expect(budgetExceededIssues(recovered.audit)).toEqual([]);
    expect(recovered.audit.ok).toBe(true);
    expect(recovered.response.items).toHaveLength(2);
    expect(recovered.response.explanation?.qfsrDecision).toBeDefined();
  });
});

// ---------------------------------------------------------------------------
// Counterexample 2: mutated item array must not hit stale derivedCache
// ---------------------------------------------------------------------------

const TRIM_QUERY = "Explain the archive policy.";
const TRIM_QUOTE = "Warehouse storage policy applies.";
const REQUIRED_FACETS = [
  "tail facet alpha requirement one hundred",
  "tail facet beta requirement two hundred",
  "tail facet gamma requirement three hundred",
  "tail facet delta requirement four hundred",
  "tail facet epsilon requirement five hundred",
];
const TRIM_FILLER =
  "General handbook details about packaging storage and handling. ".repeat(15);
const TRIM_ORIGINAL_CONTENT = `${TRIM_QUOTE} ${TRIM_FILLER} ${REQUIRED_FACETS.join("; ")}.`;

function makeTrimItem(content: string): RecallItem {
  const contentHash = sha256Hex(content);
  return makeEvidence("ev-p111-27-trim-proof", content, "scope:trim", {
    contentHash,
    citations: [
      {
        evidenceId: "ev-p111-27-trim-proof",
        contentHash,
        quote: TRIM_QUOTE,
        quoteDigest: sha256Hex(TRIM_QUOTE),
        verifiedAt: "2026-12-28T18:00:00.000Z",
        quoteStatus: "verified",
        sourceUri: "upload://p111-27.md",
      },
    ],
  });
}

function makeTrimInput(content = TRIM_ORIGINAL_CONTENT): RecallResponse {
  return makeResponse([makeTrimItem(content)], TRIM_QUERY, {
    status: "nothing_known",
    abstentionReason: "insufficient_premise_support",
    explanation: {},
  });
}

describe("p111-27 negative: stale derivedCache after candidate mutation", () => {
  test("trimming a mutated candidate uses fresh derivation and strict budget", () => {
    const full = finalizeAnyRecallResponse(makeTrimInput(), {
      route: "single_scope",
      maxTokens: 100_000,
      trimItemContentToBudget: true,
      requiredFacets: REQUIRED_FACETS,
    });
    expect(full.audit.ok).toBe(true);
    const fullCombined = combinedVisibleTokens(full.response);
    const tightMaxTokens = fullCombined - 20;
    expect(tightMaxTokens).toBeGreaterThan(0);

    const { response, audit } = finalizeAnyRecallResponse(makeTrimInput(), {
      route: "single_scope",
      maxTokens: tightMaxTokens,
      trimItemContentToBudget: true,
      requiredFacets: REQUIRED_FACETS,
    });

    expect(audit.ok).toBe(true);
    expect(budgetExceededIssues(audit)).toEqual([]);
    expect(combinedVisibleTokens(response)).toBeLessThanOrEqual(
      tightMaxTokens,
    );
    expect(response.items).toHaveLength(1);
    const kept = response.items[0]!;
    expect(kept.content.length).toBeLessThan(TRIM_ORIGINAL_CONTENT.length);
    expect(kept.content).toContain(TRIM_QUOTE);
    expect(kept.citations?.[0]?.quote).toBe(TRIM_QUOTE);
    expect(response.stats.excerptedItems ?? 0).toBeGreaterThanOrEqual(1);

    // Re-derive from the exact final trimmed item with unlimited budget. The
    // emitted explanation and missing-facet state must match this fresh
    // derivation, not the pre-trim array entry cached by derivedCache.
    const fresh = finalizeAnyRecallResponse(makeTrimInput(kept.content), {
      route: "single_scope",
      maxTokens: 100_000,
      requiredFacets: REQUIRED_FACETS,
    });
    expect(fresh.audit.ok).toBe(true);
    expect(fresh.response.items).toHaveLength(1);
    expect(fresh.response.explanation).toEqual(response.explanation);
    const missingFacets =
      response.explanation?.qfsrDecision?.missingFacets ?? [];
    for (const facet of REQUIRED_FACETS) {
      if (!kept.content.includes(facet)) {
        expect(missingFacets).toContain(facet);
      }
    }
  });

  test("matched recovery control: high-budget trim keeps the whole item and explanation fresh", () => {
    const { response, audit } = finalizeAnyRecallResponse(makeTrimInput(), {
      route: "single_scope",
      maxTokens: 100_000,
      trimItemContentToBudget: true,
      requiredFacets: REQUIRED_FACETS,
    });
    expect(audit.ok).toBe(true);
    expect(budgetExceededIssues(audit)).toEqual([]);
    expect(response.items).toHaveLength(1);
    expect(response.items[0]?.content).toBe(TRIM_ORIGINAL_CONTENT);
    expect(combinedVisibleTokens(response)).toBeLessThanOrEqual(100_000);
    expect(response.explanation?.qfsrDecision).toBeDefined();
  });
});

// ---------------------------------------------------------------------------
// Counterexample 3: non-monotonic explanation payload budget & equivalence
// ---------------------------------------------------------------------------

const AMBIGUOUS_QUERY = "mercury account";
const LONG_ALPHA = `A${"a".repeat(299)}`;
const LONG_BETA = `C${"c".repeat(299)}`;
const ENTITY_ONE = `Mercury ${LONG_ALPHA} Finance`;
const ENTITY_TWO = `Mercury ${LONG_BETA} Planet`;
const AMBIGUOUS_FILLER =
  "General handbook details about operations and procedures. ".repeat(5);

function makeNonMonotonicItems(): RecallItem[] {
  return [
    makeEvidence(
      "ev-p111-27-mercury-a",
      `${ENTITY_ONE} operations overview about ${AMBIGUOUS_FILLER} account.`,
      "scope-mercury-finance",
    ),
    makeEvidence(
      "ev-p111-27-mercury-b",
      `${ENTITY_TWO} orbital operations about ${AMBIGUOUS_FILLER} account.`,
      "scope-mercury-planet",
    ),
    makeEvidence(
      "ev-p111-27-mercury-c",
      "mercury account summary.",
      "scope-mercury-finance",
    ),
  ];
}

describe("p111-27 negative: non-monotonic explanation payload", () => {
  test("non-monotonic payload obeys strict budget and sequential first-failure equivalence", () => {
    const items = makeNonMonotonicItems();
    const allHigh = finalizeAnyRecallResponse(
      makeResponse(items, AMBIGUOUS_QUERY),
      { route: "single_scope", maxTokens: 100_000 },
    );
    expect(allHigh.audit.ok).toBe(true);
    expect(allHigh.response.items.map((item) => item.id)).toEqual([
      "ev-p111-27-mercury-a",
      "ev-p111-27-mercury-b",
      "ev-p111-27-mercury-c",
    ]);
    const allCombined = combinedVisibleTokens(allHigh.response);

    // The two-item prefix triggers a large clarification explanation and is
    // over budget while the three-item whole batch fits again: T is not
    // monotone across prefixes.
    const twoHigh = finalizeAnyRecallResponse(
      makeResponse(items.slice(0, 2), AMBIGUOUS_QUERY),
      { route: "single_scope", maxTokens: 100_000 },
    );
    expect(twoHigh.response.explanation?.qfsrDecision?.route).toBe("clarify");
    const twoCombined = combinedVisibleTokens(twoHigh.response);
    expect(twoCombined).toBeGreaterThan(allCombined);

    const { response, audit } = finalizeAnyRecallResponse(
      makeResponse(items, AMBIGUOUS_QUERY),
      { route: "single_scope", maxTokens: allCombined },
    );

    expect(combinedVisibleTokens(response)).toBeLessThanOrEqual(allCombined);
    expect(budgetExceededIssues(audit)).toEqual([]);
    expect(audit.ok).toBe(true);

    // Exact sequential first-failure scan: prefix 1 fits, prefix 2 exceeds the
    // budget, so packing stops at item 1 even though the whole batch fits.
    expect(response.items.map((item) => item.id)).toEqual([
      "ev-p111-27-mercury-a",
    ]);
    expect(response.fencedContext).not.toContain("ev-p111-27-mercury-b");
    expect(response.fencedContext).not.toContain("ev-p111-27-mercury-c");
  });

  test("matched recovery control: generous budget keeps the full non-monotonic batch", () => {
    const recovered = finalizeAnyRecallResponse(
      makeResponse(makeNonMonotonicItems(), AMBIGUOUS_QUERY),
      { route: "single_scope", maxTokens: 100_000 },
    );
    expect(recovered.audit.ok).toBe(true);
    expect(budgetExceededIssues(recovered.audit)).toEqual([]);
    expect(combinedVisibleTokens(recovered.response)).toBeLessThanOrEqual(
      100_000,
    );
    expect(recovered.response.items.map((item) => item.id)).toEqual([
      "ev-p111-27-mercury-a",
      "ev-p111-27-mercury-b",
      "ev-p111-27-mercury-c",
    ]);
    expect(recovered.response.explanation?.qfsrDecision?.route).toBe("answer");
  });
});
