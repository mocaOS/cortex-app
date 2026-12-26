import { describe, expect, test } from "bun:test";

import {
  P80_SCOPED_SHORTLIST_SCHEMA,
  type ScopedShortlistDoc,
  selectAuthorizedScopedShortlist,
} from "../src/p80-scoped-shortlist.ts";

function makeDocs(): ScopedShortlistDoc[] {
  const docs: ScopedShortlistDoc[] = [];
  const scopes = ["s0", "s1", "s2", "s3", "s4"];
  for (let i = 0; i < 100; i += 1) {
    const scopeIndex = i % scopes.length;
    docs.push({
      id: `doc_${String(i).padStart(3, "0")}`,
      scopeId: scopes[scopeIndex] ?? "s0",
      score: 1000 - i,
      relevant: i % 10 === 0,
    });
  }
  return docs;
}

describe("p80 scoped shortlist", () => {
  test("exports schema constant and matches exact authorized oracle at five selectivities", () => {
    expect(P80_SCOPED_SHORTLIST_SCHEMA).toBe("cortex/p80-scoped-shortlist@1");
    const docs = makeDocs();
    const scopes = ["s0", "s1", "s2", "s3", "s4"];

    for (let grantSize = 1; grantSize <= 5; grantSize += 1) {
      const authorizedScopes = scopes.slice(0, grantSize);
      const result = selectAuthorizedScopedShortlist({
        docs,
        authorizedScopes,
        topK: 10,
      });

      const authSet = new Set(authorizedScopes);
      const oracle = docs
        .filter((doc) => authSet.has(doc.scopeId))
        .sort((a, b) => (b.score !== a.score ? b.score - a.score : a.id < b.id ? -1 : 1))
        .slice(0, 10)
        .map((doc) => doc.id);

      expect(result.schema).toBe(P80_SCOPED_SHORTLIST_SCHEMA);
      expect(result.selectedIds).toEqual(oracle);
      expect(result.authorizedTotal).toBe((docs.length / scopes.length) * grantSize);
      expect(result.selectivity).toBeCloseTo(grantSize / scopes.length, 12);
      expect(result.recallVsAuthorizedOracle).toBe(1);
      expect(result.unauthorizedLeakedCount).toBe(0);
    }
  });

  test("breaks score ties by ascending id", () => {
    const docs: ScopedShortlistDoc[] = [
      { id: "b", scopeId: "s1", score: 5 },
      { id: "a", scopeId: "s1", score: 5 },
      { id: "c", scopeId: "s1", score: 6 },
      { id: "z", scopeId: "s2", score: 9 },
    ];
    const result = selectAuthorizedScopedShortlist({
      docs,
      authorizedScopes: ["s1"],
      topK: 2,
    });
    expect(result.selectedIds).toEqual(["c", "a"]);
    expect(result.recallVsAuthorizedOracle).toBe(1);
    expect(result.unauthorizedLeakedCount).toBe(0);
  });

  test("filterBeforeTopK true recovers recall when all global top hits are unauthorized", () => {
    const docs: ScopedShortlistDoc[] = [
      { id: "u1", scopeId: "private-a", score: 100 },
      { id: "u2", scopeId: "private-b", score: 99 },
      { id: "u3", scopeId: "private-a", score: 98 },
      { id: "u4", scopeId: "private-b", score: 97 },
      { id: "u5", scopeId: "private-a", score: 96 },
      { id: "g1", scopeId: "granted", score: 10 },
      { id: "g2", scopeId: "granted", score: 9 },
    ];

    const before = selectAuthorizedScopedShortlist({
      docs,
      authorizedScopes: ["granted"],
      topK: 3,
      filterBeforeTopK: true,
    });
    expect(before.selectedIds).toEqual(["g1", "g2"]);
    expect(before.recallVsAuthorizedOracle).toBe(1);
    expect(before.unauthorizedLeakedCount).toBe(0);
    expect(before.authorizedTotal).toBe(2);
    expect(before.selectivity).toBeCloseTo(2 / 7, 12);

    const globalFirst = selectAuthorizedScopedShortlist({
      docs,
      authorizedScopes: ["granted"],
      topK: 3,
      filterBeforeTopK: false,
    });
    expect(globalFirst.selectedIds).toEqual([]);
    expect(globalFirst.recallVsAuthorizedOracle).toBe(0);
    expect(globalFirst.unauthorizedLeakedCount).toBe(0);
    expect(globalFirst.authorizedTotal).toBe(2);
    expect(globalFirst.selectivity).toBeCloseTo(2 / 7, 12);
  });

  test("global-first mode starves partially as unauthorized hits consume slots", () => {
    const docs: ScopedShortlistDoc[] = [
      { id: "u1", scopeId: "other", score: 50 },
      { id: "u2", scopeId: "other", score: 40 },
      { id: "g1", scopeId: "mine", score: 30 },
      { id: "g2", scopeId: "mine", score: 20 },
      { id: "g3", scopeId: "mine", score: 10 },
    ];
    const result = selectAuthorizedScopedShortlist({
      docs,
      authorizedScopes: ["mine"],
      topK: 3,
      filterBeforeTopK: false,
    });
    expect(result.selectedIds).toEqual(["g1"]);
    expect(result.recallVsAuthorizedOracle).toBeCloseTo(1 / 3, 12);
    expect(result.unauthorizedLeakedCount).toBe(0);
  });

  test("handles empty docs and zero authorized scope cleanly", () => {
    const empty = selectAuthorizedScopedShortlist({
      docs: [],
      authorizedScopes: ["s0"],
      topK: 5,
    });
    expect(empty.selectedIds).toEqual([]);
    expect(empty.authorizedTotal).toBe(0);
    expect(empty.selectivity).toBe(0);
    expect(empty.recallVsAuthorizedOracle).toBe(1);
    expect(empty.unauthorizedLeakedCount).toBe(0);

    const noneAuthorized = selectAuthorizedScopedShortlist({
      docs: [{ id: "a", scopeId: "x", score: 1 }],
      authorizedScopes: [],
      topK: 5,
    });
    expect(noneAuthorized.selectedIds).toEqual([]);
    expect(noneAuthorized.authorizedTotal).toBe(0);
    expect(noneAuthorized.selectivity).toBe(0);
    expect(noneAuthorized.recallVsAuthorizedOracle).toBe(1);
    expect(noneAuthorized.unauthorizedLeakedCount).toBe(0);

    const negativeK = selectAuthorizedScopedShortlist({
      docs: [{ id: "a", scopeId: "s", score: 1 }],
      authorizedScopes: ["s"],
      topK: -2,
    });
    expect(negativeK.selectedIds).toEqual([]);
    expect(negativeK.recallVsAuthorizedOracle).toBe(1);
  });
});
