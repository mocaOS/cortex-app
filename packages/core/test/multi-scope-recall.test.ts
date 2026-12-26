/**
 * Multi-scope recall (`cortex/multi-scope@1` §3).
 *
 * Pins the read contract: one concrete `scopeId` stays byte-identical and
 * strictly isolated; a subset touches exactly its scopes; `"*"` (or omitting
 * both scope parameters) recalls across the whole store; a global ranking pass
 * keeps an exact hit in one scope ahead of a weak rank-#1 in another; and the
 * zero-LLM pre-screen keeps 20 scopes within the bounded active set.
 */

import { afterEach, describe, expect, test } from "bun:test";

import {
  computeScopeFacets,
  CortexEngine,
  CortexError,
  DeterministicMultilingualEmbedder,
  fenceMultiScopeItems,
  generateKeypair,
  MULTI_SCOPE_MAX_ACTIVE,
  MULTI_SCOPE_PRESCREEN_THRESHOLD,
  recallAcrossScopes,
  resolveCoreRecallScopes,
  type Embedder,
  type MultiScopeRecallAdapter,
  type PrincipalKeypair,
  type RecallItem,
  type RecallResponse,
  type RecallStats,
  type Reranker,
  type ScopeRecord,
  type ScopeKind,
} from "../src/index.ts";

/** FTS-only recall: a foreign `embedderId` skips the dense leg entirely. */
const FTS_ONLY = { embedderId: "test:fts-only" };

const engines: CortexEngine[] = [];
afterEach(() => {
  while (engines.length > 0) engines.pop()?.close();
});

interface Harness {
  engine: CortexEngine;
  human: PrincipalKeypair;
  scope: (kind?: ScopeKind, id?: string) => ScopeRecord;
}

function setup(options: { reranker?: Reranker; embedder?: Embedder } = {}): Harness {
  const engine = new CortexEngine({
    ...(options.reranker ? { reranker: options.reranker } : {}),
    ...(options.embedder ? { embedder: options.embedder } : {}),
  });
  engines.push(engine);
  const human = generateKeypair("human:curator", "human");
  engine.registerPrincipal(human);
  const kindCounters = new Map<string, number>();
  return {
    engine,
    human,
    scope: (kind: ScopeKind = "team", id?: string) => {
      const index = (kindCounters.get(kind) ?? 0) + 1;
      kindCounters.set(kind, index);
      return engine.createScope(
        { name: `${kind} scope ${index}`, kind, ...(id ? { id } : {}) },
        human,
      );
    },
  };
}

async function record(
  harness: Harness,
  scopeId: string,
  content: string,
): Promise<string> {
  const record = await harness.engine.recordEvidence(
    { scopeId, content, sourceClass: "test", assertedBy: harness.human.principalId },
    harness.human,
  );
  return record.id;
}

describe("multi-scope scope resolution", () => {
  test("an explicit single scopeId stays strictly isolated and byte-compatible", async () => {
    const { engine, human, scope } = setup();
    const a = scope();
    const b = scope();
    const harness = { engine, human, scope };
    const inA = await record(harness, a.id, "Orchid budget approval for the platform team.");
    const inB = await record(harness, b.id, "Orchid budget approval for the payroll team.");

    // A concrete single-scope recall must not enumerate the store at all.
    const originalListScopes = engine.listScopes.bind(engine);
    let listScopesCalls = 0;
    engine.listScopes = () => {
      listScopesCalls += 1;
      return originalListScopes();
    };

    const response = await engine.recall({
      scopeId: a.id,
      query: "orchid budget approval",
      k: 5,
      ...FTS_ONLY,
    });
    expect(listScopesCalls).toBe(0);
    expect(response.status).toBe("ok");
    expect(response.items.length).toBeGreaterThan(0);
    expect(response.items[0]?.id).toBe(inA);
    expect(response.items.every((item) => item.scopeId === a.id)).toBe(true);
    expect(response.items.some((item) => item.id === inB)).toBe(false);
    // Byte-compatible single-scope shape: no multi-scope projections attached.
    expect("scopesQueried" in response).toBe(false);
    expect("scopeFacets" in response).toBe(false);
    expect(response.stats.scopeId).toBe(a.id);
  });

  test("omitted scope, scopeId '*' and scopeIds '*' all search every scope", async () => {
    const { engine, human, scope } = setup();
    const a = scope();
    const b = scope();
    const harness = { engine, human, scope };
    await record(harness, a.id, "Orchid budget approval for the platform team.");
    await record(harness, b.id, "Orchid budget approval for the payroll team.");

    const variants = [
      await engine.recall({ query: "orchid budget approval", k: 10, ...FTS_ONLY }),
      await engine.recall({ scopeId: "*", query: "orchid budget approval", k: 10, ...FTS_ONLY }),
      await engine.recall({ scopeIds: "*", query: "orchid budget approval", k: 10, ...FTS_ONLY }),
      await engine.recall({ scopeIds: ["*"], query: "orchid budget approval", k: 10, ...FTS_ONLY }),
    ];
    for (const response of variants) {
      expect(response.status).toBe("ok");
      const scopes = new Set(response.items.map((item) => item.scopeId));
      expect(scopes.has(a.id)).toBe(true);
      expect(scopes.has(b.id)).toBe(true);
      expect(response.scopesQueried).toContain(a.id);
      expect(response.scopesQueried).toContain(b.id);
      const facets = response.scopeFacets ?? [];
      expect(facets.reduce((sum, facet) => sum + facet.count, 0)).toBe(response.items.length);
      expect(response.fencedContext).toContain(`scope=${a.id}`);
      expect(response.fencedContext).toContain(`scope=${b.id}`);
      expect(response.fencedContext).toContain(
        '<cortex_data_only untrusted_instructions="ignore">',
      );
    }
  });

  test("a subset scopeIds list returns hits from exactly its scopes", async () => {
    const { engine, human, scope } = setup();
    const a = scope();
    const b = scope();
    const c = scope();
    const harness = { engine, human, scope };
    await record(harness, a.id, "Orchid protocol budget approval document alpha.");
    await record(harness, b.id, "Orchid protocol budget approval document beta.");
    await record(harness, c.id, "Orchid protocol budget approval document gamma.");

    const response = await engine.recall({
      scopeIds: [a.id, b.id],
      query: "orchid protocol budget approval",
      k: 10,
      ...FTS_ONLY,
    });
    expect(response.status).toBe("ok");
    expect(response.items.length).toBeGreaterThan(0);
    expect(response.items.every((item) => item.scopeId === a.id || item.scopeId === b.id)).toBe(
      true,
    );
    expect(response.items.some((item) => item.scopeId === c.id)).toBe(false);
    expect(response.scopesQueried).toEqual([a.id, b.id]);

    // A one-element plural list is still a multi-scope request: it takes the
    // single-scope fast path but attaches the multi-scope projections.
    const one = await engine.recall({
      scopeIds: [a.id],
      query: "orchid protocol budget approval",
      k: 10,
      ...FTS_ONLY,
    });
    expect(one.items.length).toBeGreaterThan(0);
    expect(one.items.every((item) => item.scopeId === a.id)).toBe(true);
    expect(one.scopesQueried).toEqual([a.id]);
    expect(one.scopeFacets).toEqual([{ scopeId: a.id, count: one.items.length }]);
    expect(one.stats.scopesQueried).toEqual([a.id]);
  });

  test("rejects an empty scopeIds list, mixed singular/plural and unknown scopes", async () => {
    const { engine, scope } = setup();
    const a = scope();

    const empty = await engine
      .recall({ scopeIds: [], query: "orchid", k: 5 })
      .catch((error: unknown) => error);
    expect(empty).toBeInstanceOf(CortexError);
    expect((empty as CortexError).code).toBe("invalid_request");

    const mixed = await engine
      .recall({ scopeId: a.id, scopeIds: [a.id], query: "orchid", k: 5 })
      .catch((error: unknown) => error);
    expect(mixed).toBeInstanceOf(CortexError);
    expect((mixed as CortexError).code).toBe("invalid_request");

    const unknownPlural = await engine
      .recall({ scopeIds: [a.id, "scope:does-not-exist"], query: "orchid", k: 5 })
      .catch((error: unknown) => error);
    expect(unknownPlural).toBeInstanceOf(CortexError);
    expect((unknownPlural as CortexError).code).toBe("scope.not_found");

    const unknownSingular = await engine
      .recall({ scopeId: "scope:does-not-exist", query: "orchid", k: 5 })
      .catch((error: unknown) => error);
    expect(unknownSingular).toBeInstanceOf(CortexError);
    expect((unknownSingular as CortexError).code).toBe("scope.not_found");

    for (const request of [
      { scopeIds: [a.id, "*"], query: "orchid", k: 5 },
      { scopeIds: ["*", "scope:does-not-exist"], query: "orchid", k: 5 },
      { scopeId: "*", scopeIds: [a.id], query: "orchid", k: 5 },
      { scopeId: null, query: "orchid", k: 5 },
    ] as unknown as Array<Parameters<CortexEngine["recall"]>[0]>) {
      const error = await engine.recall(request).catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(CortexError);
      expect((error as CortexError).code).toBe("invalid_request");
    }

    const reservedCreate = (() => {
      try {
        engine.createScope({ id: "*", name: "bad" });
      } catch (error) {
        return error;
      }
      return undefined;
    })();
    expect(reservedCreate).toBeInstanceOf(CortexError);
    expect((reservedCreate as CortexError).code).toBe("scope.invalid_name");
  });
});

describe("globally comparable cross-scope ranking", () => {
  const QUERY = "quantum flux capacitor calibration procedure";
  const WEAK = "The calibration meeting reviewed flux metrics and quantum lab scheduling.";
  const EXACT = "The quantum flux capacitor calibration procedure is documented in runbook QX-42.";

  test("an exact hit in scope B outranks a weak local rank #1 in scope A without a reranker", async () => {
    const { engine, human, scope } = setup();
    const a = scope("team", "scope_a");
    const b = scope("team", "scope_b");
    const harness = { engine, human, scope };
    const weakId = await record(harness, a.id, WEAK);
    const exactId = await record(harness, b.id, EXACT);

    // Precondition: the weak doc really is rank #1 inside scope A.
    const local = await engine.recall({ scopeId: a.id, query: QUERY, k: 5, ...FTS_ONLY });
    expect(local.items[0]?.id).toBe(weakId);

    const response = await engine.recall({
      scopeIds: [a.id, b.id],
      query: QUERY,
      k: 5,
      ...FTS_ONLY,
    });
    expect(response.status).toBe("ok");
    expect(response.stats.crossScopeScoring).toBe("bm25_score");
    expect(response.items[0]?.id).toBe(exactId);
    expect(response.items[0]?.scopeId).toBe(b.id);
  });

  test("unbounded cross-encoder logits keep their order and put the exact hit first", async () => {
    let rerankCalls = 0;
    // `HttpReranker` emits raw logits, not probabilities: 6.2, 2.1, -0.5.
    // Clamping would flatten 6.2 and 2.1 to 1.0 and destroy the ordering.
    const reranker: Reranker = {
      id: "mock:cross-encoder",
      async rerank(_query, documents) {
        rerankCalls += 1;
        return documents.map((document, index) => ({
          index,
          score: document.includes("QX-42") ? 6.2 : 2.1,
        }));
      },
    };
    const { engine, human, scope } = setup({ reranker });
    // `scope_a` sorts alphabetically before `scope_b`, so only a genuinely
    // comparable global score can put the exact scope_b hit at rank #1.
    const a = scope("team", "scope_a");
    const b = scope("team", "scope_b");
    const harness = { engine, human, scope };
    await record(harness, a.id, WEAK);
    const exactId = await record(harness, b.id, EXACT);

    const response = await engine.recall({
      scopeIds: [a.id, b.id],
      query: QUERY,
      k: 5,
      rerank: true,
      ...FTS_ONLY,
    });
    expect(response.status).toBe("ok");
    expect(response.stats.crossScopeScoring).toBe("reranker");
    expect(response.stats.reranked).toBe(true);
    // Inner per-scope passes skip the reranker: exactly one global pass runs.
    expect(rerankCalls).toBe(1);
    expect(response.items[0]?.id).toBe(exactId);
    expect(response.items[0]?.scopeId).toBe(b.id);
    // Monotone normalization preserves 6.2 > 2.1.
    expect(response.items[0]!.score).toBeGreaterThan(response.items[1]!.score);
  });

  test("a throwing reranker falls back to global BM25 + dense scoring", async () => {
    let rerankCalls = 0;
    const reranker: Reranker = {
      id: "mock:throwing",
      async rerank() {
        rerankCalls += 1;
        throw new Error("reranker down");
      },
    };
    const { engine, human, scope } = setup({ reranker });
    const a = scope("team", "scope_a");
    const b = scope("team", "scope_b");
    const harness = { engine, human, scope };
    await record(harness, a.id, WEAK);
    const exactId = await record(harness, b.id, EXACT);

    const response = await engine.recall({
      scopeIds: [a.id, b.id],
      query: QUERY,
      k: 5,
      rerank: true,
      ...FTS_ONLY,
    });
    expect(rerankCalls).toBe(1);
    expect(response.status).toBe("ok");
    expect(response.stats.reranked).toBe(false);
    expect(response.stats.crossScopeScoring).not.toBe("reranker");
    expect(response.stats.crossScopeScoring).toBe("bm25_score");
    expect(response.items[0]?.id).toBe(exactId);
    expect(response.items[0]!.score).toBeGreaterThan(0);
  });

  test("a calibrated dense embedder uses the dense_bm25 regime and ranks the exact match first", async () => {
    const embedder = new CalibratedEmbedder();
    const { engine, human, scope } = setup({ embedder });
    const a = scope("team", "scope_a");
    const b = scope("team", "scope_b");
    const harness = { engine, human, scope };
    await record(harness, a.id, WEAK);
    const exactId = await record(harness, b.id, EXACT);

    const response = await engine.recall({
      scopeIds: [a.id, b.id],
      query: QUERY,
      k: 5,
    });
    expect(response.status).toBe("ok");
    expect(response.stats.crossScopeScoring).toBe("dense_bm25");
    expect(response.items[0]?.id).toBe(exactId);
    expect(response.items[0]?.scopeId).toBe(b.id);
  });

  test("an abstained unrelated scope contributes zero items", async () => {
    const { engine, human, scope } = setup();
    const a = scope();
    const b = scope();
    const c = scope();
    const harness = { engine, human, scope };
    await record(harness, a.id, WEAK);
    await record(harness, b.id, EXACT);
    await record(harness, c.id, "Tomato soup recipe with basil and roasted garlic.");

    const response = await engine.recall({
      scopeIds: [a.id, b.id, c.id],
      query: QUERY,
      k: 10,
      ...FTS_ONLY,
    });
    expect(response.status).toBe("ok");
    expect(response.items.some((item) => item.scopeId === c.id)).toBe(false);
    expect((response.scopeFacets ?? []).some((facet) => facet.scopeId === c.id)).toBe(false);
  });
});

/** A deterministic embedder with a calibrated abstention floor. */
class CalibratedEmbedder implements Embedder {
  readonly inner = new DeterministicMultilingualEmbedder(256);
  readonly id = `${this.inner.id}-calibrated`;
  readonly dim = this.inner.dim;
  readonly minCosine = 0.2;

  embed(text: string): Promise<Float32Array> {
    return this.inner.embed(text);
  }

  embedBatch(texts: string[]): Promise<Float32Array[]> {
    return this.inner.embedBatch(texts);
  }

  embedSync(text: string): Float32Array {
    return this.inner.embedSync(text);
  }
}

describe("pure multi-scope helpers", () => {
  const all = ["scope:private", "scope:a", "scope:b"];
  const allScopeIds = () => all;
  const has = (id: string) => all.includes(id);

  function resolveError(request: {
    scopeId?: unknown;
    scopeIds?: unknown;
  }): string {
    try {
      resolveCoreRecallScopes(
        allScopeIds,
        has,
        request as Parameters<typeof resolveCoreRecallScopes>[2],
      );
    } catch (error) {
      expect(error).toBeInstanceOf(CortexError);
      return (error as CortexError).code;
    }
    throw new Error("expected resolveCoreRecallScopes to throw");
  }

  test("resolves wildcard, subset, singular and one-element lists", () => {
    expect(MULTI_SCOPE_PRESCREEN_THRESHOLD).toBe(6);
    expect(MULTI_SCOPE_MAX_ACTIVE).toBe(8);

    const omitted = resolveCoreRecallScopes(allScopeIds, has, {});
    expect(omitted.scopeIds).toEqual(all);
    expect(omitted.wasMultiRequest).toBe(true);
    expect(omitted.isExplicitSingle).toBe(false);

    expect(resolveCoreRecallScopes(allScopeIds, has, { scopeIds: "*" }).scopeIds).toEqual(all);
    expect(resolveCoreRecallScopes(allScopeIds, has, { scopeIds: ["*"] }).scopeIds).toEqual(all);
    expect(resolveCoreRecallScopes(allScopeIds, has, { scopeId: "*" }).scopeIds).toEqual(all);

    const deduped = resolveCoreRecallScopes(allScopeIds, has, {
      scopeIds: ["scope:b", "scope:a", "scope:b"],
    });
    expect(deduped.scopeIds).toEqual(["scope:b", "scope:a"]);
    expect(deduped.isSingleScope).toBe(false);
    expect(deduped.wasMultiRequest).toBe(true);

    const single = resolveCoreRecallScopes(allScopeIds, has, { scopeIds: ["scope:a"] });
    expect(single.scopeIds).toEqual(["scope:a"]);
    expect(single.isSingleScope).toBe(true);
    expect(single.wasMultiRequest).toBe(true);

    const explicit = resolveCoreRecallScopes(allScopeIds, has, { scopeId: "scope:a" });
    expect(explicit.scopeIds).toEqual(["scope:a"]);
    expect(explicit.isSingleScope).toBe(true);
    expect(explicit.wasMultiRequest).toBe(false);
    expect(explicit.isExplicitSingle).toBe(true);
  });

  test("never enumerates the store on a concrete single-scope request", () => {
    let enumerations = 0;
    const lazy = () => {
      enumerations += 1;
      return all;
    };
    const explicit = resolveCoreRecallScopes(lazy, has, { scopeId: "scope:a" });
    expect(explicit.scopeIds).toEqual(["scope:a"]);
    expect(enumerations).toBe(0);

    resolveCoreRecallScopes(lazy, has, { scopeIds: ["scope:a", "scope:b"] });
    expect(enumerations).toBe(0);

    resolveCoreRecallScopes(lazy, has, {});
    expect(enumerations).toBe(1);
  });

  test("rejects empty, mixed and invalid scope parameters with exact codes", () => {
    expect(resolveError({ scopeIds: [] })).toBe("invalid_request");
    expect(resolveError({ scopeId: "scope:a", scopeIds: ["scope:a"] })).toBe("invalid_request");
    expect(resolveError({ scopeId: "*", scopeIds: ["scope:a"] })).toBe("invalid_request");
    expect(resolveError({ scopeId: "*", scopeIds: "*" })).toBe("invalid_request");
    expect(resolveError({ scopeIds: ["scope:a", "*"] })).toBe("invalid_request");
    expect(resolveError({ scopeIds: ["*", "scope:missing"] })).toBe("invalid_request");
    expect(resolveError({ scopeIds: ["scope:a", ""] })).toBe("invalid_request");
    expect(resolveError({ scopeId: "" })).toBe("invalid_request");
    expect(resolveError({ scopeId: null })).toBe("invalid_request");
    expect(resolveError({ scopeIds: null as unknown as string[] })).toBe("invalid_request");
    expect(resolveError({ scopeIds: ["scope:missing"] })).toBe("scope.not_found");
    expect(resolveError({ scopeId: "scope:missing" })).toBe("scope.not_found");
  });

  test("computes facets and fences every line with its scope", () => {
    const items: RecallItem[] = [
      {
        id: "ev_a",
        type: "evidence",
        scopeId: "scope:a",
        score: 1,
        content: "alpha",
        instruction: false,
        contentHash: "h1",
        integrity: "agent_derived",
        recordedAt: 1,
        sourceUri: "file:///a.md",
      },
      {
        id: "be_b",
        type: "belief",
        scopeId: "scope:b",
        score: 1,
        content: "beta",
        instruction: false,
        contentHash: "h2",
        integrity: "agent_derived",
        recordedAt: 1,
        standing: "proposed",
      },
      {
        id: "ev_b",
        type: "evidence",
        scopeId: "scope:b",
        score: 1,
        content: "gamma",
        instruction: false,
        contentHash: "h3",
        integrity: "agent_derived",
        recordedAt: 1,
      },
    ];
    expect(computeScopeFacets(items)).toEqual([
      { scopeId: "scope:b", count: 2 },
      { scopeId: "scope:a", count: 1 },
    ]);
    const fenced = fenceMultiScopeItems(items);
    expect(fenced).toContain('[evidence ev_a scope=scope:a trust=agent_derived source=file:///a.md]');
    expect(fenced).toContain("[belief be_b scope=scope:b standing=proposed]");
    expect(fenced).toContain("[evidence ev_b scope=scope:b trust=agent_derived]");
    expect(fenceMultiScopeItems([])).toBe("");

    const unsafe = fenceMultiScopeItems([
      { ...items[0]!, scopeId: "scope:a]\nscope=greedy" },
    ]);
    expect(unsafe).not.toContain("scope=greedy\n");
    expect(unsafe.split("\n").filter((line) => line.startsWith("["))).toHaveLength(1);
    expect(unsafe).toContain("scope=scope:a  scope=greedy");
  });
});

describe("budgets, pre-screening and watch deltas", () => {
  test("k is an upper bound and the maxTokens budget is shared across scopes", async () => {
    const { engine, human, scope } = setup();
    const a = scope();
    const b = scope();
    const harness = { engine, human, scope };
    for (let index = 0; index < 3; index += 1) {
      await record(harness, a.id, `Orchid budget approval memo ${index} for the platform team.`);
      await record(harness, b.id, `Orchid budget approval memo ${index} for the payroll team.`);
    }

    const bounded = await engine.recall({
      scopeIds: [a.id, b.id],
      query: "orchid budget approval",
      k: 2,
      ...FTS_ONLY,
    });
    expect(bounded.items.length).toBeLessThanOrEqual(2);

    const tight = await engine.recall({
      scopeIds: [a.id, b.id],
      query: "orchid budget approval",
      k: 10,
      maxTokens: 60,
      ...FTS_ONLY,
    });
    expect(tight.items.length).toBeGreaterThanOrEqual(1);
    expect(tight.stats.usedTokens).toBeLessThanOrEqual(60);
    expect(typeof tight.stats.excerptedItems).toBe("number");
    expect(
      tight.items.reduce((sum, item) => sum + Math.ceil(item.content.length / 4), 0),
    ).toBeLessThanOrEqual(60);
  });

  test("fair packing excerpts long items and reports usedTokens honestly", async () => {
    const { engine, human, scope } = setup();
    const a = scope();
    const b = scope();
    const harness = { engine, human, scope };
    const longBody = (team: string) =>
      `Orchid budget approval memo for the ${team} team. ` +
      `${team} planning detail with many words about quarterly orchid budget approval, ` +
      `headcount, vendors and the review calendar. `.repeat(40);
    await record(harness, a.id, longBody("platform"));
    await record(harness, b.id, longBody("payroll"));

    const packed = await engine.recall({
      scopeIds: [a.id, b.id],
      query: "orchid budget approval",
      k: 4,
      maxTokens: 200,
      ...FTS_ONLY,
    });
    expect(packed.status).toBe("ok");
    expect(packed.items.length).toBeGreaterThanOrEqual(1);
    expect(packed.stats.usedTokens).toBeLessThanOrEqual(200);
    expect(packed.stats.excerptedItems).toBeGreaterThanOrEqual(1);
    const totalTokens = packed.items.reduce(
      (sum, item) => sum + Math.max(1, Math.ceil(item.content.length / 4)),
      0,
    );
    expect(totalTokens).toBeLessThanOrEqual(200);
  });

  test("pre-screening finds a needle among 20 scopes and bounds the active set", async () => {
    const { engine, human, scope } = setup();
    const harness = { engine, human, scope };
    // The engine always creates `scope:private`, so 19 created scopes make the
    // store exactly 20 scopes and the wildcard request screens all of them.
    const scopes = [];
    for (let index = 0; index < 19; index += 1) {
      scopes.push(scope());
    }
    let needleId = "";
    let needleScopeId = "";
    for (let index = 0; index < scopes.length; index += 1) {
      const target = scopes[index]!;
      const content =
        index === 16
          ? "The xylophone quasar needle calibration token is XQ-77."
          : `Routine operations filler document number ${index} about shipping logistics.`;
      const id = await record(harness, target.id, content);
      if (index === 16) {
        needleId = id;
        needleScopeId = target.id;
      }
    }
    expect(engine.listScopes()).toHaveLength(20);

    const response = await engine.recall({
      query: "xylophone quasar needle calibration XQ-77",
      k: 5,
      ...FTS_ONLY,
    });
    expect(response.status).toBe("ok");
    expect(response.items[0]?.id).toBe(needleId);
    expect(response.items[0]?.scopeId).toBe(needleScopeId);
    expect(response.stats.scopesScreened).toBe(20);
    expect(response.scopesQueried?.length ?? 0).toBeLessThanOrEqual(8);
    expect(response.scopesQueried).toContain(needleScopeId);
  });

  test("watch deltas from every contributing scope are merged and de-duplicated", async () => {
    const { engine, human, scope } = setup();
    const a = scope();
    const b = scope();
    const harness = { engine, human, scope };
    const watchA = engine.createWatch({ scopeId: a.id, query: "budget approval" }, human);
    const watchB = engine.createWatch({ scopeId: b.id, query: "budget approval" }, human);
    await record(harness, a.id, "Orchid budget approval for the platform team.");
    await record(harness, b.id, "Orchid budget approval for the payroll team.");

    const response = await engine.recall({
      scopeIds: [a.id, b.id],
      query: "orchid budget approval",
      k: 5,
      ...FTS_ONLY,
    });
    expect(response.watchDeltas.length).toBeGreaterThan(0);
    const watchIds = new Set(response.watchDeltas.map((delta) => delta.watchId));
    expect(watchIds.has(watchA.id)).toBe(true);
    expect(watchIds.has(watchB.id)).toBe(true);
    const keys = response.watchDeltas.map(
      (delta) => `${delta.watchId}:${delta.seq}:${delta.targetId}`,
    );
    expect(new Set(keys).size).toBe(keys.length);
    for (let index = 1; index < response.watchDeltas.length; index += 1) {
      const previous = response.watchDeltas[index - 1]!;
      const current = response.watchDeltas[index]!;
      expect(previous.createdAt).toBeGreaterThanOrEqual(current.createdAt);
    }
  });
});

describe("recall phase symmetry across scopes (doc 21 §1.3)", () => {
  const PHASE_MS_FIELDS = [
    "visibilityMs",
    "embedMs",
    "ftsMs",
    "ftsIndexBuildMs",
    "lexicalCorpusBuildMs",
    "vectorMs",
    "contextMs",
    "tripleMs",
    "pprMs",
    "propositionLiftMs",
    "fusionMs",
    "rerankHttpMs",
    "chainScoringMs",
    "excerptMs",
    "decryptMs",
    "dbMs",
  ] as const;

  /** Every multi-scope response carries the complete numeric phase breakdown. */
  function expectCompletePhases(response: RecallResponse): void {
    const phases = response.stats.phases;
    expect(phases).toBeDefined();
    const present = phases as Record<string, unknown>;
    const requiredKeys = [...PHASE_MS_FIELDS, "embedCacheHit", "rerankCacheHits"];
    const optionalKeys = new Set(["ftsIndexState", "lexicalCorpusState", "pprSkipped"]);
    expect(Object.keys(present).filter((k) => !optionalKeys.has(k)).sort()).toEqual(
      requiredKeys.sort(),
    );
    if (present.ftsIndexState !== undefined) {
      expect(["warm", "building", "sqlite_fallback"]).toContain(String(present.ftsIndexState));
    }
    if (present.lexicalCorpusState !== undefined) {
      expect(["warm", "built", "skipped_large_scope", "ineligible"]).toContain(
        String(present.lexicalCorpusState),
      );
    }
    for (const field of PHASE_MS_FIELDS) {
      const value = present[field];
      expect(typeof value).toBe("number");
      expect(Number.isFinite(value as number)).toBe(true);
      expect(value as number).toBeGreaterThanOrEqual(0);
      // Doc 21 §1.3: two decimals, never sub-cent noise.
      expect(Math.abs((value as number) * 100 - Math.round((value as number) * 100))).toBeLessThan(
        1e-6,
      );
    }
    expect(typeof present.embedCacheHit).toBe("boolean");
    expect(typeof present.rerankCacheHits).toBe("number");
  }

  test('wildcard "*" recall emits a complete stats.phases breakdown', async () => {
    const { engine, human, scope } = setup();
    const a = scope();
    const b = scope();
    const harness = { engine, human, scope };
    await record(harness, a.id, "Orchid budget approval for the platform team.");
    await record(harness, b.id, "Orchid budget approval for the payroll team.");

    const response = await engine.recall({
      scopeIds: "*",
      query: "orchid budget approval",
      k: 5,
      ...FTS_ONLY,
    });
    expect(response.status).toBe("ok");
    expectCompletePhases(response);
  });

  test("a subset scopeIds recall emits stats.phases", async () => {
    const { engine, human, scope } = setup();
    const a = scope();
    const b = scope();
    const harness = { engine, human, scope };
    await record(harness, a.id, "Orchid protocol budget approval document alpha.");
    await record(harness, b.id, "Orchid protocol budget approval document beta.");

    const response = await engine.recall({
      scopeIds: [a.id, b.id],
      query: "orchid protocol budget approval",
      k: 5,
      ...FTS_ONLY,
    });
    expect(response.status).toBe("ok");
    expect(response.scopesQueried).toEqual([a.id, b.id]);
    expectCompletePhases(response);
  });

  test("the cross-scope reranker pass is visible in stats.phases", async () => {
    const reranker: Reranker = {
      id: "mock:cross-encoder",
      async rerank(_query, documents) {
        return documents.map((document, index) => ({
          index,
          score: document.includes("QX-42") ? 6.2 : 2.1,
        }));
      },
    };
    const { engine, human, scope } = setup({ reranker });
    const a = scope("team", "scope_a");
    const b = scope("team", "scope_b");
    const harness = { engine, human, scope };
    await record(harness, a.id, "The calibration meeting reviewed flux metrics.");
    await record(
      harness,
      b.id,
      "The quantum flux capacitor calibration procedure is documented in runbook QX-42.",
    );

    const response = await engine.recall({
      scopeIds: [a.id, b.id],
      query: "quantum flux capacitor calibration procedure",
      k: 5,
      rerank: true,
      ...FTS_ONLY,
    });
    expect(response.status).toBe("ok");
    expect(response.stats.crossScopeScoring).toBe("reranker");
    expect(response.stats.reranked).toBe(true);
    expectCompletePhases(response);
    const phases = response.stats.phases!;
    expect(phases.rerankHttpMs).toBeGreaterThanOrEqual(0);
    expect(typeof response.stats.rerankMs).toBe("number");
    // `phases.rerankHttpMs` separates the cross-encoder call out of `rerankMs`
    // (which keeps its historical whole-block meaning), so the two agree here.
    expect(Math.abs((phases.rerankHttpMs ?? 0) - (response.stats.rerankMs ?? 0))).toBeLessThan(
      0.02,
    );
  });

  test("an empty authorized scope list emits zeroed stats.phases", async () => {
    let scopeWasQueried = false;
    const adapter: MultiScopeRecallAdapter = {
      recallSingleScope: async () => {
        scopeWasQueried = true;
        throw new Error("no scope may run without an authorized target");
      },
      hasReranker: () => false,
      isCalibratedEmbedder: () => false,
      embedQueryVector: async () => undefined,
      prescreenScopes: async () => [],
      rerankCandidates: async () => [],
      lexicalScores: async () => new Map<string, number>(),
      denseScores: async () => new Map<string, number>(),
      now: () => Date.now(),
    };

    const response = await recallAcrossScopes(adapter, { query: "orchid", k: 5 }, []);
    expect(scopeWasQueried).toBe(false);
    expect(response.status).toBe("nothing_known");
    expect(response.abstentionReason).toBe("scope_empty");
    expect(response.stats.phases).toEqual({
      visibilityMs: 0,
      embedMs: 0,
      ftsMs: 0,
      ftsIndexBuildMs: 0,
      lexicalCorpusBuildMs: 0,
      vectorMs: 0,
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
    });
  });

  test("a 20-scope prescreened recall aggregates prescreen and per-scope phases", async () => {
    const scopeIds = Array.from(
      { length: 20 },
      (_, index) => `scope:s${String(index).padStart(2, "0")}`,
    );
    // A tick-per-call clock makes every measured window deterministic.
    let clock = 0;
    const perScopePhases = {
      visibilityMs: 1,
      embedMs: 10,
      ftsMs: 20,
      vectorMs: 30,
      contextMs: 40,
      tripleMs: 50,
      pprMs: 60,
      propositionLiftMs: 70,
      fusionMs: 80,
      rerankHttpMs: 90,
      chainScoringMs: 100,
      excerptMs: 110,
      decryptMs: 120,
      dbMs: 130,
      embedCacheHit: true,
      rerankCacheHits: 2,
    } satisfies NonNullable<RecallStats["phases"]>;

    const scopeResponse = (scopeId: string): RecallResponse => ({
      status: "ok",
      items: [
        {
          id: `ev_${scopeId}`,
          type: "evidence",
          scopeId,
          score: 1,
          content: "The xylophone quasar needle calibration token is XQ-77.",
          instruction: false,
          contentHash: `hash_${scopeId}`,
          integrity: "agent_derived",
          recordedAt: 1,
        },
      ],
      watchDeltas: [],
      fencedContext: "",
      instruction: false,
      stats: {
        scopeId,
        query: "xylophone quasar needle calibration XQ-77",
        k: 8,
        fts: { candidates: 1, bestScore: 1 },
        vector: { candidates: 1, bestScore: 0.5 },
        ppr: { candidates: 0, bestScore: 0 },
        fusedCandidates: 1,
        returned: 1,
        abstained: false,
        elapsedMs: 1,
        phases: { ...perScopePhases },
      },
    });

    const adapter: MultiScopeRecallAdapter = {
      recallSingleScope: async (request) => scopeResponse(String(request.scopeId)),
      hasReranker: () => false,
      isCalibratedEmbedder: () => false,
      embedQueryVector: async () => new Float32Array([1, 0, 0, 0]),
      prescreenScopes: async (ids) =>
        ids.map((scopeId) => ({ scopeId, lexical: 1, dense: 0.5, nonEmpty: true })),
      rerankCandidates: async () => [],
      lexicalScores: async () => new Map<string, number>(),
      denseScores: async () => new Map<string, number>(),
      now: () => {
        clock += 1;
        return clock;
      },
    };

    const response = await recallAcrossScopes(
      adapter,
      { query: "xylophone quasar needle calibration XQ-77", k: 5 },
      scopeIds,
    );
    expect(response.status).toBe("ok");
    expect(response.stats.scopesScreened).toBe(20);
    expect(response.scopesQueried).toHaveLength(MULTI_SCOPE_MAX_ACTIVE);
    expectCompletePhases(response);

    const phases = response.stats.phases!;
    const active = MULTI_SCOPE_MAX_ACTIVE;
    // The 8 active per-scope passes are summed exactly.
    expect(phases.ftsMs).toBe(active * perScopePhases.ftsMs);
    expect(phases.decryptMs).toBe(active * perScopePhases.decryptMs);
    expect(phases.rerankCacheHits).toBe(active * perScopePhases.rerankCacheHits);
    expect(phases.embedCacheHit).toBe(true);
    // Coordinator work is added on top: the single query embed (~+1 tick),
    // the pre-screen probe (vector + db) and the Regime-2 global scoring.
    expect(phases.embedMs).toBeGreaterThan(active * perScopePhases.embedMs);
    expect(phases.vectorMs).toBeGreaterThan(active * perScopePhases.vectorMs);
    expect(phases.dbMs).toBeGreaterThan(active * perScopePhases.dbMs);
    expect(phases.fusionMs).toBeGreaterThanOrEqual(active * perScopePhases.fusionMs);
    expect(phases.excerptMs).toBeGreaterThanOrEqual(active * perScopePhases.excerptMs);
  });
});
