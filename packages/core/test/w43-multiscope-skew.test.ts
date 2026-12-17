/**
 * Wave 43 slice `w43-c-multiscope-idf-prescreen`.
 *
 * Pins the corpus-agnostic pre-screen/ranking fixes for IDF-collapsed skewed
 * corpora (`NORC-7`: zero dataset/query hardcoding, zero new env vars):
 *
 *  1. `rankPrescreenedScopes` keeps an exact lexical hit ahead of a noisy
 *     dense-only distractor, and — when full-query BM25 has IDF-collapsed to a
 *     near-zero plateau — a normalized per-term peak lexical signal surfaces a
 *     sparse scope that concentrates one query term in a short document ahead
 *     of documents padding every ubiquitous term.
 *  2. Skewed 20-scope and 60-scope stores: a sparse needle scope with a strong
 *     exact per-term signal is NOT permanently dropped behind 8 noisy
 *     partial-match scopes; the needle is queried in wave 1, ranks first and
 *     never pushes the active set above `MULTI_SCOPE_MAX_ACTIVE`.
 *  3. Confidence-triggered wave-2 widening is strictly bounded (`<= 16` total)
 *     and only widens into runner-up scopes within 85% of the last active
 *     scope's probe score; a crisp wave-1 winner triggers ZERO wave-2 calls.
 *  4. Fail-closed allowlist: a scope outside `targetScopeIds` is never probed,
 *     ranked, or queried — even when it advertises the strongest signal.
 */

import { describe, expect, test } from "bun:test";

import {
  MULTI_SCOPE_MAX_ACTIVE,
  rankPrescreenedScopes,
  recallAcrossScopes,
  type MultiScopeRecallAdapter,
  type MultiScopeScopeSignal,
  type RecallItem,
  type RecallRequest,
  type RecallResponse,
} from "../src/index.ts";

function itemKey(item: Pick<RecallItem, "type" | "id">): string {
  return `${item.type}:${item.id}`;
}

function scopeIds(count: number): string[] {
  return Array.from(
    { length: count },
    (_, index) => `scope:s${String(index + 1).padStart(2, "0")}`,
  );
}

function evidenceItem(scopeId: string, id: string, content: string): RecallItem {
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

interface SpyAdapter {
  adapter: MultiScopeRecallAdapter;
  queriedScopes: string[];
  prescreenCalls: Array<{ ids: string[]; query: string }>;
}

function makeAdapter(config: {
  prescreen: (
    ids: readonly string[],
    query: string,
  ) => MultiScopeScopeSignal[];
  recall: (scopeId: string, request: RecallRequest) => RecallResponse;
  lexicalScores?: (query: string, items: readonly RecallItem[]) => Map<string, number>;
  denseScores?: (items: readonly RecallItem[]) => Map<string, number>;
}): SpyAdapter {
  const queriedScopes: string[] = [];
  const prescreenCalls: Array<{ ids: string[]; query: string }> = [];
  const adapter: MultiScopeRecallAdapter = {
    recallSingleScope: async (request) => {
      const scopeId = String(request.scopeId);
      queriedScopes.push(scopeId);
      return config.recall(scopeId, request);
    },
    hasReranker: () => false,
    isCalibratedEmbedder: () => false,
    embedQueryVector: async () => new Float32Array([1, 0, 0, 0]),
    prescreenScopes: async (ids, query) => {
      prescreenCalls.push({ ids: [...ids], query });
      return config.prescreen(ids, query);
    },
    rerankCandidates: async () => [],
    lexicalScores: async (query, items) =>
      config.lexicalScores ? config.lexicalScores(query, items) : new Map<string, number>(),
    denseScores: async (items) =>
      config.denseScores ? config.denseScores(items) : new Map<string, number>(),
    now: () => Date.now(),
  };
  return { adapter, queriedScopes, prescreenCalls };
}

describe("rankPrescreenedScopes under IDF collapse", () => {
  test("normalized peak per-term lexical lifts a sparse needle above a noisy plateau", () => {
    const signals: MultiScopeScopeSignal[] = [
      // Eight noisy scopes: higher full-query lexical and dense, tiny per-term peak.
      ...Array.from({ length: 8 }, (_, index) => ({
        scopeId: `scope:noisy-${index}`,
        lexical: 2.1e-6,
        dense: 0.5 + index * 0.001,
        nonEmpty: true,
        peakLexical: 4.2e-7,
      })),
      // Sparse needle: lower full-query lexical + lower dense, but concentrated
      // single-term BM25 (short document) is higher.
      {
        scopeId: "scope:needle",
        lexical: 1.6e-6,
        dense: 0.466,
        nonEmpty: true,
        peakLexical: 5.5e-7,
      },
    ];

    // Without the per-term peak refinement the needle is buried behind all 8.
    const withoutPeak = rankPrescreenedScopes(
      signals.map(({ peakLexical: _peak, ...rest }) => rest),
    );
    expect(withoutPeak.findIndex((s) => s.scopeId === "scope:needle")).toBeGreaterThanOrEqual(8);

    const ranked = rankPrescreenedScopes(signals);
    expect(ranked[0]?.scopeId).toBe("scope:needle");
  });
});

describe("skewed 20-scope and 60-scope sparse needle", () => {
  for (const scopeCount of [20, 60] as const) {
    test(
      `N=${scopeCount}: needle with strong exact per-term signal is queried and ranked first`,
      async () => {
        const ids = scopeIds(scopeCount);
        const noisy = ids.slice(0, 8);
        const needle = ids[12] ?? ids[ids.length - 1]!;
        const fullQuery = "ledger reconciliation budget";
        const queryTokens = new Set(["ledger", "reconciliation", "budget"]);

        // Content markers drive both global lexical/dense maps so the fake
        // adapter mirrors the engine's collapsed full-query BM25 + per-term peak.
        const itemIdFor = (scopeId: string) => `ev_${scopeId}`;
        const lexicalScoreFor = (item: RecallItem, query: string): number => {
          const scopeId = item.scopeId;
          if (query === fullQuery) {
            return scopeId === needle ? 1.6e-6 : noisy.includes(scopeId) ? 2.1e-6 : 0;
          }
          if (queryTokens.has(query)) {
            return scopeId === needle ? 0.9 : noisy.includes(scopeId) ? 0.35 : 0.05;
          }
          return 0;
        };
        const denseScoreFor = (item: RecallItem): number =>
          item.scopeId === needle ? 0.466 : noisy.includes(item.scopeId) ? 0.5 : 0.2;

        const { adapter, queriedScopes, prescreenCalls } = makeAdapter({
          prescreen: (probeIds, query) => {
            if (query === fullQuery) {
              return probeIds.map((scopeId) => ({
                scopeId,
                lexical: scopeId === needle ? 1.6e-6 : noisy.includes(scopeId) ? 2.1e-6 : 2.0e-6,
                dense: scopeId === needle ? 0.466 : noisy.includes(scopeId) ? 0.5 : 0.2,
                nonEmpty: true,
              }));
            }
            return probeIds.map((scopeId) => ({
              scopeId,
              lexical:
                scopeId === needle ? 0.9 : noisy.includes(scopeId) ? 0.35 : 0.05,
              dense: 0,
              nonEmpty: true,
            }));
          },
          recall: (scopeId, request) =>
            scopeResponse(scopeId, request.query, [
              evidenceItem(
                scopeId,
                itemIdFor(scopeId),
                scopeId === needle
                  ? "The ledger reconciliation procedure is documented in token XQ-42."
                  : "Routine ledger reconciliation budget note padded with ubiquitous vocabulary.",
              ),
            ]),
          lexicalScores: (query, items) => {
            const map = new Map<string, number>();
            for (const item of items) map.set(itemKey(item), lexicalScoreFor(item, query));
            return map;
          },
          denseScores: (items) => {
            const map = new Map<string, number>();
            for (const item of items) map.set(itemKey(item), denseScoreFor(item));
            return map;
          },
        });

        const response = await recallAcrossScopes(
          adapter,
          { query: fullQuery, k: 5 },
          ids,
        );

        expect(response.status).toBe("ok");
        expect(response.items[0]?.scopeId).toBe(needle);
        expect(response.items[0]?.id).toBe(itemIdFor(needle));
        expect(response.scopesQueried).toContain(needle);
        expect(queriedScopes).toContain(needle);
        // Bounded active set: the crisp refined wave 1 paid no wave-2 scopes.
        expect(queriedScopes).toHaveLength(MULTI_SCOPE_MAX_ACTIVE);
        expect(response.scopesQueried).toHaveLength(MULTI_SCOPE_MAX_ACTIVE);
        expect(new Set(queriedScopes).size).toBe(queriedScopes.length);
        // Full probe + bounded per-term probes, all strictly on the allowlist.
        expect(prescreenCalls[0]?.query).toBe(fullQuery);
        expect(prescreenCalls.length).toBeGreaterThan(1);
        expect(prescreenCalls.length).toBeLessThanOrEqual(1 + 6);
        for (const call of prescreenCalls) {
          expect(call.ids).toEqual(ids);
        }
      },
    );
  }
});

describe("confidence-triggered wave-2 widening", () => {
  test("a crisp wave-1 winner triggers ZERO wave-2 calls even when runner-ups probe within 85%", async () => {
    const ids = scopeIds(20);
    const items = new Map<string, RecallItem>();
    const { adapter, queriedScopes, prescreenCalls } = makeAdapter({
      prescreen: (probeIds) =>
        probeIds.map((scopeId) => ({
          // Every scope probes equally: runner-ups sit at 100% of the boundary.
          scopeId,
          lexical: 0.5,
          dense: 0.4,
          nonEmpty: true,
        })),
      recall: (scopeId, request) => {
        const item = evidenceItem(
          scopeId,
          `ev_${scopeId}`,
          "Crisp wave-1 answer with strong global lexical and dense signal.",
        );
        items.set(item.id, item);
        return scopeResponse(scopeId, request.query, [item]);
      },
      lexicalScores: (_query, batch) => {
        const map = new Map<string, number>();
        for (const item of batch) map.set(itemKey(item), 0.8);
        return map;
      },
      denseScores: (batch) => {
        const map = new Map<string, number>();
        for (const item of batch) map.set(itemKey(item), 0.5);
        return map;
      },
    });

    const response = await recallAcrossScopes(
      adapter,
      { query: "crisp wave winner query", k: 5 },
      ids,
    );

    expect(response.status).toBe("ok");
    expect(prescreenCalls).toHaveLength(1);
    expect(queriedScopes).toHaveLength(MULTI_SCOPE_MAX_ACTIVE);
    expect(response.scopesQueried).toEqual(ids.slice(0, MULTI_SCOPE_MAX_ACTIVE));
    // No runner-up scope was ever touched.
    for (const scopeId of ids.slice(MULTI_SCOPE_MAX_ACTIVE)) {
      expect(queriedScopes).not.toContain(scopeId);
    }
  });

  test("weak wave-1 signal widens only into eligible runner-ups and rescues a sparse needle", async () => {
    const ids = scopeIds(16);
    const needle = "scope:s11";
    const { adapter, queriedScopes } = makeAdapter({
      prescreen: (probeIds) =>
        probeIds.map((scopeId) => {
          const index = ids.indexOf(scopeId);
          if (scopeId === needle) {
            // Ranks inside ranks 9..16, within 85% of the 8th scope's probe.
            return { scopeId, lexical: 0.88, dense: 0.38, nonEmpty: true };
          }
          if (index < MULTI_SCOPE_MAX_ACTIVE) {
            return { scopeId, lexical: 0.9, dense: 0.4, nonEmpty: true };
          }
          if (index < 12) {
            // Eligible runner-ups s09..s13 (index 8..12).
            return { scopeId, lexical: 0.88, dense: 0.38, nonEmpty: true };
          }
          // Far-tail scopes probe well below 85% of the boundary.
          return { scopeId, lexical: 0.1, dense: 0.05, nonEmpty: true };
        }),
      recall: (scopeId, request) => {
        if (scopeId === needle) {
          return scopeResponse(scopeId, request.query, [
            evidenceItem(
              scopeId,
              "ev_sparse_needle",
              "The ledger reconciliation procedure is documented in runbook XQ-88.",
            ),
          ]);
        }
        return scopeResponse(scopeId, request.query, [
          evidenceItem(
            scopeId,
            `ev_weak_${scopeId}`,
            "Weak partial match padded across the noisy vocabulary.",
          ),
        ]);
      },
      lexicalScores: (_query, batch) => {
        const map = new Map<string, number>();
        for (const item of batch) {
          map.set(itemKey(item), item.id === "ev_sparse_needle" ? 0.8 : 0.02);
        }
        return map;
      },
      denseScores: (batch) => {
        const map = new Map<string, number>();
        for (const item of batch) {
          map.set(itemKey(item), item.id === "ev_sparse_needle" ? 0.5 : 0.05);
        }
        return map;
      },
    });

    const response = await recallAcrossScopes(
      adapter,
      { query: "weak wave runner-up widening", k: 5 },
      ids,
    );

    expect(response.status).toBe("ok");
    expect(response.items[0]?.id).toBe("ev_sparse_needle");
    expect(response.items[0]?.scopeId).toBe(needle);
    expect(queriedScopes).toContain(needle);
    expect(queriedScopes.length).toBeGreaterThan(MULTI_SCOPE_MAX_ACTIVE);
    expect(queriedScopes.length).toBeLessThanOrEqual(MULTI_SCOPE_MAX_ACTIVE * 2);
    expect(response.scopesQueried?.length ?? 0).toBeLessThanOrEqual(
      MULTI_SCOPE_MAX_ACTIVE * 2,
    );
    // Only candidate runner-ups within the 85% confidence band were queried.
    expect(queriedScopes).not.toContain("scope:s14");
    expect(queriedScopes).not.toContain("scope:s15");
    expect(queriedScopes).not.toContain("scope:s16");
  });
});

describe("fail-closed targetScopeIds allowlist", () => {
  test("negative control: an out-of-allowlist scope with the strongest signal is never touched", async () => {
    const ids = scopeIds(20);
    const forbidden = "scope:zzz-forbidden";
    const needle = "scope:s05";
    const fullQuery = "platitude ubiquitous vocabulary";
    const { adapter, queriedScopes, prescreenCalls } = makeAdapter({
      prescreen: (probeIds, query) => {
        const allowedSignals: MultiScopeScopeSignal[] = probeIds.map((scopeId) => ({
          scopeId,
          lexical: query === fullQuery ? 2e-6 : scopeId === needle ? 0.8 : 0.3,
          dense: 0.2,
          nonEmpty: true,
        }));
        // The adapter even returns an extra signal for a forbidden scope; the
        // coordinator must filter it at the fail-closed allowlist boundary.
        return [
          ...allowedSignals,
          {
            scopeId: forbidden,
            lexical: query === fullQuery ? 2e-6 : 0.99,
            dense: 0.99,
            nonEmpty: true,
          },
        ];
      },
      recall: (scopeId, request) => {
        if (scopeId === forbidden) {
          throw new Error("fail-closed: queried a scope outside targetScopeIds");
        }
        return scopeResponse(scopeId, request.query, [
          evidenceItem(
            scopeId,
            `ev_${scopeId}`,
            scopeId === needle
              ? "The platitude vocabulary procedure is documented in token XQ-7."
              : "Noisy ubiquitous vocabulary note.",
          ),
        ]);
      },
      lexicalScores: (query, items) => {
        const map = new Map<string, number>();
        for (const item of items) {
          if (query === fullQuery) map.set(itemKey(item), 2e-6);
          else map.set(itemKey(item), item.scopeId === needle ? 0.8 : 0.3);
        }
        return map;
      },
      denseScores: (items) => {
        const map = new Map<string, number>();
        for (const item of items) map.set(itemKey(item), 0.2);
        return map;
      },
    });

    const response = await recallAcrossScopes(
      adapter,
      { query: fullQuery, k: 5 },
      ids,
    );

    expect(response.status).toBe("ok");
    expect(response.items[0]?.scopeId).toBe(needle);
    expect(queriedScopes).not.toContain(forbidden);
    expect(response.scopesQueried).not.toContain(forbidden);
    expect((response.scopeFacets ?? []).some((facet) => facet.scopeId === forbidden)).toBe(false);
    for (const call of prescreenCalls) {
      expect(call.ids).not.toContain(forbidden);
      expect(call.ids.every((scopeId) => ids.includes(scopeId))).toBe(true);
    }
  });

  test("positive control: the same strong scope is queried when it is inside targetScopeIds", async () => {
    const ids = scopeIds(8);
    const target = ids[3]!;
    const { adapter, queriedScopes } = makeAdapter({
      prescreen: (probeIds) =>
        probeIds.map((scopeId) => ({
          scopeId,
          lexical: 0.9,
          dense: 0.4,
          nonEmpty: true,
        })),
      recall: (scopeId, request) =>
        scopeResponse(scopeId, request.query, [
          evidenceItem(
            scopeId,
            `ev_${scopeId}`,
            scopeId === target
              ? "The exact allowlisted scope answer token is XQ-9."
              : "Other scope filler.",
          ),
        ]),
      lexicalScores: (_query, batch) => {
        const map = new Map<string, number>();
        for (const item of batch) map.set(itemKey(item), item.scopeId === target ? 0.9 : 0.1);
        return map;
      },
      denseScores: (batch) => {
        const map = new Map<string, number>();
        for (const item of batch) map.set(itemKey(item), item.scopeId === target ? 0.6 : 0.1);
        return map;
      },
    });

    const response = await recallAcrossScopes(
      adapter,
      { query: "exact allowlisted scope answer", k: 5 },
      ids,
    );

    expect(response.status).toBe("ok");
    expect(response.items[0]?.scopeId).toBe(target);
    expect(queriedScopes).toContain(target);
  });
});
