/**
 * Wave 51 `p51-scopes` — federated scope and final-sufficiency controls.
 *
 * Pins four multi-scope read promises at the pure `MultiScopeRecallAdapter`
 * seam and the pure excerpt-packer seam:
 *
 *  1. A denied explicit scope fails closed: a `scope_forbidden` from one
 *     explicit target is never silently swallowed into an answer from another
 *     scope (with a permitted-scope positive control).
 *  2. An empty authorized scope set returns an honest `scope_empty` answer
 *     without probing any adapter scope (with a non-empty positive control).
 *  3. Low-confidence weak topical matches merged across scopes cannot become a
 *     confident answer by federation; final sufficiency is applied to the
 *     globally ranked, permitted, packed pool (with a strong-passage control).
 *  4. A required span that survives retrieval but is lost during final token
 *     packing cannot still return `ok` without that span: the result is either
 *     demoted to `nothing_known` or the span is preserved in the returned
 *     excerpt (with a larger-budget positive control).
 *
 * Every negative case carries a safe, bounded abstention reason and no
 * answer-bearing item or fence text when the answer is withheld.
 */

import { describe, expect, test } from "bun:test";

import {
  CortexError,
  packRecallItems,
  recallAcrossScopes,
  resolveCoreRecallScopes,
  type MultiScopeRecallAdapter,
  type RecallItem,
  type RecallRequest,
  type RecallResponse,
} from "../src/index.ts";

const LOW_CONFIDENCE_QUERY = "What is the approval ceiling for Project Atlas?";
const RUNBOOK_QUERY = "What is the calibration interval for runbook QX-42?";
const RUNBOOK_CONTENT =
  "Calibration interval overview. " +
  "The calibration interval for workshop equipment is reviewed each quarter during routine maintenance. ".repeat(
    8,
  ) +
  "Runbook QX-42 records the approved value as 90 days.";

function itemKey(item: Pick<RecallItem, "type" | "id">): string {
  return `${item.type}:${item.id}`;
}

function evidenceItem(
  scopeId: string,
  id: string,
  content: string,
  score = 1,
): RecallItem {
  return {
    id,
    type: "evidence",
    scopeId,
    score,
    content,
    instruction: false,
    contentHash: `hash_${id}`,
    integrity: "agent_derived",
    recordedAt: 1,
    sourceUri: `repo://${scopeId}`,
  };
}

function scopeResponse(
  scopeId: string,
  query: string,
  items: RecallItem[],
): RecallResponse {
  const abstained = items.length === 0;
  return {
    status: abstained ? "nothing_known" : "ok",
    items,
    watchDeltas: [],
    fencedContext: "",
    instruction: false,
    ...(abstained ? { abstentionReason: "no_candidates" } : {}),
    stats: {
      scopeId,
      query,
      k: 8,
      fts: { candidates: items.length, bestScore: items.length > 0 ? 1 : 0 },
      vector: { candidates: 0, bestScore: 0 },
      ppr: { candidates: 0, bestScore: 0 },
      fusedCandidates: items.length,
      returned: items.length,
      abstained,
      elapsedMs: 1,
    },
  };
}

interface AdapterSpy {
  adapter: MultiScopeRecallAdapter;
  queriedScopes: string[];
}

function makeAdapter(config: {
  recall: (scopeId: string, request: RecallRequest) => RecallResponse;
  calibrated: boolean;
  lexical?: (query: string, items: readonly RecallItem[]) => Map<string, number>;
  dense?: (items: readonly RecallItem[]) => Map<string, number>;
}): AdapterSpy {
  const queriedScopes: string[] = [];
  const adapter: MultiScopeRecallAdapter = {
    recallSingleScope: async (request) => {
      const scopeId = String(request.scopeId);
      queriedScopes.push(scopeId);
      return config.recall(scopeId, request);
    },
    hasReranker: () => false,
    isCalibratedEmbedder: () => config.calibrated,
    embedQueryVector: async () => new Float32Array([1, 0, 0, 0]),
    prescreenScopes: async () => [],
    rerankCandidates: async () => [],
    lexicalScores: async (query, items) =>
      config.lexical ? config.lexical(query, items) : new Map<string, number>(),
    denseScores: async (items) =>
      config.dense ? config.dense(items) : new Map<string, number>(),
    now: () => Date.now(),
  };
  return { adapter, queriedScopes };
}

/** Safe, bounded reasoning: a non-empty code that leaks no query/content/scope. */
function expectSafeReason(
  reason: string | undefined,
  forbiddenSubstrings: readonly string[],
): void {
  expect(typeof reason).toBe("string");
  expect((reason ?? "").length).toBeGreaterThan(0);
  for (const fragment of forbiddenSubstrings) {
    expect(reason ?? "").not.toContain(fragment);
  }
}

describe("federated scope boundary controls", () => {
  test("a denied explicit scope fails closed instead of being silently skipped", async () => {
    const scopeA = "scope:allowed";
    const scopeB = "scope:denied";
    const item = evidenceItem(scopeA, "ev_allowed", "Workshop approval memo.");
    const { adapter } = makeAdapter({
      calibrated: false,
      recall: (scopeId, request) => {
        if (scopeId === scopeA) return scopeResponse(scopeA, request.query, [item]);
        throw new CortexError(
          "scope_forbidden",
          `key scopes do not include ${scopeId}`,
          { scopeId },
        );
      },
    });

    const error = await recallAcrossScopes(
      adapter,
      { query: "workshop approval", k: 5 },
      [scopeA, scopeB],
    ).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(CortexError);
    expect((error as CortexError).code).toBe("scope_forbidden");
  });

  test("positive control: permitted explicit scopes return their grounded items", async () => {
    const scopeA = "scope:a";
    const scopeB = "scope:b";
    const itemA = evidenceItem(scopeA, "ev_a", "Workshop approval memo for team A.", 1);
    const itemB = evidenceItem(scopeB, "ev_b", "Workshop approval memo for team B.", 0.9);
    const { adapter, queriedScopes } = makeAdapter({
      calibrated: false,
      recall: (scopeId, request) =>
        scopeResponse(
          scopeId,
          request.query,
          scopeId === scopeA ? [itemA] : [itemB],
        ),
      lexical: (_query, items) =>
        new Map(items.map((item) => [itemKey(item), 0.9])),
      dense: (items) => new Map(items.map((item) => [itemKey(item), 0.8])),
    });

    const response = await recallAcrossScopes(
      adapter,
      { query: "workshop approval", k: 5 },
      [scopeA, scopeB],
    );

    expect(queriedScopes).toEqual([scopeA, scopeB]);
    expect(response.status).toBe("ok");
    expect(response.stats.abstained).toBe(false);
    expect(response.scopesQueried).toEqual([scopeA, scopeB]);
    expect(response.items.map((item) => item.id).sort()).toEqual(["ev_a", "ev_b"]);
    expect(response.fencedContext).toContain(`scope=${scopeA}`);
    expect(response.fencedContext).toContain(`scope=${scopeB}`);
  });

  test("an empty authorized scope set returns scope_empty without probing any scope", async () => {
    let adapterCalls = 0;
    const { adapter } = makeAdapter({
      calibrated: false,
      recall: () => {
        adapterCalls += 1;
        return scopeResponse("scope:a", "workshop", []);
      },
    });

    const response = await recallAcrossScopes(
      adapter,
      { query: "workshop approval", k: 5 },
      [],
    );

    expect(adapterCalls).toBe(0);
    expect(response.status).toBe("nothing_known");
    expect(response.abstentionReason).toBe("scope_empty");
    expect(response.items).toEqual([]);
    expect(response.scopesQueried).toEqual([]);
    expect(response.scopeFacets).toEqual([]);
    expect(response.fencedContext).toBe("");
    expect(response.stats.abstained).toBe(true);
    expect(response.stats.returned).toBe(0);
  });

  test("scope resolution yields an empty target list when no authorized scopes exist", () => {
    const resolved = resolveCoreRecallScopes(
      () => [],
      () => false,
      {},
    );
    expect(resolved.scopeIds).toEqual([]);
    expect(resolved.wasMultiRequest).toBe(true);

    const denied = (() => {
      try {
        resolveCoreRecallScopes(
          () => ["scope:a"],
          (id) => id === "scope:a",
          { scopeIds: ["scope:a", "scope:denied"] },
        );
        return undefined;
      } catch (error) {
        return error;
      }
    })();
    expect(denied).toBeInstanceOf(CortexError);
    expect((denied as CortexError).code).toBe("scope.not_found");
  });

  test("positive control: a non-empty authorized scope set returns a grounded item", async () => {
    const scopeA = "scope:a";
    const item = evidenceItem(scopeA, "ev_a", "Workshop approval memo for team A.", 1);
    const { adapter } = makeAdapter({
      calibrated: false,
      recall: (scopeId, request) => scopeResponse(scopeId, request.query, [item]),
      lexical: (_query, items) =>
        new Map(items.map((entry) => [itemKey(entry), 0.9])),
      dense: (items) => new Map(items.map((entry) => [itemKey(entry), 0.8])),
    });

    const response = await recallAcrossScopes(
      adapter,
      { query: "workshop approval", k: 5 },
      [scopeA],
    );

    expect(response.status).toBe("ok");
    expect(response.items.map((entry) => entry.id)).toEqual(["ev_a"]);
    expect(response.scopesQueried).toEqual([scopeA]);
  });
});

describe("globally merged final sufficiency", () => {
  test("low-confidence weak topical matches merged across scopes abstain honestly", async () => {
    const scopeA = "scope:a";
    const scopeB = "scope:b";
    const itemA = evidenceItem(
      scopeA,
      "ev_a",
      "Project Atlas submitted a workshop reservation request for six hours.",
      0.35,
    );
    const itemB = evidenceItem(
      scopeB,
      "ev_b",
      "Workshop reservation calendar lists available rooms and equipment.",
      0.3,
    );
    const { adapter, queriedScopes } = makeAdapter({
      calibrated: true,
      recall: (scopeId, request) =>
        scopeResponse(scopeId, request.query, [
          scopeId === scopeA ? itemA : itemB,
        ]),
      lexical: (_query, items) =>
        new Map(items.map((item) => [itemKey(item), 0.08])),
      dense: (items) =>
        new Map(
          items.map((item) => [itemKey(item), item.id === "ev_a" ? 0.12 : 0.1]),
        ),
    });

    const response = await recallAcrossScopes(
      adapter,
      { query: LOW_CONFIDENCE_QUERY, k: 5 },
      [scopeA, scopeB],
    );

    expect(queriedScopes).toEqual([scopeA, scopeB]);
    expect(response.status).toBe("nothing_known");
    expect(response.items).toEqual([]);
    expect(response.stats.abstained).toBe(true);
    expect(response.stats.returned).toBe(0);
    expect(response.scopeFacets ?? []).toEqual([]);
    expect(response.fencedContext).not.toContain("Project Atlas");
    expect(response.fencedContext).not.toContain("ev_a");
    expect(response.fencedContext).not.toContain("ev_b");
    expectSafeReason(response.abstentionReason, [
      "Project Atlas",
      "workshop",
      "ev_a",
      "scope:",
    ]);
  });

  test("positive control: a strong supporting passage survives the global merge", async () => {
    const scopeA = "scope:a";
    const scopeB = "scope:b";
    const weakA = evidenceItem(
      scopeA,
      "ev_weak",
      "Project Atlas submitted a workshop reservation request.",
      0.35,
    );
    const strongB = evidenceItem(
      scopeB,
      "ev_strong",
      "The approval ceiling for Project Atlas is four hours, approved by the facilities lead.",
      1,
    );
    const { adapter } = makeAdapter({
      calibrated: true,
      recall: (scopeId, request) =>
        scopeResponse(scopeId, request.query, [
          scopeId === scopeA ? weakA : strongB,
        ]),
      lexical: (_query, items) =>
        new Map(
          items.map((item) => [
            itemKey(item),
            item.id === "ev_strong" ? 0.95 : 0.08,
          ]),
        ),
      dense: (items) =>
        new Map(
          items.map((item) => [
            itemKey(item),
            item.id === "ev_strong" ? 0.9 : 0.12,
          ]),
        ),
    });

    const response = await recallAcrossScopes(
      adapter,
      { query: LOW_CONFIDENCE_QUERY, k: 5 },
      [scopeA, scopeB],
    );

    expect(response.status).toBe("ok");
    expect(response.stats.abstained).toBe(false);
    expect(response.items.some((item) => item.id === "ev_strong")).toBe(true);
    expect(response.fencedContext).toContain("four hours");
    expect(response.fencedContext).toContain(`scope=${scopeB}`);
  });
});

describe("final token limit preserves required spans", () => {
  test("seam control: the packer drops the runbook span only at the tight budget", () => {
    const item = evidenceItem("scope:a", "ev_runbook", RUNBOOK_CONTENT, 0.5);

    const roomy = packRecallItems([item], {
      query: RUNBOOK_QUERY,
      k: 5,
      maxTokens: 500,
    });
    expect(roomy.items).toHaveLength(1);
    expect(roomy.items[0]?.content).toContain("QX-42");

    const tight = packRecallItems([item], {
      query: RUNBOOK_QUERY,
      k: 5,
      maxTokens: 30,
    });
    expect(tight.items).toHaveLength(1);
    expect(tight.items[0]?.content).not.toContain("QX-42");
  });

  const buildRunbookAdapter = (): AdapterSpy =>
    makeAdapter({
      calibrated: false,
      recall: (scopeId, request) =>
        scopeResponse(
          scopeId,
          request.query,
          scopeId === "scope:a"
            ? [evidenceItem("scope:a", "ev_runbook", RUNBOOK_CONTENT, 0.5)]
            : [],
        ),
      lexical: (_query, items) =>
        new Map(items.map((item) => [itemKey(item), 0.5])),
      dense: (items) => new Map(items.map((item) => [itemKey(item), 0.5])),
    });

  test("a required span lost during final packing cannot return ok without it", async () => {
    const { adapter } = buildRunbookAdapter();
    const response = await recallAcrossScopes(
      adapter,
      { query: RUNBOOK_QUERY, k: 5, maxTokens: 30 },
      ["scope:a", "scope:b"],
    );

    const spanSurvived = response.items.some((item) =>
      item.content.includes("QX-42"),
    );
    if (response.status === "ok") {
      expect(spanSurvived).toBe(true);
      expect(response.fencedContext).toContain("QX-42");
    } else {
      expect(response.status).toBe("nothing_known");
      expect(response.items).toEqual([]);
      expect(spanSurvived).toBe(false);
      expect(response.stats.abstained).toBe(true);
      expect(response.stats.returned).toBe(0);
      expect(response.fencedContext).not.toContain("QX-42");
      expect(response.fencedContext).not.toContain("ev_runbook");
      expectSafeReason(response.abstentionReason, [
        "QX-42",
        "calibration",
        "ev_runbook",
        "scope:",
      ]);
    }
    if (response.items.length === 0) {
      expect(response.status).toBe("nothing_known");
    }
    expect(response.stats.usedTokens ?? 0).toBeLessThanOrEqual(30);
  });

  test("positive control: a larger final token budget preserves the required span", async () => {
    const { adapter } = buildRunbookAdapter();
    const response = await recallAcrossScopes(
      adapter,
      { query: RUNBOOK_QUERY, k: 5, maxTokens: 500 },
      ["scope:a", "scope:b"],
    );

    expect(response.status).toBe("ok");
    expect(response.stats.abstained).toBe(false);
    expect(response.items.length).toBeGreaterThan(0);
    expect(response.items.some((item) => item.content.includes("QX-42"))).toBe(true);
    expect(response.fencedContext).toContain("QX-42");
    expect(response.stats.usedTokens ?? 0).toBeLessThanOrEqual(500);
  });
});
