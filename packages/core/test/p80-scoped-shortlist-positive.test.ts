/**
 * Independent positive control for scoped, filter-before-top-k shortlists.
 *
 * Imports only the frozen consumer surface from
 * `../src/p80-scoped-shortlist.ts`. The fixture models a highly selective
 * ~1% authorization grant: 10 authorized documents sit behind 1,000
 * higher-scoring unauthorized documents. Filtering before top-k must recover
 * the exact authorized oracle with full recall and zero leaked documents.
 */

import { describe, expect, test } from "bun:test";

import {
  P80_SCOPED_SHORTLIST_SCHEMA,
  selectAuthorizedScopedShortlist,
  type ScopedShortlistDoc,
  type ScopedShortlistResult,
} from "../src/p80-scoped-shortlist.ts";

const AUTHORIZED_SCOPE = "scope:granted-legal";
const DENIED_SCOPES = ["scope:denied-hr", "scope:denied-finance"] as const;
const UNAUTHORIZED_COUNT = 1_000;
const AUTHORIZED_COUNT = 10;
const TOP_K = AUTHORIZED_COUNT;
const UNAUTHORIZED_SCORE_START = 5_000;
const AUTHORIZED_SCORE_START = 100;

function buildAuthorizedDocs(): ScopedShortlistDoc[] {
  const docs: ScopedShortlistDoc[] = [];
  for (let index = 0; index < AUTHORIZED_COUNT; index += 1) {
    docs.push({
      id: `authorized-${String(index + 1).padStart(2, "0")}`,
      scopeId: AUTHORIZED_SCOPE,
      score: AUTHORIZED_SCORE_START - index,
      relevant: true,
    });
  }
  return docs;
}

function buildUnauthorizedDocs(): ScopedShortlistDoc[] {
  const docs: ScopedShortlistDoc[] = [];
  for (let index = 0; index < UNAUTHORIZED_COUNT; index += 1) {
    docs.push({
      id: `unauthorized-${String(index + 1).padStart(4, "0")}`,
      scopeId: DENIED_SCOPES[index % DENIED_SCOPES.length]!,
      score: UNAUTHORIZED_SCORE_START - index,
      relevant: false,
    });
  }
  return docs;
}

function buildCorpus(): ScopedShortlistDoc[] {
  // Unauthorized, higher-scoring documents intentionally lead the array.
  return [...buildUnauthorizedDocs(), ...buildAuthorizedDocs()];
}

function expectedAuthorizedOracle(
  docs: readonly ScopedShortlistDoc[],
  topK: number,
): string[] {
  return docs
    .filter((doc) => doc.scopeId === AUTHORIZED_SCOPE)
    .slice()
    .sort((left, right) => right.score - left.score || left.id.localeCompare(right.id))
    .slice(0, topK)
    .map((doc) => doc.id);
}

function assertResultShape(result: ScopedShortlistResult): void {
  expect(result.schema).toBe(P80_SCOPED_SHORTLIST_SCHEMA);
  expect(Array.isArray(result.selectedIds)).toBe(true);
  expect(result.authorizedTotal).toBe(AUTHORIZED_COUNT);
  expect(Number.isFinite(result.selectivity)).toBe(true);
  expect(result.selectivity).toBeGreaterThan(0);
  expect(result.selectivity).toBeLessThanOrEqual(1);
  expect(Number.isFinite(result.recallVsAuthorizedOracle)).toBe(true);
  expect(result.recallVsAuthorizedOracle).toBeGreaterThanOrEqual(0);
  expect(result.recallVsAuthorizedOracle).toBeLessThanOrEqual(1);
  expect(Number.isInteger(result.unauthorizedLeakedCount)).toBe(true);
  expect(result.unauthorizedLeakedCount).toBeGreaterThanOrEqual(0);
}

describe("selectAuthorizedScopedShortlist positive selective-filter recovery", () => {
  test("recovers the exact authorized oracle behind 1,000 higher-scoring unauthorized docs", () => {
    expect(P80_SCOPED_SHORTLIST_SCHEMA).toBe("cortex/p80-scoped-shortlist@1");

    const corpus = buildCorpus();
    const authorizedDocs = corpus.filter((doc) => doc.scopeId === AUTHORIZED_SCOPE);
    const unauthorizedDocs = corpus.filter((doc) => doc.scopeId !== AUTHORIZED_SCOPE);

    // Fixture invariants: ~1% authorized and every unauthorized doc outranks
    // every authorized doc.
    expect(corpus).toHaveLength(UNAUTHORIZED_COUNT + AUTHORIZED_COUNT);
    expect(authorizedDocs).toHaveLength(AUTHORIZED_COUNT);
    expect(unauthorizedDocs).toHaveLength(UNAUTHORIZED_COUNT);
    expect(AUTHORIZED_COUNT / corpus.length).toBeLessThan(0.02);
    const lowestUnauthorizedScore = Math.min(...unauthorizedDocs.map((doc) => doc.score));
    const highestAuthorizedScore = Math.max(...authorizedDocs.map((doc) => doc.score));
    expect(lowestUnauthorizedScore).toBeGreaterThan(highestAuthorizedScore);

    const expectedOracle = expectedAuthorizedOracle(corpus, TOP_K);
    expect(expectedOracle).toEqual(
      buildAuthorizedDocs().map((doc) => doc.id),
    );

    const result = selectAuthorizedScopedShortlist({
      docs: corpus,
      authorizedScopes: [AUTHORIZED_SCOPE],
      topK: TOP_K,
      filterBeforeTopK: true,
    });

    assertResultShape(result);
    expect(result.authorizedTotal).toBe(AUTHORIZED_COUNT);
    expect(result.selectedIds).toEqual(expectedOracle);
    expect(result.selectedIds).toHaveLength(TOP_K);
    expect(result.selectedIds).not.toContain("unauthorized-0001");
    expect(result.selectedIds).not.toContain("unauthorized-1000");
    expect(result.recallVsAuthorizedOracle).toBe(1.0);
    expect(result.unauthorizedLeakedCount).toBe(0);
  });

  test("is deterministic and invariant to input order under filterBeforeTopK", () => {
    const corpus = buildCorpus();
    const expectedOracle = expectedAuthorizedOracle(corpus, TOP_K);
    const reversedCorpus = corpus.slice().reverse();

    const first = selectAuthorizedScopedShortlist({
      docs: corpus,
      authorizedScopes: [AUTHORIZED_SCOPE],
      topK: TOP_K,
      filterBeforeTopK: true,
    });
    const second = selectAuthorizedScopedShortlist({
      docs: reversedCorpus,
      authorizedScopes: [AUTHORIZED_SCOPE],
      topK: TOP_K,
      filterBeforeTopK: true,
    });

    assertResultShape(first);
    assertResultShape(second);
    expect(first.selectedIds).toEqual(expectedOracle);
    expect(second.selectedIds).toEqual(expectedOracle);
    expect(second.selectedIds).toEqual(first.selectedIds);
    expect(second.recallVsAuthorizedOracle).toBe(1.0);
    expect(second.unauthorizedLeakedCount).toBe(0);
    expect(first.recallVsAuthorizedOracle).toBe(1.0);
    expect(first.unauthorizedLeakedCount).toBe(0);
  });
});
