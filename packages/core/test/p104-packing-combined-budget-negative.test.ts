/**
 * Wave 104 lane 3 negative controls: one serialized fit decision must include
 * fence, metadata envelope, neighbor context, watch deltas and living-page
 * fields. One token below the combined visible exact fit must withhold the
 * affected decisive group whole with an explicit missing-facet/omission
 * receipt; it must never slice a proof or exceed the combined visible budget.
 */

import { describe, expect, test } from "bun:test";

import { estimateTokensCount } from "../src/excerpt.ts";
import {
  finalizeAnyRecallResponse,
  verifyFinalizedResponseConsistency,
} from "../src/p74-unified-finalizer.ts";
import {
  finalizeRecallResponse,
  measurePinnedTokens,
} from "../src/p63-recall-finalizer.ts";
import type { RecallItem, RecallResponse, RecallStats } from "../src/types.ts";

const NOW = 1_700_000_000_000;
const SCOPE = "scope-p104-lane3";
const QUERY = "Where must renewal notice be sent?";
const DECISIVE_FACET = "registered address";
const DECISIVE_ID = "ev-decisive";
const SUPPORT_ID = "ev-support";

const SUPPORT_CONTENT = "Renewal requires written notice before term end.";
const DECISIVE_CONTENT =
  "Notice must be sent to the registered address on file.";

function makeEvidence(
  id: string,
  content: string,
  score: number,
): RecallItem {
  return {
    id,
    type: "evidence",
    scopeId: SCOPE,
    score,
    content,
    instruction: false,
    contentHash: `hash-${id}`,
    integrity: "verified_internal",
    recordedAt: NOW,
    sourceUri: "upload://lease.md",
  };
}

function makeStats(overrides: Partial<RecallStats> = {}): RecallStats {
  return {
    scopeId: SCOPE,
    query: QUERY,
    k: 8,
    fts: { candidates: 0, bestScore: 0 },
    vector: { candidates: 0, bestScore: 0 },
    ppr: { candidates: 0, bestScore: 0 },
    fusedCandidates: 2,
    returned: 2,
    abstained: false,
    elapsedMs: 1,
    ...overrides,
  };
}

function makeWatchDeltas(): RecallResponse["watchDeltas"] {
  return [
    {
      watchId: "watch-lease-1",
      scopeId: SCOPE,
      eventType: "evidence_recorded",
      targetId: DECISIVE_ID,
      summary:
        "Watch page delta: lease renewal delivery evidence changed for the registered address.",
      seq: 9,
      createdAt: NOW,
    },
  ];
}

function makeLivingBlocks(): RecallResponse["livingBlocks"] {
  return {
    schema: "cortex/p74-living-recall@1",
    activeBlocks: [
      {
        blockId: "page-lease-1",
        scopeId: SCOPE,
        slug: "lease-renewal",
        heading: "Lease renewal",
        status: "active",
        text: "Living page summary: registered address is the delivery channel for renewal notice.",
        supportIds: [DECISIVE_ID],
        invalidatedSupportIds: [],
        repairPaused: false,
        overlayApplied: false,
      },
    ],
    withheldBlocks: [],
    blockedBlocks: [],
    wroteToStorage: false,
  };
}

const NEIGHBOR_FENCE_LINE =
  "[neighbor_context nb-lease-1 of=ev-support trust=verified_internal] Adjacent clause: notice may be delivered electronically.";

function makeSideFixtures(): {
  watchDeltas: RecallResponse["watchDeltas"];
  livingBlocks: NonNullable<RecallResponse["livingBlocks"]> | undefined;
  fencedContext: string;
} {
  return {
    watchDeltas: makeWatchDeltas(),
    livingBlocks: makeLivingBlocks(),
    fencedContext: NEIGHBOR_FENCE_LINE,
  };
}

/**
 * Independent combined visible token accounting under the declared pinned
 * UTF-8 byte tokenizer: fence (including item metadata envelope and neighbor
 * context lines), contested alternatives, watch deltas, living-page
 * projection and explanation bytes.
 */
function combinedVisibleTokens(
  response: RecallResponse,
  options: { excludeAlternatives?: boolean; excludeExplanation?: boolean } = {},
): number {
  const fence = response.fencedContext ?? "";
  let total = measurePinnedTokens(fence);
  if (options.excludeAlternatives !== true) {
    for (const item of response.items) {
      for (const alternative of item.contestedAlternatives ?? []) {
        if (fence.includes(alternative.content)) continue;
        const line = `[alternative ${alternative.beliefId} standing=${alternative.standing}] ${alternative.content}`;
        total += measurePinnedTokens(line);
      }
    }
  }
  if (Array.isArray(response.watchDeltas) && response.watchDeltas.length > 0) {
    total += measurePinnedTokens(JSON.stringify(response.watchDeltas));
  }
  if (response.livingBlocks !== undefined) {
    total += measurePinnedTokens(JSON.stringify(response.livingBlocks));
  }
  if (options.excludeExplanation !== true && response.explanation !== undefined) {
    total += measurePinnedTokens(JSON.stringify(response.explanation));
  }
  return total;
}

function collectStrings(value: unknown, out: string[] = []): string[] {
  if (typeof value === "string") {
    out.push(value);
    return out;
  }
  if (Array.isArray(value)) {
    for (const entry of value) collectStrings(entry, out);
    return out;
  }
  if (value !== null && typeof value === "object") {
    for (const [key, entry] of Object.entries(value)) {
      if (/omission|omitted|withheld|missing|receipt|budget/i.test(key)) {
        collectStrings(entry, out);
      } else if (key !== "items" && key !== "fencedContext") {
        collectStrings(entry, out);
      }
    }
  }
  return out;
}

function hasExplicitReceipt(
  response: RecallResponse,
  decisiveId: string,
  facet: string,
): boolean {
  const qfsr = response.explanation?.qfsrDecision;
  if (
    Array.isArray(qfsr?.missingFacets) &&
    qfsr.missingFacets.some(
      (entry) =>
        entry.toLowerCase().includes(facet.toLowerCase()) ||
        /conflict_counter_side|budget_insufficient|omitted|withheld/i.test(entry),
    )
  ) {
    return true;
  }
  const abstention = response.abstentionReason;
  if (
    typeof abstention === "string" &&
    (abstention.toLowerCase().includes(facet.toLowerCase()) ||
      /missing|facet|omitted|withheld|budget|conflict_underpacked|empty_evidence/i.test(
        abstention,
      ))
  ) {
    return true;
  }
  const haystack = collectStrings({
    explanation: response.explanation,
    stats: response.stats,
    ...(response as unknown as Record<string, unknown>),
  }).join("\n");
  if (/omission|omitted|withheld|missing[_ -]?facet/i.test(haystack)) {
    const names =
      haystack.includes(decisiveId) ||
      haystack.toLowerCase().includes(facet.toLowerCase());
    if (names) return true;
  }
  return false;
}

function expectWithheldCleanly(
  response: RecallResponse,
  budget: number,
  decisiveIds: readonly string[],
  facet: string,
): void {
  expect(combinedVisibleTokens(response)).toBeLessThanOrEqual(budget);
  for (const id of decisiveIds) {
    expect(response.items.some((item) => item.id === id)).toBe(false);
    expect(response.fencedContext).not.toContain(id);
  }
  expect(
    response.status === "nothing_known" || response.items.length > 0,
  ).toBe(true);
  expect(hasExplicitReceipt(response, decisiveIds[0] ?? "", facet)).toBe(true);
}

function makeP74Base(options: { withSides: boolean }): RecallResponse {
  const support = makeEvidence(SUPPORT_ID, SUPPORT_CONTENT, 1);
  const decisive = makeEvidence(DECISIVE_ID, DECISIVE_CONTENT, 0.9);
  const sides = options.withSides
    ? makeSideFixtures()
    : { watchDeltas: [], livingBlocks: undefined, fencedContext: "" };
  return {
    status: "ok",
    items: [support, decisive],
    watchDeltas: sides.watchDeltas,
    ...(sides.livingBlocks !== undefined
      ? { livingBlocks: sides.livingBlocks }
      : {}),
    fencedContext: sides.fencedContext,
    explanation: {
      sufficiency: {
        rule: "packed_sufficiency",
        applied: true,
        outcome: "sufficient",
        crossLingual: false,
        conflictVisible: false,
        anchorsFound: 1,
        anchorsMatched: 1,
        propertyTerms: 0,
        propertyTermsMatched: 0,
        itemCount: 2,
      },
    },
    stats: makeStats(),
    instruction: false,
  };
}

function makeP63Base(options: { withSides: boolean; items: RecallItem[] }): RecallResponse {
  const sides = options.withSides
    ? makeSideFixtures()
    : { watchDeltas: [], livingBlocks: undefined, fencedContext: "" };
  return {
    status: "ok",
    items: options.items,
    watchDeltas: sides.watchDeltas,
    ...(sides.livingBlocks !== undefined
      ? { livingBlocks: sides.livingBlocks }
      : {}),
    fencedContext: sides.fencedContext,
    stats: makeStats({ fusedCandidates: options.items.length }),
    instruction: false,
  };
}

describe("p104-27 negative: combined visible budget must account for side channels", () => {
  test("p74 verifier rejects one token short of combined fence+neighbor+watch+page exact fit", () => {
    const base = makeP74Base({ withSides: true });
    const full = finalizeAnyRecallResponse(base, {
      route: "single_scope",
      maxTokens: 100_000,
      requiredFacets: [DECISIVE_FACET],
    });
    const exactFit = combinedVisibleTokens(full.response);
    expect(full.response.items.map((item) => item.id)).toEqual([
      SUPPORT_ID,
      DECISIVE_ID,
    ]);
    expect(combinedVisibleTokens(full.response)).toBe(exactFit);

    // Matched exact-fit control.
    const exact = finalizeAnyRecallResponse(base, {
      route: "single_scope",
      maxTokens: exactFit,
      requiredFacets: [DECISIVE_FACET],
    });
    expect(exact.response.items.map((item) => item.id)).toEqual([
      SUPPORT_ID,
      DECISIVE_ID,
    ]);
    expect(combinedVisibleTokens(exact.response)).toBeLessThanOrEqual(exactFit);
    const exactVerify = verifyFinalizedResponseConsistency(exact.response, {
      route: "single_scope",
      maxTokens: exactFit,
    });
    expect(exactVerify.ok).toBe(true);
    expect(exactVerify.issues).toEqual([]);

    // One token short: the combined visible payload exceeds maxTokens even
    // though the fence alone fits; the verifier must flag budget_exceeded.
    const oneShortVerify = verifyFinalizedResponseConsistency(exact.response, {
      route: "single_scope",
      maxTokens: exactFit - 1,
    });
    expect(oneShortVerify.ok).toBe(false);
    expect(
      oneShortVerify.issues.some(
        (issue) =>
          issue.code === "budget_exceeded" ||
          /budget|watch|living|page|combined|visible/i.test(issue.detail),
      ),
    ).toBe(true);
  });

  test("p74 finalizer withholds the decisive tail group cleanly at combined exactFit - 1", () => {
    const base = makeP74Base({ withSides: true });
    const full = finalizeAnyRecallResponse(base, {
      route: "single_scope",
      maxTokens: 100_000,
      requiredFacets: [DECISIVE_FACET],
    });
    const exactFit = combinedVisibleTokens(full.response);

    const exact = finalizeAnyRecallResponse(base, {
      route: "single_scope",
      maxTokens: exactFit,
      requiredFacets: [DECISIVE_FACET],
    });
    expect(exact.audit.ok).toBe(true);
    expect(exact.response.items.map((item) => item.id)).toEqual([
      SUPPORT_ID,
      DECISIVE_ID,
    ]);
    expect(exact.response.fencedContext).toContain(DECISIVE_CONTENT);

    const oneShort = finalizeAnyRecallResponse(base, {
      route: "single_scope",
      maxTokens: exactFit - 1,
      requiredFacets: [DECISIVE_FACET],
    });
    expectWithheldCleanly(
      oneShort.response,
      exactFit - 1,
      [DECISIVE_ID],
      DECISIVE_FACET,
    );
    expect(oneShort.response.fencedContext).not.toContain(
      DECISIVE_CONTENT.slice(0, 16),
    );
  });

  test("p74 trimItemContentToBudget must omit the decisive proof whole instead of slicing mid-proof at exactFit - 1", () => {
    const base = makeP74Base({ withSides: false });
    const single = { ...base, items: [makeEvidence(DECISIVE_ID, DECISIVE_CONTENT, 1)] };
    const full = finalizeAnyRecallResponse(single, {
      route: "single_scope",
      maxTokens: 100_000,
      requiredFacets: [DECISIVE_FACET],
    });
    const exactFit = combinedVisibleTokens(full.response);

    const exact = finalizeAnyRecallResponse(single, {
      route: "single_scope",
      maxTokens: exactFit,
      requiredFacets: [DECISIVE_FACET],
      trimItemContentToBudget: true,
    });
    expect(exact.response.items.map((item) => item.id)).toEqual([DECISIVE_ID]);
    expect(exact.response.items[0]?.content).toBe(DECISIVE_CONTENT);

    const oneShort = finalizeAnyRecallResponse(single, {
      route: "single_scope",
      maxTokens: exactFit - 1,
      requiredFacets: [DECISIVE_FACET],
      trimItemContentToBudget: true,
    });
    expect(combinedVisibleTokens(oneShort.response)).toBeLessThanOrEqual(
      exactFit - 1,
    );
    for (const item of oneShort.response.items) {
      expect(item.content).not.toBe(DECISIVE_CONTENT.slice(0, 20));
      expect(DECISIVE_CONTENT.startsWith(item.content)).toBe(false);
    }
    expectWithheldCleanly(
      oneShort.response,
      exactFit - 1,
      [DECISIVE_ID],
      DECISIVE_FACET,
    );
  });

  test("p63 finalizer accounts for fence+watch+page side channels and withholds the decisive tail at exactFit - 1", () => {
    const items = [
      makeEvidence(SUPPORT_ID, SUPPORT_CONTENT, 1),
      makeEvidence(DECISIVE_ID, DECISIVE_CONTENT, 0.9),
    ];
    const base = makeP63Base({ withSides: true, items });
    const full = finalizeRecallResponse({
      response: base,
      query: QUERY,
      k: 8,
      maxTokens: 100_000,
      defaultPackedSufficiency: false,
      requiredFacets: [DECISIVE_FACET],
    });
    const exactFit = combinedVisibleTokens(full);
    expect(full.items.map((item) => item.id)).toEqual([
      SUPPORT_ID,
      DECISIVE_ID,
    ]);

    const exact = finalizeRecallResponse({
      response: base,
      query: QUERY,
      k: 8,
      maxTokens: exactFit,
      defaultPackedSufficiency: false,
      requiredFacets: [DECISIVE_FACET],
    });
    expect(exact.items.map((item) => item.id)).toEqual([
      SUPPORT_ID,
      DECISIVE_ID,
    ]);
    expect(combinedVisibleTokens(exact)).toBeLessThanOrEqual(exactFit);

    const oneShort = finalizeRecallResponse({
      response: base,
      query: QUERY,
      k: 8,
      maxTokens: exactFit - 1,
      defaultPackedSufficiency: false,
      requiredFacets: [DECISIVE_FACET],
    });
    expectWithheldCleanly(
      oneShort,
      exactFit - 1,
      [DECISIVE_ID],
      DECISIVE_FACET,
    );
  });

  test("p63 conflict pair with watch/page side channels never leaves a singleton side visible at exactFit - 1", () => {
    const primary: RecallItem = {
      ...makeEvidence("b-side-a", "Renewal requires written notice thirty days before term end.", 1),
      type: "belief",
      standing: "contested",
      claimKey: "claim:renewal-notice",
      contestedAlternatives: [
        {
          beliefId: "b-side-b",
          content: "Renewal is automatic unless cancelled within seven days.",
          standing: "proposed",
          authorPrincipalId: "agent:other",
        },
      ],
    };
    const opposing: RecallItem = {
      ...makeEvidence("b-side-b", "Renewal is automatic unless cancelled within seven days.", 0.95),
      type: "belief",
      standing: "proposed",
      claimKey: "claim:renewal-notice",
      contestedAlternatives: [
        {
          beliefId: "b-side-a",
          content: "Renewal requires written notice thirty days before term end.",
          standing: "contested",
          authorPrincipalId: "agent:other",
        },
      ],
    };
    const base = makeP63Base({ withSides: true, items: [primary, opposing] });
    const full = finalizeRecallResponse({
      response: base,
      query: "renewal written notice",
      k: 8,
      maxTokens: 100_000,
      defaultPackedSufficiency: false,
      conflictVisible: true,
    });
    const exactFit = combinedVisibleTokens(full);
    expect(full.items.map((item) => item.id)).toEqual([
      "b-side-a",
      "b-side-b",
    ]);
    expect(full.explanation?.qfsrDecision?.route).toBe("conflict");

    const exact = finalizeRecallResponse({
      response: base,
      query: "renewal written notice",
      k: 8,
      maxTokens: exactFit,
      defaultPackedSufficiency: false,
      conflictVisible: true,
    });
    expect(exact.items.map((item) => item.id)).toEqual([
      "b-side-a",
      "b-side-b",
    ]);
    expect(combinedVisibleTokens(exact)).toBeLessThanOrEqual(exactFit);

    const oneShort = finalizeRecallResponse({
      response: base,
      query: "renewal written notice",
      k: 8,
      maxTokens: exactFit - 1,
      defaultPackedSufficiency: false,
      conflictVisible: true,
    });
    expect(combinedVisibleTokens(oneShort)).toBeLessThanOrEqual(exactFit - 1);
    expect(oneShort.items.some((item) => item.id === "b-side-a")).toBe(false);
    expect(oneShort.items.some((item) => item.id === "b-side-b")).toBe(false);
    expect(oneShort.fencedContext).not.toContain("b-side-a");
    expect(oneShort.fencedContext).not.toContain("b-side-b");
    expect(oneShort.status).toBe("nothing_known");
    const decision = oneShort.explanation?.qfsrDecision;
    expect(
      decision?.conflictUnderpacked === true ||
        decision?.missingFacets.includes("conflict_counter_side") === true ||
        /conflict_underpacked|conflict_counter_side/.test(
          `${oneShort.abstentionReason ?? ""} ${oneShort.explanation?.sufficiency?.reason ?? ""}`,
        ),
    ).toBe(true);
  });

  test("multibyte UTF-8 content uses pinned byte tokenizer: exact-fit retains and exactFit - 1 withholds cleanly", () => {
    const multibyteSupport =
      "Renewal requires written notice before term end. 契約更新の通知は書面で必要です。";
    const multibyteDecisive =
      "Notice must be sent to the registered address on file. 東京の登録住所へ通知を送付してください。🚚📦";
    const base = makeP74Base({ withSides: true });
    base.items = [
      makeEvidence(SUPPORT_ID, multibyteSupport, 1),
      makeEvidence(DECISIVE_ID, multibyteDecisive, 0.9),
    ];
    const full = finalizeAnyRecallResponse(base, {
      route: "single_scope",
      maxTokens: 100_000,
      requiredFacets: [DECISIVE_FACET],
    });
    expect(full.response.items.map((item) => item.id)).toEqual([
      SUPPORT_ID,
      DECISIVE_ID,
    ]);
    const pinnedFenceTokens = measurePinnedTokens(full.response.fencedContext);
    const charFenceTokens = estimateTokensCount(full.response.fencedContext);
    expect(pinnedFenceTokens).toBeGreaterThan(charFenceTokens);
    const exactFit = combinedVisibleTokens(full.response);

    const exact = finalizeAnyRecallResponse(base, {
      route: "single_scope",
      maxTokens: exactFit,
      requiredFacets: [DECISIVE_FACET],
    });
    expect(exact.audit.ok).toBe(true);
    expect(exact.response.items.map((item) => item.id)).toEqual([
      SUPPORT_ID,
      DECISIVE_ID,
    ]);
    expect(combinedVisibleTokens(exact.response)).toBeLessThanOrEqual(exactFit);

    const oneShort = finalizeAnyRecallResponse(base, {
      route: "single_scope",
      maxTokens: exactFit - 1,
      requiredFacets: [DECISIVE_FACET],
    });
    expectWithheldCleanly(
      oneShort.response,
      exactFit - 1,
      [DECISIVE_ID],
      DECISIVE_FACET,
    );
  });

  test("p63 counts contestedAlternatives in the combined fit budget at exact-fit and withholds at exactFit - 1", () => {
    const primary: RecallItem = {
      ...makeEvidence(
        "b-side-a",
        "Renewal requires written notice thirty days before term end.",
        1,
      ),
      type: "belief",
      kind: "fact",
      standing: "contested",
      claimKey: "claim:renewal-notice",
      contestedAlternatives: [
        {
          beliefId: "b-side-b",
          content:
            "Renewal requires written notice thirty days before term end, unless the registered portal grants an extension.",
          standing: "proposed",
          authorPrincipalId: "agent:other",
        },
      ],
    };
    const opposing: RecallItem = {
      ...makeEvidence(
        "b-side-b",
        "Renewal is automatic unless cancelled within seven days.",
        0.95,
      ),
      type: "belief",
      kind: "fact",
      standing: "proposed",
      claimKey: "claim:renewal-notice",
      contestedAlternatives: [
        {
          beliefId: "b-side-a",
          content:
            "Renewal is automatic unless cancelled within seven days, except by written notice.",
          standing: "contested",
          authorPrincipalId: "agent:other",
        },
      ],
    };
    const base = makeP63Base({ withSides: true, items: [primary, opposing] });
    const full = finalizeRecallResponse({
      response: base,
      query: "renewal written notice",
      k: 8,
      maxTokens: 100_000,
      defaultPackedSufficiency: false,
      conflictVisible: true,
    });
    expect(full.items.map((item) => item.id)).toEqual([
      "b-side-a",
      "b-side-b",
    ]);
    const exactFit = combinedVisibleTokens(full);
    const withoutAlternatives = combinedVisibleTokens(full, {
      excludeAlternatives: true,
    });
    expect(exactFit).toBeGreaterThan(withoutAlternatives);
    expect(withoutAlternatives).toBeLessThanOrEqual(exactFit - 1);

    const exact = finalizeRecallResponse({
      response: base,
      query: "renewal written notice",
      k: 8,
      maxTokens: exactFit,
      defaultPackedSufficiency: false,
      conflictVisible: true,
    });
    expect(exact.items.map((item) => item.id)).toEqual([
      "b-side-a",
      "b-side-b",
    ]);
    expect(combinedVisibleTokens(exact)).toBeLessThanOrEqual(exactFit);

    const oneShort = finalizeRecallResponse({
      response: base,
      query: "renewal written notice",
      k: 8,
      maxTokens: exactFit - 1,
      defaultPackedSufficiency: false,
      conflictVisible: true,
    });
    expectWithheldCleanly(oneShort, exactFit - 1, ["b-side-a", "b-side-b"], DECISIVE_FACET);
    expect(oneShort.fencedContext).not.toContain("b-side-a");
    expect(oneShort.fencedContext).not.toContain("b-side-b");
  });

  test("p74 counts explanation bytes in the combined fit budget at exact-fit and withholds at exactFit - 1", () => {
    const base = makeP74Base({ withSides: true });
    const full = finalizeAnyRecallResponse(base, {
      route: "single_scope",
      maxTokens: 100_000,
      requiredFacets: [DECISIVE_FACET],
    });
    expect(full.response.items.map((item) => item.id)).toEqual([
      SUPPORT_ID,
      DECISIVE_ID,
    ]);
    const exactFit = combinedVisibleTokens(full.response);
    const withoutExplanation = combinedVisibleTokens(full.response, {
      excludeExplanation: true,
    });
    expect(exactFit).toBeGreaterThan(withoutExplanation);
    expect(withoutExplanation).toBeLessThanOrEqual(exactFit - 1);

    const exact = finalizeAnyRecallResponse(base, {
      route: "single_scope",
      maxTokens: exactFit,
      requiredFacets: [DECISIVE_FACET],
    });
    expect(exact.audit.ok).toBe(true);
    expect(exact.response.items.map((item) => item.id)).toEqual([
      SUPPORT_ID,
      DECISIVE_ID,
    ]);
    expect(combinedVisibleTokens(exact.response)).toBeLessThanOrEqual(exactFit);

    const oneShort = finalizeAnyRecallResponse(base, {
      route: "single_scope",
      maxTokens: exactFit - 1,
      requiredFacets: [DECISIVE_FACET],
    });
    expectWithheldCleanly(
      oneShort.response,
      exactFit - 1,
      [DECISIVE_ID],
      DECISIVE_FACET,
    );
  });

  test("p63 counts explanation bytes in the combined fit budget at exact-fit and withholds at exactFit - 1", () => {
    const items = [
      makeEvidence(SUPPORT_ID, SUPPORT_CONTENT, 1),
      makeEvidence(DECISIVE_ID, DECISIVE_CONTENT, 0.9),
    ];
    const base = makeP63Base({ withSides: true, items });
    const full = finalizeRecallResponse({
      response: base,
      query: QUERY,
      k: 8,
      maxTokens: 100_000,
      defaultPackedSufficiency: false,
      requiredFacets: [DECISIVE_FACET],
    });
    expect(full.items.map((item) => item.id)).toEqual([
      SUPPORT_ID,
      DECISIVE_ID,
    ]);
    const exactFit = combinedVisibleTokens(full);
    const withoutExplanation = combinedVisibleTokens(full, {
      excludeExplanation: true,
    });
    expect(exactFit).toBeGreaterThan(withoutExplanation);
    expect(withoutExplanation).toBeLessThanOrEqual(exactFit - 1);

    const exact = finalizeRecallResponse({
      response: base,
      query: QUERY,
      k: 8,
      maxTokens: exactFit,
      defaultPackedSufficiency: false,
      requiredFacets: [DECISIVE_FACET],
    });
    expect(exact.items.map((item) => item.id)).toEqual([
      SUPPORT_ID,
      DECISIVE_ID,
    ]);
    expect(combinedVisibleTokens(exact)).toBeLessThanOrEqual(exactFit);

    const oneShort = finalizeRecallResponse({
      response: base,
      query: QUERY,
      k: 8,
      maxTokens: exactFit - 1,
      defaultPackedSufficiency: false,
      requiredFacets: [DECISIVE_FACET],
    });
    expectWithheldCleanly(
      oneShort,
      exactFit - 1,
      [DECISIVE_ID],
      DECISIVE_FACET,
    );
  });
});
