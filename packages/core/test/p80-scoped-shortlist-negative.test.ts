/**
 * Independent negative/failure controls for scoped shortlists.
 *
 * Imports only the frozen contract symbols from
 * "../src/p80-scoped-shortlist.ts".
 *
 * Fixture: the 10 highest-scoring documents in the corpus all live outside the
 * authorized grant, while the 10 authorized documents rank 11..20 globally.
 * This proves that placing every global top-10 hit outside the grant causes:
 *   1. filterBeforeTopK: false to starve (recallVsAuthorizedOracle === 0);
 *   2. filterBeforeTopK: true to recover all 10 authorized documents
 *      (recallVsAuthorizedOracle === 1.0, unauthorizedLeakedCount === 0).
 */

import { describe, expect, test } from "bun:test";

import {
  P80_SCOPED_SHORTLIST_SCHEMA,
  selectAuthorizedScopedShortlist,
  type ScopedShortlistDoc,
  type ScopedShortlistResult,
} from "../src/p80-scoped-shortlist.ts";

const AUTHORIZED_SCOPE = "scope-granted";
const UNAUTHORIZED_SCOPES = ["scope-secret", "scope-foreign"] as const;
const TOP_K = 10;
const AUTHORIZED_COUNT = 10;
const UNAUTHORIZED_COUNT = 10;
const TOTAL_DOCS = AUTHORIZED_COUNT + UNAUTHORIZED_COUNT;

const AUTHORIZED_DOCS: readonly ScopedShortlistDoc[] = Array.from(
  { length: AUTHORIZED_COUNT },
  (_, index) => ({
    id: `authorized-${index}`,
    scopeId: AUTHORIZED_SCOPE,
    score: 100 - index,
    relevant: true,
  }),
);

const UNAUTHORIZED_DOCS: readonly ScopedShortlistDoc[] = Array.from(
  { length: UNAUTHORIZED_COUNT },
  (_, index) => ({
    id: `unauthorized-${index}`,
    scopeId: UNAUTHORIZED_SCOPES[index % UNAUTHORIZED_SCOPES.length]!,
    score: 1000 - index,
    relevant: true,
  }),
);

// Authorized docs are listed first with lower scores so the selector must rank
// globally by score rather than trusting input order.
const DOCS: readonly ScopedShortlistDoc[] = [
  ...AUTHORIZED_DOCS,
  ...UNAUTHORIZED_DOCS,
];

const AUTHORIZED_IDS = new Set(AUTHORIZED_DOCS.map((doc) => doc.id));
const UNAUTHORIZED_IDS = new Set(UNAUTHORIZED_DOCS.map((doc) => doc.id));
const DOC_SCOPE_BY_ID = new Map(DOCS.map((doc) => [doc.id, doc.scopeId]));

function select(filterBeforeTopK: boolean): ScopedShortlistResult {
  return selectAuthorizedScopedShortlist({
    docs: DOCS,
    authorizedScopes: [AUTHORIZED_SCOPE],
    topK: TOP_K,
    filterBeforeTopK,
  });
}

function expectResultShape(result: ScopedShortlistResult): void {
  expect(result.schema).toBe(P80_SCOPED_SHORTLIST_SCHEMA);
  expect(result.schema).toBe("cortex/p80-scoped-shortlist@1");
  expect(Array.isArray(result.selectedIds)).toBe(true);
  expect(result.selectedIds.length).toBeLessThanOrEqual(TOP_K);
  expect(result.authorizedTotal).toBe(AUTHORIZED_COUNT);
  expect(Number.isFinite(result.selectivity)).toBe(true);
  expect(result.selectivity).toBeGreaterThan(0);
  expect(result.selectivity).toBeLessThanOrEqual(1);
  expect(typeof result.recallVsAuthorizedOracle).toBe("number");
  expect(Number.isFinite(result.recallVsAuthorizedOracle)).toBe(true);
  expect(result.recallVsAuthorizedOracle).toBeGreaterThanOrEqual(0);
  expect(result.recallVsAuthorizedOracle).toBeLessThanOrEqual(1);
  expect(Number.isInteger(result.unauthorizedLeakedCount)).toBe(true);
  expect(result.unauthorizedLeakedCount).toBeGreaterThanOrEqual(0);
}

describe("p80-scoped-shortlist independent negative controls", () => {
  test("fixture places every global top-10 hit outside the authorized grant", () => {
    const globalTopTen = [...DOCS]
      .sort((a, b) => b.score - a.score)
      .slice(0, TOP_K);
    expect(globalTopTen).toHaveLength(TOP_K);
    for (const doc of globalTopTen) {
      expect(UNAUTHORIZED_IDS.has(doc.id)).toBe(true);
      expect(AUTHORIZED_IDS.has(doc.id)).toBe(false);
      expect(doc.scopeId).not.toBe(AUTHORIZED_SCOPE);
    }
    expect(DOCS).toHaveLength(TOTAL_DOCS);
    expect(
      DOCS.filter((doc) => doc.scopeId === AUTHORIZED_SCOPE),
    ).toHaveLength(AUTHORIZED_COUNT);
  });

  test("filterBeforeTopK: false starves recall to 0 when global top-10 are unauthorized", () => {
    const result = select(false);

    expectResultShape(result);
    expect(result.recallVsAuthorizedOracle).toBe(0);
    for (const id of result.selectedIds) {
      expect(AUTHORIZED_IDS.has(id)).toBe(false);
      expect(DOC_SCOPE_BY_ID.get(id)).not.toBe(AUTHORIZED_SCOPE);
    }
    const leakedSelected = result.selectedIds.filter((id) =>
      UNAUTHORIZED_IDS.has(id),
    );
    expect(result.unauthorizedLeakedCount).toBeGreaterThanOrEqual(
      leakedSelected.length,
    );
    expect(leakedSelected.length === 0 || result.unauthorizedLeakedCount > 0).toBe(
      true,
    );
  });

  test("filterBeforeTopK: true recovers 100% of authorized oracle with zero leaks", () => {
    const result = select(true);

    expectResultShape(result);
    expect(result.recallVsAuthorizedOracle).toBe(1.0);
    expect(result.unauthorizedLeakedCount).toBe(0);
    expect(result.selectedIds).toHaveLength(AUTHORIZED_COUNT);
    expect([...new Set(result.selectedIds)].sort()).toEqual(
      [...AUTHORIZED_IDS].sort(),
    );
    for (const id of result.selectedIds) {
      expect(AUTHORIZED_IDS.has(id)).toBe(true);
      expect(DOC_SCOPE_BY_ID.get(id)).toBe(AUTHORIZED_SCOPE);
    }
  });

  test("filterBeforeTopK toggles between starvation and full recovery on same fixture", () => {
    const unfiltered = select(false);
    const filtered = select(true);

    expect(unfiltered.recallVsAuthorizedOracle).toBe(0);
    expect(filtered.recallVsAuthorizedOracle).toBe(1.0);
    expect(filtered.recallVsAuthorizedOracle).toBeGreaterThan(
      unfiltered.recallVsAuthorizedOracle,
    );
    expect(filtered.unauthorizedLeakedCount).toBe(0);
  });
});
