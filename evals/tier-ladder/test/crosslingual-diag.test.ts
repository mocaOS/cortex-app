/**
 * Wave 45 (Group B-07) — synthetic tests for cross-lingual rank-inversion and
 * stored-vector drift diagnostics.
 *
 * Every SQLite fixture lives under a fresh temp directory and is removed in a
 * `finally` block; no archived snapshot is ever opened writable.
 */

import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  analyzeRankInversions,
  inspectCrosslingualVectors,
  parseCrosslingualCliArgs,
  renderCrosslingualDiagnosticsMarkdown,
  renderCrosslingualVectorMarkdown,
  runCrosslingualDiagCli,
  type CrosslingualVectorReport,
} from "../src/crosslingual-diag.ts";
import type { QueryDumpRecord } from "../src/reconcile-history.ts";

const C_XL = "tier-c-embeddings/crosslingual_semantic";
const D_XL = "tier-d-full/crosslingual_semantic";
const C_MQ = "tier-c-embeddings/musique_2wiki";

function rec(
  suite: string,
  queryId: string,
  score: number,
  extra: Partial<QueryDumpRecord> = {},
): QueryDumpRecord {
  return {
    queryId,
    suite,
    score,
    topIds: extra.topIds ?? [`${queryId}:doc0`, `${queryId}:doc1`],
    goldIds: extra.goldIds ?? [`${queryId}:doc0`],
    latencyMs: extra.latencyMs ?? 100,
    ...extra,
  };
}

function inversionPair(
  suite: string,
  queryId: string,
  topic: string,
  kind: "de" | "paraphrase",
  route?: "routed_fast" | "escalated",
): { before: QueryDumpRecord; after: QueryDumpRecord } {
  const gold = `xl:${topic}:en`;
  const distractor = `xl:${topic}:de`;
  const tail = [`xl:growth-factor:de`, `xl:${topic}:near`];
  const beforeRoute = route === undefined ? {} : { route: (kind === "de" ? "routed_fast" : route) as "routed_fast" | "escalated" };
  return {
    before: rec(suite, queryId, 1, {
      topIds: [gold, distractor, ...tail],
      goldIds: [gold],
      ...(route === undefined ? {} : beforeRoute),
    }),
    after: rec(suite, queryId, 0.63093, {
      topIds: [distractor, gold, ...tail],
      goldIds: [gold],
      ...(route === undefined ? {} : { route }),
    }),
  };
}

function makeCliQueryFixtures(): { before: QueryDumpRecord[]; after: QueryDumpRecord[] } {
  const pairs = [
    inversionPair(C_XL, "q:xl:antibiotic:de", "antibiotic", "de"),
    inversionPair(C_XL, "q:xl:preservation:paraphrase", "preservation", "paraphrase"),
    inversionPair(C_XL, "q:xl:retraction:de", "retraction", "de"),
    inversionPair(D_XL, "q:xl:antibiotic:de", "antibiotic", "de", "routed_fast"),
    inversionPair(D_XL, "q:xl:cardiac:de", "cardiac", "de", "routed_fast"),
    inversionPair(D_XL, "q:xl:preservation:paraphrase", "preservation", "paraphrase", "routed_fast"),
    inversionPair(D_XL, "q:xl:retraction:de", "retraction", "de", "routed_fast"),
  ];
  const before: QueryDumpRecord[] = pairs.map((pair) => pair.before);
  const after: QueryDumpRecord[] = pairs.map((pair) => pair.after);
  // Benign unchanged cross-lingual query (Tier C and Tier D).
  for (const suite of [C_XL, D_XL]) {
    const extra = suite === D_XL ? { route: "routed_fast" as const } : {};
    before.push(
      rec(suite, "q:xl:sleep:de", 1, {
        topIds: ["xl:sleep:en", "xl:sleep:de", "xl:sleep:near"],
        goldIds: ["xl:sleep:en"],
        ...extra,
      }),
    );
    after.push(
      rec(suite, "q:xl:sleep:de", 1, {
        topIds: ["xl:sleep:en", "xl:sleep:de", "xl:sleep:near"],
        goldIds: ["xl:sleep:en"],
        ...extra,
      }),
    );
  }
  // Unrelated suite deliberately contains an inversion that the default filter excludes.
  before.push(
    rec(C_MQ, "q:mq:filtered-out", 1, {
      topIds: ["mq:gold", "mq:other"],
      goldIds: ["mq:gold"],
    }),
  );
  after.push(
    rec(C_MQ, "q:mq:filtered-out", 0.63093, {
      topIds: ["mq:other", "mq:gold"],
      goldIds: ["mq:gold"],
    }),
  );
  return { before, after };
}

/* --------------------------------------------------------------- analysis */

describe("analyzeRankInversions — detection, tiers, recall and routes", () => {
  const { before, after } = makeCliQueryFixtures();
  const result = analyzeRankInversions(before, after, "crosslingual_semantic");

  test("filters the suite, pairs exactly and classifies the verdict", () => {
    expect(result.suiteFilter).toBe("crosslingual_semantic");
    expect(result.records.before).toBe(9);
    expect(result.records.after).toBe(9);
    expect(result.records.matched).toBe(9);
    expect(result.records.filteredOutBefore).toBe(1);
    expect(result.records.filteredOutAfter).toBe(1);
    expect(result.records.missingInAfter).toBe(0);
    expect(result.records.missingInBefore).toBe(0);
    expect(result.verdict).toBe("rank_inversion_only");
    expect(result.verdictRationale).toContain("Recall@5 stayed 100%");
  });

  test("detects all four exact rank-1↔2 inversions with Recall@5 preserved", () => {
    expect(result.summary.paired).toBe(9);
    expect(result.summary.goldQueries).toBe(9);
    expect(result.summary.inversions).toBe(7);
    expect(result.summary.exactRank1Rank2Swaps).toBe(7);
    expect(result.summary.goldRank1ToRank2Inversions).toBe(7);
    expect(result.summary.sameTopicDistractors).toBe(7);
    expect(result.summary.recallAt5BeforeFull).toBe(true);
    expect(result.summary.recallAt5AfterFull).toBe(true);
    expect(result.summary.recallAt5StayedFull).toBe(true);
    expect(result.summary.recallAt5DroppedQueries).toBe(0);
    expect(result.summary.recallAt5BeforeMean).toBe(1);
    expect(result.summary.recallAt5AfterMean).toBe(1);
    expect(result.summary.meanInversionScoreDelta).toBeCloseTo(-0.36907, 5);

    const antibioticC = result.inversions.find(
      (finding) => finding.tier === "C" && finding.queryId === "q:xl:antibiotic:de",
    );
    expect(antibioticC).toBeDefined();
    expect(antibioticC?.suite).toBe("crosslingual_semantic");
    expect(antibioticC?.inversionKind).toBe("exact_rank1_rank2_swap");
    expect(antibioticC?.beforeGoldRank).toBe(1);
    expect(antibioticC?.afterGoldRank).toBe(2);
    expect(antibioticC?.promotedId).toBe("xl:antibiotic:de");
    expect(antibioticC?.demotedId).toBe("xl:antibiotic:en");
    expect(antibioticC?.sameTopicDistractor).toBe(true);
    expect(antibioticC?.goldSuffix).toBe("en");
    expect(antibioticC?.promotedSuffix).toBe("de");
    expect(antibioticC?.recallAt5StayedFull).toBe(true);
    expect(antibioticC?.goldStillInTop5).toBe(true);
    expect(antibioticC?.beforeTopIds[0]).toBe("xl:antibiotic:en");
    expect(antibioticC?.afterTopIds[0]).toBe("xl:antibiotic:de");
  });

  test("separates Tier C (3) from Tier D (4) and correlates router route", () => {
    const tierC = result.byTier.find((tier) => tier.tier === "C");
    const tierD = result.byTier.find((tier) => tier.tier === "D");
    expect(tierC?.paired).toBe(4);
    expect(tierC?.inversions).toBe(3);
    expect(tierC?.routeCounts).toEqual({ routedFast: 0, escalated: 0, unknown: 3 });
    expect(tierD?.paired).toBe(5);
    expect(tierD?.inversions).toBe(4);
    expect(tierD?.routeCounts).toEqual({ routedFast: 4, escalated: 0, unknown: 0 });
    expect(tierD?.invertedQueryIds).toEqual([
      "q:xl:antibiotic:de",
      "q:xl:cardiac:de",
      "q:xl:preservation:paraphrase",
      "q:xl:retraction:de",
    ]);
    expect(result.summary.routeCounts).toEqual({
      routedFast: 4,
      escalated: 0,
      unknown: 3,
    });
    const cardiacD = result.inversions.find(
      (finding) => finding.tier === "D" && finding.queryId === "q:xl:cardiac:de",
    );
    expect(cardiacD?.routeClass).toBe("routed_fast");
    expect(cardiacD?.beforeRoute).toBe("routed_fast");
    expect(cardiacD?.afterRoute).toBe("routed_fast");
  });

  test("handles suite filters: default all, raw suite field, and non-exact gold moves", () => {
    const all = analyzeRankInversions(before, after);
    expect(all.suiteFilter).toBeNull();
    expect(all.records.matched).toBe(10);
    expect(all.records.filteredOutBefore).toBe(0);
    // The excluded musique query is also a rank inversion in the all-suite view.
    expect(all.summary.inversions).toBe(8);
    expect(all.byTier.some((tier) => tier.tier === "A" || tier.tier === "B")).toBe(false);

    const rawFilter = analyzeRankInversions(before, after, C_XL);
    expect(rawFilter.suiteFilter).toBe(C_XL);
    expect(rawFilter.records.matched).toBe(4);
    expect(rawFilter.byTier.map((tier) => tier.tier)).toEqual(["C"]);

    const beforeMove = [
      rec(C_XL, "q:xl:move", 1, {
        topIds: ["xl:antibiotic:en", "xl:antibiotic:near", "xl:antibiotic:de"],
        goldIds: ["xl:antibiotic:en"],
        route: "routed_fast",
      }),
    ];
    const afterMove = [
      rec(C_XL, "q:xl:move", 0.63093, {
        topIds: ["xl:cardiac:de", "xl:antibiotic:en", "xl:antibiotic:near"],
        goldIds: ["xl:antibiotic:en"],
        route: "escalated",
      }),
    ];
    const moved = analyzeRankInversions(beforeMove, afterMove, "crosslingual_semantic");
    expect(moved.summary.inversions).toBe(1);
    expect(moved.summary.exactRank1Rank2Swaps).toBe(0);
    expect(moved.summary.goldRank1ToRank2Inversions).toBe(1);
    const finding = moved.inversions[0];
    expect(finding?.inversionKind).toBe("gold_rank1_to_rank2");
    expect(finding?.sameTopicDistractor).toBe(false);
    expect(finding?.promotedId).toBe("xl:cardiac:de");
    expect(finding?.routeClass).toBe("escalated");
    expect(finding?.beforeRoute).toBe("routed_fast");
    expect(finding?.afterRoute).toBe("escalated");
  });

  test("classifies Recall@5 loss and no-inversion / no-pair verdicts", () => {
    const beforeLoss = [
      rec(C_XL, "q:xl:loss", 1, {
        topIds: ["xl:a:en", "xl:a:near", "xl:a:de"],
        goldIds: ["xl:a:en"],
      }),
    ];
    const afterLoss = [
      rec(C_XL, "q:xl:loss", 0, {
        topIds: ["xl:a:near", "xl:a:de", "xl:b:en", "xl:b:de", "xl:c:en", "xl:a:en"],
        goldIds: ["xl:a:en"],
      }),
    ];
    const loss = analyzeRankInversions(beforeLoss, afterLoss);
    // No exact rank-1↔2 swap, but Recall@5 fell: the verdict must name the recall loss.
    expect(loss.summary.inversions).toBe(0);
    expect(loss.summary.recallAt5StayedFull).toBe(false);
    expect(loss.summary.recallAt5DroppedQueries).toBe(1);
    expect(loss.verdict).toBe("recall_loss");

    const noMove = analyzeRankInversions(
      [rec(C_XL, "q:xl:same", 1, { topIds: ["xl:a:en", "xl:a:de"], goldIds: ["xl:a:en"] })],
      [rec(C_XL, "q:xl:same", 1, { topIds: ["xl:a:en", "xl:a:de"], goldIds: ["xl:a:en"] })],
    );
    expect(noMove.summary.inversions).toBe(0);
    expect(noMove.verdict).toBe("no_inversions");
    expect(noMove.summary.recallAt5StayedFull).toBe(true);

    const noPairs = analyzeRankInversions(
      [rec(C_XL, "q:xl:only-before", 1)],
      [rec(C_XL, "q:xl:only-after", 1)],
      "crosslingual_semantic",
    );
    expect(noPairs.records.matched).toBe(0);
    expect(noPairs.records.missingInAfter).toBe(1);
    expect(noPairs.records.missingInBefore).toBe(1);
    expect(noPairs.verdict).toBe("no_pairs");
  });

  test("rejects duplicate keys and malformed suites", () => {
    const duplicate = [
      rec(C_XL, "q:xl:dup", 1),
      rec(C_XL, "q:xl:dup", 1),
    ];
    expect(() => analyzeRankInversions(duplicate, duplicate)).toThrow(/duplicate/);
    expect(() =>
      analyzeRankInversions([rec("bad-suite", "q1", 1)], [rec("bad-suite", "q1", 1)]),
    ).toThrow(/must be/);
  });
});

/* ------------------------------------------------------------ vector tests */

interface VectorFixtureRow {
  id: string;
  embedderId?: string;
  dim?: number;
  vector: number[];
  binary?: Uint8Array;
  int8?: Uint8Array;
  contentHash?: string;
}

function floatBytes(vector: readonly number[]): Uint8Array {
  const array = new Float32Array(vector);
  return new Uint8Array(array.buffer, array.byteOffset, array.byteLength);
}

function bytesPattern(fill: number, length = 4): Uint8Array {
  return Uint8Array.from({ length }, (_, index) => (fill + index) % 256);
}

function createSnapshot(
  path: string,
  rows: readonly VectorFixtureRow[],
  options: { table?: "vectors" | "evidence_vectors"; withEvidence?: boolean } = {},
): void {
  const table = options.table ?? "vectors";
  const withEvidence = options.withEvidence ?? true;
  const db = new Database(path);
  try {
    if (withEvidence) {
      db.exec("CREATE TABLE evidence (id TEXT PRIMARY KEY, content_hash TEXT)");
      const insertEvidence = db.prepare("INSERT INTO evidence (id, content_hash) VALUES (?, ?)");
      for (const row of rows) {
        insertEvidence.run(row.id, row.contentHash ?? `hash:${row.id}`);
      }
    }
    if (table === "vectors") {
      db.exec(
        `CREATE TABLE vectors (
          owner_id TEXT PRIMARY KEY,
          owner_type TEXT NOT NULL,
          embedder_id TEXT NOT NULL,
          dim INTEGER NOT NULL,
          binary BLOB NOT NULL,
          int8 BLOB NOT NULL,
          float BLOB NOT NULL
        )`,
      );
      const insert = db.prepare(
        "INSERT INTO vectors (owner_id, owner_type, embedder_id, dim, binary, int8, float) VALUES (?, ?, ?, ?, ?, ?, ?)",
      );
      for (const row of rows) {
        const dim = row.dim ?? row.vector.length;
        insert.run(
          row.id,
          "evidence",
          row.embedderId ?? "openai-compatible:test-embed",
          dim,
          row.binary ?? bytesPattern(1),
          row.int8 ?? bytesPattern(2),
          floatBytes(row.vector),
        );
        // A belief row shares the table space and must never be compared as evidence.
        insert.run(
          `${row.id}:belief`,
          "belief",
          row.embedderId ?? "openai-compatible:test-embed",
          dim,
          bytesPattern(9),
          bytesPattern(9),
          floatBytes(row.vector.map((value) => value * 0.5)),
        );
      }
    } else {
      db.exec(
        `CREATE TABLE evidence_vectors (
          evidence_id TEXT PRIMARY KEY,
          embedder_id TEXT NOT NULL,
          dim INTEGER NOT NULL,
          binary BLOB NOT NULL,
          int8 BLOB NOT NULL,
          float BLOB NOT NULL
        )`,
      );
      const insert = db.prepare(
        "INSERT INTO evidence_vectors (evidence_id, embedder_id, dim, binary, int8, float) VALUES (?, ?, ?, ?, ?, ?)",
      );
      for (const row of rows) {
        insert.run(
          row.id,
          row.embedderId ?? "openai-compatible:test-embed",
          row.dim ?? row.vector.length,
          row.binary ?? bytesPattern(1),
          row.int8 ?? bytesPattern(2),
          floatBytes(row.vector),
        );
      }
    }
  } finally {
    db.close();
  }
}

describe("inspectCrosslingualVectors — read-only SQLite comparison", () => {
  test("byte-identical snapshots report zero drift", () => {
    const dir = mkdtempSync(join(tmpdir(), "xl-diag-"));
    try {
      const beforePath = join(dir, "before.sqlite");
      const afterPath = join(dir, "after.sqlite");
      const rows: VectorFixtureRow[] = [
        { id: "xl:a:en", vector: [1, 0, 0, 0] },
        { id: "xl:a:de", vector: [0, 1, 0, 0] },
        { id: "xl:b:en", vector: [0, 0, 1, 0] },
      ];
      createSnapshot(beforePath, rows);
      createSnapshot(afterPath, rows);
      const report = inspectCrosslingualVectors(beforePath, afterPath);
      expect(report.status).toBe("byte-identical");
      expect(report.vectorTable).toBe("vectors");
      expect(report.commonVectors).toBe(3);
      expect(report.onlyBefore).toBe(0);
      expect(report.onlyAfter).toBe(0);
      expect(report.byteIdenticalRows).toBe(3);
      expect(report.driftedRows).toBe(0);
      expect(report.embedderMismatchRows).toBe(0);
      expect(report.dimMismatchRows).toBe(0);
      expect(report.minCosine).toBe(1);
      expect(report.medianCosine).toBe(1);
      expect(report.meanCosine).toBe(1);
      expect(report.maxCosineDrift).toBe(0);
      expect(report.maxL2Distance).toBe(0);
      expect(report.maxAbsDiff).toBe(0);
      expect(report.evidenceCommonIds).toBe(3);
      expect(report.evidenceContentHashMismatches).toBe(0);
      expect(report.drifted).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("detects small vector drift, only-before rows and content-hash mismatch", () => {
    const dir = mkdtempSync(join(tmpdir(), "xl-diag-"));
    try {
      const beforePath = join(dir, "before.sqlite");
      const afterPath = join(dir, "after.sqlite");
      const base: VectorFixtureRow[] = [
        { id: "xl:same:en", vector: [1, 0, 0, 0] },
        { id: "xl:same:de", vector: [0, 1, 0, 0] },
        { id: "xl:drift:en", vector: [0.8, 0.6, 0, 0] },
        { id: "xl:only:before", vector: [0, 0, 0, 1] },
      ];
      const after: VectorFixtureRow[] = [
        { id: "xl:same:en", vector: [1, 0, 0, 0] },
        { id: "xl:same:de", vector: [0, 1, 0, 0] },
        {
          id: "xl:drift:en",
          vector: [0.8004, 0.5999, 0, 0],
          contentHash: "hash:changed",
        },
        { id: "xl:only:after", vector: [0, 0, 1, 0] },
      ];
      createSnapshot(beforePath, base);
      createSnapshot(afterPath, after);
      const report = inspectCrosslingualVectors(beforePath, afterPath);
      expect(report.status).toBe("drifted");
      expect(report.commonVectors).toBe(3);
      expect(report.onlyBefore).toBe(1);
      expect(report.onlyAfter).toBe(1);
      expect(report.byteIdenticalRows).toBe(2);
      expect(report.driftedRows).toBe(1);
      expect(report.embedderMismatchRows).toBe(0);
      expect(report.dimMismatchRows).toBe(0);
      expect(report.minCosine).toBeLessThan(1);
      expect(report.minCosine).toBeGreaterThan(0.9999);
      expect(report.maxCosineDrift).toBeGreaterThan(0);
      expect(report.maxL2Distance).toBeGreaterThan(0);
      expect(report.maxAbsDiff).toBeGreaterThan(0);
      expect(report.evidenceCommonIds).toBe(3);
      expect(report.evidenceContentHashMismatches).toBe(1);
      expect(report.drifted).toHaveLength(1);
      const row = report.drifted[0];
      expect(row?.evidenceId).toBe("xl:drift:en");
      expect(row?.floatBytesEqual).toBe(false);
      expect(row?.cosine).toBeLessThan(1);
      expect(row?.cosine).toBeGreaterThan(0.9999);
      expect(row?.l2Distance).toBeGreaterThan(0);
      expect(row?.beforeEmbedderId).toBe("openai-compatible:test-embed");
      expect(row?.afterEmbedderId).toBe("openai-compatible:test-embed");
      // The synthetic belief rows must never enter the evidence comparison.
      expect(report.drifted.some((entry) => entry.evidenceId.includes(":belief"))).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("supports the dedicated evidence_vectors table and flags embedder/dim mismatches", () => {
    const dir = mkdtempSync(join(tmpdir(), "xl-diag-"));
    try {
      const beforePath = join(dir, "before.sqlite");
      const afterPath = join(dir, "after.sqlite");
      const rows: VectorFixtureRow[] = [
        { id: "xl:a:en", vector: [1, 0, 0, 0], embedderId: "embedder-v1" },
      ];
      createSnapshot(beforePath, rows, { table: "evidence_vectors" });
      createSnapshot(
        afterPath,
        [
          { id: "xl:a:en", vector: [1, 0, 0, 0], embedderId: "embedder-v1" },
          { id: "xl:a:de", vector: [0, 1, 0, 0], embedderId: "embedder-v1" },
        ],
        { table: "evidence_vectors" },
      );
      const identical = inspectCrosslingualVectors(beforePath, beforePath);
      expect(identical.status).toBe("byte-identical");
      expect(identical.vectorTable).toBe("evidence_vectors");
      expect(identical.commonVectors).toBe(1);

      const mismatchPath = join(dir, "mismatch.sqlite");
      createSnapshot(
        mismatchPath,
        [{ id: "xl:a:en", vector: [1, 0, 0, 0], embedderId: "embedder-v2" }],
        { table: "evidence_vectors" },
      );
      const embedderMismatch = inspectCrosslingualVectors(beforePath, mismatchPath);
      expect(embedderMismatch.status).toBe("embedder-mismatch");
      expect(embedderMismatch.embedderMismatchRows).toBe(1);
      expect(embedderMismatch.byteIdenticalRows).toBe(1);
      expect(embedderMismatch.drifted).toHaveLength(1);
      expect(embedderMismatch.drifted[0]?.beforeEmbedderId).toBe("embedder-v1");
      expect(embedderMismatch.drifted[0]?.afterEmbedderId).toBe("embedder-v2");

      const dimPath = join(dir, "dim.sqlite");
      createSnapshot(
        dimPath,
        [{ id: "xl:a:en", vector: [1, 0], embedderId: "embedder-v1" }],
        { table: "evidence_vectors" },
      );
      const dimMismatch = inspectCrosslingualVectors(beforePath, dimPath);
      expect(dimMismatch.status).toBe("dim-mismatch");
      expect(dimMismatch.dimMismatchRows).toBe(1);
      expect(dimMismatch.driftedRows).toBe(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("reports no common vectors and rejects missing files/tables", () => {
    const dir = mkdtempSync(join(tmpdir(), "xl-diag-"));
    try {
      const beforePath = join(dir, "before.sqlite");
      const afterPath = join(dir, "after.sqlite");
      createSnapshot(beforePath, [{ id: "xl:a:en", vector: [1, 0] }]);
      createSnapshot(afterPath, [{ id: "xl:b:en", vector: [1, 0] }]);
      const none = inspectCrosslingualVectors(beforePath, afterPath);
      expect(none.status).toBe("no-common-vectors");
      expect(none.commonVectors).toBe(0);
      expect(none.onlyBefore).toBe(1);
      expect(none.onlyAfter).toBe(1);
      expect(none.minCosine).toBeNull();
      expect(none.medianCosine).toBeNull();
      expect(none.meanCosine).toBeNull();
      expect(none.maxCosineDrift).toBeNull();
      expect(none.maxL2Distance).toBeNull();
      expect(none.drifted).toEqual([]);

      expect(() => inspectCrosslingualVectors(join(dir, "missing.sqlite"), beforePath)).toThrow(
        /does not exist/,
      );
      const emptyPath = join(dir, "empty.sqlite");
      const db = new Database(emptyPath);
      db.exec("CREATE TABLE unrelated (id TEXT PRIMARY KEY)");
      db.close();
      expect(() => inspectCrosslingualVectors(emptyPath, beforePath)).toThrow(
        /no evidence_vectors or vectors table/,
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

/* -------------------------------------------------------------- rendering */

describe("public-safe Markdown rendering", () => {
  const { before, after } = makeCliQueryFixtures();
  const analysis = analyzeRankInversions(before, after, "crosslingual_semantic");
  const vectorReport: CrosslingualVectorReport = {
    status: "drifted",
    vectorTable: "vectors",
    commonVectors: 45,
    onlyBefore: 0,
    onlyAfter: 0,
    byteIdenticalRows: 38,
    driftedRows: 7,
    embedderMismatchRows: 0,
    dimMismatchRows: 0,
    minCosine: 0.9998804,
    medianCosine: 1,
    meanCosine: 0.999981,
    maxCosineDrift: 0.0001196,
    maxL2Distance: 0.0155,
    maxAbsDiff: 0.0021,
    evidenceCommonIds: 45,
    evidenceContentHashMismatches: 0,
    drifted: [
      {
        evidenceId: "xl:cardiac:en",
        beforeEmbedderId: "openai-compatible:qwen3-vl-embedding-2b",
        afterEmbedderId: "openai-compatible:qwen3-vl-embedding-2b",
        beforeDim: 2048,
        afterDim: 2048,
        floatBytesEqual: false,
        binaryBytesEqual: false,
        int8BytesEqual: false,
        cosine: 0.999925083,
        l2Distance: 0.012,
        maxAbsDiff: 0.0017,
        beforeNorm: 1,
        afterNorm: 1,
      },
    ],
  };

  test("renders analysis findings, tier separation, route correlation and vector section", () => {
    const markdown = renderCrosslingualDiagnosticsMarkdown(analysis, vectorReport);
    expect(markdown).toContain("# Cross-Lingual Rank-Inversion Diagnostics");
    expect(markdown).toContain("Suite filter: `crosslingual_semantic`");
    expect(markdown).toContain("**rank_inversion_only**");
    expect(markdown).toContain("## Per-tier inversion summary");
    expect(markdown).toMatch(/\| \*\*C\*\* \| 4 \| 3 \|/);
    expect(markdown).toMatch(/\| \*\*D\*\* \| 5 \| 4 \|/);
    expect(markdown).toContain("routed_fast 4 · escalated 0 · unknown 3");
    expect(markdown).toContain("## Detected rank inversions");
    expect(markdown).toContain("`q:xl:antibiotic:de`");
    expect(markdown).toContain("same-topic distractor yes");
    expect(markdown).toContain("xl:antibiotic:en");
    expect(markdown).toContain("xl:antibiotic:de");
    expect(markdown).toContain("Recall@5 stayed 100%: yes");
    expect(markdown).toContain("## Stored evidence-vector comparison");
    expect(markdown).toContain("Status: **drifted**");
    expect(markdown).toContain("`xl:cardiac:en`");
    expect(markdown).toContain("38 byte-identical, 7 drifted");
  });

  test("rendered Markdown is public-safe (no machine paths, URLs or credentials)", () => {
    const markdown = renderCrosslingualDiagnosticsMarkdown(analysis, vectorReport);
    expect(markdown).not.toMatch(/\/(?:home|Users|root|tmp)\//u);
    expect(markdown).not.toMatch(/https?:\/\//u);
    expect(markdown).not.toMatch(/[A-Za-z]:\\/u);
    expect(markdown).not.toContain("/Tokens");
    const vectorOnly = renderCrosslingualVectorMarkdown(vectorReport);
    expect(vectorOnly).toContain("## Stored evidence-vector comparison");
    expect(vectorOnly).not.toMatch(/\/(?:home|Users|root|tmp)\//u);
  });
});

/* ------------------------------------------------------------------- CLI */

describe("CLI argument parsing and end-to-end runner", () => {
  test("parses flags, defaults the cross-lingual filter and validates pairs", () => {
    const parsed = parseCrosslingualCliArgs([
      "--before-queries",
      "b.json",
      "--after-queries",
      "a.json",
      "--before-sqlite",
      "b.sqlite",
      "--after-sqlite",
      "a.sqlite",
      "--out",
      "report.md",
      "--json",
    ]);
    expect(parsed.beforeQueries).toBe("b.json");
    expect(parsed.afterQueries).toBe("a.json");
    expect(parsed.beforeSqlite).toBe("b.sqlite");
    expect(parsed.afterSqlite).toBe("a.sqlite");
    expect(parsed.suite).toBe("crosslingual_semantic");
    expect(parsed.out).toBe("report.md");
    expect(parsed.json).toBe(true);

    expect(parseCrosslingualCliArgs(["--before-sqlite", "b", "--after-sqlite", "a"]).suite).toBe(
      "crosslingual_semantic",
    );
    expect(
      parseCrosslingualCliArgs([
        "--before-queries",
        "b.json",
        "--after-queries",
        "a.json",
        "--suite",
        "all",
      ]).suite,
    ).toBeNull();
    expect(() => parseCrosslingualCliArgs([])).toThrow(/Usage:/);
    expect(() => parseCrosslingualCliArgs(["--before-queries", "b.json"])).toThrow(/together/);
    expect(() => parseCrosslingualCliArgs(["--before-sqlite", "b.sqlite"])).toThrow(/together/);
    expect(() => parseCrosslingualCliArgs(["--bogus", "x"])).toThrow(/Unknown argument/);
    expect(() => parseCrosslingualCliArgs(["--out"])).toThrow(/requires a value/);
  });

  test("runs analysis + vector inspection and writes public-safe JSON/Markdown", () => {
    const dir = mkdtempSync(join(tmpdir(), "xl-diag-cli-"));
    try {
      const { before, after } = makeCliQueryFixtures();
      const beforeQueriesPath = join(dir, "before-queries.json");
      const afterQueriesPath = join(dir, "after-queries.json");
      writeFileSync(beforeQueriesPath, JSON.stringify(before), "utf8");
      writeFileSync(afterQueriesPath, JSON.stringify(after), "utf8");
      const beforeSqlitePath = join(dir, "before.sqlite");
      const afterSqlitePath = join(dir, "after.sqlite");
      const rows: VectorFixtureRow[] = [
        { id: "xl:a:en", vector: [1, 0, 0, 0] },
        { id: "xl:a:de", vector: [0, 1, 0, 0] },
      ];
      createSnapshot(beforeSqlitePath, rows);
      createSnapshot(afterSqlitePath, rows);
      const outBase = join(dir, "crosslingual-report.md");

      const output = runCrosslingualDiagCli([
        "--before-queries",
        beforeQueriesPath,
        "--after-queries",
        afterQueriesPath,
        "--before-sqlite",
        beforeSqlitePath,
        "--after-sqlite",
        afterSqlitePath,
        "--out",
        outBase,
      ]);
      expect(output.analysis?.verdict).toBe("rank_inversion_only");
      expect(output.analysis?.summary.inversions).toBe(7);
      expect(output.vectors?.status).toBe("byte-identical");
      expect(output.markdown).toContain("## Detected rank inversions");
      expect(output.markdown).toContain("## Stored evidence-vector comparison");
      expect(output.written?.markdownPath).toBe(outBase);
      expect(output.written?.jsonPath).toBe(outBase.replace(/\.md$/u, ".json"));
      expect(existsSync(output.written?.markdownPath ?? "")).toBe(true);
      expect(existsSync(output.written?.jsonPath ?? "")).toBe(true);
      const writtenMd = readFileSync(output.written?.markdownPath ?? "", "utf8");
      expect(writtenMd).toContain("rank_inversion_only");
      const writtenJson = JSON.parse(readFileSync(output.written?.jsonPath ?? "", "utf8")) as {
        analysis?: { summary?: { inversions?: number } };
        vectors?: { status?: string };
      };
      expect(writtenJson.analysis?.summary?.inversions).toBe(7);
      expect(writtenJson.vectors?.status).toBe("byte-identical");
      expect(output.markdown).not.toMatch(/\/(?:home|Users|root|tmp)\//u);
      expect(output.json).not.toMatch(/\/(?:home|Users|root|tmp)\//u);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("supports vector-only runs and object-wrapped query dumps", () => {
    const dir = mkdtempSync(join(tmpdir(), "xl-diag-cli-"));
    try {
      const beforePath = join(dir, "before.sqlite");
      const afterPath = join(dir, "after.sqlite");
      const rows: VectorFixtureRow[] = [{ id: "xl:a:en", vector: [1, 0] }];
      createSnapshot(beforePath, rows);
      createSnapshot(afterPath, rows);
      const vectorOnly = runCrosslingualDiagCli([
        "--before-sqlite",
        beforePath,
        "--after-sqlite",
        afterPath,
      ]);
      expect(vectorOnly.analysis).toBeUndefined();
      expect(vectorOnly.vectors?.status).toBe("byte-identical");
      expect(vectorOnly.markdown).toContain("# Cross-Lingual Rank-Inversion Diagnostics");
      expect(vectorOnly.markdown).toContain("## Stored evidence-vector comparison");

      const { before, after } = makeCliQueryFixtures();
      const beforeWrapPath = join(dir, "before-wrap.json");
      const afterWrapPath = join(dir, "after-wrap.json");
      writeFileSync(beforeWrapPath, JSON.stringify({ records: before }), "utf8");
      writeFileSync(afterWrapPath, JSON.stringify({ queries: after }), "utf8");
      const wrapped = runCrosslingualDiagCli([
        "--before-queries",
        beforeWrapPath,
        "--after-queries",
        afterWrapPath,
        "--suite",
        "all",
      ]);
      expect(wrapped.analysis?.suiteFilter).toBeNull();
      expect(wrapped.analysis?.summary.inversions).toBe(8);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
