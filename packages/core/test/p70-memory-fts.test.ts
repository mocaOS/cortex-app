/**
 * P70 memory FTS — direct positive and adversarial unit coverage.
 *
 * Pins every exported symbol of `src/p70-memory-fts.ts`:
 *  - `MemoryFtsIndex` tokenisation (case/diacritics/punctuation/Porter),
 *    postings build, exact BM25 scoring (`k1=1.2`, `b=0.75`, idf clamp),
 *    OR/AND merge, phrase/prefix leaves, parentheses, strict+broad max merge;
 *  - deterministic score-desc/id-asc ranking and bound compliance for every
 *    `limit` including the heap path, reversed insertion order and strict cap;
 *  - per-scope isolation plus composition with evidence visibility filtering;
 *  - empty/punctuated/non-matching queries and malformed-expression `null`
 *    fallback (so callers can fall back to SQLite FTS5);
 *  - `docFreq` validation/stemming/cap semantics;
 *  - `buildMemoryFtsIndex` row reads, empty/missing/error handling and rebuild
 *    after document insert/update/delete.
 */

import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";

import {
  MemoryFtsIndex,
  buildMemoryFtsIndex,
  buildScopedMemoryFtsIndex,
  buildScopedMemoryFtsIndexChunked,
  type MemoryFtsHit,
  type MemoryFtsTable,
} from "../src/p70-memory-fts.ts";
import { queryBoundedFtsShortlist } from "../src/p70-scale-fastpath.ts";
import { WriteGateway } from "../src/gateway.ts";
import { openDatabase, type DatabaseHandle } from "../src/sqlite.ts";

const FTS_K1 = 1.2;
const FTS_B = 0.75;
const NOW = 1_800_000_000_000;

function expectedBm25(options: {
  tf: number;
  dl: number;
  avgdl: number;
  docs: number;
  df: number;
}): number {
  const idf = Math.max(
    1e-6,
    Math.log((options.docs - options.df + 0.5) / (options.df + 0.5)),
  );
  const norm = 1 - FTS_B + (FTS_B * options.dl) / Math.max(1, options.avgdl);
  return (
    (idf * (options.tf * (FTS_K1 + 1))) /
    (options.tf + FTS_K1 * norm)
  );
}

function idsOf(hits: readonly MemoryFtsHit[] | null | undefined): string[] {
  return (hits ?? []).map((hit) => hit.id);
}

function byId(
  hits: readonly MemoryFtsHit[] | null | undefined,
): Map<string, MemoryFtsHit> {
  return new Map((hits ?? []).map((hit) => [hit.id, hit]));
}

function sha256Text(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

// ---------------------------------------------------------------------------
// 1. Tokenisation, postings and basic query grammar
// ---------------------------------------------------------------------------

describe("MemoryFtsIndex tokenisation and postings", () => {
  test("lowercases, strips diacritics, splits punctuation and Porter-stems", () => {
    const index = new MemoryFtsIndex("evidence_fts", [
      { id: "ev:1", scope_id: "scope:s", content: "Café, RUNNING! Alpha-Beta 123" },
      { id: "ev:2", scope_id: "scope:s", content: "cafe runs alpha beta" },
      { id: "ev:3", scope_id: "scope:s", content: "   !!! --- ..." },
      { id: "ev:4", scope_id: "scope:other", content: "café alpha" },
    ]);
    expect(index.table).toBe("evidence_fts");
    expect(index.size).toBe(4);

    // Scoped document frequencies: distinct docs, stemmed and folded.
    expect(index.docFreq("scope:s", "alpha")).toBe(2);
    expect(index.docFreq("scope:s", "beta")).toBe(2);
    expect(index.docFreq("scope:s", "cafe")).toBe(2);
    expect(index.docFreq("scope:s", "CAFÉ")).toBe(2);
    expect(index.docFreq("scope:s", "running")).toBe(2);
    expect(index.docFreq("scope:s", "runs")).toBe(2);
    expect(index.docFreq("scope:s", "run")).toBe(2);
    expect(index.docFreq("scope:s", "123")).toBe(1);
    expect(index.docFreq("scope:other", "alpha")).toBe(1);
    expect(index.docFreq("scope:other", "beta")).toBe(0);
    expect(index.docFreq("scope:missing", "alpha")).toBe(0);
    expect(index.docFreq("scope:s", "zebra")).toBe(0);

    const cafe = index.query("scope:s", "cafe", undefined, 10);
    expect(idsOf(cafe).sort()).toEqual(["ev:1", "ev:2"]);
    expect(byId(cafe).get("ev:1")?.content).toBe("Café, RUNNING! Alpha-Beta 123");
    expect(Object.keys(byId(cafe).get("ev:1") ?? {}).sort()).toEqual([
      "content",
      "id",
      "score",
    ]);
    expect(byId(cafe).get("ev:1")?.score).toBeGreaterThan(0);

    // Case/diacritic + Porter folding applies to queries as well.
    expect(idsOf(index.query("scope:s", "CAFÉ", undefined, 10)).sort()).toEqual([
      "ev:1",
      "ev:2",
    ]);
    expect(idsOf(index.query("scope:s", "running", undefined, 10)).sort()).toEqual([
      "ev:1",
      "ev:2",
    ]);
    expect(idsOf(index.query("scope:s", "123", undefined, 10))).toEqual(["ev:1"]);

    // Quoted phrases require adjacent tokens and respect tokenisation order.
    expect(idsOf(index.query("scope:s", '"cafe run"', undefined, 10)).sort()).toEqual([
      "ev:1",
      "ev:2",
    ]);
    expect(idsOf(index.query("scope:s", '"cafe run alpha"', undefined, 10)).sort()).toEqual([
      "ev:1",
      "ev:2",
    ]);
    // `cafe` and `alpha` are separated by `run` in both s docs; `ev:4` is
    // adjacent but in another scope.
    expect(index.query("scope:s", '"cafe alpha"', undefined, 10)).toEqual([]);

    // Punctuation inside a bare token becomes a phrase leaf.
    expect(idsOf(index.query("scope:s", "alpha-beta", undefined, 10)).sort()).toEqual([
      "ev:1",
      "ev:2",
    ]);
    // Prefix queries match stems starting with the stemmed query token.
    expect(idsOf(index.query("scope:s", "caf*", undefined, 10)).sort()).toEqual([
      "ev:1",
      "ev:2",
    ]);
    expect(idsOf(index.query("scope:s", "run*", undefined, 10)).sort()).toEqual([
      "ev:1",
      "ev:2",
    ]);

    // Punctuation-only content still counts as a document but has no postings.
    expect(idsOf(index.query("scope:s", "alpha", undefined, 10))).not.toContain("ev:3");
  });

  test("empty, punctuated and non-matching queries behave distinctly", () => {
    const index = new MemoryFtsIndex("evidence_fts", [
      { id: "a1", scope_id: "s", content: "alpha beta gamma" },
      { id: "a2", scope_id: "s", content: "alpha beta" },
    ]);
    expect(index.query("s", "", undefined, 10)).toEqual([]);
    expect(index.query("s", "   \t\n", undefined, 10)).toEqual([]);
    expect(index.query("s", "nomatch", undefined, 10)).toEqual([]);
    expect(index.query("s", "alpha nomatch", undefined, 10)).toEqual([]);
    expect(index.query("s", "alpha", "   ", 10)).toEqual([
      expect.objectContaining({ id: "a2" }),
      expect.objectContaining({ id: "a1" }),
    ]);

    // Punctuated-but-queryable phrases strip separators during tokenisation.
    expect(idsOf(index.query("s", '"alpha, beta!"', undefined, 10))).toEqual(["a2", "a1"]);
    expect(idsOf(index.query("s", '"alpha ""beta"""', undefined, 10))).toEqual(["a2", "a1"]);
    expect(idsOf(index.query("s", "alpha,beta!", undefined, 10))).toEqual(["a2", "a1"]);

    // Punctuation-only expressions are outside the grammar -> null fallback.
    expect(index.query("s", "!!!", undefined, 10)).toBeNull();
    expect(index.query("s", '"!!!"', undefined, 10)).toBeNull();
    expect(index.query("s", "--- ...", undefined, 10)).toBeNull();

    // Malformed expressions, dangling operators and NOT all return null.
    const malformed = [
      '"alpha',
      "(alpha",
      "alpha)",
      "alpha AND",
      "alpha OR",
      "alpha NOT beta",
      "()",
      "alpha* *",
      "*",
      '"alpha beta"*',
      "alpha AND (beta",
    ];
    for (const expression of malformed) {
      expect(index.query("s", expression, undefined, 10)).toBeNull();
    }
    // A malformed strict or broad leg poisons the merged query.
    expect(index.query("s", "alpha", '"broken', 10)).toBeNull();
    expect(index.query("s", "(broken", "alpha", 10)).toBeNull();
    expect(index.query("s", "", '"broken', 10)).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// 2. Exact BM25, OR/AND merge, phrase/prefix scoring
// ---------------------------------------------------------------------------

describe("MemoryFtsIndex BM25 and boolean scoring", () => {
  const rows = [
    { id: "d1", scope_id: "s", content: "alpha alpha beta" },
    { id: "d2", scope_id: "s", content: "alpha beta beta" },
    { id: "d3", scope_id: "s", content: "alpha gamma" },
    { id: "d4", scope_id: "s", content: "beta gamma delta" },
    { id: "d5", scope_id: "s", content: "delta epsilon zeta" },
    { id: "d6", scope_id: "s", content: "epsilon theta iota" },
    { id: "d7", scope_id: "s", content: "theta kappa lambda" },
    { id: "d8", scope_id: "other", content: "omega psi phi chi" },
  ];
  // N = 8 docs, 24 tokens -> avgdl = 3.
  const index = new MemoryFtsIndex("evidence_fts", rows);
  const alpha = byId(index.query("s", "alpha", undefined, 10));
  const beta = byId(index.query("s", "beta", undefined, 10));
  const gamma = byId(index.query("s", "gamma", undefined, 10));
  const delta = byId(index.query("s", "delta", undefined, 10));

  test("scores single-term hits with the exact BM25 weights", () => {
    const alphaHits = index.query("s", "alpha", undefined, 10);
    expect(idsOf(alphaHits)).toEqual(["d1", "d3", "d2"]);
    expect(alphaHits?.length).toBe(3);
    // df(alpha) = 3 across d1/d2/d3 (d8 is another scope but counted in N/df).
    const d1Expected = expectedBm25({ tf: 2, dl: 3, avgdl: 3, docs: 8, df: 3 });
    const d2Expected = expectedBm25({ tf: 1, dl: 3, avgdl: 3, docs: 8, df: 3 });
    const d3Expected = expectedBm25({ tf: 1, dl: 2, avgdl: 3, docs: 8, df: 3 });
    expect(alpha.get("d1")?.score).toBeCloseTo(d1Expected, 12);
    expect(alpha.get("d2")?.score).toBeCloseTo(d2Expected, 12);
    expect(alpha.get("d3")?.score).toBeCloseTo(d3Expected, 12);
    expect(d1Expected).toBeGreaterThan(d3Expected);
    expect(d3Expected).toBeGreaterThan(d2Expected);

    // Longer documents are penalised relative to shorter ones.
    const deltaHits = index.query("s", "delta", undefined, 10);
    expect(idsOf(deltaHits)).toEqual(["d4", "d5"]);
    expect(deltaHits?.[0]?.score).toBeCloseTo(deltaHits?.[1]?.score ?? 0, 12);

    // Every-doc term: idf clamps to 1e-6 (never non-positive).
    const clamped = new MemoryFtsIndex("evidence_fts", [
      { id: "b", scope_id: "s", content: "common" },
      { id: "a", scope_id: "s", content: "common" },
    ]);
    const clampedHits = clamped.query("s", "common", undefined, 10);
    expect(idsOf(clampedHits)).toEqual(["a", "b"]);
    expect(clampedHits?.[0]?.score).toBeCloseTo(1e-6, 12);
    expect(clampedHits?.[1]?.score).toBeCloseTo(1e-6, 12);
  });

  test("OR merges leaves and sums scores for docs matching multiple leaves", () => {
    const orHits = byId(index.query("s", "alpha OR beta", undefined, 10));
    expect([...orHits.keys()].sort()).toEqual(["d1", "d2", "d3", "d4"]);
    expect(orHits.get("d1")?.score).toBeCloseTo(
      (alpha.get("d1")?.score ?? 0) + (beta.get("d1")?.score ?? 0),
      12,
    );
    expect(orHits.get("d2")?.score).toBeCloseTo(
      (alpha.get("d2")?.score ?? 0) + (beta.get("d2")?.score ?? 0),
      12,
    );
    expect(orHits.get("d3")?.score).toBeCloseTo(alpha.get("d3")?.score ?? 0, 12);
    expect(orHits.get("d4")?.score).toBeCloseTo(beta.get("d4")?.score ?? 0, 12);

    const flat = byId(index.query("s", "alpha OR beta OR gamma", undefined, 10));
    expect([...flat.keys()].sort()).toEqual(["d1", "d2", "d3", "d4"]);
    expect(flat.get("d3")?.score).toBeCloseTo(
      (alpha.get("d3")?.score ?? 0) + (gamma.get("d3")?.score ?? 0),
      12,
    );
  });

  test("AND filters intersections, sums scores and honours parentheses", () => {
    const andHits = byId(index.query("s", "alpha AND beta", undefined, 10));
    expect([...andHits.keys()].sort()).toEqual(["d1", "d2"]);
    expect(andHits.get("d1")?.score).toBeCloseTo(
      (alpha.get("d1")?.score ?? 0) + (beta.get("d1")?.score ?? 0),
      12,
    );
    expect(andHits.get("d2")?.score).toBeCloseTo(
      (alpha.get("d2")?.score ?? 0) + (beta.get("d2")?.score ?? 0),
      12,
    );

    // Implicit AND between adjacent terms equals the explicit operator.
    expect(index.query("s", "alpha beta", undefined, 10)).toEqual(
      index.query("s", "alpha AND beta", undefined, 10),
    );
    // Disjoint terms short-circuit to empty.
    expect(index.query("s", "alpha AND zeta", undefined, 10)).toEqual([]);

    const grouped = byId(index.query("s", "alpha AND (beta OR gamma)", undefined, 10));
    expect([...grouped.keys()].sort()).toEqual(["d1", "d2", "d3"]);
    expect(grouped.get("d1")?.score).toBeCloseTo(
      (alpha.get("d1")?.score ?? 0) + (beta.get("d1")?.score ?? 0),
      12,
    );
    expect(grouped.get("d3")?.score).toBeCloseTo(
      (alpha.get("d3")?.score ?? 0) + (gamma.get("d3")?.score ?? 0),
      12,
    );

    const groupedOrAnd = byId(index.query("s", "(alpha OR delta) AND gamma", undefined, 10));
    expect([...groupedOrAnd.keys()].sort()).toEqual(["d3", "d4"]);
    expect(groupedOrAnd.get("d4")?.score).toBeCloseTo(
      (delta.get("d4")?.score ?? 0) + (gamma.get("d4")?.score ?? 0),
      12,
    );
  });

  test("phrase leaves require adjacency and score with phrase tf/df", () => {
    const phraseIndex = new MemoryFtsIndex("evidence_fts", [
      { id: "p1", scope_id: "s", content: "quick brown fox quick brown" },
      { id: "p2", scope_id: "s", content: "quick red brown" },
      { id: "p3", scope_id: "s", content: "quick brown" },
      { id: "p4", scope_id: "other", content: "quick brown" },
      { id: "p5", scope_id: "s", content: "alpha beta gamma delta" },
      { id: "p6", scope_id: "s", content: "epsilon zeta eta theta" },
      { id: "p7", scope_id: "s", content: "iota kappa lambda mu" },
      { id: "p8", scope_id: "other", content: "nu xi omicron pi" },
    ]);
    // N = 8, total tokens = 28 -> avgdl = 3.5; phrase df = 3 (p1, p3, p4).
    const hits = phraseIndex.query("s", '"quick brown"', undefined, 10);
    expect(idsOf(hits)).toEqual(["p1", "p3"]);
    expect(hits?.[0]?.content).toBe("quick brown fox quick brown");
    expect(hits?.[0]?.score).toBeCloseTo(
      expectedBm25({ tf: 2, dl: 5, avgdl: 3.5, docs: 8, df: 3 }),
      12,
    );
    expect(hits?.[1]?.score).toBeCloseTo(
      expectedBm25({ tf: 1, dl: 2, avgdl: 3.5, docs: 8, df: 3 }),
      12,
    );
    expect(hits?.[0]?.score ?? 0).toBeGreaterThan(hits?.[1]?.score ?? 0);

    // Implicit AND matches non-adjacent p2; phrase does not.
    const andHits = phraseIndex.query("s", "quick brown", undefined, 10);
    expect(idsOf(andHits).sort()).toEqual(["p1", "p2", "p3"]);
    expect(idsOf(andHits)).not.toContain("p4");

    // Bare punctuation phrase and quote escaping agree with the quoted phrase.
    expect(phraseIndex.query("s", "quick-brown", undefined, 10)).toEqual(hits ?? []);
    expect(phraseIndex.query("s", '"QUICK BROWN"', undefined, 10)).toEqual(hits ?? []);

    // Phrase present only in another scope / absent phrase -> [].
    expect(phraseIndex.query("s", '"nu xi"', undefined, 10)).toEqual([]);
    expect(phraseIndex.query("s", '"quick zebra"', undefined, 10)).toEqual([]);
    expect(phraseIndex.query("s", '"zebra brown"', undefined, 10)).toEqual([]);
    // Repeated calls hit the phrase cache with identical output.
    expect(phraseIndex.query("s", '"quick brown"', undefined, 10)).toEqual(hits);
  });

  test("prefix leaves sum contributions across every matched stem", () => {
    const prefixIndex = new MemoryFtsIndex("evidence_fts", [
      { id: "q1", scope_id: "s", content: "alpha alphabet alpine" },
      { id: "q2", scope_id: "s", content: "alpha beta" },
      { id: "q3", scope_id: "s", content: "alphabet" },
      { id: "q4", scope_id: "other", content: "alpha" },
      { id: "q5", scope_id: "s", content: "delta epsilon zeta" },
      { id: "q6", scope_id: "s", content: "eta theta iota" },
      { id: "q7", scope_id: "s", content: "kappa lambda mu" },
      { id: "q8", scope_id: "other", content: "nu xi omicron" },
    ]);
    const alpha = byId(prefixIndex.query("s", "alpha", undefined, 10));
    const alphabet = byId(prefixIndex.query("s", "alphabet", undefined, 10));
    const alpine = byId(prefixIndex.query("s", "alpine", undefined, 10));
    const prefix = byId(prefixIndex.query("s", "alp*", undefined, 10));
    expect([...prefix.keys()].sort()).toEqual(["q1", "q2", "q3"]);
    expect(prefix.get("q1")?.score).toBeCloseTo(
      (alpha.get("q1")?.score ?? 0) +
        (alphabet.get("q1")?.score ?? 0) +
        (alpine.get("q1")?.score ?? 0),
      12,
    );
    expect(prefix.get("q2")?.score).toBeCloseTo(alpha.get("q2")?.score ?? 0, 12);
    expect(prefix.get("q3")?.score).toBeCloseTo(alphabet.get("q3")?.score ?? 0, 12);

    // Case-folded prefix identical; prefix anchored at token start, not infix.
    expect(prefixIndex.query("s", "ALP*", undefined, 10)).toEqual(
      prefixIndex.query("s", "alp*", undefined, 10),
    );
    expect(prefixIndex.query("s", "lpha*", undefined, 10)).toEqual([]);
    expect(prefixIndex.query("s", "zzz*", undefined, 10)).toEqual([]);

    // Quoted single-token prefix is allowed and narrower than `alp*`.
    const quotedPrefix = byId(prefixIndex.query("s", '"alpha"*', undefined, 10));
    expect([...quotedPrefix.keys()].sort()).toEqual(["q1", "q2", "q3"]);
    expect(quotedPrefix.get("q1")?.score).toBeCloseTo(
      (alpha.get("q1")?.score ?? 0) + (alphabet.get("q1")?.score ?? 0),
      12,
    );
  });

  test("strict+broad merge dedupes by id and keeps the maximum score", () => {
    const grammarIndex = new MemoryFtsIndex("evidence_fts", [
      { id: "a1", scope_id: "s", content: "alpha beta gamma" },
      { id: "a2", scope_id: "s", content: "alpha beta" },
      { id: "a3", scope_id: "s", content: "alpha delta" },
      { id: "a4", scope_id: "s", content: "beta gamma" },
      { id: "a5", scope_id: "other", content: "alpha beta" },
      { id: "a6", scope_id: "other", content: "gamma" },
    ]);
    const alpha = byId(grammarIndex.query("s", "alpha", undefined, 10));
    const beta = byId(grammarIndex.query("s", "beta", undefined, 10));

    const merged = grammarIndex.query("s", "alpha", "alpha AND beta", 10);
    expect(idsOf(merged)).toEqual(["a2", "a1", "a3"]);
    expect(new Set(idsOf(merged)).size).toBe(3);
    const mergedMap = byId(merged);
    // Strict score (alpha+beta) beats the broad alpha score on a1/a2.
    expect(mergedMap.get("a1")?.score).toBeCloseTo(
      (alpha.get("a1")?.score ?? 0) + (beta.get("a1")?.score ?? 0),
      12,
    );
    expect(mergedMap.get("a2")?.score).toBeCloseTo(
      (alpha.get("a2")?.score ?? 0) + (beta.get("a2")?.score ?? 0),
      12,
    );
    expect(mergedMap.get("a3")?.score).toBeCloseTo(alpha.get("a3")?.score ?? 0, 12);

    // Broad OR beats strict alpha-only when the doc matches both broad terms.
    const broadWins = grammarIndex.query("s", "alpha OR beta", "alpha", 10);
    expect(byId(broadWins).get("a1")?.score).toBeCloseTo(
      (alpha.get("a1")?.score ?? 0) + (beta.get("a1")?.score ?? 0),
      12,
    );
    expect(byId(broadWins).get("a4")?.score).toBeCloseTo(beta.get("a4")?.score ?? 0, 12);

    // Strict-only works when broad expression is empty/whitespace.
    expect(grammarIndex.query("s", "", "alpha AND beta", 10)).toEqual(
      grammarIndex.query("s", "alpha AND beta", undefined, 10),
    );
    // Exact dedupe parity with broad alone when both legs score identically.
    expect(grammarIndex.query("s", "alpha OR beta", "alpha AND beta", 10)).toEqual(
      grammarIndex.query("s", "alpha OR beta", undefined, 10),
    );
  });
});

// ---------------------------------------------------------------------------
// 3. Deterministic tie-breaking, scope isolation, bounds
// ---------------------------------------------------------------------------

describe("MemoryFtsIndex ranking and bounds", () => {
  test("ties sort by id ascending and reversed insertion order yields identical rank", () => {
    const ids = Array.from({ length: 12 }, (_, index) => `tie:${String(index).padStart(2, "0")}`);
    const forwardRows = ids.map((id) => ({ id, scope_id: "s", content: "alpha beta" }));
    const forward = new MemoryFtsIndex("evidence_fts", forwardRows);
    const reversed = new MemoryFtsIndex("evidence_fts", [...forwardRows].reverse());

    for (const limit of [1, 3, 5, 12, 50]) {
      const forwardHits = forward.query("s", "alpha", undefined, limit);
      const reversedHits = reversed.query("s", "alpha", undefined, limit);
      expect(reversedHits).toEqual(forwardHits);
      expect(forwardHits?.length).toBe(Math.min(limit, ids.length));
      expect(idsOf(forwardHits)).toEqual(ids.slice(0, Math.min(limit, ids.length)));
      expect(new Set((forwardHits ?? []).map((hit) => hit.score)).size).toBe(1);
    }
    expect(forward.query("s", "alpha", undefined, 0)).toEqual([]);
    expect(forward.query("s", "alpha", undefined, -2)).toEqual([]);
  });

  test("score-desc then id-asc applies across distinct and tied score groups", () => {
    const rows = [
      { id: "hi:c", scope_id: "s", content: "rare rare" },
      { id: "lo:c", scope_id: "s", content: "rare filler filler filler" },
      { id: "hi:a", scope_id: "s", content: "rare rare" },
      { id: "lo:a", scope_id: "s", content: "rare filler filler filler" },
      { id: "hi:b", scope_id: "s", content: "rare rare" },
      { id: "lo:b", scope_id: "s", content: "rare filler filler filler" },
    ];
    const expected = ["hi:a", "hi:b", "hi:c", "lo:a", "lo:b", "lo:c"];
    for (const orderedRows of [rows, [...rows].reverse()]) {
      const index = new MemoryFtsIndex("evidence_fts", orderedRows);
      const all = index.query("s", "rare", undefined, 20);
      expect(idsOf(all)).toEqual(expected);
      expect(all?.[0]?.score ?? 0).toBeGreaterThan(all?.[3]?.score ?? 0);
      for (const limit of [1, 2, 4, 5]) {
        const bounded = index.query("s", "rare", undefined, limit);
        expect(idsOf(bounded)).toEqual(expected.slice(0, limit));
        expect(bounded?.length).toBe(limit);
      }
    }
  });

  test("limit is an exact bound everywhere including the strict 60 cap", () => {
    const index = new MemoryFtsIndex("evidence_fts", [
      { id: "m1", scope_id: "s", content: "alpha alpha alpha" },
      { id: "m2", scope_id: "s", content: "alpha alpha" },
      { id: "m3", scope_id: "s", content: "alpha" },
      { id: "m4", scope_id: "s", content: "alpha beta" },
      { id: "m5", scope_id: "s", content: "alpha gamma" },
    ]);
    const full = index.query("s", "alpha", undefined, 20);
    expect(full?.length).toBe(5);
    for (const limit of [1, 2, 3, 4, 5]) {
      const bounded = index.query("s", "alpha", undefined, limit);
      expect(bounded?.length).toBe(limit);
      expect(bounded).toEqual((full ?? []).slice(0, limit));
    }
    expect(index.query("s", "alpha", undefined, 0)).toEqual([]);

    // The strict leg is capped at min(60, limit) even when its own score is
    // the only score in the merged result and the heap path is exercised.
    const bulkRows = Array.from({ length: 75 }, (_, index) => ({
      id: `bulk:${String(index).padStart(3, "0")}`,
      scope_id: "s",
      content: "bulk",
    }));
    for (const orderedRows of [bulkRows, [...bulkRows].reverse()]) {
      const bulk = new MemoryFtsIndex("evidence_fts", orderedRows);
      const strictOnly = bulk.query("s", "", "bulk", 100);
      expect(idsOf(strictOnly)).toEqual(
        bulkRows.slice(0, 60).map((row) => row.id),
      );
      expect(idsOf(bulk.query("s", "", "bulk", 3))).toEqual([
        "bulk:000",
        "bulk:001",
        "bulk:002",
      ]);
      expect(bulk.query("s", "", "bulk", 0)).toEqual([]);
    }
  });

  test("scope isolation filters term, phrase and prefix leaves", () => {
    const index = new MemoryFtsIndex("evidence_fts", [
      { id: "s:1", scope_id: "s1", content: "alpha beta" },
      { id: "s:2", scope_id: "s1", content: "alphabet alpha" },
      { id: "t:1", scope_id: "s2", content: "alpha beta" },
      { id: "t:2", scope_id: "s2", content: "alpha gamma" },
    ]);
    expect(idsOf(index.query("s1", "alpha", undefined, 10)).sort()).toEqual(["s:1", "s:2"]);
    expect(idsOf(index.query("s2", "alpha", undefined, 10)).sort()).toEqual(["t:1", "t:2"]);
    expect(idsOf(index.query("s1", '"alpha beta"', undefined, 10))).toEqual(["s:1"]);
    expect(idsOf(index.query("s2", '"alpha beta"', undefined, 10))).toEqual(["t:1"]);
    expect(idsOf(index.query("s1", "alph*", undefined, 10)).sort()).toEqual(["s:1", "s:2"]);
    expect(idsOf(index.query("s2", "alph*", undefined, 10)).sort()).toEqual(["t:1", "t:2"]);
    expect(index.query("s3", "alpha", undefined, 10)).toEqual([]);
    expect(index.query("s3", '"alpha beta"', undefined, 10)).toEqual([]);
    expect(index.query("s3", "alph*", undefined, 10)).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// 4. docFreq semantics and adversarial tokens
// ---------------------------------------------------------------------------

describe("MemoryFtsIndex docFreq", () => {
  test("counts distinct scoped docs, validates tokens, folds stems and clamps cap", () => {
    const index = new MemoryFtsIndex("evidence_fts", [
      { id: "a", scope_id: "s", content: "alpha alpha beta café 123" },
      { id: "b", scope_id: "s", content: "Alpha running" },
      { id: "c", scope_id: "s", content: "beta" },
      { id: "d", scope_id: "t", content: "alpha alpha alpha" },
      { id: "e", scope_id: "s", content: "" },
    ]);
    expect(index.size).toBe(5);
    // Repeated occurrences count once per document.
    expect(index.docFreq("s", "alpha")).toBe(2);
    expect(index.docFreq("t", "alpha")).toBe(1);
    expect(index.docFreq("s", "beta")).toBe(2);
    expect(index.docFreq("s", "123")).toBe(1);
    // Uppercase, diacritics and Porter stemming normalise like content.
    expect(index.docFreq("s", "ALPHA")).toBe(2);
    expect(index.docFreq("s", "cafe")).toBe(1);
    expect(index.docFreq("s", "café")).toBe(1);
    expect(index.docFreq("s", "CAFÉ")).toBe(1);
    expect(index.docFreq("s", "runs")).toBe(1);
    expect(index.docFreq("s", "run")).toBe(1);
    expect(index.docFreq("missing", "alpha")).toBe(0);
    expect(index.docFreq("s", "absent")).toBe(0);

    // Tokens outside the single-term grammar return undefined (phrase fallback).
    expect(index.docFreq("s", "a")).toBeUndefined();
    expect(index.docFreq("s", "")).toBeUndefined();
    expect(index.docFreq("s", "alpha!")).toBeUndefined();
    expect(index.docFreq("s", "alpha-beta")).toBeUndefined();
    expect(index.docFreq("s", "alpha_beta")).toBeUndefined();
    expect(index.docFreq("s", '"alpha"')).toBeUndefined();
    expect(index.docFreq("s", null as unknown as string)).toBeUndefined();
    expect(index.docFreq("s", undefined as unknown as string)).toBeUndefined();

    // Capping never mutates the posting list.
    expect(index.docFreq("s", "alpha", 1)).toBe(1);
    expect(index.docFreq("s", "alpha", 0)).toBe(0);
    expect(index.docFreq("s", "alpha")).toBe(2);
  });

  test("empty index and coerced row shapes are safe", () => {
    const empty = new MemoryFtsIndex("belief_fts", []);
    expect(empty.table).toBe("belief_fts");
    expect(empty.size).toBe(0);
    expect(empty.docFreq("s", "alpha")).toBe(0);
    expect(empty.query("s", "alpha", undefined, 10)).toEqual([]);
    expect(empty.query("s", "", undefined, 10)).toEqual([]);
    expect(empty.query("s", '"broken', undefined, 10)).toBeNull();

    const coerced = new MemoryFtsIndex("evidence_fts", [
      {
        id: 99 as unknown as string,
        scope_id: 5 as unknown as string,
        content: null as unknown as string,
      },
      {
        id: "ok",
        scope_id: "5",
        content: "zeta omega",
      },
    ]);
    expect(coerced.size).toBe(2);
    expect(idsOf(coerced.query("5", "zeta", undefined, 10))).toEqual(["ok"]);
    expect(coerced.docFreq("5", "zeta")).toBe(1);
    expect(coerced.query("5", "omega", undefined, 10)?.[0]?.content).toBe("zeta omega");
  });
});

// ---------------------------------------------------------------------------
// 5. SQLite FTS5 score/rank parity
// ---------------------------------------------------------------------------

describe("MemoryFtsIndex SQLite FTS5 parity", () => {
  test("matches FTS5 ids, order and BM25 scores for terms, phrases, prefixes and merges", () => {
    const db = openDatabase(":memory:");
    try {
      db.exec(
        `CREATE VIRTUAL TABLE evidence_fts USING fts5(
           id UNINDEXED,
           scope_id UNINDEXED,
           content,
           tokenize = 'porter unicode61 remove_diacritics 2'
         )`,
      );
      const insert = db.prepare(
        "INSERT INTO evidence_fts (id, scope_id, content) VALUES (?, ?, ?)",
      );
      const rows = [
        { id: "e1", scope_id: "s", content: "alpha beta café running common" },
        { id: "e2", scope_id: "s", content: "alpha gamma common" },
        { id: "e3", scope_id: "s", content: "alpha beta gamma" },
        { id: "e4", scope_id: "other", content: "alpha beta café" },
      ];
      for (const row of rows) insert.run(row.id, row.scope_id, row.content);
      const index = buildMemoryFtsIndex(db, "evidence_fts");
      expect(index).toBeDefined();

      const expressions = [
        "alpha",
        "beta",
        "café",
        "CAFÉ",
        "run*",
        "caf*",
        '"alpha beta"',
        "alpha OR beta",
        "alpha AND beta",
        "alpha beta",
        "(alpha OR gamma) AND beta",
      ];
      for (const expression of expressions) {
        const memoryHits = index?.query("s", expression, undefined, 10);
        const sqliteHits = queryBoundedFtsShortlist(db, {
          table: "evidence_fts",
          scopeId: "s",
          expression,
          limit: 10,
          filterVisibility: false,
          useMemo: false,
        });
        expect(memoryHits).not.toBeNull();
        expect(idsOf(memoryHits)).toEqual(sqliteHits.map((hit) => hit.id));
        expect(memoryHits?.length).toBe(sqliteHits.length);
        for (let position = 0; position < sqliteHits.length; position += 1) {
          expect(memoryHits?.[position]?.score).toBeCloseTo(sqliteHits[position]?.score ?? 0, 10);
          expect(memoryHits?.[position]?.content).toBe(sqliteHits[position]?.content);
        }
      }

      const strictPairs: Array<[string, string]> = [
        ["alpha OR beta", "alpha AND beta"],
        ["alpha", "alpha AND beta"],
        ["alpha OR beta", "alpha"],
      ];
      for (const [expression, strictExpression] of strictPairs) {
        const memoryHits = index?.query("s", expression, strictExpression, 10);
        const sqliteHits = queryBoundedFtsShortlist(db, {
          table: "evidence_fts",
          scopeId: "s",
          expression,
          strictExpression,
          limit: 10,
          filterVisibility: false,
          useMemo: false,
        });
        expect(idsOf(memoryHits)).toEqual(sqliteHits.map((hit) => hit.id));
        for (let position = 0; position < sqliteHits.length; position += 1) {
          expect(memoryHits?.[position]?.score).toBeCloseTo(sqliteHits[position]?.score ?? 0, 10);
        }
      }
    } finally {
      db.close();
    }
  });
});

// ---------------------------------------------------------------------------
// 6. buildMemoryFtsIndex: rows, errors, rebuild on mutation
// ---------------------------------------------------------------------------

describe("buildMemoryFtsIndex", () => {
  test("reads FTS rows, handles missing/empty tables and adversarial row shapes", () => {
    const db = openDatabase(":memory:");
    try {
      expect(buildMemoryFtsIndex(db, "evidence_fts")).toBeUndefined();
      db.exec("CREATE TABLE evidence_fts (id, scope_id, content)");
      expect(buildMemoryFtsIndex(db, "evidence_fts")).toBeUndefined();

      db.prepare("INSERT INTO evidence_fts (id, scope_id, content) VALUES (?, ?, ?)").run(
        7,
        42,
        "alpha beta",
      );
      db.prepare("INSERT INTO evidence_fts (id, scope_id, content) VALUES (?, ?, ?)").run(
        8,
        42,
        null,
      );
      const evidence = buildMemoryFtsIndex(db, "evidence_fts");
      expect(evidence).toBeDefined();
      expect(evidence?.table).toBe("evidence_fts" satisfies MemoryFtsTable);
      expect(evidence?.size).toBe(2);
      const hits = evidence?.query("42", "alpha", undefined, 10);
      expect(hits?.length).toBe(1);
      expect(hits?.[0]?.id).toBe("7");
      expect(hits?.[0]?.content).toBe("alpha beta");
      expect(hits?.[0]?.score).toBeGreaterThan(0);
      expect(evidence?.docFreq("42", "alpha")).toBe(1);

      db.exec("CREATE TABLE belief_fts (id TEXT, scope_id TEXT, content TEXT)");
      db.prepare("INSERT INTO belief_fts (id, scope_id, content) VALUES (?, ?, ?)").run(
        "b1",
        "s",
        "gamma delta",
      );
      const belief = buildMemoryFtsIndex(db, "belief_fts");
      expect(belief?.table).toBe("belief_fts" satisfies MemoryFtsTable);
      expect(idsOf(belief?.query("s", "gamma", undefined, 10) ?? null)).toEqual(["b1"]);
    } finally {
      db.close();
    }

    const throwingPrepare = {
      prepare: () => {
        throw new Error("prepare exploded");
      },
    } as unknown as DatabaseHandle;
    expect(buildMemoryFtsIndex(throwingPrepare, "evidence_fts")).toBeUndefined();

    const throwingAll = {
      prepare: () => ({
        all: () => {
          throw new Error("all exploded");
        },
      }),
    } as unknown as DatabaseHandle;
    expect(buildMemoryFtsIndex(throwingAll, "belief_fts")).toBeUndefined();
  });

  test("rebuilds after document insert, update and delete", () => {
    const db = openDatabase(":memory:");
    try {
      db.exec(
        `CREATE VIRTUAL TABLE evidence_fts USING fts5(
           id UNINDEXED,
           scope_id UNINDEXED,
           content,
           tokenize = 'porter unicode61 remove_diacritics 2'
         )`,
      );
      const insert = db.prepare(
        "INSERT INTO evidence_fts (id, scope_id, content) VALUES (?, ?, ?)",
      );
      insert.run("e1", "s", "alpha beta");
      insert.run("e2", "s", "alpha gamma");

      let index = buildMemoryFtsIndex(db, "evidence_fts");
      expect(index?.size).toBe(2);
      expect(idsOf(index?.query("s", "alpha", undefined, 10) ?? null).sort()).toEqual([
        "e1",
        "e2",
      ]);
      expect(index?.query("s", "delta", undefined, 10)).toEqual([]);

      // Insert: old snapshot is immutable and stale until rebuilt.
      insert.run("e3", "s", "delta alpha");
      expect(index?.size).toBe(2);
      expect(index?.query("s", "delta", undefined, 10)).toEqual([]);
      index = buildMemoryFtsIndex(db, "evidence_fts");
      expect(index?.size).toBe(3);
      expect(idsOf(index?.query("s", "delta", undefined, 10) ?? null)).toEqual(["e3"]);

      // Update: old terms vanish, new content and score refresh after rebuild.
      db.prepare("UPDATE evidence_fts SET content = ? WHERE id = ?").run("omega gamma", "e1");
      index = buildMemoryFtsIndex(db, "evidence_fts");
      expect(index?.size).toBe(3);
      expect(idsOf(index?.query("s", "alpha", undefined, 10) ?? null).sort()).toEqual([
        "e2",
        "e3",
      ]);
      expect(index?.query("s", "beta", undefined, 10)).toEqual([]);
      const omega = index?.query("s", "omega", undefined, 10);
      expect(idsOf(omega)).toEqual(["e1"]);
      expect(omega?.[0]?.content).toBe("omega gamma");

      // Delete: document and postings disappear after rebuild.
      db.prepare("DELETE FROM evidence_fts WHERE id = ?").run("e2");
      index = buildMemoryFtsIndex(db, "evidence_fts");
      expect(index?.size).toBe(2);
      expect(index?.docFreq("s", "alpha")).toBe(1);
      expect(idsOf(index?.query("s", "gamma", undefined, 10) ?? null)).toEqual(["e1"]);
      expect(index?.query("s", "alpha", undefined, 10)?.map((hit) => hit.id)).toEqual(["e3"]);

      // Deleting all rows returns undefined (empty index short-circuit).
      db.exec("DELETE FROM evidence_fts");
      expect(buildMemoryFtsIndex(db, "evidence_fts")).toBeUndefined();
    } finally {
      db.close();
    }
  });

  test("memory index composes with evidence visibility filtering", () => {
    const db = openDatabase(":memory:");
    try {
      const gateway = new WriteGateway({ db, now: () => NOW });
      gateway.initSchema();
      gateway.insertScope({
        id: "scope:vis",
        name: "scope:vis",
        kind: "private",
        minDistinctPrincipals: 1,
        minDistinctEvidenceRoots: 1,
        requireHumanApproval: false,
        createdAt: NOW,
        createdBy: "human:p70",
      });
      gateway.insertScope({
        id: "scope:other",
        name: "scope:other",
        kind: "private",
        minDistinctPrincipals: 1,
        minDistinctEvidenceRoots: 1,
        requireHumanApproval: false,
        createdAt: NOW,
        createdBy: "human:p70",
      });
      const addEvidence = (
        id: string,
        scopeId: string,
        content: string,
        seq: number,
        status: "active" | "retracted" | "archived" = "active",
        expiredAt?: number,
      ): void => {
        gateway.insertEvidence(
          {
            id,
            scopeId,
            content,
            contentHash: sha256Text(content),
            sourceClass: "test:p70",
            recordedBy: "human:p70",
            assertedBy: "human:p70",
            retrievedAt: NOW,
            recordedAt: NOW,
            ...(expiredAt !== undefined ? { expiredAt } : {}),
            status,
            integrity: "verified_internal",
            embedderId: "embedder:p70",
            dim: 8,
            cryptoShred: false,
            signature: "sig",
            seq,
          } as never,
          content,
        );
      };
      addEvidence("ev:live1", "scope:vis", "quantum lattice live one", 1);
      addEvidence("ev:live2", "scope:vis", "quantum lattice live two", 2);
      addEvidence("ev:retracted", "scope:vis", "quantum lattice retracted three", 3, "retracted", NOW + 10);
      addEvidence("ev:archived", "scope:vis", "quantum lattice archived four", 4, "archived");
      addEvidence("ev:other", "scope:other", "quantum lattice other scope", 1);

      const index = buildMemoryFtsIndex(db, "evidence_fts");
      expect(index).toBeDefined();
      // The index is a pure FTS-row read: all in-scope rows (including
      // retracted/archived) are present and other scopes never leak.
      const rawHits = index?.query("scope:vis", "quantum", undefined, 10);
      expect(idsOf(rawHits).sort()).toEqual([
        "ev:archived",
        "ev:live1",
        "ev:live2",
        "ev:retracted",
      ]);
      expect(index?.docFreq("scope:vis", "quantum")).toBe(4);
      expect(index?.docFreq("scope:other", "quantum")).toBe(1);

      const liveShortlist = queryBoundedFtsShortlist(db, {
        table: "evidence_fts",
        scopeId: "scope:vis",
        expression: "quantum",
        limit: 10,
      });
      const liveIds = new Set(liveShortlist.map((hit) => hit.id));
      expect([...liveIds].sort()).toEqual(["ev:live1", "ev:live2"]);
      expect(
        (rawHits ?? [])
          .filter((hit) => liveIds.has(hit.id))
          .map((hit) => hit.id)
          .sort(),
      ).toEqual(["ev:live1", "ev:live2"]);

      const allShortlist = queryBoundedFtsShortlist(db, {
        table: "evidence_fts",
        scopeId: "scope:vis",
        expression: "quantum",
        visibility: "all",
        limit: 10,
      });
      expect(allShortlist.map((hit) => hit.id).sort()).toEqual([
        "ev:archived",
        "ev:live1",
        "ev:live2",
        "ev:retracted",
      ]);
      const allIds = new Set(allShortlist.map((hit) => hit.id));
      expect(
        (rawHits ?? [])
          .filter((hit) => allIds.has(hit.id))
          .map((hit) => hit.id)
          .sort(),
      ).toEqual(["ev:archived", "ev:live1", "ev:live2", "ev:retracted"]);
    } finally {
      db.close();
    }
  });
});

describe("MemoryFtsIndex v2.3.2 — incremental overlay & cooperative chunked builder", () => {
  test("upsertDocument and removeDocument update terms, prefixes, phrases and docFreq without rebuilding", () => {
    const index = new MemoryFtsIndex("evidence_fts", [
      { id: "ev:base-1", scope_id: "scope:s", content: "zephyr lattice primary calibration" },
      { id: "ev:base-2", scope_id: "scope:s", content: "aurora gateway secondary telemetry" },
    ]);
    expect(index.size).toBe(2);
    expect(index.deltaCount).toBe(0);

    // 1. Insert brand-new document (isNew fast path).
    index.upsertDocument(
      {
        id: "ev:new-3",
        scope_id: "scope:s",
        content: "quasar beacon deployment checklist for hermes operator",
      },
      { isNew: true },
    );
    expect(index.size).toBe(3);
    expect(index.deltaCount).toBe(1);
    expect(index.docFreq("scope:s", "quasar")).toBe(1);
    expect(idsOf(index.query("scope:s", "quasar", undefined, 5))).toEqual(["ev:new-3"]);
    expect(idsOf(index.query("scope:s", '"quasar beacon"', undefined, 5))).toEqual(["ev:new-3"]);
    expect(idsOf(index.query("scope:s", "quas*", undefined, 5))).toEqual(["ev:new-3"]);
    expect(idsOf(index.query("scope:s", "quasar AND hermes", undefined, 5))).toEqual(["ev:new-3"]);

    // 2. Replace an existing base document: old tokens vanish, new tokens surface, zero duplicates.
    index.upsertDocument({
      id: "ev:base-1",
      scope_id: "scope:s",
      content: "solaris turbine upgraded calibration",
    });
    expect(index.size).toBe(3);
    expect(index.docFreq("scope:s", "zephyr")).toBe(0);
    expect(index.docFreq("scope:s", "solaris")).toBe(1);
    expect(idsOf(index.query("scope:s", "zephyr", undefined, 5))).toEqual([]);
    expect(idsOf(index.query("scope:s", "solaris", undefined, 5))).toEqual(["ev:base-1"]);

    // 3. Remove a base doc and an overlay doc: both disappear immediately.
    expect(index.removeDocument("ev:base-2")).toBe(true);
    expect(index.removeDocument("ev:new-3")).toBe(true);
    expect(index.size).toBe(1);
    expect(index.docFreq("scope:s", "aurora")).toBe(0);
    expect(index.docFreq("scope:s", "quasar")).toBe(0);
    expect(idsOf(index.query("scope:s", "aurora OR quasar", undefined, 5))).toEqual([]);
    expect(idsOf(index.query("scope:s", "solaris", undefined, 5))).toEqual(["ev:base-1"]);
  });

  test("buildScopedMemoryFtsIndexChunked yields cooperatively, matches sync builder parity, writes zero SQLite rows, and honours AbortSignal", async () => {
    const db = openDatabase(":memory:");
    const gateway = new WriteGateway({ db, now: () => NOW });
    gateway.initSchema();
    try {
      const scopeId = "scope:chunked";
      const totalRows = 320;
      gateway.transaction(() => {
        for (let i = 0; i < totalRows; i += 1) {
          const content =
            i === 275
              ? "unique cobalt meridian needle for chunked parity check"
              : `runbook entry ${i} describing telemetry checkpoint ${i % 17}`;
          gateway.insertEvidenceFts(`ev:chunk:${i}`, scopeId, content, { isNew: true });
        }
      });

      const syncIdx = buildScopedMemoryFtsIndex(db, "evidence_fts", scopeId);
      expect(syncIdx).toBeDefined();

      const changesBefore = Number(
        (db.prepare("SELECT total_changes() AS n").get() as { n: number }).n,
      );
      let yieldCount = 0;
      const chunkedIdx = await buildScopedMemoryFtsIndexChunked(db, "evidence_fts", scopeId, {
        chunkRows: 50,
        sliceBudgetMs: 1,
        yieldFn: async () => {
          yieldCount += 1;
          await new Promise((r) => setTimeout(r, 0));
        },
      });
      const changesAfter = Number(
        (db.prepare("SELECT total_changes() AS n").get() as { n: number }).n,
      );

      expect(chunkedIdx).toBeDefined();
      expect(yieldCount).toBeGreaterThanOrEqual(5);
      expect(changesAfter - changesBefore).toBe(0);
      expect(chunkedIdx!.size).toBe(syncIdx!.size);

      for (const expr of ["cobalt meridian", '"cobalt meridian"', "telemetr*", "runbook AND checkpoint"]) {
        const expected = syncIdx!.query(scopeId, expr, undefined, 10);
        const actual = chunkedIdx!.query(scopeId, expr, undefined, 10);
        expect(actual?.map((h) => h.id)).toEqual(expected?.map((h) => h.id));
        for (let i = 0; i < (expected?.length ?? 0); i += 1) {
          expect(actual![i]!.score).toBeCloseTo(expected![i]!.score, 6);
        }
      }

      // AbortSignal cancels cleanly without throwing.
      const abortController = new AbortController();
      abortController.abort();
      const aborted = await buildScopedMemoryFtsIndexChunked(db, "evidence_fts", scopeId, {
        signal: abortController.signal,
      });
      expect(aborted).toBeUndefined();
    } finally {
      db.close();
    }
  });

  test("buildScopedMemoryFtsIndexChunked shadow-table keyset scan handles interleaved scopes and rowid gaps identically to sync builder", async () => {
    const db = openDatabase(":memory:");
    const gateway = new WriteGateway({ db, now: () => NOW });
    gateway.initSchema();
    try {
      gateway.transaction(() => {
        for (let i = 0; i < 400; i += 1) {
          const scopeId = i % 3 === 0 ? "scope:target" : "scope:noise";
          const content =
            i === 390
              ? "tail-rowid emerald beacon calibration marker"
              : `interleaved doc ${i} scope marker ${scopeId} bucket ${i % 13}`;
          gateway.insertEvidenceFts(`ev:mix:${i}`, scopeId, content, { isNew: true });
        }
        // Create rowid gaps across chunk boundaries by deleting every 4th row.
        for (let i = 0; i < 400; i += 4) {
          gateway.deleteEvidenceFts(`ev:mix:${i}`);
        }
      });

      const syncIdx = buildScopedMemoryFtsIndex(db, "evidence_fts", "scope:target");
      const chunkedIdx = await buildScopedMemoryFtsIndexChunked(
        db,
        "evidence_fts",
        "scope:target",
        { chunkRows: 37, sliceBudgetMs: 1 },
      );
      expect(syncIdx).toBeDefined();
      expect(chunkedIdx).toBeDefined();
      expect(chunkedIdx!.size).toBe(syncIdx!.size);

      for (const expr of ["emerald beacon", "interleaved", "bucket", "noise"]) {
        const expected = syncIdx!.query("scope:target", expr, undefined, 20);
        const actual = chunkedIdx!.query("scope:target", expr, undefined, 20);
        expect(actual?.map((h) => h.id)).toEqual(expected?.map((h) => h.id));
        for (let i = 0; i < (expected?.length ?? 0); i += 1) {
          expect(actual![i]!.score).toBeCloseTo(expected![i]!.score, 6);
        }
      }
    } finally {
      db.close();
    }
  });
});
