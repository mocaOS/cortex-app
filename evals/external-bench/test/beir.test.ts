import { describe, expect, test } from "bun:test";
import { mkdtemp, mkdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  CpuCrossFeatureReranker,
  DeterministicMultilingualEmbedder,
  type QueryDecomposer,
} from "@mocaos/cortex-core";

import {
  BENCHMARK_MANIFEST_SCHEMA,
  verifyBenchmarkManifest,
  type RunEnvironmentReceipt,
} from "../../credibility/src/manifest.ts";
import {
  BEIR_ACCESS_RESTRICTED_DATASET_COUNT,
  BEIR_DATASETS,
  BEIR_DATASET_BASE_URL,
  BEIR_DATASET_COUNT,
  BEIR_DATASET_IDS,
  BEIR_DEFAULT_BOOTSTRAP_RESAMPLES,
  BEIR_DEFAULT_BOOTSTRAP_SEED,
  BEIR_MS_MARCO_DEV,
  BEIR_MS_MARCO_EXCLUSION_NOTE,
  BEIR_PUBLIC_DATASET_COUNT,
  CQADUPSTACK_SUBFORUMS,
  compareBeirPairedScores,
  computeBeirContentDigest,
  computeBeirMacroAverage,
  computeBeirMetrics,
  exactTwoSidedSignTestP,
  getBeirDatasetMetadata,
  listBeirAccessRestrictedDatasets,
  listBeirPublicDatasets,
  loadBeirDataset,
  ndcgCut,
  parseBeirCliArgs,
  parseBeirQrels,
  runBeirCli,
  runBeirEvaluation,
  type BeirIngestEnricher,
} from "../src/beir.ts";

const FIXED_ENVIRONMENT: RunEnvironmentReceipt = {
  runtime: "bun 1.2.22",
  os: "linux",
  arch: "x64",
  cpuCount: 8,
  totalMemoryMb: 8192,
};

function jsonl(rows: readonly unknown[]): string {
  return `${rows.map((row) => JSON.stringify(row)).join("\n")}\n`;
}

async function makeTempDir(prefix: string): Promise<string> {
  return mkdtemp(join(tmpdir(), prefix));
}

interface FixtureUnit {
  corpus: Array<{ _id: string; title: string; text: string }>;
  queries: Array<{ _id: string; text: string }>;
  qrels: Array<{ queryId: string; docId: string; relevance: number }>;
}

async function writeBeirUnit(dir: string, unit: FixtureUnit): Promise<void> {
  await mkdir(join(dir, "qrels"), { recursive: true });
  await writeFile(join(dir, "corpus.jsonl"), jsonl(unit.corpus), "utf8");
  await writeFile(join(dir, "queries.jsonl"), jsonl(unit.queries), "utf8");
  const qrelsLines = [
    "query-id\tcorpus-id\tscore",
    ...unit.qrels.map(
      (row) => `${row.queryId}\t${row.docId}\t${row.relevance}`,
    ),
  ];
  await writeFile(
    join(dir, "qrels", "test.tsv"),
    `${qrelsLines.join("\n")}\n`,
    "utf8",
  );
}

function standardFixture(): FixtureUnit {
  return {
    corpus: [
      {
        _id: "doc-1",
        title: "Solar photovoltaic efficiency",
        text: "Perovskite solar cells raise photovoltaic conversion efficiency in thin-film modules.",
      },
      {
        _id: "doc-2",
        title: "Wind turbine maintenance",
        text: "Wind turbine blade inspection and gearbox maintenance prevent downtime.",
      },
      {
        _id: "doc-3",
        title: "Battery thermal management",
        text: "Lithium ion battery thermal runaway cooling uses liquid cold plates.",
      },
      {
        _id: "doc-4",
        title: "Ocean desalination",
        text: "Reverse osmosis membrane desalination consumes energy recovery pumps.",
      },
      {
        _id: "doc-5",
        title: "Graphene sensors",
        text: "Graphene biochemical sensors detect proteins at low concentration.",
      },
    ],
    queries: [
      { _id: "q1", text: "solar photovoltaic efficiency" },
      { _id: "q2", text: "wind turbine maintenance" },
      { _id: "q3", text: "lithium battery cooling" },
      { _id: "q-unjudged", text: "graphene sensors proteins" },
    ],
    qrels: [
      { queryId: "q1", docId: "doc-1", relevance: 1 },
      { queryId: "q2", docId: "doc-2", relevance: 1 },
      { queryId: "q3", docId: "doc-3", relevance: 1 },
    ],
  };
}

/* ------------------------------------------------------------------------- */
/* Metadata: 18 official zero-shot datasets (14 public + 4 restricted)       */
/* ------------------------------------------------------------------------- */

describe("BEIR metadata registry", () => {
  test("tracks exactly 18 zero-shot datasets: 14 public and 4 access-restricted, zero omissions", () => {
    expect(BEIR_DATASET_COUNT).toBe(18);
    expect(BEIR_DATASET_IDS).toHaveLength(18);
    expect(new Set(BEIR_DATASET_IDS).size).toBe(18);
    expect(Object.keys(BEIR_DATASETS)).toHaveLength(18);
    expect(BEIR_PUBLIC_DATASET_COUNT).toBe(14);
    expect(BEIR_ACCESS_RESTRICTED_DATASET_COUNT).toBe(4);

    const publicDatasets = listBeirPublicDatasets();
    const restrictedDatasets = listBeirAccessRestrictedDatasets();
    expect(publicDatasets).toHaveLength(14);
    expect(restrictedDatasets).toHaveLength(4);
    expect(publicDatasets.length + restrictedDatasets.length).toBe(18);

    expect(restrictedDatasets.map((entry) => entry.id).sort()).toEqual([
      "bioasq",
      "robust04",
      "signal1m",
      "trec-news",
    ]);

    for (const id of BEIR_DATASET_IDS) {
      const entry = BEIR_DATASETS[id];
      expect(entry.id).toBe(id);
      expect(entry.includedInZeroShotMacroAverage).toBe(true);
      expect(entry.homepage.startsWith("http")).toBe(true);
      expect(entry.license.length).toBeGreaterThan(0);
      expect(entry.licenseNotes.length).toBeGreaterThan(0);
      expect(entry.nQueries).toBeGreaterThan(0);
      expect(entry.nDocuments).toBeGreaterThan(0);
      expect(entry.splits.length).toBeGreaterThan(0);

      if (entry.accessStatus === "public") {
        expect(entry.isPublic).toBe(true);
        expect(entry.url).toBe(`${BEIR_DATASET_BASE_URL}/${id}.zip`);
        expect(entry.md5).toMatch(/^[0-9a-f]{32}$/);
        expect(entry.reproductionUrl).toBeUndefined();
      } else {
        expect(entry.accessStatus).toBe("access_restricted");
        expect(entry.isPublic).toBe(false);
        expect(entry.url).toBeNull();
        expect(entry.md5).toBeNull();
        expect(entry.reproductionUrl).toMatch(
          /^https:\/\/github\.com\/beir-cellar\/beir\/blob\/main\/examples\/dataset#/,
        );
      }
    }
  });

  test("SciFact metadata carries the full official 300 / 5,183 protocol and MD5", () => {
    const scifact = getBeirDatasetMetadata("scifact");
    expect(scifact).not.toBeNull();
    expect(scifact?.nQueries).toBe(300);
    expect(scifact?.nDocuments).toBe(5_183);
    expect(scifact?.url).toBe(`${BEIR_DATASET_BASE_URL}/scifact.zip`);
    expect(scifact?.md5).toBe("5f7d1de60b170fc8027bb7898e2efca1");
    expect(scifact?.accessStatus).toBe("public");
    expect(scifact?.notes).toContain("5,183");
    expect(scifact?.notes).toContain("300");
  });

  test("CQADupStack exposes exactly the 12 official subforums with equal aggregation", () => {
    expect([...CQADUPSTACK_SUBFORUMS]).toEqual([
      "android",
      "english",
      "gaming",
      "gis",
      "mathematica",
      "physics",
      "programmers",
      "stats",
      "tex",
      "unix",
      "webmasters",
      "wordpress",
    ]);
    const cqa = BEIR_DATASETS.cqadupstack;
    expect(cqa.aggregation).toBe("cqadupstack_12_subforum_macro");
    expect(cqa.subforums).toEqual(CQADUPSTACK_SUBFORUMS);
    expect(cqa.notes).toContain("equally");
  });

  test("MS MARCO dev is explicitly excluded from the 18-dataset zero-shot macro average", () => {
    expect(BEIR_DATASET_IDS as readonly string[]).not.toContain("msmarco");
    expect(BEIR_MS_MARCO_DEV.excludedFromZeroShotMacroAverage).toBe(true);
    expect(BEIR_MS_MARCO_DEV.md5).toBe("444067daf65d982533ea17ebd59501e4");
    expect(BEIR_MS_MARCO_EXCLUSION_NOTE).toContain("excluded");
    expect(BEIR_MS_MARCO_EXCLUSION_NOTE).toContain("18-dataset");
  });
});

/* ------------------------------------------------------------------------- */
/* Exact nDCG / BEIR metric math                                              */
/* ------------------------------------------------------------------------- */

describe("official BEIR metrics", () => {
  test("ndcg_cut.10 matches hand-calculated binary relevance reference values", () => {
    const qrels = { q1: { d1: 1, d2: 1 } };
    // d1 is rank 2 (discount log2(3)); d2 is not retrieved.
    const partial = computeBeirMetrics(qrels, { q1: ["x", "d1"] });
    const expectedPartial = 1 / Math.log2(3) / (1 + 1 / Math.log2(3));
    expect(partial.ndcg_cut_10).toBeCloseTo(expectedPartial, 12);
    expect(partial.ndcg_cut_10_trec_eval).toBeCloseTo(0.38685280723454163, 12);
    // Binary 0/1 relevance: linear and exponential gains are identical.
    expect(partial.ndcg_cut_10_exponential).toBeCloseTo(
      partial.ndcg_cut_10_trec_eval,
      12,
    );
    expect(partial.recall_10).toBeCloseTo(0.5, 12);
    expect(partial.mrr_10).toBeCloseTo(0.5, 12);
    expect(partial.map_100).toBeCloseTo(0.25, 12);

    const perfect = computeBeirMetrics(qrels, { q1: ["d2", "d1"] });
    expect(perfect.ndcg_cut_10).toBeCloseTo(1, 12);
    expect(perfect.recall_10).toBeCloseTo(1, 12);
    expect(perfect.mrr_10).toBeCloseTo(1, 12);
    expect(perfect.map_100).toBeCloseTo(1, 12);
  });

  test("ndcg_cut.10 handles graded relevance with exact trec_eval linear and exponential formulas", () => {
    const qrels = { q1: { a: 3, b: 2, c: 1 } };
    const rankings = { q1: ["b", "x", "a"] };

    // Linear (official trec_eval / pytrec_eval / BEIR EvaluateRetrieval):
    // DCG = 2/log2(2) + 3/log2(4) = 2 + 1.5 = 3.5
    // IDCG = 3/1 + 2/log2(3) + 1/2
    const expectedLinear = 3.5 / (3 + 2 / Math.log2(3) + 0.5);
    // Exponential: (2^rel - 1) / log2(rank + 1)
    // DCG = (2^2-1)/1 + (2^3-1)/2 = 3 + 3.5 = 6.5
    // IDCG = 7/1 + 3/log2(3) + 1/2
    const expectedExponential = 6.5 / (7 + 3 / Math.log2(3) + 0.5);

    expect(
      ndcgCut(["b", "x", "a"], qrels.q1, 10, "linear"),
    ).toBeCloseTo(expectedLinear, 12);
    expect(
      ndcgCut(["b", "x", "a"], qrels.q1, 10, "exponential"),
    ).toBeCloseTo(expectedExponential, 12);

    const metrics = computeBeirMetrics(qrels, rankings);
    expect(metrics.ndcg_cut_10_trec_eval).toBeCloseTo(expectedLinear, 12);
    expect(metrics.ndcg_cut_10_exponential).toBeCloseTo(expectedExponential, 12);
    // Default primary metric is the official trec_eval linear-gain value.
    expect(metrics.ndcg_cut_10).toBeCloseTo(expectedLinear, 12);
    expect(metrics.perQuery.q1?.ndcg_cut_10_trec_eval).toBeCloseTo(
      expectedLinear,
      12,
    );
    expect(metrics.perQuery.q1?.ndcg_cut_10_exponential).toBeCloseTo(
      expectedExponential,
      12,
    );

    // Recall@10 = 2/3, MRR@10 = 1 (rank 1), MAP@100 = (1/1 + 2/3)/3.
    expect(metrics.recall_10).toBeCloseTo(2 / 3, 12);
    expect(metrics.recall_100).toBeCloseTo(2 / 3, 12);
    expect(metrics.mrr_10).toBeCloseTo(1, 12);
    expect(metrics.map_100).toBeCloseTo(0.5555555555555555, 12);

    const exponentialMode = computeBeirMetrics(qrels, rankings, {
      ndcgGainMode: "exponential",
    });
    expect(exponentialMode.ndcg_cut_10).toBeCloseTo(expectedExponential, 12);
    expect(exponentialMode.ndcg_cut_10_trec_eval).toBeCloseTo(expectedLinear, 12);
  });

  test("Recall@100 and MAP@100 honor cutoff 100 and trec_eval denominator rules", () => {
    // 101 relevant docs; only rank 10 and rank 100 hit, one relevant at rank 101.
    const relevantDocs: Record<string, number> = {};
    const qrels: Record<string, Record<string, number>> = { q: relevantDocs };
    const ranking: string[] = [];
    for (let index = 1; index <= 101; index += 1) {
      relevantDocs[`d${index}`] = 1;
      if (index === 10 || index === 100 || index === 101) {
        ranking.push(`d${index}`);
      } else {
        ranking.push(`x${index}`);
      }
    }
    const metrics = computeBeirMetrics(qrels, { q: ranking });
    expect(metrics.recall_10).toBeCloseTo(1 / 101, 12);
    expect(metrics.recall_100).toBeCloseTo(2 / 101, 12);
    // MRR@10: first relevant at rank 10 => 1/10.
    expect(metrics.mrr_10).toBeCloseTo(0.1, 12);
    // MAP@100 (trec_eval map_cut): only hits inside rank<=100 counted,
    // denominator is the total number of relevant docs (101).
    const expectedMap = (1 / 10 + 2 / 100) / 101;
    expect(metrics.map_100).toBeCloseTo(expectedMap, 12);
  });

  test("seeded bootstrap 95% CI is deterministic at seed=42 and resamples=2000", () => {
    expect(BEIR_DEFAULT_BOOTSTRAP_SEED).toBe(42);
    expect(BEIR_DEFAULT_BOOTSTRAP_RESAMPLES).toBe(2000);
    const qrels = {
      q1: { a: 1 },
      q2: { b: 1 },
      q3: { c: 1 },
      q4: { d: 1 },
    };
    const rankings = {
      q1: ["a"],
      q2: ["x", "b"],
      q3: ["x", "y", "c"],
      q4: ["x"],
    };
    const first = computeBeirMetrics(qrels, rankings);
    const second = computeBeirMetrics(qrels, rankings);
    expect(first.bootstrap).toEqual({ seed: 42, resamples: 2000 });
    expect(first.ci95.ndcg_cut_10).toEqual(second.ci95.ndcg_cut_10);
    const [lo, hi] = first.ci95.ndcg_cut_10;
    expect(lo).toBeLessThanOrEqual(hi);
    expect(lo).toBeGreaterThanOrEqual(0);
    expect(hi).toBeLessThanOrEqual(1);
    expect(first.n).toBe(4);
    expect(first.queryIds).toEqual(["q1", "q2", "q3", "q4"]);
    expect(Object.keys(first.perQuery)).toHaveLength(4);
    expect(Object.keys(first.perQueryNdcg10)).toHaveLength(4);
  });

  test("exact two-sided sign test and paired comparison semantics", () => {
    expect(exactTwoSidedSignTestP(0, 0)).toBeCloseTo(1, 12);
    expect(exactTwoSidedSignTestP(5, 0)).toBeCloseTo(0.0625, 12);
    expect(exactTwoSidedSignTestP(0, 5)).toBeCloseTo(0.0625, 12);
    expect(exactTwoSidedSignTestP(3, 3)).toBeCloseTo(1, 12);
    expect(exactTwoSidedSignTestP(9, 1)).toBeCloseTo(0.021484375, 12);

    const comparison = compareBeirPairedScores(
      { q1: 0.2, q2: 0.5, q3: 0.1 },
      { q1: 0.4, q2: 0.5, q3: 0 },
    );
    expect(comparison.n).toBe(3);
    expect(comparison.wins).toBe(1);
    expect(comparison.losses).toBe(1);
    expect(comparison.ties).toBe(1);
    expect(comparison.wins + comparison.losses + comparison.ties).toBe(3);
    expect(comparison.meanDelta).toBeCloseTo(0.1 / 3, 12);
    expect(comparison.signTestP).toBeCloseTo(1, 12);
    const [lo, hi] = comparison.bootstrapCi95;
    expect(lo).toBeLessThanOrEqual(hi);
    expect(comparison.bootstrap).toEqual({ seed: 42, resamples: 2000 });
  });

  test("paired comparison fails loudly on mismatched query sets", () => {
    expect(() =>
      compareBeirPairedScores({ q1: 0.5, q2: 0.4 }, { q1: 0.6, q3: 0.1 }),
    ).toThrow(/do not match exactly/i);
    expect(() =>
      compareBeirPairedScores({ q1: 0.5 }, { q1: 0.5, q2: 0.1 }),
    ).toThrow(/missing from baseline/i);
    expect(() =>
      compareBeirPairedScores({ q1: 0.5, q2: 0.2 }, { q1: 0.5 }),
    ).toThrow(/missing from candidate/i);
  });
});

/* ------------------------------------------------------------------------- */
/* Loader: standard BEIR files + content digest                               */
/* ------------------------------------------------------------------------- */

describe("BEIR loader", () => {
  test("parses corpus.jsonl / queries.jsonl / qrels/test.tsv and evaluates all judged queries over the full corpus", async () => {
    const dir = await makeTempDir("cortex-beir-loader-");
    const fixture = standardFixture();
    await writeBeirUnit(dir, fixture);

    const loaded = await loadBeirDataset(dir, {
      datasetId: "synthetic-fixture",
      split: "test",
    });
    expect(loaded.isCqadupstack).toBe(false);
    expect(loaded.units).toHaveLength(1);
    expect(loaded.nDocuments).toBe(5);
    expect(loaded.nQueries).toBe(3);
    expect(loaded.nQueryRows).toBe(4);
    expect(loaded.nQrels).toBe(3);
    expect(loaded.judgedQueryIds).toEqual(["q1", "q2", "q3"]);
    expect(loaded.corpus).toHaveLength(5);
    expect(loaded.queries).toHaveLength(4);
    expect(loaded.metadata).toBeNull();
    expect(loaded.contentSha256).toMatch(/^[0-9a-f]{64}$/);
    expect(loaded.splitHash).toMatch(/^[0-9a-f]{64}$/);
    expect(loaded.contentSha256).toBe(
      computeBeirContentDigest(loaded.units, loaded.datasetId, loaded.split),
    );
  });

  test("content digest is exact SHA-256 over SORTED corpus + queries + qrels", async () => {
    const dirA = await makeTempDir("cortex-beir-digest-a-");
    const dirB = await makeTempDir("cortex-beir-digest-b-");
    const fixture = standardFixture();
    await writeBeirUnit(dirA, fixture);
    await writeBeirUnit(dirB, {
      corpus: [...fixture.corpus].reverse(),
      queries: [...fixture.queries].reverse(),
      qrels: [...fixture.qrels].reverse(),
    });
    const a = await loadBeirDataset(dirA, { datasetId: "synthetic-fixture" });
    const b = await loadBeirDataset(dirB, { datasetId: "synthetic-fixture" });
    expect(a.contentSha256).toBe(b.contentSha256);

    const dirC = await makeTempDir("cortex-beir-digest-c-");
    await writeBeirUnit(dirC, {
      ...fixture,
      corpus: fixture.corpus.map((doc, index) =>
        index === 0 ? { ...doc, text: `${doc.text} Revised.` } : doc,
      ),
    });
    const c = await loadBeirDataset(dirC, { datasetId: "synthetic-fixture" });
    expect(c.contentSha256).not.toBe(a.contentSha256);
  });

  test("qrels parser accepts headers, tab and whitespace rows, and rejects malformed rows", () => {
    const parsed = parseBeirQrels(
      [
        "query-id\tcorpus-id\tscore",
        "q1\td1\t1",
        "q2 d2 2",
        "q3\td3\t0",
        "",
      ].join("\n"),
    );
    expect(parsed).toEqual([
      { queryId: "q1", docId: "d1", relevance: 1 },
      { queryId: "q2", docId: "d2", relevance: 2 },
      { queryId: "q3", docId: "d3", relevance: 0 },
    ]);
    expect(() => parseBeirQrels("q1\td1")).toThrow(/needs 3 columns/i);
    expect(() => parseBeirQrels("q1\td1\tnot-a-number")).toThrow(
      /non-numeric relevance/i,
    );
  });

  test("CQADupStack loader reads 12 subforums and averages them EQUALLY into one BEIR entry", async () => {
    const dir = await makeTempDir("cortex-beir-cqadupstack-");
    // android has 2 queries both perfectly retrievable; the other 11 subforums
    // have 1 query each with no lexical match (score 0). Equal macro averaging
    // must yield 1/12, NOT the query-micro average 2/13.
    const androidUnit: FixtureUnit = {
      corpus: [
        { _id: "a1", title: "Solar cells", text: "Solar photovoltaic efficiency rises." },
        { _id: "a2", title: "Wind turbine", text: "Wind turbine maintenance schedule." },
        { _id: "a3", title: "Unrelated", text: "Completely different topic." },
      ],
      queries: [
        { _id: "aq1", text: "solar photovoltaic efficiency" },
        { _id: "aq2", text: "wind turbine maintenance" },
      ],
      qrels: [
        { queryId: "aq1", docId: "a1", relevance: 1 },
        { queryId: "aq2", docId: "a2", relevance: 1 },
      ],
    };
    for (const subforum of CQADUPSTACK_SUBFORUMS) {
      const unitDir = join(dir, subforum);
      await writeBeirUnit(
        unitDir,
        subforum === "android"
          ? androidUnit
          : {
              corpus: [
                {
                  _id: `${subforum}-d1`,
                  title: `${subforum} topic`,
                  text: "unrelated wording without any query terms",
                },
              ],
              queries: [{ _id: `${subforum}-q1`, text: "zzzz qqqq" }],
              qrels: [
                {
                  queryId: `${subforum}-q1`,
                  docId: `${subforum}-d1`,
                  relevance: 1,
                },
              ],
            },
      );
    }

    const loaded = await loadBeirDataset(dir, { datasetId: "cqadupstack" });
    expect(loaded.isCqadupstack).toBe(true);
    expect(loaded.units).toHaveLength(12);
    expect(loaded.units.map((unit) => unit.id)).toEqual([
      ...CQADUPSTACK_SUBFORUMS,
    ]);
    expect(loaded.nQueries).toBe(13);
    expect(loaded.nDocuments).toBe(3 + 11);

    const result = await runBeirEvaluation(loaded, {
      arms: ["bm25"],
      baselineArm: "bm25",
      primaryArm: "bm25",
      env: {},
      manifest: {
        gitCommit: "test-commit-cqadupstack",
        gitDirty: false,
        cortexVersion: "2.1.5",
        executedAt: "2026-12-17T00:00:00.000Z",
        profile: "external",
        status: "complete",
        environment: FIXED_ENVIRONMENT,
      },
    });
    const bm25 = result.arms.bm25;
    expect(bm25).toBeDefined();
    expect(bm25?.perUnit).toHaveLength(12);
    expect(bm25?.metrics.n).toBe(13);
    // Equal subforum macro average = (1 + 11*0) / 12 = 1/12.
    expect(bm25?.metrics.ndcg_cut_10).toBeCloseTo(1 / 12, 12);
    expect(bm25?.metrics.ndcg_cut_10).not.toBeCloseTo(2 / 13, 6);
    const androidUnitResult = bm25?.perUnit.find((row) => row.unitId === "android");
    expect(androidUnitResult?.metrics.ndcg_cut_10).toBeCloseTo(1, 12);
    const unixUnitResult = bm25?.perUnit.find((row) => row.unitId === "unix");
    expect(unixUnitResult?.metrics.ndcg_cut_10).toBeCloseTo(0, 12);

    expect(result.manifestVerification.ok).toBe(true);
    expect(result.manifest.schema).toBe(BENCHMARK_MANIFEST_SCHEMA);
    expect(result.manifest.datasets[0]?.nQueries).toBe(13);
    expect(result.manifest.datasets[0]?.splitRule).toContain("equally averaged");

    const macro = computeBeirMacroAverage({
      "trec-covid": 0.5,
      cqadupstack: bm25?.metrics.ndcg_cut_10 ?? 0,
    });
    expect(macro.n).toBe(2);
    expect(macro.mean).toBeCloseTo((0.5 + 1 / 12) / 2, 12);
    expect(macro.datasetIds).toEqual(["cqadupstack", "trec-covid"]);
    expect(macro.missingPublic).toHaveLength(12);
    expect(macro.missingAccessRestricted).toHaveLength(4);
    expect(() => computeBeirMacroAverage({ msmarco: 0.9 })).toThrow(
      /unknown BEIR dataset id/i,
    );
  });

  test("CQADupStack requires all 12 subforums", async () => {
    const dir = await makeTempDir("cortex-beir-cq-partial-");
    await writeBeirUnit(join(dir, "android"), {
      corpus: [{ _id: "d1", title: "t", text: "text" }],
      queries: [{ _id: "q1", text: "text" }],
      qrels: [{ queryId: "q1", docId: "d1", relevance: 1 }],
    });
    await expect(loadBeirDataset(dir, { datasetId: "cqadupstack" })).rejects.toThrow(
      /all 12 subforums/i,
    );
  });
});

/* ------------------------------------------------------------------------- */
/* End-to-end fair arm comparison + verified manifest                         */
/* ------------------------------------------------------------------------- */

describe("BEIR fair baseline arms and manifest", () => {
  test("synthetic fixture: BM25 vs Cortex Tier A emits paired stats and a verified cortex/benchmark-manifest@1", async () => {
    const dir = await makeTempDir("cortex-beir-e2e-");
    await writeBeirUnit(dir, standardFixture());
    const dataset = await loadBeirDataset(dir, {
      datasetId: "synthetic-fixture",
      split: "test",
    });

    const cortexEnvBefore = Object.keys(process.env)
      .filter((key) => key.startsWith("CORTEX_"))
      .sort();
    const result = await runBeirEvaluation(dataset, {
      arms: ["bm25", "cortex_tier_a"],
      baselineArm: "bm25",
      primaryArm: "cortex_tier_a",
      seed: 42,
      resamples: 2000,
      env: {},
      manifest: {
        gitCommit: "abcdef0123456789abcdef0123456789abcdef01",
        gitDirty: false,
        cortexVersion: "2.1.5",
        executedAt: "2026-12-17T12:34:56.789Z",
        profile: "external",
        status: "complete",
        environment: FIXED_ENVIRONMENT,
      },
    });
    const cortexEnvAfter = Object.keys(process.env)
      .filter((key) => key.startsWith("CORTEX_"))
      .sort();
    expect(cortexEnvAfter).toEqual(cortexEnvBefore);

    expect(result.armOrder).toEqual(["bm25", "cortex_tier_a"]);
    const bm25 = result.arms.bm25;
    const tierA = result.arms.cortex_tier_a;
    expect(bm25).toBeDefined();
    expect(tierA).toBeDefined();
    if (!bm25 || !tierA) throw new Error("expected both arms");

    expect(bm25.metrics.n).toBe(3);
    expect(tierA.metrics.n).toBe(3);
    expect(bm25.metrics.ndcg_cut_10).toBeGreaterThan(0.9);
    expect(bm25.metrics.recall_10).toBeCloseTo(1, 12);
    expect(tierA.metrics.ndcg_cut_10).toBeGreaterThanOrEqual(0);
    expect(tierA.metrics.ndcg_cut_10).toBeLessThanOrEqual(1);
    expect(tierA.model.embedder).toBe("cortex-ngram-hash-v2@256");
    expect(tierA.model.embedderDim).toBe(256);
    expect(tierA.model.reranker).toBe("rerank:cpu-cross-v1");
    expect(tierA.metrics.ci95.ndcg_cut_10[0]).toBeLessThanOrEqual(
      tierA.metrics.ci95.ndcg_cut_10[1],
    );
    expect(tierA.accounting.failedCases).toBe(0);

    expect(result.comparisons).toHaveLength(1);
    const comparison = result.comparisons[0];
    expect(comparison?.arm).toBe("cortex_tier_a");
    expect(comparison?.baselineArm).toBe("bm25");
    expect(comparison?.n).toBe(3);
    expect((comparison?.wins ?? 0) + (comparison?.losses ?? 0) + (comparison?.ties ?? 0)).toBe(3);
    expect(comparison?.signTestP).toBeGreaterThanOrEqual(0);
    expect(comparison?.signTestP).toBeLessThanOrEqual(1);
    expect(comparison?.bootstrapCi95[0]).toBeLessThanOrEqual(
      comparison?.bootstrapCi95[1] ?? 0,
    );
    expect(comparison?.meanDelta).toBeCloseTo(
      tierA.metrics.ndcg_cut_10 - bm25.metrics.ndcg_cut_10,
      12,
    );

    const manifest = result.manifest;
    expect(manifest.schema).toBe(BENCHMARK_MANIFEST_SCHEMA);
    expect(manifest.gitCommit).toBe("abcdef0123456789abcdef0123456789abcdef01");
    expect(manifest.gitDirty).toBe(false);
    expect(manifest.profile).toBe("external");
    expect(manifest.status).toBe("complete");
    expect(manifest.canonicalEligible).toBe(true);
    expect(manifest.seeds).toEqual({
      bootstrapSeed: 42,
      samplingSeed: 42,
      resamples: 2000,
    });
    expect(manifest.datasets).toHaveLength(1);
    const datasetReceipt = manifest.datasets[0];
    expect(datasetReceipt?.id).toBe("synthetic-fixture");
    expect(datasetReceipt?.origin).toBe("external");
    expect(datasetReceipt?.contentSha256).toBe(dataset.contentSha256);
    expect(datasetReceipt?.splitHash).toBe(dataset.splitHash);
    expect(datasetReceipt?.nDocuments).toBe(5);
    expect(datasetReceipt?.nQueries).toBe(3);
    expect(datasetReceipt?.splitRule).toContain("all judged queries");
    expect(manifest.models.embedder).toMatchObject({
      model: "cortex-ngram-hash-v2@256",
      degraded: false,
    });
    expect(manifest.models.embedderDim).toBe(256);
    expect(manifest.suites.map((suite) => suite.id).sort()).toEqual([
      "beir/synthetic-fixture/bm25",
      "beir/synthetic-fixture/cortex_tier_a",
    ]);
    for (const suite of manifest.suites) {
      expect(suite.origin).toBe("external");
      expect(suite.status).toBe("complete");
      expect(suite.n).toBe(3);
      expect(suite.primaryMetric).toBe("ndcg_cut_10");
      expect(suite.lowSampleWarning).toBe(true);
    }
    const tierASuite = manifest.suites.find((suite) =>
      suite.id.endsWith("cortex_tier_a"),
    );
    expect(tierASuite?.wins).toBe(comparison?.wins);
    expect(tierASuite?.losses).toBe(comparison?.losses);
    expect(tierASuite?.ties).toBe(comparison?.ties);

    // The manifest is independently verified by the credibility verifier.
    const verification = verifyBenchmarkManifest(manifest);
    expect(verification.ok).toBe(true);
    expect(verification.errors).toEqual([]);
    expect(result.manifestVerification.ok).toBe(true);
    expect(result.manifestVerification.canonicalEligible).toBe(true);
  });

  test("injectable embedder / reranker / enricher / decomposer factories drive Tier D arms hermetically", async () => {
    const dir = await makeTempDir("cortex-beir-factories-");
    await writeBeirUnit(dir, standardFixture());
    const dataset = await loadBeirDataset(dir, {
      datasetId: "synthetic-fixture",
      split: "test",
    });

    const calls: string[] = [];
    const embedder = new DeterministicMultilingualEmbedder(32);
    const reranker = new CpuCrossFeatureReranker();
    const enricher: BeirIngestEnricher = {
      id: "test-enricher",
      async enrichScope(input) {
        calls.push(`enrich:${input.unitId}:${input.documents.length}`);
      },
    };
    const decomposer: QueryDecomposer = {
      id: "test-decomposer",
      async decompose(query) {
        calls.push("decompose");
        return [query];
      },
    };

    const result = await runBeirEvaluation(dataset, {
      arms: ["cortex_tier_c", "cortex_tier_d_graph_only", "cortex_tier_d_full"],
      baselineArm: "cortex_tier_c",
      primaryArm: "cortex_tier_d_full",
      env: {},
      embedderFactory: (ctx) => {
        calls.push(`embedder:${ctx.arm}`);
        return embedder;
      },
      rerankerFactory: (ctx) => {
        calls.push(`reranker:${ctx.arm}`);
        return reranker;
      },
      enricherFactory: (ctx) => {
        calls.push(`enricher-factory:${ctx.arm}`);
        return ctx.arm === "cortex_tier_c" ? null : enricher;
      },
      decomposerFactory: (ctx) => {
        calls.push(`decomposer-factory:${ctx.arm}`);
        return ctx.arm === "cortex_tier_d_full" ? decomposer : null;
      },
      manifest: {
        gitCommit: "factory-test-commit",
        gitDirty: false,
        cortexVersion: "2.1.5",
        executedAt: "2026-12-17T12:34:56.789Z",
        profile: "external",
        status: "complete",
        environment: FIXED_ENVIRONMENT,
      },
    });

    expect(result.arms.cortex_tier_c?.model.embedder).toBe(embedder.id);
    expect(result.arms.cortex_tier_c?.model.embedderDim).toBe(32);
    expect(result.arms.cortex_tier_d_graph_only?.model.enricher).toBe(
      "test-enricher",
    );
    expect(result.arms.cortex_tier_d_graph_only?.model.decomposer).toBe(
      "none:no-decomposer",
    );
    expect(result.arms.cortex_tier_d_full?.model.enricher).toBe(
      "test-enricher",
    );
    expect(result.arms.cortex_tier_d_full?.model.decomposer).toBe(
      "test-decomposer",
    );
    expect(calls.filter((entry) => entry === "enrich:synthetic-fixture:5")).toHaveLength(2);
    expect(calls).toContain("decomposer-factory:cortex_tier_d_full");
    expect(calls).not.toContain("decomposer-factory:cortex_tier_d_graph_only");
    expect(calls).toContain("embedder:cortex_tier_d_full");
    expect(calls).toContain("reranker:cortex_tier_d_graph_only");
    expect(result.comparisons).toHaveLength(2);
    expect(result.manifestVerification.ok).toBe(true);
    expect(result.manifest.models.ingestModel).toMatchObject({
      model: "test-enricher",
      degraded: false,
    });
  });

  test("CLI arg parsing and CLI entrypoint produce a MS MARCO-excluded BEIR result file", async () => {
    const parsed = parseBeirCliArgs([
      "--dataset",
      "scifact",
      "--cache-dir",
      "/tmp/beir-cache",
      "--arms",
      "bm25,cortex_tier_a",
      "--out",
      "/tmp/beir-out.json",
    ]);
    expect(parsed.dataset).toBe("scifact");
    expect(parsed.cacheDir).toBe("/tmp/beir-cache");
    expect(parsed.arms).toEqual(["bm25", "cortex_tier_a"]);
    expect(parsed.out).toBe("/tmp/beir-out.json");
    expect(parsed.split).toBe("test");
    expect(parsed.topK).toBe(100);
    expect(() => parseBeirCliArgs(["--arms", "not-an-arm"])).toThrow(
      /unknown arm/i,
    );
    expect(() => parseBeirCliArgs(["--dataset"])).toThrow(/missing value/i);

    const dir = await makeTempDir("cortex-beir-cli-");
    await writeBeirUnit(dir, standardFixture());
    const outPath = join(dir, "result.json");
    const code = await runBeirCli([
      "--dataset",
      "synthetic-fixture",
      "--cache-dir",
      dir,
      "--dataset-dir",
      dir,
      "--arms",
      "bm25",
      "--out",
      outPath,
    ]);
    expect(code).toBe(0);
    const written = JSON.parse(await readFile(outPath, "utf8")) as {
      manifest?: unknown;
      arms?: Record<string, unknown>;
    };
    expect(written.manifest).toBeDefined();
    const verification = verifyBenchmarkManifest(written.manifest);
    expect(verification.ok).toBe(true);
    expect(written.arms?.bm25).toBeDefined();
  });
});
