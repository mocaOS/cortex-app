/**
 * Wave 42 F1 — red-proof suite for `packages/core/src/fts-fast.ts`.
 *
 * Empirical Wave-41 baseline this suite defends against:
 *  - `stats.phases.ftsMs` 32.5 ms p50 / 58.0 ms p95 / 131.8 ms p99 at 10,000
 *    rows (73 % of recall latency) while PPR measured 0.57 ms.
 *  - `ftsLeg` fetched plaintext one row at a time (`SELECT content FROM
 *    evidence WHERE id = ?`, up to 80 PK round-trips) even though `content`
 *    already lives in the FTS5 row.
 *  - `prescreenRecallScopes` ran one global `ORDER BY rank LIMIT 120` over all
 *    scopes; on 20/60 Zipf-skewed scopes giant noisy scopes ate every slot and
 *    a sparse needle scope read as zero lexical signal (Recall@5 1.000 → 0.833).
 *
 * Contracts pinned here:
 *  1. 60-scope Zipf crowding: legacy `LIMIT 120` misses the needle scope; the
 *     balanced helper discovers 100 % of needle scopes with EXACT per-scope
 *     best BM25 ranks from `GROUP BY scope_id`, within a CI-safe latency
 *     ceiling on 10,000 rows.
 *  2. Inline-content equivalence: on 2,000 rows, `queryFtsWithInlineContent`
 *     returns byte-identical top-80 ids/scores/content vs id-only FTS + 80 PK
 *     content fetches, with ZERO secondary `evidence` table lookups and one
 *     SQL statement instead of 81.
 *  3. Safety: invalid table names throw (SQL-injection safe), malformed FTS
 *     expressions return empty/zero without throwing, scopes never leak across
 *     boundaries.
 *  4. `batchTokenDocFreqs`: cache hit by watermark, token validation, one
 *     reused bounded statement, `totalDocs === 0` short circuit, scope
 *     isolation and bounded counts.
 */

import { describe, expect, test } from "bun:test";

import {
  FTS_FAST_GLOBAL_PROBE_LIMIT,
  assertFtsTable,
  batchTokenDocFreqs,
  prescreenLexicalBalanced,
  queryFtsWithInlineContent,
  tokenDocFreqCacheKey,
  type FtsTable,
  type TokenDocFreqCache,
} from "../src/fts-fast.ts";
import { WriteGateway } from "../src/gateway.ts";
import {
  openDatabase,
  type DatabaseHandle,
  type SqlValue,
  type Statement,
} from "../src/sqlite.ts";

const NOW = 42_000_000;

function createSchemaDb(): { db: DatabaseHandle; gateway: WriteGateway } {
  const db = openDatabase(":memory:");
  const gateway = new WriteGateway({ db, now: () => NOW });
  gateway.initSchema();
  return { db, gateway };
}

function insertScope(gateway: WriteGateway, scopeId: string): void {
  gateway.insertScope({
    id: scopeId,
    name: scopeId,
    kind: "private",
    minDistinctPrincipals: 1,
    minDistinctEvidenceRoots: 1,
    requireHumanApproval: false,
    createdAt: NOW,
    createdBy: "human:wave42",
  });
}

interface SpyStats {
  /** Executed statement calls (get/all/run), excluding `prepare`. */
  totalCalls: () => number;
  /** Executed calls whose SQL reads the plain `evidence` table (not FTS). */
  evidenceLookups: () => number;
  /** Prepared SQL strings observed. */
  preparedSql: () => string[];
}

/**
 * Wrap a `DatabaseHandle` to count executed SQL calls and specifically reads
 * against the plain `evidence` table. `evidence_fts` is excluded by the `\b`
 * boundary (`_` is a word character).
 */
function spyDatabase(target: DatabaseHandle): { db: DatabaseHandle; stats: SpyStats } {
  let totalCalls = 0;
  let evidenceLookups = 0;
  const preparedSql: string[] = [];

  const wrapStatement = (
    stmt: Statement,
    countsAsEvidenceLookup: boolean,
  ): Statement => {
    const onCall = (): void => {
      totalCalls += 1;
      if (countsAsEvidenceLookup) evidenceLookups += 1;
    };
    return {
      run: (...params: SqlValue[]) => {
        onCall();
        return stmt.run(...params);
      },
      get: <T = Record<string, unknown>>(...params: SqlValue[]) => {
        onCall();
        return stmt.get<T>(...params);
      },
      all: <T = Record<string, unknown>>(...params: SqlValue[]) => {
        onCall();
        return stmt.all<T>(...params);
      },
      finalize: () => stmt.finalize(),
    };
  };

  const wrapped = new Proxy(target, {
    get(obj, prop) {
      if (prop === "prepare") {
        return (sql: string): Statement => {
          preparedSql.push(sql);
          const isEvidenceLookup = /\bFROM\s+evidence\b/i.test(sql);
          return wrapStatement(obj.prepare(sql), isEvidenceLookup);
        };
      }
      const value = Reflect.get(obj, prop, obj) as unknown;
      return typeof value === "function" ? value.bind(obj) : value;
    },
  }) as unknown as DatabaseHandle;

  return {
    db: wrapped,
    stats: {
      totalCalls: () => totalCalls,
      evidenceLookups: () => evidenceLookups,
      preparedSql: () => [...preparedSql],
    },
  };
}

function insertFtsRow(
  stmt: Statement,
  id: string,
  scopeId: string,
  content: string,
): void {
  stmt.run(id, scopeId, content);
}

function normalizeLexical(rank: number, saturation = 2.5): number {
  const raw = Math.max(0, -rank);
  return raw / (raw + saturation);
}

// ---------------------------------------------------------------------------
// 1. 60-scope Zipf crowding red-proof
// ---------------------------------------------------------------------------

describe("prescreenLexicalBalanced — 60-scope Zipf crowding red-proof", () => {
  test("legacy LIMIT 120 misses the needle scope while balanced finds it exactly within a CI-safe ceiling", () => {
    const { db } = createSchemaDb();
    const insert = db.prepare(
      "INSERT INTO evidence_fts (id, scope_id, content) VALUES (?, ?, ?)",
    );

    const giants = [0, 1, 2, 3].map((i) => `scope:giant-${i}`);
    const small = Array.from({ length: 55 }, (_, i) => `scope:small-${i}`);
    const needleScope = "scope:needle";
    const scopeIds = [...giants, ...small, needleScope];

    const longNeedleFiller = Array.from(
      { length: 120 },
      (_, i) => `filler${i}`,
    ).join(" ");

    // 10,000 rows across 60 scopes:
    //   4 giant noisy scopes: 250 matching docs each (1,000 noisy matches)
    //                         + 1,250 non-matching docs each = 6,000 rows
    //   55 small scopes: 72 non-matching docs each = 3,960 rows
    //   needle scope: 39 non-matching docs + 1 long single-match doc = 40 rows
    db.transaction(() => {
      for (const scopeId of giants) {
        for (let i = 0; i < 250; i += 1) {
          insertFtsRow(
            insert,
            `${scopeId}-match-${i}`,
            scopeId,
            "quarrymarker quarrymarker quarrymarker quarrymarker quarrymarker",
          );
        }
        for (let i = 0; i < 1_250; i += 1) {
          insertFtsRow(
            insert,
            `${scopeId}-noise-${i}`,
            scopeId,
            `incidental text about ordinary things ${i % 17}`,
          );
        }
      }
      for (const scopeId of small) {
        for (let i = 0; i < 72; i += 1) {
          insertFtsRow(
            insert,
            `${scopeId}-doc-${i}`,
            scopeId,
            `entirely unrelated content ${i % 23} ${scopeId}`,
          );
        }
      }
      for (let i = 0; i < 39; i += 1) {
        insertFtsRow(insert, `${needleScope}-doc-${i}`, needleScope, `unrelated text ${i}`);
      }
      insertFtsRow(
        insert,
        `${needleScope}-match`,
        needleScope,
        `quarrymarker ${longNeedleFiller}`,
      );
    });

    const totalRows = db
      .prepare("SELECT COUNT(*) AS n FROM evidence_fts")
      .get<{ n: number }>()?.n;
    expect(totalRows).toBe(10_000);
    expect(giants.length + small.length + 1).toBe(60);

    const expression = '"quarrymarker"';
    const placeholders = scopeIds.map(() => "?").join(",");

    // Legacy prescreen path: one global ORDER BY rank LIMIT 120.
    const legacyRows = db
      .prepare(
        `SELECT scope_id, bm25(evidence_fts, 0.0, 0.0, 1.0) AS rank FROM evidence_fts
          WHERE evidence_fts MATCH ? AND scope_id IN (${placeholders})
          ORDER BY rank LIMIT ${FTS_FAST_GLOBAL_PROBE_LIMIT}`,
      )
      .all<{ scope_id: string; rank: number }>(expression, ...scopeIds);
    expect(legacyRows.length).toBe(120);
    const legacySignals = new Map<string, number>(scopeIds.map((id) => [id, 0]));
    for (const row of legacyRows) {
      const normalized = normalizeLexical(row.rank);
      const previous = legacySignals.get(row.scope_id) ?? 0;
      if (normalized > previous) legacySignals.set(row.scope_id, normalized);
    }
    // Red-proof: the needle scope receives ZERO legacy lexical signal.
    expect(legacySignals.get(needleScope)).toBe(0);

    // Balanced helper, measured cold in a single call.
    const startedAt = performance.now();
    const balanced = prescreenLexicalBalanced(db, scopeIds, expression);
    const elapsedMs = performance.now() - startedAt;

    // CI-safe ceiling; locally ~3-7 ms p50 on the 10,000-row fixture.
    expect(elapsedMs).toBeLessThan(250);
    expect(balanced.size).toBe(60);

    // 100 % needle discovery on the skewed 60-scope corpus.
    const needleScopes = [needleScope];
    const discovered = needleScopes.filter((id) => (balanced.get(id) ?? 0) > 0);
    expect(discovered.length / needleScopes.length).toBe(1);
    expect(balanced.get(needleScope) ?? 0).toBeGreaterThan(0);

    // Exactness: every requested scope's balanced signal equals the
    // normalized per-scope best `bm25(..., 0.0, 0.0, 1.0)` (0 when unmatched),
    // proving `GROUP BY scope_id, MIN(rank)` loses no scope and adds none.
    const perScopeBest = db.prepare(
      `SELECT bm25(evidence_fts, 0.0, 0.0, 1.0) AS rank FROM evidence_fts
        WHERE evidence_fts MATCH ? AND scope_id = ?
        ORDER BY rank LIMIT 1`,
    );
    const expected = new Map<string, number>();
    for (const scopeId of scopeIds) {
      const row = perScopeBest.get<{ rank?: number }>(expression, scopeId);
      expected.set(
        scopeId,
        typeof row?.rank === "number" ? normalizeLexical(row.rank) : 0,
      );
    }
    let matchingScopes = 0;
    for (const scopeId of scopeIds) {
      const wanted = expected.get(scopeId) ?? 0;
      if (wanted > 0) matchingScopes += 1;
      expect(balanced.get(scopeId) ?? 0).toBeCloseTo(wanted, 12);
    }
    expect(matchingScopes).toBe(5); // 4 giant scopes + 1 needle scope

    // `balanced: false` reproduces the legacy LIMIT-120 miss on demand.
    const unbalanced = prescreenLexicalBalanced(db, scopeIds, expression, {
      balanced: false,
    });
    expect(unbalanced.get(needleScope)).toBe(0);
    expect(unbalanced.get(giants[0]!)).toBeGreaterThan(0);

    // Warmed median stays well inside the CI-safe ceiling (query counts and
    // exactness above, not this timing bound, are the strict proofs).
    const warmed: number[] = [];
    for (let i = 0; i < 5; i += 1) {
      const runStart = performance.now();
      prescreenLexicalBalanced(db, scopeIds, expression);
      warmed.push(performance.now() - runStart);
    }
    warmed.sort((a, b) => a - b);
    expect(warmed[2]!).toBeLessThan(250);
    db.close();
  });
});

// ---------------------------------------------------------------------------
// 2. Inline-content equivalence & speedup
// ---------------------------------------------------------------------------

describe("queryFtsWithInlineContent — inline content equivalence & speedup", () => {
  test("2,000-row evidence_fts: byte-identical top-80 ids/scores/content with zero secondary evidence lookups", () => {
    const { db, gateway } = createSchemaDb();
    const scopeId = "scope:inline-perf";
    insertScope(gateway, scopeId);

    const insertEvidence = db.prepare(
      `INSERT INTO evidence (
         id, scope_id, content_hash, content, source_class, recorded_by, asserted_by,
         retrieved_at, recorded_at, status, integrity, embedder_id, dim, crypto_shred,
         signature, seq
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    const insertFts = db.prepare(
      "INSERT INTO evidence_fts (id, scope_id, content) VALUES (?, ?, ?)",
    );

    const contents: string[] = [];
    db.transaction(() => {
      for (let i = 0; i < 2_000; i += 1) {
        const parts: string[] = [];
        const alpha = 1 + (i % 13);
        const beta = (i * 7) % 9;
        const gamma = (i * 11) % 7;
        for (let k = 0; k < alpha; k += 1) parts.push("alpha");
        for (let k = 0; k < beta; k += 1) parts.push("beta");
        for (let k = 0; k < gamma; k += 1) parts.push("gamma");
        const fillerCount = 1 + ((i * 37) % 23);
        for (let k = 0; k < fillerCount; k += 1) {
          parts.push(`filler${(i + k * 13) % 97}`);
        }
        const content = parts.join(" ");
        contents.push(content);
        const id = `ev-${i}`;
        insertEvidence.run(
          id,
          scopeId,
          `hash:${id}`,
          content,
          "test",
          "human:wave42",
          "human:wave42",
          NOW,
          NOW,
          "active",
          "verified_internal",
          "test:fts-only",
          0,
          0,
          "sig",
          i + 1,
        );
        insertFts.run(id, scopeId, content);
      }
    });

    const expression = '"alpha" OR "beta" OR "gamma"';
    const topN = 80;

    // Baseline: id/score-only FTS query + one PK content fetch per top-80 row.
    const runBaseline = (): Array<{ id: string; score: number; content: string }> => {
      const rows = db
        .prepare(
          `SELECT id, bm25(evidence_fts, 0.0, 0.0, 1.0) AS rank FROM evidence_fts
            WHERE evidence_fts MATCH ? AND scope_id = ?
            ORDER BY rank LIMIT ${topN}`,
        )
        .all<{ id: string; rank: number }>(expression, scopeId);
      const contentStmt = db.prepare("SELECT content FROM evidence WHERE id = ?");
      const result = rows.map((row) => {
        const contentRow = contentStmt.get<{ content: string | null }>(row.id);
        return {
          id: row.id,
          score: Math.max(0, -row.rank),
          content: contentRow?.content ?? "",
        };
      });
      result.sort(
        (a, b) => b.score - a.score || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
      );
      return result;
    };

    const baseline = runBaseline();
    expect(baseline.length).toBe(topN);

    // Fast path on a spied handle: MUST issue zero plain `evidence` lookups.
    const spy = spyDatabase(db);
    const fast = queryFtsWithInlineContent(spy.db, {
      table: "evidence_fts",
      scopeId,
      expression,
      limit: topN,
    });

    expect(spy.stats.evidenceLookups()).toBe(0);
    expect(spy.stats.totalCalls()).toBe(1);
    expect(spy.stats.preparedSql().some((sql) => /\bFROM\s+evidence\b/i.test(sql))).toBe(
      false,
    );

    // Byte-identical top-80 ids, scores and inline content.
    expect(fast.length).toBe(topN);
    expect(fast.map((hit) => ({ id: hit.id, score: hit.score }))).toEqual(
      baseline.map((hit) => ({ id: hit.id, score: hit.score })),
    );
    expect(fast.map((hit) => hit.content)).toEqual(baseline.map((hit) => hit.content));

    // Deterministic speedup proxy: baseline issues 1 + 80 statements, fast 1.
    const baselineSpy = spyDatabase(db);
    const baselineSpied = (() => {
      const rows = baselineSpy.db
        .prepare(
          `SELECT id, bm25(evidence_fts, 0.0, 0.0, 1.0) AS rank FROM evidence_fts
            WHERE evidence_fts MATCH ? AND scope_id = ?
            ORDER BY rank LIMIT ${topN}`,
        )
        .all<{ id: string; rank: number }>(expression, scopeId);
      const contentStmt = baselineSpy.db.prepare("SELECT content FROM evidence WHERE id = ?");
      for (const row of rows) contentStmt.get<{ content: string | null }>(row.id);
      return rows.length;
    })();
    expect(baselineSpied).toBe(topN);
    expect(baselineSpy.stats.totalCalls()).toBe(1 + topN);
    expect(baselineSpy.stats.evidenceLookups()).toBe(topN);

    // Measure wall-clock over repeated runs (both warmed once first).
    const iterations = 25;
    queryFtsWithInlineContent(db, {
      table: "evidence_fts",
      scopeId,
      expression,
      limit: topN,
    });
    runBaseline();
    const fastStart = performance.now();
    for (let i = 0; i < iterations; i += 1) {
      queryFtsWithInlineContent(db, {
        table: "evidence_fts",
        scopeId,
        expression,
        limit: topN,
      });
    }
    const fastMs = performance.now() - fastStart;
    const baselineStart = performance.now();
    for (let i = 0; i < iterations; i += 1) {
      runBaseline();
    }
    const baselineMs = performance.now() - baselineStart;
    // In-memory PK lookups are microsecond-cheap, so wall-clock speedup is
    // modest here; the deterministic proof is the 1-vs-81 statement count and
    // zero evidence lookups above. Keep only a CI-safe sanity ceiling so a
    // scheduler hiccup cannot flake the suite.
    expect(fastMs).toBeLessThan(baselineMs * 3 + 25);

    // Exact union mode reproduces strict + broad union; fast threshold mode
    // can skip the broad leg when the strict leg is already sufficient.
    const strictExpression = '"alpha" AND "beta"';
    const exactUnion = queryFtsWithInlineContent(db, {
      table: "evidence_fts",
      scopeId,
      expression,
      strictExpression,
      limit: 200,
      strictLimit: 60,
      mode: "exact",
    });
    const manualScores = new Map<string, number>();
    for (const [match, cap] of [
      [strictExpression, 60],
      [expression, 200],
    ] as const) {
      const rows = db
        .prepare(
          `SELECT id, bm25(evidence_fts, 0.0, 0.0, 1.0) AS rank FROM evidence_fts
            WHERE evidence_fts MATCH ? AND scope_id = ?
            ORDER BY rank LIMIT ${cap}`,
        )
        .all<{ id: string; rank: number }>(match, scopeId);
      for (const row of rows) {
        const score = Math.max(0, -row.rank);
        const prior = manualScores.get(row.id);
        if (prior === undefined || score > prior) manualScores.set(row.id, score);
      }
    }
    const manual = [...manualScores.entries()]
      .map(([id, score]) => ({ id, score }))
      .sort((a, b) => b.score - a.score || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    expect(exactUnion.map((hit) => ({ id: hit.id, score: hit.score }))).toEqual(manual);

    db.close();
  });

  test("skipBroadWhenStrictSufficient skips the broad leg only when strict hits meet a floored threshold >= 1", () => {
    const { db, gateway } = createSchemaDb();
    const scopeId = "scope:skip-broad";
    insertScope(gateway, scopeId);
    const insert = db.prepare(
      "INSERT INTO evidence_fts (id, scope_id, content) VALUES (?, ?, ?)",
    );
    db.transaction(() => {
      insertFtsRow(insert, "p-1", scopeId, "alpha beta strictmatch");
      insertFtsRow(insert, "p-2", scopeId, "alpha beta strictmatch");
      insertFtsRow(insert, "q-1", scopeId, "alpha gamma broadonly");
      insertFtsRow(insert, "q-2", scopeId, "alpha gamma broadonly");
    });
    const strictExpression = '"alpha" AND "beta"';
    const expression = '"alpha" OR "gamma"';
    const baseInput = {
      table: "evidence_fts" as const,
      scopeId,
      expression,
      strictExpression,
      limit: 200,
      strictLimit: 60,
    };

    // Strict returns 2 rows >= threshold 2: broad leg is skipped (1 query),
    // and broad-only ids never appear.
    const metSpy = spyDatabase(db);
    const skipped = queryFtsWithInlineContent(metSpy.db, {
      ...baseInput,
      skipBroadWhenStrictSufficient: 2,
      mode: "fast",
    });
    expect(metSpy.stats.totalCalls()).toBe(1);
    expect(skipped.map((hit) => hit.id).sort()).toEqual(["p-1", "p-2"]);

    // Strict returns 2 rows < threshold 5: broad leg runs (2 queries) and
    // contributes the broad-only ids.
    const belowSpy = spyDatabase(db);
    const ran = queryFtsWithInlineContent(belowSpy.db, {
      ...baseInput,
      skipBroadWhenStrictSufficient: 5,
      mode: "fast",
    });
    expect(belowSpy.stats.totalCalls()).toBe(2);
    expect(ran.map((hit) => hit.id).sort()).toEqual(["p-1", "p-2", "q-1", "q-2"]);

    // Fractional 0.5 floors to 0 => disabled, never ">= 0 skips on zero hits".
    // Pin a strict expression that matches NOTHING so the old bug would skip
    // the broad leg and return an empty list.
    const fracZeroStrictSpy = spyDatabase(db);
    const fracZeroStrict = queryFtsWithInlineContent(fracZeroStrictSpy.db, {
      ...baseInput,
      strictExpression: '"alpha" AND "absenttoken"',
      skipBroadWhenStrictSufficient: 0.5,
      mode: "fast",
    });
    expect(fracZeroStrictSpy.stats.totalCalls()).toBe(2);
    expect(fracZeroStrict.map((hit) => hit.id).sort()).toEqual([
      "p-1",
      "p-2",
      "q-1",
      "q-2",
    ]);

    // Fractional 0.5 with strict hits present: broad still runs.
    const fracSpy = spyDatabase(db);
    const frac = queryFtsWithInlineContent(fracSpy.db, {
      ...baseInput,
      skipBroadWhenStrictSufficient: 0.5,
      mode: "fast",
    });
    expect(fracSpy.stats.totalCalls()).toBe(2);
    expect(frac.map((hit) => hit.id).sort()).toEqual(["p-1", "p-2", "q-1", "q-2"]);
    db.close();
  });
});

// ---------------------------------------------------------------------------
// 3. SQL-injection / malformed FTS expression / cross-scope isolation
// ---------------------------------------------------------------------------

describe("fts-fast safety — SQL injection, malformed syntax, scope isolation", () => {
  function setupIsolationFixture(): {
    db: DatabaseHandle;
    scopeA: string;
    scopeB: string;
  } {
    const { db, gateway } = createSchemaDb();
    const scopeA = "scope:iso-a";
    const scopeB = "scope:iso-b";
    insertScope(gateway, scopeA);
    insertScope(gateway, scopeB);
    const insert = db.prepare(
      "INSERT INTO evidence_fts (id, scope_id, content) VALUES (?, ?, ?)",
    );
    const insertBelief = db.prepare(
      "INSERT INTO belief_fts (id, scope_id, content) VALUES (?, ?, ?)",
    );
    db.transaction(() => {
      insertFtsRow(insert, "a-1", scopeA, "alpha sharedterm evidence for a1");
      insertFtsRow(insert, "a-2", scopeA, "beta gamma evidence for a2");
      insertFtsRow(insert, "b-1", scopeB, "alpha sharedterm evidence for b1");
      insertFtsRow(insert, "b-2", scopeB, "secretterm needle inside scope b");
      insertBelief.run("belief-a", scopeA, "belief alpha sharedterm for a");
      insertBelief.run("belief-b", scopeB, "belief alpha sharedterm for b");
    });
    return { db, scopeA, scopeB };
  }

  test("invalid table names throw before touching SQL (SQL-injection safe)", () => {
    const { db, scopeA } = setupIsolationFixture();
    const expression = '"alpha"';
    const badTables = [
      "evidence_fts; DROP TABLE evidence_fts",
      "evidence_fts WHERE 1=1 --",
      "belief_fts OR 1=1",
      "sqlite_master",
      "",
    ];
    for (const table of badTables) {
      expect(() => assertFtsTable(table)).toThrow(/invalid FTS table/i);
      expect(() =>
        queryFtsWithInlineContent(db, {
          table: table as unknown as FtsTable,
          scopeId: scopeA,
          expression,
        }),
      ).toThrow(/invalid FTS table/i);
      expect(() =>
        prescreenLexicalBalanced(db, [scopeA], expression, {
          tables: [table as unknown as FtsTable],
        }),
      ).toThrow(/invalid FTS table/i);
    }
    // Injection payloads never modify the schema; real queries still work.
    const after = queryFtsWithInlineContent(db, {
      table: "evidence_fts",
      scopeId: scopeA,
      expression,
    });
    expect(after.map((hit) => hit.id)).toEqual(["a-1"]);
    db.close();
  });

  test("malformed FTS expressions safely return empty/zero signal", () => {
    const { db, scopeA } = setupIsolationFixture();
    const malformed = ['"unterminated', "alpha AND", "OR", "(((", "NEAR("];
    for (const expression of malformed) {
      expect(
        queryFtsWithInlineContent(db, {
          table: "evidence_fts",
          scopeId: scopeA,
          expression,
        }),
      ).toEqual([]);
      const signals = prescreenLexicalBalanced(db, [scopeA], expression);
      expect(signals.size).toBe(1);
      expect(signals.get(scopeA)).toBe(0);
    }
    // No-match but syntactically valid expression also returns empty safely.
    expect(
      queryFtsWithInlineContent(db, {
        table: "evidence_fts",
        scopeId: scopeA,
        expression: '"absenttoken"',
      }),
    ).toEqual([]);
    db.close();
  });

  test("scope isolation never leaks rows, content or signals across scopes", () => {
    const { db, scopeA, scopeB } = setupIsolationFixture();

    const hitsA = queryFtsWithInlineContent(db, {
      table: "evidence_fts",
      scopeId: scopeA,
      expression: '"alpha"',
    });
    expect(hitsA.map((hit) => hit.id)).toEqual(["a-1"]);
    expect(hitsA[0]?.content).toBe("alpha sharedterm evidence for a1");

    const hitsB = queryFtsWithInlineContent(db, {
      table: "evidence_fts",
      scopeId: scopeB,
      expression: '"secretterm"',
    });
    expect(hitsB.map((hit) => hit.id)).toEqual(["b-2"]);
    expect(hitsB[0]?.content).toContain("scope b");

    const hitsBShared = queryFtsWithInlineContent(db, {
      table: "evidence_fts",
      scopeId: scopeB,
      expression: '"alpha"',
    });
    expect(hitsBShared.map((hit) => hit.id)).toEqual(["b-1"]);

    const beliefHitsA = queryFtsWithInlineContent(db, {
      table: "belief_fts",
      scopeId: scopeA,
      expression: '"alpha"',
    });
    expect(beliefHitsA.map((hit) => hit.id)).toEqual(["belief-a"]);

    // Balanced lexical prescreen never reports a scope it was not asked for,
    // even when the matching rows live in another scope.
    const onlyA = prescreenLexicalBalanced(db, [scopeA], '"sharedterm"');
    expect([...onlyA.keys()]).toEqual([scopeA]);
    expect(onlyA.get(scopeA) ?? 0).toBeGreaterThan(0);

    const onlyB = prescreenLexicalBalanced(db, [scopeB], '"sharedterm"');
    expect([...onlyB.keys()]).toEqual([scopeB]);
    expect(onlyB.get(scopeB) ?? 0).toBeGreaterThan(0);

    const ghost = prescreenLexicalBalanced(db, ["scope:ghost"], '"sharedterm"');
    expect([...ghost.keys()]).toEqual(["scope:ghost"]);
    expect(ghost.get("scope:ghost")).toBe(0);

    const both = prescreenLexicalBalanced(db, [scopeA, scopeB], '"sharedterm"', {
      tables: ["evidence_fts"],
    });
    const expectedA = normalizeLexical(
      db
        .prepare(
          `SELECT bm25(evidence_fts, 0.0, 0.0, 1.0) AS rank FROM evidence_fts
            WHERE evidence_fts MATCH ? AND scope_id = ? ORDER BY rank LIMIT 1`,
        )
        .get<{ rank: number }>('"sharedterm"', scopeA)?.rank ?? 0,
    );
    expect(both.get(scopeA) ?? 0).toBeCloseTo(expectedA, 12);
    db.close();
  });
});

// ---------------------------------------------------------------------------
// 4. batchTokenDocFreqs
// ---------------------------------------------------------------------------

describe("batchTokenDocFreqs — cache, single statement, bounded counts", () => {
  function setupDfFixture(): {
    db: DatabaseHandle;
    scopeA: string;
    scopeB: string;
  } {
    const { db, gateway } = createSchemaDb();
    const scopeA = "scope:df-a";
    const scopeB = "scope:df-b";
    insertScope(gateway, scopeA);
    insertScope(gateway, scopeB);
    const insert = db.prepare(
      "INSERT INTO evidence_fts (id, scope_id, content) VALUES (?, ?, ?)",
    );
    db.transaction(() => {
      insertFtsRow(insert, "a1", scopeA, "alpha alpha beta");
      insertFtsRow(insert, "a2", scopeA, "alpha gamma");
      insertFtsRow(insert, "a3", scopeA, "beta delta");
      for (let i = 0; i < 5; i += 1) {
        insertFtsRow(insert, `b${i}`, scopeB, "alpha only");
      }
    });
    return { db, scopeA, scopeB };
  }

  test("looks up cached entries by watermark, skips invalid tokens, reuses one bounded statement", () => {
    const { db, scopeA, scopeB } = setupDfFixture();
    const cache: TokenDocFreqCache<string> = new Map();
    const spy = spyDatabase(db);

    const first = batchTokenDocFreqs(
      spy.db,
      scopeA,
      ["alpha", "beta", "a", "bad token", "alpha", '"quote"'],
      cache,
      "wm-1",
      { totalDocs: 3 },
    );
    expect(first.get("alpha")).toBe(2);
    expect(first.get("beta")).toBe(2);
    expect(first.get("a")).toBe(0);
    expect(first.get("bad token")).toBe(0);
    expect(first.get('"quote"')).toBe(0);
    // Only alpha + beta hit SQLite; duplicate/invalid/single-char tokens were skipped.
    expect(spy.stats.totalCalls()).toBe(2);
    expect(spy.stats.preparedSql().filter((sql) => sql.includes("evidence_fts")).length).toBe(1);
    // Invalid / single-char tokens never pollute the cache.
    expect(cache.size).toBe(2);

    // Same watermark: fully served from cache, zero additional statements.
    const callsBeforeCacheHit = spy.stats.totalCalls();
    const cached = batchTokenDocFreqs(
      spy.db,
      scopeA,
      ["alpha", "beta"],
      cache,
      "wm-1",
      { totalDocs: 3 },
    );
    expect(cached.get("alpha")).toBe(2);
    expect(cached.get("beta")).toBe(2);
    expect(spy.stats.totalCalls()).toBe(callsBeforeCacheHit);

    // Watermark moved: one miss, one query.
    const next = batchTokenDocFreqs(
      spy.db,
      scopeA,
      ["alpha"],
      cache,
      "wm-2",
      { totalDocs: 3 },
    );
    expect(next.get("alpha")).toBe(2);
    expect(spy.stats.totalCalls()).toBe(callsBeforeCacheHit + 1);

    // totalDocs === 0 short-circuits every query.
    const callsBeforeZero = spy.stats.totalCalls();
    const zero = batchTokenDocFreqs(
      spy.db,
      scopeA,
      ["gamma"],
      cache,
      "wm-3",
      { totalDocs: 0 },
    );
    expect(zero.get("gamma")).toBe(0);
    expect(spy.stats.totalCalls()).toBe(callsBeforeZero);

    // Scope isolation and bounded LIMIT cap.
    const scopeBResult = batchTokenDocFreqs(
      spy.db,
      scopeB,
      ["alpha"],
      cache,
      "wm-1",
      { totalDocs: 5 },
    );
    expect(scopeBResult.get("alpha")).toBe(5);

    const capped = batchTokenDocFreqs(
      spy.db,
      scopeB,
      ["alpha"],
      new Map(),
      "wm-1",
      { totalDocs: 5, maxDocFreq: 3 },
    );
    expect(capped.get("alpha")).toBe(3);

    db.close();
  });

  test("totalDocs === 0 short-circuits before cache read or write (stale and poisoning regressions)", () => {
    const { db, scopeA } = setupDfFixture();
    const spy = spyDatabase(db);
    const cache: TokenDocFreqCache<string> = new Map();

    // totalDocs: 0 first must not query and must not poison the cache with 0s.
    const zeroFirst = batchTokenDocFreqs(
      spy.db,
      scopeA,
      ["alpha", "beta"],
      cache,
      "wm-1",
      { totalDocs: 0 },
    );
    expect(zeroFirst.get("alpha")).toBe(0);
    expect(zeroFirst.get("beta")).toBe(0);
    expect(spy.stats.totalCalls()).toBe(0);
    expect(cache.size).toBe(0);

    // Real corpus afterwards returns true counts, not poisoned zeros.
    const real = batchTokenDocFreqs(
      spy.db,
      scopeA,
      ["alpha"],
      cache,
      "wm-1",
      { totalDocs: 3 },
    );
    expect(real.get("alpha")).toBe(2);
    expect(spy.stats.totalCalls()).toBe(1);
    expect(cache.get(tokenDocFreqCacheKey(scopeA, "alpha"))?.value).toBe(2);

    // totalDocs: 0 after a warm cache returns 0, not the stale cached count.
    const callsBeforeZero = spy.stats.totalCalls();
    const zeroAfter = batchTokenDocFreqs(
      spy.db,
      scopeA,
      ["alpha"],
      cache,
      "wm-1",
      { totalDocs: 0 },
    );
    expect(zeroAfter.get("alpha")).toBe(0);
    expect(spy.stats.totalCalls()).toBe(callsBeforeZero);
    expect(cache.get(tokenDocFreqCacheKey(scopeA, "alpha"))?.value).toBe(2);

    // Still real with totalDocs > 0 again.
    const realAgain = batchTokenDocFreqs(
      spy.db,
      scopeA,
      ["alpha"],
      cache,
      "wm-1",
      { totalDocs: 3 },
    );
    expect(realAgain.get("alpha")).toBe(2);
    expect(spy.stats.totalCalls()).toBe(callsBeforeZero);
    db.close();
  });

  test("SQL error fallback zero is not cached; LRU cache hits refresh eviction order", () => {
    // Missing table -> prepare fails -> fallback zero, never cached; once the
    // table exists the same cache/watermark resolves the real count.
    const db = openDatabase(":memory:");
    const cache: TokenDocFreqCache<string> = new Map();
    const missing = batchTokenDocFreqs(
      db,
      "scope:healed",
      ["alpha"],
      cache,
      "wm-1",
      { totalDocs: 5 },
    );
    expect(missing.get("alpha")).toBe(0);
    expect(cache.size).toBe(0);
    db.exec(
      `CREATE VIRTUAL TABLE evidence_fts USING fts5(
         id UNINDEXED,
         scope_id UNINDEXED,
         content,
         tokenize = 'porter unicode61 remove_diacritics 2'
       )`,
    );
    db.prepare("INSERT INTO evidence_fts (id, scope_id, content) VALUES (?, ?, ?)").run(
      "e-healed",
      "scope:healed",
      "alpha",
    );
    const healed = batchTokenDocFreqs(
      db,
      "scope:healed",
      ["alpha"],
      cache,
      "wm-1",
      { totalDocs: 5 },
    );
    expect(healed.get("alpha")).toBe(1);
    expect(cache.get(tokenDocFreqCacheKey("scope:healed", "alpha"))?.value).toBe(1);
    db.close();

    // True LRU: with maxEntries 2, touching alpha must make beta the eviction
    // victim when gamma is inserted.
    const { db: dfDb, scopeA } = setupDfFixture();
    const spy = spyDatabase(dfDb);
    const lruCache: TokenDocFreqCache<string> = new Map();
    batchTokenDocFreqs(spy.db, scopeA, ["alpha", "beta"], lruCache, "wm-1", {
      totalDocs: 3,
      maxEntries: 2,
    });
    expect(lruCache.size).toBe(2);
    batchTokenDocFreqs(spy.db, scopeA, ["alpha"], lruCache, "wm-1", {
      totalDocs: 3,
      maxEntries: 2,
    });
    batchTokenDocFreqs(spy.db, scopeA, ["gamma"], lruCache, "wm-1", {
      totalDocs: 3,
      maxEntries: 2,
    });
    expect(lruCache.has(tokenDocFreqCacheKey(scopeA, "alpha"))).toBe(true);
    expect(lruCache.has(tokenDocFreqCacheKey(scopeA, "beta"))).toBe(false);
    expect(lruCache.has(tokenDocFreqCacheKey(scopeA, "gamma"))).toBe(true);
    dfDb.close();
  });

  test("missing FTS table degrades to zero without throwing", () => {
    const db = openDatabase(":memory:");
    const result = batchTokenDocFreqs(
      db,
      "scope:missing",
      ["alpha", "beta"],
      new Map(),
      "wm-1",
      { totalDocs: 10 },
    );
    expect(result.get("alpha")).toBe(0);
    expect(result.get("beta")).toBe(0);
    db.close();
  });
});
