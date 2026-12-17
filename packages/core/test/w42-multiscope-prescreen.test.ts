/**
 * Wave 42 slice `w42-b1-multiscope-prescreen-filter`.
 *
 * Pins the two multi-scope pre-screen fixes:
 *
 *  1. Sparse-scope pre-screen truncation: an adaptive, strictly bounded second
 *     wave runs only when wave 1 yields zero surviving items, so a needle in
 *     ranked scopes 9..16 is still found — never widening outside the
 *     fail-closed `targetScopeIds` allowlist and never exceeding 16 scopes.
 *  2. Source-filter starvation: a pushed-in `sourceFilter` filters each scope's
 *     hits *before* the global rerank window and `k` slice, so noisy excluded
 *     sources cannot crowd out a small target source — and when nothing
 *     matches anywhere the response is an honest `filtered_by_source`.
 */

import { describe, expect, test } from "bun:test";

import {
  MULTI_SCOPE_MAX_ACTIVE,
  recallAcrossScopes,
  type MultiScopeRecallAdapter,
  type MultiScopeScopeSignal,
  type RecallItem,
  type RecallRequest,
  type RecallResponse,
} from "../src/index.ts";
import { rankPrescreenedScopes } from "../src/multi-scope.ts";

function scopeIds(count: number): string[] {
  return Array.from(
    { length: count },
    (_, index) => `scope:s${String(index + 1).padStart(2, "0")}`,
  );
}

function evidenceItem(
  scopeId: string,
  id: string,
  sourceUri: string,
  content: string,
): RecallItem {
  return {
    id,
    type: "evidence",
    scopeId,
    score: 1,
    content,
    instruction: false,
    contentHash: `hash_${id}`,
    integrity: "agent_derived",
    recordedAt: 1,
    sourceUri,
  };
}

function scopeResponse(
  scopeId: string,
  query: string,
  items: RecallItem[],
  phases?: RecallResponse["stats"]["phases"],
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
      ...(phases !== undefined ? { phases } : {}),
    },
  };
}

interface AdapterSpy {
  adapter: MultiScopeRecallAdapter;
  queriedScopes: string[];
  prescreenedScopes: string[];
  rerankWindows: RecallItem[][];
}

function makeAdapter(config: {
  signals: (ids: readonly string[]) => MultiScopeScopeSignal[];
  recall: (scopeId: string, request: RecallRequest) => RecallResponse;
  hasReranker?: boolean;
}): AdapterSpy {
  const queriedScopes: string[] = [];
  const prescreenedScopes: string[] = [];
  const rerankWindows: RecallItem[][] = [];
  const adapter: MultiScopeRecallAdapter = {
    recallSingleScope: async (request) => {
      const scopeId = String(request.scopeId);
      queriedScopes.push(scopeId);
      return config.recall(scopeId, request);
    },
    hasReranker: () => config.hasReranker === true,
    isCalibratedEmbedder: () => false,
    embedQueryVector: async () => undefined,
    prescreenScopes: async (ids) => {
      prescreenedScopes.push(...ids);
      return config.signals(ids);
    },
    rerankCandidates: async (_query, items) => {
      rerankWindows.push([...items]);
      return items.map((_, index) => ({ index, score: 1 }));
    },
    lexicalScores: async () => new Map<string, number>(),
    denseScores: async () => new Map<string, number>(),
    now: () => Date.now(),
  };
  return { adapter, queriedScopes, prescreenedScopes, rerankWindows };
}

/** First 8 scopes rank high, the rest rank below the wave-1 cut. */
function rankedSignals(
  ids: readonly string[],
  extra: readonly MultiScopeScopeSignal[] = [],
): MultiScopeScopeSignal[] {
  const top = new Set(ids.slice(0, MULTI_SCOPE_MAX_ACTIVE));
  return [
    ...ids.map((scopeId) => ({
      scopeId,
      lexical: top.has(scopeId) ? 0.9 : 0.15,
      dense: top.has(scopeId) ? 0.4 : 0.05,
      nonEmpty: true,
    })),
    ...extra,
  ];
}

describe("rankPrescreenedScopes", () => {
  test("an exact lexical hit outranks a noisy dense-only distractor", () => {
    const ranked = rankPrescreenedScopes([
      { scopeId: "scope:dense", lexical: 0, dense: 0.85, nonEmpty: true },
      { scopeId: "scope:lexical", lexical: 0.7, dense: 0.2, nonEmpty: true },
      { scopeId: "scope:empty", lexical: 0, dense: 0, nonEmpty: true },
    ]);
    expect(ranked.map((signal) => signal.scopeId)).toEqual([
      "scope:lexical",
      "scope:dense",
      "scope:empty",
    ]);
  });

  test("ties break deterministically by scopeId ascending", () => {
    const ranked = rankPrescreenedScopes([
      { scopeId: "scope:b", lexical: 0.3, dense: 0.1, nonEmpty: true },
      { scopeId: "scope:a", lexical: 0.3, dense: 0.1, nonEmpty: true },
    ]);
    expect(ranked.map((signal) => signal.scopeId)).toEqual(["scope:a", "scope:b"]);
  });

  test("clamps NaN, negative and infinite probe scores without breaking ordering", () => {
    const ranked = rankPrescreenedScopes([
      { scopeId: "scope:nan", lexical: Number.NaN, dense: Number.NaN, nonEmpty: true },
      { scopeId: "scope:neg", lexical: -0.5, dense: -1, nonEmpty: true },
      {
        scopeId: "scope:inf",
        lexical: Number.POSITIVE_INFINITY,
        dense: Number.POSITIVE_INFINITY,
        nonEmpty: true,
      },
      { scopeId: "scope:good", lexical: 0.5, dense: 0.2, nonEmpty: true },
      { scopeId: "scope:tieB", lexical: 0.2, dense: 0.1, nonEmpty: true },
      { scopeId: "scope:tieA", lexical: 0.2, dense: 0.1, nonEmpty: true },
    ]);
    // 0.5 * 1.25 + 0.2 = 0.825; ties at 0.35 break by id; bad inputs clamp to 0.
    expect(ranked.map((signal) => signal.scopeId)).toEqual([
      "scope:good",
      "scope:tieA",
      "scope:tieB",
      "scope:inf",
      "scope:nan",
      "scope:neg",
    ]);
  });
});

describe("source-filter pushdown on the single-scope fast path", () => {
  test("filters items and rebuilds a scoped fencedContext, slicing to k", async () => {
    const { adapter } = makeAdapter({
      signals: () => [],
      recall: (scopeId, request) =>
        scopeResponse(scopeId, request.query, [
          evidenceItem(scopeId, "ev_noisy", "repo://noisy", "Noisy fact."),
          evidenceItem(scopeId, "ev_target", "repo://target", "Target fact one."),
          evidenceItem(scopeId, "ev_target2", "repo://target", "Target fact two."),
        ]),
    });

    const response = await recallAcrossScopes(
      adapter,
      { query: "target fact", k: 1 },
      ["scope:only"],
      { sourceFilter: { include: ["repo://target"], exclude: [] } },
    );
    expect(response.status).toBe("ok");
    expect(response.items.map((item) => item.id)).toEqual(["ev_target"]);
    expect(response.fencedContext).toContain("scope=scope:only");
    expect(response.fencedContext).toContain("source=repo://target");
    expect(response.fencedContext).not.toContain("repo://noisy");
    expect(response.fencedContext).not.toContain("ev_noisy");
    expect(response.scopeFacets).toEqual([{ scopeId: "scope:only", count: 1 }]);
    const stats = response.stats as {
      filter?: {
        type?: string;
        provenance?: string;
        include?: string[];
        exclude?: string[];
      };
    };
    expect(stats.filter?.type).toBe("sourceFilter");
    expect(stats.filter?.provenance).toBe("caller");
    expect(stats.filter?.include).toEqual(["repo://target"]);
    expect(stats.filter?.exclude).toEqual([]);
  });

  test("returns honest filtered_by_source when every single-scope hit is excluded", async () => {
    const { adapter } = makeAdapter({
      signals: () => [],
      recall: (scopeId, request) =>
        scopeResponse(scopeId, request.query, [
          evidenceItem(scopeId, "ev_noisy", "repo://noisy", "Noisy fact."),
        ]),
    });

    const response = await recallAcrossScopes(
      adapter,
      { query: "target fact", k: 5 },
      ["scope:only"],
      { sourceFilter: { include: ["repo://target"], exclude: [] } },
    );
    expect(response.status).toBe("nothing_known");
    expect(response.items).toEqual([]);
    expect(response.fencedContext).toBe("");
    expect(response.abstentionReason).toBe("filtered_by_source");
  });
});

describe("adaptive wave-2 scope widening", () => {
  test("widens to wave 2 when wave 1 abstains and finds the scope #11 answer", async () => {
    const ids = scopeIds(14);
    const outsideScope = "scope:s15";
    const targetId = "scope:s11";
    const { adapter, queriedScopes, prescreenedScopes } = makeAdapter({
      signals: (scopes) =>
        rankedSignals(scopes, [
          // An out-of-allowlist signal must never pull a forbidden scope in.
          { scopeId: outsideScope, lexical: 1, dense: 1, nonEmpty: true },
        ]),
      recall: (scopeId, request) => {
        if (scopeId === outsideScope) {
          throw new Error("fail-closed: queried a scope outside targetScopeIds");
        }
        if (scopeId === targetId) {
          return scopeResponse(scopeId, request.query, [
            evidenceItem(
              scopeId,
              "ev_wave2_answer",
              "repo://target",
              "The xylophone quasar calibration token is XQ-88.",
            ),
          ]);
        }
        return scopeResponse(scopeId, request.query, []);
      },
    });

    const response = await recallAcrossScopes(
      adapter,
      { query: "xylophone quasar calibration XQ-88", k: 5 },
      ids,
    );

    expect(response.status).toBe("ok");
    expect(response.items).toHaveLength(1);
    expect(response.items[0]?.id).toBe("ev_wave2_answer");
    expect(response.items[0]?.scopeId).toBe(targetId);
    expect(response.scopesQueried).toContain(targetId);
    expect(response.scopesQueried?.length ?? 0).toBeLessThanOrEqual(16);
    expect(response.stats.scopesScreened).toBe(14);
    // Fail-closed: every queried scope is inside the allowlist, and s15 never ran.
    expect(queriedScopes).not.toContain(outsideScope);
    expect(queriedScopes.every((scopeId) => ids.includes(scopeId))).toBe(true);
    expect(prescreenedScopes).toEqual(ids);
  });

  test("wave 2 rescues a sparse needle whose probe signal is zero (nonEmpty only)", async () => {
    const ids = scopeIds(10);
    const { adapter, queriedScopes } = makeAdapter({
      signals: (scopes) =>
        scopes.map((scopeId) => {
          const index = ids.indexOf(scopeId);
          if (index < MULTI_SCOPE_MAX_ACTIVE) {
            return { scopeId, lexical: 0.9, dense: 0.4, nonEmpty: true };
          }
          if (scopeId === "scope:s10") {
            // Sparse needle: global top-120 probe missed it, but it is non-empty.
            return { scopeId, lexical: 0, dense: 0, nonEmpty: true };
          }
          return { scopeId, lexical: 0, dense: 0, nonEmpty: false };
        }),
      recall: (scopeId, request) =>
        scopeId === "scope:s10"
          ? scopeResponse(scopeId, request.query, [
              evidenceItem(
                scopeId,
                "ev_sparse_needle",
                "repo://target",
                "The sparse scope needle token is XQ-101.",
              ),
            ])
          : scopeResponse(scopeId, request.query, []),
    });

    const response = await recallAcrossScopes(
      adapter,
      { query: "sparse scope needle XQ-101", k: 5 },
      ids,
    );
    expect(response.status).toBe("ok");
    expect(response.items[0]?.id).toBe("ev_sparse_needle");
    expect(response.items[0]?.scopeId).toBe("scope:s10");
    expect(queriedScopes).toContain("scope:s10");
    expect(response.scopesQueried).toContain("scope:s10");
  });

  test("does not run wave 2 when wave 1 already returns items", async () => {
    const ids = scopeIds(14);
    const { adapter, queriedScopes } = makeAdapter({
      signals: (scopes) => rankedSignals(scopes),
      recall: (scopeId, request) =>
        scopeId === "scope:s01"
          ? scopeResponse(scopeId, request.query, [
              evidenceItem(
                scopeId,
                "ev_wave1_answer",
                "repo://target",
                "The xanthic quasar calibration token is XQ-99.",
              ),
            ])
          : scopeResponse(scopeId, request.query, []),
    });

    const response = await recallAcrossScopes(
      adapter,
      { query: "xanthic quasar calibration XQ-99", k: 5 },
      ids,
    );
    expect(response.status).toBe("ok");
    expect(response.items[0]?.id).toBe("ev_wave1_answer");
    expect(queriedScopes).toEqual(ids.slice(0, MULTI_SCOPE_MAX_ACTIVE));
    expect(response.scopesQueried).toEqual(ids.slice(0, MULTI_SCOPE_MAX_ACTIVE));
  });

  test("wave 2 is strictly capped at 16 scopes and phases accumulate across both waves", async () => {
    const ids = scopeIds(20);
    const perScopePhases = {
      visibilityMs: 1,
      embedMs: 2,
      ftsMs: 7,
      vectorMs: 3,
      contextMs: 0,
      tripleMs: 0,
      pprMs: 0,
      propositionLiftMs: 0,
      fusionMs: 0,
      rerankHttpMs: 0,
      chainScoringMs: 0,
      excerptMs: 0,
      decryptMs: 0,
      dbMs: 0,
      embedCacheHit: false,
      rerankCacheHits: 0,
    } satisfies NonNullable<RecallResponse["stats"]["phases"]>;
    const { adapter, queriedScopes } = makeAdapter({
      signals: (scopes) => rankedSignals(scopes),
      recall: (scopeId, request) => {
        const index = ids.indexOf(scopeId);
        // Scopes 17..20 hold the answer but must never be queried by wave 2.
        if (index >= 16) {
          return scopeResponse(
            scopeId,
            request.query,
            [
              evidenceItem(
                scopeId,
                `ev_late_${scopeId}`,
                "repo://target",
                "A late-scope answer beyond the wave-2 cap.",
              ),
            ],
            perScopePhases,
          );
        }
        return scopeResponse(scopeId, request.query, [], perScopePhases);
      },
    });

    const response = await recallAcrossScopes(
      adapter,
      { query: "late scope answer beyond wave 2", k: 5 },
      ids,
    );
    expect(queriedScopes).toHaveLength(16);
    expect(response.scopesQueried).toHaveLength(16);
    const queriedSet = new Set(queriedScopes);
    for (const lateScope of ids.slice(16)) {
      expect(queriedSet.has(lateScope)).toBe(false);
    }
    expect(response.status).toBe("nothing_known");
    expect(response.items).toEqual([]);
    // Phases from all 16 per-scope responses (wave 1 + wave 2) accumulate.
    expect(response.stats.phases?.ftsMs).toBe(16 * perScopePhases.ftsMs);
    expect(response.stats.phases?.embedMs).toBeGreaterThanOrEqual(16 * perScopePhases.embedMs);
  });
});

describe("source-filter pushdown in multi-scope recall", () => {
  test("filters per-scope hits before the rerank window and finds a small target source in scope #10", async () => {
    const ids = scopeIds(12);
    const noisy = Array.from({ length: 25 }, (_, index) =>
      evidenceItem(
        "scope:s01",
        `ev_noisy_${index}`,
        "repo://noisy",
        `Noisy overlapping fact ${index} about the quasar calibration procedure.`,
      ),
    );
    const { adapter, queriedScopes, rerankWindows } = makeAdapter({
      signals: (scopes) => rankedSignals(scopes),
      hasReranker: true,
      recall: (scopeId, request) => {
        if (ids.indexOf(scopeId) < MULTI_SCOPE_MAX_ACTIVE) {
          return scopeResponse(
            scopeId,
            request.query,
            noisy.map((item) => ({ ...item, scopeId, id: `${item.id}_${scopeId}` })),
          );
        }
        if (scopeId === "scope:s10") {
          return scopeResponse(scopeId, request.query, [
            evidenceItem(
              scopeId,
              "ev_target",
              "repo://target",
              "The quasar calibration procedure is documented in runbook QX-42.",
            ),
          ]);
        }
        return scopeResponse(scopeId, request.query, []);
      },
    });

    const response = await recallAcrossScopes(
      adapter,
      { query: "quasar calibration procedure QX-42", k: 5, rerank: true },
      ids,
      { sourceFilter: { include: ["repo://target"], exclude: [] } },
    );

    expect(response.status).toBe("ok");
    expect(response.items).toHaveLength(1);
    expect(response.items[0]?.id).toBe("ev_target");
    expect(response.items[0]?.sourceUri).toBe("repo://target");
    expect(response.fencedContext).toContain("repo://target");
    expect(response.fencedContext).not.toContain("repo://noisy");
    expect(response.scopesQueried).toContain("scope:s10");
    expect(queriedScopes).toContain("scope:s10");
    // The pushed-in filter kept wave-1's 200 excluded items out of the global
    // rerank window entirely.
    expect(rerankWindows).toHaveLength(1);
    expect(rerankWindows[0]!.length).toBeGreaterThan(0);
    expect(rerankWindows[0]!.every((item) => item.sourceUri === "repo://target")).toBe(true);
  });

  test("negative control: zero matches across every scope is honest filtered_by_source", async () => {
    const ids = scopeIds(12);
    const { adapter, queriedScopes } = makeAdapter({
      signals: (scopes) => rankedSignals(scopes),
      recall: (scopeId, request) => {
        const index = ids.indexOf(scopeId);
        if (index < MULTI_SCOPE_MAX_ACTIVE) {
          return scopeResponse(scopeId, request.query, [
            evidenceItem(
              scopeId,
              `ev_noisy_${scopeId}`,
              "repo://noisy",
              "Noisy overlapping fact about the quasar calibration procedure.",
            ),
          ]);
        }
        return scopeResponse(scopeId, request.query, [
          evidenceItem(
            scopeId,
            `ev_other_${scopeId}`,
            "repo://other",
            "A different source mentioning the quasar calibration procedure.",
          ),
        ]);
      },
    });

    const response = await recallAcrossScopes(
      adapter,
      { query: "quasar calibration procedure QX-42", k: 5 },
      ids,
      { sourceFilter: { include: ["repo://target"], exclude: [] } },
    );

    expect(response.status).toBe("nothing_known");
    expect(response.items).toEqual([]);
    expect(response.fencedContext).toBe("");
    expect(response.abstentionReason).toBe("filtered_by_source");
    // Wave 2 still ran after wave 1's pre-filter hits were excluded.
    expect(queriedScopes).toContain("scope:s09");
  });
});
