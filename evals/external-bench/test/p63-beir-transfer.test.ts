/**
 * Tests for the multi-corpus BEIR transfer protocol:
 *   - official BEIR directory loading for SciFact, NFCorpus, unseen third
 *     corpora (FiQA, ArguAna, TREC-COVID, CQADupStack) and unknown ids;
 *   - explicit `unmeasured` + missing-corpus reason for absent/incomplete
 *     corpora, with zero fixture fallback;
 *   - exact stage attribution (nDCG@10, Recall@10/100, MRR@10, zero-hit
 *     counts, both-zero comparator counts);
 *   - exact discovery vs within-positive reranking nDCG@10 decomposition;
 *   - exact paired wins/losses/ties, two-sided sign test, seeded bootstrap
 *     CI (seed 42, resamples 2000) and latency telemetry.
 */

import { afterAll, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  CQADUPSTACK_SUBFORUMS,
  bootstrapMeanCi95,
  compareBeirPairedScores,
  computeBeirMetrics,
  computeBm25Rankings,
  exactTwoSidedSignTestP,
  type BeirQrel,
} from "../src/beir.ts";
import {
  P63_BEIR_TRANSFER_SCHEMA,
  P63_DEFAULT_BOOTSTRAP_RESAMPLES,
  P63_DEFAULT_BOOTSTRAP_SEED,
  P63_DEFAULT_TRANSFER_CORPORA,
  compareBeirTransferArms,
  computeArmStageAttribution,
  createBm25TransferArm,
  decomposeNdcg10Delta,
  evaluateBeirTransferCorpus,
  findCorpusTransferResult,
  findTransferComparison,
  loadBeirTransferCorpus,
  resolveBeirTransferCacheRoot,
  runBeirTransferProtocol,
  type P63ArmRankContext,
  type P63TransferArm,
} from "../src/p63-beir-transfer.ts";

const TMP_ROOT = existsSync("/tmp/opencode") ? "/tmp/opencode" : tmpdir();
const cleanupDirs: string[] = [];
afterAll(() => {
  while (cleanupDirs.length > 0) {
    const dir = cleanupDirs.pop();
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  }
});

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(TMP_ROOT, prefix));
  cleanupDirs.push(dir);
  return dir;
}

interface FixtureUnit {
  corpus: Array<{ _id: string; title: string; text: string }>;
  queries: Array<{ _id: string; text: string }>;
  qrels: Array<{ queryId: string; docId: string; relevance: number }>;
}

function doc(id: string, text: string, title = id): { _id: string; title: string; text: string } {
  return { _id: id, title, text };
}

function writeBeirFixture(dir: string, unit: FixtureUnit): void {
  mkdirSync(join(dir, "qrels"), { recursive: true });
  writeFileSync(
    join(dir, "corpus.jsonl"),
    `${unit.corpus.map((row) => JSON.stringify(row)).join("\n")}\n`,
    "utf8",
  );
  writeFileSync(
    join(dir, "queries.jsonl"),
    `${unit.queries.map((row) => JSON.stringify(row)).join("\n")}\n`,
    "utf8",
  );
  const qrelsLines = [
    "query-id\tcorpus-id\tscore",
    ...unit.qrels.map((row) => `${row.queryId}\t${row.docId}\t${row.relevance}`),
  ];
  writeFileSync(
    join(dir, "qrels", "test.tsv"),
    `${qrelsLines.join("\n")}\n`,
    "utf8",
  );
}

function smallScifactUnit(): FixtureUnit {
  return {
    corpus: [
      doc("d1", "alpha beta"),
      doc("d2", "beta gamma"),
      doc("d3", "gamma delta"),
      doc("d4", "delta epsilon"),
    ],
    queries: [
      { _id: "q1", text: "alpha beta" },
      { _id: "q2", text: "gamma delta" },
      { _id: "q3", text: "epsilon" },
      { _id: "q4", text: "missing terms" },
    ],
    qrels: [
      { queryId: "q1", docId: "d1", relevance: 1 },
      { queryId: "q1", docId: "d2", relevance: 1 },
      { queryId: "q2", docId: "d3", relevance: 1 },
      { queryId: "q3", docId: "d4", relevance: 1 },
      { queryId: "q4", docId: "d1", relevance: 1 },
    ],
  };
}

function smallNfcorpusUnit(): FixtureUnit {
  return {
    corpus: [
      doc("n1", "protein kinase"),
      doc("n2", "cell membrane"),
      doc("n3", "enzyme catalysis"),
    ],
    queries: [
      { _id: "nq1", text: "protein kinase" },
      { _id: "nq2", text: "enzyme catalysis" },
    ],
    qrels: [
      { queryId: "nq1", docId: "n1", relevance: 1 },
      { queryId: "nq1", docId: "n2", relevance: 1 },
      { queryId: "nq2", docId: "n3", relevance: 1 },
    ],
  };
}

function smallFiqaUnit(): FixtureUnit {
  return {
    corpus: [
      doc("f1", "interest rate"),
      doc("f2", "mortgage loan"),
      doc("f3", "inflation"),
    ],
    queries: [
      { _id: "fq1", text: "mortgage loan" },
      { _id: "fq2", text: "inflation" },
    ],
    qrels: [
      { queryId: "fq1", docId: "f1", relevance: 1 },
      { queryId: "fq1", docId: "f2", relevance: 1 },
      { queryId: "fq2", docId: "f3", relevance: 1 },
    ],
  };
}

const FILLERS = Array.from({ length: 14 }, (_, index) => `f${String(index + 1).padStart(2, "0")}`);

function attributionFixture(): FixtureUnit {
  return {
    corpus: [
      doc("r1", "alpha beta"),
      doc("r2", "beta gamma"),
      doc("r3", "delta epsilon"),
      doc("r4", "zeta eta"),
      ...FILLERS.map((id, index) => doc(id, `filler document ${index + 1}`)),
    ],
    queries: [
      { _id: "q1", text: "alpha beta" },
      { _id: "q2", text: "delta epsilon" },
      { _id: "q3", text: "zeta eta" },
    ],
    qrels: [
      { queryId: "q1", docId: "r1", relevance: 1 },
      { queryId: "q1", docId: "r2", relevance: 1 },
      { queryId: "q2", docId: "r3", relevance: 1 },
      { queryId: "q3", docId: "r4", relevance: 1 },
    ],
  };
}

function qrelsRecord(unit: FixtureUnit): Record<string, Record<string, number>> {
  const record: Record<string, Record<string, number>> = {};
  for (const row of unit.qrels) {
    const docs = record[row.queryId] ?? {};
    docs[row.docId] = Math.max(docs[row.docId] ?? 0, row.relevance);
    record[row.queryId] = docs;
  }
  return record;
}

/* ------------------------------------------------------------------------- */
/* Loading and unmeasured handling                                           */
/* ------------------------------------------------------------------------- */

describe("multi-corpus BEIR loading", () => {
  test("loads scifact, nfcorpus, unseen third corpora and unknown ids from official layout", async () => {
    const root = tempDir("p63-beir-load-");
    const dirs: Record<string, string> = {
      scifact: join(root, "scifact"),
      nfcorpus: join(root, "nfcorpus"),
      fiqa: join(root, "fiqa"),
      arguana: join(root, "arguana"),
      "custom-unseen": join(root, "custom-unseen"),
    };
    writeBeirFixture(dirs.scifact!, smallScifactUnit());
    writeBeirFixture(dirs.nfcorpus!, smallNfcorpusUnit());
    writeBeirFixture(dirs.fiqa!, smallFiqaUnit());
    writeBeirFixture(dirs.arguana!, smallFiqaUnit());
    writeBeirFixture(dirs["custom-unseen"]!, smallFiqaUnit());

    for (const [corpusId, unit] of [
      ["scifact", smallScifactUnit()],
      ["nfcorpus", smallNfcorpusUnit()],
      ["fiqa", smallFiqaUnit()],
      ["arguana", smallFiqaUnit()],
    ] as const) {
      const loaded = await loadBeirTransferCorpus({ corpusId, cacheRoot: root });
      expect(loaded.status).toBe("measured");
      if (loaded.status !== "measured") throw new Error("expected measured");
      expect(loaded.corpusId).toBe(corpusId);
      expect(loaded.origin).toBe("external");
      expect(loaded.fixtureFallbackUsed).toBe(false);
      expect(loaded.reason).toBeNull();
      expect(loaded.reasonCode).toBeNull();
      expect(loaded.missingFiles).toEqual([]);
      expect(loaded.datasetDir).toBe(dirs[corpusId]!);
      expect(loaded.counts).toEqual({
        documents: unit.corpus.length,
        queries: unit.queries.length,
        queryRows: unit.queries.length,
        qrels: unit.qrels.length,
      });
      expect(loaded.officialMetadata.knownDatasetId).toBe(corpusId);
      expect(loaded.officialMetadata.countsMatchOfficial).toBe(false);
      expect(loaded.loaded.contentSha256).toMatch(/^[0-9a-f]{64}$/u);
      expect(loaded.loaded.splitHash).toMatch(/^[0-9a-f]{64}$/u);
      expect(loaded.loaded.metadata?.id).toBe(corpusId);
    }

    const unknown = await loadBeirTransferCorpus({
      corpusId: "custom-unseen",
      cacheRoot: root,
    });
    expect(unknown.status).toBe("measured");
    if (unknown.status !== "measured") throw new Error("expected measured");
    expect(unknown.officialMetadata).toEqual({
      knownDatasetId: null,
      name: null,
      accessStatus: null,
      expectedDocuments: null,
      expectedQueries: null,
      countsMatchOfficial: null,
    });
    expect(unknown.loaded.datasetId).toBe("custom-unseen");

    // Nested extraction layout `<datasetDir>/<corpusId>/...` is discovered.
    const nestedRoot = tempDir("p63-beir-nested-");
    writeBeirFixture(join(nestedRoot, "fiqa"), smallFiqaUnit());
    const nested = await loadBeirTransferCorpus({
      corpusId: "fiqa",
      datasetDir: nestedRoot,
    });
    expect(nested.status).toBe("measured");
    if (nested.status === "measured") {
      expect(nested.datasetDir).toBe(join(nestedRoot, "fiqa"));
    }
  });

  test("resolves cache root from CORTEX_BENCH_CACHE_DIR and explicit override", async () => {
    const envRoot = tempDir("p63-beir-env-");
    expect(resolveBeirTransferCacheRoot({ CORTEX_BENCH_CACHE_DIR: envRoot })).toBe(envRoot);
    expect(resolveBeirTransferCacheRoot({})).toContain(join(".local", "state", "cortex-bench-cache"));

    const absent = await loadBeirTransferCorpus({
      corpusId: "fiqa",
      env: { CORTEX_BENCH_CACHE_DIR: envRoot },
    });
    expect(absent.status).toBe("unmeasured");
    if (absent.status !== "unmeasured") throw new Error("expected unmeasured");
    expect(absent.reasonCode).toBe("missing_corpus_directory");
    expect(absent.requestedDir).toBe(join(envRoot, "fiqa"));
    expect(absent.fixtureFallbackUsed).toBe(false);

    writeBeirFixture(join(envRoot, "fiqa"), smallFiqaUnit());
    const present = await loadBeirTransferCorpus({
      corpusId: "fiqa",
      env: { CORTEX_BENCH_CACHE_DIR: envRoot },
    });
    expect(present.status).toBe("measured");
  });

  test("absent corpus is explicitly unmeasured with missing-corpus reason, never a fixture", async () => {
    const root = tempDir("p63-beir-missing-");
    const absent = await loadBeirTransferCorpus({ corpusId: "scifact", cacheRoot: root });
    expect(absent.status).toBe("unmeasured");
    if (absent.status !== "unmeasured") throw new Error("expected unmeasured");
    expect(absent.loaded).toBeNull();
    expect(absent.counts).toBeNull();
    expect(absent.reasonCode).toBe("missing_corpus_directory");
    expect(absent.reason).toMatch(/missing_corpus_directory/u);
    expect(absent.reason).toContain(join(root, "scifact"));
    expect(absent.missingFiles).toEqual(["corpus.jsonl", "queries.jsonl", "qrels/test.tsv"]);
    expect(absent.fixtureFallbackUsed).toBe(false);
    expect(absent.origin).toBe("external");
    expect(absent.datasetDir).toBeNull();

    // Incomplete directory: only corpus.jsonl present.
    mkdirSync(join(root, "fiqa", "qrels"), { recursive: true });
    writeFileSync(
      join(root, "fiqa", "corpus.jsonl"),
      `${smallFiqaUnit().corpus.map((row) => JSON.stringify(row)).join("\n")}\n`,
      "utf8",
    );
    const partial = await loadBeirTransferCorpus({ corpusId: "fiqa", cacheRoot: root });
    expect(partial.status).toBe("unmeasured");
    if (partial.status !== "unmeasured") throw new Error("expected unmeasured");
    expect(partial.reasonCode).toBe("missing_corpus_files");
    expect(partial.reason).toMatch(/missing_corpus_files/u);
    expect(partial.missingFiles).toEqual(["queries.jsonl", "qrels/test.tsv"]);
    expect(partial.loaded).toBeNull();

    // Directory path that is a file, not a directory.
    const fileCase = tempDir("p63-beir-file-");
    writeFileSync(join(fileCase, "scifact"), "not a directory", "utf8");
    const notDir = await loadBeirTransferCorpus({ corpusId: "scifact", cacheRoot: fileCase });
    expect(notDir.status).toBe("unmeasured");
    if (notDir.status === "unmeasured") {
      expect(notDir.reasonCode).toBe("corpus_path_not_directory");
    }

    // Empty corpus, and qrels that judge no known query.
    const emptyRoot = tempDir("p63-beir-empty-");
    mkdirSync(join(emptyRoot, "scifact", "qrels"), { recursive: true });
    writeFileSync(join(emptyRoot, "scifact", "corpus.jsonl"), "", "utf8");
    writeFileSync(
      join(emptyRoot, "scifact", "queries.jsonl"),
      `${JSON.stringify({ _id: "q1", text: "alpha" })}\n`,
      "utf8",
    );
    writeFileSync(join(emptyRoot, "scifact", "qrels", "test.tsv"), "q1\td1\t1\n", "utf8");
    const empty = await loadBeirTransferCorpus({ corpusId: "scifact", cacheRoot: emptyRoot });
    expect(empty.status).toBe("unmeasured");
    if (empty.status === "unmeasured") expect(empty.reasonCode).toBe("empty_corpus");

    const orphanQrelsRoot = tempDir("p63-beir-orphan-");
    writeBeirFixture(join(orphanQrelsRoot, "scifact"), {
      corpus: [doc("d1", "alpha")],
      queries: [{ _id: "q-known", text: "alpha" }],
      qrels: [{ queryId: "q-unknown", docId: "d1", relevance: 1 }],
    });
    const orphan = await loadBeirTransferCorpus({
      corpusId: "scifact",
      cacheRoot: orphanQrelsRoot,
    });
    expect(orphan.status).toBe("unmeasured");
    if (orphan.status === "unmeasured") {
      expect(orphan.reasonCode).toBe("no_judged_queries");
    }
  });

  test("optional official-count enforcement reports the expected metadata counts", async () => {
    const root = tempDir("p63-beir-counts-");
    writeBeirFixture(join(root, "scifact"), smallScifactUnit());
    const lenient = await loadBeirTransferCorpus({ corpusId: "scifact", cacheRoot: root });
    expect(lenient.status).toBe("measured");

    const strict = await loadBeirTransferCorpus({
      corpusId: "scifact",
      cacheRoot: root,
      requireOfficialCounts: true,
    });
    expect(strict.status).toBe("unmeasured");
    if (strict.status !== "unmeasured") throw new Error("expected unmeasured");
    expect(strict.reasonCode).toBe("official_count_mismatch");
    expect(strict.reason).toContain("5183");
    expect(strict.reason).toContain("300");
    expect(strict.officialMetadata.expectedDocuments).toBe(5183);
    expect(strict.officialMetadata.expectedQueries).toBe(300);
  });

  test("CQADupStack official subforum layout is loadable and reports missing subforum files", async () => {
    const root = tempDir("p63-beir-cq-");
    for (const subforum of CQADUPSTACK_SUBFORUMS) {
      writeBeirFixture(join(root, "cqadupstack", subforum), {
        corpus: [doc(`${subforum}-doc`, "alpha beta")],
        queries: [{ _id: `${subforum}-q`, text: "alpha beta" }],
        qrels: [{ queryId: `${subforum}-q`, docId: `${subforum}-doc`, relevance: 1 }],
      });
    }
    const loaded = await loadBeirTransferCorpus({ corpusId: "cqadupstack", cacheRoot: root });
    expect(loaded.status).toBe("measured");
    if (loaded.status !== "measured") throw new Error("expected measured");
    expect(loaded.loaded.isCqadupstack).toBe(true);
    expect(loaded.loaded.units).toHaveLength(CQADUPSTACK_SUBFORUMS.length);
    expect(loaded.counts?.documents).toBe(CQADUPSTACK_SUBFORUMS.length);
    expect(loaded.counts?.queries).toBe(CQADUPSTACK_SUBFORUMS.length);
    expect(loaded.officialMetadata.knownDatasetId).toBe("cqadupstack");

    const evaluation = await evaluateBeirTransferCorpus({
      corpusId: "cqadupstack",
      cacheRoot: root,
      arms: [createBm25TransferArm()],
    });
    expect(evaluation.status).toBe("measured");
    const bm25 = evaluation.arms.bm25;
    expect(bm25).toBeDefined();
    expect(bm25?.unitCount).toBe(CQADUPSTACK_SUBFORUMS.length);
    expect(bm25?.perUnit).toHaveLength(CQADUPSTACK_SUBFORUMS.length);
    expect(bm25?.n).toBe(CQADUPSTACK_SUBFORUMS.length);

    rmSync(join(root, "cqadupstack", "wordpress"), { recursive: true, force: true });
    const partial = await loadBeirTransferCorpus({ corpusId: "cqadupstack", cacheRoot: root });
    expect(partial.status).toBe("unmeasured");
    if (partial.status !== "unmeasured") throw new Error("expected unmeasured");
    expect(partial.reasonCode).toBe("missing_corpus_files");
    expect(partial.missingFiles).toContain("wordpress/corpus.jsonl");
  });

  test("protocol returns explicit unmeasured for absent corpora and never falls back to fixtures", async () => {
    const root = tempDir("p63-beir-protocol-missing-");
    const result = await runBeirTransferProtocol({
      corpora: ["scifact", "nfcorpus", "fiqa"],
      cacheRoot: root,
    });
    expect(result.schema).toBe(P63_BEIR_TRANSFER_SCHEMA);
    expect(result.status).toBe("unmeasured");
    expect(result.fixtureFallbackUsed).toBe(false);
    expect(result.corporaRequested).toBe(3);
    expect(result.corporaMeasured).toBe(0);
    expect(result.measuredCorpusIds).toEqual([]);
    expect(result.unmeasuredCorpusIds).toEqual(["scifact", "nfcorpus", "fiqa"]);
    expect(result.unmeasuredCorpora).toHaveLength(3);
    for (const summary of result.unmeasuredCorpora) {
      expect(summary.reasonCode).toBe("missing_corpus_directory");
      expect(summary.reason).toMatch(/missing_corpus_directory/u);
      expect(summary.missingFiles).toContain("corpus.jsonl");
    }
    for (const corpus of result.corpora) {
      expect(corpus.status).toBe("unmeasured");
      expect(corpus.reasonCode).toBe("missing_corpus_directory");
      expect(corpus.reason).toContain(corpus.requestedDir);
      expect(corpus.dataset).toBeNull();
      expect(corpus.arms).toEqual({});
      expect(corpus.comparisons).toEqual([]);
      expect(corpus.fixtureFallbackUsed).toBe(false);
    }
    expect(result.armMacro).toEqual({});
    expect(result.comparisonMacro).toEqual([]);
    expect(result.baselineArm).toBeNull();
    expect(result.candidateArm).toBeNull();

    // Default corpora have the same explicit unmeasured behavior.
    const defaults = await runBeirTransferProtocol({ cacheRoot: root });
    expect(defaults.unmeasuredCorpusIds).toEqual(
      P63_DEFAULT_TRANSFER_CORPORA.map((spec) => spec.corpusId),
    );
    expect(defaults.status).toBe("unmeasured");
  });
});

/* ------------------------------------------------------------------------- */
/* Stage attribution                                                         */
/* ------------------------------------------------------------------------- */

describe("stage attribution", () => {
  test("computes nDCG@10, Recall@10/100, MRR@10 and zero-hit counts", () => {
    const qrels = {
      q1: { d1: 1, d2: 1 },
      q2: { d3: 1 },
      q3: { d4: 1 },
      q4: { d5: 1 },
    };
    const q4Ranking = [
      ...Array.from({ length: 15 }, (_, index) => `x${index + 1}`),
      "d5",
    ];
    const rankings = {
      q1: ["d1", "d2"],
      q2: ["x1", "x2", "d3"],
      q3: [],
      q4: q4Ranking,
    };
    const stage = computeArmStageAttribution(qrels, rankings);

    expect(stage.n).toBe(4);
    expect(stage.ndcgAt10).toBeCloseTo(0.375, 12);
    expect(stage.recallAt10).toBeCloseTo(0.5, 12);
    expect(stage.recallAt100).toBeCloseTo(0.75, 12);
    expect(stage.mrrAt10).toBeCloseTo(1 / 3, 12);
    expect(stage.zeroHitAt10Count).toBe(2);
    expect(stage.zeroHitAt100Count).toBe(1);
    expect(stage.zeroHitAt10Rate).toBeCloseTo(0.5, 12);
    expect(stage.zeroHitAt100Rate).toBeCloseTo(0.25, 12);
    expect(stage.queriesWithoutPositiveQrels).toBe(0);
    expect(stage.ndcgGainMode).toBe("linear");

    const official = computeBeirMetrics(qrels, rankings, { resamples: 1 });
    expect(stage.ndcgAt10).toBe(official.ndcg_cut_10);
    expect(stage.recallAt10).toBe(official.recall_10);
    expect(stage.recallAt100).toBe(official.recall_100);
    expect(stage.mrrAt10).toBe(official.mrr_10);

    // Duplicate documents are deduped before top-10 scoring.
    const deduped = computeArmStageAttribution(
      { q1: { d1: 1, d2: 1 } },
      { q1: ["d1", "d1", "d2"] },
    );
    expect(deduped.ndcgAt10).toBeCloseTo(1, 12);
    expect(deduped.recallAt10).toBe(1);
    expect(deduped.mrrAt10).toBe(1);
  });

  test("supports official linear and exponential nDCG gain modes", () => {
    const qrels = { q1: { a: 3, b: 1 } };
    const rankings = { q1: ["b", "a"] };
    const linear = computeArmStageAttribution(qrels, rankings);
    const exponential = computeArmStageAttribution(qrels, rankings, {
      ndcgGainMode: "exponential",
    });
    const officialExp = computeBeirMetrics(qrels, rankings, {
      ndcgGainMode: "exponential",
      resamples: 1,
    });
    expect(linear.ndcgAt10).toBeCloseTo(
      (1 + 3 / Math.log2(3)) / (3 + 1 / Math.log2(3)),
      12,
    );
    expect(exponential.ndcgAt10).toBeCloseTo(officialExp.ndcg_cut_10, 12);
    expect(exponential.ndcgAt10).not.toBeCloseTo(linear.ndcgAt10, 3);
    expect(exponential.ndcgGainMode).toBe("exponential");
  });
});

/* ------------------------------------------------------------------------- */
/* Discovery vs within-positive reranking decomposition                      */
/* ------------------------------------------------------------------------- */

describe("nDCG@10 discovery vs reranking decomposition", () => {
  const fillers10 = Array.from({ length: 10 }, (_, index) => `x${index + 1}`);

  test("pure discovery gain: new relevant document enters top 10", () => {
    const qrels = { qDisc: { d1: 1, d2: 1 } };
    const baseline = { qDisc: fillers10 };
    const candidate = { qDisc: ["d1", ...fillers10.slice(0, 9)] };
    const decomposition = decomposeNdcg10Delta(qrels, baseline, candidate);
    const idcg = 1 + 1 / Math.log2(3);
    const expected = 1 / idcg;

    expect(decomposition.n).toBe(1);
    expect(decomposition.baselineMean).toBe(0);
    expect(decomposition.candidateMean).toBeCloseTo(expected, 12);
    expect(decomposition.discoveryGain).toBeCloseTo(expected, 12);
    expect(decomposition.rerankingGain).toBe(0);
    expect(decomposition.withinPositiveRerankingGain).toBe(decomposition.rerankingGain);
    expect(decomposition.totalDelta).toBeCloseTo(expected, 12);
    expect(decomposition.decompositionError).toBeLessThan(1e-12);
    const row = decomposition.perQuery[0]!;
    expect(row.newRelevantDocIds).toEqual(["d1"]);
    expect(row.lostRelevantDocIds).toEqual([]);
    expect(row.rerankedCommonRelevantDocIds).toEqual([]);
    expect(row.newRelevantEnteringCount).toBe(1);
    expect(row.baselineZeroHitAt10).toBe(true);
    expect(row.candidateZeroHitAt10).toBe(false);
  });

  test("pure within-positive reranking: reordering already-found high-qrel docs", () => {
    const qrels = { qRe: { hi: 3, lo: 1 } };
    const baseline = { qRe: ["lo", "hi"] };
    const candidate = { qRe: ["hi", "lo"] };
    const decomposition = decomposeNdcg10Delta(qrels, baseline, candidate);
    const idcg = 3 + 1 / Math.log2(3);
    const baselineNdcgAt10 = (1 + 3 / Math.log2(3)) / idcg;
    const expected = 1 - baselineNdcgAt10;

    expect(decomposition.discoveryGain).toBeCloseTo(0, 12);
    expect(decomposition.rerankingGain).toBeCloseTo(expected, 12);
    expect(decomposition.meanDelta).toBeCloseTo(expected, 12);
    expect(decomposition.decompositionError).toBeLessThan(1e-12);
    const row = decomposition.perQuery[0]!;
    expect(row.newRelevantEnteringCount).toBe(0);
    expect(row.lostRelevantCount).toBe(0);
    expect(row.rerankedCommonRelevantDocIds.sort()).toEqual(["hi", "lo"]);
    expect(row.rerankedCommonRelevantCount).toBe(2);
    expect(row.baselineZeroHitAt10).toBe(false);
    expect(row.candidateZeroHitAt10).toBe(false);

    // High-qrel promotion gains more than an equal-binary swap.
    const binary = decomposeNdcg10Delta(
      { qBin: { b1: 1, b2: 1 } },
      { qBin: ["b2", "b1"] },
      { qBin: ["b1", "b2"] },
    );
    expect(binary.rerankingGain).toBeCloseTo(0, 12);
    expect(decomposition.rerankingGain).toBeGreaterThan(binary.rerankingGain);

    const reverse = decomposeNdcg10Delta(
      qrels,
      { qRe: ["hi", "lo"] },
      { qRe: ["lo", "hi"] },
    );
    expect(reverse.rerankingGain).toBeCloseTo(-expected, 12);
    expect(reverse.discoveryGain).toBeCloseTo(0, 12);
  });

  test("mixed discovery + rerank + lost documents sum exactly to nDCG@10 delta", () => {
    const qrels = {
      qDisc: { d1: 1, d2: 1 },
      qRe: { hi: 3, lo: 1 },
      qMix: { dFound: 1, dNew: 1 },
      qLost: { dOnly: 1 },
    };
    const baseline = {
      qDisc: fillers10,
      qRe: ["lo", "hi"],
      qMix: ["dFound", ...fillers10.slice(0, 9)],
      qLost: ["dOnly"],
    };
    const candidate = {
      qDisc: ["d1", ...fillers10.slice(0, 9)],
      qRe: ["hi", "lo"],
      qMix: ["dNew", "dFound", ...fillers10.slice(0, 8)],
      qLost: [],
    };
    const decomposition = decomposeNdcg10Delta(qrels, baseline, candidate);
    expect(decomposition.n).toBe(4);
    expect(decomposition.perQuery.map((row) => row.queryId)).toEqual([
      "qDisc",
      "qLost",
      "qMix",
      "qRe",
    ]);
    for (const row of decomposition.perQuery) {
      expect(Math.abs(row.delta - (row.discoveryGain + row.rerankingGain))).toBeLessThan(1e-12);
    }
    expect(decomposition.decompositionError).toBeLessThan(1e-12);
    expect(
      Math.abs(decomposition.totalDelta - (decomposition.discoveryGain + decomposition.rerankingGain)),
    ).toBeLessThan(1e-12);
    expect(decomposition.totalDelta).toBeCloseTo(
      decomposition.candidateMean - decomposition.baselineMean,
      12,
    );

    const mixed = decomposition.perQuery.find((row) => row.queryId === "qMix")!;
    expect(mixed.discoveryGain).toBeGreaterThan(0);
    expect(mixed.rerankingGain).toBeLessThan(0);
    expect(mixed.newRelevantDocIds).toEqual(["dNew"]);
    expect(mixed.rerankedCommonRelevantDocIds).toEqual(["dFound"]);
    const lost = decomposition.perQuery.find((row) => row.queryId === "qLost")!;
    expect(lost.discoveryGain).toBeCloseTo(-1, 12);
    expect(lost.rerankingGain).toBe(0);
    expect(lost.lostRelevantDocIds).toEqual(["dOnly"]);

    const metricsBase = computeBeirMetrics(qrels, baseline, { resamples: 1 });
    const metricsCand = computeBeirMetrics(qrels, candidate, { resamples: 1 });
    expect(decomposition.baselineMean).toBeCloseTo(metricsBase.ndcg_cut_10, 12);
    expect(decomposition.candidateMean).toBeCloseTo(metricsCand.ndcg_cut_10, 12);
    expect(decomposition.meanDelta).toBeCloseTo(
      metricsCand.ndcg_cut_10 - metricsBase.ndcg_cut_10,
      12,
    );
    expect(decomposition.queriesWithNewRelevantDocs).toBe(2);
    expect(decomposition.queriesWithLostRelevantDocs).toBe(1);
    expect(decomposition.queriesWithRerankedCommonDocs).toBe(2);

    const comparison = compareBeirTransferArms({
      qrels,
      baselineRankings: baseline,
      candidateRankings: candidate,
      resamples: 50,
    });
    expect(comparison.decomposition.totalDelta).toBeCloseTo(comparison.meanDelta, 12);
    expect(comparison.decomposition.decompositionError).toBeLessThan(1e-12);
  });

  test("exponential gain mode preserves exact additive decomposition", () => {
    const qrels = { q1: { hi: 3, lo: 1 } };
    const baseline = { q1: ["lo", "hi"] };
    const candidate = { q1: ["hi", "lo"] };
    const linear = decomposeNdcg10Delta(qrels, baseline, candidate);
    const exponential = decomposeNdcg10Delta(qrels, baseline, candidate, {
      ndcgGainMode: "exponential",
    });
    expect(exponential.ndcgGainMode).toBe("exponential");
    expect(exponential.discoveryGain).toBeCloseTo(0, 12);
    expect(exponential.decompositionError).toBeLessThan(1e-12);
    expect(exponential.meanDelta).toBeCloseTo(
      exponential.candidateMean - exponential.baselineMean,
      12,
    );
    expect(exponential.meanDelta).not.toBeCloseTo(linear.meanDelta, 3);
  });
});

/* ------------------------------------------------------------------------- */
/* Paired comparison, sign test, bootstrap CI, both-zero counts              */
/* ------------------------------------------------------------------------- */

describe("paired arm comparison", () => {
  test("exact wins/losses/ties, two-sided sign-test p, and seeded bootstrap CI", () => {
    const qrels: Record<string, Record<string, number>> = {};
    const baseline: Record<string, string[]> = {};
    const candidate: Record<string, string[]> = {};
    for (let index = 1; index <= 8; index += 1) {
      const qid = `q${String(index).padStart(2, "0")}`;
      qrels[qid] = { r: 1 };
      baseline[qid] = ["x1", "r"];
      candidate[qid] = ["r"];
    }
    for (const qid of ["q09", "q10"]) {
      qrels[qid] = { r: 1 };
      baseline[qid] = ["r"];
      candidate[qid] = ["x1", "r"];
    }
    qrels.q11 = { r: 1 };
    baseline.q11 = ["r"];
    candidate.q11 = ["r"];
    qrels.q12 = { r: 1 };
    baseline.q12 = ["x1"];
    candidate.q12 = ["x2"];

    const comparison = compareBeirTransferArms({
      qrels,
      baselineRankings: baseline,
      candidateRankings: candidate,
      baselineArm: "B0",
      candidateArm: "candidate",
    });
    expect(comparison.baselineArm).toBe("B0");
    expect(comparison.candidateArm).toBe("candidate");
    expect(comparison.n).toBe(12);
    expect(comparison.wins).toBe(8);
    expect(comparison.losses).toBe(2);
    expect(comparison.ties).toBe(2);
    expect(comparison.signTestP).toBeCloseTo(exactTwoSidedSignTestP(8, 2), 15);
    expect(comparison.signTestP).toBeCloseTo(0.109375, 15);
    expect(comparison.bootstrap).toEqual({
      seed: P63_DEFAULT_BOOTSTRAP_SEED,
      resamples: P63_DEFAULT_BOOTSTRAP_RESAMPLES,
    });
    expect(comparison.bootstrap.seed).toBe(42);
    expect(comparison.bootstrap.resamples).toBe(2000);

    expect(comparison.bothZeroCount).toBe(1);
    expect(comparison.bothZeroCount).toBe(comparison.zeroHitAt10.bothZeroCount);
    expect(comparison.zeroHitAt10).toEqual({
      baselineCount: 1,
      candidateCount: 1,
      bothZeroCount: 1,
      baselineZeroCandidateHitCount: 0,
      baselineHitCandidateZeroCount: 0,
    });
    expect(comparison.zeroHitAt100.bothZeroCount).toBe(1);

    expect(comparison.decomposition.totalDelta).toBeCloseTo(comparison.meanDelta, 12);
    expect(comparison.decomposition.baselineMean).toBeCloseTo(comparison.baselineMean, 12);
    expect(comparison.decomposition.candidateMean).toBeCloseTo(comparison.candidateMean, 12);
    expect(comparison.decomposition.decompositionError).toBeLessThan(1e-12);

    const deltas = comparison.decomposition.perQuery.map((row) => row.delta);
    expect(comparison.bootstrapCi95).toEqual(
      bootstrapMeanCi95(deltas, { seed: 42, resamples: 2000 }),
    );
    const repeated = compareBeirTransferArms({
      qrels,
      baselineRankings: baseline,
      candidateRankings: candidate,
      baselineArm: "B0",
      candidateArm: "candidate",
    });
    expect(repeated.bootstrapCi95).toEqual(comparison.bootstrapCi95);
    expect(repeated.signTestP).toBe(comparison.signTestP);

    const customSeed = compareBeirTransferArms({
      qrels,
      baselineRankings: baseline,
      candidateRankings: candidate,
      seed: 7,
      resamples: 100,
    });
    expect(customSeed.bootstrap).toEqual({ seed: 7, resamples: 100 });
    expect(customSeed.bootstrapCi95).toEqual(
      bootstrapMeanCi95(deltas, { seed: 7, resamples: 100 }),
    );
  });

  test("all-win comparison has exact sign test and positive lower bootstrap bound", () => {
    const qrels: Record<string, Record<string, number>> = {};
    const baseline: Record<string, string[]> = {};
    const candidate: Record<string, string[]> = {};
    for (let index = 1; index <= 5; index += 1) {
      const qid = `q${index}`;
      qrels[qid] = { r: 1 };
      baseline[qid] = ["x1", "x2", "r"];
      candidate[qid] = ["r"];
    }
    const comparison = compareBeirTransferArms({
      qrels,
      baselineRankings: baseline,
      candidateRankings: candidate,
      resamples: 200,
    });
    expect(comparison.wins).toBe(5);
    expect(comparison.losses).toBe(0);
    expect(comparison.ties).toBe(0);
    expect(comparison.signTestP).toBeCloseTo(exactTwoSidedSignTestP(5, 0), 15);
    expect(comparison.signTestP).toBeCloseTo(2 / 32, 15);
    expect(comparison.bootstrapCi95[0]).toBeGreaterThan(0);
    expect(comparison.bootstrapCi95[1]).toBeCloseTo(0.5, 12);
    expect(exactTwoSidedSignTestP(10, 0)).toBeCloseTo(2 / 1024, 15);
    expect(exactTwoSidedSignTestP(0, 0)).toBe(1);

    // compareBeirPairedScores parity on per-query scores.
    const direct = compareBeirPairedScores(
      { q1: 0.5, q2: 0.5 },
      { q1: 1, q2: 1 },
      { seed: 42, resamples: 2000 },
    );
    expect(direct.wins).toBe(2);
    expect(direct.losses).toBe(0);
    expect(direct.ties).toBe(0);
  });

  test("bothZeroCount and zero-hit transitions at 10 and 100", () => {
    const qrels: Record<string, Record<string, number>> = {
      z1: { r: 1 },
      z2: { r: 1 },
      z3: { r: 1 },
      z4: { r: 1 },
    };
    const farRanking = [
      ...Array.from({ length: 15 }, (_, index) => `f${index + 1}`),
      "r",
    ];
    const baseline: Record<string, string[]> = {
      z1: ["r"],
      z2: [],
      z3: ["x1"],
      z4: farRanking,
    };
    const candidate: Record<string, string[]> = {
      z1: [],
      z2: ["x", "r"],
      z3: ["x2"],
      z4: [],
    };
    const comparison = compareBeirTransferArms({
      qrels,
      baselineRankings: baseline,
      candidateRankings: candidate,
      resamples: 50,
    });
    expect(comparison.bothZeroCount).toBe(2);
    expect(comparison.zeroHitAt10).toEqual({
      baselineCount: 3,
      candidateCount: 3,
      bothZeroCount: 2,
      baselineZeroCandidateHitCount: 1,
      baselineHitCandidateZeroCount: 1,
    });
    expect(comparison.zeroHitAt100).toEqual({
      baselineCount: 2,
      candidateCount: 3,
      bothZeroCount: 1,
      baselineZeroCandidateHitCount: 1,
      baselineHitCandidateZeroCount: 2,
    });
    expect(comparison.wins).toBe(1);
    expect(comparison.losses).toBe(1);
    expect(comparison.ties).toBe(2);
    expect(comparison.signTestP).toBe(1);
  });
});

/* ------------------------------------------------------------------------- */
/* Per-corpus evaluation, arms and latencies                                 */
/* ------------------------------------------------------------------------- */

describe("evaluateBeirTransferCorpus", () => {
  test("computes per-arm stage attribution, comparisons, decomposition and latency on synthetic SciFact", async () => {
    const root = tempDir("p63-beir-eval-");
    const dir = join(root, "scifact");
    const unit = attributionFixture();
    writeBeirFixture(dir, unit);

    const q1Baseline = [...FILLERS.slice(0, 10), "r1", "r2"];
    const q1Intermediate = [...FILLERS.slice(0, 5), "r1", "r2"];
    const B0: P63TransferArm = {
      armId: "B0",
      rank: () => ({
        rankings: {
          q1: q1Baseline,
          q2: [...FILLERS.slice(0, 9), "r3"],
          q3: ["f01", "r4"],
        },
      }),
    };
    const B1: P63TransferArm = {
      armId: "B1",
      rank: () => ({
        rankings: {
          q1: q1Intermediate,
          q2: [...FILLERS.slice(0, 9), "r3"],
          q3: ["f01", "r4"],
        },
      }),
    };
    const candidate: P63TransferArm = {
      armId: "candidate",
      rank: () => ({
        rankings: {
          q1: ["r1", "f01", "r2", "f02"],
          q2: ["r3"],
          q3: [],
        },
        queryLatencyMs: { q1: 10, q2: 20, q3: 30 },
        tokensUsed: 123,
      }),
    };

    const result = await evaluateBeirTransferCorpus({
      corpusId: "scifact",
      cacheRoot: root,
      arms: [createBm25TransferArm(), B0, B1, candidate],
    });
    expect(result.schema).toBe(P63_BEIR_TRANSFER_SCHEMA);
    expect(result.status).toBe("measured");
    expect(result.role).toBe("primary");
    expect(result.fixtureFallbackUsed).toBe(false);
    expect(result.armOrder).toEqual(["bm25", "B0", "B1", "candidate"]);
    expect(result.baselineArm).toBe("bm25");
    expect(result.candidateArm).toBe("candidate");
    expect(result.topK).toBe(100);
    expect(result.bootstrap).toEqual({ seed: 42, resamples: 2000 });
    expect(result.ndcgGainMode).toBe("linear");
    expect(result.dataset?.nDocuments).toBe(unit.corpus.length);
    expect(result.dataset?.nQueries).toBe(unit.queries.length);
    expect(result.dataset?.contentSha256).toMatch(/^[0-9a-f]{64}$/u);
    expect(result.counts).toEqual({
      documents: 18,
      queries: 3,
      queryRows: 3,
      qrels: 4,
    });

    // B0 stage attribution.
    const b0Stage = result.arms.B0!;
    expect(b0Stage.zeroHitAt10Count).toBe(1);
    expect(b0Stage.zeroHitAt100Count).toBe(0);
    expect(b0Stage.recallAt10).toBeCloseTo(2 / 3, 12);
    expect(b0Stage.recallAt100).toBe(1);
    expect(b0Stage.mrrAt10).toBeCloseTo(0.2, 12);
    expect(b0Stage.ndcgAt10).toBeCloseTo(
      (0 + 1 / Math.log2(11) + 1 / Math.log2(3)) / 3,
      12,
    );
    expect(b0Stage.unitCount).toBe(1);
    expect(b0Stage.perUnit).toHaveLength(1);
    expect(b0Stage.latency.source).toBe("measured_wall");
    expect(b0Stage.latency.meanQueryMs).toBeNull();
    expect(b0Stage.latency.timedQueryCount).toBe(0);
    expect(b0Stage.latency.wallMs).toBeGreaterThanOrEqual(0);

    // Candidate stage attribution, zero hits, and reported latency telemetry.
    const candStage = result.arms.candidate!;
    expect(candStage.zeroHitAt10Count).toBe(1);
    expect(candStage.zeroHitAt100Count).toBe(1);
    expect(candStage.zeroHitAt10Rate).toBeCloseTo(1 / 3, 12);
    expect(candStage.zeroHitAt100Rate).toBeCloseTo(1 / 3, 12);
    expect(candStage.recallAt10).toBeCloseTo(2 / 3, 12);
    expect(candStage.recallAt100).toBeCloseTo(2 / 3, 12);
    expect(candStage.mrrAt10).toBeCloseTo(2 / 3, 12);
    expect(candStage.latency.source).toBe("reported_per_query");
    expect(candStage.latency.timedQueryCount).toBe(3);
    expect(candStage.latency.n).toBe(3);
    expect(candStage.latency.meanQueryMs).toBe(20);
    expect(candStage.latency.p50QueryMs).toBe(20);
    expect(candStage.latency.p95QueryMs).toBe(29);
    expect(candStage.latency.maxQueryMs).toBe(30);
    expect(candStage.latency.tokensUsed).toBe(123);
    expect(candStage.latency.wallMs).toBeGreaterThanOrEqual(0);

    // BM25 arm matches the official beir.ts metric implementation exactly.
    const loaded = await loadBeirTransferCorpus({ corpusId: "scifact", cacheRoot: root });
    if (loaded.status !== "measured") throw new Error("expected measured");
    const bm25Rankings = computeBm25Rankings(loaded.loaded.corpus, loaded.loaded.queries, {
      topK: 100,
    });
    const officialBm25 = computeBeirMetrics(qrelsRecord(unit), bm25Rankings, {
      resamples: 1,
    });
    const bm25Stage = result.arms.bm25!;
    expect(bm25Stage.ndcgAt10).toBe(officialBm25.ndcg_cut_10);
    expect(bm25Stage.recallAt10).toBe(officialBm25.recall_10);
    expect(bm25Stage.recallAt100).toBe(officialBm25.recall_100);
    expect(bm25Stage.mrrAt10).toBe(officialBm25.mrr_10);

    // Default comparisons: candidate vs BM25, B0 and B1.
    expect(result.comparisons).toHaveLength(3);
    expect(result.comparisons.map((row) => `${row.candidateArm}__vs__${row.baselineArm}`)).toEqual([
      "candidate__vs__bm25",
      "candidate__vs__B0",
      "candidate__vs__B1",
    ]);

    const vsB0 = findTransferComparison(result, "B0", "candidate")!;
    expect(vsB0.n).toBe(3);
    expect(vsB0.wins).toBe(2);
    expect(vsB0.losses).toBe(1);
    expect(vsB0.ties).toBe(0);
    expect(vsB0.signTestP).toBeCloseTo(1, 12);
    expect(vsB0.bootstrap).toEqual({ seed: 42, resamples: 2000 });
    expect(vsB0.bothZeroCount).toBe(0);
    expect(vsB0.zeroHitAt10).toEqual({
      baselineCount: 1,
      candidateCount: 1,
      bothZeroCount: 0,
      baselineZeroCandidateHitCount: 1,
      baselineHitCandidateZeroCount: 1,
    });
    expect(vsB0.zeroHitAt100.baselineCount).toBe(0);
    expect(vsB0.zeroHitAt100.candidateCount).toBe(1);
    expect(vsB0.zeroHitAt100.bothZeroCount).toBe(0);
    expect(vsB0.zeroHitAt100.baselineHitCandidateZeroCount).toBe(1);
    expect(vsB0.decomposition.discoveryGain).toBeGreaterThan(0);
    expect(vsB0.decomposition.rerankingGain).toBeGreaterThan(0);
    expect(vsB0.decomposition.decompositionError).toBeLessThan(1e-12);
    expect(
      Math.abs(
        vsB0.meanDelta -
          (vsB0.decomposition.discoveryGain + vsB0.decomposition.rerankingGain),
      ),
    ).toBeLessThan(1e-12);
    expect(vsB0.decomposition.totalDelta).toBeCloseTo(vsB0.meanDelta, 12);
    expect(vsB0.meanDelta).toBeCloseTo(candStage.ndcgAt10 - b0Stage.ndcgAt10, 12);

    const vsB1 = findTransferComparison(result, "B1", "candidate")!;
    expect(vsB1.wins).toBe(2);
    expect(vsB1.losses).toBe(1);
    expect(vsB1.ties).toBe(0);
    expect(vsB1.decomposition.decompositionError).toBeLessThan(1e-12);
    expect(
      Math.abs(
        vsB1.meanDelta -
          (vsB1.decomposition.discoveryGain + vsB1.decomposition.rerankingGain),
      ),
    ).toBeLessThan(1e-12);

    const vsBm25 = findTransferComparison(result, "bm25", "candidate")!;
    expect(vsBm25.n).toBe(3);
    expect(vsBm25.wins + vsBm25.losses + vsBm25.ties).toBe(3);
    expect(vsBm25.decomposition.decompositionError).toBeLessThan(1e-12);
    expect(vsBm25.meanDelta).toBeCloseTo(candStage.ndcgAt10 - bm25Stage.ndcgAt10, 12);

    // Explicit comparator plan restricts pairs to requested arms.
    const explicit = await evaluateBeirTransferCorpus({
      corpusId: "scifact",
      cacheRoot: root,
      arms: [createBm25TransferArm(), B0, B1, candidate],
      comparisonPairs: [{ baselineArm: "B0", candidateArm: "B1" }],
    });
    expect(explicit.comparisons).toHaveLength(1);
    expect(explicit.comparisons[0]?.baselineArm).toBe("B0");
    expect(explicit.comparisons[0]?.candidateArm).toBe("B1");
  });

  test("passes only blind { datasetId, corpus, queries } contexts with no qrels to arms", async () => {
    const root = tempDir("p63-beir-blind-");
    const unit = smallScifactUnit();
    writeBeirFixture(join(root, "scifact"), unit);
    let captured: P63ArmRankContext | undefined;
    const probe: P63TransferArm = {
      armId: "text-probe",
      rank: (ctx) => {
        captured = ctx;
        return { rankings: rankBeirByText(ctx.unit.corpus, ctx.unit.queries) };
      },
    };
    const result = await evaluateBeirTransferCorpus({
      corpusId: "scifact",
      cacheRoot: root,
      arms: [createBm25TransferArm(), probe],
    });
    expect(result.status).toBe("measured");
    expect(captured).toBeDefined();
    if (captured === undefined) throw new Error("missing arm rank context");
    expect("qrels" in captured).toBe(false);
    expect("qrels" in captured.dataset).toBe(false);
    expect("qrels" in captured.unit).toBe(false);
    expect("judgedQueryIds" in captured.dataset).toBe(false);
    expect("judgedQueryIds" in captured.unit).toBe(false);
    expect(Object.keys(captured.dataset).sort()).toEqual(["corpus", "datasetId", "queries"]);
    expect(Object.keys(captured.unit).sort()).toEqual(["corpus", "id", "queries"]);
    expect(JSON.stringify(captured)).not.toContain("qrels");
    expect(JSON.stringify(captured)).not.toContain("judgedQueryIds");
    expect(captured.dataset.queries).toHaveLength(unit.queries.length);
    expect(captured.unit.corpus).toHaveLength(unit.corpus.length);
  });

  test("arm execution failure yields explicit unmeasured status with reason", async () => {
    const root = tempDir("p63-beir-arm-fail-");
    writeBeirFixture(join(root, "scifact"), smallScifactUnit());
    const broken: P63TransferArm = {
      armId: "B0",
      rank: () => {
        throw new Error("boom");
      },
    };
    const result = await evaluateBeirTransferCorpus({
      corpusId: "scifact",
      cacheRoot: root,
      arms: [createBm25TransferArm(), broken],
    });
    expect(result.status).toBe("unmeasured");
    expect(result.reasonCode).toBe("arm_execution_failed");
    expect(result.reason).toMatch(/arm_execution_failed/u);
    expect(result.reason).toContain("B0");
    expect(result.arms).toEqual({});
    expect(result.comparisons).toEqual([]);
    expect(result.datasetDir).not.toBeNull();
  });

  test("invalid arm/pair plans fail loudly", async () => {
    const root = tempDir("p63-beir-invalid-");
    writeBeirFixture(join(root, "scifact"), smallScifactUnit());
    await expect(
      evaluateBeirTransferCorpus({
        corpusId: "scifact",
        cacheRoot: root,
        arms: [
          createBm25TransferArm(),
          createBm25TransferArm(),
        ],
      }),
    ).rejects.toThrow(/duplicate BEIR transfer arm/u);
    await expect(
      evaluateBeirTransferCorpus({
        corpusId: "scifact",
        cacheRoot: root,
        arms: [createBm25TransferArm(), { armId: "candidate" }],
      }),
    ).rejects.toThrow(/needs a rank provider/u);
    await expect(
      evaluateBeirTransferCorpus({
        corpusId: "scifact",
        cacheRoot: root,
        arms: [createBm25TransferArm(), { armId: "candidate", rank: () => ({}) }],
        comparisonPairs: [{ baselineArm: "bm25", candidateArm: "bm25" }],
      }),
    ).rejects.toThrow(/distinct arms/u);
  });
});

/* ------------------------------------------------------------------------- */
/* Multi-corpus transfer protocol                                            */
/* ------------------------------------------------------------------------- */

function rankingTokens(text: string): string[] {
  return text
    .toLowerCase()
    .split(/[^a-z0-9]+/u)
    .filter((token) => token.length > 0);
}

function rankBeirByText(
  corpus: readonly { id: string; title: string; text: string }[],
  queries: readonly { id: string; text: string }[],
): Record<string, string[]> {
  const documents = corpus.map((row) => ({
    id: row.id,
    tokens: new Set(rankingTokens(`${row.title} ${row.text}`)),
  }));
  const rankings: Record<string, string[]> = {};
  for (const query of queries) {
    const queryTokens = [...new Set(rankingTokens(query.text))];
    rankings[query.id] = documents
      .map((document) => ({
        id: document.id,
        score: queryTokens.reduce(
          (sum, token) => sum + (document.tokens.has(token) ? 1 : 0),
          0,
        ),
      }))
      .sort((left, right) => right.score - left.score || left.id.localeCompare(right.id))
      .map((row) => row.id);
  }
  return rankings;
}

function perfectRankArm(
  armId: string,
  calls: Array<{ corpusId: string; unitId: string; topK: number }>,
  options: { empty?: boolean; latencyMs?: number; tokensPerQuery?: number } = {},
): P63TransferArm {
  return {
    armId,
    rank: (ctx: P63ArmRankContext) => {
      calls.push({ corpusId: ctx.corpusId, unitId: ctx.unit.id, topK: ctx.topK });
      if (options.empty === true) return { rankings: {} };
      const rankings = rankBeirByText(ctx.unit.corpus, ctx.unit.queries);
      const latency: Record<string, number> = {};
      for (const query of ctx.unit.queries) {
        latency[query.id] = options.latencyMs ?? 50;
      }
      if (options.latencyMs === undefined && options.tokensPerQuery === undefined) {
        return { rankings };
      }
      return {
        rankings,
        ...(options.latencyMs !== undefined ? { queryLatencyMs: latency } : {}),
        ...(options.tokensPerQuery !== undefined
          ? { tokensUsed: ctx.unit.queries.length * options.tokensPerQuery }
          : {}),
      };
    },
  };
}

describe("runBeirTransferProtocol", () => {
  test("evaluates SciFact, NFCorpus, and an unseen third corpus with fresh paired arms and macro transfer stats", async () => {
    const root = tempDir("p63-beir-protocol-");
    writeBeirFixture(join(root, "scifact"), smallScifactUnit());
    writeBeirFixture(join(root, "nfcorpus"), smallNfcorpusUnit());
    writeBeirFixture(join(root, "fiqa"), smallFiqaUnit());

    const candidateCalls: Array<{ corpusId: string; unitId: string; topK: number }> = [];
    const b0Calls: Array<{ corpusId: string; unitId: string; topK: number }> = [];
    const b1Calls: Array<{ corpusId: string; unitId: string; topK: number }> = [];
    const candidate = perfectRankArm("candidate", candidateCalls, {
      latencyMs: 50,
      tokensPerQuery: 10,
    });
    const B0 = perfectRankArm("B0", b0Calls);
    const B1 = perfectRankArm("B1", b1Calls, { empty: true });

    const result = await runBeirTransferProtocol({
      corpora: ["scifact", "nfcorpus", "fiqa"],
      cacheRoot: root,
      arms: [createBm25TransferArm(), B0, B1, candidate],
    });
    expect(result.schema).toBe(P63_BEIR_TRANSFER_SCHEMA);
    expect(result.status).toBe("measured");
    expect(result.statusReason).toBeNull();
    expect(result.fixtureFallbackUsed).toBe(false);
    expect(result.seed).toBe(42);
    expect(result.resamples).toBe(2000);
    expect(result.topK).toBe(100);
    expect(result.ndcgGainMode).toBe("linear");
    expect(result.corporaRequested).toBe(3);
    expect(result.corporaMeasured).toBe(3);
    expect(result.measuredCorpusIds).toEqual(["scifact", "nfcorpus", "fiqa"]);
    expect(result.unmeasuredCorpusIds).toEqual([]);
    expect(result.unmeasuredCorpora).toEqual([]);
    expect(result.baselineArm).toBe("bm25");
    expect(result.candidateArm).toBe("candidate");

    // Fresh paired arm calls: one per requested corpus per arm.
    expect(candidateCalls.map((entry) => entry.corpusId)).toEqual(["scifact", "nfcorpus", "fiqa"]);
    expect(candidateCalls.every((entry) => entry.topK === 100)).toBe(true);
    expect(b0Calls).toHaveLength(3);
    expect(b1Calls).toHaveLength(3);

    const roles = new Map(result.corpora.map((corpus) => [corpus.corpusId, corpus.role]));
    expect(roles.get("scifact")).toBe("primary");
    expect(roles.get("nfcorpus")).toBe("secondary");
    expect(roles.get("fiqa")).toBe("unseen_transfer");

    for (const corpus of result.corpora) {
      expect(corpus.status).toBe("measured");
      expect(corpus.origin).toBe("external");
      expect(corpus.fixtureFallbackUsed).toBe(false);
      expect(corpus.dataset?.contentSha256).toMatch(/^[0-9a-f]{64}$/u);
      expect(corpus.armOrder).toEqual(["bm25", "B0", "B1", "candidate"]);
      expect(corpus.baselineArm).toBe("bm25");
      expect(corpus.candidateArm).toBe("candidate");
      expect(corpus.comparisons).toHaveLength(3);
      expect(corpus.arms.candidate?.ndcgAt10).toBeCloseTo(1, 12);
      expect(corpus.arms.candidate?.zeroHitAt10Count).toBe(0);
      expect(corpus.arms.B1?.zeroHitAt10Count).toBe(corpus.arms.B1?.n);
      expect(corpus.arms.B1?.zeroHitAt100Count).toBe(corpus.arms.B1?.n);

      const vsB0 = findTransferComparison(corpus, "B0", "candidate")!;
      expect(vsB0.wins).toBe(0);
      expect(vsB0.losses).toBe(0);
      expect(vsB0.ties).toBe(corpus.arms.candidate!.n);
      expect(vsB0.meanDelta).toBeCloseTo(0, 12);
      expect(vsB0.decomposition.discoveryGain).toBeCloseTo(0, 12);
      expect(vsB0.decomposition.rerankingGain).toBeCloseTo(0, 12);
      expect(vsB0.bothZeroCount).toBe(0);

      const vsB1 = findTransferComparison(corpus, "B1", "candidate")!;
      expect(vsB1.losses).toBe(0);
      expect(vsB1.wins).toBe(corpus.arms.candidate!.n);
      expect(vsB1.ties).toBe(0);
      expect(vsB1.zeroHitAt10.baselineCount).toBe(corpus.arms.candidate!.n);
      expect(vsB1.zeroHitAt10.baselineZeroCandidateHitCount).toBe(corpus.arms.candidate!.n);
      expect(vsB1.bothZeroCount).toBe(0);
      expect(vsB1.meanDelta).toBeCloseTo(1, 12);
      expect(vsB1.decomposition.discoveryGain).toBeCloseTo(1, 12);
      expect(vsB1.decomposition.rerankingGain).toBeCloseTo(0, 12);
      expect(vsB1.decomposition.decompositionError).toBeLessThan(1e-12);

      const vsBm25 = findTransferComparison(corpus, "bm25", "candidate")!;
      expect(vsBm25.baselineArm).toBe("bm25");
      expect(vsBm25.candidateArm).toBe("candidate");
      expect(vsBm25.n).toBe(corpus.arms.candidate!.n);
      expect(vsBm25.meanDelta).toBeCloseTo(
        corpus.arms.candidate!.ndcgAt10 - corpus.arms.bm25!.ndcgAt10,
        12,
      );
      expect(vsBm25.decomposition.decompositionError).toBeLessThan(1e-12);
      expect(
        Math.abs(
          vsBm25.meanDelta -
            (vsBm25.decomposition.discoveryGain + vsBm25.decomposition.rerankingGain),
        ),
      ).toBeLessThan(1e-12);

      // Candidate latency telemetry sums across the judged queries per corpus.
      const latency = corpus.arms.candidate!.latency;
      expect(latency.source).toBe("reported_per_query");
      expect(latency.timedQueryCount).toBe(corpus.arms.candidate!.n);
      expect(latency.meanQueryMs).toBe(50);
      expect(latency.p50QueryMs).toBe(50);
      expect(latency.tokensUsed).toBe(corpus.arms.candidate!.n * 10);
    }

    // Macro arm summary averages corpus scores equally and sums counts.
    for (const armId of ["bm25", "B0", "B1", "candidate"]) {
      const macro = result.armMacro[armId]!;
      expect(macro.armId).toBe(armId);
      expect(macro.corpusCount).toBe(3);
      expect(macro.corpusIds).toEqual(["scifact", "nfcorpus", "fiqa"]);
      const perCorpus = result.corpora.map((corpus) => corpus.arms[armId]!);
      expect(macro.ndcgAt10).toBeCloseTo(
        perCorpus.reduce((sum, arm) => sum + arm.ndcgAt10, 0) / 3,
        12,
      );
      expect(macro.recallAt10).toBeCloseTo(
        perCorpus.reduce((sum, arm) => sum + arm.recallAt10, 0) / 3,
        12,
      );
      expect(macro.recallAt100).toBeCloseTo(
        perCorpus.reduce((sum, arm) => sum + arm.recallAt100, 0) / 3,
        12,
      );
      expect(macro.mrrAt10).toBeCloseTo(
        perCorpus.reduce((sum, arm) => sum + arm.mrrAt10, 0) / 3,
        12,
      );
      expect(macro.zeroHitAt10Count).toBe(
        perCorpus.reduce((sum, arm) => sum + arm.zeroHitAt10Count, 0),
      );
      expect(macro.zeroHitAt100Count).toBe(
        perCorpus.reduce((sum, arm) => sum + arm.zeroHitAt100Count, 0),
      );
    }
    expect(result.armMacro.candidate?.ndcgAt10).toBeCloseTo(1, 12);

    // Macro paired comparisons cover Candidate vs BM25, B0 and B1.
    expect(result.comparisonMacro).toHaveLength(3);
    expect(
      result.comparisonMacro.map((row) => `${row.candidateArm}__vs__${row.baselineArm}`),
    ).toEqual([
      "candidate__vs__bm25",
      "candidate__vs__B0",
      "candidate__vs__B1",
    ]);
    for (const macro of result.comparisonMacro) {
      expect(macro.corpusCount).toBe(3);
      expect(macro.corpusIds).toEqual(["scifact", "nfcorpus", "fiqa"]);
      expect(macro.n).toBe(8);
      expect(macro.wins + macro.losses + macro.ties).toBe(macro.n);
      expect(macro.pooledSignTestP).toBeCloseTo(
        exactTwoSidedSignTestP(macro.wins, macro.losses),
        15,
      );
      expect(macro.meanDelta).toBeCloseTo(
        macro.perCorpus.reduce((sum, row) => sum + row.meanDelta, 0) / 3,
        12,
      );
      expect(macro.discoveryGain).toBeCloseTo(
        macro.perCorpus.reduce((sum, row) => sum + row.discoveryGain, 0) / 3,
        12,
      );
      expect(macro.rerankingGain).toBeCloseTo(
        macro.perCorpus.reduce((sum, row) => sum + row.rerankingGain, 0) / 3,
        12,
      );
      expect(
        Math.abs(macro.meanDelta - (macro.discoveryGain + macro.rerankingGain)),
      ).toBeLessThan(1e-12);
    }
    const vsB1Macro = result.comparisonMacro.find(
      (row) => row.candidateArm === "candidate" && row.baselineArm === "B1",
    )!;
    expect(vsB1Macro.wins).toBe(8);
    expect(vsB1Macro.losses).toBe(0);
    expect(vsB1Macro.meanDelta).toBeCloseTo(1, 12);
    expect(vsB1Macro.discoveryGain).toBeCloseTo(1, 12);
    expect(vsB1Macro.rerankingGain).toBeCloseTo(0, 12);
    expect(findCorpusTransferResult(result, "fiqa")?.role).toBe("unseen_transfer");
    expect(findCorpusTransferResult(result, "missing")).toBeNull();
  });

  test("mixed measured/missing corpora report partial status and explicit missing reasons", async () => {
    const root = tempDir("p63-beir-partial-");
    writeBeirFixture(join(root, "scifact"), smallScifactUnit());
    writeBeirFixture(join(root, "fiqa"), smallFiqaUnit());
    const result = await runBeirTransferProtocol({
      corpora: ["scifact", "arguana", "fiqa"],
      cacheRoot: root,
      arms: [createBm25TransferArm()],
    });
    expect(result.status).toBe("partial");
    expect(result.statusReason).toContain("arguana");
    expect(result.statusReason).toContain("missing_corpus_directory");
    expect(result.corporaMeasured).toBe(2);
    expect(result.measuredCorpusIds).toEqual(["scifact", "fiqa"]);
    expect(result.unmeasuredCorpusIds).toEqual(["arguana"]);
    expect(result.unmeasuredCorpora).toHaveLength(1);
    expect(result.unmeasuredCorpora[0]?.reasonCode).toBe("missing_corpus_directory");
    expect(result.unmeasuredCorpora[0]?.missingFiles).toContain("corpus.jsonl");
    const missing = findCorpusTransferResult(result, "arguana");
    expect(missing?.status).toBe("unmeasured");
    expect(missing?.reason).toMatch(/missing_corpus_directory/u);
    expect(missing?.dataset).toBeNull();
    expect(missing?.arms).toEqual({});
    expect(missing?.comparisons).toEqual([]);
    expect(result.armMacro.bm25?.corpusCount).toBe(2);
    expect(result.armMacro.bm25?.corpusIds).toEqual(["scifact", "fiqa"]);
    expect(result.comparisonMacro).toEqual([]);
  });
});
