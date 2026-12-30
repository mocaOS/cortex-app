import { afterEach, describe, expect, test } from "bun:test";
import {
  CortexEngine,
  generateKeypair,
  type PrincipalKeypair,
  type RecallResponse,
} from "../src/index.ts";

const NOW = 1_700_300_000_000;
const SCOPE_A = "scope:p106-30-a";
const SCOPE_B = "scope:p106-30-b";

const engines: CortexEngine[] = [];

afterEach(() => {
  while (engines.length > 0) engines.pop()?.close();
});

function setup(): { engine: CortexEngine; human: PrincipalKeypair } {
  const engine = new CortexEngine({ now: () => NOW });
  engines.push(engine);
  const human = generateKeypair("human:p106-30", "human");
  engine.registerPrincipal(human);
  engine.createScope({ id: SCOPE_A, name: "P106-30 A", kind: "team" }, human);
  engine.createScope({ id: SCOPE_B, name: "P106-30 B", kind: "team" }, human);
  return { engine, human };
}

async function record(
  engine: CortexEngine,
  human: PrincipalKeypair,
  scopeId: string,
  content: string,
): Promise<{ id: string }> {
  return engine.recordEvidence(
    { scopeId, content, sourceClass: "test", assertedBy: human.principalId },
    human,
  );
}

function ftsShortlistEntriesForScope(engine: CortexEngine, scopeId: string): number {
  const cache = (engine as unknown as { ftsShortlistCache?: Map<string, unknown> })
    .ftsShortlistCache;
  if (!cache) return 0;
  let count = 0;
  for (const key of cache.keys()) {
    if (key.split("\u0000")[1] === scopeId) count += 1;
  }
  return count;
}

function itemIds(response: RecallResponse): string[] {
  return response.items.map((item) => item.id);
}

describe("p106-30 selective invalidation deletion visibility negative controls", () => {
  test("forgetting scope A evidence removes it on the very next warm scope A query while scope B stays hot", async () => {
    const { engine, human } = setup();
    const aStale = await record(
      engine,
      human,
      SCOPE_A,
      "P10630-ALPHA ledger settlement approval ALPHASTALE7 for the platform team.",
    );
    const aSibling = await record(
      engine,
      human,
      SCOPE_A,
      "P10630-ALPHA ledger settlement approval KEEPSIBLING8 for the platform team.",
    );
    const bHot = await record(
      engine,
      human,
      SCOPE_B,
      "P10630-BRAVO-HOT ledger settlement approval for the payroll team.",
    );

    const queryA = "P10630-ALPHA ledger settlement approval";
    const queryB = "P10630-BRAVO-HOT ledger settlement approval";

    // Warm the exact query twice in both scopes so visibility/shortlist/query
    // caches and the warm snapshot are hot before deletion.
    await engine.recall({ scopeId: SCOPE_A, query: queryA, k: 10 });
    const warmA = await engine.recall({ scopeId: SCOPE_A, query: queryA, k: 10 });
    await engine.recall({ scopeId: SCOPE_B, query: queryB, k: 10 });
    const warmB = await engine.recall({ scopeId: SCOPE_B, query: queryB, k: 10 });

    // Positive pre-forget control: the target really was visible and hot.
    expect(itemIds(warmA)).toContain(aStale.id);
    expect(itemIds(warmA)).toContain(aSibling.id);
    expect(itemIds(warmB)).toContain(bHot.id);
    const hotB = ftsShortlistEntriesForScope(engine, SCOPE_B);
    expect(hotB).toBeGreaterThan(0);

    engine.forget(
      { scopeId: SCOPE_A, evidenceId: aStale.id, reason: "p106-30 scope A evidence forget" },
      human,
    );

    // VERY NEXT query in scope A, same warm query: zero stale hits.
    const nextA = await engine.recall({ scopeId: SCOPE_A, query: queryA, k: 10 });
    expect(itemIds(nextA)).not.toContain(aStale.id);
    expect(nextA.items.filter((item) => item.id === aStale.id)).toHaveLength(0);
    expect(nextA.fencedContext).not.toContain("ALPHASTALE7");
    // Matched sibling control: the forget is selective inside scope A too.
    expect(itemIds(nextA)).toContain(aSibling.id);
    expect(nextA.fencedContext).toContain("KEEPSIBLING8");

    // Matched hot-sibling control: scope B's warm cache was not nuked and its
    // warm query still serves its own document.
    expect(ftsShortlistEntriesForScope(engine, SCOPE_B)).toBe(hotB);
    expect(ftsShortlistEntriesForScope(engine, SCOPE_B)).toBeGreaterThan(0);
    const nextB = await engine.recall({ scopeId: SCOPE_B, query: queryB, k: 10 });
    expect(itemIds(nextB)).toContain(bHot.id);
    expect(nextB.fencedContext).toContain("P10630-BRAVO-HOT");
  });

  test("forgetting scope A belief removes it on the very next warm scope A query while scope B stays hot", async () => {
    const { engine, human } = setup();
    const support = await record(
      engine,
      human,
      SCOPE_A,
      "P10630-BELIEF source record backing the dispatch route claims.",
    );
    const staleBelief = await engine.assertBelief(
      {
        scopeId: SCOPE_A,
        kind: "fact",
        claimKey: "p10630.dispatch#stale",
        content: "P10630-BELIEF dispatch route goes via Orchard STALEBELIEF7.",
        derivedFrom: [support.id],
      },
      human,
    );
    const keptBelief = await engine.assertBelief(
      {
        scopeId: SCOPE_A,
        kind: "fact",
        claimKey: "p10630.dispatch#kept",
        content: "P10630-BELIEF dispatch route goes via Harbor KEEPBELIEF8.",
        derivedFrom: [support.id],
      },
      human,
    );
    const bHot = await record(
      engine,
      human,
      SCOPE_B,
      "P10630-BRAVO-BELIEF dispatch route record for the payroll team.",
    );

    const queryA = "P10630-BELIEF dispatch route";
    const queryB = "P10630-BRAVO-BELIEF dispatch route";

    await engine.recall({ scopeId: SCOPE_A, query: queryA, k: 10 });
    const warmA = await engine.recall({ scopeId: SCOPE_A, query: queryA, k: 10 });
    await engine.recall({ scopeId: SCOPE_B, query: queryB, k: 10 });
    const warmB = await engine.recall({ scopeId: SCOPE_B, query: queryB, k: 10 });

    expect(itemIds(warmA)).toContain(staleBelief.id);
    expect(itemIds(warmA)).toContain(keptBelief.id);
    expect(itemIds(warmB)).toContain(bHot.id);
    const hotB = ftsShortlistEntriesForScope(engine, SCOPE_B);
    expect(hotB).toBeGreaterThan(0);

    engine.forget(
      { scopeId: SCOPE_A, beliefId: staleBelief.id, reason: "p106-30 scope A belief forget" },
      human,
    );

    const nextA = await engine.recall({ scopeId: SCOPE_A, query: queryA, k: 10 });
    expect(itemIds(nextA)).not.toContain(staleBelief.id);
    expect(nextA.fencedContext).not.toContain("STALEBELIEF7");
    expect(itemIds(nextA)).toContain(keptBelief.id);
    expect(nextA.fencedContext).toContain("KEEPBELIEF8");

    expect(ftsShortlistEntriesForScope(engine, SCOPE_B)).toBe(hotB);
    expect(ftsShortlistEntriesForScope(engine, SCOPE_B)).toBeGreaterThan(0);
    const nextB = await engine.recall({ scopeId: SCOPE_B, query: queryB, k: 10 });
    expect(itemIds(nextB)).toContain(bHot.id);
  });

  test("forgetting scope B evidence leaves zero stale hit in the very next multi-scope recall across A+B", async () => {
    const { engine, human } = setup();
    const aHot = await record(
      engine,
      human,
      SCOPE_A,
      "P10630-MULTI ledger approval alpha ALPHARETAIN9 for the platform team.",
    );
    const bStale = await record(
      engine,
      human,
      SCOPE_B,
      "P10630-MULTI ledger approval beta BRAVOSTALE7 for the payroll team.",
    );

    const query = "P10630-MULTI ledger approval";

    // Warm multi-scope recall across A+B twice on the exact same query.
    const warmFirst = await engine.recall({ scopeIds: [SCOPE_A, SCOPE_B], query, k: 10 });
    const warmSecond = await engine.recall({ scopeIds: [SCOPE_A, SCOPE_B], query, k: 10 });

    expect(itemIds(warmFirst)).toContain(aHot.id);
    expect(itemIds(warmFirst)).toContain(bStale.id);
    expect(itemIds(warmSecond)).toContain(aHot.id);
    expect(itemIds(warmSecond)).toContain(bStale.id);
    const hotA = ftsShortlistEntriesForScope(engine, SCOPE_A);
    expect(hotA).toBeGreaterThan(0);

    engine.forget(
      { scopeId: SCOPE_B, evidenceId: bStale.id, reason: "p106-30 scope B evidence forget" },
      human,
    );

    // VERY NEXT multi-scope recall across A+B on the same warm query.
    const nextMulti = await engine.recall({ scopeIds: [SCOPE_A, SCOPE_B], query, k: 10 });
    expect(itemIds(nextMulti)).not.toContain(bStale.id);
    expect(nextMulti.items.filter((item) => item.id === bStale.id)).toHaveLength(0);
    expect(nextMulti.fencedContext).not.toContain("BRAVOSTALE7");
    // Matched control: scope A's surviving row is still present.
    expect(itemIds(nextMulti)).toContain(aHot.id);
    expect(nextMulti.fencedContext).toContain("ALPHARETAIN9");
    const facetTotal = (nextMulti.scopeFacets ?? []).reduce((sum, facet) => sum + facet.count, 0);
    expect(facetTotal).toBe(nextMulti.items.length);

    // Whole-store variant (`query` with omitted scope) must not resurrect it either.
    const nextAll = await engine.recall({ query, k: 10 });
    expect(itemIds(nextAll)).not.toContain(bStale.id);
    expect(nextAll.fencedContext).not.toContain("BRAVOSTALE7");
    expect(itemIds(nextAll)).toContain(aHot.id);

    // Matched hot-sibling control: scope A's warm shortlist cache survived the
    // scope-B forget and still serves its own document.
    expect(ftsShortlistEntriesForScope(engine, SCOPE_A)).toBe(hotA);
    expect(ftsShortlistEntriesForScope(engine, SCOPE_A)).toBeGreaterThan(0);
    const nextA = await engine.recall({
      scopeId: SCOPE_A,
      query: "P10630-MULTI ledger approval alpha ALPHARETAIN9",
      k: 10,
    });
    expect(itemIds(nextA)).toContain(aHot.id);
  });
});
